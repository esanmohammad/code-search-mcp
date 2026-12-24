/**
 * ast_grep — structural search with ast-grep patterns over the indexed repos.
 * The text index narrows the files to those holding the pattern's literal
 * words, and ast-grep parses them in the clones (or in the checkouts of a
 * ref). Listed with the file tools (CODE_SEARCH_FILE_TOOLS=1) when a grep
 * index is configured and the ast-grep binary is installed.
 *
 * One call holds one slot of the `ast-grep` pool from the first process it
 * starts to the last, so at most CODE_SEARCH_AST_GREP_CONCURRENCY calls run
 * ast-grep at once across every worker.
 */

import cluster from 'node:cluster';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runNice, runTimed } from '../git-exec.js';
import { WorkerGrepGate, serveGrepPool } from '../grep-pool.js';
import { redact } from '../history/redact.js';
import { getComponentLogger } from '../observability/logger.js';
import { metrics } from '../observability/metrics.js';
import { REF_LIMITS, RefError, type RefLease, type RefTarget } from '../ref-cache.js';
import { repoIdentity, repoIdentityAt } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import {
  AstGrepCheckError, checkPattern, inlineRules, parseRule, patternRule, validatePatternRule, validateRule,
  type CheckContext, type PatternCheck, type RuleParts,
} from '../structural/check.js';
import { astGrepLanguageOf, resolveStructuralLanguage, type StructuralLanguage } from '../structural/languages.js';
import { literalsFromPattern, literalsFromRule } from '../structural/literals.js';
import {
  AST_GREP_UNAVAILABLE_TEXT, RENDER_LIMITS, busyText, checkErrorText, goCallNote, needsReposText, renderAstGrep, staleIndexNote,
  unknownLanguageText, versionNote, type AstGrepAnswer, type RepoMatch, type ShownRepo,
} from '../structural/render.js';
import {
  astGrepOptionsFromEnv, astGrepSandbox, batchesOf, boundedCommand, findExecutable, runAstGrep, type AstGrepOptions, type RunOutcome,
} from '../structural/run.js';
import {
  BusyError, ConcurrencyGate, GrepError, GrepTimeoutError, type CandidateFile, type CandidateResult, type GrepGate,
} from '../zoekt/index.js';
import {
  REF_DESCRIPTION, fileToolsEnabled, leaseRefTargets, noCheckout, noCheckoutText, noSources, refErrorText, resolveRepoFolders, sourcesRoot,
} from './files.js';
import { REF_RETRY_MS, grepErrorText, refZoekt, zoekt } from './grep.js';
import { formatArg, internalErrorText } from './output.js';
import { mapLimit } from './profile.js';
import { pinInRoot } from './repo-args.js';
import { PATHS_DESCRIPTION, listProp, nameList } from './search-filters.js';
import { commitDateAt, headFromFiles } from './tracked-files.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

const log = getComponentLogger('ast-grep');

export const AST_GREP_LIMITS = {
  patternChars: 2_000,
  /** Calls waiting for a slot; beyond that a call gets "busy". */
  queue: 8,
  /** A candidate over this size, or with a line over lineBytes, is minified or generated: ast-grep would print it whole in every record. */
  fileBytes: 1_000_000,
  lineBytes: 5_000,
  /** Candidate files looked at at once before the scan. */
  fileChecks: 16,
  /** Repos named at most as searched with an index behind their checkout. */
  staleNotes: 5,
  /** The pattern checks and the candidate search get at least this, so a short time limit still answers with what it has. */
  minStepMs: 1_000,
  versionTimeoutMs: 5_000,
};

