/**
 * Versioned clones (CODE_SEARCH_FRESH_CLONES=1): each repo
 * folder under the clone root is a relative symlink to one version directory
 * under `.versions/<folder>/<n>-<sha12>`. An update builds the next version
 * beside the current one (working tree and objects hard-linked, the rest of
 * .git copied), fetches and checks out there, and switches the link with one
 * rename(2), so a reader that resolved the link sees one whole version and
 * never waits. Writers (the poller, the clone-update CLI, a clone sync's Zoekt
 * index) take a per-repo lock directory first. Retired versions are deleted
 * only after FRESH_LIMITS.retiredKeepMs and never while an index run is going.
 */

import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { retryEinval } from '../fs-retry.js';
import { parseOrigin } from '../repo-identity.js';
import { redactToken, runNice, runTimed, type RunFn } from '../git-exec.js';
import { ConcurrencyGate } from '../zoekt/gate.js';
import {
  DiskGuard, HISTORY_LIMITS, RECLAIM_FILE, cloneReady, dataDirOf, deleteMarker, emptyMigrateState, gbText, historyDays, historyOn,
  migrateStatePath, readMarker, readMigrateState, writeMarker, writeMigrateState, type MigrateState,
} from '../history/store.js';

/** Mutable only so tests can reach them with small inputs. */
export const FRESH_LIMITS = {
  /** Clone updates at once (poller). */
  fetchConcurrency: 4,
  /** zoekt-git-index runs at once (poller). */
  zoektConcurrency: 2,
  /** Updates per org and cycle; the rest wait for the next cycle. */
  maxSwapsPerCycle: 50,
  /** Kill a copy, fetch or checkout after this long. */
  fetchTimeoutMs: 300_000,
  /** Kill zoekt-git-index after this long. */
  zoektTimeoutMs: 300_000,
  /** How long to wait for the web server to list the new commit. */
  zoektListedWaitMs: 15_000,
  /** Poll interval for that. */
  zoektListPollMs: 200,
  /** A lock (or a tmp-* directory) older than this is taken for left over by a dead writer. */
  lockStaleMs: 900_000,
  /** A retired version is kept this long (readers pinned to it finish). */
  retiredKeepMs: 600_000,
  /** Repos per GraphQL page. */
  pageSize: 100,
  /** Pages per org and cycle (60 = 6,000 repos). */
  maxPages: 60,
  /** Wait between two pages. */
  pageGapMs: 500,
  /** Share of the GraphQL limit the poller may spend per window. */
  pollerShareOfLimit: 0.15,
  /** First back-off after a failed cycle; doubles per failure in a row. */
  backoffBaseMs: 120_000,
  backoffMaxMs: 1_800_000,
  /** Least time between two garbage collections. */
  gcEveryMs: 60_000,
};

export const VERSIONS = '.versions';
export const LOCKS = '.locks';

/** Commit name of a version directory for a repo with no commit (empty repo). */
const NO_COMMIT = '000000000000';
const VERSION_RE = /^(\d+)-([0-9a-f]{12})$/;

/** What the layout keeps in the clone root besides clone folders: the version and lock
 *  directories, the repo-meta file (and its temp), and link temps
 *  (`.<folder>.lnk-<n>`). A repo folder may start with a dot (`.github-private`). */
const LINK_TEMP = /^\..+\.lnk-[0-9a-f]+$/;

/** A folder name a writer may touch: one path segment, none of the layout's own names. */
export function validFolder(folder: string): boolean {
  return folder.length > 0 && folder.length <= 255 && !/[/\\\0]/.test(folder)
    && folder !== '.' && folder !== '..' && folder !== VERSIONS && folder !== LOCKS
    && !folder.startsWith('.repo-meta.tsv') && !LINK_TEMP.test(folder);
}

// ------------------------------------------------------------------ reads --

const HEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

async function readText(path: string): Promise<string | null> {
  try { return await retryEinval(() => readFile(path, 'utf-8')); } catch { return null; }
}

