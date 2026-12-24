/**
 * CODEOWNERS parsing and matching, from GitHub's documented rules and gitignore
 * pattern syntax. No RegExp is built from a pattern: a segment matches with a
 * two-pointer wildcard walk and `**` with one pass per pattern segment, so a
 * hostile pattern cannot make matching exponential.
 */

import type { CodeownersRule, SkipReason } from './types.js';

const MAX_PATTERN = 256;
const MAX_SKIPPED = 200;
const USER = /^@[A-Za-z0-9][A-Za-z0-9-]*$/;
const TEAM = /^@[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// Wildcard tokens; literal characters are their (non-negative) char codes.
const STAR = -1;
const ANY = -2;

/** A literal name, a wildcard token list, or null for `**`. */
type Segment = string | number[] | null;

export interface CompiledPattern {
  segments: Segment[];
  /** What must follow the matched prefix: nothing, at least one segment, or anything. */
  mode: 'exact' | 'below' | 'selfOrBelow';
  /** A `**` after the first segment: matching needs the full walk. */
  inner: boolean;
}

export interface ParsedCodeowners {
  rules: CodeownersRule[];
  skipped: { line: number; reason: SkipReason }[];
}

/** Tokens separated by ASCII spaces and tabs (as git splits them) up to a comment; a backslash keeps the next character. */
function tokenize(line: string): string[] {
  if (line.trimStart().startsWith('\\#')) return [];
  const tokens: string[] = [];
  let current = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) {
      current += c + line[++i];
    } else if (c === ' ' || c === '\t') {
      if (current) tokens.push(current);
      current = '';
    } else if (c === '#' && !current) {
      break;
    } else {
      current += c;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function hasUnescapedBracket(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '\\') i++;
    else if (pattern[i] === '[') return true;
  }
  return false;
}

function skipReason(pattern: string, owners: string[]): SkipReason | null {
  if (pattern.startsWith('!')) return 'negation is not supported';
  if (hasUnescapedBracket(pattern)) return 'character ranges are not supported';
  if (/^\/+$/.test(pattern)) return 'empty pattern';
  if (pattern.length > MAX_PATTERN) return 'pattern over 256 characters';
  // The length bound also keeps the email test linear on hostile input.
  const valid = (o: string) => o.length <= MAX_PATTERN && (USER.test(o) || TEAM.test(o) || EMAIL.test(o));
  return owners.every(valid) ? null : 'owner is not @user, @org/team or an email';
}

export function parseCodeowners(text: string): ParsedCodeowners {
  const parsed: ParsedCodeowners = { rules: [], skipped: [] };
  const lines = text.replace(/^\uFEFF/, '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const [pattern, ...owners] = tokenize(lines[i].replace(/\r$/, ''));
    if (pattern === undefined) continue;
    const reason = skipReason(pattern, owners);
    if (!reason) parsed.rules.push({ line: i + 1, pattern, owners });
    else if (parsed.skipped.length < MAX_SKIPPED) parsed.skipped.push({ line: i + 1, reason });
  }
  return parsed;
}

function compileSegment(part: string): string | number[] {
  const tokens: number[] = [];
  let literal = '';
  let wild = false;
  for (let i = 0; i < part.length; i++) {
    let c = part[i];
    if (c === '\\' && i + 1 < part.length) {
      c = part[++i];
    } else if (c === '*' || c === '?') {
      wild = true;
      if (c === '?') tokens.push(ANY);
      else if (tokens[tokens.length - 1] !== STAR) tokens.push(STAR);
      continue;
    }
    tokens.push(c.charCodeAt(0));
    literal += c;
  }
  return wild ? tokens : literal;
}

export function compilePattern(pattern: string): CompiledPattern {
  // A trailing slash preceded by an even number of backslashes is unescaped.
  let escapes = 0;
  while (pattern[pattern.length - 2 - escapes] === '\\') escapes++;
  const dirOnly = pattern.endsWith('/') && escapes % 2 === 0;
  let body = dirOnly ? pattern.slice(0, -1) : pattern;
  const anchored = body.includes('/');
  const childrenOnly = !dirOnly && anchored && body.endsWith('/*');
  if (body.startsWith('/')) body = body.slice(1);

  const segments: Segment[] = anchored ? [] : [null];
  for (const part of body.split('/')) {
    if (part !== '**') segments.push(compileSegment(part));
    else if (segments[segments.length - 1] !== null) segments.push(null);
  }
  let mode: CompiledPattern['mode'] = childrenOnly ? 'exact' : dirOnly ? 'below' : 'selfOrBelow';
  // A trailing `**` means one or more further segments. With a trailing `/`
  // (`docs/**/`, `**/`) those must hold a folder and something below it: one
  // more segment, then at least one below.
  if (segments[segments.length - 1] === null) {
    segments.pop();
    if (dirOnly) segments.push([STAR]);
    mode = 'below';
  }
  return { segments, mode, inner: segments.indexOf(null, 1) > 0 };
}

