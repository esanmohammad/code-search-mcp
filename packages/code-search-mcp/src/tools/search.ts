/**
 * Search tools — hybrid, semantic, and keyword search.
 */

import type { ServerContext } from '../server.js';
import {
  getRetriever, findChunksInProject, MAX_CHUNKS_PER_FILE, RANKING_PROFILES,
  type RankingProfile, type RetrievalMode, type ScoredChunk,
} from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import { metrics } from '../observability/metrics.js';
import { permalink, repoIdentity, type RepoIdentity } from '../repo-identity.js';
import { fileToolsEnabled, sourcesRoot } from './files.js';
import { allReposSummary, fileCoverage, indexedFolders, indexedRepo, repoCoverage } from './coverage.js';
import { indexedCommits } from './indexed-commit.js';
import { ANSWER_MAX_TOK4, capAnswer, fence, formatArg, header, inlineCode, internalErrorText, oneLine, reposLine, truncatedLine } from './output.js';
import { buildSearchFilter, nameList, repoList, searchFilterProps } from './search-filters.js';
import { quarantinedOrNull } from './quarantine.js';
import { embeddingErrorText, failedRunText, noEmbeddingsText } from './embedding-errors.js';
import { commitDateAt } from './tracked-files.js';
import { newAnswer } from './untrusted.js';
import { redact } from '../history/redact.js';
import { getComponentLogger } from '../observability/logger.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

const queryProps = {
  query: { type: 'string', minLength: 1, description: 'Search query (natural language or code identifier)' },
  maxResults: { type: 'integer', minimum: 1, maximum: 50, description: 'Files to return (default 10, max 50)' },
  // Agents send repos as an array, one name, or a comma-joined string — all accepted.
  repos: {
    anyOf: [
      { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1 },
      { type: 'string', minLength: 1 },
    ],
    description: 'Only search these repos (optional): an array of names, one name, or a comma-separated list',
  },
};

/** The listed `inputSchema` of the 3 search tools: the filters are listed only with CODE_SEARCH_FILE_TOOLS on. */
const searchSchema = (withFilters: boolean, maxResults?: string) => {
  const props = maxResults ? { ...queryProps, maxResults: { ...queryProps.maxResults, description: maxResults } } : queryProps;
  return {
    type: 'object' as const,
    properties: { ...(withFilters ? { ...props, ...searchFilterProps } : props), response_format: formatArg },
    required: ['query'],
  };
};

export function registerSearchTools() {
  const inputSchema = searchSchema(fileToolsEnabled());
  return [
    {
      name: 'search_code',
      description: 'Ranked search over the indexed repos. It combines keyword (BM25), exact symbol-name and exact-phrase matches, and semantic (embedding) similarity, and groups results by file with the best matching code first (maxResults counts files, or chunks under the v2 ranking). Start here for most questions. Put any names you know verbatim in the query (function, class, table, config key, error text); they carry the most weight. For every occurrence of a text or regex use grep_code. For one exact symbol or string use search_exact. For a plain-words concept question with no names use search_semantic. Needs the embedder.',
      inputSchema: searchSchema(fileToolsEnabled(), 'Results shown (files, or chunks under the v2 ranking); default 10, max 50'),
    },
    {
      name: 'search_semantic',
      description: "Embedding similarity only; results grouped by file. Best for a concept question in plain words when you know no names ('where are failed payments retried?'). Weak on exact identifiers: use search_exact or grep_code for those. Needs the embedder.",
      inputSchema,
    },
    {
      name: 'search_exact',
      description: "Keyword search (BM25), led by exact symbol-name and exact-phrase hits; results grouped by file. Best when you know an identifier, error message, config key or path. Identifiers are split on camelCase and snake_case, so getUserById also matches 'get user by id'. Works without the embedder.",
      inputSchema,
    },
    {
      name: 'get_code_snippet',
      description: 'Fetch the source code for one entity by qualified name. Pass either id="repo::path/to/file::entity" or the separate repo/file/entity fields. Returns just that symbol — far cheaper than reading the whole file.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          id: { type: 'string', minLength: 1, description: 'Qualified id "repo::filePath::entity" (or "repo::filePath" for a whole file)' },
          repo: { type: 'string', minLength: 1, description: 'Repository name (alternative to id)' },
          file: { type: 'string', minLength: 1, description: 'File path relative to repo root (alternative to id)' },
          entity: { type: 'string', minLength: 1, description: 'Entity name (optional; with repo/file)' },
        },
      },
    },
  ];
}

