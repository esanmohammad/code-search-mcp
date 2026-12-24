/**
 * Graph store schema 2: line numbers, per-repo coverage and neighbour counts.
 *
 * Pins: every writer (full rebuild, in-place update, in-memory fallback) stores
 * node, end and edge lines and `repo_coverage`; both backends return the lines,
 * order callers / dependencies by the neighbour's repo, file and line, and
 * count them as they list them; a schema 1 file is served without lines or
 * coverage, is never altered, and the next index run replaces it with a
 * schema 2 file built from the stored per-repo graphs.
 */

import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  buildKBFromPath, createSystemGraphSqliteWriter, graphLanguageOf, openSystemGraphSqliteUpdater,
  openSystemGraphStore, ProjectGraphBuilder, SKIP_DIRS, writeSystemGraphSqlite,
} from '@esankhan3/anvil-knowledge-core';
import type { CrossRepoEdge, GraphifyOutput, GraphStore, RepoCoverage } from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture } from './kb-fixture.js';

const root = join(tmpdir(), `kc-gs2-${randomBytes(6).toString('hex')}`);
before(() => mkdirSync(root, { recursive: true }));
after(() => rmSync(root, { recursive: true, force: true }));

const mod = (file: string) => ({ id: file, label: file.split('/').pop()!, type: 'module', file });
const ent = (file: string, name: string, line: number, endLine: number) =>
  ({ id: `${file}::${name}`, label: name, type: 'function', file, line, endLine });
const call = (source: string, target: string, line: number) => ({ source, target, type: 'calls', confidence: 0.9, line });

const TARGET = 'z.ts::lookup';
const HUB: GraphifyOutput = {
  nodes: [mod('z.ts'), ent('z.ts', 'lookup', 3, 9), mod('b.ts'), ent('b.ts', 'late', 40, 45), ent('b.ts', 'early', 2, 30),
    mod('a.ts'), ent('a.ts', 'first', 100, 120)],
  links: [
    { source: 'z.ts', target: TARGET, type: 'contains', confidence: 1 },
    call('b.ts::late', TARGET, 41),
    call('b.ts::early', TARGET, 20),
    call('b.ts::early', TARGET, 8), // the same caller twice: listed once, at its first line
    call('a.ts::first', TARGET, 110),
    { source: 'b.ts', target: 'z.ts', type: 'imports', confidence: 1, line: 1 },
    call(TARGET, 'b.ts::late', 5),
    call(TARGET, 'a.ts::first', 4),
  ],
};
const PEER: GraphifyOutput = {
  nodes: [mod('m.ts'), ent('m.ts', 'remote', 7, 8)],
  links: [],
};
const CROSS: CrossRepoEdge[] = [{
  sourceRepo: 'alpha', sourceNode: 'm.ts::remote', targetRepo: 'hub', targetNode: TARGET,
  edgeType: 'http', evidence: 'GET /lookup', confidence: 0.8,
}];
const REPOS: Array<[string, GraphifyOutput]> = [['hub', HUB], ['alpha', PEER]];
const COVERAGE = new Map<string, RepoCoverage>([
  ['hub', { sourceFiles: 5, graphedFiles: 3, cap: 3 }],
  ['alpha', { sourceFiles: 1, graphedFiles: 1, cap: 20000 }],
]);

async function inMemory(repos: Array<[string, GraphifyOutput]>, cross: CrossRepoEdge[]): Promise<ProjectGraphBuilder> {
  const b = new ProjectGraphBuilder();
  await b.init();
  for (const [name, g] of repos) b.addRepoGraph(name, g);
  b.addCrossRepoEdges(cross);
  return b;
}

