/**
 * The GitHub calls the tools need: resolve a ref to a commit SHA, list a page
 * of commits, and, for line history, a commit's changed file, a file's object
 * id at many commits and a file version by that id. Errors are coded so a tool can answer in words; no
 * message holds a token (scrub). Calls stop short of GITHUB_LIMITS.minRemaining
 * so the repo sync keeps its share of the hourly budget.
 */

import { GitHubCredentialError, type GitHubCredentials } from './credentials.js';
import { GITHUB_LIMITS, scrub } from './common.js';

export { GITHUB_LIMITS, scrub };

export type GitHubErrorCode =
  | 'not_found' | 'unknown_ref' | 'empty_repo' | 'rate_limited' | 'secondary_rate_limited' | 'budget'
  | 'unauthorized' | 'forbidden' | 'network' | 'timeout' | 'no_credentials' | 'http';

export class GitHubError extends Error {
  status?: number;
  resetAt?: Date;
  retryAfterS?: number;
  /** budget: calls left when the client stopped. */
  remaining?: number;
  /** The org has no installation of the App: the default installation's token was used. */
  fallback?: boolean;
  constructor(public code: GitHubErrorCode, message: string, public org: string, public repo: string, extra: Partial<Pick<GitHubError, 'status' | 'resetAt' | 'retryAfterS' | 'remaining' | 'fallback'>> = {}) {
    super(scrub(message));
    Object.assign(this, extra);
  }
}

export interface CommitRow { sha: string; date: string /* commit.committer.date */; authorName: string; authorEmail: string; message: string }

export interface CommitsQuery { sha?: string; path?: string; since?: string; until?: string; perPage: number; page: number }

/** A commit row with its parents (first parent first). */
export interface CommitNode extends CommitRow { parents: string[] }

/** One file of a commit as GitHub's commit API lists it: the change from the first parent. */
export interface CommitFile { filename: string; status: string; previousFilename?: string; patch?: string }

/** One changed file of a commit or a comparison, with its line counts; GitHub leaves `patch` out of large and binary diffs. */
export interface DiffFile extends CommitFile { additions: number; deletions: number }

/** One commit with its changed files (GitHub lists at most 300 a page; `moreFiles` says there are others). */
export interface CommitDetail extends CommitNode { authorDate: string; files: DiffFile[]; moreFiles: boolean }

/** Where `head` stands against `base`: status is ahead, behind, diverged or identical. */
export interface CompareSummary { status: string; aheadBy: number; behindBy: number; mergeBase: string }

/** What `head` changed since its merge base with `base`; at most 300 files (`moreFiles` at that limit). */
export interface Comparison extends CompareSummary {
  files: DiffFile[];
  moreFiles: boolean;
  /** Commit date of `head`, when the answer lists that commit (and `head` was given as its full SHA). */
  headDate?: string;
}

/** One changed file of a pull request; patches are not kept. */
export type PullFile = Omit<DiffFile, 'patch'>;

/** A file version to read: `path` at the commit `sha` (40 hex). */
export interface BlobRef { sha: string; path: string }

/** What blobsAt got of one: its text, or why there is none (`cap`: past the text limit of one call). */
export type BlobRead = { text: string } | { skipped: 'binary' | 'large' | 'cap' | 'absent' } | { error: GitHubError };

interface BlobMeta { oid: string; byteSize: number; isBinary: boolean }

/**
 * Names git refuses or that could be taken for an option or a revision
 * expression: false means "not a valid branch, tag or commit name".
 */
export function validRef(ref: string): boolean {
  if (ref.length === 0 || ref.length > 255) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(ref)) return false;
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.lock')) return false;
  return !(ref.includes('..') || ref.includes('@{') || ref.includes('//'));
}

