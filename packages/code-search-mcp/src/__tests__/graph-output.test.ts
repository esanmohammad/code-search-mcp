/**
 * The graph tools' answers over a real index: the header block, hits grouped by
 * repo with their line and its text at the graph's commit, permalinks once per
 * file, concise answers, repo arguments, coverage of empty answers, coded
 * errors, and a schema 1 graph file served until the next index run.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  GRAPH_LIMITS, getGraphStore, indexFromPath, invalidateRetriever, resetLlmConfig,
} from '@esankhan3/anvil-knowledge-core';

import { handleGraphTool } from '../tools/graph.js';
import { resetServerConfig, resolvedKnowledgeConfig } from '../core/env-config.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import { BIN, baseEnv, makeRepo, startFakeEmbedder, tmp, type FakeEmbedder } from './_harness.js';

const PROJECT = 'graph-output';
const EMBEDDER_PORT = 47409;
const ENV_KEYS = [
  'CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_EMBEDDING_PROVIDER', 'CODE_SEARCH_EMBEDDING_BASE_URL',
  'CODE_SEARCH_EMBEDDING_MODEL', 'CODE_SEARCH_EMBEDDING_DIMENSIONS', 'CODE_SEARCH_RERANKER_PROVIDER', 'ANVIL_LLM_MODE', 'CODE_SEARCH_LLM_MODE',
];
const stash: Record<string, string | undefined> = {};
let data = '';
let root = '';
let embedder: FakeEmbedder;
let catalogHead = '';

const ctx = (): ServerContext => ({ projectName: PROJECT, directoryPath: null, indexReady: true } as ServerContext);
const call = async (name: string, args: Record<string, unknown>) => {
  const r: any = await handleGraphTool(name, args, ctx());
  return { isError: r.isError === true, text: r.content[0].text as string };
};
const text = async (name: string, args: Record<string, unknown>) => (await call(name, args)).text;
const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' }).toString().trim();

const two = (i: number): string => String(i).padStart(2, '0');
const callerFile = (names: string[]): string => [
  "import { lookupMember } from '../auth/session';",
  ...names.flatMap((name) => [`export function ${name}(card: string) {`, `  return lookupMember(card); // ${name}`, '}']),
].join('\n') + '\n';

/** 37 callers in catalog-api (one of them a test) and 3 in loans-svc: 40 in 2 repos. */
function makeFixture(): void {
  const catalog = makeRepo(root, 'catalog-api', {
    'package.json': '{"name":"catalog-api","version":"1.0.0"}',
    'auth/session.ts': ['export function lookupMember(card: string) {', '  return { card };', '}', 'export function forgottenShelf() {', '  return 1;', '}', 'export function misplacedShelf() {', '  return 2;', '}'].join('\n') + '\n',
    'loans/renew.ts': callerFile(Array.from({ length: 18 }, (_, i) => `renew${two(i)}`)),
    'shelves/hold.ts': callerFile(Array.from({ length: 18 }, (_, i) => `hold${two(i)}`)),
    'auth/session.test.ts': callerFile(['expiredMemberTest']),
    'ui/Card.vue': '<template><div /></template>\n',
  });
  git(catalog, 'remote', 'add', 'origin', 'https://github.com/bookhive/catalog-api.git');
  catalogHead = git(catalog, 'rev-parse', 'HEAD');
  const loans = makeRepo(root, 'loans-svc', {
    'package.json': '{"name":"loans-svc","version":"1.0.0"}',
    'auth/session.ts': ['export function lookupMember(card: string) {', '  return { card, loans: 0 };', '}'].join('\n') + '\n',
    'members/client.ts': callerFile(['fetchMember', 'refreshMember', 'dropMember']),
  });
  git(loans, 'remote', 'add', 'origin', 'https://github.com/bookhive/loans-svc.git');
}

const env = () => ({ ...baseEnv({ home: join(data, 'home'), dataDir: data, embedderUrl: embedder.url }), CODE_SEARCH_SOURCES_DIR: root });

