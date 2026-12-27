/**
 * search_history: the history window of each repo's default branch, searched.
 * in:"messages" reads the commit index (history/commit-index.ts) across all
 * repos. in:"diffs" runs git's pickaxe (-S or -G) over the clones of the named
 * repos, in date slices and under time limits, and shows the matching hunks.
 */

import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { delimiter, join, posix } from 'node:path';
import { emptyClone, readHead } from '../fresh/clone-versions.js';
import { runNice, type RunFn } from '../git-exec.js';
import type { ServerContext } from '../server.js';
import { getComponentLogger } from '../observability/logger.js';
import { metrics } from '../observability/metrics.js';
import {
  COUNT_CAP, COMMIT_SEARCH_LIMITS, CommitIndexUnavailable, cloneFolders, commitIndexStatus, maskEmails, searchCommitIndex, type CommitHit,
} from '../history/commit-index.js';
import { historyGates, runGitRead } from '../history/git-read.js';
import { grepMatchingLines, parseMessageQuery, validateGitRegex, validateLiteral } from '../history/pattern.js';
import { redact, redactionNote } from '../history/redact.js';
import { historyDays, historyOn, historyState, windowStart } from '../history/store.js';
import { BusyError } from '../zoekt/errors.js';
import { ConcurrencyGate } from '../zoekt/gate.js';
import { DATE_FORMS, parseWhen } from './commits.js';
import { fileToolsEnabled, n, noSources, sourcesRoot } from './files.js';
import { author, cutAt, logHistoryCall } from './history-tools.js';
import {
  ANSWER_MAX_TOK4, capAnswer, fence, formatArg, header, internalErrorText, oneLine, reposLine, truncatedLine,
} from './output.js';
import { resolveRepoFolders } from './repo-args.js';
import { lockdownApplies, newAnswer, untrusted, type Visibility } from './untrusted.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

const TOOL = 'search_history';

/** Mutable only so tests can reach them with small inputs. */
export const SEARCH_HISTORY_LIMITS = {
  /** A paths filter's git log, per repo. */
  pathsTimeoutMs: 10_000,
  pathsOutCap: 4 * 1024 * 1024,
  /** Diff search: per repo, and for the whole call (the wait for a slot included). */
  repoTimeoutMs: 20_000,
  callTimeoutMs: 45_000,
  /** The days one git log covers, and the output it may give. */
  sliceDays: 92,
  sliceOutCap: 8 * 1024 * 1024,
  /** One matched file's diff. */
  hunkTimeoutMs: 15_000,
  hunkOutCap: 256 * 1024,
  hunksPerFile: 2,
  hunkLines: 12,
  hunkLineChars: 300,
};

const describeTool = (days: number): string =>
  `Search history in the last ${days} days of each repo's default branch.
in: "messages" (default): commit messages across all repos. Every word must appear; supports "quoted phrases", prefix* (3+ characters), -exclude and OR. Ranked with the subject weighted most, or newest first. Bot commits are hidden unless includeBots.
in: "diffs": commits whose diff adds or removes a literal (git log -S) or changes lines matching a POSIX regex (git log -G), in 1–20 repos, with the matching hunk. Lockfiles, vendored, built and minified files are skipped unless includeGenerated.
Secrets in known formats are redacted.`;

const strings = (description: string) => ({ type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, description });

const INPUT: InputSchema = {
  type: 'object',
  properties: {
    in: { type: 'string', enum: ['messages', 'diffs'], description: 'What to search (default messages).' },
    query: { type: 'string', minLength: 1, description: 'messages only, required: words, "phrases", prefix*, -exclude, OR (1–300 characters).' },
    literal: { type: 'string', minLength: 1, description: 'diffs only: text that a diff adds or removes (2–200 characters). Give literal or regex.' },
    regex: { type: 'string', minLength: 1, description: 'diffs only: POSIX extended regex that a changed line matches (2–200 characters). Give literal or regex.' },
    repos: strings('Repos to search: messages up to 200 (default all; 1–20 with paths); diffs 1–20, required.'),
    paths: strings('1–10 files or directories relative to the repo root (messages: needs repos).'),
    since: { type: 'string', minLength: 1, description: 'Oldest commit date: ISO 8601, or "30 days ago", "last month" (clamped to the window).' },
    until: { type: 'string', minLength: 1, description: 'Newest commit date, same forms as since.' },
    authors: strings('messages only: up to 5 parts of an author name or email (case-insensitive).'),
    includeBots: { type: 'boolean', description: 'messages only: include commits by bots (default false).' },
    includeMerges: { type: 'boolean', description: 'messages only: include merge commits (default true).' },
    sort: { type: 'string', enum: ['relevance', 'newest'], description: 'messages only (default relevance).' },
    page: { type: 'integer', minimum: 1, maximum: 50, description: 'messages only (default 1).' },
    perPage: { type: 'integer', minimum: 1, maximum: 50, description: 'messages only (default 20).' },
    includeGenerated: { type: 'boolean', description: 'diffs only: also search lockfiles, vendored, built and minified files.' },
    maxResults: { type: 'integer', minimum: 1, maximum: 100, description: 'diffs only: commit-file pairs over all repos (default 20).' },
    response_format: formatArg,
  },
};

