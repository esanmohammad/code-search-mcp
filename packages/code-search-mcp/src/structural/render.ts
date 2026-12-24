/**
 * The text of ast_grep's answers and errors: the header block of the shared
 * conventions (tools/output.ts), then the matches by file.
 */

import { permalink, type RepoIdentity } from '../repo-identity.js';
import { echo } from '../tools/grep.js';
import {
  capAnswer, commitLine, fence, header, inlineCode, internalErrorText, oneLine, reposLine, truncatedLine,
} from '../tools/output.js';
import { newAnswer } from '../tools/untrusted.js';
import type { AstGrepCheckError } from './check.js';
import { STRUCTURAL_LANGUAGE_INPUTS, type StructuralLanguage } from './languages.js';
import type { AstGrepMatch, StopReason } from './run.js';

export const RENDER_LIMITS = {
  /** Characters of the first line of a match in the concise form. */
  conciseChars: 160,
  /** Characters of ast-grep's first error line on a `missing:` line. */
  failureChars: 160,
  /** Repos named at most when the pattern has no literal. */
  reposWithoutLiteral: 20,
};

export interface RepoMatch extends AstGrepMatch {
  repo: string;
  /** Path in the repo. */
  path: string;
  /** The file's place in the candidate order. */
  index: number;
}

export interface ShownRepo {
  /** For the permalinks; null when the clone's GitHub identity is unknown. */
  identity: RepoIdentity | null;
  /** The checkout commit the files were read at. */
  commit: string;
  /** Its commit date. */
  date?: string;
}

export interface AstGrepAnswer {
  language: StructuralLanguage;
  /** Absent for a `rule` search. */
  pattern?: string;
  /** What the searched pattern parsed as (call_expression after the Go rewrite). */
  rootKind?: string;
  /** Every counted match, in any order. */
  matches: readonly RepoMatch[];
  repos: ReadonlyMap<string, ShownRepo>;
  maxResults: number;
  maxTokens: number;
  concise: boolean;
  /** Empty when the pattern has none: every file of the language was a candidate. */
  literals: readonly string[];
  /** Candidate files in all. */
  candidates: number;
  /** The candidate cap, when there were more candidates than it. */
  candidateCap?: number;
  scanned: number;
  stopped: StopReason | null;
  maxMatches: number;
  timeoutMs: number;
  /** Candidates not scanned, by reason. */
  notScanned: { removed: number; otherExtension: number; tooLarge: number; failed: number; failure: string | null; notRegular?: number };
  /** Matches whose record was too large to read. */
  tooLargeMatches: number;
  /** ast-grep output records that were no match record. */
  unreadableRecords: number;
  /** Other parts that failed (unknown repos, say), without the `missing:` prefix. */
  missing: readonly string[];
  /** Without the "Note: " prefix. */
  notes: readonly string[];
}

const n = (v: number): string => v.toLocaleString('en-US');
const count = (k: number, one: string, many = `${one}s`, plus = ''): string => `${n(k)}${plus} ${k === 1 && !plus ? one : many}`;
const matches = (k: number, plus = ''): string => count(k, 'match', 'matches', plus);

export const goCallNote = (pattern: string): string =>
  `in Go, ${oneLine(echo(pattern))} alone parses as a type conversion; it was searched as a call (pattern context "func _() { … }", selector call_expression).`;

export const staleIndexNote = (repo: string, indexed: string, read: string): string =>
  `${oneLine(repo)}: candidates come from the index at ${indexed.slice(0, 12)}, files were read at ${read.slice(0, 12)}; changes in between may be missed.`;

export const versionNote = (version: string): string => `ast-grep ${oneLine(version, 40)} is not the tested 0.51.x.`;