/** HEAD of a clone read from its files (no git process): commit ('' = none) and branch (absent when detached). */
export async function readHead(dir: string): Promise<{ commit: string; branch?: string } | null> {
  const gitDir = join(dir, '.git');
  const head = (await readText(join(gitDir, 'HEAD')))?.trim();
  if (head === undefined) return null;
  const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  if (!ref) return { commit: HEX.test(head) ? head.toLowerCase() : '' };
  const branch = ref[1];
  if (!branch.split('/').includes('..')) {
    const loose = (await readText(join(gitDir, 'refs', 'heads', branch)))?.trim();
    if (loose && HEX.test(loose)) return { commit: loose.toLowerCase(), branch };
  }
  const packed = (await readText(join(gitDir, 'packed-refs'))) ?? '';
  for (const line of packed.split('\n')) {
    const m = /^([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/i.exec(line.trim());
    if (m && m[2] === `refs/heads/${branch}`) return { commit: m[1].toLowerCase(), branch };
  }
  return { commit: '', branch };
}

/**
 * A versioned clone of a repo with no commit, by its version's name (no git
 * process): given its link, or the version directory the link resolves to (what
 * the tools hold). False for any other folder.
 */
export async function emptyClone(dir: string): Promise<boolean> {
  const version = await retryEinval(() => readlink(dir)).catch(() => (basename(dirname(dirname(dir))) === VERSIONS ? dir : ''));
  return VERSION_RE.exec(basename(version))?.[2] === NO_COMMIT;
}

/** "org/repo" of the clone's origin, as written (null when it has none GitHub-shaped). */
export async function readOrigin(dir: string): Promise<{ org: string; repo: string } | null> {
  const config = await readText(join(dir, '.git', 'config'));
  const url = config ? /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(config)?.[1] : undefined;
  const o = url ? parseOrigin(url) : null;
  return o ? { org: o.org, repo: o.repo } : null;
}

// ------------------------------------------------------------------ locks --

export type LockOwner = 'poller' | 'sync';
export interface RepoLock {
  release(): Promise<void>;
  /** Whether the lock is still ours: a lock held past lockStaleMs may have been taken over. */
  held(): Promise<boolean>;
}

function ownerAge(text: string | null, fallbackMs: number, now: number): number {
  const iso = text?.trim().split(/\s+/)[2];
  const t = iso ? Date.parse(iso) : NaN;
  return now - (Number.isNaN(t) ? fallbackMs : t);
}

/**
 * Removes the lock at `dir` if it is older than lockStaleMs. Atomic against
 * another writer doing the same: the lock is renamed aside first, and put back
 * if what was renamed is not the stale lock that was read.
 */
async function removeIfStale(root: string, dir: string, now: number): Promise<boolean> {
  const seen = await readText(join(dir, 'owner'));
  let mtime: number;
  try { mtime = (await stat(dir)).mtimeMs; } catch { return true; }
  if (ownerAge(seen, mtime, now) < FRESH_LIMITS.lockStaleMs) return false;
  const tomb = join(root, LOCKS, `.stale-${randomBytes(6).toString('hex')}`);
  try { await rename(dir, tomb); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT'; }
  if ((await readText(join(tomb, 'owner'))) !== seen) {
    // Another writer replaced the stale lock in between: give its lock back.
    await rename(tomb, dir).catch(() => rm(tomb, { recursive: true, force: true }));
    return false;
  }
  await rm(tomb, { recursive: true, force: true });
  return true;
}

/** The repo's writer lock (`mkdir <root>/.locks/<folder>`), or null when another writer holds it. */
export async function tryLock(root: string, folder: string, owner: LockOwner, now: () => number = Date.now): Promise<RepoLock | null> {
  if (!validFolder(folder)) throw new Error(`not a repo folder: ${JSON.stringify(folder)}`);
  await mkdir(join(root, LOCKS), { recursive: true });
  const dir = join(root, LOCKS, folder);
  const text = `${owner} ${process.pid} ${new Date(now()).toISOString()} ${randomBytes(4).toString('hex')}\n`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await mkdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (attempt === 0 && await removeIfStale(root, dir, now())) continue;
      return null;
    }
    try { await writeFile(join(dir, 'owner'), text); } catch (e) { await rm(dir, { recursive: true, force: true }); throw e; }
    return {
      // Only our own lock: a lock taken over as stale belongs to its new owner.
      release: async () => { if ((await readText(join(dir, 'owner'))) === text) await rm(dir, { recursive: true, force: true }); },
      held: async () => (await readText(join(dir, 'owner'))) === text,
    };
  }
  return null;
}

/** Removes every lock whose owner is `owner` (at start: a lock of ours is left over by a dead process). */
export async function removeOwnLocks(root: string, owner: LockOwner): Promise<number> {
  let n = 0;
  let names: string[];
  try { names = await readdir(join(root, LOCKS)); } catch { return 0; }
  for (const name of names) {
    const text = await readText(join(root, LOCKS, name, 'owner'));
    if (text?.startsWith(`${owner} `)) { await rm(join(root, LOCKS, name), { recursive: true, force: true }); n++; }
  }
  return n;
}

/** Start-up: tmp-* versions of unlocked repos and left-over link temps (`.<folder>.lnk-*`) are removed. */
export async function cleanLeftovers(root: string): Promise<number> {
  let n = 0;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (/^\..+\.lnk-[0-9a-f]+$/.test(name)) { await rm(join(root, name), { force: true }); n++; }
  }
  for (const folder of await readdir(join(root, VERSIONS)).catch(() => [] as string[])) {
    const lock = await stat(join(root, LOCKS, folder)).then(() => true, () => false);
    if (lock) continue;
    for (const name of await readdir(join(root, VERSIONS, folder)).catch(() => [] as string[])) {
      if (name.startsWith('tmp-')) { await rm(join(root, VERSIONS, folder, name), { recursive: true, force: true }); n++; }
    }
  }
  return n;
}

// ----------------------------------------------------------------- update --

/** When each version path was last seen in use (the link's target) or retired; read by gcVersions. */
export const versionSeen = new Map<string, number>();

export interface UpdateSpec {
  root: string;
  folder: string;
  /** Poller: the commit to fetch and check out on `branch`. Absent (sync): origin's HEAD, current branch kept. */
  oid?: string;
  branch?: string;
  /** What `git fetch` fetches from (the origin URL, or GITHUB_SERVER_URL/org/repo.git). */
  fetchUrl: string;
  env: Record<string, string>;
  /** Only for redacting it from errors. */
  token?: string | null;
  run?: RunFn;
  now?: () => number;
  /** The writer's lock: checked again right before the link moves, since a lock held past lockStaleMs is taken over. */
  lock?: Pick<RepoLock, 'held'>;
  /** Absolute time (ms) after which the update is discarded; keep it below lockStaleMs after the lock was taken. */
  deadline?: number;
  /** Test hooks: called after the copy, and after the version is renamed into place (before the link moves). */
  hooks?: { afterCopy?: (tmp: string) => Promise<void> | void; beforeLink?: (version: string) => Promise<void> | void };
  /**
   * History is on (CODE_SEARCH_HISTORY_DAYS): a migrated (`ready`) clone fetches
   * without --depth and keeps full history, and its marker moves to the new
   * HEAD. Otherwise the fetch is depth-1 as before and the marker is dropped.
   */
  history?: boolean;
}

export interface UpdateResult {
  outcome: 'advanced' | 'same';
  from: string;
  to: string;
  /** The new version directory (absolute; = the old one when same). */
  version: string;
  copyMs: number;
  fetchMs: number;
  /** The repo has no commit: nothing was migrated. */
  empty?: boolean;
}

export class UpdateError extends Error {
  /** The server refused the credentials (401/403 and the like). */
  auth = false;
}

/** git's words for refused or missing credentials. */
const AUTH_RE = /\b(?:401|403)\b|Authentication failed|could not read Username|terminal prompts disabled|Invalid username or password/i;

const GIT_QUIET = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'core.trustctime=false'];

/**
 * One update of a versioned clone; the caller holds the repo's lock.
 * Any failure removes the new directory and leaves the link as it was.
 */
