/**
 * get_diff and get_blame (tools/history-tools.ts) at tool level: synthetic
 * repos with real history, the fake GitHub for what the clone cannot serve,
 * and GitHubClient's commit and compare calls. "Now" is 2026-12-23.
 */

import { describe, it, before, after, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, rename, symlink } from 'node:fs/promises';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { GitHubClient } from '../github/client.js';
import { credentialsFromEnv } from '../github/credentials.js';
import { setGitHubClient } from '../github/shared.js';
import { historyGates } from '../history/git-read.js';
import { configureLogger } from '../observability/logger.js';
import { clearRepoIdentityCache } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import { HISTORY_TOOL_LIMITS, handleHistoryTool, registerHistoryTools } from '../tools/history-tools.js';
import { ConcurrencyGate } from '../zoekt/gate.js';
import { startFakeGitHub, type FakeGitHub } from './_github-fake.js';
import { BOT, DANA, NOW, SAM, SECRETS, commitAt, gitIn, makeHistoryRepo, markReady, type HistoryRepo, makeEmptyClone } from './fixtures/history-repo.js';
import { tmp } from './_harness.js';

type Result = { content: Array<{ text: string }>; isError?: boolean };

const ENV_KEYS = ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_HISTORY_DAYS', 'CODE_SEARCH_FRESH_CLONES', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_LOCKDOWN'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const DEFAULTS = { ...HISTORY_TOOL_LIMITS };
const POINT = historyGates.point;

let root = '';
let fake: FakeGitHub;
let repo: HistoryRepo;
/** Commits of `repo` and its copies that are not on main. */
const side: Record<string, string> = {};
const logged: string[] = [];
/** Every answer given, for the checks that hold for all of them. */
const answers: string[] = [];

const ctx = (): ServerContext => ({
  projectName: 'history', directoryPath: root, indexReady: true, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
});

async function call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Result> {
  const r = await handleHistoryTool(tool, args, ctx(), signal);
  assert.ok(r, `${tool} not served`);
  answers.push(r.content[0].text);
  return r as Result;
}
const ok = async (tool: string, args: Record<string, unknown>): Promise<string> => {
  const r = await call(tool, args);
  assert.notEqual(r.isError, true, r.content[0].text);
  return r.content[0].text;
};
const fails = async (tool: string, args: Record<string, unknown>, expected: string | RegExp): Promise<void> => {
  const r = await call(tool, args);
  assert.equal(r.isError, true, r.content[0].text);
  if (typeof expected === 'string') assert.equal(r.content[0].text, expected);
  else assert.match(r.content[0].text, expected);
};
const diff = (args: Record<string, unknown>) => ok('get_diff', { repo: 'alpha', ...args });
const blame = (repoName: string, path: string, more: Record<string, unknown> = {}) => ok('get_blame', { repo: repoName, path, ...more });
const has = (text: string, ...parts: string[]): void => { for (const p of parts) assert.ok(text.includes(p), `missing ${JSON.stringify(p)} in:\n${text}`); };
const lacks = (text: string, ...parts: string[]): void => { for (const p of parts) assert.ok(!text.includes(p), `unexpected ${JSON.stringify(p)} in:\n${text}`); };
const s12 = (sha: string): string => sha.slice(0, 12);
const restCalls = (part: string) => fake.calls.filter((c) => c.url.includes(part)).length;

