/**
 * The writer of the commit index (commit-index.ts), in its own process: the
 * primary forks this file when history is on, so SQLite writes and the git
 * reads behind them never run on the primary or a worker. One tick at a time,
 * 60 s apart; each tick brings every ready clone's commits up to its HEAD.
 * After each tick it sends a CommitIndexTick over IPC.
 */

import { closeSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSqliteDatabase, type SqliteDb } from '@esankhan3/anvil-knowledge-core';
import { readHead } from '../fresh/clone-versions.js';
import { getComponentLogger } from '../observability/logger.js';
import { readRepoMeta } from '../tools/profile.js';
import { COMMIT_SCHEMA, COMMIT_SCHEMA_VERSION, cloneFolders, commitIndexPath, maskEmails } from './commit-index.js';
import { historyGates, isBotAuthor, runGitRead, streamGit } from './git-read.js';
import { redact } from './redact.js';
import { historyDays, historyState, windowStart } from './store.js';

/** Mutable only so tests can reach them with small inputs. */
export const COMMIT_INDEX_LIMITS = {
  tickMs: 60_000,
  /** git log of a repo's whole window. */
  fullTimeoutMs: 120_000,
  /** git log of the commits since the last indexed HEAD. */
  incrementTimeoutMs: 30_000,
  messageBytes: 8 * 1024,
  deleteBatch: 5_000,
};

export interface CommitIndexTick {
  type: 'commit-index';
  lastSyncAt: string;
  repos: number;
  commits: number;
  /** Repos (or the whole tick) that failed in this tick. */
  errors: number;
}

const log = getComponentLogger('history');

/** A commit message as stored: redacted before the cut, addresses masked, cut to the byte limit, split as git's %s and %b. */
export function storedMessage(message: string): { subject: string; body: string } {
  let text = maskEmails(redact(message).text);
  const bytes = Buffer.from(text);
  if (bytes.length > COMMIT_INDEX_LIMITS.messageBytes) {
    // A character cut in half decodes to U+FFFD.
    text = bytes.subarray(0, COMMIT_INDEX_LIMITS.messageBytes).toString('utf-8').replace(/\ufffd+$/, '');
  }
  const [first, ...rest] = text.replace(/^\n+/, '').split(/\n[ \t]*\n/);
  return { subject: (first ?? '').trim().replace(/\n/g, ' '), body: rest.join('\n\n').trim() };
}

const isCorrupt = (err: unknown): boolean =>
  /not a database|malformed|unsupported file format|schema version|SQLITE_(CORRUPT|NOTADB)/i.test(`${(err as { code?: string })?.code ?? ''} ${(err as Error)?.message ?? err}`);

/** Set the broken index aside, so the next open builds a new one. */
function setAside(path: string, reason: unknown): void {
  const bad = `${path}.bad-${Date.now()}`;
  log.warn(`WARN commit index: ${(reason as Error)?.message ?? reason}; rebuilding (old file kept as ${bad})`);
  try { renameSync(path, bad); } catch { /* gone */ }
  for (const f of [`${path}-wal`, `${path}-shm`]) rmSync(f, { force: true });
}

const setMeta = (db: SqliteDb, k: string, v: string): void => {
  db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
};
const getMeta = (db: SqliteDb, k: string): string | undefined => db.prepare('SELECT v FROM meta WHERE k = ?').get(k)?.v;

