import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, homedir } from 'node:os';

import {
  resolveCodeSearchConfig,
  parseCliFlags,
  toKnowledgeConfig,
  redactSecrets,
  DEFAULTS,
} from '../core/config.js';

const ENV_KEYS = [
  'CODE_SEARCH_EMBEDDING_PROVIDER',
  'CODE_SEARCH_EMBEDDING_MODEL',
  'CODE_SEARCH_EMBEDDING_DIMENSIONS',
  'CODE_SEARCH_EMBEDDING_API_KEY',
  'CODE_SEARCH_RERANKER_PROVIDER',
  'CODE_SEARCH_PORT',
  'CODE_SEARCH_AUTH_MODE',
  'CODE_SEARCH_AUTH_API_KEYS',
  'CODE_SEARCH_DATA_DIR',
  'CODE_SEARCH_REINDEX_INTERVAL',
  'CODE_SEARCH_EMBEDDING_HEADERS',
  'CODE_SEARCH_LLM_HEADERS',
  'ANVIL_LLM_HEADERS',
  'CODE_SEARCH_OLLAMA_HOST',
  'OLLAMA_HOST',
];

let tmp = '';
const STASH: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) {
    STASH[k] = process.env[k];
    delete process.env[k];
  }
  tmp = mkdtempSync(join(tmpdir(), 'cs-cfg-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (STASH[k] === undefined) delete process.env[k];
    else process.env[k] = STASH[k];
  }
});

describe('resolveCodeSearchConfig precedence', () => {
  it('a bind address in OLLAMA_HOST does not replace a configured ollama_host; other env values do', () => {
    const configPath = join(tmp, 'config.yaml');
    writeFileSync(configPath, 'embedding:\n  ollama_host: http://gpu-box:11434\n');
    const host = (path: string) => resolveCodeSearchConfig({ configPath: path }).embedding.ollamaHost;
    process.env.OLLAMA_HOST = '0.0.0.0:11434';
    assert.equal(host(configPath), 'http://gpu-box:11434');
    assert.equal(host(join(tmp, 'missing.yaml')), '0.0.0.0:11434');
    process.env.OLLAMA_HOST = 'other:11434';
    assert.equal(host(configPath), 'other:11434');
    process.env.CODE_SEARCH_OLLAMA_HOST = '0.0.0.0:11500';
    assert.equal(host(configPath), '0.0.0.0:11500');
  });

  it('returns DEFAULTS when no file / env / CLI is present', () => {
    // Point at an empty config file so we don't accidentally read the user's.
    const cfg = resolveCodeSearchConfig({ configPath: join(tmp, 'missing.yaml') });
    assert.equal(cfg.embedding.provider, 'auto');
    assert.equal(cfg.server.port, 3100);
    assert.equal(cfg.indexing.autoIndex, true);
  });

  it('env overrides defaults', () => {
    process.env.CODE_SEARCH_EMBEDDING_PROVIDER = 'codestral';
    process.env.CODE_SEARCH_EMBEDDING_MODEL = 'codestral-embed-2505';
    process.env.CODE_SEARCH_EMBEDDING_API_KEY = 'sk-abc';
    process.env.CODE_SEARCH_PORT = '4242';

    const cfg = resolveCodeSearchConfig({ configPath: join(tmp, 'missing.yaml') });
    assert.equal(cfg.embedding.provider, 'codestral');
    assert.equal(cfg.embedding.model, 'codestral-embed-2505');
    assert.equal(cfg.embedding.apiKey, 'sk-abc');
    assert.equal(cfg.server.port, 4242);
  });

  it('YAML config file overrides defaults', () => {
    const configPath = join(tmp, 'config.yaml');
    writeFileSync(
      configPath,
      `server:\n  port: 5500\nembedding:\n  provider: voyage\n  model: voyage-code-3\n`,
      'utf-8',
    );
    const cfg = resolveCodeSearchConfig({ configPath });
    assert.equal(cfg.server.port, 5500);
    assert.equal(cfg.embedding.provider, 'voyage');
    assert.equal(cfg.embedding.model, 'voyage-code-3');
  });

  it('CLI flags override env vars', () => {
    process.env.CODE_SEARCH_EMBEDDING_PROVIDER = 'voyage';
    const { patch } = parseCliFlags(['--embedding.provider', 'codestral', '--server.port', '6000']);
    const cfg = resolveCodeSearchConfig({ configPath: join(tmp, 'missing.yaml'), cli: patch });
    assert.equal(cfg.embedding.provider, 'codestral');
    assert.equal(cfg.server.port, 6000);
  });

  it('per-workspace .code-search.yaml overrides ~/.code-search/config.yaml', () => {
    const globalPath = join(tmp, 'global.yaml');
    writeFileSync(globalPath, `embedding:\n  provider: voyage\n`, 'utf-8');
    const workspace = join(tmp, 'workspace');
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, '.code-search.yaml'), `embedding:\n  provider: openai\n`, 'utf-8');
    const cfg = resolveCodeSearchConfig({ configPath: globalPath, workspaceDir: workspace });
    assert.equal(cfg.embedding.provider, 'openai');
  });
});

