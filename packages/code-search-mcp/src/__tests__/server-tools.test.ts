/**
 * The MCP surface of the real server: which tools are listed and served,
 * the instructions sent at initialize, and the per-tool metrics.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { getBlobStore } from '@esankhan3/anvil-knowledge-core';
import {
  BIN, tmp, makeWorkspace, baseEnv, spawnProc, getJson, waitFor, startFakeEmbedder, type FakeEmbedder, type Proc,
} from './_harness.js';

const BASE = 'http://127.0.0.1:47414';
let root: string;
let dataDir: string;
let embedder: FakeEmbedder;
let server: Proc;
let client: Client;

before(async () => {
  root = tmp('cs-tools-');
  dataDir = join(root, 'data');
  process.env.CODE_SEARCH_DATA_DIR = dataDir;
  embedder = await startFakeEmbedder(47415);
  const env = baseEnv({
    home: join(root, 'home'), dataDir, embedderUrl: embedder.url,
    extra: {
      CODE_SEARCH_FRESH_CLONES: '1',
      CODE_SEARCH_FILE_TOOLS: '1',
      CODE_SEARCH_HIDDEN_TOOLS: 'get_repo_graph, no_such_tool',
      CODE_SEARCH_LOCKDOWN: 'bogus',
    },
  });
  server = spawnProc(BIN.mcp, ['--local', makeWorkspace(root), '--serve', '--port', '47414'], env);
  await waitFor(async () => (await getJson(`${BASE}/ready`)).status === 200, 60_000, `ready\n${server.stderr()}`);
  client = new Client({ name: 'server-tools-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`)));
});
after(async () => {
  await client?.close();
  server?.kill();
  await server?.exited;
  await embedder.close();
  delete process.env.CODE_SEARCH_DATA_DIR;
  rmSync(root, { recursive: true, force: true });
});

const scrape = async () => (await fetch(`${BASE}/metrics`)).text();

/** Sum of the tool-call series that carry every given label. */
function calls(body: string, labels: Record<string, string>): number {
  return body.split('\n')
    .filter((l) => l.startsWith('code_search_tool_calls_total{') && Object.entries(labels).every(([k, v]) => l.includes(`${k}="${v}"`)))
    .reduce((n, l) => n + Number(l.split(' ').pop()), 0);
}

async function answer(name: string, args: Record<string, unknown> = {}) {
  const r = await client.callTool({ name, arguments: args });
  return { isError: r.isError === true, text: (r.content as Array<{ text: string }>)[0].text };
}

describe('MCP server surface', () => {
  it('sends the output conventions as instructions, within 600 characters', () => {
    const text = client.getInstructions() ?? '';
    assert.ok(text.length > 0 && text.length <= 600, `length ${text.length}`);
    for (const marker of ['truncated:', 'coverage:', 'missing:', '<untrusted', 'withheld by lockdown', 'response_format', '<repo>::<path>::<symbol>']) {
      assert.ok(text.includes(marker), marker);
    }
  });

  it('warns once at start about an invalid CODE_SEARCH_LOCKDOWN', () => {
    // No tool has printed GitHub text yet.
    assert.equal(server.stderr().match(/\[lockdown\] CODE_SEARCH_LOCKDOWN="bogus"/g)?.length, 1);
  });

  it('neither lists nor serves hidden tools, and warns once about unknown names', async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('list_repos'));
    assert.ok(!names.includes('detect_changes'));
    assert.ok(!names.includes('get_repo_graph'));

    assert.deepEqual(await answer('detect_changes', { repo: 'orders' }), {
      isError: true,
      text: 'detect_changes: not available on this server (no working tree); use pull_request_impact.',
    });
    assert.deepEqual(await answer('get_repo_graph', { repo: 'orders' }), {
      isError: true,
      text: 'get_repo_graph: turned off on this server',
    });
    assert.equal(server.stderr().match(/CODE_SEARCH_HIDDEN_TOOLS: .*no_such_tool/g)?.length, 1);
  });

  it('never puts client-chosen names or formats in metric labels', async () => {
    const before = await scrape();
    await answer('made_up_tool', { response_format: 'x' });
    await answer('list_repos', { response_format: 'concise' });
    const body = await scrape();
    assert.doesNotMatch(body, /made_up_tool|get_repo_graph|detect_changes|format="x"/);
    assert.equal(calls(body, { tool: 'unknown', format: 'other', outcome: 'error' }) - calls(before, { tool: 'unknown', format: 'other' }), 1);
    assert.equal(calls(body, { tool: 'list_repos', format: 'concise', outcome: 'ok' }), 1);
  });

  it('counts every listed tool once per call and samples its answer size', async () => {
    const before = await scrape();
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of names) await client.callTool({ name, arguments: {} }).catch(() => {});
    const body = await scrape();
    for (const name of names) {
      assert.equal(calls(body, { tool: name }) - calls(before, { tool: name }), 1, name);
      assert.match(body, new RegExp(`^code_search_answer_tok4_bucket\\{tool="${name}",le="25000"\\} \\d+$`, 'm'));
    }
  });

  it('tells an empty answer from a found one', async () => {
    const before = await scrape();
    await answer('search_graph', { name: 'zzz-nothing' });
    await answer('search_graph', { name: 'order' });
    const body = await scrape();
    for (const outcome of ['empty', 'ok']) {
      assert.equal(calls(body, { tool: 'search_graph', outcome }) - calls(before, { tool: 'search_graph', outcome }), 1, outcome);
    }
  });

  it('reports the repos at the current graph version from index_stats.json', async () => {
    const blobs = getBlobStore('default', { embedding: { provider: 'ollama' }, chunking: { maxTokens: 500 }, retrieval: { maxChunks: 8, maxTokens: 12000 } } as never);
    const stats = await blobs.getJson<Record<string, unknown>>('index_stats.json');
    // The fixture's own index run writes the graph block; the gauge shows its count.
    const indexed = (stats?.graph as { currentRepos?: number } | undefined)?.currentRepos;
    assert.equal(typeof indexed, 'number');
    assert.match(await scrape(), new RegExp(`^code_search_graph_repos_current\\{project="default"\\} ${indexed}$`, 'm'));
    await blobs.putJson('index_stats.json', { ...stats, graph: { currentRepos: indexed! + 3 } });
    assert.match(await scrape(), new RegExp(`^code_search_graph_repos_current\\{project="default"\\} ${indexed! + 3}$`, 'm'));
  });
});