const BUILDERS: Record<string, (dir: string, repos: Array<[string, GraphifyOutput]>, cross: CrossRepoEdge[], coverage: Map<string, RepoCoverage>) => Promise<void>> = {
  async streamed(dir, repos, cross, coverage) {
    const w = (await createSystemGraphSqliteWriter(dir))!;
    for (const [name, g] of repos) w.addRepoGraph(name, g);
    w.addCrossRepoEdges(cross);
    w.setRepoCoverage(coverage);
    w.finalize();
  },
  async updated(dir, repos, cross, coverage) {
    const w = (await createSystemGraphSqliteWriter(dir))!;
    w.finalize();
    const u = (await openSystemGraphSqliteUpdater(dir))!;
    u.removeRepos(repos.map(([name]) => name));
    for (const [name, g] of repos) u.addRepoGraph(name, g);
    u.replaceCrossRepoEdges(cross);
    u.setRepoCoverage(coverage);
    u.finalize();
  },
  async 'in-memory'(dir, repos, cross, coverage) {
    assert.ok(await writeSystemGraphSqlite(dir, await inMemory(repos, cross), undefined, coverage));
  },
  async json(dir, repos, cross) {
    writeFileSync(join(dir, 'system_graph_v2.json'), JSON.stringify((await inMemory(repos, cross)).exportJson()));
  },
};

async function open(kind: string, name: string, repos = REPOS, cross = CROSS, coverage = COVERAGE): Promise<GraphStore> {
  const dir = join(root, `${name}-${kind}`);
  mkdirSync(dir, { recursive: true });
  await BUILDERS[kind](dir, repos, cross, coverage);
  const store = await openSystemGraphStore(dir);
  assert.ok(store);
  return store;
}

for (const kind of Object.keys(BUILDERS)) {
  describe(`graph lines and coverage (${kind})`, () => {
    let store: GraphStore;
    before(async () => { store = await open(kind, 'lines'); });
    after(() => store.close());

    it('returns node lines', () => {
      assert.deepEqual(store.resolveNodes('lookup', 'hub'), [{ key: `hub::${TARGET}`, label: 'lookup', line: 3 }]);
      assert.equal(store.searchNodes({ name: '^early$' }, 5).rows[0].line, 2);
      assert.equal(store.resolveNodes('z.ts', 'hub')[0].line, undefined); // a file node has none
      assert.deepEqual(store.nodeLines([`hub::${TARGET}`, 'hub::b.ts::early', 'hub::z.ts', 'hub::nothing']), new Map([[`hub::${TARGET}`, 3], ['hub::b.ts::early', 2]]));
    });

    it('orders callers by repo, file, line, once each, and keeps that order under a limit', () => {
      const all = [
        { key: 'alpha::m.ts::remote', type: 'http' },
        { key: 'hub::a.ts::first', type: 'calls', line: 110 },
        { key: 'hub::b.ts::early', type: 'calls', line: 8 },
        { key: 'hub::b.ts::late', type: 'calls', line: 41 },
      ];
      assert.deepEqual(store.callers([`hub::${TARGET}`], 10), all);
      assert.deepEqual(store.callers([`hub::${TARGET}`], 2), all.slice(0, 2));
    });

    it('orders dependencies the same way, with the line of the call', () => {
      assert.deepEqual(store.dependencies([`hub::${TARGET}`], 10), [
        { key: 'hub::a.ts::first', type: 'calls', line: 4 },
        { key: 'hub::b.ts::late', type: 'calls', line: 5 },
      ]);
    });

    it('gives dependent edges their line; cross-repo edges have none', () => {
      const lines = store.dependents([`hub::${TARGET}`], 10).edges.map((e) => [e.source, e.line]);
      assert.deepEqual(lines.sort(), [
        ['alpha::m.ts::remote', undefined], ['hub::a.ts::first', 110], ['hub::b.ts::early', 20],
        ['hub::b.ts::early', 8], ['hub::b.ts::late', 41],
      ]);
      assert.equal(store.crossRepoEdges('hub', 10).edges[0].line, undefined);
    });

    it('knows which files are graphed', () => {
      assert.equal(store.hasModule('hub', 'b.ts'), true);
      assert.equal(store.hasModule('hub', 'missing.ts'), false);
      assert.equal(store.hasModule('alpha', 'b.ts'), false);
      assert.equal(store.hasModule('hub', TARGET), false); // a symbol, not a file
    });

    it('returns repo coverage (none from the JSON store, which records none)', () => {
      const got = store.repoCoverage(['hub', 'alpha', 'unknown']);
      assert.deepEqual(got, kind === 'json' ? new Map() : COVERAGE);
    });
  });
}

