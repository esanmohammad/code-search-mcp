/**
 * history/store.ts and the history parts of fresh/clone-versions.ts against
 * real git: the state of a clone, fetch arguments by state, migration to full
 * history (the merge-of-a-stale-branch case keeps every commit of the window),
 * failures and back-off, the disk guard, the per-cycle caps of the
 * clone-update CLI, maintenance gc, flag-off rollback, and the poller on a
 * migrated clone.
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';

import {
  FRESH_LIMITS, cloneUpdateMain, convertLayout, gcDue, migrateClone, readOrigin, updateClone, versionSeen,
  type MigrateSpec, type UpdateResult,
} from '../fresh/clone-versions.js';
import {
  DiskGuard, HISTORY_LIMITS, RECLAIM_FILE, historyOn, historyState, needBytes, readMarker, readMigrateState, resetHistoryWarnings,
  writeMarker, writeMigrateState,
  emptyMigrateState, type MigrateState,
} from '../history/store.js';
import { gitEnv, runNice, type RunFn } from '../git-exec.js';
import { GitHubClient } from '../github/client.js';
import { credentialsFromEnv } from '../github/credentials.js';
import { MergePoller } from '../fresh/poller.js';
import { startFakeGitHub } from './_github-fake.js';
import { cloneInto, commitPush, head, makeOrigin, serverUrlOf, write, type Origin } from './_fresh-fixture.js';
import { tmp } from './_harness.js';
import { git } from './_zoekt.js';

const DEFAULT_FRESH = { ...FRESH_LIMITS };
const DEFAULT_HISTORY = { ...HISTORY_LIMITS };
const ON = { CODE_SEARCH_HISTORY_DAYS: '365', CODE_SEARCH_FRESH_CLONES: '1' };
let dir: string;
let root: string;
let env: Record<string, string>;
const fetchUrl = (o: Origin): string => `${serverUrlOf(dir)}/${o.org}/${o.repo}.git`;

before(() => { dir = tmp('hs-'); });
after(() => { rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  Object.assign(FRESH_LIMITS, DEFAULT_FRESH);
  Object.assign(HISTORY_LIMITS, DEFAULT_HISTORY);
  versionSeen.clear();
  resetHistoryWarnings();
  for (const d of ['root', 'origins', 'work', 'data']) rmSync(join(dir, d), { recursive: true, force: true });
  root = join(dir, 'root');
  mkdirSync(root, { recursive: true });
  env = gitEnv({ home: join(dir, 'home'), serverUrl: serverUrlOf(dir), token: null });
});

/** git with fixed author and committer dates. */
function gitAt(cwd: string, date: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Dana Lee', GIT_AUTHOR_EMAIL: 'dana@acme.example', GIT_COMMITTER_NAME: 'Dana Lee', GIT_COMMITTER_EMAIL: 'dana@acme.example',
      GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
    },
  });
}

const cliEnv = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH, GITHUB_SERVER_URL: serverUrlOf(dir), CODE_SEARCH_DATA_DIR: join(dir, 'data'), ...ON, ...over,
});
const statePath = (): string => join(dir, 'data', 'history', 'migrate-state.json');
const state = (): MigrateState => JSON.parse(readFileSync(statePath(), 'utf-8')) as MigrateState;

async function cli(folders: string[], opts: { env?: NodeJS.ProcessEnv; args?: string[]; free?: number; run?: RunFn; now?: () => number; extra?: Record<string, unknown> } = {}) {
  const lines: string[] = [];
  const errs: string[] = [];
  const code = await cloneUpdateMain(['--root', root, ...(opts.args ?? [])], {
    stdin: Readable.from([folders.map((f) => `${f}\n`).join('')]),
    out: (l) => lines.push(l), err: (l) => errs.push(l),
    env: opts.env ?? cliEnv(), run: opts.run, now: opts.now,
    freeBytes: async () => opts.free ?? 500e9, foldNeedBytes: async () => null,
    ...opts.extra,
  });
  assert.equal(code, 0);
  return { by: Object.fromEntries(lines.map((l) => l.split('\t'))) as Record<string, string>, lines, errs };
}

/** A depth-1 versioned clone of a new origin `name`. */
async function pendingClone(name: string, files?: Record<string, string>): Promise<Origin> {
  const o = makeOrigin(dir, 'acme', name, files);
  cloneInto(root, name, o);
  await convertLayout(root);
  return o;
}

const migrateSpec = (o: Origin, over: Partial<MigrateSpec> = {}): MigrateSpec => ({ root, folder: o.repo, fetchUrl: fetchUrl(o), env, days: 365, ...over });
const count = (d: string, ...rest: string[]): number => Number(git(d, 'rev-list', '--count', ...rest, 'HEAD').trim());
const tmps = (folder: string): string[] => readdirSync(join(root, '.versions', folder)).filter((n) => n.startsWith('tmp-'));

/** Records every command run (and passes it to real processes unless `fake` answers). */
function spyRun(fake?: (cmd: string, args: string[]) => { code: number; stdout?: string; stderr: string } | null): { run: RunFn; calls: Array<{ cmd: string; args: string[] }> } {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const run: RunFn = async (cmd, args, o) => {
    calls.push({ cmd, args });
    const f = fake?.(cmd, args);
    if (f) return { code: f.code, stdout: f.stdout ?? '', stderr: f.stderr };
    return runNice(cmd, args, o);
  };
  return { run, calls };
}

