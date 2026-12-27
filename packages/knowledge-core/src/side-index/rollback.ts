/**
 * Side index: undoing unpublished writes, opening pinned snapshots, and the
 * version-cleanup cutoff.
 */

import { existsSync } from 'node:fs';
import { open, readFile, readdir, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BlobStorePort } from '../storage/ports.js';
import { lanceRetentionHours, type VectorStore } from '../vector-store.js';
import { readManifestIndexes, v2ManifestName } from './lance-manifest.js';
import type { ManifestIndexes } from './lance-manifest.js';
import { SIDE_MANIFEST_TMP_KEY, sideCrash, sideMutant } from './manifest.js';
import type { PinnedVersion, RecentVersions, SideManifest } from './manifest.js';
import { clearFoldSkip, gb } from './disk-budget.js';
import { OPTIMIZE_SLOW_MS } from '../vector-index-maintenance.js';

/** Roll `main` and `side` back to the versions `m` pins when a run (in
 *  progress elsewhere never: one run at a time) left newer ones: checkout +
 *  restore, so the next writes start from exactly what readers see. Deletes a
 *  temp manifest a crash left. */
export async function rollbackToManifest(
  main: VectorStore,
  side: VectorStore,
  m: SideManifest,
  blobs: BlobStorePort,
  log: (msg: string) => void,
): Promise<void> {
  for (const [store, pinned, name] of [[main, m.main, 'chunks'], [side, m.side, 'chunks_side']] as const) {
    const t = store.rawTable();
    if (!t) throw new Error(`[knowledge-core] side index: table ${name} is missing but ${'side_manifest.json'} pins version ${pinned.version}`);
    const latest: number = await t.version();
    if (latest === pinned.version) continue;
    // A restore of the pinned version, recorded with this manifest and not
    // written over since: the table already reads exactly as pinned.
    if (m.restored && latest === (name === 'chunks' ? m.restored.main : m.restored.side)) continue;
    const held: Array<{ version: number }> = await t.listVersions();
    if (!held.some((v) => v.version === pinned.version)) {
      throw new Error(`[knowledge-core] side index: version ${pinned.version} of table ${name}, pinned by ${'side_manifest.json'} (generation ${m.generation}), no longer exists (the table holds versions ${held.map((v) => v.version).join(', ')}): cleanup removed it. Refusing to run; the published snapshot cannot be restored.`);
    }
    await t.checkout(pinned.version);
    await t.restore();
    log(`side index: rolled back ${name} from ${latest} to ${pinned.version}`);
  }
  if (await blobs.exists(SIDE_MANIFEST_TMP_KEY)) await blobs.delete(SIDE_MANIFEST_TMP_KEY);
}

/** Roll `store`'s table back to `version` (checkout + restore) when it is newer. */
export async function restoreTableTo(store: VectorStore, version: number, name: string, log: (msg: string) => void): Promise<void> {
  const t = store.rawTable();
  const latest: number = await t.version();
  if (latest === version) return;
  await t.checkout(version);
  await t.restore();
  log(`side index: rolled back ${name} from ${latest} to ${version}`);
}

/** A handle on `store`'s table at exactly `version` (a fixed snapshot). */
export async function openPinned(store: VectorStore, version: number): Promise<any> {
  if (sideMutant() === 4) return store.rawTable(); // mutant: latest, not the pinned version
  return store.openTableAt(version);
}

/** The two tables of a published manifest, as a reader opens them. */
export async function openSnapshotTables(main: VectorStore, side: VectorStore, m: SideManifest): Promise<{ main: any; side: any }> {
  const [mt, st] = await Promise.all([openPinned(main, m.main.version), openPinned(side, m.side.version)]);
  return { main: mt, side: st };
}

/** The version a table handle is at, with Lance's commit time of it. */
export async function pinnedVersionOf(table: any): Promise<PinnedVersion> {
  const version: number = await table.version();
  const versions: Array<{ version: number; timestamp: Date }> = await table.listVersions();
  const v = versions.find((x) => x.version === version);
  if (!v) throw new Error(`[knowledge-core] side index: version ${version} not listed by the table`);
  return { version, versionTime: new Date(v.timestamp).toISOString() };
}

/** A cutoff older than every version: `optimize` prunes nothing. LanceDB
 *  0.27.2 turns the cutoff into an age when optimize() is called and runs
 *  compaction, then the prune, then the index step, so the effective cutoff
 *  moves later by however long compaction takes; every optimize that runs before
 *  a publish gets this, so it can never delete a version the published manifest
 *  pins. */
