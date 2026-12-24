/**
 * The three search tools' inputs and their answer grouped by file: the unlisted
 * `ranking` argument, the parts renderFiles() returns, and how many chunks each
 * tool asks the retriever for.
 */

import { describe, it, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  HybridRetriever, VectorStore, invalidateRetriever, resetLlmConfig,
  type CodeChunk, type RetrievalResult, type RetrieveOptions, type ScoredChunk,
} from '@esankhan3/anvil-knowledge-core';

import { handleSearchTool, registerSearchTools, renderFiles } from '../tools/search.js';
import { resetServerConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';

const PROJECT = 'grouped';
const ENV: Record<string, string> = {
  CODE_SEARCH_EMBEDDING_PROVIDER: 'ollama',
  CODE_SEARCH_OLLAMA_HOST: 'http://127.0.0.1:47361',
  CODE_SEARCH_EMBEDDING_DIMENSIONS: '4',
  CODE_SEARCH_RERANKER_PROVIDER: 'none',
  ANVIL_LLM_MODE: 'none',
  CODE_SEARCH_LLM_MODE: 'none',
};
const stash: Record<string, string | undefined> = {};
let tmp = '';

const ctx: ServerContext = {
  projectName: PROJECT,
  directoryPath: null,
  indexReady: true,
  startedAt: 0,
  indexing: {
    status: 'idle', phase: null, message: null, percent: 0,
    startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 },
  },
};
const text = (r: any): string => r?.content?.[0]?.text ?? '';
const tok4 = (s: string): number => Math.ceil(s.length / 4);

function chunk(repoName: string, filePath: string, startLine: number, entityName: string, content: string, tokens = 10): CodeChunk {
  return {
    id: `${repoName}::${filePath}::${startLine}`, filePath, repoName, project: PROJECT, startLine, endLine: startLine + 4,
    content, contextPrefix: '', contextualizedContent: content, language: 'typescript',
    entityType: 'function', entityName, tokens, imports: [], exports: [],
  };
}
const scored = (c: CodeChunk, score: number): ScoredChunk => ({ chunk: c, score, source: 'fused' });

/** `n` files of one chunk each, best first. */
const oneChunkFiles = (n: number, tokens = 10): ScoredChunk[] =>
  Array.from({ length: n }, (_, i) => scored(chunk('alpha', `src/part${i}.ts`, 1, `part${i}`, `export const part${i} = ${i};`, tokens), 1 - i / 100));

before(async () => {
  for (const k of ['CODE_SEARCH_DATA_DIR', ...Object.keys(ENV)]) stash[k] = process.env[k];
  tmp = mkdtempSync(join(tmpdir(), 'cs-grouped-'));
  Object.assign(process.env, ENV, { CODE_SEARCH_DATA_DIR: tmp });
  resetServerConfig();
  resetLlmConfig();
  mkdirSync(join(tmp, PROJECT), { recursive: true });
  const store = new VectorStore(join(tmp, PROJECT, 'lancedb'));
  await store.init();
  // One file with two matching chunks, and 14 more files with one each.
  const chunks = [
    chunk('alpha', 'src/a.ts', 1, 'lendBook', 'export function lendBook() { return "shelfmark"; }'),
    chunk('alpha', 'src/a.ts', 20, 'returnBook', 'export function returnBook() { return "shelfmark"; }'),
    ...Array.from({ length: 14 }, (_, i) => chunk('beta', `src/f${i}.ts`, 1, `shelf${i}`, `export const shelf${i} = "shelfmark";`)),
  ];
  await store.upsertChunks(chunks.map((c) => ({ ...c, embedding: [1, 0, 0, 0] })));
  await store.ensureFtsIndex();
});

