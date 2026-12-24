/**
 * The literal words a match must contain, used to narrow the files through the
 * text index before ast-grep parses them.
 *
 * ast-grep compares leaf tokens (comments included) by their exact text, and
 * every positive sub-rule must hold in the same file, so each word of a
 * positive pattern appears in any matching file. Leaving a word out only widens
 * the candidates, so it never loses a match. Keywords a grammar matches in any
 * case are left out for that reason.
 */

import type { StructuralLanguage } from './languages.js';

/** A trigram index needs three characters. */
const MIN_CODE_POINTS = 3;
const MAX_LITERALS = 8;

/** `$$$A`, `$$$`, `$A`, `$$A`, `$_`, `$_A`. */
const METAVARIABLE = /\$\$\$[A-Z0-9_]*|\$\$?[A-Z_][A-Z0-9_]*/g;
const WORD = /[\p{L}_][\p{L}\p{N}_]*/gu;

/**
 * Words ast-grep matches whatever their case: PHP's reserved words (`return`
 * matches `RETURN`), and HTML's `<!DOCTYPE>`.
 */
const ANY_CASE: Readonly<Record<string, ReadonlySet<string>>> = {
  php: new Set((
    '__halt_compiler abstract and array as bool break callable case catch class clone const continue declare default die do echo else elseif empty '
    + 'enddeclare endfor endforeach endif endswitch endwhile enum eval exit extends false final finally float fn for foreach from function global goto '
    + 'if implements include include_once instanceof insteadof int interface isset iterable list match mixed namespace never new null numeric object or '
    + 'parent php print private protected public readonly require require_once resource return self static string switch throw trait true try unset use '
    + 'var void while xor yield'
  ).split(' ')),
  html: new Set(['doctype']),
};

const length = (s: string): number => [...s].length;

/** Deduplicated; at most the 8 longest, in the order they first appear. */
function keep(words: readonly string[]): string[] {
  const unique = [...new Set(words)];
  if (unique.length <= MAX_LITERALS) return unique;
  const longest = new Set([...unique].sort((a, b) => length(b) - length(a)).slice(0, MAX_LITERALS));
  return unique.filter((w) => longest.has(w));
}

function words(pattern: string, language?: StructuralLanguage): string[] {
  const anyCase = language ? ANY_CASE[language.name] : undefined;
  const all: string[] = pattern.replace(METAVARIABLE, ' ').match(WORD) ?? [];
  return all.filter((w) => length(w) >= MIN_CODE_POINTS && !anyCase?.has(w.toLowerCase()));
}

export function literalsFromPattern(pattern: string, language?: StructuralLanguage): string[] {
  return keep(words(pattern, language));
}

const POSITIVE_KEYS = ['has', 'inside', 'follows', 'precedes'] as const;

/**
 * The plain-string patterns every match of `rule` must satisfy: those reached
 * from the rule root through `all`, `has`, `inside`, `follows` and `precedes`.
 * Never through `any`, `not` or `matches`; object-form patterns are left out.
 */
export function positivePatterns(rule: unknown): string[] {
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node !== 'object' || node === null || Array.isArray(node)) return;
    const r = node as Record<string, unknown>;
    if (typeof r.pattern === 'string') found.push(r.pattern);
    if (Array.isArray(r.all)) r.all.forEach(walk);
    for (const k of POSITIVE_KEYS) walk(r[k]);
  };
  walk(rule);
  return found;
}

/** `rule` is the rule object (the document's `rule` key), already checked to be free of cycles. */
export function literalsFromRule(rule: unknown, language?: StructuralLanguage): string[] {
  return keep(positivePatterns(rule).flatMap((p) => words(p, language)));
}
