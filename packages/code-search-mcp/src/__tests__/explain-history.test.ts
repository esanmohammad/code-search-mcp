/**
 * explain_history (tools/explain-history.ts) at tool level: synthetic repos
 * with real history, the fake GitHub's GraphQL for the pull requests, and a
 * chunk file for the symbol lookup. "Now" is 2026-12-23.
 */

import { describe, it, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { GitHubClient } from '../github/client.js';
import { credentialsFromEnv } from '../github/credentials.js';
import { setGitHubClient } from '../github/shared.js';
import { configureLogger } from '../observability/logger.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import { EXPLAIN_LIMITS, handleExplainHistoryTool, registerExplainHistoryTools } from '../tools/explain-history.js';
import { HISTORY_TOOL_LIMITS } from '../tools/history-tools.js';
import { setUntrustedIdForTests } from '../tools/untrusted.js';
import { startFakeGitHub, type FakeGitHub, type FakePull, type FakeRepo } from './_github-fake.js';
import { DANA, NOW, SAM, SECRETS, commitAt, gitIn, markReady, type Author, makeEmptyClone } from './fixtures/history-repo.js';
import { tmp } from './_harness.js';

type Result = { content: Array<{ text: string }>; isError?: boolean };

const ENV_KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_HISTORY_DAYS', 'CODE_SEARCH_FRESH_CLONES', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_LOCKDOWN'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const DEFAULTS = { ...EXPLAIN_LIMITS };
const TOOL_DEFAULTS = { ...HISTORY_TOOL_LIMITS };
const ID = 'r5t2y8';
const FILE = 'src/billing/invoice.ts';
const KOH: Author = { name: 'Kim Oh', email: '12345+koh@users.noreply.github.com' };
const PROJECT = 'history';

let root = '';
let data = '';
let fake: FakeGitHub;
/** Commits of `alpha`, by name. */
const sha: Record<string, string> = {};
const logged: string[] = [];
/** Every answer given, for the checks that hold for all of them. */
const answers: string[] = [];

const ctx = (): ServerContext => ({
  projectName: PROJECT, directoryPath: root, indexReady: true, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});

async function call(args: Record<string, unknown>): Promise<Result> {
  const r = await handleExplainHistoryTool('explain_history', { repo: 'alpha', ...args }, ctx());
  assert.ok(r, 'not served');
  answers.push(r.content[0].text);
  return r as Result;
}
const ok = async (args: Record<string, unknown>): Promise<string> => {
  const r = await call(args);
  assert.notEqual(r.isError, true, r.content[0].text);
  return r.content[0].text;
};
const fails = async (args: Record<string, unknown>, expected: string | RegExp): Promise<void> => {
  const r = await call(args);
  assert.equal(r.isError, true, r.content[0].text);
  if (typeof expected === 'string') assert.equal(r.content[0].text, `explain_history: ${expected}`);
  else assert.match(r.content[0].text, expected);
};
const lines = (args: Record<string, unknown> = {}) => ok({ path: FILE, startLine: 1, endLine: 13, ...args });
const has = (text: string, ...parts: string[]): void => { for (const p of parts) assert.ok(text.includes(p), `missing ${JSON.stringify(p)} in:\n${text}`); };
const lacks = (text: string, ...parts: string[]): void => { for (const p of parts) assert.ok(!text.includes(p), `unexpected ${JSON.stringify(p)} in:\n${text}`); };
const s12 = (s: string): string => s.slice(0, 12);
const graphCalls = (part: RegExp) => fake.calls.filter((c) => c.url === '/graphql' && part.test(c.body)).length;
const open = (source: string, author = ''): string => `<untrusted id="${ID}" source="${source}"${author}>`;
const close = `</untrusted id="${ID}">`;

/** A file of `count` lines, some replaced. */
const file = (edit: Record<number, string> = {}, count = 13): string =>
  Array.from({ length: count }, (_, i) => `${edit[i + 1] ?? `const l${i + 1} = ${i + 1};`}\n`).join('');

const ROUNDING = { 3: 'export function total(inv) {', 4: '  const sum = add(inv.lines);', 5: '  return round(sum);', 6: '}' };
const DESCRIPTION = `Totals were rounded per line and again at the end, so some invoices were off by 0.01. This rounds once. ${'More detail. '.repeat(150)}`;

const PULL: FakePull = {
  number: 412, title: 'Round invoice totals once', state: 'MERGED', mergedAt: '2026-11-30T11:00:00Z', author: 'dlee',
  labels: ['billing', 'bug'], body: DESCRIPTION, reviewDecision: 'APPROVED', comments: 4, reviewThreads: 2,
  reviews: [
    { author: 'sroe', state: 'APPROVED', submittedAt: '2026-11-29T10:00:00Z' },
    { author: 'koh', authorAssociation: 'COLLABORATOR', state: 'COMMENTED', submittedAt: '2026-11-28T10:00:00Z' },
  ],
  closing: [{ number: 398, title: 'Invoice total off by one cent', state: 'CLOSED', repo: 'acme/alpha', author: 'koh', authorAssociation: 'COLLABORATOR' }],
};

/** The GitHub side of `alpha`: the commits it knows and their pull requests. */
function github(extra: Partial<FakeRepo> = {}, pull: Partial<FakePull> = {}): FakeRepo {
  const repo: FakeRepo = {
    commits: [sha.round, sha.vat, sha.first].map((s) => ({ sha: s, authorName: 'x', authorEmail: 'x@y', message: 'subject', date: '2026-11-30T10:00:00Z' })),
    refs: {},
    pulls: [{ ...PULL, ...pull }],
    commitPulls: { [sha.round]: [412] },
    ...extra,
  };
  fake.repos.set('acme/alpha', repo);
  return repo;
}

const chunk = (entityName: string, content: string, more: Record<string, unknown> = {}) =>
  ({ id: `${entityName}-${content.length}-${JSON.stringify(more)}`, repoName: 'alpha', filePath: FILE, entityName, startLine: 3, endLine: 6, content, language: 'typescript', ...more });
const TOTAL = chunk('total', `${Object.values(ROUNDING).join('\n')}\n\n`);
const index = (...chunks: unknown[]): void => writeFileSync(join(data, PROJECT, 'chunks.json'), JSON.stringify(chunks));

/** A repo `<root>/<name>` with origin github.com/acme/<name>; `build` makes its commits. */
function newRepo(name: string, build: (dir: string) => void): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-q', '-b', 'main']);
  build(dir);
  gitIn(dir, ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`]);
  markReady(dir);
  return dir;
}

before(async () => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  configureLogger({ structured: false, write: (line) => logged.push(line) });
  root = tmp('xh-');
  data = tmp('xh-data-');
  mkdirSync(join(data, PROJECT));
  index();
  fake = await startFakeGitHub();
  fake.acceptedTokens.add('ghp_static');

  newRepo('alpha', (dir) => {
    sha.first = commitAt(dir, DANA, '2025-01-10T10:00:00Z', 'Add invoices\n', { [FILE]: file() });
    sha.vat = commitAt(dir, SAM, '2026-06-14T10:00:00Z',
      `Add VAT override for EU accounts\n\nAccounts with a VAT id get the reverse-charge rate. ${SECRETS['aws-key']}\n\nCo-authored-by: Kim Oh <kim@acme.example>\n`,
      { [FILE]: file({ 12: 'const vat = override ?? 0.2;' }) });
    sha.round = commitAt(dir, KOH, '2026-11-30T10:00:00Z', 'Round totals once, at the end\n', { [FILE]: file({ ...ROUNDING, 12: 'const vat = override ?? 0.2;' }) });
  });
  // The same commits' file behind a symlink that leaves the clone.
  writeFileSync(join(data, 'outside.ts'), `${Object.values(ROUNDING).join('\n')}\n`);
  newRepo('linked', (dir) => {
    mkdirSync(join(dir, 'src'));
    symlinkSync(join(data, 'outside.ts'), join(dir, 'src/out.ts'));
    commitAt(dir, DANA, '2026-05-01T10:00:00Z', 'Add a link\n');
  });
});

after(async () => {
  mock.timers.reset();
  configureLogger({ structured: false });
  setGitHubClient(null);
  setUntrustedIdForTests(null);
  await fake.close();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
  rmSync(data, { recursive: true, force: true });
});

beforeEach(() => {
  Object.assign(EXPLAIN_LIMITS, DEFAULTS);
  Object.assign(HISTORY_TOOL_LIMITS, TOOL_DEFAULTS);
  Object.assign(process.env, { CODE_SEARCH_FILE_TOOLS: '1', CODE_SEARCH_HISTORY_DAYS: '365', CODE_SEARCH_FRESH_CLONES: '1', CODE_SEARCH_SOURCES_DIR: root, CODE_SEARCH_DATA_DIR: data });
  delete process.env.CODE_SEARCH_LOCKDOWN;
  writeFileSync(join(root, '.repo-meta.tsv'), 'alpha\tacme/alpha\t2026-12-01T00:00:00Z\tPRIVATE\nlinked\tacme/linked\t2026-12-01T00:00:00Z\tPRIVATE\n');
  setGitHubClient(new GitHubClient(credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' }), { apiUrl: fake.url }));
  setUntrustedIdForTests(ID);
  clearRepoIdentityCache();
  fake.calls.length = 0;
  fake.intercept = undefined;
  fake.tokenPermissions = new Map();
  Object.assign(fake.graph, { used: 0, resetAt: Date.now() + 3_600_000 });
  fake.repos = new Map();
  github();
  index(TOTAL);
  logged.length = 0;
});

describe('registration and arguments', () => {
  it('is listed only with file tools and history on', async () => {
    assert.deepEqual(registerExplainHistoryTools().map((t) => t.name), ['explain_history']);
    for (const key of ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_HISTORY_DAYS', 'CODE_SEARCH_FRESH_CLONES']) {
      const value = process.env[key];
      delete process.env[key];
      assert.deepEqual(registerExplainHistoryTools(), [], key);
      assert.equal(await handleExplainHistoryTool('explain_history', { repo: 'alpha' }, ctx()), null, key);
      process.env[key] = value;
    }
    assert.equal(await handleExplainHistoryTool('get_blame', { repo: 'alpha' }, ctx()), null);
  });

  it('takes a line range or a symbol, one of them', async () => {
    const one = 'give path, startLine and endLine, or symbol.';
    const both = 'give path, startLine and endLine, or symbol (an entity name or path::entity), not both.';
    await fails({}, one);
    await fails({ path: FILE }, one);
    await fails({ path: FILE, startLine: 1 }, one);
    await fails({ startLine: 1, endLine: 2 }, one);
    await fails({ symbol: 'total', path: FILE }, both);
    await fails({ symbol: 'total', startLine: 1, endLine: 2 }, both);
    await fails({ path: FILE, startLine: 5, endLine: 2 }, 'endLine 2 is before startLine 5.');
    await fails({ path: FILE, startLine: 1, endLine: 40 }, `lines 1-40 end past the end of ${FILE}, which has 13 lines.`);
    await fails({ path: 'src/none.ts', startLine: 1, endLine: 2 }, /src\/none\.ts not found at [0-9a-f]{12}\./);
    await fails({ path: '../x', startLine: 1, endLine: 2 }, /leaves the repo root/);
    await fails({ path: FILE, startLine: 1, endLine: 2, maxCommits: 6 }, /maxCommits/);
    assert.equal(fake.calls.length, 0);
  });

  it('refuses a clone whose history is not migrated', async () => {
    const dir = newRepo('pending', (d) => { commitAt(d, DANA, '2026-05-01T10:00:00Z', 'One\n', { 'a.txt': 'a\n' }); });
    rmSync(join(dir, '.git', 'code-search-history.json'));
    await fails({ repo: 'pending', path: 'a.txt', startLine: 1, endLine: 1 }, 'local history of acme/pending is not migrated yet. Use get_line_history.');
    await fails({ repo: 'pending', symbol: 'total' }, /not migrated yet/);
    assert.equal(fake.calls.length, 0);
  });

  it('refuses an empty clone as an empty repository', async () => {
    makeEmptyClone(root, 'blank');
    await fails({ repo: 'blank', path: 'a.txt', startLine: 1, endLine: 1 }, 'acme/blank is an empty repository (no commits).');
    await fails({ repo: 'blank', symbol: 'total' }, 'acme/blank is an empty repository (no commits).');
    assert.equal(fake.calls.length, 0);
  });
});

describe('a line range', () => {
  it('golden: commits by lines owned, the pull request of one and the message of the other', async () => {
    const text = await lines();
    const shown = DESCRIPTION.trim().slice(0, 1_200);
    assert.equal(text, [
      `# acme/alpha/${FILE} · why lines 1-13`,
      'Found 2 commits owning 5 of 13 lines (8 lines older than the window)',
      'truncated: no',
      `Commit: ${sha.round} · 2026-11-30T10:00:00Z (history)`,
      '',
      'Window: since 2025-12-23 (365 days)',
      '',
      `## ${s12(sha.round)} · 2026-11-30 · Kim Oh (@koh) · 4 of 13 lines`,
      open('commit-subjects'),
      'Round totals once, at the end',
      close,
      'PR #412 merged 2026-11-30 into main · labels: billing, bug · @dlee (MEMBER)',
      `${open('pr-title', ' author="@dlee" association="MEMBER"')}Round invoice totals once${close}`,
      'Review: APPROVED · @sroe (MEMBER) APPROVED 2026-11-29 · @koh (COLLABORATOR) COMMENTED 2026-11-28 · 4 comments, 2 review threads',
      'Closes: #398 closed',
      `${open('issue-title', ' author="@koh" association="COLLABORATOR"')}Invoice total off by one cent${close}`,
      open('pr-body', ' author="@dlee" association="MEMBER"'),
      shown,
      `…(${(DESCRIPTION.trim().length - 1_200).toLocaleString('en-US')} more characters: get_pull_request with repo=acme/alpha, number=412)`,
      close,
      '',
      `## ${s12(sha.vat)} · 2026-06-14 · Sam Roe · 1 of 13 lines`,
      'no pull request',
      open('commit-message'),
      'Add VAT override for EU accounts',
      '',
      'Accounts with a VAT id get the reverse-charge rate. [redacted: aws-key]',
      '',
      'Co-authored-by: Kim Oh',
      close,
      'Note: 1 values that look like secrets were redacted (aws-key).',
    ].join('\n'));
    assert.equal(graphCalls(/associatedPullRequests/), 1);
    assert.equal(graphCalls(/pullRequest\(number/), 1);
    const log = logged.join('\n');
    has(log, `tool=explain_history in=- repos=alpha query=${FILE}:1-13 pattern=- results=2`, 'outcome=ok');
  });

  it('concise: one line per commit, the subjects in one block, no pull request read in full', async () => {
    const detailed = await lines();
    fake.calls.length = 0;
    const text = await lines({ response_format: 'concise' });
    assert.equal(text.split('\n').slice(5).join('\n'), [
      'Window: since 2025-12-23 (365 days)',
      `${s12(sha.round)} 2026-11-30 Kim Oh (@koh) (4 of 13 lines) PR #412 merged`,
      `${s12(sha.vat)} 2026-06-14 Sam Roe (1 of 13 lines) no pull request`,
      open('commit-subjects'),
      `${s12(sha.round)}  Round totals once, at the end`,
      `${s12(sha.vat)}  Add VAT override for EU accounts`,
      close,
    ].join('\n'));
    assert.equal(graphCalls(/pullRequest\(number/), 0);
    assert.ok(text.length <= detailed.length * 0.4, `${text.length} of ${detailed.length}`);
    assert.ok(text.length <= 800 * 4);
    assert.ok(detailed.length <= 8_000 * 4);
  });

  it('keeps maxCommits commits and says how many are left out', async () => {
    const text = await lines({ maxCommits: 1 });
    has(text, 'Found 2 commits owning 5 of 13 lines', 'truncated: yes, 1 more commit not shown (maxCommits 1; raise it, up to 5)', s12(sha.round));
    lacks(text, s12(sha.vat));
    has(logged.join('\n'), 'results=1', 'outcome=partial');
  });

  it('ranks commits with as many lines newest first', async () => {
    const text = await ok({ path: FILE, startLine: 6, endLine: 12, response_format: 'concise' });
    assert.ok(text.indexOf(s12(sha.round)) < text.indexOf(s12(sha.vat)), text);
  });

  it('says so when every line is older than the window, without asking GitHub', async () => {
    const text = await ok({ path: FILE, startLine: 7, endLine: 11 });
    assert.equal(text, [
      `# acme/alpha/${FILE} · why lines 7-11`,
      `All 5 lines are unchanged in the last 365 days (since before 2025-12-23). For older history: get_line_history with repo=acme/alpha, path=${FILE}, startLine=7, endLine=11`,
      'truncated: no',
      `Commit: ${sha.round} · 2026-11-30T10:00:00Z (history)`,
    ].join('\n'));
    assert.equal(fake.calls.length, 0);
  });

  it('describes a pull request once, however many of the commits came with it', async () => {
    github({ commitPulls: { [sha.round]: [412], [sha.vat]: [412] } });
    const text = await lines();
    assert.equal(text.split('source="pr-body"').length, 2);
    has(text, '· @dlee (MEMBER) (described above)');
    assert.equal(graphCalls(/pullRequest\(number/), 1);
  });

  it('takes the pull request merged into the default branch first', async () => {
    github({ pulls: [PULL, { ...PULL, number: 500, baseRefName: 'release/1' }], commitPulls: { [sha.round]: [412, 500] } });
    const text = await lines();
    has(text, 'PR #412 merged');
    lacks(text, 'PR #500');
  });
});