const TOOL = {
  name: 'ast_grep',
  description: 'Structural code search with ast-grep patterns: matches syntax, not text, in one language over the indexed repos (default branch, or the ref given). `$A` matches one node, `$$$A` any number, `$_` one node without capture; for example `errors.New($$$A)` (Go) or `useEffect($F, [])` (TypeScript). Or pass a YAML rule (`rule:` with `pattern`, `kind`, `has`, `inside`, `all`, `any`, `not`) for code that needs surroundings. Files are first narrowed to those holding the pattern\'s literal words (3+ characters), so a pattern with no literal needs repos. Returns the total matches, files and repos, then each match\'s lines, code and captured metavariables. A pattern that does not parse is refused with the parse tree. Matching is exact syntax: `a.b` does not match `\\a.b` or `this.a.b`.',
  inputSchema: {
    type: 'object' as const,
    properties: {
      pattern: { type: 'string', minLength: 1, description: 'ast-grep pattern: code of the language with metavariables, at most 2,000 characters. Pass pattern or rule, not both.' },
      rule: { type: 'string', minLength: 1, description: 'ast-grep rule as YAML, at most 16 KiB: "rule" (required), and optionally "constraints", "utils", "transform". Pass pattern or rule, not both.' },
      language: { type: 'string', minLength: 1, description: 'Language of the pattern, case-insensitive: go, typescript (.ts and .tsx), tsx, javascript, php, python, java, kotlin, csharp, rust, ruby, scala, swift, c, cpp, bash and others' },
      repos: listProp('one name or a comma-separated list (commas separate names in an array entry too)', 'Only these repos: name, org/name or github.com/org/name; a name held by two orgs searches both. Needed, with at most 20, when the pattern has no literal word'),
      paths: listProp('one glob', PATHS_DESCRIPTION),
      ref: { type: 'string', minLength: 1, description: `${REF_DESCRIPTION} Needs repos, at most ${REF_LIMITS.maxRepos}.` },
      maxResults: { type: 'integer', minimum: 1, maximum: 500, description: 'Matches shown at most (default 50); the totals cover every match up to the match cap' },
      maxTokens: { type: 'integer', minimum: 1000, maximum: 50000, description: 'Size of the whole answer at most, in tokens of 4 characters (default 10,000); the answer is cut there and marked truncated' },
      response_format: formatArg,
    },
    required: ['language'],
  },
};

const SCHEMA = TOOL.inputSchema as InputSchema;

/** The ast-grep binary as an absolute path (it runs from an empty directory), or null: CODE_SEARCH_AST_GREP_BIN, else `ast-grep` on PATH. */
export function findAstGrep(name = astGrepOptionsFromEnv().bin): string | null {
  return findExecutable(name);
}

export function registerAstGrepTools() {
  return fileToolsEnabled() && process.env.CODE_SEARCH_ZOEKT_INDEX_DIR && findAstGrep() ? [TOOL] : [];
}

// ---------------------------------------------------------------------------
// The pool
// ---------------------------------------------------------------------------

/** Cluster primary: hold the workers' `ast-grep` slots. */
export const serveAstGrepPool = (): ConcurrencyGate => serveGrepPool('ast-grep', astGrepOptionsFromEnv().concurrency, AST_GREP_LIMITS.queue);

let ownGate: ConcurrencyGate | null = null;
let workerGate: WorkerGrepGate | null = null;

function astGrepGate(concurrency: number): GrepGate {
  if (cluster.isWorker) return (workerGate ??= new WorkerGrepGate('ast-grep'));
  if (ownGate?.limit !== concurrency) ownGate = new ConcurrencyGate(concurrency, AST_GREP_LIMITS.queue);
  return ownGate;
}

// ---------------------------------------------------------------------------
// The binary's version, asked once
// ---------------------------------------------------------------------------

const versions = new Map<string, string>();

async function versionOf(bin: string): Promise<string | null> {
  const known = versions.get(bin);
  if (known !== undefined) return known;
  const box = astGrepSandbox();
  const [cmd, ...args] = boundedCommand(bin, ['--version'], Date.now() + AST_GREP_LIMITS.versionTimeoutMs);
  const r = await runTimed(runNice, cmd, args, box.env, AST_GREP_LIMITS.versionTimeoutMs, box.cwd);
  if (r.code !== 0 || r.timedOut) return null;
  const version = r.stdout.trim().replace(/^ast-grep\s+/, '');
  versions.set(bin, version);
  return version;
}

// ---------------------------------------------------------------------------
// One search: checks, candidates, files on disk, scan
// ---------------------------------------------------------------------------

interface Search {
  language: StructuralLanguage;
  pattern?: string;
  /** The parsed rule of a `rule` search. */
  rule?: RuleParts;
  /** Clone folders to search; undefined: every repo. */
  folders?: string[];
  paths?: string[];
  root: string;
  /** Set when the folders are searched as checkouts at a ref. */
  refs?: { targets: Map<string, RefTarget>; folderOf: Map<string, string>; zoektOf: Map<string, string> };
}

/** A candidate's folder on disk: the one version of the clone this call reads. */
interface Checkout { dir: string; commit: string }