describe('switches and state (U3)', () => {
  it('historyOn: positive days and fresh clones; one warning each otherwise', () => {
    const warns: string[] = [];
    const w = (l: string) => warns.push(l);
    assert.equal(historyOn(ON, w), true);
    assert.equal(historyOn({}, w), false);
    assert.equal(historyOn({ CODE_SEARCH_HISTORY_DAYS: '365' }, w), false);
    assert.equal(historyOn({ CODE_SEARCH_HISTORY_DAYS: '365' }, w), false);
    assert.equal(historyOn({ CODE_SEARCH_HISTORY_DAYS: '-3', CODE_SEARCH_FRESH_CLONES: '1' }, w), false);
    assert.equal(historyOn({ CODE_SEARCH_HISTORY_DAYS: '0', CODE_SEARCH_FRESH_CLONES: '1' }, w), false);
    assert.deepEqual(warns, [
      'WARN history needs CODE_SEARCH_FRESH_CLONES=1; history stays off',
      'WARN history: CODE_SEARCH_HISTORY_DAYS="-3" is not a positive integer; history stays off',
      'WARN history: CODE_SEARCH_HISTORY_DAYS="0" is not a positive integer; history stays off',
    ]);
  });

  it('ready needs the marker, its head = HEAD and no .git/shallow; otherwise pending; flag off is off', async () => {
    const o = await pendingClone('app');
    const d = join(root, 'app');
    assert.equal(await historyState(d, ON), 'pending', 'no marker');
    await migrateClone(migrateSpec(o));
    assert.equal(await historyState(d, ON), 'ready');
    assert.equal(await historyState(d, {}), 'off');
    const cur = realpathSync(d);
    const m = (await readMarker(cur))!;
    await writeMarker(cur, { ...m, head: 'f'.repeat(40) });
    assert.equal(await historyState(d, ON), 'pending', 'head mismatch');
    await writeMarker(cur, m);
    writeFileSync(join(cur, '.git', 'shallow'), `${m.head}\n`);
    assert.equal(await historyState(d, ON), 'pending', 'shallow');
    rmSync(join(cur, '.git', 'shallow'));
    rmSync(join(cur, '.git', 'code-search-history.json'));
    assert.equal(await historyState(d, ON), 'pending', 'marker gone');
  });
});

describe('fetch arguments by state (U2, U19)', () => {
  it('ready: no --depth and no --shallow-since, full history kept, marker follows HEAD (poller and sync)', async () => {
    const o = await pendingClone('app');
    await migrateClone(migrateSpec(o));
    const total = count(join(root, 'app'));
    const oid = commitPush(o, { 'a.txt': 'two\n' });
    const spy = spyRun();
    const r = await updateClone({ root, folder: 'app', oid, branch: 'main', fetchUrl: fetchUrl(o), env, run: spy.run, history: true });
    assert.equal(r.outcome, 'advanced');
    const fetches = spy.calls.filter((c) => c.args.includes('fetch'));
    assert.equal(fetches.length, 1);
    assert.ok(!fetches[0].args.some((a) => a.startsWith('--depth') || a.startsWith('--shallow')), fetches[0].args.join(' '));
    const d = join(root, 'app');
    assert.equal(count(d), total + 1);
    assert.equal(git(d, 'rev-parse', '--is-shallow-repository').trim(), 'false');
    assert.equal((await readMarker(realpathSync(d)))!.head, oid);
    assert.equal(await historyState(d, ON), 'ready');
    // Sync mode.
    const oid2 = commitPush(o, { 'a.txt': 'three\n' });
    const spy2 = spyRun();
    await updateClone({ root, folder: 'app', fetchUrl: fetchUrl(o), env, run: spy2.run, history: true });
    const f2 = spy2.calls.filter((c) => c.args.includes('fetch'));
    assert.ok(!f2.some((c) => c.args.some((a) => a.startsWith('--depth') || a.startsWith('--shallow'))));
    assert.equal(head(d), oid2);
    assert.equal(count(d), total + 2);
    assert.equal(await historyState(d, ON), 'ready');
  });

  it('pending: --depth=1 and the marker is dropped in the new version', async () => {
    const o = await pendingClone('app');
    await migrateClone(migrateSpec(o));
    const cur = realpathSync(join(root, 'app'));
    const m = (await readMarker(cur))!;
    await writeMarker(cur, { ...m, head: 'e'.repeat(40) });
    const oid = commitPush(o, { 'a.txt': 'two\n' });
    const spy = spyRun();
    await updateClone({ root, folder: 'app', oid, branch: 'main', fetchUrl: fetchUrl(o), env, run: spy.run, history: true });
    assert.ok(spy.calls.find((c) => c.args.includes('fetch'))!.args.includes('--depth=1'));
    assert.equal(await readMarker(realpathSync(join(root, 'app'))), null);
    assert.ok(existsSync(join(root, 'app', '.git', 'shallow')));
  });

  it('flag off: the commands are those of the previous release, byte for byte', async () => {
    const o = await pendingClone('app');
    const norm = (calls: Array<{ cmd: string; args: string[] }>, cur: string): string[] =>
      calls.map((c) => [c.cmd, ...c.args].join(' ').split(cur).join('<cur>').replace(/tmp-[0-9a-f]{12}/g, 'tmp-X'));
    const runOnce = async (history: boolean | undefined, mode: 'poller' | 'sync'): Promise<string[]> => {
      const oid = commitPush(o, { 'a.txt': `v ${randomBytes(4).toString('hex')}\n` });
      const cur = realpathSync(join(root, 'app'));
      const spy = spyRun();
      await updateClone({ root, folder: 'app', fetchUrl: fetchUrl(o), env, run: spy.run, history, ...(mode === 'poller' ? { oid, branch: 'main' } : {}) });
      return norm(spy.calls, cur).map((l) => l.split(oid).join('<oid>'));
    };
    const q = '-c gc.auto=0 -c maintenance.auto=false -c core.trustctime=false';
    const v = join(root, '.versions', 'app');
    const url = fetchUrl(o);
    const copy = [
      `cp -al <cur>/a.txt <cur>/src ${v}/tmp-X/`,
      `cp -a ${['config', 'description', 'HEAD', 'hooks', 'index', 'info', 'logs', 'packed-refs', 'refs', 'shallow'].map((n) => `<cur>/.git/${n}`).join(' ')} ${v}/tmp-X/.git/`,
      `cp -al <cur>/.git/objects ${v}/tmp-X/.git/`,
    ];
    const pollerWant = [
      ...copy,
      `git -C ${v}/tmp-X ${q} -c protocol.version=2 fetch --quiet --depth=1 --no-tags -- ${url} <oid>`,
      `git -C ${v}/tmp-X ${q} -c advice.detachedHead=false checkout --quiet --force -B main <oid>`,
      `git -C ${v}/tmp-X ${q} rev-parse HEAD`,
    ];
    for (const history of [undefined, false]) {
      const got = await runOnce(history, 'poller');
      // The .git entries copied depend on what git wrote; compare them as a set.
      assert.deepEqual(got.filter((l) => !l.startsWith('cp -a ')), pollerWant.filter((l) => !l.startsWith('cp -a ')));
      assert.equal(got.filter((l) => l.startsWith('cp -a ')).length, 1);
      const sync = await runOnce(history, 'sync');
      assert.deepEqual(sync.filter((l) => !l.startsWith('cp -a ')), [
        `git -C <cur> ls-remote -- ${url} HEAD`,
        ...copy.filter((l) => !l.startsWith('cp -a ')),
        `git -C ${v}/tmp-X ${q} fetch --quiet --depth=1 --no-tags -- ${url} HEAD`,
        `git -C ${v}/tmp-X ${q} reset --hard --quiet FETCH_HEAD`,
        `git -C ${v}/tmp-X ${q} rev-parse HEAD`,
      ]);
    }
    // A depth-1 clone stays without a reclaim note.
    assert.ok(!existsSync(join(root, 'app', '.git', RECLAIM_FILE)));
  });
});