/** A repo `<root>/<name>` with origin github.com/acme/<name>; `build` makes its commits. */
function newRepo(name: string, build: (dir: string) => void, ready = true): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-q', '-b', 'main']);
  build(dir);
  gitIn(dir, ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`]);
  if (ready) markReady(dir);
  fake.repos.set(`acme/${name}`, { commits: [], refs: {}, git: dir });
  return dir;
}

const numbered = (count: number, edit: Record<number, string> = {}): string =>
  Array.from({ length: count }, (_, i) => `${edit[i + 1] ?? `line ${i + 1}`}\n`).join('');

const blameSha: Record<string, string> = {};

before(async () => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  configureLogger({ structured: false, write: (line) => logged.push(line) });
  root = tmp('ht-');
  fake = await startFakeGitHub();
  fake.acceptedTokens.add('ghp_static');

  repo = makeHistoryRepo(join(root, 'alpha'));
  gitIn(repo.dir, ['remote', 'add', 'origin', 'https://github.com/acme/alpha.git']);
  // A branch that is not merged: on disk, not on the default branch.
  gitIn(repo.dir, ['checkout', '-q', '-b', 'topic']);
  side.topic = commitAt(repo.dir, SAM, '2026-12-01T10:00:00Z', `Try a topic\n\nBody of the topic. ${SECRETS['aws-key']}\n`, { 'src/topic.ts': 'export const t = 1;\n' });
  gitIn(repo.dir, ['checkout', '-q', 'main']);
  gitIn(repo.dir, ['tag', 'v1']);
  markReady(repo.dir);
  fake.repos.set('acme/alpha', { commits: [], refs: {}, git: repo.dir });
  // The same history, not migrated.
  await cp(repo.dir, join(root, 'pending'), { recursive: true });
  rmSync(join(root, 'pending', '.git', 'code-search-history.json'));
  gitIn(join(root, 'pending'), ['remote', 'set-url', 'origin', 'https://github.com/acme/pending.git']);
  fake.repos.set('acme/pending', { commits: [], refs: {}, git: join(root, 'pending') });

  newRepo('beta', (dir) => {
    blameSha.old = commitAt(dir, DANA, '2025-01-10T10:00:00Z', 'Add the list\n', { 'list.txt': numbered(10), 'img.bin': Buffer.from([0, 1, 2, 3]), 'empty.txt': '' });
    blameSha.a = commitAt(dir, DANA, '2026-02-01T10:00:00Z', 'Round totals once, at the end\n', { 'list.txt': numbered(10, { 3: 'three', 4: 'four' }) });
    blameSha.b = commitAt(dir, SAM, '2026-03-01T10:00:00Z', `Use ${SECRETS['stripe-key']} here\n`, { 'list.txt': numbered(10, { 3: 'three', 4: 'four', 6: 'six' }) });
    blameSha.indent = commitAt(dir, BOT, '2026-04-01T10:00:00Z', 'Indent line one\n', {
      'list.txt': numbered(10, { 1: '    line 1', 3: 'three', 4: 'four', 6: 'six' }),
      'img.bin': Buffer.from([0, 9, 9, 9, 9, 9]),
      'long.txt': numbered(800),
    });
    blameSha.mail = commitAt(dir, { name: 'ops@acme.example', email: 'ops@acme.example' }, '2026-05-01T10:00:00Z',
      `Pair on it\n\nWe did this together.\n\nCo-authored-by: Sam Roe <sam@acme.example>\nSigned-off-by: Dana Lee <dana@acme.example>\n`,
      { 'pair.txt': 'two\n' });
  });
  newRepo('gamma', (dir) => {
    blameSha.public = commitAt(dir, SAM, '2026-05-01T10:00:00Z', 'Public subject\n\nHidden body text.\n', { 'a.txt': 'a\n' });
  });
  writeFileSync(join(root, '.repo-meta.tsv'), ['alpha', 'beta', 'pending'].map((r) => `${r}\tacme/${r}\t2026-12-01T00:00:00Z\tPRIVATE`)
    .concat('gamma\tacme/gamma\t2026-12-01T00:00:00Z\tPUBLIC').join('\n') + '\n');
});

after(async () => {
  mock.timers.reset();
  configureLogger({ structured: false });
  setGitHubClient(null);
  await fake.close();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  Object.assign(HISTORY_TOOL_LIMITS, DEFAULTS);
  historyGates.point = POINT;
  Object.assign(process.env, { CODE_SEARCH_FILE_TOOLS: '1', CODE_SEARCH_HISTORY_DAYS: '365', CODE_SEARCH_FRESH_CLONES: '1', CODE_SEARCH_SOURCES_DIR: root });
  delete process.env.CODE_SEARCH_LOCKDOWN;
  setGitHubClient(new GitHubClient(credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' }), { apiUrl: fake.url }));
  clearRepoIdentityCache();
  fake.calls.length = 0;
  fake.intercept = undefined;
  logged.length = 0;
});

describe('registration', () => {
  it('lists get_diff and get_blame only with file tools and history on', async () => {
    assert.deepEqual(registerHistoryTools().map((t) => t.name), ['get_diff', 'get_blame']);
    for (const key of ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_HISTORY_DAYS', 'CODE_SEARCH_FRESH_CLONES']) {
      const value = process.env[key];
      delete process.env[key];
      assert.deepEqual(registerHistoryTools(), [], key);
      assert.equal(await handleHistoryTool('get_blame', { repo: 'alpha', path: 'x' }, ctx()), null, key);
      process.env[key] = value;
    }
    assert.equal(await handleHistoryTool('list_commits', { repo: 'alpha' }, ctx()), null);
  });
});

describe('get_blame', () => {
  it('groups lines into runs, lines from before the window together, subjects in one block', async () => {
    const text = await blame('beta', 'list.txt', { startLine: 2 });
    const id = /<untrusted id="([a-z0-9]{6})" source="commit-subjects">/.exec(text)![1];
    assert.equal(text, [
      '# acme/beta/list.txt · blame of lines 2-10',
      'Found 5 line runs from 2 commits in lines 2-10 (9 lines)',
      'truncated: no',
      `Commit: ${blameSha.mail} · 2026-05-01T10:00:00Z (history)`,
      '',
      'Window: since 2025-12-23 (365 days)',
      `<untrusted id="${id}" source="commit-subjects">`,
      'line  2     older than the window (unchanged since before 2025-12-23)',
      `lines 3-4   ${s12(blameSha.a)}  2026-02-01  Dana Lee  Round totals once, at the end`,
      'line  5     older than the window (unchanged since before 2025-12-23)',
      `line  6     ${s12(blameSha.b)}  2026-03-01  Sam Roe  Use [redacted: stripe-key] here`,
      'lines 7-10  older than the window (unchanged since before 2025-12-23)',
      `</untrusted id="${id}">`,
      'Next: explain_history with repo=acme/beta, path=list.txt, startLine=2, endLine=10',
      'Note: 1 values that look like secrets were redacted (stripe-key).',
    ].join('\n'));
  });

  it('gives the first commit of a repo its own line, though blame marks it as a boundary', async () => {
    const text = await blame('gamma', 'a.txt');
    has(text, `line  1  ${s12(blameSha.public)}  2026-05-01  Sam Roe  Public subject`, 'from 1 commit ');
    lacks(text, 'older than', 'Hidden body');
  });

  it('marks every line as older in a repo with no commit in the window', async () => {
    newRepo('quiet', (dir) => { commitAt(dir, DANA, '2024-01-01T10:00:00Z', 'One\n', { 'f': 'a\nb\n' }); commitAt(dir, SAM, '2024-02-01T10:00:00Z', 'Two\n', { 'f': 'a\nc\n' }); });
    has(await blame('quiet', 'f'), 'from 0 commits', 'lines 1-2  older than the window');
  });

  it('starts at ref, and ignoreWhitespace looks past an indent', async () => {
    has(await blame('beta', 'list.txt', { ref: blameSha.a.slice(0, 8), endLine: 6 }), `Commit: ${blameSha.a}`, 'from 1 commit ');
    has(await blame('beta', 'list.txt', { endLine: 1 }), `${s12(blameSha.indent)}  2026-04-01  dependabot[bot]  Indent line one`);
    has(await blame('beta', 'list.txt', { endLine: 1, ignoreWhitespace: true }), 'line  1  older than the window');
  });

  it('covers 500 lines by default and says how to get the rest', async () => {
    const text = await blame('beta', 'long.txt');
    has(text, 'blame of lines 1-500', 'truncated: yes, lines 501-800 not shown (500 lines per call; pass startLine=501)');
    has(await blame('beta', 'long.txt', { startLine: 501 }), 'blame of lines 501-800', 'truncated: no');
  });

  it('refuses in words', async () => {
    const at = (path: string, more: Record<string, unknown> = {}) => ({ repo: 'beta', path, ...more });
    const short = s12(blameSha.mail);
    await fails('get_blame', at('img.bin'), 'get_blame: img.bin is a binary file.');
    await fails('get_blame', at('empty.txt'), 'get_blame: empty.txt is an empty file.');
    await fails('get_blame', at('nope.txt'), `get_blame: nope.txt not found at ${short}.`);
    await fails('get_blame', at('list.txt', { startLine: 4, endLine: 90 }), 'get_blame: lines 4-90 end past the end of list.txt, which has 10 lines.');
    await fails('get_blame', at('list.txt', { startLine: 40 }), 'get_blame: lines 40-40 end past the end of list.txt, which has 10 lines.');
    await fails('get_blame', at('list.txt', { startLine: 5, endLine: 4 }), 'get_blame: endLine 4 is before startLine 5.');
    await fails('get_blame', at('long.txt', { endLine: 501 }), 'get_blame: lines 1-501 are 501 lines; at most 500 per call.');
    await fails('get_blame', at('../x'), 'get_blame: "../x" leaves the repo root.');
    await fails('get_blame', at('.git/config'), 'get_blame: ".git/config" is inside .git, which is never served.');
    await fails('get_blame', at('list.txt', { ref: 'main' }), 'get_blame: ref "main" is not on the local default branch of acme/beta. Use get_line_history with ref=main.');
    await fails('get_blame', { repo: 'alpha', path: 'src/topic.ts', ref: side.topic }, `get_blame: ref "${side.topic}" is not on the local default branch of acme/alpha. Use get_line_history with ref=${side.topic}.`);
    await fails('get_blame', { repo: 'pending', path: 'src/billing/invoice.ts' }, 'get_blame: local history of acme/pending is not migrated yet. Use get_line_history.');
    await fails('get_blame', { repo: 'beta' }, 'get_blame: Missing required argument "path".');
  });

  it('says when the server is busy, timed out or cancelled', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    historyGates.point = new ConcurrencyGate(1, 0);
    let running = historyGates.point.run(() => held);
    await fails('get_blame', { repo: 'beta', path: 'list.txt' }, 'get_blame: the server is busy with history queries. Retry in a few seconds.');
    release();
    await running;

    const again = new Promise<void>((r) => { release = r; });
    historyGates.point = new ConcurrencyGate(1, 4);
    running = historyGates.point.run(() => again);
    HISTORY_TOOL_LIMITS.readTimeoutMs = 30;
    await fails('get_blame', { repo: 'beta', path: 'list.txt' }, /^get_blame: reading the local history timed out after 0 s\. Retry, or ask for less \(fewer lines\)\.$/);
    HISTORY_TOOL_LIMITS.readTimeoutMs = DEFAULTS.readTimeoutMs;
    const ctl = new AbortController();
    const waiting = call('get_blame', { repo: 'beta', path: 'list.txt' }, ctl.signal);
    ctl.abort();
    assert.equal((await waiting).content[0].text, 'get_blame: cancelled by the client.');
    release();
    await running;
  });

  it('keeps a long answer within the cap and closes the block it cuts', async () => {
    newRepo('wide', (dir) => {
      let stream = '';
      let content = numbered(300);
      for (let i = 0; i <= 300; i++) {
        if (i > 0) content = content.replace(`line ${i}\n`, `changed ${i}\n`);
        const message = `${'s'.repeat(195)} ${i}\n`;
        stream += `commit refs/heads/main\nmark :${i + 1}\ncommitter A <a@acme.example> ${1_770_000_000 + i} +0000\ndata ${message.length}\n${message}${i > 0 ? `from :${i}\n` : ''}M 100644 inline f.txt\ndata ${content.length}\n${content}\n`;
      }
      gitIn(dir, ['fast-import', '--quiet'], DANA, '2026-01-01T00:00:00Z', stream);
    });
    const text = await blame('wide', 'f.txt');
    assert.ok(text.length <= 40_000, `${text.length}`);
    const id = /<untrusted id="([a-z0-9]{6})"/.exec(text)![1];
    assert.ok(text.endsWith(`</untrusted id="${id}">\ntruncated: yes, answer cut at 10,000 tokens (ask for fewer lines)`), text.slice(-300));
    has(text.split('\n\n')[0], 'truncated: yes, answer cut');
  });
});

describe('get_diff, one commit', () => {
  it('shows a rename with its header lines', async () => {
    const text = await diff({ commit: repo.sha.rename });
    const id = /<untrusted id="([a-z0-9]{6})" source="commit-message">/.exec(text)![1];
    assert.equal(text, [
      `# acme/alpha · commit ${s12(repo.sha.rename)}`,
      `Found 1 changed file (+0 -0) in commit ${s12(repo.sha.rename)}`,
      'truncated: no',
      `Commit: ${repo.sha.rename} · 2026-01-20T10:00:00Z (history)`,
      '',
      `Author: Dana Lee · authored 2026-01-20T10:00:00Z · parent ${s12(repo.sha.sam)}`,
      `Pull requests: get_commit_pull_requests with repo=acme/alpha, commits=["${s12(repo.sha.rename)}"]`,
      `<untrusted id="${id}" source="commit-message">`,
      'Move money helpers into billing',
      `</untrusted id="${id}">`,
      '| status | file | + | - |',
      '|---|---|---|---|',
      '| R100 | src/core/money.ts → src/billing/money.ts | 0 | 0 |',
      '',
      '```diff',
      'diff --git a/src/core/money.ts b/src/billing/money.ts',
      'similarity index 100%',
      'rename from src/core/money.ts',
      'rename to src/billing/money.ts',
      '```',
    ].join('\n'));
    assert.equal(fake.calls.length, 0, 'served from the clone');
  });

  it('diffs a merge against its first parent', async () => {
    const text = await diff({ commit: repo.sha.merge.slice(0, 9) });
    has(text, `merge of 2 parents; diff against the first parent (${s12(repo.sha.body)})`, '| A | docs/states.md | 1 | 0 |', '+open, repaid');
    lacks(text, 'services/loans/vat.ts');
  });

  it('shows the first commit, a binary file in bytes, and the noreply login', async () => {
    has(await diff({ commit: repo.sha.first }), 'no parent', 'binary file: 0 → 4 bytes', '| A | assets/logo.bin | - | - |');
    has(await ok('get_diff', { repo: 'beta', commit: blameSha.indent }), 'binary file: 4 → 6 bytes', 'Author: dependabot[bot] ·');
    has(await diff({ commit: repo.sha.kim }), 'Author: Kim Oh (@kimoh) ·');
  });

  it('shows a text file over 4 MB in bytes, not as a patch', async () => {
    const big = 'a line of plain text\n'.repeat(250_000); // 5,250,000 bytes
    let sha = '';
    newRepo('large', (dir) => { sha = commitAt(dir, DANA, '2026-06-01T10:00:00Z', 'Add a large text file\n', { 'big.txt': big }); });
    const text = await ok('get_diff', { repo: 'large', commit: sha });
    has(text, 'binary file: 0 → 5,250,000 bytes', '| A | big.txt | - | - |');
    lacks(text, '+a line of plain text');
  });

  it('redacts secrets in the message and the diff, and counts them', async () => {
    const text = await diff({ commit: repo.sha.secrets });
    for (const value of Object.values(SECRETS)) for (const line of value.split('\n')) lacks(text, line.includes('PRIVATE') ? 'MIIEowIBAAKCAQEAfake' : line);
    has(text, 'Remove later: [redacted: github-token]', '+[redacted: private-key]', '+[redacted: aws-key]');
    assert.match(text, /\nNote: \d+ values that look like secrets were redacted \([a-z, -]+\)\.$/);
  });

  it('cuts at maxFiles, at the lines per file, at the output limit and at the answer cap', async () => {
    has(await diff({ commit: repo.sha.first, maxFiles: 2 }), 'truncated: yes, 5 more files not shown (maxFiles 2; raise it, up to 300, or pass paths)', 'Found 7 changed files');

    HISTORY_TOOL_LIMITS.linesPerFile = 3;
    has(await diff({ commit: repo.sha.sam }), 'more lines of this file', 'lines per file; read_file shows the files)');
    HISTORY_TOOL_LIMITS.linesPerFile = DEFAULTS.linesPerFile;

    // The second file's patch is past the cap; the first one's is whole.
    HISTORY_TOOL_LIMITS.patchCap = 260;
    const cut = await diff({ commit: repo.sha.built });
    has(cut, '| M | vendor/x.go (diff not shown: output limit) |', '+var a=2;', 'output limit');
    lacks(cut, '+package x // v2');
    HISTORY_TOOL_LIMITS.patchCap = DEFAULTS.patchCap;

    let huge = '';
    newRepo('huge', (dir) => {
      const block = (tag: string) => Array.from({ length: 150 }, (_, i) => `${tag}${i} ${'x'.repeat(150)}`).join('\n');
      huge = commitAt(dir, DANA, '2026-02-01T10:00:00Z', `Big\n\n${'word '.repeat(2_000)}\n`, { 'a.txt': block('a'), 'b.txt': block('b'), 'c.txt': 'small ``` fence\n' });
    });
    // The repo is not in the sync file: without this, lockdown would withhold the long body.
    process.env.CODE_SEARCH_LOCKDOWN = 'off';
    const text = await ok('get_diff', { repo: 'huge', commit: huge });
    assert.ok(text.length <= 40_000, `${text.length}`);
    has(text, '| A | b.txt (diff not shown: answer size limit) |', 'the diffs of 1 file', 'more characters)', '````diff', '+small ``` fence');
    lacks(text, 'answer cut at');
    has(await ok('get_diff', { repo: 'huge', commit: huge, diff: false }), 'Big', '| A | b.txt | 150 | 0 |');
  });

  it('keeps to paths, leaves the diff out on request, and concise is under 40% of detailed', async () => {
    const paths = await diff({ commit: repo.sha.first, paths: ['src', 'vendor/x.go'] });
    has(paths, 'Found 3 changed files', 'vendor/x.go');
    lacks(paths, 'package-lock.json');

    const none = await diff({ commit: repo.sha.built, diff: false });
    has(none, '| M | vendor/x.go | 1 | 1 |', 'Pull requests:');
    lacks(none, '```');

    const detailed = await diff({ commit: repo.sha.first });
    const concise = await diff({ commit: repo.sha.first, response_format: 'concise' });
    has(concise, '| A | vendor/x.go | 1 | 0 |', 'Add billing and loans');
    lacks(concise, '```', 'Pull requests:');
    assert.ok(concise.length <= 0.4 * detailed.length, `${concise.length} of ${detailed.length}`);
  });

  it('keeps an empty diff and a message that looks like records apart', async () => {
    const text = await diff({ commit: repo.sha.body });
    has(text, 'Found 1 changed file', 'look-alike record:', 'Mallory', `Commit: ${repo.sha.body}`);
  });

  it('withholds the body in a public or unknown repo, keeping the subject', async () => {
    const url = `https://github.com/acme/gamma/commit/${blameSha.public}`;
    const text = await ok('get_diff', { repo: 'gamma', commit: blameSha.public });
    has(text, 'Public subject', `[withheld by lockdown: commit message body in a public repo; read it at ${url}]`);
    lacks(text, 'Hidden body text');
    lacks(await ok('get_diff', { repo: 'gamma', commit: blameSha.public, response_format: 'concise' }), 'Hidden body', 'withheld');
    process.env.CODE_SEARCH_LOCKDOWN = 'off';
    has(await ok('get_diff', { repo: 'gamma', commit: blameSha.public }), 'Hidden body text');
    delete process.env.CODE_SEARCH_LOCKDOWN;
    // No sync file entry: unknown, so withheld.
    let sha = '';
    newRepo('unlisted', (dir) => { sha = commitAt(dir, SAM, '2026-05-01T10:00:00Z', 'S\n\nHidden body text.\n', { 'a.txt': 'a\n' }); });
    lacks(await ok('get_diff', { repo: 'unlisted', commit: sha }), 'Hidden body text');
  });

  it('prints no author email, from the author line or a trailer', async () => {
    const text = await ok('get_diff', { repo: 'beta', commit: blameSha.mail });
    has(text, 'Author: ops ·', 'Co-authored-by: Sam Roe', 'Signed-off-by: Dana Lee');
    lacks(text, '@acme.example');
    has(await blame('beta', 'pair.txt'), `${s12(blameSha.mail)}  2026-05-01  ops  Pair on it`);
  });

  it('reads a branch or tag name through GitHub, locally when the commit is on the default branch', async () => {
    const text = await diff({ commit: 'v1' });
    has(text, `Commit: ${repo.sha.built} · 2026-11-30T10:00:00Z (history)`);
    lacks(text, 'Source: GitHub');
    assert.equal(restCalls('/commits/v1'), 1);
  });

  it('serves a commit that is not on the default branch from GitHub, never from disk', async () => {
    const text = await diff({ commit: side.topic });
    has(text, `# acme/alpha · commit ${s12(side.topic)}`, `Commit: ${side.topic} · 2026-12-01T10:00:00Z (GitHub)`,
      'Source: GitHub (not on the default branch, or a tag or branch name)', '| A | src/topic.ts | 1 | 0 |',
      'diff --git a/src/topic.ts b/src/topic.ts', '+export const t = 1;', 'Body of the topic. [redacted: aws-key]');
    lacks(text, SECRETS['aws-key'], '@acme.example', 'missing:');
    assert.equal(fake.calls.filter((c) => c.url === `/repos/acme/alpha/commits/${side.topic}` && c.headers.accept === 'application/vnd.github+json').length, 1);
  });

  it('answers a repo that is not migrated from GitHub and says so, running no git on the clone', async () => {
    // Every local git read goes through the gate.
    let reads = 0;
    const gate = new ConcurrencyGate(2, 16);
    const run = gate.run.bind(gate);
    gate.run = (fn, signal) => { reads++; return run(fn, signal); };
    historyGates.point = gate;
    await ok('get_diff', { repo: 'pending', base: repo.sha.kim });
    await fails('get_blame', { repo: 'pending', path: 'src/billing/invoice.ts' }, /not migrated/);
    const text = await ok('get_diff', { repo: 'pending', commit: repo.sha.rename });
    assert.equal(reads, 0);
    has(text, 'missing: local history of acme/pending not migrated yet (answered from GitHub)', '(GitHub)',
      '| R | src/core/money.ts → src/billing/money.ts | 0 | 0 |', 'renamed without changes');
    lacks(text, 'Source: GitHub');
  });

  it('says so when GitHub leaves a patch out or lists only the first 300 files', async () => {
    fake.dropPatch = () => true;
    has(await ok('get_diff', { repo: 'pending', commit: repo.sha.sam }), 'diff not provided by GitHub (file too large)');
    fake.dropPatch = undefined;
    fake.filesPerPage = 1;
    has(await ok('get_diff', { repo: 'pending', commit: repo.sha.built }), 'changed files past the first 300 not shown (GitHub limit 300; open the commit on GitHub)');
    fake.filesPerPage = 300;
  });
});

