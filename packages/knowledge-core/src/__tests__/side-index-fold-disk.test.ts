/**
 * Fold-in disk: a fold-in runs ONE optimize of
 * main (with the prune cutoff inside it), none after the publish; it waits for
 * the disk budget, which counts what the prune of unpinned versions freed.
 * Search results are those of the old path (zero-stale, recall).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getRetriever, readSideManifest, sideIndexFoldDue, sideIndexStatus, VectorStore } from '@esankhan3/anvil-knowledge-core';
import type { CodeChunk, SideManifest } from '@esankhan3/anvil-knowledge-core';
import { resolveVectorTarget } from '../storage/resolve.js';
import { smallFragmentBytes } from '../vector-store.js';
import { foldSideIntoMain } from '../side-index/fold-in.js';
import { foldPruneCutoff, NO_PRUNE, pinnedVersionOf, pruneVersions } from '../side-index/rollback.js';
import { readManifestIndexes, v2ManifestName } from '../side-index/lance-manifest.js';
import { FOLD_DISK_FACTOR, FOLD_DISK_MARGIN, PRUNE_DISK_FACTOR, diskNeed, mainDiskBudget, setFreeBytesHook } from '../side-index/disk-budget.js';
import { SIDE_FOLD_SKIP_KEY, writeSideManifest } from '../side-index/manifest.js';
import { retireSideIndexIfPresent } from '../side-index/side-run.js';
import { maintainVectorIndex } from '../vector-index-maintenance.js';
import { DIMS, makeRng, tempRoot } from './_side-model.js';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const H = 3_600_000;
const SIDE_ENV = { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000', CODE_SEARCH_LANCE_RETENTION_HOURS: '0.0000001' };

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

const manifestOf = async (f: KbFixture): Promise<SideManifest> => (await readSideManifest(f.storage().blobs))!;

async function openMain(f: KbFixture): Promise<VectorStore> {
  const t = resolveVectorTarget(f.project, f.config);
  const main = new VectorStore(t.uri, t.storageOptions, t.cacheBudget, t.indexConfig);
  await main.init();
  return main;
}

/** Record every Table.optimize (table name and cutoff) until restored. */
async function spyOptimize(f: KbFixture): Promise<{ calls: Array<{ table: string; cutoff?: Date }>; restore: () => void }> {
  const t = resolveVectorTarget(f.project, f.config);
  const db = await (await import('@lancedb/lancedb')).connect(t.uri);
  const probe = await db.openTable('chunks');
  const proto = Object.getPrototypeOf(probe);
  probe.close(); db.close();
  const real = proto.optimize;
  const calls: Array<{ table: string; cutoff?: Date }> = [];
  proto.optimize = function (this: { name: string }, opts?: { cleanupOlderThan?: Date }) {
    calls.push({ table: this.name, cutoff: opts?.cleanupOlderThan });
    return real.call(this, opts);
  };
  return { calls, restore: () => { proto.optimize = real; } };
}

/** G1 bootstrap, G2 a side run, G3 (a further side run, if `extra`), then a fold-in. Returns the manifest before the fold-in. */
async function historyUntilFold(f: KbFixture, extra = 0): Promise<SideManifest> {
  f.repo('r0', { 'src/a.ts': fn('alpha') + fn('beta'), 'src/b.ts': fn('gamma') });
  f.repo('r1', { 'src/c.ts': fn('delta') });
  await f.index();
  f.write('r0', 'src/a.ts', fn('alphaTwo') + fn('beta'));
  f.commit('r0');
  await f.index();
  for (let i = 0; i < extra; i++) {
    f.write('r1', 'src/c.ts', fn(`delta${i}x`));
    f.commit('r1');
    await f.index();
  }
  return manifestOf(f);
}

const indexBytes = (files: Map<string, number>, only?: (p: string) => boolean): number =>
  [...files].filter(([p]) => p.startsWith('_indices/') && (!only || only(p))).reduce((a, [, s]) => a + s, 0);

