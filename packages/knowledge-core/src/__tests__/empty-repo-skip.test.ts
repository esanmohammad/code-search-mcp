/**
 * A repository with no commits has no HEAD sha to compare: once indexed as
 * empty it is unchanged, like any other repo, until it gets a commit. A folder
 * git cannot read is still treated as changed.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildKBFromPath, embedFromPath, indexFromRemotes, invalidateRetriever } from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture } from './kb-fixture.js';
import type { KbFixture } from './kb-fixture.js';

async function withInventory(body: () => Promise<void>): Promise<void> {
  const prev = process.env.CODE_SEARCH_INVENTORY;
  process.env.CODE_SEARCH_INVENTORY = '1';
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

function emptyRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
}

/** When the artifacts a job writes for `repo` were last written. */
const written = (f: KbFixture, repo: string): number[] =>
  ['graph.json', 'signals.json', 'deps.json', 'owners.json', 'chunks.ndjson', 'index_meta.json']
    .map((k) => statSync(join(f.storage().basePath, repo, k), { throwIfNoEntry: false })?.mtimeMs ?? 0);

const skipped = 'Skipping catalogue — unchanged (empty repository)';

describe('a repository with no commits', () => {
  it('is indexed once, then skipped until its first commit', async (t) => {
    await withInventory(() => withKbFixture(t, async (f) => {
      f.repo('shelf-api', { 'src/a.ts': fn('shelfAlpha') });
      emptyRepo(join(f.ws, 'catalogue'));

      assert.ok((await run(f)).some((l) => l.startsWith('Chunking 2 repos')), 'run 1 indexes both');
      const before = written(f, 'catalogue');

      const second = await run(f);
      assert.ok(second.includes(skipped), second.join('\n'));
      assert.ok(second.some((l) => l.startsWith('Skipping shelf-api — unchanged')));
      assert.ok(second.includes('All repos up to date — nothing to build.'), second.join('\n'));
      assert.deepEqual(written(f, 'catalogue'), before, 'no chunking, graph or inventory extraction');

      // A graph built by another version is rebuilt once, without chunking.
      const meta = (await f.storage().blobs.getJson<Record<string, unknown>>('catalogue/index_meta.json'))!;
      await f.storage().blobs.putJson('catalogue/index_meta.json', { ...meta, graphVersion: 0 });
      assert.ok((await run(f)).some((l) => l.startsWith('Rebuilding the graph of catalogue')));
      assert.ok((await run(f)).includes(skipped));

      // An uncommitted file is still picked up, once.
      f.write('catalogue', 'src/draft.ts', fn('catalogueDraft'));
      assert.ok((await run(f)).some((l) => l.startsWith('Chunking 1 repos (1 skipped')));
      assert.ok((await run(f)).includes(skipped));

      f.commit('catalogue', 'first commit');
      const first = await run(f);
      assert.ok(first.some((l) => l.startsWith('Chunking 1 repos (1 skipped')), first.join('\n'));
      assert.ok((await f.rows()).some((c) => c.repoName === 'catalogue' && c.filePath === 'src/draft.ts'));
      assert.ok((await run(f)).some((l) => /^Skipping catalogue — unchanged \([0-9a-f]{7}\)$/.test(l)));
    }));
  });

  it('is treated as changed when git cannot read it', async (t) => {
    await withKbFixture(t, async (f) => {
      f.repo('shelf-api', { 'src/a.ts': fn('shelfAlpha') });
      emptyRepo(join(f.ws, 'catalogue'));
      emptyRepo(join(f.ws, 'loan-worker'));
      await run(f);

      // Not a repository any more, and a branch that points at nothing readable.
      rmSync(join(f.ws, 'catalogue', '.git', 'HEAD'));
      writeFileSync(join(f.ws, 'loan-worker', '.git', 'refs', 'heads', 'main'), 'broken\n');
      const logs = await run(f);
      assert.ok(logs.some((l) => l.startsWith('Chunking 2 repos (1 skipped')), logs.join('\n'));
    });
  });

  it('is skipped on the remote path too', async (t) => {
    await withKbFixture(t, async (f) => {
      const origin = join(f.ws, 'catalogue');
      emptyRepo(origin);
      const index = async (): Promise<string[]> => {
        const logs: string[] = [];
        await indexFromRemotes(f.project, [{ name: 'catalogue', cloneUrl: `file://${origin}` }], {
          config: f.config, scratchDir: join(f.ws, '..', 'scratch'), onProgress: (m) => logs.push(m),
        });
        return logs;
      };
      await index();
      assert.ok((await index()).includes(skipped));

      f.write('catalogue', 'src/a.ts', fn('catalogueAlpha'));
      f.commit('catalogue', 'first commit');
      assert.ok((await index()).some((l) => l.startsWith('Chunking 1 repos (0 skipped')));
    });
  });
});
