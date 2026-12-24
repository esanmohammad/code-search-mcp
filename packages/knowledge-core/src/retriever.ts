/**
 * Gold Standard Hybrid Retriever — 4-phase pipeline from
 * "Scalable Code Search Architectures" (2026).
 *
 * Phase 1: Vector ⫽ BM25 ⫽ literal tiers (entityName, exact phrase) in parallel
 * Phase 2: weighted RRF fusion → single ranked list
 * Phase 3: AST expansion from top fused seeds → direct chunk lookup (only when
 *          a reranker is configured or the fused pool can't fill maxChunks)
 * Phase 4: Cross-encoder reranking when a reranker is configured
 *
 * The file ranking profiles (RANKING_PROFILES) replace phases 3 and 4 of the
 * hybrid mode: fused chunks are ranked as whole files.
 */

import type { ScoredChunk, RetrievalResult, RankedFile, EmbeddingProvider } from '@esankhan3/anvil-knowledge-core';
import type { VectorStorePort, GraphStorePort } from '@esankhan3/anvil-knowledge-core';
import type { Reranker } from '@esankhan3/anvil-knowledge-core';
import type { QueryRouter } from '@esankhan3/anvil-knowledge-core';
import { classifyQuery, EmbeddingUnavailableError } from '@esankhan3/anvil-knowledge-core';
import { SearchUnavailableError, SnapshotGoneError } from './search-host/client.js';

export type RetrievalMode = 'vector' | 'bm25' | 'vector+bm25' | 'vector+graph' | 'vector+bm25+graph';

// Query embedding LRU cache — avoids re-embedding repeated queries. Keyed by
// the embedder's identity (name, model, dimensions) plus the query, so two
// embedders in one process never share a vector. The Map keeps insertion
// order, so a hit is re-inserted (most recently used last) and a full cache
// evicts its first key (least recently used). Entries expire 10 minutes after
// they were embedded. One entry is a number[] of 1024–1536 dims (8–12 KB), so
// a full cache holds ≤ ~48 MB per process.
const queryEmbeddingCache = new Map<string, { embedding: number[]; timestamp: number }>();
const CACHE_MAX_SIZE = 4096;
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

const embeddingCacheKey = (embedder: EmbeddingProvider, query: string): string =>
  `${embedder.name}\0${embedder.model ?? ''}\0${embedder.dimensions}\0${query}`;

function getCachedEmbedding(key: string): number[] | null {
  const entry = queryEmbeddingCache.get(key);
  if (!entry) return null;
  queryEmbeddingCache.delete(key);
  if (Date.now() - entry.timestamp > CACHE_TTL_MS) return null;
  queryEmbeddingCache.set(key, entry);
  return entry.embedding;
}

function cacheEmbedding(key: string, embedding: number[]): void {
  queryEmbeddingCache.delete(key);
  if (queryEmbeddingCache.size >= CACHE_MAX_SIZE) {
    const lru = queryEmbeddingCache.keys().next().value;
    if (lru !== undefined) queryEmbeddingCache.delete(lru);
  }
  queryEmbeddingCache.set(key, { embedding, timestamp: Date.now() });
}

// Neighbour rows graph expansion reads per seed. Nearly every node has fewer,
// so its expansion is complete; a hub seed (hundreds to thousands of callers)
// is cut to its first 100.
const EXPANSION_ROWS_PER_SEED = 100;

// Auto repo-routing is OFF by default. At org scale (>10 repos) the
// router hard-filters to ≤60% of repos by *repo-profile* similarity — so a
// distinctive symbol whose defining repo doesn't resemble the query is
// excluded from BOTH vector and BM25 search before retrieval even runs. That
// pre-filter was the dominant exact-symbol recall loss. Callers still scope
// explicitly via `repos`/`repoFilter`; opt the auto-router back in per-deploy.
// buildRetriever builds the router only when this is on.
export const AUTO_ROUTE_REPOS =
  process.env.CODE_SEARCH_AUTO_ROUTE === '1' || process.env.CODE_SEARCH_AUTO_ROUTE === 'true';