export const NO_PRUNE = new Date(0);

/** Versions of the previous manifest are kept this long, plus the measured duration of the run's writes. */
const CLEANUP_MARGIN_MS = 3_600_000;

let warnedUnparseable = false;

/** The entries of `recent` still inside their 1 h + measured keep window at `now`. */
export function liveRecent(recent: RecentVersions[] | undefined, now: Date): RecentVersions[] {
  return (recent ?? []).filter((r) => {
    const end = Date.parse(r.supersededAt) + CLEANUP_MARGIN_MS + (Number(r.measuredMs) || 0);
    if (Number.isNaN(end) && !warnedUnparseable) {
      warnedUnparseable = true;
      console.error(`[knowledge-core] side index: a recent version entry has an unparseable supersededAt (${String(r.supersededAt).slice(0, 40)}); it is kept`);
    }
    return Number.isNaN(end) || now.getTime() <= end; // an unparseable supersededAt stays protected
  });
}

/** The `recent` list of the manifest that replaces `g` at `publishedAt`: the
 *  entries of `g` still inside their window, plus `g`'s own versions. */
export function nextRecent(g: SideManifest, publishedAt: Date, measuredMs: number): RecentVersions[] {
  const pin = (v: PinnedVersion): PinnedVersion => ({ version: v.version, versionTime: v.versionTime });
  return [
    ...liveRecent(g.recent, publishedAt),
    { main: pin(g.main), side: pin(g.side), supersededAt: publishedAt.toISOString(), measuredMs },
  ];
}

/** The cutoff of the prune that follows a publish. `m` is the manifest just
 *  published; a host holds its snapshot and the one before it (`m.prev`), and a
 *  version stays until 1 h + measured after the manifest that replaced it
 *  (`m.recent`), so the cutoff is the oldest version time of all of them, or
 *  now − CODE_SEARCH_LANCE_RETENTION_HOURS if that is older, less 1 h and
 *  `measuredMs` (the duration of the optimize that produced `m`). Taken before
 *  the prune starts. */
export function cleanupCutoff(m: SideManifest, now: Date, measuredMs = 0): Date {
  const hours = lanceRetentionHours();
  const times = pinnedVersionTimes(m, now).map((t) => Date.parse(t));
  return new Date(Math.min(now.getTime() - hours * 3_600_000, ...times) - CLEANUP_MARGIN_MS - measuredMs);
}

/** The version times of every table version `m` protects: its own, its
 *  previous manifest's and those of `recent` still inside their window. */
function pinnedVersionTimes(m: SideManifest, now: Date): string[] {
  return [
    m.main.versionTime, m.side.versionTime, m.prev?.main.versionTime, m.prev?.side.versionTime,
    ...liveRecent(m.recent, now).flatMap((r) => [r.main.versionTime, r.side.versionTime]),
  ].filter((t): t is string => !!t);
}

/** The cutoff of the prune inside a fold-in's own optimize, where `m`
 *  is the manifest the fold-in starts from and `measuredMs` the writes' duration
 *  so far. Every version the fold-in writes is newer than the cutoff, and `m`'s
 *  pinned versions are all older than it is late: if the cutoff is not strictly
 *  older than every one of them (or is not a valid time), nothing is pruned. */
export function foldPruneCutoff(m: SideManifest, now: Date, measuredMs: number, log: (msg: string) => void): Date {
  const cutoff = cleanupCutoff(m, now, measuredMs);
  const pinned = pinnedVersionTimes(m, now).map((t) => Date.parse(t));
  if (!Number.isFinite(cutoff.getTime()) || pinned.some((t) => !(cutoff.getTime() < t))) {
    log(`side index: the fold-in's prune is skipped: its cutoff (${Number.isFinite(cutoff.getTime()) ? cutoff.toISOString() : 'invalid'}) is not older than every version the published manifest pins`);
    return NO_PRUNE;
  }
  return cutoff;
}

/** Prune old versions of `stores` after `m` is published: an optimize each, so
 *  the side index runs it on the side only (main: pruneUnpinnedMain). Never
 *  fails the run: the manifest is already published. True when every store was
 *  pruned. */
