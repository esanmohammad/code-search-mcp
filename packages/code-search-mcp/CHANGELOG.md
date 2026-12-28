# Changelog

## 3.0.3 - 2026-12-28

Depends on `@esankhan3/anvil-knowledge-core` 1.1.3. No rebuild: the first
index run after upgrading is an ordinary one.

### Fixed

- **History tools and repositories with no commits.** `search_history` no
  longer lists an empty repository as pending, in messages, paths and diff
  mode, and notes a named one in its Window line. `explain_history`,
  `get_blame` and the history part of `get_owners` say "`<repo>` is an empty
  repository (no commits)." `get_diff` says the clone has no commits yet when
  it answers from GitHub.
- `find_owned_by`: `@org/team`, the form `get_owners` prints, also finds
  catalog owners (`group:default/team`), and `group:default/team` also finds
  CODEOWNERS teams of any org, but not a user of the same name
  (knowledge-core 1.1.3).
- `pull_request_impact` in concise format leaves out `uses` edges that repeat
  a listed import or reference from the same file, and says how many it left
  out. The detailed format is unchanged.
- **Disk use of the side index** (`CODE_SEARCH_SIDE_INDEX`): unused copies of
  the main table's indexes no longer stay on disk until the next night
  (knowledge-core 1.1.3).

## 3.0.2 - 2026-12-26

Depends on `@esankhan3/anvil-knowledge-core` 1.1.2. Its first index run
rebuilds every code graph and extracts every inventory record once, so it
takes longer than usual (no re-chunking or embedding calls).

### Fixed

- `find_callers` with `relations: ["uses"]` (and the other graph tools) find
  callers that import from a file sorting after their own (knowledge-core
  1.1.2, graph build 3). Incremental updates no longer store some edges twice.
- `get_repo_dependencies`, `get_owners` and the coverage lines of
  `find_package_usage` and `find_owned_by` say "empty repository, no commits"
  for a repository without commits, which now has ok inventory records.
  `get_owners` no longer says such a repository's history is not migrated yet.
- Answers that count repos without an inventory record no longer say
  `index_status` lists them; they name the tool whose per-repo answer says why.
- Dependency counts: one entry per name@version in npm and yarn v1 lockfiles
  when a package is also installed under an alias (knowledge-core 1.1.2).
- `pull_request_impact` in concise format writes dependent-edge sources in the
  pull request's own repo as `path::symbol`, without repeating the repo.
- `find_owned_by`: "(showing N)" and the `truncated:` line count the rows the
  answer holds after the token cut, and the cut no longer rebuilds the whole
  answer for each row it drops.
- **History** (`CODE_SEARCH_HISTORY_DAYS`): repositories with no commits are
  counted on their own instead of as pending and failing, and are never
  offered for migration. `migrate-state.json` has `totals.empty`,
  `index_status` adds "(N empty repos have no commits and are not counted)",
  and `code_search_history_repos` has a `state="empty"` series. Failing
  entries an earlier release wrote for them are cleared. "Empty" is read from
  the clone's version name, so a clone whose updates keep failing since it was
  cloned empty also shows as empty; its update error stays in the sync log.
- Unchanged empty repositories are no longer re-indexed on every run
  (knowledge-core 1.1.2).

## 3.0.1 - 2026-12-24

Depends on `@esankhan3/anvil-knowledge-core` 1.1.1.

### Fixed

- The index generation file is replaced atomically (knowledge-core 1.1.1), so a
  process watching it never reads a half-written value and reloads for nothing.
- The `bin` entries are written the way npm expects, so publishing no longer
  rewrites them.

## 3.0.0 - 2026-12-23

Depends on `@esankhan3/anvil-knowledge-core` 1.1.0.

What a 2.x user has to do is in
[Upgrading from 2.x](https://github.com/esanmohammad/code-search-mcp/blob/main/docs/deployment.md#upgrading-from-2x).

### Breaking

- **First index run:** every repo's code graph is rebuilt (system graph schema
  2). No re-chunking or embedding calls for unchanged files, but the run takes
  longer than usual.