const ONLY_IN: Record<'messages' | 'diffs', string[]> = {
  messages: ['query', 'authors', 'includeBots', 'includeMerges', 'sort', 'page', 'perPage'],
  diffs: ['literal', 'regex', 'includeGenerated', 'maxResults'],
};

let prlimit: boolean | undefined;

/** util-linux's prlimit, which bounds the memory of a diff search's git; its absence is logged once. */
function hasPrlimit(): boolean {
  if (prlimit === undefined) {
    prlimit = (process.env.PATH ?? '').split(delimiter).some((dir) => dir !== '' && existsSync(join(dir, 'prlimit')));
    if (!prlimit) getComponentLogger('history').warn(`WARN ${TOOL}: prlimit is not installed; diff searches run git without a memory limit`);
  }
  return prlimit;
}

export function registerSearchHistoryTools() {
  if (!fileToolsEnabled() || !historyOn()) return [];
  hasPrlimit();
  return [{ name: TOOL, description: describeTool(historyDays()!), inputSchema: INPUT }];
}

/** What a call adds to its audit line, beside its answer. */
export interface Outcome {
  result: ToolResult;
  results?: number;
  /** The clone folders searched, when named. */
  folders?: string[];
  partial?: boolean;
}

const fail = (text: string): Outcome => ({ result: toolError(`${TOOL}: ${text}`) });

/** `paths` as normalized repo-relative paths, or why one is refused. */
export function repoPaths(inputs: string[]): { paths: string[] } | { error: string } {
  const paths: string[] = [];
  for (const input of inputs) {
    if (input.includes('\0')) return { error: 'a path contains a NUL character.' };
    if (posix.isAbsolute(input)) return { error: `"${input}" is an absolute path: give it relative to the repo root.` };
    const rel = posix.normalize(input).replace(/\/+$/, '');
    if (rel === '.' || rel === '..' || rel.startsWith('../')) return { error: `"${input}" is not a path inside the repo.` };
    if (rel.split('/').some((s) => s.toLowerCase() === '.git')) return { error: `"${input}" is inside .git, which is never served.` };
    paths.push(rel);
  }
  return { paths };
}

const isoSeconds = (d: Date): string => d.toISOString().replace('.000Z', 'Z');
const day = (d: Date): string => d.toISOString().slice(0, 10);

/** since and until as dates inside the window, with a note when since was moved to its start. */
export function windowRange(args: Record<string, unknown>, now: number): { since: Date; until: Date; start: Date; note?: string } | { error: string } {
  const start = windowStart(new Date(now));
  const given: Record<'since' | 'until', Date | undefined> = { since: undefined, until: undefined };
  for (const k of ['since', 'until'] as const) {
    if (typeof args[k] !== 'string') continue;
    const parsed = parseWhen(args[k] as string, now);
    if (!parsed) return { error: `cannot read ${k} "${args[k]}". Accepted forms: ${DATE_FORMS}.` };
    given[k] = new Date(parsed);
  }
  const { since, until } = given;
  if (since && until && since > until) return { error: `"since" (${isoSeconds(since)}) is after "until" (${isoSeconds(until)}).` };
  if (until && until < start) return { error: `"until" is before the window, which starts ${day(start)}.` };
  const note = since && since < start ? `Note: since ${day(since)} is before the window; searched from ${day(start)}.` : undefined;
  return { since: since && since > start ? since : start, until: until ?? new Date(now + 86_400_000), start, note };
}

/** The commits of the window that touch `paths`, as `<folder>\0<sha>`. */
async function commitsTouching(
  root: string,
  folders: string[],
  indexed: ReadonlySet<string>,
  paths: string[],
  since: Date,
  signal: AbortSignal | undefined,
): Promise<{ keep: Set<string>; missing: string[] }> {
  const keep = new Set<string>();
  const missing: string[] = [];
  // One at a time: the gate's queue is shorter than 20 repos.
  for (const folder of folders) {
    const dir = await realpath(join(root, folder)).catch(() => null);
    const state = dir ? await historyState(dir) : null;
    // The Window line names it.
    if (state === 'empty') continue;
    if (!dir || state !== 'ready') {
      // Not indexed: the index's own missing line names it.
      if (indexed.has(folder)) missing.push(`${folder}: history not ready, so the paths filter could not read it`);
      continue;
    }
    const r = await runGitRead(
      dir,
      ['log', '--no-renames', '-z', '--format=%H', `--since=${isoSeconds(since)}`, 'HEAD', '--', ...paths.map((p) => `:(literal)${p}`)],
      { gate: historyGates.point, timeoutMs: SEARCH_HISTORY_LIMITS.pathsTimeoutMs, outCap: SEARCH_HISTORY_LIMITS.pathsOutCap, signal },
    );
    signal?.throwIfAborted();
    if (r.timedOut) missing.push(`${folder}: the paths filter timed out (${SEARCH_HISTORY_LIMITS.pathsTimeoutMs / 1000} s); narrow paths or since`);
    else if (r.truncated) missing.push(`${folder}: the paths filter is partial (more commits touch these paths than one read holds); narrow paths or since`);
    else if (r.code !== 0) missing.push(`${folder}: git could not read the history for the paths filter`);
    if (r.timedOut || (!r.truncated && r.code !== 0)) continue;
    for (const sha of r.stdout.split('\0')) if (sha.length === 40) keep.add(`${folder}\0${sha}`);
  }
  return { keep, missing };
}

