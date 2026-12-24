/**
 * Symbolic links in a repo are never read: a committed link can point anywhere
 * on the host.
 */

import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import {
  buildAstGraph, chunkChangedFiles, chunkRepo, detectWorkspace, extractCrossRepoSignals, getAllChanges,
  getWorkingTreeState, isRepoFile, listRepoDir, readRepoFile, readRepoFileChecked, repoRealRoot, walkDir,
} from '@esankhan3/anvil-knowledge-core';

let base: string;
let root: string;
const MARK = 'OUTSIDE_MARKER';
const write = (rel: string, content: string): void => {
  fs.mkdirSync(dirname(join(base, rel)), { recursive: true });
  fs.writeFileSync(join(base, rel), content);
};
const git = (...args: string[]): string => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf-8' });

before(() => {
  base = fs.mkdtempSync(join(tmpdir(), 'safe-fs-'));
  root = join(base, 'repo');
  write('outside/secret.txt', `export const ${MARK} = 'x';\n`);
  write('outside/dir/inner.ts', `export function ${MARK}_inner() {}\n`);
  write('outside/tsconfig.json', JSON.stringify({ compilerOptions: { paths: { 'aliased/*': ['src/*'] } } }));
  write('outside/go.mod', 'module example.com/outside\n');
  write('repo/src/real.ts', 'export function real() {}\n');
  write('repo/src/main.ts', "import { real } from 'aliased/real';\nimport './leak';\nimport './shared/inner';\n");
  write('repo/h/h.go', 'package h\n\nimport "example.com/outside/store"\n');
  write('repo/store/s.go', 'package store\n');
  fs.symlinkSync('../../outside/secret.txt', join(root, 'src/leak.ts'));
  fs.symlinkSync('../../outside/dir', join(root, 'src/shared'));
  fs.symlinkSync('../outside/tsconfig.json', join(root, 'tsconfig.json'));
  fs.symlinkSync('../outside/go.mod', join(root, 'go.mod'));
});

after(() => fs.rmSync(base, { recursive: true, force: true }));

describe('safe-fs', () => {
  it('U20: reads regular files of the repo only', () => {
    execFileSync('mkfifo', [join(root, 'pipe')]);
    assert.equal(readRepoFile(root, 'src/real.ts'), 'export function real() {}\n');
    assert.equal(readRepoFile(root, join(root, 'src/real.ts')), 'export function real() {}\n');
    assert.equal(readRepoFile(root, 'src/leak.ts'), null);
    assert.equal(readRepoFile(root, 'src/shared/inner.ts'), null, 'through a linked folder');
    assert.equal(readRepoFile(root, '../outside/secret.txt'), null);
    assert.equal(readRepoFile(root, join(root, '..', 'outside', 'secret.txt')), null);
    assert.equal(readRepoFile(root, 'pipe'), null);
    assert.equal(readRepoFile(root, 'src'), null);
    assert.equal(readRepoFile(root, 'nope'), null);
    assert.equal(readRepoFile(root, 'src/real.ts', { maxBytes: 3 }), null);
    assert.deepEqual(readRepoFileChecked(root, 'src/real.ts', { maxBytes: 3 }), { tooLarge: true });
    assert.deepEqual(readRepoFileChecked(root, 'src/real.ts', { maxBytes: 26 }), { text: 'export function real() {}\n' });
    assert.equal(readRepoFileChecked(root, 'src/leak.ts', { maxBytes: 3 }), null, 'a link is unreadable, not too large');
    assert.equal(readRepoFileChecked(root, 'pipe', { maxBytes: 3 }), null);
    assert.equal(readRepoFileChecked(root, 'nope'), null);
    assert.equal(isRepoFile(root, 'src/real.ts'), true);
    assert.equal(isRepoFile(root, 'go.mod'), false);
    assert.deepEqual(listRepoDir(root, 'src').map((e) => e.name).sort(), ['main.ts', 'real.ts']);
    assert.deepEqual(listRepoDir(root, 'src/shared'), []);
    assert.deepEqual(listRepoDir(root, '..'), []);
    fs.unlinkSync(join(root, 'pipe'));

    // The repo folder itself may be a link.
    const link = join(base, 'linked-repo');
    fs.symlinkSync('repo', link);
    assert.equal(readRepoFile(link, 'src/real.ts'), 'export function real() {}\n');
    assert.equal(readRepoFile(link, 'src/leak.ts'), null);
    assert.equal(repoRealRoot(link), repoRealRoot(root));
    assert.ok(listRepoDir(link, link).some((e) => e.name === 'src'));
  });

  it('U19: a link yields no walked file, chunk, node, edge, signal or config', async () => {
    const outside = join(repoRealRoot(base), 'outside');
    const opened: string[] = [];
    const readFileSync = fs.readFileSync;
    mock.method(fs, 'readFileSync', ((path: fs.PathOrFileDescriptor, ...rest: never[]) => {
      if (typeof path === 'string' && path.startsWith(base) && fs.existsSync(path) && fs.realpathSync(path).startsWith(outside)) opened.push(path);
      return (readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFileSync);
    syncBuiltinESMExports();
    try {
      const files: string[] = [];
      const stats = { symlinks: 0 };
      walkDir(root, files, new Set(), { configs: [], stats });
      assert.equal(stats.symlinks, 4);
      assert.deepEqual(files.map((f) => relative(root, f)).sort(), ['h/h.go', 'src/main.ts', 'src/real.ts', 'store/s.go']);

      const chunks = await chunkRepo(root, 'repo', 'p', { maxTokens: 500 });
      const changed = await chunkChangedFiles(root, 'repo', 'p', { maxTokens: 500 },
        { added: ['src/leak.ts', 'src/shared/inner.ts'], modified: [], deleted: [] });
      assert.equal(changed.chunks.length, 0);
      const graph = await buildAstGraph(root, { workspaceMap: detectWorkspace(root) });
      const signals = extractCrossRepoSignals(root);
      assert.ok(!JSON.stringify([chunks, changed, graph, signals]).includes(MARK));
      assert.deepEqual(graph.links.filter((e) => e.type === 'imports'), [], 'neither the linked tsconfig nor go.mod was read');
      assert.deepEqual(opened, []);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
  });

  it('drops the old chunks of a file that became a link', async () => {
    git('init', '-q');
    write('repo/src/turns.ts', 'export function turns() {}\n');
    git('add', '-A');
    git('commit', '-qm', 'one');
    const first = git('rev-parse', 'HEAD').trim();
    fs.unlinkSync(join(root, 'src/turns.ts'));
    fs.symlinkSync('../../outside/secret.txt', join(root, 'src/turns.ts'));
    assert.deepEqual(getWorkingTreeState(root), { 'src/turns.ts': 'skipped' });
    git('commit', '-qam', 'two');

    const diff = getAllChanges(root, first);
    assert.deepEqual(diff.modified, ['src/turns.ts'], 'a type change is a change');
    const result = await chunkChangedFiles(root, 'repo', 'p', { maxTokens: 500 }, diff, undefined,
      { 'src/turns.ts': { contentHash: 'old', chunkCount: 1 } });
    assert.deepEqual(result.deletedFiles, ['src/turns.ts']);
    assert.deepEqual(result.fileIndex, {});
  });
});
