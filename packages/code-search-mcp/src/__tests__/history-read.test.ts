/**
 * The history read layer: history/git-read.ts (gates, time limits, output
 * caps, parsers, commit resolution, authors, bots), history/redact.ts and
 * history/pattern.ts, against real git on synthetic repos.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  HistoryReadError, HistoryReadTimeout, READ_LIMITS, authorsForPath, historyGates, isBotAuthor,
  parseBlame, parseNameStatus, parseNumstat, parseShow, resolveLocal, runGitRead, streamGit,
} from '../history/git-read.js';
import { grepMatchingLines, parseMessageQuery, validateGitRegex, validateLiteral } from '../history/pattern.js';
import { redact, redactionNote } from '../history/redact.js';
import { historyState, windowStart } from '../history/store.js';
import { runNice, type RunFn } from '../git-exec.js';
import { BusyError } from '../zoekt/errors.js';
import { ConcurrencyGate } from '../zoekt/gate.js';
import { BOT, DANA, KIM, NOW, SAM, SECRETS, commitAt, gitIn, makeHistoryRepo, markReady, type HistoryRepo } from './fixtures/history-repo.js';
import { tmp } from './_harness.js';

const DEFAULTS = { ...READ_LIMITS };
const ENV_KEYS = ['CODE_SEARCH_HISTORY_DAYS', 'CODE_SEARCH_FRESH_CLONES', 'CODE_SEARCH_SOURCES_DIR', 'PATH'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let root: string;
let repo: HistoryRepo;

const restore = (): void => {
  Object.assign(READ_LIMITS, DEFAULTS);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  process.env.CODE_SEARCH_HISTORY_DAYS = '365';
  process.env.CODE_SEARCH_FRESH_CLONES = '1';
  process.env.CODE_SEARCH_SOURCES_DIR = root;
};

before(() => {
  root = tmp('hr-');
  repo = makeHistoryRepo(join(root, 'alpha'));
  markReady(repo.dir);
});
after(() => {
  restore();
  for (const k of ENV_KEYS) if (saved[k] === undefined) delete process.env[k];
  rmSync(root, { recursive: true, force: true });
});
beforeEach(restore);

/** Takes every slot of the point gate until the returned function is called. */
function occupy(): () => Promise<void> {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const running = Array.from({ length: historyGates.point.limit }, () => historyGates.point.run(() => held));
  return async () => { release(); await Promise.all(running); };
}

const git = (args: string[], opts: Partial<Parameters<typeof runGitRead>[2]> = {}, dir = repo.dir) =>
  runGitRead(dir, args, { gate: historyGates.point, timeoutMs: 15_000, outCap: 1024 * 1024, ...opts });

describe('window', () => {
  it('starts at UTC midnight 365 days back', () => {
    assert.equal(windowStart(NOW, 365).toISOString(), '2025-12-23T00:00:00.000Z');
  });
});

describe('runGitRead', () => {
  it('reports output past the cap as truncated and keeps no more than the cap', async () => {
    const dir = join(root, 'big');
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    for (let i = 0; i < 3; i++) commitAt(dir, DANA, `2026-01-0${i + 1}T00:00:00Z`, `big ${i}\n\n${'y'.repeat(40_000)}\n`);
    const cut = await git(['log', '-z', '--format=%H%x00%B'], { outCap: 64 * 1024 }, dir);
    assert.equal(cut.truncated, true);
    assert.equal(cut.stdout.length, 64 * 1024);
    const whole = await git(['log', '-z', '--format=%H%x00%B'], {}, dir);
    assert.equal(whole.truncated, false);
    assert.equal(whole.code, 0);
  });

  it('counts the wait for a slot in the time limit', async () => {
    const release = occupy();
    const r = await git(['rev-parse', 'HEAD'], { timeoutMs: 30 });
    assert.deepEqual([r.timedOut, r.code], [true, null]);
    await release();
    assert.equal((await git(['rev-parse', 'HEAD'])).stdout.trim(), repo.sha.built);
  });

  it('refuses with BusyError when the queue is full', async () => {
    const gate = new ConcurrencyGate(1, 0);
    let release!: () => void;
    const held = gate.run(() => new Promise<void>((r) => { release = r; }));
    await assert.rejects(git(['rev-parse', 'HEAD'], { gate }), BusyError);
    release();
    await held;
  });

  it('has the gate sizes of one worker', () => {
    assert.deepEqual([historyGates.point.limit, historyGates.point.queue, historyGates.pickaxe.limit, historyGates.pickaxe.queue], [2, 16, 1, 4]);
  });
});