describe('migrateClone (U4)', () => {
  it('full single-branch clone, marker head = HEAD, link switched, origin kept; a merge of a stale branch keeps every commit of the window', async () => {
    // Mainline: one old commit, a stale branch from 24 months ago, 10 commits in
    // the window, then a merge of the stale branch (the case where a
    // --shallow-since clone keeps only the merge).
    const work = join(dir, 'work', 'acme', 'app');
    mkdirSync(work, { recursive: true });
    gitAt(work, '2024-12-01T10:00:00Z', 'init', '-q', '-b', 'main');
    write(work, { 'a.txt': 'zero\n' });
    gitAt(work, '2024-12-01T10:00:00Z', 'add', '-A');
    gitAt(work, '2024-12-01T10:00:00Z', 'commit', '-q', '-m', 'base');
    gitAt(work, '2024-12-02T10:00:00Z', 'checkout', '-q', '-b', 'stale');
    write(work, { 'stale.txt': 'old\n' });
    gitAt(work, '2024-12-02T10:00:00Z', 'add', '-A');
    gitAt(work, '2024-12-02T10:00:00Z', 'commit', '-q', '-m', 'stale work');
    gitAt(work, '2024-12-02T10:00:00Z', 'checkout', '-q', 'main');
    for (let i = 1; i <= 10; i++) {
      const d = `2026-${String(i + 1).padStart(2, '0')}-10T10:00:00Z`;
      write(work, { 'a.txt': `v${i}\n` });
      gitAt(work, d, 'add', '-A');
      gitAt(work, d, 'commit', '-q', '-m', `change ${i}`);
    }
    gitAt(work, '2026-12-01T10:00:00Z', 'merge', '-q', '--no-ff', '-m', 'merge stale', 'stale');
    const bare = join(dir, 'origins', 'acme', 'app.git');
    mkdirSync(join(dir, 'origins', 'acme'), { recursive: true });
    git(dir, 'clone', '-q', '--bare', work, bare);
    git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(bare, 'tag', 'v1', 'HEAD~3');
    const o: Origin = { org: 'acme', repo: 'app', bare, work };
    cloneInto(root, 'app', o);
    await convertLayout(root);
    const before = realpathSync(join(root, 'app'));

    const r = await migrateClone(migrateSpec(o));
    assert.equal(r.outcome, 'same', 'same commit as the depth-1 clone');
    const d = join(root, 'app');
    assert.notEqual(realpathSync(d), before, 'link switched');
    assert.equal(git(d, 'rev-parse', '--is-shallow-repository').trim(), 'false');
    assert.ok(!existsSync(join(d, '.git', 'shallow')));
    const m = (await readMarker(realpathSync(d)))!;
    assert.equal(m.head, head(d));
    assert.equal(m.days, 365);
    assert.equal(count(d), count(bare), 'every commit');
    assert.equal(count(d, '--since=2025-12-23T00:00:00Z'), 11, '10 mainline commits and the merge');
    assert.equal(git(d, 'tag').trim(), '', 'no tags');
    assert.equal(git(d, 'for-each-ref', 'refs/remotes').trim(), '', 'no remote-tracking refs');
    assert.ok(!existsSync(join(d, '.git', 'refs', 'remotes', 'origin', 'HEAD')), 'no origin/HEAD left pointing at a removed ref');
    git(d, 'fsck', '--connectivity-only'); // throws on a broken ref
    assert.doesNotMatch(readFileSync(join(d, '.git', 'config'), 'utf-8'), /promisor|partialclone/, 'no promisor remote');
    assert.deepEqual(await readOrigin(d), { org: 'acme', repo: 'app' });
    assert.deepEqual(tmps('app'), []);
    assert.equal(await historyState(d, ON), 'ready');
  });

  it('an empty repo stays as it is (same, no marker, link unchanged)', async () => {
    const o = await pendingClone('e');
    const before = realpathSync(join(root, 'e'));
    rmSync(o.bare, { recursive: true });
    git(dir, 'init', '-q', '--bare', o.bare);
    const r = await migrateClone(migrateSpec(o));
    assert.equal(r.outcome, 'same');
    assert.equal(realpathSync(join(root, 'e')), before);
    assert.equal(await readMarker(before), null);
    assert.deepEqual(tmps('e'), []);
  });
});