describe('fold-in disk: one optimize of main, none after the publish', () => {
  it('a fold-in runs exactly one main optimize, with a cutoff older than every pinned version, and writes at most 2x the index bytes plus the small-fragment data', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const g = await historyUntilFold(f, 1);
      const main0 = await openMain(f);
      const before = (await main0.datasetFiles())!;
      const footprint = (await main0.optimizeFootprint())!;
      const spy = await spyOptimize(f);
      try {
        f.write('r0', 'src/b.ts', fn('gammaTwo'));
        f.commit('r0');
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
      } finally { spy.restore(); }
      const g2 = await manifestOf(f);
      assert.equal(g2.foldEpoch, g.foldEpoch + 1, 'the run is a fold-in');

      const mainCalls = spy.calls.filter((c) => c.table === 'chunks');
      assert.equal(mainCalls.length, 1, `one optimize of main in a fold-in (got ${mainCalls.length})`);
      assert.ok(mainCalls[0].cutoff, 'it carries the prune cutoff');
      const pinned = [g.main.versionTime, g.side.versionTime, g.prev?.main.versionTime, g.prev?.side.versionTime,
        ...(g.recent ?? []).flatMap((r) => [r.main.versionTime, r.side.versionTime])].filter(Boolean).map((x) => Date.parse(x!));
      for (const p of pinned) assert.ok(mainCalls[0].cutoff!.getTime() <= p - H, `the cutoff is at least 1 h older than a pinned version`);
      assert.ok(mainCalls[0].cutoff!.getTime() > 0, 'a real cutoff, not NO_PRUNE');

      const after = (await (await openMain(f)).datasetFiles())!;
      const slack = 256 * 1024; // version manifests, transactions and the fold's few new rows
      let wrote = 0;
      let wroteIndexes = 0;
      for (const [p, s] of after) if (!before.has(p)) { wrote += s; if (p.startsWith('_indices/')) wroteIndexes += s; }
      // On a fixture of a few KB every index carries fixed per-file overhead (delta index, metadata), hence the slack.
      assert.ok(wroteIndexes <= FOLD_DISK_FACTOR * footprint.indexBytes + slack, `index bytes written ${wroteIndexes} <= ${FOLD_DISK_FACTOR} x ${footprint.indexBytes} + slack`);
      assert.ok(wrote <= FOLD_DISK_FACTOR * footprint.indexBytes + footprint.smallFragmentBytes + slack, `bytes written ${wrote} <= 2 x index + small-fragment data (${footprint.smallFragmentBytes}) + slack`);
      assert.ok(indexBytes(before) > 0);
    }));
  });

  it('the pinned versions (g, prev, recent) stay readable after the fold-in, even when the optimize prunes 30 minutes later than asked', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const g = await historyUntilFold(f, 2);
      assert.ok((g.recent ?? []).length >= 1 && g.prev, 'the history has prev and recent versions');
      const spy = await spyOptimize(f);
      const proto = (await (async () => {
        const tg = resolveVectorTarget(f.project, f.config);
        const db = await (await import('@lancedb/lancedb')).connect(tg.uri);
        const probe = await db.openTable('chunks');
        const p = Object.getPrototypeOf(probe);
        probe.close(); db.close();
        return p;
      })());
      const spied = proto.optimize;
      proto.optimize = function (this: unknown, opts?: { cleanupOlderThan?: Date }) {
        return spied.call(this, opts?.cleanupOlderThan ? { ...opts, cleanupOlderThan: new Date(opts.cleanupOlderThan.getTime() + 30 * 60_000) } : opts);
      };
      try {
        f.write('r0', 'src/b.ts', fn('gammaTwo'));
        f.commit('r0');
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
      } finally { proto.optimize = spied; spy.restore(); }
      assert.equal((await manifestOf(f)).foldEpoch, g.foldEpoch + 1);

      const tg = resolveVectorTarget(f.project, f.config);
      const db = await (await import('@lancedb/lancedb')).connect(tg.uri);
      const pins: Array<[string, number]> = [
        ['chunks', g.main.version], ['chunks_side', g.side.version],
        ['chunks', g.prev!.main.version], ['chunks_side', g.prev!.side.version],
        ...(g.recent ?? []).flatMap((r): Array<[string, number]> => [['chunks', r.main.version], ['chunks_side', r.side.version]]),
      ];
      for (const [name, version] of pins) {
        const tbl = await db.openTable(name);
        await tbl.checkout(version);
        assert.ok((await tbl.countRows()) >= 0, `${name}@${version} reads`);
        tbl.close();
      }
      db.close();
      assert.ok((await f.search('gammaTwo')).length > 0);
    }));
  });

  it('foldPruneCutoff: older than every pinned version, else nothing is pruned (logged)', () => {
    const at = (ms: number): string => new Date(ms).toISOString();
    const now = new Date('2026-12-15T22:00:00Z');
    const m = {
      main: { version: 5, versionTime: at(now.getTime() - 10 * 60_000) }, side: { version: 5, versionTime: at(now.getTime() - 9 * 60_000) },
      prev: { main: { version: 3, versionTime: at(now.getTime() - 30 * 60_000) }, side: { version: 4, versionTime: at(now.getTime() - 40 * 60_000) } },
    } as unknown as SideManifest;
    const logs: string[] = [];
    const ok = foldPruneCutoff(m, now, 120_000, (l) => logs.push(l));
    assert.equal(ok.getTime(), now.getTime() - H - H - 120_000, 'now - retention 1 h, less 1 h and the measured time');
    assert.equal(logs.length, 0);
    // A negative measured time would put the cutoff later than a pinned version: refused.
    assert.equal(foldPruneCutoff(m, now, -3 * H, (l) => logs.push(l)), NO_PRUNE);
    assert.match(logs[0], /fold-in's prune is skipped/);
    const bad = { ...m, side: { version: 5, versionTime: 'garbage' } } as unknown as SideManifest;
    assert.equal(foldPruneCutoff(bad, now, 0, (l) => logs.push(l)), NO_PRUNE);
    assert.equal(logs.length, 2);
  });
});