type NotScanned = 'removed' | 'notRegular' | 'otherExtension' | 'tooLarge' | 'unreadable';

interface Scanned {
  version: string;
  rootKind?: string;
  goCall: boolean;
  literals: string[];
  found: CandidateResult;
  /** Candidate repo folder -> its checkout; null: gone, or outside the clone root. */
  checkouts: Map<string, Checkout | null>;
  files: CandidateFile[];
  run: RunOutcome;
  /** Path as passed to ast-grep -> the candidate's place. */
  indexOf: Map<string, number>;
  notScanned: Record<NotScanned, number>;
}

/** True when a line of the file is over lineBytes; read in pieces, up to the first such line. */
async function hasLongLine(path: string): Promise<boolean> {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let line = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) return false;
      const chunk = buffer.subarray(0, bytesRead);
      let from = 0;
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, from)) {
        if (line + nl - from > AST_GREP_LIMITS.lineBytes) return true;
        line = 0;
        from = nl + 1;
      }
      line += bytesRead - from;
      if (line > AST_GREP_LIMITS.lineBytes) return true;
    }
  } finally {
    await file.close();
  }
}

/** The path ast-grep is given for a candidate, or why it is not scanned. Only a regular file inside the checkout is read. */
async function fileToScan(language: StructuralLanguage, checkout: Checkout, path: string): Promise<{ abs: string } | NotScanned> {
  if (astGrepLanguageOf(language, path) === null) return 'otherExtension';
  try {
    const at = join(checkout.dir, path);
    const stats = await lstat(at);
    if (!stats.isFile()) return 'notRegular';
    // A directory on the way may be a link that leads out.
    const abs = await realpath(at);
    if (!abs.startsWith(checkout.dir + sep)) return 'notRegular';
    if (stats.size > AST_GREP_LIMITS.fileBytes || await hasLongLine(abs)) return 'tooLarge';
    return { abs };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'removed';
    log.warn(redact(`cannot read a candidate: ${(e as Error).message}`).text);
    return 'unreadable';
  }
}

async function checkoutsOf(s: Search, folders: Iterable<string>): Promise<Map<string, Checkout | null>> {
  const entries = await mapLimit([...folders], AST_GREP_LIMITS.fileChecks, async (folder): Promise<[string, Checkout | null]> => {
    const ref = s.refs?.targets.get(folder);
    if (ref?.kind === 'tree') return [folder, { dir: await realpath(ref.dir), commit: ref.commit }];
    const pin = await pinInRoot(s.root, { name: folder, path: join(s.root, folder) });
    return [folder, 'refused' in pin ? null : { dir: pin.real, commit: await headFromFiles(pin.real) ?? '' }];
  });
  return new Map(entries);
}

/**
 * The candidate files from the text index (the ref engine's at a ref), with
 * their repos named by clone folder. Picked by the extensions ast-grep parses,
 * not by the index's language names, which are guessed from content.
 */
async function candidatesOf(s: Search, literals: string[], maxFiles: number, timeoutMs: number, signal?: AbortSignal): Promise<CandidateResult> {
  const engine = s.refs ? refZoekt() : zoekt();
  const repos = s.refs ? s.folders!.map((f) => s.refs!.zoektOf.get(f) ?? f) : s.folders;
  const extensions = s.language.groups.flatMap((g) => g.extensions);
  const query = { literals, extensions, ...(repos ? { repos } : {}), ...(s.paths ? { paths: s.paths } : {}) };
  const search = () => engine.candidates(query, { signal, timeoutMs: Math.min(engine.timeoutMs, timeoutMs), maxFiles });
  let found: CandidateResult;
  try {
    found = await search();
  } catch (e) {
    // The ref engine re-reads its repo list at most once a second: a shard indexed a moment ago may need one more try.
    if (!s.refs || !(e instanceof GrepError) || e.code !== 'repo_not_indexed') throw e;
    await sleep(REF_RETRY_MS, undefined, { signal });
    found = await search();
  }
  if (found.shardsSkipped > 0) throw new GrepTimeoutError(Math.min(engine.timeoutMs, timeoutMs), null);
  const folderOf = s.refs?.folderOf;
  return folderOf ? { ...found, files: found.files.map((f) => ({ ...f, repo: folderOf.get(f.repo) ?? f.repo })) } : found;
}

/**
 * A matched file is checked again once ast-grep has read it: a clone refresh
 * during the scan may have put a symlink (or a link on the way) where a
 * regular file was checked, and ast-grep follows it. Its matches are dropped.
 */
