/**
 * Caller input for history search: the literal and the regex of a diff search,
 * and the query of a commit-message search. No JavaScript RegExp is ever built
 * from it; a regex reaches only `git log -G` and `grep -E`.
 */

import { runNice, type RunFn } from '../git-exec.js';

const MIN_PATTERN = 2;
const MAX_PATTERN = 200;
const MAX_INTERVAL = 100;
const GREP_TIMEOUT_MS = 2_000;

/** Why the literal of a diff search is refused, or null. */
export function validateLiteral(p: string): string | null {
  if (p.length < MIN_PATTERN || p.length > MAX_PATTERN) return `it must be ${MIN_PATTERN} to ${MAX_PATTERN} characters`;
  return /[\0\r\n]/.test(p) ? 'it must be one line, without NUL characters' : null;
}

/** The index after the bracket expression that opens at `p[i]`, or -1 when it does not close. */
function bracketEnd(p: string, i: number): number {
  let j = i + 1;
  if (p[j] === '^') j++;
  if (p[j] === ']') j++;
  while (j < p.length) {
    if (p[j] === ']') return j + 1;
    // [:class:], [.symbol.] and [=equivalent=] may hold a "]".
    if (p[j] === '[' && (p[j + 1] === ':' || p[j + 1] === '.' || p[j + 1] === '=')) {
      const close = p.indexOf(`${p[j + 1]}]`, j + 2);
      if (close < 0) return -1;
      j = close + 2;
    } else j++;
  }
  return -1;
}

/**
 * Why a POSIX extended regex is refused, or null. Refused: what makes a regex
 * engine take exponential time or memory (back-references, large intervals, a
 * quantified group that holds a quantifier, and `*`, `+` or `{n}` right after
 * a quantifier, which repeats it the same way).
 */
export function validateGitRegex(p: string): string | null {
  const basic = validateLiteral(p);
  if (basic) return basic;
  const nested = 'a repetition may not be repeated: a quantified group may not contain *, +, ? or {n}';
  /** Per open group: whether it holds a quantifier. */
  const groups: boolean[] = [];
  const holds = (): void => { if (groups.length > 0) groups[groups.length - 1] = true; };
  /** The group just closed holds a quantifier, so it takes none. */
  let closedRepeating = false;
  /** The token just read was a quantifier. */
  let afterRepeat = false;

  for (let i = 0; i < p.length;) {
    const c = p[i];
    const interval = c === '{' ? /^\{(\d*)(,?)(\d*)\}/.exec(p.slice(i)) : null;
    const isInterval = interval !== null && (interval[1] !== '' || interval[3] !== '');
    if (isInterval || c === '*' || c === '+' || c === '?') {
      if (isInterval && (Number(interval![1]) > MAX_INTERVAL || Number(interval![3]) > MAX_INTERVAL)) return `an interval may not exceed ${MAX_INTERVAL}`;
      // A "?" after a quantifier (`.*?`) adds no repetition.
      if (closedRepeating || (afterRepeat && c !== '?')) return nested;
      holds();
      afterRepeat = true;
      i += isInterval ? interval![0].length : 1;
      continue;
    }
    const closed = c === ')' && groups.length > 0 ? groups.pop()! : null;
    closedRepeating = closed === true;
    afterRepeat = false;
    if (closed !== null) {
      if (closed) holds();
      i++;
    } else if (c === '\\') {
      if (/[1-9]/.test(p[i + 1] ?? '')) return 'back-references are not allowed';
      i += 2;
    } else if (c === '[') {
      const end = bracketEnd(p, i);
      if (end < 0) return 'a [ is not closed';
      i = end;
    } else {
      if (c === '(') groups.push(false);
      i++;
    }
  }
  return null;
}

/**
 * The 0-based indexes of the `lines` that `grep -E` matches: the regex goes as
 * an argument and the lines on stdin, without a shell. None when grep fails or
 * runs longer than 2 s.
 */
export async function grepMatchingLines(regex: string, lines: string[], run: RunFn = runNice): Promise<number[]> {
  const input = `${lines.join('\n')}\n`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), GREP_TIMEOUT_MS);
  try {
    const r = await run('grep', ['-E', '-n', '-e', regex], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' }, input, signal: ctl.signal, outCap: input.length + lines.length * 16,
    });
    if (r.code !== 0 || ctl.signal.aborted) return [];
    return r.stdout.split('\n').map((l) => Number.parseInt(l, 10) - 1).filter((i) => i >= 0 && i < lines.length);
  } finally {
    clearTimeout(timer);
  }
}

// --------------------------------------------------------- message queries --

const MAX_QUERY = 300;
const MAX_ITEMS = 20;
const MAX_PREFIXES = 3;
const MIN_PREFIX = 3;
/** What the index tokenizes: letters, digits and "_". */
const WORD = /[\p{L}\p{N}_]+/gu;

/** `match`: the FTS5 query, built only from quoted strings, AND, OR, NOT and parentheses. */
export type MessageQuery = { match: string } | { error: string };

export function parseMessageQuery(query: string): MessageQuery {
  const clean = query.replace(/[\t\n\v\f\r]/g, ' ').replace(/\p{Cc}/gu, '');
  const length = [...clean].length;
  if (length < 1 || length > MAX_QUERY) return { error: `search_history: query must be 1 to ${MAX_QUERY} characters.` };

  const positives: string[] = [];
  const negatives: string[] = [];
  let items = 0;
  let prefixes = 0;
  let shortPrefix = false;
  let or = false;
  let previousPositive = false;
  let hasOr = false;
  // A -"phrase" or "phrase" (the closing quote may be missing), else a run without spaces.
  for (const m of clean.matchAll(/(-?)"([^"]*)"?|(\S+)/g)) {
    let text = m[2];
    let negative = m[1] === '-';
    let prefix = false;
    if (m[3] !== undefined) {
      text = m[3];
      if (text === 'OR') { or = previousPositive; previousPositive = false; continue; }
      negative = text.startsWith('-');
      if (negative) text = text.slice(1);
      prefix = text.endsWith('*');
      text = text.replace(/\*+$/, '');
    }
    const words = text.match(WORD);
    if (!words) continue;
    items++;
    if (prefix) {
      prefixes++;
      // FTS5 applies the prefix to the last word of the string.
      if ([...words[words.length - 1]].length < MIN_PREFIX) shortPrefix = true;
    }
    const item = `"${text.replace(/"/g, '""')}"${prefix ? '*' : ''}`;
    if (negative) negatives.push(item);
    else {
      if (positives.length > 0) positives.push(or ? 'OR' : 'AND');
      hasOr ||= or;
      positives.push(item);
    }
    previousPositive = !negative;
    or = false;
  }

  if (items > MAX_ITEMS) return { error: `search_history: at most ${MAX_ITEMS} words or phrases.` };
  if (prefixes > MAX_PREFIXES || shortPrefix) return { error: `search_history: at most ${MAX_PREFIXES} prefix* items, each at least ${MIN_PREFIX} characters.` };
  if (positives.length === 0) return { error: `search_history: give at least one word to find${negatives.length > 0 ? ' (only exclusions given)' : ''}.` };
  // NOT binds tighter than OR: the alternatives are grouped so that an exclusion applies to all of them.
  const all = positives.join(' ');
  return { match: [hasOr && negatives.length > 0 ? `(${all})` : all, ...negatives.map((n) => `NOT ${n}`)].join(' ') };
}
