/**
 * What the search tools and index_status answer when queries cannot be
 * embedded in the index's vector space: another provider or model configured,
 * the provider unreachable or absent, or no embeddings built yet.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { buildKBFromPath, indexFromPath, invalidateRetriever } from '@esankhan3/anvil-knowledge-core';

import { handleSearchTool } from '../tools/search.js';
import { handleIndexTool } from '../tools/index-tools.js';
import { resetServerConfig, resolvedKnowledgeConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';
import {
  BIN, baseEnv, getJson, makeRepo, run, spawnProc, startFakeEmbedder, tmp, waitFor, type FakeEmbedder,
} from './_harness.js';

const PROJECT = 'embedding-errors';
const KEYS = [
  'HOME', 'CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_EMBEDDING_PROVIDER', 'CODE_SEARCH_EMBEDDING_MODEL',
  'CODE_SEARCH_EMBEDDING_DIMENSIONS', 'CODE_SEARCH_EMBEDDING_BASE_URL', 'CODE_SEARCH_EMBEDDING_MAX_RETRIES',
  'CODE_SEARCH_OLLAMA_HOST', 'OLLAMA_HOST', 'CODE_SEARCH_RERANKER_PROVIDER', 'CODE_SEARCH_ZOEKT_INDEX_DIR',
  'ANVIL_LLM_MODE', 'CODE_SEARCH_LLM_MODE',
  'OPENAI_API_KEY', 'MISTRAL_API_KEY', 'VOYAGE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CODE_SEARCH_EMBEDDING_API_KEY',
];
const stash: Record<string, string | undefined> = {};
let data = '';
let home = '';
let root = '';
let base: Record<string, string> = {};
let narrow: FakeEmbedder;
let wide: FakeEmbedder;

const ctx = (project = PROJECT, extra: object = {}) =>
  ({ projectName: project, directoryPath: null, indexReady: true, ...extra }) as ServerContext;
const text = (r: any): string => r.content[0].text;
// A query text no other call used: query vectors are cached by model and text.
const search = (name: string, c = ctx(), query = 'shelfmark') => handleSearchTool(name, { query }, c);
const status = async () => text(await handleIndexTool('index_status', {}, ctx()));

/** Restart the server's view of the config with `env` over the base settings. */
async function configure(env: Record<string, string> = {}): Promise<void> {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, base, env);
  resetServerConfig();
  await invalidateRetriever();
}

before(async () => {
  for (const k of KEYS) stash[k] = process.env[k];
  narrow = await startFakeEmbedder(47411, { dims: 16 });
  wide = await startFakeEmbedder(47412, { dims: 32 });
  data = tmp('emb-data-');
  home = tmp('emb-home-');
  root = tmp('emb-repos-');
  base = {
    HOME: home,
    CODE_SEARCH_DATA_DIR: data,
    CODE_SEARCH_EMBEDDING_PROVIDER: 'openai-compatible',
    CODE_SEARCH_EMBEDDING_MODEL: 'first-model',
    CODE_SEARCH_EMBEDDING_DIMENSIONS: '16',
    CODE_SEARCH_EMBEDDING_BASE_URL: narrow.url,
    CODE_SEARCH_EMBEDDING_MAX_RETRIES: '1',
    CODE_SEARCH_RERANKER_PROVIDER: 'none',
    ANVIL_LLM_MODE: 'none',
    CODE_SEARCH_LLM_MODE: 'none',
  };
  await configure();
  makeRepo(root, 'catalog', { 'src/lend.ts': 'export function lend() {\n  return "shelfmark";\n}\n' });
  await indexFromPath(PROJECT, root, { config: resolvedKnowledgeConfig() });
});

after(async () => {
  await invalidateRetriever();
  await narrow.close();
  await wide.close();
  for (const dir of [data, home, root]) rmSync(dir, { recursive: true, force: true });
  for (const k of KEYS) {
    if (stash[k] === undefined) delete process.env[k];
    else process.env[k] = stash[k];
  }
  resetServerConfig();
});

describe('another embedding model than the index was built with', () => {
  const other = () => ({
    CODE_SEARCH_EMBEDDING_MODEL: 'second-model', CODE_SEARCH_EMBEDDING_DIMENSIONS: '32', CODE_SEARCH_EMBEDDING_BASE_URL: wide.url,
  });

  it('the embedding searches name both spaces and the two fixes', async () => {
    await configure(other());
    for (const name of ['search_code', 'search_semantic']) {
      const out = await search(name);
      assert.equal(out!.isError, true);
      assert.ok(text(out).startsWith(`${name}: vector-space mismatch`), text(out));
      assert.match(text(out), /built with model "first-model" \(16 dimensions\)|built with provider "openai-compatible" model "first-model" \(16 dimensions\)/);
      assert.match(text(out), /configured: provider "openai-compatible" model "second-model" \(32 dimensions\)/);
      assert.match(text(out), /code-search index <repos folder> --project embedding-errors --force/);
      assert.match(text(out), /POST \/index \{"path": "<repos folder>", "force": true\}/);
      assert.match(text(out), /set the embedding provider back/);
      assert.match(text(out), /search_exact still works\./);
    }
  });

  it('search_exact still answers', async () => {
    await configure(other());
    const out = await search('search_exact');
    assert.ok(!out!.isError, text(out));
    assert.match(text(out), /catalog\/src\/lend\.ts/);
  });

  it('index_status flags it, and only then', async () => {
    await configure();
    assert.doesNotMatch(await status(), /Embedding mismatch/);
    await configure(other());
    assert.match(await status(), /\n- \*\*Embedding mismatch:\*\* the index was built with .*"first-model".*"second-model".*force/);
  });

  it('a forced re-index rebuilds the embeddings at the new dimension', async () => {
    await configure(other());
    await indexFromPath(PROJECT, root, { config: resolvedKnowledgeConfig(), force: true });
    await invalidateRetriever();
    const out = await search('search_semantic');
    assert.ok(!out!.isError, text(out));
    assert.match(text(out), /catalog\/src\/lend\.ts/);
    assert.doesNotMatch(await status(), /Embedding mismatch/);
    await indexFromPath(PROJECT, root, { config: resolvedKnowledgeConfig(), force: true });
    await configure();
    await indexFromPath(PROJECT, root, { config: resolvedKnowledgeConfig(), force: true });
  });
});

