/**
 * pull_request_impact: what a pull request (or base...head) changes in the code
 * graph, and what depends on it. Both versions of each changed source file are
 * read from GitHub at the merge base and at head and parsed here; dependents
 * come from the stored default-branch graph. No clone of the head is needed.
 */

import { extname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import {
  SYMMETRIC_EDGE_TYPES,
  getBlobStore,
  getGraphStore,
  langFromExt,
  parseFile,
  supportedLanguages,
  type GraphEdge,
  type GraphStore,
} from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import { GitHubError, validRef, type BlobRead, type BlobRef, type CompareSummary } from '../github/client.js';
import { githubClient } from '../github/shared.js';
import { redact } from '../history/redact.js';
import { repoIdentity, type RepoIdentity } from '../repo-identity.js';
import type { ServerContext } from '../server.js';
import { BusyError } from '../zoekt/errors.js';
import { ConcurrencyGate } from '../zoekt/gate.js';
import { classifyFileChange, isNewFile, type ChangeKind, type FileClassification } from './change-classify.js';
import { internalError } from './commits.js';
import { fileToolsEnabled, n, noSources, repoProp, resolveRepo, sourcesRoot } from './files.js';
import { TraversalBudget, atLeast, dependentHops, edgeLine, endpointsIn, repoOf, type Hop } from './graph-impact-core.js';
import { graphCommits, nodeLinks, type LinkLines } from './graph-links.js';
import { ANSWER_MAX_TOK4, capAnswer, commitLine, formatArg, header, inlineCode, oneLine, reposLine } from './output.js';
import { authorOf, liveVisibility, pullRequestErrorText } from './pull-requests.js';
import { quarantinedOrNull } from './quarantine.js';
import { commitDateAt } from './tracked-files.js';
import { lockdownApplies, newAnswer, repoVisibility, untrusted, withheld, type Answer } from './untrusted.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

const TOOL = 'pull_request_impact';

/** Mutable only so tests can reach them with small inputs. */
export const PR_IMPACT_LIMITS = {
  /** Wall-clock limit of one call, in ms. */
  timeoutMs: 25_000,
  /** Files of a pull request considered. */
  maxFiles: 1_000,
  /** Source files parsed, and the total time parsing them may take. */
  maxParsedFiles: 100,
  parseBudgetMs: 3_000,
  symbolsListed: 40,
  endpointsListed: 20,
  notAnalysedListed: 20,
};

/** A call can hold about 3 s of CPU in parsing: 2 at once, 8 waiting, per process. */
const GATE = new ConcurrencyGate(2, 8);

const TOOLS = [
  {
    name: TOOL,
    description: 'What a pull request (or a base...head comparison) changes in the code graph, and what depends on it. Parses the changed source files at the merge base and at head (live from GitHub). Lists the symbols added, removed, modified, and with a changed signature; the cross-repo endpoints (routes, topics, tables …) declared in the changed files; and their dependents, inside the repo and across repos, from the indexed default-branch graph, up to depth hops. Says how far the graph\'s commit is from the merge base. Lock and generated files are skipped; files in languages without symbol extraction count at file level. id = <repo>::<path>::<symbol>. Find PR numbers with get_commit_pull_requests.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoProp,
        number: { type: 'integer', minimum: 1, description: 'Pull request number; give this, or base and head' },
        base: { type: 'string', minLength: 1, description: 'Base ref: branch, tag or SHA (at least 7 hex characters); needs head' },
        head: { type: 'string', minLength: 1, description: 'Head ref: branch, tag or SHA; needs base' },
        depth: { type: 'integer', minimum: 1, maximum: 3, description: 'Dependent hops (default 2)' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Dependent edges listed per hop (default 30)' },
        response_format: formatArg,
      },
      required: ['repo'],
    },
  },
];

let warned = false;

/** CODE_SEARCH_PR_IMPACT: `0` hides the tool; unset or `1` serves it. */
function prImpactOn(): boolean {
  const value = process.env.CODE_SEARCH_PR_IMPACT || '1';
  if (value !== '0' && value !== '1' && !warned) {
    warned = true;
    console.error(`[${TOOL}] CODE_SEARCH_PR_IMPACT="${oneLine(value, 40)}" is not "0" or "1": using "1"`);
  }
  return value !== '0';
}

export function registerPrImpactTools() {
  return fileToolsEnabled() && prImpactOn() ? TOOLS : [];
}

const SCHEMA = TOOLS[0].inputSchema as InputSchema;

/** An answer that is an error: its text follows the tool's name. */
class Refused extends Error {}

// ----------------------------------------------------------------- source --

/** A changed file as GitHub lists it. */
interface Changed { path: string; previousPath?: string; status: string }

interface Source {
  files: Changed[];
  mergeBase: string;
  head: string;
  baseBranch: string;
  defaultBranch: string;
  /** Changed files GitHub did not list, as `truncated:` reasons. */
  unlisted: string[];
  pr?: any;
  visibility?: unknown;
}

const PR_QUERY = 'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { visibility isPrivate defaultBranchRef { name } pullRequest(number: $number) { number title url state isDraft merged mergedAt mergeCommit { oid } author { login } authorAssociation baseRefName baseRefOid headRefName headRefOid isCrossRepository headRepository { nameWithOwner } changedFiles } } }';

