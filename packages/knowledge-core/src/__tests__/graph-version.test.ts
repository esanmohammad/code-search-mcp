/**
 * The graph's file cap and build version: a stored graph built by another
 * version or cut by another cap is rebuilt without re-chunking or embedding,
 * the incremental update never keeps edges it can no longer trust, and an
 * index written before symbolic links were skipped is purged of them.
 */

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildAstGraph, buildKBFromPath, DEFAULT_GRAPH_MAX_FILES, GRAPH_BUILD_VERSION, GRAPH_LIMITS, graphMaxFilesFor,
  openSystemGraphStore, readSideManifest,
} from '@esankhan3/anvil-knowledge-core';
import type { GraphifyOutput } from '@esankhan3/anvil-knowledge-core';
import { isGraphStale } from '../repo-pipeline.js';
import type { RepoIndexMeta } from '../repo-pipeline.js';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

const meta = async (f: KbFixture, repo: string): Promise<RepoIndexMeta> =>
  (await f.storage().blobs.getJson<RepoIndexMeta>(`${repo}/index_meta.json`))!;
const putMeta = (f: KbFixture, repo: string, m: RepoIndexMeta): Promise<void> =>
  f.storage().blobs.putJson(`${repo}/index_meta.json`, m);
const graph = async (f: KbFixture, repo: string): Promise<GraphifyOutput> =>
  (await f.storage().blobs.getJson<GraphifyOutput>(`${repo}/graph.json`))!;
const chunkFile = (f: KbFixture, repo: string): string =>
  readFileSync(join(f.storage().basePath, repo, 'chunks.ndjson'), 'utf-8');
const imports = (g: GraphifyOutput, from: string): string[] =>
  g.links.filter((e) => e.type === 'imports' && e.source === from).map((e) => e.target).sort();

/** The stored state of an index built before graphs carried a version. */
async function asOldIndex(f: KbFixture, repo: string): Promise<void> {
  const { graphVersion, graphCap, graphSourceFiles, symlinkSafe, ...old } = await meta(f, repo);
  await putMeta(f, repo, old);
}

async function buildLog(f: KbFixture): Promise<string[]> {
  const lines: string[] = [];
  await buildKBFromPath(f.project, f.ws, { config: f.config, onProgress: (l) => lines.push(l) });
  return lines;
}

/** Nodes the system graph holds for a repo's files. */
async function systemNodes(f: KbFixture, repo: string, files: string[]): Promise<number> {
  const store = (await openSystemGraphStore(f.storage().basePath))!;
  try {
    return store.nodesInFiles(repo, files).length;
  } finally {
    store.close();
  }
}

const rollup = async (f: KbFixture) => (await f.storage().blobs.getJson<{
  repos: Array<{ name: string; chunkCount: number }>;
  graph: { buildVersion: number; currentRepos: number };
  embeddingProvider: string;
}>('index_stats.json'))!;

async function withEnv(vars: Record<string, string>, body: () => Promise<void>): Promise<void> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { await body(); } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

const ALPHA = {
  'src/a.ts': `import { betaSvc } from './b';\n${fn('alphaSvc')}`,
  'src/b.ts': fn('betaSvc'),
  'src/c.ts': fn('gammaSvc'),
};
const BETA = { 'main.ts': fn('deltaSvc') };