describe('an empty clone', () => {
  before(() => {
    makeEmptyClone(root, 'blank');
    // GitHub already has commits that the clone has not fetched.
    fake.repos.set('acme/blank', { commits: [], refs: {}, git: repo.dir });
  });

  it('get_blame refuses it as an empty repository', async () => {
    await fails('get_blame', { repo: 'blank', path: 'src/billing/invoice.ts' }, 'get_blame: acme/blank is an empty repository (no commits).');
    await fails('get_blame', { repo: 'blank', path: 'src/billing/invoice.ts', ref: 'main' }, 'get_blame: acme/blank is an empty repository (no commits).');
  });

  it('get_diff answered from GitHub says the clone is empty, not unmigrated', async () => {
    const text = await ok('get_diff', { repo: 'blank', commit: repo.sha.rename });
    has(text, 'missing: the clone of acme/blank has no commits yet (answered from GitHub)');
    lacks(text, 'not migrated');
  });
});

describe('get_diff, base and head', () => {
  it('shows head since the merge base from the clone, head defaulting to the indexed commit', async () => {
    const text = await diff({ base: repo.sha.kim });
    has(text, `# acme/alpha · ${s12(repo.sha.kim)}...${s12(repo.sha.built)}`,
      `between ${s12(repo.sha.kim)} and ${s12(repo.sha.built)}`,
      `Commit: ${repo.sha.built} · 2026-11-30T10:00:00Z (history)`,
      `Range: base ${s12(repo.sha.kim)} · head ${s12(repo.sha.built)} · merge base ${s12(repo.sha.kim)} · 6 commits`,
      '| A | docs/states.md | 1 | 0 |', 'services/loans/vat.ts');
    assert.equal(fake.calls.length, 0);
    const paths = await diff({ base: repo.sha.kim, head: repo.sha.body, paths: ['services'] });
    // The commit count is the range's, whatever the paths.
    has(paths, 'Found 1 changed file', 'services/loans/vat.ts', '· 2 commits');
  });

  it('compares on GitHub when an end is not on the default branch', async () => {
    const text = await diff({ base: 'v1', head: 'topic' });
    has(text, `Range: base ${s12(repo.sha.built)} ("v1") · head ${s12(side.topic)} ("topic") · merge base ${s12(repo.sha.built)} · 1 commit`,
      `Commit: ${side.topic} · 2026-12-01T10:00:00Z (GitHub)`, 'Source: GitHub', '+export const t = 1;');
    assert.equal(restCalls(`/compare/${repo.sha.built}...${side.topic}`), 1);
  });

  it('notes GitHub\'s 300-file limit', async () => {
    fake.intercept = (c) => (c.url.includes('/compare/') ? {
      status: 200,
      body: {
        status: 'ahead', ahead_by: 900, behind_by: 0, merge_base_commit: { sha: repo.sha.kim }, commits: [],
        files: Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts`, status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+x' })),
      },
    } : undefined);
    const text = await ok('get_diff', { repo: 'pending', base: repo.sha.kim, head: repo.sha.built });
    has(text, 'GitHub\'s compare lists at most 300 changed files; the rest are not shown.', 'Found 300 changed files', '200 more files', 'GitHub limit 300', 'missing: local history of acme/pending');
    assert.ok(text.length <= 40_000);
  });

  it('falls back to GitHub for unrelated histories, and says there is no common ancestor', async () => {
    gitIn(repo.dir, ['checkout', '-q', '--orphan', 'other']);
    const orphan = commitAt(repo.dir, DANA, '2026-12-02T10:00:00Z', 'Unrelated\n');
    gitIn(repo.dir, ['checkout', '-q', 'main']);
    await fails('get_diff', { repo: 'alpha', base: orphan, head: repo.sha.built }, /^get_diff: GitHub: [0-9a-f]{40} and [0-9a-f]{40} have no common ancestor\.$/);
  });

  it('refuses a mix of the two modes and bad inputs', async () => {
    const at = (more: Record<string, unknown>) => ({ repo: 'alpha', ...more });
    await fails('get_diff', at({ commit: 'abcdef1', base: 'main' }), 'get_diff: pass commit, or base (and optionally head), not both.');
    await fails('get_diff', at({ commit: 'abcdef1', head: 'main' }), 'get_diff: pass commit, or base (and optionally head), not both.');
    await fails('get_diff', at({}), 'get_diff: pass commit, or base.');
    await fails('get_diff', at({ head: 'main' }), 'get_diff: head needs base.');
    await fails('get_diff', at({ commit: '--output=x' }), 'get_diff: "--output=x" is not a valid branch, tag or commit name.');
    await fails('get_diff', at({ commit: 'v1', paths: ['/etc'] }), /is an absolute path/);
    await fails('get_diff', at({ commit: 'v1', paths: Array(21).fill('a') }), 'get_diff: "paths" has 21 entries; at most 20.');
    await fails('get_diff', at({ commit: 'v1', maxFiles: 301 }), 'get_diff: "maxFiles" must be at most 300.');
  });

  it('names an unknown and an ambiguous commit', async () => {
    await fails('get_diff', { repo: 'alpha', commit: 'no-such-branch' }, 'get_diff: unknown commit or ref "no-such-branch" in acme/alpha. list_commits shows recent commits.');
    await fails('get_diff', { repo: 'alpha', base: '0123456789' }, 'get_diff: unknown commit or ref "0123456789" in acme/alpha. list_commits shows recent commits.');
    newRepo('twins', (dir) => {
      // Fixed content, so fixed SHAs: two of these commits start with 323c563.
      let stream = '';
      for (let i = 1; i <= 27_000; i++) {
        const message = `c${i}\n`;
        stream += `commit refs/heads/main\nmark :${i}\ncommitter A <a@acme.example> ${1_700_000_000 + i} +0000\ndata ${message.length}\n${message}${i > 1 ? `from :${i - 1}\n` : ''}\n`;
      }
      gitIn(dir, ['fast-import', '--quiet'], DANA, '2026-01-01T00:00:00Z', stream);
    });
    await fails('get_diff', { repo: 'twins', commit: '323c563' }, 'get_diff: "323c563" is ambiguous in acme/twins. Give more characters.');
    await fails('get_blame', { repo: 'twins', path: 'a', ref: '323c563' }, 'get_blame: "323c563" is ambiguous in acme/twins. Give more characters.');
  });
});

describe('GitHubClient commit and compare', () => {
  const client = () => new GitHubClient(credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' }), { apiUrl: fake.url });

  it('reads a commit with its files', async () => {
    const c = await client().getCommit('acme', 'alpha', repo.sha.sam);
    assert.deepEqual([c.sha, c.parents, c.authorName, c.authorDate, c.date, c.message, c.moreFiles],
      [repo.sha.sam, [repo.sha.first], SAM.name, '2025-03-05T10:00:00Z', '2025-03-05T10:00:00Z', 'Change the second constant', false]);
    assert.deepEqual(c.files.map((f) => [f.filename, f.status, f.additions, f.deletions]), [['src/billing/invoice.ts', 'modified', 1, 1]]);
    await assert.rejects(client().getCommit('acme', 'alpha', 'f'.repeat(40)), { code: 'unknown_ref' });
  });

  it('summarizes and compares two commits', async () => {
    const summary = { status: 'ahead', aheadBy: 1, behindBy: 0, mergeBase: repo.sha.built };
    assert.deepEqual(await client().compareSummary('acme', 'alpha', repo.sha.built, side.topic), summary);
    const full = await client().compare('acme', 'alpha', repo.sha.built, side.topic);
    assert.deepEqual({ ...full, files: full.files.map((f) => f.filename) }, { ...summary, files: ['src/topic.ts'], moreFiles: false, headDate: '2026-12-01T10:00:00Z' });
    await assert.rejects(client().compare('acme', 'alpha', repo.sha.built, 'nope'), { code: 'not_found' });
  });
});

describe('untrusted text, emails and the log', () => {
  it('gives every answer one id, with every block closed, and no author email', () => {
    assert.ok(answers.length > 40);
    for (const text of answers) {
      const opens = [...text.matchAll(/<untrusted id="([a-z0-9]{6})"/g)].map((m) => m[1]);
      const closes = [...text.matchAll(/<\/untrusted id="([a-z0-9]{6})">/g)].map((m) => m[1]);
      assert.ok(new Set(opens).size <= 1, text);
      assert.deepEqual(closes, opens, text);
      // One fixture message quotes an address in its body; that is the message's text, not an author field.
      assert.ok(!/\b(dana|sam|ops|a)@acme\.example|users\.noreply/.test(text), text);
    }
  });

  it('writes one line per call', async () => {
    await diff({ commit: repo.sha.sam });
    await blame('beta', 'list.txt');
    await fails('get_diff', { repo: 'alpha' }, 'get_diff: pass commit, or base.');
    const lines = logged.filter((l) => l.startsWith('[history] '));
    assert.equal(lines.length, 3, logged.join('\n'));
    assert.match(lines[0], new RegExp(`^\\[history\\] tool=get_diff in=- repos=alpha query=${repo.sha.sam} pattern=- results=1 ms=\\d+ outcome=ok$`));
    assert.match(lines[1], /^\[history\] tool=get_blame in=- repos=beta query=list\.txt:1-10 pattern=- results=\d+ ms=\d+ outcome=ok$/);
    assert.match(lines[2], /^\[history\] tool=get_diff in=- repos=alpha query=- pattern=- results=0 ms=\d+ outcome=error$/);
  });
});

describe('link switches', () => {
  it('answers 50 parallel get_blame calls during 10 switches of the clone without an error', async () => {
    const versions = join(root, '.versions', 'swap');
    await mkdir(versions, { recursive: true });
    const first = join(versions, '1-aaaaaaaaaaaa');
    execFileSync('git', ['init', '-q', '-b', 'main', first]);
    commitAt(first, DANA, '2026-02-01T10:00:00Z', 'Start\n', { 'f.txt': numbered(50) });
    markReady(first);
    await symlink('.versions/swap/1-aaaaaaaaaaaa', join(root, 'swap'));
    // One process stands in for the server's workers: room for 50 calls in the queue.
    historyGates.point = new ConcurrencyGate(2, 200);

    const calls = () => Array.from({ length: 5 }, () => call('get_blame', { repo: 'swap', path: 'f.txt' }));
    const running: Array<Promise<Result>> = [];
    let previous = first;
    for (let v = 2; v <= 11; v++) {
      running.push(...calls());
      const next = join(versions, `${v}-aaaaaaaaaaaa`);
      await cp(previous, next, { recursive: true });
      commitAt(next, SAM, `2026-03-${10 + v}T10:00:00Z`, `Version ${v}\n`, { 'f.txt': numbered(50, { [v]: `v${v}` }) });
      markReady(next);
      await symlink(`.versions/swap/${v}-aaaaaaaaaaaa`, join(root, `.swap.lnk-${v}`));
      await rename(join(root, `.swap.lnk-${v}`), join(root, 'swap'));
      previous = next;
    }
    const results = await Promise.all(running);
    assert.equal(results.length, 50);
    assert.deepEqual(results.filter((r) => r.isError).map((r) => r.content[0].text), []);
  });
});