async function dropSwapped(run: RunOutcome, notScanned: Record<NotScanned, number>): Promise<void> {
  const matched = [...new Set(run.matches.map((m) => m.file))];
  // Each path was its file's real path inside the checkout (fileToScan): it still is when nothing on the way became a link.
  const gone = await mapLimit(matched, AST_GREP_LIMITS.fileChecks, async (abs): Promise<NotScanned | null> => {
    try {
      if (!(await lstat(abs)).isFile()) return 'notRegular';
      return (await realpath(abs)) === abs ? null : 'notRegular';
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'removed' : 'notRegular';
    }
  });
  const dropped = new Set(matched.filter((_, i) => gone[i] !== null));
  if (dropped.size === 0) return;
  gone.forEach((why) => { if (why) notScanned[why]++; });
  run.matches = run.matches.filter((m) => !dropped.has(m.file));
  run.scanned -= dropped.size;
}

/** Everything that runs inside the pool slot. A string is the answer's error. */
async function scan(s: Search, bin: string, opts: AstGrepOptions, deadline: number, signal?: AbortSignal): Promise<Scanned | string> {
  const left = (): number => Math.max(AST_GREP_LIMITS.minStepMs, deadline - Date.now());
  const check = (): CheckContext => ({ bin, deadline: Date.now() + left(), signal });
  const version = await versionOf(bin);
  if (version === null) return AST_GREP_UNAVAILABLE_TEXT;

  let parts: RuleParts;
  let checked: PatternCheck | undefined;
  if (s.pattern !== undefined) {
    for (const { lang } of s.language.groups) {
      const one = await checkPattern(lang, s.pattern, check());
      checked ??= one;
    }
    parts = patternRule(s.pattern, checked!.goCall);
    await validatePatternRule(s.language, parts, check());
  } else {
    parts = s.rule!;
    await validateRule(s.language, parts, check());
  }

  const literals = s.pattern !== undefined ? literalsFromPattern(s.pattern, s.language) : literalsFromRule(parts.rule, s.language);
  if (literals.length === 0 && (!s.folders || s.folders.length > RENDER_LIMITS.reposWithoutLiteral)) {
    return needsReposText(s.pattern !== undefined ? 'pattern' : 'rule');
  }

  const found = await candidatesOf(s, literals, opts.maxFiles, left(), signal);
  const checkouts = await checkoutsOf(s, new Set(found.files.map((f) => f.repo)));

  const notScanned: Record<NotScanned, number> = { removed: 0, notRegular: 0, otherExtension: 0, tooLarge: 0, unreadable: 0 };
  let outOfTime = false;
  const paths = await mapLimit(found.files, AST_GREP_LIMITS.fileChecks, async (f): Promise<string | null> => {
    if (signal?.aborted || Date.now() >= deadline) {
      outOfTime = true;
      return null;
    }
    const checkout = checkouts.get(f.repo);
    const file = checkout ? await fileToScan(s.language, checkout, f.path) : 'removed';
    if (typeof file === 'string') {
      notScanned[file]++;
      return null;
    }
    return file.abs;
  });
  const indexOf = new Map<string, number>();
  paths.forEach((p, i) => { if (p !== null) indexOf.set(p, i); });

  const run = await runAstGrep(batchesOf([...indexOf.keys()]), {
    bin, rules: inlineRules(s.language, parts), threads: opts.threads, deadline, maxMatches: opts.maxMatches, signal,
  });
  if (signal?.aborted) return 'ast_grep: cancelled by the client.';
  if (outOfTime) run.stopped ??= 'timeout';
  await dropSwapped(run, notScanned);
  // Counted with the files ast-grep itself could not read.
  if (notScanned.unreadable > 0) {
    run.failed += notScanned.unreadable;
    run.failure ??= 'a candidate file cannot be read';
  }

  const goCall = checked?.goCall ?? false;
  return {
    version, goCall, rootKind: goCall ? 'call_expression' : checked?.rootKind, literals, found, checkouts, files: found.files, run, indexOf, notScanned,
  };
}

