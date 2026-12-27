/**
 * The set-based prune of main (side-index/rollback.ts, pruneUnpinnedMain):
 * main keeps the versions a published manifest pins, the latest, and those
 * superseded less than the retention window ago; the index directories no
 * remaining version reads go with the others. It writes nothing to the table.
 * U1-U4 drive the function on a real small table through its `now` argument.
 *
 * I1-I5 run the real side index. Time is simulated there, because real Lance
 * timestamps are seconds apart: Date is moved on (node:test mock timers), a
 * version created while it is moved on by X is reported by listVersions X
 * later, and a cutoff handed to Table.optimize is mapped back to the real
 * timestamps (and corrected for the age LanceDB computes with the mocked
 * clock), so the versions age by X.
 */

import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSideManifest } from '@esankhan3/anvil-knowledge-core';
import type { SideManifest } from '../side-index/manifest.js';
import { SIDE_FOLD_SKIP_KEY, setSideIndexCrashHook, writeSideManifest } from '../side-index/manifest.js';
import { pruneUnpinnedMain, pruneVersions, rollbackToManifest } from '../side-index/rollback.js';
import { readManifestIndexes, setManifestParseHook, v2ManifestName } from '../side-index/lance-manifest.js';
import { resolveVectorTarget } from '../storage/resolve.js';
import { VectorStore, lanceRetentionHours } from '../vector-store.js';
import { allRows, rowDigest, tempRoot } from './_side-model.js';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const H = 3_600_000;
const TINY = '0.0000001';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function withEnv<T>(vars: Record<string, string | undefined>, body: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  return body().finally(() => {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
}

const blobsOf = (store = new Map<string, unknown>()): any => ({
  getJson: async (k: string) => store.get(k) ?? null, putJson: async (k: string, v: unknown) => { store.set(k, v); },
  delete: async (k: string) => { store.delete(k); }, exists: async (k: string) => store.has(k),
});

const pin = (version: number) => ({ version, versionTime: new Date().toISOString() });
/** A published manifest pinning main version `main`, plus `extra`. */
const manifestPinning = (main: number, extra: Record<string, unknown> = {}): SideManifest => ({
  format: 1, generation: 2, publishedAt: new Date().toISOString(),
  main: { ...pin(main), rows: 0, deletedRows: 0 }, side: { ...pin(1), rows: 0 }, prev: null, ...extra,
}) as unknown as SideManifest;

const versionsOf = async (store: VectorStore): Promise<number[]> => (await store.rawTable().listVersions()).map((v: { version: number }) => v.version);
const dirsOf = (table: string): string[] => readdirSync(join(table, '_indices')).sort();
const manifestsOf = (table: string): string[] => readdirSync(join(table, '_versions')).filter((f) => f.endsWith('.manifest')).sort();
const manifestPath = (table: string, version: number): string => join(table, '_versions', v2ManifestName(version));

/** Every index directory a remaining manifest reads exists and holds files. */
function assertNothingMissing(table: string): void {
  for (const file of manifestsOf(table)) {
    for (const i of readManifestIndexes(readFileSync(join(table, '_versions', file))).indexes) {
      const dir = join(table, '_indices', i.uuid);
      assert.ok(existsSync(dir) && readdirSync(dir).length > 0, `${file} reads ${i.name} in ${i.uuid}`);
    }
  }
}

describe('side index: the set-based prune of main', () => {
  let root: string;
  let base: string;
  let versions: Array<{ version: number; time: number }>;
  let copies = 0;

  before(async () => {
    const lancedb = await import('@lancedb/lancedb');
    root = tempRoot('main-prune');
    base = join(root, 'base');
    const db = await lancedb.connect(base);
    const t = await db.createTable('chunks', Array.from({ length: 300 }, (_, i) => ({ id: `r${i}`, text: `word${i % 7} common` })));
    await t.createIndex('id', { config: lancedb.Index.btree() });
    await t.createIndex('text', { config: lancedb.Index.fts() });
    for (let g = 0; g < 3; g++) {
      await sleep(60);
      await t.delete(`id = 'r${g}'`);
      await sleep(60);
      await t.optimize({ cleanupOlderThan: new Date(0) }); // a copy of the indexes
    }
    versions = (await t.listVersions()).map((v: any) => ({ version: v.version as number, time: v.timestamp.getTime() as number }));
    t.close(); db.close();
  });
  after(() => { rmSync(root, { recursive: true, force: true }); });

  async function copy(): Promise<{ dir: string; table: string; store: VectorStore }> {
    const dir = join(root, `copy${++copies}`);
    cpSync(base, dir, { recursive: true });
    const store = new VectorStore(dir);
    await store.init();
    return { dir, table: join(dir, 'chunks.lance'), store };
  }

  it('U1: each rule of the keep set keeps a version on its own, and lets it go just past its bound', async () => {
    const first = versions[0].version; // what m.main pins when the rule under test is another
    const latest = versions.at(-1)!.version;
    const v = versions[4].version;
    const successor = versions[5].time;
    assert.ok(v !== first && v !== latest);
    const far = (): Date => new Date(Date.now() + 100 * H);
    const kept = async (m: SideManifest, now: Date, retention: string | null = TINY): Promise<number[]> => { // null: unset
      const c = await copy();
      await withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: retention ?? undefined }, () => pruneUnpinnedMain(c.store, m, blobsOf(), () => {}, now));
      assertNothingMissing(c.table);
      return versionsOf(c.store);
    };
    // main (and latest): prev null and no recent entry.
    assert.deepEqual(await kept(manifestPinning(first), far()), [first, latest]);
    assert.deepEqual(await kept(manifestPinning(v), far()), [v, latest]);
    assert.deepEqual(await kept(manifestPinning(first, { prev: { main: pin(v), side: pin(1) } }), far()), [first, v, latest], 'prev');
    assert.deepEqual(await kept(manifestPinning(first, { restored: { main: v, side: 1 } }), far()), [first, v, latest], 'restored');
    // recent: superseded + 1 h + measured + the retention window.
    const at = Date.now();
    const recent = (supersededAt: string): SideManifest => manifestPinning(first, { recent: [{ main: pin(v), side: pin(1), supersededAt, measuredMs: 5000 }] });
    const end = at + H + 5000 + 2 * H;
    assert.deepEqual(await kept(recent(new Date(at).toISOString()), new Date(end), '2'), [first, v, latest], 'inside the recent window');
    assert.ok(!(await kept(recent(new Date(at).toISOString()), new Date(end + 1), '2')).includes(v), 'past the recent window');
    assert.deepEqual(await kept(recent('not a time'), far()), [first, v, latest], 'an unparseable supersededAt keeps');
    // Superseded less than the retention window ago (unset and 0 mean 1 h).
    for (const retention of [null, '0', '1']) {
      assert.ok((await kept(manifestPinning(first), new Date(successor + H - 1), retention)).includes(v), `retention ${retention}: kept just inside 1 h`);
      assert.ok(!(await kept(manifestPinning(first), new Date(successor + H), retention)).includes(v), `retention ${retention}: gone at 1 h`);
    }
    assert.ok(!(await kept(manifestPinning(first), new Date(successor + 1000), TINY)).includes(v), 'a tiny retention window');
  });

  it('U1: a retention that is not a positive finite number of hours means 1 h', async () => {
    const hours = (raw: string | undefined): Promise<number> =>
      withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: raw }, async () => lanceRetentionHours());
    for (const raw of [undefined, '', '0', '-2', 'abc', 'Infinity']) assert.equal(await hours(raw), 1, `${raw}`);
    assert.equal(await hours('0.5'), 0.5);
    assert.equal(await hours(TINY), 1e-7);
  });

  it('U1: a negative retention does not drop a recent entry superseded just now', async () => {
    const c = await copy();
    const [first, v] = [versions[0].version, versions[4].version];
    const now = new Date(Date.now() + 100 * H);
    const m = manifestPinning(first, { recent: [{ main: pin(v), side: pin(1), supersededAt: now.toISOString(), measuredMs: 0 }] });
    await withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: '-2' }, () => pruneUnpinnedMain(c.store, m, blobsOf(), () => {}, now));
    assert.ok((await versionsOf(c.store)).includes(v));
  });

  it('U2: a remote store and V1 manifest names are skipped, logged once', async () => {
    const logs: string[] = [];
    const log = (l: string): void => { logs.push(l); };
    const remote = new VectorStore('s3://bucket/prefix');
    for (let i = 0; i < 2; i++) assert.ok((await pruneUnpinnedMain(remote, manifestPinning(1), blobsOf(), log)).skipped);
    assert.deepEqual(logs, ['side index: main prune skipped: not a local table (versions are pruned by the fold-in only)']);

    const lancedb = await import('@lancedb/lancedb');
    const dir = join(root, 'v1');
    const db = await lancedb.connect(dir, { storageOptions: { new_table_enable_v2_manifest_paths: 'false' } });
    const t = await db.createTable('chunks', [{ id: 'a' }, { id: 'b' }]);
    await t.delete(`id = 'a'`);
    await t.delete(`id = 'b'`);
    assert.equal(await (t as any).usesV2ManifestPaths(), false);
    const store = new VectorStore(dir);
    await store.init();
    logs.length = 0;
    const before = manifestsOf(join(dir, 'chunks.lance'));
    await withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: TINY }, async () => {
      for (let i = 0; i < 2; i++) assert.ok((await pruneUnpinnedMain(store, manifestPinning(3), blobsOf(), log, new Date(Date.now() + H))).skipped);
    });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /main prune skipped: .*V2 manifest/);
    assert.deepEqual(manifestsOf(join(dir, 'chunks.lance')), before);
    t.close(); db.close();
  });

  it('U2: a pinned version that is not listed: a WARN every time, nothing deleted', async () => {
    const c = await copy();
    const [manifests, dirs] = [manifestsOf(c.table), dirsOf(c.table)];
    const logs: string[] = [];
    await withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: TINY }, async () => {
      for (const m of [manifestPinning(9999), manifestPinning(versions[0].version, { prev: { main: pin(9999), side: pin(1) } })]) {
        await pruneUnpinnedMain(c.store, m, blobsOf(), (l) => logs.push(l), new Date(Date.now() + H));
      }
    });
    assert.deepEqual(logs, Array(2).fill('WARN side index: main prune skipped: pinned version 9999 is not listed'));
    assert.deepEqual(manifestsOf(c.table), manifests);
    assert.deepEqual(dirsOf(c.table), dirs);
  });

  it('U2: a corrupt or wrong manifest keeps every index directory', async () => {
    const [first, doomed] = [versions[0].version, versions[4].version];
    const run = async (c: { store: VectorStore }, logs: string[]) => withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: TINY },
      () => pruneUnpinnedMain(c.store, manifestPinning(first), blobsOf(), (l) => logs.push(l), new Date(Date.now() + H)));
    /** LanceDB itself can't list a table holding a corrupt manifest: hand the prune the list from before. */
    const keepList = async (c: { store: VectorStore }): Promise<void> => {
      const table = c.store.rawTable();
      const list = await table.listVersions();
      table.listVersions = async () => list;
    };

    // As LanceDB is: the list fails, so nothing at all is deleted.
    let c = await copy();
    writeFileSync(manifestPath(c.table, doomed), 'garbage');
    let [manifests, dirs] = [manifestsOf(c.table), dirsOf(c.table)];
    let logs: string[] = [];
    await run(c, logs);
    assert.ok(logs.some((l) => /^WARN side index: main prune/.test(l)), logs.join('\n'));
    assert.deepEqual(manifestsOf(c.table), manifests);
    assert.deepEqual(dirsOf(c.table), dirs);

    for (const [name, victim, content] of [
      ['a doomed manifest of garbage', doomed, () => Buffer.from('garbage')],
      ['a doomed manifest holding another version', doomed, (t: string) => readFileSync(manifestPath(t, versions.at(-1)!.version))],
      ['a kept manifest of garbage', first, () => Buffer.from('garbage')],
    ] as const) {
      c = await copy();
      await keepList(c);
      writeFileSync(manifestPath(c.table, victim), content(c.table));
      dirs = dirsOf(c.table);
      logs = [];
      const result = await run(c, logs);
      assert.ok(existsSync(manifestPath(c.table, victim)), `${name}: the file is kept`);
      assert.ok(!existsSync(manifestPath(c.table, versions[3].version)), `${name}: the other unneeded manifests go`);
      assert.ok(logs.some((l) => l.startsWith('WARN side index: main prune') && l.includes(v2ManifestName(victim))), `${name}: ${logs.join('\n')}`);
      assert.equal(result.removedDirs, 0);
      assert.deepEqual(dirsOf(c.table), dirs, `${name}: no directory deleted`);
    }
  });

  it('U2: parsed directories that disagree with Lance: a WARN naming the version, no directory deleted', async () => {
    const c = await copy();
    const latest = versions.at(-1)!.version;
    const dirs = dirsOf(c.table);
    const logs: string[] = [];
    setManifestParseHook((p) => (p.version === latest ? { ...p, indexes: p.indexes.slice(1) } : p));
    try {
      await withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: TINY }, () => pruneUnpinnedMain(c.store, manifestPinning(latest), blobsOf(), (l) => logs.push(l), new Date(Date.now() + H)));
    } finally { setManifestParseHook(null); }
    assert.ok(logs.some((l) => l.startsWith(`WARN side index: main prune: version ${latest}`) && /\{.*\}.*\{.*\}/.test(l)), logs.join('\n'));
    assert.deepEqual(dirsOf(c.table), dirs);
  });

  it('U2: a parsed uuid without a filled directory, counts unchanged: a WARN naming both, no directory deleted', async () => {
    const c = await copy();
    const latest = versions.at(-1)!.version;
    const dirs = dirsOf(c.table);
    const logs: string[] = [];
    const altered = (uuid: string): string => (uuid.startsWith('0') ? '1' : '0') + uuid.slice(1);
    setManifestParseHook((p) => ({ ...p, indexes: p.indexes.map((i) => ({ ...i, uuid: altered(i.uuid) })) }));
    try {
      await withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: TINY }, () => pruneUnpinnedMain(c.store, manifestPinning(latest), blobsOf(), (l) => logs.push(l), new Date(Date.now() + H)));
    } finally { setManifestParseHook(null); }
    assert.deepEqual(dirsOf(c.table), dirs);
    assert.ok(logs.some((l) => new RegExp(`^WARN side index: main prune: version ${latest}: .*[0-9a-f]{8}-[0-9a-f-]{27}`).test(l)), logs.join('\n'));
  });

  it('U2: a manifest that reads one index directory twice, counts unchanged: a WARN, no directory deleted', async () => {
    const c = await copy();
    const latest = versions.at(-1)!.version;
    const dirs = dirsOf(c.table);
    const logs: string[] = [];
    // Every segment parsed as the first one: the per-name counts and the first directory still check out.
    setManifestParseHook((p) => ({ ...p, indexes: p.indexes.map((i) => ({ ...i, uuid: p.indexes[0].uuid })) }));
    try {
      await withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: TINY }, () => pruneUnpinnedMain(c.store, manifestPinning(latest), blobsOf(), (l) => logs.push(l), new Date(Date.now() + H)));
    } finally { setManifestParseHook(null); }
    assert.deepEqual(dirsOf(c.table), dirs);
    assert.ok(logs.some((l) => /^WARN side index: main prune: version \d+: its manifest reads index directory [0-9a-f-]{36} twice/.test(l)), logs.join('\n'));
  });

  it('U2: a table with tags is skipped, logged once, nothing deleted', async () => {
    const c = await copy();
    await (await c.store.rawTable().tags()).create('pin', versions[4].version);
    const [manifests, dirs] = [manifestsOf(c.table), dirsOf(c.table)];
    const logs: string[] = [];
    await withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: TINY }, async () => {
      for (let i = 0; i < 2; i++) assert.ok((await pruneUnpinnedMain(c.store, manifestPinning(versions.at(-1)!.version), blobsOf(), (l) => logs.push(l), new Date(Date.now() + H))).skipped);
    });
    assert.deepEqual(logs, ['side index: main prune skipped: the table has tags, which the prune does not handle']);
    assert.deepEqual(manifestsOf(c.table), manifests);
    assert.deepEqual(dirsOf(c.table), dirs);
  });

  it('U2: an unreferenced directory newer than the retention window is kept', async () => {
    const c = await copy();
    const dir = join(c.table, '_indices', '00000000-0000-4000-8000-000000000000');
    mkdirSync(dir);
    writeFileSync(join(dir, 'part'), 'x');
    const prune = () => withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: undefined }, () => pruneUnpinnedMain(c.store, manifestPinning(versions.at(-1)!.version), blobsOf(), () => {}));
    await prune();
    assert.ok(existsSync(dir), 'it may belong to a write in flight');
    const old = new Date(Date.now() - 2 * H);
    utimesSync(dir, old, old);
    assert.equal((await prune()).removedDirs, 1);
    assert.ok(!existsSync(dir));
  });

  it('U3: a crash between the manifests and the directories leaves only orphans, which the next call removes', async () => {
    const lancedb = await import('@lancedb/lancedb');
    const c = await copy();
    const keep = [versions[4].version, versions.at(-1)!.version];
    const answers = async (): Promise<unknown[]> => {
      const db = await lancedb.connect(c.dir);
      const t = await db.openTable('chunks');
      const out: unknown[] = [];
      for (const v of keep) {
        await t.checkout(v);
        out.push([v, await t.countRows(), (await t.query().where(`id = 'r10'`).toArray()).length, (await t.search('common', 'fts', 'text').limit(5).toArray()).map((r: any) => r.id)]);
      }
      t.close(); db.close();
      return out;
    };
    const want = await answers();
    const dirs = dirsOf(c.table);
    const logs: string[] = [];
    const prune = () => withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: TINY }, () => pruneUnpinnedMain(c.store, manifestPinning(keep[0]), blobsOf(), (l) => logs.push(l), new Date(Date.now() + H)));
    setSideIndexCrashHook((p) => { if (p === 'after-main-prune-manifests') throw new Error('injected crash'); });
    try { await prune(); } finally { setSideIndexCrashHook(null); }
    assert.ok(logs.some((l) => l.includes('injected crash')), logs.join('\n'));
    assert.deepEqual(await versionsOf(c.store), keep, 'the manifests are gone');
    assert.deepEqual(dirsOf(c.table), dirs, 'the directories are not');
    assertNothingMissing(c.table);
    assert.deepEqual(await answers(), want);

    assert.ok((await prune()).removedDirs > 0);
    assertNothingMissing(c.table);
    const used = new Set(manifestsOf(c.table).flatMap((f) => readManifestIndexes(readFileSync(join(c.table, '_versions', f))).indexes.map((i) => i.uuid)));
    assert.deepEqual(dirsOf(c.table), [...used].sort());
    assert.deepEqual(await answers(), want);
  });

  it('U3: a failed fsync of _versions: a WARN, the result says why, no directory deleted', async () => {
    const c = await copy();
    const keep = versions.at(-1)!.version;
    const dirs = dirsOf(c.table);
    const logs: string[] = [];
    setSideIndexCrashHook((p) => { if (p === 'main-prune-fsync') throw new Error('injected fsync failure'); });
    let result;
    try {
      result = await withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: TINY }, () => pruneUnpinnedMain(c.store, manifestPinning(keep), blobsOf(), (l) => logs.push(l), new Date(Date.now() + H)));
    } finally { setSideIndexCrashHook(null); }
    assert.deepEqual(dirsOf(c.table), dirs);
    assert.match(result.skipped ?? '', /injected fsync failure/);
    assert.ok(logs.some((l) => l.startsWith('WARN side index: main prune') && l.includes('injected fsync failure')), logs.join('\n'));
  });

  it('U4: one line when something was removed, none when nothing was; an old main-prune skip record is dropped', async () => {
    const c = await copy();
    const keep = versions.at(-1)!.version;
    const store = new Map<string, unknown>([[SIDE_FOLD_SKIP_KEY, { 'main-prune': { at: new Date().toISOString(), reason: 'disk budget' } }]]);
    const logs: string[] = [];
    const prune = () => withEnv({ CODE_SEARCH_LANCE_RETENTION_HOURS: TINY }, () => pruneUnpinnedMain(c.store, manifestPinning(keep), blobsOf(store), (l) => logs.push(l), new Date(Date.now() + H)));
    const result = await prune();
    const removed = versions.map((v) => v.version).filter((v) => v !== keep);
    assert.equal(logs.length, 1, logs.join('\n'));
    assert.match(logs[0], new RegExp(`^side index: main prune: removed versions ${removed.join(',')} \\(${removed.length}\\), ${result.removedDirs} index directories \\(\\d+\\.\\d GB\\); kept ${keep} \\(published, prev, recent, latest, superseded < 1e-7 h\\); \\d+ ms$`));
    assert.ok(!store.has(SIDE_FOLD_SKIP_KEY));
    logs.length = 0;
    const again = await prune();
    assert.deepEqual([again.removedVersions, again.removedDirs], [[], 0]);
    assert.deepEqual(logs, []);
  });
});

