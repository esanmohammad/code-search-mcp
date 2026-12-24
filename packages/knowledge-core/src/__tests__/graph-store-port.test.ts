/**
 * Compile check, enforced by `tsc -b`: `GraphStorePort` stays the 1.0 method
 * set, so an object that implements only that still type-checks. The return
 * types are written out as 1.0 declared them.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { GraphStorePort } from '../storage/index.js';

interface Edge { source: string; target: string; type?: string; evidence?: string; line?: number }

const port: GraphStorePort = {
  resolveNodes: (): Array<{ key: string; label: string }> => [],
  callers: (): Array<{ key: string; type: string }> => [],
  dependencies: (): Array<{ key: string; type: string }> => [],
  crossRepoEdges: (): { edges: Edge[]; total: number } => ({ edges: [], total: 0 }),
  nodesInFiles: (): string[] => [],
  dependents: (): { edges: Edge[]; total: number; repos: string[]; truncated: boolean } =>
    ({ edges: [], total: 0, repos: [], truncated: false }),
  neighborsOf: (): string[] => [],
  neighborEdges: (): Array<[string, string]> => [],
  labelsOf: (): Map<string, string> => new Map(),
  nodeTypes: (): Map<string, string> => new Map(),
  repoCommits: (): Map<string, string> => new Map(),
  searchNodes: (): { rows: Array<{ key: string; label: string; type: string; file: string; degree: number }>; total: number } =>
    ({ rows: [], total: 0 }),
  close: (): void => {},
};

describe('GraphStorePort', () => {
  it('is satisfied by the 1.0 method set', () => {
    assert.equal(Object.keys(port).length, 13);
  });
});