/** The matched repos as the answer shows them: identity for links, and the commit the files were read at. */
async function shownRepos(s: Search, matches: readonly RepoMatch[], checkouts: Scanned['checkouts']): Promise<Map<string, ShownRepo>> {
  const names = [...new Set(matches.map((m) => m.repo))];
  const entries = await mapLimit(names, AST_GREP_LIMITS.fileChecks, async (repo): Promise<[string, ShownRepo]> => {
    const { dir, commit } = checkouts.get(repo)!;
    const identity = s.refs ? await repoIdentity(s.root, repo) : await repoIdentityAt(dir, repo);
    // The commit date is only printed when one repo matched.
    const date = names.length === 1 && commit ? await commitDateAt(dir, commit) : null;
    return [repo, { identity, commit, ...(date ? { date } : {}) }];
  });
  return new Map(entries);
}

/** Repos whose candidates come from an index at another commit than the one read. */
function staleNotes(files: readonly CandidateFile[], checkouts: Scanned['checkouts']): string[] {
  const stale = new Map<string, string>();
  for (const f of files) {
    const read = checkouts.get(f.repo)?.commit;
    if (read && f.commit && f.commit.toLowerCase() !== read && !stale.has(f.repo)) stale.set(f.repo, staleIndexNote(f.repo, f.commit, read));
  }
  const notes = [...stale.values()];
  const more = notes.length - AST_GREP_LIMITS.staleNotes;
  return more > 0 ? [...notes.slice(0, AST_GREP_LIMITS.staleNotes), `${more} more repos have an index behind their checkout.`] : notes;
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

async function astGrepSearch(args: Record<string, unknown>, ctx: ServerContext, signal?: AbortSignal): Promise<ToolResult> {
  if (!process.env.CODE_SEARCH_ZOEKT_INDEX_DIR) {
    return toolError('ast_grep: not available on this server: no grep index is configured (CODE_SEARCH_ZOEKT_INDEX_DIR is not set). Use search_exact for keyword search.');
  }
  const opts = astGrepOptionsFromEnv();
  const bin = findAstGrep(opts.bin);
  if (!bin) return toolError(AST_GREP_UNAVAILABLE_TEXT);

  const language = resolveStructuralLanguage(args.language as string);
  if (!language) return toolError(unknownLanguageText(args.language as string));
  const pattern = (args.pattern ?? undefined) as string | undefined;
  const yaml = (args.rule ?? undefined) as string | undefined;
  if ((pattern === undefined) === (yaml === undefined)) return toolError('ast_grep: pass pattern or rule, exactly one of them.');
  if (pattern !== undefined && pattern.length > AST_GREP_LIMITS.patternChars) {
    return toolError('ast_grep: the pattern is over 2,000 characters. Search a smaller part of the code.');
  }
  const ref = (args.ref ?? undefined) as string | undefined;
  if (ref !== undefined && (args.repos === undefined || args.repos === null)) {
    return toolError('ast_grep: "ref" needs "repos": a branch, tag or commit is looked up per repo.');
  }
  const root = sourcesRoot(ctx);
  if (!root) return noSources('ast_grep');

  let folders: string[] | undefined;
  let missing: string[] = [];
  /** Named clones with commits but no files checked out. */
  let empty: string[] = [];
  if (args.repos !== undefined && args.repos !== null) {
    const names = nameList(args.repos);
    if (names.length === 0) return toolError('ast_grep: "repos" must name at least one repo.');
    const resolved = await resolveRepoFolders(root, names);
    if ('error' in resolved) return toolError(`ast_grep: ${resolved.error}`);
    ({ folders, missing } = resolved);
    if (ref !== undefined && folders.length > REF_LIMITS.maxRepos) {
      return toolError(`ast_grep: "ref" can be given with at most ${REF_LIMITS.maxRepos} repos (${folders.length} named).`);
    }
    const checked = await Promise.all(folders.map((f) => noCheckout(root, f)));
    empty = folders.filter((_, i) => checked[i]).sort();
  }

  let leases: RefLease[] = [];
  let entered = false;
  try {
    const rule = yaml !== undefined ? parseRule(yaml, language) : undefined;
    const paths = args.paths === undefined || args.paths === null ? undefined : Array.isArray(args.paths) ? (args.paths as string[]) : [args.paths as string];
    const search: Search = { language, pattern, rule, folders, paths, root };
    const notes: string[] = [];
    // With a ref: a lease per folder first (a slow fetch holds no slot).
    if (ref !== undefined && folders) {
      const at = await leaseRefTargets(root, folders, ref, signal);
      leases = at.leases;
      if (at.targets.length === 0) return toolError(`ast_grep: ${at.notes.join(' ')}`);
      notes.push(...at.notes);
      search.folders = at.targets.map((t) => t.folder);
      if (at.onRefs) {
        search.refs = { targets: new Map(at.targets.map((t) => [t.folder, t.target])), folderOf: at.folderOf, zoektOf: at.zoektOf };
      }
    }
    // Clones with no files checked out are searched at a ref (a checkout of it) only.
    if (search.refs) empty = [];
    else empty = empty.filter((f) => search.folders?.includes(f));
    notes.push(...empty.map((f) => noCheckoutText(f, 'searched')));

    // The time limit covers the call from here, the wait for a slot included.
    const deadline = Date.now() + opts.timeoutMs;
    const waited = AbortSignal.timeout(Math.max(AST_GREP_LIMITS.minStepMs, opts.timeoutMs));
    const scanned = await astGrepGate(opts.concurrency).run(async () => {
      entered = true;
      return scan(search, bin, opts, deadline, signal);
    }, signal ? AbortSignal.any([signal, waited]) : waited);
    if (typeof scanned === 'string') return toolError(scanned);

    const matches: RepoMatch[] = scanned.run.matches.map((m) => {
      const index = scanned.indexOf.get(m.file)!;
      const { repo, path } = scanned.files[index];
      return { ...m, repo, path, index };
    });
    if (search.folders && empty.length === search.folders.length && matches.length === 0) {
      return toolError(`ast_grep: ${[...missing, ...notes].join(' ')}`);
    }
    if (scanned.goCall) notes.unshift(goCallNote(pattern!));
    if (!/^0\.51\./.test(scanned.version)) notes.push(versionNote(scanned.version));
    if (!search.refs) notes.push(...staleNotes(scanned.files, scanned.checkouts));

    const { found, run } = scanned;
    const answer: AstGrepAnswer = {
      language,
      pattern,
      rootKind: scanned.rootKind,
      matches,
      repos: await shownRepos(search, matches, scanned.checkouts),
      maxResults: (args.maxResults as number | undefined) ?? 50,
      maxTokens: (args.maxTokens as number | undefined) ?? 10_000,
      concise: args.response_format === 'concise',
      literals: scanned.literals,
      candidates: found.totalFiles,
      candidateCap: found.totalFiles > found.files.length ? found.files.length : undefined,
      scanned: run.scanned,
      stopped: run.stopped,
      maxMatches: opts.maxMatches,
      timeoutMs: opts.timeoutMs,
      notScanned: { ...scanned.notScanned, failed: run.failed, failure: run.failure },
      tooLargeMatches: run.tooLarge,
      unreadableRecords: run.unreadableRecords,
      missing,
      notes,
    };
    return toolText(renderAstGrep(answer));
  } catch (e) {
    if (e instanceof AstGrepCheckError) {
      if (e.code === 'failed' || e.code === 'missing') log.error(redact(`${e.code}: ${e.detail}`).text);
      return toolError(checkErrorText(e));
    }
    // Before the slot was taken, "busy" and "aborted" are the pool's own.
    if (!entered && e instanceof BusyError) return toolError(busyText(e.limit, e.queue));
    if (!entered && e instanceof GrepError && e.code === 'aborted' && !signal?.aborted) {
      return toolError(`ast_grep: timed out after ${opts.timeoutMs / 1000} s waiting for other structural searches. Retry shortly.`);
    }
    if (e instanceof RefError) return toolError(refErrorText('ast_grep', e));
    if (e instanceof GrepError) return toolError(grepErrorText(e, 'ast_grep'));
    throw e;
  } finally {
    for (const l of leases) l.release();
  }
}

export async function handleAstGrepTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  if (name !== TOOL.name || !fileToolsEnabled()) return null;
  const invalid = validateArgs(SCHEMA, args);
  if (invalid) return toolError(`${name}: ${invalid}`);

  const started = Date.now();
  let result: ToolResult;
  try {
    result = await astGrepSearch(args, ctx, signal);
  } catch (err) {
    log.error(redact(err instanceof Error ? err.stack ?? err.message : String(err)).text);
    result = toolError(internalErrorText(name, 'E_INTERNAL'));
  }
  if (result.isError) metrics.errors.inc({ kind: name });
  metrics.queriesTotal.inc({ mode: name, outcome: result.isError ? 'error' : 'ok' });
  metrics.queryDuration.observe((Date.now() - started) / 1000, { mode: name });
  return result;
}
