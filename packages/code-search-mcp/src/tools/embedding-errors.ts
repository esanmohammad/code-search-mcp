/**
 * The answers for a search whose query cannot be embedded in the index's
 * vector space, and the line index_status shows for it: what is wrong, what
 * to do, and which tools answer meanwhile. Our own words only, never the
 * provider's response (that goes to the log).
 */

import {
  EmbeddingUnavailableError, VectorSpaceMismatchError, createEmbeddingProvider, findVectorSpaceMismatch,
  describeEmbeddingSpace, getBlobStore, getRetriever, type EmbeddingProvider, type EmbeddingSpace, type HybridRetriever,
} from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import type { ServerContext } from '../server.js';
import { oneLine } from './output.js';

const space = (s: EmbeddingSpace): string => oneLine(describeEmbeddingSpace(s));

/** The provider by name, model and URL; the URL without credentials or query. */
function providerText(p: { provider?: string; model?: string; endpoint?: string }): string {
  const url = p.endpoint?.replace(/\/\/[^/]*@/, '//').replace(/\?.*$/, '');
  return `${space({ provider: p.provider, model: p.model })}${url ? ` at ${oneLine(url)}` : ''}`;
}

const named = (e: EmbeddingProvider): string => providerText({ provider: e.name, model: e.model, endpoint: e.endpoint });

function whatToCheck(provider: string | undefined, model: string | undefined): string {
  if (provider === 'ollama') return `Check that Ollama is running there, reachable from the server, and has the model (ollama pull ${oneLine(model ?? '')}).`;
  return 'Check that the endpoint is reachable from the server, and that the model name and API key are right.';
}

const reindex = (ctx: ServerContext, force: boolean): string =>
  `\`code-search index <repos folder> --project ${ctx.projectName}${force ? ' --force' : ''}\`, or on a running server ` +
  `POST /index {"path": "<repos folder>"${force ? ', "force": true' : ''}}`;

/** The tools that answer without an embedder. */
function meanwhile(searchExact: boolean): string {
  const tools = [...(searchExact ? ['search_exact'] : []), ...(process.env.CODE_SEARCH_ZOEKT_INDEX_DIR ? ['grep_code'] : [])];
  return tools.length ? ` ${tools.join(' and ')} still work${tools.length === 1 ? 's' : ''}.` : '';
}

const hasRows = async (retriever: HybridRetriever): Promise<boolean> =>
  ((await retriever.vectorStore.getStats().catch(() => null))?.rowCount ?? 0) > 0;

async function keywordRows(ctx: ServerContext): Promise<boolean> {
  return getRetriever(ctx.projectName, resolvedKnowledgeConfig(), { keywordOnly: true }).then(hasRows, () => false);
}

/** The error text of a search that failed for want of a usable embedder; null for any other failure. */
export async function embeddingErrorText(tool: string, ctx: ServerContext, err: unknown): Promise<string | null> {
  if (err instanceof VectorSpaceMismatchError) {
    return `${tool}: vector-space mismatch (repo "${oneLine(err.repo)}"): the index was built with ${space(err.built)}; ` +
      `configured: ${space(err.configured)}. Either re-index to rebuild the embeddings (${reindex(ctx, true)}), ` +
      `or set the embedding provider back (CODE_SEARCH_EMBEDDING_PROVIDER / _MODEL / _DIMENSIONS, or embedding in config.yaml) and restart.` +
      meanwhile(await keywordRows(ctx));
  }
  if (!(err instanceof EmbeddingUnavailableError)) return null;
  const rows = await keywordRows(ctx);
  const why = err.provider
    ? `${providerText(err)}. ${whatToCheck(err.provider, err.model)} The server log has details.`
    // No provider could be built: knowledge-core's own message says how to get one.
    : oneLine(err.message, 500);
  return `${tool}: the embedding provider is unavailable${err.provider ? ', so the query could not be embedded: ' : ': '}${why}` +
    `${rows ? '' : ' The index has no embeddings yet.'}${meanwhile(rows)}`;
}

/** The error text when an empty answer is empty because nothing was embedded yet; null otherwise. */
export async function noEmbeddingsText(tool: string, ctx: ServerContext, retriever: HybridRetriever): Promise<string | null> {
  const stats = await getBlobStore(ctx.projectName, resolvedKnowledgeConfig())
    .getJson<{ embeddingProvider?: string }>('index_stats.json').catch(() => null);
  if (stats?.embeddingProvider !== 'pending' || await hasRows(retriever)) return null;
  return `${tool}: the index has no embeddings yet: indexing is still running, or its embedding step failed. ` +
    `Check index_status, and that ${named(retriever.embedder)} is reachable, then re-index (${reindex(ctx, false)}).` +
    meanwhile(false);
}

/** The not-ready error after a failed run. */
export function failedRunText(tool: string): string {
  let provider = 'the embedding provider';
  let check = '';
  try {
    const embedder = createEmbeddingProvider(resolvedKnowledgeConfig().embedding);
    provider = named(embedder);
    check = ` ${whatToCheck(embedder.name, embedder.model)}`;
  } catch (err) {
    check = ` ${oneLine((err as Error).message, 500)}`;
  }
  return `${tool}: Index not ready: the last index run failed. Check index_status and the server log, and ${provider}.${check}${meanwhile(false)}`;
}

/** The index_status line of a configured embedder that cannot query the index; null when it can. */
export async function mismatchLine(ctx: ServerContext): Promise<string | null> {
  const found = await findVectorSpaceMismatch(ctx.projectName, resolvedKnowledgeConfig()).catch(() => null);
  return found && `- **Embedding mismatch:** the index was built with ${space(found.built)}, configured: ${space(found.configured)}. ` +
    'search_code and search_semantic cannot run, and index runs without force are refused, until you re-index with force or set the provider back.';
}