// RRF rank constant. The TREC default (60) deliberately flattens rank gaps —
// wrong for code search, where the exact definition (found only by BM25, at
// rank 1) must not be outscored by a semantically-adjacent file that merely
// appears in BOTH lists at mid-rank. Smaller k sharpens rank sensitivity.
// Env-tunable without a redeploy.
const RRF_K = Number(process.env.CODE_SEARCH_RRF_K) || 10;

// Cap on chunks per (repo, file) in the result surface. One hot file can fill
// several top-K slots with adjacent chunks — wasted slots at K=5/10, since
// relevance is judged per file. Env-tunable without a redeploy.
export const MAX_CHUNKS_PER_FILE = Math.max(1, Number(process.env.CODE_SEARCH_MAX_PER_FILE) || 2);

/** Ranking of the hybrid mode (`vector+bm25+graph`); no other mode reads it. */
export type RankingProfile = 'v2' | 'c1' | 'c2' | 'c3' | 'c4';

/**
 * `v2` (null) ranks chunks: the classifier's weights, a per-file cap, a pool of
 * 15 chunks, graph expansion when the pool is under maxChunks, and the
 * reranker when one is configured.
 *
 * The others rank whole files and `maxChunks` counts files: these vector / bm25
 * weights for natural-language and mixed queries (the other query types keep
 * the classifier's), no per-file cap or pool cut, graph expansion only when
 * there are fewer files than maxChunks, no reranker. A file scores
 * Σ s_i × decay^i over its chunk scores s_i, best first; decay 0 is the best
 * chunk alone.
 */
export const RANKING_PROFILES: Record<RankingProfile, { vector: number; bm25: number; decay: number } | null> = {
  v2: null,
  c1: { vector: 0.35, bm25: 0.65, decay: 0.5 },
  c2: { vector: 0.5, bm25: 0.5, decay: 0.5 },
  c3: { vector: 0.35, bm25: 0.65, decay: 0 },
  c4: { vector: 0.25, bm25: 0.75, decay: 0.5 },
};

let warnedRanking = false;

/** CODE_SEARCH_RANKING, else `v2`; an unknown value warns once. */
export function rankingFromEnv(): RankingProfile {
  const value = process.env.CODE_SEARCH_RANKING;
  if (!value) return 'v2';
  if (Object.keys(RANKING_PROFILES).includes(value)) return value as RankingProfile;
  if (!warnedRanking) {
    warnedRanking = true;
    console.warn(`[retriever] CODE_SEARCH_RANKING="${value}" is not one of ${Object.keys(RANKING_PROFILES).join(', ')}; using v2`);
  }
  return 'v2';
}

// Read at load, so a bad value is reported at start.
const ENV_RANKING = rankingFromEnv();

/**
 * Normalize a repos filter from whatever shape an MCP client sent into a clean
 * `string[]`. Clients pass `repos` inconsistently — a JSON array, a single
 * string, or a comma-joined string — and the query router may return a
 * non-array. Without this, a non-array reached `.map()` and threw
 * "filterRepos.map is not a function", and a scalar silently failed to scope.
 */
function toRepoArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter((s) => s.length > 0);
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  return [];
}

/** Side index on: the one generation a retriever reads. */
export interface RetrieverSnapshot {
  generation: number;
  /** repo → the commit that generation's rows were built from. */
  commits: Record<string, string>;
  /** A retriever on the current generation, after this one's was dropped. */
  rebind(): Promise<HybridRetriever>;
}

export interface RetrieveOptions {
  repos?: string[];
  repoFilter?: string[];
  maxChunks?: number;
  maxTokens?: number;
  mode?: RetrievalMode;
  /** SQL predicate ANDed with the repo filter. */
  filter?: string;
  /** Ranking of the hybrid mode; default CODE_SEARCH_RANKING, else `v2`. */
  ranking?: RankingProfile;
}

