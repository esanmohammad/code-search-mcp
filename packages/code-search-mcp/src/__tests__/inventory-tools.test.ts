/**
 * The four inventory tools over three indexed temp repos: full answers against
 * the stored goldens (UPDATE_SNAPSHOTS=1 rewrites them; review the diff),
 * size budgets, errors, the authorship states and the index_status line.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {
  buildKBFromPath, extractDependencies, extractOwners, failedOwners, getBlobStore, invalidateRetriever, listTracked, resetLlmConfig, type OwnersRecord, type RepoStateRow,
} from '@esankhan3/anvil-knowledge-core';

import { resetServerConfig, resolvedKnowledgeConfig } from '../core/env-config.js';
import { markReady } from './fixtures/history-repo.js';
import { HistoryReadTimeout, type PathAuthor } from '../history/git-read.js';
import type { ServerContext } from '../server.js';
import { handleDependencyTool, inventoryCoverage, missingRecords, registerDependencyTools } from '../tools/dependencies.js';
import { handleIndexTool } from '../tools/index-tools.js';
import { handleOwnerTool, OWNER_HOOKS, OWNER_LIMITS, parseOwnerQuery, registerOwnerTools } from '../tools/owners.js';
import { BIN, baseEnv, exitWithin, getJson, makeRepo, spawnProc, tmp, waitFor } from './_harness.js';

const GOLDEN = fileURLToPath(new URL('../../src/__tests__/__snapshots__/inventory-tools.json', import.meta.url));
const PROJECT = 'inventory-tools';
const ENV = [
  'CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_INVENTORY', 'CODE_SEARCH_FRESH_CLONES', 'CODE_SEARCH_HISTORY_DAYS',
  'ANVIL_LLM_MODE', 'CODE_SEARCH_LLM_MODE', 'GIT_AUTHOR_DATE', 'GIT_COMMITTER_DATE',
];

const json = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';
const tarball = (name: string, version: string) => `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`;

/** A library-lending monorepo: npm workspaces, a yarn and a pnpm subproject, Go, composer and pip. */
const SHELF: Record<string, string> = {
  'package.json': json({
    name: '@acme/shelf', workspaces: ['packages/*'],
    dependencies: { 'isbn-tools': '^2.3.0', 'barcode-utils': 'file:../barcode-utils' },
    devDependencies: { 'test-runner': '^2.1.0' },
  }),
  'package-lock.json': json({
    name: '@acme/shelf', lockfileVersion: 3,
    packages: {
      '': { name: '@acme/shelf', workspaces: ['packages/*'], dependencies: { 'isbn-tools': '^2.3.0', 'barcode-utils': 'file:../barcode-utils' }, devDependencies: { 'test-runner': '^2.1.0' } },
      'packages/kiosk': { name: '@acme/kiosk', version: '1.0.0', dependencies: { 'tiny-ui': '^1.0.0' } },
      'node_modules/@acme/kiosk': { resolved: 'packages/kiosk', link: true },
      'node_modules/isbn-tools': { version: '2.4.1', resolved: tarball('isbn-tools', '2.4.1') },
      'node_modules/test-runner': { version: '2.1.8', dev: true, resolved: tarball('test-runner', '2.1.8') },
      'node_modules/test-runner/node_modules/isbn-tools': { version: '1.9.0', dev: true, resolved: tarball('isbn-tools', '1.9.0') },
      'node_modules/tiny-ui': { version: '1.2.0', resolved: 'https://npm.acme.example/tiny-ui/-/tiny-ui-1.2.0.tgz' },
    },
  }),
  'packages/kiosk/package.json': json({ name: '@acme/kiosk', version: '1.0.0', dependencies: { 'tiny-ui': '^1.0.0' } }),
  'apps/admin/package.json': json({ name: 'admin', dependencies: { 'isbn-tools': '^2.1.0' } }),
  'apps/admin/yarn.lock': '# yarn lockfile v1\n\n\nisbn-tools@^2.1.0:\n  version "2.1.0"\n  resolved "https://registry.yarnpkg.com/isbn-tools/-/isbn-tools-2.1.0.tgz"\n',
  'services/fines/package.json': json({ name: 'fines', dependencies: { 'isbn-tools': '^2.0.0' } }),
  'services/fines/pnpm-lock.yaml': "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      isbn-tools:\n        specifier: ^2.0.0\n        version: 2.4.1\npackages:\n  isbn-tools@2.4.1:\n    resolution: {integrity: sha512-x}\nsnapshots:\n  isbn-tools@2.4.1: {}\n",
  'services/loans/go.mod': 'module example.org/acme/loans\n\ngo 1.22\n\nrequire (\n\texample.org/acme/ledger v1.4.0\n\texample.org/x/rpc v1.68.0 // indirect\n)\n\nreplace example.org/acme/ledger => ../ledger\n',
  'services/go.work': 'go 1.22\n\nuse ./loans\n',
  'web/composer.json': json({ name: 'acme/web', require: { php: '^8.2', 'acme/logger': '^3.0' }, 'require-dev': { 'acme/checker': '^1.0' } }),
  'web/composer.lock': json({ packages: [{ name: 'acme/logger', version: 'v3.2.0' }], 'packages-dev': [{ name: 'acme/checker', version: 'dev-main' }] }),
  'requirements-dev.txt': 'pytest==8.3.4\n',
  'vendor/x/package.json': json({ name: 'vendored', dependencies: { 'isbn-tools': '1.0.0' } }),
  'build/pom.xml': '<project/>\n',
  '.github/CODEOWNERS': '* @acme/core\n/services/loans/ @acme/circulation @abyron\n*.sql @acme/records\n/services/loans/generated/\n[ab] @acme/core\n',
  'CODEOWNERS': '* @acme/ignored\n',
  'services/loans/catalog-info.yaml': [
    'apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: loans-service\nspec:\n  owner: group:default/circulation\n  system: lending\n  lifecycle: production\n',
    'apiVersion: backstage.io/v1alpha1\nkind: API\nmetadata:\n  name: loans-rest\nspec:\n  owner: front-desk\n  system: lending\n',
  ].join('---\n'),
  'catalog-info.yaml': 'apiVersion: backstage.io/v1alpha1\nkind: System\nmetadata:\n  name: lending\nspec:\n  owner: core\n',
  'services/loans/loan.go': 'package loans\n\nfunc Lend() {}\n',
  'services/loans/schema.sql': 'create table loan(id int);\n',
  'services/loans/generated/stub.go': 'package generated\n',
  'services/vendored/.keep': '',
};