before(async () => {
  for (const k of ENV_KEYS) stash[k] = process.env[k];
  data = tmp('cs-go-data-');
  root = tmp('cs-go-repos-');
  embedder = await startFakeEmbedder(EMBEDDER_PORT);
  Object.assign(process.env, {
    CODE_SEARCH_DATA_DIR: data, CODE_SEARCH_SOURCES_DIR: root,
    CODE_SEARCH_EMBEDDING_PROVIDER: 'custom', CODE_SEARCH_EMBEDDING_BASE_URL: embedder.url,
    CODE_SEARCH_EMBEDDING_MODEL: 'fake', CODE_SEARCH_EMBEDDING_DIMENSIONS: '16',
    CODE_SEARCH_RERANKER_PROVIDER: 'none', ANVIL_LLM_MODE: 'none', CODE_SEARCH_LLM_MODE: 'none',
  });
  resetServerConfig();
  resetLlmConfig();
  makeFixture();
  await indexFromPath(PROJECT, root, { config: resolvedKnowledgeConfig() });
});

after(async () => {
  GRAPH_LIMITS.maxFilesByRepo.clear();
  await invalidateRetriever();
  clearRepoIdentityCache();
  await embedder.close();
  rmSync(data, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (stash[k] === undefined) delete process.env[k];
    else process.env[k] = stash[k];
  }
  resetServerConfig();
  resetLlmConfig();
});

/** Every `- path:line symbol — `text`` hit, with the repo of the heading above it. */
function hits(answer: string): Array<{ repo: string; path: string; line: number; symbol: string; text: string }> {
  let repo = '';
  return answer.split('\n').flatMap((row) => {
    repo = /^## (\S+) @ /.exec(row)?.[1] ?? repo;
    const m = /^- ([^ :]+):(\d+) (\S+) — `(.*)`$/.exec(row);
    return m ? [{ repo, path: m[1], line: Number(m[2]), symbol: m[3], text: m[4] }] : [];
  });
}
const links = (answer: string): string[] => answer.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('https://'));

