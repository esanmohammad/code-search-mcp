# @esankhan3/code-search-mcp

[![npm](https://img.shields.io/npm/v/@esankhan3/code-search-mcp?color=cb3837)](https://www.npmjs.com/package/@esankhan3/code-search-mcp)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)
![node](https://img.shields.io/badge/node-%3E%3D20-339933)

**MCP server for semantic code search across all your repositories, for
Claude Code, Cursor and other AI coding agents.**

An MCP server that indexes many repositories at once and gives Claude Code,
Cursor, VS Code or your own agent hybrid code search (semantic and exact), a symbol graph (callers,
dependencies, impact), cross-repo links (HTTP routes, gRPC, topics, tables),
pull-request impact, history, a dependency inventory and owners. It runs on a
laptop over stdio or as a shared HTTP server. The index stays on your
machine or your servers.

## Install

```sh
npm install -g @esankhan3/code-search-mcp     # or use npx, below
```

This installs three commands: `code-search-mcp` (the MCP server),
`code-search` (CLI: `index`, `query`, `status`, `reset`, `serve`, `mcp`,
`daemon`) and `code-search-daemon` (watch and re-index). Node.js 20 or newer
and `git` are required, plus an embedder: a local
[Ollama](https://ollama.com) with `bge-m3`, or a hosted API key.

## Start

```sh
ollama pull bge-m3
npx -y -p @esankhan3/code-search-mcp code-search index ~/code --project acme
claude mcp add code-search -e CODE_SEARCH_RERANKER_PROVIDER=none -- npx -y @esankhan3/code-search-mcp --local ~/code --project acme
```

For a team server, Docker, a GitHub org, every tool and every setting, see the
docs:

- [README](https://github.com/esanmohammad/code-search-mcp#readme): overview and quick start
- [Tools](https://github.com/esanmohammad/code-search-mcp/blob/main/docs/tools.md)
- [Configuration](https://github.com/esanmohammad/code-search-mcp/blob/main/docs/configuration.md)
- [Deployment](https://github.com/esanmohammad/code-search-mcp/blob/main/docs/deployment.md)
- [Architecture](https://github.com/esanmohammad/code-search-mcp/blob/main/docs/architecture.md)
- [Changelog](./CHANGELOG.md)

The retrieval engine is
[`@esankhan3/anvil-knowledge-core`](https://www.npmjs.com/package/@esankhan3/anvil-knowledge-core).

## License

[MIT](./LICENSE)