const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000', CODE_SEARCH_LANCE_RETENTION_HOURS: TINY };

const manifestOf = async (f: KbFixture): Promise<SideManifest> => (await readSideManifest(f.storage().blobs))!;
const mainDir = (f: KbFixture): string => join(resolveVectorTarget(f.project, f.config).uri, 'chunks.lance');

async function openStore(f: KbFixture, tableName = 'chunks'): Promise<VectorStore> {
  const t = resolveVectorTarget(f.project, f.config);
  const store = new VectorStore(t.uri, t.storageOptions, t.cacheBudget, t.indexConfig, { tableName });
  await store.init();
  return store;
}
const mainVersions = async (f: KbFixture): Promise<number[]> => versionsOf(await openStore(f));

/** The main versions `m` pins: its own, `prev`'s and those of `recent`. */
const pinnedMain = (m: SideManifest): number[] =>
  [...new Set([m.main.version, ...(m.prev ? [m.prev.main.version] : []), ...(m.recent ?? []).map((r) => r.main.version)])].sort((a, b) => a - b);

/** The bytes of the given directories under `_indices` (default: all). */
function indexBytes(table: string, dirs = dirsOf(table)): number {
  return dirs.reduce((total, d) => total + readdirSync(join(table, '_indices', d), { recursive: true })
    .reduce((n: number, name) => { const s = statSync(join(table, '_indices', d, name as string)); return n + (s.isFile() ? s.size : 0); }, 0), 0);
}