const REDACTED = /\[redacted: ([a-z0-9-]+)\]/g;

/**
 * One commit: its line and, from the body, the matched part (under lockdown,
 * private and internal repos only). `printed` is the message text in it,
 * without the highlight brackets.
 */
function commitRows(hit: CommitHit, snippets: boolean): { text: string; printed: string } {
  const merge = hit.parents > 1 ? ' (merge)' : '';
  const subject = oneLine(hit.subject, 200);
  const line = `${hit.repo}  ${hit.sha.slice(0, 12)}  ${day(new Date(hit.committedAt * 1000))}  ${oneLine(maskEmails(author(hit.authorName, hit.authorEmail)), 80)}  ${subject}${merge}`;
  if (!snippets || !hit.snippet || lockdownApplies(hit.visibility as Visibility, null, null)) return { text: line, printed: subject };
  return {
    text: `${line}\n  ${oneLine(hit.snippet.replace(/\x01/g, '[').replace(/\x02/g, ']'), 400)}`,
    printed: `${subject}\n${hit.snippet.replace(/[\x01\x02]/g, '')}`,
  };
}

async function searchMessages(args: Record<string, unknown>, ctx: ServerContext, signal: AbortSignal | undefined, now: number): Promise<Outcome> {
  if (typeof args.query !== 'string') return fail('query is required for in:"messages".');
  const query = args.query;
  const parsed = parseMessageQuery(query);
  if ('error' in parsed) return { result: toolError(parsed.error) };

  const repoArgs = args.repos as string[] | undefined;
  const pathArgs = args.paths as string[] | undefined;
  const authors = args.authors as string[] | undefined;
  if (pathArgs && !repoArgs) return fail('paths needs repos (1–20 repos).');
  if (pathArgs && pathArgs.length > 10) return fail('give at most 10 paths.');
  if (repoArgs && repoArgs.length > (pathArgs ? 20 : 200)) return fail(pathArgs ? 'give 1–20 repos with paths.' : 'give at most 200 repos.');
  if (authors && authors.length > 5) return fail('give at most 5 authors.');
  let paths: string[] | undefined;
  if (pathArgs) {
    const normalized = repoPaths(pathArgs);
    if ('error' in normalized) return fail(normalized.error);
    paths = normalized.paths;
  }
  const range = windowRange(args, now);
  if ('error' in range) return fail(range.error);

  const root = sourcesRoot(ctx);
  if (!root) return { result: noSources(TOOL) };
  let folders: string[] | undefined;
  const missing: string[] = [];
  if (repoArgs) {
    const resolved = await resolveRepoFolders(root, repoArgs);
    if ('error' in resolved) return fail(resolved.error);
    folders = resolved.folders;
    missing.push(...resolved.missing);
  }

  const status = await commitIndexStatus();
  const scope = folders ?? await cloneFolders(root);
  const unindexed = scope.filter((f) => !status?.indexed.has(f));
  // An empty clone has nothing to index: it is not pending, and only a caller who named it is told.
  const isEmpty = await Promise.all((folders ?? unindexed).map(async (f) => ({ f, empty: await emptyClone(join(root, f)) })));
  const empty = new Set(isEmpty.filter((c) => c.empty).map((c) => c.f));
  const pending = unindexed.filter((f) => !empty.has(f));
  const repoCount = scope.length - empty.size;
  // A first build: an answer over all repos says nothing useful until half are in.
  if (!status || (!folders && (repoCount - pending.length) * 2 < repoCount)) {
    return { ...fail(`the commit index is still being built (${n(repoCount - pending.length)} of ${n(repoCount)} repos). Retry in a few minutes.`), folders };
  }
  if (pending.length > 0) {
    const names = `${pending.slice(0, 10).join(', ')}${pending.length > 10 ? `, +${n(pending.length - 10)}` : ''}`;
    missing.unshift(`${n(pending.length)} repo${pending.length === 1 ? '' : 's'} not in the commit index yet (history migration pending): ${names}`);
  }

  let keep: Set<string> | undefined;
  if (paths) {
    const touching = await commitsTouching(root, folders!, status.indexed, paths, range.since, signal);
    keep = touching.keep;
    missing.push(...touching.missing);
  }

  const page = (args.page as number | undefined) ?? 1;
  const perPage = (args.perPage as number | undefined) ?? 20;
  let found: Awaited<ReturnType<typeof searchCommitIndex>>;
  try {
    found = await searchCommitIndex({
      match: parsed.match,
      since: range.since.getTime() / 1000,
      until: range.until.getTime() / 1000,
      repos: folders,
      authors,
      includeBots: args.includeBots === true,
      includeMerges: args.includeMerges !== false,
      sort: args.sort === 'newest' ? 'newest' : 'relevance',
      limit: perPage,
      offset: (page - 1) * perPage,
      keep,
    });
  } catch (err) {
    if (err instanceof CommitIndexUnavailable) throw err;
    getComponentLogger('history').warn(`WARN ${TOOL}: ${redact((err as Error).message).text}`);
    return { ...fail('the query could not be run. Use plain words, "phrases", prefix* or -exclude.'), folders };
  }
  if (!found) return { ...fail('the commit index is still being built. Retry in a few minutes.'), folders };

  const { total, rows } = found;
  const capped = total > COUNT_CAP;
  const totalText = capped ? `${COUNT_CAP}+` : n(total);
  const left = Math.min(total, COUNT_CAP) - (page - 1) * perPage - rows.length;
  const cuts = [
    ...(found.candidatesCut ? [`paths filter applied to the best ${n(COMMIT_SEARCH_LIMITS.pathCandidates)} message matches (narrow the query)`] : []),
    ...(rows.length > 0 && (left > 0 || capped)
      ? [`${n(Math.max(left, 0))}${capped ? '+' : ''} more commits not shown (perPage ${perPage}; ${page < 50 ? `pass page=${page + 1}` : 'narrow the query'})`]
      : []),
  ];
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.repo, (counts.get(r.repo) ?? 0) + 1);

  const answer = newAnswer();
  const concise = args.response_format === 'concise';
  const shown = rows.map((r) => commitRows(r, !concise));
  const block = shown.map((r) => r.text).join('\n');
  const redactions = shown.flatMap((r) => [...r.printed.matchAll(REDACTED)]);
  const head = header({
    title: `# commit messages · ${query}`,
    summary: `Found ${totalText} commit${total === 1 ? '' : 's'} across ${n(found.repos)}${capped ? '+' : ''} repo${found.repos === 1 ? '' : 's'} for ${JSON.stringify(query)} (showing ${rows.length})`,
    truncated: cuts.length > 0 ? `truncated: yes, ${cuts.join('; ')}` : truncatedLine(),
    repos: reposLine(counts, { label: 'repos (shown)' }),
    missing,
  });
  const body = [
    [
      `Window: since ${day(range.start)} · Index: ${n(status.repos)} repos, ${n(status.commits)} commits, updated ${status.lastSyncAt ?? 'never'}`,
      ...(folders ?? []).filter((f) => empty.has(f)).map((f) => `${oneLine(f)}: empty repository (no commits)`),
    ].join(' · '),
    untrusted(answer, 'commit-subjects', block),
    total > 0 && rows.length === 0 ? `No commits on page ${page}: there are fewer matching commits.` : '',
    rows.length > 0 ? 'Next: get_diff with repo and commit for the full message and diff.' : '',
    range.note ?? '',
    redactionNote(redactions.length, redactions.map((m) => m[1])),
  ].filter(Boolean).join('\n');
  return {
    result: toolText(capAnswer(`${head}\n\n${body}`, ANSWER_MAX_TOK4, answer, 'lower perPage')),
    results: Math.min(total, COUNT_CAP),
    folders,
    partial: missing.length > 0 || found.candidatesCut,
  };
}

