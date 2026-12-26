/**
 * The graph does not depend on the order files are read in: an import of a
 * symbol gets its 'uses' edge when the importing file comes before the
 * defining one, in a full build and in an incremental update.
 */

import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildAstGraph, GRAPH_BUILD_VERSION, incrementalGraphUpdate } from '@esankhan3/anvil-knowledge-core';
import type { GraphifyOutput } from '@esankhan3/anvil-knowledge-core';
import { isGraphStale } from '../repo-pipeline.js';
import type { RepoIndexMeta } from '../repo-pipeline.js';

const PANEL = 'src/components/LoanPanel.tsx';
const DATES = 'src/utils/dates.ts';
const DUE = `${DATES}::formatDueDate`;

const FILES: Record<string, string> = {
  'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }),
  [PANEL]: "import React from 'react';\nimport { formatDueDate } from '../utils/dates';\nexport function LoanPanel() { return <div>{formatDueDate(1)}</div>; }\n",
  'src/components/RenewPanel.tsx': "import { formatDueDate } from '@/utils/dates';\nexport const RenewPanel = () => <p>{formatDueDate(2)}</p>;\n",
  [DATES]: 'export function formatDueDate(day: number) { return String(day); }\n',
  'app/loan_tasks.py': 'from app.models import Member\n\ndef remind(who: Member):\n    pass\n',
  'app/models.py': 'class Member:\n    pass\n',
  'src/catalogue/Book.ts': "import { CatalogueItem } from '../models/item';\nexport class Book extends CatalogueItem {\n  copy(of: CatalogueItem) { return of; }\n}\n",
  'src/models/item.ts': 'export class CatalogueItem {}\n',
  // One name in two imported files: the choice must not follow the read order.
  'src/labels/print.ts': "import './a/label';\nimport './z/label';\nexport function printSpine() { return shelfLabel(); }\n",
  'src/labels/a/label.ts': 'export function shelfLabel() {}\n',
  'src/labels/z/label.ts': 'export function shelfLabel() {}\n',
};

function writeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'kc-uses-order-'));
  for (const [rel, content] of Object.entries(files)) write(root, rel, content);
  return root;
}

function write(root: string, rel: string, content: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

const uses = (g: GraphifyOutput, from: string): string[] => g.links
  .filter((e) => e.type === 'uses' && e.source === from)
  .map((e) => `${e.target} @${e.line} ${e.confidence}`);

const edgeSet = (g: GraphifyOutput): string[] => g.links.map((e) => JSON.stringify(e)).sort();
const assertNoRepeats = (g: GraphifyOutput): void => assert.deepEqual(edgeSet(g), [...new Set(edgeSet(g))]);
const moduleOrder = (g: GraphifyOutput): string[] => g.nodes.filter((n) => n.type === 'module').map((n) => n.id);

/** A build that reads every directory in reverse name order. */
async function buildReversed(root: string): Promise<GraphifyOutput> {
  const real = fs.readdirSync as (...args: unknown[]) => unknown[];
  const reversed = mock.method(fs, 'readdirSync', (...args: unknown[]) => real(...args).reverse());
  syncBuiltinESMExports();
  try {
    return await buildAstGraph(root, { repoName: 'shelf-api' });
  } finally {
    reversed.mock.restore();
    syncBuiltinESMExports();
  }
}

describe('uses edges and file order', () => {
  it('links an import to a symbol defined in a later file, relative and through a path alias', async () => {
    const root = writeRepo(FILES);
    try {
      const graph = await buildAstGraph(root, { repoName: 'shelf-api' });
      const order = moduleOrder(graph);
      assert.ok(order.indexOf(PANEL) < order.indexOf(DATES), 'the importer is read first');
      assert.deepEqual(uses(graph, PANEL), [`${DUE} @2 0.95`]);
      assert.deepEqual(uses(graph, 'src/components/RenewPanel.tsx'), [`${DUE} @1 0.95`]);
      assert.deepEqual(uses(graph, 'app/loan_tasks.py'), ['app/models.py::Member @1 0.95']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('gives the same edges when the files are read in another order', async () => {
    const root = writeRepo(FILES);
    try {
      const forward = await buildAstGraph(root, { repoName: 'shelf-api' });
      const backward = await buildReversed(root);
      assert.notDeepEqual(moduleOrder(backward), moduleOrder(forward), 'the order did change');
      assert.deepEqual(edgeSet(backward), edgeSet(forward));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('links them in an incremental update, whichever side changed', async () => {
    const root = writeRepo({
      [PANEL]: 'export function LoanPanel() { return null; }\n',
      'src/components/FinePanel.tsx': "import { formatFine } from '../utils/dates';\nexport const FinePanel = () => null;\n",
      [DATES]: FILES[DATES],
      ...Object.fromEntries([1, 2, 3, 4].map((i) => [`src/filler${i}.ts`, `export function filler${i}() {}\n`])),
    });
    try {
      const before = await buildAstGraph(root, { repoName: 'shelf-api' });

      // The changed file imports from an unchanged, later one.
      write(root, PANEL, FILES[PANEL]);
      const importer = await incrementalGraphUpdate(before, [PANEL], [], root, { repoName: 'shelf-api' });
      assert.deepEqual(uses(importer, PANEL), [`${DUE} @2 0.95`]);
      assertNoRepeats(importer);

      // The changed file defines what an unchanged, earlier one already imports.
      write(root, DATES, `${FILES[DATES]}export function formatFine() {}\n`);
      const definer = await incrementalGraphUpdate(importer, [DATES], [], root, { repoName: 'shelf-api' });
      assert.deepEqual(uses(definer, 'src/components/FinePanel.tsx'), [`${DATES}::formatFine @1 0.95`]);
      assertNoRepeats(definer);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rebuilds a graph stored by version 2', () => {
    assert.equal(GRAPH_BUILD_VERSION, 3);
    assert.equal(isGraphStale({ graphVersion: 2, graphCap: 20_000 } as RepoIndexMeta, 20_000), true);
  });
});
