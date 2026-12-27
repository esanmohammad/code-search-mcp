/**
 * The set-based prune of main (side-index/rollback.ts, pruneUnpinnedMain):
 * main keeps the versions a published manifest pins, the latest, and those
 * superseded less than the retention window ago; the index directories no
 * remaining version reads go with the others. It writes nothing to the table.
 * U1-U4 drive the function on a real small table through its `now` argument.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SideManifest } from '../side-index/manifest.js';
import { SIDE_FOLD_SKIP_KEY, setSideIndexCrashHook } from '../side-index/manifest.js';
import { pruneUnpinnedMain } from '../side-index/rollback.js';
import { readManifestIndexes, setManifestParseHook, v2ManifestName } from '../side-index/lance-manifest.js';
import { VectorStore } from '../vector-store.js';
import { tempRoot } from './_side-model.js';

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
