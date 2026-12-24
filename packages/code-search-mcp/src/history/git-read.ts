/**
 * Reading a clone's history: git processes behind two concurrency gates, with
 * a time limit that includes the wait for a slot and an output cap that is
 * always reported; the parsers of what git prints; commit resolution; and who
 * wrote a path.
 *
 * Every read is for a clone whose historyState is `ready` (store.ts): on any
 * other clone git would fetch missing objects one by one. runGitRead and
 * streamGit do not check it; resolveLocal and authorsForPath do.
 */

import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { gitEnv, runNice, type RunFn } from '../git-exec.js';
import { readHead } from '../fresh/clone-versions.js';
import { ConcurrencyGate } from '../zoekt/gate.js';
import { historyDays, historyState, windowStart } from './store.js';

/** Mutable only so tests can reach them with small inputs. */
export const READ_LIMITS = {
  /** resolveLocal's two git calls. */
  resolveTimeoutMs: 15_000,
  authorsTimeoutMs: 10_000,
  authorsOutCap: 16 * 1024 * 1024,
  authorsCacheMax: 256,
};

/**
 * Per process. `point` serves show, diff, blame, authorsForPath and path
 * filters; `pickaxe` serves diff search, so one search never starves them.
 * A full queue throws BusyError.
 */
export const historyGates = {
  point: new ConcurrencyGate(2, 16),
  pickaxe: new ConcurrencyGate(1, 4),
};

export class HistoryReadTimeout extends Error {
  constructor(readonly repo: string, readonly timeoutMs: number) {
    super(`reading the history of ${repo} timed out after ${Math.round(timeoutMs / 1000)} s`);
    this.name = 'HistoryReadTimeout';
  }
}

export class HistoryReadError extends Error {
  constructor(readonly repo: string, readonly reason: 'truncated' | 'git') {
    super(reason === 'truncated' ? `the history of ${repo} is larger than one read allows` : `git could not read the history of ${repo}`);
    this.name = 'HistoryReadError';
  }
}

// ---------------------------------------------------------------- running --

const BASE_ARGS = ['-c', 'safe.directory=*', '-c', 'core.quotePath=false', '-c', 'gc.auto=0'];

const readEnv = (): Record<string, string> => ({
  ...gitEnv({ home: join(tmpdir(), 'code-search-git-home'), serverUrl: 'https://github.com', token: null }),
  GIT_OPTIONAL_LOCKS: '0',
});

/** An abort signal that fires after `ms` or with `outer`, telling the two apart. */
function deadline(ms: number, outer?: AbortSignal): { signal: AbortSignal; expired: () => boolean; done: () => void } {
  const ctl = new AbortController();
  let expired = false;
  const timer = setTimeout(() => { expired = true; ctl.abort(); }, ms);
  const onOuter = () => ctl.abort(outer!.reason);
  if (outer?.aborted) onOuter();
  else outer?.addEventListener('abort', onOuter, { once: true });
  return {
    signal: ctl.signal,
    expired: () => expired,
    done: () => { clearTimeout(timer); outer?.removeEventListener('abort', onOuter); },
  };
}

export interface GitReadOptions {
  gate: ConcurrencyGate;
  /** Includes the wait for a slot. */
  timeoutMs: number;
  /** Characters of stdout kept; more sets `truncated`. */
  outCap: number;
  signal?: AbortSignal;
  run?: RunFn;
}

export interface GitReadResult { code: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }

/**
 * One `git -C dir <args>` through a gate. Never throws on a non-zero exit or a
 * timeout; throws BusyError on a full queue. A caller must look at
 * `truncated` and say so or fail: the parsers below cannot tell.
 */
export async function runGitRead(dir: string, args: string[], opts: GitReadOptions): Promise<GitReadResult> {
  const d = deadline(opts.timeoutMs, opts.signal);
  try {
    return await opts.gate.run(async () => {
      const r = await (opts.run ?? runNice)('git', ['-C', dir, ...BASE_ARGS, ...args], { env: readEnv(), signal: d.signal, outCap: opts.outCap });
      const truncated = r.stdoutTruncated === true || r.stdout.length > opts.outCap;
      return { code: r.code, stdout: truncated ? r.stdout.slice(0, opts.outCap) : r.stdout, stderr: r.stderr, timedOut: d.expired(), truncated };
    }, d.signal);
  } catch (e) {
    if (!d.expired()) throw e;
    return { code: null, stdout: '', stderr: '', timedOut: true, truncated: false };
  } finally {
    d.done();
  }
}