describe('migration failures and back-off (U5)', () => {
  const failClone = (status: number) => (cmd: string, args: string[]) => (cmd === 'git' && args.includes('clone')
    ? { code: 128, stderr: `fatal: unable to access 'https://github.invalid/acme/x.git/': The requested URL returned error: ${status}` } : null);

  it('a failure leaves the link and no tmp; 3 in a row skip the folder for 24 h; it is retried after', async () => {
    const o = await pendingClone('app');
    const before = realpathSync(join(root, 'app'));
    await assert.rejects(migrateClone(migrateSpec(o, { run: spyRun(failClone(500)).run })), /returned error: 500/);
    assert.equal(realpathSync(join(root, 'app')), before);
    assert.deepEqual(tmps('app'), []);

    let clock = Date.parse('2026-12-23T10:00:00Z');
    for (let k = 1; k <= 3; k++) {
      const spy = spyRun(failClone(500));
      const { by } = await cli(['app'], { run: spy.run, now: () => clock, args: ['--cycle', `c${k}`] });
      assert.match(by.app, /^failed .*error: 500/);
      assert.equal(state().failing[0].failures, k);
      clock += 3_600_000;
    }
    const spy = spyRun(failClone(500));
    const { by } = await cli(['app'], { run: spy.run, now: () => clock, args: ['--cycle', 'c4'] });
    assert.equal(by.app, 'same', 'backed off: the usual update');
    assert.ok(!spy.calls.some((c) => c.args.includes('clone')));
    clock += 86_400_000;
    const ok = await cli(['app'], { now: () => clock, args: ['--cycle', 'c5'] });
    assert.equal(ok.by.app, 'same');
    assert.equal(await historyState(join(root, 'app'), ON), 'ready');
    assert.deepEqual(state().failing, []);
  });

  it('a 401 pauses the run\'s migrations (pauseReason auth) and is not counted', async () => {
    await pendingClone('a');
    await pendingClone('b');
    HISTORY_LIMITS.migrationConcurrency = 1;
    const spy = spyRun(failClone(401));
    const { by, errs } = await cli(['a', 'b'], { run: spy.run, args: ['--concurrency', '1'] });
    assert.equal(spy.calls.filter((c) => c.args.includes('clone')).length, 1, 'one attempt, then no more');
    assert.equal(Object.values(by).filter((v) => v.startsWith('failed')).length, 1);
    assert.equal(Object.values(by).filter((v) => v === 'same').length, 1, 'the other repo got its usual update');
    assert.equal(state().pauseReason, 'auth');
    assert.deepEqual(state().failing, []);
    assert.ok(errs.some((l) => l.startsWith('WARN history: migrating ') && l.includes('was refused')));
  });
});

describe('migration counts in the state file', () => {
  it('outcomes add up over cycles, and a new cycle keeps the last totals until its run ends', async () => {
    await pendingClone('a');
    await cli(['a'], { args: ['--cycle', 'c1'] });
    assert.deepEqual(state().migrations, { migrated: 1 });
    assert.deepEqual(state().totals, { ready: 1, pending: 0, empty: 0 });

    await pendingClone('b');
    const seen: MigrateState[] = [];
    await cli(['b'], {
      args: ['--cycle', 'c2'],
      extra: { migrateClone: async () => { seen.push(state()); throw new Error('boom'); } },
    });
    assert.deepEqual(state().migrations, { migrated: 1, failed: 1 });
    assert.equal(state().migratedThisCycle, 0);
    // What was on disk while c2 was running.
    assert.deepEqual(seen[0].totals, { ready: 1, pending: 0, empty: 0 });
    assert.notEqual(seen[0].lastRun, '');
  });
});

describe('disk guard (U6)', () => {
  it('needBytes = max(120e9, fold + 20e9); reservations add up', async () => {
    assert.equal(needBytes(null), 120e9);
    assert.equal(needBytes(50e9), 120e9);
    assert.equal(needBytes(110e9), 130e9);
    const g = (free: number, fold: number | null) => new DiskGuard({ path: dir, freeBytes: async () => free, foldNeedBytes: async () => fold });
    assert.equal(await g(119e9, null).reserve(0), null);
    assert.ok(await g(121e9, null).reserve(1e9));
    assert.equal(await g(125e9, 110e9).reserve(0), null);
    const guard = g(125e9, null);
    const r1 = await guard.reserve(3e9);
    assert.ok(r1);
    assert.equal(await guard.reserve(3e9), null, '125 − 3 − 3 < 120');
    r1();
    assert.ok(await guard.reserve(3e9));
  });

  it('the CLI skips migration and gc while short (one WARN per cycle) but still updates', async () => {
    const o = await pendingClone('app');
    const oid = commitPush(o, { 'a.txt': 'two\n' });
    const first = await cli(['app'], { free: 119e9, args: ['--cycle', 'c1'] });
    assert.equal(first.by.app, 'advanced');
    assert.equal(head(join(root, 'app')), oid);
    assert.equal(await historyState(join(root, 'app'), ON), 'pending');
    assert.deepEqual(first.errs.filter((l) => l.startsWith('WARN history')), [`WARN history: ${root} has 119.0 GB free (needs 120.0 GB); migration and gc paused`]);
    assert.equal(state().pauseReason, 'disk');
    assert.equal(state().freeBytes, 119e9);
    const second = await cli(['app'], { free: 119e9, args: ['--cycle', 'c1'] });
    assert.deepEqual(second.errs.filter((l) => l.startsWith('WARN history')), []);
    await cli(['app'], { free: 121e9, args: ['--cycle', 'c2'] });
    assert.equal(await historyState(join(root, 'app'), ON), 'ready');
  });
});

