/**
 * The output conventions in the search, snippet, profile and index tools:
 * repo arguments, coverage of empty answers, the truncation and repos lines,
 * concise answers and index_status.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  VectorStore, createSystemGraphSqliteWriter, invalidateRetriever, resetLlmConfig, resolveStorage,
  type CodeChunk, type RepoProfile,
} from '@esankhan3/anvil-knowledge-core';

import { handleSearchTool } from '../tools/search.js';
import { handleIndexTool } from '../tools/index-tools.js';
import { handleProfileTool } from '../tools/profile.js';
import { resetServerConfig, resolvedKnowledgeConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';
import { makeRepo, tmp } from './_harness.js';

const PROJECT = 'outputs';
const ENV: Record<string, string> = {
  CODE_SEARCH_EMBEDDING_PROVIDER: 'ollama',
  CODE_SEARCH_OLLAMA_HOST: 'http://127.0.0.1:47362',
  CODE_SEARCH_EMBEDDING_DIMENSIONS: '4',
  CODE_SEARCH_RERANKER_PROVIDER: 'none',
  ANVIL_LLM_MODE: 'none',
  CODE_SEARCH_LLM_MODE: 'none',
};
const stash: Record<string, string | undefined> = {};
let data = '';
let root = '';

const ctx = { projectName: PROJECT, directoryPath: null, indexReady: true } as ServerContext;
const text = (r: any): string => r.content[0].text;
const search = (args: Record<string, unknown>) => handleSearchTool('search_exact', args, ctx);
const snippet = (args: Record<string, unknown>) => handleSearchTool('get_code_snippet', args, ctx);
const status = (args: Record<string, unknown> = {}) => handleIndexTool('index_status', args, ctx);

const chunk = (repoName: string, filePath: string, content: string): CodeChunk => ({
  id: `${repoName}::${filePath}`, filePath, repoName, project: PROJECT, startLine: 1, endLine: 3,
  content, contextPrefix: '', contextualizedContent: content, language: 'typescript',
  entityType: 'function', entityName: 'lend', tokens: 10, imports: [], exports: [],
});

/** 60 repos with nothing indexed, so the lists and the summary have something to count. */
const EMPTY = Array.from({ length: 60 }, (_, i) => `empty${String(i).padStart(2, '0')}`);
const SHA = 'c'.repeat(40);

before(async () => {
  for (const k of ['CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_ZOEKT_INDEX_DIR', ...Object.keys(ENV)]) stash[k] = process.env[k];
  data = tmp('out-data-');
  root = tmp('out-repos-');
  delete process.env.CODE_SEARCH_ZOEKT_INDEX_DIR;
  Object.assign(process.env, ENV, { CODE_SEARCH_DATA_DIR: data, CODE_SEARCH_SOURCES_DIR: root });
  resetServerConfig();
  resetLlmConfig();

  const catalog = makeRepo(root, 'catalog', { 'src/lend.ts': 'export const lend = 1;\n', 'vendor/dep.ts': 'x\n' });
  symlinkSync('lend.ts', join(catalog, 'src', 'link.ts'));
  makeRepo(root, 'loans', { 'src/due.ts': 'export const due = 1;\n' });
  for (const name of EMPTY) mkdirSync(join(root, name, '.git'), { recursive: true });

  mkdirSync(join(data, PROJECT), { recursive: true });
  const store = new VectorStore(join(data, PROJECT, 'lancedb'));
  await store.init();
  const chunks = [chunk('catalog', 'src/lend.ts', 'export function lend() { return "shelfmark"; }'), chunk('loans', 'src/due.ts', 'export const due = "shelfmark";')];
  await store.upsertChunks(chunks.map((c) => ({ ...c, embedding: [1, 0, 0, 0] })));
  await store.ensureFtsIndex();

  const blobs = resolveStorage(PROJECT, resolvedKnowledgeConfig()).blobs;
  await blobs.putJson('index_stats.json', {
    repos: [{ name: 'catalog', chunkCount: 1 }, { name: 'loans', chunkCount: 1 }, ...EMPTY.map((name) => ({ name, chunkCount: 0 }))],
    totalChunks: 2, totalTokens: 20, crossRepoEdges: 0, embeddingProvider: 'ollama', lastIndexed: '2031-01-01T00:00:00.000Z',
    graph: { buildVersion: 2, currentRepos: 2, capped: [{ repo: 'catalog', sourceFiles: 2412, graphedFiles: 2000, cap: 2000 }] },
  });
  await blobs.putJson('catalog/index_meta.json', { lastIndexedSha: SHA, lastIndexedAt: '2031-01-01T00:00:00.000Z', embeddingProvider: 'ollama', files: { 'src/lend.ts': {} }, graphVersion: 2 });
  const graph = (await createSystemGraphSqliteWriter(join(data, PROJECT)))!;
  graph.setRepoCommits(new Map([['catalog', SHA]]));
  graph.setRepoCoverage(new Map([['catalog', { sourceFiles: 2412, graphedFiles: 2000, cap: 20_000 }]]));
  graph.finalize();
  const profile: RepoProfile = { name: 'catalog', role: 'api', domain: 'library', description: 'd'.repeat(400), technologies: [], entryPoints: [], exposes: [], consumes: [] } as unknown as RepoProfile;
  await blobs.putJson('catalog/profile.json', profile);
});

