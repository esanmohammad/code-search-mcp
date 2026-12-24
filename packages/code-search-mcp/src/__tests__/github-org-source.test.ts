/**
 * The `github:<org>` source against real git over file:// origins: a refresh
 * picks up new commits and new repos, a failing repo never stops the others,
 * and the token reaches git only through the environment (an auth header for
 * the https server), never an argument, .git/config, an error or a log line.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { cloneOrUpdateOrg, listReposViaApi, type OrgRepo } from '../sources/github-org.js';
import { runNice, type RunFn, type RunOptions } from '../git-exec.js';
import { commitPush, head, makeOrigin, type Origin } from './_fresh-fixture.js';
import { tmp } from './_harness.js';
import { startFakeGitHub } from './_github-fake.js';

const TOKEN = 'ghs_s3cretT0kenValue1234567890';
const noCreds = { tokenFor: async () => null };
const repoOf = (o: Origin): OrgRepo => ({ name: o.repo, cloneUrl: `file://${o.bare}`, language: 'go' });

let dir: string;
before(() => { dir = tmp('gh-org-'); });
after(() => { rmSync(dir, { recursive: true, force: true }); });

describe('github: source refresh', () => {
  it('a new commit on the remote and a new repo appear after one refresh', async () => {
    const a = makeOrigin(dir, 'acme', 'api-a');
    const b = makeOrigin(dir, 'acme', 'api-b');
    const ws = join(dir, 'ws1');
    const repos = [repoOf(a), repoOf(b)];
    const logs: string[] = [];
    const sync = () => cloneOrUpdateOrg('acme', { workspacePath: ws, list: async () => repos, creds: noCreds, onProgress: (m) => logs.push(m) });

    assert.deepEqual((await sync()).map((r) => r.name), ['api-a', 'api-b']);
    assert.equal(head(join(ws, 'api-a')), head(a.work));

    const next = commitPush(a, { 'a.txt': 'two\n' });
    const c = makeOrigin(dir, 'acme', 'api-c');
    repos.push(repoOf(c));
    logs.length = 0;
    assert.deepEqual((await sync()).map((r) => r.name), ['api-a', 'api-b', 'api-c']);
    assert.equal(head(join(ws, 'api-a')), next);
    assert.equal(readFileSync(join(ws, 'api-a', 'a.txt'), 'utf8'), 'two\n');
    assert.equal(head(join(ws, 'api-c')), head(c.work));
    assert.ok(logs.some((l) => /1 cloned, 1 updated, 1 unchanged, 0 failed/.test(l)), logs.join('\n'));
  });

  it('a fetch or clone failure on one repo does not stop the others', async () => {
    const good = makeOrigin(dir, 'acme', 'good');
    const gone = makeOrigin(dir, 'acme', 'gone');
    const ws = join(dir, 'ws2');
    const repos = [repoOf(gone), { name: 'missing', cloneUrl: `file://${join(dir, 'origins', 'acme', 'missing.git')}`, language: '' }, repoOf(good)];
    const logs: string[] = [];
    const sync = () => cloneOrUpdateOrg('acme', { workspacePath: ws, list: async () => repos, creds: noCreds, onProgress: (m) => logs.push(m) });

    assert.deepEqual((await sync()).map((r) => r.name), ['gone', 'good'], 'the repo that cannot be cloned is left out');
    const before = head(join(ws, 'gone'));
    rmSync(gone.bare, { recursive: true, force: true });
    const next = commitPush(good, { 'a.txt': 'three\n' });
    logs.length = 0;
    assert.deepEqual((await sync()).map((r) => r.name), ['gone', 'good'], 'a clone whose update failed is kept as it was');
    assert.equal(head(join(ws, 'gone')), before);
    assert.equal(head(join(ws, 'good')), next);
    assert.ok(logs.some((l) => /gone — update failed/.test(l)), logs.join('\n'));
    assert.ok(logs.some((l) => /missing — clone failed/.test(l)), logs.join('\n'));
    assert.ok(logs.some((l) => /1 updated, 0 unchanged, 2 failed/.test(l)), logs.join('\n'));
  });

  it('a private-repo fetch sends the token as an auth header in git\'s environment only, and errors are redacted', async () => {
    const calls: Array<{ args: string[]; env: Record<string, string> }> = [];
    const failing: RunFn = async (_cmd, args, opts: RunOptions) => {
      calls.push({ args, env: opts.env });
      const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
      return { code: 128, stdout: '', stderr: `fatal: unable to access: Authorization: Basic ${b64} ${TOKEN}\nremote: Authentication failed` };
    };
    const logs: string[] = [];
    const out = await cloneOrUpdateOrg('acme', {
      workspacePath: join(dir, 'ws3'),
      list: async () => [{ name: 'private-api', cloneUrl: 'https://github.com/acme/private-api.git', language: '' }],
      creds: { tokenFor: async () => ({ token: TOKEN, fallback: false }) },
      serverUrl: 'https://github.com',
      run: failing,
      onProgress: (m) => logs.push(m),
    });
    assert.deepEqual(out, []);
    assert.equal(calls.length, 1);
    const { args, env } = calls[0];
    assert.equal(env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraHeader');
    assert.equal(env.GIT_CONFIG_VALUE_0, `Authorization: Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`);
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
    for (const secret of [TOKEN, b64]) {
      assert.ok(!args.join(' ').includes(secret), 'token in an argument');
      assert.ok(!logs.join('\n').includes(secret), 'token in a log line');
    }
    assert.ok(logs.some((l) => /private-api — clone failed: .*Authentication failed/.test(l)), logs.join('\n'));
  });

  it('a real clone and update with a token leave no token in .git/config', async () => {
    const o = makeOrigin(dir, 'acme', 'tok');
    const ws = join(dir, 'ws4');
    const envs: Array<Record<string, string>> = [];
    const spy: RunFn = (cmd, args, opts) => { envs.push(opts.env); return runNice(cmd, args, opts); };
    const sync = () => cloneOrUpdateOrg('acme', {
      workspacePath: ws, list: async () => [repoOf(o)], serverUrl: 'https://github.com', run: spy,
      creds: { tokenFor: async () => ({ token: TOKEN, fallback: false }) }, onProgress: () => {},
    });
    await sync();
    commitPush(o, { 'a.txt': 'four\n' });
    await sync();
    assert.equal(head(join(ws, 'tok')), head(o.work));
    assert.ok(envs.length >= 4 && envs.every((e) => e.GIT_CONFIG_VALUE_0?.startsWith('Authorization: Basic ')), 'every git call carries the header in its environment');
    const config = readFileSync(join(ws, 'tok', '.git', 'config'), 'utf8');
    assert.ok(!config.includes(TOKEN) && !/extraheader/i.test(config), config);
  });
});

describe('github: source listing past 500 repos', () => {
  it('the GitHub API lister pages through every repo, skipping archived ones', async () => {
    const fake = await startFakeGitHub();
    const prev = process.env.GITHUB_API_URL;
    process.env.GITHUB_API_URL = fake.url;
    const all = Array.from({ length: 1203 }, (_, i) => ({ name: `r${i}`, clone_url: `https://github.com/acme/r${i}.git`, language: 'Go', archived: i % 100 === 7 }));
    fake.intercept = (call) => {
      const u = new URL(call.url, fake.url);
      if (u.pathname !== '/orgs/acme/repos') return undefined;
      const page = Number(u.searchParams.get('page'));
      return { status: 200, body: all.slice((page - 1) * 100, page * 100) };
    };
    try {
      const repos = await listReposViaApi('acme', TOKEN);
      assert.equal(repos.length, 1203 - 12, "r7, r107, …, r1107 are archived");
      assert.equal(repos.at(-1)!.name, 'r1202');
      assert.equal(fake.count('/orgs/acme/repos'), 13, 'stops after the short last page');
    } finally {
      if (prev === undefined) delete process.env.GITHUB_API_URL; else process.env.GITHUB_API_URL = prev;
      await fake.close();
    }
  });

  it('the glob filter sees every listed repo, and a configured cap is logged when hit', async () => {
    const origins = ['api-x', 'api-y', 'api-z'].map((n) => makeOrigin(dir, 'acme', n));
    const listed: OrgRepo[] = [
      ...Array.from({ length: 600 }, (_, i) => ({ name: `lib-${i}`, cloneUrl: 'file:///nowhere.git', language: '' })),
      ...origins.map(repoOf),
    ];
    const logs: string[] = [];
    const out = await cloneOrUpdateOrg('acme', {
      workspacePath: join(dir, 'ws5'), pattern: 'API-*', list: async () => listed, creds: noCreds, onProgress: (m) => logs.push(m),
    });
    assert.deepEqual(out.map((r) => r.name), ['api-x', 'api-y', 'api-z']);
    assert.ok(logs.some((l) => l === 'Listed 603 repos via GitHub API; kept 3 matching "API-*"'), logs.join('\n'));
    assert.ok(!logs.some((l) => /WARN/.test(l)), 'no cap, no warning');

    logs.length = 0;
    const capped = await cloneOrUpdateOrg('acme', {
      workspacePath: join(dir, 'ws5'), pattern: 'api-*', maxRepos: 2, list: async () => listed, creds: noCreds, onProgress: (m) => logs.push(m),
    });
    assert.deepEqual(capped.map((r) => r.name), ['api-x', 'api-y']);
    assert.ok(logs.some((l) => l === 'WARN kept the first 2 of 3 repos (CODE_SEARCH_GITHUB_MAX_REPOS=2); the other 1 are not cloned'), logs.join('\n'));
  });
});