// ------------------------------------------------------------------ diffs --

const PICKAXE_FORMAT = '--format=%x00%H%x00%ct%x00%aN%x00%aE%x00%s';
/** An empty field and the five of the format. */
const RECORD_HEAD = 6;

export interface PickaxeCommit { sha: string; committedAt: number; authorName: string; authorEmail: string; subject: string; files: string[] }

/**
 * `log -z --name-only` with PICKAXE_FORMAT: per commit an empty field, five
 * header fields, then the matched files. `complete` false (output cut) drops the
 * last record; `dropped` counts records whose SHA is not 40 hex.
 */
export function parsePickaxe(out: string, complete: boolean): { commits: PickaxeCommit[]; dropped: number } {
  const f = out.split('\0');
  const commits: PickaxeCommit[] = [];
  let dropped = 0;
  for (let i = 0; i + RECORD_HEAD <= f.length;) {
    const [, sha, time, authorName, authorEmail, subject] = f.slice(i, i + RECORD_HEAD);
    const files: string[] = [];
    for (i += RECORD_HEAD; i < f.length && f[i] !== ''; i++) files.push(f[i]);
    // git puts a newline between the header and the first file.
    if (files.length > 0) files[0] = files[0].replace(/^\n/, '');
    if (!/^[0-9a-f]{40}$/.test(sha)) dropped++;
    else if (files.length > 0) commits.push({ sha, committedAt: Number(time), authorName, authorEmail, subject, files });
  }
  if (!complete) commits.pop();
  return { commits, dropped };
}

const LOCKFILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json', 'go.sum', 'composer.lock', 'cargo.lock',
  'poetry.lock', 'uv.lock', 'gemfile.lock', 'pipfile.lock', 'bun.lockb',
]);
const SKIPPED_DIRS = new Set(['vendor', 'node_modules', 'dist']);
const SKIPPED_SUFFIXES = ['.min.js', '.min.css', '.map', '.snap', '.svg'];
const SKIPPED_TEXT = 'skipped paths: lockfiles, vendor/, node_modules/, dist/, *.min.js, *.min.css, *.map, *.snap, *.svg (includeGenerated=true searches them)';

/** Lockfiles, vendored, built and minified files: not searched unless includeGenerated. */
export function isGenerated(path: string): boolean {
  const lower = path.toLowerCase();
  const segments = lower.split('/');
  return LOCKFILES.has(segments[segments.length - 1]) || segments.some((s) => SKIPPED_DIRS.has(s)) || SKIPPED_SUFFIXES.some((s) => lower.endsWith(s));
}

