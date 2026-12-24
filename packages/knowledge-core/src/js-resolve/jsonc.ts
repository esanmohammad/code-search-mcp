/** JSON with comments and trailing commas (tsconfig, jsconfig, .babelrc).
 *  Undefined when it still doesn't parse. */

// Both patterns match strings first, so their content is never rewritten, and
// both are linear: an unterminated string or comment is consumed, not re-scanned.
const COMMENTS = /("[^"\\\n]*(?:\\.[^"\\\n]*)*"?)|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g;
const TRAILING_COMMAS = /("[^"\\\n]*(?:\\.[^"\\\n]*)*"?)|,(?=\s*[}\]])/g;

export function parseJsonc(text: string): unknown {
  const json = text
    .replace(/^\uFEFF/, '')
    .replace(COMMENTS, (_, str: string | undefined) => str ?? ' ')
    .replace(TRAILING_COMMAS, (_, str: string | undefined) => str ?? '');
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}