describe('countCallers / countDependencies', () => {
  // More targets than one IN(...) batch, and callers that reach targets in two batches.
  const targets = Array.from({ length: 900 }, (_, i) => `t.ts::t${i}`);
  const repo = (callers: string[]): GraphifyOutput => ({
    nodes: [...targets.map((id) => ({ id })), ...callers.map((id) => ({ id }))],
    links: callers.flatMap((c, i) => [
      call(c, targets[i], 1),
      call(c, targets[899 - i], 2),
      { source: c, target: targets[i], type: 'uses', confidence: 0.9 },
      { source: targets[i], target: c, type: 'calls', confidence: 0.9 },
      { source: c, target: targets[i], type: 'contains', confidence: 1 },
    ]),
  });
  const repos: Array<[string, GraphifyOutput]> = [
    ['one', repo(['a.ts::a', 'b.ts::b', 'c.ts::c'])],
    ['two', repo(['d.ts::d'])],
  ];
  const keys = repos.flatMap(([name]) => targets.map((t) => `${name}::${t}`));

  /** Distinct (relation, neighbour) pairs over the input graphs, by the neighbour's repo and by relation, and their files. */
  function bruteForce(side: 'callers' | 'deps', types?: string[]) {
    const byRepo = new Map<string, number>();
    const byType = new Map<string, number>();
    const files = new Set<string>();
    let total = 0;
    for (const [name, g] of repos) {
      const seen = new Set<string>();
      for (const e of g.links) {
        const [mine, other] = side === 'callers' ? [e.target, e.source] : [e.source, e.target];
        if (e.type === 'contains' || (types && !types.includes(e.type!)) || !targets.includes(mine)) continue;
        if (seen.has(`${e.type} ${other}`)) continue;
        seen.add(`${e.type} ${other}`);
        byType.set(e.type!, (byType.get(e.type!) ?? 0) + 1);
        files.add(`${name} ${other.split('::')[0]}`);
      }
      total += seen.size;
      if (seen.size) byRepo.set(name, seen.size);
    }
    return { total, byRepo, byType, files: files.size };
  }

  for (const kind of ['streamed', 'json']) {
    it(`equal a brute-force count (${kind})`, async () => {
      const store = await open(kind, 'count', repos, [], new Map());
      try {
        for (const types of [undefined, ['calls'], ['uses'], ['inherits']]) {
          assert.deepEqual(store.countCallers(keys, types), bruteForce('callers', types), `callers ${types}`);
          assert.deepEqual(store.countDependencies(keys, types), bruteForce('deps', types), `dependencies ${types}`);
          assert.equal(store.callers(keys, 100_000, types).length, bruteForce('callers', types).total);
        }
        assert.ok(bruteForce('callers').total > 0);
      } finally { store.close(); }
    });
  }
});

