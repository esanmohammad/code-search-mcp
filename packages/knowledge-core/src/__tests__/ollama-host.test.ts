/**
 * OLLAMA_HOST as Ollama itself accepts it (`host:port`, `0.0.0.0:11434`, no
 * scheme) used as a client URL.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  applyEnvOverrides, cloneKnowledgeConfig, createReranker, DEFAULT_CONFIG, OllamaEmbedder,
} from '@esankhan3/anvil-knowledge-core';

let stub: Server;
let port = 0;
const paths: string[] = [];

before(async () => {
  stub = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      paths.push(req.url ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url === '/api/chat' ? { message: { content: 'yes' } } : { embeddings: [[1, 0]] }));
    });
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', () => r()));
  port = (stub.address() as AddressInfo).port;
});

after(() => { stub.close(); });

describe('Ollama host forms', () => {
  for (const form of ['127.0.0.1:PORT', '0.0.0.0:PORT', ':PORT', 'http://127.0.0.1:PORT/']) {
    it(`the embedder reaches ${form}`, async () => {
      paths.length = 0;
      const embedder = new OllamaEmbedder({ ollamaHost: form.replace('PORT', String(port)) });
      assert.deepEqual(await embedder.embedSingle('q'), [1, 0]);
      assert.deepEqual(paths, ['/api/embed']);
    });
  }

  it('the re-ranker reaches a host without a scheme', async () => {
    paths.length = 0;
    const reranker = createReranker({ provider: 'ollama', baseUrl: `0.0.0.0:${port}` })!;
    await reranker.rerank('q', ['doc'], 1);
    assert.deepEqual(paths, ['/api/chat']);
  });

  it('normalises each form Ollama accepts', async () => {
    const { normalizeOllamaHost } = await import('@esankhan3/anvil-knowledge-core');
    const cases: Array<[string, string]> = [
      ['', 'http://localhost:11434'],
      ['gpu-box', 'http://gpu-box:11434'],
      ['gpu-box:8080', 'http://gpu-box:8080'],
      ['0.0.0.0', 'http://127.0.0.1:11434'],
      ['0.0.0.0:11434', 'http://127.0.0.1:11434'],
      [':11500', 'http://127.0.0.1:11500'],
      ['::', 'http://127.0.0.1:11434'],
      ['[::]', 'http://127.0.0.1:11434'],
      ['[::]:11500', 'http://127.0.0.1:11500'],
      ['::1', 'http://[::1]:11434'],
      ['[::1]:11500', 'http://[::1]:11500'],
      ['http://ollama:11434', 'http://ollama:11434'],
      ['http://ollama:11434/', 'http://ollama:11434'],
      ['https://llm.example.com', 'https://llm.example.com'],
      ['https://llm.example.com/ollama/', 'https://llm.example.com/ollama'],
      ['http://0.0.0.0:11434', 'http://127.0.0.1:11434'],
      ['http://[::]:11434', 'http://127.0.0.1:11434'],
      ['  gpu-box:8080  ', 'http://gpu-box:8080'],
    ];
    assert.deepEqual(cases.map(([raw]) => [raw, normalizeOllamaHost(raw)]), cases);
  });
});

describe('a bind address in OLLAMA_HOST', () => {
  const stash = { OLLAMA_HOST: process.env.OLLAMA_HOST, CODE_SEARCH_OLLAMA_HOST: process.env.CODE_SEARCH_OLLAMA_HOST };
  after(() => {
    for (const [k, v] of Object.entries(stash)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const resolved = (configured: string | undefined, env: Record<string, string>): string | undefined => {
    delete process.env.OLLAMA_HOST;
    delete process.env.CODE_SEARCH_OLLAMA_HOST;
    Object.assign(process.env, env);
    const config = cloneKnowledgeConfig(DEFAULT_CONFIG);
    config.embedding.ollamaHost = configured;
    return applyEnvOverrides(config).embedding.ollamaHost;
  };

  it('does not replace a configured client URL; any other value does', () => {
    assert.equal(resolved('http://gpu-box:11434', { OLLAMA_HOST: '0.0.0.0:11434' }), 'http://gpu-box:11434');
    assert.equal(resolved(undefined, { OLLAMA_HOST: '0.0.0.0:11500' }), '0.0.0.0:11500');
    assert.equal(resolved('http://gpu-box:11434', { OLLAMA_HOST: 'other:11434' }), 'other:11434');
    assert.equal(resolved('http://gpu-box:11434', { CODE_SEARCH_OLLAMA_HOST: '0.0.0.0:11500' }), '0.0.0.0:11500');
  });
});