async function openOnce(path: string): Promise<SqliteDb | null> {
  mkdirSync(dirname(path), { recursive: true });
  // Created 0600 first: SQLite gives its -wal and -shm the same mode.
  closeSync(openSync(path, 'a', 0o600));
  chmodSync(path, 0o600);
  const db = await openSqliteDatabase(path);
  if (!db) return null;
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
    db.exec(COMMIT_SCHEMA);
    const version = getMeta(db, 'schemaVersion');
    if (version === undefined) setMeta(db, 'schemaVersion', COMMIT_SCHEMA_VERSION);
    else if (version !== COMMIT_SCHEMA_VERSION) throw new Error(`schema version ${version}`);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** The index opened for writing, a corrupt one rebuilt. null: no SQLite driver. */
export async function openCommitWriter(path: string = commitIndexPath()): Promise<SqliteDb | null> {
  try {
    return await openOnce(path);
  } catch (err) {
    if (!isCorrupt(err)) throw err;
    setAside(path, err);
    return openOnce(path);
  }
}

/** Delete the rows matching `where`, a batch per transaction. */
function deleteBatched(db: SqliteDb, where: string, value: unknown): void {
  const batch = db.prepare(`DELETE FROM commits WHERE id IN (SELECT id FROM commits WHERE ${where} LIMIT ${COMMIT_INDEX_LIMITS.deleteBatch})`);
  const left = db.prepare(`SELECT 1 FROM commits WHERE ${where} LIMIT 1`);
  while (left.get(value)) batch.run(value);
}

interface RepoJob {
  dir: string;
  folder: string;
  /** The HEAD the rows are at, if any. */
  old: string | undefined;
  head: string;
  visibility: string;
  since: Date;
  now: Date;
}

/** One repo in one transaction: its rows stay as they were unless git's output was read to the end. */
async function indexRepo(db: SqliteDb, job: RepoJob): Promise<void> {
  const fastForward = !!job.old && (await runGitRead(job.dir, ['merge-base', '--is-ancestor', job.old, job.head],
    { gate: historyGates.point, timeoutMs: COMMIT_INDEX_LIMITS.incrementTimeoutMs, outCap: 1024 })).code === 0;
  const insert = db.prepare(
    'INSERT OR IGNORE INTO commits(repo, sha, author_name, author_email, committed_at, parents, is_bot, subject, body) VALUES(?,?,?,?,?,?,?,?,?)',
  );
  let dropped = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!fastForward) db.prepare('DELETE FROM commits WHERE repo = ?').run(job.folder);
    const { complete } = await streamGit(
      job.dir,
      ['log', '--no-renames', '-z', '--format=%H%x00%aN%x00%aE%x00%ct%x00%P%x00%B', `--since=${job.since.toISOString().replace('.000Z', 'Z')}`,
        '--end-of-options', fastForward ? `${job.old}..${job.head}` : job.head],
      ([sha, name, email, at, parents, message]) => {
        if (!/^[0-9a-f]{40}$/.test(sha)) { dropped++; return; }
        const login = /^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i.exec(email)?.[1];
        const { subject, body } = storedMessage(message);
        insert.run(job.folder, sha, name, email, Number(at), parents ? parents.split(' ').length : 0,
          isBotAuthor({ name, email, login }) ? 1 : 0, subject, body);
      },
      { timeoutMs: fastForward ? COMMIT_INDEX_LIMITS.incrementTimeoutMs : COMMIT_INDEX_LIMITS.fullTimeoutMs, fieldCount: 6 },
    );
    if (!complete) throw new Error('git log failed or ran out of time');
    db.prepare(
      `INSERT INTO repo_heads(repo, head, visibility, window_start, indexed_at) VALUES(?,?,?,?,?)
       ON CONFLICT(repo) DO UPDATE SET head = excluded.head, visibility = excluded.visibility,
         window_start = excluded.window_start, indexed_at = excluded.indexed_at`,
    ).run(job.folder, job.head, job.visibility, job.since.getTime() / 1000, Math.floor(job.now.getTime() / 1000));
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* nothing open */ }
    throw err;
  }
  if (dropped > 0) log.warn(`WARN commit index: ${job.folder}: ${dropped} records without a commit id dropped`);
}