describe('fold-in disk: search after the fold-in (zero-stale)', () => {
  it('match, phrase and vector queries return the folded rows; deleted rows never come back', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      f.repo('r0', { 'src/a.ts': fn('alpha') + fn('betaGone'), 'src/b.ts': fn('gamma') });
      f.repo('r1', { 'src/c.ts': fn('delta') });
      await f.index();
      f.write('r0', 'src/a.ts', fn('alphaFolded') + fn('alpha'));
      f.commit('r0');
      await f.index(); // a side run: alphaFolded is in the side
      const g = await manifestOf(f);
      assert.ok(g.side.rows > 0);
      f.write('r1', 'src/c.ts', fn('deltaFolded'));
      f.commit('r1');
      await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index()); // the fold-in
      const g2 = await manifestOf(f);
      assert.equal(g2.foldEpoch, g.foldEpoch + 1);

      const main = await openMain(f);
      // Phrase search sees only indexed rows: the fold-in's optimize must have indexed the moved rows.
      const phrase = await main.phraseSearch('const alphaFoldedSum');
      assert.ok(phrase.some((r) => r.chunk.content.includes('alphaFolded')), 'phrase query finds a folded row');
      const match = await main.fullTextSearch('alphaFolded');
      assert.ok(match.some((r) => r.chunk.content.includes('alphaFolded')), 'match query finds a folded row');
      assert.ok(!(await main.fullTextSearch('betaGone')).some((r) => r.chunk.content.includes('betaGone')), 'a deleted row is not returned by main');

      const r = await getRetriever(f.project, f.config);
      for (const mode of ['bm25', 'vector'] as const) {
        const got = (await r.retrieve('alphaFolded deltaFolded', { mode })).chunks.map((c) => c.chunk.content).join('\n');
        assert.ok(got.includes('alphaFolded') && got.includes('deltaFolded'), `${mode}: both folded rows are returned`);
        assert.ok(!got.includes('betaGone'), `${mode}: a deleted row is never returned`);
      }
    }));
  });
});

// ---------------------------------------------------------------------------
// Recall: the one-optimize fold-in leaves the same index as the old path
// ---------------------------------------------------------------------------

