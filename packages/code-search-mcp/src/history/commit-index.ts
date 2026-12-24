/**
 * The commit index: the message of every commit in the history window, of
 * every ready clone, in SQLite FTS5 at <data dir>/history/commits.sqlite.
 * commit-index-child.ts is its only writer; here are its schema and the
 * read-only side the server's workers use. Messages are stored redacted.
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { openSqliteDatabase, type SqliteDb } from '@esankhan3/anvil-knowledge-core';
import { validFolder } from '../fresh/clone-versions.js';
import { historyDataDir } from './store.js';

export const commitIndexPath = (env: NodeJS.ProcessEnv = process.env): string => join(historyDataDir(env), 'commits.sqlite');

export const COMMIT_SCHEMA_VERSION = '1';

/**
 * Not \S+@\S+: a package@version is not an address. Every part is bounded and
 * the local part has no '@', so a hostile message is masked in linear time.
 */
const EMAIL = /[^\s\x00-\x1f<>()@]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,10}[A-Za-z]{2,24}/g;
/** Author emails are never shown; '<…>' adds no searchable word. */
export const maskEmails = (text: string): string => text.replace(EMAIL, '<…>');

export const COMMIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS commits(
  id INTEGER PRIMARY KEY, repo TEXT NOT NULL, sha TEXT NOT NULL,
  author_name TEXT, author_email TEXT, committed_at INTEGER NOT NULL, parents INTEGER NOT NULL,
  is_bot INTEGER NOT NULL, subject TEXT, body TEXT,
  author TEXT GENERATED ALWAYS AS (coalesce(author_name,'') || ' ' || coalesce(author_email,'')) VIRTUAL,
  UNIQUE(repo, sha));
CREATE INDEX IF NOT EXISTS idx_commits_repo_time ON commits(repo, committed_at);
CREATE INDEX IF NOT EXISTS idx_commits_time ON commits(committed_at);
CREATE VIRTUAL TABLE IF NOT EXISTS commits_fts USING fts5(subject, body, author, content='commits', content_rowid='id',
  tokenize="unicode61 remove_diacritics 2 tokenchars '_'");
CREATE TRIGGER IF NOT EXISTS commits_ai AFTER INSERT ON commits BEGIN
  INSERT INTO commits_fts(rowid, subject, body, author) VALUES (new.id, new.subject, new.body, new.author); END;
CREATE TRIGGER IF NOT EXISTS commits_ad AFTER DELETE ON commits BEGIN
  INSERT INTO commits_fts(commits_fts, rowid, subject, body, author) VALUES ('delete', old.id, old.subject, old.body, old.author); END;
