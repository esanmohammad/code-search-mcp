/**
 * Graph tools — AST graph queries, callers, dependencies, impact analysis,
 * call-path tracing, dead-code detection, and architecture overview.
 *
 * The cross-repo/system graph is served by knowledge-core's GraphStore
 * (SQLite-backed `system_graph.sqlite`, with a JSON fallback for older
 * indexes) — see knowledge-core/src/graph-store.ts. Tools query slices, so
 * org-scale graphs no longer bust V8's string limit on read,
 * and every multi-hop traversal runs under a node + wall-clock budget.
 * Per-repo tools (`get_repo_graph`, `find_dead_code`) still read the per-repo
 * `<KB>/<repo>/graph.json`. Node key convention: `repo::filePath::entity` (class members: `entity` = `Class.member`).
 */

import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, posix } from 'node:path';
import type { ServerContext } from '../server.js';
import {
  getBlobStore,
  getGraphStore,
  getRetriever,
  findChunksInProject,
  loadProfile,
  loadProfilesByRepo,
  getAllChanges,
  getChangedFilesList,
  FUZZY_MIN_CHARS,
  SYMMETRIC_EDGE_TYPES,
} from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import type { GraphEdge, GraphStore, GraphDirection, RepoProfile } from '@esankhan3/anvil-knowledge-core';
import { redact } from '../history/redact.js';
import { getComponentLogger } from '../observability/logger.js';
import { fileCoverage, graphCoverageLines, graphShas, indexedRepo } from './coverage.js';
import { AT_LEAST_NOTE, TRAVERSAL_MAX_NODES, TraversalBudget, atLeast, dependentHops, edgeLine, endpointsIn, repoOf, type Hop } from './graph-impact-core.js';
import { graphCommits, linksFor, nodeLinks, nodeRefs, type FileRef } from './graph-links.js';
import { sourcesRoot } from './files.js';
import { answerLineTexts, NO_LINES, type AnswerLines } from './line-text.js';
import {
  ANSWER_MAX_TOK4, capAnswer, commitLine, formatArg, groupByRepo, header, inlineCode, internalErrorText, oneLine, reposLine, truncatedLine,
} from './output.js';
import { missingProfileText, profileText } from './profile.js';
import { commitDateAt } from './tracked-files.js';
import { newAnswer } from './untrusted.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

const fileOf = (key: string): string => key.split('::')[1] ?? '';

const NEIGHBOR_BATCH = 400; // keys per neighbour query (the store's IN-list chunk)

/**
 * Expand one frontier level: `visit(key, neighbour)` per followed edge until
 * it returns true (→ true). Stops early, setting `budget.exhausted`, when the
 * budget runs out or a query returns as many rows as nodes the budget has left.
 */
function expandLevel(
  store: GraphStore, frontier: string[], direction: GraphDirection, types: string[] | undefined,
  budget: TraversalBudget, visit: (key: string, neighbor: string) => boolean,
): boolean {
  for (let i = 0; i < frontier.length; i += NEIGHBOR_BATCH) {
    if (!budget.hasRoom()) return false;
    const limit = TRAVERSAL_MAX_NODES - budget.explored;
    const rows = store.neighborEdges(frontier.slice(i, i + NEIGHBOR_BATCH), direction, types, limit);
    for (const [key, nb] of rows) if (visit(key, nb)) return true;
    if (rows.length >= limit) { budget.exhausted = true; return false; }
  }
  return false;
}

const REVERSE: Record<GraphDirection, GraphDirection> = { callees: 'callers', callers: 'callees', both: 'both' };

/**
 * Shortest path (≥ 1 hop, ending on another node than it starts) from any
 * `fromKeys` node to any `toKeys` node within maxDepth hops. Bidirectional
 * BFS: forward along `direction` from `fromKeys`, backward against it from
 * `toKeys`, each step expanding a whole level of the smaller frontier.
 * `depth` = levels both halves completed: no path has that many hops or fewer.
 */
function shortestPath(
  store: GraphStore, fromKeys: string[], toKeys: string[], maxDepth: number,
  direction: GraphDirection, types: string[] | undefined, budget: TraversalBudget,
): { path: string[] | null; depth: number } {
  // node → the node it was reached from (null for the half's own start nodes).
  const fwd = new Map<string, string | null>(fromKeys.map((k) => [k, null]));
  const bwd = new Map<string, string | null>(toKeys.map((k) => [k, null]));
  const chain = (m: Map<string, string | null>, k: string): string[] => {
    const out = [k];
    for (let p = m.get(k); p != null; p = m.get(p)) out.push(p);
    return out;
  };
  budget.explored = fwd.size + bwd.size;
  let fFront = [...fwd.keys()];
  let bFront = [...bwd.keys()];
  let depth = 0;
  let path = null as string[] | null;
  while (depth < maxDepth && fFront.length > 0 && bFront.length > 0) {
    const forward = fFront.length <= bFront.length;
    const [mine, other] = forward ? [fwd, bwd] : [bwd, fwd];
    const next: string[] = [];
    expandLevel(store, forward ? fFront : bFront, forward ? direction : REVERSE[direction], types, budget, (k, nb) => {
      if (other.has(nb)) {
        // Forward the edge is k → nb; backward it is nb → k.
        const p = forward ? [...chain(fwd, k).reverse(), ...chain(bwd, nb)] : [...chain(fwd, nb).reverse(), ...chain(bwd, k)];
        if (p[0] !== p[p.length - 1]) { path = p; return true; }
      }
      if (!mine.has(nb)) { mine.set(nb, k); next.push(nb); budget.explored++; }
      return false;
    });
    if (path || budget.exhausted) break;
    if (forward) fFront = next; else bFront = next;
    depth++;
  }
  return { path, depth };
}

/** Nodes reachable from `fromKeys` within maxDepth, with their depth (BFS, at most `cap`). */
function reachable(
  store: GraphStore, fromKeys: string[], maxDepth: number, direction: GraphDirection,
  types: string[] | undefined, budget: TraversalBudget, cap = 50,
): Array<{ key: string; depth: number }> {
  const visited = new Set<string>(fromKeys);
  const out: Array<{ key: string; depth: number }> = [];
  budget.explored = visited.size;
  let frontier = [...fromKeys];
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    const next: string[] = [];
    const full = expandLevel(store, frontier, direction, types, budget, (_k, nb) => {
      if (visited.has(nb)) return false;
      visited.add(nb);
      budget.explored++;
      out.push({ key: nb, depth });
      next.push(nb);
      return out.length >= cap;
    });
    if (full || budget.exhausted) break;
    frontier = next;
  }
  return out;
}

// A broad fuzzy term ("get") matches a large share of an org graph's symbols,
// and every match is a start node. FUZZY_MATCH_CAP bounds them — and so the
// traversal and the answer — and the answer says when it cut the matches.
const FUZZY_MATCH_CAP = 200;

/** Node keys `name` resolves to, with their declaration lines — fuzzy: at most
 *  FUZZY_MATCH_CAP, in the store's order (`cut`: the cap dropped matches) — and
 *  notes when the cap cut the matches or a term too short for fuzzy matching was
 *  matched exactly. */
function resolveKeys(store: GraphStore, name: string, repo: string | undefined, fuzzy: boolean): { keys: string[]; lines: Map<string, number>; notes: string[]; cut: boolean } {
  const matches = fuzzy ? store.resolveNodes(name, repo, true, FUZZY_MATCH_CAP + 1) : store.resolveNodes(name, repo);
  const notes: string[] = [];
  const cut = fuzzy && matches.length > FUZZY_MATCH_CAP;
  if (fuzzy && [...name].length < FUZZY_MIN_CHARS) notes.push(`_Fuzzy matching needs at least ${FUZZY_MIN_CHARS} characters — "${name}" was matched exactly._`);
  if (cut) notes.push(`_"${name}" matched more than ${FUZZY_MATCH_CAP} symbols — be more specific; using the first ${FUZZY_MATCH_CAP}._`);
  const used = fuzzy ? matches.slice(0, FUZZY_MATCH_CAP) : matches;
  return { keys: used.map((m) => m.key), lines: new Map(used.flatMap((m) => (m.line === undefined ? [] : [[m.key, m.line] as const]))), notes, cut };
}

const FUZZY_CUT = `more matching symbols not used (fuzzy cap ${FUZZY_MATCH_CAP}; use a more specific name)`;

// ---------------------------------------------------------------------------
// Changed line ranges, same-file references
// ---------------------------------------------------------------------------

/** Vector-store file lookups indexedSources runs at once. */
const SOURCE_LOOKUPS_AT_ONCE = 8;

/** Indexed source of `files` in `repo` (their chunks' content), per file: the
 *  vector store first, else the repo's chunk file for files it has nothing
 *  for (not embedded yet). */