export async function updateClone(spec: UpdateSpec): Promise<UpdateResult> {
  const { root, folder, env } = spec;
  const run = spec.run ?? runNice;
  const now = spec.now ?? Date.now;
  if (!validFolder(folder)) throw new UpdateError(`not a repo folder: ${JSON.stringify(folder)}`);
  if (spec.oid !== undefined && !/^[0-9a-f]{40}$/.test(spec.oid)) throw new UpdateError(`not a commit: ${spec.oid}`);
  if (spec.branch !== undefined && !/^[A-Za-z0-9._/-]+$/.test(spec.branch)) throw new UpdateError(`not a branch name: ${spec.branch}`);
  const link = join(root, folder);
  if (!(await lstat(link)).isSymbolicLink()) throw new UpdateError(`${folder} is not a versioned clone (no link)`);
  const cur = await realpath(link);
  const vdir = join(root, VERSIONS, folder);
  const before = (await readHead(cur))?.commit ?? '';
  const fail = (what: string, r: { code: number | null; stderr: string; timedOut: boolean }): never => {
    if (r.timedOut) throw new UpdateError(`${what} timed out after ${Math.round(FRESH_LIMITS.fetchTimeoutMs / 1000)} s`);
    const text = redactToken(r.stderr.trim() || `${what} exited with ${r.code}`, spec.token ?? null).replace(/\s+/g, ' ');
    throw new UpdateError(text.length > 300 ? `${text.slice(0, 300)}...` : text);
  };
  const overDeadline = (): void => {
    if (spec.deadline !== undefined && now() > spec.deadline) throw new UpdateError(`the update of ${folder} ran past its time limit; discarded before the lock goes stale`);
  };
  const git = async (what: string, cwd: string, args: string[]) => {
    const r = await runTimed(run, 'git', ['-C', cwd, ...GIT_QUIET, ...args], env, FRESH_LIMITS.fetchTimeoutMs);
    if (r.code !== 0) fail(what, r);
    return r;
  };

  // Sync: nothing to copy when origin's HEAD is the clone's.
  if (spec.oid === undefined && before) {
    const r = await runTimed(run, 'git', ['-C', cur, 'ls-remote', '--', spec.fetchUrl, 'HEAD'], env, FRESH_LIMITS.fetchTimeoutMs);
    const remote = r.code === 0 ? /^([0-9a-f]{40})\s+HEAD$/m.exec(r.stdout)?.[1] : undefined;
    if (remote === before) return { outcome: 'same', from: before, to: before, version: cur, copyMs: 0, fetchMs: 0 };
  }

  await mkdir(vdir, { recursive: true });
  const tmp = join(vdir, `tmp-${randomBytes(6).toString('hex')}`);
  let final: string | null = null;
  try {
    // 1. Copy: the working tree and .git/objects as hard links, the rest of .git as real copies.
    const t0 = now();
    await copyVersion(cur, tmp, run, env, fail);
    const copyMs = now() - t0;
    await spec.hooks?.afterCopy?.(tmp);
    overDeadline();

    // 2. Fetch and check out. A migrated clone keeps full history (no --depth);
    // any other fetches depth-1, which truncates a full clone. With history off,
    // a clone that still has its marker held history: the sync reclaims it once.
    const ready = spec.history === true && await cloneReady(cur);
    const reclaim = spec.history !== true && (await readMarker(cur)) !== null;
    const depth = ready ? [] : ['--depth=1'];
    const t1 = now();
    if (spec.oid !== undefined) {
      await git('git fetch', tmp, ['-c', 'protocol.version=2', 'fetch', '--quiet', ...depth, '--no-tags', '--', spec.fetchUrl, spec.oid]);
      const branch = spec.branch ?? (await readHead(cur))?.branch ?? 'main';
      await git('git checkout', tmp, ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--force', '-B', branch, spec.oid]);
    } else {
      const f = await runTimed(run, 'git', ['-C', tmp, ...GIT_QUIET, 'fetch', '--quiet', ...depth, '--no-tags', '--', spec.fetchUrl, 'HEAD'], env, FRESH_LIMITS.fetchTimeoutMs);
      if (f.code !== 0) {
        // An empty repo has no HEAD to fetch: not a failure.
        if (!f.timedOut && /couldn't find remote ref HEAD/.test(f.stderr)) {
          const ls = await runTimed(run, 'git', ['-C', tmp, 'ls-remote', '--', spec.fetchUrl], env, FRESH_LIMITS.fetchTimeoutMs);
          if (ls.code === 0 && ls.stdout.trim() === '') {
            await rm(tmp, { recursive: true, force: true });
            return { outcome: 'same', from: before, to: before, version: cur, copyMs, fetchMs: now() - t1 };
          }
        }
        fail('git fetch', f);
      }
      await git('git reset', tmp, ['reset', '--hard', '--quiet', 'FETCH_HEAD']);
    }
    const fetchMs = now() - t1;
    overDeadline();

    // 3. The checkout is the commit asked for.
    const h = await git('git rev-parse', tmp, ['rev-parse', 'HEAD']);
    const after = h.stdout.trim();
    if (spec.oid !== undefined && after !== spec.oid) throw new UpdateError(`the checkout is ${after.slice(0, 12)}, not ${spec.oid.slice(0, 12)}`);
    if (after === before) {
      await rm(tmp, { recursive: true, force: true });
      return { outcome: 'same', from: before, to: after, version: cur, copyMs, fetchMs };
    }
    // The history marker follows the new HEAD; a depth-1 fetch drops it, and
    // one over a full clone leaves a note for the sync to reclaim the space.
    const marker = ready ? await readMarker(cur) : null;
    if (marker) await writeMarker(tmp, { ...marker, head: after });
    else await deleteMarker(tmp);
    if (reclaim) await writeFile(join(tmp, '.git', RECLAIM_FILE), `${new Date(now()).toISOString()}\n`);

    // 4. Rename into place, then move the link with one rename(2).
    final = await placeVersion({ ...spec, now }, tmp, cur, after, overDeadline, (f) => { final = f; });

    // 5. The old version is retired now.
    versionSeen.set(cur, now());
    return { outcome: 'advanced', from: before, to: after, version: final, copyMs, fetchMs };
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    if (final && (await realpath(link).catch(() => '')) !== final) await rm(final, { recursive: true, force: true }).catch(() => {});
    if (e instanceof UpdateError) throw e;
    throw new UpdateError(redactToken((e as Error).message, spec.token ?? null));
  }
}

// ---------------------------------------------------------------- history --

export interface MigrateSpec extends Pick<UpdateSpec, 'root' | 'folder' | 'fetchUrl' | 'env' | 'token' | 'run' | 'now' | 'lock' | 'deadline' | 'hooks'> {
  /** CODE_SEARCH_HISTORY_DAYS, recorded in the marker. */
  days: number;
}

const tail300 = (text: string): string => (text.length > 300 ? `${text.slice(0, 300)}...` : text);

/** The raw origin URL in a clone's .git/config (kept across a re-clone, so readOrigin still names the repo). */
async function originUrl(dir: string): Promise<string | null> {
  const config = await readText(join(dir, '.git', 'config'));
  return (config ? /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(config)?.[1] : undefined) ?? null;
}

/**
 * Migration of a depth-1 blob:none clone to the history store: a fresh full
 * clone of the default branch (single branch, no tags, full blobs: no promisor
 * remote), built beside the current version and switched in like an update.
 * The caller holds the repo's lock. An empty repo is left as it is (`same`, `empty`).
 */
export async function migrateClone(spec: MigrateSpec): Promise<UpdateResult> {
  const { root, folder, env } = spec;
  const run = spec.run ?? runNice;
  const now = spec.now ?? Date.now;
  if (!validFolder(folder)) throw new UpdateError(`not a repo folder: ${JSON.stringify(folder)}`);
  const link = join(root, folder);
  if (!(await lstat(link)).isSymbolicLink()) throw new UpdateError(`${folder} is not a versioned clone (no link)`);
  const cur = await realpath(link);
  const vdir = join(root, VERSIONS, folder);
  const before = (await readHead(cur))?.commit ?? '';
  const origin = await originUrl(cur);
  const timeoutMs = HISTORY_LIMITS.migrationCloneTimeoutMs;
  const fail = (what: string, r: { code: number | null; stderr: string; timedOut: boolean }): never => {
    if (r.timedOut) throw new UpdateError(`${what} timed out after ${Math.round(timeoutMs / 1000)} s`);
    const err = new UpdateError(tail300(redactToken(r.stderr.trim() || `${what} exited with ${r.code}`, spec.token ?? null).replace(/\s+/g, ' ')));
    err.auth = AUTH_RE.test(r.stderr);
    throw err;
  };
  const overDeadline = (): void => {
    if (spec.deadline !== undefined && now() > spec.deadline) throw new UpdateError(`the migration of ${folder} ran past its time limit; discarded before the lock goes stale`);
  };
  const git = async (what: string, args: string[], cwd: string) => {
    const r = await runTimed(run, 'git', ['-C', cwd, ...GIT_QUIET, ...args], env, timeoutMs);
    if (r.code !== 0) fail(what, r);
    return r;
  };

  await mkdir(vdir, { recursive: true });
  const tmp = join(vdir, `tmp-${randomBytes(6).toString('hex')}`);
  let final: string | null = null;
  const t0 = now();
  try {
    const c = await git('git clone', ['-c', 'protocol.version=2', 'clone', '--quiet', '--no-tags', '--single-branch', '--', spec.fetchUrl, tmp], vdir);
    overDeadline();
    const h = await runTimed(run, 'git', ['-C', tmp, ...GIT_QUIET, 'rev-parse', '--verify', '--quiet', 'HEAD'], env, timeoutMs);
    if (h.code !== 0 && /empty repository/.test(c.stderr)) {
      await rm(tmp, { recursive: true, force: true });
      return { outcome: 'same', from: before, to: before, version: cur, copyMs: 0, fetchMs: now() - t0, empty: true };
    }
    if (h.code !== 0) fail('git rev-parse', h);
    const after = h.stdout.trim();
    if (!/^[0-9a-f]{40}$/.test(after)) throw new UpdateError(`the clone's HEAD is not a commit: ${JSON.stringify(after.slice(0, 50))}`);
    const sh = await git('git rev-parse', ['rev-parse', '--is-shallow-repository'], tmp);
    if (sh.stdout.trim() !== 'false') throw new UpdateError('the new clone is shallow; the migration is discarded');
    // No remote-tracking refs: fetches go by URL and never move them, so they
    // would pin old history (gc could not free a rewrite, or a later truncation).
    // The origin URL stays the clone's own (readOrigin names the repo by it).
    // `remote remove` leaves the origin/HEAD symref pointing at nothing (fsck fails).
    await git('git update-ref', ['update-ref', '--no-deref', '-d', 'refs/remotes/origin/HEAD'], tmp);
    await git('git remote', ['remote', 'remove', 'origin'], tmp);
    await git('git remote', ['remote', 'add', 'origin', origin ?? spec.fetchUrl], tmp);
    const at = new Date(now()).toISOString();
    await writeMarker(tmp, { v: 2, days: spec.days, head: after, migratedAt: at, gcAt: at });
    const fetchMs = now() - t0;
    final = await placeVersion({ ...spec, now }, tmp, cur, after, overDeadline, (f) => { final = f; });
    versionSeen.set(cur, now());
    return { outcome: after === before ? 'same' : 'advanced', from: before, to: after, version: final, copyMs: 0, fetchMs };
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    if (final && (await realpath(link).catch(() => '')) !== final) await rm(final, { recursive: true, force: true }).catch(() => {});
    if (e instanceof UpdateError) throw e;
    throw new UpdateError(redactToken((e as Error).message, spec.token ?? null));
  }
}

export interface MaintainSpec extends Pick<UpdateSpec, 'root' | 'folder' | 'env' | 'run' | 'now' | 'lock' | 'deadline' | 'hooks'> {
  /** History off: reclaim the space of a full clone a depth-1 fetch truncated (once), instead of the history gc. */
  reclaim?: boolean;
}

/** Why maintenance is due for the clone at `dir` (history on), or null. */
export async function gcDue(dir: string, opts: { env: Record<string, string>; run?: RunFn; now?: () => number }): Promise<string | null> {
  const now = opts.now ?? Date.now;
  const marker = await readMarker(dir);
  if (!marker) return null;
  const gcAt = Date.parse(marker.gcAt);
  if (Number.isNaN(gcAt) || now() - gcAt > HISTORY_LIMITS.gcEveryMs) return 'gc older than 30 days';
  const r = await runTimed(opts.run ?? runNice, 'git', ['-C', dir, ...GIT_QUIET, 'count-objects', '-v'], { ...opts.env, GIT_OPTIONAL_LOCKS: '0' }, FRESH_LIMITS.fetchTimeoutMs);
  if (r.code !== 0) return null;
  const field = (k: string): number => Number(new RegExp(`^${k}: (\\d+)$`, 'm').exec(r.stdout)?.[1] ?? 0);
  if (field('count') > HISTORY_LIMITS.gcLooseObjects) return `${field('count')} loose objects`;
  if (field('packs') > HISTORY_LIMITS.gcPacks) return `${field('packs')} packs`;
  return null;
}

/**
 * Maintenance gc of a clone, in a new version built beside the current one:
 * reflogs expired (an old object referenced only by a reflog is never freed),
 * `gc --prune=now`, the marker's gcAt and head updated, and the link switched to
 * `<n+1>-<same sha12>`. The caller holds the repo's lock and checked gcDue (or
 * the reclaim note).
 */
export async function maintainClone(spec: MaintainSpec): Promise<UpdateResult> {
  const { root, folder, env } = spec;
  const run = spec.run ?? runNice;
  const now = spec.now ?? Date.now;
  if (!validFolder(folder)) throw new UpdateError(`not a repo folder: ${JSON.stringify(folder)}`);
  const link = join(root, folder);
  if (!(await lstat(link)).isSymbolicLink()) throw new UpdateError(`${folder} is not a versioned clone (no link)`);
  const cur = await realpath(link);
  const vdir = join(root, VERSIONS, folder);
  const head = (await readHead(cur))?.commit ?? '';
  const fail = (what: string, r: { code: number | null; stderr: string; timedOut: boolean }): never => {
    if (r.timedOut) throw new UpdateError(`${what} timed out after ${Math.round(FRESH_LIMITS.fetchTimeoutMs / 1000)} s`);
    throw new UpdateError(tail300(r.stderr.trim().replace(/\s+/g, ' ') || `${what} exited with ${r.code}`));
  };
  const overDeadline = (): void => {
    if (spec.deadline !== undefined && now() > spec.deadline) throw new UpdateError(`the gc of ${folder} ran past its time limit; discarded before the lock goes stale`);
  };
  const git = async (what: string, args: string[], cwd: string) => {
    const r = await runTimed(run, 'git', ['-C', cwd, ...GIT_QUIET, ...args], env, FRESH_LIMITS.fetchTimeoutMs);
    if (r.code !== 0) fail(what, r);
    return r;
  };
  await mkdir(vdir, { recursive: true });
  const tmp = join(vdir, `tmp-${randomBytes(6).toString('hex')}`);
  let final: string | null = null;
  const t0 = now();
  try {
    await copyVersion(cur, tmp, run, env, fail);
    const copyMs = now() - t0;
    await spec.hooks?.afterCopy?.(tmp);
    overDeadline();
    const t1 = now();
    await git('git reflog', ['reflog', 'expire', '--expire=now', '--all'], tmp);
    await git('git gc', ['-c', 'gc.writeCommitGraph=false', '-c', 'pack.threads=2', 'gc', '--quiet', '--prune=now'], tmp);
    if (spec.reclaim) {
      await rm(join(tmp, '.git', RECLAIM_FILE), { force: true });
    } else {
      const marker = await readMarker(tmp);
      if (marker) await writeMarker(tmp, { ...marker, head, gcAt: new Date(now()).toISOString() });
    }
    const fetchMs = now() - t1;
    final = await placeVersion({ ...spec, now }, tmp, cur, head, overDeadline, (f) => { final = f; });
    versionSeen.set(cur, now());
    return { outcome: 'same', from: head, to: head, version: final, copyMs, fetchMs };
  } catch (e) {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    if (final && (await realpath(link).catch(() => '')) !== final) await rm(final, { recursive: true, force: true }).catch(() => {});
    if (e instanceof UpdateError) throw e;
    throw new UpdateError((e as Error).message);
  }
}

/** Copies version `cur` to `tmp`: the working tree and .git/objects as hard links, the rest of .git as real copies. */
async function copyVersion(cur: string, tmp: string, run: RunFn, env: Record<string, string>,
  fail: (what: string, r: { code: number | null; stderr: string; timedOut: boolean }) => never): Promise<void> {
  await mkdir(join(tmp, '.git'), { recursive: true });
  const top = (await readdir(cur)).filter((n) => n !== '.git');
  const cp = async (args: string[]) => {
    const r = await runTimed(run, 'cp', args, env, FRESH_LIMITS.fetchTimeoutMs);
    if (r.code !== 0) fail('copy', r);
  };
  if (top.length) await cp(['-al', ...top.map((n) => join(cur, n)), `${tmp}/`]);
  const gitEntries = (await readdir(join(cur, '.git'))).filter((n) => n !== 'objects');
  if (gitEntries.length) await cp(['-a', ...gitEntries.map((n) => join(cur, '.git', n)), `${join(tmp, '.git')}/`]);
  await cp(['-al', join(cur, '.git', 'objects'), `${join(tmp, '.git')}/`]);
}

/**
 * Renames `tmp` to the next `<n>-<sha12>` and moves the link to it, unless the
 * lock was taken over or the link moved since `cur` was read. Returns the new
 * version directory (the caller removes it if this throws after the rename).
 */
async function placeVersion(spec: Pick<UpdateSpec, 'root' | 'folder' | 'lock' | 'hooks'> & { now: () => number }, tmp: string, cur: string,
  commit: string, overDeadline: () => void, onRenamed?: (final: string) => void): Promise<string> {
  const { root, folder } = spec;
  const vdir = join(root, VERSIONS, folder);
  let n = 0;
  for (const name of await readdir(vdir)) {
    const m = VERSION_RE.exec(name);
    if (m) n = Math.max(n, Number(m[1]));
  }
  const name = `${n + 1}-${(commit || NO_COMMIT).slice(0, 12)}`;
  const final = join(vdir, name);
  await rename(tmp, final);
  onRenamed?.(final);
  versionSeen.set(final, spec.now());
  await spec.hooks?.beforeLink?.(final);
  // Still the writer? A lock held past lockStaleMs is taken over, and its new
  // owner may have moved the link already: moving it to this older version
  // would put the clone back.
  overDeadline();
  if (spec.lock && !(await spec.lock.held())) throw new UpdateError(`the writer lock of ${folder} was taken over; this update is discarded`);
  if ((await realpath(join(root, folder)).catch(() => '')) !== cur) throw new UpdateError(`${folder} was updated by another writer meanwhile; this update is discarded`);
  await switchLink(root, folder, name);
  return final;
}

/** Points `<root>/<folder>` at `.versions/<folder>/<name>` with one rename(2) of a new relative link over it. */
export async function switchLink(root: string, folder: string, name: string): Promise<void> {
  const tmpLink = join(root, `.${folder}.lnk-${randomBytes(6).toString('hex')}`);
  await symlink(join(VERSIONS, folder, name), tmpLink);
  try { await rename(tmpLink, join(root, folder)); } catch (e) { await rm(tmpLink, { force: true }); throw e; }
}

// --------------------------------------------------------------------- gc --

export interface GcResult { removed: number; versionsOnDisk: number }

/**
 * Deletes versions that are no link's target and were last in use at least
 * retiredKeepMs ago (a version first seen unused counts as retired then), never
 * while `indexing()`; folders left without a link (pruned) go the same way;
 * tmp-* directories older than lockStaleMs are deleted.
 */
export async function gcVersions(root: string, opts: { now?: () => number; indexing: () => boolean; log?: (line: string) => void }): Promise<GcResult> {
  const now = opts.now ?? Date.now;
  let removed = 0;
  let versionsOnDisk = 0;
  for (const folder of await readdir(join(root, VERSIONS)).catch(() => [] as string[])) {
    const vdir = join(root, VERSIONS, folder);
    let target: string | null = null;
    try {
      const l = join(root, folder);
      if ((await lstat(l)).isSymbolicLink()) target = resolve(root, await readlink(l));
    } catch { /* no link: pruned */ }
    let left = 0;
    for (const name of await readdir(vdir).catch(() => [] as string[])) {
      const p = join(vdir, name);
      if (name.startsWith('tmp-')) {
        const age = now() - (await stat(p).then((s) => s.mtimeMs, () => now()));
        if (age >= FRESH_LIMITS.lockStaleMs) { await rm(p, { recursive: true, force: true }); removed++; } else left++;
        continue;
      }
      if (!VERSION_RE.test(name)) { left++; continue; }
      versionsOnDisk++;
      if (p === target) { versionSeen.set(p, now()); left++; continue; }
      if (!versionSeen.has(p)) versionSeen.set(p, now());
      // Re-read right before deleting: an index run may have started since.
      if (now() - versionSeen.get(p)! >= FRESH_LIMITS.retiredKeepMs && !opts.indexing()) {
        await rm(p, { recursive: true, force: true });
        versionSeen.delete(p);
        versionsOnDisk--;
        removed++;
        opts.log?.(`[gc] removed ${folder}/${name}`);
      } else left++;
    }
    if (left === 0 && !target) await rmdir(vdir).catch(() => {});
  }
  return { removed, versionsOnDisk };
}

// ------------------------------------------------------------- conversion --

/**
 * Flag on: every clone folder (a directory with .git) becomes
 * `.versions/<folder>/<n>-<sha12>` with a relative link in its place. Idempotent.
 */
export async function convertLayout(root: string): Promise<number> {
  let n = 0;
  for (const folder of await readdir(root)) {
    if (!validFolder(folder)) continue;
    const p = join(root, folder);
    const st = await lstat(p);
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    if (!(await stat(join(p, '.git')).then((s) => s.isDirectory(), () => false))) continue;
    const sha12 = ((await readHead(p))?.commit || NO_COMMIT).slice(0, 12);
    const vdir = join(root, VERSIONS, folder);
    await mkdir(vdir, { recursive: true });
    let k = 1;
    for (const name of await readdir(vdir)) { const m = VERSION_RE.exec(name); if (m) k = Math.max(k, Number(m[1]) + 1); }
    const name = `${k}-${sha12}`;
    await rename(p, join(vdir, name));
    await symlink(join(VERSIONS, folder, name), p);
    n++;
  }
  return n;
}

/** Flag off: each link into .versions is replaced by its target; then .versions (retired and pruned versions) and .locks are removed. Idempotent. */
export async function unconvertLayout(root: string): Promise<number> {
  let n = 0;
  const versions = resolve(root, VERSIONS);
  for (const folder of await readdir(root)) {
    const p = join(root, folder);
    let target: string;
    try {
      if (!(await lstat(p)).isSymbolicLink()) continue;
      target = resolve(root, await readlink(p));
    } catch { continue; }
    if (dirname(dirname(target)) !== versions) continue;
    await rm(p, { force: true });
    await rename(target, p);
    n++;
  }
  await rm(join(root, VERSIONS), { recursive: true, force: true });
  await rm(join(root, LOCKS), { recursive: true, force: true });
  return n;
}

// -------------------------------------------------------------------- cli --

/** Optional `.repo-meta.tsv` columns the CLI uses: pushedAt (3) and GitHub's disk size in KB (5). */
async function readMetaForMigration(root: string): Promise<Map<string, { pushedAt: number; diskBytes: number | null }>> {
  const out = new Map<string, { pushedAt: number; diskBytes: number | null }>();
  for (const line of ((await readText(join(root, '.repo-meta.tsv'))) ?? '').split('\n')) {
    const [folder, , pushed, , disk] = line.replace(/\r$/, '').split('\t');
    if (!folder) continue;
    const t = pushed ? Date.parse(pushed) : NaN;
    out.set(folder, { pushedAt: Number.isNaN(t) ? 0 : t, diskBytes: disk && /^\d+$/.test(disk) ? Number(disk) * 1024 : null });
  }
  return out;
}

/** Valid clone folders in the root (links or directories). */
async function cloneFolders(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (validFolder(name) && await stat(join(root, name, '.git')).then((st) => st.isDirectory(), () => false)) out.push(name);
  }
  return out;
}

