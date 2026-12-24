/**
 * Every hosted tool over one fixture (fixtures/v3-output): the answers of one
 * call per tool, detailed and concise, its errors and the lockdown cases
 * against stored snapshots, the token budget of each tool, and the hosted and
 * local tool lists.
 *
 * A snapshot changes only when an intended change is stated: rerun with
 * UPDATE_SNAPSHOTS=1 (with the Zoekt binaries and ast-grep) and review the diff
 * of src/__tests__/__snapshots__. A budget changes only by a decision.
 */

import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  GRAPH_LIMITS, SIDE_MANIFEST_KEY, indexFromPath, invalidateRetriever, resetLlmConfig, resolveStorage,
} from '@esankhan3/anvil-knowledge-core';

import { resetServerConfig, resolvedKnowledgeConfig } from '../core/env-config.js';
import { GitHubClient } from '../github/client.js';
import { credentialsFromEnv } from '../github/credentials.js';
import { setGitHubClient } from '../github/shared.js';
import { openCommitWriter, syncCommitIndex } from '../history/commit-index-child.js';
import { configureLogger } from '../observability/logger.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import { handleAstGrepTool } from '../tools/ast-grep.js';
import { handleCommitTool } from '../tools/commits.js';
import { handleDependencyTool } from '../tools/dependencies.js';
import { handleExplainHistoryTool } from '../tools/explain-history.js';
import { handleFileTool } from '../tools/files.js';
import { handleGraphTool } from '../tools/graph.js';
import { handleGrepTool } from '../tools/grep.js';
import { handleHistoryTool } from '../tools/history-tools.js';
import { handleIndexTool } from '../tools/index-tools.js';
import { handleLineHistoryTool } from '../tools/line-history.js';
import { header, reposLine, truncatedLine, commitLine } from '../tools/output.js';
import { handleOwnerTool } from '../tools/owners.js';
import { handleProfileTool } from '../tools/profile.js';
import { handlePrImpactTool } from '../tools/pull-request-impact.js';
import { handlePullRequestTool } from '../tools/pull-requests.js';
import { handleSearchTool } from '../tools/search.js';
import { handleSearchHistoryTool } from '../tools/search-history.js';
import { setUntrustedIdForTests } from '../tools/untrusted.js';
import { AST_GREP_BIN, AST_GREP_SKIP_REASON } from './_ast-grep.js';
import { startFakeGitHub, type FakeGitHub } from './_github-fake.js';
import { BIN, baseEnv, startFakeEmbedder, tmp, type FakeEmbedder } from './_harness.js';
import { ZOEKT_SKIP_REASON, indexRepo, startZoekt, type ZoektServer } from './_zoekt.js';
import { NOW, markReady } from './fixtures/history-repo.js';
import { CAPPED, FOLDERS, OUTSIDE_TEXT, PUBLIC_BODY, QUARANTINED, makeV3Fixture, repoProfiles, type V3Fixture } from './fixtures/v3-output/build.js';

const PROJECT = 'v3-output';
const SNAPSHOTS = fileURLToPath(new URL('../../src/__tests__/__snapshots__/', import.meta.url));
const UPDATE = process.env.UPDATE_SNAPSHOTS === '1';
const ID = 'k7m2p9';
/** Tools that need a zoekt-webserver; without the binaries they are left out, with the reason. */
const NEEDS_ZOEKT: Record<string, string | false> = {
  grep_code: ZOEKT_SKIP_REASON,
  ast_grep: ZOEKT_SKIP_REASON || AST_GREP_SKIP_REASON,
};
const ENV_KEYS = [
  'CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_EMBEDDING_PROVIDER', 'CODE_SEARCH_EMBEDDING_BASE_URL',
  'CODE_SEARCH_EMBEDDING_MODEL', 'CODE_SEARCH_EMBEDDING_DIMENSIONS', 'CODE_SEARCH_RERANKER_PROVIDER', 'ANVIL_LLM_MODE', 'CODE_SEARCH_LLM_MODE',
  'CODE_SEARCH_INDEX_CONCURRENCY', 'CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_INVENTORY', 'CODE_SEARCH_FRESH_CLONES', 'CODE_SEARCH_HISTORY_DAYS',
  'CODE_SEARCH_LOCKDOWN', 'CODE_SEARCH_SIDE_INDEX', 'CODE_SEARCH_ZOEKT_ADDR', 'CODE_SEARCH_ZOEKT_INDEX_DIR', 'CODE_SEARCH_AST_GREP_BIN',
  'CODE_SEARCH_PR_IMPACT', 'CODE_SEARCH_HIDDEN_TOOLS', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE',
];
const stash: Record<string, string | undefined> = {};

