/**
 * ast_grep (tools/ast-grep.ts) through its handler, on a real zoekt-webserver
 * and the real ast-grep over git repos built here, then once through the real
 * server in cluster mode. Skipped with the reason when the Zoekt binaries or
 * ast-grep are missing. A few tests put a shell script in ast-grep's place to
 * make a run slow, count the processes alive or report another version.
 */

import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { findAstGrep, handleAstGrepTool, registerAstGrepTools } from '../tools/ast-grep.js';
import { setRefStore } from '../tools/files.js';
import { RefCache } from '../ref-cache.js';
import type { ServerContext } from '../server.js';
import { AST_GREP_BIN, AST_GREP_SKIP_REASON } from './_ast-grep.js';
import { BIN, baseEnv, getJson, makeWorkspace, spawnProc, startFakeEmbedder, waitFor } from './_harness.js';
import { FakeGitHub, ORG, addRepo, fakeCreds, makeRefFixture, pushCommit } from './_ref-fixture.js';
import { ZOEKT_BIN, ZOEKT_SKIP_REASON, freePort, git, indexRepo, makeRepo, startZoekt, tmpDir, type ZoektServer } from './_zoekt.js';

const skip = ZOEKT_SKIP_REASON || AST_GREP_SKIP_REASON;

type Result = { content: Array<{ text: string }>; isError?: boolean };
const ctx: ServerContext = {
  projectName: 'ast-grep', directoryPath: null, indexReady: false, startedAt: 0,
  indexing: { status: 'idle', phase: null, message: null, percent: 0, startedAt: null, error: null, lastSuccess: null, lastDurationMs: 0, failures: [], updates: [], lastChecked: { at: null, noChangeRunsSinceLastUpdate: 0 } },
};
const call = async (args: Record<string, unknown>, signal?: AbortSignal): Promise<Result> => {
  const r = await handleAstGrepTool('ast_grep', args, ctx, signal);
  assert.ok(r, 'ast_grep not served');
  return r as Result;
};
const ok = async (args: Record<string, unknown>): Promise<string> => {
  const r = await call(args);
  assert.notEqual(r.isError, true, r.content[0].text);
  return r.content[0].text;
};
const fails = async (args: Record<string, unknown>, re: RegExp): Promise<string> => {
  const r = await call(args);
  assert.equal(r.isError, true, r.content[0].text);
  assert.match(r.content[0].text, re);
  return r.content[0].text;
};
/** "repo/path" of every `###` heading, sorted. */
const filesIn = (out: string): string[] => [...out.matchAll(/^### (\S+) \(\d+ match(?:es)?\)$/gm)].map((m) => m[1]).sort();
const tok4 = (s: string): number => Math.ceil(s.length / 4);

const ENV_KEYS = [
  'CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_SOURCES_DIR', 'CODE_SEARCH_ZOEKT_ADDR', 'CODE_SEARCH_ZOEKT_INDEX_DIR', 'CODE_SEARCH_REF_ZOEKT_ADDR',
  'CODE_SEARCH_AST_GREP_BIN', 'CODE_SEARCH_AST_GREP_MAX_FILES', 'CODE_SEARCH_AST_GREP_TIMEOUT_MS', 'CODE_SEARCH_AST_GREP_CONCURRENCY',
];
const saved: Record<string, string | undefined> = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const restoreEnv = (): void => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
};

/** A shell script standing in for ast-grep. */
function script(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}
const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const LOOKUP_GO = `package catalog

import (
	"errors"
	"fmt"
	"testing"
)

// errors.New("in a comment") is not a call.
func Find(isbn string) error {
	if isbn == "" {
		return errors.New("isbn not in catalogue")
	}
	return errors.New(
		"shelf mark is empty for " + isbn)
}

func Wrap(err error) error { return fmt.Errorf("lookup: %w", err) }

func TestFind(t *testing.T) { t.Errorf("want %d", 1) }
`;
const QUEUE_GO = `package holds

import "errors"

func Push(reason string) error { return errors.New(reason) }

func Same(a int) bool { return a == a }
`;

/** One file per extension of the language table. */
const PER_EXTENSION: Record<string, string> = {
  'a.go': 'package a\n\nfunc f() { alphaCall(beta) }\n',
  'a.ts': 'alphaCall(beta);\n',
  'a.mts': 'alphaCall(beta);\n',
  'a.cts': 'alphaCall(beta);\n',
  'a.tsx': 'export const x = <div>{alphaCall(beta)}</div>;\n',
  'a.js': 'alphaCall(beta);\n',
  'a.mjs': 'alphaCall(beta);\n',
  'a.cjs': 'alphaCall(beta);\n',
  'a.jsx': 'export const x = <div>{alphaCall(beta)}</div>;\n',
  'a.php': '<?php\nalphaCall($beta);\n',
  // The text index names this one Hack, and tsconfig.json below "JSON with Comments".
  'b.php': '<?hh\nalphaCall($beta);\n',
  'a.py': 'alphaCall(beta)\n',
  'a.pyi': 'alphaCall(beta)\n',
  'A.java': 'class A { void f() { alphaCall(beta); } }\n',
  'a.kt': 'fun f() { alphaCall(beta) }\n',
  'a.kts': 'alphaCall(beta)\n',
  'a.cs': 'class A { void F() { alphaCall(beta); } }\n',
  'a.rs': 'fn f() { alphaCall(beta); }\n',
  'a.rb': 'alphaCall(beta)\n',
  'a.scala': 'object A { alphaCall(beta) }\n',
  'a.swift': 'func f() { alphaCall(beta) }\n',
  'c/a.c': '#include <stdio.h>\n\nvoid f(void) { alphaCall(beta); }\n',
  'c/b.h': '#include <stdio.h>\n\nstatic void g(void) { alphaCall(beta); }\n',
  // The text index calls this one C++, and cpp/f.hh below Hack.
  'c/c.h': '#include <string>\n\nvoid h(void) { alphaCall(beta); }\n',
  'cpp/a.cc': 'namespace a { void f() { alphaCall(beta); } }\n',
  'cpp/b.cpp': 'namespace a { void f() { alphaCall(beta); } }\n',
  'cpp/c.cxx': 'namespace a { void f() { alphaCall(beta); } }\n',
  'cpp/d.hpp': 'namespace a { inline void f() { alphaCall(beta); } }\n',
  'cpp/e.hh': 'namespace a { inline void f() { alphaCall(beta); } }\n',
  'cpp/f.hh': 'class Shelf { void f() { alphaCall(beta); } };\n',
  'a.sh': '#!/bin/sh\nalphaCall beta\n',
  'a.bash': '#!/bin/bash\nalphaCall beta\n',
  'a.lua': 'alphaCall(beta)\n',
  'a.ex': 'alphaCall(beta)\n',
  'a.exs': 'alphaCall(beta)\n',
  'a.hs': 'main = alphaCall beta\n',
  'a.dart': 'void f() { alphaCall(beta); }\n',
  'a.nix': '{ x = alphaCall beta; }\n',
  'a.sol': 'pragma solidity ^0.8.0;\ncontract A { function f() public { alphaCall(beta); } }\n',
  'a.html': '<section class="alphaCall">beta</section>\n',
  'a.htm': '<section class="alphaCall">beta</section>\n',
  'a.css': '.alphaCall { color: red; }\n',
  'a.json': '{"alphaCall": "beta"}\n',
  'tsconfig.json': '{\n  // alphaCall in a comment\n  "alphaCall": "beta"\n}\n',
  'a.yaml': 'alphaCall: beta\n',
  'a.yml': 'alphaCall: beta\n',
  'a.hcl': 'alphaCall = "beta"\n',
  'a.tf': 'resource "shelf" "main" {\n  alphaCall = "beta"\n}\n',
};
const withExtensions = (...exts: string[]): string[] => Object.keys(PER_EXTENSION).filter((f) => exts.some((e) => f.endsWith(e))).map((f) => `acme-lang/${f}`).sort();
const CALL = { pattern: 'alphaCall($A)' };
/** language -> the search, and the extensions whose file must match. */
const TABLE: Array<[string, { pattern?: string; rule?: string }, string[]]> = [
  ['go', CALL, ['.go']],
  ['typescript', CALL, ['.ts', '.mts', '.cts', '.tsx']],
  ['tsx', CALL, ['.tsx']],
  ['javascript', CALL, ['.js', '.mjs', '.cjs', '.jsx']],
  ['php', CALL, ['.php']],
  ['python', CALL, ['.py', '.pyi']],
  ['java', CALL, ['.java']],
  ['kotlin', CALL, ['.kt', '.kts']],
  ['csharp', CALL, ['.cs']],
  ['rust', CALL, ['.rs']],
  ['ruby', CALL, ['.rb']],
  ['scala', CALL, ['.scala']],
  ['swift', CALL, ['.swift']],
  ['c', { pattern: 'alphaCall($A);' }, ['.c', '.h']],
  ['cpp', CALL, ['.cc', '.cpp', '.cxx', '.hpp', '.hh']],
  ['bash', { pattern: 'alphaCall $A' }, ['.sh', '.bash']],
  ['lua', CALL, ['.lua']],
  ['elixir', CALL, ['.ex', '.exs']],
  ['haskell', { pattern: 'alphaCall $A' }, ['.hs']],
  // Alone, these two parse as a declaration, or not at all: they need surroundings.
  ['dart', { rule: 'rule: {pattern: {context: "void f() { alphaCall($A); }", selector: expression_statement}}' }, ['.dart']],
  ['nix', { pattern: 'alphaCall $A' }, ['.nix']],
  ['solidity', { rule: 'rule: {pattern: {context: "contract A { function f() public { alphaCall($A); } }", selector: call_expression}}' }, ['.sol']],
  ['html', { pattern: '<section class="alphaCall">$A</section>' }, ['.html', '.htm']],
  ['css', { pattern: '.alphaCall { $$$ }' }, ['.css']],
  ['json', { pattern: '"alphaCall"' }, ['.json']],
  ['yaml', { pattern: 'alphaCall: $A' }, ['.yaml', '.yml']],
  ['hcl', { pattern: 'alphaCall = $A' }, ['.hcl', '.tf']],
];

describe('ast_grep', { skip }, () => {
  let root: string;
  let outside: string;
  let tools: string;
  let indexDir: string;
  let server: ZoektServer;

  before(async () => {
    root = tmpDir('ag-repos-');
    outside = tmpDir('ag-outside-');
    tools = tmpDir('ag-tools-');
    indexDir = tmpDir('ag-index-');
    const repo = (folder: string, files: Record<string, string>, links: Record<string, string> = {}): void => {
      const dir = makeRepo(root, folder, files, { origin: `https://github.com/acme/${folder}.git` });
      for (const [path, target] of Object.entries(links)) symlinkSync(target, join(dir, path));
      if (Object.keys(links).length > 0) {
        git(dir, 'add', '-A');
        git(dir, 'commit', '-q', '-m', 'links');
      }
      indexRepo(indexDir, dir);
    };

    // The link's content is its target, so it holds the words searched for.
    repo('acme-alpha', {
      'catalog/lookup.go': LOOKUP_GO,
      'holds/queue.go': QUEUE_GO,
      'sgconfig.yml': 'ruleDirs: [rules]\n',
      'rules/inject.yml': 'id: injected-rule\nlanguage: go\nrule: {kind: identifier}\n',
    }, { 'catalog/alias.go': '../errors/New.go' });
    repo('acme-beta', {
      'web/a.ts': 'const [a, setA] = useState(first);\n',
      'web/b.mts': 'const [b, setB] = useState(second);\n',
      'web/c.tsx': 'export function C() { const [c] = useState(third); return <p>{c}</p>; }\n',
    });
    repo('acme-gamma', { 'src/loan.php': '<?php\n$this->repo->find($id);\n' });
    repo('acme-delta', { 'loans.py': 'borrow(book)\nrenew(loan)\nrenew(card)\n' });
    repo('acme-epsilon', {
      'gone.go': 'package e\nfunc a() { weed(1) }\n',
      'keep.go': 'package e\nfunc b() { weed(2) }\n',
      'sub/inner.go': 'package sub\nfunc c() { weed(3) }\n',
    }, { 'link.go': './weed.go' });
    repo('acme-zeta', {
      'web/big.js': `${'x=1;'.repeat(5_000)}alphaCall(one);\n`,
      'web/huge.js': `alphaCall(two);\n${'// filler line\n'.repeat(75_000)}`,
      'web/normal.js': 'alphaCall(three);\n',
    });
    // Twenty files of three two-line matches: the typical answer of the budget rows.
    repo('acme-budget', Object.fromEntries(Array.from({ length: 20 }, (_, i) => [
      `stock/shelf_${String(i).padStart(2, '0')}.go`,
      `package stock\n\nimport "errors"\n\n${[1, 2, 3].map((k) => `func check${i}x${k}() error {\n\treturn errors.New(\n\t\t"the copy on shelf ${i}, row ${k}, is not where the catalogue says it is")\n}\n`).join('\n')}`,
    ])));
    repo('acme-wide', Object.fromEntries(Array.from({ length: 30 }, (_, i) => [
      `w/f${i}.py`, `${`archive("${'volume '.repeat(30)}", ${i})\n`.repeat(2)}`,
    ])));
    repo('acme-lang', PER_EXTENSION);
    repo('acme-swap', { 'shelf.go': 'package s\nfunc a() { swapMe(1) }\n' });
    writeFileSync(join(outside, 'secret.go'), 'package s\nfunc b() { swapMe("SECRET_OUTSIDE") }\n');
    repo('acme-empty', { 'loans.py': 'renew(slip)\n' });
    repo('acme-odd', { 'odd\u202e\nname.py': 'shelve(book)\n' });

    server = await startZoekt(indexDir, 12);

    // Changes after indexing (acme-epsilon).
    const eps = join(root, 'acme-epsilon');
    rmSync(join(eps, 'gone.go'));
    mkdirSync(join(outside, 'sub'), { recursive: true });
    writeFileSync(join(outside, 'sub', 'inner.go'), 'package sub\nfunc c() { weed("OUTSIDE_THE_CHECKOUT") }\n');
    renameSync(join(eps, 'sub'), join(outside, 'was-sub'));
    symlinkSync(join(outside, 'sub'), join(eps, 'sub'));
    writeFileSync(join(eps, 'keep.go'), 'package e\nfunc b() { weed(2) }\n// later\n');
    git(eps, 'add', 'keep.go');
    git(eps, 'commit', '-q', '-m', 'later');

    // A clone with commits whose files are gone (acme-empty).
    const empty = join(root, 'acme-empty');
    for (const name of readdirSync(empty)) if (name !== '.git') rmSync(join(empty, name), { recursive: true, force: true });

    process.env.CODE_SEARCH_FILE_TOOLS = '1';
    process.env.CODE_SEARCH_SOURCES_DIR = root;
    process.env.CODE_SEARCH_ZOEKT_ADDR = server.addr;
    process.env.CODE_SEARCH_ZOEKT_INDEX_DIR = indexDir;
    process.env.CODE_SEARCH_AST_GREP_BIN = AST_GREP_BIN!;
  });

  after(async () => {
    await server?.stop();
    restoreEnv();
    for (const dir of [root, outside, tools, indexDir]) if (dir) rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    process.env.CODE_SEARCH_AST_GREP_BIN = AST_GREP_BIN!;
    delete process.env.CODE_SEARCH_AST_GREP_MAX_FILES;
    delete process.env.CODE_SEARCH_AST_GREP_TIMEOUT_MS;
  });

  describe('listing and arguments', () => {
    it('is listed only with the file tools, a grep index and the binary', async () => {
      assert.deepEqual(registerAstGrepTools().map((t) => t.name), ['ast_grep']);
      assert.equal(findAstGrep('/nonexistent/ast-grep'), null);
      assert.equal(findAstGrep(tools), null, 'a directory is no binary');
      for (const key of ['CODE_SEARCH_FILE_TOOLS', 'CODE_SEARCH_ZOEKT_INDEX_DIR', 'CODE_SEARCH_AST_GREP_BIN']) {
        const value = process.env[key]!;
        process.env[key] = key === 'CODE_SEARCH_AST_GREP_BIN' ? '/nonexistent/ast-grep' : '';
        assert.deepEqual(registerAstGrepTools(), [], key);
        process.env[key] = value;
      }
      process.env.CODE_SEARCH_AST_GREP_BIN = '/nonexistent/ast-grep';
      await fails({ pattern: 'alphaCall($A)', language: 'go' }, /^ast_grep: not available on this server: no ast-grep binary is installed\. Use grep_code for text search\.$/);
    });

    it('refuses bad arguments', async () => {
      await fails({ language: 'go' }, /pass pattern or rule, exactly one/);
      await fails({ pattern: 'abc', rule: 'rule: {pattern: abc}', language: 'go' }, /exactly one/);
      await fails({ pattern: 'abc' }, /Missing required argument "language"/);
      await fails({ pattern: 'abc', language: 'vue' }, /^ast_grep: unknown language "vue"\. Use one of: go, /);
      await fails({ pattern: 'a'.repeat(2_001), language: 'go' }, /over 2,000 characters/);
      await fails({ pattern: 'abc', language: 'go', ref: 'main' }, /"ref" needs "repos"/);
      await fails({ pattern: 'abc', language: 'go', repos: ',' }, /must name at least one repo/);
      await fails({ pattern: 'abc', language: 'go', repos: 'acme-nothing' }, /Unknown repo "acme-nothing"/);
      await fails({ pattern: 'abc', language: 'go', maxResults: 501 }, /at most 500/);
      await fails({ rule: 'rule: {pattern: abc}\nfix: x', language: 'go' }, /the rule is not valid[\s\S]*unsupported key "fix"/);
      await fails({ rule: 'rule: {kindd: call}', language: 'go' }, /^ast_grep: the rule is not valid/);
      await fails({ pattern: 'abc', language: 'go', paths: '[' }, /^ast_grep: Invalid path glob/);
    });
  });

  it('I-1: a Go selector call is searched as a call, with captures, links and the header', async () => {
    const out = await ok({ pattern: 'errors.New($$$A)', language: 'go', repos: ['acme-alpha'] });
    const lines = out.split('\n');
    assert.equal(lines[0], 'Found 3 matches in 2 files across 1 repo for ast-grep pattern "errors.New($$$A)" (go) (showing 3 matches in 2 files)');
    assert.equal(lines[1], 'truncated: no');
    assert.equal(lines[2], 'coverage: 3 candidate files from the text index (literals "errors", "New"), 2 scanned');
    assert.equal(lines[3], 'missing: 1 candidate file not scanned (1 symlink or outside the checkout)');
    assert.match(lines[4], /^Commit: [0-9a-f]{40} · \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.match(out, /\nNote: in Go, "errors\.New\(\$\$\$A\)" alone parses as a type conversion; it was searched as a call/);
    assert.match(out, /\nhttps:\/\/github\.com\/acme\/acme-alpha\/blob\/[0-9a-f]{40}\/catalog\/lookup\.go#L12\n12:\n```go\nerrors\.New\("isbn not in catalogue"\)\n```\n`\$\$\$A` = `"isbn not in catalogue"`\n14–15:\n/);
    assert.match(out, /`\$\$\$A` = `"shelf mark is empty for " \+ isbn`/);
    assert.match(out, /### acme-alpha\/holds\/queue\.go \(1 match\)[\s\S]*`\$\$\$A` = `reason`/);

    const all = await ok({ pattern: 'errors.New($$$A)', language: 'go' });
    assert.match(all, /^Found 63 matches in 22 files across 2 repos /);
    assert.match(all.split('\n')[2], /^repos: acme-budget 60 @ [0-9a-f]{12}, acme-alpha 3 @ [0-9a-f]{12}$/);
  });

  it('I-2: $X.Errorf($$$A) is rewritten and matches both receivers', async () => {
    const out = await ok({ pattern: '$X.Errorf($$$A)', language: 'go', repos: 'acme-alpha' });
    assert.match(out, /^Found 2 matches in 1 file /);
    assert.match(out, /parses as a type conversion/);
    assert.match(out, /fmt\.Errorf\("lookup: %w", err\)/);
    assert.match(out, /t\.Errorf\("want %d", 1\)/);
    assert.match(out, /`\$X` = `fmt`/);
  });

  it('I-3: typescript matches .ts, .mts and .tsx files', async () => {
    const out = await ok({ pattern: 'useState($A)', language: 'typescript' });
    assert.deepEqual(filesIn(out), ['acme-beta/web/a.ts', 'acme-beta/web/b.mts', 'acme-beta/web/c.tsx']);
  });

  it('I-4: a pattern with a syntax error is refused with the tree', async () => {
    const out = await fails({ pattern: 'foo(', language: 'typescript' }, /^ast_grep: the pattern has a syntax error in typescript\./);
    assert.match(out, /\n```\n[\s\S]*ERROR[\s\S]*\n```$/);
  });

  it('I-5: a pattern of several nodes is invalid', async () => {
    await fails({ pattern: 'a := 1; b := 2', language: 'go' }, /^ast_grep: the pattern is not a valid go pattern\.[\s\S]*Multiple AST nodes/);
  });

  it('I-6: a pattern with no literal needs repos', async () => {
    await fails({ pattern: '$A == $A', language: 'go' }, /^ast_grep: the pattern has no literal text of 3 or more characters to narrow a search of all repos\. Name up to 20 repos with repos\.$/);
    const out = await ok({ pattern: '$A == $A', language: 'go', repos: 'acme-alpha' });
    assert.match(out, /^Found 1 match in 1 file /);
    assert.match(out, /\ncoverage: no literal: every go file in the named repos \(3\), 2 scanned\n/);
  });

  it('I-7: a rule with "any" has no literal', async () => {
    const rule = 'rule:\n  any:\n    - pattern: borrow($A)\n    - pattern: renew($A)\n';
    await fails({ rule, language: 'python' }, /^ast_grep: the rule has no literal text/);
    const out = await ok({ rule, language: 'python', repos: 'acme-delta' });
    assert.match(out, /^Found 3 matches in 1 file across 1 repo for ast-grep rule \(python\)/);
    assert.match(out, /\ncoverage: no literal: every python file in the named repos \(1\), 1 scanned\n/);
  });

  it('I-8: the candidate cap is said, and totals are lower bounds', async () => {
    process.env.CODE_SEARCH_AST_GREP_MAX_FILES = '2';
    const out = await ok({ pattern: 'useState($A)', language: 'typescript' });
    assert.match(out, /^Found 2\+ matches in 2 files /);
    assert.match(out, /\ntruncated: yes, candidate cap: 2 of 3 candidate files scanned \(index order\); narrow with repos or paths\n/);
  });

  describe('I-9: the time limit', () => {
    it('a limit already spent still answers, with nothing scanned', async () => {
      process.env.CODE_SEARCH_AST_GREP_TIMEOUT_MS = '1';
      const out = await ok({ pattern: 'useState($A)', language: 'typescript' });
      assert.match(out, /^Found 0\+ matches /);
      assert.match(out, /\ntruncated: yes, timed out after 0\.001 s: 0 of 3 candidate files scanned\n/);
    });

    /** ast-grep, except that a scan of files writes its pid and hangs. */
    const slow = (name: string): { bin: string; pidFile: string } => {
      const pidFile = join(tools, `${name}.pid`);
      return { pidFile, bin: script(join(tools, name), `for a in "$@"; do if [ "$a" = "--" ]; then echo $$ > '${pidFile}'; exec sleep 30; fi; done\nexec '${AST_GREP_BIN}' "$@"`) };
    };

    it('a scan still running at the limit is killed and the answer is partial', async () => {
      const { bin, pidFile } = slow('slow-timeout');
      process.env.CODE_SEARCH_AST_GREP_BIN = bin;
      process.env.CODE_SEARCH_AST_GREP_TIMEOUT_MS = '3000';
      const started = Date.now();
      const out = await ok({ pattern: 'useState($A)', language: 'typescript' });
      assert.ok(Date.now() - started < 10_000);
      assert.match(out, /\ntruncated: yes, timed out after 3 s: 0 of 3 candidate files scanned\n/);
      await waitFor(() => !alive(Number(readFileSync(pidFile, 'utf8'))), 5_000, 'the scan to be gone');
    });

    it('a cancelled call kills the scan', async () => {
      const { bin, pidFile } = slow('slow-cancel');
      process.env.CODE_SEARCH_AST_GREP_BIN = bin;
      const abort = new AbortController();
      const running = call({ pattern: 'useState($A)', language: 'typescript' }, abort.signal);
      await waitFor(() => readFileSync(pidFile, 'utf8').trim() !== '', 10_000, 'the scan to start');
      abort.abort();
      const r = await running;
      assert.equal(r.isError, true);
      assert.equal(r.content[0].text, 'ast_grep: cancelled by the client.');
      await waitFor(() => !alive(Number(readFileSync(pidFile, 'utf8'))), 5_000, 'the scan to be gone');
    });
  });

  it('I-11: removed files, symlinks and paths leading out are not scanned, and the stale index is noted', async () => {
    const out = await ok({ pattern: 'weed($A)', language: 'go', repos: 'acme-epsilon' });
    assert.match(out, /^Found 1 match in 1 file /);
    assert.match(out, /\ncoverage: 4 candidate files from the text index \(literals "weed"\), 1 scanned\n/);
    assert.match(out, /\nmissing: 3 candidate files not scanned \(1 removed since indexing, 2 symlink or outside the checkout\)\n/);
    assert.match(out, /\nNote: acme-epsilon: candidates come from the index at [0-9a-f]{12}, files were read at [0-9a-f]{12}; changes in between may be missed\.\n/);
    assert.doesNotMatch(out, /OUTSIDE_THE_CHECKOUT/);
  });

  it('a candidate that cannot be read is counted, not fatal', { skip: process.getuid?.() === 0 && 'root reads every file' }, async () => {
    const file = join(root, 'acme-delta', 'loans.py');
    chmodSync(file, 0o000);
    try {
      const out = await ok({ pattern: 'renew($A)', language: 'python', repos: 'acme-delta' });
      assert.match(out, /^Found 0 matches /);
      assert.match(out, /\nmissing: 1 candidate file not scanned \(1 ast-grep error: a candidate file cannot be read\)\n/);
    } finally {
      chmodSync(file, 0o644);
    }
  });

  it('a pattern that is a metavariable alone is refused before any file is read', async () => {
    await fails({ pattern: '$A', language: 'go', repos: 'acme-alpha' }, /^ast_grep: the pattern is not a valid go pattern\. Write one complete expression, statement or declaration\.\n```\n[\s\S]*kind/);
  });

  it('a candidate swapped for a symlink during the scan: its matches are dropped', async () => {
    const file = join(realpathSync(root), 'acme-swap', 'shelf.go');
    // Swaps the file for a link to a file outside, then runs the real ast-grep.
    process.env.CODE_SEARCH_AST_GREP_BIN = script(join(tools, 'swapping'), [
      `for a in "$@"; do if [ "$a" = "--" ]; then [ -L '${file}' ] || { rm '${file}'; ln -s '${join(outside, 'secret.go')}' '${file}'; }; fi; done`,
      `exec '${AST_GREP_BIN}' "$@"`,
    ].join('\n'));
    const out = await ok({ pattern: 'swapMe($A)', language: 'go', repos: 'acme-swap' });
    assert.match(out, /^Found 0 matches /);
    assert.match(out, /\ncoverage: 1 candidate files from the text index \(literals "swapMe"\), 0 scanned\n/);
    assert.match(out, /\nmissing: 1 candidate file not scanned \(1 symlink or outside the checkout\)\n/);
    assert.doesNotMatch(out, /SECRET_OUTSIDE/);
  });

  it('edge case 17: a named clone with no files checked out gets a note; alone, an error', async () => {
    const out = await ok({ pattern: 'renew($A)', language: 'python', repos: ['acme-empty', 'acme-delta'] });
    assert.match(out, /^Found 2 matches in 1 file across 1 repo /);
    assert.match(out, /\nNote: The clone of acme-empty has no files checked out although the repository has commits; it can be searched once a sync restores it\.\n/);
    await fails({ pattern: 'renew($A)', language: 'python', repos: 'acme-empty' }, /^ast_grep: The clone of acme-empty has no files checked out/);
  });

  it('edge case 25: a path with a newline or a bidi control is printed on one line without it', async () => {
    const out = await ok({ pattern: 'shelve($A)', language: 'python', repos: 'acme-odd' });
    assert.match(out, /^Found 1 match in 1 file /);
    const heading = out.split('\n').find((l) => l.startsWith('### '));
    assert.equal(heading, '### acme-odd/odd name.py (1 match)');
    assert.doesNotMatch(out, /\u202e/);
  });

  it('unknown repos beside known ones go on a missing line', async () => {
    const out = await ok({ pattern: 'renew($A)', language: 'python', repos: ['acme-delta', 'acme-nothing'] });
    assert.match(out, /\nmissing: acme-nothing \(unknown repo/);
  });

  it('a search with no match says what the pattern parsed as', async () => {
    const out = await ok({ pattern: 'neverCalled($A)', language: 'python' });
    assert.match(out, /^Found 0 matches in 0 files across 0 repos /);
    assert.match(out, /\ncoverage: no file in the text index contains the literals "neverCalled"; nothing to scan\n/);
    assert.match(out, /The pattern parsed as call; ast-grep matches syntax exactly/);
  });

  it('I-12: every language of the table matches its files, by name', async () => {
    const wrong: string[] = [];
    for (const [language, input, exts] of TABLE) {
      const r = await call({ ...input, language, repos: 'acme-lang' });
      const got = r.isError ? r.content[0].text : filesIn(r.content[0].text).join(' ');
      const want = withExtensions(...exts).join(' ');
      if (got !== want) wrong.push(`${language}: want ${want}\n  got ${got}`);
    }
    assert.deepEqual(wrong, []);
  });

  it('I-13: a repo\'s own sgconfig and rules are not used', async () => {
    const out = await ok({ pattern: 'errors.New($$$A)', language: 'go', repos: 'acme-alpha' });
    assert.match(out, /^Found 3 matches /);
    assert.doesNotMatch(out, /injected/);
  });

  describe('I-15: large files and many calls', () => {
    it('a minified or very large candidate is skipped, the others are matched', async () => {
      const started = Date.now();
      const out = await ok({ pattern: 'alphaCall($A)', language: 'javascript', repos: 'acme-zeta' });
      assert.ok(Date.now() - started < 2_000);
      assert.deepEqual(filesIn(out), ['acme-zeta/web/normal.js']);
      assert.match(out, /\nmissing: 2 candidate files not scanned \(2 minified or too large\)\n/);
    });

    it('20 calls with a bad pattern: never more than 2 ast-grep processes, the rest busy', async () => {
      const dir = join(tools, 'running');
      mkdirSync(dir);
      const peaks = join(tools, 'peaks');
      process.env.CODE_SEARCH_AST_GREP_BIN = script(join(tools, 'counting'), [
        `mkdir '${dir}'/$$`,
        `ls '${dir}' | wc -l >> '${peaks}'`,
        'sleep 0.05',
        `'${AST_GREP_BIN}' "$@"`,
        'code=$?',
        `rmdir '${dir}'/$$`,
        'exit $code',
      ].join('\n'));
      const results = await Promise.all(Array.from({ length: 20 }, () => call({ pattern: 'foo(', language: 'typescript' })));
      const texts = results.map((r) => r.content[0].text);
      assert.ok(results.every((r) => r.isError));
      assert.equal(texts.filter((t) => t === 'ast_grep: busy: 2 structural searches are running and 8 waiting. Retry shortly.').length, 10);
      assert.equal(texts.filter((t) => t.startsWith('ast_grep: the pattern has a syntax error')).length, 10);
      const peak = Math.max(...readFileSync(peaks, 'utf8').trim().split('\n').map(Number));
      assert.ok(peak >= 1 && peak <= 2, `peak ${peak}`);
    });
  });

  it('another version of ast-grep still runs, with a note', async () => {
    process.env.CODE_SEARCH_AST_GREP_BIN = script(join(tools, 'old'), `[ "$1" = --version ] && { echo 'ast-grep 0.50.0'; exit 0; }\nexec '${AST_GREP_BIN}' "$@"`);
    const out = await ok({ pattern: 'renew($A)', language: 'python' });
    assert.match(out, /^Found 2 matches /);
    assert.match(out, /\nNote: ast-grep 0\.50\.0 is not the tested 0\.51\.x\./);
  });

  it('budgets: detailed within maxTokens, concise within 3,000 tokens and at most 40% of detailed', async () => {
    const typical = { pattern: 'errors.New($$$A)', language: 'go', repos: 'acme-budget' };
    const detailed = await ok(typical);
    const concise = await ok({ ...typical, response_format: 'concise' });
    assert.match(detailed, /^Found 60 matches in 20 files across 1 repo .*\(showing 50 matches in 17 files\)\ntruncated: yes, 10 more matches not shown \(maxResults 50; raise it, up to 500, or narrow the search with repos or paths\)\n/);
    assert.ok(tok4(detailed) <= 10_000, `detailed ${tok4(detailed)}`);
    assert.ok(tok4(concise) <= 3_000, `concise ${tok4(concise)}`);
    assert.ok(tok4(concise) <= 0.4 * tok4(detailed), `concise ${tok4(concise)}, detailed ${tok4(detailed)}`);
    assert.doesNotMatch(concise, /```|https:/);
    assert.match(concise, /\nacme-budget\/stock\/shelf_00\.go:\d+-\d+ `errors\.New\(`\n/);

    // The worst case: 50 lines over the 160-character cut.
    const wide = { pattern: 'archive($$$A)', language: 'python', repos: 'acme-wide' };
    assert.ok(tok4(await ok({ ...wide, response_format: 'concise' })) <= 3_000);
    assert.ok(tok4(await ok(wide)) <= 10_000);
    const cut = await ok({ ...wide, maxTokens: 1_000 });
    assert.ok(tok4(cut) <= 1_000);
    assert.match(cut, /truncated: yes, answer cut at 1,000 tokens/);
  });

  it('a real server in cluster mode lists and serves it through the shared pool', async () => {
    const work = tmpDir('ag-server-');
    const [port, embedderPort] = [await freePort(), await freePort()];
    const embedder = await startFakeEmbedder(embedderPort);
    const env = baseEnv({
      home: join(work, 'home'), dataDir: join(work, 'data'), embedderUrl: embedder.url,
      extra: {
        CODE_SEARCH_WORKERS: '2',
        CODE_SEARCH_FILE_TOOLS: '1',
        CODE_SEARCH_SOURCES_DIR: root,
        CODE_SEARCH_ZOEKT_ADDR: server.addr,
        CODE_SEARCH_ZOEKT_INDEX_DIR: indexDir,
        CODE_SEARCH_AST_GREP_BIN: AST_GREP_BIN!,
      },
    });
    const proc = spawnProc(BIN.mcp, ['--local', makeWorkspace(work), '--serve', '--port', String(port)], env);
    const client = new Client({ name: 'ast-grep-test', version: '1.0.0' });
    try {
      await waitFor(async () => (await getJson(`http://127.0.0.1:${port}/ready`)).status === 200, 60_000, `ready\n${proc.stderr()}`);
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      assert.ok((await client.listTools()).tools.some((t) => t.name === 'ast_grep'));
      const answers = await Promise.all(Array.from({ length: 6 }, () => client.callTool({ name: 'ast_grep', arguments: { pattern: 'renew($A)', language: 'python' } })));
      for (const a of answers) assert.match((a.content as Array<{ text: string }>)[0].text, /^Found 2 matches /, proc.stderr());
    } finally {
      await client.close();
      proc.kill();
      await proc.exited;
      await embedder.close();
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('ast_grep with ref (I-10)', { skip }, () => {
  let tmp: string;
  let mainIdx: string;
  let mainZoekt: ZoektServer;
  let refZoekt: ZoektServer;
  let cache: RefCache;

  before(async () => {
    const fx = makeRefFixture(tmpDir('ag-ref-'), []);
    tmp = fx.tmp;
    addRepo(fx, 'alpha', { 'loan.go': 'package main\n\nfunc a() { renewLoan(1) }\n' });
    pushCommit(fx, 'alpha', 'feature/a/b', 'extra.go', 'package main\n\nfunc b() { renewLoan(2) }\n');
    addRepo(fx, 'beta', { 'loan.go': 'package main\n\nfunc c() { renewLoan(3) }\n' });
    // A branch only alpha has.
    git(fx.repos.get('alpha')!.work, 'branch', 'loans-only', 'main');
    pushCommit(fx, 'alpha', 'loans-only', 'renew.go', 'package main\n\nfunc d() { renewLoan(4) }\n');
    mainIdx = tmpDir('ag-ref-main-');
    indexRepo(mainIdx, join(fx.root, 'alpha'));
    indexRepo(mainIdx, join(fx.root, 'beta'));
    mainZoekt = await startZoekt(mainIdx, 2);
    const cacheDir = join(fx.tmp, 'cache');
    mkdirSync(join(cacheDir, 'zoekt'), { recursive: true });
    refZoekt = await startZoekt(join(cacheDir, 'zoekt'), 0);
    cache = new RefCache({
      dir: cacheDir, creds: fakeCreds('none'), client: new FakeGitHub(fx), zoektAddr: refZoekt.addr, fileLimit: 2097152,
      serverUrl: fx.serverUrl, zoektOn: true, zoektBin: ZOEKT_BIN.gitIndex!, statfs: async () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }), log: () => {},
    });
    await cache.start();
    setRefStore(cache);
    process.env.CODE_SEARCH_FILE_TOOLS = '1';
    process.env.CODE_SEARCH_SOURCES_DIR = fx.root;
    process.env.CODE_SEARCH_ZOEKT_ADDR = mainZoekt.addr;
    process.env.CODE_SEARCH_ZOEKT_INDEX_DIR = mainIdx;
    process.env.CODE_SEARCH_REF_ZOEKT_ADDR = refZoekt.addr;
    process.env.CODE_SEARCH_AST_GREP_BIN = AST_GREP_BIN!;
  });

  after(async () => {
    setRefStore(null);
    restoreEnv();
    cache?.close();
    await mainZoekt?.stop();
    await refZoekt?.stop();
    for (const dir of [tmp, mainIdx]) if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('searches the branch, with its commit and a note; the default branch is unchanged', async () => {
    const at = { pattern: 'renewLoan($A)', language: 'go', repos: 'alpha' };
    const main = await ok(at);
    assert.match(main, /^Found 1 match in 1 file /);

    const out = await ok({ ...at, ref: 'feature/a/b' });
    assert.match(out, /^Found 2 matches in 2 files across 1 repo /);
    assert.deepEqual(filesIn(out), ['alpha/extra.go', 'alpha/loan.go']);
    assert.match(out, /renewLoan\(2\)/);
    const note = /\nNote: ref "feature\/a\/b" of alpha is commit ([0-9a-f]{40})\.\n/.exec(out);
    assert.ok(note, out);
    assert.match(out, new RegExp(`\\nCommit: ${note[1]} · `));
    assert.ok(out.includes(`https://github.com/${ORG}/alpha/blob/${note[1]}/extra.go#L3`), out);

    // A ref that names the default branch searches the main index.
    const same = await ok({ ...at, ref: 'main' });
    assert.match(same, /\nNote: ref "main" is the default branch of alpha/);
    assert.match(same, /renewLoan\(1\)/);

    await fails({ ...at, ref: 'no-such-branch' }, /^ast_grep: alpha has no branch, tag or commit "no-such-branch"/);
  });

  it('edge case 19: a ref unknown in one of two repos gets a note, the other is searched', async () => {
    const out = await ok({ pattern: 'renewLoan($A)', language: 'go', repos: ['alpha', 'beta'], ref: 'loans-only' });
    assert.match(out, /^Found 2 matches in 2 files across 1 repo /);
    assert.deepEqual(filesIn(out), ['alpha/loan.go', 'alpha/renew.go']);
    assert.match(out, /\nNote: beta has no branch, tag or commit "loans-only" \(GitHub\): not searched\.\n/);
    assert.doesNotMatch(out, /renewLoan\(3\)/);
  });
});
