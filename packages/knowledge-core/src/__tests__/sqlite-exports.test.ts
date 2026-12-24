/**
 * The exports other packages write their own SQLite files and share the disk
 * with: openSqliteDatabase, publishSqliteFile, estimateFoldNeedBytes.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateFoldNeedBytes, openSqliteDatabase, publishSqliteFile, VectorStore } from '@esankhan3/anvil-knowledge-core';
import type { CodeChunk } from '@esankhan3/anvil-knowledge-core';

const value = async (path: string): Promise<number> => {
  const db = (await openSqliteDatabase(path, { readonly: true }))!;
  try { return Number(db.prepare('SELECT v FROM t').get().v); } finally { db.close(); }
};

const write = async (path: string, v: number): Promise<void> => {
  const db = (await openSqliteDatabase(path))!;
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE t(v); INSERT INTO t VALUES(${v})`);
  db.close();
};

describe('openSqliteDatabase and publishSqliteFile', () => {
  it('reads without writing or creating, and swaps a finished file in', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sq-'));
    try {
      const live = join(dir, 'live.sqlite');
      await assert.rejects(() => openSqliteDatabase(live, { readonly: true }));
      assert.ok(!existsSync(live));
      await write(live, 1);
      const old = (await openSqliteDatabase(live, { readonly: true }))!;
      assert.throws(() => old.exec('INSERT INTO t VALUES(9)'));
      assert.equal(Number(old.prepare('SELECT v FROM t').get().v), 1);
      await write(`${live}.tmp`, 2);
      await publishSqliteFile(`${live}.tmp`, live);
      assert.equal(await value(live), 2);
      assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp')), []);
      old.close();
      assert.equal(await value(live), 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('estimateFoldNeedBytes', () => {
  it('is 0 with the side index off, null when unmeasurable, else what a fold-in of main needs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fn-'));
    const saved = process.env.CODE_SEARCH_SIDE_INDEX;
    try {
      delete process.env.CODE_SEARCH_SIDE_INDEX;
      assert.equal(await estimateFoldNeedBytes(dir, 'none'), 0);
      process.env.CODE_SEARCH_SIDE_INDEX = '1';
      assert.equal(await estimateFoldNeedBytes(dir, 'none'), null);
      assert.ok(!existsSync(join(dir, 'none')));

      const uri = join(dir, 'acme', 'lancedb');
      mkdirSync(uri, { recursive: true });
      const main = new VectorStore(uri);
      await main.init();
      await main.upsertChunks(Array.from({ length: 20 }, (_, i) => ({
        id: `c${i}`, repoName: 'alpha', filePath: `src/${i}.ts`, startLine: 1, endLine: 2, content: `export const v${i} = ${i};`,
        contextPrefix: '', contextualizedContent: `export const v${i} = ${i};`, language: 'typescript', entityType: 'function', entityName: `v${i}`,
        project: 'acme', repoNodeLabel: '', communityId: 0, degree: 0, tokens: 5, embedding: [i, 1, 2, 3],
      } as unknown as CodeChunk & { embedding: number[] })));
      const need = await estimateFoldNeedBytes(dir, 'acme');
      assert.ok(need !== null && need > 0, `need ${need}`);
    } finally {
      if (saved === undefined) delete process.env.CODE_SEARCH_SIDE_INDEX;
      else process.env.CODE_SEARCH_SIDE_INDEX = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