let root = '';
let data = '';
let sources = '';
let fx: V3Fixture;
let embedder: FakeEmbedder;
let fake: FakeGitHub;
let zoekt: ZoektServer | null = null;

const ctx = (): ServerContext => ({
  projectName: PROJECT, directoryPath: sources, indexReady: true, startedAt: NOW.getTime(),
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});

interface Answered { tool: string; args: Record<string, unknown>; isError: boolean; text: string }

async function call(tool: string, args: Record<string, unknown>): Promise<Answered> {
  const c = ctx();
  const signal = undefined;
  const r = (await handleSearchTool(tool, args, c))
    ?? (await handleGraphTool(tool, args, c))
    ?? (await handleProfileTool(tool, args, c))
    ?? (await handleIndexTool(tool, args, c))
    ?? (await handleFileTool(tool, args, c, signal))
    ?? (await handleGrepTool(tool, args, c, signal))
    ?? (await handleAstGrepTool(tool, args, c, signal))
    ?? (await handleCommitTool(tool, args, c, signal))
    ?? (await handleLineHistoryTool(tool, args, c, signal))
    ?? (await handlePullRequestTool(tool, args, c, signal))
    ?? (await handlePrImpactTool(tool, args, c, signal))
    ?? (await handleHistoryTool(tool, args, c, signal))
    ?? (await handleExplainHistoryTool(tool, args, c, signal))
    ?? (await handleSearchHistoryTool(tool, args, c, signal))
    ?? (await handleDependencyTool(tool, args, c))
    ?? (await handleOwnerTool(tool, args, c));
  assert.ok(r, `${tool} not served`);
  const text = r.content.map((x) => x.text).join('\n').split(root).join('<TMP>');
  return { tool, args, isError: r.isError === true, text };
}

/** Compare the calls that can run here with the stored entries of the same calls. */
function matchSnapshot(file: string, got: unknown[], want: (stored: any) => boolean = () => true): void {
  const path = join(SNAPSHOTS, file);
  if (UPDATE) {
    writeFileSync(path, `${JSON.stringify(got, null, 2)}\n`);
    return;
  }
  assert.ok(existsSync(path), `snapshot ${file} missing: run once with UPDATE_SNAPSHOTS=1`);
  const stored = (JSON.parse(readFileSync(path, 'utf-8')) as unknown[]).filter(want);
  assert.equal(got.length, stored.length, `${file}: number of calls`);
  got.forEach((entry, i) => assert.deepEqual(entry, stored[i], `${file} call ${i + 1}`));
}
const runnable = (entry: { tool: string }): boolean => !NEEDS_ZOEKT[entry.tool];

const tok4 = (text: string): number => Math.ceil(text.length / 4);
/** The answer is within the tool's token budget. */
function assertBudget(tool: string, text: string, ceiling: number): void {
  assert.ok(tok4(text) <= ceiling, `${tool}: ${tok4(text)} tok4, budget ${ceiling}`);
}

interface Case {
  tool: string;
  args: Record<string, unknown>;
  /** Detailed ceiling (tok4). */
  max: number;
  /** Concise ceiling, for the tools with a concise form. */
  concise?: number;
}

