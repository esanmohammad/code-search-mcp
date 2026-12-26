/**
 * The inventory in the index cycle (CODE_SEARCH_INVENTORY=1): records are
 * extracted per re-indexed repo, backfilled for unchanged ones, and
 * inventory.sqlite is rebuilt only when a record changed or the repo set moved
 * — on the normal path and on the "All repos up to date" early return.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { buildKBFromPath, embedFromPath, invalidateRetriever } from '@esankhan3/anvil-knowledge-core';
import { getInventoryStore } from '../storage/resolve.js';
import { INVENTORY_FILE, readInventoryStatus } from '../inventory/store.js';
import { repoChunksKey } from '../repo-chunks.js';
import type { DepsRecord } from '../inventory/types.js';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

async function withInventory(on: boolean, body: () => Promise<void>): Promise<void> {
  const prev = process.env.CODE_SEARCH_INVENTORY;
  if (on) process.env.CODE_SEARCH_INVENTORY = '1';
  else delete process.env.CODE_SEARCH_INVENTORY;
  try { await body(); } finally {
    if (prev === undefined) delete process.env.CODE_SEARCH_INVENTORY;
    else process.env.CODE_SEARCH_INVENTORY = prev;
  }
}

/** buildKB + embed; returns buildKB's progress lines. */
async function run(f: KbFixture): Promise<string[]> {
  const logs: string[] = [];
  await buildKBFromPath(f.project, f.ws, { config: f.config, onProgress: (m: string) => logs.push(m) });
  await embedFromPath(f.project, { config: f.config });
  await invalidateRetriever(f.project);
  return logs;
}

const builds = (logs: string[]): number => logs.filter((l) => l.startsWith('Inventory: built')).length;

const goMod = (grpc: string): string =>
  `module example.org/acme/loans\n\ngo 1.22\n\nrequire (\n\texample.org/acme/rpc ${grpc}\n\texample.org/acme/log v0.3.0 // indirect\n)\n`;

const lock = (version: string): string => JSON.stringify({
  name: '@acme/shelf',
  lockfileVersion: 3,
  packages: {
    '': { name: '@acme/shelf', dependencies: { 'isbn-tools': '^2.0.0' } },
    'node_modules/isbn-tools': { version, resolved: `https://registry.npmjs.org/isbn-tools/-/isbn-tools-${version}.tgz` },
  },
}, null, 2);

function seed(f: KbFixture): void {
  f.repo('shelf', {
    'package.json': JSON.stringify({ name: '@acme/shelf', dependencies: { 'isbn-tools': '^2.0.0' } }),
    'package-lock.json': lock('2.4.1'),
    '.github/CODEOWNERS': '* @acme/shelf-team\n/docs/ @abyron\n',
    'catalog-info.yaml': 'apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: shelf\nspec:\n  owner: shelf-team\n',
    'README.md': '# shelf\n',
    'src/a.ts': fn('shelfAlpha'),
  });
  f.repo('loans', { 'go.mod': goMod('v1.60.0'), 'main.go': 'package main\n\nfunc main() {}\n' });
  f.repo('fines', { 'requirements-dev.txt': 'pytest==8.3.4\n', 'app.py': 'def fine():\n    return 1\n' });
}

const mtime = (path: string): number => statSync(path).mtimeMs;

async function versions(f: KbFixture, name: string): Promise<string[]> {
  const store = await getInventoryStore(f.project, f.config);
  assert.ok(store, 'inventory.sqlite is readable');
  return store!.packageUsage({ name }).rows.map((r) => `${r.repo} ${r.version}`);
}