const ALICE = { name: 'Ada Byron', email: '7+abyron@users.noreply.github.com', login: 'abyron', commits: 41, lastCommitAt: '2026-12-17T09:00:00Z' };
const AUTHORS: PathAuthor[] = [
  ALICE,
  { name: 'dependabot[bot]', email: '1+dependabot[bot]@users.noreply.github.com', commits: 12, lastCommitAt: '2026-12-16T09:00:00Z' },
  { name: 'tom@acme.example', email: 'tom@acme.example', commits: 7, lastCommitAt: '2026-11-30T09:00:00Z' },
];

let root: string;
let ws: string;
const stash: Record<string, string | undefined> = {};
const hooks = { ...OWNER_HOOKS };

const ctx = (): ServerContext => ({
  projectName: PROJECT, directoryPath: ws, indexReady: true, startedAt: 0,
  indexing: {
    status: 'idle', phase: null, message: null, percent: 0,
    startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 },
  },
});

async function call(tool: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const r = (await handleDependencyTool(tool, args, ctx())) ?? (await handleOwnerTool(tool, args, ctx())) ?? (await handleIndexTool(tool, args, ctx()));
  assert.ok(r, `${tool} not handled`);
  return { text: r.content.map((c) => c.text).join('\n'), isError: r.isError === true };
}
const text = async (tool: string, args: Record<string, unknown>): Promise<string> => (await call(tool, args)).text;
const tok4 = (s: string): number => Math.ceil(s.length / 4);

