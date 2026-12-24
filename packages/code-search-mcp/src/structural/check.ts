/**
 * Refusing a pattern or a rule that would silently match nothing, before any
 * file is read: ast-grep runs a pattern with a syntax error, and a Go
 * `pkg.Func(x)` that parses alone as a type conversion, without complaint.
 */

import { parse } from 'yaml';
import { runNice, type RunResult } from '../git-exec.js';
import { resolveStructuralLanguage, type StructuralLanguage } from './languages.js';
import { positivePatterns } from './literals.js';
import { STREAM_LIMITS, TIMEOUT_EXIT_CODES, astGrepSandbox, boundedCommand } from './run.js';

export type CheckCode = 'invalid_pattern' | 'pattern_syntax' | 'invalid_rule' | 'missing' | 'timeout' | 'aborted' | 'failed';

export class AstGrepCheckError extends Error {
  /**
   * `detail`: ast-grep's own words, the parse tree (pattern_syntax), or what
   * is wrong with the rule. `lang`: the ast-grep language it was checked in.
   */
  constructor(readonly code: CheckCode, readonly detail: string, readonly lang?: string) {
    super(`${code}: ${detail}`);
  }
}

export const RULE_LIMITS = {
  bytes: 16 * 1024,
  yamlAliases: 100,
  /** One rule document is one argument (two for typescript), and Linux caps an argument at 128 KiB. */
  jsonBytes: 60_000,
  checkedPatterns: 10,
};
const DETAIL_CHARS = 1_500;
const TREE_LINES = 40;
const OUT_CAP = 1024 * 1024;

export interface CheckContext {
  bin: string;
  /** Epoch milliseconds. */
  deadline: number;
  signal?: AbortSignal;
}

async function astGrep(args: string[], ctx: CheckContext): Promise<RunResult> {
  const cancelled = (): AstGrepCheckError => new AstGrepCheckError('aborted', 'cancelled');
  if (ctx.signal?.aborted) throw cancelled();
  const box = astGrepSandbox();
  const timer = AbortSignal.timeout(Math.max(1, ctx.deadline - Date.now()));
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timer]) : timer;
  const [cmd, ...rest] = boundedCommand(ctx.bin, args, ctx.deadline);
  const r = await runNice(cmd, rest, { env: box.env, cwd: box.cwd, signal, killGraceMs: STREAM_LIMITS.killGraceMs, outCap: OUT_CAP });
  if (ctx.signal?.aborted) throw cancelled();
  if (timer.aborted || TIMEOUT_EXIT_CODES.has(r.code)) throw new AstGrepCheckError('timeout', 'the pattern check did not finish in time');
  // nice exits 126 or 127 when it cannot run the program.
  if (r.code === null || r.code === 126 || r.code === 127) throw new AstGrepCheckError('missing', r.stderr.trim().slice(0, DETAIL_CHARS));
  return r;
}

