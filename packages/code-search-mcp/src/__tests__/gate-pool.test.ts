/**
 * Pool gates by name (grep-pool.ts): 'grep' and 'ast-grep' each have their own
 * limit and queue for the whole cluster. Real cluster workers over IPC.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import cluster, { type Worker } from 'node:cluster';
import { fileURLToPath } from 'node:url';
import { serveGrepPool } from '../grep-pool.js';
import { waitFor } from './_harness.js';

type Msg = { type: string; n: number; name?: string; limit?: number; queue?: number };

describe('pool gates by name (real cluster workers)', () => {
  const inbox: Msg[] = [];
  const workers: Worker[] = [];
  after(() => { for (const w of workers) { try { w.process.kill('SIGKILL'); } catch { /* gone */ } } });

  it('runs 2 ast-grep calls pool-wide, queues 8, refuses the rest; grep slots are separate', async () => {
    cluster.setupPrimary({ exec: fileURLToPath(new URL('./_gate-pool-worker.js', import.meta.url)) });
    const grep = serveGrepPool();
    const ast = serveGrepPool('ast-grep', 2, 8);
    for (let i = 0; i < 2; i++) {
      const w = cluster.fork();
      workers.push(w);
      w.on('message', (m: Msg) => inbox.push(m));
    }
    const of = (type: string) => inbox.filter((m) => m.type === type);
    await waitFor(() => of('test:online').length === 2, 20_000, 'the workers to start');

    let n = 0;
    const run = (pool: string) => { n++; workers[n % 2].send({ type: 'test:run', n, pool }); return n; };
    const finish = (id: number) => { for (const w of workers) if (w.isConnected()) w.send({ type: 'test:finish', n: id }); };

    for (let i = 0; i < 12; i++) run('ast-grep');
    await waitFor(() => of('test:error').length === 2 && of('test:granted').length === 2, 10_000, '2 granted, 2 busy');
    assert.deepEqual([ast.running, ast.waiting], [2, 8]);
    for (const e of of('test:error')) assert.deepEqual([e.name, e.limit, e.queue], ['BusyError', 2, 8]);

    const g = run('grep');
    await waitFor(() => of('test:granted').some((m) => m.n === g), 10_000, 'a grep slot while ast-grep is full');
    assert.deepEqual([grep.running, ast.running, ast.waiting], [1, 2, 8]);
    finish(g);
    await waitFor(() => grep.running === 0, 10_000, 'the grep slot back');

    finish(of('test:granted')[0].n);
    await waitFor(() => of('test:granted').length === 4, 10_000, 'the next in the queue');
    assert.deepEqual([ast.running, ast.waiting], [2, 7]);

    // A worker that exits gives its slots and queue places back.
    workers[0].process.kill('SIGKILL');
    await waitFor(() => ast.waiting <= 4 && ast.running === 2, 10_000, 'the dead worker\'s places freed');
    await waitFor(() => {
      for (const m of of('test:granted')) finish(m.n);
      return ast.running === 0 && ast.waiting === 0;
    }, 10_000, 'the pool drained');
  });
});