async function indexedSources(project: string, repo: string, files: string[]): Promise<Map<string, string>> {
  const cfg = resolvedKnowledgeConfig();
  const parts = new Map<string, string[]>();
  try {
    const vs = (await getRetriever(project, cfg)).vectorStore;
    // A few files at a time: a repo can have thousands, and with the search
    // host on each lookup queues on the host with every worker's searches.
    for (let i = 0; i < files.length; i += SOURCE_LOOKUPS_AT_ONCE) {
      const batch = files.slice(i, i + SOURCE_LOOKUPS_AT_ONCE);
      const found = await Promise.all(batch.map((f) => vs.getChunksByFile(repo, f)));
      batch.forEach((f, j) => { if (found[j].length > 0) parts.set(f, found[j].map((c) => c.content)); });
    }
  } catch { /* vector store unavailable — the repo's chunk file below */ }
  const missing = new Set(files.filter((f) => !parts.has(f)));
  if (missing.size > 0) {
    const found = await findChunksInProject(project, (c) => c.repoName === repo && missing.has(c.filePath), Number.POSITIVE_INFINITY, cfg, repo);
    for (const c of found) {
      if (!parts.has(c.filePath)) parts.set(c.filePath, []);
      parts.get(c.filePath)!.push(c.content);
    }
  }
  return new Map([...parts].map(([f, cs]) => [f, cs.join('\n')]));
}

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Occurrences of `name` as a whole identifier in `src`. */
function identifierCount(src: string, name: string): number {
  return src.match(new RegExp(`(?<![\\w$])${escapeRegex(name)}(?![\\w$])`, 'g'))?.length ?? 0;
}

const runGit = (repoPath: string, args: string[]): string => execFileSync('git', args, {
  cwd: repoPath, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
});

/** Old-side hunks (`-start,count`) of `git diff -U0 base` per file. */
function diffHunks(repoPath: string, baseSha: string, files: string[]): Map<string, Array<[number, number]>> {
  const out = new Map<string, Array<[number, number]>>();
  if (files.length === 0) return out;
  let file = '';
  for (const line of runGit(repoPath, ['diff', '-U0', '--no-color', '--no-ext-diff', baseSha, '--', ...files]).split('\n')) {
    if (line.startsWith('+++ ')) { file = line.slice(4).replace(/^b\//, ''); continue; }
    const m = /^@@ -(\d+)(?:,(\d+))? /.exec(line);
    if (m && file) {
      if (!out.has(file)) out.set(file, []);
      out.get(file)!.push([Number(m[1]), m[2] === undefined ? 1 : Number(m[2])]);
    }
  }
  return out;
}

interface LineRange { name: string; start: number; end: number }

/**
 * Line ranges of the graph entities `names` in `src` (the file at the diff
 * base). The graph stores no line numbers, so each declaration line of a name
 * opens a range that runs to the line before the next declaration — the
 * chunker's boundary rule. Keyword declarations (function, class, def, func,
 * fn, const, …) win; a name with none falls back to a method signature
 * (`[modifiers] [type] name(` on a line not ending in `;`).
 */
function declarationRanges(src: string, names: string[]): LineRange[] {
  const lines = src.split('\n');
  const starts: Array<{ name: string; line: number }> = [];
  for (const name of names) {
    const n = escapeRegex(name);
    const keyword = new RegExp(`\\b(?:function\\*?|class|interface|type|enum|struct|trait|impl|def|func|fn|const|let|var)\\s+(?:\\([^)]*\\)\\s*)?${n}(?![\\w$])`);
    const method = new RegExp(`^\\s*(?:(?:public|private|protected|internal|static|async|override|readonly|abstract|final|virtual|export|default)\\s+)*(?:[\\w$<>\\[\\],.?]+\\s+)?${n}\\s*(?:<[^>]*>)?\\(`);
    let found = lines.flatMap((l, i) => (keyword.test(l) ? [i + 1] : []));
    if (found.length === 0) found = lines.flatMap((l, i) => (method.test(l) && !l.trimEnd().endsWith(';') ? [i + 1] : []));
    for (const line of found) starts.push({ name, line });
  }
  starts.sort((a, b) => a.line - b.line);
  return starts.map((s, i) => ({ name: s.name, start: s.line, end: (starts[i + 1]?.line ?? lines.length + 1) - 1 }));
}

/** Entity names whose range overlaps a hunk; `fileLevel` when a hunk touches
 *  lines outside every range (imports, code before the first declaration). */
function touchedEntities(ranges: LineRange[], hunks: Array<[number, number]>): { names: Set<string>; fileLevel: boolean } {
  const names = new Set<string>();
  let fileLevel = false;
  for (const [start, count] of hunks) {
    // count 0 = pure insertion between `start` and `start + 1`.
    const hit = ranges.filter((r) => (count > 0 ? r.start <= start + count - 1 && r.end >= start : r.start <= start && r.end >= start + 1));
    if (hit.length === 0) fileLevel = true;
    for (const r of hit) names.add(r.name);
  }
  return { names, fileLevel };
}

// ---------------------------------------------------------------------------
// Answers: hits as `path:line symbol`, their line text and links, the header
// ---------------------------------------------------------------------------

const LINE_CHARS = 160;
const EVIDENCE_CHARS = 200;

/** A node as the answers name it; `path` is '' for one that is in no file (an env var, a package). */
interface Hit { repo: string; path: string; symbol: string; line?: number }

/** `refs` (node keys, each with the line to show) as hits, keeping their other fields. */
function toHits<T extends { key: string; line?: number }>(store: GraphStore, refs: T[]): Array<T & Hit> {
  const files = nodeRefs(store, refs.map((r) => r.key));
  return refs.map((r) => {
    const path = files.get(r.key)?.file ?? '';
    return { ...r, repo: repoOf(r.key), path, symbol: r.key.split('::').slice(path ? 2 : 1).join('::'), line: path ? r.line : undefined };
  });
}

/** `keys` as refs at their declaration lines, where the graph has one. */
function declared<T extends { key: string }>(store: GraphStore, refs: T[]): Array<T & { line?: number }> {
  const lines = store.nodeLines(refs.map((r) => r.key));
  return refs.map((r) => ({ ...r, line: lines.get(r.key) }));
}

/** `[repo/]path:line symbol`, on one safe line. */
function where(h: Hit, withRepo = false): string {
  const repo = withRepo ? `${h.repo}/` : '';
  if (!h.path) return oneLine(`${repo}${h.symbol}`);
  return oneLine(`${repo}${h.path}${h.line ? `:${h.line}` : ''}${h.symbol ? ` ${h.symbol}` : ''}`);
}

/** ` — `text`` of the hit's line, or ''. */
function lineSuffix(lines: AnswerLines, h: Hit): string {
  const found = lines.text(h.repo, h.path, h.line)?.trim();
  return found ? ` — ${inlineCode(oneLine(found, LINE_CHARS))}` : '';
}

const place = (h: Hit): string => `${h.repo}\0${h.path}\0${h.line ?? ''}`;

/** The link lines under a hit: one per file in the whole answer, at the first hit's line. Call in the order shown. */
type HitLink = (h: Hit) => string;

interface Detail { lines: AnswerLines; link: HitLink }

const CONCISE: Detail = { lines: NO_LINES, link: () => '' };

/** Line text and links of the hits, listed in the order shown; neither in a concise answer. */
async function details(ctx: ServerContext, concise: boolean, hits: Hit[], shas: ReadonlyMap<string, string>): Promise<Detail> {
  if (concise) return CONCISE;
  const inFiles = hits.filter((h) => h.path);
  const lines = await answerLineTexts(ctx, inFiles.flatMap((h) => (h.line === undefined ? [] : [{ repo: h.repo, path: h.path, line: h.line }])), shas);
  const links = await linksFor(ctx, new Map(inFiles.map((h) => [place(h), { repo: h.repo, file: h.path, line: h.line }])), { commits: shas, once: true });
  return { lines, link: (h) => links(place(h)) };
}

const indented = (links: string): string => links.replace(/\n/g, '\n  ');

/** One hit of a list: `- path:line symbol… — `text`` with its link, or the bare line when concise. */
function hitLine(d: Detail, concise: boolean, h: Hit, extra = '', withRepo = false): string {
  if (concise) return `${where(h, withRepo)}${extra}`;
  return `- ${where(h, withRepo)}${extra}${lineSuffix(d.lines, h)}${indented(d.link(h))}`;
}

/** The hits of each repo, under a heading with its commit when the answer spans repos. */
function repoSections<T>(
  groups: Array<{ repo: string; total: number; items: T[] }>, multi: boolean, shas: ReadonlyMap<string, string>,
  render: (item: T) => string, heading = '##', plus = '',
): string[] {
  return groups.map((g) => {
    const sha = shas.get(g.repo);
    const head = multi ? [`${heading} ${oneLine(g.repo)}${sha ? ` @ ${sha.slice(0, 12)}` : ''} — ${g.items.length} of ${g.total}${plus}`] : [];
    return [...head, ...g.items.map(render)].join('\n');
  });
}

/** The `Commit:` line of an answer about one repo. */
async function singleCommit(ctx: ServerContext, repos: readonly string[], shas: ReadonlyMap<string, string>): Promise<string | undefined> {
  const sha = repos.length === 1 ? shas.get(repos[0]) : undefined;
  if (!sha) return undefined;
  const root = sourcesRoot(ctx);
  const date = root ? await commitDateAt(join(root, repos[0]), sha) : null;
  return commitLine(sha, date ?? 'date unknown', 'graph');
}

const num = (n: number): string => n.toLocaleString('en-US');
const plural = (n: number, one: string, many: string): string => `${num(n)} ${n === 1 ? one : many}`;
const fileCount = (hits: ReadonlyArray<{ repo: string; path: string }>): number => new Set(hits.filter((h) => h.path).map((h) => `${h.repo}\0${h.path}`)).size;
const tally = (names: string[]): Map<string, number> => names.reduce((m, name) => m.set(name, (m.get(name) ?? 0) + 1), new Map<string, number>());

interface GraphAnswer {
  title?: string;
  summary: string;
  /** What was dropped, each as `<what> not shown (<limit>; <how to get more>)`. */
  cut?: string[];
  repos?: string;
  coverage?: string[];
  commit?: string;
  /** Lines directly under the header. */
  under?: string[];
  /** Blocks of the body, a blank line between them. */
  body?: string[];
}

function graphAnswer(a: GraphAnswer): ToolResult {
  const head = header({
    title: a.title, summary: a.summary, repos: a.repos, coverage: a.coverage, commit: a.commit,
    truncated: a.cut?.length ? `truncated: yes, ${a.cut.join('; ')}` : truncatedLine(),
  });
  const text = [[head, ...(a.under ?? [])].join('\n'), ...(a.body ?? [])].filter(Boolean).join('\n\n');
  return toolText(capAnswer(text, ANSWER_MAX_TOK4, newAnswer(), 'use response_format "concise" or a lower limit'));
}

const notBuilt = (name: string): ToolResult => toolError(`${name}: the code graph is not built yet. index_status shows indexing progress.`);

/** A `repo` argument as its indexed folder (nothing when not given), or the error answer. */
async function repoArg(ctx: ServerContext, name: string, input: unknown): Promise<{ folder?: string; path?: string; error?: ToolResult }> {
  if (input === undefined || input === null) return {};
  const found = await indexedRepo(ctx, input as string);
  return 'error' in found ? { error: toolError(`${name}: ${found.error}`) } : found;
}

/** get_architecture without a project graph: how many repos each role and domain has, with a few of them. */
const DOMAINS_SHOWN = 30;
const NAMES_SHOWN = 5;
const ARCHITECTURE_MAX_TOK4 = 2_000;
const PG_ROLES = 100;
const PG_RELATIONSHIPS = 100;
const PG_FLOWS = 30;

export function profileOverview(profiles: Array<[string, RepoProfile]>): ToolResult {
  const by = (of: (p: RepoProfile) => string): Array<[string, string[]]> => {
    const groups = new Map<string, string[]>();
    for (const [name, profile] of profiles) {
      const key = oneLine(of(profile) || 'unknown', 60);
      const list = groups.get(key);
      if (list) list.push(name);
      else groups.set(key, [name]);
    }
    return [...groups].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1));
  };
  const row = ([key, names]: [string, string[]]): string => {
    const shown = names.sort().slice(0, NAMES_SHOWN).map((x) => oneLine(x, 60)).join(', ');
    return `- ${key} (${num(names.length)}): ${shown}${names.length > NAMES_SHOWN ? ` (+${num(names.length - NAMES_SHOWN)} more)` : ''}`;
  };
  const roles = by((p) => p.role);
  const domains = by((p) => p.domain);
  const text = [
    header({
      title: '# Project Repos',
      summary: `Found ${plural(profiles.length, 'profiled repo', 'profiled repos')} in ${plural(roles.length, 'role', 'roles')} and ${plural(domains.length, 'domain', 'domains')}`,
      truncated: domains.length > DOMAINS_SHOWN || roles.concat(domains).some(([, names]) => names.length > NAMES_SHOWN)
        ? 'truncated: yes, not every repo and domain shown (30 domains, 5 repos each; list_repos with query finds the others)'
        : truncatedLine(),
    }),
    ['## By role', ...roles.map(row)].join('\n'),
    [`## By domain${domains.length > DOMAINS_SHOWN ? ` (top ${DOMAINS_SHOWN} of ${num(domains.length)})` : ''}`, ...domains.slice(0, DOMAINS_SHOWN).map(row)].join('\n'),
  ].join('\n\n');
  const more = '\n\nMore: list_repos lists repos; get_architecture repo=<name> profiles one';
  return toolText(capAnswer(text, ARCHITECTURE_MAX_TOK4 - Math.ceil(more.length / 4), newAnswer(), 'use list_repos') + more);
}