/**
 * git's NUL-separated output (`-z`) read as it arrives, `fieldCount` fields per
 * record, with no size cap: one record is in memory at a time. `complete` is
 * false when git failed, ran out of time or ended inside a record. What
 * `onRecord` throws stops git and is thrown.
 */
export async function streamGit(
  dir: string,
  args: string[],
  onRecord: (fields: string[]) => void,
  opts: { timeoutMs: number; fieldCount: number; signal?: AbortSignal; run?: RunFn },
): Promise<{ complete: boolean }> {
  const d = deadline(opts.timeoutMs, opts.signal);
  const stop = new AbortController();
  d.signal.addEventListener('abort', () => stop.abort(), { once: true });
  if (d.signal.aborted) stop.abort();
  let parts: string[] = [];
  let fields: string[] = [];
  let failed: { error: unknown } | null = null;
  const onStdout = (chunk: string): void => {
    if (failed) return;
    try {
      let from = 0;
      for (let i = chunk.indexOf('\0'); i >= 0; i = chunk.indexOf('\0', from)) {
        parts.push(chunk.slice(from, i));
        from = i + 1;
        fields.push(parts.join(''));
        parts = [];
        if (fields.length === opts.fieldCount) {
          const record = fields;
          fields = [];
          onRecord(record);
        }
      }
      if (from < chunk.length) parts.push(chunk.slice(from));
    } catch (error) {
      failed = { error };
      stop.abort();
    }
  };
  try {
    const r = await (opts.run ?? runNice)('git', ['-C', dir, ...BASE_ARGS, ...args], { env: readEnv(), signal: stop.signal, onStdout });
    if (failed) throw (failed as { error: unknown }).error;
    return { complete: r.code === 0 && !d.signal.aborted && parts.length === 0 && fields.length === 0 };
  } finally {
    d.done();
  }
}

// ---------------------------------------------------------------- parsers --

export interface BlameLine {
  /** Line number in the blamed version, from 1. */
  line: number;
  sha: string;
  authorName: string;
  authorEmail: string;
  /** Seconds since the epoch. */
  authorTime: number;
  committerTime: number;
  summary: string;
  /** The line is older than `--since`: `sha` is where blame stopped, not who wrote it. */
  boundary: boolean;
}

type BlameCommit = Omit<BlameLine, 'line' | 'sha'>;

/** `git blame --porcelain`; a last entry without its content line is dropped. */
export function parseBlame(out: string): BlameLine[] {
  const commits = new Map<string, BlameCommit>();
  const lines: BlameLine[] = [];
  let entry: { sha: string; line: number; commit: BlameCommit } | null = null;
  for (const text of out.split('\n')) {
    if (!entry) {
      const m = /^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/.exec(text);
      if (!m) continue;
      let commit = commits.get(m[1]);
      if (!commit) commits.set(m[1], (commit = { authorName: '', authorEmail: '', authorTime: 0, committerTime: 0, summary: '', boundary: false }));
      entry = { sha: m[1], line: Number(m[2]), commit };
    } else if (text.startsWith('\t')) {
      lines.push({ line: entry.line, sha: entry.sha, ...entry.commit });
      entry = null;
    } else {
      const space = text.indexOf(' ');
      const key = space < 0 ? text : text.slice(0, space);
      const value = space < 0 ? '' : text.slice(space + 1);
      if (key === 'author') entry.commit.authorName = value;
      else if (key === 'author-mail') entry.commit.authorEmail = value.replace(/^<|>$/g, '');
      else if (key === 'author-time') entry.commit.authorTime = Number(value);
      else if (key === 'committer-time') entry.commit.committerTime = Number(value);
      else if (key === 'summary') entry.commit.summary = value;
      else if (key === 'boundary') entry.commit.boundary = true;
    }
  }
  return lines;
}

export interface ShowCommit {
  sha: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authorDate: string;
  commitDate: string;
  message: string;
}