describe('callersByRepo / dependenciesByRepo: bounded reads', () => {
  // 3 repos x 100 callers of one target each, 10 callers per file. Two of the
  // ten files are tests, named to sort first ('__tests__/' < 'src/'): the
  // first rows per repo must still be the non-test ones. Every call is
  // stored twice (the first line wins); every 7th caller also `uses` it.
  const REPO_NAMES = ['r1', 'r2', 'r3'];
  const fileFor = (i: number) => (i % 10 === 0 ? '__tests__/m0.test.ts' : i % 10 === 5 ? '__tests__/m5.test.ts' : `src/m${i % 10}.ts`);
  const callerId = (i: number) => `${fileFor(i)}::c${String(i).padStart(3, '0')}`;
  const graph = (): GraphifyOutput => ({
    nodes: [mod('lib.ts'), ent('lib.ts', 'hot', 1, 2), ...Array.from({ length: 100 }, (_, i) => ({ id: callerId(i), label: `c${i}`, type: 'function', file: fileFor(i), line: i + 1 }))],
    links: Array.from({ length: 100 }, (_, i) => [
      call(callerId(i), 'lib.ts::hot', 300 - i),
      call(callerId(i), 'lib.ts::hot', 400 - i),
      ...(i % 7 === 0 ? [{ source: callerId(i), target: 'lib.ts::hot', type: 'uses', confidence: 0.9, line: 500 - i }] : []),
    ]).flat(),
  });
  const repos: Array<[string, GraphifyOutput]> = REPO_NAMES.map((n) => [n, graph()]);
  const keys = REPO_NAMES.map((n) => `${n}::lib.ts::hot`);
  type Entry = { key: string; type: string; line: number };
  const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);
  const fileOfKey = (k: string) => k.split('::')[1];
  const isTest = (k: string) => Number(fileOfKey(k).startsWith('__tests__/'));
  /** Every entry from the input: one per (caller, relation), at its first line, in `callers` order. */
  const all: Entry[] = REPO_NAMES.flatMap((n) => Array.from({ length: 100 }, (_, i) => [
    { key: `${n}::${callerId(i)}`, type: 'calls', line: 300 - i },
    ...(i % 7 === 0 ? [{ key: `${n}::${callerId(i)}`, type: 'uses', line: 500 - i }] : []),
  ]).flat()).sort((a, b) => cmp(a.key.split('::')[0], b.key.split('::')[0]) || cmp(fileOfKey(a.key), fileOfKey(b.key)) || cmp(a.line, b.line) || cmp(a.key, b.key) || cmp(a.type, b.type));
  const firstPerRepo = (n: number) => {
    const keep = new Set<Entry>();
    for (const r of REPO_NAMES) {
      const mine = all.filter((e) => e.key.startsWith(`${r}::`));
      for (const e of [...mine].sort((a, b) => isTest(a.key) - isTest(b.key)).slice(0, n)) keep.add(e);
    }
    return all.filter((e) => keep.has(e));
  };

  // Rows the SQLite stores hand back to JS (the stores prefer better-sqlite3).
  let read = 0;
  before(() => {
    const db = new Database(':memory:');
    const proto = Object.getPrototypeOf(db.prepare('SELECT 1'));
    db.close();
    const all = proto.all as (...a: unknown[]) => unknown[];
    mock.method(proto, 'all', function (this: unknown, ...a: unknown[]) {
      const rows = all.apply(this, a);
      read += rows.length;
      return rows;
    });
  });
  after(() => mock.restoreAll());
  const reading = <T>(fn: () => T): { got: T; rows: number } => {
    read = 0;
    const got = fn();
    return { got, rows: read };
  };

  for (const kind of Object.keys(BUILDERS)) {
    it(`reads at most the limit per repo, non-test files first, and counts in SQL (${kind})`, async () => {
      const store = await open(kind, 'byrepo', repos, [], new Map());
      try {
        const sql = kind !== 'json';
        const byRepo = reading(() => store.callersByRepo(keys, 30));
        assert.deepEqual(byRepo.got, firstPerRepo(30));
        assert.equal(byRepo.got.filter((e) => e.key.startsWith('r2::')).length, 30);
        assert.ok(byRepo.got.every((e) => !isTest(e.key)), 'only non-test files are among the first 30 of each repo');
        assert.deepEqual(store.callersByRepo(keys, 1000), all);

        const counted = reading(() => store.countCallers(keys));
        assert.deepEqual(counted.got, {
          total: all.length,
          byRepo: new Map(REPO_NAMES.map((n) => [n, all.length / 3])),
          byType: new Map([['calls', 300], ['uses', all.length - 300]]),
          files: 30,
        });
        assert.deepEqual([...counted.got.byType.keys()], ['calls', 'uses'], 'relations in the order callers lists them first');
        assert.deepEqual([...store.countCallers(keys, ['uses']).byType], [['uses', all.length - 300]]);

        const limited = reading(() => store.callers(keys, 7));
        assert.deepEqual(limited.got, all.slice(0, 7));
        if (sql) {
          // The SQL stores never hand every entry (330) to JS for a bounded answer.
          assert.ok(byRepo.rows > 0 && byRepo.rows <= 90, `callersByRepo read ${byRepo.rows} rows`);
          assert.ok(counted.rows > 0 && counted.rows <= 3 * 20, `countCallers read ${counted.rows} rows (one per repo, file and relation)`);
          assert.equal(limited.rows, 7);
        }

        // dependencies: the mirror image, the target's own repo.
        assert.deepEqual(store.dependenciesByRepo([`r1::${callerId(7)}`], 30), [{ key: 'r1::lib.ts::hot', type: 'calls', line: 293 }, { key: 'r1::lib.ts::hot', type: 'uses', line: 493 }]);
        assert.deepEqual(store.countDependencies([`r1::${callerId(7)}`]), { total: 2, byRepo: new Map([['r1', 2]]), byType: new Map([['calls', 1], ['uses', 1]]), files: 1 });
        assert.deepEqual(store.callersByRepo([], 30), []);
        assert.deepEqual(store.countCallers([]), { total: 0, byRepo: new Map(), byType: new Map(), files: 0 });
      } finally { store.close(); }
    });
  }
});

