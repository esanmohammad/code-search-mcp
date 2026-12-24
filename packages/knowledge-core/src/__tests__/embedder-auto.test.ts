/**
 * `embedding.provider: auto` picks predictably: a base URL means the
 * OpenAI-compatible endpoint; the generic key goes to the provider its model
 * or prefix names (never silently to Mistral); then a running Ollama; then the
 * provider-specific keys. Explicit providers are untouched.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { autoEmbeddingProvider, createEmbeddingProvider } from '@esankhan3/anvil-knowledge-core';

const up = { ollama: () => true, geminiCli: () => false };
const down = { ollama: () => false, geminiCli: () => false };

describe('auto embedding provider', () => {
  const table: Array<[string, { apiKey?: string; baseUrl?: string; model?: string }, NodeJS.ProcessEnv, typeof up, string]> = [
    ['base URL in config', { baseUrl: 'http://gw.local', apiKey: 'k' }, {}, up, 'openai-compatible'],
    ['base URL from the environment', {}, { CODE_SEARCH_EMBEDDING_BASE_URL: 'http://gw.local' }, up, 'openai-compatible'],
    ['generic sk- key, Ollama running', { apiKey: 'sk-proj-abc' }, {}, up, 'openai'],
    ['generic key + OpenAI model', { apiKey: 'abc123', model: 'text-embedding-3-small' }, {}, down, 'openai'],
    ['generic pa- key', { apiKey: 'pa-abc' }, {}, down, 'voyage'],
    ['generic key + voyage model', { apiKey: 'abc123', model: 'voyage-code-3' }, {}, down, 'voyage'],
    ['generic key + Mistral model', { apiKey: 'abc123', model: 'codestral-embed-2505' }, {}, down, 'codestral'],
    ['no key, Ollama running, OPENAI_API_KEY set', {}, { OPENAI_API_KEY: 'sk-x' }, up, 'ollama'],
    ['no key, nothing else', {}, {}, up, 'ollama'],
    ['MISTRAL_API_KEY', {}, { MISTRAL_API_KEY: 'm', OPENAI_API_KEY: 'sk-x' }, down, 'codestral'],
    ['OPENAI_API_KEY', {}, { OPENAI_API_KEY: 'sk-x', VOYAGE_API_KEY: 'pa-x' }, down, 'openai'],
    ['VOYAGE_API_KEY', {}, { VOYAGE_API_KEY: 'pa-x' }, down, 'voyage'],
    ['GEMINI_API_KEY', {}, { GEMINI_API_KEY: 'g' }, down, 'gemini-oauth'],
    ['GOOGLE_API_KEY', {}, { GOOGLE_API_KEY: 'g' }, down, 'gemini-oauth'],
    ['Gemini CLI login', {}, {}, { ollama: () => false, geminiCli: () => true }, 'gemini-oauth'],
  ];
  for (const [what, cfg, env, probe, want] of table) {
    it(`${what} → ${want}`, () => {
      assert.equal(autoEmbeddingProvider(cfg, env, probe), want);
    });
  }

  it('a generic key whose provider cannot be told is an error that names the fix, not Mistral', () => {
    for (const apiKey of ['0123456789abcdef0123456789abcdef', 'sk-ant-abc', 'sk-or-abc']) {
      assert.throws(() => autoEmbeddingProvider({ apiKey }, {}, up), /CODE_SEARCH_EMBEDDING_PROVIDER.*CODE_SEARCH_EMBEDDING_BASE_URL/s);
    }
  });

  it('nothing available is an error that names Ollama and the keys', () => {
    assert.throws(() => autoEmbeddingProvider({}, {}, down), /ollama pull bge-m3.*OPENAI_API_KEY/s);
  });

  it('the factory builds what auto picks, and explicit providers stay as they were', () => {
    assert.equal(createEmbeddingProvider({ provider: 'auto', apiKey: 'sk-proj-abc' }).name, 'openai');
    assert.equal(createEmbeddingProvider({ provider: 'auto', apiKey: 'k', baseUrl: 'http://gw.local', model: 'm' }).name, 'openai-compatible');
    assert.equal(createEmbeddingProvider({ provider: 'codestral', apiKey: 'sk-proj-abc' }).name, 'codestral');
    assert.equal(createEmbeddingProvider({ provider: 'mistral', apiKey: 'k' }).name, 'codestral');
    assert.equal(createEmbeddingProvider({ provider: 'voyage', apiKey: 'sk-proj-abc' }).name, 'voyage');
    assert.equal(createEmbeddingProvider({ provider: 'openai', apiKey: 'pa-abc' }).name, 'openai');
    assert.equal(createEmbeddingProvider({ provider: 'openai-compatible', baseUrl: 'http://gw.local', model: 'm' }).name, 'openai-compatible');
    assert.equal(createEmbeddingProvider({ provider: 'ollama' }).name, 'ollama');
  });
});