/** knowledge-core's fold-in need of the side index, when it exports one (null otherwise: only the floor applies). */
async function knowledgeFoldNeed(dataDir: string, project: string | null): Promise<number | null> {
  if (!project) return null;
  const kc = await import('@esankhan3/anvil-knowledge-core') as Record<string, unknown>;
  const f = kc.estimateFoldNeedBytes as ((dataDir: string, project: string) => Promise<number | null>) | undefined;
  return typeof f === 'function' ? f(dataDir, project) : null;
}

export interface CloneUpdateIo {
  stdin?: NodeJS.ReadableStream;
  out?: (line: string) => void;
  /** WARN history / [history] lines (stderr by default; a calling sync script may keep them in its log). */
  err?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  run?: RunFn;
  now?: () => number;
  freeBytes?: (path: string) => Promise<number>;
  foldNeedBytes?: () => Promise<number | null>;
  /** Test seams. */
  updateClone?: typeof updateClone;
  migrateClone?: typeof migrateClone;
  maintainClone?: typeof maintainClone;
}

/**
 * `code-search-mcp clone-update --root <R> [--concurrency 8] [--cycle <id>] [--project <name>]`:
 * your clone sync's update of existing clones with the flag on. Folders on stdin, one
 * per line; per folder one line on stdout, `<folder><TAB>advanced|same|skipped-locked|failed <reason>`.
 * Fetches origin's HEAD with the org's token (GITHUB_TOKEN, or minted with
 * GITHUB_APP_ID). Exit 0 unless the arguments are wrong (2).
 *
 * With history on (CODE_SEARCH_HISTORY_DAYS), pending clones are also migrated
 * (most recently pushed first, at most HISTORY_LIMITS.migrationsPerCycle per
 * sync cycle `--cycle` across org runs, migrationConcurrency at once, none
 * started after migrationStartCutoffMs, none while the data disk is short) and
 * migrated clones get maintenance gc when due. A pending clone not migrated
 * this run gets the usual depth-1 update, as does an empty one (no commit:
 * nothing to migrate, counted on its own). Progress goes to
 * `<data dir>/history/migrate-state.json`.
 */
