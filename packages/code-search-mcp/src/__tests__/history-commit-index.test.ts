/**
 * The commit index (history/commit-index.ts and its writer) and
 * search_history in:"messages", against real git on synthetic repos. "Now" is
 * the fixture's NOW.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { openSqliteDatabase, type SqliteDb } from '@esankhan3/anvil-knowledge-core';
import {
  COMMIT_SEARCH_LIMITS, cloneFolders, commitIndexPath, commitIndexStatus, maskEmails, searchCommitIndex, type CommitQuery,
} from '../history/commit-index.js';
import { COMMIT_INDEX_LIMITS, openCommitWriter, storedMessage, syncCommitIndex } from '../history/commit-index-child.js';
import { configureLogger } from '../observability/logger.js';
import { SEARCH_HISTORY_LIMITS, handleSearchHistoryTool, registerSearchHistoryTools } from '../tools/search-history.js';
import { setUntrustedIdForTests } from '../tools/untrusted.js';
import type { ServerContext } from '../server.js';
import { BOT, DANA, KIM, NOW, SAM, SECRETS, commitAt, gitIn, makeEmptyClone, makeHistoryRepo, markReady, type HistoryRepo } from './fixtures/history-repo.js';
import { tmp } from './_harness.js';

const ENV_KEYS = ['CODE_SEARCH_HISTORY_DAYS', 'CODE_SEARCH_FRESH_CLONES', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_DATA_DIR', 'CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_LOCKDOWN'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const LIMITS = { ...COMMIT_INDEX_LIMITS };
const logged: string[] = [];

let base: string;
let root: string;
let alpha: HistoryRepo;
let db: SqliteDb;

const ctx = {} as ServerContext;
const sync = () => syncCommitIndex(db, { root, now: NOW });
const rows = (sql: string, ...params: unknown[]) => db.prepare(sql).all(...params);
const count = (repo: string): number => Number(db.prepare('SELECT count(*) AS n FROM commits WHERE repo = ?').get(repo).n);
const ftsHits = (match: string): number => Number(db.prepare('SELECT count(*) AS n FROM commits_fts WHERE commits_fts MATCH ?').get(match).n);
const headOf = (repo: string): string => db.prepare('SELECT head FROM repo_heads WHERE repo = ?').get(repo)?.head;

/** A small clone on main, ready, with one commit per message. */
function repo(name: string, ...messages: string[]): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-q', '-b', 'main']);
  messages.forEach((m, i) => commitAt(dir, DANA, `2026-0${(i % 8) + 1}-10T10:00:00Z`, `${m}\n`));
  markReady(dir);
  return dir;
}

async function call(args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const r = await handleSearchHistoryTool('search_history', args, ctx, undefined, NOW.getTime());
  return { text: r!.content.map((c) => c.text).join('\n'), isError: r!.isError === true };
}

const search = (q: Partial<CommitQuery> & { match: string }) => searchCommitIndex({
  since: 0, until: NOW.getTime() / 1000, includeBots: true, includeMerges: true, sort: 'newest', limit: 50, offset: 0, ...q,
});

before(async () => {
  base = tmp('ci-');
  root = join(base, 'sources');
  process.env.CODE_SEARCH_HISTORY_DAYS = '365';
  process.env.CODE_SEARCH_FRESH_CLONES = '1';
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  process.env.CODE_SEARCH_SOURCES_DIR = root;
  process.env.CODE_SEARCH_DATA_DIR = join(base, 'data');
  delete process.env.CODE_SEARCH_LOCKDOWN;
  configureLogger({ structured: false, write: (line) => logged.push(line) });
  setUntrustedIdForTests('abc123');

  alpha = makeHistoryRepo(join(root, 'alpha'));
  markReady(alpha.dir);
  repo('beta', 'Retry with a rate limit reset\n\nWaits for the rate limit header before retrying.');
  repo('gamma', 'Lower retry ceiling under rate limit\n\nThe zebra body of a public repo about the rate limit.');
  writeFileSync(join(root, '.repo-meta.tsv'), [
    'alpha\tacme/alpha\t2026-12-01T00:00:00Z\tPRIVATE',
    'beta\tacme/beta\t2026-12-01T00:00:00Z\tINTERNAL',
    'gamma\tacme/gamma\t2026-12-01T00:00:00Z\tPUBLIC',
  ].join('\n'));
  db = (await openCommitWriter())!;
  await sync();
});

