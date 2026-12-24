/**
 * The file ranking profiles of the hybrid search: weights per query class,
 * whole-file scores, pinned exact symbols, graph expansion and the token
 * budget. Lists are fixed, so every score follows from the ranks (k = 10).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RANKING_PROFILES, type RankingProfile } from '../retriever.js';
import type { CodeChunk, RetrievalResult, ScoredChunk } from '../types.js';
import { chunk, retriever, type Calls, type Legs } from './_ranking-fixture.js';

const paths = (r: RetrievalResult): string[] => r.files!.map((f) => `${f.repoName}/${f.filePath}`);
const ids = (chunks: ScoredChunk[]): string[] => chunks.map((sc) => sc.chunk.id);
const r9 = (x: number): number => Math.round(x * 1e9) / 1e9;
const lookups = (calls: Calls): number => calls.filter((c) => (c as unknown[])[0] === 'lookup').length;

describe('ranking profiles: weights', () => {
  const a = chunk('shelf-api/a.ts#alpha');
  const b = chunk('shelf-api/b.ts#beta');
  const c = chunk('shelf-api/c.ts#gamma');
  const legs: Legs = { vector: [a, b], bm25: [b, c] };

  /** File scores for these leg weights: a is vector rank 1, c is bm25 rank 2, b both. */
  const table = (wV: number, wB: number): Record<string, number> => ({
    'shelf-api/a.ts': r9(wV / 11),
    'shelf-api/b.ts': r9(wV / 12 + wB / 11),
    'shelf-api/c.ts': r9(wB / 12),
  });
  const scores = async (query: string, ranking: RankingProfile): Promise<Record<string, number>> => {
    const r = await retriever(legs).retrieve(query, { ranking });
    return Object.fromEntries(r.files!.map((f) => [`${f.repoName}/${f.filePath}`, r9(f.score)]));
  };

  const NL = 'how are late returns charged to a reader';
  const MIXED = 'where does renewLoan check the limit';

  it('uses the profile weights for natural-language and mixed queries', async () => {
    for (const query of [NL, MIXED]) {
      assert.deepEqual(await scores(query, 'c1'), table(0.35, 0.65), query);
      assert.deepEqual(await scores(query, 'c2'), table(0.5, 0.5), query);
      assert.deepEqual(await scores(query, 'c3'), table(0.35, 0.65), query);
      assert.deepEqual(await scores(query, 'c4'), table(0.25, 0.75), query);
    }
  });

  it('keeps the classifier weights for identifier, path and error-code queries', async () => {
    for (const ranking of ['c1', 'c2', 'c3', 'c4'] as const) {
      assert.deepEqual(await scores('renewLoan', ranking), table(0.2, 0.6), ranking);
      assert.deepEqual(await scores('loans/renewal.ts', ranking), table(0.1, 0.7), ranking);
      assert.deepEqual(await scores('ERR_LOAN_LIMIT', ranking), table(0.1, 0.7), ranking);
    }
  });

  it('scores a single list by rank, not by its raw scores', async () => {
    const r = await retriever({ bm25: [c, a] }).retrieve(NL, { ranking: 'c1' });
    assert.deepEqual(r.files!.map((f) => r9(f.score)), [r9(0.65 / 11), r9(0.65 / 12)]);
  });

  it('changes no other mode', async () => {
    for (const mode of ['bm25', 'vector', 'vector+bm25', 'vector+graph'] as const) {
      const plain = await retriever(legs).retrieve(NL, { mode });
      const c1 = await retriever(legs).retrieve(NL, { mode, ranking: 'c1' });
      assert.deepEqual(c1, plain, mode);
    }
  });

  it('treats an inherited key as no profile: the v2 result', async () => {
    const plain = await retriever(legs).retrieve(NL);
    assert.equal(plain.files, undefined);
    for (const ranking of ['toString', 'constructor', '__proto__']) {
      assert.deepEqual(await retriever(legs).retrieve(NL, { ranking: ranking as any }), plain, ranking);
    }
  });

  it('lists the five profiles, v2 as the chunk ranking', () => {
    assert.deepEqual(Object.keys(RANKING_PROFILES), ['v2', 'c1', 'c2', 'c3', 'c4']);
    assert.equal(RANKING_PROFILES.v2, null);
  });
});