function matchSegment(segment: string | number[], name: string): boolean {
  if (typeof segment === 'string') return segment === name;
  let i = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (i < name.length) {
    if (t < segment.length && (segment[t] === ANY || segment[t] === name.charCodeAt(i))) {
      i++;
      t++;
    } else if (t < segment.length && segment[t] === STAR) {
      star = t++;
      mark = i;
    } else if (star >= 0) {
      t = star + 1;
      i = ++mark;
    } else {
      return false;
    }
  }
  while (segment[t] === STAR) t++;
  return t === segment.length;
}

/** reach[k] = 1 when the pattern segments so far match the first k path segments. */
let reach = new Uint8Array(64);

/**
 * Whether the pattern matches a path split into segments. `isFolder`: the path
 * names a folder, which a pattern for what is below it also owns.
 */
export function matchesPath(compiled: CompiledPattern, path: string[], isFolder = false): boolean {
  const { segments, inner } = compiled;
  // `dir/*` owns files only, never a folder's contents.
  if (isFolder && compiled.mode === 'exact') return false;
  const mode = isFolder && compiled.mode === 'below' ? 'selfOrBelow' : compiled.mode;
  const n = path.length;
  if (!inner) {
    // The match starts at the first segment; a leading `**` tries every start.
    const lead = segments[0] === null ? 1 : 0;
    const k = segments.length - lead;
    const lastStart = lead ? n - k : 0;
    for (let start = 0; start <= lastStart; start++) {
      const end = start + k;
      if (end > n || (mode === 'exact' && end !== n) || (mode === 'below' && end === n)) continue;
      let i = 0;
      while (i < k && matchSegment(segments[lead + i] as string | number[], path[start + i])) i++;
      if (i === k) return true;
    }
    return false;
  }
  if (reach.length <= n) reach = new Uint8Array(n + 1);
  reach.fill(0, 0, n + 1);
  reach[0] = 1;
  for (const segment of segments) {
    if (segment === null) {
      for (let j = 1; j <= n; j++) reach[j] |= reach[j - 1];
      continue;
    }
    let any = 0;
    for (let j = n; j > 0; j--) {
      reach[j] = reach[j - 1] && matchSegment(segment, path[j - 1]) ? 1 : 0;
      any |= reach[j];
    }
    reach[0] = 0;
    if (!any) return false;
  }
  if (mode === 'exact') return reach[n] === 1;
  const first = reach.indexOf(1);
  return first >= 0 && first < (mode === 'below' ? n : n + 1);
}

const compiledRules = new WeakMap<readonly { pattern: string }[], CompiledPattern[]>();

function compileRules(rules: readonly { pattern: string }[]): CompiledPattern[] {
  let compiled = compiledRules.get(rules);
  if (!compiled) {
    compiled = rules.map((r) => compilePattern(r.pattern));
    compiledRules.set(rules, compiled);
  }
  return compiled;
}

/** Index of the last rule that matches, or -1. */
function owningIndex(compiled: CompiledPattern[], path: string[], isFolder: boolean): number {
  for (let i = compiled.length - 1; i >= 0; i--) {
    if (matchesPath(compiled[i], path, isFolder)) return i;
  }
  return -1;
}

/**
 * The last `limit` rules that match a path, last first: the owning rule, then
 * the ones it overrides. One backward pass over the compiled rules; a trailing
 * `/` marks a folder.
 */
export function matchingRules<T extends { pattern: string }>(rules: readonly T[], path: string, limit: number): T[] {
  const isFolder = path.endsWith('/');
  const segments = (isFolder ? path.slice(0, -1) : path).split('/');
  const compiled = compileRules(rules);
  const found: T[] = [];
  for (let i = compiled.length - 1; i >= 0 && found.length < limit; i--) {
    if (matchesPath(compiled[i], segments, isFolder)) found.push(rules[i]);
  }
  return found;
}

/** The rule that owns a path (the last match); a trailing `/` marks a folder. */
export function owningRule<T extends { pattern: string }>(rules: readonly T[], path: string): T | undefined {
  return matchingRules(rules, path, 1)[0];
}

/**
 * Files owned by each rule, stopping after `deadlineMs`. `counted` is how many
 * of `tracked` were looked at; when `stopped`, the counts are partial.
 */
export function ruleFileCounts(
  rules: readonly { pattern: string }[],
  tracked: readonly string[],
  deadlineMs: number,
  now: () => number = () => performance.now(),
): { counts: number[]; counted: number; stopped: boolean } {
  const start = now();
  const compiled = compileRules(rules);
  const counts = new Array<number>(rules.length).fill(0);
  let counted = 0;
  for (const file of tracked) {
    if (now() - start > deadlineMs) return { counts, counted, stopped: true };
    const i = owningIndex(compiled, file.split('/'), false);
    if (i >= 0) counts[i]++;
    counted++;
  }
  return { counts, counted, stopped: false };
}
