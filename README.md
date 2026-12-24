<h1 align="center">
  <img src="assets/banner.svg" alt="code-search-mcp: MCP server for semantic code search across all your repositories, for Claude Code, Cursor and other AI coding agents" width="100%">
</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@esankhan3/code-search-mcp"><img src="https://img.shields.io/npm/v/@esankhan3/code-search-mcp?label=npm&color=cb3837" alt="npm version"></a>
  <a href="https://github.com/esanmohammad/code-search-mcp/actions/workflows/ci.yml"><img src="https://github.com/esanmohammad/code-search-mcp/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-339933" alt="Node.js 20 or newer">
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-server-6e56cf" alt="MCP server"></a>
  <a href="https://glama.ai/mcp/servers/esanmohammad/code-search-mcp"><img src="https://glama.ai/mcp/servers/esanmohammad/code-search-mcp/badges/score.svg" alt="code-search-mcp MCP server on Glama"></a>
</p>

**code-search-mcp** is an open-source **MCP server for code search**. It gives
AI coding agents such as **Claude Code**, **Cursor** and VS Code semantic code
search, exact search, a call graph and cross-repo answers **across all your
repositories**: answers that `grep` and a vector store alone cannot give. It
runs on your laptop over stdio, or as one self-hosted HTTP server for a whole
team. The index stays on your machine or your servers.

```text
You:   Who calls normaliseIsbn, in any repo?
Agent: find_callers → catalogue-api  src/server.ts:7 lookupBook — const key = normaliseIsbn(isbn);

You:   Which services call GET /api/books/:isbn?
Agent: get_cross_repo_edges → catalogue-web → catalogue-api (http) — API endpoint: /api/books/:param

You:   If I change normaliseIsbn, what breaks?
Agent: impact_analysis → hop 1: src/server.ts:7 lookupBook (calls), src/server.ts:2 (uses)

You:   Which repos still use isbn-tools 1.x, and who owns them?
Agent: find_package_usage + get_owners
```

<sub>Output trimmed from a real run over two small example repos.</sub>

```sh
ollama pull bge-m3      # a local embedder; or use an API key, see Quick start
claude mcp add code-search -e CODE_SEARCH_RERANKER_PROVIDER=none -- npx -y @esankhan3/code-search-mcp --local ~/code/library-catalogue
```

---

## Contents