/** `since`..`until` (inclusive, to the second) as slices of at most sliceDays, newest first. */
function dateSlices(since: Date, until: Date): Array<{ since: Date; until: Date }> {
  const span = SEARCH_HISTORY_LIMITS.sliceDays * 86_400_000;
  const toSecond = (d: Date): number => Math.floor(d.getTime() / 1000) * 1000;
  const slices: Array<{ since: Date; until: Date }> = [];
  for (let hi = toSecond(until); hi >= toSecond(since);) {
    const lo = Math.max(toSecond(since), hi - span + 1000);
    slices.push({ since: new Date(lo), until: new Date(hi) });
    hi = lo - 1000;
  }
  return slices;
}

interface Pattern { flag: '-S' | '-G'; text: string }

interface FilePair { path: string; note?: string; lines?: string[] }
interface FoundCommit extends Omit<PickaxeCommit, 'files'> { files: FilePair[] }
interface RepoResult { repo: string; head: string; commits: FoundCommit[] }

/**
 * Up to hunksPerFile hunks of a one-file patch that add or remove a matching
 * line, each at most hunkLines lines around it. The patch is redacted before it
 * is matched or cut. With no matching line found, git's first hunk.
 */
async function pickHunks(patch: string, pattern: Pattern, run: RunFn): Promise<Omit<FilePair, 'path'>> {
  const hunks: string[][] = [];
  let current: string[] | undefined;
  for (const line of redact(patch).text.replace(/\n$/, '').split('\n')) {
    // A change of type is two sections: the second one's header is no hunk line.
    if (line.startsWith('diff --git ')) current = undefined;
    else if (line.startsWith('@@')) hunks.push((current = [line]));
    else current?.push(line);
  }
  if (hunks.length === 0) return { note: '(no text diff)' };
  const changed = hunks.flatMap((lines, hunk) => lines.flatMap((line, at) => (at > 0 && /^[+-]/.test(line) ? [{ hunk, at, text: line.slice(1) }] : [])));
  const matching = pattern.flag === '-S'
    ? changed.filter((c) => c.text.includes(pattern.text))
    : (await grepMatchingLines(pattern.text, changed.map((c) => c.text), run)).map((i) => changed[i]);
  /** Hunk number to its first matching line. */
  const picked = new Map<number, number>();
  for (const m of matching) {
    if (picked.size < SEARCH_HISTORY_LIMITS.hunksPerFile && !picked.has(m.hunk)) picked.set(m.hunk, m.at);
  }
  const note = picked.size === 0 ? '(hunk chosen by git)' : undefined;
  if (note) picked.set(0, changed.find((c) => c.hunk === 0)?.at ?? 1);

  const body = SEARCH_HISTORY_LIMITS.hunkLines - 1;
  const max = SEARCH_HISTORY_LIMITS.hunkLineChars;
  const lines = [...picked].flatMap(([hunk, at]) => {
    const [head, ...rest] = hunks[hunk];
    const from = Math.max(0, Math.min(at - 1 - Math.floor(body / 2), rest.length - body));
    return [head, ...rest.slice(from, from + body)].map((l) => (l.length > max ? `${cutAt(l, max)}…` : l));
  });
  return { note, lines };
}

async function readHunks(dir: string, sha: string, path: string, pattern: Pattern, callEnds: number, signal: AbortSignal | undefined, run: RunFn): Promise<Omit<FilePair, 'path'>> {
  const late = { note: `(diff not read: call time limit ${SEARCH_HISTORY_LIMITS.callTimeoutMs / 1000} s)` };
  const left = callEnds - Date.now();
  if (left <= 0) return late;
  let r: Awaited<ReturnType<typeof runGitRead>>;
  try {
    r = await runGitRead(
      dir,
      ['-c', 'core.bigFileThreshold=4m', 'show', '--format=', '--no-renames', '--no-ext-diff', '--no-textconv', '-U2', sha, '--', `:(literal)${path}`],
      { gate: historyGates.point, timeoutMs: Math.min(SEARCH_HISTORY_LIMITS.hunkTimeoutMs, left), outCap: SEARCH_HISTORY_LIMITS.hunkOutCap, signal, run },
    );
  } catch (err) {
    // The matches are found: a busy point gate costs this diff, not the answer.
    if (err instanceof BusyError) return { note: '(diff not read: the server is busy with history queries)' };
    throw err;
  }
  signal?.throwIfAborted();
  if (r.timedOut) return left < SEARCH_HISTORY_LIMITS.hunkTimeoutMs ? late : { note: `(diff not read: it took over ${SEARCH_HISTORY_LIMITS.hunkTimeoutMs / 1000} s)` };
  if (!r.truncated && r.code !== 0) return { note: '(diff not read: git failed)' };
  return pickHunks(r.stdout, pattern, run);
}

interface DiffQuery {
  root: string;
  folders: string[];
  pattern: Pattern;
  paths?: string[];
  since: Date;
  until: Date;
  windowStart: Date;
  includeGenerated: boolean;
  maxResults: number;
  hunks: boolean;
}

