/**
 * One grep concurrency limit for the whole cluster (CODE_SEARCH_WORKERS > 1):
 * CODE_SEARCH_GREP_CONCURRENCY greps run at once across every worker, up to
 * 16 more wait, beyond that a call gets "busy". The primary holds the only
 * ConcurrencyGate; a worker asks it for a slot over IPC before its gRPC call
 * and gives the slot back after. Without cluster mode the grep engine uses
 * its own gate in the one process.
 *
 * A pool has a name ('grep' by default; 'ast-grep' is a second one with its own
 * limit and queue).
 *
 * IPC: worker -> primary  csm:<name>-acquire {id}, csm:<name>-release {id}
 *      (after the search, or to leave the queue); primary -> worker
 *      csm:<name>-granted {id}, csm:<name>-busy {id, limit, queue}. The primary
 * frees the slots and queue places of a worker that exits.
 */

import cluster, { type Worker } from 'node:cluster';
import { BusyError, ConcurrencyGate, DEFAULT_GREP_QUEUE, abortError, zoektGrepOptionsFromEnv, type GrepGate } from './zoekt/index.js';

interface RequestMsg { type: `csm:${string}-acquire` | `csm:${string}-release`; id: number }
interface GrantedMsg { type: `csm:${string}-granted`; id: number }
interface BusyMsg { type: `csm:${string}-busy`; id: number; limit: number; queue: number }

// The callback takes a failed write to a worker that just died (else an unhandled 'error' event).
const send = (w: Worker, msg: GrantedMsg | BusyMsg): void => {
  try { w.send(msg, undefined, undefined, () => { /* worker gone: its exit frees its slots */ }); } catch { /* same */ }
};

/** Primary: hold the pool's gate and answer the workers. Returns the gate (its counts are the pool's). */
export function serveGrepPool(name = 'grep', limit = zoektGrepOptionsFromEnv().concurrency, queue = DEFAULT_GREP_QUEUE): ConcurrencyGate {
  const gate = new ConcurrencyGate(limit, queue);
  // Each worker call, queued or running, by "<worker id>:<call id>".
  const calls = new Map<string, { leave: AbortController; done: () => void }>();
  const end = (key: string) => {
    const c = calls.get(key);
    if (!c) return;
    calls.delete(key);
    c.leave.abort(); // leaves the queue if still waiting
    c.done(); // frees the slot if running
  };

  cluster.on('message', (worker: Worker, msg: RequestMsg) => {
    if (msg?.type === `csm:${name}-release`) { end(`${worker.id}:${msg.id}`); return; }
    if (msg?.type !== `csm:${name}-acquire`) return;
    const key = `${worker.id}:${msg.id}`;
    const leave = new AbortController();
    let done!: () => void;
    const released = new Promise<void>((r) => { done = r; });
    calls.set(key, { leave, done });
    gate.run(async () => {
      send(worker, { type: `csm:${name}-granted`, id: msg.id });
      await released;
    }, leave.signal).catch((e: unknown) => {
      calls.delete(key);
      if (e instanceof BusyError) send(worker, { type: `csm:${name}-busy`, id: msg.id, limit: e.limit, queue: e.queue });
    });
  });
  cluster.on('exit', (worker: Worker) => {
    for (const key of [...calls.keys()]) if (key.startsWith(`${worker.id}:`)) end(key);
  });
  return gate;
}

/** Worker: a GrepGate whose slots come from the primary. */
export class WorkerGrepGate implements GrepGate {
  private seq = 0;
  private readonly pending = new Map<number, { granted: () => void; busy: (limit: number, queue: number) => void }>();
  private active = 0;

  constructor(private readonly name = 'grep') {
    process.on('message', (msg: GrantedMsg | BusyMsg) => {
      if (msg?.type === `csm:${name}-granted`) this.pending.get(msg.id)?.granted();
      else if (msg?.type === `csm:${name}-busy`) {
        const { id, limit, queue } = msg as BusyMsg;
        this.pending.get(id)?.busy(limit, queue);
      }
    });
  }

  get running(): number { return this.active; }
  get waiting(): number { return this.pending.size; }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw abortError(signal);
    const id = ++this.seq;
    const tell = (what: 'acquire' | 'release') => {
      const msg: RequestMsg = { type: `csm:${this.name}-${what}`, id };
      if (process.connected) process.send!(msg, undefined, undefined, () => { /* primary gone: this worker exits */ });
    };
    await new Promise<void>((resolve, reject) => {
      const settle = () => { this.pending.delete(id); signal?.removeEventListener('abort', onAbort); };
      const onAbort = () => { settle(); tell('release'); reject(abortError(signal!)); };
      this.pending.set(id, {
        granted: () => { settle(); resolve(); },
        busy: (limit, queue) => { settle(); reject(new BusyError(limit, queue)); },
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      tell('acquire');
    });
    this.active++;
    try {
      if (signal?.aborted) throw abortError(signal);
      return await fn();
    } finally {
      this.active--;
      tell('release');
    }
  }
}
