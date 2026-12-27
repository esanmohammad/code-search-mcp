/**
 * pull_request_impact at tool level: a clone with a base and several head
 * commits, the fake GitHub serving its pull requests, compares and blobs, and a
 * small system graph of two repos.
 */

import { describe, it, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  createSystemGraphSqliteWriter,
  invalidateRetriever,
  type CrossRepoEdge,
  type GraphifyOutput,
} from '@esankhan3/anvil-knowledge-core';

import { setGitHubClient } from '../github/shared.js';
import { GITHUB_LIMITS, GitHubClient } from '../github/client.js';
import { credentialsFromEnv } from '../github/credentials.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import { PR_IMPACT_LIMITS, handlePrImpactTool, registerPrImpactTools } from '../tools/pull-request-impact.js';
import { setUntrustedIdForTests } from '../tools/untrusted.js';
import type { ServerContext } from '../server.js';
import { startFakeGitHub, type FakeGitHub, type FakePull, type FakeRepo } from './_github-fake.js';
import { tmp } from './_harness.js';

const PROJECT = 'pri';
const ID = 'q4m8z1';
const TOOL = 'pull_request_impact';
const WHERE = 'acme/ledger-api';
const ENV_KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_PR_IMPACT', 'CODE_SEARCH_LOCKDOWN', 'CODE_SEARCH_SIDE_INDEX'];
const saved: Record<string, string | undefined> = {};
const LIMIT_DEFAULTS = { ...PR_IMPACT_LIMITS };
const GITHUB_DEFAULTS = { ...GITHUB_LIMITS };
/** A token in GitHub's format, made up. */
const TOKEN = `ghp_${'a1'.repeat(18)}`;

let dir = '';
let src = '';
let clone = '';
let kb = '';
let fake: FakeGitHub;
/** Commits of the ledger-api clone by name. */
const at: Record<string, string> = {};

const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], {
  cwd, stdio: 'pipe', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_AUTHOR_DATE: '2031-03-01T10:00:00Z', GIT_COMMITTER_DATE: '2031-03-01T10:00:00Z' },
}).toString().trim();

function commit(name: string, from: string | null, branch: string, files: Record<string, string | Buffer | null>): void {
  if (from) git(clone, 'checkout', '-q', '-B', branch, at[from]);
  for (const [path, content] of Object.entries(files)) {
    if (content === null) { rmSync(join(clone, path)); continue; }
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    writeFileSync(join(clone, path), content);
  }
  git(clone, 'add', '-A');
  git(clone, 'commit', '-qm', name);
  at[name] = git(clone, 'rev-parse', 'HEAD');
}

const fn = (name: string, params = 'v: number', body = 'return v;'): string => `export function ${name}(${params}): number {\n  ${body}\n}\n`;

/** Loan limit rules in a deep folder, asked from short paths: a detailed answer that is mostly edges. */
const LIMITS_FILE = 'services/lending/policy/loan-limits.ts';
const RULES = ['maxLoans', 'maxRenewals', 'maxHolds', 'graceDays', 'dailyFine', 'fineCap', 'loanDays'];
const DESKS = Array.from({ length: 30 }, (_, i) => `desk${String(i).padStart(2, '0')}`);
const KIOSKS = ['kioskLend', 'kioskRenew', 'kioskHold'];

const BASE = {
  [LIMITS_FILE]: RULES.map((r) => fn(r)).join(''),
  'src/money.ts': `${fn('roundUp', 'v: number', 'return Math.ceil(v);')}\n${fn('round', 'v: number', 'return Math.round(v);')}`,
  'src/total.ts': fn('sum', 'items: number[]', 'return items.length;'),
  'src/hub.ts': fn('hub'),
  'src/send.ts': fn('send', "auth = 'none'"),
  'src/fan.ts': `${fn('fan')}\n${fn('zap')}`,
  'src/items.ts': fn('itemsList'),
  'config.yaml': 'topic: ledger.closed\n',
  'docs/notes.md': 'notes\n',
  'package-lock.json': '{}\n',
};
const HEAD = {
  'src/money.ts': fn('round', 'v: number, mode: string', 'return Math.round(v);'),
  'src/total.ts': `import { round } from 'money';\n${fn('sum', 'items: number[]', 'return round(items.length);')}`,
  'src/mode.ts': fn('mode'),
  'config.yaml': 'topic: ledger.closed\nretries: 2\n',
  'docs/notes.md': 'more notes\n',
  'package-lock.json': '{"v":2}\n',
};

const mod = (file: string) => ({ id: file, label: file.split('/').pop()!, type: 'module', file });
const ent = (file: string, name: string) => ({ id: `${file}::${name}`, label: name, type: 'function', file });
const link = (source: string, target: string, type: string) => ({ source, target, type, confidence: 0.9 });
/** A module node per file, its entities contained in it, and the edges between them. */
function graphOf(files: Record<string, string[]>, links: Array<ReturnType<typeof link>>): GraphifyOutput {
  return {
    nodes: Object.entries(files).flatMap(([f, names]) => [mod(f), ...names.map((name) => ent(f, name))]),
    links: [...Object.entries(files).flatMap(([f, names]) => names.map((name) => link(f, `${f}::${name}`, 'contains'))), ...links],
  };
}

/** Parameters long enough for a signature over 60 characters and under 120. */
const LONG = Array.from({ length: 5 }, (_, i) => `option${i}: string`).join(', ');
/** Callers of fan(), more than one hop keeps. */
const FANS = Array.from({ length: 1_100 }, (_, i) => `fan${String(i).padStart(4, '0')}`);