/** One call per hosted tool, each made to hit the tool's caps where the fixture can. */
function cases(): Case[] {
  return [
    { tool: 'search_code', args: { query: 'parcel shelf of bay' }, max: 10_000, concise: 900 },
    { tool: 'search_semantic', args: { query: 'parcel shelf of bay' }, max: 10_000, concise: 900 },
    { tool: 'search_exact', args: { query: 'parcel' }, max: 10_000, concise: 900 },
    { tool: 'get_code_snippet', args: { repo: 'acme/depot-api', file: 'src/intake/register.ts' }, max: 10_000 },
    { tool: 'find_callers', args: { function: 'registerParcel' }, max: 3_200, concise: 900 },
    { tool: 'find_dependencies', args: { function: 'dispatchBatch' }, max: 3_200, concise: 900 },
    { tool: 'impact_analysis', args: { repo: 'acme/depot-api', file: 'src/intake/register.ts', entity: 'registerParcel' }, max: 7_200, concise: 1_900 },
    { tool: 'trace_path', args: { from: 'depot-api::src/intake/register.ts::registerParcel', direction: 'callers' }, max: 2_800, concise: 1_200 },
    { tool: 'search_graph', args: { name: 'parcel' }, max: 3_300, concise: 1_100 },
    { tool: 'find_dead_code', args: { repo: 'acme/depot-api' }, max: 3_300, concise: 1_100 },
    { tool: 'get_repo_graph', args: { repo: 'acme/depot-api' }, max: 5_500, concise: 2_000 },
    { tool: 'get_cross_repo_edges', args: {}, max: 6_500, concise: 1_500 },
    { tool: 'get_architecture', args: {}, max: 2_000 },
    { tool: 'get_repo_profile', args: { repo: 'acme/depot-api' }, max: 3_000 },
    { tool: 'list_repos', args: {}, max: 10_000 },
    { tool: 'index_status', args: {}, max: 3_000 },
    { tool: 'read_file', args: { repo: 'acme/depot-api', path: 'src/manifest.ts' }, max: 20_000 },
    { tool: 'list_tree', args: { repo: 'acme/depot-api', depth: 3 }, max: 10_000 },
    { tool: 'grep_code', args: { pattern: 'registerParcel' }, max: 10_000 },
    { tool: 'list_commits', args: { repo: 'acme/depot-api' }, max: 2_000 },
    { tool: 'get_line_history', args: { repo: 'acme/depot-api', path: 'src/ledger.ts', startLine: 1, endLine: 40 }, max: 10_000 },
    { tool: 'get_commit_pull_requests', args: { repo: 'parcel-sdk', commits: ['owner', 'collaborator', 'contributor', 'outsider', 'bot'].map((n) => fx.sha[n]) }, max: 10_000 },
    { tool: 'get_pull_request', args: { repo: 'acme/depot-api', number: 7 }, max: 7_500 },
    { tool: 'pull_request_impact', args: { repo: 'parcel-sdk', number: 4 }, max: 10_000, concise: 4_000 },
    { tool: 'get_diff', args: { repo: 'acme/depot-api', commit: fx.sha.wide }, max: 10_000, concise: 4_000 },
    { tool: 'get_blame', args: { repo: 'acme/depot-api', path: 'src/manifest.ts', startLine: 1, endLine: 500 }, max: 10_000 },
    { tool: 'explain_history', args: { repo: 'acme/depot-api', path: 'src/manifest.ts', startLine: 1, endLine: 40 }, max: 8_000, concise: 3_200 },
    { tool: 'search_history', args: { query: 'belt scanner', repos: ['acme/depot-api'] }, max: 10_000, concise: 4_000 },
    { tool: 'find_package_usage', args: { package: 'express' }, max: 10_000, concise: 2_500 },
    { tool: 'get_repo_dependencies', args: { repo: 'acme/depot-api' }, max: 10_000, concise: 4_000 },
    { tool: 'get_owners', args: { repo: 'acme/depot-api', path: 'src/intake' }, max: 10_000, concise: 800 },
    { tool: 'find_owned_by', args: { owner: '@acme/intake' }, max: 10_000, concise: 1_500 },
    { tool: 'ast_grep', args: { pattern: 'export function $NAME($$$ARGS) { $$$BODY }', language: 'typescript' }, max: 10_000, concise: 4_000 },
  ];
}

/** The tools with a `response_format`; their concise answer is at most 40% of the detailed one.
 *  The concise ceilings of the three inventory tools are inventory-tools.test.ts's. */
const CONCISE_TOOLS = [
  'search_code', 'search_semantic', 'search_exact', 'find_callers', 'find_dependencies', 'impact_analysis', 'trace_path', 'search_graph',
  'find_dead_code', 'get_repo_graph', 'get_cross_repo_edges', 'pull_request_impact', 'get_diff', 'explain_history', 'search_history',
  'ast_grep', 'get_repo_dependencies', 'find_package_usage', 'get_owners', 'find_owned_by',
];