describe('streamGit', () => {
  const args = ['log', '--no-renames', '-z', '--format=%H%x00%aN%x00%aE%x00%ct%x00%P%x00%B', 'HEAD'];
  const opts = { timeoutMs: 15_000, fieldCount: 6 };

  it('gives one record per commit, whatever the message holds', async () => {
    const records: string[][] = [];
    assert.deepEqual(await streamGit(repo.dir, args, (f) => records.push(f), opts), { complete: true });
    assert.deepEqual(records.map((r) => r[0]).sort(), Object.values(repo.sha).sort());
    const body = records.find((r) => r[0] === repo.sha.body)!;
    assert.equal(body.length, 6);
    assert.match(body[5], /look-alike record:\n0{40}\x1fMallory/);
  });

  it('joins a field split across chunks', async () => {
    const run: RunFn = async (_c, _a, o) => {
      for (const chunk of ['ab', 'c\0d', 'ef\0', 'g\0h\0i']) o.onStdout!(chunk);
      return { code: 0, stdout: '', stderr: '' };
    };
    const records: string[][] = [];
    assert.deepEqual(await streamGit(repo.dir, args, (f) => records.push(f), { ...opts, fieldCount: 2, run }), { complete: false });
    assert.deepEqual(records, [['abc', 'def'], ['g', 'h']]);
  });

  it('is incomplete when git fails, and throws what onRecord throws', async () => {
    assert.deepEqual(await streamGit(repo.dir, ['log', 'no-such-ref'], () => {}, opts), { complete: false });
    await assert.rejects(streamGit(repo.dir, args, () => { throw new Error('store full'); }, opts), /store full/);
  });
});

describe('parsers', () => {
  it('blame: runs, authors and lines older than the window', async () => {
    const r = await git(['blame', '--porcelain', '--since=2025-12-23', repo.sha.built, '--', 'src/billing/invoice.ts']);
    const lines = parseBlame(r.stdout);
    assert.deepEqual(lines.map((l) => [l.line, l.boundary]), [[1, true], [2, true], [3, true]]);

    const retry = parseBlame((await git(['blame', '--porcelain', '--since=2025-12-23', 'HEAD', '--', 'services/loans/retry.ts'])).stdout);
    assert.deepEqual(retry, [{
      line: 1, sha: repo.sha.kim, authorName: KIM.name, authorEmail: KIM.email, authorTime: Date.parse('2026-03-09T10:00:00Z') / 1000,
      committerTime: Date.parse('2026-03-09T10:00:00Z') / 1000, summary: 'Lower retry ceiling under rate limit', boundary: false,
    }]);
    // A commit seen twice keeps its details; a cut last entry is dropped.
    const out = (await git(['blame', '--porcelain', 'HEAD', '--', 'config/settings.env'])).stdout;
    const all = parseBlame(out);
    assert.ok(all.length > 5);
    assert.ok(all.every((l) => l.sha === repo.sha.secrets && l.authorName === DANA.name));
    assert.equal(parseBlame(out.slice(0, out.lastIndexOf('\t'))).length, all.length - 1);
  });

  it('show: header fields and message', async () => {
    const r = await git(['show', '-s', '-z', '--format=%H%x00%P%x00%aN%x00%aE%x00%aI%x00%cI%x00%B', repo.sha.merge]);
    const c = parseShow(r.stdout)!;
    assert.equal(c.sha, repo.sha.merge);
    assert.deepEqual(c.parents, [repo.sha.body, repo.sha.stale]);
    assert.deepEqual([c.authorName, c.authorEmail, c.message], [DANA.name, DANA.email, "Merge branch 'stale'"]);
    assert.equal(Date.parse(c.commitDate), Date.parse('2026-08-01T10:00:00Z'));
    assert.equal(parseShow('abc\0'), null);
  });

  it('numstat and name-status: renames, binary files and a cut tail', async () => {
    const numstat = (await git(['show', '--format=', '--numstat', '-z', '-M', repo.sha.rename])).stdout;
    assert.deepEqual(parseNumstat(numstat), [{ path: 'src/billing/money.ts', oldPath: 'src/core/money.ts', added: 0, deleted: 0 }]);
    const status = (await git(['show', '--format=', '--name-status', '-z', '-M', repo.sha.rename])).stdout;
    assert.deepEqual(parseNameStatus(status), [{ status: 'R100', path: 'src/billing/money.ts', oldPath: 'src/core/money.ts' }]);

    const first = (await git(['show', '--format=', '--numstat', '-z', repo.sha.first])).stdout;
    assert.deepEqual(parseNumstat(first).find((e) => e.path === 'assets/logo.bin'), { path: 'assets/logo.bin', added: null, deleted: null });
    assert.deepEqual(parseNumstat('1\t0\ta.ts\0' + '2\t2\tb.'), [{ path: 'a.ts', added: 1, deleted: 0 }]);
    assert.deepEqual(parseNumstat('1\t1\t\0old\0ne'), []);
    assert.deepEqual(parseNameStatus('M\0a.ts\0R097\0old\0ne'), [{ status: 'M', path: 'a.ts' }]);
  });
});

