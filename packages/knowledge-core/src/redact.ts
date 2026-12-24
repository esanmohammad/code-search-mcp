/**
 * Secrets in known formats are replaced in every history text before it is
 * cut, stored or printed, and in every string of an inventory record. The
 * patterns are fixed and have no nested quantifiers, so a hostile line costs
 * linear time.
 */

export interface Redaction {
  text: string;
  /** Values replaced. */
  count: number;
  /** Their kinds, each once. */
  kinds: string[];
}

/** A longer line is not scanned, and not shown. */
const MAX_LINE = 1024 * 1024;
const LONG_LINE = '[line over 1 MiB not shown]';

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;

/** Replaced by `[redacted: <kind>]` as a whole. A lookahead, not \b, where a key may end in "-". */
const TOKENS: Array<[string, RegExp]> = [
  ['aws-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['gcp-key', /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,200}\b|https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,200}/g],
  ['stripe-key', /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,200}\b/g],
];
/** Starts at the "://" and looks back for the scheme: a scheme-first pattern rescans every dotted word of a long line. */
const URL_CREDENTIALS = /:\/\/(?<=\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^/\s:@]{1,200}:[^/\s@]{1,200}@/gi;
/** The trailing class takes the rest of a value longer than 200 characters. */
const ASSIGNMENT = /\b(password|passwd|secret|token|api[_-]?key)(["']?\s{0,5}[:=]\s{0,5}["']?)([^\s"'`]{4,200})[^\s"'`]*/gi;
/** Values that are no secret; `[redacted:` is one an earlier pattern replaced. */
const NOT_SECRET = /^(?:true|false|null|-?\d+(?:\.\d+)?|\[redacted:)$/i;

export function redact(text: string): Redaction {
  let count = 0;
  const kinds = new Set<string>();
  const mark = (kind: string): string => { count++; kinds.add(kind); return `[redacted: ${kind}]`; };

  // Private keys first, on the whole block: from BEGIN to its END, else to the end of the text.
  let joined = '';
  let done = 0;
  KEY_BEGIN.lastIndex = 0;
  for (let m = KEY_BEGIN.exec(text); m; m = KEY_BEGIN.exec(text)) {
    KEY_END.lastIndex = KEY_BEGIN.lastIndex;
    const end = KEY_END.exec(text) ? KEY_END.lastIndex : text.length;
    joined += text.slice(done, m.index) + mark('private-key');
    done = end;
    KEY_BEGIN.lastIndex = end;
  }
  joined += text.slice(done);

  const lines = joined.split('\n').map((line) => {
    if (line.length > MAX_LINE) return LONG_LINE;
    let out = line;
    for (const [kind, pattern] of TOKENS) out = out.replace(pattern, () => mark(kind));
    out = out.replace(URL_CREDENTIALS, () => `://${mark('url-credentials')}@`);
    return out.replace(ASSIGNMENT, (m, name: string, between: string, value: string) =>
      (NOT_SECRET.test(value.replace(/[,;)\]}]+$/, '')) ? m : `${name}${between}${mark('assignment')}`));
  });
  return { text: lines.join('\n'), count, kinds: [...kinds] };
}

/** The line an answer with redactions ends with ('' when there are none). */
export function redactionNote(count: number, kinds: Iterable<string>): string {
  return count > 0 ? `Note: ${count} values that look like secrets were redacted (${[...new Set(kinds)].join(', ')}).` : '';
}