// Validation always uses the full schema: with the flag off the filters are
// honoured when sent, just not listed. Only search_code's holds the unlisted
// `ranking`; the other two reject it in handleSearchTool.
const FULL_SCHEMAS = new Map(registerSearchTools().map((t) => [t.name, (t.name === 'get_code_snippet' ? t.inputSchema : searchSchema(true)) as InputSchema]));
const fullSearch = searchSchema(true);
FULL_SCHEMAS.set('search_code', {
  ...fullSearch,
  properties: { ...fullSearch.properties, ranking: { type: 'string', enum: Object.keys(RANKING_PROFILES) } },
} as InputSchema);

/** The permalink of each chunk (null: no GitHub clone), at the commit its repo was indexed at, else the clone's HEAD. */
async function linkLines(ctx: ServerContext, retriever: object | null, chunks: Array<{ repoName: string; filePath: string; startLine?: number; endLine?: number }>): Promise<(string | null)[]> {
  const root = sourcesRoot(ctx);
  if (!root) return chunks.map(() => null);
  const repos = [...new Set(chunks.map((c) => c.repoName))];
  const ids = new Map<string, RepoIdentity | null>(await Promise.all(repos.map(async (r) => [r, await repoIdentity(root, r)] as const)));
  const indexed = retriever ? await indexedCommits(ctx, retriever, repos.filter((r) => ids.get(r))) : new Map<string, string | null>();
  return chunks.map((c) => {
    const id = ids.get(c.repoName);
    return id ? permalink(id, c.filePath, c.startLine, c.endLine, indexed.get(c.repoName) ?? id.commit) : null;
  });
}
type FileChunks = { repoName: string; filePath: string; score: number; chunks: ScoredChunk[] };

/** The files of a ranked chunk list in order of first appearance, each scored by its first (best-ranked) chunk. */
function filesOf(chunks: ScoredChunk[]): FileChunks[] {
  const files = new Map<string, FileChunks>();
  for (const sc of chunks) {
    const { repoName, filePath } = sc.chunk;
    const key = `${repoName}::${filePath}`;
    const file = files.get(key);
    if (file) file.chunks.push(sc);
    else files.set(key, { repoName, filePath, score: sc.score, chunks: [sc] });
  }
  return [...files.values()];
}

/** The leading files whose best chunks fit `maxTokens`; the first is always kept. */
function withinBudget(files: FileChunks[], maxTokens: number): FileChunks[] {
  let total = 0;
  const over = files.findIndex((f, i) => (total += f.chunks[0].chunk.tokens) > maxTokens && i > 0);
  return over < 0 ? files : files.slice(0, over);
}

const ALSO_SHOWN = 3;
/** Repos named at most for an empty answer to say what it searched of each. */
const COVERAGE_REPOS = 5;

/** The full text of an unexpected failure goes to the log only, redacted. */
function logFailure(tool: string, err: unknown): void {
  getComponentLogger('code-search-mcp').error(`${tool}: ${redact(err instanceof Error ? err.message : String(err)).text}`);
}
const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** A grouped search answer in parts: the summary line, why it is cut short, the notes and one block per file. */
export interface SearchAnswer {
  summary: string;
  truncation: string[];
  notes: string[];
  files: Array<{ repoName: string; text: string }>;
}

/**
 * The parts of a search answer over ranked files (`chunks` best first). A
 * detailed block is the best chunk's code and up to 3 more line ranges; a
 * concise one is the heading and that chunk's first non-blank line.
 */
export function renderFiles(input: {
  query: string;
  files: FileChunks[];
  /** The permalink of each file's best chunk, in file order. */
  links?: (string | null)[];
  notes?: string[];
  /** Files the token budget left out. */
  overBudget?: number;
  maxTokens: number;
  concise?: boolean;
}): SearchAnswer {
  const matching = input.files.reduce((n, f) => n + f.chunks.length, 0);
  const over = input.overBudget ?? 0;
  const files = input.files.map((file, i) => {
    const [best, ...others] = file.chunks;
    const c = best.chunk;
    const heading = `### ${i + 1}. ${oneLine(file.repoName)}/${oneLine(file.filePath)} (score ${file.score.toFixed(3)}; ${count(file.chunks.length, 'matching chunk')})`;
    if (input.concise) {
      const first = c.content.split('\n').find((line) => line.trim()) ?? '';
      return { repoName: file.repoName, text: [heading, inlineCode(oneLine(first.trim(), 160))].filter(Boolean).join('\n') };
    }
    const range = (chunk: ScoredChunk['chunk']) =>
      `lines ${chunk.startLine}–${chunk.endLine}${chunk.entityName ? ` · ${oneLine(chunk.entityName)}` : ''}`;
    const link = input.links?.[i];
    const also = others.slice(0, ALSO_SHOWN).map((sc) => range(sc.chunk)).join('; ');
    const lines = [heading, ...(link ? [link] : []), range(c), fence(c.content, c.language), ...(also ? [`also matches: ${also}`] : [])];
    return { repoName: file.repoName, text: lines.join('\n') };
  });
  return {
    summary: `Found ${count(files.length, 'file')} (${count(matching, 'matching chunk')}) for "${oneLine(input.query)}"`,
    truncation: over
      ? [`${count(over, 'more file')} not shown (answer cut at ${input.maxTokens.toLocaleString('en-US')} tokens; lower maxResults or narrow with repos, paths or languages)`]
      : [],
    notes: input.notes ?? [],
    files,
  };
}