- **Answer text changed in most tools.** Answers start with a shared header
  (totals, `truncated:`, `repos:`, `coverage:`, `missing:`, `Commit:`), lists
  are grouped by repo and path, and errors read
  `<tool>: <what is wrong>. <what to do>.` with `isError: true`. An unexpected
  failure prints a code (`E_…`) and the detail goes to the server log.
- **Search results are grouped by file.** `maxResults` is at most 50 and counts
  files (`search_code` under the `v2` ranking still counts chunks).
- **Graph hits** read `path:line symbol` with the source line, not full
  `repo::path::symbol` keys.
- **Errors that used to be answers, and the reverse:** `repo` or `repos` that
  name no indexed repo, and "index not ready", are now errors; `impact_analysis` on a file with no
  graph nodes is now an empty answer with a `coverage:` line.
- **`index_status` no longer lists every repo.** It lists repos with no chunks,
  quarantined repos and capped graphs (50 of each); `repo` shows one repo.
- **`get_architecture` without `repo`** no longer prints every profile; it
  answers with a summary of at most about 2,000 tokens.
- **Size caps:** `read_file` returns at most 64,000 bytes per call (was
  200,000), `list_tree` 40,000 characters (was 200,000), and other answers are
  cut at about 10,000 tokens unless the tool has its own size input.
- **`detect_changes` is not listed when `CODE_SEARCH_FRESH_CLONES=1`** (there is
  no working tree to diff); use `pull_request_impact`.
- **Text written on GitHub is marked and, in public repos, partly withheld.**
  Titles, descriptions and commit subjects come in `<untrusted …>` blocks, and
  `CODE_SEARCH_LOCKDOWN=public` (the default) withholds the text of outside
  contributors in public repos. `off` turns withholding off.
- **`auto` embedder:** `CODE_SEARCH_EMBEDDING_API_KEY` alone no longer selects
  Mistral and now wins over a running Ollama: the key's model or prefix names
  the provider (`sk-…` OpenAI, `pa-…` Voyage, `codestral-embed` Mistral), and a
  key nothing names is an error asking for `CODE_SEARCH_EMBEDDING_PROVIDER` or a
  base URL. Explicit providers are unchanged.
- **`CODE_SEARCH_METRICS_ENABLED` removed** (it did nothing; `/metrics` is
  always served). `CODE_SEARCH_AUTO_INDEX=0` now stops the server from building
  a missing index at start.
- **`github:` sources refresh** (clone new repos, update the others) before each
  scheduled re-index and on `POST /index` of the clone folder, with the GitHub
  App, `GITHUB_TOKEN`, `GITHUB_TOKEN_FILE` or a logged-in `gh`; the token never
  reaches `.git/config`.
- **Every repo of a `github:` org is listed** (was the first 500), the pattern
  is applied, then `CODE_SEARCH_GITHUB_MAX_REPOS` (default: no cap).
- **A changed embedder needs a forced re-index.** After the embedding provider,
  model or dimensions change, an index run without `--force` (or `force` on
  `POST /index`) is refused and writes nothing; the index is served as it was.
  `POST /index` answers 409, and `/metrics` counts
  `code_search_errors_total{kind="index_refused"}`.

### Docker

- Both images are on Node 22 and accept mounted repos owned by another user
  (`git safe.directory`). Mount `/root/.code-search` to keep a `github:` org's
  clones across restarts.
- The all-in-one image is built from the checkout, takes Ollama's CPU runtime
  from the official image and carries `bge-m3` only: 3.77 GB. Re-ranking is off
  (no `qwen2.5-coder:7b`), the `gh` CLI is not included, and LLM repo profiles
  are off unless `ANTHROPIC_API_KEY` or `CODE_SEARCH_LLM_MODE` is set.
- `docker compose` builds the slim image with API-key auth; a local Ollama runs
  only with `--profile with-ollama`.

### Fixed

- `OLLAMA_HOST` takes the forms Ollama takes (`host:port`, `:port`,
  `0.0.0.0:11434`), not only a URL. A bind address in `OLLAMA_HOST` no longer
  replaces `embedding.ollama_host` from a config file.
