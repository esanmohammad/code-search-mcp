/**
 * One grep end to end: check and translate the arguments, wait for a slot in
 * the gate, map repo folders to Zoekt repo names, search with limits that
 * never cut a total at or below the match cap, check the answer is complete,
 * and return every matching file in the fixed order.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import { GrepError, GrepTimeoutError, RepoNotIndexedError } from './errors.js';
import { ConcurrencyGate, DEFAULT_GREP_CONCURRENCY, DEFAULT_GREP_QUEUE, abortError } from './gate.js';
import { DEFAULT_MAX_REPLY_BYTES, ZoektClient } from './client.js';
import { decodeListResponse, decodeSearchResponse, encodeListRequest, encodeSearchRequest } from './proto.js';
import { scopeQuery, searchOptions, translateCandidates, translateQuery, type CandidateQuery, type GrepQuery } from './query.js';
import { compareFiles, toGrepFiles, totalsOf, type GrepFile, type GrepResult } from './result.js';

export const DEFAULT_GREP_TIMEOUT_MS = 10_000;
/** Time the client waits past Zoekt's wall-time limit for its partial answer. */
export const TIMEOUT_GRACE_MS = 2_000;
/**
 * Matches counted exactly; above it Zoekt stops and the totals are lower
 * bounds (CODE_SEARCH_GREP_MAX_MATCHES). Searches below it but above
 * RANKED_MAX_MATCHES only stay within the time budget because their files are
 * not all fetched.
 */
export const DEFAULT_GREP_MAX_MATCHES = 1_000_000;
/**
 * Matches at most for which every file is fetched to show the files in the
 * fixed order (Zoekt's score, compareFiles). Above it (and at or below the cap) that fetch takes
 * longer than the time budget on a large index (a very common term: hundreds
 * of thousands of matches, an answer of hundreds of MB after tens of seconds), so the files shown
 * are chosen as for an answer over the reply limit (ZoektGrep.search).
 */
export const RANKED_MAX_MATCHES = 100_000;
/** Searches at most that pick the files of an answer over the reply limit (ZoektGrep.search). */
const REPLY_LIMITED_SEARCHES = 16;
const byStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/**
 * After the client cancels a call Zoekt is still working on (its deadline, or
 * the caller went away), the slot is held this long before the next grep gets
 * it: Zoekt stops searching at the cancel but still assembles the abandoned
 * answer, which the match cap bounds.
 */
export const CANCEL_DRAIN_MS = 2_000;
const REPO_LIST_TTL_MS = 30_000;
/** A list refresh asked for by an unknown folder or repo happens at most this often. */
const REPO_LIST_MIN_REFRESH_MS = 1_000;

export interface ZoektGrepOptions {
  /** host:port of zoekt-webserver's gRPC; default CODE_SEARCH_ZOEKT_ADDR, else 127.0.0.1:6070. */
  addr?: string;
  /** Time budget per call, queue wait included (default 10,000 ms). */
  timeoutMs?: number;
  /** Greps running at once (default 4). */
  concurrency?: number;
  /** Greps waiting for a slot before "busy" (default 16). */
  queue?: number;
  /** Matches counted exactly; above it the totals are lower bounds (default 1,000,000). */
  maxMatches?: number;
  /** Bytes of a Zoekt answer accepted at most; a larger one is reply_too_large (default 128 MiB). */
  maxReplyBytes?: number;
  /**
   * The gate to wait in instead of this instance's own (concurrency and
   * queue then do not apply): one shared by several processes, so the limit
   * holds across a worker pool.
   */
  gate?: GrepGate;
}

/** Where a grep waits for a slot: ConcurrencyGate, or one shared across processes. */
export interface GrepGate {
  /** Runs fn once a slot is free; BusyError when the queue is full; the signal leaves the queue or cancels. */
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Calls of this process running now. */
  readonly running: number;
  /** Calls of this process waiting for a slot. */
  readonly waiting: number;
}