/** Exempt from the ratio: concise is one line per item. Their token ceilings still apply. */
const RATIO_EXEMPT = ['get_cross_repo_edges', 'pull_request_impact', 'search_history', 'find_owned_by'];
/** Ratio judged in inventory-tools.test.ts, on the typical call: this fixture's
 *  call finds 2 places, and the header alone is over 40% of so short an answer. */
const RATIO_ELSEWHERE = ['find_package_usage'];

/** One error per tool: a repo that is not there, or an argument it cannot take. */
function errorCalls(): Array<[string, Record<string, unknown>]> {
  const repo = 'depot-ap';
  return [
    ['search_code', { query: 'parcel', repos: repo }],
    ['search_semantic', { query: 'parcel', repos: repo }],
    ['search_exact', { query: '   ' }],
    ['get_code_snippet', { repo, file: 'src/notes.ts' }],
    ['find_callers', { function: 'registerParcel', repo }],
    ['find_dependencies', { function: 'registerParcel', repo }],
    ['impact_analysis', { repo, file: 'src/notes.ts' }],
    ['trace_path', { from: 'registerParcel', repo }],
    ['search_graph', { name: 'parcel', repo }],
    ['find_dead_code', { repo }],
    ['get_repo_graph', { repo }],
    ['get_cross_repo_edges', { repo }],
    ['get_architecture', { repo }],
    ['get_repo_profile', { repo }],
    ['list_repos', { limit: 0 }],
    ['index_status', { repo }],
    ['read_file', { repo: 'acme/depot-api', path: 'src/none.ts' }],
    ['list_tree', { repo, path: 'src' }],
    ['grep_code', { pattern: '' }],
    ['list_commits', { repo }],
    ['get_line_history', { repo: 'acme/depot-api', path: 'src/ledger.ts' }],
    ['get_commit_pull_requests', { repo, commits: ['0000000'] }],
    ['get_pull_request', { repo: 'acme/depot-api', number: 999 }],
    ['pull_request_impact', { repo: 'acme/depot-api' }],
    ['get_diff', { repo: 'acme/depot-api', commit: '0000000', base: '1111111' }],
    ['get_blame', { repo: 'acme/depot-api', path: 'src/none.ts' }],
    ['explain_history', { repo }],
    ['search_history', { in: 'diffs', literal: 'parcel' }],
    ['find_package_usage', { package: '' }],
    ['get_repo_dependencies', { repo }],
    ['get_owners', { repo }],
    ['find_owned_by', { owner: '' }],
    ['ast_grep', { language: 'typescript' }],
  ];
}

/** The public-repo case of each tool that prints GitHub text. */
function lockdownCalls(): Array<[string, Record<string, unknown>]> {
  const repo = 'parcel-sdk';
  return [
    ['get_pull_request', { repo, number: 4 }],
    ['get_commit_pull_requests', { repo, commits: ['owner', 'contributor', 'outsider', 'bot'].map((n) => fx.sha[n]) }],
    ['list_commits', { repo, perPage: 3 }],
    ['get_line_history', { repo, path: 'src/client.ts', startLine: 2, endLine: 2, maxCommits: 3 }],
    ['pull_request_impact', { repo, number: 4 }],
    ['get_diff', { repo, commit: fx.sha.outsider }],
    ['get_blame', { repo, path: 'src/client.ts' }],
    ['explain_history', { repo, path: 'src/client.ts', startLine: 2, endLine: 2 }],
    // A word only the bodies have, lower case: the header echoes the query, and the check below is case-sensitive.
    ['search_history', { query: PUBLIC_BODY.toLowerCase(), repos: [repo] }],
  ];
}