describe('resolveLocal', () => {
  it('resolves full and short SHAs of commits on the default branch only', async () => {
    assert.deepEqual(await resolveLocal(repo.dir, repo.sha.kim), { sha: repo.sha.kim });
    assert.deepEqual(await resolveLocal(repo.dir, repo.sha.kim.slice(0, 7).toUpperCase()), { sha: repo.sha.kim });
    for (const input of ['main', 'HEAD', repo.sha.kim.slice(0, 6), 'f'.repeat(40), '--all']) {
      assert.equal(await resolveLocal(repo.dir, input), null, input);
    }
  });

  it('refuses a commit that is on disk but not an ancestor of HEAD, and a ref that looks like a SHA', async () => {
    const dir = join(root, 'rewritten');
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    const kept = commitAt(dir, DANA, '2026-01-01T00:00:00Z', 'kept');
    const dropped = commitAt(dir, DANA, '2026-01-02T00:00:00Z', 'dropped by a force push');
    gitIn(dir, ['reset', '-q', '--hard', kept]);
    gitIn(dir, ['branch', 'abcdef1', kept]);
    markReady(dir);
    assert.equal(await resolveLocal(dir, dropped), null);
    assert.equal(await resolveLocal(dir, 'abcdef1'), null);
    assert.deepEqual(await resolveLocal(dir, kept), { sha: kept });
  });

  it('says when a short SHA names two commits', async () => {
    const dir = join(root, 'ambiguous');
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    // Fixed content, so fixed SHAs: two of these commits start with 323c563.
    let stream = '';
    for (let i = 1; i <= 27_000; i++) {
      const message = `c${i}\n`;
      stream += `commit refs/heads/main\nmark :${i}\ncommitter A <a@acme.example> ${1_700_000_000 + i} +0000\ndata ${message.length}\n${message}${i > 1 ? `from :${i - 1}\n` : ''}\n`;
    }
    gitIn(dir, ['fast-import', '--quiet'], DANA, '2026-01-01T00:00:00Z', stream);
    markReady(dir);
    assert.deepEqual(await resolveLocal(dir, '323c563'), { ambiguous: true });
  });

  it('throws HistoryReadTimeout when no slot is free in time', async () => {
    READ_LIMITS.resolveTimeoutMs = 30;
    const release = occupy();
    await assert.rejects(resolveLocal(repo.dir, repo.sha.kim), HistoryReadTimeout);
    await release();
  });
});

