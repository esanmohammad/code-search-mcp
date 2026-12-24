/**
 * Shared fixtures for the retriever ranking tests: a vector store that returns
 * fixed leg lists, a graph store over a fixed edge list, and a stub embedder.
 * Everything is invented (a small library catalogue).
 */

import { HybridRetriever } from '../retriever.js';
import type { CodeChunk, EmbeddingProvider, ScoredChunk } from '../types.js';

/** `ref` is "repo/path#entity". */
export function chunk(ref: string, over: Partial<CodeChunk> = {}): CodeChunk {
  const [path, entityName = ''] = ref.split('#');
  const [repoName, ...file] = path.split('/');
  return {
    id: ref, repoName, filePath: file.join('/'), project: 'acme', startLine: 1, endLine: 9,
    content: `code of ${ref}`, contextPrefix: '', contextualizedContent: `code of ${ref}`, language: 'typescript',
    entityType: 'function', entityName, tokens: 10, imports: [], exports: [], ...over,
  };
}

export interface Legs {
  vector?: CodeChunk[];
  bm25?: CodeChunk[];
  substring?: CodeChunk[];
  name?: CodeChunk[];
  phrase?: CodeChunk[];
  /** Chunks graph expansion can look up. */
  graph?: CodeChunk[];
}

/** Calls made on the stores, in order. */
export type Calls = unknown[];

const nodeKey = (c: CodeChunk): string => `${c.repoName}::${c.filePath}::${c.entityName}`;

export function vectorStore(legs: Legs, calls: Calls = []): any {
  const scored = (list: CodeChunk[] | undefined, source: ScoredChunk['source'], top: number): ScoredChunk[] =>
    (list ?? []).map((c, i) => ({ chunk: c, score: top - i * (top / 100), source }));
  return {
    vectorSearch: async (_e: number[], o: unknown) => { calls.push(['vector', o]); return scored(legs.vector, 'vector', 0.9); },
    fullTextSearch: async (...a: unknown[]) => { calls.push(['bm25', ...a]); return scored(legs.bm25, 'bm25', 20); },
    searchByEntitySubstring: async (...a: unknown[]) => { calls.push(['substring', ...a]); return scored(legs.substring, 'exact', 1); },
    searchByEntityName: async (...a: unknown[]) => { calls.push(['name', ...a]); return scored(legs.name, 'exact', 1); },
    phraseSearch: async (...a: unknown[]) => { calls.push(['phrase', ...a]); return scored(legs.phrase, 'phrase', 5); },
    getChunksByEntity: async (lookups: Array<{ repoName: string; filePath: string; entityName?: string }>, filter?: string) => {
      calls.push(['lookup', lookups, filter]);
      return lookups.flatMap((l) => (legs.graph ?? [])
        .filter((c) => nodeKey(c) === `${l.repoName}::${l.filePath}::${l.entityName}`)
        .map((c) => ({ chunk: c, score: 0.75, source: 'graph' as const })));
    },
  };
}

/** A graph whose edges join chunk entities: `edges` holds [from, to] chunks. */
export function graphStore(edges: Array<[CodeChunk, CodeChunk]>, calls: Calls = []): any {
  const nodes = new Set(edges.flat().map(nodeKey));
  return {
    nodesInFiles: (repo: string, files: string[], name: string) => {
      calls.push(['nodesInFiles', repo, files, name]);
      return files.map((f) => `${repo}::${f}::${name}`).filter((k) => nodes.has(k));
    },
    resolveNodes: (name: string, repo: string) => {
      calls.push(['resolveNodes', name, repo]);
      return [];
    },
    neighborEdges: (seeds: string[]) => {
      calls.push(['neighborEdges', seeds]);
      return edges.flatMap(([a, b]): Array<[string, string]> => [
        ...(seeds.includes(nodeKey(a)) ? [[nodeKey(a), nodeKey(b)] as [string, string]] : []),
        ...(seeds.includes(nodeKey(b)) ? [[nodeKey(b), nodeKey(a)] as [string, string]] : []),
      ]);
    },
    nodeTypes: (keys: string[]) => new Map(keys.map((k) => [k, 'function'])),
    close: () => {},
  };
}

export const embedder = {
  name: 'ranking-stub', dimensions: 3,
  embed: async (t: string[]) => t.map(() => [1, 0, 0]),
  embedSingle: async () => [1, 0, 0],
} as unknown as EmbeddingProvider;

export const config = { maxChunks: 10, maxTokens: 40000, hybridWeights: { vector: 0.5, bm25: 0.3, graph: 0.2 } };

export const retriever = (legs: Legs, edges?: Array<[CodeChunk, CodeChunk]>, calls: Calls = [], embed = embedder): HybridRetriever =>
  new HybridRetriever(vectorStore(legs, calls), embed, edges ? graphStore(edges, calls) : null, config);
