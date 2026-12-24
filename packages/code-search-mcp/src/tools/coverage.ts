/**
 * What an index searched, for the `coverage:` lines of an answer that found
 * nothing or that holds a stale repo, and `repo` arguments checked against the
 * indexed repos. A failure here drops the lines, never the answer.
 */

import { lstat, realpath } from 'node:fs/promises';
import { dirname, extname, join, posix, sep } from 'node:path';
import { getBlobStore, getRetriever, graphLanguageOf, SKIP_DIRS, type GraphStore } from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';
import { sourcesRoot } from './files.js';
import { indexedCommits } from './indexed-commit.js';
import { quarantinedOrNull } from './quarantine.js';
import { resolveIndexedRepos, resolveRepo, resolveRepoFolders, type RepoFolders } from './repo-args.js';
import { headFromFiles } from './tracked-files.js';

/** The writer's rollup, `index_stats.json`, as far as the answers read it. */
export interface IndexRollup {
  repos?: Array<{ name: string; chunkCount: number }>;
  graph?: { buildVersion?: number; currentRepos?: number; capped?: Array<{ repo: string; sourceFiles: number; graphedFiles: number; cap: number }> };
}

const rollups = new WeakMap<object, Promise<IndexRollup | null>>();

/** The rollup, or null when there is none; read once per retriever when one is given. */
export function indexRollup(ctx: ServerContext, retriever?: object): Promise<IndexRollup | null> {
  const read = () => getBlobStore(ctx.projectName, resolvedKnowledgeConfig()).getJson<IndexRollup>('index_stats.json').then((r) => r ?? null, () => null);
  if (!retriever) return read();
  let cached = rollups.get(retriever);
  if (!cached) rollups.set(retriever, (cached = read()));
  return cached;
}

/** Repos named at most for an empty answer to say what it searched of each. */
const COVERAGE_REPOS = 5;

const indexedNames = async (ctx: ServerContext): Promise<string[]> => (await indexRollup(ctx))?.repos?.map((r) => r.name) ?? [];

/**
 * `inputs` as indexed repo folders: against the clones, else (local mode) the
 * indexed names. null when there is no list to check them against.
 */
export async function indexedFolders(ctx: ServerContext, inputs: string[]): Promise<RepoFolders | null> {
  const root = sourcesRoot(ctx);
  if (root) return resolveRepoFolders(root, inputs);
  const names = await indexedNames(ctx);
  return names.length > 0 ? resolveIndexedRepos(names, inputs) : null;
}

/** One `repo` argument as its folder (and clone path, with a clone root). */
export async function indexedRepo(ctx: ServerContext, input: string): Promise<{ folder: string; path?: string } | { error: string }> {
  const root = sourcesRoot(ctx);
  if (root) {
    const repo = await resolveRepo(root, input);
    return 'error' in repo ? repo : { folder: repo.name, path: repo.path };
  }
  const names = await indexedNames(ctx);
  if (names.length === 0) return { folder: input };
  const found = resolveIndexedRepos(names, [input]);
  if ('error' in found) return found;
  if (found.folders.length > 1) return { error: `Ambiguous repo "${input}": it names ${found.folders.join(' and ')}. Give the folder name.` };
  return { folder: found.folders[0] };
}

/**
 * repo -> the commit its graph was built from: the graph's own row, else (a
 * graph file written before it kept one) the commit the repo was last indexed at.
 */
export async function graphShas(ctx: ServerContext, store: GraphStore | null, repos: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    for (const [repo, sha] of store?.repoCommits([...repos]) ?? []) {
      if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(sha)) out.set(repo, sha.toLowerCase());
    }
    const others = repos.filter((r) => !out.has(r));
    if (others.length > 0) {
      const retriever: object = await getRetriever(ctx.projectName, resolvedKnowledgeConfig(), { keywordOnly: true }).catch(() => ({}));
      for (const [repo, sha] of await indexedCommits(ctx, retriever, others)) if (sha) out.set(repo, sha);
    }
  } catch { /* what is known so far */ }
  return out;
}

const n = (x: number): string => x.toLocaleString('en-US');

/** One line per repo: what the search index, or the graph, holds of it (without the `coverage:` prefix). */
export async function repoCoverage(ctx: ServerContext, repos: readonly string[], index: 'search' | { graph: GraphStore }): Promise<string[]> {
  try {
    const graph = index === 'search' ? null : index.graph;
    const retriever = graph ? undefined : await getRetriever(ctx.projectName, resolvedKnowledgeConfig(), { keywordOnly: true });
    const [rollup, quarantined, commits] = await Promise.all([
      indexRollup(ctx, retriever),
      quarantinedOrNull(ctx.projectName, resolvedKnowledgeConfig()),
      graph ? graphShas(ctx, graph, repos) : indexedCommits(ctx, retriever!, repos),
    ]);
    const chunks = new Map(rollup?.repos?.map((r) => [r.name, r.chunkCount]));
    const caps = graph?.repoCoverage([...repos]);
    const name = graph ? 'graph' : 'search';
    return repos.map((repo) => {
      const held = quarantined?.find((q) => q.repo === repo);
      const cap = caps?.get(repo);
      const capped = cap && cap.sourceFiles > cap.graphedFiles
        ? ` (${n(cap.graphedFiles)} of ${n(cap.sourceFiles)} source files; capped at ${n(cap.cap)})`
        : '';
      if (held) {
        const sha = (graph && commits.get(repo)) || held.lastGoodCommit;
        return `${repo}: ${name} at ${sha?.slice(0, 12) ?? 'none'}${capped}; stale since ${held.since} (quarantined)`;
      }
      if (chunks.get(repo) === 0) return `${repo}: ${name} at none (0 chunks: nothing indexed)`;
      return `${repo}: ${name} at ${commits.get(repo)?.slice(0, 12) ?? 'an unknown commit'}${capped}`;
    });
  } catch {
    return [];
  }
}