describe('inventory in the index cycle', () => {
  it('re-extracts changed repos, rebuilds only on record changes, follows corrupt and removed repos', async (t) => {
    await withInventory(true, () => withKbFixture(t, async (f) => {
      seed(f);
      const base = f.storage().basePath;
      const live = join(base, INVENTORY_FILE);
      const first = await run(f);
      assert.equal(builds(first), 1, 'first cycle builds the inventory');
      assert.deepEqual(await versions(f, 'example.org/acme/rpc'), ['loans v1.60.0']);
      for (const r of ['shelf', 'loans', 'fines']) {
        const meta = (await f.storage().blobs.getJson<Record<string, unknown>>(`${r}/index_meta.json`))!;
        assert.deepEqual([meta.depsVersion, meta.ownersVersion, typeof meta.inventoryDigest], [2, 2, 'string'], r);
      }
      const store = (await getInventoryStore(f.project, f.config))!;
      assert.deepEqual(store.ownedBy({ name: 'shelf-team' }).rows.map((r) => r.source), ['codeowners', 'catalog']);
      assert.deepEqual(store.driftRows().rows.map((d) => d.status), ['same']);

      // 2. A go.mod version bump: the new version is served; other repos' records untouched; one rebuild.
      const untouched = ['shelf/deps.json', 'shelf/owners.json', 'fines/deps.json'].map((k) => [k, mtime(join(base, k))] as const);
      f.write('loans', 'go.mod', goMod('v1.68.0'));
      f.commit('loans', 'bump rpc');
      const bump = await run(f);
      assert.equal(builds(bump), 1, 'rebuilt once');
      assert.deepEqual(await versions(f, 'example.org/acme/rpc'), ['loans v1.68.0']);
      for (const [k, m] of untouched) assert.equal(mtime(join(base, k)), m, `${k} untouched`);

      // 3. A README-only commit: re-indexed, same digest, no rebuild.
      const before = mtime(live);
      f.write('shelf', 'README.md', '# shelf\n\nLending shelf.\n');
      f.commit('shelf', 'docs');
      const readme = await run(f);
      assert.ok(readme.some((l) => l.includes('Chunking 1 repos')), 'shelf was re-indexed');
      assert.equal(builds(readme), 0, 'no rebuild');
      assert.equal(mtime(live), before, 'inventory.sqlite unchanged');

      // 6. A lockfile with conflict markers: a recorded problem, the cycle succeeds, other repos unaffected.
      f.write('shelf', 'package-lock.json', `<<<<<<< HEAD\n${lock('2.4.1')}\n=======\n${lock('2.5.0')}\n>>>>>>> feature\n`);
      f.commit('shelf', 'conflict');
      const conflict = await run(f);
      assert.equal(builds(conflict), 1);
      const deps = (await f.storage().blobs.getJson<DepsRecord>('shelf/deps.json'))!;
      assert.equal(deps.state, 'ok');
      assert.deepEqual(deps.problems.map((p) => [p.file, p.reason]), [['package-lock.json', 'merge conflict markers']]);
      const states = Object.fromEntries((await getInventoryStore(f.project, f.config))!.repoStates().map((s) => [s.repo, s]));
      assert.equal(states.shelf.problems, 1);
      assert.equal(states.loans.problems, 0);
      assert.deepEqual(await versions(f, 'isbn-tools'), ['shelf null'], 'declared constraint only');
      assert.deepEqual(await versions(f, 'example.org/acme/rpc'), ['loans v1.68.0']);

      // 4. A repo removed from the workspace: its rows are gone.
      rmSync(join(f.ws, 'fines'), { recursive: true, force: true });
      const removed = await run(f);
      assert.equal(builds(removed), 1);
      const after = (await getInventoryStore(f.project, f.config))!;
      assert.deepEqual(after.repoStates().map((s) => s.repo), ['loans', 'shelf']);
      assert.deepEqual(after.packageUsage({ name: 'pytest' }).rows, []);
      assert.equal(after.meta().repoCount, 2);
    }));
  });

  it('backfills a stale record on the "All repos up to date" path without re-chunking (5)', async (t) => {
    await withInventory(true, () => withKbFixture(t, async (f) => {
      seed(f);
      const base = f.storage().basePath;
      await run(f);
      const blobs = f.storage().blobs;
      await blobs.delete('loans/deps.json');
      const meta = (await blobs.getJson<Record<string, unknown>>('loans/index_meta.json'))!;
      meta.depsVersion = 1; // as a 3.0.x cycle left it
      await blobs.putJson('loans/index_meta.json', meta);
      const chunks = mtime(join(base, repoChunksKey('loans')));
      const graph = mtime(join(base, 'loans', 'graph.json'));
      const live = mtime(join(base, INVENTORY_FILE));

      const logs = await run(f);
      assert.ok(logs.some((l) => l.startsWith('All repos up to date')), 'early-return path');
      assert.equal(builds(logs), 1, 'inventory rebuilt');
      assert.ok(mtime(join(base, INVENTORY_FILE)) > live);
      assert.equal((await blobs.getJson<DepsRecord>('loans/deps.json'))?.state, 'ok');
      assert.equal((await blobs.getJson<Record<string, unknown>>('loans/index_meta.json'))?.depsVersion, 2);
      assert.equal(mtime(join(base, repoChunksKey('loans'))), chunks, 'chunk file untouched');
      assert.equal(mtime(join(base, 'loans', 'graph.json')), graph, 'graph untouched');
      assert.deepEqual(await versions(f, 'example.org/acme/rpc'), ['loans v1.60.0']);

      // Nothing stale any more: the next cycle neither backfills nor rebuilds.
      assert.equal(builds(await run(f)), 0);
    }));
  });

  it('a failed build keeps the previous inventory and records the error (7)', async (t) => {
    await withInventory(true, () => withKbFixture(t, async (f) => {
      seed(f);
      const base = f.storage().basePath;
      await run(f);
      const good = (await readInventoryStatus(f.storage().blobs))!;
      assert.equal(good.lastError, null);
      mkdirSync(join(base, `${INVENTORY_FILE}.tmp`)); // the build cannot write its temp file
      f.write('loans', 'go.mod', goMod('v1.70.0'));
      f.commit('loans');
      const logs = await run(f);
      assert.ok(logs.some((l) => l.startsWith('WARN inventory: build failed')));
      assert.deepEqual(await versions(f, 'example.org/acme/rpc'), ['loans v1.60.0'], 'previous file still served');
      const status = (await readInventoryStatus(f.storage().blobs))!;
      assert.equal(status.builtAt, good.builtAt);
      assert.ok(status.lastError && status.lastError.reason.length > 0 && Date.parse(status.lastError.at) >= Date.parse(good.builtAt!));
      assert.equal((await f.storage().blobs.getJson<DepsRecord>('loans/deps.json'))?.entries.find((e) => e.name === 'example.org/acme/rpc')?.version, 'v1.70.0');

      rmSync(join(base, `${INVENTORY_FILE}.tmp`), { recursive: true });
      assert.equal(builds(await run(f)), 1, 'the next cycle retries: the file is still out of date');
      assert.deepEqual(await versions(f, 'example.org/acme/rpc'), ['loans v1.70.0']);
      assert.equal((await readInventoryStatus(f.storage().blobs))?.lastError, null);
    }));
  });

  it('with the flag off writes no records, file or status (8)', async (t) => {
    await withInventory(false, () => withKbFixture(t, async (f) => {
      seed(f);
      const base = f.storage().basePath;
      const logs = await run(f);
      assert.equal(builds(logs), 0);
      for (const r of ['shelf', 'loans', 'fines']) {
        assert.ok(!existsSync(join(base, r, 'deps.json')) && !existsSync(join(base, r, 'owners.json')), r);
        const meta = (await f.storage().blobs.getJson<Record<string, unknown>>(`${r}/index_meta.json`))!;
        assert.equal(meta.depsVersion, undefined);
      }
      assert.ok(!existsSync(join(base, INVENTORY_FILE)));
      assert.equal(await readInventoryStatus(f.storage().blobs), null);
      assert.equal(await getInventoryStore(f.project, f.config), null);
    }));
  });
});