describe('per-cycle caps (U7)', () => {
  /** A fake pending versioned clone (no git needed: the update and migration are faked). */
  function fakeFolder(name: string): void {
    const v = join(root, '.versions', name, '1-aaaaaaaaaaaa');
    mkdirSync(join(v, '.git'), { recursive: true });
    writeFileSync(join(v, '.git', 'HEAD'), `${'a'.repeat(40)}\n`);
    writeFileSync(join(v, '.git', 'shallow'), `${'a'.repeat(40)}\n`);
    writeFileSync(join(v, '.git', 'config'), `[remote "origin"]\n\turl = https://github.com/acme/${name}.git\n`);
    symlinkSync(join('.versions', name, '1-aaaaaaaaaaaa'), join(root, name));
  }
  const fakeUpdate = async (): Promise<UpdateResult> => ({ outcome: 'same', from: '', to: '', version: '', copyMs: 0, fetchMs: 0 });
  function fakeMigrate(log: { order: string[]; active: number; max: number; at: number[] }, now: () => number, onStart?: () => void) {
    return async (spec: MigrateSpec): Promise<UpdateResult> => {
      log.order.push(spec.folder);
      log.at.push(now());
      log.active++;
      log.max = Math.max(log.max, log.active);
      onStart?.();
      await new Promise((r) => setTimeout(r, 2));
      const cur = realpathSync(join(root, spec.folder));
      rmSync(join(cur, '.git', 'shallow'));
      await writeMarker(cur, { v: 2, days: 365, head: 'a'.repeat(40), migratedAt: '', gcAt: new Date().toISOString() });
      log.active--;
      return { outcome: 'same', from: '', to: '', version: cur, copyMs: 0, fetchMs: 0 };
    };
  }

  it('two org runs of one cycle over 250 pending folders: 150 migrated, at most 4 at once, most recently pushed first', async () => {
    const names = Array.from({ length: 250 }, (_, i) => `r${String(i).padStart(3, '0')}`);
    for (const n of names) fakeFolder(n);
    // pushedAt: a fixed shuffle, so stdin order is not push order.
    const pushed = new Map(names.map((n, i) => [n, Date.parse('2026-01-01T00:00:00Z') + ((i * 7919) % 250) * 3_600_000]));
    writeFileSync(join(root, '.repo-meta.tsv'), names.map((n) => `${n}\tacme/${n}\t${new Date(pushed.get(n)!).toISOString()}\tPRIVATE\t10\n`).join(''));
    const log = { order: [] as string[], active: 0, max: 0, at: [] as number[] };
    const extra = { updateClone: fakeUpdate, migrateClone: fakeMigrate(log, Date.now) };
    const runA = names.slice(0, 125);
    const runB = names.slice(125);
    const a = await cli(runA, { args: ['--cycle', '2026-12-23T10:00:00Z'], extra });
    const b = await cli(runB, { args: ['--cycle', '2026-12-23T10:00:00Z'], extra });
    assert.equal(a.lines.length + b.lines.length, 250, 'one line per folder');
    assert.equal(log.order.length, 150);
    assert.ok(log.max <= 4 && log.max >= 2, `max at once ${log.max}`);
    const byPush = (xs: string[]) => [...xs].sort((x, y) => pushed.get(y)! - pushed.get(x)!);
    // Starts may interleave by up to the 4 slots; the set started is the top of the push order.
    assert.deepEqual(new Set(log.order.slice(0, 125)), new Set(byPush(runA)));
    assert.deepEqual(new Set(log.order.slice(125)), new Set(byPush(runB).slice(0, 25)));
    const s = state();
    assert.equal(s.migratedThisCycle, 150);
    assert.deepEqual(s.totals, { ready: 150, pending: 100, empty: 0 });
    // A new cycle starts counting again.
    await cli(runB, { args: ['--cycle', '2026-12-23T12:00:00Z'], extra });
    assert.equal(log.order.length, 250);
    assert.equal(state().migratedThisCycle, 100);
  });

  it('no migration starts more than 10 minutes after the run began (pauseReason time)', async () => {
    const names = Array.from({ length: 20 }, (_, i) => `c${i}`);
    for (const n of names) fakeFolder(n);
    HISTORY_LIMITS.migrationConcurrency = 1;
    let clock = Date.parse('2026-12-23T10:00:00Z');
    const t0 = clock;
    const log = { order: [] as string[], active: 0, max: 0, at: [] as number[] };
    const now = () => clock;
    const { by } = await cli(names, { now, args: ['--concurrency', '1'], extra: { updateClone: fakeUpdate, migrateClone: fakeMigrate(log, now, () => { clock += 240_000; }) } });
    assert.equal(log.order.length, 3, 'started at 0, 4 and 8 minutes');
    assert.ok(log.at.every((t) => t - t0 <= HISTORY_LIMITS.migrationStartCutoffMs));
    assert.equal(Object.keys(by).length, 20);
    assert.equal(state().pauseReason, 'time');
  });

  it('a migration that finds an empty repo behind a version with a commit: not migrated, not failing, tried again next run', async () => {
    const empty = ['e1', 'e2', 'e3'];
    const pending = ['p1', 'p2', 'p3', 'p4', 'p5'];
    for (const n of [...empty, ...pending]) fakeFolder(n);
    const log = { order: [] as string[], active: 0, max: 0, at: [] as number[] };
    const real = fakeMigrate(log, Date.now);
    const migrate = async (spec: MigrateSpec): Promise<UpdateResult> => {
      if (!empty.includes(spec.folder)) return real(spec);
      log.order.push(spec.folder);
      return { outcome: 'same', from: '', to: '', version: realpathSync(join(root, spec.folder)), copyMs: 0, fetchMs: 0, empty: true };
    };
    const extra = { updateClone: fakeUpdate, migrateClone: migrate };
    // An entry an earlier release left for e1, its back-off over: the run clears it.
    const lastTry = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await writeMigrateState(statePath(), {
      ...emptyMigrateState('e-0'), failing: [{ folder: 'e1', failures: 3, lastError: 'empty repository', lastTry }],
    });
    const first = await cli([...empty, ...pending], { args: ['--cycle', 'e-1'], extra });
    assert.equal(Object.keys(first.by).length, 8);
    const s = state();
    assert.equal(s.migratedThisCycle, 5);
    assert.equal(s.migrations?.migrated, 5);
    assert.deepEqual(s.totals, { ready: 5, pending: 3, empty: 0 });
    assert.deepEqual(s.failing, []);
    for (const f of empty) assert.ok(first.errs.includes(`[history] ${f} is empty; left as it is`));
    assert.ok(!first.errs.some((l) => /migrated e\d/.test(l)));
    // Next run (a new cycle): only the three are tried again, the migrated ones are ready.
    log.order.length = 0;
    await cli([...empty, ...pending], { args: ['--cycle', 'e-2'], extra });
    assert.deepEqual([...log.order].sort(), empty);
    assert.equal(state().migratedThisCycle, 0);
  });

  it('a clone another run migrated meanwhile is updated, not cloned again', async () => {
    fakeFolder('a');
    fakeFolder('b');
    const log = { order: [] as string[], active: 0, max: 0, at: [] as number[] };
    const real = fakeMigrate(log, Date.now);
    const updated: string[] = [];
    // Both are candidates when listed; while 'a' migrates, another run migrates 'b'.
    const migrate = async (spec: MigrateSpec): Promise<UpdateResult> => {
      const r = await real(spec);
      const other = realpathSync(join(root, 'b'));
      rmSync(join(other, '.git', 'shallow'), { force: true });
      await writeMarker(other, { v: 2, days: 365, head: 'a'.repeat(40), migratedAt: '', gcAt: new Date().toISOString() });
      return r;
    };
    const update = async (spec: { folder: string }): Promise<UpdateResult> => {
      updated.push(spec.folder);
      return fakeUpdate();
    };
    const { by } = await cli(['a', 'b'], { args: ['--concurrency', '1', '--cycle', 'r-1'], extra: { updateClone: update, migrateClone: migrate } });
    assert.deepEqual(log.order, ['a']);
    assert.deepEqual(updated, ['b']);
    assert.deepEqual(by, { a: 'same', b: 'same' });
    assert.equal(state().migratedThisCycle, 1);
  });
});