describe('ranking profiles: whole files', () => {
  const scored = (ref: string, score: number): ScoredChunk => ({ chunk: chunk(ref), score, source: 'fused' });
  const rank = (list: ScoredChunk[], decay: number): string[] => {
    const files = (retriever({}) as any).rankFiles(list, [], 10, decay) as NonNullable<RetrievalResult['files']>;
    return files.map((f) => `${f.repoName}/${f.filePath}`);
  };

  it('sums a file\'s chunk scores with decay, or takes the best one', () => {
    const list = [scored('r/b.ts#b', 0.15), scored('r/a.ts#a1', 0.10), scored('r/a.ts#a2', 0.08)];
    assert.deepEqual(rank(list, 0.5), ['r/b.ts', 'r/a.ts']); // 0.15 > 0.14
    assert.deepEqual(rank(list, 0), ['r/b.ts', 'r/a.ts']); // 0.15 > 0.10
  });

  it('breaks a tie by best chunk, then repo, then path, in byte order', () => {
    const tie = [scored('r/a.ts#a1', 0.10), scored('r/a.ts#a2', 0.10), scored('r/b.ts#b', 0.15)];
    assert.deepEqual(rank(tie, 0.5), ['r/b.ts', 'r/a.ts']); // 0.15 each, b has the best chunk
    const same = ['s/a.ts#x', 'r/b.ts#x', 'r/a.ts#x', 'r/Z.ts#x'].map((ref) => scored(ref, 0.1));
    assert.deepEqual(rank(same, 0.5), ['r/Z.ts', 'r/a.ts', 'r/b.ts', 's/a.ts']);
    assert.deepEqual(rank([...same].reverse(), 0.5), ['r/Z.ts', 'r/a.ts', 'r/b.ts', 's/a.ts']);
  });

  it('ranks a file of two mid chunks above one top chunk with decay, below it without', async () => {
    const legs: Legs = { bm25: [chunk('r/b.ts#b'), chunk('r/a.ts#a1'), chunk('r/a.ts#a2')] };
    const c1 = await retriever(legs).retrieve('how does it work', { ranking: 'c1' });
    assert.deepEqual(paths(c1), ['r/a.ts', 'r/b.ts']);
    assert.equal(r9(c1.files![0].score), r9(0.65 / 12 + 0.5 * 0.65 / 13));
    assert.deepEqual(ids(c1.chunks), ['r/a.ts#a1', 'r/a.ts#a2', 'r/b.ts#b']);
    const c3 = await retriever(legs).retrieve('how does it work', { ranking: 'c3' });
    assert.deepEqual(paths(c3), ['r/b.ts', 'r/a.ts']);
  });

  it('lists the files of pinned exact symbols first, in their fused order', async () => {
    const first = chunk('r/first.ts#renewLoan', { content: 'first' });
    const second = chunk('r/second.ts#renewLoan', { content: 'second' });
    const rest = [chunk('r/second.ts#s1'), chunk('r/second.ts#s2'), chunk('r/top.ts#t1'), chunk('r/top.ts#t2')];
    const legs: Legs = { vector: rest, bm25: [...rest, first, second] };
    const r = await retriever(legs).retrieve('renewLoan', { ranking: 'c1' });
    assert.deepEqual(paths(r), ['r/first.ts', 'r/second.ts', 'r/top.ts']);
    assert.ok(r.files![0].score < r.files![2].score, 'the pin, not the score, put first.ts there');
    // Within a file, chunks are best first, the pinned one included.
    assert.deepEqual(ids(r.files![1].chunks), ['r/second.ts#s1', 'r/second.ts#s2', 'r/second.ts#renewLoan']);
  });

  it('keeps one copy of identical content, the best ranked', async () => {
    const copy = { content: 'export const addDays = 1;' };
    const r = await retriever({ bm25: [chunk('a/v.ts#addDays', copy), chunk('b/v.ts#addDays', copy)] })
      .retrieve('how are days added', { ranking: 'c1' });
    assert.deepEqual(paths(r), ['a/v.ts']);
  });

  const many = Array.from({ length: 40 }, (_, i) => chunk(`r/f${String(i % 25).padStart(2, '0')}.ts#e${i}`));

  it('has no 15-chunk cut: 40 chunks over 25 files give 20 files, without expansion', async () => {
    const calls: Calls = [];
    const r = await retriever({ bm25: many, graph: [] }, [[many[0], many[30]]], calls)
      .retrieve('how does it work', { ranking: 'c1', maxChunks: 20 });
    assert.equal(r.files!.length, 20);
    assert.equal(r.chunks.length, r.files!.reduce((n, f) => n + f.chunks.length, 0));
    assert.ok(r.chunks.length > 20);
    assert.equal(calls.filter((c) => (c as unknown[])[0] === 'nodesInFiles').length, 0);
    assert.equal(lookups(calls), 0);
    assert.equal(r.filesOverBudget, undefined);
  });

  it('does not cap the chunks of a file', async () => {
    const hot = [1, 2, 3, 4].map((i) => chunk(`r/hot.ts#h${i}`));
    const r = await retriever({ bm25: hot }).retrieve('how does it work', { ranking: 'c1' });
    assert.equal(r.files![0].chunks.length, 4);
  });
});