export async function pruneVersions(stores: VectorStore[], m: SideManifest, measuredMs: number, log: (msg: string) => void): Promise<boolean> {
  const cutoff = cleanupCutoff(m, new Date(), measuredMs);
  // A NaN cutoff (an unparseable versionTime) makes LanceDB prune all but the latest version.
  if (!Number.isFinite(cutoff.getTime())) {
    log('side index: version cleanup skipped: cutoff is not a valid time (unparseable versionTime in the manifest)');
    return false;
  }
  let ok = true;
  for (const store of stores) {
    try {
      const started = Date.now();
      await store.rawTable().optimize({ cleanupOlderThan: cutoff });
      const tookMs = Date.now() - started;
      if (tookMs > OPTIMIZE_SLOW_MS) {
        log(`WARN optimize with a prune cutoff took ${Math.round(tookMs / 60_000)} min (over ${OPTIMIZE_SLOW_MS / 60_000} min): the cutoff moved later by that much; the margin is 1 h`);
      }
    } catch (err) {
      ok = false;
      log(`side index: version cleanup skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return ok;
}

const loggedOnce = new Set<string>();
function logOnce(key: string, msg: string, log: (msg: string) => void): void {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  log(msg);
}

export interface MainPruneResult {
  removedVersions: number[];
  removedDirs: number;
  freedBytes: number;
  /** Why nothing, or no index directory, was deleted. */
  skipped?: string;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Delete the main versions no published manifest needs, by their manifest
 *  files, then the `_indices` directories no remaining manifest reads. An
 *  optimize would write a copy of every index to prune; this writes nothing to
 *  the table (the fold-in's optimize removes the data files of the removed
 *  versions once they are older than 7 days).
 *  Kept: the latest, `m`'s main, `prev`, `restored` and `recent` versions, and
 *  any superseded less than CODE_SEARCH_LANCE_RETENTION_HOURS ago. Needs the
 *  sole writer. Never throws (logs instead). */
export async function pruneUnpinnedMain(main: VectorStore, m: SideManifest, blobs: BlobStorePort, log: (msg: string) => void, now = new Date()): Promise<MainPruneResult> {
  const started = Date.now();
  const result: MainPruneResult = { removedVersions: [], removedDirs: 0, freedBytes: 0 };
  const warn = (msg: string): void => log(`WARN side index: main prune: ${msg}`);
  const skip = (why: string): MainPruneResult => {
    logOnce(why, `side index: main prune skipped: ${why}`, log);
    return { ...result, skipped: why };
  };
  try {
    const dir = main.datasetDir();
    if (!dir) return skip('not a local table (versions are pruned by the fold-in only)');
    const tags = join(dir, '_refs', 'tags');
    if (existsSync(tags) && (await readdir(tags)).length > 0) return skip('the table has tags, which the prune does not handle');
    const table = main.rawTable();
    if (!(await table.usesV2ManifestPaths())) return skip('the table does not use V2 manifest paths');

    const versions: Array<{ version: number; timestamp: Date }> = (await table.listVersions())
      .sort((a: { version: number }, b: { version: number }) => a.version - b.version);
    const listed = new Set(versions.map((v) => v.version));
    const missing = [m.main.version, m.prev?.main.version].find((v) => v !== undefined && !listed.has(v));
    if (missing !== undefined) {
      const why = `pinned version ${missing} is not listed`;
      log(`WARN side index: main prune skipped: ${why}`);
      return { ...result, skipped: why };
    }
    const retentionMs = lanceRetentionHours() * 3_600_000;
    const supersededBefore = now.getTime() - retentionMs;
    const pinned = new Set([
      m.main.version, m.prev?.main.version, m.restored?.main,
      // Each entry's window plus the retention window.
      ...liveRecent(m.recent, new Date(supersededBefore)).map((r) => r.main.version),
    ]);
    // A version is superseded at the time of the next listed one (a gap only makes that later).
    const kept = versions
      .filter((v, i) => i === versions.length - 1 || pinned.has(v.version) || !(new Date(versions[i + 1].timestamp).getTime() <= supersededBefore))
      .map((v) => v.version);

    const versionsDir = join(dir, '_versions');
    for (const { version } of versions) {
      if (kept.includes(version)) continue;
      const path = join(versionsDir, v2ManifestName(version));
      try {
        const found = readManifestIndexes(await readFile(path)).version;
        if (found !== version) throw new Error(`it holds version ${found}`);
        await unlink(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          warn(`version ${version} not removed: ${path}: ${errorText(err)}`);
          continue;
        }
      }
      result.removedVersions.push(version);
    }
    // The manifests must be gone on disk before any directory they read is.
    try {
      const handle = await open(versionsDir, 'r');
      try {
        sideCrash('main-prune-fsync');
        await handle.sync();
      } finally { await handle.close(); }
    } catch (err) {
      result.skipped = `${versionsDir} not synced: ${errorText(err)}`;
      warn(`${result.skipped}; no index directory deleted (manifests already removed: ${result.removedVersions.join(', ') || 'none'})`);
      return result;
    }
    sideCrash('after-main-prune-manifests');
    await pruneIndexDirs(main, dir, kept, supersededBefore, result, warn);

    if (result.removedVersions.length > 0 || result.removedDirs > 0) {
      await clearFoldSkip(blobs, 'main-prune');
      const remaining = versions.map((v) => v.version).filter((v) => !result.removedVersions.includes(v));
      log(`side index: main prune: removed versions ${result.removedVersions.join(',') || 'none'} (${result.removedVersions.length}), ${result.removedDirs} index directories (${gb(result.freedBytes)} GB); kept ${remaining.join(',')} (published, prev, recent, latest, superseded < ${retentionMs / 3_600_000} h); ${Date.now() - started} ms`);
    }
  } catch (err) {
    warn(`failed: ${errorText(err)}`);
  }
  return result;
}

/** Delete the `_indices` directories under `dir` that no remaining manifest
 *  reads and that are older than `olderThan`. Nothing is deleted unless every
 *  manifest parses, for every kept version the parsed directories are the index
 *  segments Lance itself counts, and every parsed uuid names a directory with
 *  files (the counts alone don't check the uuids). */
async function pruneIndexDirs(main: VectorStore, dir: string, kept: number[], olderThan: number, result: MainPruneResult, warn: (msg: string) => void): Promise<void> {
  const leave = (why: string): void => {
    result.skipped = why;
    warn(`${why}; index directories left for LanceDB's cleanup`);
  };
  const versionsDir = join(dir, '_versions');
  const manifests = new Map<number, ManifestIndexes>();
  for (const file of (await readdir(versionsDir)).filter((f) => f.endsWith('.manifest'))) {
    try {
      const parsed = readManifestIndexes(await readFile(join(versionsDir, file)));
      if (v2ManifestName(parsed.version) !== file) throw new Error(`it holds version ${parsed.version}`);
      manifests.set(parsed.version, parsed);
    } catch (err) {
      return leave(`manifest ${file} unreadable (${errorText(err)})`);
    }
  }
  for (const version of kept) {
    const t = await main.openTableAt(version);
    try {
      const counted: Record<string, number | undefined> = {};
      for (const { name } of await t.listIndices()) counted[name] = (await t.indexStats(name))?.numIndices;
      const parsed: Record<string, number> = {};
      for (const { name } of manifests.get(version)?.indexes ?? []) parsed[name] = (parsed[name] ?? 0) + 1;
      if (!isDeepStrictEqual(parsed, counted)) {
        return leave(`version ${version}: its manifest reads ${JSON.stringify(parsed)} but Lance counts ${JSON.stringify(counted)}`);
      }
    } finally {
      t.close();
    }
  }
  const used = new Set([...manifests.values()].flatMap((p) => p.indexes.map((i) => i.uuid)));
  const root = join(dir, '_indices');
  if (!existsSync(root)) return;
  for (const [version, parsed] of manifests) {
    // Lance never lists one directory twice in a manifest: a repeat means the parse lost a segment.
    const seen = new Set<string>();
    for (const { uuid } of parsed.indexes) {
      if (seen.has(uuid)) return leave(`version ${version}: its manifest reads index directory ${uuid} twice`);
      seen.add(uuid);
    }
    for (const { uuid } of parsed.indexes) {
      // A missing path or a plain file counts as empty.
      if ((await readdir(join(root, uuid)).catch(() => [])).length === 0) {
        return leave(`version ${version}: its manifest reads index ${uuid}, which has no files under _indices`);
      }
    }
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || used.has(entry.name)) continue;
    const path = join(root, entry.name);
    try {
      if (!((await stat(path)).mtimeMs < olderThan)) continue; // may belong to a write in flight
      let bytes = 0;
      for (const name of await readdir(path, { recursive: true })) {
        const s = await stat(join(path, name));
        if (s.isFile()) bytes += s.size;
      }
      await rm(path, { recursive: true, force: true });
      result.removedDirs++;
      result.freedBytes += bytes;
    } catch (err) {
      warn(`${path}: ${errorText(err)}`);
    }
  }
}