const enc = (s: string): string => s.split('/').map(encodeURIComponent).join('/');
/** Cache key of a file version's size in bytes, as GraphQL's file query gives it. */
const sizeKey = (org: string, repo: string, id: string): string => `size\u0000${org.toLowerCase()}/${repo.toLowerCase()}\u0000${id}`;
/** Pages of a commit's file list GitHub serves (300 files each, 3,000 in all). */
const COMMIT_FILE_PAGES = 10;
/** Commits per GraphQL file-id query. */
const FILE_ID_BATCH = 100;
/** Files GitHub's compare lists at most. */
const COMPARE_FILES = 300;
/** Blobs per GraphQL object query. */
const BLOB_BATCH = 100;
const diffFiles = (list: unknown): DiffFile[] => (Array.isArray(list) ? list : []).map((f: any) => ({
  filename: String(f.filename ?? ''),
  status: String(f.status ?? ''),
  additions: Number(f.additions ?? 0),
  deletions: Number(f.deletions ?? 0),
  ...(typeof f.previous_filename === 'string' ? { previousFilename: f.previous_filename } : {}),
  ...(typeof f.patch === 'string' ? { patch: f.patch } : {}),
}));
const hasNextPage = (headers: Headers): boolean => /<[^>]*>;\s*rel="next"/.test(headers.get('link') ?? '');
const commitNode = (c: any): CommitNode => ({
  sha: String(c.sha),
  date: String(c.commit?.committer?.date ?? c.commit?.author?.date ?? ''),
  authorName: String(c.commit?.author?.name ?? ''),
  authorEmail: String(c.commit?.author?.email ?? ''),
  message: String(c.commit?.message ?? ''),
  parents: (Array.isArray(c.parents) ? c.parents : []).map((p: any) => String(p?.sha ?? '').toLowerCase()),
});
const sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal.aborted) return reject(signal.reason);
  const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
  const onAbort = (): void => { clearTimeout(t); reject(signal.reason); };
  signal.addEventListener('abort', onAbort, { once: true });
});

export interface Answer { status: number; headers: Headers; text: string; fallback: boolean; tooLarge?: boolean }

/** A file version over the size limit its caller gave blob(). */
export class BlobTooLargeError extends Error {
  name = 'BlobTooLargeError';
  constructor(public limit: number) { super(`the file version is over ${limit} bytes`); }
}

/** A 200 answer's body as text, or null once it passes maxBytes (content-length first, then while reading). */
async function readCapped(res: Response, maxBytes: number): Promise<string | null> {
  if (Number(res.headers.get('content-length')) > maxBytes) { await res.body?.cancel(); return null; }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel(); return null; }
    parts.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

const summaryOf = (body: any): CompareSummary => ({
  status: String(body.status ?? ''),
  aheadBy: Number(body.ahead_by ?? 0),
  behindBy: Number(body.behind_by ?? 0),
  mergeBase: String(body.merge_base_commit?.sha ?? '').toLowerCase(),
});

/** GitHub's rate-limit buckets the client keeps apart: REST calls count against `core`, GraphQL against `graphql`. */
export type RateResource = 'core' | 'graphql';

export class GitHubClient {
  private readonly api: string;
  private readonly now: () => number;
  /** Remembered x-ratelimit-remaining, by org and x-ratelimit-resource. */
  private readonly budget = new Map<string, { remaining: number; resetAt: number }>();
  private readonly pages = new Map<string, { at: number; value: { rows: CommitNode[]; hasNext: boolean } }>();
  /** Answers that never change (keyed by commit SHA): LRU by count and bytes (GITHUB_LIMITS.immutableCache*). */
  private readonly immutable = new Map<string, { value: unknown; bytes: number }>();
  private immutableBytes = 0;
  /** Requests under way by key, shared by identical calls made meanwhile (with the signal of the call that started each). */
  private readonly inflight = new Map<string, { promise: Promise<unknown>; signal?: AbortSignal }>();

  constructor(private readonly creds: GitHubCredentials, opts: { apiUrl?: string; now?: () => number } = {}) {
    this.api = (opts.apiUrl ?? process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/$/, '');
    this.now = opts.now ?? Date.now;
  }

