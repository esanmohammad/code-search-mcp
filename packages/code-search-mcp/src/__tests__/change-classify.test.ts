/**
 * classifyFileChange (tools/change-classify.ts) on invented TypeScript, Go and
 * Python files, parsed by the real parser.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { langFromExt, parseFile } from '@esankhan3/anvil-knowledge-core';

import { classifyFileChange, type FileClassification } from '../tools/change-classify.js';

async function classify(path: string, base: string | undefined, head: string | undefined, status = 'modified', previousPath?: string): Promise<FileClassification> {
  const parse = async (text: string | undefined) => (text === undefined ? undefined : (await parseFile(path, text, langFromExt(path.slice(path.lastIndexOf('.')))))!.entities);
  return classifyFileChange({ path, previousPath, status, baseText: base, headText: head, baseEntities: await parse(base), headEntities: await parse(head) });
}

const kinds = (c: FileClassification): string[] => c.symbols.map((s) => `${s.kind} ${s.key}`).sort();

const TS = `import { log } from 'logging';

export function alpha(value: number): number {
  return value + 1;
}

export function beta(value: number): number {
  return value * 2;
}

export class Box {
  open(): void {
    log('open');
  }

  close(): void {
    log('close');
  }
}
`;

describe('TypeScript', () => {
  it('a body change is modified, and only what it touches', async () => {
    const c = await classify('a.ts', TS, TS.replace('value * 2', 'value * 3'));
    assert.deepEqual(kinds(c), ['modified beta']);
    assert.equal(c.moduleLevel, false);
    assert.equal(c.fileLevel, false);
  });

  it('a signature change gives both signatures', async () => {
    const c = await classify('a.ts', TS, TS.replace('alpha(value: number)', 'alpha(value: number, step = 1)'));
    assert.deepEqual(c.symbols, [{ kind: 'signature', key: 'alpha', before: '(value: number): number', after: '(value: number, step = 1): number' }]);
  });

  it('a new function is added, without a module-level change for its blank line', async () => {
    const c = await classify('a.ts', TS, `${TS}\nexport function gamma() {\n  return 3;\n}\n`);
    assert.deepEqual(kinds(c), ['added gamma']);
    assert.equal(c.moduleLevel, false);
  });

  it('a removed method is removed; its class is modified', async () => {
    const c = await classify('a.ts', TS, TS.replace("\n  close(): void {\n    log('close');\n  }\n", ''));
    assert.deepEqual(kinds(c), ['modified Box', 'removed Box.close']);
  });

  it('an imports-only change is module-level', async () => {
    const c = await classify('a.ts', TS, TS.replace("'logging'", "'logger'"));
    assert.deepEqual(c.symbols, []);
    assert.equal(c.moduleLevel, true);
  });

  it('a rename with an edit: the edited symbol is modified, the rest moved', async () => {
    const c = await classify('b.ts', TS, TS.replace('value * 2', 'value * 3'), 'renamed', 'a.ts');
    assert.deepEqual(kinds(c), ['modified beta', 'moved Box', 'moved Box.close', 'moved Box.open', 'moved alpha']);
  });

  it('a rename with no line change changes no symbol', async () => {
    const c = await classify('b.ts', TS, TS, 'renamed', 'a.ts');
    assert.deepEqual(c, { symbols: [], moduleLevel: false, fileLevel: false });
  });

  it('a deleted file removes every symbol, an added or copied one adds every symbol', async () => {
    const all = ['Box', 'Box.close', 'Box.open', 'alpha', 'beta'];
    assert.deepEqual(kinds(await classify('a.ts', TS, undefined, 'removed')), all.map((k) => `removed ${k}`));
    assert.deepEqual(kinds(await classify('a.ts', undefined, TS, 'added')), all.map((k) => `added ${k}`));
    assert.deepEqual(kinds(await classify('a.ts', undefined, TS, 'copied', 'z.ts')), all.map((k) => `added ${k}`));
  });

  it('a different number of overloads is modified', async () => {
    const one = 'export function pick(a: string): string { return a; }\n';
    const two = `export function pick(a: number): number;\n${one.replace('export function', 'export function')}export function pick(a: any) { return a; }\n`;
    assert.deepEqual(kinds(await classify('o.ts', one, two)), ['modified pick']);
  });

  it('a file with no symbols on either side counts as a whole', async () => {
    const c = await classify('index.ts', "export * from 'pkg-a';\n", "export * from 'pkg-b';\n");
    assert.deepEqual(c, { symbols: [], moduleLevel: false, fileLevel: true });
  });

  it('a version that was not parsed counts as a whole', () => {
    assert.equal(classifyFileChange({ path: 'a.ts', status: 'modified', baseText: TS, headText: TS }).fileLevel, true);
  });
});

describe('Go and Python follow the same rules', () => {
  const GO = 'package money\n\nfunc Round(v int) int {\n\treturn v\n}\n\nfunc Floor(v int) int {\n\treturn v\n}\n';
  const PY = 'import os\n\ndef round_up(v):\n    return v\n\ndef floor(v):\n    return v\n';

  it('Go: signature, removed, added', async () => {
    const head = 'package money\n\nfunc Round(v int, mode int) int {\n\treturn v\n}\n\nfunc Ceil(v int) int {\n\treturn v + 1\n}\n';
    const c = await classify('money.go', GO, head);
    assert.deepEqual(kinds(c), ['added Ceil', 'removed Floor', 'signature Round']);
  });

  it('Python: modified and an import change', async () => {
    const c = await classify('money.py', PY, PY.replace('import os', 'import sys').replace('def floor(v):\n    return v', 'def floor(v):\n    return int(v)'));
    assert.deepEqual(kinds(c), ['modified floor']);
    assert.equal(c.moduleLevel, true);
  });
});