describe('graphLanguageOf', () => {
  it('names the language the graph parses, or null', () => {
    assert.equal(graphLanguageOf('src/a.ts'), 'typescript');
    assert.equal(graphLanguageOf('src/a.tsx'), 'typescript');
    assert.equal(graphLanguageOf('lib/a.cjs'), 'javascript');
    assert.equal(graphLanguageOf('a/B.kt'), 'kotlin');
    assert.equal(graphLanguageOf('src/App.vue'), null);
    assert.equal(graphLanguageOf('deploy/values.yaml'), null);
    assert.equal(graphLanguageOf('Dockerfile'), null);
    assert.ok(SKIP_DIRS.has('vendor'));
  });
});

/** A graph file as code-search-mcp 2.1.1 wrote it (schema 1). */
function writeSchema1File(dir: string): void {
  const path = join(dir, 'system_graph.sqlite');
  for (const f of [path, `${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
  const db = new Database(path);
  db.exec(`
    CREATE TABLE nodes (key TEXT PRIMARY KEY, key_tail TEXT, repo TEXT, file TEXT, label TEXT, type TEXT, degree INTEGER, attrs TEXT);
    CREATE INDEX idx_nodes_file ON nodes(repo, file);
    CREATE TABLE edges (source TEXT NOT NULL, target TEXT NOT NULL, type TEXT, confidence REAL,
      source_repo TEXT, target_repo TEXT, evidence TEXT, cross_repo INTEGER);
    CREATE INDEX idx_edges_source ON edges(source, type);
    CREATE INDEX idx_edges_target ON edges(target, type);
    CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE repo_commits (repo TEXT PRIMARY KEY, commit_sha TEXT NOT NULL);
    CREATE VIRTUAL TABLE nodes_fts USING fts5(name, content='', columnsize=0, tokenize='trigram');
    INSERT INTO nodes VALUES ('old::o.ts', 'o.ts', 'old', 'o.ts', 'o.ts', 'module', 1, NULL);
    INSERT INTO nodes VALUES ('old::o.ts::stale', 'stale', 'old', 'o.ts', 'stale', 'function', 1, NULL);
    INSERT INTO edges VALUES ('old::o.ts', 'old::o.ts::stale', 'calls', 0.9, 'old', 'old', NULL, NULL);
    INSERT INTO nodes_fts(rowid, name) SELECT rowid, label FROM nodes;
    INSERT INTO meta VALUES ('nodeCount', '2'), ('schemaVersion', '1');
  `);
  db.close();
}

const schemaVersionOf = (dir: string): unknown => {
  const db = new Database(join(dir, 'system_graph.sqlite'), { readonly: true });
  try { return (db.prepare("SELECT v FROM meta WHERE k = 'schemaVersion'").get() as { v: string }).v; } finally { db.close(); }
};

describe('a schema 1 graph file', () => {
  it('is served without lines or coverage, and the updater refuses it', async () => {
    const dir = join(root, 'v1-read');
    mkdirSync(dir, { recursive: true });
    writeSchema1File(dir);
    const store = await openSystemGraphStore(dir);
    assert.ok(store);
    try {
      assert.deepEqual(store.resolveNodes('stale'), [{ key: 'old::o.ts::stale', label: 'stale' }]);
      assert.equal(store.searchNodes({ name: 'stale' }, 5).rows[0].line, undefined);
      assert.deepEqual(store.callers(['old::o.ts::stale'], 5), [{ key: 'old::o.ts', type: 'calls' }]);
      assert.equal(store.countCallers(['old::o.ts::stale']).total, 1);
      assert.equal(store.dependents(['old::o.ts::stale'], 5).edges[0].line, undefined);
      assert.equal(store.hasModule('old', 'o.ts'), true);
      assert.deepEqual(store.repoCoverage(['old']), new Map());
    } finally { store.close(); }
    assert.equal(await openSystemGraphSqliteUpdater(dir), null);
    assert.equal(schemaVersionOf(dir), '1');
  });

  it('is replaced by the next index run from the stored graphs, never altered', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('a', { 'src/x.ts': fn('ax1') });
      f.repo('b', { 'src/y.ts': fn('by1') });
      const log: string[] = [];
      const build = () => buildKBFromPath(f.project, f.ws, { config: f.config, onProgress: (m) => log.push(m) });
      await build();
      const { basePath, blobs } = f.storage();

      // b is skipped below, so its rows can only come from its stored graph.json.
      const stored = (await blobs.getJson<GraphifyOutput>('b/graph.json'))!;
      const symbol = stored.nodes.find((n) => n.label === 'by1')!;
      symbol.line = 1;
      symbol.endLine = 4;
      stored.links.find((l) => l.target === symbol.id)!.line = 1;
      await blobs.putJson('b/graph.json', stored);
      writeSchema1File(basePath);
      f.write('a', 'src/x.ts', fn('ax2'));
      f.commit('a');
      log.length = 0;

      const exec = mock.method(Database.prototype, 'exec');
      const prepare = mock.method(Database.prototype, 'prepare');
      let statements: string[];
      try {
        await build();
        statements = [...exec.mock.calls, ...prepare.mock.calls].map((c) => String(c.arguments[0]));
      } finally { mock.restoreAll(); }
      assert.ok(statements.some((s) => s.startsWith('INSERT INTO edges')), 'the spy saw the writer');
      assert.deepEqual(statements.filter((s) => /ALTER\s+TABLE/i.test(s)), []);

      assert.ok(log.some((m) => m.includes('Saved project graph') && m.includes('streamed')), 'full rebuild');
      assert.equal(schemaVersionOf(basePath), '2');
      const store = await openSystemGraphStore(basePath);
      assert.ok(store);
      try {
        assert.equal(store.resolveNodes('by1', 'b')[0].line, 1);
        assert.equal(store.hasModule('a', 'src/x.ts'), true);
        assert.equal(store.hasModule('b', 'src/y.ts'), true);
        assert.deepEqual([...store.repoCoverage(['a', 'b']).keys()].sort(), ['a', 'b']);
        assert.deepEqual(store.resolveNodes('stale'), []);
      } finally { store.close(); }
      const db = new Database(join(basePath, 'system_graph.sqlite'), { readonly: true });
      try {
        assert.deepEqual(db.prepare('SELECT line, end_line FROM nodes WHERE key = ?').get(`b::${symbol.id}`), { line: 1, end_line: 4 });
        assert.deepEqual(db.prepare('SELECT line FROM edges WHERE target = ?').get(`b::${symbol.id}`), { line: 1 });
      } finally { db.close(); }
    });
  });
});