  /** The 40-hex lower-case commit a branch, tag or (short) SHA names. */
  async resolveRef(org: string, repo: string, ref: string, signal?: AbortSignal): Promise<string> {
    const name = ref.replace(/^refs\/(heads|tags)\//, '$1/');
    const a = await this.request(org, repo, `/repos/${enc(org)}/${enc(repo)}/commits/${enc(name)}`, 'application/vnd.github.sha', signal);
    if (a.status === 200) {
      const sha = a.text.trim().toLowerCase();
      if (/^[0-9a-f]{40}$/.test(sha)) return sha;
      throw new GitHubError('http', 'GitHub answered with something that is not a commit SHA', org, repo, { status: 200 });
    }
    if (a.status === 422) throw new GitHubError('unknown_ref', `${org}/${repo} has no ref ${ref}`, org, repo, { status: 422 });
    throw this.failed(a, org, repo);
  }

  async listCommitsPage(org: string, repo: string, q: CommitsQuery, signal?: AbortSignal): Promise<{ rows: CommitRow[]; hasNext: boolean }> {
    const { rows, hasNext } = await this.listCommitNodes(org, repo, q, signal);
    return { rows: rows.map(({ parents: _parents, ...row }) => row), hasNext };
  }

  /** listCommitsPage with each commit's parents (the same request and cache). */
  async listCommitNodes(org: string, repo: string, q: CommitsQuery, signal?: AbortSignal): Promise<{ rows: CommitNode[]; hasNext: boolean }> {
    const qs = [
      q.sha !== undefined && `sha=${encodeURIComponent(q.sha)}`,
      q.path !== undefined && `path=${encodeURIComponent(q.path)}`,
      q.since !== undefined && `since=${encodeURIComponent(q.since)}`,
      q.until !== undefined && `until=${encodeURIComponent(q.until)}`,
      `per_page=${q.perPage}`,
      `page=${q.page}`,
    ].filter(Boolean).join('&');
    const key = `${org.toLowerCase()}/${repo.toLowerCase()}?${qs}`;
    const hit = this.pages.get(key);
    if (hit && this.now() - hit.at < GITHUB_LIMITS.commitsCacheTtlMs) {
      this.pages.delete(key);
      this.pages.set(key, hit);
      return hit.value;
    }
    return this.shared(key, signal, () => this.fetchCommitNodes(org, repo, qs, key, signal));
  }

  private async fetchCommitNodes(org: string, repo: string, qs: string, key: string, signal?: AbortSignal): Promise<{ rows: CommitNode[]; hasNext: boolean }> {
    const a = await this.request(org, repo, `/repos/${enc(org)}/${enc(repo)}/commits?${qs}`, 'application/vnd.github+json', signal);
    if (a.status !== 200) throw this.failed(a, org, repo);
    let items: any[];
    try { items = JSON.parse(a.text); } catch { items = []; }
    const rows: CommitNode[] = (Array.isArray(items) ? items : []).map(commitNode);
    const value = { rows, hasNext: hasNextPage(a.headers) };
    this.pages.delete(key);
    this.pages.set(key, { at: this.now(), value });
    while (this.pages.size > GITHUB_LIMITS.commitsCacheMax) this.pages.delete(this.pages.keys().next().value!);
    return value;
  }

  /**
   * The entry for `path` in the files a commit changed (compared with its
   * first parent), with its patch when GitHub gives one. GitHub lists 300 files
   * a page and at most 3,000; `incomplete` says the list was cut before `path`
   * was found. Cached per commit.
   */
  async commitFile(org: string, repo: string, sha: string, path: string, signal?: AbortSignal): Promise<{ entry: CommitFile | null; incomplete: boolean }> {
    const key = `files\u0000${org.toLowerCase()}/${repo.toLowerCase()}\u0000${sha}`;
    const state = (this.recall(key) as { files: Map<string, CommitFile>; next: number | null; bytes: number } | undefined)
      ?? { files: new Map<string, CommitFile>(), next: 1, bytes: 0 };
    let fetched = false;
    while (!state.files.has(path) && state.next !== null) {
      const a = await this.request(org, repo, `/repos/${enc(org)}/${enc(repo)}/commits/${enc(sha)}${state.next > 1 ? `?page=${state.next}` : ''}`, 'application/vnd.github+json', signal);
      if (a.status === 422) throw new GitHubError('unknown_ref', `${org}/${repo} has no commit ${sha}`, org, repo, { status: 422 });
      if (a.status !== 200) throw this.failed(a, org, repo);
      let body: any;
      try { body = JSON.parse(a.text); } catch { body = {}; }
      for (const f of Array.isArray(body?.files) ? body.files : []) {
        const entry: CommitFile = { filename: String(f.filename ?? ''), status: String(f.status ?? '') };
        if (typeof f.previous_filename === 'string') entry.previousFilename = f.previous_filename;
        if (typeof f.patch === 'string') entry.patch = f.patch;
        state.files.set(entry.filename, entry);
        state.bytes += entry.filename.length + (entry.patch?.length ?? 0) + 64;
      }
      const hasNext = hasNextPage(a.headers);
      state.next = hasNext && state.next < COMMIT_FILE_PAGES ? state.next + 1 : null;
      fetched = true;
    }
    if (fetched) this.remember(key, state, state.bytes);
    return { entry: state.files.get(path) ?? null, incomplete: !state.files.has(path) && state.next !== null };
  }

  /** One commit with the first page of its changed files (compared with its first parent). */
  async getCommit(org: string, repo: string, sha: string, signal?: AbortSignal): Promise<CommitDetail> {
    const a = await this.request(org, repo, `/repos/${enc(org)}/${enc(repo)}/commits/${enc(sha)}`, 'application/vnd.github+json', signal);
    if (a.status === 422) throw new GitHubError('unknown_ref', `${org}/${repo} has no commit ${sha}`, org, repo, { status: 422 });
    if (a.status !== 200) throw this.failed(a, org, repo);
    const body = this.json(a, org, repo);
    return { ...commitNode(body), authorDate: String(body.commit?.author?.date ?? ''), files: diffFiles(body.files), moreFiles: hasNextPage(a.headers) };
  }

  /** GitHub's compare of base...head (page 1: every file it lists is there). */
  async compare(org: string, repo: string, base: string, head: string, signal?: AbortSignal): Promise<Comparison> {
    const body = await this.compareBody(org, repo, base, head, '', signal);
    const files = diffFiles(body.files);
    const tip = [...(body.commits ?? []), body.merge_base_commit].find((c: any) => c?.sha === head);
    return {
      ...summaryOf(body), files, moreFiles: files.length >= COMPARE_FILES,
      ...(tip ? { headDate: commitNode(tip).date } : {}),
    };
  }

  /** compare() without the files and commits: merge base and how far apart the two are. */
  async compareSummary(org: string, repo: string, base: string, head: string, signal?: AbortSignal): Promise<CompareSummary> {
    return summaryOf(await this.compareBody(org, repo, base, head, '?per_page=1', signal));
  }

  private async compareBody(org: string, repo: string, base: string, head: string, query: string, signal?: AbortSignal): Promise<any> {
    const a = await this.request(org, repo, `/repos/${enc(org)}/${enc(repo)}/compare/${enc(base)}...${enc(head)}${query}`, 'application/vnd.github+json', signal);
    if (a.status === 404 && /no common ancestor/i.test(a.text)) {
      throw new GitHubError('http', `GitHub: ${base} and ${head} have no common ancestor`, org, repo, { status: 404 });
    }
    if (a.status !== 200) throw this.failed(a, org, repo);
    return this.json(a, org, repo);
  }

  /** The body of a 200 answer as an object. */
  private json(a: Answer, org: string, repo: string): any {
    try {
      const body = JSON.parse(a.text);
      if (body && typeof body === 'object') return body;
    } catch { /* not JSON */ }
    throw new GitHubError('http', 'GitHub answered with something that is not JSON', org, repo, { status: a.status });
  }

  /**
   * The content of a file version (a git blob, raw) by its object id. Cached.
   * Over maxBytes it is BlobTooLargeError: without a request when fileIds
   * gave the size, else as soon as the answer passes it.
   */
  async blob(org: string, repo: string, id: string, signal?: AbortSignal, maxBytes?: number): Promise<string> {
    const key = `blob\u0000${org.toLowerCase()}/${repo.toLowerCase()}\u0000${id}`;
    const hit = this.recall(key);
    if (hit !== undefined) {
      if (maxBytes !== undefined && Buffer.byteLength(hit as string) > maxBytes) throw new BlobTooLargeError(maxBytes);
      return hit as string;
    }
    const size = this.recall(sizeKey(org, repo, id)) as number | undefined;
    if (maxBytes !== undefined && size !== undefined && size > maxBytes) throw new BlobTooLargeError(maxBytes);
    return this.shared(`${key}\u0000${maxBytes ?? ''}`, signal, async () => {
      const a = await this.request(org, repo, `/repos/${enc(org)}/${enc(repo)}/git/blobs/${enc(id)}`, 'application/vnd.github.raw+json', signal, undefined, maxBytes);
      if (a.tooLarge) throw new BlobTooLargeError(maxBytes!);
      if (a.status !== 200) throw this.failed(a, org, repo);
      this.remember(key, a.text, a.text.length + key.length);
      return a.text;
    });
  }

  /** The first `maxFiles` files of a pull request, 100 a page (GitHub serves at most 3,000). */
  async pullFiles(org: string, repo: string, number: number, maxFiles = 1000, signal?: AbortSignal): Promise<PullFile[]> {
    const out: PullFile[] = [];
    for (let page = 1; out.length < maxFiles; page++) {
      const a = await this.request(org, repo, `/repos/${enc(org)}/${enc(repo)}/pulls/${number}/files?per_page=100&page=${page}`, 'application/vnd.github+json', signal);
      if (a.status !== 200) throw this.failed(a, org, repo);
      const files = diffFiles(this.json(a, org, repo));
      out.push(...files.map(({ patch: _patch, ...file }) => file));
      if (files.length === 0 || !hasNextPage(a.headers)) break;
    }
    return out.slice(0, maxFiles);
  }

  /**
   * The text of each `items` entry, in order, from GraphQL: first every size,
   * then the texts in batches. A file over blobFileMaxBytes is not read, and
   * none once the texts, taken in order, would pass blobTextCapBytes. A failed
   * query is the `error` of its entries only. Cached.
   */
  async blobsAt(org: string, repo: string, items: BlobRef[], signal?: AbortSignal): Promise<BlobRead[]> {
    const slug = `${org.toLowerCase()}/${repo.toLowerCase()}`;
    const expressions = items.map(({ sha, path }) => {
      if (!/^[0-9a-f]{40}$/.test(sha)) throw new GitHubError('http', `not a commit SHA: ${sha}`, org, repo);
      return `${sha}:${path}`;
    });

    const metas = new Map<string, BlobMeta | null | GitHubError>();
    const unknown: string[] = [];
    for (const e of new Set(expressions)) {
      const hit = this.recall(`object\u0000${slug}\u0000${e}`) as BlobMeta | null | undefined;
      if (hit !== undefined) metas.set(e, hit);
      else unknown.push(e);
    }
    for (let i = 0; i < unknown.length; i += BLOB_BATCH) {
      const batch = unknown.slice(i, i + BLOB_BATCH);
      try {
        const nodes = await this.blobObjects(org, repo, batch, 'oid byteSize isBinary', signal);
        batch.forEach((e, k) => {
          const node = nodes[k];
          const meta = typeof node?.oid === 'string' ? { oid: node.oid as string, byteSize: Number(node.byteSize ?? 0), isBinary: node.isBinary === true } : null;
          metas.set(e, meta);
          this.remember(`object\u0000${slug}\u0000${e}`, meta, e.length + 128);
        });
      } catch (err) {
        if (!(err instanceof GitHubError)) throw err;
        for (const e of batch) metas.set(e, err);
      }
    }

    const out = new Array<BlobRead>(items.length);
    const wanted: Array<{ index: number; meta: BlobMeta }> = [];
    let total = 0;
    let full = false;
    expressions.forEach((e, index) => {
      const meta = metas.get(e)!;
      if (meta instanceof GitHubError) out[index] = { error: meta };
      else if (!meta) out[index] = { skipped: 'absent' };
      else if (meta.isBinary) out[index] = { skipped: 'binary' };
      else if (meta.byteSize > GITHUB_LIMITS.blobFileMaxBytes) out[index] = { skipped: 'large' };
      else if (full || total + meta.byteSize > GITHUB_LIMITS.blobTextCapBytes) { full = true; out[index] = { skipped: 'cap' }; }
      else {
        total += meta.byteSize;
        const text = this.recall(`blob\u0000${slug}\u0000${meta.oid}`) as string | undefined;
        if (text !== undefined) out[index] = { text };
        else wanted.push({ index, meta });
      }
    });

    for (let i = 0; i < wanted.length;) {
      const batch = [wanted[i++]];
      for (let size = batch[0].meta.byteSize; i < wanted.length && batch.length < BLOB_BATCH && size + wanted[i].meta.byteSize <= GITHUB_LIMITS.blobBatchBytes; i++) {
        size += wanted[i].meta.byteSize;
        batch.push(wanted[i]);
      }
      try {
        const nodes = await this.blobObjects(org, repo, batch.map((w) => expressions[w.index]), 'text isTruncated', signal);
        for (const [k, { index, meta }] of batch.entries()) {
          const node = nodes[k];
          if (node?.isTruncated) out[index] = await this.blobRead(org, repo, meta.oid, signal);
          else if (typeof node?.text !== 'string') out[index] = { skipped: 'binary' };
          else {
            out[index] = { text: node.text };
            this.remember(`blob\u0000${slug}\u0000${meta.oid}`, node.text, node.text.length + 128);
          }
        }
      } catch (err) {
        if (!(err instanceof GitHubError)) throw err;
        for (const { index } of batch) out[index] ??= { error: err };
      }
    }
    return out;
  }

  /** blob() of a version GraphQL cut, as a blobsAt entry. */
  private async blobRead(org: string, repo: string, oid: string, signal?: AbortSignal): Promise<BlobRead> {
    try {
      return { text: await this.blob(org, repo, oid, signal, GITHUB_LIMITS.blobFileMaxBytes) };
    } catch (err) {
      if (err instanceof BlobTooLargeError) return { skipped: 'large' };
      if (err instanceof GitHubError) return { error: err };
      throw err;
    }
  }

  /** `fields` of the blob each `sha:path` expression names (null: none), in one query; expressions travel as variables. */
  private async blobObjects(org: string, repo: string, expressions: string[], fields: string, signal?: AbortSignal): Promise<any[]> {
    const declared = expressions.map((_, k) => `$e${k}:String!`).join(',');
    const objects = expressions.map((_, k) => `e${k}:object(expression:$e${k}){... on Blob{${fields}}}`).join(' ');
    const variables: Record<string, unknown> = { owner: org, name: repo };
    expressions.forEach((e, k) => { variables[`e${k}`] = e; });
    const { data } = await this.queryRepo(org, repo, `query($owner:String!,$name:String!,${declared}){repository(owner:$owner,name:$name){${objects}}}`, variables, signal);
    return expressions.map((_, k) => data.repository?.[`e${k}`] ?? null);
  }

  /**
   * The git object id of `path` at each commit of `shas` (null where the
   * commit has no such file), from GraphQL in batches of 100. Cached.
   */
  async fileIds(org: string, repo: string, path: string, shas: string[], signal?: AbortSignal): Promise<Map<string, string | null>> {
    const keyOf = (sha: string): string => `id\u0000${org.toLowerCase()}/${repo.toLowerCase()}\u0000${sha}\u0000${path}`;
    const out = new Map<string, string | null>();
    const missing: string[] = [];
    for (const sha of new Set(shas)) {
      const hit = this.recall(keyOf(sha));
      if (hit !== undefined) out.set(sha, hit as string | null);
      else if (/^[0-9a-f]{40}$/.test(sha)) missing.push(sha);
      else throw new GitHubError('http', `not a commit SHA: ${sha}`, org, repo);
    }
    for (let i = 0; i < missing.length; i += FILE_ID_BATCH) {
      const batch = missing.slice(i, i + FILE_ID_BATCH);
      const got = await this.shared(`ids\u0000${org.toLowerCase()}/${repo.toLowerCase()}\u0000${path}\u0000${batch.join(',')}`, signal, () => this.fetchFileIds(org, repo, path, batch, keyOf, signal));
      for (const [sha, id] of got) out.set(sha, id);
    }
    return out;
  }

  private async fetchFileIds(org: string, repo: string, path: string, batch: string[], keyOf: (sha: string) => string, signal?: AbortSignal): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    const query = `query($owner:String!,$name:String!,$path:String!){repository(owner:$owner,name:$name){${batch.map((sha, k) => `c${k}:object(oid:"${sha}"){... on Commit{file(path:$path){oid size}}}`).join(' ')}}}`;
    const a = await this.request(org, repo, '/graphql', 'application/json', signal, { method: 'POST', body: JSON.stringify({ query, variables: { owner: org, name: repo, path } }), resource: 'graphql' });
    if (a.status !== 200) throw this.failed(a, org, repo);
    let body: any;
    try { body = JSON.parse(a.text); } catch { throw new GitHubError('http', 'GitHub answered GraphQL with something that is not JSON', org, repo, { status: 200 }); }
    const errors: any[] = Array.isArray(body?.errors) ? body.errors : [];
    const data = body?.data?.repository;
    if (errors.length > 0 || !data) {
      const e = errors[0] ?? {};
      const message = String(e.message ?? 'no data');
      if (e.type === 'NOT_FOUND' && !data) throw new GitHubError('not_found', `GitHub returned NOT_FOUND for ${org}/${repo}`, org, repo);
      if (e.type === 'FORBIDDEN' || /resource not accessible/i.test(message)) throw new GitHubError('forbidden', `GitHub refused ${org}/${repo}: ${message}`, org, repo);
      if (e.type === 'RATE_LIMITED') throw new GitHubError('rate_limited', `GitHub GraphQL rate limit used up for ${org}`, org, repo);
      if (!data) throw new GitHubError('http', `GitHub GraphQL error: ${message}`, org, repo);
    }
    batch.forEach((sha, k) => {
      const node = data[`c${k}`];
      if (node === null || node === undefined) throw new GitHubError('unknown_ref', `${org}/${repo} has no commit ${sha}`, org, repo);
      const id = typeof node.file?.oid === 'string' ? node.file.oid as string : null;
      out.set(sha, id);
      this.remember(keyOf(sha), id, 128);
      if (id !== null && typeof node.file.size === 'number') this.remember(sizeKey(org, repo, id), node.file.size, 128);
    });
    return out;
  }