/** get_architecture with the LLM project graph, each of its lists capped. */
function projectArchitecture(pg: any): ToolResult {
  const roles = Object.entries(pg.repoRoles ?? {});
  const relationships: any[] = pg.relationships ?? [];
  const flows: any[] = pg.keyFlows ?? [];
  const cut: string[] = [];
  const over = (total: number, max: number, what: string) => {
    if (total > max) cut.push(`${num(total - max)} more ${what} not shown (limit ${max}; get_architecture repo=<name> profiles one repo)`);
  };
  over(roles.length, PG_ROLES, 'repo roles');
  over(relationships.length, PG_RELATIONSHIPS, 'relationships');
  over(flows.length, PG_FLOWS, 'key flows');
  const body = [pg.architectureSummary ?? ''];
  if (roles.length) {
    body.push(['## Repo Roles', ...roles.slice(0, PG_ROLES).map(([name, r]) =>
      oneLine(`- **${name}** — ${(r as any).role} (${(r as any).criticality}): ${((r as any).responsibilities ?? []).join('; ')}`))].join('\n'));
  }
  if (relationships.length) {
    body.push(['## Relationships', ...relationships.slice(0, PG_RELATIONSHIPS).map((rel) => oneLine(`- ${rel.from} → ${rel.to} (${rel.type}): ${rel.description}`))].join('\n'));
  }
  if (flows.length) {
    body.push(['## Key Flows', ...flows.slice(0, PG_FLOWS).flatMap((f) => [
      oneLine(`- **${f.name}** (trigger: ${f.trigger})`),
      ...(f.steps ?? []).map((step: any) => oneLine(`  - ${step.repo}/${step.component}: ${step.action} [${step.protocol}]`)),
    ])].join('\n'));
  }
  return graphAnswer({
    title: '# Project Architecture',
    summary: `Found ${plural(roles.length, 'repo role', 'repo roles')}, ${plural(relationships.length, 'relationship', 'relationships')} and ${plural(flows.length, 'key flow', 'key flows')}`,
    cut,
    body,
  });
}

// ---------------------------------------------------------------------------
// Tool descriptors
// ---------------------------------------------------------------------------

const RELATIONS = ['calls', 'imports', 'uses', 'type-ref', 'inherits', 'all'];
const limitProp = (what: string, max: number, byDefault: number) => ({ type: 'integer', minimum: 1, maximum: max, description: `${what} (default ${byDefault}, max ${max})` });
const offsetProp = { type: 'integer', minimum: 0, description: 'Skip this many: the next page starts at the offset the previous answer names (default 0)' };
const REPO_NAME = 'name, org/name or GitHub URL';
const SYMBOL_ID = 'Hits read `path:line symbol`; a symbol id is `<repo>::<path>::<symbol>`, and `<path>::<symbol>` is accepted too.';
const relationsProp = (what: string) => ({
  type: 'array',
  items: { type: 'string', enum: RELATIONS },
  description: `Edge types to follow for ${what} (default ["calls"]): calls; imports (a file imports a file); uses (a file imports this symbol by name); type-ref; inherits; or "all" (every edge type except contains, cross-repo edges included)`,
});

/** `relations` → store edge-type filter; undefined = every type. */
function edgeTypes(args: Record<string, unknown>): string[] | undefined {
  const r = (args.relations as string[] | undefined) ?? ['calls'];
  return r.includes('all') ? undefined : r;
}

