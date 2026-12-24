/**
 * search_history in:"diffs" under load, in one process as one server worker
 * runs it: slow diff searches beside get_blame, and a hostile regex beside a
 * health check. git does the searching in its own processes.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

import type { ServerContext } from '../server.js';
import { handleHistoryTool } from '../tools/history-tools.js';
import { SEARCH_HISTORY_LIMITS, handleSearchHistoryTool } from '../tools/search-history.js';
import { DANA, commitAt, gitIn, markReady } from './fixtures/history-repo.js';
import { tmp } from './_harness.js';

const ENV_KEYS = ['CODE_SEARCH_HISTORY_DAYS', 'CODE_SEARCH_FRESH_CLONES', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_FILE_TOOLS'];
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const LIMITS = { ...SEARCH_HISTORY_LIMITS };

let root: string;
const ctx = (): ServerContext => ({ projectName: 'load', directoryPath: root }) as ServerContext;

/** `commits` commits on main, a second apart and the newest now, `file` taking `versions` in turn. */
function imported(name: string, commits: number, file: string, versions: string[]): void {
  const dir = join(root, name);
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  const first = Math.floor(Date.now() / 1000) - commits;
  const stream = versions.map((text, i) => `blob\nmark :${i + 1}\ndata ${text.length}\n${text}\n`);
  for (let i = 0; i < commits; i++) {
    const message = `Change ${i}\n`;
    stream.push(`commit refs/heads/main\ncommitter Dana Lee <dana@acme.example> ${first + i} +0000\ndata ${message.length}\n${message}M 100644 :${(i % versions.length) + 1} ${file}\n\n`);
  }
  execFileSync('git', ['-C', dir, 'fast-import', '--quiet'], { input: stream.join('') });
  gitIn(dir, ['reset', '-q', '--hard']);
  markReady(dir);
}

const diffs = (repos: string[], regex: string) => handleSearchHistoryTool('search_history', { in: 'diffs', repos, regex }, ctx());

before(() => {
  root = tmp('dl-');
  process.env.CODE_SEARCH_HISTORY_DAYS = '365';
  process.env.CODE_SEARCH_FRESH_CLONES = '1';
  process.env.CODE_SEARCH_FILE_TOOLS = '1';
  process.env.CODE_SEARCH_SOURCES_DIR = root;
  const ledger = (state: string): string => Array.from({ length: 5_000 }, (_, i) => `entry ${i} of the lending ledger is ${state}\n`).join('');
  imported('ledger', 2_500, 'ledger.txt', [ledger('open'), ledger('repaid')]);
  const long = (end: string): string => `${'a'.repeat(5_000)}${end}\n`.repeat(200);
  imported('long', 20, 'long.txt', [long('c'), long('d')]);
  const desk = join(root, 'desk');
  mkdirSync(desk);
  gitIn(desk, ['init', '-q', '-b', 'main']);
  commitAt(desk, DANA, new Date(Date.now() - 86_400_000).toISOString(), 'Add the desk\n', { 'desk.ts': 'export const desk = 1;\n'.repeat(200) });
  markReady(desk);
});

after(() => {
  Object.assign(SEARCH_HISTORY_LIMITS, LIMITS);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('diff search under load', () => {
  it('keeps get_blame under 1 s (p95) beside two slow diff searches', { timeout: 180_000 }, async () => {
    let running = true;
    const started = Date.now();
    const searches = Promise.all([diffs(['ledger'], 'zebra[0-9]+'), diffs(['ledger'], 'quokka[0-9]+')]).finally(() => { running = false; });
    const times: number[] = [];
    while (running) {
      const asked = performance.now();
      const r = await handleHistoryTool('get_blame', { repo: 'desk', path: 'desk.ts' }, ctx());
      assert.notEqual(r!.isError, true, r!.content[0].text);
      times.push(performance.now() - asked);
    }
    for (const r of await searches) assert.notEqual(r!.isError, true);
    assert.ok(Date.now() - started > 3_000, 'the diff searches were not slow');
    assert.ok(times.length >= 20, `only ${times.length} blames ran`);
    const p95 = times.sort((a, b) => a - b)[Math.floor(times.length * 0.95)];
    assert.ok(p95 < 1_000, `blame p95 ${p95.toFixed(0)} ms`);
  });

  it('answers /health within 1 s throughout a hostile regex', { timeout: 180_000 }, async () => {
    SEARCH_HISTORY_LIMITS.repoTimeoutMs = 8_000;
    const server: Server = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
    let running = true;
    const search = diffs(['long'], '(a|a|aa)*(a|a)*b$').finally(() => { running = false; });
    let slowest = 0;
    let asked = 0;
    while (running) {
      const at = performance.now();
      await new Promise((r) => setTimeout(r, 20));
      await (await fetch(url)).text();
      slowest = Math.max(slowest, performance.now() - at - 20);
      asked++;
    }
    const r = await search;
    server.closeAllConnections();
    server.close();
    assert.notEqual(r!.isError, true, r!.content[0].text);
    assert.ok(asked > 0);
    assert.ok(slowest < 1_000, `/health took ${slowest.toFixed(0)} ms`);
  });
});