  /**
   * run(), or the same request already under way for `key`. A waiter whose
   * shared request failed because its starter was cancelled runs its own.
   */
  private async shared<T>(key: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    const live = this.inflight.get(key);
    if (live) {
      try { return await (live.promise as Promise<T>); } catch (err) {
        if (!live.signal?.aborted || signal?.aborted) throw err;
        if (this.inflight.get(key) === live) this.inflight.delete(key);
        return this.shared(key, signal, run);
      }
    }
    const entry = { promise: run(), signal };
    this.inflight.set(key, entry);
    try { return await (entry.promise as Promise<T>); } finally {
      if (this.inflight.get(key) === entry) this.inflight.delete(key);
    }
  }

  private recall(key: string): unknown {
    const hit = this.immutable.get(key);
    if (!hit) return undefined;
    this.immutable.delete(key);
    this.immutable.set(key, hit);
    return hit.value;
  }

  private remember(key: string, value: unknown, bytes: number): void {
    const old = this.immutable.get(key);
    if (old) { this.immutableBytes -= old.bytes; this.immutable.delete(key); }
    // One entry never takes more than an eighth of the cache.
    if (bytes > GITHUB_LIMITS.immutableCacheBytes / 8) return;
    this.immutable.set(key, { value, bytes });
    this.immutableBytes += bytes;
    while (this.immutable.size > 1 && (this.immutable.size > GITHUB_LIMITS.immutableCacheMax || this.immutableBytes > GITHUB_LIMITS.immutableCacheBytes)) {
      const [k, v] = this.immutable.entries().next().value!;
      this.immutable.delete(k);
      this.immutableBytes -= v.bytes;
    }
  }