export async function cloneUpdateMain(argv: string[], io: CloneUpdateIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  const err = io.err ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const now = io.now ?? Date.now;
  let root: string | null = null;
  let concurrency = 8;
  let cycleArg: string | null = null;
  let project: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--root' && argv[i + 1] !== undefined) root = argv[++i];
    else if (argv[i] === '--concurrency' && /^[1-9]\d*$/.test(argv[i + 1] ?? '')) concurrency = Math.min(Number(argv[++i]), 64);
    else if (argv[i] === '--cycle' && /^\S{1,100}$/.test(argv[i + 1] ?? '')) cycleArg = argv[++i];
    else if (argv[i] === '--project' && /^\S{1,200}$/.test(argv[i + 1] ?? '')) project = argv[++i];
    else { process.stderr.write(`clone-update: unknown or incomplete argument ${argv[i]}; usage: clone-update --root <dir> [--concurrency <n>] [--cycle <id>] [--project <name>] < folders\n`); return 2; }
  }
  if (!root) { process.stderr.write('clone-update: --root <dir> is required\n'); return 2; }
  const rootDir = resolve(root);
  const { credentialsFromEnv } = await import('../github/credentials.js');
  const { gitEnv } = await import('../git-exec.js');
  const { scrub } = await import('../github/common.js');
  const { tmpdir } = await import('node:os');
  const creds = credentialsFromEnv(env, { log: () => {} });
  const serverUrl = (env.GITHUB_SERVER_URL || 'https://github.com').replace(/\/+$/, '');
  const update = io.updateClone ?? updateClone;
  const migrate = io.migrateClone ?? migrateClone;
  const maintain = io.maintainClone ?? maintainClone;

  let text = '';
  for await (const chunk of io.stdin ?? process.stdin) text += chunk.toString();
  const folders = [...new Set(text.split('\n').map((l) => l.trim()).filter(Boolean))];

  // ---- history: state, guard, candidates
  const history = historyOn(env, err);
  const days = historyDays(env, err) ?? 0;
  const startedAt = now();
  const iso = (t: number): string => new Date(t).toISOString();
  const statePath = migrateStatePath(env);
  const cycle = cycleArg ?? iso(startedAt);
  const prev = await readMigrateState(statePath);
  // A new cycle resets its own counters; the last run's totals stay readable until this one ends.
  const state: MigrateState = !prev ? emptyMigrateState(cycle)
    : prev.cycle === cycle ? prev : { ...prev, cycle, migratedThisCycle: 0, gcThisCycle: 0 };
  state.pauseReason = null;
  let stateDirty = false;
  const saveState = async (): Promise<void> => {
    try { await writeMigrateState(statePath, state); } catch (e) { err(`WARN history: could not write ${statePath}: ${(e as Error).message}`); }
  };
  const guard = new DiskGuard({
    path: rootDir, now, freeBytes: io.freeBytes,
    foldNeedBytes: io.foldNeedBytes ?? (() => knowledgeFoldNeed(dataDirOf(env), project)),
  });
  const diskShort = (): void => {
    state.pauseReason = 'disk';
    if (state.diskWarnedCycle !== cycle) {
      state.diskWarnedCycle = cycle;
      err(`WARN history: ${rootDir} has ${gbText(guard.lastFree)} GB free (needs ${gbText(guard.lastNeed)} GB); migration and gc paused`);
    }
  };
  const count = (outcome: 'migrated' | 'failed' | 'auth'): void => {
    state.migrations = { ...state.migrations, [outcome]: (state.migrations?.[outcome] ?? 0) + 1 };
  };
  const failingOf = (folder: string) => state.failing.find((f) => f.folder === folder);
  const backedOff = (folder: string): boolean => {
    const f = failingOf(folder);
    return !!f && f.failures >= HISTORY_LIMITS.failuresBeforeBackoff && now() - Date.parse(f.lastTry) < HISTORY_LIMITS.failureBackoffMs;
  };

  const meta = history ? await readMetaForMigration(rootDir) : new Map<string, { pushedAt: number; diskBytes: number | null }>();
  const migQ: string[] = [];
  const normQ: string[] = [];
  if (history) {
    const candidates: string[] = [];
    for (const folder of folders) {
      if (validFolder(folder) && !backedOff(folder) && await stat(join(rootDir, folder, '.git')).then(() => true, () => false)
        && !(await cloneReady(join(rootDir, folder))) && !(await emptyClone(join(rootDir, folder)))) candidates.push(folder);
      else normQ.push(folder);
    }
    const failed = (f: string): number => (failingOf(f)?.failures ?? 0) > 0 ? 1 : 0;
    candidates.sort((a, b) => failed(a) - failed(b) || (meta.get(b)?.pushedAt ?? 0) - (meta.get(a)?.pushedAt ?? 0));
    migQ.push(...candidates);
  } else {
    normQ.push(...folders);
  }

  let inFlight = 0;
  let migActive = 0;
  let authPaused = false;
  const slotWaiters: Array<() => void> = [];
  const wake = (): void => { for (const w of slotWaiters.splice(0)) w(); };
  /** No more migrations this run: auth refused, the start cut-off passed, or the cycle's cap is used up. */
  const migrationsClosed = (): boolean => {
    if (authPaused) return true;
    if (now() - startedAt > HISTORY_LIMITS.migrationStartCutoffMs) { state.pauseReason ??= 'time'; return true; }
    return state.migratedThisCycle >= HISTORY_LIMITS.migrationsPerCycle;
  };
  const migrationsOpen = (): boolean => !migrationsClosed() && state.migratedThisCycle + inFlight < HISTORY_LIMITS.migrationsPerCycle;
  const gcGate = new ConcurrencyGate(1, Number.MAX_SAFE_INTEGER);

  /** Lock, origin and token for one folder; `fn` runs with them; the lock is always released. */
  const withRepo = async (folder: string, fn: (ctx: { lock: RepoLock; fetchUrl: string; token: string | null; env: Record<string, string>; lockedAt: number }) => Promise<string>): Promise<string> => {
    if (!validFolder(folder)) return 'failed not a repo folder name';
    let lock: RepoLock | null;
    try { lock = await tryLock(rootDir, folder, 'sync'); } catch (e) { return `failed ${scrub((e as Error).message)}`; }
    if (!lock) return 'skipped-locked';
    const lockedAt = now();
    let token: string | null = null;
    try {
      const origin = await readOrigin(join(rootDir, folder));
      if (!origin) return 'failed no GitHub origin in .git/config';
      if (serverUrl.startsWith('https:')) token = (await creds.tokenFor(origin.org))?.token ?? null;
      return await fn({
        lock, token, lockedAt, fetchUrl: `${serverUrl}/${origin.org}/${origin.repo}.git`,
        env: gitEnv({ home: join(tmpdir(), 'code-search-git-home'), serverUrl, token }),
      });
    } catch (e) {
      return `failed ${redactToken((e as Error).message, token).replace(/\s+/g, ' ')}`;
    } finally {
      await lock.release().catch(() => {});
    }
  };

  /** Maintenance after an update, under the per-cycle cap, one at a time, and only while the disk has room. */
  const maybeMaintain = async (folder: string, ctx: { lock: RepoLock; env: Record<string, string>; lockedAt: number }): Promise<void> => {
    const dir = join(rootDir, folder);
    let reclaim = false;
    if (history) {
      if (!(await cloneReady(dir))) return;
      if (!(await gcDue(dir, { env: ctx.env, run: io.run, now }))) return;
    } else {
      if (!(await stat(join(dir, '.git', RECLAIM_FILE)).then(() => true, () => false))) return;
      reclaim = true;
    }
    // A busy slot means "next cycle": waiting would hold this repo's lock and a worker for another repo's gc.
    if (gcGate.running > 0 || gcGate.waiting > 0) return;
    await gcGate.run(async () => {
      if (state.gcThisCycle >= HISTORY_LIMITS.gcPerCycle) return;
      const release = await guard.reserve(0);
      if (!release) { diskShort(); stateDirty = true; return; }
      try {
        const t0 = now();
        await maintain({ root: rootDir, folder, env: ctx.env, run: io.run, now, lock: ctx.lock, reclaim, deadline: ctx.lockedAt + HISTORY_LIMITS.migrationDeadlineMs });
        state.gcThisCycle++;
        stateDirty = true;
        err(`[history] ${reclaim ? 'reclaimed history space of' : 'gc'} ${folder} in ${((now() - t0) / 1000).toFixed(1)} s`);
        await saveState();
      } catch (e) {
        err(`WARN history: gc of ${folder} failed: ${(e as Error).message.replace(/\s+/g, ' ')}`);
      } finally { release(); }
    });
  };

  const updateCtx = async (folder: string, ctx: { lock: RepoLock; fetchUrl: string; token: string | null; env: Record<string, string>; lockedAt: number }): Promise<string> => {
    const r = await update({
      root: rootDir, folder, fetchUrl: ctx.fetchUrl, token: ctx.token, run: io.run, history,
      lock: ctx.lock, deadline: now() + Math.floor(FRESH_LIMITS.lockStaleMs * 2 / 3), env: ctx.env,
    });
    await maybeMaintain(folder, ctx);
    return r.outcome;
  };
  const updateOne = (folder: string): Promise<string> => withRepo(folder, (ctx) => updateCtx(folder, ctx));

  const migrateOne = (folder: string): Promise<string> => withRepo(folder, async (ctx) => {
    // Re-checked under the lock: the cut-off, auth and the disk; a pending clone not migrated now gets its usual update.
    if (migrationsClosed()) return updateCtx(folder, ctx);
    // Another run may have migrated it since the candidates were listed.
    if (await cloneReady(join(rootDir, folder))) return updateCtx(folder, ctx);
    const release = await guard.reserve(meta.get(folder)?.diskBytes ?? HISTORY_LIMITS.defaultReserveBytes);
    if (!release) { diskShort(); stateDirty = true; return updateCtx(folder, ctx); }
    const t0 = now();
    try {
      const r = await migrate({
        root: rootDir, folder, fetchUrl: ctx.fetchUrl, token: ctx.token, run: io.run, now, days, env: ctx.env,
        lock: ctx.lock, deadline: ctx.lockedAt + HISTORY_LIMITS.migrationDeadlineMs,
      });
      if (r.empty) {
        // Its version names a commit but the origin has none: not a migration, and not a failure.
        state.failing = state.failing.filter((f) => f.folder !== folder);
        err(`[history] ${folder} is empty; left as it is`);
        return r.outcome;
      }
      state.migratedThisCycle++;
      count('migrated');
      state.failing = state.failing.filter((f) => f.folder !== folder);
      err(`[history] migrated ${folder} (${r.to.slice(0, 12)}) in ${((now() - t0) / 1000).toFixed(1)} s; ${state.migratedThisCycle} of ${HISTORY_LIMITS.migrationsPerCycle} this cycle`);
      return r.outcome;
    } catch (e) {
      const msg = (e instanceof UpdateError ? e.message : redactToken((e as Error).message, ctx.token)).replace(/\s+/g, ' ');
      if (e instanceof UpdateError && e.auth) {
        authPaused = true;
        count('auth');
        state.pauseReason = 'auth';
        err(`WARN history: migrating ${folder} was refused (${msg}); no more migrations this run`);
      } else {
        let f = failingOf(folder);
        if (!f) { f = { folder, failures: 0, lastError: '', lastTry: '' }; state.failing.push(f); }
        f.failures++;
        count('failed');
        f.lastError = msg;
        f.lastTry = iso(now());
        err(`WARN history: migrating ${folder} failed (${f.failures} in a row): ${msg}`);
      }
      return `failed ${msg}`;
    } finally {
      release();
      stateDirty = true;
      await saveState();
    }
  });

  // Workers: a free migration slot (and open migrations) first, then the plain updates.
  const worker = async (): Promise<void> => {
    for (;;) {
      if (migQ.length && migrationsClosed()) normQ.push(...migQ.splice(0));
      if (migQ.length && migActive < HISTORY_LIMITS.migrationConcurrency && migrationsOpen()) {
        const folder = migQ.shift()!;
        // The slot and a share of the cycle's cap are claimed before any await.
        migActive++;
        inFlight++;
        try { out(`${folder}\t${await migrateOne(folder)}`); } finally { inFlight--; migActive--; wake(); }
        continue;
      }
      if (normQ.length) {
        const folder = normQ.shift()!;
        out(`${folder}\t${await updateOne(folder)}`);
        continue;
      }
      if (migQ.length) {
        if (migActive === 0) { normQ.push(...migQ.splice(0)); continue; }
        await new Promise<void>((r) => slotWaiters.push(r));
        continue;
      }
      return;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, folders.length) }, worker));

  if (history || stateDirty) {
    if (history) {
      const all = await cloneFolders(rootDir);
      const known = new Set(all);
      let ready = 0;
      const empty = new Set<string>();
      for (const f of all) {
        if (await cloneReady(join(rootDir, f))) ready++;
        else if (await emptyClone(join(rootDir, f))) empty.add(f);
      }
      state.totals = { ready, pending: all.length - ready - empty.size, empty: empty.size };
      state.failing = state.failing.filter((f) => known.has(f.folder) && !empty.has(f.folder));
      const release = await guard.reserve(0).catch(() => null);
      release?.();
    }
    state.freeBytes = guard.lastFree;
    state.needBytes = guard.lastNeed;
    state.lastRun = iso(now());
    await saveState();
  }
  return 0;
}
