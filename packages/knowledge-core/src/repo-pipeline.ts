/**
 * Per-repo indexing pipeline: chunk + AST graph + workspace detection for ONE
 * repo. Extracted so it can run either in the main thread or in a worker_thread
 * (index-worker.ts). Imports only the light, CPU-side modules (chunker, AST
 * builder, workspace, git-diff, tree-sitter) — deliberately NOT the vector
 * store / agent-core, so a worker stays lean and doesn't load native LanceDB.
 *
 * Chunks are streamed to a per-repo shard on disk; only the small per-repo
 * graph + metadata cross the worker boundary (never the chunks themselves).
 */

import { mkdirSync, rmSync } from 'node:fs';
import { exec, execFile, execFileSync, execSync } from 'node:child_process';
import { promisify } from 'node:util';
import { basename, join } from 'node:path';
import { chunkRepo, chunkChangedFiles, CHUNK_ID_VERSION } from './chunker.js';
import { SOURCE_SET_VERSION, isJsResolveConfig } from './file-walker.js';
import {
  buildAstGraph, incrementalGraphUpdate, generateGraphReport, graphMaxFilesFor, GRAPH_BUILD_VERSION,
} from './ast-graph-builder.js';
import { detectWorkspace } from './workspace-detector.js';
import {
  getAllChanges,
  getChangedFilesList,
  getDeletedFilesList,
  getWorkingTreeState,
  diffWorkingTreeStates,
} from './git-diff.js';
import type { WorkingTreeState } from './git-diff.js';
import { createChunkWriter } from './chunks-io.js';
import { FsBlobStore } from './storage/fs-blob-store.js';
import { resolveStorage } from './storage/resolve.js';
import type { BlobStorePort } from './storage/ports.js';
import { initTreeSitter } from './tree-sitter-parser.js';
// Type-only (erased at runtime — keeps the worker lean): from the package barrel.
import type { FileIndexEntry, WorkspaceMap, WorkspacePackage, GraphifyOutput, RepoCoverage } from '@esankhan3/anvil-knowledge-core';
import { extractCrossRepoSignals } from './cross-repo-detector.js';
import { inventoryEnabled } from './inventory/flag.js';
import { persistInventory, type InventoryMetaFields } from './inventory/run-extraction.js';
import type { KnowledgeConfig, KnowledgeStorageConfig } from './config.js';

export interface RepoIndexMeta {
  lastIndexedSha: string;
  /** Indexed while the repo had no commits (`lastIndexedSha` is then empty). */
  emptyRepo?: true;
  lastIndexedAt: string;
  chunkCount: number;
  embeddingProvider: string;
  /** Embedding model + dimensions the repo's vectors were written with (set at
   *  embed time); a retriever with a different vector space refuses to open. */
  embeddingModel?: string;
  embeddingDimensions?: number;
  files?: Record<string, FileIndexEntry>;
  /** Serializable workspace packages (WorkspaceMap holds Maps, which don't
   *  survive JSON) — rehydrated for cross-repo correlation on skipped repos. */
  workspacePackages?: WorkspacePackage[];
  /** Uncommitted state indexed alongside `lastIndexedSha` (local checkouts):
   *  path → content hash of every file differing from HEAD. */
  workingTree?: WorkingTreeState;
  /** Chunk-id scheme + boundary rules the repo's chunks were written with
   *  ({@link CHUNK_ID_VERSION}); absent before v2. Any other value → the repo
   *  is re-chunked from scratch. */
  chunkIdVersion?: number;
  /** Set of indexable files the repo was last fully walked under
   *  ({@link SOURCE_SET_VERSION}); absent = 1. Any other value → the next
   *  update walks the whole repo once (content-hash cache kept), so files that
   *  became indexable without being edited are picked up. */
  sourceSetVersion?: number;
  /** Formats of the stored `deps.json` / `owners.json` (CODE_SEARCH_INVENTORY=1);
   *  absent or older → the records are extracted again. */
  depsVersion?: number;
  ownersVersion?: number;
  /** sha1 of both records without their commit and timestamps: an unchanged
   *  digest leaves inventory.sqlite as it is. */
  inventoryDigest?: string;
  /** {@link GRAPH_BUILD_VERSION} the stored graph was built by; absent = 1. */
  graphVersion?: number;
  /** The source-file cap the stored graph was built under, and the source files its walk found. */
  graphCap?: number;
  graphSourceFiles?: number;
  /** The source files that build found and graphed, under that cap. */
  graphCoverage?: RepoCoverage;
  /** Set once the repo was indexed skipping symbolic links: nothing stored was read through one. */
  symlinkSafe?: 1;
}

