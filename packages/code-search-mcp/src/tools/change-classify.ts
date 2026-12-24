/**
 * The symbols one changed file adds, removes or changes: its line changes
 * (git's Myers diff) laid over the symbols parsed at the base and at head.
 * Pure: the caller reads and parses both versions.
 */

import type { FileParseResult } from '@esankhan3/anvil-knowledge-core';
import { diffLines, splitLines } from '../history/myers.js';

type Entity = Pick<FileParseResult['entities'][number], 'name' | 'parent' | 'signature' | 'startLine' | 'endLine'>;

export type ChangeKind = 'removed' | 'signature' | 'modified' | 'moved' | 'added';

/** `key` is the graph's: `Class.member` or the name. `before` / `after`: both signatures of a `signature` change. */
export interface ChangedSymbol { kind: ChangeKind; key: string; before?: string; after?: string }

export interface FileChange {
  path: string;
  previousPath?: string;
  /** GitHub's file status: added, removed, modified, renamed, copied, changed. */
  status: string;
  baseText?: string;
  headText?: string;
  /** Absent: that version was not parsed. */
  baseEntities?: Entity[];
  headEntities?: Entity[];
}

export interface FileClassification {
  symbols: ChangedSymbol[];
  /** A changed line lies outside every symbol. */
  moduleLevel: boolean;
  /** No symbols to compare: the file counts as a whole. */
  fileLevel: boolean;
}

/** The status of a file that has no base version. */
export const isNewFile = (status: string): boolean => status === 'added' || status === 'copied';

/** The graph builder's id of an entity inside its file. */
const keyOf = (e: Entity): string => (e.parent ? `${e.parent}.${e.name}` : e.name);

function byKey(entities: Entity[]): Map<string, Entity[]> {
  const out = new Map<string, Entity[]>();
  for (const e of entities) {
    const k = keyOf(e);
    const group = out.get(k);
    if (group) group.push(e);
    else out.set(k, [e]);
  }
  return out;
}

const signatureOf = (group: Entity[]): string => group.map((e) => (e.signature ?? '').replace(/\s+/g, ' ').replace('): : ', '): ').trim()).join(' | ');

/** Whether `count` lines changed at `start` (0-based) touch `e`; a count of 0 is the gap before line `start`. */
const touches = (start: number, count: number, e: Entity): boolean => (count > 0
  ? start <= e.endLine && start + count - 1 >= e.startLine
  : start > e.startLine && start <= e.endLine);

/** Whether a non-blank line of the changed run lies outside every entity. */
function outside(lines: string[], start: number, count: number, entities: Entity[]): boolean {
  for (let i = start; i < start + count; i++) {
    if (lines[i].trim() !== '' && !entities.some((e) => i >= e.startLine && i <= e.endLine)) return true;
  }
  return false;
}

export function classifyFileChange(file: FileChange): FileClassification {
  const added = isNewFile(file.status);
  const removed = file.status === 'removed';
  const base = added ? [] : file.baseEntities;
  const head = removed ? [] : file.headEntities;
  if (!base || !head || (base.length === 0 && head.length === 0)) return { symbols: [], moduleLevel: false, fileLevel: true };
  if (removed) return { symbols: [...byKey(base).keys()].map((key) => ({ kind: 'removed', key })), moduleLevel: false, fileLevel: false };
  if (added) return { symbols: [...byKey(head).keys()].map((key) => ({ kind: 'added', key })), moduleLevel: false, fileLevel: false };

  const a = splitLines(file.baseText ?? '');
  const b = splitLines(file.headText ?? '');
  const changes = diffLines(a, b);
  const renamed = file.previousPath !== undefined && file.previousPath !== file.path;
  // A rename or a mode change with every line unchanged changes no symbol.
  if (changes.length === 0) return { symbols: [], moduleLevel: false, fileLevel: false };

  const before = byKey(base);
  const after = byKey(head);
  const symbols: ChangedSymbol[] = [];
  for (const [key, old] of before) {
    const now = after.get(key);
    if (!now) { symbols.push({ kind: 'removed', key }); continue; }
    const touched = changes.some((c) => old.some((e) => touches(c.i1, c.chg1, e)) || now.some((e) => touches(c.i2, c.chg2, e)));
    if (old.length !== now.length) symbols.push({ kind: 'modified', key });
    else if (touched) {
      const [was, is] = [signatureOf(old), signatureOf(now)];
      symbols.push(was === is ? { kind: 'modified', key } : { kind: 'signature', key, before: was, after: is });
    } else if (renamed) symbols.push({ kind: 'moved', key });
  }
  for (const key of after.keys()) if (!before.has(key)) symbols.push({ kind: 'added', key });
  const moduleLevel = changes.some((c) => outside(a, c.i1, c.chg1, base) || outside(b, c.i2, c.chg2, head));
  return { symbols, moduleLevel, fileLevel: false };
}