describe('fold-in disk: recall@10', () => {
  it('equals the old two-optimize path, and matches an exact scan when every partition is probed', async () => {
    const rng = makeRng(20261215);
    const root = tempRoot('fold-disk-recall');
    try {
      const mk = (i: number): CodeChunk & { embedding: number[] } => {
        const content = `function f${i}() { return ${i}; } // ${i % 9}`;
        return {
          id: `row-${i}`, filePath: `src/m${i % 30}.ts`, repoName: `repo-${i % 5}`, project: 'p', startLine: i, endLine: i + 1,
          content, contextPrefix: '', contextualizedContent: content, language: 'typescript', entityType: 'function',
          entityName: `f${i}`, tokens: 8, imports: [], exports: [],
          embedding: Array.from({ length: DIMS }, () => rng.next() * 2 - 1),
        };
      };
      const baseRows = Array.from({ length: 1200 }, (_, i) => mk(i));
      const sideRows = Array.from({ length: 60 }, (_, i) => mk(5000 + i));
      const vectors = new Map([...baseRows, ...sideRows].map((r) => [r.id, r.embedding]));

      const dir = join(root, 'a');
      const build = async (uri: string): Promise<{ main: VectorStore; side: VectorStore }> => {
        const main = new VectorStore(uri);
        await main.init();
        const side = new VectorStore(uri, undefined, undefined, undefined, { tableName: 'chunks_side' });
        await side.init();
        return { main, side };
      };
      const first = await build(dir);
      await first.main.addChunks(baseRows);
      await first.main.ensureScalarIndexes();
      assert.equal((await first.main.ensureVectorIndex({ minRows: 100 })).status, 'built');
      await first.side.createEmptyTable(await first.main.rawTable().schema());
      await first.side.addChunks(sideRows);
      await first.side.ensureScalarIndexes();
      const copy = join(root, 'b');
      cpSync(dir, copy, { recursive: true });

      const manifestFor = async (main: VectorStore, side: VectorStore): Promise<SideManifest> => ({
        format: 1, generation: 1, publishedAt: new Date().toISOString(),
        main: { ...(await pinnedVersionOf(main.rawTable())), rows: await main.rawTable().countRows(), deletedRows: 0 },
        side: { ...(await pinnedVersionOf(side.rawTable())), rows: await side.rawTable().countRows() },
        prev: null, commits: {}, foldEpoch: 0, lastFoldAt: null, vectorIndex: null, blocked: {},
      }) as SideManifest;
      const blobs = { getJson: async () => null, putJson: async () => {}, delete: async () => {}, exists: async () => false } as any;

      // New path: one optimize with the cutoff inside the fold-in.
      const a = await build(dir);
      const ga = await manifestFor(a.main, a.side);
      const optimizeCalls: string[] = [];
      const realA = a.main.rawTable().optimize.bind(a.main.rawTable());
      a.main.rawTable().optimize = (o: unknown) => { optimizeCalls.push('a'); return realA(o); };
      await foldSideIntoMain({ main: a.main, side: a.side, g: ga, blobs, heavy: false, retrainBackoff: true, writesStarted: Date.now(), log: () => {} });
      assert.equal(optimizeCalls.length, 1);

      // Old path: the fold's optimize without a prune, then the post-publish prune (another optimize).
      const b = await build(copy);
      const gb = await manifestFor(b.main, b.side);
      const sideAt = await b.side.openTableAt(gb.side.version);
      const rows = (await sideAt.query().toArray()).map((r: any) => ({ ...r, vector: Array.from(r.vector as ArrayLike<number>) }));
      await b.main.rawTable().add(rows);
      await b.main.optimizeIndexes({ cleanupOlderThan: NO_PRUNE });
      await b.side.rawTable().delete('true');
      await b.main.rawTable().optimize({ cleanupOlderThan: new Date(Date.now() - 1000) });

      assert.equal(await a.main.rawTable().countRows(), 1260);
      assert.equal(await b.main.rawTable().countRows(), 1260);
      const stateA = (await a.main.vectorIndexState())!;
      assert.equal(stateA.index?.numUnindexedRows, 0, 'every folded row is in the vector index');

      const dist = (u: number[], v: number[]): number => u.reduce((s, x, i) => s + (x - v[i]) ** 2, 0);
      const exactTop = (q: number[]): string[] => [...vectors].sort((x, y) => dist(q, x[1]) - dist(q, y[1])).slice(0, 10).map(([id]) => id);
      const partitions = (await a.main.vectorIndexState()) && Math.round(Math.sqrt(1200));
      let recallA = 0;
      let recallB = 0;
      const Q = 40;
      for (let i = 0; i < Q; i++) {
        const q = Array.from({ length: DIMS }, () => rng.next() * 2 - 1);
        const truth = new Set(exactTop(q));
        const idsA = await a.main.vectorSearchIds(q, 10);
        const idsB = await b.main.vectorSearchIds(q, 10);
        assert.deepEqual(idsA, idsB, 'the same top 10 as the old path');
        recallA += idsA.filter((id) => truth.has(id)).length / 10;
        recallB += idsB.filter((id) => truth.has(id)).length / 10;
        const all = await a.main.vectorSearchIds(q, 10, partitions as number);
        assert.deepEqual(new Set(all), truth, 'all partitions probed = the exact top 10');
        assert.deepEqual(await a.main.vectorSearchExactIds(q, 10), exactTop(q));
      }
      assert.equal(recallA / Q, recallB / Q, `recall@10 ${recallA / Q} equals the old path's ${recallB / Q}`);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

// ---------------------------------------------------------------------------
// The disk budget
// ---------------------------------------------------------------------------

describe('fold-in disk: disk budget', () => {
  it('smallFragmentBytes: one fragment under the target is all the data; full fragments are not counted', () => {
    const st = (n: number, rows: number, lens: Partial<Record<'p25' | 'p50' | 'p75' | 'p99' | 'max', number>>) => ({
      totalBytes: 1000, numRows: rows,
      fragmentStats: { numFragments: n, lengths: { p25: 0, p50: 0, p75: 0, p99: 0, max: 0, ...lens } },
    });
    assert.equal(smallFragmentBytes(st(1, 900_000, { p25: 900_000, p50: 900_000, p75: 900_000, p99: 900_000, max: 900_000 })), 1000);
    // Two full fragments and a tail of 100 rows: the tail's share (and a bound from the percentiles).
    const T = 1_048_576;
    const bytes = smallFragmentBytes(st(3, 2 * T + 100, { p25: 100, p50: T, p75: T, p99: T, max: T }));
    assert.ok(bytes <= 1000 * 0.001 + 1 && bytes >= 1, `a tail of 100 rows out of 2M+: ${bytes} bytes`);
    assert.equal(smallFragmentBytes(st(0, 0, {})), 0);
  });

  it('need = (factor x index bytes + small-fragment bytes) + 10 %; CODE_SEARCH_FOLD_DISK_FACTOR overrides the factor', async () => {
    const main = { optimizeFootprint: async () => ({ dir: '/x', indexBytes: 1000, smallFragmentBytes: 500 }) } as unknown as VectorStore;
    try {
      setFreeBytesHook(async () => 10_000);
      const b = (await mainDiskBudget(main))!;
      assert.equal(b.needBytes, Math.ceil((FOLD_DISK_FACTOR * 1000 + 500) * (1 + FOLD_DISK_MARGIN)));
      assert.equal(b.ok, true);
      assert.equal((await mainDiskBudget(main, 'main-prune'))!.needBytes, Math.ceil((PRUNE_DISK_FACTOR * 1000 + 500) * 1.1), 'a prune never retrains: one index copy');
      setFreeBytesHook(async () => b.needBytes - 1);
      assert.equal((await mainDiskBudget(main))!.ok, false);
      setFreeBytesHook(async () => b.needBytes);
      assert.equal((await mainDiskBudget(main))!.ok, true);
      await withEnv({ CODE_SEARCH_FOLD_DISK_FACTOR: '4' }, async () => {
        assert.equal((await mainDiskBudget(main))!.needBytes, Math.ceil((4 * 1000 + 500) * 1.1));
      });
    } finally { setFreeBytesHook(null); }
  });

  it('short of disk the fold-in is skipped with a WARN and a status field, searches keep serving main + side, and the next run with space folds', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const g = await historyUntilFold(f, 0);
      try {
        setFreeBytesHook(async () => 0);
        f.write('r0', 'src/b.ts', fn('gammaSkipped'));
        f.commit('r0');
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
        const g1 = await manifestOf(f);
        assert.equal(g1.foldEpoch, g.foldEpoch, 'no fold-in');
        assert.equal(g1.generation, g.generation + 1, 'the run still published its side run');
        assert.ok(g1.side.rows > 0);
        assert.ok(f.log().some((l) => /WARN side index: fold-in skipped: disk budget \(need [\d.]+ GB, free [\d.]+ GB\)/.test(l)), f.log().join('\n'));
        const status = await withEnv({ CODE_SEARCH_SIDE_INDEX: '1' }, () => sideIndexStatus(f.project, f.config)) as { lastSkip?: { at: string; kind: string; reason: string } };
        assert.equal(status.lastSkip?.kind, 'fold-in');
        assert.match(status.lastSkip!.reason, /disk budget/);
        assert.ok(Date.parse(status.lastSkip!.at) > 0);
        assert.ok(await f.storage().blobs.exists(SIDE_FOLD_SKIP_KEY));
        assert.ok((await f.search('gammaSkipped')).length > 0, 'a row still in the side is found');
        assert.ok((await f.search('alphaTwo')).length > 0);
      } finally { setFreeBytesHook(null); }

      f.write('r1', 'src/c.ts', fn('deltaAfter'));
      f.commit('r1');
      await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
      const g2 = await manifestOf(f);
      assert.equal(g2.foldEpoch, g.foldEpoch + 1, 'with space the fold-in runs');
      assert.ok(!(await f.storage().blobs.exists(SIDE_FOLD_SKIP_KEY)), 'the skip record is gone');
      const status2 = await withEnv({ CODE_SEARCH_SIDE_INDEX: '1' }, () => sideIndexStatus(f.project, f.config)) as { lastSkip?: unknown };
      assert.equal(status2.lastSkip, undefined);
      for (const q of ['gammaSkipped', 'deltaAfter', 'alphaTwo']) assert.ok((await f.search(q)).length > 0, `${q} found after the fold-in`);
    }));
  });
});

// ---------------------------------------------------------------------------
// Live index bytes, prune before fold, retire, WARN once
// ---------------------------------------------------------------------------

const GB = 1024 ** 3;

describe('fold-in disk: live index bytes only', () => {
  it('a pinned pre-optimize copy of the indexes is not counted, and every directory counted is one the current version needs', async () => {
    const rng = makeRng(77);
    const root = tempRoot('fold-disk-live');
    try {
      const mk = (i: number): CodeChunk & { embedding: number[] } => {
        const content = `function g${i}() { return ${i}; } // ${i % 9}`;
        return {
          id: `g-${i}`, filePath: `src/m${i % 30}.ts`, repoName: `repo-${i % 5}`, project: 'p', startLine: i, endLine: i + 1,
          content, contextPrefix: '', contextualizedContent: content, language: 'typescript', entityType: 'function',
          entityName: `g${i}`, tokens: 8, imports: [], exports: [], embedding: Array.from({ length: DIMS }, () => rng.next()),
        };
      };
      const store = new VectorStore(root);
      await store.init();
      await store.addChunks(Array.from({ length: 400 }, (_, i) => mk(i)));
      await store.ensureScalarIndexes();
      assert.equal((await store.ensureVectorIndex({ minRows: 100 })).status, 'built');
      await store.addChunks(Array.from({ length: 30 }, (_, i) => mk(1000 + i)), { skipIndex: true });
      await store.optimizeIndexes({ cleanupOlderThan: NO_PRUNE }); // the previous versions (and their index copies) stay pinned
      await store.optimizeIndexes({ cleanupOlderThan: NO_PRUNE });

      const files = (await store.datasetFiles())!;
      const total = [...files].filter(([p]) => p.startsWith('_indices/')).reduce((a, [, n]) => a + n, 0);
      const fp = (await store.optimizeFootprint())!;
      assert.ok(fp.indexBytes > 0 && fp.indexBytes < total, `live ${fp.indexBytes} < all of _indices ${total}`);

      // Proof the counted set is what the current version needs: take every other directory away and read through every index.
      const copy = join(root, '..', `${root.split('/').pop()}-copy`);
      cpSync(root, copy, { recursive: true });
      try {
        const idxRoot = join(copy, 'chunks.lance', '_indices');
        const manifestDirs = readdirSync(idxRoot);
        const liveDirs = new Set<string>();
        for (const dir of manifestDirs) {
          const { readFileSync } = await import('node:fs');
          const man = readdirSync(join(copy, 'chunks.lance', '_versions')).sort()[0]; // highest version first (V2 naming)
          const buf = readFileSync(join(copy, 'chunks.lance', '_versions', man));
          if (buf.includes(Buffer.from(dir.replace(/-/g, ''), 'hex'))) liveDirs.add(dir);
        }
        assert.ok(liveDirs.size > 0 && liveDirs.size < manifestDirs.length);
        const liveBytes = [...files].filter(([p]) => liveDirs.has(p.split('/')[1]) && p.startsWith('_indices/')).reduce((a, [, n]) => a + n, 0);
        assert.equal(fp.indexBytes, liveBytes, 'the footprint counts exactly the directories the current manifest references');
        for (const dir of manifestDirs) if (!liveDirs.has(dir)) rmSync(join(idxRoot, dir), { recursive: true, force: true });
        const fresh = new VectorStore(copy);
        await fresh.init();
        const q = Array.from({ length: DIMS }, () => 0.5);
        assert.equal((await fresh.vectorSearchIds(q, 10)).length, 10, 'vector search through the index');
        assert.ok((await fresh.fullTextSearch('function g1005')).length > 0, 'full-text search through the index');
        assert.ok((await fresh.getByIds(['g-3', 'g-1005'])).length === 2, 'scalar lookup');
      } finally { rmSync(copy, { recursive: true, force: true }); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('smallFragmentBytes with deletions also counts the largest fragment', () => {
    const st = { totalBytes: 1000, numRows: 2_000_000, fragmentStats: { numFragments: 2, lengths: { p25: 1_048_576, p50: 1_048_576, p75: 1_048_576, p99: 1_048_576, max: 1_048_576 } } };
    assert.ok(smallFragmentBytes(st) < 460);
    assert.ok(smallFragmentBytes(st, true) > smallFragmentBytes(st), 'compaction rewrites a fragment past 10 % deleted rows');
    assert.ok(smallFragmentBytes(st, true) <= 1000);
  });
});

describe('fold-in disk: the prune frees main before the disk budget', () => {
  it('I6: unpinned index copies on disk leave no room for the fold-in; the run prunes them first, then folds with its one optimize', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const g = await historyUntilFold(f, 0);
      const main = await openMain(f);
      // Unpublished index copies, as an optimize outside the fold-in leaves them.
      await main.optimizeIndexes({ cleanupOlderThan: NO_PRUNE });
      await main.optimizeIndexes({ cleanupOlderThan: NO_PRUNE });
      const table = join(resolveVectorTarget(f.project, f.config).uri, 'chunks.lance');
      const bytesOf = (dirs: string[]): number => dirs.reduce((a, d) => a + readdirSync(join(table, '_indices', d), { recursive: true })
        .reduce((n: number, name) => { const s = statSync(join(table, '_indices', d, name as string)); return n + (s.isFile() ? s.size : 0); }, 0), 0);
      const onDisk = (): number => bytesOf(readdirSync(join(table, '_indices')));
      const pins = [g.main.version, g.prev!.main.version, ...g.recent!.map((r) => r.main.version)];
      const pinnedDirs = new Set(pins.flatMap((v) => readManifestIndexes(readFileSync(join(table, '_versions', v2ManifestName(v)))).indexes.map((i) => i.uuid)));
      const pinned = bytesOf([...pinnedDirs]);
      const garbage = onDisk() - pinned;

      const at = await openMain(f);
      await at.rawTable().checkout(g.main.version);
      const need = diskNeed((await at.optimizeFootprint({ hasDeletions: g.main.deletedRows > 0 }))!, FOLD_DISK_FACTOR);
      const capacity = need + pinned + Math.floor(garbage / 2);
      assert.ok(capacity - onDisk() < need, 'with the unpinned copies on disk the fold-in does not fit');

      const spy = await spyOptimize(f);
      try {
        setFreeBytesHook(async () => capacity - onDisk());
        f.write('r0', 'src/b.ts', fn('gammaTwo'));
        f.commit('r0');
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
      } finally { setFreeBytesHook(null); spy.restore(); }
      assert.equal((await manifestOf(f)).foldEpoch, g.foldEpoch + 1, 'the fold-in ran');
      assert.equal(spy.calls.filter((c) => c.table === 'chunks').length, 1, 'one optimize of main');
      const log = f.log();
      const prune = log.findIndex((l) => /main prune: removed/.test(l));
      const fold = log.findIndex((l) => /side index: fold-in \(/.test(l));
      assert.ok(prune >= 0 && fold > prune, `the prune (line ${prune}) comes before the fold-in (line ${fold})`);
      assert.ok(!log.some((l) => /skipped/.test(l)), log.join('\n'));
      for (const q of ['gammaTwo', 'alphaTwo']) assert.ok((await f.search(q)).length > 0, `${q} found`);
    }));
  });

  it('sideIndexFoldDue: no run is started just to prune main, not even for the debt fields of an older build', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      await historyUntilFold(f, 0);
      f.write('r0', 'src/b.ts', fn('gammaTwo'));
      f.commit('r0');
      await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
      for (const later of [0, 3 * H, 30 * H]) assert.equal(await sideIndexFoldDue(f.project, f.config, new Date(Date.now() + later)), false, `${later / H} h later`);
      // A debt with no recorded version time, as the older builds counted as payable.
      await writeSideManifest(f.storage().blobs, { ...(await manifestOf(f)), mainPruneAfter: new Date(Date.now() - 60_000).toISOString(), mainPruneVersion: undefined, mainPruneVersionTime: undefined } as unknown as SideManifest);
      assert.equal(await sideIndexFoldDue(f.project, f.config), false);
    }));
  });
});

