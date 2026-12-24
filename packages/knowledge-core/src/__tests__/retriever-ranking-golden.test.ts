/**
 * The `v2` ranking is the hybrid search as it was before ranking profiles:
 * with no ranking and with `ranking: 'v2'`, a fixed query sequence gives the
 * same answers, byte for byte, and the same calls on the stores.
 *
 * The golden file `fixtures/ranking-v2-golden.json` was recorded by running
 * this very test on knowledge-core 1.0.2, before ranking profiles existed,
 * with RANKING_GOLDEN_RECORD=<path>. Re-record only from such a checkout.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RetrieveOptions } from '../retriever.js';
import type { CodeChunk } from '../types.js';
import { chunk, embedder, retriever, type Calls, type Legs } from './_ranking-fixture.js';

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', '__tests__', 'fixtures', 'ranking-v2-golden.json');

const renew = chunk('shelf-api/loans/renewal.ts#renewLoan');
const canRenew = chunk('shelf-api/loans/renewal.ts#canRenew');
const limit = chunk('shelf-api/loans/renewal.ts#renewalLimit');
const reminder = chunk('loan-worker/jobs/reminder.ts#sendReminder');
const overdue = chunk('loan-worker/jobs/overdue.ts#markOverdue');
const fee = chunk('shelf-api/fees/late.ts#lateFee');
const hold = chunk('loan-worker/holds/queue.ts#nextHold');
const search = chunk('catalog-web/src/search.ts#searchCatalogue');
const card = chunk('catalog-web/src/card.ts#id');
const copyA = chunk('shelf-api/vendor/dates.ts#addDays', { content: 'export const addDays = 1;' });
const copyB = chunk('loan-worker/vendor/dates.ts#addDays', { content: 'export const addDays = 1;' });
const shelf = Array.from({ length: 24 }, (_, i) => chunk(`shelf-api/shelves/s${i % 18}.ts#shelve${i}`));

const edges: Array<[CodeChunk, CodeChunk]> = [
  [renew, fee], [canRenew, renew], [reminder, overdue], [card, search], [shelf[0], hold], [shelf[1], fee],
];
const graph = [renew, fee, canRenew, reminder, overdue, card, search, hold];

const QUERIES: Array<{ name: string; query: string; opts?: RetrieveOptions; legs: Legs }> = [
  {
    name: 'natural language, pool fills maxChunks', query: 'how are late returns charged to a reader',
    opts: { maxChunks: 3 },
    legs: { vector: [reminder, fee, overdue, renew], bm25: [fee, overdue, hold], graph },
  },
  {
    name: 'natural language, pool cut at 15 then expansion', query: 'where do returned books go back on the shelves',
    opts: { maxChunks: 20 },
    legs: { vector: shelf.slice(0, 16), bm25: [...shelf.slice(8)].reverse(), graph },
  },
  {
    name: 'mixed with phrase tier, per-file cap and vendored copies', query: 'where does renewLoan check the limit',
    legs: { vector: [limit, canRenew, renew, copyA, copyB], bm25: [renew, copyB, canRenew, fee], phrase: [canRenew], graph },
  },
  {
    name: 'identifier: substring tier and exact-symbol pin', query: 'renewLoan',
    legs: { vector: [canRenew, fee], bm25: [canRenew, renew], substring: [renew], graph },
  },
  {
    name: 'two-character identifier: name lookup, then expansion', query: 'id',
    legs: { vector: [hold], bm25: [], name: [card], graph },
  },
  {
    name: 'path query', query: 'loans/renewal.ts',
    legs: { vector: [fee, renew], bm25: [canRenew, renew, limit], graph },
  },
  {
    name: 'error code with repo and filter', query: 'ERR_LOAN_LIMIT',
    opts: { repos: ['shelf-api', 'loan-worker'], filter: `language IN ('typescript')` },
    legs: { vector: [limit], bm25: [overdue, limit], substring: [], graph },
  },
  {
    name: 'one leg only keeps its raw scores', query: 'how does the overdue job pick loans',
    legs: { vector: [], bm25: [overdue, reminder, hold], graph },
  },
  {
    name: 'token budget', query: 'how are reminders sent before the due date',
    opts: { maxTokens: 25 },
    legs: { vector: [reminder, overdue, renew], bm25: [reminder, fee], graph },
  },
  {
    name: 'vector+graph mode', query: 'how does the hold queue work', opts: { mode: 'vector+graph' },
    legs: { vector: [hold, search], graph },
  },
  {
    name: 'vector+bm25 mode', query: 'how does catalogue search work', opts: { mode: 'vector+bm25' },
    legs: { vector: [search, card], bm25: [card, hold], graph },
  },
  {
    name: 'bm25 mode', query: 'renewLoan', opts: { mode: 'bm25' },
    legs: { bm25: [canRenew, renew, limit, copyA, copyB], substring: [renew], graph },
  },
  {
    name: 'vector mode', query: 'how does renewal work', opts: { mode: 'vector' },
    legs: { vector: [limit, canRenew, renew, copyA], graph },
  },
];

async function answers(extra: object): Promise<string> {
  const out: unknown[] = [];
  // Query embeddings are cached per process, and a cached one changes the order
  // of the store calls: each pass has its own embedder.
  const embed = { ...embedder, name: `golden-${JSON.stringify(extra)}` };
  for (const q of QUERIES) {
    const calls: Calls = [];
    const result = await retriever(q.legs, edges, calls, embed).retrieve(q.query, { ...q.opts, ...extra });
    out.push({ name: q.name, result: { ...result, chunks: result.chunks.map((c) => ({ ...c, chunk: c.chunk.id })) }, calls });
  }
  return `${JSON.stringify(out, null, 1)}\n`;
}

describe('ranking v2: identical to the hybrid search before ranking profiles', () => {
  it('with no ranking option', async () => {
    const got = await answers({});
    const recordTo = process.env.RANKING_GOLDEN_RECORD;
    if (recordTo) writeFileSync(recordTo, got);
    else assert.equal(got, readFileSync(GOLDEN, 'utf8'));
  });

  it(`with ranking: 'v2'`, { skip: !!process.env.RANKING_GOLDEN_RECORD }, async () => {
    assert.equal(await answers({ ranking: 'v2' }), readFileSync(GOLDEN, 'utf8'));
  });
});