describe('authorsForPath', () => {
  const opts = { sinceDays: 365, now: NOW };
  const summary = (rows: Awaited<ReturnType<typeof authorsForPath>>) => rows.map((a) => [a.name, a.commits, a.lastCommitAt]);

  it('counts commits of the window without merges, most commits then most recent first', async () => {
    const all = await authorsForPath('alpha', '', opts);
    assert.deepEqual(summary(all), [
      [DANA.name, 3, '2026-11-30T10:00:00Z'],
      [SAM.name, 1, '2026-06-14T10:00:00Z'],
      [BOT.name, 1, '2026-05-02T10:00:00Z'],
      [KIM.name, 1, '2026-03-09T10:00:00Z'],
    ]);
    assert.deepEqual(all.map((a) => a.login), [undefined, undefined, undefined, 'kimoh']);
    assert.equal(all[0].email, DANA.email);
    assert.deepEqual(all.filter(isBotAuthor).map((a) => a.name), [BOT.name]);
  });

  it('limits to a file or folder, and to a shorter or the history window', async () => {
    assert.deepEqual(summary(await authorsForPath('alpha', 'services/loans/', opts)).map((r) => r[0]), [SAM.name, KIM.name]);
    assert.deepEqual(summary(await authorsForPath(repo.dir, 'services/loans/retry.ts', opts)).map((r) => r[0]), [KIM.name]);
    assert.deepEqual((await authorsForPath('alpha', '.', { sinceDays: 30, now: NOW })).map((a) => [a.name, a.commits]), [[DANA.name, 1]]);
    // Asking for more than the history window gives the window.
    assert.equal((await authorsForPath('alpha', '', { sinceDays: 9999, now: NOW }))[0].commits, 3);
    assert.deepEqual(await authorsForPath('alpha', 'no/such/path', opts), []);
  });

  it('gives [] for a clone that is not ready and with history off', async () => {
    const dir = join(root, 'pending');
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    commitAt(dir, DANA, '2026-01-01T00:00:00Z', 'one');
    assert.equal(await historyState(dir), 'pending');
    assert.deepEqual(await authorsForPath('pending', '', opts), []);
    assert.deepEqual(await authorsForPath('gone', '', opts), []);
    delete process.env.CODE_SEARCH_HISTORY_DAYS;
    assert.deepEqual(await authorsForPath('alpha', '', opts), []);
  });

  it('throws on a timeout, a cut read and a git failure, and caches none of them', async () => {
    READ_LIMITS.authorsTimeoutMs = 30;
    const release = occupy();
    await assert.rejects(authorsForPath('alpha', 'docs', opts), (e: HistoryReadTimeout) => e instanceof HistoryReadTimeout && e.repo === 'alpha' && e.timeoutMs === 30);
    await release();
    READ_LIMITS.authorsTimeoutMs = DEFAULTS.authorsTimeoutMs;
    READ_LIMITS.authorsOutCap = 10;
    await assert.rejects(authorsForPath('alpha', 'src', opts), (e: HistoryReadError) => e instanceof HistoryReadError && e.reason === 'truncated');
    READ_LIMITS.authorsOutCap = DEFAULTS.authorsOutCap;
    await assert.rejects(authorsForPath('alpha', '../outside', opts), (e: HistoryReadError) => e instanceof HistoryReadError && e.reason === 'git');
    assert.equal((await authorsForPath('alpha', 'src', opts)).length, 1);
    assert.deepEqual(await authorsForPath('alpha', 'docs', opts), []);
    // A folder name with no root to look in is an error, not "no commits".
    delete process.env.CODE_SEARCH_SOURCES_DIR;
    await assert.rejects(authorsForPath('alpha', '', opts), HistoryReadError);
  });
});

