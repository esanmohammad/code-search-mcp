# Contributing

Thanks for helping. Bug reports, fixes, new detectors, parsers and docs are all
welcome.

## Repository layout

| Path | Package |
|---|---|
| `packages/code-search-mcp` | `@esankhan3/code-search-mcp`: the MCP server, CLI and daemon |
| `packages/knowledge-core` | `@esankhan3/anvil-knowledge-core`: the retrieval engine |
| `docs/` | User documentation |

How they fit together: [docs/architecture.md](docs/architecture.md).

## Setup

You need Node.js 20 or newer and git.

```sh
git clone https://github.com/esanmohammad/code-search-mcp.git
cd code-search-mcp
npm ci
npm run build      # knowledge-core first (the server imports its build output), then code-search-mcp
```

To build one package: `npm -w packages/knowledge-core run build` or
`npm -w packages/code-search-mcp run build` (build knowledge-core first).

Run your build against a folder of repos without publishing anything:

```sh
node packages/code-search-mcp/dist/cli/index.js index ~/code --project dev
node packages/code-search-mcp/dist/cli/index.js query --project dev "where is the retry policy"
node packages/code-search-mcp/dist/index.js --local ~/code --project dev   # stdio MCP server
```

Set `CODE_SEARCH_DATA_DIR` to a scratch folder to keep test indexes apart from
your own.

## Tests

```sh
npm test           # both packages
npm -w packages/knowledge-core test
npm -w packages/code-search-mcp test
```

The tests use Node's built-in runner (`node --test`) on the compiled output, so
build before you test.

**Zoekt and ast-grep.** Tests for `grep_code`, refs, the merge poller and
`ast_grep` run real binaries. Without them those tests are skipped with the
reason.

- Zoekt: build `zoekt-git-index` and `zoekt-webserver` (needs Go) and point
  the tests at them:

  ```sh
  export ZOEKT_BIN_DIR="$(packages/code-search-mcp/scripts/build-zoekt.sh | tail -1)"
  ```

- ast-grep: `npm ci` installs `@ast-grep/cli` as a dev dependency, and the
  tests find it in `node_modules/.bin`. `AST_GREP_BIN` or `PATH` also work.
- `REQUIRE_ZOEKT=1` makes a missing binary fail the run instead of skipping,
  as CI does.

**Smoke test.** `npm -w packages/code-search-mcp run smoke` runs an end-to-end
check. It needs Ollama with `bge-m3` and `qwen2.5-coder:7b`.

## Pull requests

- Keep each pull request to one change, and say why in the description.
- For a bug, add a test that fails before your fix and passes after it.
- New behaviour comes with tests. Both packages' test suites pass.
- Follow the answer conventions in [docs/tools.md § Answers](docs/tools.md#answers)
  when you change tool output: the shared header, `truncated:` and
  `coverage:` lines, and errors as `<tool>: <what is wrong>. <what to do>.`
  Tool output is covered by snapshot tests; update a snapshot only when the
  change is intended, and say so.
- A new setting is off by default unless it fixes a bug, is read where it is
  used, falls back to its default with one warning on a bad value, and is
  documented in [docs/configuration.md](docs/configuration.md).
- Update the docs and the package's `CHANGELOG.md` for anything a user would
  notice.
- Match the style of the code around you.

## Releasing (maintainers)

1. Bump the changed packages' `version` in their `package.json` (and
   `version` plus `packages[0].version` in the root `server.json` when
   code-search-mcp changes), update the `CHANGELOG.md` files, commit and push
   to `main`. Tag only after that push: `git tag vX.Y.Z && git push origin
   vX.Y.Z`. The release workflow runs no tests itself: it waits (up to 60
   minutes) for the CI run of the tagged commit on `main`, then builds and
   publishes the changed packages to npm (it needs the repository secret
   `NPM_TOKEN`). It publishes nothing if that run failed, was cancelled (a
   newer push to `main` cancels the one in progress) or never ran. In that
   case get CI green on the tagged commit (re-run its CI run), then re-run the
   release.
2. Publish the new version to the
   [MCP Registry](https://registry.modelcontextprotocol.io) once npm serves it.
   The registry checks that `mcpName` in
   `packages/code-search-mcp/package.json` equals `name` in `server.json`
   (`io.github.esanmohammad/code-search-mcp`), and GitHub login proves the
   `io.github.esanmohammad/` namespace:

   ```sh
   brew install mcp-publisher          # or a release binary from github.com/modelcontextprotocol/registry
   mcp-publisher validate server.json  # schema and registry rules, no publish
   mcp-publisher login github          # device-code login as esanmohammad
   mcp-publisher publish               # reads ./server.json from the repository root
   curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.esanmohammad/code-search-mcp"
   ```

## Keep the repository public-safe

This repository is public. Fixtures, test data, examples, docs and commit
messages must contain **no proprietary names or data**: no real company,
team, person, repository or host names, no internal URLs or IP addresses, no
tokens or keys (not even revoked ones), and no copies of private code. Use
invented names such as `acme`, `alpha`, `beta`, `catalogue-api` or
`loans-service`, and `example.com` addresses.

## Reporting security issues

Do not open a public issue. See [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contribution is licensed under the
[MIT License](LICENSE).