const realNow = (): number => performance.timeOrigin + performance.now();

/** The simulated clock: see the header. `calls` records every optimize. */
async function simulatedClock(f: KbFixture): Promise<{
  calls: Array<{ table: string }>;
  at: (elapsedMs: number, body: () => Promise<void>) => Promise<void>;
  restore: () => void;
}> {
  const openBoth = async (body: (tbl: any) => Promise<void>): Promise<void> => {
    const t = resolveVectorTarget(f.project, f.config);
    const db = await (await import('@lancedb/lancedb')).connect(t.uri);
    for (const name of ['chunks', 'chunks_side']) {
      const tbl = await db.openTable(name);
      try { await body(tbl); } finally { tbl.close(); }
    }
    db.close();
  };
  let proto: any;
  await openBoth(async (tbl) => { proto = Object.getPrototypeOf(tbl); });
  const realList = proto.listVersions;
  const realOptimize = proto.optimize;
  const sim = { x: 0, offsets: new Map<string, number>() };
  const calls: Array<{ table: string }> = [];
  const offsetOf = (tbl: { name: string }, version: number): number => {
    const k = `${tbl.name}@${version}`;
    if (!sim.offsets.has(k)) sim.offsets.set(k, sim.x);
    return sim.offsets.get(k)!;
  };
  proto.listVersions = async function (this: { name: string }) {
    const vs: Array<{ version: number; timestamp: Date }> = await realList.call(this);
    return vs.map((v) => ({ ...v, timestamp: new Date(new Date(v.timestamp).getTime() + offsetOf(this, v.version)) }));
  };
  proto.optimize = async function (this: { name: string }, opts?: { cleanupOlderThan?: Date }) {
    calls.push({ table: this.name });
    if (!opts?.cleanupOlderThan) return realOptimize.call(this, opts);
    const vs: Array<{ version: number; timestamp: Date }> = await realList.call(this);
    const kept = vs
      .map((v) => ({ real: new Date(v.timestamp).getTime(), sim: new Date(v.timestamp).getTime() + offsetOf(this, v.version) }))
      .filter((v) => v.sim >= opts.cleanupOlderThan!.getTime());
    const realCutoff = kept.length > 0 ? Math.min(...kept.map((v) => v.real)) - 1 : realNow() + 1000;
    return realOptimize.call(this, { ...opts, cleanupOlderThan: new Date(realCutoff + (Date.now() - realNow())) });
  };
  const prime = (): Promise<void> => openBoth(async (tbl) => { await tbl.listVersions(); });
  await prime();
  return {
    calls,
    at: async (elapsedMs, body) => {
      await prime(); // every version so far was created at the previous elapsed time
      sim.x = elapsedMs;
      mock.timers.enable({ apis: ['Date'], now: realNow() + elapsedMs });
      try { await body(); } finally { mock.timers.reset(); await prime(); }
    },
    restore: () => { proto.listVersions = realList; proto.optimize = realOptimize; },
  };
}