interface DiffFound {
  repos: RepoResult[];
  /** Matching commit-file pairs in what was searched, and the pairs kept. */
  matched: { files: number; commits: number; repos: number; kept: number };
  /** maxResults stopped the search with history or repos left. */
  stopped: boolean;
  unsearched: string[];
  skippedOnly: number;
  empty: string[];
  missing: string[];
  badRegex?: boolean;
}

/** The repos one at a time, each in date slices, until maxResults pairs or a time limit. */
async function findDiffs(q: DiffQuery, slot: ConcurrencyGate, callEnds: number, signal: AbortSignal | undefined, run: RunFn): Promise<DiffFound> {
  const found: DiffFound = { repos: [], matched: { files: 0, commits: 0, repos: 0, kept: 0 }, stopped: false, unsearched: [], skippedOnly: 0, empty: [], missing: [] };
  const limited: RunFn = hasPrlimit() ? (cmd, args, opts) => run('prlimit', ['--as=2147483648', '--', cmd, ...args], opts) : run;
  const callLimit = `call time limit ${SEARCH_HISTORY_LIMITS.callTimeoutMs / 1000} s`;
  const late: string[] = [];
  const slices = dateSlices(q.since, q.until);
  const under = (file: string): boolean => !q.paths || q.paths.some((p) => file === p || file.startsWith(`${p}/`));
  let dropped = 0;

  for (const folder of q.folders) {
    signal?.throwIfAborted();
    const dir = await realpath(join(q.root, folder)).catch(() => null);
    const state = dir ? await historyState(dir) : null;
    if (state === 'empty') {
      found.empty.push(`${folder}: empty repository (no commits)`);
      continue;
    }
    if (!dir || state !== 'ready') {
      found.missing.push(`${folder}: history not migrated yet, so it was not searched`);
      continue;
    }
    if (found.matched.kept >= q.maxResults) {
      found.stopped = true;
      found.unsearched.push(folder);
      continue;
    }
    if (Date.now() >= callEnds) {
      late.push(folder);
      continue;
    }

    const repoEnds = Date.now() + SEARCH_HISTORY_LIMITS.repoTimeoutMs;
    const commits: FoundCommit[] = [];
    let matched = 0;
    let searched: Date | undefined;
    let partial = false;
    for (const [i, slice] of slices.entries()) {
      const limit = callEnds <= repoEnds ? callLimit : `repo time limit ${SEARCH_HISTORY_LIMITS.repoTimeoutMs / 1000} s`;
      const left = Math.min(callEnds, repoEnds) - Date.now();
      const r = left <= 0 ? null : await runGitRead(
        dir,
        ['-c', 'core.bigFileThreshold=4m', 'log', '--no-textconv', '--no-ext-diff', '--no-renames', '-z', PICKAXE_FORMAT, '--name-only', `${q.pattern.flag}${q.pattern.text}`,
          `--since=${isoSeconds(slice.since)}`, `--until=${isoSeconds(slice.until)}`, 'HEAD'],
        { gate: slot, timeoutMs: left, outCap: SEARCH_HISTORY_LIMITS.sliceOutCap, signal, run: limited },
      );
      signal?.throwIfAborted();
      if (r && !r.timedOut && !r.truncated && r.code !== 0) {
        if (q.pattern.flag === '-G' && /invalid .*regex/i.test(r.stderr)) return { ...found, badRegex: true };
        getComponentLogger('history').warn(`WARN ${TOOL}: ${folder}: ${redact(oneLine(r.stderr, 500)).text}`);
        found.missing.push(`${folder}: git could not search the history`);
        partial = true;
        break;
      }
      if (r) {
        const parsed = parsePickaxe(r.stdout, !r.timedOut && !r.truncated);
        dropped += parsed.dropped;
        for (const commit of parsed.commits) {
          const inPaths = commit.files.filter(under);
          const files = q.includeGenerated ? inPaths : inPaths.filter((f) => !isGenerated(f));
          if (files.length === 0) {
            if (inPaths.length > 0) found.skippedOnly++;
            continue;
          }
          matched += files.length;
          found.matched.commits++;
          const kept = files.slice(0, q.maxResults - found.matched.kept);
          found.matched.kept += kept.length;
          if (kept.length > 0) commits.push({ ...commit, files: kept.map((path) => ({ path })) });
        }
      }
      if (!r || r.timedOut) {
        found.missing.push(searched
          ? `${folder} searched back to ${day(searched)} only (${limit}; narrow since/until)`
          : `${folder} timed out in the newest slice (${limit}; narrow since/until)`);
        partial = true;
        break;
      }
      if (r.truncated) {
        found.missing.push(`${folder}: partial, the commits of ${day(slice.since)} to ${day(slice.until)} had more matches than one read holds (narrow since/until)`);
        partial = true;
      }
      searched = slice.since;
      if (found.matched.kept >= q.maxResults) {
        if (i < slices.length - 1) found.stopped = true;
        break;
      }
    }
    found.matched.files += matched;
    if (matched > 0) found.matched.repos++;

    if (commits.length > 0) {
      if (q.hunks) {
        for (const commit of commits) {
          for (const file of commit.files) Object.assign(file, await readHunks(dir, commit.sha, file.path, q.pattern, callEnds, signal, run));
        }
      }
      found.repos.push({ repo: folder, head: (await readHead(dir))?.commit ?? '', commits });
    } else if (matched === 0 && !partial) {
      const any = await runGitRead(dir, ['rev-list', '-n', '1', `--since=${isoSeconds(q.windowStart)}`, 'HEAD'],
        { gate: historyGates.point, timeoutMs: SEARCH_HISTORY_LIMITS.hunkTimeoutMs, outCap: 128, signal, run }).catch((err) => {
        if (err instanceof BusyError) return null;
        throw err;
      });
      found.empty.push(`${folder}: ${any && any.code === 0 && any.stdout === '' ? 'no commits in the window' : 'no matches'}`);
    }
  }
  if (late.length > 0) found.missing.push(`${late.join(', ')} not searched (${callLimit})`);
  if (dropped > 0) getComponentLogger('history').warn(`WARN ${TOOL}: ${dropped} records of git log without a commit id were dropped`);
  return found;
}

