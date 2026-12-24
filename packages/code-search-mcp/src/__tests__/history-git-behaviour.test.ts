/**
 * The git behaviours the history store relies on, replayed with file://
 * remotes on the git in PATH (CI also runs this file on the distro git of the
 * production image's base). Each case names its entry in the design (G1–G14).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { tmp } from './_harness.js';

let dir: string;
before(() => { dir = tmp('hg-'); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

const ENV = {
  ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Sam Roe', GIT_AUTHOR_EMAIL: 'sam@acme.example', GIT_COMMITTER_NAME: 'Sam Roe', GIT_COMMITTER_EMAIL: 'sam@acme.example',
};
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function gitAt(cwd: string, date: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { env: { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function put(work: string, files: Record<string, string>): void {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(work, p)), { recursive: true });
    writeFileSync(join(work, p), c);
  }
}
function commit(work: string, date: string, files: Record<string, string>, message = 'change'): string {
  put(work, files);
  gitAt(work, date, 'add', '-A');
  gitAt(work, date, 'commit', '-q', '-m', message);
  return git(work, 'rev-parse', 'HEAD').trim();
}
let n = 0;
/** A work tree with `commits` dated commits on main and a bare origin of it. */
function origin(commits: number, branch = 'main'): { work: string; bare: string; url: string } {
  const id = `r${n++}`;
  const work = join(dir, id, 'work');
  const bare = join(dir, id, 'origin.git');
  mkdirSync(work, { recursive: true });
  git(work, 'init', '-q', '-b', branch);
  for (let i = 0; i < commits; i++) commit(work, `2026-01-${String(1 + (i % 28)).padStart(2, '0')}T10:${String(i % 60).padStart(2, '0')}:00Z`, { 'a.txt': `v${i}\n` });
  git(dir, 'init', '-q', '--bare', '-b', branch, bare);
  git(bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(work, 'remote', 'add', 'origin', bare);
  if (commits > 0) git(work, 'push', '-q', 'origin', branch);
  return { work, bare, url: `file://${bare}` };
}
const push = (work: string, force = false): void => { git(work, 'push', '-q', ...(force ? ['--force'] : []), 'origin', 'HEAD'); };
const count = (d: string): number => Number(git(d, 'rev-list', '--count', 'HEAD').trim());
function fullClone(url: string, name: string): string {
  const d = join(dir, name);
  git(dir, 'clone', '-q', '--no-tags', '--single-branch', '--', url, d);
  return d;
}

describe('git behaviour the history store relies on (I1)', () => {
  it('G1: a full single-branch no-tags clone is not shallow', () => {
    const o = origin(12);
    git(o.work, 'tag', 'v1', 'HEAD~2');
    push(o.work);
    git(o.work, 'push', '-q', 'origin', 'v1');
    const d = fullClone(o.url, 'g1');
    assert.equal(count(d), 12);
    assert.equal(git(d, 'rev-parse', '--is-shallow-repository').trim(), 'false');
    assert.ok(!existsSync(join(d, '.git', 'shallow')));
    assert.equal(git(d, 'tag').trim(), '');
  });

  it('G2: fetch --depth=1 truncates a full clone and creates .git/shallow', () => {
    const o = origin(12);
    const d = fullClone(o.url, 'g2');
    const oid = commit(o.work, '2026-02-01T10:00:00Z', { 'a.txt': 'new\n' });
    push(o.work);
    git(d, 'fetch', '-q', '--depth=1', '--no-tags', '--', o.url, oid);
    git(d, 'checkout', '-q', '--force', '-B', 'main', oid);
    assert.equal(count(d), 1);
    assert.ok(existsSync(join(d, '.git', 'shallow')));
  });

  it('G3: an incremental fetch without depth keeps full history', () => {
    const o = origin(12);
    const d = fullClone(o.url, 'g3');
    const oid = commit(o.work, '2026-02-01T10:00:00Z', { 'a.txt': 'new\n' });
    push(o.work);
    git(d, 'fetch', '-q', '--no-tags', '--', o.url, oid);
    git(d, 'checkout', '-q', '--force', '-B', 'main', oid);
    assert.equal(count(d), 13);
    assert.equal(git(d, 'rev-parse', '--is-shallow-repository').trim(), 'false');
  });

  it('G4 and G6: a rewritten history is fetched whole; gc frees the old objects only without other refs and with reflogs expired', () => {
    const o = origin(12);
    const d = fullClone(o.url, 'g4');
    git(d, 'remote', 'remove', 'origin');
    const oldTip = git(d, 'rev-parse', 'HEAD').trim();
    // Rewrite every commit: a new root history of 12 commits.
    git(o.work, 'checkout', '-q', '--orphan', 'new');
    git(o.work, 'rm', '-rqf', '.');
    for (let i = 0; i < 12; i++) commit(o.work, `2026-03-${String(1 + i).padStart(2, '0')}T10:00:00Z`, { 'b.txt': `w${i}\n` });
    git(o.work, 'branch', '-M', 'main');
    push(o.work, true);
    const newTip = git(o.work, 'rev-parse', 'HEAD').trim();
    git(d, 'fetch', '-q', '--no-tags', '--', o.url, newTip);
    git(d, 'checkout', '-q', '--force', '-B', 'main', newTip);
    assert.equal(count(d), 12);
    git(d, 'tag', 'keep', oldTip);
    git(d, 'gc', '--quiet', '--prune=now');
    assert.equal(spawnSync('git', ['-C', d, 'cat-file', '-e', `${oldTip}^{commit}`]).status, 0, 'a tag keeps the old history');
    git(d, 'tag', '-d', 'keep');
    git(d, 'gc', '--quiet', '--prune=now');
    assert.equal(spawnSync('git', ['-C', d, 'cat-file', '-e', `${oldTip}^{commit}`]).status, 0, 'the reflog keeps it');
    git(d, 'reflog', 'expire', '--expire=now', '--all');
    git(d, 'gc', '--quiet', '--prune=now');
    assert.notEqual(spawnSync('git', ['-C', d, 'cat-file', '-e', `${oldTip}^{commit}`]).status, 0, 'freed');
  });

  it('G9: blame --since marks lines from before the date as boundary', () => {
    const o = origin(0);
    commit(o.work, '2025-01-10T10:00:00Z', { 'a.txt': 'old one\nold two\n' });
    commit(o.work, '2026-06-10T10:00:00Z', { 'a.txt': 'old one\nnew two\n' });
    const out = git(o.work, 'blame', '--porcelain', '--since=2026-06-01', 'HEAD', '--', 'a.txt');
    const blocks = out.split(/\n(?=[0-9a-f]{40} \d+ \d+)/);
    const line1 = blocks.find((b) => /\n\told one$/m.test(b))!;
    const line2 = blocks.find((b) => /\n\tnew two$/m.test(b))!;
    assert.match(line1, /^boundary$/m);
    assert.doesNotMatch(line2, /^boundary$/m);
  });

  it('G10: a plain :(exclude)**/x misses root files; :(exclude,glob)**/x matches them', () => {
    const o = origin(1);
    const c = commit(o.work, '2026-02-01T10:00:00Z', { 'package-lock.json': '{}\n' });
    const plain = git(o.work, 'log', '--format=%H', '--', '.', ':(exclude)**/package-lock.json').trim().split('\n');
    const glob = git(o.work, 'log', '--format=%H', '--', '.', ':(exclude,glob)**/package-lock.json').trim().split('\n');
    assert.ok(plain.includes(c));
    assert.ok(!glob.includes(c));
  });

  it('G11: a force-push of the tip is fetched by oid and checked out', () => {
    const o = origin(12);
    const d = fullClone(o.url, 'g11');
    git(o.work, 'reset', '-q', '--hard', 'HEAD~3');
    commit(o.work, '2026-02-01T10:00:00Z', { 'a.txt': 'x\n' });
    const oid = commit(o.work, '2026-02-02T10:00:00Z', { 'a.txt': 'y\n' });
    push(o.work, true);
    git(d, 'fetch', '-q', '--no-tags', '--', o.url, oid);
    git(d, 'checkout', '-q', '--force', '-B', 'main', oid);
    assert.equal(git(d, 'rev-parse', 'HEAD').trim(), oid);
    assert.equal(count(d), 11);
  });

  it('G12: a renamed default branch needs nothing: HEAD is fetched, checkout -B takes the new name', () => {
    const o = origin(5);
    const d = fullClone(o.url, 'g12');
    git(o.work, 'branch', '-M', 'trunk');
    const oid = commit(o.work, '2026-02-01T10:00:00Z', { 'a.txt': 'x\n' });
    git(o.work, 'push', '-q', 'origin', 'trunk');
    git(o.bare, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
    git(d, 'fetch', '-q', '--no-tags', '--', o.url, 'HEAD');
    assert.equal(git(d, 'rev-parse', 'FETCH_HEAD').trim(), oid);
    git(d, 'checkout', '-q', '--force', '-B', 'trunk', oid);
    assert.equal(count(d), 6);
  });

  it('G13: rev-parse --verify --quiet --end-of-options refuses an option-like name silently; log -z gives NUL separators', () => {
    const o = origin(3);
    const r = spawnSync('git', ['-C', o.work, 'rev-parse', '--verify', '--quiet', '--end-of-options', '--foo^{commit}'], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    const z = git(o.work, 'log', '-z', '--format=%H%x00%s', 'HEAD');
    const fields = z.split('\0').filter(Boolean);
    assert.equal(fields.length, 6);
    assert.ok(!z.includes('\n'));
  });

  it('G14: --shallow-since cuts mainline history at a merge of an old branch (why the store keeps full history)', () => {
    const o = origin(0);
    commit(o.work, '2024-12-01T10:00:00Z', { 'a.txt': 'base\n' });
    git(o.work, 'checkout', '-q', '-b', 'stale');
    commit(o.work, '2024-12-02T10:00:00Z', { 'stale.txt': 'old\n' });
    git(o.work, 'checkout', '-q', 'main');
    for (let i = 1; i <= 10; i++) commit(o.work, `2026-${String(i + 1).padStart(2, '0')}-10T10:00:00Z`, { 'a.txt': `v${i}\n` });
    gitAt(o.work, '2026-12-01T10:00:00Z', 'merge', '-q', '--no-ff', '-m', 'merge stale', 'stale');
    push(o.work);
    const cut = join(dir, 'g14-cut');
    git(dir, 'clone', '-q', '--no-tags', '--single-branch', '--shallow-since=2025-12-23', '--', o.url, cut);
    const full = fullClone(o.url, 'g14-full');
    const inWindow = (d: string): number => Number(git(d, 'rev-list', '--count', '--since=2025-12-23T00:00:00Z', 'HEAD').trim());
    assert.equal(inWindow(full), 11);
    assert.ok(inWindow(cut) < 11, `the shallow-since clone kept ${inWindow(cut)} of 11`);
  });
});