describe('maintenance does not wait for the gc slot', () => {
  it('8 workers, 8 gc-due folders, a gc of 1 s: one gc runs, every other update is printed before it ends', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `g${i}`);
    for (const name of names) {
      const v = join(root, '.versions', name, '1-aaaaaaaaaaaa');
      mkdirSync(join(v, '.git'), { recursive: true });
      writeFileSync(join(v, '.git', 'HEAD'), `${'a'.repeat(40)}\n`);
      writeFileSync(join(v, '.git', 'config'), `[remote "origin"]\n\turl = https://github.com/acme/${name}.git\n`);
      await writeMarker(v, { v: 2, days: 365, head: 'a'.repeat(40), migratedAt: '', gcAt: '2026-01-01T00:00:00Z' });
      symlinkSync(join('.versions', name, '1-aaaaaaaaaaaa'), join(root, name));
    }
    const gcs: Array<{ folder: string; start: number; end: number }> = [];
    const printed: number[] = [];
    const maintainClone = async (spec: { folder: string }): Promise<UpdateResult> => {
      const g = { folder: spec.folder, start: Date.now(), end: 0 };
      gcs.push(g);
      await new Promise((r) => setTimeout(r, 1000));
      g.end = Date.now();
      return { outcome: 'same', from: '', to: '', version: '', copyMs: 0, fetchMs: 0 };
    };
    const updateClone = async (): Promise<UpdateResult> => {
      await new Promise((r) => setTimeout(r, 5));
      return { outcome: 'same', from: '', to: '', version: '', copyMs: 0, fetchMs: 0 };
    };
    const lines: string[] = [];
    await cloneUpdateMain(['--root', root, '--concurrency', '8', '--cycle', 'gc-1'], {
      stdin: Readable.from([names.map((f) => `${f}\n`).join('')]),
      out: (l) => { lines.push(l); printed.push(Date.now()); }, err: () => {},
      env: cliEnv(), freeBytes: async () => 500e9, foldNeedBytes: async () => null,
      updateClone, maintainClone,
    });
    assert.equal(lines.length, 8);
    assert.equal(gcs.length, 1, 'the others try next cycle');
    assert.equal(printed.filter((t) => t < gcs[0].end).length, 7);
    assert.equal(state().gcThisCycle, 1);
  });
});

describe('maintenance gc (U8)', () => {
  async function migrated(name: string): Promise<{ o: Origin; d: string }> {
    const o = await pendingClone(name);
    await migrateClone(migrateSpec(o));
    for (let i = 0; i < 3; i++) commitPush(o, { 'a.txt': `${name} ${i}\n` });
    await updateClone({ root, folder: name, fetchUrl: fetchUrl(o), env, history: true });
    return { o, d: join(root, name) };
  }

  it('each trigger fires; reflogs expired; gcAt updated; the CLI prints same; capped per cycle', async () => {
    const { d } = await migrated('app');
    assert.equal(await gcDue(d, { env }), null, 'fresh marker, few objects');
    // gcAt older than 30 days.
    const cur = realpathSync(d);
    const m = (await readMarker(cur))!;
    await writeMarker(cur, { ...m, gcAt: '2026-10-01T00:00:00Z' });
    assert.match((await gcDue(d, { env }))!, /older than 30 days/);
    const reflogBefore = git(d, 'reflog', '--all').trim();
    assert.notEqual(reflogBefore, '');
    const { by, errs } = await cli(['app'], { args: ['--cycle', 'g1'] });
    assert.equal(by.app, 'same');
    const after = realpathSync(d);
    assert.notEqual(after, cur, 'a new version');
    assert.match(after, new RegExp(`/\\d+-${head(d).slice(0, 12)}$`));
    const m2 = (await readMarker(after))!;
    assert.ok(Date.now() - Date.parse(m2.gcAt) < 60_000);
    assert.equal(m2.head, head(d));
    assert.equal(git(d, 'reflog', '--all').trim(), '', 'reflogs expired');
    assert.equal(await historyState(d, ON), 'ready');
    assert.ok(errs.some((l) => l.startsWith('[history] gc app in ')));
    assert.equal(state().gcThisCycle, 1);
    assert.equal(await gcDue(d, { env }), null);
    // Loose objects.
    HISTORY_LIMITS.gcLooseObjects = 2;
    const loose = Array.from({ length: 3 }, (_, i) => execFileSync('git', ['-C', d, 'hash-object', '-w', '--stdin'], { input: `loose ${i}`, encoding: 'utf8' }).trim());
    assert.match((await gcDue(d, { env }))!, /loose objects/);
    HISTORY_LIMITS.gcLooseObjects = DEFAULT_HISTORY.gcLooseObjects;
    // Packs.
    HISTORY_LIMITS.gcPacks = 1;
    execFileSync('git', ['-C', d, 'pack-objects', '-q', join(realpathSync(d), '.git', 'objects', 'pack', 'pack')], { input: `${loose.join('\n')}\n` });
    assert.match((await gcDue(d, { env }))!, /packs/);
    // Cap: one gc per cycle.
    HISTORY_LIMITS.gcPerCycle = 1;
    const { d: d2 } = await migrated('lib');
    const m3 = (await readMarker(realpathSync(d2)))!;
    await writeMarker(realpathSync(d2), { ...m3, gcAt: '2026-10-01T00:00:00Z' });
    const v1 = realpathSync(d);
    const v2 = realpathSync(d2);
    await cli(['app', 'lib'], { args: ['--cycle', 'g2', '--concurrency', '1'] });
    assert.equal(state().gcThisCycle, 1);
    assert.equal([realpathSync(d) !== v1, realpathSync(d2) !== v2].filter(Boolean).length, 1);
  });
});