/** Options from CODE_SEARCH_ZOEKT_ADDR, CODE_SEARCH_GREP_CONCURRENCY, CODE_SEARCH_GREP_TIMEOUT_MS, CODE_SEARCH_GREP_MAX_MATCHES and CODE_SEARCH_GREP_MAX_REPLY_BYTES. */
export function zoektGrepOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): ZoektGrepOptions {
  const int = (v: string | undefined, def: number) => {
    const n = Number(v);
    return v !== undefined && v !== '' && Number.isSafeInteger(n) && n > 0 ? n : def;
  };
  return {
    addr: env.CODE_SEARCH_ZOEKT_ADDR || undefined,
    concurrency: int(env.CODE_SEARCH_GREP_CONCURRENCY, DEFAULT_GREP_CONCURRENCY),
    timeoutMs: int(env.CODE_SEARCH_GREP_TIMEOUT_MS, DEFAULT_GREP_TIMEOUT_MS),
    maxMatches: int(env.CODE_SEARCH_GREP_MAX_MATCHES, DEFAULT_GREP_MAX_MATCHES),
    maxReplyBytes: int(env.CODE_SEARCH_GREP_MAX_REPLY_BYTES, DEFAULT_MAX_REPLY_BYTES),
  };
}

export interface CandidateFile {
  /** Repo folder name. */
  repo: string;
  /** Path relative to the repo root, "/"-separated. */
  path: string;
  /** Language Zoekt stores for the file. */
  language: string;
  /** Commit the file was indexed at (hex). */
  commit: string;
}

export interface CandidateResult {
  /** At most maxFiles files, Zoekt's score descending, then repo, then path. */
  files: CandidateFile[];
  /** Every matching file Zoekt found, shown or not. */
  totalFiles: number;
  /** Above 0: Zoekt's wall time passed first, so files are missing and totalFiles is a lower bound. */
  shardsSkipped: number;
}

/** The client gave up on a call Zoekt may still be working on: its slot is held CANCEL_DRAIN_MS longer. */
const leftRunning = (e: unknown): boolean => e instanceof GrepError && (e.code === 'aborted' || e.code === 'timeout' || e.code === 'reply_too_large');

const indexIncomplete = (crashes: number) => new GrepError('index_incomplete', `Zoekt could not search ${crashes} index shard${crashes === 1 ? '' : 's'} (still loading after a restart, or crashed): the answer could miss files. Retry shortly.`);

interface RepoMap {
  at: number;
  /** Zoekt repo name -> folder. */
  folderOf: Map<string, string>;
  /** Folder -> Zoekt repo names. */
  namesOf: Map<string, string[]>;
  /** Folder -> the commit indexed. */
  commitOf: Map<string, string>;
}

/**
 * The folder a repo was indexed from: zoekt-git-index records the directory
 * it read (Repository.source, the clone or its .git); its last segment is the
 * clone's folder. Without a source, the last segment of the name.
 */
export function folderFromSource(source: string, name: string): string {
  const s = source.replace(/\/+$/, '').replace(/\/\.git$/, '');
  const base = s.slice(s.lastIndexOf('/') + 1);
  return base || name.slice(name.lastIndexOf('/') + 1);
}

export class ZoektGrep {
  readonly client: ZoektClient;
  readonly gate: GrepGate;
  readonly timeoutMs: number;
  readonly maxMatches: number;
  private repoMap: RepoMap | null = null;
  private repoMapLoading: Promise<RepoMap> | null = null;

