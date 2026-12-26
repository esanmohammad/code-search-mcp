/**
 * Index tools — index_status.
 */

import type { ServerContext } from '../server.js';
import { indexRollup, indexedRepo } from './coverage.js';
import { sourcesRoot } from './files.js';
import { textCommits } from './grep.js';
import { ANSWER_MAX_TOK4, capAnswer, internalErrorText, oneLine, truncatedLine } from './output.js';
import { newAnswer } from './untrusted.js';
import { quarantinedOrNull } from './quarantine.js';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import { KnowledgeIndexer, getBlobStore, getGraphStore, inventoryEnabled, readInventoryStatus } from '@esankhan3/anvil-knowledge-core';
import type { VectorIndexHealth } from '@esankhan3/anvil-knowledge-core';
import { toolError, toolText, validateArgs, type ToolResult } from './validate.js';
import { mismatchLine } from './embedding-errors.js';
import { repoIdentity } from '../repo-identity.js';
import { redact } from '../history/redact.js';
import { commitIndexStatus } from '../history/commit-index.js';
import { gbText, historyDays, historyOn, migrateStatePath, readMigrateState, windowStart, type MigrateState } from '../history/store.js';
import { getComponentLogger } from '../observability/logger.js';

/** Rows each of index_status's lists shows at most. */
const LIST_ROWS = 50;

/** One-line summary of the writer's vector-index record. */
function describeVectorIndex(v: VectorIndexHealth | undefined): string {
  if (!v) return 'none (flat scan — table below the index threshold or not yet indexed)';
  const parts = [`${v.indexType ?? 'unknown'}, ${v.numPartitions ?? '?'} partitions`];
  parts.push(
    v.trainedRows
      ? `trained on ${v.trainedRows.toLocaleString()} rows at ${v.trainedAt}, +${v.rowsAddedSinceTrain.toLocaleString()} since (${Math.round((v.rowsAddedSinceTrain / v.trainedRows) * 100)}%)`
      : 'training untracked (retrains on the next writer run)',
  );
  parts.push(`${(v.numUnindexedRows ?? 0).toLocaleString()} unindexed rows`);
  if (v.nprobes) {
    parts.push(`${v.nprobes} probes per query (recall@10 ${v.calibratedRecall?.toFixed(3)} on ${v.calibrationQueries} query-like probes)`);
  }
  if (v.retrainStartedAt) parts.push(`retrain started ${v.retrainStartedAt} has not completed`);
  if (v.lastError) parts.push(`last error: ${v.lastError}`);
  return parts.join('; ');
}

const INDEX_TOOL = {
  name: 'index_status',
  description: `Index stats: chunk count, embedding provider, last indexed time, vector-index health, and the repos with 0 chunks, quarantined or with a capped code graph (${LIST_ROWS} of each at most). With repo: what each index holds of that repo.`,
  inputSchema: {
    type: 'object' as const,
    properties: { repo: { type: 'string', minLength: 1, description: 'One repo\'s coverage: name, org/name, github.com/org/name, or an <org>__<repo> folder name' } },
  },
};

export function registerIndexTools() {
  return [INDEX_TOOL];
}