- A search that cannot embed its query says why and what to do, instead of
  `internal error (E_SEARCH)`: another embedder than the index was built with,
  a provider that is unreachable or missing, or no embeddings yet.
  `index_status` shows an `Embedding mismatch` line, and `search_exact` and
  `grep_code` keep working.
- `--force` after an embedding change embeds every chunk again. Before, it kept
  the old vectors and recorded them as the new model's.

### Security

- Symbolic links in a repository are no longer followed when indexing (see
  knowledge-core 1.1.0).

### Added

- `pull_request_impact` (file tools on; `CODE_SEARCH_PR_IMPACT=0` hides it):
  the symbols a pull request or `base...head` changes, and their dependents in
  the stored graph, within the repo and across repos.
- History tools, off unless `CODE_SEARCH_HISTORY_DAYS` is set (with
  `CODE_SEARCH_FILE_TOOLS=1` and `CODE_SEARCH_FRESH_CLONES=1`): `get_diff`,
  `get_blame`, `explain_history` and `search_history` (commit messages or
  diffs). Clones then keep the default branch's full history, secrets in known
  formats are redacted and each call is logged.
- Dependency and ownership tools, off unless `CODE_SEARCH_INVENTORY=1`:
  `find_package_usage`, `get_repo_dependencies`, `get_owners` and
  `find_owned_by`.
- `ast_grep`: structural search with ast-grep patterns or YAML rules. Listed
  with the file tools when `CODE_SEARCH_ZOEKT_INDEX_DIR` is set and an
  `ast-grep` binary is installed (not bundled); limits in
  `CODE_SEARCH_AST_GREP_*`.
- `response_format` (`detailed`, the default, or `concise`) on `search_code`,
  `search_semantic`, `search_exact`, the graph tools except `get_architecture`,
  `pull_request_impact`, `get_diff`, `explain_history`, `search_history`,
  `ast_grep` and the four inventory tools.
- `limit` on `find_callers`, `find_dependencies`, `impact_analysis`,
  `trace_path` and `get_cross_repo_edges` (which also takes `offset`).
- `ranking` profiles for `search_code` (`CODE_SEARCH_RANKING`, default `v2`,
  which ranks as before).
- `CODE_SEARCH_HIDDEN_TOOLS`: tool names not to list or serve.
- MCP server `instructions` explaining the answer header.
- Metrics: `code_search_tool_calls_total`, `code_search_answer_tok4`,
  `code_search_graph_repos_current`, and history and inventory gauges.

### Changed

- The code graph resolves JS and TS import aliases and covers 20,000 files per
  repo (`CODE_SEARCH_GRAPH_MAX_FILES`), so graph tools return more.
- Every tool that takes a repo accepts `name`, `org/name`,
  `github.com/org/name` or `<org>__<repo>`.

## 2.1.1 - 2026-12-21

### Fixed

- Installation tokens request read-only `contents`, `metadata`, `pull_requests`
  and `issues`, limited to what the installation grants (read from
  `GET /app/installations/{id}` at every token mint, so a permission added
  or removed on GitHub applies at the next token, within about an hour), so
  `get_commit_pull_requests` and `get_pull_request` work. A refused token
  request (HTTP 422) re-reads the grants and retries with what is granted,
  at worst `contents` and `metadata`. An installation logs which optional
  permissions it lacks, once per change.
- `get_pull_request` without `issues: read` still returns the pull request;
  the closing-issues and references sections become one line each saying the
  token lacks `issues: read`. Without `pull_requests: read` both tools explain
  the missing permission.

## 2.1.0 - 2026-12-21

Depends on `@esankhan3/anvil-knowledge-core` 1.0.2.

### Added