/** `git show -s -z --format=%H%x00%P%x00%aN%x00%aE%x00%aI%x00%cI%x00%B`; null when a field is missing. */
export function parseShow(out: string): ShowCommit | null {
  const f = out.split('\0');
  if (f.length < 7 || !/^[0-9a-f]{40}$/.test(f[0])) return null;
  return {
    sha: f[0],
    parents: f[1] ? f[1].split(' ') : [],
    authorName: f[2],
    authorEmail: f[3],
    authorDate: f[4],
    commitDate: f[5],
    message: f[6].replace(/\n+$/, ''),
  };
}

/** The NUL-terminated fields of `out`: a cut last field is left out. */
const zFields = (out: string): string[] => out.split('\0').slice(0, -1);

export interface NumstatEntry {
  path: string;
  /** Renames and copies only. */
  oldPath?: string;
  /** null: a binary file. */
  added: number | null;
  deleted: number | null;
}

/** `--numstat -z`: `<added>\t<deleted>\t<path>\0`, a rename as `<added>\t<deleted>\t\0<old>\0<new>\0`. */
export function parseNumstat(out: string): NumstatEntry[] {
  const f = zFields(out);
  const entries: NumstatEntry[] = [];
  for (let i = 0; i < f.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(f[i]);
    if (!m) continue;
    const counts = { added: m[1] === '-' ? null : Number(m[1]), deleted: m[2] === '-' ? null : Number(m[2]) };
    if (m[3]) entries.push({ path: m[3], ...counts });
    else if (i + 2 < f.length) {
      entries.push({ path: f[i + 2], oldPath: f[i + 1], ...counts });
      i += 2;
    }
  }
  return entries;
}

export interface NameStatusEntry {
  /** `A`, `M`, `D`, `T`, or `R097` / `C075`. */
  status: string;
  path: string;
  oldPath?: string;
}

/** `--name-status -z`: `<status>\0<path>\0`, with two paths after R and C. */
export function parseNameStatus(out: string): NameStatusEntry[] {
  const f = zFields(out);
  const entries: NameStatusEntry[] = [];
  for (let i = 0; i + 1 < f.length;) {
    const status = f[i];
    if (status[0] === 'R' || status[0] === 'C') {
      if (i + 2 >= f.length) break;
      entries.push({ status, oldPath: f[i + 1], path: f[i + 2] });
      i += 3;
    } else {
      entries.push({ status, path: f[i + 1] });
      i += 2;
    }
  }
  return entries;
}

// -------------------------------------------------------------- resolving --

/**
 * The commit `input` (7-40 hex) names on the default branch of a ready clone.
 * null: not ready, not a commit here, or not an ancestor of HEAD (such as one a
 * force-push removed that is still on disk). Branch and tag names are not
 * resolved here. Throws HistoryReadTimeout, and BusyError on a full queue.
 */
export async function resolveLocal(dir: string, input: string): Promise<{ sha: string } | { ambiguous: true } | null> {
  if (!/^[0-9a-f]{7,40}$/i.test(input)) return null;
  const real = await realpath(dir).catch(() => null);
  if (!real || await historyState(real) !== 'ready') return null;
  const git = async (args: string[]) => {
    const r = await runGitRead(real, args, { gate: historyGates.point, timeoutMs: READ_LIMITS.resolveTimeoutMs, outCap: 1024 });
    if (r.timedOut) throw new HistoryReadTimeout(basename(dir), READ_LIMITS.resolveTimeoutMs);
    return r;
  };
  // Without --quiet, which would also hide that a short SHA is ambiguous.
  const found = await git(['rev-parse', '--verify', '--end-of-options', `${input}^{commit}`]);
  if (found.code !== 0) return /is ambiguous/.test(found.stderr) ? { ambiguous: true } : null;
  const sha = found.stdout.trim();
  // A ref that only looks like a SHA resolves to a commit that does not start with it.
  if (!/^[0-9a-f]{40}$/.test(sha) || !sha.startsWith(input.toLowerCase())) return null;
  return (await git(['merge-base', '--is-ancestor', sha, 'HEAD'])).code === 0 ? { sha } : null;
}

// ---------------------------------------------------------------- authors --

