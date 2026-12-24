/**
 * The answer conventions every tool shares: the header block, the truncation,
 * repo and missing lines, safe fences and single lines, the answer cap and the
 * grouping of hits by repo.
 */

import { isTestPath } from '@esankhan3/anvil-knowledge-core';
import type { Answer } from './untrusted.js';

/** The cap of every answer whose tool has no size input of its own, in tok4 (characters / 4). */
export const ANSWER_MAX_TOK4 = 10_000;

const n = (x: number): string => x.toLocaleString('en-US');

/**
 * `text` as one safe line: \n, \r and \t become spaces; other C0 and C1
 * controls, line separators, bidi controls and tag characters are removed; cut
 * to `maxChars` characters with "…".
 */
export function oneLine(text: string, maxChars = Infinity): string {
  const clean = text.replace(/[\n\r\t]/g, ' ').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069\u{e0000}-\u{e007f}]/gu, '');
  if (clean.length <= maxChars) return clean;
  const chars = Array.from(clean);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : clean;
}

function longestBackticks(text: string): number {
  const runs: string[] = text.match(/`+/g) ?? [];
  return runs.reduce((max, run) => Math.max(max, run.length), 0);
}

/** `content` in a code block whose fence no run of backticks inside it can close. */
export function fence(content: string, info = ''): string {
  const marks = '`'.repeat(Math.max(3, longestBackticks(content) + 1));
  return `${marks}${info}\n${content}${content.endsWith('\n') ? '' : '\n'}${marks}`;
}

/** One line of text as an inline code span; '' for no text. */
export function inlineCode(text: string): string {
  if (!text) return '';
  const marks = '`'.repeat(longestBackticks(text) + 1);
  // A reader strips one space from each side when both sides have one.
  const pad = text.startsWith('`') || text.endsWith('`') || (text.startsWith(' ') && text.endsWith(' ') && text.trim() !== '') ? ' ' : '';
  return `${marks}${pad}${text}${pad}${marks}`;
}

/** The `truncated:` line: `cut` says what was dropped, by which limit, and how to get it. */
export function truncatedLine(cut?: { what: string; limit: string; how: string }): string {
  return cut ? `truncated: yes, ${cut.what} not shown (${cut.limit}; ${cut.how})` : 'truncated: no';
}

const REPOS_SHOWN = 10;

/**
 * `repos: a 44, b 3`, most items first, then by name; '' when the items come
 * from fewer than 2 repos. `atLeast` marks every count as a lower bound.
 */
export function reposLine(
  counts: Iterable<[string, number]>,
  opts: { label?: 'repos' | 'repos (shown)'; commits?: ReadonlyMap<string, string>; atLeast?: boolean } = {},
): string {
  const rows = [...counts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  if (rows.length < 2) return '';
  const shown = rows.slice(0, REPOS_SHOWN).map(([repo, count]) => {
    const commit = opts.commits?.get(repo);
    return `${repo} ${count}${opts.atLeast ? '+' : ''}${commit ? ` @ ${commit.slice(0, 12)}` : ''}`;
  });
  const more = rows.length > REPOS_SHOWN ? ` (+${rows.length - REPOS_SHOWN} more repos)` : '';
  return `${opts.label ?? 'repos'}: ${shown.join(', ')}${more}`;
}

const MISSING_SHOWN = 5;

/** One `missing:` line per failed part, at most 5, then a count of the rest. */
export function missingLines(items: readonly string[]): string[] {
  const lines = items.slice(0, MISSING_SHOWN).map((item) => `missing: ${item}`);
  if (items.length > MISSING_SHOWN) lines.push(`missing: +${items.length - MISSING_SHOWN} more`);
  return lines;
}

/** The `Commit:` line of a single-repo answer. */
export function commitLine(sha: string, date: string, index: 'graph' | 'search' | 'text' | 'GitHub' | 'history' | 'inventory'): string {
  return `Commit: ${sha} · ${date} (${index})`;
}

/**
 * The header block of an answer, in its fixed order; each line made safe. The
 * body follows after a blank line.
 */
export function header(h: {
  title?: string;
  summary: string;
  /** From truncatedLine(). */
  truncated?: string;
  /** From reposLine(). */
  repos?: string;
  /** What each empty or partial index searched, without the `coverage:` prefix. */
  coverage?: readonly string[];
  /** The failed parts, without the `missing:` prefix. */
  missing?: readonly string[];
  /** From commitLine(). */
  commit?: string;
}): string {
  const lines = [h.title, h.summary, h.truncated, h.repos, ...(h.coverage ?? []).map((c) => `coverage: ${c}`), ...missingLines(h.missing ?? []), h.commit];
  return lines.filter((line): line is string => !!line).map((line) => oneLine(line)).join('\n');
}

/**
 * `text` within `maxTok4`: cut at a line boundary, the open code fence or
 * untrusted blocks of `answer` closed, then a `truncated:` note saying `how`
 * to narrow. A header `truncated: no` becomes that note too.
 */
export function capAnswer(text: string, maxTok4: number, answer: Answer, how = 'narrow the call'): string {
  const max = maxTok4 * 4;
  if (text.length <= max) return text;
  const note = `truncated: yes, answer cut at ${n(maxTok4)} tokens (${how})`;
  const open = `<untrusted id="${answer.id}"`;
  const close = `</untrusted id="${answer.id}">`;
  const lines = text.split('\n');
  const headerEnd = lines.indexOf('');
  const said = lines.indexOf('truncated: no');
  if (said >= 0 && (headerEnd < 0 || said < headerEnd)) lines[said] = note;

  let marks = '';
  let blocks = 0;
  let length = 0;
  let kept = 0;
  let closers: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (marks) {
      const run = /^\s*(`+)\s*$/.exec(line)?.[1];
      if (run && run.length >= marks.length) marks = '';
    } else {
      const opened = line.split(open).length - 1;
      const closed = line.split(close).length - 1;
      // Inside an untrusted block, backticks are its text, not a fence of ours.
      if (blocks === 0 && opened === 0) marks = /^\s*(`{3,})[^`]*$/.exec(line)?.[1] ?? '';
      blocks += opened - closed;
    }
    length += line.length + 1;
    if (length + note.length > max) break;
    const needed = [...(marks ? [marks] : []), ...Array<string>(blocks).fill(close)];
    if (length + needed.reduce((sum, c) => sum + c.length + 1, 0) + note.length <= max) {
      kept = i + 1;
      closers = needed;
    }
  }
  return [...lines.slice(0, kept), ...closers, note].join('\n');
}

// The graph store picks the hits to read with the same test (find_callers, find_dependencies).
export { isTestPath };

/**
 * The hits to show, at most `limit`, grouped by repo. Repos go by hit count,
 * then name; each first gets up to 3 slots, the rest go in that order. Inside a
 * repo: non-test files first, then path, then line. `total` counts every hit of
 * the repo (`totals`, when `items` holds only some of each repo's hits: at
 * least `limit` of each, or all); a repo with no slot is left out.
 */
export function groupByRepo<T extends { repo: string; path: string; line?: number | null }>(
  items: readonly T[],
  limit = Infinity,
  totals?: ReadonlyMap<string, number>,
): Array<{ repo: string; total: number; items: T[] }> {
  const byRepo = new Map<string, T[]>();
  for (const item of items) {
    const list = byRepo.get(item.repo);
    if (list) list.push(item);
    else byRepo.set(item.repo, [item]);
  }
  const totalOf = (repo: string, hits: T[]) => totals?.get(repo) ?? hits.length;
  const groups = [...byRepo].sort((a, b) => totalOf(b[0], b[1]) - totalOf(a[0], a[1]) || (a[0] < b[0] ? -1 : 1));
  let left = limit;
  const slots = groups.map(([, hits]) => {
    const take = Math.min(3, hits.length, left);
    left -= take;
    return take;
  });
  return groups.flatMap(([repo, hits], i) => {
    const extra = Math.min(hits.length - slots[i], left);
    left -= extra;
    const take = slots[i] + extra;
    if (take <= 0) return [];
    const ordered = [...hits].sort((a, b) =>
      Number(isTestPath(a.path)) - Number(isTestPath(b.path))
      || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      || (a.line ?? 0) - (b.line ?? 0));
    return [{ repo, total: totalOf(repo, hits), items: ordered.slice(0, take) }];
  });
}

/** The `response_format` input of the tools that have a concise form. */
export const formatArg = {
  type: 'string',
  enum: ['detailed', 'concise'],
  description: 'detailed (default): line text, code and links. concise: one line per hit, about a third of the size; use it to scan many hits, then read the ones you need.',
};

export type ErrorCode = 'E_GRAPH_READ' | 'E_SEARCH' | 'E_INDEX_READ' | 'E_GIT' | 'E_GITHUB' | 'E_INTERNAL';

/** The text of an unexpected failure: the code only, never the exception's text (which goes to the log). */
export const internalErrorText = (tool: string, code: ErrorCode): string => `${tool}: internal error (${code}). The server log has details.`;