export class HybridRetriever {
  // Expose for testing/debugging
  readonly vectorStore: VectorStorePort;
  /** Set when the side index is on and the store reads one snapshot. */
  snapshot?: RetrieverSnapshot;
  readonly embedder: EmbeddingProvider;
  // System graph is read through the SQLite-backed GraphStore (bounded slice
  // queries) — NOT an in-memory graphology graph. At org scale the graphology
  // graph either didn't exist (only system_graph.sqlite is written) or was
  // multi-GB to load per query; the store keeps graph expansion O(slice).
  readonly graphStore: GraphStorePort | null;

  constructor(
    vectorStore: VectorStorePort,
    embedder: EmbeddingProvider,
    graphStore: GraphStorePort | null,
    private config: {
      maxChunks: number;
      maxTokens: number;
      hybridWeights: { vector: number; bm25: number; graph: number };
    },
    private reranker: Reranker | null = null,
    private queryRouter: QueryRouter | null = null,
  ) {
    this.vectorStore = vectorStore;
    this.embedder = embedder;
    this.graphStore = graphStore;
  }

  /** Release the GraphStore's SQLite connection. Callers that create a retriever
   *  per request (the in-process backend) should call this when done. */
  close(): void {
    try { this.graphStore?.close(); } catch { /* already closed */ }
  }

  async retrieve(query: string, opts?: RetrieveOptions): Promise<RetrievalResult> {
    try {
      return await this.retrieveOnce(query, opts);
    } catch (err) {
      // The snapshot was dropped mid-call: the whole call again on the
      // current generation, once.
      if (!(err instanceof SnapshotGoneError) || !this.snapshot) throw err;
      const next = await this.snapshot.rebind();
      try {
        return await next.retrieveOnce(query, opts);
      } catch (again) {
        if (again instanceof SnapshotGoneError) throw new SearchUnavailableError('the index snapshot changed twice during the search');
        throw again;
      }
    }
  }