- [Semantic and exact code search for AI agents](#semantic-and-exact-code-search-for-ai-agents)
- [MCP tools](#mcp-tools)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Configuration](#configuration)
- [Security and privacy](#security-and-privacy)
- [Self-hosted MCP server for teams](#self-hosted-mcp-server-for-teams)
- [FAQ](#faq)
- [Documentation](#documentation)
- [Contributing](#contributing) · [License](#license)

---

## Semantic and exact code search for AI agents

Agents work out what code does by searching it. The usual tools leave gaps:

| An agent needs to… | Plain `grep` | Embeddings only | code-search-mcp |
|---|---|---|---|
| Find code from a plain-words question | No | Yes | Yes: keyword, symbol, phrase and vector search, fused |
| Find an exact identifier or error string | Yes | Often misses | Yes: exact symbol and phrase tiers, plus Zoekt literal and regex search |
| Rank results instead of listing every line | No | Yes | Yes, grouped by file |
| See who calls a function, and what it calls | No | No | Yes: `find_callers`, `find_dependencies`, `trace_path` |
| Know what a change breaks, across repos | No | No | Yes: `impact_analysis`, `detect_changes`, `pull_request_impact` |
| Follow HTTP, gRPC and topic links between services | No | No | Yes: `get_cross_repo_edges` |
| Answer "why is this line like this?" | No | No | Yes: blame, diffs and pull requests (history on) |
| Answer "who uses this package?" and "who owns this?" | No | No | Yes: dependency inventory and owners (inventory on) |
| Search by syntax, not text | No | No | Yes: `ast_grep` |

What you get:

- **Hybrid search that finds the right code.** Exact identifiers, partial names
  (`SearchResponse` finds `InvoiceSearchResponse`), error strings and
  plain-English questions go through one query path.
- **A symbol graph.** Callers, callees, call chains, dead code and the blast
  radius of a change, with `path:line` for every hit. Built from tree-sitter
  parses of 11 languages; JS and TS imports resolve through `tsconfig` paths and
  bundler aliases.
- **A system graph across repos.** 14 detectors link HTTP routes, gRPC
  services, Kafka and other topics, database tables, Redis keys, S3 buckets,
  OpenAPI contracts, docker-compose and Kubernetes service references, env
  vars, shared types and constants, and package dependencies, each link with
  the evidence that produced it.
- **Exact search when you need it.** Literal and RE2 regex search over every
  line ([Zoekt](https://github.com/sourcegraph/zoekt)), structural search
  ([ast-grep](https://ast-grep.github.io/)), and file reads at any branch, tag
  or commit.
- **Change and history tools.** What a pull request changes in the graph and
  what depends on it; blame, diffs and commit search with the pull requests
  behind them.
- **Dependencies and ownership.** Which repos use a package at which resolved
  version; who owns a repo, folder or file from CODEOWNERS, `catalog-info.yaml`
  and git authorship.
- **Built to be trusted.** Answers say what they left out and what they
  searched. A mismatched embedder is an error, never silent wrong results.
  Text people wrote on GitHub is marked as untrusted.

---

## MCP tools

17 tools are on by default. Each group below names the setting that adds it.
Set them all and the server lists 33 (34 tools exist; `detect_changes` is not
listed with versioned clones, which history needs).
Full reference with arguments and examples: [docs/tools.md](docs/tools.md).

### Search

| Tool | What it does | Needs |
|---|---|---|
| `search_code` | Ranked search: keyword, exact symbol, exact phrase and embedding matches, fused and grouped by file. Start here | default |
| `search_semantic` | Embedding similarity only, for concept questions with no names in them | default |
| `search_exact` | Keyword search led by exact and partial symbol names and phrases. Works without an embedder | default |
| `get_code_snippet` | The source of one symbol by `repo::file::entity`, cheaper than reading the file | default |
| `grep_code` | Every line matching a literal or RE2 regex, with exact totals | file tools + Zoekt |
| `ast_grep` | Structural search with an ast-grep pattern or YAML rule | file tools + Zoekt + `ast-grep` |

### Files

| Tool | What it does | Needs |
|---|---|---|
| `read_file` | A file with line numbers, at the default branch or any `ref` | file tools |
| `list_tree` | Files and directories under a path, to a depth | file tools |

### Call graph and impact analysis across repositories

| Tool | What it does | Needs |
|---|---|---|
| `find_callers` / `find_dependencies` | Who calls a symbol, and what it calls, grouped by repo | default |
| `trace_path` | Shortest call chain between two symbols, or what is reachable from one | default |
| `impact_analysis` | Everything that depends on a file or symbol, up to 5 hops, across repos | default |
| `search_graph` | Symbols by name, type, file or repo, ranked by how connected they are | default |
| `find_dead_code` | Symbols nothing references (a heuristic) | default |
| `get_repo_graph` | One repo's most connected symbols and their edges | default |

### Cross-repo and overview

| Tool | What it does | Needs |
|---|---|---|
| `get_cross_repo_edges` | Links between repos (routes, topics, tables, packages …) with their evidence | default |
| `get_architecture` | Repo roles, key flows and how services connect | default; data comes from an LLM (`CODE_SEARCH_LLM_MODE`) |
| `list_repos` | Indexed repos with role, domain and description, 100 per page | default |
| `get_repo_profile` | A repo's stack, structure and endpoints | default; profiles come from an LLM (`CODE_SEARCH_LLM_MODE`) |

### Changes and history

| Tool | What it does | Needs |
|---|---|---|
| `detect_changes` | Your working-tree diff → changed symbols → their dependents | default (not with versioned clones) |
| `pull_request_impact` | What a pull request or `base...head` changes in the graph, and what depends on it | file tools + GitHub |
| `list_commits` | Commits of a repo, newest first, filtered by ref, date, author, message or path | file tools + GitHub |
| `get_line_history` | The commits that changed some lines, with each change | file tools + GitHub |
| `get_commit_pull_requests` | The pull requests that contain up to 50 commits | file tools + GitHub |
| `get_pull_request` | One pull request in full: description, reviews, linked issues, files | file tools + GitHub |
| `get_diff` | The diff of a commit, or between two refs | history |
| `get_blame` | Who last changed each line | history |
| `explain_history` | Why some lines or a symbol look as they do: commits plus their pull requests | history |
| `search_history` | Search commit messages across repos, or diffs (`git log -S` / `-G`) | history |

### Dependencies and ownership

| Tool | What it does | Needs |
|---|---|---|
| `find_package_usage` | Which repos use a package, at which resolved version, direct or transitive | inventory |
| `get_repo_dependencies` | One repo's dependencies, grouped by manifest | inventory |
| `get_owners` | Who owns a repo, folder or file: CODEOWNERS, catalog, git authorship | inventory |
| `find_owned_by` | What a team or user owns across repos, and where sources disagree | inventory |

### Index

| Tool | What it does | Needs |
|---|---|---|
| `index_status` | Embedder, last index time, vector-index health, repos with gaps | default |

<details>
<summary><b>What the "Needs" column means</b></summary>

| Needs | Setting |
|---|---|
| file tools | `CODE_SEARCH_FILE_TOOLS=1` (adds 8 tools: `read_file`, `list_tree`, `grep_code`, `list_commits`, `get_line_history`, `get_commit_pull_requests`, `get_pull_request`, `pull_request_impact`) |
| Zoekt | `CODE_SEARCH_ZOEKT_INDEX_DIR` set and a `zoekt-webserver` running. Without it `grep_code` is listed but answers with an error that points to `search_exact` |
| `ast-grep` | An `ast-grep` binary on `PATH` or in `CODE_SEARCH_AST_GREP_BIN` (`npm install -g @ast-grep/cli`) |
| GitHub | `GITHUB_TOKEN`, `GITHUB_TOKEN_FILE`, or a GitHub App (`GITHUB_APP_*`) |
| history | `CODE_SEARCH_HISTORY_DAYS=<days>` with `CODE_SEARCH_FILE_TOOLS=1` and `CODE_SEARCH_FRESH_CLONES=1` (adds 4 tools) |
| inventory | `CODE_SEARCH_INVENTORY=1` (adds 4 tools) |
| versioned clones | `CODE_SEARCH_FRESH_CLONES=1` hides `detect_changes`: those clones have no working tree to diff |

`CODE_SEARCH_HIDDEN_TOOLS=name,name` hides any tool. `CODE_SEARCH_PR_IMPACT=0`
hides `pull_request_impact`.
</details>

Every answer starts with a short header: totals, `truncated:` (what was left
out and which input shows more), `coverage:` (what an empty answer searched)
and the commit it was read at. Most tools take `response_format: "concise"`
for one line per hit, about a third of the size. MCP resources are also served:
`code-search://repos`, `code-search://system-graph`,
`code-search://repo/{name}/profile` and `code-search://repo/{name}/graph`.

---

## Quick start

You need **Node.js 20+**, **git**, and an embedder: a local
[Ollama](https://ollama.com) (free, offline) or a hosted embedding API key.

<table>
<tr><th>Local, offline (Ollama)</th><th>Hosted embedder (OpenAI)</th></tr>
<tr><td>

```sh
ollama pull bge-m3
```

</td><td>

```sh
export CODE_SEARCH_EMBEDDING_PROVIDER=openai
export OPENAI_API_KEY=sk-...
```

</td></tr>
</table>

Mistral, Voyage, Gemini and any OpenAI-compatible endpoint work too; see
[docs/configuration.md](docs/configuration.md#embedding). Search re-ranks with
a local Ollama model by default (`qwen2.5-coder:7b`). If you have not pulled it,
set `CODE_SEARCH_RERANKER_PROVIDER=none`.

### 1. One folder in your MCP client

Point it at one repo or a folder full of repos. Each git repository inside
becomes a repo in the index.

```sh
# Index once from the terminal (the server indexes before it answers its first request)
npx -y -p @esankhan3/code-search-mcp code-search index ~/code --project acme
npx -y -p @esankhan3/code-search-mcp code-search query --project acme "where do we compute late fees"
```

**Claude Code**

```sh
claude mcp add code-search \
  -e CODE_SEARCH_RERANKER_PROVIDER=none \
  -- npx -y @esankhan3/code-search-mcp --local ~/code --project acme
```

**Cursor** (`~/.cursor/mcp.json`) or **Claude Desktop** (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "code-search": {
      "command": "npx",
      "args": ["-y", "@esankhan3/code-search-mcp", "--local", "/Users/me/code", "--project", "acme"],
      "env": { "CODE_SEARCH_RERANKER_PROVIDER": "none" }
    }
  }
}
```

**VS Code** (`.vscode/mcp.json`)

```json
{
  "servers": {
    "code-search": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@esankhan3/code-search-mcp", "--local", "${workspaceFolder}", "--project", "acme"],
      "env": { "CODE_SEARCH_RERANKER_PROVIDER": "none" }
    }
  }
}
```

Add `OPENAI_API_KEY` and `CODE_SEARCH_EMBEDDING_PROVIDER` to `env` if you use
a hosted embedder. Use the same `--project` and the same embedder settings
everywhere, so the CLI and the server share one index. Then ask your agent: *"Use code-search to find where
overdue fines are calculated, and who calls it."*

The server loads an existing index and does not re-index on start. Keep it
fresh with `code-search-daemon --workspace ~/code` (watches files) or
`CODE_SEARCH_REINDEX_INTERVAL=30m`.

### 2. A self-hosted team server over a GitHub org

One index for everyone, over Streamable HTTP at `/mcp`. The server clones the
org's repos at startup, with `GITHUB_TOKEN`, a GitHub App or a logged-in `gh`,
and pulls new commits and new repos before each scheduled re-index.

```sh
export GITHUB_TOKEN=ghp_...                      # read access to the org's repos
export CODE_SEARCH_EMBEDDING_PROVIDER=openai OPENAI_API_KEY=sk-...
export CODE_SEARCH_RERANKER_PROVIDER=none
export CODE_SEARCH_AUTH_API_KEYS="$(openssl rand -hex 32),$(openssl rand -hex 32)"   # one per client
export CODE_SEARCH_REINDEX_INTERVAL=1h

npx -y @esankhan3/code-search-mcp --serve "github:acme" --project acme --auth api-key --port 3100
```

`github:acme/api-*` limits it to repos matching a glob. Every repo of the org
is listed, however many there are (`CODE_SEARCH_GITHUB_MAX_REPOS` caps the
clones if you want). The port opens once the clones are in place; `/ready` answers 503 until the first index can serve.
`CODE_SEARCH_REINDEX_INTERVAL` also pulls new commits and new repos before
each run. With auth on the server binds `0.0.0.0`; without auth it binds
`127.0.0.1` only.

Connect each developer:

```sh
claude mcp add --transport http code-search https://search.acme.internal/mcp \
  --header "Authorization: Bearer <one of the keys>"
```

Clients that speak only stdio can use the built-in proxy:
`code-search-mcp --remote https://search.acme.internal` with
`CODE_SEARCH_API_KEY` set. For a GitHub App instead of a token, JWT auth,
workers, freshness and history, see [docs/deployment.md](docs/deployment.md).

### 3. Docker

Two Dockerfiles ship in [`packages/code-search-mcp`](packages/code-search-mcp). Build from the repository root.

<details open>
<summary><b>Slim image, hosted embedder</b> (<code>Dockerfile</code>, port 3100, API-key auth on, 1.23 GB)</summary>

```sh
docker build -f packages/code-search-mcp/Dockerfile -t code-search-mcp .

export CODE_SEARCH_AUTH_API_KEYS="$(openssl rand -hex 32)"   # give this key to your MCP clients
docker run -d --name code-search -p 3100:3100 \
  -v ~/code:/repos:ro -v code-search-data:/data \
  -e CODE_SEARCH_AUTH_API_KEYS \
  -e CODE_SEARCH_EMBEDDING_PROVIDER=openai -e OPENAI_API_KEY \
  -e CODE_SEARCH_RERANKER_PROVIDER=none \
  code-search-mcp --serve /repos --project acme
```

</details>

<details>
<summary><b>All-in-one image, fully offline</b> (<code>Dockerfile.all-in-one</code>, port 4000, Ollama and the bge-m3 embedder inside, 3.77 GB)</summary>

```sh
docker build -f packages/code-search-mcp/Dockerfile.all-in-one -t code-search-mcp:all .

docker run --rm -it -p 4000:4000 \
  -e PROJECT_NAME=acme -e INDEX_TARGET=/repos \
  -v ~/code:/repos:ro \
  -v code-search-data:/data -v code-search-models:/var/lib/ollama \
  code-search-mcp:all
```

`INDEX_TARGET` is a path, `github:<org>[/<glob>]` (with `GITHUB_TOKEN`, and
`-v code-search-clones:/root/.code-search` to keep the org's clones across
restarts), or `none` to serve an existing `/data` volume. It re-indexes every hour and keeps
LLM repo profiles off unless you pass `ANTHROPIC_API_KEY`. Re-ranking is off
(`CODE_SEARCH_RERANKER_PROVIDER=ollama` after an `ollama pull` turns it on; see
[docs/deployment.md](docs/deployment.md#all-in-one-image-dockerfileall-in-one)). This image starts
with auth off: set `CODE_SEARCH_AUTH_MODE=api-key` and
`CODE_SEARCH_AUTH_API_KEYS` before you expose it.
</details>

The MCP endpoint is `http://localhost:<port>/mcp`. `docker-compose.yml` and
Kubernetes-style stateless setups are covered in
[docs/deployment.md](docs/deployment.md).

---

## How it works

```mermaid
flowchart LR
  subgraph Sources
    L[Local folders]
    G[GitHub org]
  end
  H[(Clones<br/>+ history)]
  subgraph Index["Index (incremental)"]
    C[Change check per repo<br/>git SHA + working tree]
    K[AST chunks<br/>tree-sitter]
    E[Embeddings<br/>changed chunks only]
    V[(LanceDB<br/>vectors + BM25 + trigram)]
    A[Symbol graph<br/>calls, imports, types]
    X[Cross-repo edges<br/>14 detectors]
    S[(System graph<br/>SQLite)]
    I[(Inventory<br/>deps + owners)]
  end
  Z[(Zoekt shards)]
  M[MCP server<br/>stdio or HTTP /mcp]
  L & G --> H --> C --> K
  K --> E --> V
  K --> A --> S
  K --> X --> S
  C --> I
  H --> Z
  V & S & I & Z & H --> M
  M --> Agent[Your agent]
```

- Each run checks every repo's commit and working tree, re-chunks only changed
  files and re-embeds only chunks whose text changed. Unchanged repos cost
  nothing.
- Files split at definition boundaries (functions, classes, methods), and each
  chunk carries its file path, module and imports.
- A query runs four retrieval tiers in parallel: vector, BM25 over tokens and
  identifier parts, symbol names (exact and trigram substring), and exact
  phrase. A classifier weights them per query, results are fused, expanded
  through the graph and optionally re-ranked.
- Each repo gets an AST symbol graph. Signals such as routes, topics and table
  names are extracted per repo and joined across repos into a system graph.
- The file, grep, commit and pull-request tools read the clones, Zoekt or
  GitHub directly, not the semantic index.
- Everything is embedded: LanceDB and SQLite on local disk by default, no
  database server to run. Vectors can live in S3 or MinIO for stateless pods.

More: [docs/architecture.md](docs/architecture.md).

---

## Configuration

Settings come from five layers, lowest to highest: built-in defaults,
`~/.code-search/config.yaml`, `<workspace>/.code-search.yaml`, `CODE_SEARCH_*`
environment variables, and CLI flags (`--<dotted.path> <value>`, for example
`--retrieval.max-chunks 12`). `code-search --print-config` prints the result
with secrets redacted. An unknown flag exits with status 2.

The settings most people touch:

| Variable | Default | What it does |
|---|---|---|
| `CODE_SEARCH_EMBEDDING_PROVIDER` | `auto` | `ollama`, `openai`, `voyage`, `codestral`, `gemini`, `openai-compatible`, or `auto`: a base URL, else the provider `CODE_SEARCH_EMBEDDING_API_KEY` names, else a running Ollama, else a provider key ([order](docs/configuration.md#embedding)) |
| `CODE_SEARCH_EMBEDDING_MODEL` / `_DIMENSIONS` | provider's model / `1024` | Embedding model and vector size |
| `CODE_SEARCH_EMBEDDING_BASE_URL` | unset | Any OpenAI-compatible embeddings endpoint (requests go to `<base>/v1/embeddings`) |
| `CODE_SEARCH_RERANKER_PROVIDER` | `ollama` | `ollama` (`qwen2.5-coder:7b`), `cohere`, `voyage`, `openai-compatible` or `none` |
| `CODE_SEARCH_DATA_DIR` | `~/.anvil/knowledge-base` | Where indexes live |
| `CODE_SEARCH_REINDEX_INTERVAL` | `0` (off) | Re-index on a schedule: `30m`, `1h`, `6h` |
| `CODE_SEARCH_AUTH_MODE` | `none` | `none`, `api-key` or `jwt` |
| `CODE_SEARCH_AUTH_API_KEYS` | unset | Comma-separated API keys |
| `CODE_SEARCH_PORT` / `_HOST` | `3100` / `127.0.0.1` | HTTP bind (auth on binds `0.0.0.0`) |
| `CODE_SEARCH_WORKERS` | `1` | HTTP worker processes, up to 16 |
| `CODE_SEARCH_FILE_TOOLS` | off | `1` adds the file, grep, commit and pull-request tools |
| `CODE_SEARCH_ZOEKT_INDEX_DIR` | unset | Zoekt shard directory, for `grep_code` and `ast_grep` |
| `CODE_SEARCH_INVENTORY` | off | `1` records dependencies and owners and adds 4 tools |
| `CODE_SEARCH_HISTORY_DAYS` | off | Days of history for the 4 history tools |
| `CODE_SEARCH_LLM_MODE` | `none` | `api` or `cli` turns on LLM-written repo profiles and service-mesh inference |
| `CODE_SEARCH_LOCKDOWN` | `public` | Withholds outside contributors' GitHub text in public repos; `off` shows it |
| `CODE_SEARCH_HIDDEN_TOOLS` | unset | Tools not to list or serve |

Every variable, with defaults and effects:
[docs/configuration.md](docs/configuration.md).

---

## Security and privacy

- **Your code stays where it is.** The index lives on your machine or your
  servers (local disk by default; your own S3, MinIO or MongoDB if you choose).
  Nothing is sent to this project.
- **What leaves, and only if you configure it:**
  - chunk text and queries go to the embedding provider you pick (none with Ollama);
  - queries and candidate chunks go to a hosted reranker, if you pick one (Cohere, Voyage, OpenAI-compatible);
  - with `CODE_SEARCH_LLM_MODE` set, a few signal-dense files per repo go to the LLM you configure, to write repo profiles;
  - GitHub API calls, for the live GitHub tools;
  - OpenTelemetry traces, only if you set an endpoint, and without query text unless `CODE_SEARCH_TELEMETRY_RECORD_QUERIES=1`.
- **Read-only GitHub access.** GitHub App tokens are requested with read-only
  `contents`, `metadata`, `pull_requests` and `issues`, limited to what the
  installation grants. No tool writes to GitHub.
- **No escaping the repo.** Symbolic links are never followed when indexing. The
  file tools refuse paths outside the repo, never serve `.git`, read a symlink
  as its target path, and refuse binary files. Bundler and `tsconfig` files are
  read, never executed.
- **Untrusted text is marked.** Titles, descriptions and commit messages from
  GitHub come inside `<untrusted …>` blocks, so an agent treats them as data.
  In public repos, text by outside contributors is withheld
  (`CODE_SEARCH_LOCKDOWN=public`, the default).
- **Secrets redacted.** History answers, the commit index and the inventory
  redact secrets in known formats, and author email addresses are never shown.
- **Auth for teams.** API keys compared in constant time, or HS256 JWTs with a
  required `exp` and per-project scopes. A per-caller rate limit (100/min by
  default) and per-project query quotas.
- **Least tools.** Anything beyond the 17 default tools is off until you turn
  it on, and `CODE_SEARCH_HIDDEN_TOOLS` hides any tool.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

---

## Self-hosted MCP server for teams

One server can index a whole GitHub organization and serve every developer's
agent. It is built to stay fast and bounded as the corpus grows:

- **Incremental by design.** Index work follows what changed, not corpus size.
  Unchanged repos are skipped, unchanged files are not re-chunked, and vectors
  are reused by content hash. The vector index is built past 10,000 rows,
  retrains as the corpus grows and calibrates its probes against exact search.
- **Bounded everywhere.** Graph traversals stop at 50,000 nodes or 1 second and
  say so. Answers are cut at about 10,000 tokens with a note on what was left
  out. Each repo's graph covers up to 20,000 source files
  (`CODE_SEARCH_GRAPH_MAX_FILES`).
- **Freshness options**, all opt-in:
  - scheduled re-index (`CODE_SEARCH_REINDEX_INTERVAL`) or on demand (`POST /index`);
  - versioned clones swapped atomically (`CODE_SEARCH_FRESH_CLONES=1`);
  - a merge poller that updates clones for new default-branch commits (`CODE_SEARCH_MERGE_POLL_SECONDS`);
  - index on change (`CODE_SEARCH_INDEX_ON_CHANGE_MINUTES`);
  - a side index that publishes small updates atomically and folds them in daily (`CODE_SEARCH_SIDE_INDEX=1`).
- **Serving many users.** `CODE_SEARCH_WORKERS=N` forks HTTP workers; one
  primary owns writes and runs each index in a child process, so a failed run
  never takes serving down. `CODE_SEARCH_SEARCH_HOST=1` puts every index read
  in one process with one cache, so memory stays flat as workers grow.
- **Memory.** Each process that opens the index holds a LanceDB cache of up to
  about 7 GB by default; cap it with `CODE_SEARCH_STORAGE_CACHE_MAX_BYTES`.
  Indexing works on up to one repo per core, and on fewer when memory is
  short: it plans 1 GiB per parallel repo after keeping 4 GiB in reserve
  (container limits are respected).
- **Disk.** Plan for the index plus your clones. The side index's fold-in needs
  about twice the live index free; history keeps full default-branch history
  per clone; the ref cache holds up to 5 GiB.
- **Stateless pods.** Vectors in S3 or MinIO, other artifacts in MongoDB; one
  writer, any number of read-only replicas that pick up a new index within
  about 30 seconds.
- **Observable.** `/health`, `/ready`, `/status`, `/version`, Prometheus
  `/metrics`, JSON logs and OpenTelemetry.

Sizing and operations: [docs/deployment.md](docs/deployment.md).

---

## FAQ

<details>
<summary><b>What is an MCP server for code search?</b></summary>

The [Model Context Protocol](https://modelcontextprotocol.io) (MCP) is the open
standard AI coding agents use to call outside tools. An MCP server for code
search gives the agent tools such as `search_code`, `find_callers` and
`read_file`, so it can look things up in an index of your code instead of
guessing or opening files one by one. code-search-mcp builds that index
(chunks, embeddings, a symbol graph, cross-repo links and Zoekt shards) and
serves it to any MCP client.
</details>

<details>
<summary><b>How is this different from grep or embeddings-only RAG?</b></summary>

`grep` finds exact text, but it cannot rank results, answer a plain-words
question or follow a call. Embeddings-only RAG finds code that sounds similar,
but often misses exact identifiers and knows nothing about who calls what.
code-search-mcp fuses keyword, symbol, phrase and vector search in one query,
adds Zoekt for exact literal and regex search, and builds a call graph and
cross-repo links, so an agent can also ask what a change breaks. The table under
[Semantic and exact code search for AI agents](#semantic-and-exact-code-search-for-ai-agents)
compares them.
</details>

<details>
<summary><b>Does my code leave my machine?</b></summary>

The index stays on your machine or your servers, and nothing is sent to this
project. With a local Ollama embedder nothing leaves at all. With a hosted
embedder, chunk text and queries go to the provider you pick; a hosted reranker
or an LLM for repo profiles is used only if you configure one. The full list is
under [Security and privacy](#security-and-privacy).
</details>

<details>
<summary><b>Which MCP clients work?</b></summary>

Any client that speaks MCP over stdio or Streamable HTTP. The
[quick start](#1-one-folder-in-your-mcp-client) has configs for Claude Code,
Cursor, Claude Desktop and VS Code; Windsurf, Cline, Zed and other clients take
the same command and arguments. A client that speaks only stdio can reach a
team server through the built-in proxy (`code-search-mcp --remote <url>`).
</details>

<details>
<summary><b>How do I index a whole GitHub organization?</b></summary>

Run `code-search-mcp --serve "github:<org>" --project <org> --auth api-key`
with `GITHUB_TOKEN` (or a GitHub App, or a logged-in `gh`). It lists every repo
of the org, clones them, indexes them and pulls new commits and new repos
before each scheduled re-index. `github:<org>/<glob>` keeps only matching
repos. See [A self-hosted team server over a GitHub org](#2-a-self-hosted-team-server-over-a-github-org)
and [docs/deployment.md](docs/deployment.md#the-github-source).
</details>

<details>
<summary><b>Does it work without an embedding model?</b></summary>

Partly. `search_exact`, `grep_code`, the graph, file, history and inventory
tools need no embedder at query time. Indexing embeds chunks, so the index run
needs one. A local Ollama with `bge-m3` is free and offline.
</details>

<details>
<summary><b>Which languages are supported?</b></summary>

Chunks and the symbol graph: TypeScript, TSX, JavaScript, Python, Go, Java,
Rust, PHP, C#, Ruby and Kotlin (`.mjs`, `.cjs`, `.mts`, `.cts` included). Shell,
YAML, Terraform/HCL, TOML, `Dockerfile`, `Makefile` and `Jenkinsfile` are
indexed for search. `grep_code` searches every text file Zoekt indexes, and
`ast_grep` takes any language ast-grep supports.
</details>

<details>
<summary><b>Can I switch embedders later?</b></summary>

An index is tied to the provider, model and dimensions it was built with;
searching with another is an error, not bad results. Run
`code-search index <path> --project <name> --force` to rebuild the embeddings.
</details>

<details>
<summary><b>How is this different from an IDE's code search?</b></summary>

It is built for agents and for many repos at once: one index across all of
them, answers sized for a context window, a graph that crosses repo
boundaries, and tools that say what they did not search.
</details>

<details>
<summary><b>Does it need GitHub?</b></summary>

No. Local folders work fully offline with Ollama. GitHub is used only for the
`github:` source and the live GitHub tools (commits, pull requests, refs
other than the default branch). GitHub Enterprise works with `GITHUB_API_URL`
and `GITHUB_SERVER_URL`.
</details>

<details>
<summary><b>Why is the default data directory <code>~/.anvil/knowledge-base</code>?</b></summary>

The project grew out of the Anvil monorepo and keeps its layout so existing
indexes keep working. Set `CODE_SEARCH_DATA_DIR` to put it anywhere.
</details>

<details>
<summary><b>I'm upgrading from 2.x. What changes?</b></summary>

The first run rebuilds every repo's code graph (no re-embedding), answer text
changed in most tools, and new tools are opt-in. See
[docs/deployment.md § Upgrading from 2.x](docs/deployment.md#upgrading-from-2x).
</details>

---

## Documentation

| Doc | What's in it |
|---|---|
| [docs/tools.md](docs/tools.md) | Every tool: purpose, arguments, an example call, what it needs |
| [docs/configuration.md](docs/configuration.md) | Every setting the code reads, with default and effect |
| [docs/deployment.md](docs/deployment.md) | Team server, GitHub token vs App, Docker, freshness, object storage, sizing, upgrades |
| [docs/architecture.md](docs/architecture.md) | How indexing, retrieval, the graphs and the server fit together |
| [packages/code-search-mcp](packages/code-search-mcp) | The MCP server package (`@esankhan3/code-search-mcp`) |
| [packages/knowledge-core](packages/knowledge-core) | The retrieval engine (`@esankhan3/anvil-knowledge-core`) |

---

## Contributing

Issues and pull requests are welcome. Setup, tests and the rules for a good
pull request are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE). code-search-mcp grew out of the
[Anvil](https://github.com/esanmohammad/Anvil) monorepo.
