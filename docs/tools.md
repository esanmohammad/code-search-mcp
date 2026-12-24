# Tools reference

Every tool code-search-mcp serves: what it does, its main arguments, an example
call and what it needs. The examples use an invented organization (`acme`) with
repos such as `catalogue-api`, `catalogue-web` and `loans-service`.

- [Answers](#answers)
- [Which tools are listed](#which-tools-are-listed)
- [Search](#search): `search_code`, `search_semantic`, `search_exact`, `get_code_snippet`, `grep_code`, `ast_grep`
- [Files](#files): `read_file`, `list_tree`
- [Graph](#graph): `find_callers`, `find_dependencies`, `trace_path`, `impact_analysis`, `search_graph`, `find_dead_code`, `get_repo_graph`
- [Cross-repo and overview](#cross-repo-and-overview): `get_cross_repo_edges`, `get_architecture`, `list_repos`, `get_repo_profile`
- [Changes and history](#changes-and-history): `detect_changes`, `pull_request_impact`, `list_commits`, `get_line_history`, `get_commit_pull_requests`, `get_pull_request`, `get_diff`, `get_blame`, `explain_history`, `search_history`
- [Dependencies and ownership](#dependencies-and-ownership): `find_package_usage`, `get_repo_dependencies`, `get_owners`, `find_owned_by`
- [Index](#index): `index_status`
- [MCP resources](#mcp-resources)

---

## Answers

- Every tool checks its arguments against its schema. A wrong argument returns
  `isError: true` with `<tool>: <what is wrong>. <what to do>.`
- Answers are Markdown. They start with a header: a totals line, `truncated:`
  (`no`, or what was left out and which input shows more), `repos:` counts
  when results span repos, `coverage:` (what an empty answer searched),
  `missing:` (parts that failed) and, for one repo, the `Commit:` it was read
  at.
- An answer is cut at about 10,000 tokens, except `read_file` and tools with a
  size input (`maxTokens`).
- Tools with `response_format` take `detailed` (default: line text, code and
  links) or `concise` (one line per hit, about a third of the size).
- `repo` and `repos` accept `name`, `org/name`, `github.com/org/name` or an
  `<org>__<repo>` folder name. A name that matches no indexed repo is an error.
- Symbol ids read `<repo>::<path>::<symbol>`; `<path>::<symbol>` is accepted
  too. Graph hits read `path:line symbol`.
- Text people wrote on GitHub (titles, descriptions, commit messages) is wrapped
  in `<untrusted …>` blocks. In public repos, text by outside contributors is
  withheld unless `CODE_SEARCH_LOCKDOWN=off`.
- Results carry GitHub permalinks when the clone's `origin` is a GitHub repo.

## Which tools are listed

| Setting | Tools added |
|---|---|
| none (default) | 17: the search, graph, cross-repo, overview and index tools, plus `detect_changes` |
| `CODE_SEARCH_FILE_TOOLS=1` | 8: `read_file`, `list_tree`, `grep_code`, `list_commits`, `get_line_history`, `get_commit_pull_requests`, `get_pull_request`, `pull_request_impact`. The search tools also list `languages` and `paths` filters, and `list_repos` lists `sort` and `direction` |
| file tools + `CODE_SEARCH_ZOEKT_INDEX_DIR` + an `ast-grep` binary | 1: `ast_grep` |
| `CODE_SEARCH_INVENTORY=1` | 4: `find_package_usage`, `get_repo_dependencies`, `get_owners`, `find_owned_by` |
| `CODE_SEARCH_HISTORY_DAYS=<days>` with file tools and `CODE_SEARCH_FRESH_CLONES=1` | 4: `get_diff`, `get_blame`, `explain_history`, `search_history` |
| `CODE_SEARCH_FRESH_CLONES=1` | removes `detect_changes` (no working tree to diff) |
| `CODE_SEARCH_PR_IMPACT=0` | removes `pull_request_impact` |
| `CODE_SEARCH_HIDDEN_TOOLS=a,b` | removes the named tools |

With everything on, 33 tools are listed. Tools that read GitHub live
(`list_commits`, `get_line_history`, `get_commit_pull_requests`,
`get_pull_request`, `pull_request_impact`, and refs other than the default
branch) need GitHub credentials: see
[configuration.md § GitHub](configuration.md#github).

---

## Search

### `search_code`

Ranked search over the indexed repos. It fuses keyword (BM25), exact
symbol-name, exact-phrase and embedding matches and groups results by file,
best match first. Start here for most questions. Names you know (function,
class, table, config key, error text) carry the most weight, so put them in the
query verbatim.

**Needs:** default; the embedder.

| Argument | |
|---|---|
| `query` (required) | Natural language or an identifier |
| `maxResults` | Default 10, max 50. Counts files, or chunks under the `v2` ranking |
| `repos` | Only these repos: an array, one name, or a comma-separated list |
| `languages`, `paths` | Filters by language name or alias (`Go`, `ts`) and by glob (`internal/`, `**/*.ts`). Listed with the file tools on; accepted either way |
| `response_format` | `detailed` or `concise` |

```json
{ "query": "late fee for overdue loans", "repos": ["loans-service"], "maxResults": 5 }
```

`CODE_SEARCH_RANKING` picks the ranking profile: `v2` (default) ranks chunks,
expands through the code graph and re-ranks when a reranker is configured;
`c1` to `c4` rank whole files with different vector and keyword weights.

### `search_semantic`

Embedding similarity only, grouped by file. Best for a concept question in
plain words when you know no names. Weak on exact identifiers.

**Needs:** default; the embedder. **Arguments:** `query` (required),
`maxResults` (default 10, max 50), `repos`, `languages`, `paths`,
`response_format`.

```json
{ "query": "where are expired loan reservations released?" }
```

### `search_exact`

Keyword search led by exact symbol-name and exact-phrase hits, grouped by file.
Best when you know an identifier, error message, config key or path.
Identifiers are split on camelCase and snake_case, so `getUserById` also
matches "get user by id".

**Needs:** default; works without an embedder. **Arguments:** as
`search_semantic`.

```json
{ "query": "normaliseIsbn", "maxResults": 3 }
```

### `get_code_snippet`

The source of one symbol by qualified name, far cheaper than reading the file.

**Needs:** default. **Arguments:** `id` (`repo::path::entity`, or
`repo::path` for a whole file), or `repo` + `file` (+ `entity`).

```json
{ "id": "catalogue-api::src/isbn.ts::normaliseIsbn" }
```

### `grep_code`

Exact search for a literal text or an RE2 regex in every line of the indexed
repos, at the default branch or a `ref`. Returns total matches, files and repos,
then each file's matching lines, in Zoekt's relevance order. Case-insensitive
by default.

**Needs:** file tools; `CODE_SEARCH_ZOEKT_INDEX_DIR` and a running
`zoekt-webserver` (without them it answers with an error that points to
`search_exact`). A `ref` other than the default branch also needs the ref cache
and a second Zoekt server ([deployment.md](deployment.md#grep-and-refs)).

| Argument | |
|---|---|
| `pattern` (required) | Text to find, exactly as given; an RE2 regex with `regex: true` |
| `regex`, `caseSensitive` | Default false |
| `repos`, `languages`, `paths` | Filters |
| `ref` | Branch, tag or commit; needs `repos` (at most 10) |
| `mode` | `lines` (default) or `files` (counts per file) |
| `contextLines` | 0 to 5 |
| `maxResults` | Files shown, default 50, max 500. Totals cover every file |
| `maxTokens` | Answer size, default 10,000, max 50,000 |

```json
{ "pattern": "lateFee[A-Z]\\w*\\(", "regex": true, "languages": ["ts"] }
```

Totals are exact up to `CODE_SEARCH_GREP_MAX_MATCHES` (default 1,000,000).
Above it the answer says "more than N matches" and the files listed are a
sample. Files Zoekt skips (binary, over 2 MB, minified) are not searched.

### `ast_grep`

Structural search with [ast-grep](https://ast-grep.github.io/): matches syntax,
not text, in one language. `$A` matches one node, `$$$A` any number, `$_` one
node without capture. Or pass a YAML rule (`rule:` with `pattern`, `kind`,
`has`, `inside`, `all`, `any`, `not`). Files are first narrowed to those holding
the pattern's literal words, so a pattern with no literal word needs `repos`.

**Needs:** file tools, `CODE_SEARCH_ZOEKT_INDEX_DIR`, and an `ast-grep` binary
(`CODE_SEARCH_AST_GREP_BIN` or `PATH`). Without the binary the tool is not
listed.

| Argument | |
|---|---|
| `language` (required) | `go`, `typescript`, `tsx`, `javascript`, `python`, `java`, `php`, `kotlin`, `csharp`, `rust`, `ruby` and others |
| `pattern` or `rule` | One of them: a pattern (up to 2,000 characters) or a YAML rule (up to 16 KiB) |
| `repos`, `paths`, `ref` | Filters; `ref` needs `repos` (at most 10) |
| `maxResults`, `maxTokens`, `response_format` | Size controls |

```json
{ "language": "typescript", "pattern": "useEffect($F, [])", "repos": ["catalogue-web"] }
```

---

## Files

### `read_file`

A file with line numbers, at the default branch or a `ref`, up to 2,000 lines
or 64,000 bytes per call. The header gives the language, total lines, the range
shown and where to continue. Binary files are refused; a symlink reads as its
target path.

**Needs:** file tools. **Arguments:** `repo`, `path` (required), `ref`,
`startLine`, `endLine`, `startByte` (only to continue a very long line).

```json
{ "repo": "catalogue-api", "path": "src/isbn.ts", "startLine": 1, "endLine": 40 }
```

### `list_tree`

Files and directories under a path, breadth-first down to `depth` levels,
directories first. Stops at `maxEntries` or 40,000 characters and says so.
`.git` is never listed.

**Needs:** file tools. **Arguments:** `repo` (required), `path`, `ref`,
`depth` (default 1, max 10), `maxEntries` (default 1,000, max 10,000),
`includeFiles`, `includeDirectories`.

```json
{ "repo": "loans-service", "path": "internal", "depth": 2 }
```

---

## Graph

The graph tools read the per-repo symbol graphs and the system graph built at
index time. Names match exactly (case-sensitive) unless `fuzzy: true`
(case-insensitive substring, 3+ characters). Multi-hop searches stop at 50,000
nodes or 1 second and say so.

### `find_callers`

Symbols with a `calls` edge into the target, grouped by repo, with the calling
line. Imports, type references and inheritance are listed only when asked for
in `relations`.

**Needs:** default.

| Argument | |
|---|---|
| `function` (required) | Symbol name or qualified id |
| `repo` | Resolve the name in this repo only |
| `fuzzy` | Substring match |
| `relations` | Any of `calls` (default), `imports`, `uses`, `type-ref`, `inherits`, or `all` (cross-repo edges included) |
| `limit` | Default 30, max 200 |
| `response_format` | `detailed` or `concise` |

```json
{ "function": "normaliseIsbn" }
```

Answer from the example repos:

```text
# Callers of "normaliseIsbn" (calls)
Found 1 caller in 1 file in catalogue-api (showing 1)
truncated: no
Target: catalogue-api/src/isbn.ts:2 normaliseIsbn — `export function normaliseIsbn(raw: string): string {`

- src/server.ts:7 lookupBook — `const key = normaliseIsbn(isbn);`
```

### `find_dependencies`

What a symbol calls, each target at its declaration, grouped by repo.

**Needs:** default. **Arguments:** as `find_callers`.

```json
{ "function": "lookupBook", "repo": "catalogue-api" }
```

### `trace_path`

With `to`, the shortest call chain between two symbols (bidirectional BFS);
without it, what is reachable, by depth. Follows `calls` edges by default and
skips edges with confidence below 0.7.

**Needs:** default. **Arguments:** `from` (required), `to`, `repo`,
`direction` (`callees` default, `callers`, `both`), `maxDepth` (default 4, max
10), `fuzzy`, `relations`, `limit` (default 50, max 500), `response_format`.

```json
{ "from": "showBook", "to": "normaliseIsbn", "relations": ["all"] }
```

### `impact_analysis`

What is affected if a file or symbol changes: everything that depends on it,
up to `depth` hops, over every relation and across repos. Shared-resource edges
(topics, tables, Redis keys, buckets, shared types, constants, env vars,
packages) count both ways. With `entity`, the cross-repo endpoints declared in
the same file are included and marked `[file-level]`.

**Needs:** default. **Arguments:** `repo`, `file` (required), `entity`,
`depth` (default 2, max 5), `limit` per hop (default 30, max 200),
`response_format`.

```json
{ "repo": "catalogue-api", "file": "src/isbn.ts", "entity": "normaliseIsbn", "depth": 3 }
```

### `search_graph`

Structural search over the graph: filter by name (case-insensitive regex), type,
file and repo, ranked by number of connections. Answers "which functions matter
most in this module".

**Needs:** default. **Arguments:** `name`, `type` (`function`, `method`,
`class`, `interface`, `type`, `const`, `struct`, `enum`, `trait`, `impl`,
`package`, `module` for files, `external` for cross-repo endpoints), `file`,
`repo`, `minDegree`, `limit` (default 50, max 500), `response_format`.

```json
{ "repo": "loans-service", "type": "function", "file": "internal/fines", "minDegree": 3 }
```

### `find_dead_code`

Functions, methods, classes, structs, enums and traits with no incoming edge
and no other mention of their name in their own file. A heuristic: exported
APIs, reflection and dynamic dispatch give false positives.

**Needs:** default. **Arguments:** `repo` (required), `limit` (default 50,
max 500), `offset`, `response_format`.

```json
{ "repo": "catalogue-web", "limit": 20 }
```

### `get_repo_graph`

One repo's graph: node and edge counts, the most connected symbols and the
edges (source → target and relation).

**Needs:** default. **Arguments:** `repo` (required), `limit` (default 50,
max 500), `response_format`.

```json
{ "repo": "catalogue-api", "limit": 25 }
```

---

## Cross-repo and overview

### `get_cross_repo_edges`

Connections between repos: HTTP routes, gRPC services, event and Kafka topics,
database tables, Redis keys, S3 buckets, OpenAPI contracts, shared types,
constants, env vars and npm dependencies, each with the evidence that produced
it. Same-repo workspace-package dependencies get their own section.

**Needs:** default. **Arguments:** `repo`, `limit` (default 50, max 500),
`offset`, `response_format`.

```json
{ "repo": "catalogue-api" }
```

Answer from the example repos:

```text
# Cross-Repo Edges
Found 1 edge (showing 1): http 1
truncated: no
repos: catalogue-api 1, catalogue-web 1

## Between repos (1 listed)
- catalogue-web → catalogue-api (http) — API endpoint: /api/books/:param  `src/client.ts` → `src/server.ts`
```

### `get_architecture`

A high-level overview of the project: repo roles, key flows and how services
connect. Without `repo`, a summary of about 2,000 tokens at most; with `repo`,
that repo's profile.

**Needs:** default; its data comes from LLM-written repo profiles, so
configure an LLM (`CODE_SEARCH_LLM_MODE`) before indexing. Without one it says
there is no architecture data yet.

```json
{ "repo": "loans-service" }
```

### `list_repos`

Indexed repos with role, domain and description, 100 per page in name order.

**Needs:** default. **Arguments:** `query` (every word must appear in the
name, role, domain or description), `limit`, `offset`; with file tools on,
`sort` (`name` or `pushed`) and `direction`.

```json
{ "query": "catalogue api" }
```

### `get_repo_profile`

A repo's role, domain, tech stack, and exposed and consumed endpoints.

**Needs:** default; profiles are written during indexing only when an LLM is
configured (`CODE_SEARCH_LLM_MODE`). **Arguments:** `repo` (required).

```json
{ "repo": "catalogue-api" }
```

---

## Changes and history

### `detect_changes`

Maps your working-tree diff (against the last indexed commit, or `baseSha`) to
the symbols whose lines changed, the cross-repo endpoints of modified files, and
what directly depends on them. A code-review and blast-radius tool.

**Needs:** default; a local checkout (local or serve mode). Not listed with
`CODE_SEARCH_FRESH_CLONES=1`. **Arguments:** `repo` (required), `baseSha`,
`limit` (default 50).

```json
{ "repo": "catalogue-api" }
```

### `pull_request_impact`

What a pull request, or `base...head`, changes in the code graph, and what
depends on it. Both versions of each changed source file are read from GitHub
and parsed; dependents come from the indexed default-branch graph, inside the
repo and across repos. Lists symbols added, removed, modified and with a
changed signature, plus cross-repo endpoints in the changed files. No clone of
the head is needed.

**Needs:** file tools; GitHub credentials. `CODE_SEARCH_PR_IMPACT=0` hides it.

| Argument | |
|---|---|
| `repo` (required) | |
| `number`, or `base` + `head` | A pull request, or two refs |
| `depth` | Dependent hops, default 2, max 3 |
| `limit` | Dependent edges per hop, default 30, max 100 |
| `response_format` | `detailed` or `concise` |

```json
{ "repo": "catalogue-api", "number": 412 }
```

### `list_commits`

Commits of a repo, newest first, read live from GitHub. Each row: short SHA,
date (UTC), author name, first line of the message.

**Needs:** file tools; GitHub credentials. **Arguments:** `repo` (required),
`ref`, `since` and `until` (ISO 8601 or relative, such as `"2 weeks ago"`),
`author`, `query` (part of the message), `path`, `page`, `perPage` (max 100).

```json
{ "repo": "loans-service", "since": "30 days ago", "path": "internal/fines" }
```

### `get_line_history`

Which commits changed some lines of a file, newest first, with the exact change
each made, like `git log --first-parent -L`. Lines are followed through edits,
merges and renames. Starts at the commit `read_file` serves, so the line
numbers match.

**Needs:** file tools; GitHub credentials. **Arguments:** `repo`, `path`
(required), `startLine` + `endLine` or `ranges` (1 to 10, each up to 2,000
lines), `ref`, `maxCommits` (default 10, max 50).

```json
{ "repo": "catalogue-api", "path": "src/isbn.ts", "startLine": 1, "endLine": 5 }
```

### `get_commit_pull_requests`

The pull requests that contain each of up to 50 commits, in one call: number,
state, merge date, base branch, title, labels.

**Needs:** file tools; GitHub credentials. **Arguments:** `repo`, `commits`
(required; full SHAs or at least 7 hex characters).

```json
{ "repo": "catalogue-api", "commits": ["f38a39b", "9c2e41d"] }
```

### `get_pull_request`

One pull request in full: title, state, merge commit, branches, author, labels,
review decision and latest reviews, size, the issues it closes, issues and pull
requests its description mentions, ticket keys of other trackers, the
description (up to 20,000 characters) and changed files (up to 100). No diff,
no comments.

**Needs:** file tools; GitHub credentials. **Arguments:** `repo`, `number`
(required).

```json
{ "repo": "catalogue-api", "number": 412 }
```

### `get_diff`

The diff of one commit, or between two refs as GitHub's compare shows it.
Author, dates, parents, message, changed files with line counts, and the diff
(capped). Default-branch commits come from the local clone; other refs from
GitHub. Secrets in known formats are redacted.

**Needs:** history. **Arguments:** `repo` (required), `commit` or `base`
(+ `head`), `paths` (1 to 20), `diff` (false for the header and file table
only), `maxFiles` (default 100, max 300), `response_format`.

```json
{ "repo": "loans-service", "commit": "9c2e41d", "paths": ["internal/fines"] }
```

### `get_blame`

Who last changed each line of a file within the history window, as line runs
with commit, date, author and subject. Older lines are marked as older.

**Needs:** history. **Arguments:** `repo`, `path` (required), `startLine`,
`endLine` (default 500 lines), `ref` (a default-branch commit),
`ignoreWhitespace`.

```json
{ "repo": "loans-service", "path": "internal/fines/calc.go", "startLine": 20, "endLine": 60 }
```

### `explain_history`

Why some lines or a symbol look the way they do, in one call: the commits that
last changed them, each commit's pull request (title, state, labels, review
decision and reviewers, closed issues) and a description excerpt. Bounded to
about 8,000 tokens.

**Needs:** history (pull requests come live from GitHub). **Arguments:**
`repo` (required), `path` + `startLine` + `endLine` (at most 500 lines) or
`symbol`, `maxCommits` (default 3, max 5), `response_format`.

```json
{ "repo": "loans-service", "symbol": "lateFeeCents" }
```

### `search_history`

Search history within the window of each repo's default branch.

- `in: "messages"` (default): commit messages across all repos. Every word must
  appear; supports `"quoted phrases"`, `prefix*`, `-exclude` and `OR`. Bots are
  hidden unless `includeBots`.
- `in: "diffs"`: commits whose diff adds or removes a `literal` (like
  `git log -S`) or changes lines matching a POSIX `regex` (like `git log -G`),
  in 1 to 20 named repos. Lockfiles, vendored, built and minified files are
  skipped unless `includeGenerated`.

**Needs:** history. **Arguments:** `in`, `query` (messages), `literal` or
`regex` (diffs), `repos`, `paths`, `since`, `until`, `authors`, `includeBots`,
`includeMerges`, `sort` (`relevance` or `newest`), `page`, `perPage`,
`includeGenerated`, `maxResults`, `response_format`.

```json
{ "in": "messages", "query": "\"late fee\" retry", "repos": ["loans-service"] }
```

```json
{ "in": "diffs", "literal": "MAX_RENEWALS", "repos": ["loans-service", "catalogue-api"] }
```

---

## Dependencies and ownership

Built at index time with `CODE_SEARCH_INVENTORY=1`, from each repo's default
branch as indexed.

- **Read:** `go.mod`, `go.work`; `package.json` with `package-lock.json`
  (v1 to v3), `npm-shrinkwrap.json`, `yarn.lock` (v1 and berry) or
  `pnpm-lock.yaml`; `composer.json` with `composer.lock`; `requirements*.txt`.
- **Not supported:** `pom.xml`, Gradle, `.csproj`, Cargo, Gemfile, `uv.lock`,
  poetry and `pyproject.toml`. There is no vulnerability matching.
- Versions are resolved only where a lockfile (or `go.mod`) pins them; a
  manifest without a lockfile shows its declared constraint.

### `find_package_usage`

Which repos use a package: resolved version, direct or transitive, prod or dev,
and the manifest or lockfile path.

**Needs:** inventory.

| Argument | |
|---|---|
| `package` (required) | Name as published; a trailing `*` matches a prefix of 3+ characters |
| `ecosystem` | `go`, `npm`, `composer` or `pypi` |
| `version` | `1.4.2`, `1.4`, `1.x`, or a semver range such as `^1.2` or `>=1.0 <2` |
| `versionMatch` | `auto` (default), `exact`, `prefix` or `range` |
| `direct` | true: direct only; false: transitive only |
| `scope` | `prod`, `dev` or `any` |
| `repos`, `maxResults`, `response_format` | |

```json
{ "package": "isbn-tools", "version": "^2.0.0" }
```

### `get_repo_dependencies`

What one repo depends on, grouped by manifest, monorepos included. Shows the
resolved version, declared constraint, scope and source (registry, git, path,
workspace). Also lists manifests found but not supported.

**Needs:** inventory. **Arguments:** `repo` (required), `path`, `ecosystem`,
`direct` (default true), `all`, `scope`, `package`, `maxResults` (default
200), `maxTokens`, `response_format` (`concise` gives counts per ecosystem).

```json
{ "repo": "catalogue-web", "ecosystem": "npm", "all": true }
```

### `get_owners`

Who owns a repo, folder or file, from three sources shown separately and never
merged: CODEOWNERS (GitHub's lookup order, last matching pattern wins),
`catalog-info.yaml` entities, and git authorship in the history window (humans
and bots apart). Team names are not validated.

**Needs:** inventory; git authorship also needs history. **Arguments:**
`repo` (required), `path`, `authors` (default true), `sinceDays`,
`maxAuthors`, `response_format`.

```json
{ "repo": "catalogue-api", "path": "src" }
```

### `find_owned_by`

What a team or user owns across all repos: the CODEOWNERS rules that name it
(with how many files each owns) and the catalog entities whose `spec.owner`
names it, with catalog-vs-CODEOWNERS drift.

**Needs:** inventory. **Arguments:** `owner` (required: `@org/team`, `team`,
`group:default/team`, `user:name`, `@login`, or `*` with `drift`), `source`
(`codeowners`, `catalog`, `any`), `drift` (`any`, `same`, `differs`,
`catalog-only`, `codeowners-only`, `no-owners`), `repos`, `maxResults`,
`response_format`.

```json
{ "owner": "@acme/catalogue-team" }
```

---

## Index

### `index_status`

Chunk count, embedding provider, last index time, vector-index health, and the
repos with no chunks, quarantined, or with a capped code graph (50 of each).
Also `Graph:`, `Inventory:` and `History:` lines when those are on. With
`repo`, what each index holds of that repo.

**Needs:** default. **Arguments:** `repo`.

```json
{ "repo": "catalogue-api" }
```

---

## MCP resources

| URI | Content |
|---|---|
| `code-search://repos` | The indexed repos |
| `code-search://system-graph` | The cross-repo system graph |
| `code-search://repo/{name}/profile` | One repo's profile |
| `code-search://repo/{name}/graph` | One repo's symbol graph |
