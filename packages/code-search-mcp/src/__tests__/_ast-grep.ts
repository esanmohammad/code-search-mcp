/**
 * Test helper: finds the ast-grep binary (CODE_SEARCH_AST_GREP_BIN,
 * AST_GREP_BIN, the workspace's
 * node_modules/.bin, else PATH). Without it every test that needs it is skipped
 * with AST_GREP_SKIP_REASON (a failure with REQUIRE_ZOEKT=1).
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function findBinary(): string | null {
  const hoisted = fileURLToPath(new URL('../../../../node_modules/.bin', import.meta.url));
  const dirs = [hoisted, ...(process.env.PATH ?? '').split(delimiter)].filter((d) => !!d);
  for (const p of [process.env.CODE_SEARCH_AST_GREP_BIN, process.env.AST_GREP_BIN, ...dirs.map((d) => join(d, 'ast-grep'))]) if (p && existsSync(p)) return p;
  return null;
}

export const AST_GREP_BIN = findBinary();

/** Reason to skip, or false when the binary is there. */
export const AST_GREP_SKIP_REASON: string | false = AST_GREP_BIN ? false : 'ast-grep not found (AST_GREP_BIN, node_modules/.bin or PATH)';

// REQUIRE_ZOEKT=1 (CI) requires ast-grep too: a missing binary fails every file that uses it.
if (process.env.REQUIRE_ZOEKT === '1') {
  test('ast-grep is there (REQUIRE_ZOEKT=1)', () => assert.equal(AST_GREP_SKIP_REASON, false, String(AST_GREP_SKIP_REASON)));
}
