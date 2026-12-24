/**
 * The source text of the lines graph hits name, at the commit the repo's graph
 * was built from: the working tree when the clone is at that commit, else git
 * objects on a full clone. A partial clone is never asked for a blob (git would
 * fetch it). Every limit and failure leaves a hit without its text, never more.
 */

import { existsSync, lstatSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readRepoFile } from '@esankhan3/anvil-knowledge-core';
import { gitEnv, runNice, type RunFn } from '../git-exec.js';
import type { ServerContext } from '../server.js';
import { sourcesRoot } from './files.js';
import { pinInRoot } from './repo-args.js';
import { headFromFiles } from './tracked-files.js';

/** Mutable only so tests can reach the limits and see the git runs. */
export const LINE_TEXT = {
  /** Distinct files per answer. */
  maxFiles: 50,
  maxFileBytes: 2 * 1024 * 1024,
  /** Per answer, in all. */
  timeoutMs: 2_000,
  run: runNice as RunFn,
};

export interface LineRef { path: string; line: number }

const UNAVAILABLE = 'file not available at the graph\'s commit';
const TOO_BIG = 'file over 2 MB';
const TOO_SLOW = '2 s time limit';
const TOO_MANY = 'over 50 files in one answer';
const NOT_TEXT = 'line not in the file or not text';

const lineKey = (ref: LineRef): string => `${ref.path}:${ref.line}`;

interface Contents { files: Map<string, string>; tooBig: Set<string> }

/** True when the clone is in the hosted clone root; else the paths are a local workspace's. */
function hosted(): boolean {
  const root = process.env.CODE_SEARCH_SOURCES_DIR;
  return !!root && existsSync(root);
}

/** The clone's real folder, when `repo` is one inside the clone root. */
async function cloneDir(ctx: ServerContext, repo: string): Promise<string | null> {
  const root = sourcesRoot(ctx);
  if (!root || repo === '' || repo === '.' || repo === '..' || /[\\/\0]/.test(repo)) return null;
  const path = join(root, repo);
  if (!existsSync(path)) return null;
  const pin = await pinInRoot(root, { name: repo, path });
  return 'real' in pin ? pin.real : null;
}

const gitOptions = (dir: string, signal: AbortSignal) => ({
  env: {
    ...gitEnv({ home: join(tmpdir(), 'code-search-git-home'), serverUrl: '', token: null }),
    GIT_NO_LAZY_FETCH: '1',
    GIT_CEILING_DIRECTORIES: dirname(dir),
    GIT_OPTIONAL_LOCKS: '0',
  },
  signal,
  killGraceMs: 500,
});

const git = (dir: string, args: string[]): string[] => ['-C', dir, '-c', 'safe.directory=*', ...args];

/** clone folder -> whether it holds every object, until its config changes. */
const fullClones = new Map<string, { mtimeMs: number; full: boolean }>();

/** Neither `remote.origin.promisor` nor `extensions.partialClone` is set. */
async function isFullClone(dir: string, signal: AbortSignal): Promise<boolean> {
  let mtimeMs: number;
  try { mtimeMs = statSync(join(dir, '.git', 'config')).mtimeMs; } catch { return false; }
  const known = fullClones.get(dir);
  if (known?.mtimeMs === mtimeMs) return known.full;
  const r = await LINE_TEXT.run('git', git(dir, ['config', '--local', '--get-regexp', '^(remote\\.origin\\.promisor|extensions\\.partialclone)$']), gitOptions(dir, signal));
  // 1: neither is set. 0: one is. Anything else says nothing, and is asked again.
  if (r.code !== 0 && r.code !== 1) return false;
  const full = r.code === 1;
  fullClones.set(dir, { mtimeMs, full });
  return full;
}

/** `commit:path` of each path through `git cat-file --batch`, after their sizes through --batch-check. */
async function fromObjects(dir: string, commit: string, paths: string[], signal: AbortSignal): Promise<Contents> {
  const out: Contents = { files: new Map(), tooBig: new Set() };
  const run = (mode: string, wanted: string[], outCap: number) => LINE_TEXT.run('git', git(dir, ['cat-file', mode]), {
    ...gitOptions(dir, signal),
    input: wanted.map((p) => `${commit}:${p}\n`).join(''),
    // One character per byte, so the sizes git prints are string lengths.
    encoding: 'latin1',
    outCap,
  });
  const blob = /^[0-9a-f]+ blob (\d+)$/;
  const checked = await run('--batch-check', paths, 1024 * 1024);
  if (checked.code !== 0 || signal.aborted) return out;
  const sizes = checked.stdout.split('\n');
  let total = 0;
  const wanted = paths.filter((path, i) => {
    const size = blob.exec(sizes[i] ?? '')?.[1];
    if (size === undefined) return false;
    if (Number(size) > LINE_TEXT.maxFileBytes) { out.tooBig.add(path); return false; }
    total += Number(size) + 128;
    return true;
  });
  if (wanted.length === 0) return out;
  const read = await run('--batch', wanted, total);
  if (read.code !== 0 || signal.aborted) return out;
  let at = 0;
  for (const path of wanted) {
    const end = read.stdout.indexOf('\n', at);
    if (end < 0) break;
    const size = blob.exec(read.stdout.slice(at, end))?.[1];
    at = end + 1;
    if (size === undefined) continue;
    out.files.set(path, Buffer.from(read.stdout.slice(at, at + Number(size)), 'latin1').toString('utf8'));
    at += Number(size) + 1;
  }
  return out;
}