describe('graph file cap', () => {
  it('cuts the graph at the cap and says so once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'graph-cap-'));
    const warn = mock.method(console, 'warn', () => {});
    try {
      for (let i = 10; i < 35; i++) writeFileSync(join(dir, `f${i}.ts`), fn(`svc${i}`));
      const modules = (g: GraphifyOutput): number => g.nodes.filter((n) => n.type === 'module').length;
      const capped = await buildAstGraph(dir, { maxFiles: 20, repoName: 'acme' });
      assert.equal(modules(capped), 20);
      assert.deepEqual(capped.coverage, { sourceFiles: 25, graphedFiles: 20, cap: 20 });
      assert.deepEqual(
        warn.mock.calls.map((c) => String(c.arguments[0])).filter((l) => l.includes(' cap:')),
        ['[ast-graph] acme: 25 source files, over the 20 cap: graph covers the first 20'],
      );

      GRAPH_LIMITS.maxFilesByRepo.set('alpha', 3);
      assert.equal(modules(await buildAstGraph(dir, { repoName: 'alpha' })), 3);
      assert.equal(modules(await buildAstGraph(dir, { repoName: 'beta' })), 25);
    } finally {
      GRAPH_LIMITS.maxFilesByRepo.clear();
      warn.mock.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads CODE_SEARCH_GRAPH_MAX_FILES, warning once on a bad value', async () => {
    const warn = mock.method(console, 'warn', () => {});
    try {
      assert.equal(graphMaxFilesFor('acme'), DEFAULT_GRAPH_MAX_FILES);
      assert.equal(DEFAULT_GRAPH_MAX_FILES, 20_000);
      for (const [raw, cap] of [['2000', 2000], ['1000', 1000], ['100000', 100_000]] as const) {
        await withEnv({ CODE_SEARCH_GRAPH_MAX_FILES: raw }, async () => assert.equal(graphMaxFilesFor('acme'), cap));
      }
      assert.equal(warn.mock.callCount(), 0);
      for (const raw of ['abc', '999', '100001', '1500.5']) {
        await withEnv({ CODE_SEARCH_GRAPH_MAX_FILES: raw }, async () => {
          assert.equal(graphMaxFilesFor('acme'), 20_000, raw);
          assert.equal(graphMaxFilesFor('acme'), 20_000, raw);
        });
      }
      assert.equal(warn.mock.callCount(), 4);
    } finally {
      warn.mock.restore();
    }
  });

  it('marks a graph stale by version, or by a cap change that cuts it differently', () => {
    const at = (graphCap: number, graphSourceFiles: number): RepoIndexMeta =>
      ({ graphVersion: GRAPH_BUILD_VERSION, graphCap, graphSourceFiles }) as RepoIndexMeta;
    assert.equal(isGraphStale({} as RepoIndexMeta, 20_000), true);
    assert.equal(isGraphStale({ ...at(20_000, 10), graphVersion: 1 }, 20_000), true);
    assert.equal(isGraphStale(at(20_000, 10), 20_000), false);
    assert.equal(isGraphStale(at(20_000, 10), 5000), false, 'not capped before or after');
    assert.equal(isGraphStale(at(20_000, 6000), 5000), true, 'capped now');
    assert.equal(isGraphStale(at(5000, 6000), 20_000), true, 'was capped');
    assert.equal(isGraphStale(at(5000, 5000), 20_000), false, 'exactly at the old cap: nothing was cut');
  });
});

async function rebuildsOldGraphs(f: KbFixture): Promise<void> {
  f.repo('alpha', ALPHA);
  f.repo('beta', BETA);
  await f.index();
  const first = await meta(f, 'alpha');
  assert.deepEqual(
    [first.graphVersion, first.graphCap, first.graphSourceFiles, first.symlinkSafe],
    [GRAPH_BUILD_VERSION, DEFAULT_GRAPH_MAX_FILES, 3, 1],
  );

  await asOldIndex(f, 'alpha');
  await f.storage().blobs.putText('alpha/graph.json', '{"nodes":[],"links":[]}');
  const before = { chunks: chunkFile(f, 'alpha'), meta: await meta(f, 'alpha'), embedded: f.embedded() };
  const rows = (await f.rows()).map((r) => r.id).sort();
  const side = await readSideManifest(f.storage().blobs);
  assert.equal(!!side, process.env.CODE_SEARCH_SIDE_INDEX === '1');
  const provider = (await rollup(f)).embeddingProvider;
  assert.notEqual(provider, 'pending');

  const log = await buildLog(f);
  assert.ok(log.some((l) => l.startsWith('Rebuilding the graph of alpha')), log.join('\n'));
  assert.ok(log.some((l) => l.startsWith('Skipping beta')));
  await f.index();

  assert.equal(f.embedded(), before.embedded, 'the embedder is never called');
  assert.equal(chunkFile(f, 'alpha'), before.chunks);
  const after = await meta(f, 'alpha');
  assert.deepEqual(after.files, before.meta.files);
  assert.deepEqual(
    [after.lastIndexedSha, after.chunkCount, after.embeddingProvider, after.graphVersion, after.symlinkSafe],
    [before.meta.lastIndexedSha, before.meta.chunkCount, before.meta.embeddingProvider, GRAPH_BUILD_VERSION, 1],
  );
  assert.deepEqual(imports(await graph(f, 'alpha'), 'src/a.ts'), ['src/b.ts']);
  assert.ok((await systemNodes(f, 'alpha', ['src/a.ts'])) > 0);
  assert.deepEqual((await f.rows()).map((r) => r.id).sort(), rows);
  const stats = await rollup(f);
  assert.equal(stats.embeddingProvider, provider, 'a cycle that embeds nothing keeps the provider');
  assert.deepEqual(stats.graph, { buildVersion: GRAPH_BUILD_VERSION, currentRepos: 2, capped: [] });
  assert.equal(stats.repos.find((r) => r.name === 'alpha')!.chunkCount, before.meta.chunkCount);
  const sideAfter = await readSideManifest(f.storage().blobs);
  assert.deepEqual(
    [sideAfter?.commits, sideAfter?.main.version, sideAfter?.side.version],
    [side?.commits, side?.main.version, side?.side.version],
  );
}

