/**
 * search_history in:"diffs" against real git on synthetic repos: the pickaxe
 * in date slices, the skipped paths, the hunks, and the time and queue limits.
 * "Now" is the fixture's NOW.
 */

import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { runNice, type RunFn } from '../git-exec.js';
import { historyGates } from '../history/git-read.js';
import { configureLogger } from '../observability/logger.js';
import type { ServerContext } from '../server.js';
import { SEARCH_HISTORY_LIMITS, handleSearchHistoryTool, isGenerated, parsePickaxe } from '../tools/search-history.js';
import { setUntrustedIdForTests } from '../tools/untrusted.js';
import { BOT, DANA, KIM, NOW, SECRETS, commitAt, gitIn, makeEmptyClone, makeHistoryRepo, markReady, type HistoryRepo } from './fixtures/history-repo.js';
import { tmp } from './_harness.js';

const ENV_KEYS = ['CODE_SEARCH_HISTORY_DAYS', 'CODE_SEARCH_FRESH_CLONES', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_FILE_TOOLS'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const LIMITS = { ...SEARCH_HISTORY_LIMITS };
const logged: string[] = [];
/** Every answer given, for the checks that hold for all of them. */
const answers: string[] = [];

let root: string;
let alpha: HistoryRepo;

const ctx = {} as ServerContext;
const s12 = (sha: string): string => sha.slice(0, 12);

async function call(args: Record<string, unknown>, run?: RunFn): Promise<{ text: string; isError: boolean }> {
  const r = await handleSearchHistoryTool('search_history', { in: 'diffs', repos: ['alpha'], ...args }, ctx, undefined, NOW.getTime(), run);
  const text = r!.content.map((c) => c.text).join('\n');
  answers.push(text);
  return { text, isError: r!.isError === true };
}
const ok = async (args: Record<string, unknown>, run?: RunFn): Promise<string> => {
  const r = await call(args, run);
  assert.equal(r.isError, false, r.text);
  return r.text;
};
const has = (text: string, ...parts: string[]): void => { for (const p of parts) assert.ok(text.includes(p), `missing ${JSON.stringify(p)} in:\n${text}`); };
const lacks = (text: string, ...parts: string[]): void => { for (const p of parts) assert.ok(!text.includes(p), `unexpected ${JSON.stringify(p)} in:\n${text}`); };

/** A repo `<root>/<name>`; `build` makes its commits. */
function repo(name: string, build: (dir: string) => void, ready = true): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-q', '-b', 'main']);
  build(dir);
  if (ready) markReady(dir);
}

/** runNice, except that the `nth` git log and every one after it runs until it is killed. */
function hangingFrom(nth: number): RunFn {
  let logs = 0;
  return (cmd, args, opts) => {
    if (!args.includes('log') || ++logs < nth) return runNice(cmd, args, opts);
    return new Promise((resolve) => {
      opts.signal!.addEventListener('abort', () => resolve({ code: null, stdout: '', stderr: '' }), { once: true });
    });
  };
}

before(() => {
  root = tmp('ds-');
  process.env.CODE_SEARCH_HISTORY_DAYS = '365';
  process.env.CODE_SEARCH_FRESH_CLONES = '1';
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  process.env.CODE_SEARCH_SOURCES_DIR = root;
  configureLogger({ structured: false, write: (line) => logged.push(line) });
  setUntrustedIdForTests('abc123');

  alpha = makeHistoryRepo(join(root, 'alpha'));
  markReady(alpha.dir);
  repo('beta', (dir) => commitAt(dir, DANA, '2026-10-05T10:00:00Z', 'Add the loan desk\n', { 'desk.ts': 'export const desk = 1;\n' }));
  repo('gamma', (dir) => commitAt(dir, DANA, '2026-10-05T10:00:00Z', 'Add a shelf\n', { 'shelf.ts': 'export const shelf = 1;\n' }), false);
  repo('delta', (dir) => commitAt(dir, DANA, '2024-02-05T10:00:00Z', 'An old shelf\n', { 'shelf.ts': 'export const shelf = 1;\n' }));
});