describe('a pending clone', () => {
  it('runs no git at all: a partial clone would fetch objects one by one', async () => {
    const origin = join(root, 'origin');
    makeHistoryRepo(origin);
    gitIn(origin, ['config', 'uploadpack.allowFilter', 'true']);
    const dir = join(root, 'shallow');
    gitIn(root, ['clone', '-q', '--depth=1', '--filter=blob:none', `file://${origin}`, dir]);
    const head = gitIn(dir, ['rev-parse', 'HEAD']).trim();

    // A `git` first on PATH that writes down every call.
    const bin = join(root, 'bin');
    const log = join(root, 'git-calls.log');
    const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    execFileSync('mkdir', ['-p', bin]);
    writeFileSync(join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${log}'\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    process.env.PATH = `${bin}:${process.env.PATH}`;

    for (const marked of [false, true]) {
      // With a marker too: .git/shallow alone keeps it pending.
      if (marked) writeFileSync(join(dir, '.git', 'code-search-history.json'), JSON.stringify({ v: 2, head }));
      assert.equal(await historyState(dir), 'pending');
      assert.equal(await resolveLocal(dir, head), null);
      assert.deepEqual(await authorsForPath('shallow', '', { sinceDays: 365, now: NOW }), []);
    }
    assert.equal(existsSync(log), false);
    assert.deepEqual(await resolveLocal(repo.dir, repo.sha.kim), { sha: repo.sha.kim });
    assert.match(readFileSync(log, 'utf8'), /rev-parse/);
  });
});

describe('isBotAuthor', () => {
  const plain = { name: 'Dana Lee', email: 'dana@acme.example' };

  it('knows [bot] accounts and the dependency and CI bots', () => {
    const bots = [
      { ...plain, name: 'acme-deploy[BOT]' },
      { ...plain, login: 'acme-deploy[bot]' },
      { ...plain, email: '7+acme[bot]@users.noreply.github.com' },
      { ...plain, email: 'acme[bot]@users.noreply.github.com' },
      ...['dependabot', 'dependabot-preview', 'renovate', 'renovate-bot', 'github-actions', 'snyk-bot', 'greenkeeper', 'mergify',
        'semantic-release-bot', 'pre-commit-ci', 'imgbot', 'allcontributors', 'codecov', 'copilot-swe-agent'].map((name) => ({ ...plain, name })),
      { ...plain, login: 'Renovate' },
    ];
    for (const a of bots) assert.equal(isBotAuthor(a), true, JSON.stringify(a));
  });

  it('counts everyone else as a person', () => {
    for (const a of [plain, { ...plain, name: 'Abbot Roe', login: 'kimoh' }, { ...plain, name: 'release service' }, { ...plain, email: 'bot@acme.example' }]) {
      assert.equal(isBotAuthor(a), false, JSON.stringify(a));
    }
  });
});

describe('redact', () => {
  const secretOf: Record<string, string> = { ...SECRETS, 'url-credentials': 'pwpwpwpw', assignment: 'hunter22' };

  it('replaces every kind, once, and counts them', () => {
    for (const [kind, text] of Object.entries(SECRETS)) {
      const r = redact(`before ${text} after`);
      assert.deepEqual([r.count, r.kinds], [1, [kind]], kind);
      assert.ok(r.text.includes(`[redacted: ${kind}]`), r.text);
      assert.ok(!r.text.includes(secretOf[kind]), r.text);
      assert.ok(r.text.startsWith('before ') && r.text.endsWith(' after'), r.text);
    }
    const all = redact(Object.values(SECRETS).join('\n'));
    assert.deepEqual([all.count, all.kinds.length], [8, 8]);
    assert.equal(redact(`url = "${SECRETS['url-credentials']}"`).text, 'url = "postgres://[redacted: url-credentials]@db.acme.example/loans"');
  });

  it('covers the other forms of each kind', () => {
    for (const text of [
      `ASIA${'ABCD2345'.repeat(2)}`, `AIza${'x'.repeat(34)}- next`, `gho_${'b'.repeat(40)}`, `github_pat_${'c_'.repeat(20)}`,
      `https://hooks.slack.com/services/${'T0/B0/abcdefgh'.repeat(2)}`, `rk_test_${'q'.repeat(20)}`, 'API_KEY: abcd1234', 'apikey=abcd1234',
      "secret => 'x'; token='s3cr3tvalue'", `{"passwd": "abcd1234"}`,
    ]) assert.ok(redact(text).count >= 1, text);
    // A value longer than 200 characters is replaced whole.
    assert.equal(redact(`token: ${'v'.repeat(900)} end`).text, 'token: [redacted: assignment] end');
    assert.equal(redact(`token=${SECRETS['github-token']}`).text, 'token=[redacted: github-token]');
  });

  it('leaves what is not a secret', () => {
    for (const text of [
      'token_count = 3', 'token = 12345', 'password: true', '"secret": null,', 'api_key = false;', 'token=abc', 'the password is required',
      'AKIAshort', `AKIA${'a'.repeat(16)}`, 'ghp_tooShort', 'xoxq-1234567890abc', 'sk_live_short', 'https://acme.example:8443/a@b',
      'git@github.com:acme/alpha.git', '-----BEGIN PUBLIC KEY-----',
    ]) assert.deepEqual(redact(text), { text, count: 0, kinds: [] }, text);
  });

  it('removes a whole private key block, or everything after an unfinished one', () => {
    const block = redact(`+a\n+${SECRETS['private-key'].split('\n').join('\n+')}\n+b`);
    assert.equal(block.text, '+a\n+[redacted: private-key]\n+b');
    const open = redact(`x\n${SECRETS['private-key'].split('\n').slice(0, 2).join('\n')}\nmore key`);
    assert.equal(open.text, 'x\n[redacted: private-key]');
    assert.equal(redact(`${SECRETS['private-key']} and ${SECRETS['private-key']}`).count, 2);
  });

  it('takes a 1 MiB line in under 50 ms, and hides a longer one', () => {
    // Lines that start a match everywhere and finish none.
    for (const unit of ['a', 'a://a:', 'token: a ', 'xoxb-', '-----BEGIN ', 'eyJ.', 'const value = other.token_count; ']) {
      const line = unit.repeat(Math.floor((1024 * 1024) / unit.length));
      // The best of three: other test files run beside this one.
      const ms = Math.min(...[0, 1, 2].map(() => {
        const t = performance.now();
        redact(line);
        return performance.now() - t;
      }));
      assert.ok(ms < 50, `${unit}: ${ms.toFixed(0)} ms`);
    }
    assert.equal(redact(`ok\n${'a'.repeat(1024 * 1024 + 1)}`).text, 'ok\n[line over 1 MiB not shown]');
  });

  it('words the note of an answer', () => {
    assert.equal(redactionNote(3, ['aws-key', 'assignment', 'aws-key']), 'Note: 3 values that look like secrets were redacted (aws-key, assignment).');
    assert.equal(redactionNote(0, []), '');
  });
});

describe('diff search patterns', () => {
  it('refuses the regexes that can blow up', () => {
    for (const p of [
      '(a+a?)+$', '((a{255}){255}){255}', 'a\\1', '(a)\\1', 'a{101}', 'a{1,101}', 'a{101,}', 'a{,101}', '(a*)*', '(a+)+', '(a?){2,}', '((a+))*',
      '(x(a+)y)?', 'a{100}{100}', 'a+{9}', 'a{9}*', '.{0,100}{0,100}', 'a++', 'a*+', 'a?{9}', '(x)a+*', '[ab', 'a', 'x'.repeat(201), 'ab\ncd', 'ab\0cd',
    ]) assert.equal(typeof validateGitRegex(p), 'string', JSON.stringify(p));
  });

  it('accepts ordinary extended regexes', () => {
    for (const p of [
      'foo(bar)?baz', 'a{100}', 'a{2,100}', '(ab|cd)+', '^\\s*import .*?from', '[\\1]x', '[]*+]{2}', '[[:alpha:]]+\\(', '\\(a+\\)+',
      'a{b}', 'a.*?b', 'a{9}?', '(a)(b+)', 'func [A-Za-z_]+\\(.*\\)', 'a\\\\1',
    ]) assert.equal(validateGitRegex(p), null, p);
  });

  it('checks a literal', () => {
    assert.equal(validateLiteral('formatInvoiceTotal('), null);
    for (const p of ['a', 'x'.repeat(201), 'a\nb', 'a\0b']) assert.equal(typeof validateLiteral(p), 'string');
  });

  it('matches hunk lines with grep -E, never with a JavaScript RegExp', async () => {
    const calls: Array<[string, string[]]> = [];
    const spy: RunFn = (cmd, args, o) => { calls.push([cmd, args]); return runNice(cmd, args, o); };
    const built: unknown[] = [];
    const real = globalThis.RegExp;
    globalThis.RegExp = new Proxy(real, {
      construct: (t, a) => { built.push(a[0]); return Reflect.construct(t, a) as object; },
      apply: (t, self, a) => { built.push(a[0]); return Reflect.apply(t, self, a) as unknown; },
    });
    let hits: number[];
    try {
      hits = await grepMatchingLines('^ret(ur)?n [0-9]+;$', ['const a = 1;', 'return 42;', '', 'retn 7;', ' return 1;'], spy);
    } finally {
      globalThis.RegExp = real;
    }
    assert.deepEqual(hits, [1, 3]);
    assert.deepEqual(calls, [['grep', ['-E', '-n', '-e', '^ret(ur)?n [0-9]+;$']]]);
    assert.ok(!built.includes('^ret(ur)?n [0-9]+;$'));
    // A pattern that starts with "-" is a pattern, not an option.
    assert.deepEqual(await grepMatchingLines('-v', ['a', 'b -v']), [1]);
    assert.deepEqual(await grepMatchingLines('zz', ['a']), []);
    assert.deepEqual(await grepMatchingLines('a(', ['a(']), []);
  });
});

describe('message queries', () => {
  const match = (q: string): string => {
    const r = parseMessageQuery(q);
    assert.ok('match' in r, `${q}: ${JSON.stringify(r)}`);
    return r.match;
  };
  const error = (q: string): string => {
    const r = parseMessageQuery(q);
    assert.ok('error' in r, `${q}: ${JSON.stringify(r)}`);
    return r.error;
  };

  it('builds an FTS5 query of quoted strings', () => {
    assert.equal(match('"rate limit" retry -flaky ABC-123 migra*'), '"rate limit" AND "retry" AND "ABC-123" AND "migra"* NOT "flaky"');
    assert.equal(match('a OR b'), '"a" OR "b"');
    assert.equal(match('a OR b c -x -"y z"'), '("a" OR "b" AND "c") NOT "x" NOT "y z"');
    // OR counts only between two positives; "or" is a word.
    assert.equal(match('OR a OR -b or c OR'), '"a" AND "or" AND "c" NOT "b"');
    assert.equal(match('NEAR(a, b) col:value'), '"NEAR(a," AND "b)" AND "col:value"');
    assert.equal(match('say"hi'), '"say""hi"');
    assert.equal(match('"unclosed phrase'), '"unclosed phrase"');
    assert.equal(match('fl\0aky\tretry ... "" *'), '"flaky" AND "retry"');
  });

  it('refuses what it cannot run', () => {
    assert.equal(error('-flaky -retry'), 'search_history: give at least one word to find (only exclusions given).');
    assert.equal(error('... ()'), 'search_history: give at least one word to find.');
    const prefixes = 'search_history: at most 3 prefix* items, each at least 3 characters.';
    assert.equal(error('aaa* bbb* ccc* ddd*'), prefixes);
    assert.equal(error('ab*'), prefixes);
    assert.equal(error('abc-d*'), prefixes);
    assert.equal(match('aaa* bbb* x-ccc*'), '"aaa"* AND "bbb"* AND "x-ccc"*');
    assert.equal(error(Array.from({ length: 21 }, (_, i) => `w${i}`).join(' ')), 'search_history: at most 20 words or phrases.');
    for (const q of ['', '\0\x01', 'x'.repeat(301)]) assert.equal(error(q), 'search_history: query must be 1 to 300 characters.');
    assert.equal(match('x'.repeat(300)), `"${'x'.repeat(300)}"`);
  });
});