/** One tick. A repo that fails keeps its old rows and is tried again next time; null with history off. */
export async function syncCommitIndex(
  db: SqliteDb,
  opts: { root: string; now?: Date; env?: NodeJS.ProcessEnv },
): Promise<CommitIndexTick | null> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const days = historyDays(env);
  if (days === null) return null;
  const since = windowStart(now, days);
  // Another window: every repo is read again.
  if (getMeta(db, 'windowDays') !== String(days)) {
    db.exec("UPDATE repo_heads SET head = ''");
    setMeta(db, 'windowDays', String(days));
  }

  const folders = await cloneFolders(opts.root);
  const meta = await readRepoMeta(opts.root);
  const heads = new Map(db.prepare('SELECT repo, head, visibility FROM repo_heads').all()
    .map((r) => [r.repo as string, { head: r.head as string, visibility: r.visibility as string }]));
  let errors = 0;
  let lastError = '';

  for (const folder of folders) {
    try {
      const visibility = meta.get(folder)?.visibility ?? 'UNKNOWN';
      const prior = heads.get(folder);
      // Ready or not: rows of a repo that turned public must stop showing snippets.
      if (prior && prior.visibility !== visibility) db.prepare('UPDATE repo_heads SET visibility = ? WHERE repo = ?').run(visibility, folder);
      const dir = await realpath(join(opts.root, folder));
      if (await historyState(dir, env) !== 'ready') continue;
      const head = (await readHead(dir))?.commit;
      if (!head || prior?.head === head) continue;
      await indexRepo(db, { dir, folder, old: prior?.head, head, visibility, since, now });
    } catch (err) {
      if (isCorrupt(err)) throw err;
      errors++;
      lastError = `${folder}: ${(err as Error).message}`;
      log.warn(`WARN commit index: ${lastError}`);
    }
  }

  const present = new Set(folders);
  for (const repo of heads.keys()) {
    if (present.has(repo)) continue;
    deleteBatched(db, 'repo = ?', repo);
    db.prepare('DELETE FROM repo_heads WHERE repo = ?').run(repo);
  }

  const today = now.toISOString().slice(0, 10);
  if (getMeta(db, 'prunedDay') !== today) {
    deleteBatched(db, 'committed_at < ?', since.getTime() / 1000);
    db.exec("INSERT INTO commits_fts(commits_fts) VALUES('optimize')");
    setMeta(db, 'prunedDay', today);
  }

  const lastSyncAt = now.toISOString().replace(/\.\d{3}Z$/, 'Z');
  setMeta(db, 'lastSyncAt', lastSyncAt);
  setMeta(db, 'lastError', lastError);
  return {
    type: 'commit-index',
    lastSyncAt,
    repos: Number(db.prepare('SELECT count(*) AS n FROM repo_heads').get().n),
    commits: Number(db.prepare('SELECT count(*) AS n FROM commits').get().n),
    errors,
  };
}

/** The process's loop. */
export async function runCommitIndexChild(): Promise<void> {
  // First in line for the out-of-memory killer, as index-child.ts.
  try { writeFileSync('/proc/self/oom_score_adj', '1000'); } catch { /* not Linux */ }
  process.on('disconnect', () => process.exit(1));
  const root = process.env.CODE_SEARCH_SOURCES_DIR;
  const path = commitIndexPath();
  let db: SqliteDb | null = null;
  for (;;) {
    try {
      if (!root) throw new Error('CODE_SEARCH_SOURCES_DIR is not set');
      db ??= await openCommitWriter(path);
      // Without a driver it stays idle: exiting would only have the primary start it again.
      if (!db) { log.warn('WARN commit index: no SQLite driver'); return; }
      const tick = await syncCommitIndex(db, { root });
      if (tick) process.send?.(tick);
    } catch (err) {
      log.warn(`WARN commit index: ${(err as Error).message}`);
      if (db && isCorrupt(err)) {
        db.close();
        db = null;
        setAside(path, err);
      }
      process.send?.({ type: 'commit-index', lastSyncAt: '', repos: 0, commits: 0, errors: 1 } satisfies CommitIndexTick);
    }
    await new Promise((r) => setTimeout(r, COMMIT_INDEX_LIMITS.tickMs));
  }
}

// Only when run as its own process: tests import the functions above.
if (process.send && process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) void runCommitIndexChild();