/**
 * The coverage lines of a graph answer: a line for each capped or quarantined
 * repo it includes. An answer that found nothing (`empty`) says what was
 * searched: each repo of a scope of 1 to 5, else one line over the scope
 * (`scope` omitted: every indexed repo).
 */
export async function graphCoverageLines(
  ctx: ServerContext,
  store: GraphStore,
  answer: { repos: readonly string[]; empty?: { scope?: readonly string[] } },
): Promise<string[]> {
  try {
    const caps = store.repoCoverage([...answer.repos]);
    const quarantined = new Set((await quarantinedOrNull(ctx.projectName, resolvedKnowledgeConfig()))?.map((q) => q.repo));
    const flagged = answer.repos.filter((r) => {
      const cap = caps.get(r);
      return quarantined.has(r) || (!!cap && cap.sourceFiles > cap.graphedFiles);
    });
    if (!answer.empty) return flagged.length ? await repoCoverage(ctx, flagged, { graph: store }) : [];
    const scope = [...(answer.empty.scope ?? (await indexRollup(ctx))?.repos?.map((r) => r.name) ?? [])].sort();
    if (scope.length >= 1 && scope.length <= COVERAGE_REPOS) return await repoCoverage(ctx, scope, { graph: store });
    return await allReposSummary(ctx, answer.empty.scope, 'graph');
  } catch {
    return [];
  }
}

const count = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** The one line of an empty answer over many repos (`repos` omitted: all of them); [] when unknown. */
export async function allReposSummary(ctx: ServerContext, repos?: readonly string[], index: 'search' | 'graph' = 'search'): Promise<string[]> {
  try {
    const rollup = await indexRollup(ctx);
    const all = rollup?.repos;
    if (!all) return [];
    const scope = repos ? new Set(repos) : null;
    const searched = scope ? all.filter((r) => scope.has(r.name)) : all;
    const empty = searched.filter((r) => r.chunkCount === 0).length;
    const quarantined = (await quarantinedOrNull(ctx.projectName, resolvedKnowledgeConfig()))?.filter((q) => !scope || scope.has(q.repo)).length ?? 0;
    const capped = index === 'graph' ? rollup.graph?.capped?.filter((c) => !scope || scope.has(c.repo)).length ?? 0 : 0;
    const facts = [
      ...(empty ? [`${count(empty, 'has', 'have')} 0 search chunks`] : []),
      ...(quarantined ? [`${count(quarantined, 'is', 'are')} quarantined`] : []),
      ...(capped ? [`${count(capped, 'graph is', 'graphs are')} capped`] : []),
    ];
    return [`searched ${count(searched.length, 'repo', 'repos')}${facts.length ? `; ${facts.join(', ')} (index_status lists them)` : ''}`];
  } catch {
    return [];
  }
}

/**
 * Why the indexes hold nothing of `file`, as far as the clone tells; null when
 * it does not. With `graph`, why the graph has no symbols of it, the first
 * reason that applies.
 */
export async function fileCoverage(_ctx: ServerContext, repo: { folder: string; path?: string }, file: string, graph?: GraphStore): Promise<string | null> {
  const rel = posix.normalize(file);
  if (posix.isAbsolute(rel) || rel === '..' || rel.startsWith('../') || (!repo.path && !graph)) return null;
  const line = (why: string) => `${repo.folder}/${rel}: ${why}`;
  try {
    let symlink = false;
    if (repo.path) {
      const abs = join(repo.path, rel);
      try {
        // A symlinked folder on the way must not tell what lies outside the repo.
        const [root, parent] = await Promise.all([realpath(repo.path), realpath(dirname(abs))]);
        if (parent !== root && !parent.startsWith(root + sep)) return null;
        symlink = (await lstat(abs)).isSymbolicLink();
      } catch {
        const head = await headFromFiles(repo.path);
        return line(`not in the clone${head ? ` at ${head.slice(0, 12)}` : ''}`);
      }
      const skipped = rel.split('/').slice(0, -1).find((dir) => SKIP_DIRS.has(dir));
      if (skipped) return line(`under a folder the indexer skips (${skipped})`);
    }
    if (graph && !graphLanguageOf(rel)) return line(`language not parsed by the graph (${extname(rel) || posix.basename(rel)})`);
    if (symlink) return line('a symlink (not indexed)');
    if (!graph) return null;
    const cap = graph.repoCoverage([repo.folder]).get(repo.folder);
    if (cap && cap.sourceFiles > cap.graphedFiles && !graph.hasModule(repo.folder, rel)) {
      return line(`beyond the graph's file cap (${n(cap.graphedFiles)} of ${n(cap.sourceFiles)} files graphed)`);
    }
    // Without a clone nothing says the file is there, let alone that it was parsed.
    return repo.path ? line('parsed; no symbols found') : null;
  } catch {
    return null;
  }
}
