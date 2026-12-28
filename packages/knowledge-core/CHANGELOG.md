# Changelog

## 1.1.3 - 2026-12-28

### Fixed

- **Side index: unused index copies of main.** Main was pruned only by
  LanceDB's `optimize`, in the fold window, and every `optimize` first writes
  a new copy of every index. The copies made by the fold-in and its follow-up
  prunes were newer than the pinned versions, so several unused copies stayed
  on disk all day. Every side-index run now calls `pruneUnpinnedMain`: it
  deletes the manifests of the main versions no published manifest needs,
  then the `_indices` directories no remaining manifest reads. It writes no
  index copy and needs no window or disk budget. It deletes no directory
  unless every manifest parses, no manifest lists a directory twice, and
  Lance counts the same index segments for every kept version. It skips a
  remote store, a tagged table, a table without V2 manifest names, and the
  first (bootstrap) publish. The data files of pruned versions go at a later
  fold-in, once LanceDB's 7-day protection has passed.
- The optimize-based main prune and its manifest fields (`mainPruneAfter`,
  `mainPruneVersion`, `mainPruneVersionTime`) are removed. A manifest that
  still has them loads, and the next publish drops them.
- A zero or negative `CODE_SEARCH_LANCE_RETENTION_HOURS` counts as 1 h
  instead of letting a prune delete versions still in their window.
- **`ownedBy`**: an owner query says whether its qualifier is an org
  (`@org/team`) or a catalog namespace (`group:default/team`), so an org also
  matches the `default` namespace and the `default` namespace matches
  CODEOWNERS teams of any org (`qualifierFrom`). Without it the match stays
  exact.

### Upgrading and rolling back

- No rebuild. The first side-index run after upgrading prunes the unused
  versions of main. Rolling back to 1.1.2 brings back the nightly prune only.

## 1.1.2 - 2026-12-26

### Fixed

- **Code graph: `uses` edges for imports of later files.** A named import got
  its `uses` edge while symbols were still being registered, so an import of a
  symbol defined in a file that sorts later had none, in full builds and in
  incremental updates. The edges are now emitted after every file's symbols
  are registered. A call, type or parent name defined in two imported files
  now resolves to the first id in string order, so the graph no longer depends
  on file order. Graph build version 3: the first index run rebuilds every
  repo's graph once (no re-chunking or embedding calls).
- An incremental graph update stored each edge from an unchanged file into a
  changed one twice; it is stored once.
- **Inventory: repositories with no commits** get ok, empty dependency and
  ownership records instead of failed ones ("parser error"). Dependency and
  ownership records are version 2, so the first index run extracts every
  repo's records once more; the store reads both versions meanwhile.
- **One entry per name@version** in npm and yarn v1 lockfiles when a package
  is also installed under an alias (pnpm already did this). An install under
  the package's own name drops the alias; a package installed only under an
  alias keeps it; a dependency declared by alias keeps its label. A transitive
  alias install next to an own-name install is found by the real name only.
- **Unchanged empty repositories are skipped.** A repository with no commits
  was treated as changed on every index run (chunked, graphed and its
  inventory extracted again). It is now recorded as empty (`emptyRepo` in
  `index_meta.json`) and skipped while it still has no commits; its first
  commit indexes it as a first index.

### Upgrading and rolling back

- Expect a longer first index run after upgrading: every graph is rebuilt and
  every inventory record extracted once. Rolling back to 1.1.1 costs the same
  once more (1.1.1 treats a build-3 graph as stale and rewrites version 2
  records as version 1).

## 1.1.1 - 2026-12-24

### Fixed

- `index_generation` is replaced atomically, so a reader polling it no longer
  sees a truncated file while a reindex writes it.

## 1.1.0 - 2026-12-23

The retrieval engine of `@esankhan3/code-search-mcp` 3.0.0.

### Security

- Symbolic links in a repository are no longer followed when indexing. The
  walker skips them, and every read of repository content (indexer, chunker,
  config discovery, profiler, workspace detector, inventory) accepts only a
  regular file inside the repo (`safe-fs` exports). An index written by an
  earlier release gets one full walk of each repo that tracks links, so what
  was indexed through them is removed.

### Added