describe('ranking profiles: graph expansion', () => {
  const a = chunk('r/a.ts#a');
  const b = chunk('r/b.ts#b');
  const c = chunk('r/c.ts#c');
  const far = chunk('r/far.ts#far');
  const near = chunk('r/near.ts#near');
  const inListed = chunk('r/b.ts#other');
  const vendored = chunk('s/copy.ts#a', { content: a.content });
  const edges: Array<[CodeChunk, CodeChunk]> = [[a, far], [a, inListed], [a, vendored], [b, near], [c, near]];
  const legs: Legs = { bm25: [a, b, c], graph: [far, inListed, vendored, near] };
  const run = async (maxChunks: number, calls: Calls = []) =>
    retriever(legs, edges, calls).retrieve('how does it work', { ranking: 'c1', maxChunks });

  it('expands once when there are fewer files than maxChunks, appending only new files', async () => {
    const calls: Calls = [];
    const r = await run(10, calls);
    assert.equal(lookups(calls), 1);
    assert.deepEqual(paths(r), ['r/a.ts', 'r/b.ts', 'r/c.ts', 'r/far.ts', 'r/near.ts']);
    assert.deepEqual(r.files!.slice(3).map((f) => f.score), [0, 0]);
    assert.deepEqual(r.files![1].chunks.map((sc) => sc.chunk.id), ['r/b.ts#b']);
    assert.equal(r.files![3].chunks[0].source, 'graph');
  });

  it('does not expand when the files fill maxChunks', async () => {
    const calls: Calls = [];
    assert.equal((await run(3, calls)).files!.length, 3);
    assert.equal(lookups(calls), 0);
  });

  it('cuts the appended files at maxChunks', async () => {
    assert.deepEqual(paths(await run(4)), ['r/a.ts', 'r/b.ts', 'r/c.ts', 'r/far.ts']);
  });

  it('skips expansion without a graph store', async () => {
    const r = await retriever(legs).retrieve('how does it work', { ranking: 'c1' });
    assert.deepEqual(paths(r), ['r/a.ts', 'r/b.ts', 'r/c.ts']);
  });

  it('answers empty lists with no files', async () => {
    const r = await retriever({}, edges).retrieve('how does it work', { ranking: 'c1' });
    assert.deepEqual([r.files, r.chunks, r.totalTokens], [[], [], 0]);
  });
});

describe('ranking profiles: token budget', () => {
  const legs: Legs = {
    bm25: ['r/a.ts#a1', 'r/b.ts#b1', 'r/c.ts#c1', 'r/a.ts#a2', 'r/a.ts#a3', 'r/b.ts#b2'].map((ref) => chunk(ref)),
  };
  const run = (maxTokens: number) => retriever(legs).retrieve('how does it work', { ranking: 'c1', maxTokens });

  it('takes each file\'s best chunk first, then other chunks with what is left', async () => {
    const r = await run(45);
    assert.deepEqual(paths(r), ['r/a.ts', 'r/b.ts', 'r/c.ts']);
    assert.deepEqual(ids(r.chunks), ['r/a.ts#a1', 'r/a.ts#a2', 'r/b.ts#b1', 'r/c.ts#c1']);
    assert.equal(r.totalTokens, 40);
    assert.equal(r.filesOverBudget, undefined);
  });

  it('stops the file list at the first best chunk that does not fit, and counts the rest', async () => {
    const r = await run(25);
    assert.deepEqual(paths(r), ['r/a.ts', 'r/b.ts']);
    assert.deepEqual(ids(r.chunks), ['r/a.ts#a1', 'r/b.ts#b1']);
    assert.equal(r.filesOverBudget, 1);
  });

  it('always keeps the first file\'s best chunk', async () => {
    const r = await run(5);
    assert.deepEqual(ids(r.chunks), ['r/a.ts#a1']);
    assert.equal(r.filesOverBudget, 2);
  });
});