export function registerGraphTools() {
  return [
    {
      name: 'get_repo_graph',
      description: 'List a repo\'s AST graph: node and edge counts, the most connected entities and the edges (source → target + relation; `contains` omitted), each list capped by `limit`.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          repo: { type: 'string', minLength: 1, description: `Repository: ${REPO_NAME}` },
          limit: limitProp('Max entities and max edges listed', 500, 50),
          response_format: formatArg,
        },
        required: ['repo'],
      },
    },
    {
      name: 'get_cross_repo_edges',
      description: 'Connections between repos — HTTP routes, gRPC services, event/Kafka topics, database tables, Redis keys, S3 buckets, OpenAPI contracts, shared types / constants / env vars / npm deps — each with the evidence that produced it (route, topic, table, package). Same-repo workspace-package dependencies are listed in their own section.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          repo: { type: 'string', minLength: 1, description: `Only edges involving this repo (optional): ${REPO_NAME}` },
          limit: limitProp('Max edges listed', 500, 50),
          offset: offsetProp,
          response_format: formatArg,
        },
      },
    },
    {
      name: 'find_callers',
      description: `Find the callers of a symbol — entities with a \`calls\` edge into it, grouped by repo, with the calling line. The name is matched exactly (case-sensitive) unless fuzzy:true. Imports, type references and inheritance are not calls: they are listed only when requested via \`relations\`. ${SYMBOL_ID}`,
      inputSchema: {
        type: 'object' as const,
        properties: {
          function: { type: 'string', minLength: 1, description: 'Symbol name or qualified id (repo::file::entity)' },
          repo: { type: 'string', minLength: 1, description: `Limit resolution to this repo (optional): ${REPO_NAME}` },
          fuzzy: { type: 'boolean', description: 'Case-insensitive substring match on symbol names instead of exact (default false). Needs 3+ characters (a shorter term matches exactly); uses the first 200 matches.' },
          relations: relationsProp('callers'),
          limit: limitProp('Max callers listed', 200, 30),
          response_format: formatArg,
        },
        required: ['function'],
      },
    },
    {
      name: 'find_dependencies',
      description: `Find what a symbol calls — targets of its \`calls\` edges, each at its declaration, grouped by repo. The name is matched exactly (case-sensitive) unless fuzzy:true. Type references, inheritance and imports are listed only when requested via \`relations\`. ${SYMBOL_ID}`,
      inputSchema: {
        type: 'object' as const,
        properties: {
          function: { type: 'string', minLength: 1, description: 'Symbol name or qualified id (repo::file::entity)' },
          repo: { type: 'string', minLength: 1, description: `Limit resolution to this repo (optional): ${REPO_NAME}` },
          fuzzy: { type: 'boolean', description: 'Case-insensitive substring match on symbol names instead of exact (default false). Needs 3+ characters (a shorter term matches exactly); uses the first 200 matches.' },
          relations: relationsProp('dependencies'),
          limit: limitProp('Max dependencies listed', 200, 30),
          response_format: formatArg,
        },
        required: ['function'],
      },
    },
    {
      name: 'impact_analysis',
      description: 'What is affected if a file or entity changes: everything that depends on it, transitively up to `depth` hops — over every relation (calls, imports, uses, type-refs, inheritance, cross-repo edges); shared-resource edges (topics, tables, Redis keys, buckets, shared types / constants / env vars / npm deps) count both ways. With `entity`, the cross-repo endpoints declared in the same file (routes, topics, tables …) are included and their dependents marked [file-level], since the graph can\'t tie them to one entity. A hop counts at most 50,000 edges (shown as 50000+); hops stop after 1 s, with a note. Edges read `path:line source → target (relation)`.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          file: { type: 'string', minLength: 1, description: 'File path (relative to repo root)' },
          entity: { type: 'string', minLength: 1, description: 'Entity name or full "repo::file::entity" id (optional — if omitted, analyzes everything in the file)' },
          repo: { type: 'string', minLength: 1, description: `Repository: ${REPO_NAME}` },
          depth: { type: 'integer', minimum: 1, maximum: 5, description: 'Dependency hops to follow (default 2, max 5)' },
          limit: limitProp('Max edges listed per hop', 200, 30),
          response_format: formatArg,
        },
        required: ['file', 'repo'],
      },
    },
    {
      name: 'trace_path',
      description: 'Trace a call chain across multiple hops. With "to", returns the shortest path (fewest hops, bidirectional BFS) between two symbols; otherwise lists what is reachable, by depth. Follows `calls` edges by default (`relations` for imports, type-refs, inheritance) and skips edges with confidence below 0.7. Names are matched exactly (a symbol id `<repo>::<path>::<symbol>` or `<path>::<symbol>` works too) unless fuzzy:true. A search stops after 50,000 nodes or 1 s and says so — then narrow it or lower maxDepth.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          from: { type: 'string', minLength: 1, description: 'Starting symbol name or qualified id (repo::file::entity)' },
          to: { type: 'string', minLength: 1, description: 'Target symbol name or qualified id (optional — shortest path)' },
          repo: { type: 'string', minLength: 1, description: `Limit resolution to this repo (optional): ${REPO_NAME}` },
          direction: { type: 'string', enum: ['callees', 'callers', 'both'], description: 'Traverse callees (what it calls), callers (who calls it), or both. Default callees.' },
          maxDepth: { type: 'integer', minimum: 1, maximum: 10, description: 'Max hops to traverse (default 4, max 10)' },
          fuzzy: { type: 'boolean', description: 'Case-insensitive substring match on symbol names instead of exact (default false). Needs 3+ characters (a shorter term matches exactly); uses the first 200 matches.' },
          relations: relationsProp('the traversal'),
          limit: limitProp('Max reachable nodes listed (without `to`)', 500, 50),
          response_format: formatArg,
        },
        required: ['from'],
      },
    },
    {
      name: 'find_dead_code',
      description: 'List entities (functions, methods, classes, structs, enums, traits) with no incoming edge in the repo graph and no other mention of their name in their own file — likely dead code. Heuristic: exported APIs, reflection, and dynamic dispatch produce false positives.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          repo: { type: 'string', minLength: 1, description: `Repository: ${REPO_NAME}` },
          limit: limitProp('Max results', 500, 50),
          offset: offsetProp,
          response_format: formatArg,
        },
        required: ['repo'],
      },
    },
    {
      name: 'get_architecture',
      description: 'High-level architecture overview of the project — repo roles, key flows, and how services connect. Built from the LLM-generated project graph and repo profiles.',
      inputSchema: {
        type: 'object' as const,
        properties: { repo: { type: 'string', minLength: 1, description: `Drill into one repo profile (optional): ${REPO_NAME}` } },
      },
    },
    {
      name: 'search_graph',
      description: 'Structural search over the knowledge graph: filter nodes by name (case-insensitive regex over symbol names), type, file, and repo; rank by connectivity (degree). Answers "which functions matter most in this module" — a structural question search/grep can\'t.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          name: { type: 'string', minLength: 1, description: 'Case-insensitive regex over symbol names (a plain substring works too). Files and cross-repo endpoints are skipped unless `type` is module / external. Optional.' },
          type: { type: 'string', minLength: 1, description: 'Node type: function | method | class | interface | type | const | struct | enum | trait | impl | package | module (a file) | external (a cross-repo endpoint). Optional.' },
          file: { type: 'string', minLength: 1, description: 'Case-insensitive file-path substring filter (optional)' },
          repo: { type: 'string', minLength: 1, description: `Limit to this repo (optional): ${REPO_NAME}` },
          minDegree: { type: 'integer', minimum: 0, description: 'Only nodes with at least this many connections, `contains` excluded (default 0)' },
          limit: limitProp('Max results', 500, 50),
          response_format: formatArg,
        },
      },
    },
    {
      name: 'detect_changes',
      description: 'Map a git diff to affected symbols and their dependents. Diffs the working tree against a base commit (default: the last-indexed SHA) and reports the entities whose line range at the base (from their declaration line to the next declaration) overlaps a changed hunk (every entity of an added or deleted file), the cross-repo endpoints of modified files (file-level), and what directly depends on them — a blast-radius / code-review tool. Requires a local repo (local/serve mode).',
      inputSchema: {
        type: 'object' as const,
        properties: {
          repo: { type: 'string', minLength: 1, description: 'Repository name' },
          baseSha: { type: 'string', minLength: 1, description: 'Git base commit to diff against (default: last-indexed SHA)' },
          limit: { type: 'integer', minimum: 1, description: 'Max dependent edges to list (default 50)' },
        },
        required: ['repo'],
      },
    },
  ];
}

const SCHEMAS = new Map(registerGraphTools().map((t) => [t.name, t.inputSchema as InputSchema]));

// ---------------------------------------------------------------------------
// Tool dispatch
// ---------------------------------------------------------------------------