/** G1 bootstrap, G2 side run, then a fold-in (G3). */
async function foldIn(f: KbFixture): Promise<{ g2: SideManifest; g3: SideManifest }> {
  f.repo('r0', { 'src/a.ts': fn('alpha') + fn('beta'), 'src/b.ts': fn('gamma') });
  f.repo('r1', { 'src/c.ts': fn('delta') });
  f.repo('r2', { 'src/k.ts': fn('untouched') }); // stays in main throughout
  await f.index();
  f.write('r0', 'src/a.ts', fn('alphaTwo') + fn('beta'));
  f.commit('r0');
  await f.index();
  const g2 = await manifestOf(f);
  f.write('r0', 'src/b.ts', fn('gammaTwo'));
  f.commit('r0');
  await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
  const g3 = await manifestOf(f);
  assert.equal(g3.foldEpoch, g2.foldEpoch + 1, 'the third run is a fold-in');
  return { g2, g3 };
}

async function change(f: KbFixture, repo: string, file: string, name: string): Promise<void> {
  f.write(repo, file, fn(name));
  f.commit(repo);
  await f.index();
}

const noDebtFields = (m: SideManifest): void => {
  for (const k of ['mainPruneAfter', 'mainPruneVersion', 'mainPruneVersionTime']) assert.ok(!(k in m), `generation ${m.generation} has no ${k}`);
};
const removedLine = (f: KbFixture): boolean => f.log().some((l) => /^side index: main prune: removed versions /.test(l));