/** Metric `mode` label per tool — the same values InProcessBackend records. */
const METRIC_MODE: Record<string, string> = { search_code: 'hybrid', search_semantic: 'vector', search_exact: 'bm25' };

export async function handleSearchTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
): Promise<ToolResult | null> {
  const schema = FULL_SCHEMAS.get(name);
  if (!schema) return null;
  // `ranking` is honoured when sent and never listed: it picks a fixed profile of search_code.
  const ranking = args.ranking as RankingProfile | undefined | null;
  if (ranking !== undefined && ranking !== null && name !== 'get_code_snippet') {
    if (name !== 'search_code') return toolError(`${name}: ranking applies only to search_code.`);
    const profiles = Object.keys(RANKING_PROFILES);
    if (!profiles.includes(ranking)) return toolError(`${name}: ranking must be one of ${profiles.join(', ')}.`);
  }
  const invalid = validateArgs(schema, args);
  if (invalid) return toolError(`${name}: ${invalid}`);

  // get_code_snippet reads the vector store, else the repo's chunk file —
  // embedder-independent, so it doesn't gate on ctx.indexReady.
  if (name === 'get_code_snippet') return await handleGetCodeSnippet(args, ctx);

  // BM25 needs no embeddings, so search_exact serves whatever the index already
  // holds; the vector modes wait for the index to finish.
  if (!ctx.indexReady && name !== 'search_exact') {
    if (ctx.indexing?.status === 'error') return toolError(failedRunText(name));
    return toolError(`${name}: Index not ready: indexing is still running or has not completed. Check index_status for progress.`);
  }

  const query = args.query as string;
  const maxResults = (args.maxResults as number | undefined) ?? 10;
  const repos = args.repos === undefined || args.repos === null ? undefined : repoList(args.repos);
  if (repos?.length === 0) return toolError(`${name}: "repos" must name at least one repo.`);
  const languages = args.languages === undefined || args.languages === null ? undefined : nameList(args.languages);
  if (languages?.length === 0) return toolError(`${name}: "languages" must name at least one language.`);
  const paths = args.paths === undefined || args.paths === null ? undefined : Array.isArray(args.paths) ? (args.paths as string[]) : [args.paths as string];
  const filter = languages || paths ? buildSearchFilter(languages, paths, query) : { notes: [], label: '' };
  if ('error' in filter) return toolError(`${name}: ${filter.error}`);
  if ('empty' in filter) return toolText(filter.empty);
  const modeMap: Record<string, RetrievalMode> = {
    search_code: 'vector+bm25+graph',
    search_semantic: 'vector',
    search_exact: 'bm25',
  };

  const started = Date.now();
  let outcome: 'ok' | 'error' = 'ok';
  try {
    // Names as indexed folders; unknown ones beside known ones go on `missing:` lines.
    const named = repos ? await indexedFolders(ctx, repos) : null;
    if (named && 'error' in named) return toolError(`${name}: ${named.error}`);
    const folders = named && 'folders' in named ? named.folders : repos;
    const missing = named && 'folders' in named ? named.missing : [];
    const retriever = await getRetriever(ctx.projectName, resolvedKnowledgeConfig(), { keywordOnly: name === 'search_exact' });
    // A search tool returns a fixed COUNT of results; the config token budget
    // is for LLM-context packing and would truncate below maxResults. Give maxResults room to bind while
    // still bounding a pathological all-huge-chunks payload.
    const maxTokens = maxResults * 4000;
    // search_code counts what its ranking ranks (chunks under v2, else files).
    // The others count files: a file holds up to MAX_CHUNKS_PER_FILE chunks
    // (2 by default), so that many times as many are asked for, and the budget
    // is applied per file below.
    const perFile = name === 'search_code' ? 1 : Math.max(2, MAX_CHUNKS_PER_FILE);
    const result = await retriever.retrieve(query, {
      maxChunks: maxResults * perFile,
      maxTokens: maxTokens * perFile,
      repoFilter: folders,
      ...(filter.where ? { filter: filter.where } : {}),
      ...(ranking ? { ranking } : {}),
      mode: modeMap[name],
    });

    // File ranking already counted and budgeted its files; a chunk list is
    // grouped here (and under v2 was budgeted by the retriever).
    const found = result.files ?? filesOf(result.chunks);
    const wanted = result.files ? found : found.slice(0, maxResults);
    const files = perFile > 1 ? withinBudget(wanted, maxTokens) : wanted;
    const concise = args.response_format === 'concise';
    const shown = files.map((f) => f.repoName);

    if (files.length === 0) {
      const unembedded = name === 'search_exact' ? null : await noEmbeddingsText(name, ctx, retriever);
      if (unembedded) return toolError(unembedded);
      const summary = `No results found for "${oneLine(query)}"${filter.label ? ` (filters: ${filter.label})` : ''}${ctx.indexReady ? '' : ' (indexing has not completed — check index_status)'}`;
      const coverage = folders && folders.length <= COVERAGE_REPOS ? await repoCoverage(ctx, folders, 'search') : await allReposSummary(ctx, folders);
      const head = header({ summary, truncated: truncatedLine(), coverage, missing });
      return toolText([head, filter.notes.join('\n')].filter(Boolean).join('\n\n'));
    }

    const answer = renderFiles({
      query,
      files,
      links: concise ? undefined : await linkLines(ctx, retriever, files.map((f) => f.chunks[0].chunk)),
      notes: filter.notes,
      overBudget: (result.filesOverBudget ?? 0) + wanted.length - files.length,
      maxTokens,
      concise,
    });
    const cut = [...answer.truncation, ...(files.length === maxResults ? [`more files exist (maxResults ${maxResults}; raise it, up to 50)`] : [])];
    const perRepo = new Map<string, number>();
    for (const repo of shown) perRepo.set(repo, (perRepo.get(repo) ?? 0) + 1);
    const commits = new Map<string, string>();
    for (const [repo, sha] of await indexedCommits(ctx, retriever, perRepo.keys())) if (sha) commits.set(repo, sha);
    const stale = ((await quarantinedOrNull(ctx.projectName, resolvedKnowledgeConfig())) ?? []).map((q) => q.repo).filter((r) => perRepo.has(r));
    const head = header({
      summary: answer.summary,
      truncated: cut.length ? `truncated: yes, ${cut.join('; ')}` : truncatedLine(),
      repos: reposLine(perRepo, { label: 'repos (shown)', commits }),
      coverage: stale.length ? await repoCoverage(ctx, stale, 'search') : [],
      missing,
    });
    const text = [head, answer.notes.join('\n'), ...answer.files.map((f) => f.text)].filter(Boolean).join('\n\n');
    return toolText(capAnswer(text, ANSWER_MAX_TOK4, newAnswer(), 'lower maxResults or use response_format "concise"'));
  } catch (err) {
    outcome = 'error';
    metrics.errors.inc({ kind: 'search' });
    logFailure(name, err);
    return toolError(await embeddingErrorText(name, ctx, err) ?? internalErrorText(name, 'E_SEARCH'));
  } finally {
    const mode = METRIC_MODE[name];
    metrics.queriesTotal.inc({ mode, outcome });
    metrics.queryDuration.observe((Date.now() - started) / 1000, { mode });
  }
}