  private async retrieveOnce(query: string, opts?: RetrieveOptions): Promise<RetrievalResult> {
    const maxChunks = opts?.maxChunks ?? this.config.maxChunks;
    const maxTokens = opts?.maxTokens ?? this.config.maxTokens;
    const mode = opts?.mode ?? 'vector+bm25+graph';

    const useVector = mode !== 'bm25';
    const useBm25 = mode === 'bm25' || mode === 'vector+bm25' || mode === 'vector+bm25+graph';
    const useGraph = mode === 'vector+graph' || mode === 'vector+bm25+graph';

    // Query classification — adaptive weights based on query type
    const classification = classifyQuery(query);
    const adaptiveWeights = classification.weights;

    // Repo filter — use query router if no explicit filter.
    // Normalize to a clean string[]: MCP clients pass `repos` inconsistently
    // (array, a single string, or a comma-joined string), and the router may
    // hand back a non-array. Coercing here fixes the `filterRepos.map is not a
    // function` crash and makes repo-scoping behave the same for every tool.
    let filterRepos = toRepoArray(opts?.repoFilter ?? opts?.repos);
    if (AUTO_ROUTE_REPOS && filterRepos.length === 0 && this.queryRouter) {
      try {
        const routeResult = await this.queryRouter.route(query);
        if (routeResult.strategy === 'filtered') {
          filterRepos = toRepoArray(routeResult.repos);
        }
      } catch {
        // Routing failed — search all repos
      }
    }
    const repoClause = filterRepos.length > 0
      ? `repoName IN (${filterRepos.map((r) => `'${r.replace(/'/g, "''")}'`).join(',')})`
      : undefined;
    const filter = repoClause && opts?.filter ? `(${repoClause}) AND (${opts.filter})` : repoClause ?? opts?.filter;

    // ---------------------------------------------------------------
    // Phase 1 — Parallel retrieval (fetch 50 from each)
    // ---------------------------------------------------------------
    // BM25 needs no embedding, so run it CONCURRENTLY with the embed round-trip
    // (the ~0.5s OpenAI embed dominates single-query latency) rather than after
    // it — the embed latency is hidden behind the FTS query. Vector path embeds
    // (cache-first) then searches, all inside its own promise.
    const vectorPromise: Promise<ScoredChunk[]> = useVector
      ? (async () => {
          const cacheKey = embeddingCacheKey(this.embedder, query);
          let emb = getCachedEmbedding(cacheKey);
          if (!emb) {
            emb = await this.embedder.embedSingle(query).catch((err: unknown) => {
              throw new EmbeddingUnavailableError(err, this.embedder);
            });
            cacheEmbedding(cacheKey, emb);
          }
          return this.vectorStore.vectorSearch(emb, { limit: 50, filter });
        })()
      : Promise.resolve([] as ScoredChunk[]);
    const bm25Promise: Promise<ScoredChunk[]> = useBm25
      ? this.vectorStore.fullTextSearch(query, 50, filter)
      : Promise.resolve([] as ScoredChunk[]);
    // Literal symbol tier — for a bare identifier query, fetch chunks whose
    // entityName matches. Substring semantics (Zoekt-style: `SearchResponse`
    // finds `InvoiceSearchResponse`) via a ranked ILIKE scan for queries ≥3
    // chars; indexed equality below that (substring would flood). Vector and
    // BM25 can BOTH miss a definition (embedding far from the bare token; BM25
    // only matches whole tokens), and the downstream boost can only reorder
    // candidates that were retrieved. `vector` mode returns early and skips it.
    const trimmed = query.trim();
    const isBareIdentifier =
      trimmed.length > 0 && !/\s/.test(trimmed) && classification.type !== 'natural-language';
    const exactPromise: Promise<ScoredChunk[]> =
      isBareIdentifier && mode !== 'vector'
        ? (trimmed.length >= 3
            ? this.vectorStore.searchByEntitySubstring(trimmed, 20, filter)
            : this.vectorStore.searchByEntityName([trimmed], 20, filter))
        : Promise.resolve([] as ScoredChunk[]);
    // Literal phrase tier — multi-token queries also run as an exact tantivy
    // phrase (adjacent terms in order) so error strings / exact statements
    // match as literals, not bags of tokens. Empty until the FTS index carries
    // positions (next reindex) and for queries with no adjacent occurrence.
    const phrasePromise: Promise<ScoredChunk[]> =
      /\s/.test(trimmed) && trimmed.length >= 8 && mode !== 'vector'
        ? this.vectorStore.phraseSearch(trimmed, 20, filter)
        : Promise.resolve([] as ScoredChunk[]);
    const [vectorResults, bm25Results, exactResults, phraseResults] = await Promise.all([
      vectorPromise,
      bm25Promise,
      exactPromise,
      phrasePromise,
    ]);

    // Single-source shortcuts — no fusion needed
    if (mode === 'vector') {
      const selected = packWithinBudget(diversifyByFile(vectorResults), maxTokens, maxChunks);
      return { chunks: selected, graphContext: '', totalTokens: sumTokens(selected), query };
    }
    if (mode === 'bm25') {
      // Literal tiers lead — this mode backs the search_exact tool, and an
      // entityName match / exact phrase hit is the most exact evidence there is.
      const merged = dedupeExactContent(
        deduplicateChunks([...exactResults, ...phraseResults, ...bm25Results]),
      );
      const selected = packWithinBudget(diversifyByFile(merged), maxTokens, maxChunks);
      return { chunks: selected, graphContext: '', totalTokens: sumTokens(selected), query };
    }

    // ---------------------------------------------------------------
    // Phase 2 — RRF fusion FIRST (before graph expansion)
    // ---------------------------------------------------------------
    // Use adaptive weights from query classification, falling back to config defaults
    // Own keys only: a library caller's 'toString' or '__proto__' is no profile.
    const ranking = opts?.ranking ?? ENV_RANKING;
    const profile = mode === 'vector+bm25+graph' && Object.hasOwn(RANKING_PROFILES, ranking) ? RANKING_PROFILES[ranking] : null;
    const weighted = profile && (classification.type === 'natural-language' || classification.type === 'mixed')
      ? profile
      : adaptiveWeights;
    const wV = weighted.vector ?? this.config.hybridWeights.vector;
    const wB = weighted.bm25 ?? this.config.hybridWeights.bm25;
    const retrievalSets: ScoredChunk[][] = [];
    const weights: number[] = [];
    if (vectorResults.length > 0) { retrievalSets.push(vectorResults); weights.push(wV); }
    if (bm25Results.length > 0) { retrievalSets.push(bm25Results); weights.push(wB); }
    // Literal tiers outweigh both probabilistic sets — an entityName match or
    // exact phrase hit is stronger evidence than any rank position (and
    // boostExactSymbol pins true-exact candidates to the front regardless).
    if (exactResults.length > 0) { retrievalSets.push(exactResults); weights.push(1); }
    if (phraseResults.length > 0) { retrievalSets.push(phraseResults); weights.push(1); }

    // A file's score sums its chunks', so file ranking needs RRF scores even
    // from a single list.
    const fusedRaw = profile || retrievalSets.length > 1
      ? reciprocalRankFusion(retrievalSets, weights, RRF_K)
      : (retrievalSets[0] ?? []);

    // Exact-symbol boost — pin candidates whose entity name equals a bare
    // identifier query to the top. RRF buries the exact definition (found only
    // by BM25) under adjacent files that appear in both lists; with no reranker
    // downstream, this fused order IS the final order.
    const { chunks: fused, pinned } = boostExactSymbol(fusedRaw, query, classification.type);

    if (profile) {
      const pool = dedupeExactContent(fused);
      let files = this.rankFiles(pool, pinned, maxChunks, profile.decay);
      if (files.length < maxChunks && useGraph && this.graphStore) {
        const expanded = await this.expandFromSeeds(fused, filter);
        const listed = new Set(files.map(fileKey));
        const added = dedupeExactContent(deduplicateChunks([...pool, ...expanded]))
          .filter((sc) => !listed.has(fileKey(sc.chunk)));
        // Appended in expansion order: these files are in no ranked list.
        files = [...files, ...groupByFile(added).map((chunks) => toRankedFile(chunks, 0))].slice(0, maxChunks);
      }
      return fileResult(query, files, maxTokens);
    }

    // Result-surface shaping on the fused ORDER (best-ranked copy survives):
    // drop exact-content duplicates (vendored copies of the same file across
    // repos), then cap chunks-per-file so top-K slots go to distinct files.
    const fusedPool = diversifyByFile(dedupeExactContent(fused)).slice(0, 15);

    // ---------------------------------------------------------------
    // Phase 3 — AST tripartite expansion from fused seeds
    // ---------------------------------------------------------------
    // With no reranker downstream, expansion candidates are appended AFTER the
    // fused pool and can only surface when the pool can't fill maxChunks by
    // itself. Skip the expansion (synchronous SQLite on the event loop)
    // entirely otherwise — it was pure per-query latency.
    let astChunks: ScoredChunk[] = [];
    const graphCanSurface = this.reranker !== null || fusedPool.length < maxChunks;
    if (useGraph && this.graphStore && graphCanSurface) {
      astChunks = await this.expandFromSeeds(fused, filter);
    }

    // ---------------------------------------------------------------
    // Phase 4 — Cross-encoder reranking
    // ---------------------------------------------------------------
    // Combine the shaped fused pool + AST expanded chunks; re-apply the
    // per-file cap since expansion can re-add files already at the cap.
    const candidatePool = diversifyByFile(
      dedupeExactContent(deduplicateChunks([...fusedPool, ...astChunks])),
    );

    let finalChunks: ScoredChunk[];

    if (this.reranker && candidatePool.length > 1) {
      try {
        const documents = candidatePool.map((sc) => sc.chunk.contextualizedContent || sc.chunk.content);
        const ranked = await this.reranker.rerank(query, documents, maxChunks);
        finalChunks = ranked.map((r) => ({
          ...candidatePool[r.index],
          score: r.score,
          source: 'fused' as const,
        }));
      } catch {
        // Reranker failed (Ollama down, timeout) — fall back to RRF order
        finalChunks = candidatePool;
      }
    } else {
      finalChunks = candidatePool;
    }

    // Budget-constrained selection
    const selected = packWithinBudget(finalChunks, maxTokens, maxChunks);

    // Graph context (architecture summary for LLM prompt) is intentionally
    // empty under the GraphStore: it was only consumed by the RAG-eval harness,
    // and at org scale the in-memory graph it was generated from didn't exist
    // (so it was already ''). Retrieval quality comes from the graph EXPANSION
    // above, not this summary string.
    const graphContext = '';

    return {
      chunks: selected,
      graphContext,
      totalTokens: sumTokens(selected),
      query,
    };
  }

  /** The chunks one hop in the graph from the top fused chunks. */
  private async expandFromSeeds(fused: ScoredChunk[], filter?: string): Promise<ScoredChunk[]> {
    // 3a. Diversified seed selection from FUSED results (not vector-only)
    const seedNodeIds = this.resolveFusedSeeds(fused, 5);
    if (seedNodeIds.length === 0) return [];

    // 3b. Tripartite expansion: dependencies + dependents + definitions (depth=1)
    const expandedNodeIds = this.tripartiteExpand(seedNodeIds);
    if (expandedNodeIds.length === 0) return [];

    // 3c. Direct chunk lookup (no BM25 re-search)
    const lookups = expandedNodeIds.map((nodeId) => {
      const parts = nodeId.split('::');
      // "repoName::filePath::entityName" → 3 parts
      if (parts.length >= 3) {
        return { repoName: parts[0], filePath: parts[1], entityName: parts.slice(2).join('::') };
      }
      // "repoName::filePath" → 2 parts (module node)
      return { repoName: parts[0], filePath: parts.slice(1).join('::') };
    });

    return this.vectorStore.getChunksByEntity(lookups, filter);
  }

  /** The top `maxResults` files of a fused chunk list: files holding a pinned
   *  chunk first, in list order, then by score, best chunk, repo and path. */
  private rankFiles(fused: ScoredChunk[], pinned: ScoredChunk[], maxResults: number, decay: number): RankedFile[] {
    const pins = new Set(pinned);
    return groupByFile(fused)
      .map((chunks) => {
        const at = chunks.findIndex((sc) => pins.has(sc));
        const pin = at < 0 ? fused.length : fused.indexOf(chunks[at]);
        chunks.sort((a, b) => b.score - a.score);
        const sum = chunks.reduce((s, sc, i) => s + sc.score * decay ** i, 0);
        // Rounded, so sums that are equal on paper tie (0.1 + 0.05 and 0.15).
        return { pin, file: toRankedFile(chunks, Math.round(sum * 1e12) / 1e12) };
      })
      .sort((a, b) =>
        a.pin - b.pin
        || b.file.score - a.file.score
        || b.file.chunks[0].score - a.file.chunks[0].score
        || compareBytes(a.file.repoName, b.file.repoName)
        || compareBytes(a.file.filePath, b.file.filePath))
      .slice(0, maxResults)
      .map((ranked) => ranked.file);
  }

  // ---------------------------------------------------------------
  // Seed resolution: map chunk entities to graph node IDs (bounded SQLite
  // lookups — no full-graph scan, which was the org-scale timeout).
  // ---------------------------------------------------------------
  private resolveFusedSeeds(fused: ScoredChunk[], maxSeeds: number): string[] {
    const store = this.graphStore;
    if (!store) return [];
    const seenFiles = new Set<string>();
    const nodeIds: string[] = [];

    for (const sc of fused) {
      if (nodeIds.length >= maxSeeds) break;
      const { repoName, entityName, filePath, parentEntity } = sc.chunk;
      if (!entityName) continue;
      if (seenFiles.has(filePath)) continue; // diversify across files
      seenFiles.add(filePath);

      const baseName = entityName.replace(/\$\d+$/, '');

      // Exact: the entity node in this repo+file (class members are
      // `Class.member` nodes; try normalized + original name).
      const exact = store.nodesInFiles(repoName, [filePath], parentEntity ? `${parentEntity}.${baseName}` : baseName);
      if (exact.length > 0) { nodeIds.push(exact[0]); continue; }
      if (entityName !== baseName) {
        const exactOrig = store.nodesInFiles(repoName, [filePath], entityName);
        if (exactOrig.length > 0) { nodeIds.push(exactOrig[0]); continue; }
      }

      // Fallback: resolve by label within the same repo (indexed query).
      const byLabel = store.resolveNodes(baseName, repoName);
      if (byLabel.length > 0) { nodeIds.push(byLabel[0].key); }
    }

    return nodeIds;
  }

  // ---------------------------------------------------------------
  // Tripartite expansion: dependencies + dependents (definitions follow via
  // chunk lookup). neighborEdges applies neighborsOf's filter (no `contains`
  // edges, no low-confidence edges) and reads at most
  // EXPANSION_ROWS_PER_SEED rows per seed, so a hub seed can't turn into
  // thousands of chunk lookups.
  // ---------------------------------------------------------------
  private tripartiteExpand(seedNodeIds: string[]): string[] {
    const store = this.graphStore;
    if (!store) return [];
    const expanded = new Set<string>();
    const seedSet = new Set(seedNodeIds);

    for (const seed of seedNodeIds) {
      // 'both' = outgoing (dependencies) + incoming (dependents).
      for (const [, n] of store.neighborEdges([seed], 'both', undefined, EXPANSION_ROWS_PER_SEED)) {
        if (!seedSet.has(n)) expanded.add(n);
      }
    }
    if (expanded.size === 0) return [];

    // Filter out module/package nodes — we want entity chunks.
    const keys = [...expanded];
    const types = store.nodeTypes(keys);
    return keys.filter((k) => {
      const t = types.get(k);
      return t !== 'module' && t !== 'package';
    });
  }
}