after(async () => {
  await invalidateRetriever();
  rmSync(data, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  for (const [k, v] of Object.entries(stash)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetServerConfig();
  resetLlmConfig();
});

describe('search tools', () => {
  it('an empty answer over named repos says what was searched of each', async () => {
    assert.equal(text(await search({ query: 'qqnothing', repos: ['CATALOG', 'empty00'] })), [
      'No results found for "qqnothing"', 'truncated: no',
      'coverage: catalog: search at cccccccccccc', 'coverage: empty00: search at none (0 chunks: nothing indexed)',
    ].join('\n'));
  });

  it('an empty answer over all repos counts them in one line', async () => {
    assert.match(text(await search({ query: 'qqnothing' })), /\ncoverage: searched 62 repos; 60 have 0 search chunks \(index_status lists them\)$/);
  });

  it('unknown names go on a missing: line beside known ones, and are an error alone', async () => {
    assert.match(text(await search({ query: 'shelfmark', repos: ['catalog', 'catalg'] })), /\nmissing: catalg \(unknown repo; close matches: catalog\)\n\n### 1\. catalog\//);
    const none = await search({ query: 'shelfmark', repos: 'catalg' });
    assert.equal(none!.isError, true);
    assert.match(text(none), /^search_exact: Unknown repo "catalg"\. Close matches: catalog\./);
  });

  it('a concise answer keeps the header and drops code and links', async () => {
    const detailed = text(await search({ query: 'shelfmark' }));
    const concise = text(await search({ query: 'shelfmark', response_format: 'concise' }));
    assert.match(concise, /^Found 2 files \(2 matching chunks\) for "shelfmark"\ntruncated: no\nrepos \(shown\): catalog 1 @ cccccccccccc, loans 1\n\n### 1\. /);
    assert.doesNotMatch(concise, /```|https:/);
    assert.ok(concise.length < detailed.length);
  });

  it('a full page says more files may exist', async () => {
    assert.match(text(await search({ query: 'shelfmark', maxResults: 1 })), /\ntruncated: yes, more files exist \(maxResults 1; raise it, up to 50\)\n/);
  });

  it('the index not being ready is an error', async () => {
    const r = await handleSearchTool('search_code', { query: 'x' }, { ...ctx, indexReady: false });
    assert.equal(r!.isError, true);
    assert.match(text(r), /^search_code: Index not ready/);
  });
});

describe('get_code_snippet', () => {
  it('names the indexed commit and takes org-less repo names in any case', async () => {
    assert.match(text(await snippet({ repo: 'Catalog', file: 'src/lend.ts' })), /^Commit: c{40} \(search\)\n\n### catalog\/src\/lend\.ts:1-3 — lend\n/);
    assert.equal((await snippet({ repo: 'nope', file: 'a.ts' }))!.isError, true);
  });

  it('not found: says why the file is not indexed', async () => {
    const why = async (file: string) => {
      const r = await snippet({ repo: 'catalog', file });
      assert.notEqual(r!.isError, true);
      return text(r).split('\n')[1];
    };
    assert.match(await why('src/gone.ts'), /^coverage: catalog\/src\/gone\.ts: not in the clone at [0-9a-f]{12}$/);
    assert.equal(await why('vendor/dep.ts'), 'coverage: catalog/vendor/dep.ts: under a folder the indexer skips (vendor)');
    assert.equal(await why('src/link.ts'), 'coverage: catalog/src/link.ts: a symlink (not indexed)');
    assert.equal(await why('../loans/src/due.ts'), 'coverage: catalog: search at cccccccccccc');
  });
});

describe('index_status', () => {
  it('lists counts and at most 50 rows, not every repo', async () => {
    const t = text(await status());
    assert.match(t, /\nGraph: 2 of 62 repos at build version 2\n/);
    assert.match(t, /\n## Repos with 0 search chunks \(60\)\ntruncated: yes, 10 more repos not shown \(50 rows per list; index_status repo=<name> shows one repo\)\n- empty00\n/);
    assert.match(t, /\n- empty49\n/);
    assert.doesNotMatch(t, /empty50|- loans/);
    assert.match(t, /\n## Repos with a capped graph \(1\)\ntruncated: no\n- catalog: 2,000 of 2,412 source files$/);
  });

  it('repo: what each index holds of it', async () => {
    assert.equal(text(await status({ repo: 'catalog' })), [
      '# Index coverage: catalog',
      'search: cccccccccccc · 2031-01-01T00:00:00.000Z · 1 chunks · 1 files',
      'graph: cccccccccccc · 2,000 of 2,412 source files graphed (cap 20,000) · build version 2',
      'quarantine: none',
    ].join('\n'));
    assert.match(text(await status({ repo: 'empty00' })), /\nsearch: none \(0 chunks: nothing indexed\)\ngraph: none\n/);
    assert.equal((await status({ repo: 'nope' }))!.isError, true);
  });
});

describe('profile tools', () => {
  it('list_repos cuts a description at 300 characters', async () => {
    const t = text(await handleProfileTool('list_repos', { query: 'library' }, ctx));
    assert.match(t, new RegExp(`\\| d{299}…`));
  });

  it('get_repo_profile resolves the repo argument', async () => {
    assert.match(text(await handleProfileTool('get_repo_profile', { repo: 'CATALOG' }, ctx)), /^# catalog\n/);
    const unknown = await handleProfileTool('get_repo_profile', { repo: 'catalg' }, ctx);
    assert.equal(unknown!.isError, true);
    assert.match(text(unknown), /Close matches: catalog/);
  });
});