after(() => {
  db.close();
  setUntrustedIdForTests(null);
  Object.assign(COMMIT_INDEX_LIMITS, LIMITS);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(base, { recursive: true, force: true });
});

describe('writer', () => {
  it('indexes the window of each ready clone, in a 0600 file', async () => {
    assert.equal(statSync(commitIndexPath()).mode & 0o777, 0o600);
    assert.equal(count('alpha'), 7); // three commits of the fixture are older than the window
    assert.equal(headOf('alpha'), alpha.sha.built);
    const status = await commitIndexStatus();
    assert.deepEqual([status!.repos, status!.commits, status!.lastSyncAt, status!.lastError], [3, 9, '2026-12-23T12:00:00Z', null]);
  });

  it('keeps a body with separator characters and look-alike records as one commit', () => {
    const found = rows("SELECT sha, subject, body FROM commits WHERE subject = 'Add VAT override'");
    assert.equal(found.length, 1);
    assert.equal(found[0].sha, alpha.sha.body);
    assert.match(found[0].body, /Mallory/);
    assert.equal(rows("SELECT 1 FROM commits WHERE author_name = 'Mallory'").length, 0);
  });

  it('stores redacted messages, without addresses, marked bots and merges', () => {
    const all = JSON.stringify(rows('SELECT subject, body FROM commits'));
    assert.ok(!all.includes(SECRETS['github-token']));
    assert.match(all, /\[redacted: github-token\]/);
    assert.equal(rows('SELECT is_bot, parents FROM commits WHERE sha = ?', alpha.sha.bot)[0].is_bot, 1);
    assert.equal(rows('SELECT is_bot, parents FROM commits WHERE sha = ?', alpha.sha.merge)[0].parents, 2);
    assert.equal(rows('SELECT is_bot FROM commits WHERE sha = ?', alpha.sha.kim)[0].is_bot, 0);
  });

  it('cuts a message at 8 KiB, after redacting it', () => {
    const { subject, body } = storedMessage(`Subject line\ncontinued\n\n${'é'.repeat(5000)}`);
    assert.equal(subject, 'Subject line continued');
    assert.ok(Buffer.byteLength(subject) + Buffer.byteLength(body) <= COMMIT_INDEX_LIMITS.messageBytes);
    assert.ok(!body.includes('\ufffd'));
    const secret = storedMessage(`x\n\n${'a'.repeat(8170)} ${SECRETS['github-token']}`);
    assert.ok(!secret.body.includes('ghp_'));
    assert.equal(storedMessage('t\n\nSigned-off-by: Dana <dana@acme.example> pkg@4.17.21').body, 'Signed-off-by: Dana <<…>> pkg@4.17.21');
  });

  it('masks addresses in linear time, hostile messages included', () => {
    assert.equal(maskEmails('by dana.lee@acme.example.com and 1+dlee@users.noreply.github.com, pkg@1.2.3'), 'by <…> and <…>, pkg@1.2.3');
    for (const [what, fn] of [
      ['storedMessage of a@a. x 100,000', () => storedMessage('a@a.'.repeat(100_000))],
      ['maskEmails of @ x 1,000,000', () => maskEmails('@'.repeat(1_000_000))],
      ['maskEmails of x@ x 500,000', () => maskEmails('x@'.repeat(500_000))],
    ] as const) {
      const t0 = performance.now();
      fn();
      const ms = performance.now() - t0;
      assert.ok(ms < 100, `${what} took ${ms.toFixed(0)} ms`);
    }
  });

  it('answers snippet(-1) and survives an FTS rebuild', () => {
    const snip = db.prepare("SELECT snippet(commits_fts, -1, '[', ']', '…', 12) AS s FROM commits_fts WHERE commits_fts MATCH ?").get('"VAT"');
    assert.match(snip.s, /\[VAT\]/);
    db.exec("INSERT INTO commits_fts(commits_fts) VALUES('rebuild')");
    db.exec("INSERT INTO commits_fts(commits_fts) VALUES('integrity-check')");
    assert.equal(ftsHits('"VAT"'), 1);
  });

  it('adds only the new commits on a fast-forward, re-reads the repo after a force push, and drops a gone repo', async () => {
    const dir = repo('delta', 'First delta quokka', 'Second delta');
    await sync();
    const ids = rows("SELECT id FROM commits WHERE repo = 'delta' ORDER BY id").map((r) => r.id);
    commitAt(dir, SAM, '2026-09-01T10:00:00Z', 'Third delta\n');
    markReady(dir);
    await sync();
    assert.equal(count('delta'), 3);
    assert.deepEqual(rows("SELECT id FROM commits WHERE repo = 'delta' ORDER BY id").slice(0, 2).map((r) => r.id), ids);

    gitIn(dir, ['reset', '-q', '--hard', 'HEAD~2']);
    commitAt(dir, SAM, '2026-09-02T10:00:00Z', 'Rewritten delta\n');
    markReady(dir);
    await sync();
    assert.deepEqual(rows("SELECT subject FROM commits WHERE repo = 'delta' ORDER BY committed_at").map((r) => r.subject), ['First delta quokka', 'Rewritten delta']);
    assert.equal(ftsHits('"Third delta"'), 0);
    assert.equal(ftsHits('"quokka"'), 1);

    rmSync(dir, { recursive: true, force: true });
    await sync();
    assert.equal(count('delta'), 0);
    assert.equal(headOf('delta'), undefined);
    assert.equal(ftsHits('"quokka"'), 0);
  });

  it('prunes commits older than the window once a day', async () => {
    const later = new Date('2027-02-01T12:00:00Z'); // the window then starts 2026-02-01
    await syncCommitIndex(db, { root, now: later });
    assert.equal(rows('SELECT 1 FROM commits WHERE sha = ?', alpha.sha.rename).length, 0);
    assert.equal(ftsHits('"Move money helpers"'), 0);
    assert.equal(count('alpha'), 6);
    db.prepare("UPDATE repo_heads SET head = ''").run();
    db.prepare("DELETE FROM meta WHERE k = 'prunedDay'").run();
    await sync();
    assert.equal(count('alpha'), 7);
  });

  it('leaves the rows and the head as they were when git output is not read to the end', async () => {
    const dir = repo('eps', 'First eps');
    await sync();
    const before = headOf('eps');
    commitAt(dir, SAM, '2026-09-01T10:00:00Z', 'Second eps\n');
    markReady(dir);
    Object.assign(COMMIT_INDEX_LIMITS, { incrementTimeoutMs: 0, fullTimeoutMs: 0 });
    const tick = await sync();
    Object.assign(COMMIT_INDEX_LIMITS, LIMITS);
    assert.equal(tick!.errors, 1);
    assert.equal(headOf('eps'), before);
    assert.equal(count('eps'), 1);
    assert.match((await commitIndexStatus())!.lastError!, /^eps: /);
    assert.equal((await sync())!.errors, 0);
    assert.equal(count('eps'), 2);
    assert.equal((await commitIndexStatus())!.lastError, null);
    rmSync(dir, { recursive: true, force: true });
    await sync();
  });

  it('skips a clone that is not ready', async () => {
    const dir = repo('zeta', 'Zeta commit');
    rmSync(join(dir, '.git', 'code-search-history.json'));
    await sync();
    assert.equal(count('zeta'), 0);
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the visibility of the sync file, of a clone that is no longer ready too', async () => {
    rmSync(join(root, 'beta', '.git', 'code-search-history.json'));
    const path = join(root, '.repo-meta.tsv');
    const text = readFileSync(path, 'utf-8');
    writeFileSync(path, text.replace('acme/beta\t2026-12-01T00:00:00Z\tINTERNAL', 'acme/beta\t2026-12-01T00:00:00Z\tPUBLIC'));
    const soon = new Date(Date.now() + 5000);
    const { utimesSync } = await import('node:fs');
    utimesSync(path, soon, soon);
    await sync();
    assert.equal(rows("SELECT visibility FROM repo_heads WHERE repo = 'beta'")[0].visibility, 'PUBLIC');
    writeFileSync(path, text);
    utimesSync(path, new Date(soon.getTime() + 5000), new Date(soon.getTime() + 5000));
    await sync();
    assert.equal(rows("SELECT visibility FROM repo_heads WHERE repo = 'beta'")[0].visibility, 'INTERNAL');
    markReady(join(root, 'beta'));
  });

  it('sets a corrupt file aside and builds a new one', async () => {
    const path = join(base, 'corrupt', 'commits.sqlite');
    mkdirSync(join(base, 'corrupt'));
    writeFileSync(path, 'not a database at all, '.repeat(200));
    const fresh = (await openCommitWriter(path))!;
    assert.equal(fresh.prepare('SELECT count(*) AS n FROM commits').get().n, 0);
    fresh.close();
    const { readdirSync } = await import('node:fs');
    assert.ok(readdirSync(join(base, 'corrupt')).some((f) => f.startsWith('commits.sqlite.bad-')));
  });

  it('reads through a read-only handle that cannot write', async () => {
    const readonly = (await openSqliteDatabase(commitIndexPath(), { readonly: true }))!;
    assert.throws(() => readonly.exec('DELETE FROM commits'));
    readonly.close();
    assert.equal(await commitIndexStatus(join(base, 'absent.sqlite')), null);
    assert.ok(!existsSync(join(base, 'absent.sqlite')));
    assert.deepEqual(await cloneFolders(root), ['alpha', 'beta', 'gamma']);
  });
});