describe('toKnowledgeConfig adapter', () => {
  it('maps unified config to KnowledgeConfig shape', () => {
    const cfg = resolveCodeSearchConfig({ configPath: join(tmp, 'missing.yaml') });
    const k = toKnowledgeConfig(cfg);
    assert.equal(k.embedding.provider, cfg.embedding.provider);
    assert.equal(k.retrieval.maxChunks, cfg.retrieval.maxChunks);
    assert.deepEqual(k.chunking, { ...cfg.indexing.chunking, ignorePatterns: cfg.indexing.ignorePatterns });
    // Reranker is a struct on both sides now.
    const r = typeof k.retrieval.reranker === 'string' ? { provider: k.retrieval.reranker } : k.retrieval.reranker;
    assert.equal(r.provider, cfg.reranker.provider);
  });
});

describe('gateway request headers', () => {
  const RAW = 'CF-Access-Client-Id=id.access,CF-Access-Client-Secret=s3cret';
  const PARSED = { 'CF-Access-Client-Id': 'id.access', 'CF-Access-Client-Secret': 's3cret' };

  it('CODE_SEARCH_EMBEDDING_HEADERS reach the embedder config', () => {
    process.env.CODE_SEARCH_EMBEDDING_HEADERS = RAW;
    const cfg = resolveCodeSearchConfig({ configPath: join(tmp, 'missing.yaml') });
    assert.deepEqual(cfg.embedding.headers, PARSED);
    assert.deepEqual(toKnowledgeConfig(cfg).embedding.headers, PARSED);
  });

  it('CODE_SEARCH_LLM_HEADERS reach agent-core as ANVIL_LLM_HEADERS', () => {
    process.env.CODE_SEARCH_LLM_HEADERS = RAW;
    const cfg = resolveCodeSearchConfig({ configPath: join(tmp, 'missing.yaml') });
    assert.deepEqual(cfg.llm.headers, PARSED);
    assert.equal(process.env.ANVIL_LLM_HEADERS, RAW);
  });

  it('llm.headers from YAML reach agent-core too', () => {
    const file = join(tmp, 'config.yaml');
    writeFileSync(file, 'llm:\n  headers:\n    CF-Access-Client-Id: id.access\n    CF-Access-Client-Secret: s3cret\n');
    resolveCodeSearchConfig({ configPath: file });
    assert.equal(process.env.ANVIL_LLM_HEADERS, RAW);
  });

  it('--print-config redacts every header value', () => {
    const out = redactSecrets({ embedding: { headers: PARSED }, llm: { headers: PARSED } });
    for (const h of [out.embedding.headers, out.llm.headers]) {
      assert.match(h['CF-Access-Client-Id'], /redacted/);
      assert.match(h['CF-Access-Client-Secret'], /redacted/);
    }
  });
});

describe('redactSecrets (--print-config)', () => {
  it('redacts apiKey/jwtSecret/token fields, preserves shape', () => {
    const input = {
      embedding: { apiKey: 'sk-super-secret', model: 'x' },
      auth: { apiKeys: ['key-1', 'key-2'], jwtSecret: 'jwt-super-secret' },
      github: { token: 'gh-token' },
      server: { port: 3100 },
    };
    const out = redactSecrets(input);
    assert.match(out.embedding.apiKey!, /redacted/);
    assert.equal(out.embedding.model, 'x');
    assert.match(out.auth.apiKeys[0], /redacted/);
    assert.match(out.auth.jwtSecret!, /redacted/);
    assert.match(out.github.token!, /redacted/);
    assert.equal(out.server.port, 3100);
  });

  it('keeps DEFAULTS shape redaction-safe (no secrets exposed)', () => {
    const redacted = redactSecrets(DEFAULTS);
    // No literal API-key-looking strings in the redacted output.
    const json = JSON.stringify(redacted);
    assert.equal(/sk-[a-zA-Z0-9]+/.test(json), false);
  });
});

describe('parseCliFlags', () => {
  it('handles dotted paths and value coercion', () => {
    const { patch } = parseCliFlags([
      '--embedding.provider', 'voyage',
      '--retrieval.max-chunks', '20',
      '--telemetry.structured-logs', 'true',
    ]);
    assert.equal((patch as any).embedding.provider, 'voyage');
    assert.equal((patch as any).retrieval.maxChunks, 20);
    assert.equal((patch as any).telemetry.structuredLogs, true);
  });

  it('treats reserved subcommand flags as rest', () => {
    const { rest } = parseCliFlags(['--local', '/some/path', '--embedding.provider', 'codestral']);
    assert.ok(rest.includes('--local'));
  });

  it('--no-x.y sets boolean false', () => {
    const { patch } = parseCliFlags(['--no-indexing.auto-index']);
    assert.equal((patch as any).indexing.autoIndex, false);
  });
});

// Bind `homedir` so the linter doesn't trip on the unused import.
void homedir;