  /**
   * POST /graphql for an org, with that org's token: 401 re-mints and retries
   * once, a 5xx or network error is retried once. The answer is returned as it
   * came (the caller reads GraphQL errors); counts against the graphql bucket.
   */
  async graphql(org: string, query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<Answer> {
    return this.request(org, '', '/graphql', 'application/json', signal, { method: 'POST', body: JSON.stringify({ query, variables }), resource: 'graphql' });
  }

  /**
   * One GraphQL query about the repo org/repo, with the org's token. The answer's `data` and the errors that
   * only touch parts of it (a null alias, a missing pull request) are returned for the caller to read; whole-call
   * failures are thrown: a permission refusal (HTTP 403, or an error of type FORBIDDEN or "Resource not
   * accessible") as 'forbidden', an unknown repository as 'not_found', RATE_LIMITED as 'rate_limited'.
   */
  async queryRepo(org: string, repo: string, query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<{ data: any; errors: any[] }> {
    const a = await this.request(org, repo, '/graphql', 'application/json', signal, { method: 'POST', body: JSON.stringify({ query, variables }), resource: 'graphql' });
    let body: any = null;
    try { body = JSON.parse(a.text); } catch { /* not JSON */ }
    const errors: any[] = Array.isArray(body?.errors) ? body.errors : [];
    const message = scrub(String(body?.message ?? errors[0]?.message ?? ''));
    if (errors.some((e) => e?.type === 'RATE_LIMITED')) {
      const reset = Number(a.headers.get('x-ratelimit-reset'));
      throw new GitHubError('rate_limited', `GitHub GraphQL rate limit used up for ${org}`, org, repo, { status: a.status, resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : undefined });
    }
    if (a.status !== 200) throw this.failed(a, org, repo);
    if (errors.some((e) => e?.type === 'FORBIDDEN' || /resource not accessible/i.test(String(e?.message)))) {
      throw new GitHubError('forbidden', `GitHub refused ${org}/${repo}: ${message}`, org, repo, { status: 200 });
    }
    if (errors.some((e) => e?.type === 'NOT_FOUND' && Array.isArray(e.path) && e.path.length === 1 && e.path[0] === 'repository')) {
      throw new GitHubError('not_found', `GitHub has no repository ${org}/${repo} for this token`, org, repo, { status: 200, fallback: a.fallback });
    }
    if (!body?.data || typeof body.data !== 'object') {
      throw new GitHubError('http', `GitHub GraphQL answered with ${errors.length ? `errors: ${message}` : 'no data'}`, org, repo, { status: 200 });
    }
    return { data: body.data, errors };
  }

  /** Whether the server has its own credentials for `org`: a token, or an installation of the App there (not the default installation's fallback). */
  async hasCredentialsFor(org: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const cred = await this.creds.tokenFor(org, { signal });
      return !!cred && !cred.fallback;
    } catch {
      return false;
    }
  }

  /** The error of a response that is not the one the caller was waiting for. */
  private failed(a: Answer, org: string, repo: string): GitHubError {
    const { status } = a;
    if (status === 404) return new GitHubError('not_found', `GitHub returned 404 for ${org}/${repo}`, org, repo, { status, fallback: a.fallback });
    if (status === 409) return new GitHubError('empty_repo', `${org}/${repo} is empty`, org, repo, { status });
    if (status === 401) return new GitHubError('unauthorized', 'GitHub rejected the token (401)', org, repo, { status });
    if (status === 403 || status === 429) {
      const reset = Number(a.headers.get('x-ratelimit-reset'));
      if (a.headers.get('x-ratelimit-remaining') === '0') {
        return new GitHubError('rate_limited', `GitHub API rate limit used up for ${org}`, org, repo, { status, resetAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : undefined });
      }
      const retryAfter = a.headers.get('retry-after');
      if (retryAfter !== null || status === 429) {
        return new GitHubError('secondary_rate_limited', `GitHub asked to slow down (${status})`, org, repo, { status, retryAfterS: Number(retryAfter) || 60 });
      }
      return new GitHubError('forbidden', `GitHub refused ${org}/${repo} (403)`, org, repo, { status });
    }
    let message = '';
    try { message = String(JSON.parse(a.text)?.message ?? ''); } catch { /* not JSON */ }
    return new GitHubError('http', `GitHub answered HTTP ${status}${message ? `: ${message}` : ''}`, org, repo, { status });
  }

  private async request(org: string, repo: string, path: string, accept: string, signal?: AbortSignal,
    post?: { method: 'POST'; body: string; resource: RateResource }, maxBytes?: number): Promise<Answer> {
    const resource: RateResource = post?.resource ?? 'core';
    const keyOf = (r: string): string => `${org.toLowerCase()}\u0000${r}`;
    const left = this.budget.get(keyOf(resource));
    if (left && left.remaining < GITHUB_LIMITS.minRemaining && this.now() < left.resetAt) {
      throw new GitHubError('budget', `GitHub API budget for ${org} is low (${left.remaining} calls left)`, org, repo, { remaining: left.remaining, resetAt: new Date(left.resetAt) });
    }
    const all = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(GITHUB_LIMITS.timeoutMs)]);
    let retried401 = false;
    let retriedOnce = false;
    for (;;) {
      let cred: Awaited<ReturnType<GitHubCredentials['tokenFor']>>;
      try {
        cred = await this.creds.tokenFor(org, { signal: all });
      } catch (err) {
        if (err instanceof GitHubCredentialError) throw new GitHubError('unauthorized', err.message, org, repo);
        throw this.aborted(err, all, org, repo);
      }
      if (!cred) throw new GitHubError('no_credentials', 'no GitHub credentials', org, repo);
      let a: Answer | null = null;
      try {
        const res = await fetch(`${this.api}${path}`, {
          ...(post ? { method: post.method, body: post.body } : {}),
          headers: {
            Authorization: `Bearer ${cred.token}`,
            Accept: accept,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'code-search-mcp',
            ...(post ? { 'Content-Type': 'application/json' } : {}),
          },
          signal: all,
        });
        const text = maxBytes !== undefined && res.status === 200 ? await readCapped(res, maxBytes) : await res.text();
        a = { status: res.status, headers: res.headers, text: text ?? '', fallback: cred.fallback, ...(text === null ? { tooLarge: true } : {}) };
      } catch (err) {
        if (all.aborted) throw this.aborted(err, all, org, repo);
        if (retriedOnce) throw new GitHubError('network', `could not reach GitHub: ${err instanceof Error ? err.message : String(err)}`, org, repo);
      }
      if (a) {
        const remaining = a.headers.get('x-ratelimit-remaining');
        const reset = Number(a.headers.get('x-ratelimit-reset'));
        if (remaining !== null && Number.isFinite(reset) && reset > 0) {
          this.budget.set(keyOf(a.headers.get('x-ratelimit-resource') ?? resource), { remaining: Number(remaining), resetAt: reset * 1000 });
        }
        if (a.status === 401 && !retried401) {
          retried401 = true;
          this.creds.invalidate(org);
          continue;
        }
        if (a.status < 500 || retriedOnce) return a;
      }
      retriedOnce = true;
      try { await sleep(GITHUB_LIMITS.retry5xxOnceAfterMs, all); } catch (err) { throw this.aborted(err, all, org, repo); }
    }
  }

  private aborted(err: unknown, all: AbortSignal, org: string, repo: string): unknown {
    if (all.aborted && (all.reason as Error | undefined)?.name === 'TimeoutError') {
      return new GitHubError('timeout', `GitHub did not answer within ${GITHUB_LIMITS.timeoutMs / 1000} s`, org, repo);
    }
    return all.aborted ? all.reason : err;
  }
}
