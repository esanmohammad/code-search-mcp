/** A manifest that cannot be parsed, as one of the fixed reasons; never carries file content. */

import { parse } from 'yaml';
import type { ProblemReason } from './types.js';

export class ParseError extends Error {
  constructor(readonly reason: ProblemReason, readonly line?: number) {
    super(reason);
  }
}

/**
 * YAML lockfiles. `uniqueKeys`: the default duplicate-key check is quadratic in
 * the map size. Generated files use no aliases, so few are allowed.
 */
export function parseYaml(text: string): any {
  try {
    return parse(text, { uniqueKeys: false, maxAliasCount: 100, logLevel: 'error' });
  } catch (err) {
    throw new ParseError('invalid YAML', (err as { linePos?: { line: number }[] }).linePos?.[0]?.line);
  }
}