export type RepoGraphMeta = Pick<RepoIndexMeta, 'graphVersion' | 'graphCap' | 'graphSourceFiles' | 'graphCoverage'>;

/** The stored graph needs a rebuild even with current chunks: another build
 *  version, or another file cap than the one that cut it (or now would). */
export function isGraphStale(meta: RepoIndexMeta, cap: number): boolean {
  if (meta.graphVersion !== GRAPH_BUILD_VERSION) return true;
  return meta.graphCap !== cap && (meta.graphSourceFiles ?? 0) > Math.min(meta.graphCap ?? cap, cap);
}

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

/** Whether git tracks a symbolic link in the checkout; true when git cannot say. */
export async function tracksSymlinks(repoPath: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '-s'], {
      cwd: repoPath, encoding: 'utf-8', timeout: 30_000, maxBuffer: 256 * 1024 * 1024,
    });
    return /^120000 /m.test(stdout);
  } catch {
    return true;
  }
}

/** Whether the commits since `since` touched a file the import resolver reads
 *  (the source diff leaves most of them out); true when git cannot say. */
function resolverConfigChanged(repoPath: string, since: string): boolean {
  try {
    const out = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', since, 'HEAD'], {
      cwd: repoPath, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, maxBuffer: 64 * 1024 * 1024,
    });
    return out.split('\0').some((p) => isJsResolveConfig(basename(p)) || /(^|\/)\.meteor\/release$/.test(p));
  } catch {
    return true;
  }
}

export function getRepoSha(repoPath: string): string | null {
  try {
    return execSync('git rev-parse HEAD', { cwd: repoPath, stdio: 'pipe', encoding: 'utf-8', timeout: 5000 }).trim();
  } catch {
    return null;
  }
}

/** {@link getRepoSha} without blocking the event loop. */
export async function getRepoShaAsync(repoPath: string): Promise<string | null> {
  try {
    return (await execAsync('git rev-parse HEAD', { cwd: repoPath, encoding: 'utf-8', timeout: 5000 })).stdout.trim();
  } catch {
    return null;
  }
}

/** Whether the checkout has no commits at all: git lists none and warns of
 *  nothing (a broken ref only warns). False when git fails. */
export async function isEmptyRepoAsync(repoPath: string): Promise<boolean> {
  try {
    const { stdout, stderr } = await execAsync('git rev-list -n 1 --all', { cwd: repoPath, encoding: 'utf-8', timeout: 5000 });
    return !stdout.trim() && !stderr.trim();
  } catch {
    return false;
  }
}

/** Whether a REMOTE repo has no refs at all; false when git fails. */
export async function isEmptyRemoteAsync(cloneUrl: string): Promise<boolean> {
  try {
    const { stdout } = await execAsync(`git ls-remote ${JSON.stringify(cloneUrl)}`, { encoding: 'utf-8', timeout: 30_000 });
    return !stdout.trim();
  } catch {
    return false;
  }
}

/** HEAD sha of a REMOTE repo without cloning (`git ls-remote`) — lets the
 *  writer skip unchanged repos before paying for a clone (the k8s CronJob
 *  writer has no persistent clones; most repos are unchanged most cycles). */