export async function handleGraphTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
): Promise<ToolResult | null> {
  const schema = SCHEMAS.get(name);
  if (!schema) return null;
  const invalid = validateArgs(schema, args);
  if (invalid) return toolError(`${name}: ${invalid}`);
  const concise = args.response_format === 'concise';

  try {
    const blobs = getBlobStore(ctx.projectName, resolvedKnowledgeConfig());
    const graphStore = () => getGraphStore(ctx.projectName, resolvedKnowledgeConfig());

    if (name === 'get_repo_graph') {
      const found = await repoArg(ctx, name, args.repo);
      if (found.error) return found.error;
      const repo = found.folder!;
      const limit = (args.limit as number | undefined) ?? 50;
      const graph = await blobs.getJson<{ nodes?: any[]; links?: any[] }>(`${repo}/graph.json`);
      if (!graph) return toolError(`${name}: no graph for "${repo}". index_status shows what is indexed.`);
      const store = await graphStore();
      const nodes = graph.nodes ?? [];
      const links = graph.links ?? [];
      const byType = tally(links.map((l) => l.type ?? 'edge'));
      const listed = links.filter((l) => l.type !== 'contains');
      // graph.json ids carry no repo; a node's file is its `file`.
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const degree = tally(listed.flatMap((l) => [l.source, l.target]));
      const hitOf = (id: string, line?: number): Hit => {
        const n = byId.get(id);
        const path = n?.file && n.type !== 'package' && n.type !== 'external' ? n.file : '';
        return { repo, path, symbol: n?.type === 'module' ? '' : (path ? n.label ?? id : id), line: path ? line : undefined };
      };
      const ordered = <T extends Hit>(hits: T[]): T[] => groupByRepo(hits)[0]?.items ?? [];
      const entities = ordered([...nodes]
        .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0))
        .slice(0, limit)
        .map((n) => ({ ...hitOf(n.id, n.line), type: n.type as string, degree: degree.get(n.id) ?? 0 })));
      const edges = ordered(listed.slice(0, limit).map((l) => {
        const target = hitOf(l.target);
        return { ...hitOf(l.source, l.line), type: (l.type ?? 'edge') as string, target: target.symbol || target.path || (l.target as string) };
      }));
      const shas = await graphShas(ctx, store, [repo]);
      const d = await details(ctx, concise, [...entities, ...edges], shas);
      const cut = [
        ...(nodes.length > entities.length ? [`${num(nodes.length - entities.length)} more entities not shown (limit ${limit}; raise limit, up to 500)`] : []),
        ...(listed.length > edges.length ? [`${num(listed.length - edges.length)} more edges not shown (limit ${limit}; raise limit, up to 500)`] : []),
      ];
      const entityRows = entities.map((h) => hitLine(d, concise, h, ` (${h.type}, degree ${h.degree})`));
      const edgeRows = edges.map((h) => hitLine(d, concise, h, ` → ${oneLine(h.target)} (${h.type})`));
      return graphAnswer({
        title: `# ${repo} AST Graph`,
        summary: nodes.length
          ? `Found ${plural(nodes.length, 'entity', 'entities')} and ${plural(listed.length, 'edge', 'edges')} in ${repo} (showing ${entities.length} and ${edges.length})`
          : `Found 0 entities in ${repo}`,
        cut,
        coverage: store ? await graphCoverageLines(ctx, store, { repos: [repo], ...(nodes.length ? {} : { empty: { scope: [repo] } }) }) : [],
        commit: await singleCommit(ctx, [repo], shas),
        body: [
          d.lines.note,
          [`- **Nodes:** ${nodes.length}`, `- **Edges:** ${links.length}${byType.size ? ` (${[...byType].map(([t, n]) => `${t} ${n}`).join(', ')})` : ''}`].join('\n'),
          ['## Entities', ...entityRows].join('\n'),
          [`## Edges (${listed.length}, \`contains\` omitted)`, ...edgeRows].join('\n'),
        ],
      });
    }

    if (name === 'get_cross_repo_edges') {
      const found = await repoArg(ctx, name, args.repo);
      if (found.error) return found.error;
      const store = await graphStore();
      if (!store) return notBuilt(name);
      const repo = found.folder;
      const limit = (args.limit as number | undefined) ?? 50;
      const offset = (args.offset as number | undefined) ?? 0;
      // The counts by type and by peer are over every edge; only the page is read.
      const counted = store.crossRepoCounts(repo);
      const title = `# Cross-Repo Edges${repo ? ` for ${repo}` : ''}`;
      if (counted.total === 0) {
        return graphAnswer({
          title,
          summary: repo ? `No cross-repo edges found for "${repo}"` : 'No cross-repo edges found',
          coverage: await graphCoverageLines(ctx, store, { repos: repo ? [repo] : [], empty: { scope: repo ? [repo] : undefined } }),
        });
      }
      const total = counted.total;
      const edges = offset < total ? store.crossRepoEdges(repo, offset + limit).edges.slice(offset) : [];
      if (edges.length === 0) {
        return graphAnswer({
          title,
          summary: `Found ${plural(total, 'edge', 'edges')} (showing 0)`,
          cut: [`every edge is before offset ${offset} (call again with an offset below ${total})`],
        });
      }
      const byType = new Map<string, number>();
      for (const [t, n] of counted.byType) byType.set(t ?? 'edge', (byType.get(t ?? 'edge') ?? 0) + n);
      const types = [...byType].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
      // The other end of each edge; without `repo`, every repo the edge touches.
      const peers = counted.byPeer;
      const between = edges.filter((e) => repoOf(e.source) !== repoOf(e.target));
      const within = edges.filter((e) => repoOf(e.source) === repoOf(e.target));
      const ev = (e: GraphEdge) => (!concise && e.evidence ? ` — ${oneLine(e.evidence, EVIDENCE_CHARS)}` : '');
      const labels = store.labelsOf(within.flatMap((e) => [e.source, e.target]));
      const keys = [...between, ...within].flatMap((e) => [e.source, e.target]);
      const links = concise ? () => '' : await linksFor(ctx, nodeRefs(store, keys), { once: true });
      const bullet = concise ? '' : '- ';
      const file = (key: string) => (concise ? oneLine(fileOf(key)) : inlineCode(oneLine(fileOf(key))));
      const body: string[] = [];
      if (between.length) {
        body.push([`## Between repos (${between.length} listed)`, ...between.map((e) => {
          const arrow = SYMMETRIC_EDGE_TYPES.has(e.type ?? '') ? '↔' : '→';
          return `${bullet}${repoOf(e.source)} ${arrow} ${repoOf(e.target)} (${e.type ?? 'edge'})${ev(e)}  ${file(e.source)} ${arrow} ${file(e.target)}${links(e.source, e.target)}`;
        })].join('\n'));
      }
      if (within.length) {
        body.push([`## Within a repo — workspace packages (${within.length} listed)`, ...within.map((e) =>
          `${bullet}${repoOf(e.source)}: ${oneLine(labels.get(e.source) ?? '')} → ${oneLine(labels.get(e.target) ?? '')} (${e.type ?? 'edge'})${ev(e)}${links(e.source, e.target)}`)].join('\n'));
      }
      const rest = total - offset - edges.length;
      if (rest > 0) body.push(`More: call again with offset=${offset + edges.length}`);
      const repos = [...new Set(edges.flatMap((e) => [repoOf(e.source), repoOf(e.target)]))];
      return graphAnswer({
        title,
        summary: `Found ${plural(total, 'edge', 'edges')} (showing ${edges.length}): ${types.map(([t, n]) => `${t} ${num(n)}`).join(', ')}`,
        cut: rest > 0 ? [`${num(rest)} more edges not shown (limit ${limit}; raise limit, up to 500, or use offset)`] : [],
        repos: reposLine(peers),
        coverage: await graphCoverageLines(ctx, store, { repos }),
        commit: await singleCommit(ctx, repos, await graphShas(ctx, store, repos)),
        body,
      });
    }

    if (name === 'find_callers' || name === 'find_dependencies') {
      const found = await repoArg(ctx, name, args.repo);
      if (found.error) return found.error;
      const store = await graphStore();
      if (!store) return notBuilt(name);
      const callers = name === 'find_callers';
      const funcName = args.function as string;
      const repoFilter = found.folder;
      const fuzzy = args.fuzzy === true;
      const types = edgeTypes(args);
      const limit = (args.limit as number | undefined) ?? 30;
      const resolved = resolveKeys(store, funcName, repoFilter, fuzzy);
      const { keys, notes } = resolved;
      const fuzzyCut = resolved.cut ? [FUZZY_CUT] : [];
      if (keys.length === 0) {
        const scope = repoFilter ? [repoFilter] : undefined;
        return graphAnswer({
          summary: `No entity found matching "${funcName}"${repoFilter ? ` in ${repoFilter}` : ''}.${fuzzy ? '' : ' Try fuzzy:true for substring matching.'}`,
          coverage: await graphCoverageLines(ctx, store, { repos: scope ?? [], empty: { scope } }),
          body: notes,
        });
      }
      // Totals and counts come from the store's count query; the rows read are
      // at most `limit` per repo, all groupByRepo can show.
      const count = (t?: string[]) => (callers ? store.countCallers(keys, t) : store.countDependencies(keys, t));
      const counted = count(types);
      const noun = callers ? 'callers' : 'dependencies';
      const relLabel = types ? types.join(', ') : 'any relation';
      const title = `# ${callers ? 'Callers of' : 'Dependencies of'} "${funcName}" (${relLabel})`;
      const targetRepos = [...new Set(keys.map(repoOf))];
      if (counted.total === 0) {
        // Name the relations that do exist, so "no callers" isn't read as "unused".
        const other = types ? count(undefined).byType : new Map<string, number>();
        const hint = other.size
          ? ` Other relations: ${[...other].map(([t, n]) => `${t} ${n}`).join(', ')} — pass relations: ${JSON.stringify([...other.keys()])} to list them.`
          : '';
        return graphAnswer({
          title,
          summary: `Found 0 ${noun} in ${targetRepos.length === 1 ? targetRepos[0] : `${targetRepos.length} repos`}`,
          cut: fuzzyCut,
          coverage: await graphCoverageLines(ctx, store, { repos: targetRepos, empty: { scope: targetRepos } }),
          body: [`Matched ${keys.length} entit${keys.length === 1 ? 'y' : 'ies'}, but no ${noun} via ${relLabel}.${hint}`, ...notes],
        });
      }
      const rows = callers ? store.callersByRepo(keys, limit, types) : store.dependenciesByRepo(keys, limit, types);
      const items = rows.map((f) => ({ key: f.key, type: f.type, repo: repoOf(f.key), path: fileOf(f.key), line: callers ? f.line : undefined }));
      const counts = counted.byRepo;
      // A caller's line is its call; a dependency is named where it is declared.
      const groups = groupByRepo(items, limit, counts).map((g) => ({
        ...g, items: toHits(store, callers ? g.items : declared(store, g.items)),
      }));
      const hits = groups.flatMap((g) => g.items);
      const targets = toHits(store, [...keys].sort().slice(0, NAMES_SHOWN).map((key) => ({ key, line: resolved.lines.get(key) })));
      const repos = [...new Set([...counts.keys(), ...targetRepos])];
      const multi = repos.length > 1;
      const shas = await graphShas(ctx, store, repos);
      const d = await details(ctx, concise, [...targets, ...hits], shas);
      const manyRelations = counted.byType.size > 1;
      const under = targets.map((t) => (concise ? `Target: ${where(t, true)}` : `Target: ${where(t, true)}${lineSuffix(d.lines, t)}${d.link(t)}`));
      if (keys.length > targets.length) under.push(`Targets: +${num(keys.length - targets.length)} more`);
      const sections = repoSections(groups, multi, shas, (h) => hitLine(d, concise, h, manyRelations ? ` (${h.type})` : ''));
      return graphAnswer({
        title,
        summary: `Found ${plural(counted.total, callers ? 'caller' : 'dependency', noun)} in ${plural(counted.files, 'file', 'files')} ${multi ? `across ${plural(counts.size, 'repo', 'repos')}` : `in ${repos[0]}`} (showing ${hits.length})`,
        cut: [
          ...(counted.total > hits.length ? [`${num(counted.total - hits.length)} more ${noun} not shown (limit ${limit}; raise limit, up to 200, or pass repo)`] : []),
          ...fuzzyCut,
        ],
        repos: reposLine(counts),
        coverage: await graphCoverageLines(ctx, store, { repos }),
        commit: await singleCommit(ctx, repos, shas),
        under,
        body: [d.lines.note, ...sections, ...notes],
      });
    }

    if (name === 'impact_analysis') {
      const found = await repoArg(ctx, name, args.repo);
      if (found.error) return found.error;
      const store = await graphStore();
      if (!store) return notBuilt(name);
      const file = posix.normalize(args.file as string);
      const repo = found.folder!;
      const depth = (args.depth as number | undefined) ?? 2;
      const limit = (args.limit as number | undefined) ?? 30;
      let entity = args.entity as string | undefined;
      if (entity?.includes('::')) {
        const prefix = `${repo}::${file}::`;
        if (!entity.startsWith(prefix)) return toolError(`impact_analysis: entity id "${entity}" is not in ${repo}/${file} — pass a bare name or an id starting with "${prefix}".`);
        entity = entity.slice(prefix.length);
      }
      const title = `# Impact Analysis: ${repo}/${file}${entity ? `::${entity}` : ''} (depth ${depth})`;
      const fileKeys = store.nodesInFiles(repo, [file]);
      if (fileKeys.length === 0) {
        const why = await fileCoverage(ctx, { folder: repo, path: found.path }, file, store);
        return graphAnswer({
          title,
          summary: `Found 0 dependent edges in ${repo}`,
          coverage: [...(why ? [why] : []), ...await graphCoverageLines(ctx, store, { repos: [repo] })],
          commit: await singleCommit(ctx, [repo], await graphShas(ctx, store, [repo])),
        });
      }
      const scope = entity ? store.nodesInFiles(repo, [file], entity) : fileKeys;
      if (scope.length === 0) return toolError(`impact_analysis: No entity "${entity}" in ${repo}/${file}. search_graph with repo and file lists its symbols.`);
      const endpoints = entity ? endpointsIn(store, fileKeys).filter((k) => !scope.includes(k)) : [];
      const fileLevel = new Set(endpoints);
      const budget = new TraversalBudget();
      const { hops, repos: dependentRepos } = dependentHops(store, [...scope, ...endpoints], depth, fileLevel, budget);
      const total = hops.reduce((n, h) => n + h.total, 0);
      const truncated = hops.some((h) => h.truncated);
      const shownHops = hops.filter((h) => h.edges.length > 0).map((h) => {
        const items = h.edges.map((edge) => ({ edge, key: edge.source, repo: repoOf(edge.source), path: fileOf(edge.source), line: edge.line }));
        const groups = groupByRepo(items, limit).map((g) => ({ ...g, items: toHits(store, g.items) }));
        return { ...h, groups, counts: tally(items.map((i) => i.repo)), partial: h.total > h.edges.length };
      });
      const shown = shownHops.flatMap((h) => h.groups.flatMap((g) => g.items));
      const targets = new Map(toHits(store, [...new Set(shown.map((h) => h.edge.target))].map((key) => ({ key }))).map((t) => [t.key, t]));
      // The scope is listed beside the edges only in a detailed answer.
      const listedScope = concise ? [] : toHits(store, declared(store, scope.slice(0, 20).map((key) => ({ key }))));
      const listedEndpoints = concise ? [] : toHits(store, declared(store, endpoints.slice(0, 20).map((key) => ({ key }))));
      const repos = [...new Set([repo, ...dependentRepos])];
      const multi = repos.length > 1;
      const shas = await graphShas(ctx, store, repos);
      const d = await details(ctx, concise, [...listedScope, ...listedEndpoints, ...shown], shas);
      const scopeRows = (hits: Hit[], all: number) => [
        ...hits.map((h) => `- ${where(h)}${indented(d.link(h))}`),
        ...(all > hits.length ? [`... and ${all - hits.length} more`] : []),
      ];
      const edgeRow = (h: (typeof shown)[number]): string => {
        const t = targets.get(h.edge.target)!;
        // In its own repo a target is its symbol (a file: its path); else repo, path and symbol.
        const target = t.repo === h.repo ? oneLine(t.symbol || t.path) : where({ ...t, line: undefined }, true);
        const arrow = SYMMETRIC_EDGE_TYPES.has(h.edge.type ?? '') ? '↔' : '→';
        const link = `${where(h)} ${arrow} ${target} (${h.edge.type ?? 'edge'})`;
        const mark = fileLevel.has(h.edge.target) ? ' [file-level]' : '';
        if (concise) return `${link}${mark}`;
        const evidence = h.edge.evidence ? ` — ${oneLine(h.edge.evidence, EVIDENCE_CHARS)}` : lineSuffix(d.lines, h);
        return `- ${link}${evidence}${mark}${indented(d.link(h))}`;
      };
      const body = [d.lines.note];
      if (!concise) {
        body.push([`## Entities in scope: ${scope.length}`, ...scopeRows(listedScope, scope.length)].join('\n'));
        if (endpoints.length) {
          body.push([`## File-level endpoints: ${endpoints.length} (cross-repo endpoints in ${file}, not tied to ${entity})`, ...scopeRows(listedEndpoints, endpoints.length)].join('\n'));
        }
      }
      for (const h of shownHops) {
        body.push([
          `## Hop ${h.hop} (${h.total}${atLeast(h.truncated)})`,
          ...repoSections(h.groups, multi, shas, edgeRow, '###', atLeast(h.partial)),
        ].join('\n'));
      }
      if (truncated) body.push(AT_LEAST_NOTE);
      if (budget.exhausted) body.push(`_Stopped before hop ${hops.length + 1} at the traversal budget (explored ${budget.explored} nodes) — lower depth or pass an entity._`);
      body.push(`## Affected repos: ${[...dependentRepos].join(', ') || 'none'}`);
      const perHop = shownHops.map((h) => {
        const counts = [...h.counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
        const named = counts.slice(0, 10).map(([r, n]) => `${r} ${n}${atLeast(h.partial)}`).join(', ');
        return `hop ${h.hop} — ${named}${counts.length > 10 ? ` (+${counts.length - 10} more repos)` : ''}`;
      });
      return graphAnswer({
        title,
        summary: `Found ${num(total)}${atLeast(truncated)} dependent ${total === 1 ? 'edge' : 'edges'}${dependentRepos.size ? ` across ${plural(dependentRepos.size, 'repo', 'repos')}` : ` in ${repo}`} (showing ${shown.length})`,
        cut: [
          ...(total > shown.length ? [`${num(total - shown.length)}${atLeast(truncated)} more edges not shown (limit ${limit} per hop; raise limit, up to 200, or lower depth)`] : []),
          ...(budget.exhausted ? ['later hops not shown (traversal budget; lower depth or pass an entity)'] : []),
        ],
        repos: dependentRepos.size > 1 ? `repos: ${perHop.join('; ')}` : '',
        coverage: await graphCoverageLines(ctx, store, { repos }),
        commit: await singleCommit(ctx, repos, shas),
        body,
      });
    }

    if (name === 'trace_path') {
      const found = await repoArg(ctx, name, args.repo);
      if (found.error) return found.error;
      const store = await graphStore();
      if (!store) return notBuilt(name);
      const from = args.from as string;
      const to = args.to as string | undefined;
      const repo = found.folder;
      const fuzzy = args.fuzzy === true;
      const direction = (args.direction as GraphDirection | undefined) ?? 'callees';
      const maxDepth = (args.maxDepth as number | undefined) ?? 4;
      const limit = (args.limit as number | undefined) ?? 50;

      const unmatched = async (what: string, notes: string[]) => {
        const scope = repo ? [repo] : undefined;
        return graphAnswer({
          summary: `No entity found matching ${what}.${fuzzy ? '' : ' Try fuzzy:true.'}`,
          coverage: await graphCoverageLines(ctx, store, { repos: scope ?? [], empty: { scope } }),
          body: notes,
        });
      };
      const start = resolveKeys(store, from, repo, fuzzy);
      if (start.keys.length === 0) return unmatched(`"${from}"`, start.notes);
      const types = edgeTypes(args);
      const budget = new TraversalBudget();

      if (to) {
        const end = resolveKeys(store, to, repo, fuzzy);
        if (end.keys.length === 0) return unmatched(`target "${to}"`, end.notes);
        const notes = [...start.notes, ...end.notes];
        const fuzzyCut = start.cut || end.cut ? [FUZZY_CUT] : [];
        const { path, depth } = shortestPath(store, start.keys, end.keys, maxDepth, direction, types, budget);
        if (!path) {
          const scope = [...new Set([...start.keys, ...end.keys].map(repoOf))];
          return graphAnswer({
            summary: budget.exhausted
              ? `No path from "${from}" to "${to}" found within the traversal budget (explored ${budget.explored} nodes, depth ${depth} of ${maxDepth}, direction: ${direction}) — narrow the search (repo, exact names, relations) or lower maxDepth.`
              : `No path from "${from}" to "${to}" within ${maxDepth} hops (direction: ${direction}).`,
            cut: [...(budget.exhausted ? ['further paths not searched (traversal budget; narrow the search or lower maxDepth)'] : []), ...fuzzyCut],
            coverage: await graphCoverageLines(ctx, store, { repos: scope, empty: { scope } }),
            body: notes,
          });
        }
        const hits = toHits(store, declared(store, path.map((key) => ({ key }))));
        const repos = [...new Set(hits.map((h) => h.repo))];
        const multi = repos.length > 1;
        const shas = await graphShas(ctx, store, repos);
        const d = await details(ctx, concise, hits, shas);
        const labelOf = store.labelsOf(path);
        const chain = path.map((k) => oneLine(labelOf.get(k) ?? k)).join(direction === 'callers' ? ' ← ' : ' → ');
        const hops = path.length - 1;
        return graphAnswer({
          title: `# Path (${hops} hops)`,
          summary: `Found a path of ${plural(hops, 'hop', 'hops')} from "${from}" to "${to}" ${multi ? `across ${repos.length} repos` : `in ${repos[0]}`}`,
          cut: fuzzyCut,
          repos: reposLine(tally(hits.map((h) => h.repo))),
          coverage: await graphCoverageLines(ctx, store, { repos }),
          commit: await singleCommit(ctx, repos, shas),
          body: [...(concise ? [] : [chain]), d.lines.note, hits.map((h) => hitLine(d, concise, h, '', multi)).join('\n'), ...notes],
        });
      }

      // One past the limit, to tell whether there is more.
      const reached = reachable(store, start.keys, maxDepth, direction, types, budget, limit + 1);
      const nodes = reached.slice(0, limit);
      const over = reached.length > limit;
      const stopped = budget.exhausted
        ? [`_Stopped early at the traversal budget (explored ${budget.explored} nodes) — narrow the search or lower maxDepth._`]
        : [];
      const cut = [
        ...(over ? [`more reachable nodes not shown (limit ${limit}; raise limit, up to 500, or lower maxDepth)`] : []),
        ...(budget.exhausted ? ['more reachable nodes not shown (traversal budget; narrow the search or lower maxDepth)'] : []),
        ...(start.cut ? [FUZZY_CUT] : []),
      ];
      if (nodes.length === 0) {
        const scope = [...new Set(start.keys.map(repoOf))];
        return graphAnswer({
          summary: `No ${direction} reachable from "${from}" within ${maxDepth} hops.`,
          cut,
          coverage: await graphCoverageLines(ctx, store, { repos: scope, empty: { scope } }),
          body: [...stopped, ...start.notes],
        });
      }
      const depths = [...new Set(nodes.map((n) => n.depth))].sort((a, b) => a - b).map((depth) => {
        const items = declared(store, nodes.filter((n) => n.depth === depth).map(({ key }) => ({ key, repo: repoOf(key), path: fileOf(key) })));
        return { depth, groups: groupByRepo(items).map((g) => ({ ...g, items: toHits(store, g.items) })) };
      });
      const hits = depths.flatMap((level) => level.groups.flatMap((g) => g.items));
      const counts = tally(hits.map((h) => h.repo));
      const repos = [...counts.keys()];
      const multi = repos.length > 1;
      const shas = await graphShas(ctx, store, repos);
      const d = await details(ctx, concise, hits, shas);
      const plus = atLeast(over || budget.exhausted);
      const sections = depths.map((level) => [`## Depth ${level.depth}`, ...repoSections(level.groups, multi, shas, (h) => hitLine(d, concise, h), '###')].join('\n'));
      return graphAnswer({
        title: `# Reachable from "${from}" (${direction}, ≤${maxDepth} hops)`,
        summary: `Found ${num(nodes.length)}${plus} reachable ${nodes.length === 1 ? 'node' : 'nodes'} in ${plural(fileCount(hits), 'file', 'files')} ${multi ? `across ${repos.length} repos` : `in ${repos[0]}`} (showing ${nodes.length})`,
        cut,
        repos: reposLine(counts, { label: 'repos (shown)' }),
        coverage: await graphCoverageLines(ctx, store, { repos }),
        commit: await singleCommit(ctx, repos, shas),
        body: [d.lines.note, ...sections, ...stopped, ...start.notes],
      });
    }

    if (name === 'find_dead_code') {
      const found = await repoArg(ctx, name, args.repo);
      if (found.error) return found.error;
      const repo = found.folder!;
      const limit = (args.limit as number | undefined) ?? 50;
      const offset = (args.offset as number | undefined) ?? 0;
      const graph = await blobs.getJson<{ nodes?: any[]; links?: any[] }>(`${repo}/graph.json`);
      if (!graph) return toolError(`${name}: no graph for "${repo}". index_status shows what is indexed.`);
      const ENTITY_TYPES = new Set(['function', 'method', 'class', 'struct', 'enum', 'trait']);
      const inDegree = new Map<string, number>();
      for (const l of (graph.links ?? []) as any[]) {
        if (l.type === 'contains') continue;
        inDegree.set(l.target, (inDegree.get(l.target) ?? 0) + 1);
      }
      const candidates = ((graph.nodes ?? []) as any[])
        .filter((n) => ENTITY_TYPES.has(n.type) && (inDegree.get(n.id) ?? 0) === 0);
      // Same-file uses the graph has no edge for (a handler passed to app.get(…),
      // a callback): a name that occurs again in its file is not dead.
      const source = await indexedSources(ctx.projectName, repo, [...new Set(candidates.map((n) => n.file).filter(Boolean))] as string[]);
      const dead = candidates.filter((n) => {
        const src = source.get(n.file);
        return src === undefined || identifierCount(src, n.label ?? n.id) <= 1;
      });
      const store = await graphStore();
      const title = `# Dead code in ${repo} (heuristic)`;
      if (dead.length === 0) {
        return graphAnswer({
          title,
          summary: 'No zero-caller entities found.',
          coverage: store ? await graphCoverageLines(ctx, store, { repos: [repo], empty: { scope: [repo] } }) : [],
        });
      }
      const items = dead.map((n) => ({ repo, path: (n.file ?? '') as string, line: n.line as number | undefined, symbol: (n.label ?? n.id) as string, type: n.type as string }));
      const page = groupByRepo(items)[0].items.slice(offset, offset + limit);
      if (page.length === 0) return toolText(`No zero-caller entities at offset ${offset}: there are ${dead.length}.`);
      const shas = await graphShas(ctx, store, [repo]);
      const d = await details(ctx, concise, page, shas);
      const rest = dead.length - offset - page.length;
      return graphAnswer({
        title,
        summary: `Found ${plural(dead.length, 'zero-caller entity', 'zero-caller entities')} in ${plural(fileCount(items), 'file', 'files')} in ${repo} (showing ${page.length})`,
        cut: rest > 0 ? [`${num(rest)} more entities not shown (limit ${limit}; raise limit, up to 500, or use offset)`] : [],
        coverage: store ? await graphCoverageLines(ctx, store, { repos: [repo] }) : [],
        commit: await singleCommit(ctx, [repo], shas),
        body: [
          d.lines.note,
          page.map((h) => hitLine(d, concise, h, ` (${h.type})`)).join('\n'),
          rest > 0 ? `More: call again with offset=${offset + page.length}` : '',
          '_Note: exported APIs, reflection, and dynamic dispatch can cause false positives._',
        ],
      });
    }

    if (name === 'get_architecture') {
      const found = await repoArg(ctx, name, args.repo);
      if (found.error) return found.error;
      const repo = found.folder;

      if (repo) {
        const profile = await loadProfile(ctx.projectName, repo, resolvedKnowledgeConfig());
        return toolText(profile ? profileText(profile) : missingProfileText(repo));
      }

      const pg = await blobs.getJson<any>('PROJECT_GRAPH.json');
      if (pg) return projectArchitecture(pg);

      const summaryText = await blobs.getText('PROJECT_SUMMARY.md');
      if (summaryText !== null) {
        const text = `${header({ title: '# Project Summary', summary: 'Found the LLM project summary', truncated: truncatedLine() })}\n\n${summaryText}`;
        return toolText(capAnswer(text, ARCHITECTURE_MAX_TOK4, newAnswer(), 'get_architecture repo=<name> profiles one repo'));
      }

      const profiles = [...await loadProfilesByRepo(ctx.projectName, resolvedKnowledgeConfig())];
      if (profiles.length) return profileOverview(profiles);
      return toolText('No architecture data yet: it needs repo profiles, which indexing writes when an LLM is configured. Set CODE_SEARCH_LLM_MODE (api or cli), then re-index with force (code-search index <path> --force, or POST /index with "force": true on a server).');
    }

    if (name === 'search_graph') {
      const found = await repoArg(ctx, name, args.repo);
      if (found.error) return found.error;
      const pattern = args.name as string | undefined;
      if (pattern) {
        try { new RegExp(pattern, 'i'); } catch (e) {
          return toolError(`search_graph: Invalid regex for name: ${(e as Error).message}. Pass a plain substring or fix the pattern.`);
        }
      }
      const store = await graphStore();
      if (!store) return notBuilt(name);
      const repo = found.folder;
      const limit = (args.limit as number | undefined) ?? 50;
      const result = store.searchNodes({
        name: pattern,
        type: args.type as string | undefined,
        file: args.file as string | undefined,
        repo,
        minDegree: (args.minDegree as number | undefined) ?? 0,
      }, limit);
      const total = Math.max(result.total, result.rows.length);
      if (total === 0) {
        const scope = repo ? [repo] : undefined;
        return graphAnswer({
          title: '# search_graph',
          summary: 'No entities match the given filters.',
          coverage: await graphCoverageLines(ctx, store, { repos: scope ?? [], empty: { scope } }),
        });
      }
      const groups = groupByRepo(toHits(store, result.rows.map((r) => ({ key: r.key, line: r.line, type: r.type, degree: r.degree }))));
      const hits = groups.flatMap((g) => g.items);
      const repos = groups.map((g) => g.repo);
      const multi = repos.length > 1;
      const shas = await graphShas(ctx, store, repos);
      const d = await details(ctx, concise, hits, shas);
      const named = repo ? ` in ${repo}` : '';
      const only = !repo && !multi ? `, all in ${repos[0]}` : '';
      return graphAnswer({
        title: '# search_graph',
        summary: `Found ${plural(total, 'matching entity', 'matching entities')}${named} (showing ${hits.length}${only})`,
        cut: total > hits.length ? [`${num(total - hits.length)} more entities not shown (limit ${limit}; raise limit, up to 500, or narrow with name, type, file or repo)`] : [],
        repos: reposLine(groups.map((g) => [g.repo, g.total]), { label: 'repos (shown)' }),
        coverage: await graphCoverageLines(ctx, store, { repos }),
        commit: await singleCommit(ctx, repos, shas),
        body: [d.lines.note, ...repoSections(groups, multi, shas, (h) => hitLine(d, concise, h, ` (${h.type}, degree ${h.degree})`))],
      });
    }

    if (name === 'detect_changes') {
      const repo = args.repo as string;
      const limit = (args.limit as number | undefined) ?? 50;
      if (!ctx.directoryPath) {
        return toolError('detect_changes needs a local repo path — available in local/serve mode only (not remote-proxy mode).');
      }
      const candidate = join(ctx.directoryPath, repo);
      const repoPath = existsSync(join(candidate, '.git')) ? candidate : ctx.directoryPath;
      if (!existsSync(repoPath)) return toolError(`Repo path not found: ${repoPath}`);

      let baseSha = args.baseSha as string | undefined;
      // With the side index on, the graph's own commit: the entities below are the graph's.
      if (!baseSha) baseSha = (await graphCommits(ctx, [repo]).catch(() => undefined))?.get(repo);
      if (!baseSha) {
        try {
          const meta = await blobs.getJson<{ lastIndexedSha?: string }>(`${repo}/index_meta.json`);
          baseSha = meta?.lastIndexedSha;
        } catch { /* ignore */ }
      }
      if (!baseSha) return toolError('No base commit available. Pass baseSha, or index the repo first so a last-indexed SHA exists.');

      const diff = getAllChanges(repoPath, baseSha);
      if (diff.fallbackToFull) return toolError(`git diff against ${baseSha.slice(0, 7)} failed or is too large to map incrementally. Check the base SHA.`);
      const changedFiles = getChangedFilesList(diff);
      if (changedFiles.length === 0 && diff.deleted.length === 0) return toolText(`No source changes since ${baseSha.slice(0, 7)}.`);

      const store = await getGraphStore(ctx.projectName, resolvedKnowledgeConfig());
      const changedKeys: string[] = [];
      const endpoints: string[] = [];
      const wholeFile: string[] = [];
      const unlocated = new Set<string>();
      let hops: Hop[] = [];
      let depRepos = new Set<string>();
      const fileLevel = new Set<string>();
      let budget: TraversalBudget | null = null;
      if (store) {
        // Added / deleted files: every node in them. Modified files: the
        // entities whose line range at the base overlaps a hunk.
        changedKeys.push(...store.nodesInFiles(repo, [...diff.added, ...diff.deleted]));
        const hunks = diffHunks(repoPath, baseSha, diff.modified);
        for (const file of diff.modified) {
          const fileKeys = store.nodesInFiles(repo, [file]);
          const types = store.nodeTypes(fileKeys);
          const modKey = `${repo}::${file}`;
          const entities = new Map(fileKeys
            .filter((k) => k.startsWith(`${modKey}::`) && !['module', 'external', 'package'].includes(types.get(k) ?? ''))
            .map((k) => [k.slice(modKey.length + 2), k]));
          endpoints.push(...fileKeys.filter((k) => types.get(k) === 'external'));
          let base: string;
          try { base = runGit(repoPath, ['show', `${baseSha}:${file}`]); } catch {
            wholeFile.push(file);
            changedKeys.push(...fileKeys.filter((k) => types.get(k) !== 'external'));
            continue;
          }
          const ranges = declarationRanges(base, [...entities.keys()]);
          const { names, fileLevel: touchesFile } = touchedEntities(ranges, hunks.get(file) ?? []);
          if (touchesFile && fileKeys.includes(modKey)) changedKeys.push(modKey);
          const located = new Set(ranges.map((r) => r.name));
          for (const [name, key] of entities) {
            if (names.has(name)) changedKeys.push(key);
            // A declaration the heuristic can't find can't be ruled out.
            else if (!located.has(name)) { changedKeys.push(key); unlocated.add(key); }
          }
        }
        for (const k of endpoints) fileLevel.add(k);
        budget = new TraversalBudget();
        ({ hops, repos: depRepos } = dependentHops(store, [...changedKeys, ...endpoints], 1, fileLevel, budget));
      }
      const dependents = hops[0]?.edges ?? [];
      const depTotal = hops[0]?.total ?? 0;
      const plus = atLeast(hops[0]?.truncated ?? false);
      // Paths: a file the index has not seen (added) is linked at HEAD, the rest at the indexed commit.
      const pathKey = (f: string): string => `\0${f}`;
      const lk = await nodeLinks(ctx, store, [
        ...changedKeys.slice(0, 30), ...endpoints.slice(0, 30), ...dependents.slice(0, limit).flatMap((e) => [e.source, e.target]),
      ], new Map([
        ...changedFiles.slice(0, 30).map((f) => [pathKey(f), { repo, file: f, head: diff.added.includes(f) }] as const),
        ...diff.deleted.slice(0, 30).map((f) => [pathKey(f), { repo, file: f }] as const),
      ]));

      const lines = [
        `# Changes since ${baseSha.slice(0, 7)} — ${repo}`,
        '',
        `## Changed files: ${changedFiles.length} (+${diff.added.length} / ~${diff.modified.length})`,
        ...changedFiles.slice(0, 30).map((f) => `- ${f}${wholeFile.includes(f) ? ' (not readable at the base — every entity in the file)' : ''}${lk(pathKey(f))}`),
        '',
        `## Deleted files: ${diff.deleted.length}`,
        ...diff.deleted.slice(0, 30).map((f) => `- ${f}${lk(pathKey(f))}`),
        '',
        `## Affected entities: ${changedKeys.length}`,
        ...changedKeys.slice(0, 30).map((k) => `- \`${k}\`${unlocated.has(k) ? ' (declaration not found in the file — included to be safe)' : ''}${lk(k)}`),
      ];
      if (endpoints.length) {
        lines.push('', `## File-level endpoints: ${endpoints.length} (cross-repo endpoints in modified files)`, ...endpoints.slice(0, 30).map((k) => `- \`${k}\`${lk(k)}`));
      }
      lines.push(
        '',
        `## Dependents: ${depTotal}${plus} edges from ${depRepos.size} repo(s)`,
        ...dependents.slice(0, limit).map((e) => edgeLine(e, fileLevel) + lk(e.source, e.target)),
        ...(depTotal > Math.min(dependents.length, limit) ? [`... and ${depTotal - Math.min(dependents.length, limit)}${plus} more`] : []),
        ...(plus ? ['', AT_LEAST_NOTE] : []),
        ...(budget?.exhausted ? ['', `_Dependents not looked up: ${budget.explored} affected nodes exceed the traversal budget — diff against a closer baseSha._`] : []),
        '',
        `## Affected repos: ${[...depRepos].join(', ') || 'none'}`,
      );
      return toolText(lines.join('\n'));
    }

    return null;
  } catch (err) {
    // The full text of an unexpected failure goes to the log only, redacted.
    getComponentLogger('code-search-mcp').error(`${name}: ${redact(err instanceof Error ? err.message : String(err)).text}`);
    return toolError(internalErrorText(name, name === 'get_architecture' ? 'E_INDEX_READ' : 'E_GRAPH_READ'));
  }
}