async function searchDiffs(args: Record<string, unknown>, ctx: ServerContext, signal: AbortSignal | undefined, now: number, run: RunFn): Promise<Outcome> {
  const literal = args.literal as string | undefined;
  const regex = args.regex as string | undefined;
  if (literal !== undefined && regex !== undefined) return fail('pass literal or regex, not both.');
  let pattern: Pattern;
  if (literal !== undefined) {
    const refused = validateLiteral(literal);
    if (refused) return fail(`literal is not allowed: ${refused}.`);
    pattern = { flag: '-S', text: literal };
  } else if (regex !== undefined) {
    const refused = validateGitRegex(regex);
    if (refused) return fail(`regex is not allowed: ${refused}. Simplify it.`);
    pattern = { flag: '-G', text: regex };
  } else return fail('give literal or regex for in:"diffs".');
  const repoArgs = args.repos as string[] | undefined;
  if (!repoArgs || repoArgs.length > 20) return fail('repos is required for in:"diffs" (1–20 repos).');
  const pathArgs = args.paths as string[] | undefined;
  if (pathArgs && pathArgs.length > 10) return fail('give at most 10 paths.');
  let paths: string[] | undefined;
  if (pathArgs) {
    const normalized = repoPaths(pathArgs);
    if ('error' in normalized) return fail(normalized.error);
    paths = normalized.paths;
  }
  const range = windowRange(args, now);
  if ('error' in range) return fail(range.error);

  const root = sourcesRoot(ctx);
  if (!root) return { result: noSources(TOOL) };
  const resolved = await resolveRepoFolders(root, repoArgs);
  if ('error' in resolved) return fail(resolved.error);
  const { folders } = resolved;

  const concise = args.response_format === 'concise';
  const maxResults = (args.maxResults as number | undefined) ?? 20;
  const q: DiffQuery = {
    root, folders, pattern, paths, maxResults,
    since: range.since,
    // A future `until` would only add empty slices.
    until: new Date(Math.min(range.until.getTime(), now + 86_400_000)),
    windowStart: range.start,
    includeGenerated: args.includeGenerated === true,
    hunks: !concise,
  };

  // One slot for the whole call; its git logs then pass a gate of its own, one at a time.
  const slot = new ConcurrencyGate(1, 0);
  const callEnds = Date.now() + SEARCH_HISTORY_LIMITS.callTimeoutMs;
  const expired = new AbortController();
  const timer = setTimeout(() => expired.abort(), SEARCH_HISTORY_LIMITS.callTimeoutMs);
  let entered = false;
  let found: DiffFound;
  try {
    found = await historyGates.pickaxe.run(() => {
      entered = true;
      return findDiffs(q, slot, callEnds, signal, run);
    }, signal ? AbortSignal.any([signal, expired.signal]) : expired.signal);
  } catch (err) {
    if (entered || signal?.aborted || !expired.signal.aborted) throw err;
    // The call's time ran out in the queue: nothing was searched, and the answer says so.
    found = await findDiffs(q, slot, 0, signal, run);
  } finally {
    clearTimeout(timer);
  }
  if (found.badRegex) return { ...fail('regex is not allowed: git cannot compile it. Simplify it.'), folders };

  const { matched } = found;
  const more = matched.files - matched.kept;
  const cuts = more > 0 || found.stopped
    ? truncatedLine({
      what: `${more > 0 ? `${n(more)}${found.stopped ? '+' : ''} more matching file${more === 1 && !found.stopped ? '' : 's'}` : 'further matches'}${found.unsearched.length > 0 ? ` (repos not searched: ${found.unsearched.join(', ')})` : ''}`,
      limit: `maxResults ${maxResults}`,
      how: `${maxResults < 100 ? 'raise it, up to 100, or ' : ''}narrow since/until or paths`,
    })
    : truncatedLine();
  const plural = (count: number, noun: string, plus = ''): string => `${n(count)}${plus} ${noun}${count === 1 && !plus ? '' : 's'}`;
  const plus = found.stopped ? '+' : '';
  const head = header({
    title: `# diff search · ${pattern.flag} ${JSON.stringify(pattern.text)} · ${plural(folders.length, 'repo')}`,
    summary: `Found ${plural(matched.files, 'matching file', plus)} in ${plural(matched.commits, 'commit', plus)} across ${plural(matched.repos, 'repo', plus)} for ${JSON.stringify(pattern.text)} (showing ${matched.kept})`,
    truncated: cuts,
    repos: reposLine(
      found.repos.map((r): [string, number] => [r.repo, r.commits.reduce((sum, c) => sum + c.files.length, 0)]),
      { label: 'repos (shown)', commits: new Map(found.repos.map((r) => [r.repo, r.head])) },
    ),
    missing: [...resolved.missing, ...found.missing],
  });

  const answer = newAnswer();
  /** What is printed of commits and diffs: the redactions counted are the ones shown. */
  const printed: string[] = [];
  const print = (text: string): string => { printed.push(text); return text; };
  const subject = (c: FoundCommit): string => oneLine(maskEmails(redact(c.subject).text), 200);
  const sha12 = (c: FoundCommit): string => `${c.sha.slice(0, 12)}  ${day(new Date(c.committedAt * 1000))}`;
  const body = [[
    `Window: since ${day(range.start)}`,
    ...(q.includeGenerated ? [] : [SKIPPED_TEXT]),
    ...(found.skippedOnly > 0 ? [`${n(found.skippedOnly)} matches only in skipped paths`] : []),
    ...found.empty.map((e) => oneLine(e)),
  ].join(' · ')];
  if (concise) {
    const commits = found.repos.flatMap((r) => r.commits.map((c) => ({ repo: oneLine(r.repo), c })));
    for (const { repo, c } of commits) for (const f of c.files) body.push(`${repo} ${c.sha.slice(0, 12)} ${day(new Date(c.committedAt * 1000))} ${oneLine(f.path, 300)}`);
    body.push(untrusted(answer, 'commit-subjects', print(commits.map(({ repo, c }) => `${repo}  ${c.sha.slice(0, 12)}  ${subject(c)}`).join('\n'))));
  } else {
    for (const r of found.repos) {
      body.push(`## ${oneLine(r.repo)}`);
      for (const c of r.commits) {
        body.push(untrusted(answer, 'commit-subjects', print(`${sha12(c)}  ${oneLine(maskEmails(author(c.authorName, c.authorEmail)), 120)}  ${subject(c)}`)));
        for (const f of c.files) {
          body.push(`  ${oneLine(f.path, 300)}${f.note ? ` ${f.note}` : ''}`);
          if (f.lines) body.push(fence(print(f.lines.join('\n')), 'diff').replace(/^/gm, '  '));
        }
      }
    }
  }
  if (matched.kept > 0) body.push('Next: get_diff with repo, commit and paths for the whole diff of a file.');
  if (range.note) body.push(range.note);

  const redactions = [...printed.join('\n').matchAll(REDACTED)];
  const note = redactionNote(redactions.length, redactions.map((m) => m[1]));
  const text = capAnswer(`${head}\n\n${body.filter(Boolean).join('\n')}`, ANSWER_MAX_TOK4 - (note ? Math.ceil((note.length + 1) / 4) : 0), answer, 'lower maxResults');
  return {
    result: toolText(note ? `${text}\n${note}` : text),
    results: matched.kept,
    folders,
    partial: found.missing.length > 0 || resolved.missing.length > 0 || more > 0 || found.stopped,
  };
}