export function getRemoteSha(cloneUrl: string): string | null {
  try {
    const out = execSync(`git ls-remote ${JSON.stringify(cloneUrl)} HEAD`, {
      stdio: 'pipe', encoding: 'utf-8', timeout: 30_000,
    });
    const sha = out.split(/\s/)[0]?.trim();
    return sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/** {@link getRemoteSha} without blocking the event loop. */
export async function getRemoteShaAsync(cloneUrl: string): Promise<string | null> {
  try {
    const { stdout } = await execAsync(`git ls-remote ${JSON.stringify(cloneUrl)} HEAD`, { encoding: 'utf-8', timeout: 30_000 });
    const sha = stdout.split(/\s/)[0]?.trim();
    return sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export async function readRepoIndexMeta(
  basePath: string,
  repoName: string,
  blobs?: BlobStorePort,
): Promise<RepoIndexMeta | null> {
  try {
    const store = blobs ?? new FsBlobStore(basePath);
    return await store.getJson<RepoIndexMeta>(`${repoName}/index_meta.json`);
  } catch {
    return null;
  }
}

export interface RepoJob {
  repoName: string;
  repoPath: string;
  language: string;
  basePath: string;
  project: string;
  chunking: { maxTokens: number; contextEnrichment: 'structural' | 'llm' | 'none'; ignorePatterns?: string[] };
  /** False: a graph-only job — the stored chunks are current. */
  doChunk: boolean;
  force: boolean;
  /** Graph file cap, resolved by the main thread. */
  maxFiles?: number;
  /** Serializable storage config — a live BlobStorePort cannot cross the
   *  worker_thread boundary, so the worker reconstructs its own port from
   *  this block. Unset ⇒ FsBlobStore(basePath), today's behavior. */
  storage?: KnowledgeStorageConfig;
  /** Bounded-scratch writer mode: shallow-clone this URL to repoPath before
   *  processing and DELETE the clone afterwards. Peak disk = concurrency ×
   *  largest repo, never the whole org. Unset ⇒ repoPath is a
   *  pre-existing local checkout, today's behavior. */
  cloneUrl?: string;
}

export interface RepoResult {
  repoName: string;
  language: string;
  sha: string | null;
  /** The repo has no commits (`sha` is then null). */
  emptyRepo?: boolean;
  graph: GraphifyOutput | null;
  workspaceMap: WorkspaceMap | null;
  chunked: boolean;
  /** True when the shard is the repo's COMPLETE chunk set (first index, force,
   *  or no prior fileIndex). False whenever a prior fileIndex existed: BOTH
   *  re-chunk paths then emit only changed files' chunks (chunkChangedFiles by
   *  git diff; chunkRepo skips content-hash-unchanged files via cachedFiles) —
   *  the indexer must carry untouched files' chunks forward from the repo's
   *  previous chunk file, filtered by changedFiles ∪ deletedFiles. */
  shardComplete: boolean;
  shardPath: string | null;
  fileIndex: Record<string, FileIndexEntry> | null;
  changedFiles: string[];
  deletedFiles: string[];
  chunkCount: number;
  /** Working-tree state this run indexed (recorded in index_meta.json). */
  workingTree: WorkingTreeState;
  /** Inventory records stored this run (null: flag off, or a record could not be stored). */
  inventory: InventoryMetaFields | null;
  /** What index_meta.json records of this run's graph; null when the build failed. */
  graphMeta: RepoGraphMeta | null;
}

/** Chunk + build the AST graph for one repo. Writes a chunk shard + graph.json
 *  + GRAPH_REPORT.md to disk; returns the per-repo graph + metadata. Pure CPU +
 *  local FS — safe to run in a worker_thread. */
export async function processRepoPipeline(job: RepoJob): Promise<RepoResult> {
  await initTreeSitter(); // idempotent; first call per worker loads the WASM grammars
  if (!job.cloneUrl) return processCheckout(job);
  // Bounded-scratch writer mode: clone → process → ALWAYS discard the clone,
  // so a failed repo can't leak scratch across the run.
  execSync(
    `git clone --depth=1 --quiet ${JSON.stringify(job.cloneUrl)} ${JSON.stringify(job.repoPath)}`,
    { stdio: 'pipe', timeout: 600_000 },
  );
  try {
    return await processCheckout(job);
  } finally {
    try { rmSync(job.repoPath, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

async function processCheckout(job: RepoJob): Promise<RepoResult> {
  const { repoName, repoPath, basePath, project, chunking, doChunk, force } = job;
  // Chunk shards are LOCAL SCRATCH (streamed to disk, written to the repo's
  // chunk file by the indexer) — they stay on the local fs regardless of blob backend.
  const repoKbDir = join(basePath, repoName);
  mkdirSync(repoKbDir, { recursive: true });

  // KB artifacts (index_meta, graph.json, GRAPH_REPORT.md) go through the blob
  // port, reconstructed from the job's serializable storage block.
  const blobs: BlobStorePort = job.storage
    ? resolveStorage(project, { storage: job.storage } as KnowledgeConfig).blobs
    : new FsBlobStore(basePath);

  // Chunks written under another id scheme can't be diffed or carried forward:
  // treat that repo like a first index (full re-chunk, no file cache).
  const stored = force ? null : await readRepoIndexMeta(basePath, repoName, blobs);
  // A repo indexed empty has nothing to diff against: a first index again.
  const meta = stored?.chunkIdVersion === CHUNK_ID_VERSION && !stored.emptyRepo ? stored : null;
  // Uncommitted edits count too (local checkouts; a fresh clone has none).
  // At an unchanged HEAD, diff the working tree against the state indexed last
  // time — an edit already indexed isn't re-chunked (and re-embedded) every
  // run, and one since reverted is re-chunked back to its committed content.
  // Across new commits, also re-process indexed edits that are no longer dirty.
  const workingTree = job.cloneUrl ? {} : getWorkingTreeState(repoPath);
  let diff = null;
  if (doChunk && meta?.lastIndexedSha) {
    const indexedTree = meta.workingTree ?? {};
    if (getRepoSha(repoPath) === meta.lastIndexedSha) {
      diff = diffWorkingTreeStates(repoPath, indexedTree, workingTree);
    } else {
      diff = getAllChanges(repoPath, meta.lastIndexedSha);
      if (!diff.fallbackToFull) {
        const listed = new Set([...diff.added, ...diff.modified, ...diff.deleted]);
        const settled = diffWorkingTreeStates(repoPath, indexedTree, {});
        diff.modified.push(...settled.modified.filter((f) => !listed.has(f) && !(f in workingTree)));
        diff.deleted.push(...settled.deleted.filter((f) => !listed.has(f) && !(f in workingTree)));
      }
    }
  }
  // Indexed under another set of indexable files: walk the whole repo once
  // (the git diff never lists an unedited file that just became indexable).
  // meta.files stays the content-hash cache, so only new/changed files are
  // re-chunked, and the shard is partial — untouched files carry forward.
  const sourceSetChanged = !!meta && (meta.sourceSetVersion ?? 1) !== SOURCE_SET_VERSION;
  // Indexed before symbolic links were skipped, with links in it: one full
  // walk as well, so what was read through a link is dropped.
  const linkPurge = doChunk && !!meta && meta.symlinkSafe !== 1 && await tracksSymlinks(repoPath);
  const useIncremental = !sourceSetChanged && !linkPurge &&
    !!diff && !diff.fallbackToFull && diff.added.length + diff.modified.length + diff.deleted.length > 0;

  let workspaceMap: WorkspaceMap | null = null;
  try {
    const ws = detectWorkspace(repoPath);
    if (ws.packages.length > 0) workspaceMap = ws;
  } catch {
    /* non-fatal */
  }

  let chunkCount = 0;
  let shardComplete = false;
  let shardPath: string | null = null;
  let fileIndex: Record<string, FileIndexEntry> | null = null;
  let changedFiles: string[] = [];
  let deletedFiles: string[] = [];
  if (doChunk) {
    shardPath = join(repoKbDir, 'chunks.shard.ndjson');
    // Stream chunks straight to the shard as the chunker produces them — never
    // hold a repo's full chunk set in memory. This bounds per-lane memory in the
    // worker pool (a big repo's chunks would otherwise be multi-GB × concurrency).
    const writer = createChunkWriter(shardPath);
    let result: Awaited<ReturnType<typeof chunkRepo>>;
    try {
      result = useIncremental
        ? await chunkChangedFiles(repoPath, repoName, project, chunking, diff!, writer.write, meta?.files)
        : await chunkRepo(repoPath, repoName, project, chunking, meta?.files ?? undefined, writer.write);
    } finally {
      writer.close();
    }
    // Complete only when nothing could be skipped: no git-diff incremental AND
    // no prior fileIndex for chunkRepo's content-hash cache to skip against.
    shardComplete = !useIncremental && !meta?.files;
    fileIndex = result.fileIndex;
    chunkCount = Object.values(result.fileIndex).reduce((s, f) => s + (f as FileIndexEntry).chunkCount, 0);
    changedFiles = result.changedFiles ?? [];
    deletedFiles = result.deletedFiles ?? [];
  }

  const cap = job.maxFiles ?? graphMaxFilesFor(repoName);
  let graph: GraphifyOutput | null = null;
  try {
    const graphKey = `${repoName}/graph.json`;
    // The incremental update keeps the old edges between unchanged files, so it
    // only fits a current graph whose import configs did not change.
    const existingGraph = useIncremental && !isGraphStale(meta!, cap) && !resolverConfigChanged(repoPath, meta!.lastIndexedSha)
      ? await blobs.getJson<GraphifyOutput>(graphKey) : null;
    if (existingGraph) {
      graph = await incrementalGraphUpdate(
        existingGraph,
        getChangedFilesList(diff!),
        getDeletedFilesList(diff!),
        repoPath,
        { maxFiles: cap, workspaceMap: workspaceMap ?? undefined, ignorePatterns: chunking.ignorePatterns, repoName },
      );
    } else {
      graph = await buildAstGraph(repoPath, { maxFiles: cap, workspaceMap: workspaceMap ?? undefined, ignorePatterns: chunking.ignorePatterns, repoName });
    }
    // graph.json stays compact (JSON.stringify, no indent) for byte-parity.
    await blobs.putText(graphKey, JSON.stringify(graph));
    await blobs.putText(`${repoName}/GRAPH_REPORT.md`, generateGraphReport(repoName, graph));
  } catch {
    graph = null; // AST failure is non-fatal (matches prior buildKB behavior)
  }

  // Cross-repo signals: extracted HERE because this is the only moment the
  // working tree is guaranteed to exist (the bounded-scratch writer discards
  // the clone right after this function returns). Correlation joins these
  // persisted bundles later, on the main thread, without any tree.
  try {
    await blobs.putJson(`${repoName}/signals.json`, extractCrossRepoSignals(repoPath, { ignorePatterns: chunking.ignorePatterns }));
  } catch {
    // Non-fatal: this repo contributes no cross-repo edges until its next index.
  }

  // Dependency inventory and ownership records, from the same working tree
  // (an isolated worker: a failure gives failed records, never a failed job).
  // A graph-only repo's records are current: the indexer checks them.
  let inventory: InventoryMetaFields | null = null;
  if (doChunk && inventoryEnabled()) {
    try {
      inventory = await persistInventory(blobs, repoName, repoPath);
    } catch {
      // Non-fatal: extracted again at the next cycle (no versions recorded).
    }
  }

  const sha = getRepoSha(repoPath);
  return {
    repoName,
    language: job.language,
    sha,
    emptyRepo: !sha && await isEmptyRepoAsync(repoPath),
    graph,
    workspaceMap,
    chunked: doChunk,
    shardComplete,
    shardPath,
    fileIndex,
    changedFiles,
    deletedFiles,
    chunkCount,
    workingTree,
    inventory,
    graphMeta: graph
      ? { graphVersion: GRAPH_BUILD_VERSION, graphCap: cap, graphSourceFiles: graph.coverage?.sourceFiles ?? meta?.graphSourceFiles, graphCoverage: graph.coverage }
      : null,
  };
}