describe('flag-off rollback (I7)', () => {
  it('a depth-1 fetch truncates a full clone and drops the marker; the next sync reclaims at least 90% of the history pack bytes', async () => {
    const o = await pendingClone('app', { 'blob.bin': randomBytes(20_000).toString('base64') });
    for (let i = 0; i < 80; i++) commitPush(o, { 'blob.bin': randomBytes(20_000).toString('base64') });
    await migrateClone(migrateSpec(o));
    const packBytes = (d: string): number => {
      const p = join(realpathSync(d), '.git', 'objects', 'pack');
      return readdirSync(p).filter((n) => n.endsWith('.pack')).reduce((sum, n) => sum + statSync(join(p, n)).size, 0);
    };
    const d = join(root, 'app');
    const full = packBytes(d);
    assert.ok(full > 1_000_000, `history pack ${full}`);
    commitPush(o, { 'blob.bin': randomBytes(20_000).toString('base64') });
    const off = cliEnv({ CODE_SEARCH_HISTORY_DAYS: '' });
    const { by } = await cli(['app'], { env: off });
    assert.equal(by.app, 'advanced');
    assert.equal(count(d), 1);
    assert.equal(await readMarker(realpathSync(d)), null);
    assert.ok(!existsSync(join(d, '.git', RECLAIM_FILE)), 'reclaimed in the same run');
    const left = packBytes(d) + Number(/^size: (\d+)$/m.exec(git(d, 'count-objects', '-v'))?.[1] ?? 0) * 1024;
    assert.ok(left <= full * 0.1, `left ${left} of ${full}`);
    assert.equal(state().gcThisCycle, 1);
    assert.equal(git(d, 'status', '--porcelain'), '');
  });
});

describe('the poller on a migrated clone (I2)', () => {
  it('3 new upstream commits: +3 commits, not shallow, marker head updated, Zoekt re-indexed', async () => {
    const fake = await startFakeGitHub();
    const saved = { d: process.env.CODE_SEARCH_HISTORY_DAYS, f: process.env.CODE_SEARCH_FRESH_CLONES };
    process.env.CODE_SEARCH_HISTORY_DAYS = '365';
    process.env.CODE_SEARCH_FRESH_CLONES = '1';
    try {
      fake.acceptedTokens = new Set(['ghp_static']);
      const o = await pendingClone('app');
      await migrateClone(migrateSpec(o));
      const d = join(root, 'app');
      const n = count(d);
      let oid = '';
      for (let i = 0; i < 3; i++) oid = commitPush(o, { 'a.txt': `p${i}\n` });
      fake.graph.orgs.set('acme', [{ name: 'app', oid }]);
      const indexDir = join(dir, 'zoekt');
      mkdirSync(indexDir, { recursive: true });
      writeFileSync(join(indexDir, 'repos.tsv'), 'app\t7\tdeadbeef\t2097152\n');
      const served = new Map<string, string>([['app', 'old']]);
      const zoektRuns: string[][] = [];
      const run: RunFn = async (cmd, args, opt) => {
        if (cmd === 'stub-zoekt-git-index') {
          zoektRuns.push(args);
          served.set('app', head(args[args.length - 1]));
          return { code: 0, stdout: '', stderr: '' };
        }
        return runNice(cmd, args, opt);
      };
      const creds = credentialsFromEnv({ GITHUB_TOKEN: 'ghp_static' });
      const p = new MergePoller({
        root, orgs: ['acme'], intervalS: 120, client: new GitHubClient(creds, { apiUrl: fake.url }), creds, serverUrl: serverUrlOf(dir),
        zoekt: { indexDir, addr: '127.0.0.1:1', fileLimit: 2097152, bin: 'stub-zoekt-git-index' },
        listZoekt: async () => [...served].map(([folder, commit]) => ({ name: `github.com/acme/${folder}`, source: join(root, folder), commit })),
        run, isIndexing: () => false, onSwap: () => {}, sleep: async () => {}, log: () => {},
      });
      const r = await p.cycle('acme');
      assert.deepEqual(r.swapped, ['app']);
      assert.equal(head(d), oid);
      assert.equal(count(d), n + 3);
      assert.equal(git(d, 'rev-parse', '--is-shallow-repository').trim(), 'false');
      assert.equal((await readMarker(realpathSync(d)))!.head, oid);
      assert.equal(await historyState(d, ON), 'ready');
      assert.equal(zoektRuns.length, 1);
      assert.equal(served.get('app'), oid);
    } finally {
      await fake.close();
      if (saved.d === undefined) delete process.env.CODE_SEARCH_HISTORY_DAYS; else process.env.CODE_SEARCH_HISTORY_DAYS = saved.d;
      if (saved.f === undefined) delete process.env.CODE_SEARCH_FRESH_CLONES; else process.env.CODE_SEARCH_FRESH_CLONES = saved.f;
    }
  });
});

