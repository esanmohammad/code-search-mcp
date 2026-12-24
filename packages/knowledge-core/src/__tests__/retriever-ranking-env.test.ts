/**
 * CODE_SEARCH_RANKING is read when the retriever loads: an unknown value warns
 * once and gives `v2`; a profile name becomes the default ranking.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

describe('CODE_SEARCH_RANKING', () => {
  it('falls back to v2 with one warning on an unknown value', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {});
    process.env.CODE_SEARCH_RANKING = 'c9';
    const { rankingFromEnv } = await import('../retriever.js');
    assert.equal(warn.mock.callCount(), 1, 'reported at load');
    assert.match(String(warn.mock.calls[0].arguments[0]), /CODE_SEARCH_RANKING="c9" is not one of v2, c1, c2, c3, c4; using v2/);
    assert.equal(rankingFromEnv(), 'v2');
    assert.equal(rankingFromEnv(), 'v2');
    assert.equal(warn.mock.callCount(), 1);
  });

  it('sets the default ranking; a call can still choose another', async () => {
    const { chunk, config, embedder, vectorStore } = await import('./_ranking-fixture.js');
    process.env.CODE_SEARCH_RANKING = 'c1';
    // A second instance of the module, so that it loads with the new value.
    const fresh = '../retriever.js?ranking=c1';
    const { HybridRetriever } = await import(fresh) as typeof import('../retriever.js');
    const r = new HybridRetriever(vectorStore({ bm25: [chunk('r/a.ts#a')] }), embedder, null, config);
    assert.equal((await r.retrieve('how does it work')).files?.length, 1);
    assert.equal((await r.retrieve('how does it work', { ranking: 'v2' })).files, undefined);
  });
});