const SHA40 = /^[0-9a-f]{40}$/;
const sha12 = (sha: string): string => sha.slice(0, 12);

const changedOf = (f: { filename: string; status: string; previousFilename?: string }): Changed => (
  { path: f.filename, status: f.status, ...(f.previousFilename !== undefined ? { previousPath: f.previousFilename } : {}) });

/** A failed compare or file listing in words; other failures stay as they are. */
function cannotCompare(err: unknown, id: RepoIdentity, base: string, head: string): unknown {
  if (!(err instanceof GitHubError) || !['not_found', 'unknown_ref', 'http'].includes(err.code)) return err;
  return new Refused(`GitHub cannot compare ${sha12(base)}...${sha12(head)} in ${id.org}/${id.repo} (${err.status ?? err.code}). Check that both refs still exist.`);
}

async function pullSource(id: RepoIdentity, number: number, signal: AbortSignal): Promise<Source> {
  const client = githubClient();
  const { data } = await client.queryRepo(id.org, id.repo, PR_QUERY, { owner: id.org, name: id.repo, number }, signal);
  const pr = data.repository?.pullRequest;
  if (!pr) throw new Refused(`${id.org}/${id.repo} has no pull request #${number}; the number does not exist or is an issue. get_commit_pull_requests finds PR numbers.`);
  const base = String(pr.baseRefOid ?? '');
  const head = String(pr.headRefOid ?? '');
  if (!SHA40.test(base) || !SHA40.test(head)) throw new Refused(`GitHub gives no commits for ${id.org}/${id.repo}#${number}. Retry.`);
  let listed: Awaited<ReturnType<typeof client.pullFiles>>;
  let summary: CompareSummary;
  try {
    [listed, summary] = await Promise.all([
      client.pullFiles(id.org, id.repo, number, PR_IMPACT_LIMITS.maxFiles, signal),
      client.compareSummary(id.org, id.repo, base, head, signal),
    ]);
  } catch (err) {
    throw cannotCompare(err, id, base, head);
  }
  const more = Number(pr.changedFiles ?? 0) - listed.length;
  return {
    files: listed.map(changedOf),
    mergeBase: summary.mergeBase,
    head,
    baseBranch: String(pr.baseRefName ?? '?'),
    defaultBranch: String(data.repository.defaultBranchRef?.name ?? id.defaultBranch ?? 'the default branch'),
    unlisted: more > 0 ? [`${n(more)} changed files not considered (pulls/files limit ${n(PR_IMPACT_LIMITS.maxFiles)})`] : [],
    pr,
    visibility: data.repository.visibility,
  };
}

async function branchSource(id: RepoIdentity, base: string, head: string, signal: AbortSignal): Promise<Source> {
  const client = githubClient();
  const resolve = async (ref: string): Promise<string> => {
    const unknown = new Refused(`${id.org}/${id.repo} has no ref ${oneLine(ref, 255)}. Check the branch, tag or SHA.`);
    if (!validRef(ref)) throw unknown;
    try {
      return await client.resolveRef(id.org, id.repo, ref, signal);
    } catch (err) {
      throw err instanceof GitHubError && err.code === 'unknown_ref' ? unknown : err;
    }
  };
  const [from, to] = await Promise.all([resolve(base), resolve(head)]);
  let compared: Awaited<ReturnType<typeof client.compare>>;
  try {
    compared = await client.compare(id.org, id.repo, from, to, signal);
  } catch (err) {
    throw cannotCompare(err, id, from, to);
  }
  return {
    files: compared.files.map(changedOf),
    mergeBase: compared.mergeBase,
    head: to,
    baseBranch: base,
    defaultBranch: id.defaultBranch ?? 'the default branch',
    unlisted: compared.moreFiles ? ['changed files past the first 300 not considered (GitHub compare lists at most 300 files; use number for a PR)'] : [],
  };
}

// ------------------------------------------------------------------ files --

const GENERATED = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|go\.sum|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock)$|\.min\.(js|css)$|\.(map|snap)$|\.pb\.go$|_pb2\.py$|\.generated\.[^/]*$|(^|\/)(dist|build|vendor|node_modules|generated|__generated__)\//;

/** Why a source file counts at file level. */
type Unparsed = 'limit' | 'budget' | 'large' | 'binary' | 'cap' | 'failed' | 'parse';

interface FileResult extends Changed {
  kind: 'generated' | 'other' | 'code';
  change?: FileClassification;
  unparsed?: Unparsed;
}

/** The path a file had at the merge base: the graph's. */
const basePath = (f: Changed): string => (isNewFile(f.status) ? f.path : f.previousPath ?? f.path);

const isCode = (path: string): boolean => supportedLanguages().includes(langFromExt(extname(path).toLowerCase()));

/** Parse order: deleted, renamed, modified, then added. */
const rankOf = (status: string): number => (status === 'removed' ? 0 : status === 'renamed' ? 1 : isNewFile(status) ? 3 : 2);

interface Analysis {
  files: FileResult[];
  /** The status of each failed blob read, by GitHub code. */
  readErrors: string[];
}