describe('side index: a run prunes main to what is published', () => {
  it('I1 + I3: after a fold-in, later runs drop each version once no manifest pins it, without optimizing main; the time-based cleanup and rollback of an older build still work', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const { g2, g3 } = await foldIn(f);
      const m0 = g2.main.version; // the pre-fold main version
      assert.equal(g3.prev!.main.version, m0);
      noDebtFields(g3);
      assert.ok(removedLine(f), f.log().join('\n'));
      assert.deepEqual(await mainVersions(f), pinnedMain(g3), 'the fold-in\'s intermediate versions are gone; the pre-fold one stays while pinned');
      const E = H + g3.recent!.at(-1)!.measuredMs; // 1 h + M (+ R, here nothing)

      const lancedb = await import('@lancedb/lancedb');
      const db = await lancedb.connect(resolveVectorTarget(f.project, f.config).uri);
      const reader = async (version: number): Promise<{ table: any; rows: number }> => {
        const table = await db.openTable('chunks');
        await table.checkout(version);
        return { table, rows: await table.countRows() };
      };
      /** A reader of the published snapshot `m` (main and side). `check`: it still reads it, through both indexes. */
      const holdSnapshot = async (m: SideManifest, newName: string): Promise<{ check: () => Promise<void> }> => {
        const main = await reader(m.main.version);
        const side = await db.openTable('chunks_side');
        await side.checkout(m.side.version);
        const sideRows = await side.countRows();
        const find = (table: any, q: string): Promise<unknown[]> => table.search(q, 'fts', 'contextualizedContent').limit(5).toArray();
        return {
          check: async () => {
            assert.deepEqual([await main.table.countRows(), await side.countRows()], [main.rows, sideRows]);
            assert.ok((await find(main.table, 'number')).length > 0);
            assert.ok((await find(side, newName)).length > 0, `${newName} found in the held snapshot`);
            main.table.close(); side.close();
          },
        };
      };
      const clock = await simulatedClock(f);
      const mainOptimizes = (): number => clock.calls.filter((c) => c.table === 'chunks').length;
      try {
        await clock.at(E + 60_000, () => change(f, 'r0', 'src/a.ts', 'alphaThree'));
        const g4 = await manifestOf(f);
        assert.ok(removedLine(f), f.log().join('\n'));
        assert.ok(!(await mainVersions(f)).includes(m0), 'the pre-fold version left prev and recent: gone');
        assert.deepEqual(await mainVersions(f), pinnedMain(g4));
        assert.ok((await mainVersions(f)).includes(g3.main.version), 'the previous main version stays');

        await clock.at(E + 30 * 60_000, () => change(f, 'r1', 'src/c.ts', 'deltaTwo'));
        const g5 = await manifestOf(f);
        assert.ok((await mainVersions(f)).includes(g3.main.version), 'still inside its recent window');
        assert.deepEqual(await mainVersions(f), pinnedMain(g5));
        const prevReader = await holdSnapshot(g5, 'deltaTwo'); // the run below makes it m.prev

        await clock.at(2 * E + 15 * 60_000, () => change(f, 'r0', 'src/b.ts', 'gammaThree'));
        const g6 = await manifestOf(f);
        const after = await mainVersions(f);
        assert.ok(!after.includes(g3.main.version), 'past its recent window');
        assert.deepEqual(after, pinnedMain(g6));
        assert.equal(g6.prev!.main.version, g5.main.version);
        const current = await holdSnapshot(g6, 'gammaThree');
        await prevReader.check();
        await current.check();
        for (const q of ['gammaThree', 'alphaThree', 'deltaTwo']) assert.ok((await f.search(q)).length > 0, `${q} found`);
        assert.equal(mainOptimizes(), 0, 'no optimize of main outside the fold-in');
        for (const m of [g4, g5, g6]) noDebtFields(m);

        // _indices holds exactly what the pinned versions read.
        const table = mainDir(f);
        const used = new Set(after.flatMap((v) => readManifestIndexes(readFileSync(manifestPath(table, v))).indexes.map((i) => i.uuid)));
        assert.deepEqual(dirsOf(table), [...used].sort());
        assert.equal(indexBytes(table), indexBytes(table, [...used]));

        clock.restore();

        // I3: the older builds' cleanup (pruneVersions) and rollback work on the gaps.
        const rows = async (): Promise<string[][]> => Promise.all(after.map(async (v) => {
          const r = await reader(v);
          const out = (await allRows(r.table)).map(rowDigest).sort();
          r.table.close();
          return out;
        }));
        const want = await rows();
        const [main, side] = [await openStore(f), await openStore(f, 'chunks_side')];
        const logs: string[] = [];
        assert.equal(await pruneVersions([main], g6, 0, (l) => logs.push(l)), true, logs.join('\n'));
        await rollbackToManifest(main, side, g6, f.storage().blobs, (l) => logs.push(l));
        assert.ok(logs.some((l) => /rolled back chunks /.test(l)), logs.join('\n'));
        assert.deepEqual(await rows(), want);
      } finally { clock.restore(); db.close(); }
    }));
  });

  it('I6: the bootstrap publish prunes nothing (a reader may still hold the version from before the run); the next publish does', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      await withEnv({ CODE_SEARCH_SIDE_INDEX: undefined, CODE_SEARCH_LANCE_RETENTION_HOURS: undefined }, async () => {
        f.repo('r0', { 'src/a.ts': fn('alpha') });
        f.repo('r1', { 'src/k.ts': fn('untouched') });
        await f.index();
        await change(f, 'r0', 'src/a.ts', 'alphaTwo');
      });
      const [versions, dirs] = [await mainVersions(f), dirsOf(mainDir(f))];
      await change(f, 'r0', 'src/a.ts', 'alphaThree');
      assert.equal((await manifestOf(f)).prev, null, 'the run bootstrapped the side index');
      const after = await mainVersions(f);
      assert.deepEqual(after.filter((v) => versions.includes(v)), versions, 'every earlier version stays');
      const left = dirsOf(mainDir(f));
      assert.deepEqual(dirs.filter((d) => !left.includes(d)), [], 'every index directory stays');
      assert.ok(!removedLine(f), f.log().join('\n'));

      await change(f, 'r0', 'src/a.ts', 'alphaFour');
      assert.deepEqual(await mainVersions(f), pinnedMain(await manifestOf(f)));
    }));
  });

  it('I2: a manifest with the old debt fields: they are ignored and dropped, and the prune runs', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const { g2, g3 } = await foldIn(f);
      const debt = { mainPruneAfter: new Date(Date.now() - 60_000).toISOString(), mainPruneVersion: g2.main.version, mainPruneVersionTime: g2.main.versionTime };
      const setDebt = async (): Promise<void> => writeSideManifest(f.storage().blobs, { ...(await manifestOf(f)), ...debt } as SideManifest);
      await setDebt();
      await change(f, 'r1', 'src/c.ts', 'deltaTwo');
      const g4 = await manifestOf(f);
      assert.equal(g4.generation, g3.generation + 1);
      noDebtFields(g4);
      assert.deepEqual(await mainVersions(f), pinnedMain(g4));

      // A quarantine-only write spreads the manifest it read, fields and all.
      await setDebt();
      const proto = Object.getPrototypeOf((await openStore(f)).rawTable());
      const realAdd = proto.add;
      proto.add = function (this: { name: string }, data: any, ...rest: unknown[]) {
        return realAdd.call(this, this.name === 'chunks_side' ? data.map((r: any) => ({ ...r, content: `${r.content} /*corrupt*/` })) : data, ...rest);
      };
      try { await change(f, 'r1', 'src/c.ts', 'deltaThree'); } finally { proto.add = realAdd; }
      const q = await manifestOf(f);
      assert.equal(q.generation, g4.generation, 'nothing published');
      assert.ok(q.quarantine?.r1 && 'mainPruneAfter' in q);
      await f.index();
      const g5 = await manifestOf(f);
      assert.equal(g5.generation, g4.generation + 1);
      noDebtFields(g5);
      assert.deepEqual(await mainVersions(f), pinnedMain(g5));
      assert.ok((await f.search('deltaThree')).length > 0);
    }));
  });

  it('I4: the fold-in\'s optimize keeps the unverified files of versions deleted by hand until LanceDB\'s 7 days', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      f.repo('r0', { 'src/a.ts': fn('alpha') });
      f.repo('r1', { 'src/k.ts': fn('untouched') }); // stays in main
      await f.index();
      f.write('r0', 'src/a.ts', fn('alphaTwo'));
      f.commit('r0');
      await f.index();
      const g = await manifestOf(f);
      // A data file only a hand-deleted version read: rows added to main and deleted again, unpublished.
      const table = mainDir(f);
      const main = (await openStore(f)).rawTable();
      const dataFiles = (): string[] => readdirSync(join(table, 'data'));
      const before = dataFiles();
      await main.add(await main.query().limit(1).toArrow());
      const added = await main.version();
      const [orphan] = dataFiles().filter((n) => !before.includes(n));
      await main.delete(`id IN (${(await main.query().select(['id']).toArray()).map((r: any) => `'${r.id}'`).join(',')})`);
      rmSync(manifestPath(table, added));
      const old = new Date(Date.now() - 10 * H);
      utimesSync(join(table, 'data', orphan), old, old);

      const proto = Object.getPrototypeOf(main);
      const real = proto.optimize;
      const calls: Array<{ table: string; cleanupOlderThan?: Date; deleteUnverified?: boolean }> = [];
      proto.optimize = function (this: { name: string }, opts?: { cleanupOlderThan?: Date; deleteUnverified?: boolean }) {
        calls.push({ table: this.name, ...opts });
        return real.call(this, opts);
      };
      try {
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => change(f, 'r0', 'src/a.ts', 'alphaThree'));
      } finally { proto.optimize = real; }
      assert.equal((await manifestOf(f)).foldEpoch, g.foldEpoch + 1, 'the run is a fold-in');
      const [fold, ...more] = calls.filter((c) => c.table === 'chunks');
      assert.equal(more.length, 0);
      assert.equal(fold.deleteUnverified, undefined, 'another process may have a write in flight');
      const oldestPin = Math.min(...[g.main, g.side, g.prev!.main, g.prev!.side, ...g.recent!.flatMap((r) => [r.main, r.side])].map((v) => Date.parse(v.versionTime)));
      const late = oldestPin - H - fold.cleanupOlderThan!.getTime(); // foldPruneCutoff: less the measured time too
      assert.ok(late >= 0 && late < 60_000, `the cutoff is ${late} ms before the oldest pinned version less 1 h`);
      assert.ok(existsSync(join(table, 'data', orphan)), 'the orphan data file is younger than 7 days: kept');
      assert.ok((await f.search('alphaThree')).length > 0);
    }));
  });

  it('I5: a quiet run prunes; with the flag off the prune is never called', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      await foldIn(f);
      const real = VectorStore.prototype.datasetDir; // only the prune asks for it
      let calls = 0;
      VectorStore.prototype.datasetDir = function (this: VectorStore) { calls++; return real.call(this); };
      try {
        const orphan = join(mainDir(f), '_indices', '00000000-0000-4000-8000-000000000000');
        mkdirSync(orphan);
        const old = new Date(Date.now() - H);
        utimesSync(orphan, old, old);
        const before = await manifestOf(f);
        await f.index();
        assert.equal((await manifestOf(f)).generation, before.generation, 'a quiet run');
        assert.equal(calls, 1);
        assert.ok(!existsSync(orphan));

        calls = 0;
        await withEnv({ CODE_SEARCH_SIDE_INDEX: undefined }, async () => {
          await change(f, 'r1', 'src/c.ts', 'deltaOff'); // retires the side index
          await change(f, 'r1', 'src/c.ts', 'deltaStillOff');
        });
        assert.equal(calls, 0);
      } finally { VectorStore.prototype.datasetDir = real; }
    }));
  });
});
