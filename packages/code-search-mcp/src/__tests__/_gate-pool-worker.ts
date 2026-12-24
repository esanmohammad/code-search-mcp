/**
 * Worker half of the named-pool test (gate-pool.test.ts): a WorkerGrepGate per
 * pool. It holds a slot for each test:run until test:finish.
 */

import { WorkerGrepGate } from '../grep-pool.js';

const gates: Record<string, WorkerGrepGate> = { grep: new WorkerGrepGate(), 'ast-grep': new WorkerGrepGate('ast-grep') };
const held = new Map<number, () => void>();

process.on('message', async (m: { type: string; n: number; pool: string }) => {
  if (m?.type === 'test:run') {
    try {
      await gates[m.pool].run(() => new Promise<void>((resolve) => {
        held.set(m.n, resolve);
        process.send!({ type: 'test:granted', n: m.n });
      }));
    } catch (e) {
      const { name, limit, queue } = e as Error & { limit?: number; queue?: number };
      process.send!({ type: 'test:error', n: m.n, name, limit, queue });
    }
  } else if (m?.type === 'test:finish') {
    held.get(m.n)?.();
  }
});
process.send!({ type: 'test:online' });