// ---------------------------------------------------------------------------
// Reciprocal Rank Fusion
// ---------------------------------------------------------------------------

function reciprocalRankFusion(
  resultSets: ScoredChunk[][],
  weights: number[],
  k: number = RRF_K,
): ScoredChunk[] {
  const scoreMap = new Map<string, { chunk: ScoredChunk['chunk']; score: number }>();

  for (let setIdx = 0; setIdx < resultSets.length; setIdx++) {
    const results = resultSets[setIdx];
    const weight = weights[setIdx] ?? 1;

    for (let rank = 0; rank < results.length; rank++) {
      const { chunk } = results[rank];
      const rrfScore = weight * (1 / (k + rank + 1));
      const existing = scoreMap.get(chunk.id);
      if (existing) {
        existing.score += rrfScore;
      } else {
        scoreMap.set(chunk.id, { chunk, score: rrfScore });
      }
    }
  }

  return Array.from(scoreMap.values())
    .sort((a, b) => b.score - a.score)
    .map(({ chunk, score }) => ({
      chunk,
      score,
      source: 'fused' as const,
    }));
}

// ---------------------------------------------------------------------------
// Exact-symbol boost
// ---------------------------------------------------------------------------

/**
 * For a bare single-token identifier query, move candidates whose entityName
 * exactly matches the query to the front (preserving their relative order).
 * Repairs RRF's under-ranking of exact definitions for symbol lookups. No-op
 * for multi-word / natural-language queries and when nothing matches.
 */