describe('fold-in disk: skip episodes and the retire path', () => {
  it('the fold-in skip WARN is logged once per episode, not on every run', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      await historyUntilFold(f, 0);
      const warns = (): number => f.log().filter((l) => /WARN side index: fold-in skipped/.test(l)).length;
      try {
        setFreeBytesHook(async () => 0);
        f.write('r0', 'src/b.ts', fn('gammaOne'));
        f.commit('r0');
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
        assert.equal(warns(), 1, 'the first skipped run warns');
        f.write('r0', 'src/b.ts', fn('gammaTwoX'));
        f.commit('r0');
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
        assert.equal(warns(), 0, 'the second skipped run does not');
      } finally { setFreeBytesHook(null); }
      f.write('r0', 'src/b.ts', fn('gammaThreeX'));
      f.commit('r0');
      await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
      try {
        setFreeBytesHook(async () => 0);
        f.write('r0', 'src/b.ts', fn('gammaFourX'));
        f.commit('r0');
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, () => f.index());
        assert.equal(warns(), 1, 'a new episode (after a fold-in ran) warns again');
      } finally { setFreeBytesHook(null); }
    }));
  });

  it('retire short of disk fails before the rollback and the fingerprint scans, with the reason in the status; WARN once', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      const g = await historyUntilFold(f, 0);
      const main = await openMain(f);
      await main.rawTable().delete(`id = 'nothing'`); // an unpublished newer version: a rollback would restore over it
      const latest: number = await main.rawTable().version();
      assert.ok(latest > g.main.version);
      const logs: string[] = [];
      const ctx = { project: f.project, config: f.config, storage: f.storage(), log: (l: string) => { logs.push(l); } };
      try {
        setFreeBytesHook(async () => 0);
        await assert.rejects(retireSideIndexIfPresent(ctx), /fold-in skipped: disk budget.*not retired/);
        await assert.rejects(retireSideIndexIfPresent(ctx), /disk budget/);
      } finally { setFreeBytesHook(null); }
      assert.equal(logs.filter((l) => /WARN side index retire: fold-in skipped/.test(l)).length, 1, 'WARN once');
      assert.ok(!logs.some((l) => /rolled back/.test(l)), 'no rollback happened');
      assert.equal(await (await openMain(f)).rawTable().version(), latest, 'main was not touched');
      const status = await sideIndexStatus(f.project, f.config) as { lastSkip?: { kind: string; reason: string } };
      assert.equal(status.lastSkip?.kind, 'fold-in');
      assert.match(status.lastSkip!.reason, /disk budget/);
    }));
  });
});