/** Callers of hub(), each with a long name and a caller of its own. */
const CALLERS = Array.from({ length: 150 }, (_, i) => `caller${String(i).padStart(3, '0')}${'x'.repeat(100)}`);

const LEDGER = graphOf({
  [LIMITS_FILE]: RULES,
  'src/desk.ts': DESKS,
  'src/kiosk.ts': KIOSKS,
  'src/money.ts': ['roundUp', 'round'],
  'src/total.ts': ['sum'],
  'src/report.ts': ['build'],
  'src/main.ts': ['run', 'main'],
  'src/http.ts': ['serve'],
  'src/send.ts': ['send'],
  'src/hub.ts': ['hub'],
  'src/callers.ts': CALLERS,
  'src/upper.ts': CALLERS.map((c) => `up_${c}`),
  'src/fan.ts': ['fan', 'zap'],
  'src/fanners.ts': FANS,
  'src/late.ts': ['late'],
  'src/items.ts': ['itemsList'],
  'src/client.ts': ['apiClient'],
  'src/app.ts': ['App'],
  'src/edit.ts': [],
  'src/lone.ts': [],
  'config.yaml': [],
}, [
  link('src/report.ts::build', 'src/money.ts::round', 'calls'),
  link('src/main.ts::run', 'src/money.ts::roundUp', 'calls'),
  link('src/main.ts::main', 'src/main.ts::run', 'calls'),
  link('src/http.ts::serve', 'src/report.ts::build', 'calls'),
  ...CALLERS.flatMap((c) => [link(`src/callers.ts::${c}`, 'src/hub.ts::hub', 'calls'), link(`src/upper.ts::up_${c}`, `src/callers.ts::${c}`, 'calls')]),
  // Stored after the 1,100 edges into fan(): last in the store's order.
  ...FANS.map((f) => link(`src/fanners.ts::${f}`, 'src/fan.ts::fan', 'calls')),
  link('src/late.ts::late', 'src/fan.ts::zap', 'calls'),
  // Importers of itemsList: a file's `uses` edge mostly says again what another of its edges says.
  link('src/client.ts', 'src/items.ts::itemsList', 'uses'),
  link('src/client.ts::apiClient', 'src/items.ts::itemsList', 'type-ref'),
  link('src/app.ts', 'src/items.ts', 'imports'),
  link('src/app.ts::App', 'src/items.ts::itemsList', 'type-ref'),
  link('src/app.ts', 'src/items.ts::itemsList', 'uses'),
  link('src/edit.ts', 'src/items.ts', 'imports'),
  link('src/edit.ts', 'src/items.ts::itemsList', 'uses'),
  link('src/lone.ts', 'src/items.ts::itemsList', 'uses'),
  ...DESKS.map((d, i) => link(`src/desk.ts::${d}`, `${LIMITS_FILE}::${RULES[i % RULES.length]}`, 'calls')),
  ...KIOSKS.map((k, i) => link(`src/kiosk.ts::${k}`, `src/desk.ts::${DESKS[i]}`, 'calls')),
]);
const BILLING = graphOf({ 'src/feeds.ts': ['onClosed'], 'src/pages/Close.tsx': ['ClosePage'] }, [
  link('src/pages/Close.tsx::ClosePage', 'src/feeds.ts::onClosed', 'calls'),
]);
const CROSS: CrossRepoEdge[] = [{
  sourceRepo: 'billing-ui', sourceNode: 'src/feeds.ts::onClosed', targetRepo: 'ledger-api', targetNode: 'src/total.ts::topic:ledger.closed',
  edgeType: 'event-schema', evidence: 'Shared event/topic: ledger.closed', confidence: 0.85,
}];

const ctx = (): ServerContext => ({
  projectName: PROJECT, directoryPath: src, indexReady: true, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});

interface Result { content: Array<{ text: string }>; isError?: boolean }
const call = async (args: Record<string, unknown>): Promise<Result> => {
  const r = await handlePrImpactTool(TOOL, { repo: 'ledger-api', ...args }, ctx());
  assert.ok(r, 'not served');
  return r as Result;
};
const ok = async (args: Record<string, unknown>): Promise<string> => {
  const r = await call(args);
  assert.notEqual(r.isError, true, r.content[0].text);
  return r.content[0].text;
};
const fails = async (args: Record<string, unknown>, expected: string): Promise<void> => {
  const r = await call(args);
  assert.equal(r.isError, true, r.content[0].text);
  assert.equal(r.content[0].text, `${TOOL}: ${expected}`);
};

/** The answer without its permalink lines. */
const noLinks = (text: string): string => text.split('\n').filter((l) => !l.startsWith('https://github.com/')).join('\n');
const lineOf = (text: string, start: string): string => text.split('\n').find((l) => l.startsWith(start)) ?? '';
const s12 = (name: string): string => at[name].slice(0, 12);
const tok4 = (text: string): number => Math.ceil(text.length / 4);

/** The commit the stored graph was built from; null: unknown. */
function graphedAt(name: string | null): void {
  const meta = join(kb, 'ledger-api', 'index_meta.json');
  if (name === null) rmSync(meta, { force: true });
  else writeFileSync(meta, JSON.stringify({ lastIndexedSha: at[name] }));
}

const pull = (number: number, base: string, head: string, extra: Partial<FakePull> = {}): FakePull => ({
  number, title: 'Round half even', state: 'OPEN', headRefName: 'topic', baseRefOid: at[base], headRefOid: at[head], ...extra,
});
const ledger = (): FakeRepo => fake.repos.get(WHERE)!;