describe('graph build version', () => {
  it('rebuilds an old graph without re-chunking or embedding', async (t) => {
    await withKbFixture(t, rebuildsOldGraphs);
  });

  it('does the same with the side index on', async (t) => {
    await withEnv(
      { CODE_SEARCH_SIDE_INDEX: '1', CODE_SEARCH_FOLD_WINDOW: '', CODE_SEARCH_SIDE_MAX_ROWS: '1000000' },
      () => withKbFixture(t, rebuildsOldGraphs),
    );
  });

  it('keeps the old graph served and retries when the rebuild fails', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('alpha', ALPHA);
      f.repo('beta', BETA);
      await f.index();
      await asOldIndex(f, 'alpha');
      // A folder where the report goes: the graph write fails.
      const report = join(f.storage().basePath, 'alpha', 'GRAPH_REPORT.md');
      rmSync(report);
      mkdirSync(join(report, 'x'), { recursive: true });
      const embedded = f.embedded();

      await f.index();
      assert.equal((await meta(f, 'alpha')).graphVersion, undefined);
      assert.ok((await systemNodes(f, 'alpha', ['src/a.ts'])) > 0, 'still in the system graph');
      assert.equal((await rollup(f)).graph.currentRepos, 1);

      rmSync(report, { recursive: true });
      await f.index();
      assert.equal((await meta(f, 'alpha')).graphVersion, GRAPH_BUILD_VERSION);
      assert.equal(f.embedded(), embedded);
    });
  });

  it('rebuilds a capped repo when the cap changes, and leaves an uncapped one alone', async (t) => {
    await withKbFixture(t, async (f) => {
      try {
        GRAPH_LIMITS.maxFilesByRepo.set('alpha', 2);
        f.repo('alpha', ALPHA);
        f.repo('beta', BETA);
        await f.index();
        assert.deepEqual([(await meta(f, 'alpha')).graphCap, (await meta(f, 'alpha')).graphSourceFiles], [2, 3]);

        GRAPH_LIMITS.maxFilesByRepo.set('alpha', 3).set('beta', 10);
        const log = await buildLog(f);
        assert.ok(log.some((l) => l.startsWith('Rebuilding the graph of alpha')), log.join('\n'));
        assert.ok(log.some((l) => l.startsWith('Skipping beta')), log.join('\n'));
        assert.equal((await meta(f, 'alpha')).graphCap, 3);
        assert.equal((await graph(f, 'alpha')).nodes.filter((n) => n.type === 'module').length, 3);
        assert.equal((await meta(f, 'beta')).graphCap, DEFAULT_GRAPH_MAX_FILES);
      } finally {
        GRAPH_LIMITS.maxFilesByRepo.clear();
      }
    });
  });
});