describe('clone-update over 20 repos, two org runs, one cycle (I3)', () => {
  it('existing outcome strings, the cap across runs, and a correct state file', async () => {
    HISTORY_LIMITS.migrationsPerCycle = 12;
    const names = Array.from({ length: 20 }, (_, i) => `p${i}`);
    const origins = new Map<string, Origin>();
    for (const n of names) origins.set(n, await pendingClone(n));
    const moved = commitPush(origins.get('p15')!, { 'a.txt': 'moved\n' });
    const a = await cli(names.slice(0, 10), { args: ['--cycle', 'cy1'] });
    const b = await cli(names.slice(10), { args: ['--cycle', 'cy1'] });
    const all = { ...a.by, ...b.by };
    assert.equal(Object.keys(all).length, 20);
    for (const v of Object.values(all)) assert.match(v, /^(advanced|same|skipped-locked|failed .+)$/);
    let ready = 0;
    for (const n of names) if (await historyState(join(root, n), ON) === 'ready') ready++;
    assert.equal(ready, 12);
    const s = state();
    assert.equal(s.cycle, 'cy1');
    assert.equal(s.migratedThisCycle, 12);
    assert.deepEqual(s.totals, { ready: 12, pending: 8, empty: 0 });
    assert.equal(s.pauseReason, null);
    assert.equal(s.freeBytes, 500e9);
    assert.equal(s.needBytes, 120e9);
    assert.ok(!Number.isNaN(Date.parse(s.lastRun)));
    assert.deepEqual((await readMigrateState(statePath()))!.failing, []);
    assert.equal(all.p15, 'advanced', 'a pending repo not migrated still gets its update');
    assert.equal(head(join(root, 'p15')), moved);
    assert.ok(a.errs.some((l) => /^\[history\] migrated p\d+ /.test(l)));
  });
});

describe('empty repos (no commit)', () => {
  const EMPTY_VERSION = '1-000000000000';
  const version = (name: string): string => basename(readlinkSync(join(root, name)));

  /** A versioned clone of a new origin `name` that has no commit; commitPush gives it its first. */
  async function emptyRepo(name: string): Promise<Origin> {
    const work = join(dir, 'work', 'acme', name);
    const bare = join(dir, 'origins', 'acme', `${name}.git`);
    mkdirSync(work, { recursive: true });
    mkdirSync(dirname(bare), { recursive: true });
    git(work, 'init', '-q', '-b', 'main');
    git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
    git(work, 'remote', 'add', 'origin', bare);
    const o = { org: 'acme', repo: name, bare, work };
    cloneInto(root, name, o);
    await convertLayout(root);
    return o;
  }

  it('one ready, one pending and one empty: each counted once; the empty one is updated, never cloned or failing', async () => {
    await pendingClone('shelf-api');
    const stuck = await pendingClone('loan-worker');
    const blank = await emptyRepo('catalogue');
    assert.equal(version('catalogue'), EMPTY_VERSION);
    const spy = spyRun((_cmd, args) => (args.includes('clone') && args.includes(fetchUrl(stuck)) ? { code: 128, stderr: 'fatal: early EOF' } : null));
    const r = await cli(['shelf-api', 'loan-worker', 'catalogue'], { run: spy.run });
    assert.deepEqual(state().totals, { ready: 1, pending: 1, empty: 1 });
    assert.deepEqual(state().failing.map((f) => f.folder), ['loan-worker']);
    const of = (verb: string): number => spy.calls.filter((c) => c.args.includes(verb) && c.args.includes(fetchUrl(blank))).length;
    assert.equal(of('clone'), 0, 'no migration tried');
    assert.equal(of('fetch'), 1, 'the usual update');
    assert.equal(r.by.catalogue, 'same');
    assert.equal(version('catalogue'), EMPTY_VERSION);
  });

  it('a failing entry an earlier release left for an empty repo is cleared; a failing repo with commits keeps its own', async () => {
    await emptyRepo('catalogue');
    await pendingClone('loan-worker');
    const lastTry = new Date().toISOString();
    const stuck = { folder: 'loan-worker', failures: 3, lastError: 'boom', lastTry };
    await writeMigrateState(statePath(), {
      ...emptyMigrateState('c0'), totals: { ready: 0, pending: 2 },
      failing: [{ folder: 'catalogue', failures: 3, lastError: 'empty repository', lastTry }, stuck],
    });
    await cli(['catalogue', 'loan-worker'], { args: ['--cycle', 'c1'] });
    assert.deepEqual(state().failing, [stuck]);
    assert.deepEqual(state().totals, { ready: 0, pending: 1, empty: 1 });
  });

  it('historyState is empty for it, by its link or its version directory; pending for any other unmigrated clone', async () => {
    await emptyRepo('catalogue');
    await pendingClone('shelf-api');
    const link = join(root, 'catalogue');
    assert.equal(await historyState(link, ON), 'empty');
    assert.equal(await historyState(realpathSync(link), ON), 'empty');
    assert.equal(await historyState(link, {}), 'off');
    assert.equal(await historyState(join(root, 'shelf-api'), ON), 'pending');
    assert.equal(await historyState(realpathSync(join(root, 'shelf-api')), ON), 'pending');
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    git(plain, 'init', '-q', '-b', 'main');
    assert.equal(await historyState(plain, ON), 'pending', 'a plain directory with no commits');
  });

  it('after its first commit the repo is updated, then migrated by the next run', async () => {
    const o = await emptyRepo('catalogue');
    await cli(['catalogue'], { args: ['--cycle', 'c1'] });
    assert.deepEqual(state().totals, { ready: 0, pending: 0, empty: 1 });

    const oid = commitPush(o, { 'a.txt': 'one\n' });
    const second = await cli(['catalogue'], { args: ['--cycle', 'c2'] });
    assert.equal(second.by.catalogue, 'advanced');
    assert.equal(version('catalogue'), `2-${oid.slice(0, 12)}`);
    assert.deepEqual(state().totals, { ready: 0, pending: 1, empty: 0 });

    await cli(['catalogue'], { args: ['--cycle', 'c3'] });
    assert.equal(await historyState(join(root, 'catalogue'), ON), 'ready');
    assert.equal(state().migratedThisCycle, 1);
    assert.deepEqual(state().totals, { ready: 1, pending: 0, empty: 0 });
    assert.deepEqual(state().failing, []);
  });
});
