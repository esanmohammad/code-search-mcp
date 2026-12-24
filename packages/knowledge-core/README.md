# @esankhan3/anvil-knowledge-core

[![npm](https://img.shields.io/npm/v/@esankhan3/anvil-knowledge-core?color=cb3837)](https://www.npmjs.com/package/@esankhan3/anvil-knowledge-core)
![license: MIT](https://img.shields.io/badge/license-MIT-blue)
![node](https://img.shields.io/badge/node-%3E%3D20-339933)

**The retrieval engine behind
[code-search-mcp](https://github.com/esanmohammad/code-search-mcp).**

It turns a folder of git repositories into a searchable knowledge base:
tree-sitter chunks, a LanceDB vector and keyword index, a per-repo symbol
graph and a cross-repository system graph. Then it answers queries with hybrid
retrieval: vector, BM25, symbol and phrase tiers, fused, expanded through the
graph and optionally re-ranked. Indexing is incremental: later runs touch only
what changed.

Node.js 20 or newer. ESM only.

## Install

```sh
npm install @esankhan3/anvil-knowledge-core
```

## Start

```ts
import { indexFromPath, getRetriever, loadKnowledgeConfig } from '@esankhan3/anvil-knowledge-core';

const config = loadKnowledgeConfig('acme');                 // defaults overlaid by CODE_SEARCH_* env vars
await indexFromPath('acme', '/path/to/workspace', { config });
const result = await (await getRetriever('acme', config)).retrieve('where are overdue fines calculated?');
```

`result.chunks` holds the ranked, deduplicated chunks; `result.totalTokens`
their size. Pass the same config to `getRetriever` as to the index, so the query
embedder matches.

## Main APIs

| Area | Exports |
|---|---|
| Index | `indexFromPath`, `buildKBFromPath` (no embedding), `embedFromPath`, `KnowledgeIndexer`, `discoverRepos` |
| Retrieve | `getRetriever`, `refreshRetriever`, `invalidateRetriever`, `HybridRetriever.retrieve(query, { repos, maxChunks, maxTokens, mode, filter })` |
| Config | `loadKnowledgeConfig`, `applyEnvOverrides`, `getKnowledgeBasePath`, `DEFAULT_CONFIG` |
| Storage | `resolveStorage`, `getBlobStore`, `getGraphStore`, the blob, vector and graph store ports |
| Embedding and reranking | `createEmbeddingProvider`, `createReranker`, `batchEmbed` |
| Parsing | `parseFile`, `parseFiles`, `supportedLanguages`, `chunkRepo`, `walkDir` |
| Cross-repo | `detectCrossRepoEdges`, `correlateCrossRepoEdges`, `extractCrossRepoSignals` |
| LLM enrichment | `profileProject`, `loadProfile`, `loadAllProfiles`, `inferServiceMesh` |
| Side index and search host | `sideIndexOn`, `sideIndexStatus`, `startSearchHost`, `searchHostClient` |

Embedders: Ollama, OpenAI, Voyage, Mistral (Codestral Embed), Gemini and any
OpenAI-compatible endpoint. Rerankers: Ollama, Cohere, Voyage,
OpenAI-compatible, or none. Vectors in local LanceDB or S3/MinIO; other
artifacts on local disk or MongoDB.

## Docs

- [Architecture](https://github.com/esanmohammad/code-search-mcp/blob/main/docs/architecture.md): the index pipeline, retrieval and graphs
- [Configuration](https://github.com/esanmohammad/code-search-mcp/blob/main/docs/configuration.md): every `CODE_SEARCH_*` setting
- [Changelog](./CHANGELOG.md)

## License

MIT
