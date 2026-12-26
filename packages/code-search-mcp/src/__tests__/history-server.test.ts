/**
 * The history tools in the served process: registration, the index_status
 * History line, the gauges and the commit-index child.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { superviseCommitIndex, type CommitIndexState } from '../server.js';
import { emptyMigrateState, writeMigrateState } from '../history/store.js';
import { markReady } from './fixtures/history-repo.js';
import { BIN, tmp, makeRepo, baseEnv, spawnProc, getJson, waitFor, exitWithin, type Proc } from './_harness.js';

const HISTORY_TOOLS = ['get_diff', 'get_blame', 'explain_history', 'search_history'];

let root: string;
before(() => { root = tmp('cs-hsrv-'); });
after(() => rmSync(root, { recursive: true, force: true }));

/** A served `--serve` process and an MCP client of it. */
async function serve(port: number, name: string, extra: Record<string, string>): Promise<{ p: Proc; mcp: Client; metrics: () => Promise<string>; call: (tool: string, args?: object) => Promise<string>; stop: () => Promise<void> }> {
  const base = `http://127.0.0.1:${port}`;
  const env = baseEnv({ home: join(root, name, 'home'), dataDir: join(root, name, 'data'), extra: { CODE_SEARCH_FILE_TOOLS: '1', ...extra } });
  const p = spawnProc(BIN.mcp, ['--serve', '--port', String(port)], env);
  await waitFor(async () => (await getJson(`${base}/health`)).status === 200, 20_000, `health\n${p.stderr()}`);
  const mcp = new Client({ name: 'history-server-test', version: '1.0.0' });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  return {
    p,
    mcp,
    metrics: async () => (await fetch(`${base}/metrics`)).text(),
    call: async (tool, args = {}) => ((await mcp.callTool({ name: tool, arguments: args as Record<string, unknown> })).content as Array<{ text: string }>)[0].text,
    stop: async () => {
      await mcp.close().catch(() => {});
      p.child.kill('SIGTERM');
      await exitWithin(p, 5_000);
    },
  };
}

/** Pids of `ppid`'s commit-index children. */
const writers = (ppid: number): number[] => execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n')
  .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
  .filter((m): m is RegExpExecArray => !!m && Number(m[2]) === ppid && /commit-index-child\.js/.test(m[3]))
  .map((m) => Number(m[1]));