before(async () => {
  for (const k of ENV_KEYS) stash[k] = process.env[k];
  root = tmp('cs-v3-');
  data = join(root, 'data');
  sources = join(root, 'ws');
  mock.timers.enable({ apis: ['Date'], now: NOW });
  configureLogger({ structured: false, write: () => {} });
  embedder = await startFakeEmbedder(47410);
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, {
    CODE_SEARCH_DATA_DIR: data, CODE_SEARCH_SOURCES_DIR: sources,
    CODE_SEARCH_EMBEDDING_PROVIDER: 'custom', CODE_SEARCH_EMBEDDING_BASE_URL: embedder.url,
    CODE_SEARCH_EMBEDDING_MODEL: 'fake', CODE_SEARCH_EMBEDDING_DIMENSIONS: '16',
    CODE_SEARCH_RERANKER_PROVIDER: 'none', ANVIL_LLM_MODE: 'none', CODE_SEARCH_LLM_MODE: 'none',
    // One repo at a time: parallel workers merge the graph in the order they finish.
    CODE_SEARCH_INDEX_CONCURRENCY: '1', CODE_SEARCH_SIDE_INDEX: '1',
    CODE_SEARCH_FILE_TOOLS: '1', CODE_SEARCH_INVENTORY: '1', CODE_SEARCH_FRESH_CLONES: '1', CODE_SEARCH_HISTORY_DAYS: '365',
  });
  if (AST_GREP_BIN) process.env.CODE_SEARCH_AST_GREP_BIN = AST_GREP_BIN;
  resetServerConfig();
  resetLlmConfig();

  fx = makeV3Fixture(sources);
  for (const f of FOLDERS) markReady(join(sources, f.folder));
  GRAPH_LIMITS.maxFilesByRepo.set(CAPPED.folder, CAPPED.files);
  await indexFromPath(PROJECT, sources, { config: resolvedKnowledgeConfig() });

  const blobs = resolveStorage(PROJECT, resolvedKnowledgeConfig()).blobs;
  const manifest = await blobs.getJson<Record<string, unknown>>(SIDE_MANIFEST_KEY);
  assert.ok(manifest, 'the index run published no side manifest');
  await blobs.putJson(SIDE_MANIFEST_KEY, {
    ...manifest,
    quarantine: { [QUARANTINED]: { firstFailedAt: '2026-12-20T08:00:00.000Z', lastFailedAt: '2026-12-22T08:00:00.000Z', failures: 3, lastGoodCommit: null, reason: 'row 1: content' } },
  });
  // Profiles, as an index run with an LLM writes them: get_architecture and get_repo_profile answer with their real budgets.
  for (const [folder, profile] of repoProfiles()) await blobs.putJson(`${folder}/profile.json`, profile);
  await invalidateRetriever();

  const commits = await openCommitWriter();
  assert.ok(commits, 'no sqlite driver');
  await syncCommitIndex(commits, { root: sources, now: NOW });
  commits.close();

  if (!ZOEKT_SKIP_REASON) {
    const index = join(root, 'zoekt');
    for (const f of FOLDERS) indexRepo(index, join(sources, f.folder));
    zoekt = await startZoekt(index, FOLDERS.length);
    process.env.CODE_SEARCH_ZOEKT_ADDR = zoekt.addr;
    process.env.CODE_SEARCH_ZOEKT_INDEX_DIR = index;
  }

  fake = await startFakeGitHub();
  fake.acceptedTokens.add('ghp_static');
  fake.repos = fx.github;
  setGitHubClient(new GitHubClient(credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' }), { apiUrl: fake.url }));
  setUntrustedIdForTests(ID);
  clearRepoIdentityCache();
});

after(async () => {
  GRAPH_LIMITS.maxFilesByRepo.clear();
  mock.timers.reset();
  configureLogger({ structured: false });
  setGitHubClient(null);
  setUntrustedIdForTests(null);
  clearRepoIdentityCache();
  await zoekt?.stop();
  await fake?.close();
  await invalidateRetriever();
  await embedder.close();
  rmSync(root, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (stash[k] === undefined) delete process.env[k];
    else process.env[k] = stash[k];
  }
  resetServerConfig();
  resetLlmConfig();
});

describe('answers of every tool', () => {
  const detailed = new Map<string, string>();
  const concise = new Map<string, string>();

  before(async () => {
    for (const c of cases()) {
      if (NEEDS_ZOEKT[c.tool]) continue;
      for (const [map, args] of [[detailed, c.args], [concise, { ...c.args, response_format: 'concise' }]] as const) {
        if (map === concise && !CONCISE_TOOLS.includes(c.tool)) continue;
        const r = await call(c.tool, args);
        assert.equal(r.isError, false, `${c.tool}: ${r.text}`);
        map.set(c.tool, r.text);
      }
    }
  });

  const entries = (map: Map<string, string>, format?: string) => cases().filter((c) => map.has(c.tool))
    .map((c) => ({ tool: c.tool, args: { ...c.args, ...(format ? { response_format: format } : {}) }, text: map.get(c.tool)! }));

  it('calls each of the 33 hosted tools once', () => {
    assert.equal(new Set(cases().map((c) => c.tool)).size, 33);
    assert.deepEqual(cases().filter((c) => c.concise).map((c) => c.tool).sort(), [...CONCISE_TOOLS].sort());
  });

  it('detailed answers match the snapshot', () => matchSnapshot('output-v3-detailed.json', entries(detailed), runnable));
  it('concise answers match the snapshot', () => matchSnapshot('output-v3-concise.json', entries(concise, 'concise'), runnable));

  for (const [tool, reason] of Object.entries(NEEDS_ZOEKT)) {
    it(`${tool} can run here`, { skip: reason }, () => assert.ok(detailed.has(tool)));
  }

  it('each answer is within its budget', () => {
    for (const c of cases()) {
      if (!detailed.has(c.tool)) continue;
      assertBudget(c.tool, detailed.get(c.tool)!, c.max);
      if (c.concise) assertBudget(`${c.tool} concise`, concise.get(c.tool)!, c.concise);
    }
  });

  it('index_status of one repo is within its budget', async () => {
    assertBudget('index_status repo', (await call('index_status', { repo: 'acme/depot-api' })).text, 600);
    const profiled = (await call('get_architecture', { repo: 'acme/depot-api' })).text;
    assertBudget('get_architecture repo', profiled, 3_000);
    assert.match(profiled, /^# depot-api\n\n\*\*Role:\*\* service\n\*\*Domain:\*\* parcel-intake\n/);
    assert.doesNotMatch(profiled, /No profile/);
  });

  it('get_architecture and get_repo_profile answer from the profiles, with their caps hit', () => {
    const overview = detailed.get('get_architecture')!;
    assert.match(overview, /^# Project Repos\nFound 46 profiled repos in 4 roles and 40 domains\ntruncated: yes, not every repo and domain shown /);
    assert.match(overview, /^## By domain \(top 30 of 40\)$/m);
    assert.match(overview, /^- service \(32\): .*\(\+27 more\)$/m, 'at most 5 repos named per row');
    assert.ok(overview.endsWith('\n\nMore: list_repos lists repos; get_architecture repo=<name> profiles one'), overview);
    assert.doesNotMatch(overview, /No architecture data/);
    assert.match(detailed.get('get_repo_profile')!, /^# depot-api\n/);
    assert.doesNotMatch(detailed.get('get_repo_profile')!, /No profile/);
  });

  for (const tool of CONCISE_TOOLS.filter((t) => !RATIO_EXEMPT.includes(t) && !RATIO_ELSEWHERE.includes(t))) {
    it(`${tool}: the concise answer is at most 40% of the detailed one`, { skip: NEEDS_ZOEKT[tool] ?? false }, () => {
      const [short, long] = [concise.get(tool)!, detailed.get(tool)!];
      assert.ok(short.length <= 0.4 * long.length, `${tok4(short)} of ${tok4(long)} tok4`);
    });
  }

  it('the fixture hits the caps it is meant to', () => {
    assert.match(detailed.get('find_callers')!, /^Found 40 callers .*\(showing 30\)\ntruncated: yes, 10 more callers/m);
    for (const tool of ['find_dependencies', 'impact_analysis', 'trace_path', 'search_graph', 'find_dead_code', 'get_cross_repo_edges']) {
      assert.match(detailed.get(tool)!, /^truncated: yes/m, tool);
    }
    assert.match(detailed.get('find_callers')!, /…`$/m, 'a line cut at 160 characters');
    assert.match(detailed.get('index_status')!, /stale-feed/);
  });

  it('a header with every line is at most 200 tok4', () => {
    const counts: Array<[string, number]> = Array.from({ length: 10 }, (_, i) => [`depot-service-${i}`, 40 - i]);
    const all = header({
      title: '# Callers of "registerParcel" (calls)',
      summary: 'Found 220 callers in 61 files across 10 repos (showing 30)',
      truncated: truncatedLine({ what: '190 more callers', limit: 'limit 30', how: 'raise limit, up to 200, or pass repo' }),
      repos: reposLine(counts),
      coverage: ['depot-api: graph at 0123456789ab (2,000 of 2,412 source files; capped at 2,000)'],
      missing: ['parcel-sdk (GitHub answered 502; retry)'],
      commit: commitLine('0'.repeat(40), '2026-12-01T00:00:00Z', 'graph'),
    });
    assertBudget('header', all, 200);
  });
});

describe('errors', () => {
  it('one per tool, against the snapshot', async () => {
    assert.equal(new Set(errorCalls().map(([tool]) => tool)).size, 33);
    const got: Answered[] = [];
    for (const [tool, args] of errorCalls()) {
      if (NEEDS_ZOEKT[tool]) continue;
      got.push(await call(tool, args));
    }
    matchSnapshot('output-v3-errors.json', got, runnable);
  });
});

describe('lockdown', () => {
  const run = async (lockdown: 'public' | 'off'): Promise<Array<Answered & { lockdown: string }>> => {
    process.env.CODE_SEARCH_LOCKDOWN = lockdown;
    try {
      const got: Array<Answered & { lockdown: string }> = [];
      for (const [tool, args] of lockdownCalls()) got.push({ lockdown, ...(await call(tool, args)) });
      return got;
    } finally {
      delete process.env.CODE_SEARCH_LOCKDOWN;
    }
  };

  it('every tool that prints GitHub text withholds outside text in a public repo, and wraps it when off', async () => {
    const on = await run('public');
    const off = await run('off');
    for (const r of [...on, ...off]) assert.equal(r.isError, false, `${r.tool}: ${r.text}`);
    for (const r of on) {
      assert.ok(!r.text.includes(PUBLIC_BODY), `${r.tool} prints a commit body:\n${r.text}`);
      assert.ok(!r.text.includes(`${OUTSIDE_TEXT} `), `${r.tool} prints outside text:\n${r.text}`);
    }
    // Off, the same calls show that text, so the check above is not empty.
    for (const tool of ['get_pull_request', 'get_commit_pull_requests', 'pull_request_impact', 'explain_history']) {
      assert.ok(off.find((r) => r.tool === tool)!.text.includes(OUTSIDE_TEXT), `${tool} with lockdown off`);
    }
    for (const tool of ['get_diff', 'search_history']) {
      assert.ok(off.find((r) => r.tool === tool)!.text.includes(PUBLIC_BODY), `${tool} with lockdown off`);
    }
    matchSnapshot('output-v3-lockdown.json', [...on, ...off]);
  });
});

describe('tools/list', () => {
  async function listTools(extra: Record<string, string>): Promise<Array<{ name: string }>> {
    const env = baseEnv({ home: join(root, 'home'), dataDir: join(root, 'list-data'), extra });
    const client = new Client({ name: 'output-v3-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [BIN.mcp, '--local', '--project', 'list'], env: env as Record<string, string>, stderr: 'ignore' }));
    try {
      return (await client.listTools()).tools;
    } finally {
      await client.close();
    }
  }
  const hosted = (history: boolean): Record<string, string> => ({
    CODE_SEARCH_FILE_TOOLS: '1', CODE_SEARCH_INVENTORY: '1', CODE_SEARCH_FRESH_CLONES: '1', CODE_SEARCH_SOURCES_DIR: sources,
    CODE_SEARCH_ZOEKT_INDEX_DIR: join(root, 'zoekt'),
    ...(AST_GREP_BIN ? { CODE_SEARCH_AST_GREP_BIN: AST_GREP_BIN } : {}),
    ...(history ? { CODE_SEARCH_HISTORY_DAYS: '365' } : {}),
  });

  it('hosted: 33 tools, the ones called above; 29 with history off', { skip: AST_GREP_SKIP_REASON }, async () => {
    const tools = await listTools(hosted(true));
    assert.deepEqual(tools.map((t) => t.name).sort(), cases().map((c) => c.tool).sort());
    assert.equal((await listTools(hosted(false))).length, 29);
    matchSnapshot('tools-list-hosted.json', tools);
  });

  it('local', async () => {
    const tools = await listTools({});
    assert.ok(tools.some((t) => t.name === 'detect_changes'));
    matchSnapshot('tools-list-local.json', tools);
  });
});