/** Reads and parses the changed source files, within the limits. */
async function analyse(id: RepoIdentity, source: Source, signal: AbortSignal): Promise<Analysis> {
  const files: FileResult[] = source.files.map((f) => ({ ...f, kind: GENERATED.test(f.path) ? 'generated' : isCode(f.path) ? 'code' : 'other' }));
  const code = files.filter((f) => f.kind === 'code').sort((a, b) => rankOf(a.status) - rankOf(b.status));
  for (const f of code.slice(PR_IMPACT_LIMITS.maxParsedFiles)) f.unparsed = 'limit';
  const selected = code.slice(0, PR_IMPACT_LIMITS.maxParsedFiles);

  const items: BlobRef[] = [];
  const sides = selected.map((f) => ({
    base: isNewFile(f.status) ? undefined : items.push({ sha: source.mergeBase, path: basePath(f) }) - 1,
    head: f.status === 'removed' ? undefined : items.push({ sha: source.head, path: f.path }) - 1,
  }));
  const reads = items.length > 0 ? await githubClient().blobsAt(id.org, id.repo, items, signal) : [];

  const readErrors: string[] = [];
  let spent = 0;
  for (const [i, f] of selected.entries()) {
    const got = [sides[i].base, sides[i].head].map((k) => (k === undefined ? undefined : reads[k]));
    const lost = got.find((r): r is Exclude<BlobRead, { text: string }> => r !== undefined && !('text' in r));
    if (lost) {
      if ('error' in lost || lost.skipped === 'absent') {
        f.unparsed = 'failed';
        readErrors.push('error' in lost ? String(lost.error.status ?? lost.error.code) : 'file not found');
      } else f.unparsed = lost.skipped;
      continue;
    }
    if (spent >= PR_IMPACT_LIMITS.parseBudgetMs) { f.unparsed = 'budget'; continue; }
    await setImmediate();
    const started = performance.now();
    const [baseText, headText] = got.map((r) => (r && 'text' in r ? r.text : undefined));
    const parse = async (path: string, text: string | undefined) => {
      if (text === undefined) return undefined;
      const ext = extname(path).toLowerCase();
      // A parser that throws costs its file only.
      return (await parseFile(path, text, ext === '.tsx' ? 'tsx' : langFromExt(ext)).catch(() => null))?.entities;
    };
    const baseEntities = await parse(basePath(f), baseText);
    const headEntities = await parse(f.path, headText);
    if ((baseText !== undefined && !baseEntities) || (headText !== undefined && !headEntities)) f.unparsed = 'parse';
    else f.change = classifyFileChange({ ...f, baseText, headText, baseEntities, headEntities });
    spent += performance.now() - started;
  }
  return { files, readErrors };
}

// ---------------------------------------------------------------- symbols --

interface SymbolRow {
  kind: ChangeKind | 'module';
  /** The graph key; for an added symbol `path::key`, which the graph does not have. */
  key: string;
  before?: string;
  after?: string;
  /** Where a moved symbol is now. */
  now?: string;
}

const ORDER: Record<SymbolRow['kind'], number> = { removed: 0, signature: 1, modified: 2, moved: 2, module: 3, added: 4 };