describe('fold-in disk: the skip file and pruneVersions', () => {
  it('a side_fold_skip.json of the first build ({at, kind, reason}) is ignored, never thrown on', async (t) => {
    await withEnv(SIDE_ENV, () => withKbFixture(t, async (f) => {
      await historyUntilFold(f, 0);
      for (const old of [{ at: new Date().toISOString(), kind: 'main-prune', reason: 'disk budget' }, 'garbage', null, { 'main-prune': 5 }, { 'main-prune': { reason: 'no at' } }]) {
        await f.storage().blobs.putJson(SIDE_FOLD_SKIP_KEY, old);
        await withEnv({ CODE_SEARCH_SIDE_MAX_ROWS: '1' }, async () => assert.equal(await sideIndexFoldDue(f.project, f.config), true, `a fold-in is due, the file ${JSON.stringify(old)} suppresses nothing`));
        const status = await sideIndexStatus(f.project, f.config) as { lastSkip?: unknown; error?: string };
        assert.equal(status.error, undefined);
        assert.equal(status.lastSkip, undefined);
      }
    }));
  });

  it('pruneVersions logs a WARN when the main optimize takes more than 30 minutes', async () => {
    const { mock } = await import('node:test');
    const m = { main: { version: 5, versionTime: new Date(Date.now() - 5 * H).toISOString() }, side: { version: 5, versionTime: new Date(Date.now() - 5 * H).toISOString() }, prev: null } as unknown as SideManifest;
    const store = { rawTable: () => ({ optimize: async () => { mock.timers.tick(31 * 60_000); } }) } as unknown as VectorStore;
    const logs: string[] = [];
    mock.timers.enable({ apis: ['Date'], now: Date.now() });
    try { await pruneVersions([store], m, 0, (l) => logs.push(l)); } finally { mock.timers.reset(); }
    assert.ok(logs.some((l) => /WARN optimize with a prune cutoff took 31 min/.test(l)), logs.join('\n'));
  });
});