  constructor(opts: ZoektGrepOptions = {}) {
    this.client = new ZoektClient(opts.addr, opts.maxReplyBytes);
    this.gate = opts.gate ?? new ConcurrencyGate(opts.concurrency ?? DEFAULT_GREP_CONCURRENCY, opts.queue ?? DEFAULT_GREP_QUEUE);
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_GREP_TIMEOUT_MS;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) throw new RangeError('timeoutMs must be an integer >= 1');
    this.maxMatches = opts.maxMatches ?? DEFAULT_GREP_MAX_MATCHES;
    if (!Number.isSafeInteger(this.maxMatches) || this.maxMatches < 1) throw new RangeError('maxMatches must be an integer >= 1');
  }

  /**
   * Every match of the query, or, above maxMatches, a capped answer (lower
   * bounds). Throws GrepError (see errors.ts) instead of returning a partial
   * or wrong answer. `signal`: the caller went away.
   *
   * `maxFiles`: files the caller shows at most. Zoekt then returns only that
   * many first (its best by score, Stats counting every file): above the cap
   * that answer is the result, a sample whatever the size of the full
   * answer; at or below it, it is the result when it holds every file, and
   * otherwise every file is fetched in a second call, up to
   * RANKED_MAX_MATCHES matches (above it, replyLimited as below, without
   * that call). When even those files
   * are over the reply limit, one file tells whether the search is over the
   * cap (a capped result). At or below it, when every file is over the
   * reply limit (Zoekt returns whole lines: minified code makes them long),
   * the result holds at most maxFiles files of the repos first by name, as
   * many as fit, the same for every call, with totals that still count
   * every file (replyLimited); when one match alone is over it,
   * reply_too_large. Without maxFiles, one call returns every file.
   *
   * Settles as soon as the answer is known; the slot goes back when Zoekt is
   * done with the call: at once when Zoekt answered, CANCEL_DRAIN_MS later
   * when the client cancelled a search Zoekt was still running.
   */
  async search(query: GrepQuery, opts: { signal?: AbortSignal; timeoutMs?: number; maxFiles?: number } = {}): Promise<GrepResult> {
    const t0 = Date.now();
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const translated = translateQuery(query);
    const folders = [...new Set(query.repos ?? [])];
    const deadline = t0 + timeoutMs;
    const maxMatches = this.maxMatches;

    return this.inSlot(timeoutMs, opts.signal, async (signal, drain): Promise<GrepResult> => {
      let { map, names } = await this.scope(folders, signal);

      const zoektQuery = scopeQuery(translated, names);

      /**
       * One Search call returning at most `maxFiles` files (0: every file).
       * `oneMatch`: only the first match of those files, without context
       * (MaxMatchDisplayCount 1), for Zoekt's Stats, which still count every
       * match; its files' counts are cut.
       */
      const call = async (maxFiles: number, oneMatch = false, q = zoektQuery) => {
        // Zoekt gets what is left of the budget as its wall-time limit, and the
        // client waits TIMEOUT_GRACE_MS longer for its partial answer.
        const left = deadline - Date.now();
        if (left <= 0) throw new GrepTimeoutError(timeoutMs, null);
        const options = searchOptions(oneMatch ? 0 : translated.contextLines, left, maxMatches, maxFiles);
        const request = encodeSearchRequest(q, oneMatch ? { ...options, maxMatchDisplayCount: 1 } : options);
        let buf: Buffer;
        try {
          buf = await this.client.search(request, { deadline: deadline + TIMEOUT_GRACE_MS, timeoutMs, signal });
        } catch (e) {
          // Only a regex the caller wrote can be invalid; any other parse error is ours.
          if (e instanceof GrepError && e.code === 'invalid_regex' && query.regex !== true) {
            throw new GrepError('zoekt_error', `Zoekt rejected the query: ${e.message}`);
          }
          // The client cancelled the call (its deadline, the caller went away,
          // or an answer over the reply limit) while Zoekt was still on it:
          // keep the slot a while longer.
          if (leftRunning(e)) drain();
          throw e;
        }
        const raw = decodeSearchResponse(buf);
        // Every query has a content atom, so every file comes with match positions,
        // except when Zoekt reduced a regex that matches only the empty string
        // ("(?:)") to "every file": that answer has no positions to report.
        if (raw.files.some((f) => f.matchCount === 0)) {
          if (query.regex === true) throw new GrepError('empty_match_regex', 'The regex is valid but Zoekt reduces it to "every file" (an empty match, such as "(?:)"), an answer with no match position to count. Use a pattern that matches some text.');
          throw new GrepError('zoekt_error', 'Zoekt returned a file without a content match');
        }
        if (raw.files.some((f) => !map.folderOf.has(f.repository))) map = await this.repos(signal, true);
        const files = toGrepFiles(buf, raw.files, (name) => map.folderOf.get(name) ?? folderFromSource('', name));
        const totals = totalsOf(files);
        return {
          stats: raw.stats, files, totals, bytes: buf.length,
          // Every match Zoekt found, whatever it returned: its Stats add up
          // every shard's before the display cut (search/aggregate.go).
          found: Math.max(raw.stats.matchCount, totals.matches),
          // Every file found was returned: no display cut.
          whole: files.length >= raw.stats.fileCount,
        };
      };
      type Answer = Awaited<ReturnType<typeof call>>;

      const result = (a: Answer, capped: boolean): GrepResult => ({
        // Above the cap: lower bounds (repos: those of the files returned).
        totals: capped ? { ...a.totals, matches: a.found, files: Math.max(a.stats.fileCount, a.totals.files) } : a.totals,
        capped, maxMatches, files: a.files,
        contextLines: translated.contextLines,
        languages: translated.languages,
        unknownLanguages: translated.unknownLanguages,
        elapsedMs: Date.now() - t0,
      });
      /** Throws unless every file was searched: at most maxMatches, no cap stopped Zoekt. */
      const searchedAll = (a: Answer): void => {
        // Zoekt stops a shard, or skips one, only when its wall-time limit passed: the files are a subset.
        if (a.stats.shardsSkipped > 0 || a.stats.filesSkipped > 0) throw new GrepTimeoutError(timeoutMs, { ...a.totals, matches: a.found, files: Math.max(a.stats.fileCount, a.totals.files) });
        if (a.stats.crashes > 0) throw indexIncomplete(a.stats.crashes);
      };

      const tooLarge = (e: unknown): e is GrepError => e instanceof GrepError && e.code === 'reply_too_large';
      /** call(), or its reply_too_large error. */
      const fit = (maxFiles: number, oneMatch = false, q = zoektQuery): Promise<Answer | GrepError> =>
        call(maxFiles, oneMatch, q).catch((e: unknown) => { if (tooLarge(e)) return e; throw e; });
      /**
       * At or below the cap, every file over the reply limit, or more than
       * RANKED_MAX_MATCHES matches (too many to fetch every file): totals that
       * count every file (matches and files from the Stats of `a`, repos from
       * List with the query: the repos with a matching file; it returns no
       * file content), and the files to show chosen without Zoekt's ranking,
       * which has no tie-break across shards (its first files can differ
       * between calls): every file of the repos with a matching file, first
       * by name, as many repos as fit in one answer's worth of the reply
       * limit, then the first maxFiles by repo and path. Each Search covers
       * whole repos (no display cut), so the same call shows the same files.
       * Of a repo over what is left of the limit by itself, the files Zoekt
       * ranks first that fit when the repo is one index shard (its ranking
       * is then fixed), else none; at most REPLY_LIMITED_SEARCHES searches.
       * When that fetched every file of every repo, the answer is the usual
       * one: every file, in the fixed order.
       */
      const limited = async (a: Answer): Promise<GrepResult> => {
        if (a.found > maxMatches) return result(a, true);
        searchedAll(a);
        let buf: Buffer;
        try {
          buf = await this.client.list(encodeListRequest(zoektQuery), { deadline, timeoutMs, signal });
        } catch (e) {
          if (leftRunning(e)) drain();
          throw e;
        }
        const { repos, crashes } = decodeListResponse(buf);
        if (crashes > 0) throw new GrepError('index_incomplete', 'Zoekt could not list every index shard (still loading after a restart, or crashed). Retry shortly.');
        const namesOf = new Map<string, string[]>();
        const shardsOf = new Map<string, number>();
        for (const r of repos) {
          const folder = map.folderOf.get(r.name) ?? folderFromSource(r.source, r.name);
          namesOf.set(folder, [...(namesOf.get(folder) ?? []), r.name]);
          shardsOf.set(folder, (shardsOf.get(folder) ?? 0) + r.shards);
        }
        const folders = [...namesOf.keys()].sort();
        const want = opts.maxFiles!;
        const files: GrepFile[] = [];
        let used = 0;
        let searches = 0;
        /** The files of `b` when it fits in what is left of the limit. */
        const add = (b: Answer | GrepError): boolean => {
          if (b instanceof GrepError || used + b.bytes > this.client.maxReplyBytes) return false;
          searchedAll(b);
          files.push(...b.files);
          used += b.bytes;
          return true;
        };
        /** No repo was left out or cut to its first ranked files: `files` is every matching file. */
        let whole = true;
        let i = 0;
        for (let m = 1; i < folders.length && files.length < want && searches < REPLY_LIMITED_SEARCHES;) {
          const take = folders.slice(i, i + m);
          const scope = scopeQuery(translated, take.flatMap((f) => namesOf.get(f)!));
          searches++;
          if (add(await fit(0, false, scope))) {
            i += take.length;
            m = take.length * 2;
            continue;
          }
          if (take.length > 1) {
            m = Math.floor(take.length / 2);
            continue;
          }
          // One repo over what is left of the limit by itself. In one index
          // shard Zoekt's ranking of its files is fixed (a file's place in the
          // shard is part of its score): the files it ranks first that fit.
          // Across shards ties are not broken: none.
          i++;
          whole = false;
          if (shardsOf.get(take[0]) !== 1) continue;
          for (let k = want - files.length; k >= 1 && searches < REPLY_LIMITED_SEARCHES; k = Math.floor(k / 2)) {
            searches++;
            if (add(await fit(k, false, scope))) break;
          }
        }
        const totals = { matches: a.found, files: Math.max(a.stats.fileCount, a.totals.files), repos: folders.length };
        // Every file was fetched: the order and the cut are those of any answer.
        if (whole && i >= folders.length) return { ...result(a, false), files: files.sort(compareFiles), totals };
        const shown = files.sort((x, y) => byStr(x.repo, y.repo) || byStr(x.path, y.path)).slice(0, want).sort(compareFiles);
        return {
          ...result(a, false), files: shown,
          totals,
          replyLimited: { repos: folders, fewer: shown.length < want, manyMatches: a.found > RANKED_MAX_MATCHES },
        };
      };

      let shown: Answer | null = null;
      if (opts.maxFiles) {
        try {
          shown = await call(opts.maxFiles);
        } catch (e) {
          if (!tooLarge(e)) throw e;
          // The files to show are over the reply limit: one file says whether
          // the search is over the cap; at or below it, the files that fit.
          const one = opts.maxFiles > 1 ? await fit(1) : e;
          if (!(one instanceof GrepError)) return limited(one);
          // One file alone is over the limit: the totals of an answer cut to
          // one match. Above the cap, or when even that is over the limit,
          // the refusal.
          const counts = await fit(1, true);
          if (counts instanceof GrepError || counts.found > maxMatches) throw one;
          return limited(counts);
        }
        // More than maxMatches found: the true total is more too, and Zoekt
        // stopped at the cap (searchOptions), so the totals are lower bounds.
        if (shown.found > maxMatches) return result(shown, true);
        searchedAll(shown);
        if (shown.whole) return result(shown, false);
        // Too many matches to fetch every file in time: the files of the first repos by name.
        if (shown.found > RANKED_MAX_MATCHES) return limited(shown);
      }
      let all: Answer;
      try {
        all = await call(0);
      } catch (e) {
        // Every file is over the reply limit, the files to show are not: those.
        if (shown && tooLarge(e)) return limited(shown);
        throw e;
      }
      if (all.found > maxMatches) return result(all, true);
      searchedAll(all);
      return result(all, false);
    });
  }

  /**
   * The files a structural search has to parse: those that hold every literal
   * of the query, by name only (no match content, so the answer stays small
   * however common a literal is). Same gate, budget, repo names and errors as
   * search(); at most `maxFiles` files come back.
   */
  async candidates(query: CandidateQuery, opts: { signal?: AbortSignal; timeoutMs?: number; maxFiles: number }): Promise<CandidateResult> {
    const t0 = Date.now();
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const translated = translateCandidates(query);
    const folders = [...new Set(query.repos ?? [])];

    return this.inSlot(timeoutMs, opts.signal, async (signal, drain): Promise<CandidateResult> => {
      let { map, names } = await this.scope(folders, signal);
      const left = t0 + timeoutMs - Date.now();
      if (left <= 0) throw new GrepTimeoutError(timeoutMs, null);
      // No match cap: a match is one file name here, and every file is counted.
      const options = { ...searchOptions(0, left, this.maxMatches, opts.maxFiles), shardMaxMatchCount: -1, totalMaxMatchCount: -1 };
      // Not MaxMatchDisplayCount: it bounds the matches of the whole answer, so 1 returns one file.
      const request = encodeSearchRequest({ fileNameOnly: scopeQuery(translated, names) }, options);
      let buf: Buffer;
      try {
        buf = await this.client.search(request, { deadline: t0 + timeoutMs + TIMEOUT_GRACE_MS, timeoutMs, signal });
      } catch (e) {
        if (leftRunning(e)) drain();
        throw e;
      }
      const { stats, files } = decodeSearchResponse(buf);
      if (stats.crashes > 0) throw indexIncomplete(stats.crashes);
      if (files.some((f) => !map.folderOf.has(f.repository))) map = await this.repos(signal, true);
      return {
        files: files
          .map((f) => ({ repo: map.folderOf.get(f.repository) ?? folderFromSource('', f.repository), path: f.path, language: f.language, commit: f.version, score: f.score }))
          .sort(compareFiles)
          .map(({ score: _, ...f }) => f),
        totalFiles: stats.fileCount,
        // A shard cut part way counts as skipped.
        shardsSkipped: stats.filesSkipped > 0 ? Math.max(1, stats.shardsSkipped) : stats.shardsSkipped,
      };
    });
  }

  /**
   * Runs fn once a gate slot is free, within the call's budget. Its `signal`
   * fires when the caller went away or the budget (plus the grace for Zoekt's
   * partial answer) is spent; waiting for a slot stops at the budget itself.
   * Settles with fn's answer; after fn calls `drain`, the slot is held
   * CANCEL_DRAIN_MS longer, while Zoekt finishes the cancelled search.
   */
  private async inSlot<T>(timeoutMs: number, caller: AbortSignal | undefined, fn: (signal: AbortSignal, drain: () => void) => Promise<T>): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new GrepTimeoutError(timeoutMs, null)), timeoutMs + TIMEOUT_GRACE_MS);
    const queueCtrl = new AbortController();
    const queueTimer = setTimeout(() => queueCtrl.abort(new GrepTimeoutError(timeoutMs, null)), timeoutMs);
    const onCallerAbort = () => ctrl.abort(abortError(caller!));
    if (caller?.aborted) onCallerAbort();
    else caller?.addEventListener('abort', onCallerAbort, { once: true });
    const signal = ctrl.signal;
    let cancelled = false;

    try {
      return await new Promise<T>((resolve, reject) => {
        this.gate.run(async () => {
          try {
            resolve(await fn(signal, () => { cancelled = true; }));
          } catch (e) {
            reject(e);
          }
          if (cancelled) await sleep(CANCEL_DRAIN_MS, undefined, { ref: false });
        }, AbortSignal.any([signal, queueCtrl.signal])).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      clearTimeout(queueTimer);
      caller?.removeEventListener('abort', onCallerAbort);
    }
  }

  /** The repo map and the Zoekt names of these folders (null: every repo); refuses a folder Zoekt has not indexed. */
  private async scope(folders: readonly string[], signal: AbortSignal): Promise<{ map: RepoMap; names: string[] | null }> {
    let map = await this.repos(signal, false);
    if (!folders.length) return { map, names: null };
    if (folders.some((f) => !map.namesOf.has(f))) map = await this.repos(signal, true);
    const missing = folders.filter((f) => !map.namesOf.has(f));
    if (missing.length) throw new RepoNotIndexedError(missing);
    return { map, names: folders.flatMap((f) => map.namesOf.get(f)!) };
  }

  /**
   * Folder <-> Zoekt name map from List, cached for 30 s; `force` refreshes
   * unless it was just refreshed. One List at a time, shared by every caller,
   * with its own deadline; each caller stops waiting when its signal fires.
   */
  private async repos(signal: AbortSignal, force: boolean): Promise<RepoMap> {
    const m = this.repoMap;
    if (m && Date.now() - m.at < (force ? REPO_LIST_MIN_REFRESH_MS : REPO_LIST_TTL_MS)) return m;
    this.repoMapLoading ??= (async () => {
      try {
        const listOpts = { deadline: Date.now() + DEFAULT_GREP_TIMEOUT_MS, timeoutMs: DEFAULT_GREP_TIMEOUT_MS };
        const { repos, crashes } = decodeListResponse(await this.client.list(encodeListRequest(), listOpts));
        if (crashes > 0) throw new GrepError('index_incomplete', 'Zoekt could not list every index shard (still loading after a restart, or crashed). Retry shortly.');
        const next: RepoMap = { at: Date.now(), folderOf: new Map(), namesOf: new Map(), commitOf: new Map() };
        for (const r of repos) {
          const folder = folderFromSource(r.source, r.name);
          next.folderOf.set(r.name, folder);
          next.commitOf.set(folder, r.commit);
          const names = next.namesOf.get(folder) ?? [];
          if (!names.includes(r.name)) names.push(r.name);
          next.namesOf.set(folder, names);
        }
        this.repoMap = next;
        return next;
      } finally {
        this.repoMapLoading = null;
      }
    })();
    const loading = this.repoMapLoading;
    return new Promise<RepoMap>((resolve, reject) => {
      if (signal.aborted) { reject(abortError(signal)); return; }
      const onAbort = () => reject(abortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      loading.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  /** Every indexed folder and the commit it is indexed at ('' when Zoekt gives none). */
  async indexed(signal: AbortSignal = AbortSignal.timeout(DEFAULT_GREP_TIMEOUT_MS)): Promise<ReadonlyMap<string, string>> {
    return (await this.repos(signal, false)).commitOf;
  }

  close(): void {
    this.client.close();
  }
}
