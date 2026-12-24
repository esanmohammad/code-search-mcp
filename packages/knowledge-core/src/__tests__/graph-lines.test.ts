/**
 * Source lines and coverage from the graph builder and the indexer.
 *
 * Every node and edge carries the 1-based line it was read from, on the
 * tree-sitter and the regex paths; a capped repo's coverage reaches the graph
 * store and index_stats.json, and stays while the repo is skipped or its
 * graph build fails.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildAstGraph, buildKBFromPath, DEFAULT_GRAPH_MAX_FILES, GRAPH_LIMITS, openSystemGraphStore,
} from '@esankhan3/anvil-knowledge-core';
import type { GraphifyOutput, RepoCoverage } from '@esankhan3/anvil-knowledge-core';
import { fn, withKbFixture } from './kb-fixture.js';

/** Past the parser's size cap: the file is read by the regex path. */
const unparsed = (comment: string, lines: string[]): string => `${lines.join('\n')}\n${comment}${' x'.repeat(1_000_001)}\n`;
const source = (lines: string[]): string => `${lines.join('\n')}\n`;

const FILES: Record<string, string> = {
  'src/model.ts': source([
    'export interface Loan {', //                     1
    '  id: string;',
    '}',
    'export class Base {', //                         4
    '}',
  ]),
  'src/service.ts': source([
    '// lending', //                                  1
    'import {', //                                    2
    '  Base,',
    '  Loan,',
    "} from './model';",
    '',
    'export class Service extends Base {', //         7
    '  renew(loan: Loan): void {', //                 8
    '    loan.desk.notify(loan);', //                 9
    '    notify(loan);',
    '    const next: Loan = loan;',
    '  }',
    '  recall(loan: string): void {', //             13
    '    notify(loan);', //                          14
    '    this.desk.notify(loan);',
    '  }',
    '}',
    '',
    'export function notify(loan: unknown): void {', // 19
    '}',
  ]),
  'src/shelf.ts': unparsed('//', [
    "import { Loan } from './model';", //             1
    '',
    'export class Shelf extends Base {', //           3
    '}',
    '',
    'export function restock(', //                    6
    '  count: number,',
    '  item: Loan,', //                               8
    ') {',
    '  notify(item);', //                            10
    '}',
  ]),
  'go.mod': 'module acme.dev/lib\n',
  'util/util.go': source([
    'package util', //                                1
    '',
    'type Loan struct {', //                          3
    '\tID string',
    '}',
    '',
    'func Notify(l *Loan) {', //                      7
    '}',
  ]),
  'main.go': source([
    'package main', //                                1
    '',
    'import (',
    '\t"fmt"',
    '\t"acme.dev/lib/util"', //                       5
    ')',
    '',
    'func main() {', //                               8
    '\tvar l *util.Loan', //                          9
    '\tfmt.Println(l)',
    '\tutil.Notify(l)', //                           11
    '}',
  ]),
  'old/sweep.go': unparsed('//', [
    'package old', //                                 1
    'import (',
    '\t"acme.dev/lib/util"', //                       3
    ')',
    'type Bin struct {', //                           5
    '}',
    'func Sweep(n int,', //                           7
    '\tb *Bin) {', //                                 8
    '\tutil.Notify(nil)', //                          9
    '}',
  ]),
  'app/models.py': source(['class Member:', '    pass']),
  'app/tasks.py': source([
    'import os', //                                   1
    'from app.models import Member', //               2
    '',
    'class Overdue(Member):', //                      4
    '    def run(self, who: Member):', //             5
    '        remind(who)', //                         6
    '',
    'def remind(who):', //                            8
    '    pass',
  ]),
  'app/old.py': unparsed('#', [
    'from app.models import Member', //               1
    '',
    'def purge(when,', //                             3
    '          who: Member):', //                     4
    '    total = 1',
    '    remind(who)', //                             6
  ]),
};

