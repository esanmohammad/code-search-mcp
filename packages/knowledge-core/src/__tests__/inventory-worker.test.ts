/**
 * runExtraction: both records from one isolated worker; a hung or
 * memory-hungry extraction gives failed records with a fixed reason.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FsBlobStore } from '../storage/fs-blob-store.js';
import { inventoryDigest, inventoryStale, persistInventory, runExtraction } from '../inventory/run-extraction.js';
import { emptyRepo, repo, tempDir } from './_inventory-repo.js';

const FILES = {
  'package.json': { name: '@acme/desk', dependencies: { 'left-pad': '^1.3.0' } },
  'package-lock.json': {
    lockfileVersion: 3,
    packages: {
      '': { name: '@acme/desk', dependencies: { 'left-pad': '^1.3.0' } },
      'node_modules/left-pad': { version: '1.3.0', resolved: 'https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz' },
    },
  },
  '.github/CODEOWNERS': '* @acme/desk\n',
  'src/a.ts': 'export const a = 1;\n',
};

describe('runExtraction', () => {
  it('returns both records of the checkout and a digest that ignores commit and time', async () => {
    const r = repo(FILES);
    const out = await runExtraction(r.dir);
    assert.equal(out.deps.state, 'ok');
    assert.equal(out.deps.commit, r.head);
    assert.deepEqual(out.deps.entries.map((e) => `${e.name}@${e.version}`), ['left-pad@1.3.0']);
    assert.equal(out.owners.state, 'ok');
    assert.equal(out.owners.trackedFiles, 4);
    assert.deepEqual(out.owners.codeowners?.rules.map((x) => x.owners), [['@acme/desk']]);
    assert.equal(out.digest, inventoryDigest(out.deps, out.owners));

    const again = await runExtraction(r.dir);
    assert.notEqual(again.deps.extractedAt, undefined);
    assert.equal(again.digest, out.digest);
    const moved = { ...out.deps, commit: 'f'.repeat(40), extractedAt: '2030-01-01T00:00:00Z' };
    assert.equal(inventoryDigest(moved, out.owners), out.digest);
    assert.notEqual(inventoryDigest({ ...out.deps, entries: [] }, out.owners), out.digest);
  });

  it('kills a worker that has not answered after 30 s', async () => {
    const r = repo(FILES);
    const t0 = Date.now();
    const out = await runExtraction(r.dir, { workerUrl: new URL('./_inventory-sleep-worker.js', import.meta.url) });
    const took = Date.now() - t0;
    assert.ok(took >= 29_500 && took < 34_000, `killed after ${took} ms`);
    assert.equal(out.deps.state, 'failed');
    assert.deepEqual(out.deps.problems, [{ file: '', reason: 'extraction timed out after 30 s' }]);
    assert.equal(out.deps.commit, r.head);
    assert.equal(out.owners.state, 'failed');
    assert.equal(out.owners.problem, 'extraction timed out after 30 s');
    assert.equal(out.owners.commit, r.head);
  });

  it('reports an extraction that runs out of memory', async () => {
    const r = repo(FILES);
    const out = await runExtraction(r.dir, { workerUrl: new URL('./_inventory-oom-worker.js', import.meta.url), maxOldGenerationSizeMb: 32 });
    assert.equal(out.deps.state, 'failed');
    assert.deepEqual(out.deps.problems, [{ file: '', reason: 'extraction ran out of memory' }]);
    assert.equal(out.owners.state, 'failed');
    assert.equal(out.owners.problem, 'extraction ran out of memory');
  });

  it('a folder that is not a git checkout gives failed records, not a throw', async () => {
    const out = await runExtraction(tempDir());
    assert.equal(out.deps.state, 'failed');
    assert.equal(out.owners.state, 'failed');
    // git ls-files fails in the worker: a fixed reason, not "parser error".
    assert.deepEqual(out.deps.problems, [{ file: '', reason: 'git ls-files failed' }]);
    assert.equal(out.owners.problem, 'git ls-files failed');
  });

  it('a repository with no commits gives ok, empty records', async () => {
    for (const dir of [emptyRepo(), emptyRepo(true)]) {
      const out = await runExtraction(dir);
      assert.deepEqual([out.deps.state, out.deps.commit, out.deps.commitDate], ['ok', '', '']);
      assert.deepEqual([out.deps.manifests, out.deps.entries, out.deps.unsupported, out.deps.problems], [[], [], [], []]);
      assert.deepEqual([out.owners.state, out.owners.commit, out.owners.trackedFiles], ['ok', '', 0]);
      assert.deepEqual([out.owners.codeowners, out.owners.catalog, out.owners.problem], [null, [], undefined]);
    }
  });

  it('a checkout whose HEAD is broken still gives failed records', async () => {
    const r = repo(FILES);
    writeFileSync(join(r.dir, '.git', 'HEAD'), `${'1'.repeat(40)}\n`);
    const out = await runExtraction(r.dir);
    assert.deepEqual([out.deps.state, out.owners.state], ['failed', 'failed']);
  });

  it('persistInventory stores both records and returns what index_meta records', async () => {
    const r = repo(FILES);
    const dir = tempDir();
    const blobs = new FsBlobStore(dir);
    const fields = await persistInventory(blobs, 'desk', r.dir);
    assert.deepEqual(Object.keys(fields!).sort(), ['depsVersion', 'inventoryDigest', 'ownersVersion']);
    assert.equal(inventoryStale(fields!), false);
    assert.equal(inventoryStale({ ownersVersion: 1 }), true);
    assert.equal(inventoryStale({ depsVersion: 1, ownersVersion: 1 }), true, 'records of 3.0.x are extracted once more');
    assert.equal((await blobs.getJson<{ state: string }>('desk/deps.json'))?.state, 'ok');
    assert.equal((await blobs.getJson<{ state: string }>('desk/owners.json'))?.state, 'ok');
  });
});