before(async () => {
  for (const k of ENV) stash[k] = process.env[k];
  root = tmp('cs-inv-tools-');
  ws = join(root, 'ws');
  Object.assign(process.env, {
    CODE_SEARCH_DATA_DIR: join(root, 'data'), CODE_SEARCH_SOURCES_DIR: ws, CODE_SEARCH_INVENTORY: '1',
    ANVIL_LLM_MODE: 'none', CODE_SEARCH_LLM_MODE: 'none',
    GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
  });
  delete process.env.CODE_SEARCH_HISTORY_DAYS;
  resetServerConfig();
  resetLlmConfig();
  const shelf = makeRepo(ws, 'shelf-web', SHELF);
  writeFileSync(join(root, 'outside.json'), json({ name: 'outside', dependencies: { 'isbn-tools': '9.9.9' } }));
  // Relative targets keep the commit id the same on every run.
  mkdirSync(join(shelf, 'linked'));
  symlinkSync('../../../outside.json', join(shelf, 'linked', 'package.json'));
  execFileSync('git', ['add', '-A'], { cwd: shelf });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'link'], { cwd: shelf });
  makeRepo(ws, 'loans-api', {
    'go.mod': 'module example.org/acme/api\n\ngo 1.16\n\nrequire example.org/x/rpc v1.60.0\n',
    'CODEOWNERS': '* @acme/circulation\n',
    'catalog-info.yaml': 'apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: loans-api\nspec:\n  owner: lending-platform\n',
    'package.json': json({ name: 'loans-ui', dependencies: { 'isbn-tools': '^1.9.0' } }),
    'main.go': 'package main\n\nfunc main() {}\n',
  });
  const isbn = makeRepo(ws, 'isbn-tools', { 'package.json': json({ name: 'isbn-tools', version: '2.4.1' }), 'index.js': 'export const isbn = 1;\n' });
  // A submodule (gitlink) at libs/vendored-sub.
  execFileSync('git', ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},libs/vendored-sub`], { cwd: isbn });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'submodule'], { cwd: isbn });
  await buildKBFromPath(PROJECT, ws, { config: resolvedKnowledgeConfig() });
  await invalidateRetriever(PROJECT);
});

after(async () => {
  Object.assign(OWNER_HOOKS, hooks);
  await invalidateRetriever(PROJECT);
  rmSync(root, { recursive: true, force: true });
  for (const k of ENV) {
    if (stash[k] === undefined) delete process.env[k];
    else process.env[k] = stash[k];
  }
  resetServerConfig();
  resetLlmConfig();
});

const CALLS: Array<[string, Record<string, unknown>]> = [
  ['find_package_usage', { package: 'isbn-tools' }],
  ['find_package_usage', { package: 'isbn-tools', version: '^2.0.0' }],
  ['find_package_usage', { package: 'example.org/x/rpc', ecosystem: 'go' }],
  ['find_package_usage', { package: 'example.org/acme/ledger' }],
  ['find_package_usage', { package: 'acme/*', repos: ['shelf-web', 'nowhere'] }],
  ['find_package_usage', { package: 'isbn-toolz', repos: 'shelf-web' }],
  ['get_repo_dependencies', { repo: 'shelf-web' }],
  ['get_repo_dependencies', { repo: 'shelf-web', all: true, ecosystem: 'npm', path: 'packages' }],
  ['get_repo_dependencies', { repo: 'shelf-web', direct: false }],
  ['get_repo_dependencies', { repo: 'loans-api' }],
  ['get_owners', { repo: 'shelf-web', path: 'services/loans' }],
  ['get_owners', { repo: 'shelf-web', path: 'services/loans/schema.sql', authors: false }],
  ['get_owners', { repo: 'shelf-web', authors: false }],
  ['find_owned_by', { owner: 'circulation' }],
  ['find_owned_by', { owner: '@acme/core', source: 'codeowners' }],
  ['find_owned_by', { owner: '*', drift: 'differs' }],
  ['find_owned_by', { owner: 'circus' }],
];

describe('inventory tools', () => {
  it('give the golden answers, detailed and concise', async () => {
    const got: Array<{ tool: string; args: object; text: string }> = [];
    for (const [tool, args] of CALLS) {
      for (const format of ['detailed', 'concise']) {
        const all = { ...args, ...(format === 'concise' ? { response_format: format } : {}) };
        const r = await call(tool, all);
        assert.equal(r.isError, false, r.text);
        got.push({ tool, args: all, text: r.text });
      }
    }
    const actual = json(got);
    if (process.env.UPDATE_SNAPSHOTS === '1') writeFileSync(GOLDEN, actual);
    assert.deepEqual(got, JSON.parse(readFileSync(GOLDEN, 'utf-8')));
  });

  it('never reads a symlink or a vendored manifest', async () => {
    const all = await text('get_repo_dependencies', { repo: 'shelf-web', all: true });
    assert.doesNotMatch(all, /9\.9\.9|vendor\/x/);
    assert.match(all, /Could not read: linked\/package\.json \(not a regular file inside the repo\)/);
  });

  it('keeps each answer within its budget, concise smaller than detailed', async () => {
    const budgets: Array<[string, Record<string, unknown>, number, number]> = [
      ['find_package_usage', { package: 'isbn-tools' }, 10_000, 2_500],
      ['get_repo_dependencies', { repo: 'shelf-web' }, 10_000, 4_000],
      ['get_owners', { repo: 'shelf-web' }, 3_000, 800],
      ['find_owned_by', { owner: 'circulation' }, 6_000, 1_500],
    ];
    for (const [tool, args, detailed, concise] of budgets) {
      const long = tok4(await text(tool, args));
      const short = tok4(await text(tool, { ...args, response_format: 'concise' }));
      assert.ok(long <= detailed && short <= concise, `${tool}: ${long}, ${short}`);
      assert.ok(short < long, `${tool}: ${short} of ${long}`);
    }
  });

  // The output-size ratio, on the typical fixture call of each tool.
  const ratio = async (tool: string, args: Record<string, unknown>): Promise<void> => {
    const long = tok4(await text(tool, args));
    const short = tok4(await text(tool, { ...args, response_format: 'concise' }));
    assert.ok(short <= 0.4 * long, `${tool}: concise ${short} of ${long} (${(short / long).toFixed(2)})`);
  };
  it('concise is at most 40% of detailed: find_package_usage', () => ratio('find_package_usage', { package: 'isbn-tools' }));
  it('concise is at most 40% of detailed: get_owners', () => ratio('get_owners', { repo: 'shelf-web' }));
  it('concise is at most 40% of detailed: get_repo_dependencies', () => ratio('get_repo_dependencies', { repo: 'shelf-web' }));
  // find_owned_by is exempt from the ratio: its concise form is one line per item.

  it('counts dependencies per ecosystem in the concise answer, without names', async () => {
    const concise = (args: Record<string, unknown>) => text('get_repo_dependencies', { repo: 'shelf-web', ...args, response_format: 'concise' });
    const lines = async (args: Record<string, unknown>) => (await concise(args)).split('\n\n')[1].split('\n');
    const direct = [
      'composer: 3 dependencies (2 prod, 1 dev) in web/composer.json',
      'go: 1 dependency in services/loans/go.mod',
      'npm: 6 dependencies (5 prod, 1 dev) in 4 manifests',
      'pypi: 1 dependency (1 dev) in requirements-dev.txt',
    ];
    assert.deepEqual(await lines({}), direct);
    assert.deepEqual(await lines({ all: true }), [
      'composer: 3 dependencies (2 prod, 1 dev; 3 direct) in web/composer.json',
      'go: 2 dependencies (1 direct, 1 transitive) in services/loans/go.mod',
      'npm: 7 dependencies (5 prod, 2 dev; 6 direct, 1 transitive) in 4 manifests',
      'pypi: 1 dependency (1 dev; 1 of unknown directness) in requirements-dev.txt',
    ]);
    assert.deepEqual(await lines({ ecosystem: 'go' }), ['go: 1 dependency in services/loans/go.mod']);
    // The counts cover every row, so maxResults cuts nothing.
    const cut = await concise({ maxResults: 2 });
    assert.match(cut, /\ntruncated: no\n/);
    assert.doesNotMatch(cut, /showing/);
    assert.deepEqual(cut.split('\n\n')[1].split('\n'), direct);
    assert.match(cut, /\nNames and versions: response_format "detailed", or find_package_usage for one package\.$/);

    const empty = await text('get_repo_dependencies', { repo: 'isbn-tools' });
    assert.match(empty, /^Found 0 direct dependencies .*\ntruncated: no\ncoverage: isbn-tools: inventory at [0-9a-f]{12}$/m);
    assert.equal(await concise({ repo: 'isbn-tools' }), empty.replace(' (showing 0)', ''));
  });

  it('cuts at maxResults and maxTokens and says so', async () => {
    assert.match(await text('get_repo_dependencies', { repo: 'shelf-web', maxResults: 2 }), /\ntruncated: yes, \d+ more rows not shown \(maxResults 2;/);
    assert.match(await text('find_package_usage', { package: 'isbn-tools', maxResults: 1 }), /\ntruncated: yes, 1 more repo not shown \(maxResults 1;/);
    assert.match(await text('find_owned_by', { owner: 'circulation', maxResults: 1 }), /\ntruncated: yes, 1 more repo not shown/);
  });

  it('answers each wrong input with its error', async () => {
    const errors: Array<[string, Record<string, unknown>, string]> = [
      ['find_package_usage', { package: 'ab*' }, 'find_package_usage: package "ab*" needs at least 3 characters before the *. Give a longer prefix.'],
      ['find_package_usage', { package: 'a*b' }, 'find_package_usage: package takes a * only at its end. Give a name or a prefix.'],
      ['find_package_usage', { package: 'x', version: 'soon' }, 'find_package_usage: version "soon" is not a version, a prefix (1.4, 1.x) or a semver range (^1.2, >=1 <2). Fix the version.'],
      ['find_owned_by', { owner: '*' }, 'find_owned_by: owner "*" needs drift (same, differs, catalog-only, codeowners-only or no-owners). Add a drift filter.'],
      ['get_owners', { repo: 'shelf-web', path: '../x' }, 'get_owners: path must not contain "..". Give a path relative to the repo root.'],
    ];
    for (const [tool, args, expected] of errors) {
      assert.deepEqual(await call(tool, args), { text: expected, isError: true });
    }
    assert.match(await text('get_owners', { repo: 'shelf-web', path: 'services/loanz' }), /^get_owners: services\/loanz is not in shelf-web at [0-9a-f]{12}\. Did you mean services\/loans\?$/);
    assert.match(await text('get_repo_dependencies', { repo: 'nowhere' }), /^get_repo_dependencies: Unknown repo "nowhere"/);
  });

  it('stops the folder breakdown at its deadline', async () => {
    OWNER_LIMITS.breakdownMs = -1;
    try {
      assert.match(await text('get_owners', { repo: 'shelf-web', path: 'services', authors: false }),
        /\ntruncated: yes, file breakdown stopped after 1 s \(0 of \d+ files counted; ask for a smaller folder\)/);
    } finally { OWNER_LIMITS.breakdownMs = 1_000; }
  });

  it('says when a path is a submodule', async () => {
    assert.deepEqual(await call('get_owners', { repo: 'isbn-tools', path: 'libs/vendored-sub/x.go' }),
      { text: 'get_owners: libs/vendored-sub is a submodule; its files are not in this repo.', isError: true });
  });

  it('says what the ownership record holds: no CODEOWNERS, not extracted, too large, failed', async () => {
    const blobs = getBlobStore(PROJECT, resolvedKnowledgeConfig());
    const key = 'isbn-tools/owners.json';
    const saved = (await blobs.getJson<OwnersRecord>(key))!;
    const owners = () => text('get_owners', { repo: 'isbn-tools', authors: false });
    assert.match(await owners(), /\n## CODEOWNERS\nNo CODEOWNERS file \(\.github\/CODEOWNERS, CODEOWNERS, docs\/CODEOWNERS\)\.\n/);
    try {
      await blobs.delete(key);
      const none = await owners();
      assert.match(none, /## CODEOWNERS\nNot extracted yet: the repo is extracted at its next index\./);
      assert.match(none, /## Catalog \(catalog-info\.yaml\)\nNot extracted yet: the repo is extracted at its next index\./);

      const big = join(root, 'big-codeowners');
      makeRepo(root, 'big-codeowners', { '.github/CODEOWNERS': '* @acme/core\n'.repeat(Math.ceil((3 * 1024 * 1024) / 13)) });
      await blobs.putJson(key, extractOwners(big, listTracked(big)));
      assert.match(await owners(), /## CODEOWNERS \(\.github\/CODEOWNERS\)\n\.github\/CODEOWNERS is over 3 MB: GitHub does not load it, so no owners apply\./);

      await blobs.putJson(key, failedOwners({ commit: saved.commit, commitDate: saved.commitDate }, 'extraction timed out after 30 s'));
      assert.match(await owners(), /## CODEOWNERS\nExtraction failed \(extraction timed out after 30 s\): it is retried at the repo's next index\./);
    } finally {
      await blobs.putJson(key, saved);
    }
  });

  it('says an empty repository is empty', async () => {
    const empty = join(ws, 'loan-worker');
    execFileSync('git', ['init', '-q', '-b', 'main', empty]);
    const blobs = getBlobStore(PROJECT, resolvedKnowledgeConfig());
    const saved = await blobs.getJson('isbn-tools/deps.json');
    try {
      await blobs.putJson('loan-worker/deps.json', extractDependencies(empty, []));
      await blobs.putJson('loan-worker/owners.json', extractOwners(empty, []));
      const deps = await text('get_repo_dependencies', { repo: 'loan-worker' });
      assert.match(deps, /\ncoverage: loan-worker: empty repository, no commits(\n|$)/);
      assert.doesNotMatch(deps, /unknown commit|Extraction failed|extraction failed/);
      for (const response_format of ['detailed', 'concise']) {
        const owners = await text('get_owners', { repo: 'loan-worker', authors: false, response_format });
        assert.match(owners, /\ncoverage: loan-worker: empty repository, no commits(\n|$)/);
        assert.doesNotMatch(owners, /Extraction failed/);
      }
      // An empty clone never gets a history marker: it is not waiting for a migration.
      const real = OWNER_HOOKS.historyState;
      OWNER_HOOKS.historyState = async () => 'pending';
      try {
        assert.match(await text('get_owners', { repo: 'loan-worker' }), /\nGit authorship unavailable: empty repository, no commits\.(\n|$)/);
      } finally { OWNER_HOOKS.historyState = real; }
      // A cross-repo answer's coverage of a named repo reads the record's commit.
      await blobs.putJson('isbn-tools/deps.json', extractDependencies(empty, []));
      assert.match(await text('find_package_usage', { package: 'nothing-such', repos: 'isbn-tools' }),
        /\ncoverage: isbn-tools: empty repository, no commits(\n|$)/);
    } finally {
      await blobs.putJson('isbn-tools/deps.json', saved);
      await blobs.delete('loan-worker/deps.json');
      await blobs.delete('loan-worker/owners.json');
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('points at a tool that says why a repo has no record', async () => {
    const state = (repo: string, s: 'ok' | 'failed'): RepoStateRow =>
      ({ repo, depsState: s, ownersState: s, hasManifest: null, trackedFiles: null, problems: 0, unsupported: [], digest: null });
    const states = [state('shelf-api', 'ok'), state('loan-worker', 'failed')];
    assert.deepEqual(missingRecords(states, 'depsState', undefined),
      ['1 repo has no inventory record (get_repo_dependencies on a repo says why)']);
    assert.deepEqual(missingRecords(states, 'ownersState', undefined),
      ['1 repo has no inventory record (get_owners on a repo says why)']);
    assert.deepEqual(await inventoryCoverage(ctx(), states, 'depsState', undefined),
      ['searched 1 of 2 repos with an inventory record (1 missing or failed; get_repo_dependencies on a repo says why)']);
    assert.deepEqual(await inventoryCoverage(ctx(), states, 'ownersState', undefined),
      ['searched 1 of 2 repos with an inventory record (1 missing or failed; get_owners on a repo says why)']);
  });

  it('keeps only repos with the drift asked for, for a named owner', async () => {
    // loans-api has only a differs entity; shelf-web has same and differs ones.
    const same = await text('find_owned_by', { owner: 'circulation', drift: 'same' });
    assert.match(same, /^Found 1 repo for owner "circulation"/);
    assert.match(same, /\n\| shelf-web \|/);
    assert.doesNotMatch(same, /loans-api/);
    const differs = await text('find_owned_by', { owner: 'circulation', drift: 'differs' });
    assert.match(differs, /^Found 2 repos for owner "circulation"/);
    assert.equal((await text('find_owned_by', { owner: 'circulation', drift: 'catalog-only' })).split('\n')[0], 'Found 0 repos for owner "circulation"');
  });

  it('finds a package installed under an alias too by its real name, not the alias', async () => {
    const dir = join(root, 'alias-ws');
    const project = 'inventory-alias';
    const installed = { version: '4.2.3', resolved: tarball('isbn-kit', '4.2.3') };
    makeRepo(dir, 'kiosk-web', {
      'package.json': json({ name: 'kiosk-web', dependencies: { 'isbn-kit': '^4.0.0' } }),
      'package-lock.json': json({
        lockfileVersion: 3,
        packages: { '': {}, 'node_modules/isbn-kit': installed, 'node_modules/isbn-kit-cjs': { name: 'isbn-kit', ...installed } },
      }),
    });
    const at = { ...ctx(), projectName: project, directoryPath: dir };
    const ask = async (tool: string, args: Record<string, unknown>): Promise<string> =>
      (await handleDependencyTool(tool, args, at))!.content[0].text;
    process.env.CODE_SEARCH_SOURCES_DIR = dir;
    resetServerConfig();
    try {
      await buildKBFromPath(project, dir, { config: resolvedKnowledgeConfig() });
      assert.match(await ask('find_package_usage', { package: 'isbn-kit' }), /^Found 1 place in 1 repo /);
      const found = await ask('get_repo_dependencies', { repo: 'kiosk-web', package: 'isbn-kit' });
      assert.equal(found.split('\n').filter((l) => l.includes('4.2.3')).length, 1, found);
      assert.doesNotMatch(found, /isbn-kit-cjs/);
    } finally {
      await invalidateRetriever(project);
      process.env.CODE_SEARCH_SOURCES_DIR = ws;
      resetServerConfig();
    }
  });

  it('counts the rows left after the token cut in the header', async () => {
    const budget = OWNER_LIMITS.answerTok4;
    const rowsOf = (t: string) => t.split('\n').filter((l) => /^(\| )?(shelf-web|loans-api)( \||:)/.test(l)).length;
    try {
      for (const format of ['detailed', 'concise']) {
        const args = { owner: 'circulation', response_format: format };
        OWNER_LIMITS.answerTok4 = budget;
        const whole = await text('find_owned_by', args);
        assert.equal(rowsOf(whole), 2, whole);
        // Room for all but the last row.
        OWNER_LIMITS.answerTok4 = tok4(whole) - 1;
        const cut = await text('find_owned_by', args);
        const rows = rowsOf(cut);
        assert.ok(rows < 2, cut);
        assert.match(cut.split('\n')[0], new RegExp(`^Found 2 repos for owner "circulation".*\\(showing ${rows}\\)$`));
        assert.ok(cut.includes(`\ntruncated: yes, ${2 - rows} more repo${rows === 1 ? '' : 's'} not shown (answer cut at `), cut);
        assert.ok(tok4(cut) <= OWNER_LIMITS.answerTok4 || rows === 0, cut);
      }
    } finally {
      OWNER_LIMITS.answerTok4 = budget;
    }
  });

  it('names both commits when the clone moved past the indexed one', async () => {
    const loans = join(ws, 'loans-api');
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: loans, encoding: 'utf-8' }).trim();
    const indexed = git('rev-parse', 'HEAD');
    mkdirSync(join(loans, 'extra'));
    writeFileSync(join(loans, 'extra', 'new.go'), 'package extra\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'after the index');
    const head = git('rev-parse', 'HEAD');
    try {
      const moved = await text('get_owners', { repo: 'loans-api', path: 'extra', authors: false });
      assert.match(moved, new RegExp(`\\nFiles counted at ${head.slice(0, 12)}; rules from ${indexed.slice(0, 12)}\\.\\n`));
      assert.match(moved, /Files under extra\/ by owning rule \(1 file\):/);
      assert.match(await text('get_owners', { repo: 'loans-api', path: 'nowhere' }), new RegExp(`is not in loans-api at ${head.slice(0, 12)}\\.`));
    } finally {
      git('reset', '-q', '--hard', indexed);
    }
  });

  it('finds a default-namespace catalog group by its @org/team name', async () => {
    const found = await text('find_owned_by', { owner: '@acme/circulation' });
    assert.match(found.split('\n')[0], /: CODEOWNERS in 2 repos, catalog-info in 1 repo \(showing 2\)$/);
    assert.match(found, /\n\| shelf-web \|.*Component loans-service \(group:default\/circulation\)/);
  });

  it('parses owner queries', () => {
    assert.deepEqual(parseOwnerQuery('@Acme/Core'), { name: 'core', qualifier: 'acme', qualifierFrom: 'org', kind: 'group' });
    assert.deepEqual(parseOwnerQuery('@abyron'), { name: 'abyron', kind: 'user' });
    assert.deepEqual(parseOwnerQuery('group:default/x'), { name: 'x', qualifier: 'default', qualifierFrom: 'namespace', kind: 'group' });
    assert.deepEqual(parseOwnerQuery('Other/x'), { name: 'x', qualifier: 'other', qualifierFrom: 'namespace' });
    assert.deepEqual(parseOwnerQuery('x'), { name: 'x' });
    assert.deepEqual(parseOwnerQuery('user:x'), { name: 'x', kind: 'user' });
    assert.deepEqual(parseOwnerQuery('a@acme.example'), { name: 'a@acme.example', kind: 'email' });
  });

  it('shows authorship per history state, never an email', async () => {
    const owners = async (args: Record<string, unknown> = {}) => text('get_owners', { repo: 'shelf-web', path: 'services/loans', ...args });
    assert.match(await owners(), /Git authorship unavailable: history is off on this server\./);
    OWNER_HOOKS.historyState = async () => 'pending';
    assert.match(await owners(), /Git authorship unavailable: this repo's history is not migrated yet\./);
    OWNER_HOOKS.historyState = async () => 'empty';
    assert.match(await owners(), /Git authorship unavailable: empty repository, no commits\./);

    OWNER_HOOKS.historyState = async () => 'ready';
    process.env.CODE_SEARCH_HISTORY_DAYS = '90';
    let asked: number | undefined;
    OWNER_HOOKS.authorsForPath = async (_repo, _path, opts) => { asked = opts.sinceDays; return AUTHORS; };
    const ready = await owners({ sinceDays: 365 });
    assert.equal(asked, 90);
    assert.match(ready, /## Git authorship \(last 90 days, default branch\)/);
    assert.match(ready, /\| Ada Byron \| abyron \| 41 \| 2026-12-17 \|\n\| tom \|  \| 7 \| 2026-11-30 \|\nBots, listed apart: dependabot\[bot\] 12 \(last 2026-12-16\)/);
    assert.match(ready, /2 human and 1 bot author\n/);
    const concise = await owners({ response_format: 'concise' });
    assert.match(concise, /Authors \(90 days\): Ada Byron 41, tom 7; bots: dependabot\[bot\] 12/);
    assert.match(await owners({ maxAuthors: 1 }), /\ntruncated: yes, 1 more human author not shown \(maxAuthors 1;/);
    for (const answer of [ready, concise]) assert.doesNotMatch(answer, /@users\.noreply|@acme\.example/);

    OWNER_HOOKS.authorsForPath = async () => [AUTHORS[1]];
    assert.match(await owners(), /Only bot commits in this window\./);
    OWNER_HOOKS.authorsForPath = async () => [];
    assert.match(await owners(), /No commits touching services\/loans\/ in the last 90 days\./);
    OWNER_HOOKS.authorsForPath = async () => { throw new HistoryReadTimeout('shelf-web', 10_000); };
    const late = await owners();
    assert.match(late, /Git authorship unavailable: timed out after 10 s/);
    assert.match(late, /## CODEOWNERS \(\.github\/CODEOWNERS\)/);
    OWNER_HOOKS.authorsForPath = async () => { throw new Error('boom'); };
    assert.match(await owners(), /Git authorship unavailable: git failed/);

    // The real reader, on a migrated clone.
    Object.assign(OWNER_HOOKS, hooks);
    process.env.CODE_SEARCH_FRESH_CLONES = '1';
    process.env.CODE_SEARCH_HISTORY_DAYS = '3650';
    markReady(join(ws, 'isbn-tools'));
    // Two commits: the fixture's init and its submodule commit.
    assert.match(await text('get_owners', { repo: 'isbn-tools' }), /\| t \|  \| 2 \| 2026-12-01 \|/);
    delete process.env.CODE_SEARCH_FRESH_CLONES;
    delete process.env.CODE_SEARCH_HISTORY_DAYS;
  });

  it('has the Inventory line in index_status', async () => {
    assert.match(await text('index_status', {}), /\nInventory: dependencies for 3 of 3 repos with a supported manifest; ownership for 3 of 3 repos · built \S+Z · 1 with problems · last build error: none$/);
  });

  it('is not there with the flag off', async () => {
    delete process.env.CODE_SEARCH_INVENTORY;
    try {
      assert.deepEqual([...registerDependencyTools(), ...registerOwnerTools()], []);
      assert.equal(await handleDependencyTool('find_package_usage', { package: 'x' }, ctx()), null);
      assert.equal(await handleOwnerTool('get_owners', { repo: 'shelf-web' }, ctx()), null);
      assert.match(await text('index_status', {}), /\nInventory: off/);
    } finally { process.env.CODE_SEARCH_INVENTORY = '1'; }
  });
});

describe('inventory tools in the served process', () => {
  it('lists the four tools and says the inventory is not built yet', async () => {
    const port = 47695;
    const env = baseEnv({ home: join(root, 'srv', 'home'), dataDir: join(root, 'srv', 'data'), extra: { CODE_SEARCH_INVENTORY: '1' } });
    const p = spawnProc(BIN.mcp, ['--serve', '--port', String(port)], env);
    const mcp = new Client({ name: 'inventory-server-test', version: '1.0.0' });
    try {
      await waitFor(async () => (await getJson(`http://127.0.0.1:${port}/health`)).status === 200, 20_000, `health\n${p.stderr()}`);
      await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      const names = (await mcp.listTools()).tools.map((t) => t.name);
      for (const tool of ['find_package_usage', 'get_repo_dependencies', 'get_owners', 'find_owned_by']) assert.ok(names.includes(tool), tool);
      const r = await mcp.callTool({ name: 'find_package_usage', arguments: { package: 'isbn-tools' } });
      assert.equal((r.content as Array<{ text: string }>)[0].text,
        'find_package_usage: the dependency inventory is not built yet. index_status shows when the next index cycle ends.');
    } finally {
      await mcp.close().catch(() => {});
      p.child.kill('SIGTERM');
      await exitWithin(p, 5_000);
    }
  });
});