function boostExactSymbol(fused: ScoredChunk[], query: string, type: string): { chunks: ScoredChunk[]; pinned: ScoredChunk[] } {
  const q = query.trim();
  if (q.length === 0 || /\s/.test(q) || type === 'natural-language') return { chunks: fused, pinned: [] };
  const target = q.toLowerCase();
  const norm = (s?: string) => (s ?? '').replace(/\$\d+$/, '').toLowerCase();
  const exact: ScoredChunk[] = [];
  const rest: ScoredChunk[] = [];
  for (const sc of fused) {
    if (norm(sc.chunk.entityName) === target) exact.push(sc);
    else rest.push(sc);
  }
  return { chunks: exact.length > 0 ? [...exact, ...rest] : fused, pinned: exact };
}

// ---------------------------------------------------------------------------
// Deduplication
// ---------------------------------------------------------------------------

function deduplicateChunks(chunks: ScoredChunk[]): ScoredChunk[] {
  const seen = new Set<string>();
  const result: ScoredChunk[] = [];
  for (const sc of chunks) {
    if (seen.has(sc.chunk.id)) continue;
    seen.add(sc.chunk.id);
    result.push(sc);
  }
  return result;
}

/** Drop chunks whose content is byte-identical to an earlier one — vendored
 *  copies of the same file across repos rank as distinct results and waste
 *  top-K slots. Exact equality only: near-duplicates (diverged copies) are
 *  genuinely different files and are kept. */