describe('incremental graph update', () => {
  const tsconfig = (dir: string): string => JSON.stringify({ compilerOptions: { paths: { '@lib/*': [`${dir}/*`] } } });
  const repo = {
    'tsconfig.json': tsconfig('one'),
    'app.ts': `import { x } from '@lib/x';\nexport const run = () => x();\n`,
    'one/x.ts': 'export function x() {}\n',
    'two/x.ts': 'export function x() {}\n',
    'other.ts': fn('otherSvc'),
    ...Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`filler${i}.ts`, fn(`filler${i}`)])),
  };
  const FAKE = { source: 'app.ts', target: 'filler1.ts', type: 'imports' };
  const addFakeEdge = async (f: KbFixture): Promise<void> => {
    const g = await graph(f, 'gamma');
    await f.storage().blobs.putText('gamma/graph.json', JSON.stringify({ ...g, links: [...g.links, FAKE] }));
  };
  const touchOther = (f: KbFixture, salt: string): void => {
    f.write('gamma', 'other.ts', fn('otherSvc', salt));
    f.commit('gamma');
  };

  it('is a full build when the graph is old or an import config changed', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('gamma', repo);
      await f.index();
      assert.deepEqual(imports(await graph(f, 'gamma'), 'app.ts'), ['one/x.ts']);

      // The control: a current graph is updated in place, keeping untouched edges.
      await addFakeEdge(f);
      touchOther(f, ' + 1');
      await f.index();
      assert.deepEqual(imports(await graph(f, 'gamma'), 'app.ts'), ['filler1.ts', 'one/x.ts']);

      await asOldIndex(f, 'gamma');
      touchOther(f, ' + 2');
      await f.index();
      assert.deepEqual(imports(await graph(f, 'gamma'), 'app.ts'), ['one/x.ts']);
      assert.equal((await meta(f, 'gamma')).graphVersion, GRAPH_BUILD_VERSION);

      // A config the source diff does not list, changed along with a source file.
      f.write('gamma', 'tsconfig.json', tsconfig('two'));
      touchOther(f, ' + 3');
      await f.index();
      assert.deepEqual(imports(await graph(f, 'gamma'), 'app.ts'), ['two/x.ts']);

      // And along with a deletion only, which would otherwise build nothing.
      f.write('gamma', 'tsconfig.json', tsconfig('one'));
      unlinkSync(join(f.ws, 'gamma', 'filler5.ts'));
      f.commit('gamma');
      await f.index();
      assert.deepEqual(imports(await graph(f, 'gamma'), 'app.ts'), ['one/x.ts']);
      assert.equal((await meta(f, 'gamma')).graphSourceFiles, 8);
    });
  });
});

describe('an index written before symbolic links were skipped', () => {
  it('loses the chunks and vectors of its links on the next run', async (t) => {
    const outside = mkdtempSync(join(tmpdir(), 'graph-outside-'));
    writeFileSync(join(outside, 'secret.txt'), fn('outsideSecret'));
    try {
      await withKbFixture(t, async (f) => {
        for (const name of ['alpha', 'beta']) {
          f.repo(name, { 'src/a.ts': fn(`${name}Svc`), 'src/leak.ts': fn(`${name}Linked`) });
        }
        await f.index();
        // Both now track a link, while the stored index still holds what was read at that path.
        for (const name of ['alpha', 'beta']) {
          const link = join(f.ws, name, 'src/leak.ts');
          unlinkSync(link);
          symlinkSync(join(outside, 'secret.txt'), link);
          f.commit(name);
          await asOldIndex(f, name);
          const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(f.ws, name), encoding: 'utf-8' }).trim();
          await putMeta(f, name, { ...(await meta(f, name)), lastIndexedSha: head });
        }
        // beta also has a new commit: the git-diff path alone would never visit the link.
        f.write('beta', 'src/b.ts', fn('betaMore'));
        f.commit('beta');
        const linked = async (): Promise<string[]> =>
          (await f.rows()).filter((r) => r.filePath === 'src/leak.ts').map((r) => r.repoName).sort();
        assert.deepEqual(await linked(), ['alpha', 'beta']);
        const embedded = f.embedded();

        await f.index();
        assert.deepEqual(await linked(), []);
        for (const name of ['alpha', 'beta']) {
          const m = await meta(f, name);
          assert.equal(m.symlinkSafe, 1);
          assert.ok(!('src/leak.ts' in m.files!));
          assert.ok(!chunkFile(f, name).includes('src/leak.ts'));
          assert.ok(!JSON.stringify(await graph(f, name)).includes('src/leak.ts'));
        }
        assert.ok(f.requests().flat().every((text) => !text.includes('outsideSecret')));
        assert.equal(f.embedded() - embedded, 1, 'only the new file is embedded');
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