describe('a symbol', () => {
  it('explains the lines of the indexed entity, however it is named', async () => {
    for (const symbol of ['total', `${FILE}::total`, `alpha::${FILE}::total`, `acme/alpha::${FILE}::total`]) {
      const text = await ok({ symbol });
      has(text, `# acme/alpha/${FILE} · why lines 3-6`, 'Found 1 commit owning 4 of 4 lines', s12(sha.round), 'PR #412');
    }
    has(logged.join('\n'), 'query=total');
  });

  it('re-anchors an entity that moved since it was indexed, telling same first lines apart by the rest', async () => {
    index(chunk('total', Object.values(ROUNDING).join('\n'), { startLine: 40, endLine: 43 }));
    has(await ok({ symbol: 'total' }), 'why lines 3-6');
    const twice = `// same\none\n// same\ntwo\n`;
    newRepo('twice', (d) => { commitAt(d, DANA, '2026-05-01T10:00:00Z', 'Twice\n', { 'a.ts': twice }); });
    index(chunk('two', '// same\ntwo\n', { repoName: 'twice', filePath: 'a.ts', startLine: 1, endLine: 2 }));
    has(await ok({ repo: 'twice', symbol: 'two' }), 'why lines 3-4');
  });

  it('refuses when the first line is no longer there, or in two places that both changed', async () => {
    const moved = 'symbol "total" moved since it was indexed. Give path, startLine and endLine.';
    index(chunk('total', 'export function total(inv, tax) {\n  return 0;\n}\n'));
    await fails({ symbol: 'total' }, moved);
    index(chunk('total', '// same\nthree\n', { repoName: 'twice', filePath: 'a.ts' }));
    await fails({ repo: 'twice', symbol: 'total' }, moved);
    assert.equal(fake.calls.length, 0);
  });

  it('lists the places of an ambiguous symbol, at most 5', async () => {
    index(...Array.from({ length: 7 }, (_, i) => chunk('render', `render${i}`, { filePath: `src/v${i}.ts`, startLine: i + 1, endLine: i + 2 })));
    const r = await call({ symbol: 'render' });
    assert.equal(r.isError, true);
    assert.equal(r.content[0].text, 'explain_history: symbol "render" names several places: src/v0.ts:1-2, src/v1.ts:2-3, src/v2.ts:3-4, src/v3.ts:4-5, src/v4.ts:5-6. Give path::entity, or path, startLine and endLine.');
    index(chunk('total', 'a', { startLine: 1, endLine: 1 }), chunk('total', 'bb', { startLine: 9, endLine: 9 }));
    await fails({ symbol: `${FILE}::total` }, `symbol "${FILE}::total" names several places: ${FILE}:1-1, ${FILE}:9-9. Give path, startLine and endLine.`);
  });

  it('does not take a namesake of another file for the one asked for', async () => {
    await fails({ symbol: 'src/other.ts::total' }, 'no symbol "src/other.ts::total" in the index of acme/alpha. Give path, startLine and endLine.');
    await fails({ symbol: 'absent' }, /no symbol "absent" in the index/);
  });

  it('never reads through a symlink that leaves the clone', async () => {
    index(chunk('total', Object.values(ROUNDING).join('\n'), { repoName: 'linked', filePath: 'src/out.ts' }));
    await fails({ repo: 'linked', symbol: 'total' }, 'symbol "total" moved since it was indexed. Give path, startLine and endLine.');
    lacks(await ok({ repo: 'linked', path: 'src/out.ts', startLine: 1, endLine: 1 }), 'round(sum)');
  });

  it('explains the first 500 lines of a longer entity and says so', async () => {
    HISTORY_TOOL_LIMITS.blameLines = 2;
    const text = await ok({ symbol: 'total' });
    has(text, 'why lines 3-4', 'truncated: yes, lines 5-6 not shown (2 lines per call; pass path, startLine and endLine)');
  });
});