describe('searchCommitIndex', () => {
  it('counts, pages and filters by the paths candidates', async () => {
    const all = (await search({ match: '"retry"' }))!;
    assert.equal(all.total, 3);
    assert.equal(all.repos, 3);
    const second = (await search({ match: '"retry"', limit: 1, offset: 1 }))!;
    assert.deepEqual(second.rows.map((r) => r.sha), [all.rows[1].sha]);
    const kept = (await search({ match: '"retry"', keep: new Set([`alpha\0${alpha.sha.kim}`]) }))!;
    assert.deepEqual([kept.total, kept.rows[0].sha, kept.candidatesCut], [1, alpha.sha.kim, false]);
  });
});

describe('search_history messages', () => {
  it('is listed only with history on', () => {
    assert.deepEqual(registerSearchHistoryTools().map((t) => t.name), ['search_history']);
    process.env.CODE_SEARCH_HISTORY_DAYS = '';
    assert.deepEqual(registerSearchHistoryTools(), []);
    process.env.CODE_SEARCH_HISTORY_DAYS = '365';
  });

  it('answers with the header, the rows in one untrusted block and no snippet for a public repo', async () => {
    const { text, isError } = await call({ query: '"rate limit" retry', sort: 'newest' });
    assert.equal(isError, false);
    const lines = text.split('\n');
    assert.equal(lines[0], '# commit messages · "rate limit" retry');
    assert.equal(lines[1], 'Found 3 commits across 3 repos for "\\"rate limit\\" retry" (showing 3)');
    assert.equal(lines[2], 'truncated: no');
    assert.equal(lines[3], 'repos (shown): alpha 1, beta 1, gamma 1');
    assert.match(text, /Window: since 2025-12-23 · Index: 3 repos, 9 commits, updated 2026-12-23T12:00:00Z/);
    assert.equal(text.match(/<untrusted id="abc123" source="commit-subjects">/g)!.length, 1);
    assert.equal(text.match(/<\/untrusted id="abc123">/g)!.length, 1);
    assert.match(text, /\n {2}.*\[rate limit\] header/); // beta's body
    assert.ok(!text.includes('zebra'));
    assert.match(text, /\nNext: get_diff with repo and commit/);
    assert.ok(!text.includes('@acme.example'));
  });

  it('shows the public snippet only with lockdown off', async () => {
    process.env.CODE_SEARCH_LOCKDOWN = 'off';
    assert.match((await call({ query: 'zebra' })).text, /\[zebra\]/);
    delete process.env.CODE_SEARCH_LOCKDOWN;
    const locked = (await call({ query: 'zebra' })).text;
    assert.match(locked, /Found 1 commit across 1 repo/);
    assert.ok(!locked.includes('zebra body'));
  });

  it('concise keeps the rows and drops the snippets', async () => {
    const { text } = await call({ query: 'retry header', response_format: 'concise' });
    assert.match(text, /beta {2}[0-9a-f]{12}/);
    assert.ok(!text.includes('[header]'));
  });

  it('filters by repos and names unknown ones', async () => {
    const { text } = await call({ query: 'retry', repos: ['acme__nope', 'beta'] });
    assert.match(text, /Found 1 commit across 1 repo/);
    assert.match(text, /\nmissing: acme__nope \(unknown repo/);
    assert.equal((await call({ query: 'retry', repos: ['nope'] })).isError, true);
  });

  it('filters by authors, with LIKE characters taken literally', async () => {
    assert.match((await call({ query: 'retry', authors: ['dana'] })).text, /Found 2 commits/);
    assert.match((await call({ query: 'retry', authors: ['kimoh@users'] })).text, /Found 1 commit /);
    assert.match((await call({ query: 'retry', authors: ['%'] })).text, /Found 0 commits/);
    assert.match((await call({ query: 'retry', authors: ['d_na'] })).text, /Found 0 commits/);
  });

  it('clamps since to the window, with a note', async () => {
    const { text } = await call({ query: 'retry', since: '2024-01-01' });
    assert.match(text, /Note: since 2024-01-01 is before the window; searched from 2025-12-23\./);
    assert.match(text, /Found 3 commits/);
    assert.match((await call({ query: 'retry', since: '2026-03-01', until: '2026-04-01' })).text, /Found 1 commit /);
    assert.equal((await call({ query: 'retry', until: '2024-01-01' })).text, 'search_history: "until" is before the window, which starts 2025-12-23.');
    assert.equal((await call({ query: 'retry', since: 'soon' })).isError, true);
  });

  it('hides bots unless includeBots, and merges with includeMerges false', async () => {
    assert.match((await call({ query: 'lockfile' })).text, /Found 0 commits/);
    const bots = (await call({ query: 'lockfile', includeBots: true })).text;
    assert.match(bots, /Found 1 commit /);
    assert.ok(bots.includes(BOT.name));
    assert.match((await call({ query: 'stale' })).text, /Merge branch 'stale' \(merge\)/);
    assert.match((await call({ query: 'stale', includeMerges: false })).text, /Found 0 commits/);
  });

  it('pages, and says what is left', async () => {
    const first = (await call({ query: 'retry', perPage: 2 })).text;
    assert.match(first, /\ntruncated: yes, 1 more commits not shown \(perPage 2; pass page=2\)\n/);
    assert.match((await call({ query: 'retry', perPage: 2, page: 2 })).text, /\(showing 1\)\ntruncated: no/);
    assert.match((await call({ query: 'retry', page: 3 })).text, /No commits on page 3/);
  });

  it('counts the redacted values it prints', async () => {
    // "token" is highlighted inside the marker: the count is of the text without brackets.
    assert.match((await call({ query: '"remove later" token' })).text, /redacted \(github-token\)\./);
    const { text } = await call({ query: '"remove later"' });
    assert.match(text, /\[redacted: github-token\]/);
    assert.ok(!text.includes(SECRETS['github-token']));
    assert.match(text, /Note: 1 values that look like secrets were redacted \(github-token\)\./);
  });

  it('filters by paths, per repo', async () => {
    const hit = (await call({ query: 'retry', repos: ['alpha'], paths: ['services/loans'] })).text;
    assert.match(hit, /Found 1 commit /);
    assert.ok(hit.includes(alpha.sha.kim.slice(0, 12)));
    assert.match((await call({ query: 'retry', repos: ['alpha'], paths: ['src/billing/'] })).text, /Found 0 commits/);
    assert.equal((await call({ query: 'retry', paths: ['src'] })).text, 'search_history: paths needs repos (1–20 repos).');
    for (const bad of ['../x', '/etc', '.git/config', '.']) assert.equal((await call({ query: 'retry', repos: ['alpha'], paths: [bad] })).isError, true, bad);
  });

  it('says the answer is partial when the paths filter is cut (U24)', async () => {
    // Two commits touch services/loans in the window; one 40-character sha fits in 50 bytes.
    const cap = SEARCH_HISTORY_LIMITS.pathsOutCap;
    SEARCH_HISTORY_LIMITS.pathsOutCap = 50;
    logged.length = 0;
    try {
      const { text, isError } = await call({ query: 'VAT', repos: ['alpha'], paths: ['services/loans'] });
      assert.equal(isError, false);
      assert.match(text, /\nmissing: alpha: the paths filter is partial \(more commits touch these paths than one read holds\); narrow paths or since\n/);
      assert.match(logged.at(-1)!, /^\[history\] tool=search_history in=messages .* outcome=partial$/);
    } finally {
      SEARCH_HISTORY_LIMITS.pathsOutCap = cap;
    }
  });

  it('says when the paths filter saw only the best message matches', async () => {
    const cap = COMMIT_SEARCH_LIMITS.pathCandidates;
    COMMIT_SEARCH_LIMITS.pathCandidates = 2;
    logged.length = 0;
    try {
      const { text } = await call({ query: 'retry', repos: ['alpha', 'beta', 'gamma'], paths: ['services/loans'] });
      assert.match(text, /\ntruncated: yes, paths filter applied to the best 2 message matches \(narrow the query\)\n/);
      assert.match(logged.at(-1)!, /outcome=partial$/);
    } finally {
      COMMIT_SEARCH_LIMITS.pathCandidates = cap;
    }
  });

  it('refuses a field of the other mode and input past the limits', async () => {
    assert.equal((await call({ query: 'x', literal: 'ab' })).text, 'search_history: literal applies only to in:"diffs".');
    assert.equal((await call({ in: 'diffs', literal: 'ab', repos: ['alpha'], perPage: 2 })).text, 'search_history: perPage applies only to in:"messages".');
    assert.equal((await call({})).text, 'search_history: query is required for in:"messages".');
    assert.equal((await call({ query: '-only' })).isError, true);
    assert.equal((await call({ query: 'x', authors: ['a', 'b', 'c', 'd', 'e', 'f'] })).isError, true);
    assert.equal((await call({ query: 'x', repos: Array(201).fill('alpha') })).isError, true);
    assert.equal((await call({ query: 'x', perPage: 51 })).isError, true);
  });

  it('writes one audit line per call, errors included', async () => {
    logged.length = 0;
    await call({ query: 'retry\nforged', repos: ['beta'] });
    await call({ query: 'x', literal: 'ab' });
    assert.equal(logged.length, 2);
    assert.match(logged[0], /^\[history\] tool=search_history in=messages repos=beta query=retry forged pattern=- results=0 ms=\d+ outcome=ok$/);
    assert.match(logged[1], /pattern=ab results=0 ms=\d+ outcome=error$/);
  });

  it('names the repos not indexed yet, and refuses while fewer than half are', async () => {
    const one = repo('theta', 'Theta retry');
    rmSync(join(one, '.git', 'code-search-history.json'));
    const { text } = await call({ query: 'retry' });
    assert.match(text, /\nmissing: 1 repo not in the commit index yet \(history migration pending\): theta\n/);
    const more = ['iota', 'kappa', 'mu'].map((n) => {
      const dir = repo(n, 'x');
      rmSync(join(dir, '.git', 'code-search-history.json'));
      return dir;
    });
    const building = await call({ query: 'retry' });
    assert.deepEqual(building, { text: 'search_history: the commit index is still being built (3 of 7 repos). Retry in a few minutes.', isError: true });
    // Named repos are searched whatever the share of the rest.
    assert.match((await call({ query: 'retry', repos: ['beta', 'theta'] })).text, /Found 1 commit /);
    for (const dir of [one, ...more]) rmSync(dir, { recursive: true, force: true });
  });

  it('leaves empty clones out of the pending repos and the first build, and notes the named ones', async () => {
    // Four empty beside three indexed: counted, they would look like an unfinished first build.
    const blanks = ['blank-a', 'blank-b', 'blank-c', 'blank-d'].map((n) => makeEmptyClone(root, n));
    const note = 'blank-a: empty repository (no commits)';
    try {
      const all = await call({ query: 'retry' });
      assert.equal(all.isError, false, all.text);
      assert.ok(!all.text.includes('missing:') && !all.text.includes('blank-'), all.text);

      const named = (await call({ query: 'retry', repos: ['beta', 'blank-a', 'blank-b'] })).text;
      assert.match(named, /\nWindow: since 2025-12-23 · Index: [^\n]* · blank-a: empty repository \(no commits\) · blank-b: empty repository \(no commits\)\n/);
      assert.ok(!named.includes('missing:'), named);
      assert.match(logged.at(-1)!, /outcome=ok$/);

      const filtered = (await call({ query: 'retry', repos: ['alpha', 'blank-a'], paths: ['services/loans'] })).text;
      assert.ok(filtered.includes(note) && !filtered.includes('missing:'), filtered);

      const only = await call({ query: 'retry', repos: ['blank-a'] });
      assert.equal(only.isError, false, only.text);
      assert.ok(only.text.includes(note) && !only.text.includes('missing:'), only.text);

      const theta = repo('theta', 'Theta retry');
      rmSync(join(theta, '.git', 'code-search-history.json'));
      assert.match((await call({ query: 'retry' })).text, /\nmissing: 1 repo not in the commit index yet \(history migration pending\): theta\n/);
      rmSync(theta, { recursive: true, force: true });
    } finally {
      for (const link of blanks) rmSync(link, { force: true });
      rmSync(join(root, '.versions'), { recursive: true, force: true });
    }
  });

  it('keeps the noreply author without an address', async () => {
    const { text } = await call({ query: 'ceiling', repos: ['alpha'] });
    assert.ok(text.includes(`${KIM.name} (@kimoh)`));
    assert.ok(!text.includes('users.noreply'));
  });
});