export async function handleSearchHistoryTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  signal?: AbortSignal,
  now: number = Date.now(),
  run: RunFn = runNice,
): Promise<ToolResult | null> {
  if (name !== TOOL || !fileToolsEnabled() || !historyOn()) return null;
  const started = Date.now();
  const mode = String(args.in ?? 'messages');
  let out: Outcome;
  const invalid = validateArgs(INPUT, args);
  const other = mode === 'diffs' ? 'messages' : 'diffs';
  const misplaced = ONLY_IN[other].find((k) => args[k] !== undefined && args[k] !== null);
  if (invalid) out = fail(invalid);
  else if (misplaced) out = fail(`${misplaced} applies only to in:"${other}".`);
  else {
    try {
      out = mode === 'diffs' ? await searchDiffs(args, ctx, signal, now, run) : await searchMessages(args, ctx, signal, now);
    } catch (err) {
      if (err instanceof BusyError) out = fail('the server is busy with history queries. Retry in a few seconds.');
      else if (err instanceof CommitIndexUnavailable) out = fail('the commit index is not available on this server (no SQLite driver).');
      else if (signal?.aborted) out = fail('cancelled by the client.');
      else {
        getComponentLogger('history').error(`${TOOL}: ${redact((err as Error)?.stack ?? String(err)).text}`);
        out = { result: toolError(internalErrorText(TOOL, 'E_INDEX_READ')) };
      }
    }
  }
  const ms = Date.now() - started;
  if (out.result.isError) metrics.errors.inc({ kind: name });
  metrics.queriesTotal.inc({ mode: name, outcome: out.result.isError ? 'error' : 'ok' });
  metrics.queryDuration.observe(ms / 1000, { mode: name });
  const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  logHistoryCall({
    tool: name,
    mode,
    repos: out.folders ?? (Array.isArray(args.repos) ? args.repos.map(String) : []),
    query: text(args.query),
    pattern: text(args.literal) ?? text(args.regex),
    results: out.results ?? 0,
    outcome: out.result.isError ? 'error' : out.partial ? 'partial' : 'ok',
  }, ms);
  return out.result;
}