CREATE TABLE IF NOT EXISTS repo_heads(repo TEXT PRIMARY KEY, head TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'UNKNOWN',
  window_start INTEGER NOT NULL, indexed_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
`;

/** The clone folders of the root (links or directories with a .git directory). Throws when the root cannot be read. */
export async function cloneFolders(root: string): Promise<string[]> {
  const names = (await readdir(root)).filter(validFolder);
  const isClone = await Promise.all(names.map((n) => stat(join(root, n, '.git')).then((s) => s.isDirectory(), () => false)));
  return names.filter((_, i) => isClone[i]).sort();
}

// ---------------------------------------------------------------- reading --

/** No SQLite driver on this server. */
export class CommitIndexUnavailable extends Error {}

let handle: { path: string; ino: number; db: SqliteDb } | null = null;

function closeHandle(): void {
  try { handle?.db.close(); } catch { /* already closed */ }
  handle = null;
}

/** The read-only handle, opened again when the file was replaced. null: the index does not exist yet. */
async function reader(path: string): Promise<SqliteDb | null> {
  const ino = await stat(path).then((s) => s.ino, () => null);
  if (ino === null) { closeHandle(); return null; }
  if (handle?.path !== path || handle.ino !== ino) {
    const db = await openSqliteDatabase(path, { readonly: true });
    if (!db) throw new CommitIndexUnavailable('no SQLite driver');
    // A concurrent call may have opened it meanwhile, and may be about to use it.
    if (handle?.path === path && handle.ino === ino) db.close();
    else {
      closeHandle();
      db.exec('PRAGMA query_only=1; PRAGMA busy_timeout=5000');
      handle = { path, ino, db };
    }
  }
  try {
    const version = handle.db.prepare("SELECT v FROM meta WHERE k = 'schemaVersion'").get()?.v;
    return version === COMMIT_SCHEMA_VERSION ? handle.db : null;
  } catch {
    closeHandle(); // being created, or not a database: the writer rebuilds it
    return null;
  }
}

export interface CommitIndexStatus {
  repos: number;
  commits: number;
  lastSyncAt: string | null;
  lastError: string | null;
  /** The folders indexed. */
  indexed: Set<string>;
}

/** What the index holds; null when it does not exist yet. */
export async function commitIndexStatus(path: string = commitIndexPath()): Promise<CommitIndexStatus | null> {
  const db = await reader(path);
  if (!db) return null;
  const meta = new Map(db.prepare('SELECT k, v FROM meta').all().map((r) => [r.k as string, r.v as string]));
  const indexed = new Set<string>(db.prepare('SELECT repo FROM repo_heads').all().map((r) => r.repo as string));
  return {
    repos: indexed.size,
    commits: Number(db.prepare('SELECT count(*) AS n FROM commits').get().n),
    lastSyncAt: meta.get('lastSyncAt') || null,
    lastError: meta.get('lastError') || null,
    indexed,
  };
}

/** A search counts its matches up to this. */
export const COUNT_CAP = 10_000;
/** Mutable only so tests can reach them with small inputs. */
export const COMMIT_SEARCH_LIMITS = {
  /** The best matches a paths filter is applied to. */
  pathCandidates: 2_000,
};

export interface CommitQuery {
  /** An FTS5 query from parseMessageQuery. */
  match: string;
  /** Seconds since the epoch, both inclusive. */
  since: number;
  until: number;
  repos?: string[];
  /** Substrings of the author's name or email; any one of them. */
  authors?: string[];
  includeBots: boolean;
  includeMerges: boolean;
  sort: 'relevance' | 'newest';
  limit: number;
  offset: number;
  /** When set, only these commits (`<repo>\0<sha>`) of the best COMMIT_SEARCH_LIMITS.pathCandidates matches. */
  keep?: ReadonlySet<string>;
}

export interface CommitHit {
  repo: string;
  sha: string;
  committedAt: number;
  authorName: string;
  /** Never printed: only the login of a GitHub noreply address is shown. */
  authorEmail: string;
  parents: number;
  subject: string;
  visibility: string;
  /** From the body; the matched words are between \x01 and \x02. '' when the body does not match. */
  snippet: string;
}

export interface CommitSearchResult {
  /** Matches, at most COUNT_CAP + 1. */
  total: number;
  repos: number;
  rows: CommitHit[];
  /** A paths filter saw only the best COMMIT_SEARCH_LIMITS.pathCandidates matches. */
  candidatesCut: boolean;
}

const marks = (n: number): string => Array(n).fill('?').join(',');

/** null when the index does not exist yet. */
export async function searchCommitIndex(q: CommitQuery, path: string = commitIndexPath()): Promise<CommitSearchResult | null> {
  const db = await reader(path);
  if (!db) return null;

  const where = ['commits_fts MATCH ?', 'c.committed_at BETWEEN ? AND ?'];
  const params: unknown[] = [q.match, q.since, q.until];
  if (q.repos) {
    where.push(`c.repo IN (${marks(q.repos.length)})`);
    params.push(...q.repos);
  }
  if (q.authors?.length) {
    where.push(`(${q.authors.map(() => "c.author_name LIKE ? ESCAPE '\\' OR c.author_email LIKE ? ESCAPE '\\'").join(' OR ')})`);
    for (const a of q.authors) {
      const like = `%${a.replace(/[\\%_]/g, '\\$&')}%`;
      params.push(like, like);
    }
  }
  if (!q.includeBots) where.push('c.is_bot = 0');
  if (!q.includeMerges) where.push('c.parents < 2');
  const from = `FROM commits_fts JOIN commits c ON c.id = commits_fts.rowid JOIN repo_heads h ON h.repo = c.repo WHERE ${where.join(' AND ')}`;
  const order = q.sort === 'newest' ? 'c.committed_at DESC' : 'bm25(commits_fts, 4.0, 1.0, 0.5), c.committed_at DESC';
  const ids = `SELECT c.id, c.repo, c.sha ${from} ORDER BY ${order} LIMIT ? OFFSET ?`;

  let total: number;
  let repos: number;
  let page: Array<{ id: number }>;
  let candidatesCut = false;
  if (q.keep) {
    const cap = COMMIT_SEARCH_LIMITS.pathCandidates;
    const candidates = db.prepare(ids).all(...params, cap + 1, 0);
    candidatesCut = candidates.length > cap;
    const kept = candidates.slice(0, cap).filter((r) => q.keep!.has(`${r.repo}\0${r.sha}`));
    total = kept.length;
    repos = new Set(kept.map((r) => r.repo)).size;
    page = kept.slice(q.offset, q.offset + q.limit);
  } else {
    const count = db.prepare(`SELECT count(*) AS n, count(DISTINCT repo) AS r FROM (SELECT c.repo ${from} LIMIT ?)`).get(...params, COUNT_CAP + 1);
    total = Number(count.n);
    repos = Number(count.r);
    page = db.prepare(ids).all(...params, q.limit, q.offset);
  }
  if (page.length === 0) return { total, repos, rows: [], candidatesCut };

  // Details and snippets for the page only: a common word matches a large part of the index.
  const picked = page.map((r) => r.id);
  const details = db.prepare(
    `SELECT c.id, c.repo, c.sha, c.committed_at, c.author_name, c.author_email, c.parents, c.subject, h.visibility
     FROM commits c JOIN repo_heads h ON h.repo = c.repo WHERE c.id IN (${marks(picked.length)})`,
  ).all(...picked);
  const snippets = new Map(db.prepare(
    `SELECT rowid AS id, snippet(commits_fts, 1, char(1), char(2), '…', 12) AS snip
     FROM commits_fts WHERE commits_fts MATCH ? AND rowid IN (${marks(picked.length)})`,
  ).all(q.match, ...picked).map((r) => [r.id as number, String(r.snip ?? '')]));
  const byId = new Map(details.map((r) => [r.id as number, r]));
  const rows = picked.flatMap((id): CommitHit[] => {
    const r = byId.get(id);
    if (!r) return []; // deleted since the first query
    const snippet = snippets.get(id) ?? '';
    return [{
      repo: r.repo, sha: r.sha, committedAt: Number(r.committed_at), authorName: r.author_name ?? '', authorEmail: r.author_email ?? '', parents: Number(r.parents),
      subject: r.subject ?? '', visibility: r.visibility, snippet: snippet.includes('\x01') ? snippet : '',
    }];
  });
  return { total, repos, rows, candidatesCut };
}