const ANSI = /\x1b\[[0-9;]*m/g;

/** ast-grep's "Caused by" lines (else all it printed), without colours and tree drawing. */
function causedBy(stderr: string): string {
  const lines = stderr.replace(ANSI, '').split('\n');
  const at = lines.findIndex((l) => l.includes('Caused by'));
  const text = (at === -1 ? lines : lines.slice(at + 1)).map((l) => l.replace(/^[\s╰▻├│─]+/, '').trimEnd()).filter((l) => l !== '').join('\n');
  return text.length > DETAIL_CHARS ? `${text.slice(0, DETAIL_CHARS)}…` : text;
}

export interface DebugTree {
  rootKind: string;
  /** Kinds of the root's direct children. */
  childKinds: string[];
  hasError: boolean;
  /** At most TREE_LINES lines, then how many were left out. */
  text: string;
}

const kindOf = (line: string): string => line.trimStart().split(' ', 1)[0];

/** The tree `--debug-query=pattern` prints on stderr, or null when it printed none. */
export function parseDebugTree(stderr: string, pattern: string): DebugTree | null {
  const lines = stderr.replace(ANSI, '').split('\n');
  const start = lines.indexOf('Debug Pattern:');
  if (start === -1) return null;
  let end = lines.findIndex((l, i) => i > start && l.startsWith('Warning: Pattern contains'));
  if (end === -1) end = lines.length;
  while (end > start + 1 && lines[end - 1].trim() === '') end--;
  const tree = lines.slice(start + 1, end);
  if (tree.length === 0) return null;
  // A string or comment over several lines is printed as it is written: its
  // later lines are lines of the pattern (up to where the string or comment
  // ends), not nodes. The root is always a node, and a line is a pattern line
  // only when the pattern line goes on after it with no more of a word: a
  // `  ERROR` node is no part of a written `  ERROR_LEVEL`.
  const written = pattern.split('\n').slice(1);
  const isNode = (l: string, i: number): boolean => i === 0 || !written.some((w) => w.startsWith(l) && !/^\w/.test(w.slice(l.length)));
  const hasError = tree.some((l, i) => (kindOf(l) === 'ERROR' || kindOf(l) === 'MISSING') && isNode(l, i));
  const shown = tree.slice(0, TREE_LINES);
  if (tree.length > TREE_LINES) shown.push(`… (${tree.length - TREE_LINES} more lines)`);
  return {
    rootKind: kindOf(tree[0]),
    childKinds: tree.filter((l) => /^ {2}\S/.test(l)).map(kindOf),
    hasError,
    text: shown.join('\n'),
  };
}

export interface PatternCheck {
  rootKind: string;
  /** Go: the pattern alone parses as a type conversion; search it as a call (goCallRule). */
  goCall: boolean;
}

/** What one `run --debug-query=pattern` says about `pattern`; throws for a pattern that does not parse. */
export function readPatternCheck(lang: string, pattern: string, r: Pick<RunResult, 'code' | 'stderr'>): PatternCheck {
  // A printed tree means it parsed: the tree may itself hold "Cannot parse" in a string.
  const tree = parseDebugTree(r.stderr, pattern);
  if (!tree) {
    if (r.code === 8 || r.stderr.includes('Cannot parse')) throw new AstGrepCheckError('invalid_pattern', causedBy(r.stderr), lang);
    throw new AstGrepCheckError('failed', causedBy(r.stderr) || `exit code ${r.code}`, lang);
  }
  if (tree.hasError) throw new AstGrepCheckError('pattern_syntax', tree.text, lang);
  return {
    rootKind: tree.rootKind,
    goCall: lang === 'go' && tree.rootKind === 'type_conversion_expression' && tree.childKinds.includes('qualified_type'),
  };
}

export async function checkPattern(lang: string, pattern: string, ctx: CheckContext): Promise<PatternCheck> {
  if (pattern.includes('\0')) throw new AstGrepCheckError('invalid_pattern', 'the pattern holds a NUL character', lang);
  const { config } = astGrepSandbox();
  // `--pattern=`: a pattern starting with "-" would else be read as a flag.
  const r = await astGrep(['run', '-c', config, '-l', lang, `--pattern=${pattern}`, '--stdin', '--debug-query=pattern'], ctx);
  return readPatternCheck(lang, pattern, r);
}

/** The rule a plain pattern is searched as; `goCall` wraps it in a function body so Go reads a call. */
export function patternRule(pattern: string, goCall = false): RuleParts {
  return { rule: { pattern: goCall ? { context: `func _() { ${pattern} }`, selector: 'call_expression' } : pattern } };
}

export interface RuleParts {
  rule: Record<string, unknown>;
  constraints?: unknown;
  utils?: unknown;
  transform?: unknown;
}

const RULE_KEYS = ['rule', 'constraints', 'utils', 'transform', 'language', 'id', 'message', 'severity'];

/** JSON that the YAML 1.1 reader takes as written: it refuses some control characters and folds U+2028 into a space. */
const yamlSafeJson = (v: unknown): string =>
  JSON.stringify(v).replace(/[\x7f-\x9f\u2028\u2029\ufeff\ufffe\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const invalidRule = (detail: string): AstGrepCheckError => new AstGrepCheckError('invalid_rule', detail);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The parts of a YAML rule that decide what matches. `id`, `message` and
 * `severity` are accepted and dropped: `severity: off` would silently match
 * nothing.
 */
export function parseRule(yaml: string, language: StructuralLanguage): RuleParts {
  if (Buffer.byteLength(yaml) > RULE_LIMITS.bytes) throw invalidRule(`the rule is over ${RULE_LIMITS.bytes / 1024} KiB`);
  let doc: unknown;
  let json: string;
  try {
    doc = parse(yaml, { maxAliasCount: RULE_LIMITS.yamlAliases, logLevel: 'error' });
    // Also refuses an anchor that contains itself, before anything walks the rule.
    json = yamlSafeJson(doc);
  } catch (e) {
    const message = (e as Error).message.split('\n')[0];
    throw invalidRule(message.includes('circular') ? 'the rule refers to itself' : message.slice(0, DETAIL_CHARS));
  }
  if (Buffer.byteLength(json) > RULE_LIMITS.jsonBytes) throw invalidRule('the rule is too large once its aliases are expanded');
  if (!isObject(doc)) throw invalidRule('the rule must be a YAML object with a "rule" key');
  const unknown = Object.keys(doc).filter((k) => !RULE_KEYS.includes(k));
  if (unknown.length > 0) {
    throw invalidRule(`unsupported key ${unknown.slice(0, 5).map((k) => JSON.stringify(k.slice(0, 40))).join(', ')} (allowed: ${RULE_KEYS.join(', ')})`);
  }
  if (!isObject(doc.rule)) throw invalidRule('"rule" must be a rule object');
  if (doc.language !== undefined && (typeof doc.language !== 'string' || resolveStructuralLanguage(doc.language)?.name !== language.name)) {
    throw invalidRule(`the rule's language is not ${language.name}, the "language" argument; leave it out of the rule`);
  }
  const { rule, constraints, utils, transform } = doc;
  return { rule, constraints, utils, transform };
}

/** The `--inline-rules` value: the rule once per ast-grep language of `language`. */
export function inlineRules(language: StructuralLanguage, parts: RuleParts): string {
  return language.groups.map((g) => yamlSafeJson({ id: 'ast_grep', language: g.lang, ...parts })).join('\n---\n');
}

/** ast-grep's own check of `parts` as the rule of `lang` (a scan of no input); `code` is thrown when it refuses it. */
async function scanCheck(lang: string, parts: RuleParts, ctx: CheckContext, code: 'invalid_rule' | 'invalid_pattern'): Promise<void> {
  const { config } = astGrepSandbox();
  const json = yamlSafeJson({ id: 'ast_grep', language: lang, ...parts });
  const r = await astGrep(['scan', '-c', config, '--inline-rules', json, '--stdin', '--json=stream'], ctx);
  if (r.code === 8) throw new AstGrepCheckError(code, causedBy(r.stderr), lang);
  if (r.code !== 0 && r.code !== 1) throw new AstGrepCheckError('failed', causedBy(r.stderr) || `exit code ${r.code}`, lang);
}

/**
 * Throws invalid_rule for a rule ast-grep refuses, and pattern_syntax for one
 * of its plain patterns that has a syntax error. A rule is never rewritten.
 */
export async function validateRule(language: StructuralLanguage, parts: RuleParts, ctx: CheckContext): Promise<void> {
  const patterns = positivePatterns(parts.rule).slice(0, RULE_LIMITS.checkedPatterns);
  for (const { lang } of language.groups) {
    await scanCheck(lang, parts, ctx, 'invalid_rule');
    for (const p of patterns) await checkPattern(lang, p, ctx);
  }
}

/**
 * Throws invalid_pattern when ast-grep refuses the rule a checked pattern is
 * searched as (patternRule): a pattern that is a metavariable alone parses,
 * but matches no kind of node.
 */
export async function validatePatternRule(language: StructuralLanguage, parts: RuleParts, ctx: CheckContext): Promise<void> {
  for (const { lang } of language.groups) await scanCheck(lang, parts, ctx, 'invalid_pattern');
}