afterEach(() => { Object.assign(SEARCH_HISTORY_LIMITS, LIMITS); });

after(() => {
  setUntrustedIdForTests(null);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('search_history diffs', () => {
  it('finds the commit that adds a literal, with its hunk', async () => {
    const text = await ok({ literal: 'ceiling = 3' });
    const lines = text.split('\n');
    assert.equal(lines[0], '# diff search · -S "ceiling = 3" · 1 repo');
    assert.equal(lines[1], 'Found 1 matching file in 1 commit across 1 repo for "ceiling = 3" (showing 1)');
    assert.equal(lines[2], 'truncated: no');
    has(text,
      'Window: since 2025-12-23 · skipped paths: lockfiles, vendor/, node_modules/, dist/, *.min.js, *.min.css, *.map, *.snap, *.svg (includeGenerated=true searches them)',
      [
        '## alpha',
        '<untrusted id="abc123" source="commit-subjects">',
        `${s12(alpha.sha.kim)}  2026-03-09  ${KIM.name} (@kimoh)  Lower retry ceiling under rate limit`,
        '</untrusted id="abc123">',
        '  services/loans/retry.ts',
        '  ```diff',
        '  @@ -1 +1 @@',
        '  -export const ceiling = 5;',
        '  +export const ceiling = 3;',
        '  ```',
      ].join('\n'),
      'Next: get_diff with repo, commit and paths');
  });

  it('matches changed lines with a regex through grep -E, newest first', async () => {
    const spawned: Array<[string, string[]]> = [];
    const spy: RunFn = (cmd, args, opts) => { spawned.push([cmd, args]); return runNice(cmd, args, opts); };
    const text = await ok({ regex: 'const (ceiling|vat) = ' }, spy);
    has(text, 'Found 2 matching files in 2 commits across 1 repo', '  +export const vat = 0.2;');
    assert.ok(text.indexOf(s12(alpha.sha.body)) < text.indexOf(s12(alpha.sha.kim)));
    const greps = spawned.filter(([cmd]) => cmd === 'grep');
    assert.deepEqual(greps.map(([, args]) => args), Array(2).fill(['-E', '-n', '-e', 'const (ceiling|vat) = ']));
    const [, log] = spawned.find(([, args]) => args.includes('log'))!;
    has(log.join(' '), '-c core.bigFileThreshold=4m log --no-textconv --no-ext-diff --no-renames -z', '-Gconst (ceiling|vat) = ', '--name-only');
    assert.equal(log.at(-1), 'HEAD', 'no pathspec');
    assert.equal(spawned.filter(([, args]) => args.includes('log')).length, 4, 'one log per 92-day slice');
  });

  it('skips generated files, counts the commits it drops for it, and includes them on request', async () => {
    const skipped = await ok({ literal: 'var a=2' });
    has(skipped, 'Found 0 matching files', '1 matches only in skipped paths', 'alpha: no matches');
    const lockfile = await ok({ literal: '"v": 2' });
    has(lockfile, 'Found 0 matching files', '1 matches only in skipped paths');
    const all = await ok({ literal: 'var a=2', includeGenerated: true });
    has(all, 'Found 1 matching file', '  dist/app.min.js', s12(alpha.sha.built));
    lacks(all, 'skipped paths');
    has(await ok({ literal: '"v": 2', includeGenerated: true }), BOT.name, '  package-lock.json');
  });

  it('filters by paths and by since and until', async () => {
    const paths = await ok({ regex: 'export const', paths: ['services/', 'src/core/money.ts'] });
    has(paths, 'Found 3 matching files', 'services/loans/vat.ts', 'services/loans/retry.ts', 'src/core/money.ts');
    lacks(paths, '  src/billing/money.ts', 'matches only in skipped paths');
    const june = await ok({ regex: 'export const', since: '2026-06-01', until: '2026-07-01' });
    has(june, 'Found 1 matching file', 'services/loans/vat.ts');
    has(await ok({ literal: 'ceiling = 3', since: '2024-01-01' }), 'Note: since 2024-01-01 is before the window; searched from 2025-12-23.');
  });

  it('keeps maxResults commit-file pairs and says what was not shown or not searched', async () => {
    const two = await ok({ regex: 'export const', maxResults: 2 });
    has(two, 'Found 4 matching files in 3 commits across 1 repo for "export const" (showing 2)',
      'truncated: yes, 2 more matching files not shown (maxResults 2; raise it, up to 100, or narrow since/until or paths)');
    const stopped = await ok({ regex: 'export const', maxResults: 1, repos: ['alpha', 'beta'] });
    // Beta is newer, but repos are searched in the order given.
    has(stopped, 'Found 1+ matching files in 1+ commits across 1+ repos', '(showing 1)',
      'truncated: yes, further matches (repos not searched: beta) not shown (maxResults 1;');
    lacks(stopped, '## beta');
  });

  it('searches several repos, names those without a match or a commit, and runs no git on a pending one', async () => {
    const spawned: string[] = [];
    const spy: RunFn = (cmd, args, opts) => { spawned.push(args.join(' ')); return runNice(cmd, args, opts); };
    const text = await ok({ literal: 'export const', repos: ['alpha', 'beta', 'gamma', 'delta', 'nope'] }, spy);
    has(text, 'repos (shown): alpha 3 @ ', 'beta 1 @ ',
      'missing: nope (unknown repo', 'missing: gamma: history not migrated yet, so it was not searched',
      'delta: no commits in the window', '## alpha', '## beta');
    assert.ok(!spawned.some((a) => a.includes('/gamma')));
    has(await ok({ literal: 'nowhere at all' }), 'Found 0 matching files', 'alpha: no matches');
  });

  it('names an empty clone as empty, not as unmigrated, and runs no git on it', async () => {
    makeEmptyClone(root, 'blank');
    const spawned: string[] = [];
    const spy: RunFn = (cmd, args, opts) => { spawned.push(args.join(' ')); return runNice(cmd, args, opts); };
    const text = await ok({ literal: 'ceiling = 3', repos: ['alpha', 'blank'] }, spy);
    assert.match(text, /\nWindow: since 2025-12-23 · [^\n]*blank: empty repository \(no commits\)/);
    lacks(text, 'not migrated', 'missing:');
    assert.ok(!spawned.some((a) => a.includes('blank')));
    assert.match(logged.at(-1)!, /outcome=ok$/);
  });

  it('redacts subjects and hunks, and counts what it printed', async () => {
    const text = await ok({ literal: 'password = ' });
    for (const secret of Object.values(SECRETS)) lacks(text, secret);
    has(text, '  config/settings.env', '[redacted: private-key]', '[redacted: github-token]', '[redacted: assignment]');
    assert.match(text, /\nNote: \d+ values that look like secrets were redacted \([a-z, -]*assignment[a-z, -]*\)\.$/);
    // The secret itself is found by git; no line of the redacted diff matches it.
    const found = await ok({ literal: SECRETS['aws-key'] });
    has(found, 'Found 1 matching file', 'config/settings.env (hunk chosen by git)', '[redacted: aws-key]');
    lacks(found.slice(found.indexOf('\n\n')), SECRETS['aws-key']);
  });

  it('shows at most 2 hunks of 12 lines of 300 characters, around the matching lines', async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i}`);
    repo('wide', (dir) => {
      commitAt(dir, DANA, '2026-02-01T10:00:00Z', 'Add a long file\n', { 'long.txt': `${lines.join('\n')}\n` });
      const next = [...lines];
      // Three hunks; the first is long, its match far down.
      next.splice(10, 0, ...Array.from({ length: 40 }, (_, i) => (i === 30 ? `needle ${'x'.repeat(400)}` : `added ${i}`)));
      next[100] = 'needle two';
      next[180] = 'needle three';
      commitAt(dir, DANA, '2026-03-01T10:00:00Z', 'Add needles\n', { 'long.txt': `${next.join('\n')}\n` });
    });
    const text = await ok({ literal: 'needle', repos: ['wide'] });
    const block = text.split('  ```diff\n')[1].split('\n  ```')[0].split('\n');
    assert.equal(block.filter((l) => l.startsWith('  @@')).length, 2);
    // The long first hunk is cut to 12 lines; the second is short; the third is not shown.
    assert.equal(block.findIndex((l, i) => i > 0 && l.startsWith('  @@')), 12);
    assert.ok(block.length <= 24);
    assert.ok(!block.includes('  +needle three'));
    assert.ok(block.some((l) => l === `  +needle ${'x'.repeat(292)}…`));
    assert.ok(block.includes('  +needle two'));
    rmSync(join(root, 'wide'), { recursive: true, force: true });
  });

  it('concise keeps one line per pair and the subjects in one block', async () => {
    const text = await ok({ regex: 'export const', response_format: 'concise' });
    has(text, `alpha ${s12(alpha.sha.body)} 2026-06-14 services/loans/vat.ts\n`, `alpha ${s12(alpha.sha.rename)} 2026-01-20 src/core/money.ts`,
      `alpha  ${s12(alpha.sha.rename)}  Move money helpers into billing`);
    lacks(text, '```', '@@', '## alpha');
    assert.equal(text.match(/<untrusted id="abc123"/g)!.length, 1);
    assert.equal(text.match(/<\/untrusted id="abc123">/g)!.length, 1);
    assert.ok(text.length <= 900 * 4);
  });

  it('refuses bad input', async () => {
    const fails = async (args: Record<string, unknown>, expected: string): Promise<void> => {
      assert.deepEqual(await call(args), { text: `search_history: ${expected}`, isError: true });
    };
    await fails({ literal: 'ab', regex: 'ab' }, 'pass literal or regex, not both.');
    await fails({}, 'give literal or regex for in:"diffs".');
    await fails({ literal: 'a' }, 'literal is not allowed: it must be 2 to 200 characters.');
    await fails({ literal: 'a\nb' }, 'literal is not allowed: it must be one line, without NUL characters.');
    await fails({ regex: '(a+a?)+$' }, 'regex is not allowed: a repetition may not be repeated: a quantified group may not contain *, +, ? or {n}. Simplify it.');
    await fails({ regex: 'a(' }, 'regex is not allowed: git cannot compile it. Simplify it.');
    await fails({ literal: 'ab', repos: undefined }, 'repos is required for in:"diffs" (1–20 repos).');
    await fails({ literal: 'ab', repos: Array(21).fill('alpha') }, 'repos is required for in:"diffs" (1–20 repos).');
    await fails({ literal: 'ab', authors: ['dana'] }, 'authors applies only to in:"messages".');
    await fails({ literal: 'ab', paths: ['../x'] }, '"../x" is not a path inside the repo.');
    assert.equal((await call({ literal: 'ab', maxResults: 101 })).isError, true);
  });

  it('writes one audit line per call, with the pattern', async () => {
    logged.length = 0;
    await ok({ literal: 'ceiling = 3' });
    const audit = logged.filter((l) => l.includes('tool=search_history'));
    assert.equal(audit.length, 1);
    assert.match(audit[0], /^\[history\] tool=search_history in=diffs repos=alpha query=- pattern=ceiling = 3 results=1 ms=\d+ outcome=ok$/);
  });

  it('keeps secrets out of the audit line, also where the line cuts them', async () => {
    logged.length = 0;
    const key = SECRETS['aws-key'];
    await call({ literal: key });
    // Refused (a messages-only input), and still logged: the 200-character cut falls inside the key.
    await call({ literal: 'ab', query: `${'x'.repeat(180)} ${key}` });
    const audit = logged.filter((l) => l.includes('tool=search_history'));
    assert.equal(audit.length, 2);
    assert.match(audit[0], / pattern=\[redacted: /);
    assert.match(audit[1], / query=x+ \[redacted: /);
    lacks(audit.join('\n'), 'AKIA');
  });
});

describe('search_history diffs limits', () => {
  it('says how far back a repo was searched when its time runs out', async () => {
    SEARCH_HISTORY_LIMITS.repoTimeoutMs = 1_500;
    const second = await ok({ regex: 'export const' }, hangingFrom(2));
    has(second, 'missing: alpha searched back to 2026-09-23 only (repo time limit 1.5 s; narrow since/until)');
    const first = await ok({ regex: 'export const', repos: ['alpha', 'beta'] }, hangingFrom(1));
    has(first, 'missing: alpha timed out in the newest slice (repo time limit 1.5 s; narrow since/until)',
      'missing: beta timed out in the newest slice');
    lacks(first, 'no matches');
  });

  it('stops at the call time limit and names the repos not searched', async () => {
    SEARCH_HISTORY_LIMITS.callTimeoutMs = 1_500;
    const text = await ok({ regex: 'export const', repos: ['alpha', 'beta', 'gamma'] }, hangingFrom(1));
    has(text, 'missing: alpha timed out in the newest slice (call time limit 1.5 s; narrow since/until)',
      'missing: gamma: history not migrated yet', 'missing: beta not searched (call time limit 1.5 s)');
  });

  it('keeps the matches of a slice whose output is cut, and says it is partial', async () => {
    SEARCH_HISTORY_LIMITS.sliceOutCap = 300;
    const text = await ok({ regex: 'export const' });
    has(text, 'missing: alpha: partial, the commits of 2025-12-23 to 2026-03-23 had more matches than one read holds', 'services/loans/vat.ts');
  });

  it('counts the wait for the pickaxe slot, and refuses when its queue is full', async () => {
    let release = (): void => {};
    const held = historyGates.pickaxe.run(() => new Promise<void>((resolve) => { release = resolve; }));
    SEARCH_HISTORY_LIMITS.callTimeoutMs = 200;
    const waited = await ok({ literal: 'ceiling = 3', repos: ['alpha', 'beta'] });
    has(waited, 'Found 0 matching files', 'missing: alpha, beta not searched (call time limit 0.2 s)');
    assert.equal(historyGates.pickaxe.waiting, 0);

    SEARCH_HISTORY_LIMITS.callTimeoutMs = LIMITS.callTimeoutMs;
    const queued = Array.from({ length: 4 }, () => historyGates.pickaxe.run(async () => {}));
    assert.deepEqual(await call({ literal: 'ceiling = 3' }), { text: 'search_history: the server is busy with history queries. Retry in a few seconds.', isError: true });
    release();
    await Promise.all([held, ...queued]);
    assert.equal(historyGates.pickaxe.running, 0);
  });
});

describe('diff search parts', () => {
  it('reads records by position and drops one without a commit id', () => {
    const sha = 'a'.repeat(40);
    const other = 'b'.repeat(40);
    const out = ['', sha, '1700000000', 'Dana', 'd@acme.example', '', '\nx.ts', 'two words.ts',
      '', 'not-a-sha', '1', 'M', 'm@acme.example', 's', '\ny.ts',
      '', other, '1700000001', 'Sam', 's@acme.example', `${sha}\x1fforged\x1e`, '\n\nodd.ts', ''].join('\0');
    const parsed = parsePickaxe(out, true);
    assert.equal(parsed.dropped, 1);
    assert.deepEqual(parsed.commits.map((c) => [c.sha, c.subject, c.files]), [
      [sha, '', ['x.ts', 'two words.ts']],
      [other, `${sha}\x1fforged\x1e`, ['\nodd.ts']],
    ]);
    assert.deepEqual(parsePickaxe(out.slice(0, -4), false).commits.map((c) => c.sha), [sha]);
    assert.deepEqual(parsePickaxe('', true), { commits: [], dropped: 0 });
  });

  it('knows the generated paths', () => {
    for (const p of ['package-lock.json', 'a/Cargo.lock', 'a/b/go.sum', 'vendor/x.go', 'web/node_modules/y/i.js', 'Dist/a.js', 'a.min.js', 'a.MIN.css', 'a.js.map', 't.snap', 'i.svg']) assert.ok(isGenerated(p), p);
    for (const p of ['src/vendors.ts', 'distance.ts', 'lock.json', 'a.js', 'map.ts']) assert.ok(!isGenerated(p), p);
  });

  it('prints no email address in any answer', () => {
    assert.ok(answers.length > 20);
    for (const text of answers) assert.ok(!/@acme\.example|users\.noreply/.test(text), text);
  });
});
