# Architecture

How code-search-mcp 3.0.0 is put together: the two packages, the index
pipeline, retrieval, the graphs, the tool layer and the server's processes.
For settings see [configuration.md](configuration.md); for running it see
[deployment.md](deployment.md).

- [Packages](#packages)
- [Modes](#modes)
- [Index pipeline](#index-pipeline)
- [Storage layout](#storage-layout)
- [Retrieval](#retrieval)
- [Graphs](#graphs)
- [Dependency and ownership inventory](#dependency-and-ownership-inventory)
- [Tool layer](#tool-layer)
- [Processes](#processes)
- [Freshness and the side index](#freshness-and-the-side-index)
- [Trust boundaries](#trust-boundaries)
- [Source map](#source-map)

---

## Packages

```
 MCP clients (Claude Code, Cursor, VS Code, your agent)
        │ stdio                         │ Streamable HTTP /mcp
        ▼                               ▼
┌──────────────────────────────────────────────────────────────┐
│ @esankhan3/code-search-mcp           packages/code-search-mcp │
│  index.ts       modes: remote proxy · local stdio · serve     │
│  server.ts      lifecycle, cluster, search host, freshness    │
│  tools/         the MCP tools and answer formatting           │
│  zoekt/ github/ ref-cache  history/ structural/ fresh/        │
│  transports/ middleware/ observability/ cli/ daemon/          │
└──────────────────────────────────────────────────────────────┘
        │ indexFromPath · getRetriever · graph and inventory stores
        ▼
┌──────────────────────────────────────────────────────────────┐
│ @esankhan3/anvil-knowledge-core       packages/knowledge-core │
│  walking + tree-sitter chunking · embedders · LanceDB store   │
│  hybrid retriever · AST graph · cross-repo detectors          │
│  system graph (SQLite) · inventory · side index · search host │
│  storage ports: fs / MongoDB blobs, local / S3 vectors        │
└──────────────────────────────────────────────────────────────┘
        │ LLM runner only (repo profiles, service mesh)
        ▼
  @esankhan3/anvil-agent-core (npm)
```

- **code-search-mcp** is the server, CLI and daemon. It owns everything that
  talks to clients, GitHub, Zoekt and ast-grep.
- **knowledge-core** is the retrieval engine. It turns a folder of git repos
  into chunks, vectors, a per-repo symbol graph and a cross-repo system graph,
  and answers hybrid queries. It can be used on its own
  ([its README](../packages/knowledge-core/README.md)).
- **agent-core** is used only to run an LLM for the optional repo profiles and
  service-mesh inference.

## Modes

`code-search-mcp` parses config flags first (`--<dotted.path>`, `--port`,
`--host`, `--auth`; an unknown flag exits 2), then picks a mode:

| Mode | When | What runs |
|---|---|---|
| `remote` | no mode flag, `--remote <url>`, or a bare `http(s)://` argument | A stdio MCP server that forwards every request to a team server's `/mcp` |
| `local` | `--local [path \| github:org[/glob]]` | Discover or clone repos, index if no index exists, then serve over stdio |
| `serve` | `--serve [path \| github:org[/glob]]` | The same over Streamable HTTP; the port is bound before the first index |

`clone-update` is a subcommand for versioned clones. The `code-search` CLI
(`index`, `query`, `status`, `reset`, `serve`, `mcp`, `daemon`) and
`code-search-daemon` share the same config resolver.

---

## Index pipeline

`indexFromPath(project, dir)` runs two stages: **build** (no embedding), then
**embed**.

### Build

1. **Change check.** For each repo, concurrently: `git rev-parse HEAD` and,
   for a local checkout, a snapshot of uncommitted edits, compared with the
   repo's `index_meta.json`. A repo is skipped when nothing changed and its
   graph, signals, chunk-id, source-set and graph-build versions are current.
   The commit read for each repo goes to `run_pins.json`.
2. **Profiles (optional).** With an LLM configured, each repo is profiled from
   a few signal-dense files (cached by fingerprint).
3. **Per-repo pipeline**, in a worker pool sized by cores and memory:
   - diff against the last indexed commit (or working-tree state) to find
     changed files, or walk the whole repo when there is no usable diff;
   - chunk changed files at definition boundaries with tree-sitter (regex
     fallback), each chunk pulled up over its comments and decorators and
     prefixed with its path, module and imports; unchanged files are skipped
     by content hash;
   - build or incrementally update the AST graph (`graph.json`);
   - extract cross-repo signals (`signals.json`);
   - with `CODE_SEARCH_INVENTORY=1`, extract dependencies and owners.
   As each repo finishes, its graph streams into the system graph.
4. **Chunk files.** Fresh chunks plus the unchanged files' previous chunks go
   to `<repo>/chunks.ndjson`.
5. **Cross-repo edges.** All repos' signals are joined by 14 strategies (see
   [Graphs](#graphs)).
6. **Service mesh (optional).** With an LLM, profiles are used to infer
   service-to-service edges beyond the detected ones.
7. **System graph.** `system_graph.sqlite` is updated in place (changed and
   removed repos replaced) or rewritten and renamed over the live file.
8. **Pending lists.** Changed and deleted files, and repos waiting for
   embedding, are recorded for the embed stage.
9. **Metadata.** Per-repo `index_meta.json` and the project's
   `index_stats.json`, written atomically.

### Embed

- Stale rows (changed or deleted files) and orphaned ids are planned for
  deletion; rows whose id and content hash come back unchanged are kept.
- New chunks are embedded in batches (`CODE_SEARCH_EMBEDDING_BATCH_SIZE`,
  `_CONCURRENCY`). Before embedding, vectors are looked up by content hash and
  reused. A text the provider refuses is split out, skipped and logged.
- Rows are appended to LanceDB in large commits. Then the full-text (BM25) and
  scalar indexes are refreshed, and the vector (IVF) index is built once the
  table passes 10,000 rows, retrained after `CODE_SEARCH_VECTOR_RETRAIN_RATIO`
  of new rows, and its probe count calibrated against an exact scan.
- `index_meta.json` records the embedder; `index_generation` is bumped so
  readers reopen the new index.

The embedder is pinned per index: a query with another provider, model or
dimension count is an error.

---

## Storage layout

```
<data dir>/<project>/           # CODE_SEARCH_DATA_DIR, else ~/.anvil/knowledge-base
  index_stats.json              # repos, chunk counts, embedder, last indexed
  index_generation              # bumped after each run; readers poll it
  run_pins.json                 # commit each repo was read at
  vector_index.json             # IVF training and calibration record
  calibration_queries.json      # optional: your queries for probe calibration
  embed_pending.json            # repos built but not yet embedded
  deleted_files.json            # files to remove from the vector table
  system_graph.sqlite           # nodes, edges, repo_commits, repo_coverage (schema 2)
  inventory.sqlite              # dependencies and owners (inventory on)
  lancedb/                      # chunks table (+ chunks_side with the side index)
  side_manifest.json            # side index: the published snapshot
  warmup_set.json               # swap warm-up queries (warm-up on)
  <repo>/
    chunks.ndjson               # the repo's chunks
    index_meta.json             # commit, file hashes, versions, embedder, graph coverage
    signals.json                # cross-repo signals
    graph.json                  # AST symbol graph
    GRAPH_REPORT.md             # graph quality report
    profile.json                # repo profile (LLM on)
    deps.json, owners.json      # inventory inputs (inventory on)
<data dir>/history/             # history on
  commits.sqlite                # commit-message index (FTS5), redacted
  migrate-state.json            # clone migration progress
```

Blobs (JSON, NDJSON, Markdown) are on the local filesystem by default, or in
MongoDB. Vectors are in local LanceDB, or at an `s3://` URI. The system graph
and inventory are SQLite.

---

## Retrieval

`HybridRetriever.retrieve(query)`:

1. **Classify** the query (identifier, path, error code, natural language,
   mixed) to weight the tiers.
2. **Four tiers in parallel**, each index-backed:
   - vector search (top 50; query embeddings are cached);
   - BM25 full-text over raw tokens and identifier parts (top 50);
   - symbol names: exact, or substring through a trigram index for bare
     identifiers of 3+ characters;
   - exact phrase, for multi-word queries.
3. **Fuse** with weighted reciprocal rank fusion (`CODE_SEARCH_RRF_K`), pin
   exact symbol matches first, drop duplicate content, and keep at most
   `CODE_SEARCH_MAX_PER_FILE` chunks per file.
4. **Expand through the graph**: the top hits' symbols pull in their one-hop
   neighbours (callers, callees, type references; confidence 0.7 and up).
5. **Re-rank** with a cross-encoder when one is configured; on failure, keep the
   fused order.
6. **Pack** within the token and chunk budget.

The search tools then group chunks by file (best chunk's code plus up to three
more line ranges). `CODE_SEARCH_RANKING=c1…c4` switches `search_code` to
whole-file ranking profiles. `search_exact` uses the keyword, symbol and phrase
tiers only, so it needs no embedder.

---

## Graphs

### Per-repo symbol graph

Built from tree-sitter parses (TypeScript, TSX, JavaScript, Python, Go, Java,
Rust, PHP, C#, Ruby, Kotlin) in passes: workspace packages, entity extraction,
import resolution, type references, call disambiguation, inheritance and
containment. Names resolve within a language family.

- **Import resolution** for JS and TS reads `tsconfig.json` / `jsconfig.json`
  (`paths`, `baseUrl`, `extends`, `references`), `resolve.alias` of webpack,
  vite, vitest, rollup, nuxt, craco, vue, rspack and rsbuild configs, jest
  module mappings and babel `module-resolver`. Config files are read
  statically, never executed, under size, depth and time limits.
- **Coverage.** Up to `CODE_SEARCH_GRAPH_MAX_FILES` source files per repo
  (default 20,000); over the cap, the languages supported longest come first.
  Coverage is recorded per repo and shown in answers.
- **Versioned.** A repo whose graph was built by another graph-build version or
  cap is rebuilt from its checkout without re-chunking or re-embedding.

### Cross-repo edges

Each repo's signals (routes it serves and calls, topics it produces and
consumes, tables, keys, packages …) are joined across repos by 14 strategies:
npm and workspace dependencies, shared types, env vars, shared events and
topics, HTTP routes (template-literal client URLs included), gRPC services,
database schemas, Redis keys, S3 buckets, OpenAPI contracts, docker-compose and
Kubernetes service references, and shared constants. Every edge keeps its
evidence (the route, topic, table or package) and the files on both sides.

### System graph

All repos' nodes (namespaced `<repo>::<id>`), edges and cross-repo edges, with
the commit each repo's graph was built from and a source line on nodes and
edges (schema 2), in `system_graph.sqlite`. The graph tools read it with
bounded traversals: 50,000 nodes or 1 second per search, 50,000 edges per hop,
and answers that say when they stopped.

---

## Dependency and ownership inventory

With `CODE_SEARCH_INVENTORY=1`, the per-repo pipeline parses manifests and
lockfiles (Go, npm, yarn, pnpm, Composer, pip requirements), CODEOWNERS and
`catalog-info.yaml`, scrubbing secrets, into `deps.json` and `owners.json`.
They are combined into `inventory.sqlite`, rebuilt only when something changed
and swapped in by rename, so readers see the old complete file or the new one.

---

## Tool layer

- **Answers.** Every tool shares one header (totals, `truncated:`, `repos:`,
  `coverage:`, `missing:`, `Commit:`), a size cap of about 10,000 tokens
  unless the tool takes `maxTokens`, `detailed` and `concise` formats, and
  errors as `<tool>: <what is wrong>. <what to do>.` An unexpected failure
  returns a code (`E_…`) and logs the detail.
- **Search and graph tools** read the retriever and the system graph.
- **File tools** (`read_file`, `list_tree`) read the clones directly, never
  following a symlink out of the repo and never serving `.git`.
- **`grep_code`** asks `zoekt-webserver` over gRPC, with a concurrency limit
  shared across workers.
- **Refs.** Non-default refs are fetched from GitHub as depth-1 checkouts into
  a size-bounded cache, indexed by a second Zoekt server for `grep_code`.
- **GitHub tools** call the REST and GraphQL APIs live with a token or App
  installation token. Text people wrote is wrapped in `<untrusted …>` blocks
  and, in public repos, outside contributors' text is withheld.
- **`pull_request_impact`** reads both versions of each changed file from
  GitHub, parses them, diffs the symbols, and walks dependents in the stored
  default-branch graph.
- **`ast_grep`** narrows candidate files with Zoekt by the pattern's literal
  words, then runs ast-grep in a private directory and environment, streaming
  its output with per-record and per-call caps.
- **History tools** read each clone's full default-branch history (kept by
  `clone-update` once a clone is migrated) and the commit-message index, which
  a separate child process writes. Secrets are redacted on the way out.
- **Inventory tools** query `inventory.sqlite`.

---

## Processes

**Stdio.** One process: index if needed, then serve. A scheduled re-index
(`CODE_SEARCH_REINDEX_INTERVAL`) runs in the same process.

**HTTP, single process.** Bind the port, then index; `/ready` flips when the
index can serve. Every `/mcp` request is handled statelessly.

**Cluster (`CODE_SEARCH_WORKERS` > 1).**

```
primary ── owns writes, schedules, freshness, status
  ├─ index child (forked per run; first to be killed under memory pressure)
  ├─ search host (optional, CODE_SEARCH_SEARCH_HOST=1): every index read, one cache
  ├─ commit-index child (history on)
  └─ workers 1..N ── serve /mcp; swap to a new index one at a time
```

- A failed index run fails alone; workers keep serving the previous index.
- After a run, workers move to the new index one at a time. With the search
  host, the host moves first; with warm-up on, it runs sample queries on the
  new version before switching.
- Status, readiness, rate limits, the grep pool and the ast-grep pool are
  consistent across workers through the primary.

---

## Freshness and the side index

- **Versioned clones** turn each repo folder into a symlink to a version
  directory; updates build beside it and switch with one rename. Readers pin a
  version per call.
- **The merge poller** lists default-branch heads per org through GraphQL,
  updates changed clones, re-indexes them in Zoekt, waits until `grep_code`
  sees the new commit, and marks the semantic index dirty.
- **Index on change** starts a run soon after a clone changes, rate-limited.
- **The side index** writes changed repos into a small side table and marks
  their old main rows deleted. One atomic manifest names the table versions
  readers pin, after the new rows are read back and checked. Readers merge both
  tables (vector by distance, BM25 with shared statistics). A daily fold-in
  merges the side into the main table inside a time window, with a disk budget
  check. A repo whose rows fail the check is quarantined at its last published
  state instead of blocking everyone.

---

## Trust boundaries

- **Repository content** is untrusted input. The walker skips symbolic links,
  every content read accepts only regular files inside the repo, binary files
  are refused, and bundler configs are parsed, not run.
- **GitHub text** (titles, descriptions, commit messages) is wrapped as
  untrusted for the agent; lockdown withholds outside contributors' text in
  public repos.
- **Outbound calls** go only to the embedder, reranker and LLM you configure,
  GitHub (for the GitHub tools and sources), and your OpenTelemetry endpoint.
- **Clients** are authenticated (API key or JWT) and rate-limited in HTTP mode;
  unauthenticated servers bind to localhost.

---

## Source map

| Path | What lives there |
|---|---|
| `packages/code-search-mcp/src/index.ts` | Entry point, mode dispatch, `--help` |
| `packages/code-search-mcp/src/server.ts` | Server lifecycle, auto-index, cluster, search host, freshness wiring |
| `packages/code-search-mcp/src/tools/` | One module per tool family, answer formatting, untrusted-text handling |
| `packages/code-search-mcp/src/zoekt/`, `grep-pool.ts` | Zoekt gRPC client and the shared grep limit |
| `packages/code-search-mcp/src/ref-cache.ts`, `ref-pool.ts` | Ref checkouts |
| `packages/code-search-mcp/src/github/` | Credentials (token, file, App), REST and GraphQL client, permalinks |
| `packages/code-search-mcp/src/history/` | History store, commit index, line tracking, redaction |
| `packages/code-search-mcp/src/structural/` | ast-grep runner |
| `packages/code-search-mcp/src/fresh/` | Versioned clones, `clone-update`, merge poller, index-on-change scheduler |
| `packages/code-search-mcp/src/transports/`, `middleware/` | HTTP transport, remote proxy, auth and rate limits |
| `packages/code-search-mcp/src/core/` | Config resolution |
| `packages/code-search-mcp/src/cli/`, `daemon/`, `backends/` | `code-search` CLI and the watch-and-reindex daemon |
| `packages/knowledge-core/src/indexer.ts`, `repo-pipeline.ts` | Build and embed stages |
| `packages/knowledge-core/src/chunker.ts`, `file-walker.ts`, `tree-sitter-parser.ts` | Walking and chunking |
| `packages/knowledge-core/src/embedder.ts`, `reranker.ts` | Providers |
| `packages/knowledge-core/src/vector-store.ts`, `retriever.ts`, `query-classifier.ts` | LanceDB store and hybrid retrieval |
| `packages/knowledge-core/src/ast-graph-builder.ts` | Per-repo symbol graph |
| `packages/knowledge-core/src/inventory/` | Manifest, lockfile, CODEOWNERS and catalog parsers; `inventory.sqlite` |
| `packages/knowledge-core/src/side-index/`, `search-host/`, `storage/` | Side index, search host, storage ports |