describe('when GitHub cannot be read', () => {
  const blameOnly = (text: string): void => {
    has(text, s12(sha.round), s12(sha.vat), 'Round totals once, at the end', 'pull request not read');
    lacks(text, 'PR #', 'no pull request', 'reverse-charge');
  };

  it('a low budget gives the local part and says why', async () => {
    Object.assign(fake.graph, { used: fake.graph.limit - 3, resetAt: Date.now() + 3_600_000 });
    await lines();
    fake.calls.length = 0;
    const text = await lines();
    has(text, 'missing: pull requests not read (GitHub API budget for acme is low (3 calls left until ');
    blameOnly(text);
    assert.equal(fake.calls.length, 0);
    has(logged.join('\n'), 'outcome=partial');
    blameOnly(await lines({ response_format: 'concise' }));
  });

  it('so does a used-up rate limit', async () => {
    fake.intercept = () => ({ status: 200, body: { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] } });
    const text = await lines();
    has(text, 'missing: pull requests not read (the GitHub API rate limit for acme is used up');
    blameOnly(text);
  });

  it('keeps what the commit query gave when the full read of a pull request fails', async () => {
    fake.intercept = (c) => (/pullRequest\(number/.test(c.body) ? { status: 502, body: { message: 'Bad gateway' } } : undefined);
    const text = await lines();
    has(text, 'missing: pull request #412 not read in full (', 'PR #412 merged 2026-11-30 into main', 'Round invoice totals once', 'no pull request');
    lacks(text, 'Review:', 'Closes:', 'rounded per line');
  });

  it('reads the pull request without its issues when the App may not read them', async () => {
    fake.tokenPermissions.set('ghp_static', { pull_requests: 'read' });
    const text = await lines();
    has(text, 'Closes: not read (the token lacks issues: read)', 'Review: APPROVED', 'rounded per line');
    lacks(text, 'off by one cent', 'missing:');
  });

  it('says which commits GitHub does not have, and that a clone without an origin has no pull requests', async () => {
    github({ commits: [] });
    has(await lines(), 'missing: pull requests of some commits not read (GitHub does not have them)', 'pull request not read');
    const dir = newRepo('local', (d) => { commitAt(d, DANA, '2026-05-01T10:00:00Z', 'One\n', { 'a.txt': 'a\n' }); });
    gitIn(dir, ['remote', 'remove', 'origin']);
    clearRepoIdentityCache();
    fake.calls.length = 0;
    has(await ok({ repo: 'local', path: 'a.txt', startLine: 1, endLine: 1 }), 'missing: pull requests not read (the clone has no GitHub origin)', 'One');
    assert.equal(fake.calls.length, 0);
  });
});