- History tools, listed and served only with `CODE_SEARCH_FILE_TOOLS=1`
  (like `list_commits`; they need GitHub credentials):
  - `get_line_history`: the commits that changed given lines of a file,
    newest first, with the changed lines of each. First-parent history
    (like `git log --first-parent -L`), renames followed, bounded by
    `maxCommits`, a scan limit and an output cap; the answer says how to
    continue when it stops early.
  - `get_commit_pull_requests`: the pull requests of 1-50 commits, with
    state, merge date, base branch and labels, in one GraphQL call.
  - `get_pull_request`: one pull request in full (description, labels,
    reviews, size, closing and referenced issues, ticket keys, changed
    files).
- `read_file` answers carry a `Commit: <sha> · <date>` line naming the commit
  they were read from.

## 2.0.1 - 2026-12-21

Depends on `@esankhan3/anvil-knowledge-core` 1.0.2.

### Added

- The search tools' `languages` filter accepts C#, Ruby and Kotlin (and
  `Gradle Kotlin DSL`), which knowledge-core 1.0.2 now indexes.

### Fixed

- `list_tree` and `read_file` show only the files git tracks at the commit
  being served (default branch or a `ref`). Untracked or ignored files in a
  clone's working tree are treated as not existing: not listed, not counted
  against `maxEntries`, and `read_file` answers "Not found" for them. Where git
  cannot give the list (not a repository, no commit), the working tree is
  listed as before.

## 2.0.0 - 2026-12-16

Depends on `@esankhan3/anvil-knowledge-core` 1.0.0.

### Added

- File and literal-search tools, listed and served only with
  `CODE_SEARCH_FILE_TOOLS=1` (off by default): `read_file`, `list_tree`,
  `grep_code` (exact text and RE2 regex search through Zoekt) and
  `list_commits` (live from GitHub).
- `ref` on `read_file`, `list_tree` and `grep_code`: a branch, tag or commit,
  fetched on first use into a ref cache (`CODE_SEARCH_REF_CACHE_DIR`).
- `languages` and `paths` filters on `search_code`, `search_semantic` and
  `search_exact`; `sort` and `direction` on `list_repos` (listed with the file
  tools on).
- GitHub permalink lines on search, snippet, graph, `read_file` and
  `list_tree` answers when a clone's `origin` is a GitHub repo.
- Freshness, all off by default: versioned clones
  (`CODE_SEARCH_FRESH_CLONES=1`), a merge poller
  (`CODE_SEARCH_MERGE_POLL_SECONDS`, `INDEX_ORGS`), index on change
  (`CODE_SEARCH_INDEX_ON_CHANGE_MINUTES`), and the
  `code-search-mcp clone-update` command.
- Side index (`CODE_SEARCH_SIDE_INDEX=1`, off by default): changed repos are
  written to a small side table and published atomically; daily fold-in into
  the main table (`CODE_SEARCH_FOLD_WINDOW`, `CODE_SEARCH_SIDE_MAX_ROWS`,
  `CODE_SEARCH_FOLD_DISK_FACTOR`); a repo that fails verification is
  quarantined at its last good commit instead of blocking the publish.
- Search host (`CODE_SEARCH_SEARCH_HOST=1`, with its cache and concurrency
  settings) and swap warm-up (`CODE_SEARCH_SWAP_WARMUP=1`).
- Status: `indexing.failures`, `indexing.updates` and `indexing.lastChecked`
  on `/status` and `/admin/api/status`; a `sideIndex` block on
  `/admin/api/status`; quarantined repos in `index_status` and in search
  notes.
- Metrics: `code_search_side_quarantined_repos`, `code_search_search_host_*`,
  and `poller_cycles_total`, `poller_swaps_total`, `poller_visible_seconds`
  when the poller runs.
- `.mjs`, `.cjs`, `.mts` and `.cts` files are indexed.
- Dependency: `@grpc/grpc-js`.

### Changed

- **The first index run after the upgrade walks every repo once**, because the
  set of indexable files changed. Unchanged files are not re-chunked or
  re-embedded.
- **`indexing.history` is removed** from `/status` and `/admin/api/status`; use
  `failures`, `updates` and `lastChecked`.
- Search, snippet, graph and `list_repos` answers include GitHub links and
  repo details when known, and a note on results from a quarantined repo.

### Removed

- Nothing: no tool and no setting was removed.