describe('source lines in the built graph', () => {
  const root = mkdtempSync(join(tmpdir(), 'kc-lines-'));
  let graph: GraphifyOutput;
  before(async () => {
    for (const [rel, content] of Object.entries(FILES)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
    graph = await buildAstGraph(root, { repoName: 'library' });
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const edgesFrom = (file: string): string[] => graph.links
    .filter((e) => e.source === file || e.source.startsWith(`${file}::`))
    .map((e) => `${e.type} ${e.source.replace(`${file}::`, '')} -> ${e.target} @${e.line}`)
    .sort();
  const nodesOf = (file: string): string[] => graph.nodes
    .filter((n) => n.file === file)
    .map((n) => `${n.id.replace(`${file}::`, '')} ${n.line}-${n.endLine}`)
    .sort();
  const expectEdges = (file: string, edges: string[]): void => assert.deepEqual(edgesFrom(file), [...edges].sort());

  it('gives parsed declarations their first and last line', () => {
    assert.deepEqual(nodesOf('src/service.ts'), [
      'Service 7-17', 'Service.recall 13-16', 'Service.renew 8-12', 'notify 19-20', 'src/service.ts undefined-undefined',
    ]);
    assert.deepEqual(nodesOf('util/util.go'), ['Loan 3-5', 'Notify 7-8', 'util/util.go undefined-undefined']);
    assert.deepEqual(nodesOf('app/tasks.py'), [
      'Overdue 4-6', 'Overdue.run 5-6', 'app/tasks.py undefined-undefined', 'remind 8-9',
    ]);
  });

  it('gives regex declarations their line', () => {
    assert.deepEqual(nodesOf('src/shelf.ts'), ['Shelf 3-undefined', 'restock 6-undefined', 'src/shelf.ts undefined-undefined']);
    assert.deepEqual(nodesOf('app/old.py'), ['app/old.py undefined-undefined', 'purge 3-undefined']);
  });

  it('gives every parsed TypeScript edge its line, at the first occurrence', () => {
    const f = 'src/service.ts';
    expectEdges(f, [
      `contains ${f} -> ${f}::Service @7`,
      `contains ${f} -> ${f}::notify @19`,
      `contains Service -> ${f}::Service.renew @8`,
      `contains Service -> ${f}::Service.recall @13`,
      `imports ${f} -> src/model.ts @2`,
      `uses ${f} -> src/model.ts::Base @2`,
      `uses ${f} -> src/model.ts::Loan @2`,
      'inherits Service -> src/model.ts::Base @7',
      'type-ref Service.renew -> src/model.ts::Loan @8',
      `calls Service.renew -> ${f}::notify @9`,
      `calls Service.recall -> ${f}::notify @14`,
    ]);
  });

  it('gives every regex TypeScript edge its line', () => {
    const f = 'src/shelf.ts';
    expectEdges(f, [
      `contains ${f} -> ${f}::Shelf @3`,
      `contains ${f} -> ${f}::restock @6`,
      `imports ${f} -> src/model.ts @1`,
      `uses ${f} -> src/model.ts::Loan @1`,
      'inherits Shelf -> src/model.ts::Base @3',
      'type-ref restock -> src/model.ts::Loan @8',
      'calls restock -> src/service.ts::notify @10',
    ]);
  });

  it('gives Go edges their line, parsed and regex', () => {
    expectEdges('main.go', [
      'contains main.go -> main.go::main @8',
      'imports main.go -> util @5',
      'type-ref main -> util/util.go::Loan @9',
      'calls main -> util/util.go::Notify @11',
    ]);
    const f = 'old/sweep.go';
    expectEdges(f, [
      `contains ${f} -> ${f}::Bin @5`,
      `contains ${f} -> ${f}::Sweep @7`,
      `imports ${f} -> util @3`,
      `type-ref Sweep -> ${f}::Bin @8`,
      'calls Sweep -> util/util.go::Notify @9',
    ]);
  });

  it('gives Python edges their line, parsed and regex', () => {
    const f = 'app/tasks.py';
    expectEdges(f, [
      `contains ${f} -> ${f}::Overdue @4`,
      `contains Overdue -> ${f}::Overdue.run @5`,
      `contains ${f} -> ${f}::remind @8`,
      `imports ${f} -> app/models.py @2`,
      `uses ${f} -> app/models.py::Member @2`,
      'inherits Overdue -> app/models.py::Member @4',
      'type-ref Overdue.run -> app/models.py::Member @5',
      `calls Overdue.run -> ${f}::remind @6`,
    ]);
    const old = 'app/old.py';
    expectEdges(old, [
      `contains ${old} -> ${old}::purge @3`,
      `imports ${old} -> app/models.py @1`,
      `uses ${old} -> app/models.py::Member @1`,
      'type-ref purge -> app/models.py::Member @4',
      `calls purge -> ${f}::remind @6`,
    ]);
  });
});

describe('graph coverage of an indexed workspace', () => {
  const FULL: RepoCoverage = { sourceFiles: 1, graphedFiles: 1, cap: DEFAULT_GRAPH_MAX_FILES };
  const CAPPED: RepoCoverage = { sourceFiles: 5, graphedFiles: 3, cap: 3 };

  it('records a capped repo, and keeps it while the repo is skipped or its build fails', async (t) => {
    await withKbFixture(t, async (f) => {
      try {
        GRAPH_LIMITS.maxFilesByRepo.set('alpha', 3);
        f.repo('alpha', Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`src/m${i}.ts`, fn(`alphaSvc${i}`)])));
        f.repo('beta', { 'src/b.ts': fn('betaSvc') });
        const build = () => buildKBFromPath(f.project, f.ws, { config: f.config });
        const { basePath, blobs } = f.storage();
        const state = async (): Promise<void> => {
          const store = (await openSystemGraphStore(basePath))!;
          try {
            assert.deepEqual(store.repoCoverage(['alpha', 'beta']), new Map([['alpha', CAPPED], ['beta', FULL]]));
            assert.equal(store.resolveNodes('betaSvc', 'beta')[0].line, 1);
          } finally { store.close(); }
          const stats = (await blobs.getJson<{ graph: { capped: unknown[] } }>('index_stats.json'))!;
          assert.deepEqual(stats.graph.capped, [{ repo: 'alpha', ...CAPPED }]);
          assert.deepEqual((await blobs.getJson<{ graphCoverage: RepoCoverage }>('alpha/index_meta.json'))!.graphCoverage, CAPPED);
        };

        await build(); // full write
        await state();

        f.write('beta', 'src/b.ts', fn('betaSvc', ' + 1'));
        f.commit('beta');
        await build(); // in-place update, alpha skipped
        await state();

        // A folder where the report goes: alpha's graph write fails.
        const report = join(basePath, 'alpha', 'GRAPH_REPORT.md');
        rmSync(report);
        mkdirSync(join(report, 'x'), { recursive: true });
        f.write('alpha', 'src/m1.ts', fn('alphaSvc1', ' + 1'));
        f.commit('alpha');
        await build();
        await state();
      } finally {
        GRAPH_LIMITS.maxFilesByRepo.clear();
      }
    });
  });
});