describe('limits', () => {
  it('lists the commits whose sections do not fit the answer', async () => {
    EXPLAIN_LIMITS.maxTokens = 900;
    const text = await lines();
    has(text, `truncated: yes, the sections of commits ${s12(sha.vat)} not shown (answer limit 900 tokens; ask for fewer lines)`, `## ${s12(sha.round)}`);
    lacks(text, `## ${s12(sha.vat)}`);
    assert.ok(text.length <= 900 * 4);
  });

  it('keeps a section within its limit, its blocks closed', async () => {
    github({}, {
      title: 't'.repeat(300), labels: Array.from({ length: 20 }, (_, i) => `label-${i}-${'x'.repeat(50)}`),
      closing: Array.from({ length: 8 }, (_, i) => ({ number: i + 1, title: 'y'.repeat(300), state: 'CLOSED', repo: 'acme/alpha' })),
    });
    const text = await lines({ maxCommits: 1 });
    const section = text.slice(text.indexOf('## '));
    assert.ok(section.length <= 2_800, `${section.length}`);
    assert.equal(section.split(`<untrusted id="${ID}"`).length, section.split(close).length);
  });

  it('shows 5 reviews and 5 closed issues', async () => {
    github({}, {
      body: '',
      reviews: Array.from({ length: 8 }, (_, i) => ({ author: `r${i}`, state: 'COMMENTED', submittedAt: '2026-11-29T10:00:00Z' })),
      closing: Array.from({ length: 8 }, (_, i) => ({ number: i + 1, title: `Issue ${i + 1}`, state: 'CLOSED', repo: 'acme/alpha' })),
    });
    const text = await lines({ maxCommits: 1 });
    has(text, '@r4 (MEMBER)', 'Closes: #1 closed, #2 closed, #3 closed, #4 closed, #5 closed, +3 more', open('issue-titles'), '#5: Issue 5');
    lacks(text, '@r5 ', 'Issue 6', 'pr-body');
  });
});