before(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  dir = tmp('cs-pri-');
  src = join(dir, 'sources');
  clone = join(src, 'ledger-api');
  mkdirSync(clone, { recursive: true });
  git(clone, 'init', '-q', '-b', 'main');
  git(clone, 'remote', 'add', 'origin', 'https://github.com/acme/ledger-api.git');
  commit('base', null, 'main', BASE);
  commit('head', 'base', 'topic', { ...HEAD, 'src/hub.ts': BASE['src/hub.ts'] });
  commit('dev', 'base', 'dev', { 'dev.txt': 'dev\n' });
  commit('devHead', 'dev', 'dev-topic', { 'src/money.ts': HEAD['src/money.ts'] });
  commit('docsHead', 'base', 'docs', { 'docs/notes.md': 'other\n' });
  commit('yamlHead', 'base', 'yaml', { 'config.yaml': 'topic: ledger.opened\n' });
  commit('hubHead', 'base', 'hub', { 'src/hub.ts': fn('hub', 'v: number, w: number') });
  commit('sendHead', 'base', 'send', { 'src/send.ts': fn('send', `auth = '${TOKEN}'`) });
  commit('bigHead', 'base', 'big', { 'src/big.ts': `export const big = '${'x'.repeat(1_000_001)}';\n`, 'src/money.ts': HEAD['src/money.ts'] });
  commit('wideHead', 'base', 'wide', Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`data/f${String(i).padStart(3, '0')}.txt`, `${i}\n`])));
  commit('manyHead', 'base', 'many', Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`gen/m${String(i).padStart(3, '0')}.ts`, fn(`m${i}`)])));
  commit('fanHead', 'base', 'fan', { 'src/fan.ts': fn('fan', 'v: number', 'return v + 1;') });
  commit('longHead', 'base', 'long', { 'src/money.ts': BASE['src/money.ts'].replace('round(v: number)', `round(${LONG})`) });
  commit('renameHead', 'base', 'rename', { 'src/money.ts': null, 'src/cash.ts': BASE['src/money.ts'] });
  commit('limitsHead', 'base', 'limits', { [LIMITS_FILE]: RULES.map((r) => fn(r, 'v: number, tier: string')).join('') });
  commit('usesHead', 'base', 'uses', { 'src/items.ts': null });
  commit('mainNext', 'base', 'main', { 'main.txt': 'next\n' });
  git(clone, 'checkout', '-q', '-B', 'merged', at.mainNext);
  git(clone, 'merge', '-q', '--no-ff', '-m', 'merge', at.head);
  at.merge = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'checkout', '-q', 'main');

  for (const [folder, origin] of [['billing-ui', 'https://github.com/acme/billing-ui.git'], ['bare', 'https://github.com/acme/bare.git'], ['plain', '']]) {
    const d = join(src, folder);
    mkdirSync(d, { recursive: true });
    git(d, 'init', '-q', '-b', 'main');
    writeFileSync(join(d, 'a.txt'), 'x\n');
    git(d, 'add', '-A');
    git(d, 'commit', '-qm', 'init');
    if (origin) git(d, 'remote', 'add', 'origin', origin);
  }

  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  delete process.env.CODE_SEARCH_SOURCES_DIR;
  delete process.env.CODE_SEARCH_PR_IMPACT;
  delete process.env.CODE_SEARCH_LOCKDOWN;
  delete process.env.CODE_SEARCH_SIDE_INDEX;
  process.env.CODE_SEARCH_DATA_DIR = join(dir, 'data');
  kb = join(dir, 'data', PROJECT);
  mkdirSync(join(kb, 'ledger-api'), { recursive: true });
  const w = await createSystemGraphSqliteWriter(kb);
  assert.ok(w, 'no sqlite driver');
  w.addRepoGraph('ledger-api', LEDGER);
  w.addRepoGraph('billing-ui', BILLING);
  w.addCrossRepoEdges(CROSS);
  w.setRepoCoverage(new Map([['billing-ui', { sourceFiles: 5, graphedFiles: 2, cap: 2 }]]));
  w.finalize();
  setUntrustedIdForTests(ID);
  fake = await startFakeGitHub();
});