function truncation(a: AstGrepAnswer, hidden: number): string {
  const reasons: string[] = [];
  if (a.stopped === 'match_cap') reasons.push(`match cap: counting stopped at ${n(a.maxMatches)} matches; totals are lower bounds`);
  if (a.stopped === 'output_cap') reasons.push('output cap: ast-grep printed 64 MiB; totals are lower bounds');
  if (a.stopped === 'timeout') reasons.push(`timed out after ${a.timeoutMs / 1000} s: ${n(a.scanned)} of ${n(a.candidates)} candidate files scanned`);
  if (a.candidateCap !== undefined) reasons.push(`candidate cap: ${n(a.candidateCap)} of ${n(a.candidates)} candidate files scanned (index order); narrow with repos or paths`);
  if (hidden > 0) {
    reasons.push(truncatedLine({
      what: `${n(hidden)} more ${hidden === 1 ? 'match' : 'matches'}`,
      limit: `maxResults ${n(a.maxResults)}`,
      how: 'raise it, up to 500, or narrow the search with repos or paths',
    }).slice('truncated: yes, '.length));
  }
  return reasons.length > 0 ? `truncated: yes, ${reasons.join('; ')}` : truncatedLine();
}

function coverage(a: AstGrepAnswer): string {
  const words = a.literals.map((l) => JSON.stringify(l)).join(', ');
  if (a.literals.length === 0) return `no literal: every ${a.language.name} file in the named repos (${n(a.candidates)}), ${n(a.scanned)} scanned`;
  if (a.candidates === 0) return `no file in the text index contains the literals ${words}; nothing to scan`;
  return `${n(a.candidates)} candidate files from the text index (literals ${words}), ${n(a.scanned)} scanned`;
}

function missing(a: AstGrepAnswer): string[] {
  const s = a.notScanned;
  const parts = [
    s.removed > 0 ? `${n(s.removed)} removed since indexing` : '',
    s.notRegular ? `${n(s.notRegular)} symlink or outside the checkout` : '',
    s.otherExtension > 0 ? `${n(s.otherExtension)} other extension` : '',
    s.tooLarge > 0 ? `${n(s.tooLarge)} minified or too large` : '',
    s.failed > 0 ? `${n(s.failed)} ast-grep error: ${oneLine(s.failure ?? 'unknown', RENDER_LIMITS.failureChars)}` : '',
  ].filter((p) => p !== '');
  const total = s.removed + s.otherExtension + s.tooLarge + s.failed + (s.notRegular ?? 0);
  return [
    ...(total > 0 ? [`${count(total, 'candidate file')} not scanned (${parts.join(', ')})`] : []),
    ...(a.tooLargeMatches > 0 ? [`${matches(a.tooLargeMatches)} too large to show (over 1 MiB of ast-grep output each)`] : []),
    ...(a.unreadableRecords > 0 ? [`${n(a.unreadableRecords)} ast-grep output ${a.unreadableRecords === 1 ? 'record' : 'records'} unreadable`] : []),
    ...a.missing,
  ];
}

const showPath = (m: RepoMatch): string => oneLine(`${m.repo}/${m.path}`);
const range = (m: RepoMatch, dash: string): string => (m.endLine > m.startLine ? `${m.startLine}${dash}${m.endLine}` : `${m.startLine}`);

function detailedBody(a: AstGrepAnswer, shown: readonly RepoMatch[], perFile: ReadonlyMap<string, number>): string[] {
  const out: string[] = [];
  let file: string | undefined;
  for (const m of shown) {
    const key = `${m.repo}\0${m.path}`;
    if (key !== file) {
      if (file !== undefined) out.push('');
      file = key;
      out.push(`### ${showPath(m)} (${matches(perFile.get(key)!)})`);
      const repo = a.repos.get(m.repo);
      if (repo?.identity) out.push(permalink(repo.identity, m.path, m.startLine, undefined, repo.commit));
    }
    out.push(`${range(m, '–')}:`, fence(m.text, a.language.name));
    for (const c of m.captures) out.push(`${inlineCode(oneLine(c.name))} = ${inlineCode(oneLine(c.value))}`);
  }
  return out;
}

const conciseBody = (shown: readonly RepoMatch[]): string[] => shown.map((m) => {
  const first = m.text.split('\n').find((l) => l.trim() !== '') ?? '';
  return `${showPath(m)}:${range(m, '-')} ${inlineCode(oneLine(first.trim(), RENDER_LIMITS.conciseChars))}`;
});

