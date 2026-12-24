# Deployment and operations

How to run code-search-mcp for a team: the server, GitHub access, Docker,
keeping the index fresh, the optional engines (Zoekt, ast-grep, history,
inventory), sizing, monitoring, upgrades and rollback. Every setting named here
is described in [configuration.md](configuration.md).

- [Pick a shape](#pick-a-shape)
- [Team server](#team-server)
- [Indexing a GitHub org: token or App](#indexing-a-github-org-token-or-app)
- [Docker](#docker)
- [Keeping the index fresh](#keeping-the-index-fresh)
- [Grep and refs](#grep-and-refs)
- [ast-grep](#ast-grep)
- [History](#history)
- [Dependency and ownership inventory](#dependency-and-ownership-inventory)
- [Workers and the search host](#workers-and-the-search-host)
- [Stateless deployments (object storage)](#stateless-deployments-object-storage)
- [Sizing](#sizing)
- [Monitoring](#monitoring)
- [Upgrading from 2.x](#upgrading-from-2x)
- [Rollback](#rollback)
- [Troubleshooting](#troubleshooting)

---

## Pick a shape

| Shape | Command | Use it for |
|---|---|---|
| Local, stdio | `code-search-mcp --local ~/code --project acme` | One developer; the index lives on the laptop |
| Local + daemon | `code-search-daemon --workspace ~/code` | Re-index on every file change while you work |
| Team server | `code-search-mcp --serve /srv/repos --project acme --auth api-key` | One index for everyone, over HTTP |
| Cluster | the same, with `CODE_SEARCH_WORKERS=4` (and `CODE_SEARCH_SEARCH_HOST=1`) | More concurrent users on one machine |
| Stateless | one writer plus read-only replicas on object storage | Pods without persistent volumes |
| Remote proxy | `code-search-mcp --remote https://search.acme.internal` | A stdio-only client talking to a team server |

**One writer per project.** A stdio server that indexes, a daemon, a server
with `CODE_SEARCH_REINDEX_INTERVAL` and `code-search index` all write the
index. Run only one of them per project at a time.

---

## Team server

```sh
export CODE_SEARCH_AUTH_API_KEYS="key-alpha,key-beta"
export CODE_SEARCH_EMBEDDING_PROVIDER=openai OPENAI_API_KEY=sk-...
export CODE_SEARCH_RERANKER_PROVIDER=none
export CODE_SEARCH_REINDEX_INTERVAL=30m
code-search-mcp --serve /srv/repos --project acme --auth api-key --port 3100
```

- **Startup.** The port is bound before the first index runs. `/health`
  answers at once; `/ready` returns 503 until the index can serve.
- **Binding.** Without auth the server binds `127.0.0.1` only. With auth and no
  `CODE_SEARCH_HOST`, it binds `0.0.0.0`. A public bind without auth logs a
  warning.
- **Stateless MCP.** Every `/mcp` request stands alone, so restarts cost
  nothing and any worker can answer any request.
- **Serving an existing index.** `code-search-mcp --serve --project acme` (no
  path) loads the index and never indexes.

### Auth

| Mode | Settings | Clients send |
|---|---|---|
| `none` | binds `127.0.0.1` | nothing |
| `api-key` | `CODE_SEARCH_AUTH_API_KEYS` (comma-separated) | `Authorization: Bearer <key>` |
| `jwt` | `CODE_SEARCH_AUTH_JWT_SECRET` (HS256), optional `CODE_SEARCH_AUTH_JWT_ISSUER` | `Authorization: Bearer <jwt>`; `exp` required, scopes in `scope` |

API keys act as admin. With JWTs, a project can require a scope and set a
query quota in `<data dir>/projects/<name>/project.yaml`:

```yaml
scopes: [team-catalogue]
quotas:
  max_queries_per_minute: 60
```

Every caller also gets a sliding-window rate limit
(`CODE_SEARCH_RATE_LIMIT_PER_MINUTE`, default 100).

### Connecting clients

```sh
# Claude Code, over HTTP
claude mcp add --transport http code-search https://search.acme.internal/mcp \
  --header "Authorization: Bearer key-alpha"
```

```json
// Any stdio client, through the built-in proxy
{
  "mcpServers": {
    "code-search": {
      "command": "npx",
      "args": ["-y", "@esankhan3/code-search-mcp", "--remote", "https://search.acme.internal"],
      "env": { "CODE_SEARCH_API_KEY": "key-alpha" }
    }
  }
}
```

### Endpoints

| Endpoint | Auth | Returns |
|---|---|---|
| `POST /mcp` | when auth is on | MCP over Streamable HTTP |
| `GET /health` | none | Liveness, project, whether the index is ready |
| `GET /ready` | none | 200 when the index can serve, else 503 |
| `GET /version` | none | Package version, Node version, platform |
| `GET /status` | none | `indexing` (status, phase, `failures`, `updates`, `lastChecked`), workers, search host, `freshness` |
| `GET /metrics` | none | Prometheus text |
| `GET /admin/api/status` | when auth is on | `/status` plus version, uptime, per-worker memory, and the `sideIndex` block |
| `POST /index` | when auth is on | Re-index on demand: `{"path": "/srv/repos", "force": false}`. 409 while a run is going; 400 for another project |

`/health`, `/ready`, `/version`, `/status` and `/metrics` need no auth. Put
the server behind your own network controls if those must not be public.

---

## Indexing a GitHub org: token or App

### The `github:` source

```sh
code-search-mcp --serve "github:acme" --project acme --auth api-key
code-search-mcp --serve "github:acme/catalogue-*" --project acme --auth api-key
```

At startup the server lists the org's repos (with the `gh` CLI when it is
installed and logged in, else through the API with your credentials), skips
archived repos, filters by the optional glob (case-insensitive), and clones
each repo with `--depth 1` into `~/.code-search/<org>/`, four at a time. Repos
already there are brought to the remote's default-branch head (depth 1).

- **Large orgs.** Every repo of the org is listed (no limit), the glob is
  applied to all of them, and the log says how many were listed and kept. To
  cap the clones, set `CODE_SEARCH_GITHUB_MAX_REPOS=<n>`: the first `n` kept
  repos are cloned and a `WARN` line names how many were left out.

- **Staying fresh.** Before each scheduled re-index
  (`CODE_SEARCH_REINDEX_INTERVAL`, say `1h`) the server lists the org again,
  clones new repos and updates the others, then indexes what changed.
  `POST /index` with the clone folder as `path` does the same on demand.
  Without an interval, clones are refreshed only at startup. Repos deleted from
  the org stay on disk until you remove them.
- **Credentials.** Clones and updates use the GitHub App (`GITHUB_APP_*`),
  `--token`, `GITHUB_TOKEN`, `GITHUB_TOKEN_FILE` or `CODE_SEARCH_GITHUB_TOKEN`,
  else the logged-in `gh`'s token. The token goes to git as an auth header in
  its environment, for `GITHUB_SERVER_URL` only: never in a URL, on the command
  line or in `.git/config`, and it is redacted from errors. Without any token,
  your own git credentials apply.
- A repo that fails to clone or update is logged and skipped; the others go on,
  and a clone whose update failed is indexed as it was.

### Token or App

Two kinds of GitHub access exist, for different jobs:

| Job | Token | GitHub App |
|---|---|---|
| `github:` source (list, clone, refresh) | `GITHUB_TOKEN`, `GITHUB_TOKEN_FILE`, `--token`, or a logged-in `gh` | yes (clone and refresh; listing uses `gh` or the App's token) |
| Live GitHub tools: `list_commits`, `get_line_history`, `get_commit_pull_requests`, `get_pull_request`, `pull_request_impact`, `explain_history` | yes | yes |
| Refs other than the default branch (`read_file`, `list_tree`, `grep_code`, `ast_grep` with `ref`) | yes | yes |
| Merge poller, `clone-update` | yes | yes |

- **Token.** `GITHUB_TOKEN`, or `GITHUB_TOKEN_FILE` to read it from a file at
  each use (rotated secrets). A classic token needs `repo` and `read:org` for
  private repos. A fine-grained token needs read access to contents, metadata,
  pull requests and issues.
- **GitHub App.** `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID` and
  `GITHUB_APP_PRIVATE_KEY_FILE`. When `GITHUB_APP_ID` is set it wins over a
  token. Installation tokens are requested read-only for `contents`,
  `metadata`, `pull_requests` and `issues`, limited to what the installation
  grants; the grants are re-read at every token mint, so a permission change
  applies within about an hour. Without `issues: read`, `get_pull_request`
  still answers and says what it could not read.
- **GitHub Enterprise.** Set `GITHUB_API_URL` and `GITHUB_SERVER_URL`.

---

## Docker

Both Dockerfiles live in `packages/code-search-mcp/`.

### Slim image (`Dockerfile`)

Node 22 on Alpine, built from this repository's source (both packages), 1.23 GB.
It defaults to HTTP on port 3100, API-key auth, `/data` for the index, `/repos`
for your code, a health check on `/health`, and the command
`--serve /repos` (project `default`). Arguments after the image name replace
that command.

```sh
docker build -f packages/code-search-mcp/Dockerfile -t code-search-mcp .

docker run -d --name code-search -p 3100:3100 \
  -v /srv/repos:/repos:ro -v code-search-data:/data \
  -e CODE_SEARCH_AUTH_API_KEYS="key-alpha,key-beta" \
  -e CODE_SEARCH_EMBEDDING_PROVIDER=openai -e OPENAI_API_KEY \
  -e CODE_SEARCH_RERANKER_PROVIDER=none \
  -e CODE_SEARCH_REINDEX_INTERVAL=1h \
  code-search-mcp --serve /repos --project acme
```

### All-in-one image (`Dockerfile.all-in-one`)

Node 22 on Debian, both packages built from this checkout, and Ollama's CPU
runtime (copied from a pinned `ollama/ollama` image, `OLLAMA_VERSION` build
argument) with `bge-m3` (embedder) pulled in. The image is 3.77 GB. Fully
offline once built. Port 4000, auth off by default, re-ranking
off, a re-index every hour (`CODE_SEARCH_REINDEX_INTERVAL=1h`; `0` turns it
off).

```sh
docker build -f packages/code-search-mcp/Dockerfile.all-in-one -t code-search-mcp:all .

# A folder of repos
docker run --rm -it -p 4000:4000 \
  -e PROJECT_NAME=acme -e INDEX_TARGET=/repos \
  -v /srv/repos:/repos:ro \
  -v code-search-data:/data -v code-search-models:/var/lib/ollama \
  code-search-mcp:all

# A GitHub org (INDEX_TARGET=github:<org>[/<glob>])
docker run --rm -it -p 4000:4000 \
  -e PROJECT_NAME=acme -e INDEX_TARGET=github:acme -e GITHUB_TOKEN \
  -v code-search-data:/data -v code-search-models:/var/lib/ollama \
  -v code-search-clones:/root/.code-search \
  code-search-mcp:all
```

The `code-search-clones` volume keeps the org's clones across restarts, so a
restart fetches only what changed instead of cloning the whole org again.

To re-rank with Ollama (slow on CPU), pull a model into the models volume and
turn it on: `docker exec <container> ollama pull qwen2.5-coder:7b`, then restart
with `-e CODE_SEARCH_RERANKER_PROVIDER=ollama` (and
`-e CODE_SEARCH_RERANKER_MODEL=<model>` for another model).

The entrypoint starts Ollama, indexes a folder `INDEX_TARGET` before it serves
(a `github:` target is cloned and indexed by the server itself, which then
answers `/ready` 503 until the index can serve), and serves `none` from the
existing `/data`. LLM repo profiles are off unless you pass `ANTHROPIC_API_KEY`
(model `sonnet`, or `CODE_SEARCH_LLM_MODEL`) or set `CODE_SEARCH_LLM_MODE`
yourself. Set `CODE_SEARCH_AUTH_MODE=api-key` and `CODE_SEARCH_AUTH_API_KEYS`
before exposing it. For an x86 image on an ARM
machine: `docker buildx build --platform linux/amd64 -f … --load .`

### docker-compose

`packages/code-search-mcp/docker-compose.yml` (Compose 2.20 or newer) builds
the slim image from the repository root as `code-search`, serving `/repos` as
project `default` on port 3100 with API-key auth. It reads `REPOS_PATH`
(mounted read-only at `/repos`), `CODE_SEARCH_PORT`, and passes through the
auth, embedding, reranker, LLM and `GITHUB_TOKEN` variables from your shell or
an `.env` file (see `.env.example`) when they are set. The reranker defaults to
`none` here.

```sh
cd packages/code-search-mcp
export CODE_SEARCH_AUTH_API_KEYS="$(openssl rand -hex 32)" REPOS_PATH=/srv/repos

# Hosted embedder
OPENAI_API_KEY=sk-... docker compose up -d

# Or a local Ollama, no key: starts ollama, pulls bge-m3 once, then code-search
docker compose --profile with-ollama up -d
```

- Without the profile no Ollama runs; with it, `code-search` waits until the
  model is pulled (`OLLAMA_EMBEDDING_MODEL`, default `bge-m3`). Pass the same
  `--profile` to later `down` or `logs` commands.
- To re-rank with Ollama: `docker compose exec ollama ollama pull qwen2.5-coder:7b`
  and set `CODE_SEARCH_RERANKER_PROVIDER=ollama`.
- Ollama runs on the CPU. For an NVIDIA GPU (with the NVIDIA container
  toolkit), add a `docker-compose.override.yml` beside the compose file:

  ```yaml
  services:
    ollama:
      deploy:
        resources:
          reservations:
            devices:
              - driver: nvidia
                count: all
                capabilities: [gpu]
  ```
- LLM repo profiles stay off unless you set `CODE_SEARCH_LLM_MODE=api` and a
  key (`ANTHROPIC_API_KEY` or `CODE_SEARCH_LLM_API_KEY`).

---

## Keeping the index fresh

By default the index reflects the code as of the last index run. Pick what
fits:

| Option | Setting | Notes |
|---|---|---|
| Scheduled re-index | `CODE_SEARCH_REINDEX_INTERVAL=30m` | Skips a tick while a run is going. Works in stdio and HTTP mode. With a `github:` source, refreshes the clones first |
| On demand | `POST /index`, or `code-search index` | From CI after merges, say |
| Daemon | `code-search-daemon --workspace <dir>` | Developer machines: watches files, debounces bursts |
| Versioned clones | `CODE_SEARCH_FRESH_CLONES=1` | Readers never see a half-updated clone |
| Merge poller | `CODE_SEARCH_MERGE_POLL_SECONDS=<n>` + `INDEX_ORGS` | Updates clones for new default-branch commits |
| Index on change | `CODE_SEARCH_INDEX_ON_CHANGE_MINUTES=<n>` | Runs soon after a clone changes |
| Side index | `CODE_SEARCH_SIDE_INDEX=1` | Small atomic updates instead of rewriting the main index |

There is no webhook receiver. Use the poller, a schedule, or `POST /index`
from your CI.

All of these run in the writer (the single process, or the cluster primary).
Re-runs are incremental: unchanged repos are skipped, only changed files are
re-chunked and only changed chunks re-embedded.

### Versioned clones and `clone-update`

With `CODE_SEARCH_FRESH_CLONES=1`, each repo folder under the clone root is a
symlink to a version directory under `.versions/<folder>/`. An update builds
the next version beside the current one and switches the link with one atomic
rename. Readers pin one version per call; old versions are deleted after 10
minutes, never during an index run.

`code-search-mcp clone-update` is the command a clone sync can call to update
clones this way. It reads folder names on stdin and prints one line per folder:

```sh
ls /srv/repos | code-search-mcp clone-update --root /srv/repos --concurrency 8
# catalogue-api	advanced
# catalogue-web	same
```

Each line is `<folder><TAB>advanced|same|skipped-locked|failed <reason>`. It
fetches with `GITHUB_TOKEN` or a token minted from the GitHub App. With history
on it also migrates clones to full history (`--cycle` and `--project` bound
that work; see [History](#history)).

Optional: a tab-separated `.repo-meta.tsv` in the clone root, one line per
repo: `<folder>\t<owner/repo>\t<pushedAt ISO>\t<PUBLIC|PRIVATE|INTERNAL>\t<disk size KB>`.
`list_repos` uses pushedAt for `sort: pushed`, lockdown uses visibility, and
`clone-update` uses the size for its disk guard.

`detect_changes` is not listed with versioned clones: there is no working tree
to diff. Use `pull_request_impact`.

### Merge poller

`CODE_SEARCH_MERGE_POLL_SECONDS=<n>` (needs `CODE_SEARCH_FRESH_CLONES=1` and
GitHub credentials). Every `n` seconds, for each org in `INDEX_ORGS`, the
poller lists the org's repos and their default-branch commit through the GitHub
GraphQL API. For each clone whose HEAD differs, it builds a new clone version,
switches the link, re-indexes that repo in Zoekt (when
`CODE_SEARCH_ZOEKT_INDEX_DIR` is set), waits until `grep_code` serves the new
commit, and marks the semantic index dirty. It spends a bounded share of the
GraphQL rate limit and backs off after failures. New, deleted and renamed repos
are left to whatever syncs your clones. State: `freshness` in `/status`;
metrics `poller_cycles_total`, `poller_swaps_total`, `poller_visible_seconds`.

### Index on change

`CODE_SEARCH_INDEX_ON_CHANGE_MINUTES=<n>`: a check every 15 seconds starts an
index run when a clone changed since the last run started, the index is ready,
no run is going, `n` minutes have passed since the last start, and the first
delay (`CODE_SEARCH_INDEX_ON_CHANGE_FIRST_DELAY_S`, default `n` minutes) has
passed. A failed run marks the change dirty again.

### Side index

With `CODE_SEARCH_SIDE_INDEX=1`, a run writes the changed repos' chunks into a
small `chunks_side` table and marks their old rows in the main table as
deleted, instead of rewriting the main table and its indexes. One atomic
manifest names the table versions readers use, so a search never sees a repo's
old and new rows together or a half-written run. A **fold-in** moves the side
rows into the main table:

| Reason | When |
|---|---|
| `window` | Inside the fold window (`CODE_SEARCH_FOLD_WINDOW`, default `21:00-01:00` UTC), once per window, when the side holds rows |
| `deletions` | Inside the window, when deleted rows reach 5% of the main table |
| `size` | The side reaches `CODE_SEARCH_SIDE_MAX_ROWS` (default 10,000), any time unless `CODE_SEARCH_FOLD_SIZE_TRIGGER=0` |

- Retraining and probe recalibration run only in the heavy window
  (`CODE_SEARCH_FOLD_HEAVY_WINDOW`, default: the fold window).
- A fold-in needs about `CODE_SEARCH_FOLD_DISK_FACTOR` (default 2) copies of
  the live index free on disk. Short of that it is skipped and logged; search
  stays correct, only slower.
- **Quarantine.** A repo whose new rows fail the check before a publish stays
  at its last published rows; the others publish. Its results carry a "may be
  stale" note. More than `max(5, 2% of changed repos)` new quarantines, or a
  failure no repo owns, fails the run and publishes nothing.
- Watch `sideIndex` in `/admin/api/status`, the `index_status` tool, and
  `code_search_side_quarantined_repos` on `/metrics` (alert above 0).
- Turning the flag off folds the side into the main table and removes the
  manifest.

---

## Grep and refs

`grep_code` (and `ast_grep`) use [Zoekt](https://github.com/sourcegraph/zoekt).
The server talks to a `zoekt-webserver` you run; it does not start one.

1. Build the binaries (needs Go). `packages/code-search-mcp/scripts/build-zoekt.sh`
   builds `zoekt-git-index` and `zoekt-webserver` at a pinned revision and
   prints their directory. Put it on `PATH` or set `ZOEKT_BIN_DIR`.
2. Index each clone into a shard directory:

   ```sh
   for repo in /srv/repos/*/; do
     zoekt-git-index -allow_missing_branches -index /srv/zoekt \
       -max_trigram_count 20000 -file_limit 2097152 "$repo"
   done
   ```

3. Serve the shards with the gRPC API:

   ```sh
   zoekt-webserver -index /srv/zoekt -listen 127.0.0.1:6070 -rpc
   ```

4. Start the server with `CODE_SEARCH_FILE_TOOLS=1`,
   `CODE_SEARCH_ZOEKT_INDEX_DIR=/srv/zoekt` (and `CODE_SEARCH_ZOEKT_ADDR` if
   the address differs).

Re-index a repo's shards when its clone changes (the merge poller does this for
you). Limits: `CODE_SEARCH_GREP_CONCURRENCY`, `_GREP_TIMEOUT_MS`,
`_GREP_MAX_MATCHES`, `_GREP_MAX_REPLY_BYTES`.

**Refs.** `read_file`, `list_tree`, `grep_code` and `ast_grep` take a `ref`.
The default branch is served from the clone with no network. Any other ref is
fetched from GitHub on first use as a depth-1 checkout, cached, and removed
after 24 hours unused or when the cache is over its limit. It needs
`CODE_SEARCH_REF_CACHE_DIR`, GitHub credentials and, for `grep_code`, a second
`zoekt-webserver` over `<CODE_SEARCH_REF_CACHE_DIR>/zoekt` at
`CODE_SEARCH_REF_ZOEKT_ADDR` (default `127.0.0.1:6071`).

## ast-grep

Install a binary (`npm install -g @ast-grep/cli`; tested with 0.51.4) or point
`CODE_SEARCH_AST_GREP_BIN` at one. `ast_grep` is listed when the file tools are
on, `CODE_SEARCH_ZOEKT_INDEX_DIR` is set and the binary is found. Zoekt narrows
candidate files by the pattern's literal words; ast-grep then matches syntax.
Limits: `CODE_SEARCH_AST_GREP_*`.

## History

Off by default. Needs `CODE_SEARCH_FILE_TOOLS=1`,
`CODE_SEARCH_FRESH_CLONES=1` and `CODE_SEARCH_HISTORY_DAYS=<days>`.

- `clone-update` migrates each clone to its default branch's full history (one
  branch, no tags), a bounded number per `--cycle`, most recently pushed first.
  Until a repo is migrated, its history answers say so.
- Migration and gc pause while the data disk is short of free space; plain
  updates go on.
- Commit messages are indexed by a second server process into
  `<data dir>/history/commits.sqlite` (SQLite FTS5), stored redacted.
- Secrets in known formats are redacted in answers, author addresses are never
  printed, and each history call writes one log line.
- On Linux, `prlimit` (util-linux) bounds git's memory during diff search;
  without it the search runs unbounded and logs a warning.
- `index_status` shows a `History:` line. Metrics:
  `code_search_history_repos`, `code_search_history_migrations_total`,
  `code_search_data_free_bytes`, `code_search_commit_index_*`.

Full history takes more disk than depth-1 clones. Check free space before you
turn it on.

## Dependency and ownership inventory

`CODE_SEARCH_INVENTORY=1`. Each index run records, per repo, what its manifests
and lockfiles declare and who its CODEOWNERS and `catalog-info.yaml` files
name, in `<data dir>/<project>/inventory.sqlite` (rebuilt only when something
changed, swapped in by rename). `index_status` shows an `Inventory:` line;
metrics `code_search_inventory_built_timestamp_seconds` and
`code_search_inventory_problem_repos`.

---

## Workers and the search host

`CODE_SEARCH_WORKERS=N` (2 to 16) forks N HTTP workers on the same port. The
primary owns all indexing and runs each index in a child process, so a heavy
run never slows the primary, and a run that dies (killed for memory, say) fails
alone while the workers keep serving. That child is the kernel's first pick
when memory runs out (`oom_score_adj` 1000). After each index, the workers swap
to the new index one at a time, answering from the old one until then.

By default every worker opens the index itself, with its own LanceDB cache.
With `CODE_SEARCH_SEARCH_HOST=1`, one **search host** process does every index
read for all workers over a local socket: one cache, one copy of LanceDB's
native memory, and at most 32 queries at once (8 vector; more wait in a queue).
The primary restarts the host if it exits or stops answering. Searches wait up
to 10 s for it, retry once, then fail with `search temporarily unavailable`.
`CODE_SEARCH_SWAP_WARMUP=1` runs a sample of queries on a new index version
before switching, so the first searches after a re-index are not cold.

Example for 4 workers, one 4 GiB host cache, index runs capped at 2 GiB:

```sh
CODE_SEARCH_WORKERS=4
CODE_SEARCH_SEARCH_HOST=1
CODE_SEARCH_SEARCH_HOST_CACHE_MAX_BYTES=4294967296
CODE_SEARCH_STORAGE_CACHE_MAX_BYTES=2147483648
```

To go back, remove `CODE_SEARCH_SEARCH_HOST=1` and restart; nothing on disk
changes.

---

## Stateless deployments (object storage)

| Store | Settings |
|---|---|
| Vectors and search indexes (LanceDB) | `CODE_SEARCH_STORAGE_VECTOR_URI=s3://bucket/prefix`, `CODE_SEARCH_STORAGE_S3_ENDPOINT`, `CODE_SEARCH_STORAGE_S3_REGION`, `CODE_SEARCH_STORAGE_S3_ALLOW_HTTP=true` for plain HTTP. Credentials from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` |
| Chunks, graphs, profiles, metadata | `CODE_SEARCH_STORAGE_BLOB_BACKEND=mongo`, `CODE_SEARCH_STORAGE_MONGO_URI`, `CODE_SEARCH_STORAGE_MONGO_DB` |
| Local cache | `CODE_SEARCH_STORAGE_CACHE_DIR` (an `emptyDir` is fine); `CODE_SEARCH_STORAGE_CACHE_MAX_BYTES` |

Run exactly one writer (a server with `CODE_SEARCH_REINDEX_INTERVAL`, or a
scheduled `code-search index` job) and any number of read-only servers:
`code-search-mcp --serve --project acme` with no path. Readers notice a new
index generation within about 30 seconds (`CODE_SEARCH_RETRIEVER_TTL_MS`).

---

## Sizing

These are rules from the code, not benchmarks. Measure on your own repos.

- **Memory.** Each process that opens the index holds a LanceDB cache, by
  default up to about 7 GB (6 GiB index + 1 GiB metadata), plus native memory
  outside it. Cap it with `CODE_SEARCH_STORAGE_CACHE_MAX_BYTES`. With several
  workers, use the search host so the index is held once. Indexing works on up
  to one repo per core, and on fewer when memory is short: it plans 1 GiB per
  parallel repo after keeping 4 GiB in reserve, and reads container limits.
  Above 200,000 system-graph nodes, community detection is skipped to save
  memory.
- **Disk.** The index (vectors, chunks, graphs) plus your clones. Add, if you
  use them: about 2× the live index free for side-index fold-ins; full
  default-branch history per clone for history; up to 5 GiB for the ref cache
  (and 5 GiB free on its disk); Zoekt shards.
- **CPU.** Indexing is the heavy part and scales with what changed. Serving
  scales with `CODE_SEARCH_WORKERS`.
- **Embedding cost.** Only new or changed chunks are embedded. Vectors are
  reused by content hash, so a rename or a revert costs little.
- **Graph size.** Each repo's graph covers up to `CODE_SEARCH_GRAPH_MAX_FILES`
  source files (default 20,000); `coverage:` lines and `index_status` name
  repos that hit the cap.

## Monitoring

- `/ready` for readiness probes, `/health` for liveness.
- `/status` for the indexing phase, the last 20 failed runs (`failures`), the
  last 20 runs that changed the index (`updates`, with rows written and
  deleted) and `lastChecked`.
- `/metrics` (Prometheus): query counts and latency, errors, tool calls
  (`code_search_tool_calls_total`), answer sizes (`code_search_answer_tok4`),
  index age, chunks per repo, graph coverage, vector-index health, quarantined
  repos, search host, poller, history and inventory gauges.
- Logs: `CODE_SEARCH_STRUCTURED_LOGS=1` for JSON lines. An unexpected tool
  failure returns a code (`E_…`) to the client and the detail goes to the log.
- Traces: `CODE_SEARCH_OTEL_ENDPOINT`. Query text stays out unless
  `CODE_SEARCH_TELEMETRY_RECORD_QUERIES=1`.

---

## Upgrading from 2.x

3.0.0 depends on `@esankhan3/anvil-knowledge-core` 1.1.0. One setting was
removed (`CODE_SEARCH_METRICS_ENABLED`, which did nothing); new tools are
opt-in.

**What changes**

- **The first index run rebuilds every repo's code graph** (system graph schema
  2, with source lines and coverage). Unchanged files are not re-chunked or
  re-embedded, but the run takes longer than usual. Until a repo is rebuilt, its
  graph is served as before, without line numbers.
- **Symbolic links are no longer followed** when indexing. Repos that track
  links get one full walk, and content indexed through them leaves the index.
- **Answer text changed in most tools.** A shared header, results grouped by
  file, graph hits as `path:line symbol`, errors as
  `<tool>: <what is wrong>. <what to do>.` Update anything that parses answers.
- **Search `maxResults` is at most 50** and counts files (chunks for
  `search_code` under `v2`).
- **New errors:** `repo` or `repos` naming no indexed repo, and "index not
  ready", are `isError: true`. `impact_analysis` on a file with no graph nodes
  is an empty answer.
- **Smaller answers:** `index_status` no longer lists every repo;
  `get_architecture` without `repo` is a summary; `read_file` returns 64,000
  bytes per call (was 200,000) and `list_tree` 40,000 characters.
- **`detect_changes` is not listed with `CODE_SEARCH_FRESH_CLONES=1`.**
- **Lockdown is on:** outside contributors' text in public repos is withheld
  unless `CODE_SEARCH_LOCKDOWN=off`.
- **`auto` embedder:** `CODE_SEARCH_EMBEDDING_API_KEY` alone no longer means
  Mistral, and it now wins over a running Ollama: the key's model or prefix
  names the provider ([table](configuration.md#embedding)). If your index was
  built that way, set `CODE_SEARCH_EMBEDDING_PROVIDER` to the provider it used.
- **`github:` sources refresh** before each scheduled re-index, with the
  server's GitHub credentials.
- **`CODE_SEARCH_METRICS_ENABLED` is gone** (it did nothing; `/metrics` is
  always served). `CODE_SEARCH_AUTO_INDEX=0` now does what it says.

**Steps**

1. Upgrade the package or image. Let the first index run finish:
   `index_status` shows `Graph: N of M repos at build version 2` when it is
   done.
2. Check clients and monitors that parse answer text.
3. Turn on what you want, one at a time: `CODE_SEARCH_INVENTORY=1`; install
   `ast-grep` for `ast_grep`; then history (`CODE_SEARCH_HISTORY_DAYS=365`
   with `CODE_SEARCH_FRESH_CLONES=1` and `CODE_SEARCH_FILE_TOOLS=1`) after
   checking disk space, since clones grow to full history.

## Rollback

- **Feature flags.** Every 3.0.0 addition is a flag: unset
  `CODE_SEARCH_HISTORY_DAYS`, `CODE_SEARCH_INVENTORY`, the search host or the
  side index and restart. Turning the side index off folds it into the main
  table first. `CODE_SEARCH_HIDDEN_TOOLS` hides a single tool (restart to
  apply).
- **Back to 2.x.** 3.0.0 rewrites the system graph in schema 2. Take a copy
  of the data directory before you upgrade; to go back, restore it with the
  2.x package, or run `code-search reset --project <name>` and re-index with
  2.x.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `No embedding provider available` | Start Ollama and `ollama pull bge-m3`, or set a provider and key |
| Error about an embedding provider, model or dimension mismatch | The index was built with another embedder. Use the original settings, or re-index with `--force` ([switching embedding provider](configuration.md#switching-embedding-provider)) |
| `Ollama reranker model … returned empty content` | Pull `qwen2.5-coder:7b`, pick another reranker, or `CODE_SEARCH_RERANKER_PROVIDER=none` |
| The CLI and the MCP client see different results | They use different project names. Pass the same `--project` |
| Exit status 2 at startup | An unknown flag or invalid value; the message names it |
| `No remote server configured` | The binary ran without `--local` or `--serve` (remote-proxy mode is the default). Add one |
| The MCP client times out on first start | The stdio server builds a missing index before it answers, which can outlast the client's timeout on a big folder. Index first with `code-search index` |
| `/ready` stays 503 | The first index is still running. Watch `/status` or the log |
| `grep_code: not available on this server` | Set `CODE_SEARCH_ZOEKT_INDEX_DIR` and run `zoekt-webserver` |
| `search temporarily unavailable` | The search host was down for more than 10 s. Check `searchHost` in `/admin/api/status` and the log |
| Slow natural-language queries on a very large index | Add real queries to `calibration_queries.json`; if still slow, pin `CODE_SEARCH_VECTOR_NPROBES` lower (trades recall for speed) |
| `get_architecture` or `get_repo_profile` has no data | Profiles need an LLM at index time: set `CODE_SEARCH_LLM_MODE` and re-index with `--force` (unchanged repos are otherwise skipped) |