after(async () => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  Object.assign(PR_IMPACT_LIMITS, LIMIT_DEFAULTS);
  Object.assign(GITHUB_LIMITS, GITHUB_DEFAULTS);
  setGitHubClient(null);
  setUntrustedIdForTests(null);
  await fake.close();
  await invalidateRetriever();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  Object.assign(PR_IMPACT_LIMITS, LIMIT_DEFAULTS);
  Object.assign(GITHUB_LIMITS, GITHUB_DEFAULTS, { retry5xxOnceAfterMs: 0 });
  delete process.env.CODE_SEARCH_LOCKDOWN;
  clearRepoIdentityCache();
  fake.calls.length = 0;
  fake.intercept = undefined;
  fake.delayMs = 0;
  fake.acceptedTokens = new Set(['ghp_static']);
  setGitHubClient(new GitHubClient(credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' }), { apiUrl: fake.url }));
  graphedAt('mainNext');
  fake.repos = new Map([
    [WHERE, {
      commits: [], refs: {}, git: clone,
      pulls: [
        pull(7, 'base', 'head'),
        pull(8, 'dev', 'devHead', { baseRefName: 'dev' }),
        pull(9, 'base', 'head', { state: 'MERGED', mergedAt: '2031-03-02T00:00:00Z', mergeCommit: at.merge }),
        pull(10, 'base', 'docsHead', { isDraft: true }),
        pull(11, 'base', 'head', { headRepository: 'reader42/ledger-api', author: 'reader42', authorAssociation: 'CONTRIBUTOR' }),
        pull(12, 'base', 'hubHead'),
        pull(13, 'base', 'sendHead'),
        pull(14, 'base', 'bigHead'),
        pull(15, 'base', 'manyHead'),
        pull(16, 'base', 'yamlHead', { state: 'CLOSED' }),
        pull(17, 'base', 'head', { baseRefName: 'dev' }),
        pull(18, 'base', 'longHead', { author: 'reader42', authorAssociation: 'NONE' }),
        pull(19, 'base', 'longHead', { headRepository: 'reader42/ledger-api', author: 'reader42', authorAssociation: 'NONE' }),
        pull(20, 'base', 'head', { headRepository: 'acme/Ledger-API-old', isCrossRepository: false }),
        pull(21, 'base', 'fanHead'),
        pull(22, 'base', 'limitsHead'),
        pull(23, 'base', 'usesHead'),
      ],
    }],
    ['acme/bare', { commits: [], refs: {}, git: clone, pulls: [pull(1, 'base', 'head')] }],
  ]);
});

describe('the answer', () => {
  const symbols = [
    '- removed    `ledger-api::src/money.ts::roundUp`',
    '- signature  `ledger-api::src/money.ts::round` — `(v: number): number` → `(v: number, mode: string): number`',
    '- modified   `ledger-api::src/total.ts::sum`',
    '- module     `ledger-api::src/total.ts` (lines outside any symbol)',
    '- added      `src/mode.ts::mode` (new: no dependents yet)',
  ];
  const header = (number: number) => [
    `# Impact of ${WHERE}#${number}`,
    `Found 5 changed symbols in 3 files and 6 dependent edges across 2 repos for "${WHERE}#${number}" (showing 5 symbols, 6 edges)`,
    'truncated: no',
    'repos: ledger-api 4, billing-ui 2',
    'coverage: billing-ui: graph (2 of 5 source files; capped at 2)',
    `Commit: ${at.mainNext} · 2031-03-01T10:00:00Z (graph)`,
  ];

  it('detailed: header, pull request, symbols, endpoints, dependents, the rest', async () => {
    const t = await ok({ number: 7 });
    assert.equal(noLinks(t), [
      ...header(7),
      '',
      `PR: #7 · https://github.com/${WHERE}/pull/7 · open · main <- topic`,
      `<untrusted id="${ID}" source="pr-title" author="@ada" association="MEMBER">Round half even</untrusted id="${ID}">`,
      `Compared: merge base ${s12('base')} ... head ${s12('head')} · 6 files: 3 analysed, 1 lock/generated, 2 without symbol extraction`,
      `Graph: ledger-api at ${s12('mainNext')}, 1 commit ahead of the merge base. Dependents come from that graph.`,
      '',
      '## Changed symbols: 5 (removed 1 · signature 1 · modified 1 · module-level 1 · added 1)',
      ...symbols,
      '',
      '## File-level endpoints in changed files: 1',
      '- `ledger-api::src/total.ts::topic:ledger.closed`',
      '',
      '## Dependents (depth 2): 6 edges from 2 repos',
      '### Hop 1 (3)',
      '- `ledger-api::src/report.ts::build` → `ledger-api::src/money.ts::round` (calls) [signature]',
      '- `ledger-api::src/main.ts::run` → `ledger-api::src/money.ts::roundUp` (calls) [removed]',
      '- `billing-ui::src/feeds.ts::onClosed` ↔ `ledger-api::src/total.ts::topic:ledger.closed` (event-schema) — Shared event/topic: ledger.closed [file-level]',
      '### Hop 2 (3)',
      '- `billing-ui::src/pages/Close.tsx::ClosePage` → `billing-ui::src/feeds.ts::onClosed` (calls) [file-level]',
      '- `ledger-api::src/main.ts::main` → `ledger-api::src/main.ts::run` (calls)',
      '- `ledger-api::src/http.ts::serve` → `ledger-api::src/report.ts::build` (calls)',
      '',
      '## Affected repos: ledger-api, billing-ui',
      '',
      '## Not analysed: 3',
      '- config.yaml (no symbol extraction; graph endpoints checked)',
      '- docs/notes.md (no symbol extraction)',
      '- package-lock.json (lock/generated)',
    ].join('\n'));
    const links = t.split('\n').filter((l) => l.startsWith('https://github.com/'));
    assert.ok(links.includes(`https://github.com/${WHERE}/blob/${at.mainNext}/src/money.ts`), links.join('\n'));
    assert.equal(new Set(links).size, links.length, 'each file once');
  });

  it('concise: the header, three lines and one line per item', async () => {
    const t = await ok({ number: 7, response_format: 'concise' });
    assert.equal(t, [
      ...header(7),
      '',
      'PR: #7 · open · main',
      `Compared: ${s12('base')}...${s12('head')} · 6 files: 3 analysed`,
      'Graph: 1 commit ahead of the merge base',
      'removed ledger-api::src/money.ts::roundUp',
      'signature ledger-api::src/money.ts::round',
      'modified ledger-api::src/total.ts::sum',
      'module ledger-api::src/total.ts',
      'added src/mode.ts::mode',
      'endpoint ledger-api::src/total.ts::topic:ledger.closed',
      '1 src/report.ts::build -> round (calls)',
      '1 src/main.ts::run -> roundUp (calls)',
      '1 billing-ui::src/feeds.ts::onClosed <-> topic:ledger.closed (event-schema)',
      '2 billing-ui::src/pages/Close.tsx::ClosePage -> onClosed (calls)',
      '2 src/main.ts::main -> run (calls)',
      '2 src/http.ts::serve -> build (calls)',
    ].join('\n'));
  });

  it('concise names sources of the pull request\'s repo without it, and stays under 40% of a mostly-edges answer', async () => {
    const detailed = await ok({ number: 22 });
    const concise = await ok({ number: 22, response_format: 'concise' });
    assert.match(concise, /dependent edges[^\n]*\(showing 7 symbols, 33 edges\)/);
    assert.match(concise, /^1 src\/desk\.ts::desk00 -> maxLoans \(calls\)$/m);
    assert.match(concise, /^2 src\/kiosk\.ts::kioskLend -> desk00 \(calls\)$/m);
    assert.ok(tok4(concise) <= 0.4 * tok4(detailed), `${tok4(concise)} of ${tok4(detailed)}`);
  });

  it('concise leaves out a uses edge that repeats a listed import or reference of its file', async () => {
    const detailed = await ok({ number: 23 });
    const concise = await ok({ number: 23, response_format: 'concise' });
    for (const source of ['client', 'app', 'edit', 'lone']) assert.ok(detailed.includes(`- \`ledger-api::src/${source}.ts\` → \`ledger-api::src/items.ts::itemsList\` (uses) [removed]`), detailed);
    assert.match(detailed, /\(showing 1 symbols, 8 edges\)$/m);
    assert.match(detailed, /^truncated: no$/m);
    assert.deepEqual(concise.split('\n').filter((l) => /^1 /.test(l)).sort(), [
      '1 src/app.ts -> src/items.ts (imports)',
      '1 src/app.ts::App -> itemsList (type-ref)',
      '1 src/client.ts::apiClient -> itemsList (type-ref)',
      '1 src/edit.ts -> src/items.ts (imports)',
      '1 src/lone.ts -> itemsList (uses)',
    ]);
    assert.match(concise, /\(showing 1 symbols, 5 edges\)$/m);
    assert.equal(lineOf(concise, 'truncated:'), 'truncated: yes, 3 uses edges not listed, each repeating a listed import or reference from the same file (response_format "detailed" lists them)');
  });

  it('branch mode: the refs name the answer, with no pull request line', async () => {
    const t = await ok({ base: 'dev', head: 'dev-topic' });
    assert.equal(lineOf(t, '# '), `# Impact of ${WHERE} dev...dev-topic`);
    assert.match(t, /for "acme\/ledger-api dev\.\.\.dev-topic"/);
    assert.doesNotMatch(t, /^PR:|<untrusted/m);
    assert.match(t, /- removed    `ledger-api::src\/money\.ts::roundUp`/);
  });

  it('a base branch off the graph line: on another line of history', async () => {
    const other = `Graph: ledger-api at ${s12('mainNext')}, on another line of history than the merge base (base branch dev; the graph follows main). Dependents come from that graph.`;
    assert.equal(lineOf(await ok({ number: 8 }), 'Graph:'), other);
    // Merge base already in the graph (GitHub says ahead): still another base branch.
    assert.equal(lineOf(await ok({ number: 17 }), 'Graph:'), other);
    graphedAt('base');
    assert.equal(lineOf(await ok({ number: 8 }), 'Graph:'), other.replace(s12('mainNext'), s12('base')));
  });

  it('a graph at the merge base, and one behind it', async () => {
    graphedAt('base');
    assert.match(await ok({ number: 7 }), /, at the merge base\. Dependents/);
    assert.match(await ok({ base: 'dev', head: 'dev-topic' }), /, 1 commit behind the merge base\. Dependents/);
  });

  it('a merged pull request already in the graph', async () => {
    graphedAt('merge');
    const t = await ok({ number: 9 });
    assert.match(t, / · merged · main <- topic/);
    assert.equal(lineOf(t, 'Graph:'), `Graph: ledger-api at ${s12('merge')}, already includes this pull request (merged as ${s12('merge')}). Dependents come from that graph.`);
  });

  it('an unknown graph commit: no compare and no Commit line', async () => {
    graphedAt(null);
    const t = await ok({ number: 7 });
    assert.equal(lineOf(t, 'Graph:'), 'Graph: commit unknown; dependents are from the current graph');
    assert.doesNotMatch(t, /^Commit:/m);
    assert.equal(fake.calls.filter((c) => c.url.includes('/compare/')).length, 1, 'the merge base only');
  });

  it('a repo without a graph still lists its symbols', async () => {
    const r = await call({ repo: 'bare', number: 1 });
    const t = r.content[0].text;
    assert.notEqual(r.isError, true, t);
    assert.match(t, /^missing: dependents \(no graph for bare; index_status shows indexing progress\)$/m);
    assert.match(t, /- removed    `bare::src\/money\.ts::roundUp`/);
    assert.doesNotMatch(t, /## Dependents/);
  });

  it('a failed freshness compare is a missing line', async () => {
    fake.intercept = (c) => (c.url.includes(`...${at.mainNext}`) ? { status: 422, body: { message: 'x' } } : undefined);
    const t = await ok({ number: 7 });
    assert.match(t, /^missing: graph distance \(GitHub compare failed: 422\)$/m);
    assert.equal(lineOf(t, 'Graph:'), `Graph: ledger-api at ${s12('mainNext')}. Dependents come from that graph.`);
  });

  it('a change without source files says so', async () => {
    const t = await ok({ number: 10 });
    assert.match(t, / · open \(draft\) · /);
    assert.match(t, /^No changed source files with symbol extraction\.$/m);
    assert.match(t, /- docs\/notes\.md \(no symbol extraction\)/);
    assert.doesNotMatch(t, /## Changed symbols|## Dependents/);
  });

  it('a renamed file without a line change changes no symbol', async () => {
    const t = await ok({ base: 'main', head: 'rename' });
    assert.match(t, /^## Changed symbols: 0$/m);
  });

  it('a comparison of a commit with itself has no changes', async () => {
    const t = await ok({ base: 'main', head: 'main' });
    assert.match(t, /^truncated: no$/m);
    assert.ok(t.endsWith(`No changes between ${s12('mainNext')} and ${s12('mainNext')}.`), t);
  });
});

describe('untrusted text and lockdown', () => {
  const prOf = async (visibility: 'PUBLIC' | 'INTERNAL' | null, author: string, association: string): Promise<string> => {
    ledger().visibility = visibility;
    Object.assign(ledger().pulls!.find((p) => p.number === 11)!, { author, authorAssociation: association });
    return ok({ number: 11 });
  };
  const open = `<untrusted id="${ID}" source="fork-code"`;
  const withheldTitle = /^\[withheld by lockdown: written by @reader42 \((CONTRIBUTOR|NONE)\) in a public repo/m;

  it('a fork: its branch on the PR line and its symbols in one block', async () => {
    const t = await ok({ number: 11 });
    assert.match(t, / · main <- fork reader42\/ledger-api:topic\n/);
    const from = t.indexOf(open);
    const to = t.indexOf(`</untrusted id="${ID}">`, from);
    assert.ok(from > 0 && t.indexOf('`src/mode.ts::mode`') > from && t.indexOf('`src/mode.ts::mode`') < to, t);
    const concise = await ok({ number: 11, response_format: 'concise' });
    assert.match(concise, /^PR: #11 · open · main <- fork reader42\/ledger-api$/m);
    assert.ok(concise.indexOf('removed ledger-api') > concise.indexOf(open), concise);
    assert.doesNotMatch(concise, /Round half even/);
  });

  it('a same-repo PR whose head has another name is no fork', async () => {
    const t = await ok({ number: 20 });
    assert.match(t, / · main <- topic\n/);
    assert.doesNotMatch(t, /fork|source="fork-code"/);
  });

  it('lockdown cuts signatures to 60 characters only in a fork\'s code', async () => {
    ledger().visibility = 'PUBLIC';
    const full = `\`(${LONG}): number\``;
    const same = await ok({ number: 18 });
    assert.match(same, withheldTitle);
    assert.ok(same.includes(`— \`(v: number): number\` → ${full}`), same);
    const fork = await ok({ number: 19 });
    assert.match(fork, withheldTitle);
    assert.ok(!fork.includes(full), fork);
    assert.ok(fork.includes(`→ \`${`(${LONG}): number`.slice(0, 59)}…\``), fork);
  });

  it('a deleted fork is analysed and said', async () => {
    ledger().pulls!.find((p) => p.number === 11)!.headRepository = null;
    const t = await ok({ number: 11 });
    assert.match(t, /main <- fork repository deleted:topic/);
    assert.ok(t.includes(open), t);
  });

  it('a public repo withholds an outside author\'s title and branch', async () => {
    for (const [visibility, association] of [['PUBLIC', 'CONTRIBUTOR'], ['PUBLIC', 'NONE'], [null, 'NONE']] as const) {
      const t = await prOf(visibility, 'reader42', association);
      assert.match(t, withheldTitle, t);
      assert.match(t, /fork reader42\/ledger-api:<head branch withheld>/);
      assert.doesNotMatch(t, /Round half even|ledger-api:topic/);
      assert.ok(t.includes(open), 'symbols stay, in their block');
    }
  });

  it('trusted authors, allow-listed bots, internal repos and lockdown off keep the title, wrapped', async () => {
    const cases = [
      ['PUBLIC', 'ada', 'OWNER'], ['PUBLIC', 'ada', 'COLLABORATOR'], ['PUBLIC', 'github-actions', 'NONE'], ['INTERNAL', 'reader42', 'NONE'],
    ] as const;
    for (const [visibility, author, association] of cases) {
      const t = await prOf(visibility, author, association);
      assert.match(t, new RegExp(`source="pr-title" author="@${author}" association="${association}">Round half even<`), `${visibility} ${association}`);
      assert.match(t, /:topic\n/);
    }
    process.env.CODE_SEARCH_LOCKDOWN = 'off';
    assert.match(await prOf('PUBLIC', 'reader42', 'NONE'), />Round half even</);
  });

  it('a secret-shaped default value is redacted, in and out of lockdown', async () => {
    const t = await ok({ number: 13 });
    assert.match(t, /- signature  `ledger-api::src\/send\.ts::send` — `\(auth = 'none'\): number` → `\(auth = '\[redacted: github-token\]'\): number`/);
    assert.ok(!t.includes(TOKEN));
  });
});

describe('limits', () => {
  it('pull request mode considers 1,000 files', async () => {
    const files = Array.from({ length: 1_200 }, (_, i) => ({ filename: `data/f${i}.txt`, status: 'modified' }));
    Object.assign(ledger().pulls!.find((p) => p.number === 7)!, { prFiles: files, changedFiles: 1_200 });
    const t = await ok({ number: 7 });
    assert.match(t, /^truncated: yes, 200 changed files not considered \(pulls\/files limit 1,000\); 980 not-analysed files not shown \(list limit 20\)$/m);
    assert.match(t, / · 1,000 files: 0 analysed, 1,000 without symbol extraction$/m);
    assert.equal(fake.calls.filter((c) => c.url.includes('/pulls/7/files')).length, 10);
    assert.match(t, /^\.\.\. and 980 more$/m);
  });

  it('branch mode considers the 300 files compare lists', async () => {
    const t = await ok({ base: 'main', head: 'wide' });
    assert.match(t, /changed files past the first 300 not considered \(GitHub compare lists at most 300 files; use number for a PR\)/);
    assert.match(t, / · 300 files: /);
  });

  it('parses 100 source files, and none past the parse budget', async () => {
    let t = await ok({ number: 15 });
    assert.match(t, /^truncated: yes, 50 changed source files not parsed \(parse limit 100; they count at file level\); 60 changed symbols not shown \(list limit 40\)/m);
    assert.match(t, /^\.\.\. and 60 more$/m);
    PR_IMPACT_LIMITS.parseBudgetMs = 0;
    t = await ok({ number: 7 });
    assert.match(t, /3 changed source files not parsed \(parse budget 3 s; they count at file level\)/);
    assert.match(t, /- src\/money\.ts \(parse time budget; counted at file level\)/);
  });

  it('a file over 1 MB is not read and counts at file level', async () => {
    const t = await ok({ number: 14 });
    assert.match(t, /^truncated: yes, 1 changed source files not read \(over 1 MB or binary; they count at file level\)$/m);
    assert.match(t, /- src\/big\.ts \(over 1 MB; counted at file level\)/);
    assert.match(t, /- removed    `ledger-api::src\/money\.ts::roundUp`/);
  });

  it('asks for at most 20 MB of text, in queries of at most 5 MB', async () => {
    const paths = Array.from({ length: 40 }, (_, i) => `src/s${i}.ts`);
    ledger().blobs = Object.fromEntries(paths.flatMap((p) => [at.base, at.head].map((sha) => [`${sha}:${p}`, { byteSize: 600_000, text: fn('s') }])));
    ledger().pulls!.find((p) => p.number === 7)!.prFiles = paths.map((filename) => ({ filename, status: 'modified' }));
    const t = await ok({ number: 7 });
    // 33 versions fit: 16 whole files, and the base of the 17th.
    assert.match(t, /24 changed source files not read \(text limit 20 MB per call; they count at file level\)/);
    const texts = fake.calls.filter((c) => c.url === '/graphql' && c.body.includes('text isTruncated'));
    const sizes = texts.map((c) => Object.keys(JSON.parse(c.body).variables).filter((k) => /^e\d+$/.test(k)).length * 600_000);
    assert.ok(sizes.every((s) => s <= 5_000_000), String(sizes));
    assert.equal(sizes.reduce((a, b) => a + b, 0), 33 * 600_000);
  });

  it('a text GraphQL cut is read as a blob', async () => {
    const path = 'src/cut.ts';
    ledger().blobs = { [`${at.base}:${path}`]: { byteSize: 100, text: '', isTruncated: true }, [`${at.head}:${path}`]: { byteSize: 100, text: fn('cut', 'v: number, w: number') } };
    ledger().pulls!.find((p) => p.number === 7)!.prFiles = [{ filename: path, status: 'modified' }];
    fake.intercept = (c) => (c.url.includes('/git/blobs/') ? { status: 200, body: fn('cut') } : undefined);
    assert.match(await ok({ number: 7 }), /- signature  `ledger-api::src\/cut\.ts::cut`/);
  });

  it('a failed blob query puts the files at file level', async () => {
    fake.intercept = (c) => (c.url === '/graphql' && c.body.includes('object(expression') ? { status: 502, body: {} } : undefined);
    const t = await ok({ number: 7 });
    assert.match(t, /^missing: 3 files at file level \(GitHub blob read failed: 502\)$/m);
    assert.match(t, /- src\/money\.ts \(not read from GitHub; counted at file level\)/);
    assert.match(t, /## Dependents/);
  });

  it('cuts each hop at limit, saying how many are left', async () => {
    const t = await ok({ number: 12, limit: 3, depth: 1 });
    assert.match(t, /^truncated: yes, 147 dependent edges not shown \(limit 3 per hop; pass limit up to 100\)$/m);
    assert.match(t, /^\.\.\. and 147 more$/m);
    assert.match(t, /\(showing 1 symbols, 3 edges\)$/m);
  });

  it('edges into a removed symbol come first, even past the hop\'s edge cap', async () => {
    const t = await ok({ number: 21 });
    assert.match(t, /^### Hop 1 \(1,101\)$/m);
    const hop = t.split('\n').slice(t.split('\n').indexOf('### Hop 1 (1,101)') + 1);
    assert.match(hop[0], /^- `ledger-api::src\/late\.ts::late` → `ledger-api::src\/fan\.ts::zap` \(calls\) \[removed\]/);
  });

  it('a traversal past its budget keeps the hops it did', async () => {
    let now = Date.now();
    const clock = mock.method(Date, 'now', () => (now += 600));
    try {
      const t = await ok({ number: 12, depth: 3 });
      assert.match(t, /dependents stopped before hop 2 \(traversal budget 50,000 nodes or 1 s; lower depth\)/);
      assert.match(t, /^### Hop 1 \(150\)$/m);
    } finally {
      clock.mock.restore();
    }
  });

  it('the answer stays within 40,000 characters, its header first', async () => {
    const t = await ok({ number: 12, limit: 100 });
    assert.ok(t.length <= 40_000, String(t.length));
    assert.match(t, /^# Impact of acme\/ledger-api#12\n/);
    assert.ok(t.endsWith('truncated: yes, answer cut at 10,000 tokens (lower depth or limit, or use response_format: "concise")'), t.slice(-200));
  });

  it('stays in the token budgets, concise at most 40% of detailed', async () => {
    const detailed = await ok({ number: 12 });
    const concise = await ok({ number: 12, response_format: 'concise' });
    assert.ok(tok4(detailed) <= 10_000, String(tok4(detailed)));
    assert.ok(tok4(concise) <= 3_500, String(tok4(concise)));
    const typical = await ok({ number: 7 });
    const short = await ok({ number: 7, response_format: 'concise' });
    assert.ok(tok4(short) <= 0.4 * tok4(typical), `${tok4(short)} of ${tok4(typical)}`);
  });
});

describe('errors', () => {
  it('names the arguments that do not fit together', async () => {
    await fails({}, 'pass number, or base and head. get_commit_pull_requests finds PR numbers.');
    await fails({ number: 7, head: 'topic' }, 'pass number, or base and head, not both. Drop one of them.');
    await fails({ base: 'main' }, 'base and head go together. Pass both.');
    await fails({ number: 7, depth: 4 }, '"depth" must be at most 3.');
    await fails({ number: 7, limit: 101 }, '"limit" must be at most 100.');
  });

  it('names the repo, pull request or ref GitHub does not have', async () => {
    await fails({ repo: 'plain', number: 1 }, 'plain has no GitHub origin, so its pull requests cannot be read. Use a GitHub-hosted repo.');
    assert.match((await call({ repo: 'ledger', number: 1 })).content[0].text, /^pull_request_impact: Unknown repo "ledger"\. Close matches: ledger-api/);
    await fails({ number: 999 }, `${WHERE} has no pull request #999; the number does not exist or is an issue. get_commit_pull_requests finds PR numbers.`);
    await fails({ base: 'main', head: 'nope' }, `${WHERE} has no ref nope. Check the branch, tag or SHA.`);
    await fails({ base: 'main', head: 'a..b' }, `${WHERE} has no ref a..b. Check the branch, tag or SHA.`);
  });

  it('a compare or file listing GitHub refuses', async () => {
    fake.intercept = (c) => (c.url.includes('/compare/') ? { status: 404, body: { message: 'Not Found' } } : undefined);
    await fails({ number: 7 }, `GitHub cannot compare ${s12('base')}...${s12('head')} in ${WHERE} (404). Check that both refs still exist.`);
    fake.intercept = (c) => (c.url.includes('/pulls/7/files') ? { status: 422, body: { message: 'x' } } : undefined);
    await fails({ number: 7 }, `GitHub cannot compare ${s12('base')}...${s12('head')} in ${WHERE} (422). Check that both refs still exist.`);
  });

  it('a permission refusal and a slow GitHub', async () => {
    fake.intercept = () => ({ status: 403, body: { message: 'Resource not accessible by integration' } });
    assert.match((await call({ number: 7 })).content[0].text, /^pull_request_impact: GitHub refused access to pull requests of acme\/ledger-api\./);
    fake.intercept = undefined;
    fake.delayMs = 200;
    PR_IMPACT_LIMITS.timeoutMs = 50;
    await fails({ number: 7 }, 'GitHub did not answer within 0.05 s. Retry.');
  });

  it('2 run, 8 wait, the next is refused', async () => {
    fake.delayMs = 100;
    const results = await Promise.all(Array.from({ length: 11 }, () => call({ number: 10 })));
    const refused = results.filter((r) => r.isError);
    assert.equal(refused.length, 1);
    assert.equal(refused[0].content[0].text, 'pull_request_impact: 2 impact analyses are running and 8 are waiting. Retry in a few seconds.');
  });
});

describe('requests and listing', () => {
  it('sends paths and commits to GraphQL only as variables, and only full SHAs', async () => {
    await ok({ number: 7 });
    const bodies = fake.calls.filter((c) => c.url === '/graphql').map((c) => JSON.parse(c.body));
    const objects = bodies.filter((b) => b.query.includes('object(expression'));
    assert.equal(objects.length, 2, 'sizes, then texts');
    for (const b of objects) {
      assert.doesNotMatch(b.query, /[0-9a-f]{40}|money|total/);
      for (const [k, v] of Object.entries(b.variables)) if (/^e\d+$/.test(k)) assert.match(String(v), /^[0-9a-f]{40}:src\//);
    }
  });

  it('is listed with the file tools, unless CODE_SEARCH_PR_IMPACT=0', async () => {
    assert.deepEqual(registerPrImpactTools().map((t) => t.name), [TOOL]);
    process.env.CODE_SEARCH_PR_IMPACT = '0';
    assert.deepEqual(registerPrImpactTools(), []);
    assert.equal(await handlePrImpactTool(TOOL, { repo: 'ledger-api', number: 7 }, ctx()), null);
    delete process.env.CODE_SEARCH_PR_IMPACT;
    process.env.CODE_SEARCH_FILE_TOOLS = '0';
    assert.deepEqual(registerPrImpactTools(), []);
    process.env.CODE_SEARCH_FILE_TOOLS = '1';
  });
});