after(async () => {
  await invalidateRetriever();
  rmSync(tmp, { recursive: true, force: true });
  for (const [k, v] of Object.entries(stash)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetServerConfig();
  resetLlmConfig();
});

/** Replace the retriever's answer and record the options of each call. */
function stubRetrieve(t: TestContext, result: Partial<RetrievalResult>): RetrieveOptions[] {
  const calls: RetrieveOptions[] = [];
  t.mock.method(HybridRetriever.prototype, 'retrieve', async (query: string, opts: RetrieveOptions) => {
    calls.push(opts);
    return { chunks: [], graphContext: '', totalTokens: 0, query, ...result };
  });
  return calls;
}

describe('ranking and maxResults inputs', () => {
  it('rejects an unknown profile and ranking on the other search tools', async () => {
    const bad: any = await handleSearchTool('search_code', { query: 'x', ranking: 'x' }, ctx);
    assert.equal(bad.isError, true);
    assert.equal(text(bad), 'search_code: ranking must be one of v2, c1, c2, c3, c4.');
    for (const tool of ['search_exact', 'search_semantic']) {
      const r: any = await handleSearchTool(tool, { query: 'x', ranking: 'c1' }, ctx);
      assert.equal(r.isError, true);
      assert.equal(text(r), `${tool}: ranking applies only to search_code.`);
    }
  });

  it('lists ranking on no tool, caps maxResults at 50 and says what it counts', async () => {
    const tools = registerSearchTools();
    for (const t of tools) assert.equal((t.inputSchema.properties as any).ranking, undefined, t.name);
    const described = Object.fromEntries(tools.slice(0, 3).map((t) => [t.name, (t.inputSchema.properties as any).maxResults]));
    assert.equal(described.search_code.description, 'Results shown (files, or chunks under the v2 ranking); default 10, max 50');
    assert.equal(described.search_exact.description, 'Files to return (default 10, max 50)');
    for (const name of ['search_code', 'search_semantic', 'search_exact']) {
      const r: any = await handleSearchTool(name, { query: 'x', maxResults: 51 }, ctx);
      assert.equal(text(r), `${name}: "maxResults" must be at most 50.`);
    }
  });

  it('passes ranking through only when sent; search_code asks for maxResults chunks', async (t) => {
    const calls = stubRetrieve(t, {});
    await handleSearchTool('search_code', { query: 'lend a book', ranking: 'c2' }, ctx);
    await handleSearchTool('search_code', { query: 'lend a book', maxResults: 7 }, ctx);
    assert.deepEqual([calls[0].ranking, calls[0].maxChunks, calls[0].maxTokens], ['c2', 10, 40_000]);
    assert.equal('ranking' in calls[1], false);
    assert.deepEqual([calls[1].maxChunks, calls[1].maxTokens], [7, 28_000]);
  });
});

describe('exact and semantic count files', () => {
  it('asks for twice as many chunks', async (t) => {
    const calls = stubRetrieve(t, { chunks: oneChunkFiles(20) });
    for (const tool of ['search_exact', 'search_semantic']) {
      const r = text(await handleSearchTool(tool, { query: 'part', maxResults: 10 }, ctx));
      assert.match(r, /^Found 10 files \(10 matching chunks\) for "part"/);
    }
    assert.deepEqual(calls.map((c) => c.maxChunks), [20, 20]);
  });

  it('keeps the file order of the shorter chunk list', async (t) => {
    const retrieve = t.mock.method(HybridRetriever.prototype, 'retrieve');
    const answer = text(await handleSearchTool('search_exact', { query: 'shelfmark', maxResults: 10 }, ctx));
    const files = [...answer.matchAll(/^### \d+\. ([^\s/]+\/\S+)/gm)].map((m) => m[1]);
    assert.equal(files.length, 10, answer);

    const retriever = retrieve.mock.calls[0].this as HybridRetriever;
    const short = await retriever.retrieve('shelfmark', { mode: 'bm25', maxChunks: 10, maxTokens: 40_000 });
    const before = [...new Set(short.chunks.map((s) => `${s.chunk.repoName}/${s.chunk.filePath}`))];
    assert.deepEqual(files.slice(0, before.length), before);
  });

  it('stops listing files at the token budget and says so', async (t) => {
    // maxResults 3 gives a budget of 12,000 tokens: two 5,000-token files fit.
    stubRetrieve(t, { chunks: oneChunkFiles(3, 5_000) });
    const r = text(await handleSearchTool('search_exact', { query: 'part', maxResults: 3 }, ctx));
    assert.match(r, /^Found 2 files \(2 matching chunks\)/);
    assert.ok(r.includes('\ntruncated: yes, 1 more file not shown (answer cut at 12,000 tokens; lower maxResults or narrow with repos, paths or languages)\n'), r);
  });

  it('keeps the first file even when it is over the budget', async (t) => {
    stubRetrieve(t, { chunks: oneChunkFiles(3, 5_000) });
    const r = text(await handleSearchTool('search_exact', { query: 'part', maxResults: 1 }, ctx));
    assert.match(r, /^Found 1 file \(1 matching chunk\)/);
    assert.ok(r.includes('\ntruncated: yes, more files exist (maxResults 1; raise it, up to 50)\n'), r);
  });

  it('asks for as many chunks per file as a file can hold', async (t) => {
    const { MAX_CHUNKS_PER_FILE } = await import('@esankhan3/anvil-knowledge-core');
    const calls = stubRetrieve(t, {});
    await handleSearchTool('search_exact', { query: 'part', maxResults: 10 }, ctx);
    assert.equal(calls[0].maxChunks, 10 * Math.max(2, MAX_CHUNKS_PER_FILE));
  });
});

describe('grouped answer', () => {
  const chunks = [
    scored(chunk('alpha', 'src/loan.ts', 10, 'renewLoan', '\nexport function renewLoan() {\n  return "```";\n}'), 0.5),
    scored(chunk('alpha', 'src/loan.ts', 20, 'canRenew', 'const canRenew = true;'), 0.4),
    scored(chunk('alpha', 'src/loan.ts', 30, '', 'const b = 1;'), 0.3),
    scored(chunk('alpha', 'src/loan.ts', 40, 'c', 'const c = 1;'), 0.2),
    scored(chunk('alpha', 'src/loan.ts', 50, 'd', 'const d = 1;'), 0.1),
  ];
  const files = [
    { repoName: 'alpha', filePath: 'src/loan.ts', score: 0.5 + 0.4 / 2, chunks },
    { repoName: 'beta', filePath: 'src/due.ts', score: 0.05, chunks: [scored(chunk('beta', 'src/due.ts', 1, 'due', 'const due = 1;'), 0.05)] },
  ];

  it('search_code under a file ranking: header, best code, up to 3 more ranges', async (t) => {
    stubRetrieve(t, { files, chunks: files.flatMap((f) => f.chunks) });
    const r = text(await handleSearchTool('search_code', { query: 'renew a loan', ranking: 'c1' }, ctx));
    assert.equal(r, [
      'Found 2 files (6 matching chunks) for "renew a loan"\ntruncated: no\nrepos (shown): alpha 1, beta 1',
      '### 1. alpha/src/loan.ts (score 0.700; 5 matching chunks)\nlines 10–14 · renewLoan\n````typescript\n\nexport function renewLoan() {\n  return "```";\n}\n````\nalso matches: lines 20–24 · canRenew; lines 30–34; lines 40–44 · c',
      '### 2. beta/src/due.ts (score 0.050; 1 matching chunk)\nlines 1–5 · due\n```typescript\nconst due = 1;\n```',
    ].join('\n\n'));
  });

  it('search_code under v2 counts the files of its chunk list', async (t) => {
    stubRetrieve(t, { chunks: [chunks[0], files[1].chunks[0], chunks[1]] });
    const r = text(await handleSearchTool('search_code', { query: 'renew a loan' }, ctx));
    assert.match(r, /^Found 2 files \(3 matching chunks\) for "renew a loan"\ntruncated: no\nrepos \(shown\): alpha 1, beta 1\n\n### 1\. alpha\/src\/loan\.ts \(score 0\.500; 2 matching chunks\)\n/);
    assert.match(r, /\nalso matches: lines 20–24 · canRenew\n\n### 2\. beta\/src\/due\.ts \(score 0\.050; 1 matching chunk\)\n/);
  });

  it('returns the parts, with the truncation reason and concise blocks', () => {
    const detailed = renderFiles({ query: 'renew\na loan', files, links: ['https://example.test/x', null], notes: ['Note: n'], maxTokens: 40_000 });
    assert.equal(detailed.summary, 'Found 2 files (6 matching chunks) for "renew a loan"');
    assert.deepEqual(detailed.truncation, []);
    assert.deepEqual(detailed.notes, ['Note: n']);
    assert.deepEqual(detailed.files.map((f) => f.repoName), ['alpha', 'beta']);
    assert.match(detailed.files[0].text, /^### 1\.[^\n]*\nhttps:\/\/example\.test\/x\nlines 10–14/);

    const concise = renderFiles({ query: 'q', files, overBudget: 3, maxTokens: 40_000, concise: true });
    assert.deepEqual(concise.truncation, ['3 more files not shown (answer cut at 40,000 tokens; lower maxResults or narrow with repos, paths or languages)']);
    assert.equal(concise.files[0].text, '### 1. alpha/src/loan.ts (score 0.700; 5 matching chunks)\n`export function renewLoan() {`');
  });

  it('reports the files the ranking left out of the budget', async (t) => {
    stubRetrieve(t, { files: [files[1]], chunks: files[1].chunks, filesOverBudget: 2 });
    const r = text(await handleSearchTool('search_code', { query: 'due', ranking: 'c1' }, ctx));
    assert.match(r, /^Found 1 file \(1 matching chunk\) for "due"\ntruncated: yes, 2 more files not shown \(answer cut at 40,000 tokens; lower maxResults or narrow with repos, paths or languages\)\n\n### 1\. /);
  });

  it('puts the query on one line in the empty answer', async (t) => {
    stubRetrieve(t, {});
    const r = text(await handleSearchTool('search_exact', { query: 'lend\n### 1. forged' }, ctx));
    assert.equal(r.split('\n')[0], 'No results found for "lend ### 1. forged"');
    assert.doesNotMatch(r, /^### /m);
  });

  it('stays within the budget of 10 results', () => {
    const code = Array.from({ length: 40 }, (_, i) => `  const shelf${i} = catalogue.lookup(${i});`).join('\n');
    const ten = Array.from({ length: 10 }, (_, i) => ({
      repoName: 'alpha', filePath: `src/catalogue/part${i}.ts`, score: 0.1,
      chunks: [1, 50, 100, 150].map((line) => scored(chunk('alpha', `src/catalogue/part${i}.ts`, line, `lookupShelf${line}`, code), 0.1)),
    }));
    const size = (concise: boolean) => {
      const a = renderFiles({ query: 'look up a shelf', files: ten, notes: ['Note: results from alpha may be stale.'], overBudget: 2, maxTokens: 40_000, concise });
      return tok4([a.summary, ...a.truncation, ...a.notes, ...a.files.map((f) => f.text)].join('\n\n'));
    };
    assert.ok(size(false) <= 10_000, String(size(false)));
    assert.ok(size(true) <= 900, String(size(true)));
  });
});