- JS and TS import resolution in the code graph: `tsconfig.json` /
  `jsconfig.json` (`paths`, `baseUrl`, `extends`, `references`; the nearest
  config wins), `resolve.alias` and module roots of webpack, vite, vitest,
  rollup, nuxt, craco, vue, rspack and rsbuild configs, jest
  `moduleNameMapper`, `moduleDirectories` and `modulePaths`, babel
  `module-resolver`, and root-absolute specifiers. Config files are read
  statically and never executed, under size, depth and time limits. Import
  specifiers come from the parse, so multi-line imports, `export ... from` and
  `import()` count; `.mjs`, `.cjs`, `.mts`, `.cts` and TS-ESM `.js` specifiers
  resolve.
- `CODE_SEARCH_GRAPH_MAX_FILES`: source files each repo's graph covers
  (default 20,000, was a fixed 5,000; 1,000 to 100,000).
- Graph build version (`GRAPH_BUILD_VERSION`). `index_meta.json` records
  `graphVersion`, `graphCap` and the repo's coverage.
- Graph store schema 2: a source line on nodes and edges, a `repo_coverage`
  table, and counting and coverage reads.
- File ranking profiles for hybrid search: `ranking` (or
  `CODE_SEARCH_RANKING`) picks `v2` (default, the chunk ranking as before) or
  `c1` to `c4`, which rank whole files and return them in `files`.
- Dependency and ownership inventory, off unless `CODE_SEARCH_INVENTORY=1`:
  manifest and lockfile parsers (Go, npm, yarn, pnpm, Composer, pip
  requirements), CODEOWNERS and `catalog-info.yaml` readers, and
  `inventory.sqlite` (`getInventoryStore`, `readInventoryStatus`).
- `GraphStore` (returned by `getGraphStore`) has new methods: `countCallers`,
  `countDependencies`, `callersByRepo`, `dependenciesByRepo`, `repoCoverage`,
  `hasModule`, `crossRepoCounts` and `nodeLines`. `GraphStorePort` keeps its
  1.0 method set, so code that implements the port needs no change.
- Exports: `redact`, `openSqliteDatabase`, `publishSqliteFile`,
  `estimateFoldNeedBytes`, `graphLanguageOf`, `parseTree`, `isTestPath`, and the
  `safe-fs`, `js-resolve` and `inventory` modules.
- New dependencies: `semver` and `yaml`.
- `findVectorSpaceMismatch`, `describeEmbeddingSpace`,
  `VectorSpaceMismatchError`, `EmbeddingUnavailableError`, `INDEX_REFUSED`,
  `normalizeOllamaHost`, `isBindAllOllamaHost`, an optional `endpoint` on
  `EmbeddingProvider`, and `getRetriever(project, config, { keywordOnly: true })`
  for callers that never embed a query.

### Changed

- **`auto` embedder:** a generic key names its provider by model or prefix
  (`sk-…` OpenAI, `pa-…` Voyage, `codestral-embed` Mistral) and wins over a
  running Ollama; a key nothing names is an error. It no longer means Mistral.
  A provider's own key variable is read without a deprecation warning.
- **`indexProject`, `indexFromPath` and `indexFromRemotes` refuse a run without
  `force`** after the embedding provider, model or dimensions changed, when the
  index holds vectors: nothing is written. `buildKB` and `embedChunks` called
  separately are not checked.
- **Every repo's code graph is rebuilt on the first run after upgrading.** A
  repo whose chunks are current gets a graph-only job: no re-chunking and no
  embedding calls. The first run takes longer than usual.
- **The system graph file moves to schema 2.** A schema 1 file is still served,
  without lines, until the run rebuilds it; it is never altered in place.
- `GraphStore.callers` and `dependencies` list each neighbour once per
  relation, ordered by the neighbour's repo, file and line, and
  `crossRepoEdges` returns a fixed order.
- A graph over the file cap is logged and recorded in `index_stats.json`.

### Fixed

- Ollama hosts without a scheme, or naming a bind address (`0.0.0.0:11434`),
  work for the embedder, the re-ranker and `auto`.
- A forced run after an embedding change embeds every chunk again instead of
  keeping the old vectors.

## 1.0.2 - 2026-12-21

### Added

