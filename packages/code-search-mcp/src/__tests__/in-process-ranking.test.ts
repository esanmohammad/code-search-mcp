/**
 * The in-process backend (daemon `search.code`, CLI) keeps the chunk ranking:
 * with a file ranking as the env default, maxResults still caps its chunks.
 * The env is set before knowledge-core loads, as it is read at load.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const PROJECT = 'inproc';
const ENV: Record<string, string> = {
  CODE_SEARCH_RANKING: 'c1',
  CODE_SEARCH_EMBEDDING_PROVIDER: 'ollama',
  CODE_SEARCH_OLLAMA_HOST: 'http://127.0.0.1:47362',
  CODE_SEARCH_EMBEDDING_DIMENSIONS: '3',
  CODE_SEARCH_RERANKER_PROVIDER: 'none',
  ANVIL_LLM_MODE: 'none',
  CODE_SEARCH_LLM_MODE: 'none',
};
const stash: Record<string, string | undefined> = {};
let tmp = '';

before(() => {
  for (const k of ['CODE_SEARCH_DATA_DIR', ...Object.keys(ENV)]) stash[k] = process.env[k];
  tmp = mkdtempSync(join(tmpdir(), 'cs-inproc-'));
  Object.assign(process.env, ENV, { CODE_SEARCH_DATA_DIR: tmp });
  mkdirSync(join(tmp, PROJECT), { recursive: true });
});

after(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const [k, v] of Object.entries(stash)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('InProcessBackend.search', () => {
  it('returns at most maxResults chunks under CODE_SEARCH_RANKING=c1', async (t) => {
    const kc = await import('@esankhan3/anvil-knowledge-core');
    const { InProcessBackend } = await import('../backends/in-process.js');
    const { resolvedKnowledgeConfig, resetServerConfig } = await import('../core/env-config.js');
    resetServerConfig();
    kc.resetLlmConfig();
    await new kc.VectorStore(join(tmp, PROJECT, 'lancedb')).init();

    // 4 files of 4 matching chunks each: the file ranking would return them all.
    const chunks = Array.from({ length: 16 }, (_, i): import('@esankhan3/anvil-knowledge-core').ScoredChunk => {
      const filePath = `src/shelf${i % 4}.ts`;
      const content = `export const shelf${i} = ${i};`;
      return {
        chunk: {
          id: `alpha::${filePath}::${i}`, repoName: 'alpha', filePath, project: PROJECT, startLine: i * 10 + 1, endLine: i * 10 + 5,
          content, contextPrefix: '', contextualizedContent: content, language: 'typescript',
          entityType: 'function', entityName: `shelf${i}`, tokens: 10, imports: [], exports: [],
        },
        score: 20 - i / 10,
        source: 'bm25',
      };
    });
    const store = {
      vectorSearch: async () => [],
      fullTextSearch: async () => chunks,
      searchByEntitySubstring: async () => [],
      searchByEntityName: async () => [],
      phraseSearch: async () => [],
      getChunksByEntity: async () => [],
    };
    const embedder = { name: 'stub', dimensions: 3, embed: async (x: string[]) => x.map(() => [1, 0, 0]), embedSingle: async () => [1, 0, 0] };
    const fixture = new kc.HybridRetriever(store as any, embedder as any, null, { maxChunks: 10, maxTokens: 40_000, hybridWeights: { vector: 0.5, bm25: 0.3, graph: 0.2 } });
    const original = kc.HybridRetriever.prototype.retrieve;
    const retrieve = t.mock.method(kc.HybridRetriever.prototype, 'retrieve', (query: string, opts: any) => original.call(fixture, query, opts));

    const query = 'where are shelves numbered';
    assert.ok((await fixture.retrieve(query, { maxChunks: 3 })).chunks.length > 3, 'the env default ranks files');
    const backend = new InProcessBackend({ project: PROJECT, workspaceDir: null, knowledge: resolvedKnowledgeConfig(), preferDaemon: false });
    const r = await backend.search(query, { mode: 'hybrid', maxResults: 3 });
    assert.equal((retrieve.mock.calls.at(-1)!.arguments[1] as any).ranking, 'v2');
    assert.ok(r.chunks.length > 0 && r.chunks.length <= 3, String(r.chunks.length));
  });
});
