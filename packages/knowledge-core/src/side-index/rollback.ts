/**
 * Side index: undoing unpublished writes, opening pinned snapshots, and the
 * version-cleanup cutoff.
 */

import { existsSync } from 'node:fs';
import { open, readFile, readdir, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BlobStorePort } from '../storage/ports.js';
import type { VectorStore } from '../vector-store.js';
import { readManifestIndexes, v2ManifestName } from './lance-manifest.js';
import type { ManifestIndexes } from './lance-manifest.js';
import { SIDE_MANIFEST_TMP_KEY, sideCrash, sideMutant, writeSideManifest } from './manifest.js';
import type { PinnedVersion, RecentVersions, SideManifest } from './manifest.js';
import { clearFoldSkip, gb, mainDiskBudget, recordFoldSkip } from './disk-budget.js';
import { foldWindows } from './triggers.js';
import { OPTIMIZE_SLOW_MS } from '../vector-index-maintenance.js';
import { windowStartAt } from './window.js';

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
 *  0.27.2 turns the cutoff into an age when optimize() is called and prunes
 *  after compaction and index updates, so the effective cutoff moves later by
 *  however long those take; every optimize that runs before a publish gets this,
 *  so it can never delete a version the published manifest pins. */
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

/** When main's pre-fold versions stop being protected: the fold-in's publish + 1 h + its measured duration. */
export function mainPruneAfter(publishedAt: Date, measuredMs: number): string {
  return new Date(publishedAt.getTime() + CLEANUP_MARGIN_MS + (Number(measuredMs) || 0)).toISOString();
}

/** A run past `m.mainPruneAfter` owes main a prune (an unparseable value counts as due: the cutoff still protects every pinned version). */
export function mainPruneDue(m: SideManifest, now: Date): boolean {
  return m.mainPruneAfter !== undefined && !(now.getTime() <= Date.parse(m.mainPruneAfter));
}

/** The cutoff of the prune that follows a publish. `m` is the manifest just
 *  published; a host holds its snapshot and the one before it (`m.prev`), and a
 *  version stays until 1 h + measured after the manifest that replaced it
 *  (`m.recent`), so the cutoff is the oldest version time of all of them, or
 *  now − CODE_SEARCH_LANCE_RETENTION_HOURS if that is older, less 1 h and
 *  `measuredMs` (the duration of the optimize that produced `m`). Taken before
 *  the prune starts. */
export function cleanupCutoff(m: SideManifest, now: Date, measuredMs = 0): Date {
  const hours = Number(process.env.CODE_SEARCH_LANCE_RETENTION_HOURS) || 1;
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

/** Prune old versions of `stores` after `m` is published. Quick on the
 *  side; on main it is a full optimize, run once its protection is over by the
 *  first run in the fold window past `m.mainPruneAfter` (a fold-in prunes main
 *  inside its own optimize). Never fails the run: the manifest is
 *  already published. True when every store was pruned. */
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

/** Could a prune of main delete anything yet? False while the cleanup cutoff has
 *  not passed the pre-fold version (`mainPruneVersionTime`); true when that time
 *  is unknown (a manifest of an earlier build). */
export function mainPruneReachable(m: SideManifest, now: Date): boolean {
  const t = m.mainPruneVersionTime === undefined ? NaN : Date.parse(m.mainPruneVersionTime);
  return Number.isNaN(t) || cleanupCutoff(m, now, 0).getTime() > t;
}

const loggedOnce = new Set<string>();
function logOnce(key: string, msg: string, log: (msg: string) => void): void {
  if (loggedOnce.has(key)) return;
  loggedOnce.add(key);
  log(msg);
}

/** Pay main's prune debt (see `mainPruneAfter`): past that time, inside the fold
 *  window and when the disk budget holds (one index copy), each run prunes
 *  main with the unchanged cutoff once it reaches the pre-fold version
 *  (`mainPruneVersion`; before that the optimize would delete nothing, so it is
 *  skipped), and the debt is cleared only when that version no longer exists: the
 *  same manifest, same generation, without the fields. Returns the manifest in
 *  force (`m`, or without the debt once paid). */
export async function pruneMainWhenDue(main: VectorStore, m: SideManifest, measuredMs: number, blobs: BlobStorePort, log: (msg: string) => void): Promise<SideManifest> {
  if (!mainPruneDue(m, new Date())) return m;
  const owed = m.mainPruneVersion;
  const owedVersion = async (): Promise<{ version: number; timestamp: Date } | undefined> =>
    (await main.rawTable().listVersions()).find((x: { version: number }) => x.version === owed);
  const v = owed === undefined ? undefined : await owedVersion();
  if (owed === undefined || v) {
    // The cutoff deletes versions older than itself: at or before the version's time there is nothing to delete yet.
    if (v && !(cleanupCutoff(m, new Date(), measuredMs).getTime() > new Date(v.timestamp).getTime())) return m;
    // The prune is a full optimize of main: only in the fold window (no window set: any time), and when the disk holds it.
    const now = new Date();
    const { window } = foldWindows();
    if (window && windowStartAt(window, now) === null) {
      logOnce(`${m.mainPruneAfter}|window`, 'side index: main prune is due; it waits for the fold window', log);
      return m;
    }
    const budget = await mainDiskBudget(main, 'main-prune', m.main.deletedRows > 0);
    if (budget && !budget.ok) {
      const reason = `disk budget (need ${gb(budget.needBytes)} GB, free ${gb(budget.freeBytes)} GB)`;
      if (await recordFoldSkip(blobs, 'main-prune', reason, now)) log(`WARN side index: main prune skipped: ${reason}`);
      return m;
    }
    log('side index: the main versions the last fold-in replaced are past their window; pruning main');
    // A failure records a skip, so the scheduler does not retry a full optimize of main every interval (for an hour).
    const failed = async (why: string): Promise<SideManifest> => {
      if (await recordFoldSkip(blobs, 'main-prune', why, now)) log(`WARN side index: main prune skipped: ${why}`);
      return m;
    };
    if (!(await pruneVersions([main], m, measuredMs, log))) return failed('prune failed');
    if (owed !== undefined && (await owedVersion())) return failed('the pre-fold main version is still there after the prune');
    await clearFoldSkip(blobs, 'main-prune');
  }
  const { mainPruneAfter: _owedAfter, mainPruneVersion: _owedVersion, mainPruneVersionTime: _owedTime, ...rest } = m;
  await writeSideManifest(blobs, rest);
  return rest as SideManifest;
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
 *  the table (the data files of the removed versions go at the next fold-in).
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
    const retentionMs = (Number(process.env.CODE_SEARCH_LANCE_RETENTION_HOURS) || 1) * 3_600_000;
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
      try { await handle.sync(); } finally { await handle.close(); }
    } catch (err) {
      warn(`${versionsDir}: ${errorText(err)}`);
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
 *  manifest parses and, for every kept version, the parsed directories are the
 *  index segments Lance itself counts. */
async function pruneIndexDirs(main: VectorStore, dir: string, kept: number[], olderThan: number, result: MainPruneResult, warn: (msg: string) => void): Promise<void> {
  const leave = (why: string): void => {
    result.skipped = why;
    warn(`${why}; index directories left for the fold-in`);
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