/** The whole answer, within maxTokens. */
export function renderAstGrep(a: AstGrepAnswer): string {
  const sorted = [...a.matches].sort((x, y) => x.index - y.index || x.startLine - y.startLine || x.startColumn - y.startColumn);
  const shown = sorted.slice(0, a.maxResults);
  const perFile = new Map<string, number>();
  const perRepo = new Map<string, number>();
  for (const m of sorted) {
    const key = `${m.repo}\0${m.path}`;
    perFile.set(key, (perFile.get(key) ?? 0) + 1);
    perRepo.set(m.repo, (perRepo.get(m.repo) ?? 0) + 1);
  }
  // Counting stopped early, or a match could not be read: every total is a lower bound.
  const lower = a.stopped !== null || a.candidateCap !== undefined || a.tooLargeMatches > 0;
  const what = a.pattern === undefined ? 'rule' : `pattern ${echo(a.pattern)}`;
  let summary = `Found ${matches(sorted.length, lower ? '+' : '')} in ${count(perFile.size, 'file')} across ${count(perRepo.size, 'repo')} for ast-grep ${what} (${a.language.name})`;
  if (shown.length > 0) {
    summary += ` (showing ${matches(shown.length)} in ${count(new Set(shown.map((m) => `${m.repo}\0${m.path}`)).size, 'file')})`;
  }

  const only = perRepo.size === 1 ? a.repos.get([...perRepo.keys()][0]) : undefined;
  // read_file's form of the line, without the index label: the files were read from the checkout.
  const commit = only?.date ? commitLine(only.commit, only.date, 'text').replace(/ \(text\)$/, '') : only ? `Commit: ${only.commit}` : undefined;
  const commits = new Map([...a.repos].map(([repo, r]) => [repo, r.commit]));

  const out = [header({
    summary,
    truncated: truncation(a, sorted.length - shown.length),
    repos: reposLine(perRepo, { commits, atLeast: lower }),
    coverage: [coverage(a)],
    missing: missing(a),
    commit,
  })];
  if (a.notes.length > 0) out.push('', ...a.notes.map((note) => `Note: ${note}`));
  if (shown.length > 0) out.push('', ...(a.concise ? conciseBody(shown) : detailedBody(a, shown, perFile)));
  else if (sorted.length === 0 && a.rootKind) {
    out.push('', `The pattern parsed as ${oneLine(a.rootKind)}; ast-grep matches syntax exactly, so check the pattern with a smaller part of it.`);
  }
  return capAnswer(out.join('\n'), a.maxTokens, newAnswer(), 'lower maxResults or use response_format "concise"');
}

export const AST_GREP_UNAVAILABLE_TEXT = 'ast_grep: not available on this server: no ast-grep binary is installed. Use grep_code for text search.';

export const needsReposText = (input: 'pattern' | 'rule'): string =>
  `ast_grep: the ${input} has no literal text of 3 or more characters to narrow a search of all repos. Name up to ${RENDER_LIMITS.reposWithoutLiteral} repos with repos.`;

export const busyText = (running: number, waiting: number): string =>
  `ast_grep: busy: ${running} structural searches are running and ${waiting} waiting. Retry shortly.`;

export const unknownLanguageText = (value: string): string =>
  `ast_grep: unknown language ${JSON.stringify(oneLine(value, 40))}. Use one of: ${STRUCTURAL_LANGUAGE_INPUTS.join(', ')}.`;

/** The answer for a failed pattern or rule check. A `failed` check's detail is for the log only. */
export function checkErrorText(e: AstGrepCheckError): string {
  switch (e.code) {
    case 'pattern_syntax':
      return `ast_grep: the pattern has a syntax error in ${e.lang}. Write one complete expression, statement or declaration; to match code that needs surroundings, use rule with pattern: {context: "<code around it>", selector: <node kind>}.\n${fence(e.detail)}`;
    case 'invalid_pattern':
      return `ast_grep: the pattern is not a valid ${e.lang} pattern. Write one complete expression, statement or declaration.\n${fence(e.detail)}`;
    case 'invalid_rule': return `ast_grep: the rule is not valid. Fix it and retry.\n${fence(e.detail)}`;
    case 'missing': return AST_GREP_UNAVAILABLE_TEXT;
    case 'timeout': return 'ast_grep: the pattern check did not finish in time. Retry shortly.';
    case 'aborted': return 'ast_grep: cancelled by the client.';
    default: return internalErrorText('ast_grep', 'E_INTERNAL');
  }
}