const KNOWN_BOTS = new Set([
  'dependabot', 'dependabot-preview', 'renovate', 'renovate-bot', 'github-actions', 'snyk-bot', 'greenkeeper',
  'mergify', 'semantic-release-bot', 'pre-commit-ci', 'imgbot', 'allcontributors', 'codecov', 'copilot-swe-agent',
]);

export function isBotAuthor(author: { name: string; email: string; login?: string }): boolean {
  if (/^(\d+\+)?[^@]+\[bot\]@users\.noreply\.github\.com$/i.test(author.email)) return true;
  return [author.login, author.name].some((v) => {
    const id = (v ?? '').toLowerCase();
    return id.endsWith('[bot]') || KNOWN_BOTS.has(id);
  });
}

export interface PathAuthor {
  name: string;
  /** For matching only: never printed. */
  email: string;
  /** From a GitHub noreply address. */
  login?: string;
  commits: number;
  lastCommitAt: string;
}

const authorsCache = new Map<string, PathAuthor[]>();

/**
 * Who committed to a file or folder ('' = the whole repo) of the default
 * branch in the last `sinceDays` days (at most the history window), merges
 * left out, most commits first. `repo` is a clone folder under `root`
 * (CODE_SEARCH_SOURCES_DIR), or the clone's absolute path.
 * [] means no such commit, or a clone that is not ready; a read that could not
 * be completed throws HistoryReadTimeout, HistoryReadError or BusyError.
 */
export async function authorsForPath(
  repo: string,
  pathOrPrefix: string,
  opts: { sinceDays: number; root?: string; now?: Date },
): Promise<PathAuthor[]> {
  const root = opts.root ?? process.env.CODE_SEARCH_SOURCES_DIR ?? '';
  // Without a root a folder name would be looked up under the working directory and read as "no commits".
  if (!root && !isAbsolute(repo)) throw new HistoryReadError(repo, 'git');
  const real = await realpath(resolve(root, repo)).catch(() => null);
  if (!real || await historyState(real) !== 'ready') return [];
  const since = windowStart(opts.now, Math.min(opts.sinceDays, historyDays()!)).toISOString().replace('.000Z', 'Z');
  const path = pathOrPrefix === '.' ? '' : pathOrPrefix;
  const key = JSON.stringify([real, (await readHead(real))?.commit, path, since]);
  const cached = authorsCache.get(key);
  if (cached) {
    authorsCache.delete(key);
    authorsCache.set(key, cached);
    return cached;
  }

  const r = await runGitRead(
    real,
    ['log', '--no-renames', '--no-merges', '-z', '--format=%aN%x00%aE%x00%ct', `--since=${since}`, 'HEAD', ...(path ? ['--', `:(literal)${path}`] : [])],
    { gate: historyGates.point, timeoutMs: READ_LIMITS.authorsTimeoutMs, outCap: READ_LIMITS.authorsOutCap },
  );
  if (r.timedOut) throw new HistoryReadTimeout(repo, READ_LIMITS.authorsTimeoutMs);
  if (r.truncated) throw new HistoryReadError(repo, 'truncated');
  if (r.code !== 0) throw new HistoryReadError(repo, 'git');

  const byEmail = new Map<string, { name: string; commits: number; last: number }>();
  const f = zFields(r.stdout);
  for (let i = 0; i + 2 < f.length; i += 3) {
    const email = f[i + 1].toLowerCase();
    const at = Number(f[i + 2]);
    const a = byEmail.get(email);
    if (!a) byEmail.set(email, { name: f[i], commits: 1, last: at });
    else {
      a.commits++;
      if (at > a.last) { a.last = at; a.name = f[i]; }
    }
  }
  const authors = [...byEmail]
    .sort(([, a], [, b]) => b.commits - a.commits || b.last - a.last)
    .map(([email, a]): PathAuthor => {
      const login = /^(?:\d+\+)?([a-z0-9-]+)@users\.noreply\.github\.com$/.exec(email)?.[1];
      return { name: a.name, email, ...(login ? { login } : {}), commits: a.commits, lastCommitAt: new Date(a.last * 1000).toISOString().replace('.000Z', 'Z') };
    });

  authorsCache.set(key, authors);
  if (authorsCache.size > READ_LIMITS.authorsCacheMax) authorsCache.delete(authorsCache.keys().next().value!);
  return authors;
}