describe('find_callers over stdio', () => {
  it('counts the callers per repo and shows each call line as the source has it', async () => {
    const client = new Client({ name: 'graph-output-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [BIN.mcp, '--local', '--project', PROJECT], env: env() as Record<string, string>, stderr: 'ignore',
    }));
    try {
      const r = await client.callTool({ name: 'find_callers', arguments: { function: 'lookupMember' } });
      const answer = (r.content as Array<{ text: string }>)[0].text;
      const header = answer.split('\n\n')[0].split('\n');
      assert.equal(header[0], '# Callers of "lookupMember" (calls)');
      assert.equal(header[1], 'Found 40 callers in 4 files across 2 repos (showing 30)');
      assert.equal(header[2], 'truncated: yes, 10 more callers not shown (limit 30; raise limit, up to 200, or pass repo)');
      assert.equal(header[3], 'repos: catalog-api 37, loans-svc 3');
      assert.match(header[4], /^Target: catalog-api\/auth\/session\.ts:1 lookupMember — `export function lookupMember\(card: string\) \{`$/);
      assert.match(answer, /^Target: loans-svc\/auth\/session\.ts:1 lookupMember — `/m);
      assert.match(answer, /^## catalog-api @ [0-9a-f]{12} — 27 of 37$/m);
      assert.match(answer, /^## loans-svc @ [0-9a-f]{12} — 3 of 3$/m);

      const found = hits(answer);
      assert.equal(found.length, 30);
      for (const hit of found) {
        const source = git(join(root, hit.repo), 'show', `HEAD:${hit.path}`).split('\n');
        assert.equal(hit.text, source[hit.line - 1].trim(), `${hit.repo}/${hit.path}:${hit.line}`);
        assert.equal(hit.text, `return lookupMember(card); // ${hit.symbol}`);
      }
      // Test files come last, so the one in catalog-api is past the limit.
      assert.ok(!found.some((h) => h.path.endsWith('.test.ts')));

      // One link per file, at the first hit's line, at the graph's commit.
      const urls = links(answer);
      assert.equal(new Set(urls.map((u) => u.split('#')[0])).size, urls.length, urls.join('\n'));
      const at = `https://github.com/bookhive/catalog-api/blob/${catalogHead}`;
      assert.ok(urls.includes(`${at}/auth/session.ts#L1`), urls.join('\n'));
      assert.ok(urls.includes(`${at}/loans/renew.ts#L3`), urls.join('\n'));
    } finally {
      await client.close();
    }
  });

  it('concise: one line per hit, no text or link, at most 40% of the detailed answer', async () => {
    const detailed = await text('find_callers', { function: 'lookupMember' });
    const concise = await text('find_callers', { function: 'lookupMember', response_format: 'concise' });
    assert.ok(concise.length <= 0.4 * detailed.length, `${concise.length} of ${detailed.length}`);
    assert.doesNotMatch(concise, /https:|—.*`/);
    assert.match(concise, /^Target: catalog-api\/auth\/session\.ts:1 lookupMember$/m);
    assert.match(concise, /^loans\/renew\.ts:3 renew00$/m);
    assert.equal(concise.split('\n').filter((l) => /^\S+\.ts:\d+ \S+$/.test(l)).length, 30);
  });

  it('one repo: a Commit line instead of headings; limit lists the rest', async () => {
    const answer = await text('find_callers', { function: 'lookupMember', repo: 'bookhive/catalog-api', limit: 200 });
    assert.match(answer, /^Found 37 callers in 3 files in catalog-api \(showing 37\)\ntruncated: no$/m);
    assert.match(answer, new RegExp(`^Commit: ${catalogHead} · \\d{4}-\\d\\d-\\d\\dT[0-9:]{8}Z \\(graph\\)$`, 'm'));
    assert.doesNotMatch(answer, /^## /m);
    const found = hits(answer);
    assert.equal(found[found.length - 1].path, 'auth/session.test.ts', 'test files sort last');
  });

  it('dependencies are named where they are declared', async () => {
    const answer = await text('find_dependencies', { function: 'fetchMember' });
    assert.match(answer, /^Found 1 dependency in 1 file in loans-svc \(showing 1\)$/m);
    assert.match(answer, /^- auth\/session\.ts:1 lookupMember — `export function lookupMember\(card: string\) \{`$/m);
  });
});

describe('the other graph tools', () => {
  it('impact_analysis: edges by hop and repo with the call line', async () => {
    const answer = await text('impact_analysis', { repo: 'catalog-api', file: 'auth/session.ts', entity: 'lookupMember', limit: 5 });
    assert.match(answer, /^# Impact Analysis: catalog-api\/auth\/session\.ts::lookupMember \(depth 2\)$/m);
    assert.match(answer, /^Found \d+ dependent edges across 1 repo \(showing \d+\)$/m);
    assert.match(answer, /^truncated: yes, \d+ more edges not shown \(limit 5 per hop; raise limit, up to 200, or lower depth\)$/m);
    assert.match(answer, /^## Hop 1 \(\d+\)$/m);
    assert.match(answer, /^- loans\/renew\.ts:3 renew00 → lookupMember \(calls\) — `return lookupMember\(card\); \/\/ renew00`$/m);
    assert.match(answer, /^## Affected repos: catalog-api$/m);
    const concise = await text('impact_analysis', { repo: 'catalog-api', file: 'auth/session.ts', entity: 'lookupMember', limit: 5, response_format: 'concise' });
    assert.match(concise, /^loans\/renew\.ts:3 renew00 → lookupMember \(calls\)$/m);
    assert.doesNotMatch(concise, /Entities in scope|https:/);
  });

  it('trace_path: path hops at their declarations, reachable nodes capped by limit', async () => {
    const path = await text('trace_path', { from: 'renew00', to: 'lookupMember', repo: 'catalog-api' });
    assert.match(path, /^# Path \(1 hops\)\nFound a path of 1 hop from "renew00" to "lookupMember" in catalog-api\ntruncated: no\n/);
    assert.match(path, /^- loans\/renew\.ts:2 renew00 — `export function renew00\(card: string\) \{`$/m);
    const reached = await text('trace_path', { from: 'lookupMember', repo: 'catalog-api', direction: 'callers', limit: 4 });
    assert.match(reached, /^Found 4\+ reachable nodes in \d+ files? in catalog-api \(showing 4\)$/m);
    assert.match(reached, /^truncated: yes, more reachable nodes not shown \(limit 4; raise limit, up to 500, or lower maxDepth\)$/m);
    assert.match(reached, /^## Depth 1$/m);
  });

  it('search_graph, get_repo_graph and find_dead_code give path:line symbol rows', async () => {
    const found = await text('search_graph', { name: '^lookupMember$' });
    assert.match(found, /^Found 2 matching entities \(showing 2\)\ntruncated: no$/m);
    assert.match(found, /^- auth\/session\.ts:1 lookupMember \(function, degree \d+\) — `export function lookupMember/m);

    const graph = await text('get_repo_graph', { repo: 'loans-svc', limit: 3 });
    assert.match(graph, /^- auth\/session\.ts:1 lookupMember \(function, degree \d+\) — `export function lookupMember/m);
    assert.match(graph, /^truncated: yes, \d+ more entities not shown \(limit 3; raise limit, up to 500\)/m);

    const dead = await text('find_dead_code', { repo: 'catalog-api', limit: 1 });
    assert.match(dead, /^- auth\/session\.ts:4 forgottenShelf \(function\) — `export function forgottenShelf\(\) \{`$/m);
    assert.match(dead, /^truncated: yes, \d+ more entities not shown \(limit 1; raise limit, up to 500, or use offset\)$/m);
    assert.match(dead, /^More: call again with offset=1$/m);
    const next = await text('find_dead_code', { repo: 'catalog-api', limit: 1, offset: 1 });
    assert.doesNotMatch(next, /forgottenShelf/);
  });

  it('takes repo arguments as the file tools do, and names close matches for an unknown one', async () => {
    for (const repo of ['catalog-api', 'bookhive/catalog-api', 'https://github.com/bookhive/catalog-api', 'CATALOG-API']) {
      assert.match(await text('search_graph', { name: 'forgottenShelf', repo }), /forgottenShelf/, repo);
    }
    for (const [tool, args] of [
      ['find_callers', { function: 'x' }], ['find_dependencies', { function: 'x' }], ['trace_path', { from: 'x' }], ['search_graph', {}],
      ['get_repo_graph', {}], ['find_dead_code', {}], ['get_cross_repo_edges', {}], ['get_architecture', {}], ['impact_analysis', { file: 'a.ts' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const r = await call(tool, { ...args, repo: 'catalog-apj' });
      assert.equal(r.isError, true, tool);
      assert.match(r.text, new RegExp(`^${tool}: Unknown repo "catalog-apj". Close matches: catalog-api`), tool);
    }
  });
});

describe('empty answers', () => {
  it('say what was searched', async () => {
    const none = await text('find_callers', { function: 'forgottenShelf' });
    assert.match(none, /^Found 0 callers in catalog-api\ntruncated: no\ncoverage: catalog-api: graph at [0-9a-f]{12}$/m);
    assert.match(await text('find_callers', { function: 'nothingSuch', repo: 'loans-svc' }), /^coverage: loans-svc: graph at [0-9a-f]{12}$/m);
    assert.match(await text('search_graph', { name: 'nothingSuch' }), /^coverage: catalog-api: graph at [0-9a-f]{12}\ncoverage: loans-svc: graph at /m);
  });

  it('a file with no graph nodes is an empty answer that says why', async () => {
    for (const [file, why] of [
      ['auth/nope.ts', /not in the clone at [0-9a-f]{12}/],
      ['ui/Card.vue', /language not parsed by the graph \(\.vue\)/],
      ['vendor/nope.ts', /not in the clone/],
    ] as Array<[string, RegExp]>) {
      const r = await call('impact_analysis', { repo: 'catalog-api', file });
      assert.equal(r.isError, false, file);
      assert.match(r.text, /^Found 0 dependent edges in catalog-api$/m);
      assert.match(r.text, new RegExp(`^coverage: catalog-api/${file}: ${why.source}`, 'm'), file);
    }
  });
});

describe('a capped repo', () => {
  it('is named by coverage lines, and an ungraphed file is beyond its cap', async () => {
    const capped = tmp('cs-go-capped-');
    const before = process.env.CODE_SEARCH_DATA_DIR;
    process.env.CODE_SEARCH_DATA_DIR = capped;
    resetServerConfig();
    GRAPH_LIMITS.maxFilesByRepo.set('catalog-api', 3);
    try {
      await invalidateRetriever();
      await indexFromPath(PROJECT, root, { config: resolvedKnowledgeConfig() });
      const store = (await getGraphStore(PROJECT, resolvedKnowledgeConfig()))!;
      assert.deepEqual(store.repoCoverage(['catalog-api']).get('catalog-api'), { sourceFiles: 4, graphedFiles: 3, cap: 3 });
      const left = ['auth/session.ts', 'auth/session.test.ts', 'loans/renew.ts', 'shelves/hold.ts'].filter((f) => !store.hasModule('catalog-api', f));
      assert.equal(left.length, 1);
      const r = await text('impact_analysis', { repo: 'catalog-api', file: left[0] });
      assert.match(r, new RegExp(`^coverage: catalog-api/${left[0]}: beyond the graph's file cap \\(3 of 4 files graphed\\)$`, 'm'));
      assert.match(r, /^coverage: catalog-api: graph at [0-9a-f]{12} \(3 of 4 source files; capped at 3\)$/m);
      assert.match(await text('find_callers', { function: 'nothingSuch' }), /^coverage: catalog-api: graph at [0-9a-f]{12} \(3 of 4 source files; capped at 3\)$/m);
    } finally {
      GRAPH_LIMITS.maxFilesByRepo.clear();
      await invalidateRetriever();
      process.env.CODE_SEARCH_DATA_DIR = before;
      resetServerConfig();
      rmSync(capped, { recursive: true, force: true });
    }
  });
});

describe('an unexpected failure', () => {
  it('answers with a code only, and logs the redacted text', async () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`;
    const store: any = await getGraphStore(PROJECT, resolvedKnowledgeConfig());
    const resolveNodes = store.resolveNodes;
    store.resolveNodes = () => { throw new Error(`disk I/O error near ${secret}`); };
    const write = process.stderr.write.bind(process.stderr);
    let logged = '';
    process.stderr.write = ((chunk: unknown, ...rest: any[]) => { logged += String(chunk); return write(chunk as string, ...rest); }) as typeof process.stderr.write;
    try {
      const r = await call('find_callers', { function: 'lookupMember' });
      assert.equal(r.isError, true);
      assert.equal(r.text, 'find_callers: internal error (E_GRAPH_READ). The server log has details.');
      assert.match(logged, /find_callers: disk I\/O error near /);
      assert.ok(!logged.includes(secret), logged);
    } finally {
      process.stderr.write = write;
      store.resolveNodes = resolveNodes;
    }
  });

  it('a missing graph says so', async () => {
    const r = await handleGraphTool('find_callers', { function: 'x' }, { ...ctx(), projectName: 'no-such-project' });
    assert.equal((r as any).isError, true);
    assert.equal((r as any).content[0].text, 'find_callers: the code graph is not built yet. index_status shows indexing progress.');
  });
});

// These two change the clone and the graph file: they run last.
describe('after the clone moved on', () => {
  it('reads line text at the graph\'s commit, not the working tree', async () => {
    const dir = join(root, 'loans-svc');
    const file = join(dir, 'members', 'client.ts');
    writeFileSync(file, `// one more line\n// and another\n${git(dir, 'show', 'HEAD:members/client.ts')}\n`);
    git(dir, 'commit', '-qam', 'moved');
    const answer = await text('find_callers', { function: 'lookupMember', repo: 'loans-svc' });
    assert.match(answer, /^- members\/client\.ts:3 fetchMember — `return lookupMember\(card\); \/\/ fetchMember`$/m);
    assert.doesNotMatch(answer, /line text omitted/);
  });
});

describe('a schema 1 graph file', () => {
  it('answers without lines until the next index run, which replaces it with a schema 2 file', async () => {
    const path = join(data, PROJECT, 'system_graph.sqlite');
    await invalidateRetriever();
    const db = new Database(path);
    db.exec(`ALTER TABLE nodes DROP COLUMN line; ALTER TABLE nodes DROP COLUMN end_line; ALTER TABLE edges DROP COLUMN line;
      DROP TABLE repo_coverage; UPDATE meta SET v = '1' WHERE k = 'schemaVersion';`);
    db.close();

    const old = await call('find_callers', { function: 'lookupMember' });
    assert.equal(old.isError, false, old.text);
    assert.match(old.text, /^Found 40 callers/m);
    assert.match(old.text, /^- loans\/renew\.ts renew00$/m);

    // One changed repo makes the cycle run; its answers go on while it does.
    const dir = join(root, 'catalog-api');
    writeFileSync(join(dir, 'auth', 'extra.ts'), 'export const extra = 1;\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'extra');
    let running = true;
    const cycle = indexFromPath(PROJECT, root, { config: resolvedKnowledgeConfig() }).finally(() => { running = false; });
    while (running) {
      const during = await call('find_callers', { function: 'lookupMember' });
      assert.equal(during.isError, false, during.text);
      await new Promise((r) => setTimeout(r, 25));
    }
    await cycle;
    await invalidateRetriever();

    const reopened = new Database(path, { readonly: true });
    assert.equal((reopened.prepare("SELECT v FROM meta WHERE k = 'schemaVersion'").get() as { v: string }).v, '2');
    reopened.close();
    assert.match(await text('find_callers', { function: 'lookupMember' }), /^- loans\/renew\.ts:3 renew00 — `return lookupMember\(card\); \/\/ renew00`$/m);
  });
});