function symbolsOf(folder: string, files: FileResult[]): SymbolRow[] {
  const out: SymbolRow[] = [];
  for (const f of files) {
    if (!f.change) continue;
    for (const s of f.change.symbols) {
      out.push({
        ...s,
        key: s.kind === 'added' ? `${f.path}::${s.key}` : `${folder}::${basePath(f)}::${s.key}`,
        ...(s.kind === 'moved' ? { now: f.path } : {}),
      });
    }
    if (f.change.moduleLevel) out.push({ kind: 'module', key: `${folder}::${basePath(f)}` });
  }
  return out.sort((a, b) => ORDER[a.kind] - ORDER[b.kind] || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

// ------------------------------------------------------------------ graph --

interface Graph {
  store: GraphStore;
  /** Which symbol keys the graph has. */
  has: Set<string>;
  endpoints: string[];
  fileLevel: Set<string>;
  hops: Hop[];
  repos: Set<string>;
  budget: TraversalBudget;
  /** Keys a removed or signature symbol is depended on by. */
  removed: Set<string>;
  signature: Set<string>;
}

/** The changed keys and endpoints the stored graph has, and their dependents; null without a graph of the repo. */
async function graphImpact(ctx: ServerContext, folder: string, files: FileResult[], symbols: SymbolRow[], depth: number): Promise<Graph | null> {
  const store = await getGraphStore(ctx.projectName, resolvedKnowledgeConfig()).catch(() => null);
  if (!store || store.searchNodes({ repo: folder }, 0).total === 0) return null;
  const inGraph = (keys: string[]): string[] => {
    const types = store.nodeTypes(keys);
    return keys.filter((k) => types.has(k));
  };
  const changed = symbols.filter((s) => s.kind !== 'added');
  const has = new Set(inGraph(changed.map((s) => s.key)));
  const touched = files.filter((f) => f.kind !== 'generated');
  const moduleKey = (f: FileResult): string => `${folder}::${basePath(f)}`;
  const endpoints = endpointsIn(store, store.nodesInFiles(folder, [...new Set(touched.map(basePath))]));
  // Files without symbols to compare count as a whole.
  const whole = inGraph(touched.filter((f) => !f.change || f.change.fileLevel).map(moduleKey));
  // Importers of a removed or renamed file depend on its old path.
  const gone = inGraph(touched.filter((f) => f.status === 'removed' || f.status === 'renamed').map(moduleKey));
  const scope = [...new Set([...has, ...gone, ...whole, ...endpoints])];
  const fileLevel = new Set([...endpoints, ...whole]);
  const keysOf = (kind: ChangeKind): string[] => changed.filter((s) => s.kind === kind).map((s) => s.key);
  const deleted = touched.filter((f) => f.status === 'removed').map(moduleKey);
  const removed = new Set([...keysOf('removed'), ...deleted]);
  const signature = new Set(keysOf('signature'));
  const budget = new TraversalBudget();
  // Edges into removed or signature targets are kept first, before a hop's edge cap.
  const { hops, repos } = dependentHops(store, scope, depth, fileLevel, budget, new Set([...removed, ...signature]));
  return { store, has, endpoints, fileLevel, hops, repos, budget, removed, signature };
}

/** Edges into removed or signature targets first, then cross-repo ones, then the store's order. */
function ordered(graph: Graph, edges: GraphEdge[]): GraphEdge[] {
  const rank = (e: GraphEdge): number => (graph.removed.has(e.target) || graph.signature.has(e.target) ? 0 : repoOf(e.source) !== repoOf(e.target) ? 1 : 2);
  return [...edges].sort((a, b) => rank(a) - rank(b));
}

/** The listed `uses` edges of a file that another listed edge of the hop already
 *  says: a reference from that file to the same target, or its import of the target's file. */
function repeatedUses(graph: Graph, limit: number): Set<GraphEdge> {
  const out = new Set<GraphEdge>();
  for (const h of graph.hops) {
    const listed = ordered(graph, h.edges).slice(0, limit);
    for (const e of listed) {
      if (e.type !== 'uses' || e.source.split('::').length !== 2) continue;
      const targetFile = e.target.split('::').slice(0, 2).join('::');
      const says = (o: GraphEdge): boolean => (o.target === e.target && (o.source === e.source || o.source.startsWith(`${e.source}::`)))
        || (o.type === 'imports' && o.source === e.source && o.target === targetFile);
      if (listed.some((o) => o.type !== 'uses' && says(o))) out.add(e);
    }
  }
  return out;
}

// -------------------------------------------------------------- freshness --

interface Freshness {
  /** The graph's commit for the repo, when known. */
  commit?: string;
  /** How it stands to the merge base, in words; absent when GitHub could not say. */
  distance?: string;
  /** The graph already holds the merged pull request. */
  included?: string;
}

async function graphCommit(ctx: ServerContext, folder: string): Promise<string | undefined> {
  const sha = (await graphCommits(ctx, [folder]).catch(() => undefined))?.get(folder)
    ?? (await getBlobStore(ctx.projectName, resolvedKnowledgeConfig()).getJson<{ lastIndexedSha?: string }>(`${folder}/index_meta.json`).catch(() => undefined))?.lastIndexedSha;
  return typeof sha === 'string' && SHA40.test(sha.toLowerCase()) ? sha.toLowerCase() : undefined;
}

const commits = (count: number): string => `${n(count)} commit${count === 1 ? '' : 's'}`;

async function freshness(id: RepoIdentity, source: Source, commit: string | undefined, signal: AbortSignal, failed: (err: GitHubError) => void): Promise<Freshness> {
  if (!commit) return {};
  const client = githubClient();
  const against = (base: string) => client.compareSummary(id.org, id.repo, base, commit, signal);
  try {
    const merge = source.pr?.merged ? String(source.pr.mergeCommit?.oid ?? '') : '';
    if (SHA40.test(merge)) {
      const { status } = await against(merge);
      if (status === 'identical' || status === 'ahead') return { commit, included: merge };
    }
    // The graph follows the default branch: dependents only on another base are not in it.
    if (source.pr && source.baseBranch !== source.defaultBranch) {
      return { commit, distance: `on another line of history than the merge base (base branch ${oneLine(source.baseBranch, 200)}; the graph follows ${oneLine(source.defaultBranch, 200)})` };
    }
    const s = await against(source.mergeBase);
    const distance = s.status === 'ahead' ? `${commits(s.aheadBy)} ahead of the merge base`
      : s.status === 'behind' ? `${commits(s.behindBy)} behind the merge base`
      : s.status === 'identical' ? 'at the merge base'
      : `on another line of history than the merge base (base branch ${oneLine(source.baseBranch, 200)}; the graph follows ${oneLine(source.defaultBranch, 200)})`;
    return { commit, distance };
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    failed(err);
    return { commit };
  }
}

function graphLine(folder: string, fresh: Freshness, concise: boolean): string {
  if (!fresh.commit) return 'Graph: commit unknown; dependents are from the current graph';
  const state = fresh.included ? `already includes this pull request (merged as ${sha12(fresh.included)})` : fresh.distance;
  if (concise) return `Graph: ${state ?? `at ${sha12(fresh.commit)}`}`;
  return `Graph: ${folder} at ${sha12(fresh.commit)}${state ? `, ${state}` : ''}. Dependents come from that graph.`;
}

/** `coverage:` lines of the repos in the answer whose graph is capped or stale. */
async function coverageLines(ctx: ServerContext, graph: Graph, folder: string, commit: string | undefined): Promise<string[]> {
  try {
    const repos = [...new Set([folder, ...graph.repos])];
    const coverage = graph.store.repoCoverage(repos);
    const at = await graphCommits(ctx, repos).catch(() => new Map<string, string>());
    if (commit) at.set(folder, commit);
    const quarantined = await quarantinedOrNull(ctx.projectName, resolvedKnowledgeConfig());
    return repos.flatMap((repo) => {
      const sha = at.get(repo);
      const where = `${repo}: graph${sha ? ` at ${sha12(sha)}` : ''}`;
      const held = quarantined?.find((q) => q.repo === repo);
      if (held) return [`${where}; stale since ${held.since} (quarantined)`];
      const c = coverage.get(repo);
      return c && c.sourceFiles > c.graphedFiles ? [`${where} (${n(c.graphedFiles)} of ${n(c.sourceFiles)} source files; capped at ${n(c.cap)})`] : [];
    });
  } catch {
    return [];
  }
}

// ----------------------------------------------------------------- render --

interface Page {
  id: RepoIdentity;
  folder: string;
  source: Source;
  analysis: Analysis;
  symbols: SymbolRow[];
  graph: Graph | null;
  fresh: Freshness;
  answer: Answer;
  concise: boolean;
  limit: number;
  depth: number;
  /** Lockdown withholds the outside author's text. */
  locked: boolean;
  /** The head lives in another repository: its symbols are wrapped. */
  fork: boolean;
  /** The `truncated:` reasons, in order. */
  cuts: string[];
  /** `uses` edges the concise answer does not list. */
  repeated: Set<GraphEdge>;
  link: LinkLines;
}

/** GitHub's own flag decides; the head's name is for display only (a renamed repo keeps its PRs). */
const isFork = (pr: any): boolean => pr.isCrossRepository === true || !pr.headRepository;

function pullLines(page: Page): string[] {
  const { source, concise, locked, fork } = page;
  const pr = source.pr;
  if (!pr) return [];
  const url = String(pr.url);
  const state = pr.state === 'OPEN' && pr.isDraft ? 'open (draft)' : String(pr.state ?? '?').toLowerCase();
  const base = oneLine(source.baseBranch, 200);
  const repo = pr.headRepository?.nameWithOwner;
  const from = !fork ? '' : repo ? `fork ${oneLine(String(repo), 200)}` : 'fork repository deleted';
  if (concise) return [`PR: #${pr.number} · ${state} · ${base}${from ? ` <- ${from}` : ''}`];
  const branch = locked ? '<head branch withheld>' : oneLine(String(pr.headRefName ?? '?'), 200);
  const author = authorOf(pr);
  return [
    `PR: #${pr.number} · ${oneLine(url)} · ${state} · ${base} <- ${from ? `${from}:` : ''}${branch}`,
    locked ? withheld(author, url) : untrusted(page.answer, 'pr-title', oneLine(String(pr.title ?? ''), 300), author),
  ];
}

const UNPARSED: Record<Unparsed, string> = {
  limit: 'over the parse limit; counted at file level',
  budget: 'parse time budget; counted at file level',
  large: 'over 1 MB; counted at file level',
  binary: 'binary; counted at file level',
  cap: 'text limit of the call; counted at file level',
  failed: 'not read from GitHub; counted at file level',
  parse: 'parse failed; counted at file level',
};

function comparedLine(page: Page): string {
  const { files } = page.analysis;
  const of = (kind: FileResult['kind']): FileResult[] => files.filter((f) => f.kind === kind);
  const analysed = of('code').filter((f) => f.change).length;
  const total = `${n(files.length)} file${files.length === 1 ? '' : 's'}`;
  if (page.concise) return `Compared: ${sha12(page.source.mergeBase)}...${sha12(page.source.head)} · ${total}: ${n(analysed)} analysed`;
  const rest = [
    [of('generated').length, 'lock/generated'],
    [of('other').length, 'without symbol extraction'],
    [of('code').length - analysed, 'at file level'],
  ].filter(([count]) => count).map(([count, what]) => `, ${n(count as number)} ${what}`).join('');
  return `Compared: merge base ${sha12(page.source.mergeBase)} ... head ${sha12(page.source.head)} · ${total}: ${n(analysed)} analysed${rest}`;
}

const KIND_NAMES: Array<[SymbolRow['kind'], string]> = [['removed', 'removed'], ['signature', 'signature'], ['modified', 'modified'], ['module', 'module-level'], ['added', 'added']];

function symbolLine(page: Page, s: SymbolRow): string {
  if (page.concise) return `${s.kind} ${oneLine(s.key, 500)}`;
  const { graph, fresh, locked } = page;
  const signature = (text: string): string => inlineCode(oneLine(redact(text).text, locked && page.fork ? 60 : 120)) || '(none)';
  let note = '';
  if (s.kind === 'signature') note = ` — ${signature(s.before ?? '')} → ${signature(s.after ?? '')}`;
  else if (s.kind === 'module') note = ' (lines outside any symbol)';
  else if (s.kind === 'added') note = ' (new: no dependents yet)';
  else if (s.kind === 'moved') note = ` (now in ${inlineCode(oneLine(s.now ?? '', 300))})`;
  if (s.kind !== 'added' && graph && !graph.has.has(s.key)) note += ` (not in the graph${fresh.commit ? ` at ${sha12(fresh.commit)}` : ''})`;
  return `- ${s.kind.padEnd(10)} ${inlineCode(oneLine(s.key, 500))}${note}${s.kind === 'added' ? '' : page.link(s.key)}`;
}

function symbolSection(page: Page): string[] {
  const { symbols, concise } = page;
  if (!page.analysis.files.some((f) => f.kind === 'code')) return [...(concise ? [] : ['']), 'No changed source files with symbol extraction.'];
  const shown = symbols.slice(0, PR_IMPACT_LIMITS.symbolsListed);
  const more = symbols.length - shown.length;
  const lines = [...shown.map((s) => symbolLine(page, s)), ...(more > 0 ? [`... and ${n(more)} more`] : [])];
  // Names and signatures of a fork's code are text from outside the repo.
  const body = lines.length > 0 && page.fork ? [untrusted(page.answer, 'fork-code', lines.join('\n'), authorOf(page.source.pr))] : lines;
  if (concise) return body;
  const counts = KIND_NAMES.map(([kind, name]) => [name, symbols.filter((s) => s.kind === kind || (kind === 'modified' && s.kind === 'moved')).length] as const)
    .filter(([, count]) => count > 0).map(([name, count]) => `${name} ${n(count)}`);
  return ['', `## Changed symbols: ${n(symbols.length)}${counts.length ? ` (${counts.join(' · ')})` : ''}`, ...body];
}

function endpointSection(page: Page): string[] {
  const all = page.graph?.endpoints ?? [];
  if (all.length === 0) return [];
  const shown = all.slice(0, PR_IMPACT_LIMITS.endpointsListed);
  const more = all.length - shown.length;
  const lines = shown.map((k) => (page.concise ? `endpoint ${oneLine(k, 500)}` : `- ${inlineCode(oneLine(k, 500))}${page.link(k)}`));
  if (more > 0) lines.push(`... and ${n(more)} more`);
  return page.concise ? lines : ['', `## File-level endpoints in changed files: ${n(all.length)}`, ...lines];
}

/** What a key names inside its file, or the file. */
const shortName = (key: string): string => key.split('::').slice(2).join('::') || key.split('::')[1] || key;

function dependentSection(page: Page): string[] {
  const { graph, concise, limit } = page;
  if (!graph) return [];
  const total = graph.hops.reduce((sum, h) => sum + h.total, 0);
  // A change without source files and without endpoints has nothing to say here.
  if (total === 0 && !page.analysis.files.some((f) => f.kind === 'code')) return [];
  const plus = atLeast(graph.hops.some((h) => h.truncated));
  const lines = concise ? [] : ['', `## Dependents (depth ${page.depth}): ${n(total)}${plus} edges from ${graph.repos.size} repos`];
  for (const h of graph.hops) {
    if (h.edges.length === 0) continue;
    if (!concise) lines.push(`### Hop ${h.hop} (${n(h.total)}${atLeast(h.truncated)})`);
    for (const e of ordered(graph, h.edges).slice(0, limit)) {
      if (concise) {
        if (page.repeated.has(e)) continue;
        const arrow = SYMMETRIC_EDGE_TYPES.has(e.type ?? '') ? '<->' : '->';
        // A source in the pull request's own repo goes without the repo prefix.
        const source = e.source.startsWith(`${page.folder}::`) ? e.source.slice(page.folder.length + 2) : e.source;
        lines.push(oneLine(`${h.hop} ${source} ${arrow} ${shortName(e.target)} (${e.type ?? 'edge'})`, 600));
        continue;
      }
      const tag = graph.removed.has(e.target) ? ' [removed]' : graph.signature.has(e.target) ? ' [signature]' : '';
      lines.push(`${oneLine(edgeLine(e, graph.fileLevel), 600)}${tag}${page.link(e.source, e.target)}`);
    }
    const rest = h.total - Math.min(h.edges.length, limit);
    if (rest > 0) lines.push(`... and ${n(rest)}${atLeast(h.truncated)} more`);
  }
  if (!concise && graph.repos.size > 0) lines.push('', `## Affected repos: ${[...graph.repos].join(', ')}`);
  return lines;
}

function notAnalysedSection(page: Page): string[] {
  if (page.concise) return [];
  const rows = page.analysis.files.flatMap((f) => {
    const why = f.kind === 'generated' ? 'lock/generated'
      : f.kind === 'other' ? `no symbol extraction${page.graph?.store.hasModule(page.folder, basePath(f)) ? '; graph endpoints checked' : ''}`
      : f.unparsed ? UNPARSED[f.unparsed]
      : f.change?.fileLevel ? 'no symbols found; counted at file level'
      : '';
    return why ? [`- ${oneLine(f.path, 300)} (${why})`] : [];
  });
  if (rows.length === 0) return [];
  const more = rows.length - PR_IMPACT_LIMITS.notAnalysedListed;
  if (more > 0) page.cuts.push(`${n(more)} not-analysed files not shown (list limit ${PR_IMPACT_LIMITS.notAnalysedListed})`);
  return ['', `## Not analysed: ${n(rows.length)}`, ...rows.slice(0, PR_IMPACT_LIMITS.notAnalysedListed), ...(more > 0 ? [`... and ${n(more)} more`] : [])];
}

/** The `truncated:` reasons of the limits this call met. */
function cutReasons(page: Page): string[] {
  const { analysis, symbols, graph, limit } = page;
  const unparsed = (...why: Unparsed[]): number => analysis.files.filter((f) => f.unparsed && why.includes(f.unparsed)).length;
  const reasons = [...page.source.unlisted];
  const add = (count: number, text: string): void => { if (count > 0) reasons.push(`${n(count)} ${text}`); };
  add(unparsed('limit'), `changed source files not parsed (parse limit ${PR_IMPACT_LIMITS.maxParsedFiles}; they count at file level)`);
  add(unparsed('budget'), 'changed source files not parsed (parse budget 3 s; they count at file level)');
  add(unparsed('cap'), 'changed source files not read (text limit 20 MB per call; they count at file level)');
  add(unparsed('large', 'binary'), 'changed source files not read (over 1 MB or binary; they count at file level)');
  add(symbols.length - PR_IMPACT_LIMITS.symbolsListed, `changed symbols not shown (list limit ${PR_IMPACT_LIMITS.symbolsListed})`);
  if (!graph) return reasons;
  add(graph.endpoints.length - PR_IMPACT_LIMITS.endpointsListed, `endpoints not shown (list limit ${PR_IMPACT_LIMITS.endpointsListed})`);
  add(graph.hops.reduce((sum, h) => sum + h.total - Math.min(h.edges.length, limit), 0), `dependent edges not shown (limit ${limit} per hop; pass limit up to 100)`);
  add(page.repeated.size, 'uses edges not listed, each repeating a listed import or reference from the same file (response_format "detailed" lists them)');
  if (graph.budget.exhausted) reasons.push(`dependents stopped before hop ${graph.hops.length + 1} (traversal budget 50,000 nodes or 1 s; lower depth)`);
  return reasons;
}

// ------------------------------------------------------------------- tool --

async function impact(args: Record<string, unknown>, ctx: ServerContext, signal: AbortSignal, deadline: AbortSignal): Promise<ToolResult> {
  const root = sourcesRoot(ctx);
  if (!root) return noSources(TOOL);
  const repo = await resolveRepo(root, args.repo as string);
  if ('error' in repo) throw new Refused(repo.error);
  const id = await repoIdentity(root, repo.name);
  if (!id) throw new Refused(`${repo.name} has no GitHub origin, so its pull requests cannot be read. Use a GitHub-hosted repo.`);

  const number = args.number as number | undefined;
  const source = number !== undefined
    ? await pullSource(id, number, signal)
    : await branchSource(id, args.base as string, args.head as string, signal);
  const where = `${id.org}/${id.repo}`;
  const subject = number !== undefined ? `${where}#${number}` : `${where} ${args.base}...${args.head}`;
  const title = `# Impact of ${subject}`;
  if (source.files.length === 0) {
    const summary = `Found 0 changed symbols in 0 files and 0 dependent edges across 0 repos for "${subject}" (showing 0 symbols, 0 edges)`;
    return toolText(`${header({ title, summary, truncated: 'truncated: no' })}\n\nNo changes between ${sha12(source.mergeBase)} and ${sha12(source.head)}.`);
  }

  const missing: string[] = [];
  const stopped = (step: string): string => `${step} (stopped at the ${PR_IMPACT_LIMITS.timeoutMs / 1000} s limit)`;
  const analysis = await analyse(id, source, signal);
  const symbols = symbolsOf(repo.name, analysis.files);
  if (deadline.aborted && symbols.length === 0 && analysis.readErrors.length > 0) throw deadline.reason;
  if (analysis.readErrors.length > 0) {
    const lost = analysis.files.filter((f) => f.unparsed === 'failed').length;
    missing.push(deadline.aborted ? stopped(`${n(lost)} files at file level`) : `${n(lost)} files at file level (GitHub blob read failed: ${[...new Set(analysis.readErrors)].join(', ')})`);
  }

  const depth = (args.depth as number | undefined) ?? 2;
  const graph = await graphImpact(ctx, repo.name, analysis.files, symbols, depth);
  if (!graph) missing.push(`dependents (no graph for ${repo.name}; index_status shows indexing progress)`);
  const commit = await graphCommit(ctx, repo.name);
  const fresh = await freshness(id, source, commit, signal, (err) => {
    missing.push(deadline.aborted ? stopped('graph distance') : `graph distance (GitHub compare failed: ${err.status ?? err.code})`);
  });
  // Past the deadline what is already read is still answered; a cancelled call is not.
  if (!deadline.aborted) signal.throwIfAborted();

  const pr = source.pr;
  const visibility = pr ? await repoVisibility(id.folder, liveVisibility(source.visibility)) : undefined;
  const page: Page = {
    id,
    folder: repo.name,
    source,
    analysis,
    symbols,
    graph,
    fresh,
    answer: newAnswer(),
    concise: args.response_format === 'concise',
    limit: (args.limit as number | undefined) ?? 30,
    depth,
    locked: !!pr && lockdownApplies(visibility!, pr.authorAssociation, pr.author?.login),
    fork: !!pr && isFork(pr),
    cuts: [],
    repeated: new Set(),
    link: () => '',
  };
  if (graph && !page.concise) {
    const links = await nodeLinks(ctx, graph.store, [
      ...symbols.slice(0, PR_IMPACT_LIMITS.symbolsListed).filter((s) => s.kind !== 'added').map((s) => s.key),
      ...graph.endpoints.slice(0, PR_IMPACT_LIMITS.endpointsListed),
      ...graph.hops.flatMap((h) => ordered(graph, h.edges).slice(0, page.limit).flatMap((e) => [e.source, e.target])),
    ]);
    // Each file's link once per answer.
    const seen = new Set<string>();
    page.link = (...keys) => links(...keys).split('\n').filter((u) => u !== '' && !seen.has(u) && !!seen.add(u)).map((u) => `\n${u}`).join('');
  }

  if (graph && page.concise) page.repeated = repeatedUses(graph, page.limit);
  page.cuts = cutReasons(page);
  const body = [
    ...pullLines(page),
    comparedLine(page),
    graphLine(repo.name, fresh, page.concise),
    ...symbolSection(page),
    ...endpointSection(page),
    ...dependentSection(page),
    ...notAnalysedSection(page),
  ];

  const hops = graph?.hops ?? [];
  const perRepo = new Map<string, number>();
  for (const e of hops.flatMap((h) => h.edges)) perRepo.set(repoOf(e.source), (perRepo.get(repoOf(e.source)) ?? 0) + 1);
  const total = hops.reduce((sum, h) => sum + h.total, 0);
  const counted = hops.some((h) => h.truncated);
  const shownEdges = hops.reduce((sum, h) => sum + Math.min(h.edges.length, page.limit), 0) - page.repeated.size;
  const date = fresh.commit ? await commitDateAt(repo.path, fresh.commit) : null;
  const head = header({
    title,
    summary: `Found ${n(symbols.length)} changed symbols in ${n(analysis.files.filter((f) => f.change).length)} files and ${n(total)}${atLeast(counted)} dependent edges across ${graph?.repos.size ?? 0} repos for "${subject}" (showing ${n(Math.min(symbols.length, PR_IMPACT_LIMITS.symbolsListed))} symbols, ${n(shownEdges)} edges)`,
    truncated: page.cuts.length > 0 ? `truncated: yes, ${page.cuts.join('; ')}` : 'truncated: no',
    repos: reposLine(perRepo, { atLeast: counted || total > hops.reduce((sum, h) => sum + h.edges.length, 0) }),
    coverage: graph ? await coverageLines(ctx, graph, repo.name, fresh.commit) : [],
    missing,
    commit: fresh.commit ? commitLine(fresh.commit, date ?? 'date unknown', 'graph') : undefined,
  });
  return toolText(capAnswer([head, '', ...body].join('\n'), ANSWER_MAX_TOK4, page.answer, 'lower depth or limit, or use response_format: "concise"'));
}

/** The exact text for arguments that name no single comparison, or null. */
function wrongArgs(args: Record<string, unknown>): string | null {
  const has = (k: string): boolean => args[k] !== undefined && args[k] !== null;
  if (has('number')) return has('base') || has('head') ? 'pass number, or base and head, not both. Drop one of them.' : null;
  if (has('base') && has('head')) return null;
  return has('base') || has('head') ? 'base and head go together. Pass both.' : 'pass number, or base and head. get_commit_pull_requests finds PR numbers.';
}

export async function handlePrImpactTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  if (name !== TOOL || registerPrImpactTools().length === 0) return null;
  const invalid = validateArgs(SCHEMA, args) ?? wrongArgs(args);
  if (invalid) return toolError(`${TOOL}: ${invalid}`);
  const deadline = AbortSignal.timeout(PR_IMPACT_LIMITS.timeoutMs);
  const all = AbortSignal.any([deadline, ...(signal ? [signal] : [])]);
  try {
    return await GATE.run(() => impact(args, ctx, all, deadline), all);
  } catch (err) {
    if (err instanceof Refused) return toolError(`${TOOL}: ${err.message}`);
    if (signal?.aborted) return toolError(`${TOOL}: cancelled by the client.`);
    if (err instanceof BusyError) return toolError(`${TOOL}: ${GATE.limit} impact analyses are running and ${GATE.queue} are waiting. Retry in a few seconds.`);
    if (deadline.aborted || (err instanceof GitHubError && err.code === 'timeout')) {
      return toolError(`${TOOL}: GitHub did not answer within ${PR_IMPACT_LIMITS.timeoutMs / 1000} s. Retry.`);
    }
    if (err instanceof GitHubError) return toolError(pullRequestErrorText(err, TOOL));
    return internalError(TOOL, err);
  }
}