- C# (`.cs`), Ruby (`.rb`, `.rake`) and Kotlin (`.kt`, `.kts`) symbol extraction
  with tree-sitter: namespaces, classes, interfaces, structs, enums, records,
  modules, methods (Ruby `def self.x` included), properties, functions and
  objects become entities and chunk boundaries, with imports, calls, type
  references and inheritance in the AST graph. These files were not indexed
  before, so exact-symbol search could not find their definitions. The Kotlin
  grammar is vendored in `grammars/` (tree-sitter-kotlin 1.1.0, MIT, licence
  beside it), so installing needs no native build. C# also yields constructors,
  fields, events and delegates, Kotlin typealiases, and Ruby methods after
  `private` / `protected` are marked not exported.

### Changed

- tree-sitter parsing has a budget per file: 1.5 s, and source over 2,000,000
  characters is not parsed. A file over either is split by the regex
  extraction instead (a warning once per file; `treeSitterFallbackCount()`
  counts them). A grammar can be quadratic on generated code (Kotlin: 4,000
  one-line classes take 3 s). A grammar that failed to load is no longer retried
  for every file.
- Over the AST graph's 5,000-file cap, files of the earlier languages are
  taken before C#, Ruby and Kotlin files.
- Files of those languages are re-split once after upgrading: the set of
  indexable files changed (`SOURCE_SET_VERSION` 3), so each repo gets one full
  walk, and only files that were not indexed before are chunked and embedded.
  Unchanged files of every other language keep their chunks and vectors.

## 1.0.1 - 2026-12-19

### Fixed

- Side index: the first run over a main table built by an older writer failed
  verification (`chunks_side lacks index entityName_idx`) and published nothing.
  The scalar indexes skipped any column that already had an index of any kind,
  so `entityName`, which also carries the trigram full-text index, never got its
  btree on new tables. Only a scalar index now counts: new tables, including the
  side table, get `entityName_idx` like older mains.

## 1.0.0 - 2026-12-16

First stable release.

### Added

- Side index (`CODE_SEARCH_SIDE_INDEX=1`, off by default): an index run writes
  changed repos into a small side table and publishes a manifest atomically;
  readers merge main and side at pinned versions, with BM25 scored on the
  statistics of both. Daily fold-in by window, size or deletions, behind a disk
  budget; per-repo quarantine; rollback of unpublished writes; version cleanup.
  Exports: `sideIndexOn`, `sideIndexStatus`, `sideIndexFoldDue`,
  `sideQuarantine`, `readSideManifest`, `decideFold`, `foldWindows` and related
  types.
- Search host snapshots: an optional `snapshot` request field, a `snapshot` op
  and the `snapshot-gone` error; `SnapshotGoneError`. Swap warm-up
  (`CODE_SEARCH_SWAP_WARMUP=1`) with a stored `warmup_set.json`.
- `HybridRetriever.retrieve` option `filter` (a SQL predicate);
  `RetrieveOptions` and `RetrieverSnapshot`.
- `VectorStorePort.fileChunkRanges`; a `repo_commits` table in the system graph
  (the commit each repo's graph was built from); `loadProfilesByRepo`.
- `.mjs`, `.cjs`, `.mts` and `.cts` files are indexed (as JavaScript and
  TypeScript). `SOURCE_SET_VERSION` (now 2) is recorded per repo in
  `index_meta.json` as `sourceSetVersion`.
- Atomic JSON writes for index metadata, so a killed run never leaves a
  truncated `index_stats.json`.

### Changed

- **Every repo gets one full walk on its next update** after upgrading from an
  earlier release (its `index_meta.json` has no `sourceSetVersion`). Unchanged
  files are not re-chunked or re-embedded.
- **Port interfaces grew.** Code that implements `VectorStorePort` must add
  `fileChunkRanges`, accept an optional `filter` in `getChunksByEntity` and
  options in `optimizeIndexes`. The graph store gains `repoCommits` and
  `setRepoCommits`.

### Deprecated

- Provider classes still read vendor environment variables (`MISTRAL_API_KEY`,
  `OPENAI_API_KEY`, `VOYAGE_API_KEY`, `COHERE_API_KEY`, `OLLAMA_HOST`) when the
  config gives no credential, with a one-time stderr warning. The warning says
  these reads are removed in 1.0; they are still present in 1.0.0. Pass
  credentials through the config.