describe('lockdown and redaction', () => {
  const outside = { authorAssociation: 'NONE', author: 'reader42' };

  it('withholds an outside author\'s title and description, and commit bodies, in a public repo', async () => {
    github({ visibility: 'PUBLIC' }, outside);
    const text = await lines();
    const withheld = '[withheld by lockdown: written by @reader42 (NONE) in a public repo; read it at https://github.com/acme/alpha/pull/412]';
    assert.equal(text.split(withheld).length, 3, text);
    has(text, 'PR #412 merged', 'Review: APPROVED', 'Invoice total off by one cent', 'Add VAT override for EU accounts',
      `[withheld by lockdown: commit message body in a public repo; read it at https://github.com/acme/alpha/commit/${sha.vat}]`);
    lacks(text, 'Round invoice totals once', 'rounded per line', 'reverse-charge');
  });

  it('prints the placeholder of a withheld issue title outside any block: the server wrote it', async () => {
    github({ visibility: 'PUBLIC' }, { closing: [{ number: 398, title: 'Outside report', state: 'CLOSED', repo: 'acme/alpha', ...outside }] });
    const text = await lines();
    const held = '[withheld by lockdown: written by @reader42 (NONE) in a public repo; read it at https://github.com/acme/alpha/issues/398]';
    assert.ok(text.includes(`Closes: #398 closed\n${held}\n`), text);
    lacks(text, 'Outside report', 'source="issue-title"', 'source="review"');
  });

  it('keeps a member\'s pull request text in a public repo, and everything with lockdown off', async () => {
    writeFileSync(join(root, '.repo-meta.tsv'), 'alpha\tacme/alpha\t2026-12-01T00:00:00Z\tPUBLIC\n');
    const text = await lines();
    has(text, 'Round invoice totals once', 'rounded per line', 'commit message body in a public repo');
    lacks(text, 'reverse-charge');
    process.env.CODE_SEARCH_LOCKDOWN = 'off';
    github({}, outside);
    has(await lines(), 'Round invoice totals once', 'rounded per line', 'reverse-charge');
  });

  it('never prints the title of a non-public repo\'s issue about a public one', async () => {
    fake.repos.set('acme/secret', { commits: [], refs: {} });
    github({ visibility: 'PUBLIC' }, { closing: [{ number: 7, title: 'Internal ledger leak', state: 'OPEN', repo: 'acme/secret' }] });
    const text = await lines();
    has(text, 'Closes: acme/secret#7 open', '(title not shown: not a public repo)');
    lacks(text, 'ledger leak');
  });

  it('redacts the pull request\'s title, description and issue titles before any cut', async () => {
    EXPLAIN_LIMITS.excerptChars = 30;
    github({}, {
      title: `Use ${SECRETS['stripe-key']}`,
      body: `Set this: ${SECRETS['github-token']}\n${SECRETS['private-key']}\nSigned-off-by: Dana Lee <dana@acme.example>`,
      closing: [{ number: 1, title: `Rotate ${SECRETS['gcp-key']}`, state: 'CLOSED', repo: 'acme/alpha' }],
    });
    const text = await lines();
    has(text, 'Use [redacted: stripe-key]', 'Set this: [redacted: github-t', 'Rotate [redacted: gcp-key]',
      'Note: 5 values that look like secrets were redacted (stripe-key, gcp-key, private-key, github-token, aws-key).');
  });

  it('holds for every answer: one block id, every block closed, no secret, no email', () => {
    assert.ok(answers.length > 20);
    for (const text of answers) {
      lacks(text, '@acme.example', 'users.noreply', ...Object.values(SECRETS));
      assert.equal(text.split('<untrusted ').length, text.split('</untrusted ').length, text);
      for (const m of text.matchAll(/<\/?untrusted id="([^"]*)"/g)) assert.equal(m[1], ID);
    }
  });
});