describe('history on (cluster)', () => {
  let s: Awaited<ReturnType<typeof serve>>;

  before(async () => {
    const sources = join(root, 'sources');
    markReady(makeRepo(sources, 'library-catalogue', { 'src/lend.ts': 'export const lend = 1;\n' }));
    const data = join(root, 'on', 'data');
    mkdirSync(join(data, 'history'), { recursive: true });
    await writeMigrateState(join(data, 'history', 'migrate-state.json'), {
      ...emptyMigrateState('c1'),
      lastRun: '2026-12-23T10:00:00.000Z',
      migratedThisCycle: 37,
      totals: { ready: 1640, pending: 66 },
      failing: ['alpha', 'beta', 'gamma', 'delta'].map((folder) => ({ folder, failures: 1, lastError: 'x', lastTry: '2026-12-23T10:00:00.000Z' })),
      pauseReason: 'disk',
      migrations: { migrated: 37, failed: 4 },
      freeBytes: 112.4e9,
      needBytes: 120e9,
    });
    s = await serve(47690, 'on', {
      CODE_SEARCH_FRESH_CLONES: '1', CODE_SEARCH_HISTORY_DAYS: '365', CODE_SEARCH_WORKERS: '2', CODE_SEARCH_SOURCES_DIR: sources,
    });
  });
  after(() => s?.stop());

  it('lists the four tools and serves them', async () => {
    const names = (await s.mcp.listTools()).tools.map((t) => t.name);
    for (const tool of HISTORY_TOOLS) assert.ok(names.includes(tool), tool);
    await waitFor(async () => /init/.test(await s.call('search_history', { query: 'init' })), 20_000, `the commit index\n${s.p.stderr()}`);
    assert.match(await s.call('get_blame', { repo: 'library-catalogue', path: 'src/lend.ts' }), /Found 1 line run from 1 commit/);
  });

  it('index_status has the History line', async () => {
    let line = '';
    await waitFor(async () => {
      line = (await s.call('index_status')).split('\n').find((l) => l.startsWith('History:')) ?? '';
      return /last sync 2/.test(line);
    }, 20_000, 'the History line');
    assert.match(line, /^History: window since \d{4}-\d{2}-\d{2} · 1,640 of 1,706 repos ready, 66 pending · migration: 37 this cycle, 4 failing \(alpha, beta, gamma, …\), paused: disk \(112\.4 GB free, needs 120\.0 GB\) · commit index: 1 commits, last sync \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z, last error none$/);
  });

  it('a worker serves the gauges, the commit index\'s mirrored from the primary', async () => {
    await waitFor(async () => /^code_search_commit_index_repos 1$/m.test(await s.metrics()), 20_000, 'mirrored gauges');
    const out = await s.metrics();
    assert.match(out, /^code_search_history_repos\{state="ready"\} 1640$/m);
    assert.match(out, /^code_search_history_repos\{state="pending"\} 66$/m);
    assert.match(out, /^code_search_history_migrations_total\{outcome="migrated"\} 37$/m);
    assert.match(out, /^code_search_history_migrations_total\{outcome="failed"\} 4$/m);
    assert.match(out, /^code_search_data_free_bytes 112400000000$/m);
    assert.match(out, /^code_search_commit_index_last_sync_timestamp_seconds \d+/m);
    assert.match(out, /^code_search_commit_index_errors_total 0$/m);
  });

  /** The state file rewritten with these totals, as a later sync run would. */
  const synced = (totals: { ready: number; pending: number; empty?: number }): Promise<void> => writeMigrateState(
    join(root, 'on', 'data', 'history', 'migrate-state.json'), { ...emptyMigrateState('c2'), lastRun: '2026-12-23T12:00:00.000Z', totals });

  it('the History line counts empty repos apart; with none it is as without them', async () => {
    const line = async (totals: { ready: number; pending: number; empty?: number }): Promise<string> => {
      await synced(totals);
      const found = (await s.call('index_status')).split('\n').find((l) => l.startsWith('History:')) ?? '';
      return found.split(' · ')[1];
    };
    assert.equal(await line({ ready: 1200, pending: 30, empty: 1005 }), '1,200 of 1,230 repos ready, 30 pending (1,005 empty repos have no commits and are not counted)');
    assert.equal(await line({ ready: 1200, pending: 30, empty: 0 }), '1,200 of 1,230 repos ready, 30 pending');
    assert.equal(await line({ ready: 1200, pending: 30 }), '1,200 of 1,230 repos ready, 30 pending');
  });

  it('the repos gauge has an empty series', async () => {
    await synced({ ready: 1200, pending: 30, empty: 5 });
    assert.match(await s.metrics(), /^code_search_history_repos\{state="empty"\} 5$/m);
    await synced({ ready: 1200, pending: 30 });
    assert.match(await s.metrics(), /^code_search_history_repos\{state="empty"\} 0$/m);
  });

  it('a killed commit-index process is started again, and counted', async () => {
    const [pid] = writers(s.p.child.pid!);
    assert.ok(pid, 'one writer, forked by the primary');
    process.kill(pid, 'SIGKILL');
    await waitFor(() => writers(s.p.child.pid!).some((p) => p !== pid), 20_000, 'a new writer');
    await waitFor(async () => /^code_search_commit_index_errors_total 1$/m.test(await s.metrics()), 20_000, 'the exit counted');
  });
});

describe('the flag without fresh clones', () => {
  it('warns once and leaves tools, History line and gauges out', async () => {
    const s = await serve(47691, 'off', { CODE_SEARCH_HISTORY_DAYS: '365' });
    try {
      const names = (await s.mcp.listTools()).tools.map((t) => t.name);
      for (const tool of HISTORY_TOOLS) assert.ok(!names.includes(tool), tool);
      assert.doesNotMatch(await s.call('index_status'), /History:/);
      assert.doesNotMatch(await s.metrics(), /code_search_(history|commit_index|data_free)/);
      assert.equal(s.p.stderr().match(/history needs CODE_SEARCH_FRESH_CLONES=1/g)?.length, 1, s.p.stderr());
    } finally { await s.stop(); }
  });
});

describe('superviseCommitIndex', () => {
  it('restarts with a doubling wait, keeps the last sync, adds up errors and stops', async () => {
    const script = join(root, 'writer.mjs');
    writeFileSync(script, `
      import { appendFileSync, readFileSync } from 'node:fs';
      const log = ${JSON.stringify(join(root, 'starts'))};
      appendFileSync(log, Date.now() + '\\n');
      const nth = readFileSync(log, 'utf8').trim().split('\\n').length;
      const tick = nth === 1
        ? { type: 'commit-index', lastSyncAt: '2026-12-23T10:00:00Z', repos: 3, commits: 9, errors: 2 }
        : { type: 'commit-index', lastSyncAt: '', repos: 0, commits: 0, errors: 1 };
      process.send(tick, () => process.exit(1));
    `);
    const states: CommitIndexState[] = [];
    const sup = superviseCommitIndex(process.env, (x) => states.push(x), { script, backoff: { firstMs: 100, maxMs: 200, stableMs: 60_000 } });
    try {
      // Each run: its tick, then its exit counted.
      await waitFor(() => states.length >= 8, 20_000, 'four runs');
    } finally { sup.stop('SIGTERM'); }
    assert.deepEqual(states[7], { lastSyncAt: '2026-12-23T10:00:00Z', repos: 3, errors: 2 + 3 + 4 });
  });
});