describe('the embedding provider cannot be used', () => {
  it('unreachable: the error names it and search_exact still answers', async () => {
    await configure({ CODE_SEARCH_EMBEDDING_BASE_URL: 'http://user:hunter2@127.0.0.1:1' });
    const out = await search('search_code', ctx(), 'shelfmark unreachable');
    assert.equal(out!.isError, true);
    assert.match(text(out), /^search_code: the embedding provider is unavailable.*provider "openai-compatible" model "first-model" at http:\/\/127\.0\.0\.1:1\. Check /);
    assert.doesNotMatch(text(out), /hunter2|E_SEARCH/);
    assert.match(text(out), /search_exact still works\./);
    assert.ok(!(await search('search_exact'))!.isError);
  });

  it('none configured: the error says how to get one', async () => {
    await configure({ CODE_SEARCH_EMBEDDING_PROVIDER: 'auto', CODE_SEARCH_EMBEDDING_BASE_URL: '', CODE_SEARCH_OLLAMA_HOST: '127.0.0.1:1' });
    const out = await search('search_semantic');
    assert.equal(out!.isError, true);
    assert.match(text(out), /^search_semantic: the embedding provider is unavailable: No embedding provider available\. Start Ollama/);
    assert.ok(!(await search('search_exact'))!.isError);
  });
});

describe('no embeddings yet', () => {
  const UNEMBEDDED = 'embedding-errors-unembedded';
  before(async () => {
    await configure();
    await buildKBFromPath(UNEMBEDDED, root, { config: resolvedKnowledgeConfig() });
  });

  it('a search says so instead of finding nothing', async () => {
    await configure();
    for (const name of ['search_code', 'search_semantic']) {
      const out = await search(name, ctx(UNEMBEDDED));
      assert.equal(out!.isError, true);
      assert.match(text(out), new RegExp(`^${name}: the index has no embeddings yet.*provider "openai-compatible" model "first-model" at ${narrow.url}`));
      assert.doesNotMatch(text(out), /search_exact still works/);
    }
  });

  it('a search says so when the provider is unreachable too', async () => {
    await configure({ CODE_SEARCH_EMBEDDING_BASE_URL: 'http://127.0.0.1:1' });
    const out = await search('search_code', ctx(UNEMBEDDED), 'shelfmark unembedded');
    assert.match(text(out), /^search_code: the embedding provider is unavailable.*The index has no embeddings yet\./);
  });

  it('after a failed index run, the not-ready error says it failed and what to check', async () => {
    await configure();
    const out = await search('search_code', ctx(UNEMBEDDED, { indexReady: false, indexing: { status: 'error' } }));
    assert.match(text(out), /^search_code: Index not ready: the last index run failed\. Check .*provider "openai-compatible"/);
  });
});

describe('index runs without force after the model changed', () => {
  it('are refused: the CLI says why, POST /index answers 409, status and metrics record it', async () => {
    const dir = tmp('emb-serve-');
    const env = (model: string) => baseEnv({
      home: home, dataDir: dir, embedderUrl: narrow.url, extra: { CODE_SEARCH_EMBEDDING_MODEL: model },
    });
    const refused = /Index run refused, nothing was written: the index was built with .*model "first-model".*configured: .*model "second-model"/;
    const index = (model: string) => run(BIN.cli, ['index', root, '--project', 'default'], env(model));
    try {
      assert.equal((await index('first-model')).code, 0);
      const cli = await index('second-model');
      assert.notEqual(cli.code, 0);
      assert.match(cli.stderr, refused);

      const server = spawnProc(BIN.mcp, ['--serve', '--port', '47413'], env('second-model'));
      const base = 'http://127.0.0.1:47413';
      try {
        await waitFor(async () => (await getJson(`${base}/health`)).status === 200, 20_000, `health\n${server.stderr()}`);
        const post = await getJson(`${base}/index`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: root }),
        });
        assert.equal(post.status, 409, JSON.stringify(post.body));
        assert.match(post.body.error, refused);
        const { indexing } = (await getJson(`${base}/status`)).body;
        assert.match(indexing.failures.at(-1).message, refused);
        assert.match((await getJson(`${base}/metrics`)).body, /code_search_errors_total\{kind="index_refused"\} 1\b/);
      } finally {
        server.kill();
        await server.exited;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