/** The files of the working tree, through the symlink-safe reader. */
function fromWorkingTree(dir: string, paths: string[], signal: AbortSignal): Contents {
  const out: Contents = { files: new Map(), tooBig: new Set() };
  for (const path of paths) {
    if (signal.aborted) break;
    const content = readRepoFile(dir, path, { maxBytes: LINE_TEXT.maxFileBytes });
    if (content !== null) out.files.set(path, content);
    else {
      try {
        const stat = lstatSync(join(dir, path));
        if (stat.isFile() && stat.size > LINE_TEXT.maxFileBytes) out.tooBig.add(path);
      } catch { /* not there */ }
    }
  }
  return out;
}

async function contentsAt(ctx: ServerContext, repo: string, commit: string | undefined, paths: string[], signal: AbortSignal): Promise<Contents> {
  const none: Contents = { files: new Map(), tooBig: new Set() };
  const dir = await cloneDir(ctx, repo);
  if (!dir || paths.length === 0 || signal.aborted) return none;
  const head = await headFromFiles(dir);
  if (head && head === commit) return fromWorkingTree(dir, paths, signal);
  // A local workspace is read as it stands, never its objects; one that is no
  // git checkout has no commit to compare.
  if (!hosted()) return !head || !commit ? fromWorkingTree(dir, paths, signal) : none;
  if (!commit || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(commit) || !(await isFullClone(dir, signal))) return none;
  return fromObjects(dir, commit, paths, signal);
}

/**
 * `path:line` -> the text of that line of `repo` at `commit`, for the refs it
 * can read before `signal` aborts. `omitted` gets the reason of each other ref.
 */
export async function lineTexts(
  ctx: ServerContext,
  repo: string,
  commit: string | undefined,
  refs: readonly LineRef[],
  signal: AbortSignal,
  omitted?: Map<string, string>,
): Promise<Map<string, string>> {
  // The batch protocol of cat-file is one name per line.
  const paths = [...new Set(refs.map((r) => r.path))].filter((p) => !/[\n\r\0]/.test(p));
  let contents: Contents = { files: new Map(), tooBig: new Set() };
  try {
    contents = await contentsAt(ctx, repo, commit, paths, signal);
  } catch { /* no text */ }
  const lines = new Map<string, string[]>();
  const out = new Map<string, string>();
  for (const ref of refs) {
    const content = contents.files.get(ref.path);
    if (content === undefined) {
      omitted?.set(lineKey(ref), contents.tooBig.has(ref.path) ? TOO_BIG : signal.aborted ? TOO_SLOW : UNAVAILABLE);
      continue;
    }
    let all = lines.get(ref.path);
    if (!all) lines.set(ref.path, (all = content.split('\n')));
    const line = all[ref.line - 1]?.replace(/\r$/, '');
    if (line === undefined || /[\0\ufffd]/.test(line)) omitted?.set(lineKey(ref), NOT_TEXT);
    else out.set(lineKey(ref), line);
  }
  return out;
}

export interface AnswerLines {
  /** The text of a line asked for, when it was read. */
  text(repo: string, path: string, line: number | undefined): string | undefined;
  /** `line text omitted for N hits (<reason>)`, or ''. */
  note: string;
}

export const NO_LINES: AnswerLines = { text: () => undefined, note: '' };

/**
 * The lines of one answer's hits, in the order shown: at most 50 distinct
 * files and 2 s in all. `commits` holds each repo's graph commit.
 */
export async function answerLineTexts(
  ctx: ServerContext,
  refs: ReadonlyArray<LineRef & { repo: string }>,
  commits: ReadonlyMap<string, string>,
): Promise<AnswerLines> {
  if (refs.length === 0 || !sourcesRoot(ctx)) return NO_LINES;
  const files = new Set<string>();
  const byRepo = new Map<string, LineRef[]>();
  const reasons = new Map<string, string>();
  const full = (repo: string, ref: LineRef) => `${repo}\0${lineKey(ref)}`;
  for (const ref of refs) {
    const file = `${ref.repo}\0${ref.path}`;
    if (!files.has(file) && files.size >= LINE_TEXT.maxFiles) { reasons.set(full(ref.repo, ref), TOO_MANY); continue; }
    files.add(file);
    const list = byRepo.get(ref.repo);
    if (list) list.push(ref);
    else byRepo.set(ref.repo, [ref]);
  }
  const signal = AbortSignal.timeout(LINE_TEXT.timeoutMs);
  const texts = new Map<string, string>();
  for (const [repo, wanted] of byRepo) {
    const omitted = new Map<string, string>();
    for (const [key, text] of await lineTexts(ctx, repo, commits.get(repo), wanted, signal, omitted)) texts.set(`${repo}\0${key}`, text);
    for (const [key, reason] of omitted) reasons.set(`${repo}\0${key}`, reason);
  }
  const missed = refs.filter((r) => !texts.has(full(r.repo, r)));
  const why = [...new Set(missed.map((r) => reasons.get(full(r.repo, r)) ?? UNAVAILABLE))];
  return {
    text: (repo, path, line) => (line === undefined ? undefined : texts.get(full(repo, { path, line }))),
    note: missed.length ? `line text omitted for ${missed.length} ${missed.length === 1 ? 'hit' : 'hits'} (${why.join('; ')})` : '',
  };
}
