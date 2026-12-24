/**
 * Line text of graph hits: the working tree when the clone is at the graph's
 * commit, git objects on a full clone otherwise, nothing from a partial clone,
 * a symbolic link or a path with a newline; and the limits of one answer.
 * Runs on the distribution's git too (CI job history-git-2-39).
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { answerLineTexts, LINE_TEXT, lineTexts } from '../tools/line-text.js';
import type { ServerContext } from '../server.js';
import { makeRepo, tmp } from './_harness.js';

const ctx = { projectName: 'lines', directoryPath: null, indexReady: true } as ServerContext;
const SOURCE = ['export function lend(card: string) {', '  return `lent to ${card}`;', '}'].join('\n') + '\n';
const stash: Record<string, string | undefined> = {};
let root = '';
let outside = '';
const runs: string[][] = [];
const realRun = LINE_TEXT.run;

const git = (dir: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'pipe' }).toString().trim();

/** A clone of two commits: the graph is at `first`, HEAD has moved on. */
function moved(name: string): { dir: string; first: string } {
  const dir = makeRepo(root, name, { 'src/lend.ts': SOURCE, 'src/café menu.ts': 'const one = 1;\nconst deux = "é";\n' });
  const first = git(dir, 'rev-parse', 'HEAD');
  writeFileSync(join(dir, 'src', 'lend.ts'), `// moved\n${SOURCE}`);
  git(dir, 'commit', '-qam', 'two');
  return { dir, first };
}

const read = (repo: string, commit: string | undefined, path: string, line: number, omitted?: Map<string, string>) =>
  lineTexts(ctx, repo, commit, [{ path, line }], AbortSignal.timeout(20_000), omitted).then((m) => m.get(`${path}:${line}`));
const catFiles = () => runs.filter((a) => a.includes('cat-file')).length;

before(() => {
  stash.CODE_SEARCH_SOURCES_DIR = process.env.CODE_SEARCH_SOURCES_DIR;
  root = tmp('cs-lines-');
  outside = tmp('cs-lines-out-');
  process.env.CODE_SEARCH_SOURCES_DIR = root;
  LINE_TEXT.run = (cmd, args, opts) => {
    runs.push(args);
    return realRun(cmd, args, opts);
  };
});

after(() => {
  LINE_TEXT.run = realRun;
  if (stash.CODE_SEARCH_SOURCES_DIR === undefined) delete process.env.CODE_SEARCH_SOURCES_DIR;
  else process.env.CODE_SEARCH_SOURCES_DIR = stash.CODE_SEARCH_SOURCES_DIR;
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('lineTexts', () => {
  it('reads the working tree when HEAD is the graph commit, with no git objects', async () => {
    const dir = makeRepo(root, 'at-head', { 'src/lend.ts': SOURCE });
    const before = catFiles();
    assert.equal(await read('at-head', git(dir, 'rev-parse', 'HEAD'), 'src/lend.ts', 2), '  return `lent to ${card}`;');
    assert.equal(catFiles(), before);
  });

  it('reads the graph commit from the objects of a full clone once HEAD has moved', async () => {
    const { first } = moved('full');
    assert.equal(await read('full', first, 'src/lend.ts', 1), 'export function lend(card: string) {');
    // Sizes are bytes: a non-ASCII file does not shift the files after it.
    const got = await lineTexts(ctx, 'full', first, [{ path: 'src/café menu.ts', line: 2 }, { path: 'src/gone.ts', line: 1 }, { path: 'src/lend.ts', line: 3 }], AbortSignal.timeout(20_000));
    assert.deepEqual([...got], [['src/café menu.ts:2', 'const deux = "é";'], ['src/lend.ts:3', '}']]);
  });

  it('never asks a partial clone for a blob', async () => {
    const { dir, first } = moved('partial');
    git(dir, 'config', 'remote.origin.promisor', 'true');
    const before = catFiles();
    const omitted = new Map<string, string>();
    assert.equal(await read('partial', first, 'src/lend.ts', 1, omitted), undefined);
    assert.equal(catFiles(), before, 'cat-file was spawned');
    assert.deepEqual([...omitted.values()], ['file not available at the graph\'s commit']);

    const other = moved('partial-extension');
    git(other.dir, 'config', 'extensions.partialClone', 'origin');
    assert.equal(await read('partial-extension', other.first, 'src/lend.ts', 1), undefined);
    assert.equal(catFiles(), before);
  });

  it('refuses a symbolic link, a path out of the repo and a path with a newline', async () => {
    writeFileSync(join(outside, 'secret.txt'), 'outside the repo\n');
    const dir = makeRepo(root, 'links', { 'src/lend.ts': SOURCE, 'src/odd\nname.ts': 'const odd = 1;\n' });
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'src', 'link.ts'));
    const head = git(dir, 'rev-parse', 'HEAD');
    assert.equal(await read('links', head, 'src/link.ts', 1), undefined);
    assert.equal(await read('links', head, '../../secret.txt', 1), undefined);
    assert.equal(await read('links', head, 'src/odd\nname.ts', 1), undefined);
    assert.equal(await read('..', head, 'src/lend.ts', 1), undefined);
    assert.equal(await read('links', head, 'src/lend.ts', 1), 'export function lend(card: string) {');
  });

  it('gives no text past the end, for bytes that are no text, over 2 MB, or out of time', async () => {
    const dir = makeRepo(root, 'limits', {
      'bin.ts': Buffer.from([0x61, 0x00, 0x62, 0x0a, 0xff, 0xfe, 0x0a]),
      'big.ts': `${'x'.repeat(2 * 1024 * 1024)}\n`,
    });
    const head = git(dir, 'rev-parse', 'HEAD');
    const omitted = new Map<string, string>();
    assert.equal(await read('limits', head, 'bin.ts', 1, omitted), undefined);
    assert.equal(await read('limits', head, 'bin.ts', 2, omitted), undefined);
    assert.equal(await read('limits', head, 'bin.ts', 9, omitted), undefined);
    assert.equal(await read('limits', head, 'big.ts', 1, omitted), undefined);
    assert.equal(omitted.get('big.ts:1'), 'file over 2 MB');
    assert.equal(omitted.get('bin.ts:9'), 'line not in the file or not text');

    const late = new Map<string, string>();
    await lineTexts(ctx, 'limits', head, [{ path: 'bin.ts', line: 1 }], AbortSignal.abort(), late);
    assert.deepEqual([...late.values()], ['2 s time limit']);
  });
});

describe('answerLineTexts', () => {
  it('reads at most 50 files and says how many hits have no text, and why', async () => {
    const files = Object.fromEntries(Array.from({ length: 52 }, (_, i) => [`f${String(i).padStart(2, '0')}.ts`, `const v${i} = ${i};\n`]));
    const dir = makeRepo(root, 'many', files);
    const commits = new Map([['many', git(dir, 'rev-parse', 'HEAD')]]);
    const refs = Object.keys(files).map((path) => ({ repo: 'many', path, line: 1 }));
    const lines = await answerLineTexts(ctx, refs, commits);
    assert.equal(lines.text('many', 'f49.ts', 1), 'const v49 = 49;');
    assert.equal(lines.text('many', 'f50.ts', 1), undefined);
    assert.equal(lines.note, 'line text omitted for 2 hits (over 50 files in one answer)');

    mkdirSync(join(root, 'no-commit'), { recursive: true });
    const unknown = await answerLineTexts(ctx, [{ repo: 'many', path: 'f00.ts', line: 1 }], new Map());
    assert.equal(unknown.note, 'line text omitted for 1 hit (file not available at the graph\'s commit)');
  });
});