describe('fold-in disk: a slow optimize under a cutoff is reported', () => {
  it('WARN when an optimize with a prune cutoff takes more than 30 minutes', async (t) => {
    try { await import('@lancedb/lancedb'); } catch { t.skip('lancedb native binding unavailable'); return; }
    const { mock } = await import('node:test');
    const root = tempRoot('fold-disk-slow');
    try {
      const rows = Array.from({ length: 120 }, (_, i) => {
        const content = `function s${i}() {}`;
        return {
          id: `s-${i}`, filePath: 'a.ts', repoName: 'r', project: 'p', startLine: i, endLine: i, content, contextPrefix: '', contextualizedContent: content,
          language: 'ts', entityType: 'function', entityName: `s${i}`, tokens: 3, imports: [], exports: [], embedding: Array.from({ length: DIMS }, () => i / 120),
        } as CodeChunk & { embedding: number[] };
      });
      const store = new VectorStore(root);
      await store.init();
      await store.addChunks(rows);
      const blobs = { getJson: async () => null, putJson: async () => {}, delete: async () => {}, exists: async () => false } as any;
      const real = store.optimizeIndexes.bind(store);
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      store.optimizeIndexes = async (o) => { await real(o); mock.timers.tick(31 * 60_000); };
      const logs: string[] = [];
      try {
        await maintainVectorIndex(store, blobs, { rowsWritten: 120, minRows: 10_000, cleanupOlderThan: NO_PRUNE, log: (l) => logs.push(l) });
        assert.ok(logs.some((l) => /WARN optimize with a prune cutoff took 31 min/.test(l)), logs.join('\n'));
        logs.length = 0;
        await maintainVectorIndex(store, blobs, { rowsWritten: 1, minRows: 10_000, log: (l) => logs.push(l) });
        assert.ok(!logs.some((l) => /WARN optimize/.test(l)), 'no cutoff, no warning');
      } finally { mock.timers.reset(); }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
