/**
 * The commit index under load: the writer in its own process, four reader
 * processes beside it, and this process (the server's primary, which holds the
 * grep slots) doing none of the writing.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CommitIndexTick } from '../history/commit-index-child.js';
import { ConcurrencyGate } from '../zoekt/gate.js';
import { commitAt, DANA, markReady } from './fixtures/history-repo.js';
import { tmp } from './_harness.js';

const COMMITS = 100_000;
const dist = (p: string): string => new URL(`../${p}`, import.meta.url).href;
const children: ChildProcess[] = [];
let base: string;
let root: string;

/** `count` commits on main, the newest now, one a second apart, as one fast-import. */
function manyCommits(dir: string, count: number): void {
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  const first = Math.floor(Date.now() / 1000) - count;
  const stream: string[] = [];
  for (let i = 0; i < count; i++) {
    const message = `Change ${i} to the lending ledger\n\nMoves entry ${i} between the open and the repaid shelf.\n`;
    stream.push(`commit refs/heads/main\ncommitter Dana Lee <dana@acme.example> ${first + i} +0000\ndata ${Buffer.byteLength(message)}\n${message}\n`);
  }
  execFileSync('git', ['-C', dir, 'fast-import', '--quiet'], { input: stream.join(''), maxBuffer: 1024 * 1024 });
}

function start(name: string, code: string): ChildProcess {
  const script = join(base, `${name}.mjs`);
  writeFileSync(script, code);
  const child = fork(script, [], {
    execArgv: [],
    env: { ...process.env, CODE_SEARCH_HISTORY_DAYS: '365', CODE_SEARCH_FRESH_CLONES: '1', CODE_SEARCH_SOURCES_DIR: root, CODE_SEARCH_DATA_DIR: join(base, 'data') },
  });
  children.push(child);
  return child;
}

before(() => {
  base = tmp('cc-');
  root = join(base, 'sources');
  manyCommits(join(root, 'alpha'), COMMITS);
  markReady(join(root, 'alpha'));
});
after(() => {
  for (const c of children) c.kill('SIGKILL');
  rmSync(base, { recursive: true, force: true });
});

describe('commit index under load', () => {
  it('serves 4 reader processes without SQLITE_BUSY, shows new rows within a tick, and leaves grep slots free', { timeout: 240_000 }, async () => {
    const readers = Array.from({ length: 4 }, (_, i) => {
      const child = start(`reader${i}`, `
        import { searchCommitIndex } from ${JSON.stringify(dist('history/commit-index.js'))};
        const query = { since: 0, until: 4e9, includeBots: true, includeMerges: true, sort: 'relevance', limit: 20, offset: 0 };
        let reads = 0, errors = [], seen = false, stop = false;
        process.on('message', () => { stop = true; });
        while (!stop) {
          try {
            const common = await searchCommitIndex({ ...query, match: '"ledger"' });
            const marker = await searchCommitIndex({ ...query, match: '"quokka"' });
            if (common) reads++;
            if (marker?.total && !seen) { seen = true; process.send({ seen: true }); }
          } catch (e) { errors.push(String(e.code ?? e.message)); }
          await new Promise((r) => setTimeout(r, 20));
        }
        process.send({ reads, errors }, () => process.exit(0));
      `);
      const seen = new Promise<void>((resolve) => child.on('message', (m: { seen?: boolean }) => { if (m.seen) resolve(); }));
      const report = new Promise<{ reads: number; errors: string[] }>((resolve) => child.on('message', (m: { reads?: number; errors: string[] }) => { if (m.reads !== undefined) resolve(m as { reads: number; errors: string[] }); }));
      return { child, seen, report };
    });

    const writer = start('writer', `
      import { COMMIT_INDEX_LIMITS, runCommitIndexChild } from ${JSON.stringify(dist('history/commit-index-child.js'))};
      COMMIT_INDEX_LIMITS.tickMs = 500;
      runCommitIndexChild();
    `);
    const ticks: CommitIndexTick[] = [];
    let onTick = (): void => {};
    writer.on('message', (m: CommitIndexTick) => { ticks.push(m); onTick(); });
    const tickWith = (commits: number): Promise<void> => new Promise((resolve) => {
      onTick = () => { if (ticks.at(-1)!.commits >= commits) resolve(); };
      if (ticks.length > 0) onTick();
    });

    // While the first build runs: a grep slot, and the event loop that hands it out.
    const gate = new ConcurrencyGate(4, 16);
    let slowest = 0;
    let building = true;
    const first = tickWith(COMMITS).then(() => { building = false; });
    while (building) {
      const asked = performance.now();
      await new Promise((r) => setTimeout(r, 10));
      await gate.run(async () => {});
      slowest = Math.max(slowest, performance.now() - asked - 10);
    }
    await first;
    assert.equal(ticks.at(-1)!.errors, 0);
    assert.ok(slowest < 100, `a grep slot took ${slowest.toFixed(0)} ms`);

    const dir = join(root, 'beta');
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    commitAt(dir, DANA, new Date(Date.now() - 1000).toISOString(), 'A quokka arrives\n');
    markReady(dir);
    const added = Date.now();
    await Promise.all(readers.map((r) => r.seen));
    assert.ok(Date.now() - added < 10_000, 'readers saw the new commit late');

    for (const r of readers) r.child.send('stop');
    for (const { reads, errors } of await Promise.all(readers.map((r) => r.report))) {
      assert.deepEqual(errors, []);
      assert.ok(reads > 0);
    }
  });
});
