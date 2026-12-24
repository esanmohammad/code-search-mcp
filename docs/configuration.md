# Configuration

Every setting code-search-mcp 3.0.0 reads, with its default and effect.
Variables without a default are unset unless you set them. A feature marked
"off" does nothing until you set it. An invalid value for most of the newer
settings logs one warning at start and falls back to the default.

- [How settings resolve](#how-settings-resolve)
- [Command-line flags](#command-line-flags)
- [Embedding](#embedding)
- [Reranking](#reranking)
- [Retrieval and ranking](#retrieval-and-ranking)
- [Indexing](#indexing)
- [Storage and object storage](#storage-and-object-storage)
- [Server, auth and workers](#server-auth-and-workers)
- [Search host](#search-host)
- [Remote proxy](#remote-proxy)
- [Tool visibility and safety](#tool-visibility-and-safety)
- [File tools, grep and refs](#file-tools-grep-and-refs)
- [ast-grep](#ast-grep)
- [GitHub](#github)
- [Freshness](#freshness)
- [Side index](#side-index)
- [History and inventory](#history-and-inventory)
- [LLM enrichment](#llm-enrichment)
- [Observability and daemon](#observability-and-daemon)
- [Docker images](#docker-images)
- [Advanced and internal](#advanced-and-internal)

---

## How settings resolve

Five layers, lowest to highest precedence:

1. built-in defaults
2. `~/.code-search/config.yaml` (per user)
3. `<workspace>/.code-search.yaml` (per workspace: the source path, or the
   current directory)
4. `CODE_SEARCH_*` environment variables
5. CLI flags

The YAML files use the same tree as the flags, with `snake_case` or
`camelCase` keys:

```yaml
# .code-search.yaml
embedding:
  provider: openai          # auto | ollama | openai | voyage | codestral | openai-compatible | gemini-oauth | custom
  model: text-embedding-3-small
  dimensions: 1536
reranker:
  provider: none            # ollama | cohere | voyage | openai-compatible | none
retrieval:
  max_chunks: 12
indexing:
  reindex_interval_ms: 1800000   # re-index every 30 minutes
  ignore_patterns: [node_modules, .git, dist, build, generated]
```

`code-search --print-config` (or `code-search-mcp --print-config`) prints the
resolved configuration with secrets redacted and exits.

The main settings in the tree (each also a flag) are:
`server.{transport,port,host}`,
`auth.{mode,api-keys,jwt-secret,jwt-issuer,rate-limit-per-minute}`,
`storage.data-dir`, `embedding.{provider,model,dimensions,api-key,base-url,ollama-host}`,
`reranker.{provider,model,api-key,base-url,timeout-ms}`,
`retrieval.{max-chunks,max-tokens}`,
`indexing.{auto-index,reindex-interval-ms,chunking.max-tokens,chunking.context-enrichment,respect-gitignore,debounce-ms,ignore-patterns}`,
`llm.{mode,provider,model,api-key,base-url,claude-bin}`, `github.token`,
`telemetry.{otel-endpoint,structured-logs,record-queries}` and
`daemon.disabled`. Everything else in this page is an environment variable
only.

## Command-line flags

**`code-search-mcp`** (the MCP server):

| Flag | Meaning |
|---|---|
| `--local [path\|github:org[/glob]]` | Index a folder or a GitHub org's repos and serve over stdio. Without a path and with `--project`, serve an existing index |
| `--serve [path\|github:org[/glob]]` | Serve over Streamable HTTP at `/mcp`. Project defaults to `default` |
| `--remote <url>` | Stdio proxy to a team server. Also the mode with no flags at all (it reads `CODE_SEARCH_SERVER`) |
| `--project <name>` | Index name. Local mode defaults to the folder's name |
| `--api-key <key>` | Key for `--remote` |
| `--token <token>` | GitHub token for a `github:` source |
| `--force` | Re-index at startup even if an index exists |
| `--port`, `--host`, `--auth` | Shorthands for `--server.port`, `--server.host`, `--auth.mode` |
| `--<dotted.path> <value>` | Any setting in the tree above, for example `--retrieval.max-chunks 12`. `--no-<path>` sets a boolean to false |
| `--print-config`, `--help` | |
| `clone-update --root <dir> [--concurrency 8] [--cycle <id>] [--project <name>] < folders` | Update versioned clones (see [deployment.md](deployment.md#versioned-clones-and-clone-update)) |

An unknown flag exits with status 2. There is no SSE transport.

**`code-search`** (the CLI):

| Command | Meaning |
|---|---|
| `index [path] [--project n] [--force]` | Index a folder (default: the current directory) |
| `query <text> [--mode hybrid\|vector\|bm25] [--top-k N] [--repo r]… [--format text\|json\|jsonl] [--project n] [--no-daemon]` | Search from the terminal. `bm25` needs no embedder at query time |
| `status [--project n]` | Index location, counts, embedder, last index time, daemon |
| `reset [--project n]` | Delete the project's index |
| `daemon --workspace <path>` | Run the watch-and-reindex daemon |
| `serve [path] [--port N] [--auth mode]` | HTTP MCP server |
| `mcp [path]`, `mcp --remote <url>` | Stdio MCP server, or stdio proxy |

**`code-search-daemon --workspace <path>`** watches files and re-indexes after
each burst of changes. It names the project after the workspace folder and
listens on `<data dir>/daemon/<project>.sock`; `code-search query` uses it
automatically.

---

## Embedding

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_EMBEDDING_PROVIDER` | `auto` | `ollama`, `openai`, `voyage`, `codestral` (alias `mistral`), `gemini-oauth` (alias `gemini`), `openai-compatible` (alias `custom`), or `auto` |
| `CODE_SEARCH_EMBEDDING_MODEL` | per provider | Ollama `bge-m3`; OpenAI `text-embedding-3-large`. Required for `openai-compatible` |
| `CODE_SEARCH_EMBEDDING_DIMENSIONS` | `1024` | Vector size (Ollama uses the model's own size when known) |
| `CODE_SEARCH_EMBEDDING_API_KEY` | unset | Key for the chosen provider. With `auto`, see the table below |
| `CODE_SEARCH_EMBEDDING_BASE_URL` | unset | OpenAI-compatible endpoint, without `/v1`: requests go to `<base>/v1/embeddings`. With `auto`, setting it selects this endpoint |
| `CODE_SEARCH_EMBEDDING_HEADERS` | unset | Extra headers on every OpenAI-compatible request, `Name=value,Name2=value2` (for a gateway's access headers). Never replaces the key's `Authorization` |
| `CODE_SEARCH_OLLAMA_HOST` (or `OLLAMA_HOST`) | `http://localhost:11434` | Ollama address (also `embedding.ollama_host`); accepted forms below |
| `CODE_SEARCH_EMBEDDING_BATCH_SIZE` | `128` (Ollama `10`) | Texts per request |
| `CODE_SEARCH_EMBEDDING_CONCURRENCY` | `8` | Requests at once (Ollama always 1) |
| `CODE_SEARCH_EMBEDDING_TIMEOUT_MS` | `60000` | Per request |
| `CODE_SEARCH_EMBEDDING_MAX_RETRIES` | `5` | Retries with backoff |
| `CODE_SEARCH_EMBEDDING_MAX_429_RETRIES` | `30` | Retries on rate limiting |

Provider keys read from their usual variables: `OPENAI_API_KEY`,
`MISTRAL_API_KEY`, `VOYAGE_API_KEY`, `GEMINI_API_KEY` or `GOOGLE_API_KEY`.
The Gemini provider can also use a logged-in Gemini CLI;
`GEMINI_OAUTH_CLIENT_ID` and `GEMINI_OAUTH_CLIENT_SECRET` set the OAuth client
it refreshes tokens with.

**`auto` picks the first match** (set the provider explicitly on servers):

| You set | `auto` uses |
|---|---|
| `CODE_SEARCH_EMBEDDING_BASE_URL` (with `CODE_SEARCH_EMBEDDING_MODEL`, and the key if the endpoint needs one) | that OpenAI-compatible endpoint |
| `CODE_SEARCH_EMBEDDING_API_KEY` alone | the provider its model or prefix names: `sk-…` or `text-embedding-3-*` OpenAI; `pa-…` or `voyage-*` Voyage; `codestral-embed*` or `mistral-embed` Mistral. Anything else is an error that asks for `CODE_SEARCH_EMBEDDING_PROVIDER` or a base URL |
| nothing, with Ollama running | Ollama (`bge-m3`): the zero-key path |
| `MISTRAL_API_KEY`, `OPENAI_API_KEY`, `VOYAGE_API_KEY`, `GEMINI_API_KEY` / `GOOGLE_API_KEY` | that provider, in this order |
| a logged-in Gemini CLI | Gemini |

A provider's own key variable (`OPENAI_API_KEY`, …) never overrides a running
Ollama under `auto`: set `CODE_SEARCH_EMBEDDING_PROVIDER` to use it anyway.

**The Ollama address** takes the forms Ollama itself takes: `host`,
`host:port`, `:port` or an `http(s)://` URL. Without a scheme, `http://` and
port 11434 are assumed, and a bind address (`0.0.0.0`, `::`) is reached at
127.0.0.1. The environment beats a config file, with one exception: a bind
address in plain `OLLAMA_HOST` (set for `ollama serve`) does not replace
`embedding.ollama_host`.

### Switching embedding provider

An index is tied to its embedder: provider, model and dimensions are recorded at
index time. Configure another one (or start Ollama after indexing without it,
under `auto`) and `search_code` and `search_semantic` answer with a
`vector-space mismatch` error naming both, and `index_status` shows an
`Embedding mismatch` line; `search_exact` and `grep_code` keep working. Either
set the old provider back, or rebuild the embeddings:

```sh
code-search index <repos folder> --project <name> --force
# or, on a running server:
curl -X POST <server>/index -H 'Content-Type: application/json' \
  -d '{"path": "<repos folder>", "force": true}'
```

A forced run after a switch drops the stored vectors and embeds every chunk
again (paid providers bill for it), so searches find nothing until it has
finished. Nothing does this on its own: a run without `--force` (scheduled,
`POST /index`, a start-up index) is refused and writes nothing. The server
keeps serving the index as it was; the refusal shows in the log, in `/status`,
as HTTP 409 from `POST /index`, and as
`code_search_errors_total{kind="index_refused"}` in `/metrics`.

## Reranking

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_RERANKER_PROVIDER` | `ollama` | `ollama`, `cohere`, `voyage`, `openai-compatible` (alias `custom`) or `none` |
| `CODE_SEARCH_RERANKER_MODEL` (or `RERANKER_MODEL`) | `qwen2.5-coder:7b` for Ollama | Reranker model |
| `CODE_SEARCH_RERANKER_API_KEY` | unset | Key (`COHERE_API_KEY` and `VOYAGE_API_KEY` also work) |
| `CODE_SEARCH_RERANKER_BASE_URL` | unset | Endpoint for `openai-compatible` (or Ollama) |

On a machine without the reranker model, set `none`. Search falls back to the
fused order when re-ranking fails.

## Retrieval and ranking

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_RETRIEVAL_MAX_CHUNKS` | `8` | Chunks per retrieval |
| `CODE_SEARCH_RETRIEVAL_MAX_TOKENS` | `12000` | Token budget per retrieval |
| `CODE_SEARCH_RANKING` | `v2` | `search_code` ranking: `v2` ranks chunks, expands through the graph and re-ranks; `c1` to `c4` rank whole files with different vector and keyword weights. `search_code` also takes an unlisted `ranking` argument with the same values |
| `CODE_SEARCH_RRF_K` | `10` | Rank-fusion constant |
| `CODE_SEARCH_MAX_PER_FILE` | `2` | Chunks per file in a retrieval |
| `CODE_SEARCH_AUTO_ROUTE` | off | `1` or `true`: pre-filter repos by the query before searching |
| `CODE_SEARCH_VECTOR_NPROBES` | calibrated | Pin the IVF partitions probed per query (lower is faster, less recall). By default the count is calibrated against an exact scan; 150 until the first calibration |
| `CODE_SEARCH_VECTOR_RETRAIN_RATIO` | `0.3` | Retrain the vector index once rows written since training reach this share; `0` never |
| `CODE_SEARCH_RETRIEVER_TTL_MS` | `30000` | How often a read-only process checks for a new index; `0` never |

To calibrate probes on your users' queries, put a JSON array of typical
queries in `<data dir>/kb/<project>/calibration_queries.json`. The next index
run recalibrates on them.

## Indexing

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_REINDEX_INTERVAL` | `0` (off) | Re-index on a schedule: `30m`, `1h`, `6h`, or milliseconds (at least one minute). A tick is skipped while a run is going |
| `CODE_SEARCH_CHUNKING_MAX_TOKENS` | `500` | Chunk size cap |
| `CODE_SEARCH_INDEX_CONCURRENCY` | cores, capped by memory | Repos processed at once. The default plans 1 GiB per repo after keeping 4 GiB in reserve, and reads container memory limits |
| `CODE_SEARCH_GRAPH_MAX_FILES` | `20000` | Source files each repo's code graph covers (1,000 to 100,000). Changing it rebuilds the graphs it affects, without re-embedding |
| `CODE_SEARCH_INDEXING_DEBOUNCE_MS` | `500` | Daemon watcher debounce |
| `CODE_SEARCH_MAX_COMMUNITY_NODES` | `200000` | Above this many system-graph nodes, community detection is skipped to save memory |
| `CODE_SEARCH_AUTO_INDEX` | on | `0` or `false`: a server given a source path never builds a missing index at start (it only loads one); index with `code-search index` or `POST /index`. `--force` still builds |

`indexing.ignore_patterns` (YAML or flag) adds directories to skip; the default
list is `node_modules`, `.git`, `dist`, `build`, `.next`, `__pycache__`,
`.venv`, `vendor`, `target`. `.gitignore` is respected.

## Storage and object storage

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_DATA_DIR` | `$ANVIL_HOME/knowledge-base`, else `~/.anvil/knowledge-base` | Where indexes live, one folder per project |
| `CODE_SEARCH_STORAGE_VECTOR_URI` | local LanceDB | `s3://bucket/prefix` for S3 or MinIO. Credentials from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`; path-style addressing |
| `CODE_SEARCH_STORAGE_S3_ENDPOINT` / `_S3_REGION` / `_S3_ALLOW_HTTP` | unset | S3 endpoint, region (any label for MinIO), `true` for plain-HTTP endpoints |
| `CODE_SEARCH_STORAGE_BLOB_BACKEND` | `fs` | `mongo` keeps chunks, graphs, profiles and metadata in MongoDB |
| `CODE_SEARCH_STORAGE_MONGO_URI` / `_MONGO_DB` | unset | MongoDB connection |
| `CODE_SEARCH_STORAGE_CACHE_DIR` | unset | Local cache where readers pull the system graph (an `emptyDir` is fine) |
| `CODE_SEARCH_STORAGE_CACHE_MAX_BYTES` | LanceDB default (about 6 GiB index + 1 GiB metadata per process) | Caps LanceDB's in-memory cache per process |
| `CODE_SEARCH_LANCE_RETENTION_HOURS` | `1` | Age before superseded table versions are pruned |

## Server, auth and workers

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_PORT` | `3100` | HTTP port |
| `CODE_SEARCH_HOST` | `127.0.0.1` | Bind address. With auth on and no host set, the server binds `0.0.0.0` |
| `CODE_SEARCH_TRANSPORT` | `stdio` | `stdio` or `streamable-http` (`--serve` sets it). `sse` is refused |
| `CODE_SEARCH_AUTH_MODE` | `none` | `none`, `api-key` or `jwt` |
| `CODE_SEARCH_AUTH_API_KEYS` | unset | Comma-separated keys; clients send `Authorization: Bearer <key>`. Compared in constant time |
| `CODE_SEARCH_AUTH_JWT_SECRET` | unset | HS256 secret; required for `jwt` |
| `CODE_SEARCH_AUTH_JWT_ISSUER` | `code-search-mcp` | Expected `iss`. `exp` is required, `nbf` checked when present, scopes from the `scope` claim |
| `CODE_SEARCH_RATE_LIMIT_PER_MINUTE` | `100` | Per caller, sliding window |
| `CODE_SEARCH_WORKERS` | `1` | Above 1: cluster mode with that many HTTP workers (at most 16). One primary does all writes |

Per-project scopes and quotas live in `<data dir>/projects/<name>/project.yaml`:

```yaml
scopes: [team-catalogue]        # JWT scope required ("*" = admin; API keys are admin)
quotas:
  max_queries_per_minute: 60    # per caller; 429 with Retry-After
```

## Search host

Cluster mode only (`CODE_SEARCH_WORKERS` above 1).

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_SEARCH_HOST` | off | `1`: one process performs every index read for all workers, with one cache |
| `CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES` | `CODE_SEARCH_STORAGE_CACHE_MAX_BYTES` | The host's LanceDB cache |
| `CODE_SEARCH_SEARCH_HOST_MAX_QUERIES` | `32` | Searches the host runs at once |
| `CODE_SEARCH_SEARCH_HOST_VECTOR_QUERIES` | `8` | Vector searches among them |
| `CODE_SEARCH_SWAP_WARMUP` | off | `1`: run a sample of queries on a new index version before switching to it |
| `CODE_SEARCH_SWAP_WARMUP_SECONDS` | `180` | Warm-up time budget |
| `MALLOC_ARENA_MAX` | `8` for the host only | glibc malloc arenas (Linux). Set in the environment, it applies to every process of the server |

## Remote proxy

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_SERVER` (or `CODE_SEARCH_REMOTE_URL`) | unset | Team server the stdio proxy forwards to |
| `CODE_SEARCH_API_KEY` (or `CODE_SEARCH_AUTH_API_KEY`) | unset | Key the proxy sends |

## Tool visibility and safety

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_HIDDEN_TOOLS` | unset | Tool names, comma-separated, not to list or serve. Unknown names are logged and ignored |
| `CODE_SEARCH_LOCKDOWN` | `public` | `public` withholds outside contributors' GitHub text (titles, descriptions, commit lines) in public repos; `off` shows it |
| `CODE_SEARCH_PR_IMPACT` | `1` | `0` hides `pull_request_impact` |

## File tools, grep and refs

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_FILE_TOOLS` | off | `1` lists and serves `read_file`, `list_tree`, `grep_code`, `list_commits`, `get_line_history`, `get_commit_pull_requests`, `get_pull_request`, `pull_request_impact`, `ast_grep` (with Zoekt and ast-grep), and the `languages` / `paths` search filters |
| `CODE_SEARCH_SOURCES_DIR` | the directory the last index run read | Clone root the file tools read |
| `CODE_SEARCH_ZOEKT_INDEX_DIR` | unset | Zoekt shard directory. `grep_code` answers with an error until it is set |
| `CODE_SEARCH_ZOEKT_ADDR` | `127.0.0.1:6070` | gRPC address of `zoekt-webserver` |
| `CODE_SEARCH_ZOEKT_FILE_LIMIT` | `2097152` | Largest file `zoekt-git-index` indexes, in bytes |
| `ZOEKT_BIN_DIR` | `PATH` | Directory of `zoekt-git-index` |
| `CODE_SEARCH_GREP_CONCURRENCY` | `4` | Greps at once (pool-wide in a cluster) |
| `CODE_SEARCH_GREP_TIMEOUT_MS` | `10000` | Wall clock per grep, queue wait included |
| `CODE_SEARCH_GREP_MAX_MATCHES` | `1000000` | Match cap; above it totals are lower bounds |
| `CODE_SEARCH_GREP_MAX_REPLY_BYTES` | `134217728` | Largest reply accepted from Zoekt |
| `CODE_SEARCH_REF_CACHE_DIR` | unset | Where refs other than the default branch are checked out. Unset: only the default branch is served |
| `CODE_SEARCH_REF_CACHE_MAX_BYTES` | `5368709120` (5 GiB) | Ref cache size. A fetch is refused when its disk has under 5 GiB free |
| `CODE_SEARCH_REF_ZOEKT_ADDR` | `127.0.0.1:6071` | `zoekt-webserver` over `<CODE_SEARCH_REF_CACHE_DIR>/zoekt`, for `grep_code` with a `ref` |

## ast-grep

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_AST_GREP_BIN` | `ast-grep` on `PATH` | The binary `ast_grep` runs (`npm install -g @ast-grep/cli`; tested with 0.51.4). Without one the tool is not listed |
| `CODE_SEARCH_AST_GREP_THREADS` | `4` | Threads per scan |
| `CODE_SEARCH_AST_GREP_CONCURRENCY` | `2` | Calls running at once (pool-wide in a cluster) |
| `CODE_SEARCH_AST_GREP_MAX_FILES` | `5000` | Candidate files scanned per call |
| `CODE_SEARCH_AST_GREP_TIMEOUT_MS` | `20000` | Time per call |
| `CODE_SEARCH_AST_GREP_MAX_MATCHES` | `10000` | Matches counted per call |

## GitHub

| Variable | Default | Effect |
|---|---|---|
| `GITHUB_TOKEN` (or `CODE_SEARCH_GITHUB_TOKEN`, or `--token`) | unset | Token for the `github:` source, the live GitHub tools, refs and the merge poller |
| `GITHUB_TOKEN_FILE` | unset | A file holding the token, read at each use (for rotated secrets) |
| `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY_FILE` | unset | A GitHub App instead of a token, for the live GitHub tools, refs, `clone-update`, the merge poller and the `github:` source's clones. Takes precedence over a token when `GITHUB_APP_ID` is set |
| `GITHUB_API_URL`, `GITHUB_SERVER_URL` | github.com | GitHub Enterprise URLs |
| `CODE_SEARCH_GITHUB_MAX_REPOS` | unset (all) | Most repos a `github:` source clones, counted after the glob; a cap that is hit is logged as `WARN` |

The `github:` source lists repos with the `gh` CLI when it is installed and
logged in, else through the API with the token. It clones and refreshes them
with the App's or the token's credentials (else the logged-in `gh`'s), before
each scheduled re-index too; see
[deployment.md](deployment.md#the-github-source).

## Freshness

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_FRESH_CLONES` | off | `1`: versioned clones. Each repo folder becomes a symlink to a version directory, switched atomically |
| `CODE_SEARCH_MERGE_POLL_SECONDS` | off | Poll interval in seconds. Needs fresh clones and GitHub credentials |
| `INDEX_ORGS` | unset | Orgs the merge poller watches, comma-separated |
| `CODE_SEARCH_INDEX_ON_CHANGE_MINUTES` | off | Start an index run when a clone changed, at most every `n` minutes |
| `CODE_SEARCH_INDEX_ON_CHANGE_FIRST_DELAY_S` | the interval | Wait after the server is ready before the first such run |

## Side index

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_SIDE_INDEX` | off | `1`: index runs write changed repos into a small side table and publish atomically |
| `CODE_SEARCH_FOLD_WINDOW` | `21:00-01:00` | Daily fold-in window, `HH:MM-HH:MM` UTC; empty: no window |
| `CODE_SEARCH_FOLD_HEAVY_WINDOW` | the fold window | Window for vector-index retraining and probe recalibration |
| `CODE_SEARCH_SIDE_MAX_ROWS` | `10000` | Side rows that make a fold-in due |
| `CODE_SEARCH_FOLD_SIZE_TRIGGER` | on | `0`: size alone does not start a fold-in outside the window |
| `CODE_SEARCH_FOLD_DISK_FACTOR` | `2` | Copies of the live index a fold-in needs free on disk |

## History and inventory

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_HISTORY_DAYS` | off | Days of history the history tools answer for (for example `365`). Needs `CODE_SEARCH_FILE_TOOLS=1` and `CODE_SEARCH_FRESH_CLONES=1`. `clone-update` then keeps each default branch's full history |
| `CODE_SEARCH_INVENTORY` | off | `1`: record dependencies and owners at index time, in `inventory.sqlite`, and list the four tools over them |

## LLM enrichment

Optional. With an LLM, indexing writes a profile per repo (role, domain, stack,
endpoints) and infers the service mesh; `get_repo_profile` and
`get_architecture` read them.

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_LLM_MODE` | `none` | `api`, `cli` (a `claude` binary) or `none`. `api` without a key falls back to `none` with a warning |
| `CODE_SEARCH_LLM_PROVIDER` | `anthropic` | `anthropic`, or another value such as `openai-compatible`, which posts to `<LLM_BASE_URL>/v1/chat/completions` |
| `CODE_SEARCH_LLM_MODEL` | `sonnet` | Model name, passed as is |
| `CODE_SEARCH_LLM_API_KEY` | `ANTHROPIC_API_KEY`, then `OPENAI_API_KEY` | API key |
| `CODE_SEARCH_LLM_BASE_URL` | unset | Endpoint for non-Anthropic providers, without `/v1` |
| `CODE_SEARCH_LLM_HEADERS` | unset | Extra headers, `Name=value,…` |
| `CODE_SEARCH_CLAUDE_BIN` (or `CLAUDE_BIN`) | `claude` | Binary for `cli` mode |

These are passed to the LLM runner as `ANVIL_LLM_*` variables (`ANVIL_LLM_MODE`,
`ANVIL_LLM_PROVIDER`, `ANVIL_LLM_MODEL`, `ANVIL_LLM_API_KEY`,
`ANVIL_LLM_BASE_URL`, `ANVIL_LLM_HEADERS`, `ANVIL_CLAUDE_BIN`); setting those
directly takes precedence.

## Observability and daemon

| Variable | Default | Effect |
|---|---|---|
| `CODE_SEARCH_STRUCTURED_LOGS` | off | `1` or `true`: one JSON object per log line |
| `CODE_SEARCH_TELEMETRY_RECORD_QUERIES` | off | `1` or `true`: keep query text in traces |
| `CODE_SEARCH_OTEL_ENDPOINT` | `OTEL_EXPORTER_OTLP_ENDPOINT` | OpenTelemetry (OTLP) export endpoint |
| `CODE_SEARCH_OTEL_HEADERS` | `OTEL_EXPORTER_OTLP_HEADERS` | Headers for the OTLP exporter, `Name=value,Name2=value2` |
| `CODE_SEARCH_DAEMON_DISABLED` | off | `1`: the CLI never routes queries to a running daemon |

## Docker images

Read by the images' own scripts and files, not by the server:

| Variable | Used by | Effect |
|---|---|---|
| `PROJECT_NAME` | `Dockerfile.all-in-one` | Project to index and serve (default `my-code`) |
| `INDEX_TARGET` | `Dockerfile.all-in-one` | A path, `github:<org>[/<glob>]`, or `none` to serve an existing `/data` (default `/repos`) |
| `REPOS_PATH` | `docker-compose.yml` | Host folder mounted read-only at `/repos` (default `./repos`) |
| `OLLAMA_EMBEDDING_MODEL` | `docker-compose.yml` | Model the `with-ollama` profile pulls (default `bge-m3`) |

## Advanced and internal

| Variable | Effect |
|---|---|
| `ANVIL_HOME` | Parent of the default data directory (`$ANVIL_HOME/knowledge-base`) |
| `CODE_SEARCH_SEARCH_HOST_SOCKET` | Set by the server for its workers; do not set it yourself |