/** `entity` names this chunk: its own name, or `Class.member` for a member. */
function namesEntity(c: { entityName?: string; parentEntity?: string }, entity: string): boolean {
  return c.entityName === entity || (!!c.parentEntity && `${c.parentEntity}.${c.entityName}` === entity);
}

type EntityChunk = { repoName: string; filePath: string; entityName?: string; startLine?: number; endLine?: number; language?: string; content: string };

/**
 * The chunks of one entity, at most 5, by start line: the vector store, else
 * the repo's chunk file. `file`'s own come first (all of them without
 * `entity`); when it has none, `entity` anywhere in the repo.
 */
export async function lookupEntityChunks(ctx: ServerContext, repo: string, file: string | undefined, entity: string | undefined): Promise<EntityChunk[]> {
  // Primary: indexed lookup in the vector store (scalar indexes on
  // repoName/filePath/entityName) — one bounded query instead of streaming
  // the repo's chunk file per call (a GridFS download on remote backends).
  // The retriever is cached + generation-invalidated.
  const esc = (v: string) => v.replace(/'/g, "''");
  let matches: EntityChunk[] = [];
  try {
    const store = (await getRetriever(ctx.projectName, resolvedKnowledgeConfig(), { keywordOnly: true })).vectorStore;
    let scored = file === undefined ? [] : await store.getChunksByEntity([
      { repoName: repo, filePath: file, ...(entity ? { entityName: entity } : {}) },
    ]);
    // Entity may live in a differently-named file — match by entity within repo.
    if (scored.length === 0 && entity) {
      scored = await store.searchByEntityName([entity], 5, `repoName = '${esc(repo)}'`);
    }
    matches = scored.slice(0, 5).map((sc) => sc.chunk);
  } catch { /* vector store unavailable — fall through to the chunk file */ }

  // Fallback for indexes that are built but not yet embedded (empty Lance
  // table): stream the repo's chunk file with early-exit through the blob port.
  if (matches.length === 0) {
    const inRepo = (match: (c: EntityChunk) => boolean) =>
      findChunksInProject(ctx.projectName, (c) => c.repoName === repo && match(c), 5, resolvedKnowledgeConfig(), repo);
    if (file !== undefined) matches = await inRepo((c) => c.filePath === file && (!entity || namesEntity(c, entity)));
    if (matches.length === 0 && entity) matches = await inRepo((c) => namesEntity(c, entity));
  }

  return matches.sort((a, b) => (a.startLine ?? 0) - (b.startLine ?? 0));
}

/** Fetch source for one entity by qualified name. */
async function handleGetCodeSnippet(
  args: Record<string, unknown>,
  ctx: ServerContext,
): Promise<ToolResult> {
  let repo = args.repo as string | undefined;
  let file = args.file as string | undefined;
  let entity = args.entity as string | undefined;

  if (typeof args.id === 'string') {
    const parts = (args.id as string).split('::');
    repo = parts[0];
    if (parts.length >= 3) { file = parts[1]; entity = parts.slice(2).join('::'); }
    else if (parts.length === 2) { file = parts[1]; }
  }
  if (!repo || !file) {
    return toolError('get_code_snippet: provide id="repo::file::entity" or repo + file (entity optional).');
  }

  try {
    const found = await indexedRepo(ctx, repo);
    if ('error' in found) return toolError(`get_code_snippet: ${found.error}`);
    repo = found.folder;
    const matches = await lookupEntityChunks(ctx, repo, file, entity);
    if (matches.length === 0) {
      const why = await fileCoverage(ctx, found, file);
      const coverage = why ? [why] : await repoCoverage(ctx, [repo], 'search');
      return toolText(header({ summary: `No snippet found for ${repo}::${file}${entity ? `::${entity}` : ''}`, coverage }));
    }

    matches.sort((a, b) => (a.startLine ?? 0) - (b.startLine ?? 0));
    const retriever = await getRetriever(ctx.projectName, resolvedKnowledgeConfig(), { keywordOnly: true }).catch(() => null);
    const links = await linkLines(ctx, retriever, matches);
    const sha = retriever ? (await indexedCommits(ctx, retriever, [repo])).get(repo) : null;
    const date = sha && found.path ? await commitDateAt(found.path, sha) : null;
    const blocks = matches.map((c, i) => [
      `### ${oneLine(c.repoName)}/${oneLine(c.filePath)}:${c.startLine}-${c.endLine}${c.entityName ? ` — ${oneLine(c.entityName)}` : ''}`,
      ...(links[i] ? [links[i]] : []),
      fence(c.content, c.language),
    ].join('\n'));
    const commit = sha ? [`Commit: ${sha}${date ? ` · ${date}` : ''} (search)`] : [];
    const held = (await quarantinedOrNull(ctx.projectName, resolvedKnowledgeConfig()))?.some((q) => q.repo === repo);
    if (held) commit.push(...(await repoCoverage(ctx, [repo], 'search')).map((line) => `coverage: ${oneLine(line)}`));
    return toolText(capAnswer([commit.join('\n'), ...blocks].filter(Boolean).join('\n\n'), ANSWER_MAX_TOK4, newAnswer(), 'read the file with read_file'));
  } catch (err) {
    logFailure('get_code_snippet', err);
    return toolError(internalErrorText('get_code_snippet', 'E_INDEX_READ'));
  }
}