/** `s` seconds as "3h 05m" / "12m" / "40s". */
export function staleFor(s: number): string {
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

const n = (v: number): string => v.toLocaleString('en-US');

/** A counted list of at most LIST_ROWS rows; nothing for an empty one. */
function section(title: string, rows: string[]): string[] {
  if (rows.length === 0) return [];
  const more = rows.length - LIST_ROWS;
  return [
    `## ${title}`,
    truncatedLine(more > 0 ? { what: `${n(more)} more repos`, limit: `${LIST_ROWS} rows per list`, how: 'index_status repo=<name> shows one repo' } : undefined),
    ...rows.slice(0, LIST_ROWS).map((row) => `- ${oneLine(row, 300)}`),
    '',
  ];
}

/** Failing repos the History line names. */
const FAILING_NAMED = 3;

function migrationPart(state: MigrateState): string {
  const { failing, pauseReason } = state;
  const names = failing.slice(0, FAILING_NAMED).map((f) => f.folder).join(', ') + (failing.length > FAILING_NAMED ? ', …' : '');
  return [
    `migration: ${n(state.migratedThisCycle)} this cycle`,
    ...(failing.length ? [`${n(failing.length)} failing (${names})`] : []),
    ...(pauseReason ? [`paused: ${pauseReason}${pauseReason === 'disk' ? ` (${gbText(state.freeBytes)} GB free, needs ${gbText(state.needBytes)} GB)` : ''}`] : []),
  ].join(', ');
}

/** The history store and the commit index in one line; null with history off. */
async function historyLine(): Promise<string | null> {
  if (!historyOn()) return null;
  const state = await readMigrateState(migrateStatePath());
  const index = await commitIndexStatus().catch(() => undefined);
  const commits = index === undefined ? 'unavailable' : index === null ? 'not built yet'
    : `${n(index.commits)} commits, last sync ${index.lastSyncAt ?? 'never'}, last error ${index.lastError ? oneLine(redact(index.lastError).text, 200) : 'none'}`;
  return oneLine([
    `History: window since ${windowStart(new Date(), historyDays()!).toISOString().slice(0, 10)}`,
    // The totals are counted at the end of a sync run.
    ...(state?.lastRun ? [`${n(state.totals.ready)} of ${n(state.totals.ready + state.totals.pending)} repos ready, ${n(state.totals.pending)} pending`
      + (state.totals.empty ? ` (${n(state.totals.empty)} empty repos have no commits and are not counted)` : '')] : []),
    state ? migrationPart(state) : 'migration: no sync run yet',
    `commit index: ${commits}`,
  ].join(' · '), 1_000);
}

/** The dependency inventory and ownership records in one line. */
async function inventoryLine(ctx: ServerContext): Promise<string> {
  if (!inventoryEnabled()) return 'Inventory: off';
  const s = await readInventoryStatus(getBlobStore(ctx.projectName, resolvedKnowledgeConfig()));
  const failed = s?.lastError ? `${oneLine(s.lastError.reason, 200)} at ${s.lastError.at}` : 'none';
  if (!s?.builtAt) return `Inventory: not built yet${s?.lastError ? ` · last build error: ${failed}` : ''}`;
  return `Inventory: dependencies for ${n(s.withDeps ?? 0)} of ${n(s.withManifest ?? 0)} repos with a supported manifest; ownership for ${n(s.withOwners ?? 0)} of ${n(s.repoCount ?? 0)} repos`
    + ` · built ${s.builtAt} · ${n(s.problemRepos ?? 0)} with problems · last build error: ${failed}`;
}

async function overview(ctx: ServerContext): Promise<string> {
  const stats = await new KnowledgeIndexer().getStats(ctx.projectName, resolvedKnowledgeConfig());
  const graph = (await indexRollup(ctx))?.graph;
  const quarantined = await quarantinedOrNull(ctx.projectName, resolvedKnowledgeConfig());
  const empty = stats.repos.filter((r) => r.chunkCount === 0).map((r) => r.name).sort();
  const capped = graph?.capped ?? [];
  const history = await historyLine();
  const inventory = await inventoryLine(ctx);
  const mismatch = await mismatchLine(ctx);

  return [
    `# Index Status: ${ctx.projectName}`,
    '',
    `- **Chunks:** ${n(stats.totalChunks)}`,
    `- **Embedding provider:** ${stats.embeddingProvider}`,
    ...(mismatch ? [mismatch] : []),
    `- **Last indexed:** ${stats.lastIndexed || 'never'}`,
    `- **Repos:** ${stats.repos.length}`,
    `- **Vector index:** ${describeVectorIndex(stats.vectorIndex)}`,
    ...(graph?.currentRepos !== undefined ? [`Graph: ${n(graph.currentRepos)} of ${n(stats.repos.length)} repos at build version ${graph.buildVersion}`] : []),
    ...(history ? [history] : []),
    inventory,
    '',
    ...section(`Repos with 0 search chunks (${n(empty.length)})`, empty),
    ...(quarantined === null
      ? ['## Quarantined repos: unknown (the side index manifest could not be read)', '']
      : section(`Quarantined repos (${quarantined.length}): stale, their latest changes failed index verification`, quarantined.map((q) =>
        `${q.repo}: stale for ${staleFor(q.staleForSeconds)} (since ${q.since}), held at ${q.lastGoodCommit ? `commit ${q.lastGoodCommit.slice(0, 12)}` : 'no published rows'}; ${q.failures} failed runs; ${q.reason}`))),
    ...section(`Repos with a capped graph (${n(capped.length)})`, capped.map((c) => `${c.repo}: ${n(c.graphedFiles)} of ${n(c.sourceFiles)} source files`)),
  ].join('\n').trimEnd();
}

interface RepoMeta { lastIndexedSha?: string; lastIndexedAt?: string; files?: Record<string, unknown>; graphVersion?: number }

/** The graph line of one repo; 'none' without a graph of it. */
async function graphLine(ctx: ServerContext, repo: string, version: number | undefined): Promise<string> {
  const store = await getGraphStore(ctx.projectName, resolvedKnowledgeConfig());
  const sha = store?.repoCommits([repo]).get(repo);
  const coverage = store?.repoCoverage([repo]).get(repo);
  if (!sha && !coverage) return 'graph: none';
  return ['graph: ' + (sha?.slice(0, 12) ?? 'unknown commit'),
    ...(coverage ? [`${n(coverage.graphedFiles)} of ${n(coverage.sourceFiles)} source files graphed (cap ${n(coverage.cap)})`] : []),
    ...(version !== undefined ? [`build version ${version}`] : []),
  ].join(' · ');
}

/** What each index holds of one repo. An index that cannot be read says "unknown". */
async function repoStatus(ctx: ServerContext, input: string): Promise<ToolResult> {
  const repo = await indexedRepo(ctx, input);
  if ('error' in repo) return toolError(`index_status: ${repo.error}`);
  const { folder } = repo;
  const config = resolvedKnowledgeConfig();
  const root = sourcesRoot(ctx);
  const [rollup, meta, quarantined, id, text] = await Promise.all([
    indexRollup(ctx),
    getBlobStore(ctx.projectName, config).getJson<RepoMeta>(`${folder}/index_meta.json`).catch(() => null),
    quarantinedOrNull(ctx.projectName, config),
    root ? repoIdentity(root, folder) : null,
    textCommits().catch(() => undefined),
  ]);
  const chunks = rollup?.repos?.find((r) => r.name === folder)?.chunkCount;
  const search = meta?.lastIndexedSha
    ? [meta.lastIndexedSha.slice(0, 12), meta.lastIndexedAt, chunks === undefined ? null : `${n(chunks)} chunks`, meta.files ? `${n(Object.keys(meta.files).length)} files` : null].filter(Boolean).join(' · ')
    : chunks === 0 ? 'none (0 chunks: nothing indexed)' : 'none';
  const held = quarantined?.find((q) => q.repo === folder);
  return toolText([
    `# Index coverage: ${id ? `${id.org}/${id.repo} (folder ${folder})` : folder}`,
    `search: ${search}`,
    ...(text === null ? [] : [`text: ${text === undefined ? 'unknown' : text.get(folder)?.slice(0, 12) || 'none'}`]),
    await graphLine(ctx, folder, meta?.graphVersion).catch(() => 'graph: unknown'),
    `quarantine: ${quarantined === null ? 'unknown' : held ? `stale since ${held.since} (${held.failures} failed runs; ${held.reason})` : 'none'}`,
  ].map((line) => oneLine(line, 400)).join('\n'));
}

export async function handleIndexTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
): Promise<ToolResult | null> {
  if (name !== INDEX_TOOL.name) return null;
  const invalid = validateArgs(INDEX_TOOL.inputSchema, args);
  if (invalid) return toolError(`${name}: ${invalid}`);

  try {
    if (typeof args.repo === 'string') return await repoStatus(ctx, args.repo);
    return toolText(capAnswer(await overview(ctx), ANSWER_MAX_TOK4, newAnswer(), 'use repo for one repo'));
  } catch (err) {
    getComponentLogger('code-search-mcp').error(`${name}: ${redact(err instanceof Error ? err.message : String(err)).text}`);
    return toolError(internalErrorText(name, 'E_INDEX_READ'));
  }
}
