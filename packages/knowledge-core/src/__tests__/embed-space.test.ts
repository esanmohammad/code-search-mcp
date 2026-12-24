/**
 * An index run without `force` never writes vectors of another embedding space
 * (provider, model or dimensions) into an index that holds vectors.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { indexFromPath, invalidateRetriever, SIDE_MANIFEST_KEY, type KnowledgeConfig } from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture, type KbFixture } from './kb-fixture.js';

const withEmbedding = (f: KbFixture, change: Partial<KnowledgeConfig['embedding']>): KnowledgeConfig =>
  ({ ...f.config, embedding: { ...f.config.embedding, ...change } });

const state = async (f: KbFixture) => ({
  rows: (await f.rows()).map((r) => `${r.id} ${r.content}`).sort(),
  meta: await f.storage().blobs.getJson('svc/index_meta.json'),
  embedded: f.embedded(),
  side: await f.storage().blobs.getJson(SIDE_MANIFEST_KEY),
});

/** Row count without loading the rows. */
const rowCount = async (f: KbFixture): Promise<number> => {
  const v = f.storage().vectors;
  await v.init();
  return (await v.getStats())!.rowCount;
};

/** Index, change a file, then run with `change` applied and no force. */
async function refusedRun(f: KbFixture, change: Partial<KnowledgeConfig['embedding']>, message: RegExp): Promise<void> {
  f.repo('svc', { 'a.ts': fn('aaa') });
  await indexFromPath(f.project, f.ws, { config: f.config });
  f.write('svc', 'b.ts', fn('bbb'));
  f.commit('svc');
  const before = await state(f);
  await assert.rejects(indexFromPath(f.project, f.ws, { config: withEmbedding(f, change) }), message);
  assert.deepEqual(await state(f), before);
  // The configured space again: the change is embedded.
  await indexFromPath(f.project, f.ws, { config: f.config });
  await invalidateRetriever(f.project);
  assert.ok((await f.search('bbb')).some((c) => c.entityName === 'bbb'));
}

describe('an index run without force after an embedding change', () => {
  const MODEL = /^Error: Index run refused, nothing was written: the index was built with provider "openai-compatible" model "stub" \(8 dimensions\); configured: provider "openai-compatible" model "other-model" \(8 dimensions\)\. .*--force/;

  it('another model of the same dimension: nothing is written', async (t) => {
    await withKbFixture(t, (f) => refusedRun(f, { model: 'other-model' }, MODEL));
  });

  it('another dimension: nothing is written', async (t) => {
    await withKbFixture(t, (f) => refusedRun(f, { dimensions: 16 }, /Index run refused.*configured: .*\(16 dimensions\)/));
  });

  it('with the side index on: nothing is written', async (t) => {
    process.env.CODE_SEARCH_SIDE_INDEX = '1';
    try {
      await withKbFixture(t, (f) => refusedRun(f, { model: 'other-model' }, MODEL));
    } finally {
      delete process.env.CODE_SEARCH_SIDE_INDEX;
    }
  });

  it('a first run that failed half-way counts: its vectors are not mixed with another model\'s', async (t) => {
    process.env.CODE_SEARCH_EMBEDDING_CONCURRENCY = '1';
    try {
      await withKbFixture(t, async (f) => {
        // Vectors are written every 4,096 rows: more than that embed, then more
        // chunks are refused than a run skips.
        const many = (prefix: string, files: number, each: number) => Object.fromEntries(Array.from({ length: files }, (_, i) =>
          [`${prefix}${i}.ts`, Array.from({ length: each }, (_, j) => fn(`${prefix}${i}x${j}`)).join('')]));
        // One repo: its files are embedded in order, the refused ones last.
        f.repo('svc', { ...many('ok', 42, 100), ...many('zrefused', 60, 1) });
        f.block('refused');
        await assert.rejects(indexFromPath(f.project, f.ws, { config: f.config }), /blocked by the embedding provider/);
        const written = await rowCount(f);
        assert.ok(written >= 4096, `the failed run left ${written} vectors`);
        f.block(null);
        await assert.rejects(indexFromPath(f.project, f.ws, { config: withEmbedding(f, { model: 'other-model' }) }), /Index run refused/);
        assert.equal(await rowCount(f), written);
        await indexFromPath(f.project, f.ws, { config: f.config });
        assert.equal(await rowCount(f), 4260);
      });
    } finally {
      delete process.env.CODE_SEARCH_EMBEDDING_CONCURRENCY;
    }
  });

  it('an index that holds no vectors takes the new model', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('svc', { 'a.ts': fn('aaa') });
      process.env.CODE_SEARCH_EMBEDDING_MAX_RETRIES = '1';
      try {
        await assert.rejects(indexFromPath(f.project, f.ws, { config: withEmbedding(f, { baseUrl: 'http://127.0.0.1:1' }) }));
      } finally {
        delete process.env.CODE_SEARCH_EMBEDDING_MAX_RETRIES;
      }
      await indexFromPath(f.project, f.ws, { config: withEmbedding(f, { model: 'other-model' }) });
      assert.equal((await f.rows()).length, 1);
    });
  });
});