function dedupeExactContent(chunks: ScoredChunk[]): ScoredChunk[] {
  if (chunks.length <= 1) return chunks;
  const seen = new Set<string>();
  const result: ScoredChunk[] = [];
  for (const sc of chunks) {
    if (seen.has(sc.chunk.content)) continue;
    seen.add(sc.chunk.content);
    result.push(sc);
  }
  return result;
}

/** Cap chunks per (repo, file), preserving order — one hot file must not fill
 *  the top-K with adjacent chunks. */
function diversifyByFile(chunks: ScoredChunk[], cap: number = MAX_CHUNKS_PER_FILE): ScoredChunk[] {
  const counts = new Map<string, number>();
  const result: ScoredChunk[] = [];
  for (const sc of chunks) {
    const key = `${sc.chunk.repoName}::${sc.chunk.filePath}`;
    const n = counts.get(key) ?? 0;
    if (n >= cap) continue;
    counts.set(key, n + 1);
    result.push(sc);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Whole-file ranking
// ---------------------------------------------------------------------------

const fileKey = (c: { repoName: string; filePath: string }): string => `${c.repoName}::${c.filePath}`;

const compareBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** The chunks of each file, files in order of their first chunk. */
function groupByFile(chunks: ScoredChunk[]): ScoredChunk[][] {
  const files = new Map<string, ScoredChunk[]>();
  for (const sc of chunks) {
    const key = fileKey(sc.chunk);
    const list = files.get(key);
    if (list) list.push(sc);
    else files.set(key, [sc]);
  }
  return [...files.values()];
}

function toRankedFile(chunks: ScoredChunk[], score: number): RankedFile {
  const { repoName, filePath } = chunks[0].chunk;
  return { repoName, filePath, score, chunks };
}

/** Fit ranked files into the token budget: each file's best chunk first, in
 *  file order, until one does not fit (the first file is always kept); then
 *  their other chunks with what is left. */
function fileResult(query: string, ranked: RankedFile[], maxTokens: number): RetrievalResult {
  let total = 0;
  let kept = 0;
  for (const file of ranked) {
    const best = file.chunks[0].chunk.tokens;
    if (kept > 0 && total + best > maxTokens) break;
    total += best;
    kept++;
  }
  const files = ranked.slice(0, kept).map((file) => {
    const rest = packWithinBudget(file.chunks.slice(1), maxTokens - total);
    total += sumTokens(rest);
    return { ...file, chunks: [file.chunks[0], ...rest] };
  });
  return {
    chunks: files.flatMap((file) => file.chunks),
    graphContext: '',
    totalTokens: total,
    query,
    files,
    ...(kept < ranked.length ? { filesOverBudget: ranked.length - kept } : {}),
  };
}

// ---------------------------------------------------------------------------
// Budget-constrained packing
// ---------------------------------------------------------------------------

function packWithinBudget(chunks: ScoredChunk[], maxTokens: number, maxChunks?: number): ScoredChunk[] {
  const selected: ScoredChunk[] = [];
  let totalTokens = 0;

  for (const sc of chunks) {
    if (maxChunks && selected.length >= maxChunks) break;
    if (totalTokens + sc.chunk.tokens > maxTokens) break;
    selected.push(sc);
    totalTokens += sc.chunk.tokens;
  }

  return selected;
}

function sumTokens(chunks: ScoredChunk[]): number {
  return chunks.reduce((sum, sc) => sum + sc.chunk.tokens, 0);
}
