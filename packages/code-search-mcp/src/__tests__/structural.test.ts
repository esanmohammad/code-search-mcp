import { after, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AstGrepCheckError, checkPattern, inlineRules, parseDebugTree, parseRule, patternRule, readPatternCheck, validatePatternRule, validateRule,
} from '../structural/check.js';
import { astGrepLanguageOf, resolveStructuralLanguage, type StructuralLanguage } from '../structural/languages.js';
import { literalsFromPattern, literalsFromRule } from '../structural/literals.js';
import { checkErrorText, goCallNote, renderAstGrep, type AstGrepAnswer, type RepoMatch } from '../structural/render.js';
import { STREAM_LIMITS, astGrepOptionsFromEnv, batchesOf, boundedCommand, parseMatch, runAstGrep, type RunRequest } from '../structural/run.js';
import { AST_GREP_BIN, AST_GREP_SKIP_REASON } from './_ast-grep.js';

const lang = (name: string): StructuralLanguage => resolveStructuralLanguage(name)!;
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'structural-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const checkError = (code: string, detail?: RegExp) => (e: unknown): boolean =>
  e instanceof AstGrepCheckError && e.code === code && (!detail || detail.test(e.detail));

describe('languages', () => {
  it('resolves names and aliases, any case; unknown names are null', () => {
    assert.equal(lang('Golang').name, 'go');
    assert.equal(lang(' JSX ').name, 'javascript');
    assert.equal(lang('c#').name, 'csharp');
    assert.equal(lang('c++').name, 'cpp');
    for (const bad of ['vue', 'constructor', '__proto__', '']) assert.equal(resolveStructuralLanguage(bad), null);
  });
  it('typescript runs the tsx grammar for .tsx files; other extensions have no language', () => {
    assert.equal(astGrepLanguageOf(lang('ts'), 'a/b.mts'), 'typescript');
    assert.equal(astGrepLanguageOf(lang('ts'), 'a/b.tsx'), 'tsx');
    assert.equal(astGrepLanguageOf(lang('tsx'), 'a/b.ts'), null);
    assert.equal(astGrepLanguageOf(lang('cpp'), 'a/b.h'), null);
  });
});

describe('literals (U-11, U-12)', () => {
  it('words of 3 or more characters outside metavariables', () => {
    const table: Array<[string, string, string[]]> = [
      ['go', 'errors.New($$$A)', ['errors', 'New']],
      ['go', '$X.Errorf($$$A)', ['Errorf']],
      ['php', '$this->repo->find($A)', ['this', 'repo', 'find']],
      ['go', '$A == $A', []],
      ['go', '"user not found"', ['user', 'not', 'found']],
      ['javascript', '$_FOO.bar', ['bar']],
      ['javascript', 'fn($a)', []],
      ['javascript', '$$$ $_ $$A $B1', []],
      ['python', 'déjà_vu(préfixe)', ['déjà_vu', 'préfixe']],
      ['javascript', 'load(load, loader)', ['load', 'loader']],
    ];
    for (const [l, pattern, want] of table) assert.deepEqual(literalsFromPattern(pattern, lang(l)), want, pattern);
  });
  it('keeps the 8 longest, in the order they appear', () => {
    assert.deepEqual(
      literalsFromPattern('aaa(bbbbbbbbbbbb, ccc, ddddd, eeeee, fffff, ggggg, hhhhh, iiiii, jjjjj)'),
      ['bbbbbbbbbbbb', 'ddddd', 'eeeee', 'fffff', 'ggggg', 'hhhhh', 'iiiii', 'jjjjj'],
    );
  });
  it('leaves out words the grammar matches in any case', () => {
    assert.deepEqual(literalsFromPattern('return new Ledger($A)', lang('php')), ['Ledger']);
    assert.deepEqual(literalsFromPattern('return new Ledger($A)', lang('java')), ['return', 'new', 'Ledger']);
    assert.deepEqual(literalsFromPattern('<!DOCTYPE html>', lang('html')), ['html']);
  });
  it('a rule: only the patterns every match must satisfy', () => {
    const rule = {
      pattern: 'alpha($A)',
      all: [{ pattern: 'bravo' }, { has: { pattern: 'charlie' } }],
      has: { pattern: 'delta', inside: { pattern: 'echoed' } },
      inside: { pattern: 'foxtrot', stopBy: 'end' },
      follows: { pattern: 'golf' },
      precedes: { all: [{ pattern: 'hotel' }] },
    };
    assert.deepEqual(literalsFromRule(rule), ['alpha', 'bravo', 'charlie', 'delta', 'echoed', 'foxtrot', 'golf', 'hotel']);
    assert.deepEqual(literalsFromRule({
      any: [{ pattern: 'aaaa' }, { pattern: 'bbbb' }],
      not: { pattern: 'cccc' },
      matches: 'dddd',
      kind: 'call_expression',
      regex: 'eeee',
      has: { any: [{ pattern: 'ffff' }] },
      inside: { pattern: { context: 'func gggg() {}', selector: 'call_expression' } },
      nthChild: { position: 1, ofRule: { pattern: 'hhhh' } },
    }), []);
  });
});

/** Output of `run --debug-query=pattern`, as ast-grep 0.51.4 prints it on stderr. */
const tree = (...lines: string[]): string => `Debug Pattern:\n${lines.join('\n')}\n\n`;
const GO_CONVERSION = tree('type_conversion_expression', '  qualified_type', '    package_identifier errors', '    .', '    type_identifier New', '  (', '  MetaVar $$$A', '  )');
const TS_ERROR = `${tree('ERROR', '  identifier foo', '  (')}Warning: Pattern contains an ERROR node and may cause unexpected results.\nHelp: try the playground.\n`;
const MULTI_NODE = 'Error: Cannot parse query as a valid pattern.\nHelp: The pattern either fails to parse or contains error.\n\n\x1b[31m✖\x1b[0m Caused by\n╰▻ Multiple AST nodes are detected. Please check the pattern source `a := 1; b := 2`.\n';

describe('pattern check (U-13)', () => {
  it('Go: a one-operand selector call parses as a conversion and is to be rewritten', () => {
    assert.deepEqual(readPatternCheck('go', 'errors.New($$$A)', { code: 1, stderr: GO_CONVERSION }), { rootKind: 'type_conversion_expression', goCall: true });
  });
  it('no rewrite for other trees or languages', () => {
    const call = tree('call_expression', '  selector_expression', '    identifier errors', '  argument_list');
    assert.equal(readPatternCheck('go', 'errors.Is($E, $T)', { code: 1, stderr: call }).goCall, false);
    const slice = tree('type_conversion_expression', '  slice_type', '    qualified_type', '  (', '  )');
    assert.equal(readPatternCheck('go', '[]byte($A)', { code: 1, stderr: slice }).goCall, false);
    assert.equal(readPatternCheck('rust', 'x', { code: 1, stderr: GO_CONVERSION }).goCall, false);
  });
  it('an ERROR node is a syntax error, with the tree and without the warning', () => {
    assert.throws(() => readPatternCheck('typescript', 'foo(', { code: 0, stderr: TS_ERROR }), (e: unknown) =>
      e instanceof AstGrepCheckError && e.code === 'pattern_syntax' && e.lang === 'typescript' && e.detail === 'ERROR\n  identifier foo\n  (');
    assert.throws(() => readPatternCheck('java', 'int x = ;', { code: 1, stderr: tree('local_variable_declaration', '  integral_type', '  ERROR', '    =') }), checkError('pattern_syntax'));
  });
  it('a multi-line string holding "ERROR" lines, or "Cannot parse", is no error', () => {
    const pattern = 'x = """a\nERROR b\n  MISSING c\nCannot parse"""';
    const stderr = tree('assignment', '  identifier x', '  string', '    string_start """', '    string_content a', 'ERROR b', '  MISSING c', 'Cannot parse', '    string_end """');
    assert.equal(readPatternCheck('python', pattern, { code: 8, stderr }).rootKind, 'assignment');
  });
  it('a root ERROR is a syntax error even when a pattern line starts with its text', () => {
    // As ast-grep 0.51.4 prints `foo(a,\nERROR_LEVEL` in typescript.
    const stderr = `${tree('ERROR', '  identifier foo', '  (', '  identifier a', '  ,', '  identifier ERROR_LEVEL')}Warning: Pattern contains an ERROR node and may cause unexpected results.\n`;
    assert.throws(() => readPatternCheck('typescript', 'foo(a,\nERROR_LEVEL', { code: 0, stderr }), checkError('pattern_syntax', /^ERROR\n/));
    // A nested ERROR node is no part of a written line that goes on with more of a word.
    const nested = tree('call_expression', '  identifier foo', '  ERROR', '    identifier a');
    assert.throws(() => readPatternCheck('typescript', 'foo(\n  ERROR_LEVEL)', { code: 0, stderr: nested }), checkError('pattern_syntax'));
  });
  it('a multi-line template string ending on an "ERROR" line is no error', () => {
    // As ast-grep 0.51.4 prints it: the string's last line without the closing quote.
    const stderr = tree('call_expression', '  identifier foo', '  arguments', '    (', '    template_string', '      `', '      string_fragment a', 'ERROR b', '      `', '    )');
    assert.equal(readPatternCheck('typescript', 'foo(`a\nERROR b`)', { code: 0, stderr }).rootKind, 'call_expression');
  });
  it('a long tree is cut to 40 lines', () => {
    const t = parseDebugTree(tree('block', ...Array.from({ length: 60 }, (_, i) => `  identifier a${i}`)), 'x')!;
    assert.equal(t.text.split('\n').length, 41);
    assert.match(t.text, /… \(21 more lines\)$/);
  });
  it('a pattern of several nodes is invalid, with the cause without colours or drawing', () => {
    assert.throws(() => readPatternCheck('go', 'a := 1; b := 2', { code: 8, stderr: MULTI_NODE }), (e: unknown) =>
      e instanceof AstGrepCheckError && e.code === 'invalid_pattern' && e.detail === 'Multiple AST nodes are detected. Please check the pattern source `a := 1; b := 2`.');
  });
  it('error texts', () => {
    assert.equal(
      checkErrorText(new AstGrepCheckError('pattern_syntax', 'ERROR\n  (', 'tsx')),
      'ast_grep: the pattern has a syntax error in tsx. Write one complete expression, statement or declaration; to match code that needs surroundings, use rule with pattern: {context: "<code around it>", selector: <node kind>}.\n```\nERROR\n  (\n```',
    );
    assert.equal(checkErrorText(new AstGrepCheckError('failed', 'secret path')), 'ast_grep: internal error (E_INTERNAL). The server log has details.');
  });
});

describe('rules (U-14)', () => {
  const go = lang('go');
  it('keeps what decides the matches and drops id, message and severity', () => {
    const parts = parseRule('id: mine\nseverity: off\nmessage: hi\nlanguage: Golang\nrule:\n  pattern: fail($A)\nconstraints:\n  A: {kind: identifier}\n', go);
    assert.deepEqual(Object.keys(JSON.parse(inlineRules(go, parts))), ['id', 'language', 'rule', 'constraints']);
    assert.equal(JSON.parse(inlineRules(go, parts)).id, 'ast_grep');
  });
  it('typescript sends one document per grammar, safe for a YAML reader', () => {
    const docs = inlineRules(lang('typescript'), patternRule('a\u2028b\x7f')).split('\n---\n');
    assert.deepEqual(docs.map((d) => JSON.parse(d).language), ['typescript', 'tsx']);
    assert.match(docs[0], /a\\u2028b\\u007f/);
    assert.equal(JSON.parse(docs[0]).rule.pattern, 'a\u2028b\x7f');
  });
  it('a Go call is searched in a function body', () => {
    assert.deepEqual(patternRule('errors.New($A)', true), { rule: { pattern: { context: 'func _() { errors.New($A) }', selector: 'call_expression' } } });
  });
  it('refuses other keys, another language, a missing rule, over 16 KiB and non-objects', () => {
    const cases: Array<[string, RegExp]> = [
      ['rule: {pattern: x}\nfix: y', /unsupported key "fix"/],
      ['rule: {pattern: x}\nrewriters: []\nfiles: [a]', /unsupported key "rewriters", "files"/],
      ['rule: {pattern: x}\nlanguage: python', /language is not go/],
      ['utils: {}', /"rule" must be a rule object/],
      ['- rule: {}', /must be a YAML object/],
      ['rule: [', /./],
      ['rule: {pattern: x}\n---\nrule: {pattern: y}', /multiple documents/],
      [`rule: {pattern: ${'x'.repeat(16 * 1024)}}`, /over 16 KiB/],
    ];
    for (const [yaml, detail] of cases) assert.throws(() => parseRule(yaml, go), checkError('invalid_rule', detail), yaml.slice(0, 40));
  });
  it('alias bombs and self-references fail at once', () => {
    const bomb = ['a: &a [x,x,x,x,x,x,x,x,x]', ...'bcdefghi'.split('').map((k, i) => `${k}: &${k} [${Array(9).fill(`*${'abcdefgh'[i]}`).join(',')}]`), 'rule: {all: *i}'].join('\n');
    const wide = `utils: {u: &u "${'x'.repeat(8_000)}"}\nrule: {any: [${Array(90).fill('*u').join(',')}]}`;
    const bombs: Array<[string, RegExp]> = [[bomb, /alias/i], ['rule: &a {all: [*a, *a]}', /refers to itself/]];
    for (const [yaml, detail] of bombs) {
      const started = Date.now();
      assert.throws(() => parseRule(yaml, go), checkError('invalid_rule', detail));
      assert.ok(Date.now() - started < 100);
    }
    // Few aliases, but of a long string: the expanded rule would not fit in an argument.
    assert.throws(() => parseRule(wide, go), checkError('invalid_rule', /too large/));
    // Characters that are escaped on the way to ast-grep count at their escaped size.
    const escaped = `utils: {u: &u "${'\\x7f'.repeat(1_000)}"}\nrule: {any: [${Array(20).fill('*u').join(',')}]}`;
    assert.throws(() => parseRule(escaped, go), checkError('invalid_rule', /too large/));
  });
});

/** A stand-in for ast-grep: does what the last file argument of the batch says. */
const FAKE = join(tmp, 'fake-ast-grep');
writeFileSync(FAKE, `#!/usr/bin/env node
const fs = require('fs');
const files = process.argv.slice(process.argv.indexOf('--') + 1);
const what = files[files.length - 1].split(':');
const record = (file, line, text = 'x') => JSON.stringify({ file, text, lines: text, range: { start: { line, column: 0 }, end: { line, column: 1 } } }) + '\\n';
if (what[0] === 'many') for (let i = 0; i < Number(what[1]); i++) process.stdout.write(record(files[0], i));
if (what[0] === 'long') process.stdout.write(record('a', 0) + record('b', 0, 'y'.repeat(Number(what[1]))) + record('c', 0));
if (what[0] === 'fail') { process.stderr.write('\\nError: boom\\nmore\\n'); process.exit(2); }
if (what[0] === 'failpart') { process.stdout.write(record(files[0], 0)); process.exit(2); }
if (what[0] === 'unread') process.stderr.write('ERROR: gone.go: No such file or directory\\n');
if (what[0] === 'junk') process.stdout.write('not json\\n' + record('a', 0));
if (what[0] === 'hang') { fs.writeFileSync(what[1], String(process.pid)); process.stdout.write(record('a', 0)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
`);
chmodSync(FAKE, 0o755);

const request = (over: Partial<RunRequest> = {}): RunRequest => ({ bin: FAKE, rules: '{}', threads: 1, deadline: Date.now() + 20_000, maxMatches: 10_000, ...over });
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('runner', () => {
  const limits = { ...STREAM_LIMITS };
  after(() => Object.assign(STREAM_LIMITS, limits));

  it('reads every batch; a failing one is counted and the others go on', async () => {
    const r = await runAstGrep([['f1', 'many:2'], ['f2', 'fail'], ['f3', 'unread'], ['f4', 'junk'], ['f5', 'f6', 'failpart']], request());
    assert.equal(r.stopped, null);
    assert.deepEqual(r.matches.map((m) => `${m.file}:${m.startLine}`), ['f1:1', 'f1:2', 'a:1', 'f5:1']);
    // Failed: 2 (fail) + 1 (unread) + 2 (failpart, less f5 that answered). Scanned: 2 + 0 + 1 + 2 + 1.
    // The junk record is no file: counted on its own.
    assert.deepEqual([r.failed, r.failure, r.scanned, r.unreadableRecords], [5, 'Error: boom', 6, 1]);
  });
  describe('with coreutils timeout in front', () => {
    const dir = join(tmp, 'timeout-bin');
    const log = join(dir, 'args');
    const path = process.env.PATH;
    const timeoutScript = (body: string): void => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'timeout'), `#!/bin/sh\necho "$@" > '${log}'\n${body}\n`);
      chmodSync(join(dir, 'timeout'), 0o755);
      process.env.PATH = `${dir}:${path}`;
    };
    afterEach(() => { process.env.PATH = path; });

    it('each process is given its own deadline, rounded up to whole seconds', async () => {
      timeoutScript('shift 3\nexec "$@"');
      const [cmd, ...args] = boundedCommand('/x/ast-grep', ['scan'], Date.now() + 1_500);
      assert.deepEqual([cmd, args], [join(dir, 'timeout'), ['-k', '2', '2s', '/x/ast-grep', 'scan']]);
      const r = await runAstGrep([['f1', 'many:2']], request());
      assert.deepEqual([r.matches.length, r.stopped, r.scanned], [2, null, 2]);
      const scan = readFileSync(log, 'utf8');
      assert.match(scan, /^-k 2 (19|20)s /);
      assert.ok(scan.includes(`${FAKE} scan `), scan);
      // The stand-in prints no tree: the check fails, after the call it was given.
      await assert.rejects(checkPattern('go', 'x', { bin: FAKE, deadline: Date.now() + 5_000 }), checkError('failed'));
      const run = readFileSync(log, 'utf8');
      assert.match(run, /^-k 2 [1-5]s /);
      assert.ok(run.includes(`${FAKE} run `), run);
    });
    it('a process it ended counts as a timeout', async () => {
      timeoutScript('exit 124');
      const r = await runAstGrep([['f1', 'many:2'], ['f2', 'many:2']], request());
      assert.deepEqual([r.stopped, r.scanned, r.failed], ['timeout', 0, 0]);
      await assert.rejects(checkPattern('go', 'x', { bin: FAKE, deadline: Date.now() + 5_000 }), checkError('timeout'));
    });
  });
  it('stops at the match cap, only when there is one more than it', async () => {
    const at = await runAstGrep([['f', 'many:3']], request({ maxMatches: 3 }));
    assert.deepEqual([at.matches.length, at.stopped, at.scanned], [3, null, 2]);
    const over = await runAstGrep([['f', 'many:4'], ['g', 'many:1']], request({ maxMatches: 3 }));
    assert.deepEqual([over.matches.length, over.stopped, over.scanned], [3, 'match_cap', 1]);
  });
  it('discards a record over the line cap and keeps its neighbours', async () => {
    STREAM_LIMITS.lineBytes = 1_000;
    const r = await runAstGrep([['long:300000']], request());
    assert.deepEqual([r.matches.map((m) => m.file), r.tooLarge, r.stopped], [['a', 'c'], 1, null]);
    Object.assign(STREAM_LIMITS, limits);
  });
  it('stops at the output cap of the call', async () => {
    STREAM_LIMITS.totalBytes = 5_000;
    const r = await runAstGrep([['many:30'], ['many:30']], request());
    assert.equal(r.stopped, 'output_cap');
    assert.ok(r.matches.length < 60);
    Object.assign(STREAM_LIMITS, limits);
  });
  for (const why of ['timeout', 'aborted'] as const) {
    it(`kills a run on ${why}, with TERM ignored, and keeps what came before`, async () => {
      STREAM_LIMITS.killGraceMs = 200;
      const pidFile = join(tmp, `pid-${why}`);
      const ctl = new AbortController();
      const started = Date.now();
      // Aborted once the process has said it is running.
      const poll = why === 'aborted' ? setInterval(() => { if (existsSync(pidFile)) setTimeout(() => ctl.abort(), 200); }, 20) : undefined;
      const r = await runAstGrep([[`hang:${pidFile}`], ['many:1']], request({ deadline: why === 'timeout' ? started + 2_000 : started + 20_000, signal: ctl.signal }));
      clearInterval(poll);
      assert.equal(r.stopped, why);
      assert.equal(r.matches.length, 1);
      assert.ok(Date.now() - started < 15_000);
      // A killed process can linger for a moment until it is reaped: wait up to 5 s for it to go.
      const pid = Number(readFileSync(pidFile, 'utf8'));
      for (let i = 0; i < 100 && alive(pid); i++) await new Promise((res) => setTimeout(res, 50));
      assert.equal(alive(pid), false);
      Object.assign(STREAM_LIMITS, limits);
    });
  }
  it('a deadline already past runs nothing', async () => {
    const r = await runAstGrep([['many:1']], request({ deadline: Date.now() - 1 }));
    assert.deepEqual([r.stopped, r.matches.length, r.scanned], ['timeout', 0, 0]);
  });
  it('batches of 1,000', () => {
    assert.deepEqual(batchesOf(Array.from({ length: 2_001 }, (_, i) => `${i}`)).map((b) => b.length), [1000, 1000, 1]);
  });
  it('settings: an invalid value warns once and uses the default', (t) => {
    const log = t.mock.method(console, 'error', () => {});
    const env = { CODE_SEARCH_AST_GREP_THREADS: 'many', CODE_SEARCH_AST_GREP_MAX_FILES: '2', CODE_SEARCH_AST_GREP_BIN: '/x/ast-grep' };
    const opts = astGrepOptionsFromEnv(env);
    astGrepOptionsFromEnv(env);
    assert.deepEqual(opts, { bin: '/x/ast-grep', threads: 4, concurrency: 2, maxFiles: 2, timeoutMs: 20_000, maxMatches: 10_000 });
    assert.equal(log.mock.callCount(), 1);
  });
});

const record = (file: string, line: number, endLine: number, text: string, metaVariables?: unknown): string =>
  JSON.stringify({ file, text, lines: `  ${text}`, range: { start: { line: line - 1, column: 2 }, end: { line: endLine - 1, column: 3 } }, metaVariables });
const at = (start: number) => ({ byteOffset: { start } });

describe('match records (U-15)', () => {
  it('captures: named ones, in source order, list separators left out', () => {
    const m = parseMatch(record('f', 3, 3, 'pay(a, b, c)', {
      single: { Z: { text: 'a', range: at(4) }, _: { text: 'q', range: at(1) }, _SKIP: { text: 'q', range: at(2) } },
      multi: { REST: [{ text: 'b', range: at(7) }, { text: ',', range: at(8) }, { text: 'c', range: at(10) }], NONE: [] },
      transformed: { UP: 'A' },
    }))!;
    assert.deepEqual(m.captures, [{ name: '$Z', value: 'a' }, { name: '$$$REST', value: 'b, c' }, { name: '$UP', value: 'A' }]);
    assert.deepEqual([m.startLine, m.endLine, m.startColumn, 'lines' in m], [3, 3, 3, false]);
  });
  it('cuts the text to 30 lines or 3,000 characters and a capture to 120', () => {
    const many = parseMatch(record('f', 1, 45, Array.from({ length: 45 }, (_, i) => `l${i}`).join('\n')))!;
    assert.equal(many.text.split('\n').length, 31);
    assert.match(many.text, /l29\n… \(15 more lines\)$/);
    assert.equal(parseMatch(record('f', 1, 1, 'z'.repeat(4_000)))!.text, `${'z'.repeat(3_000)}…`);
    const cap = parseMatch(record('f', 1, 2, 'x', { single: { A: { text: `one\r\ntwo\n${'y'.repeat(200)}`, range: at(0) } } }))!;
    assert.equal(cap.captures[0].value, `one⏎two⏎${'y'.repeat(112)}…`);
    assert.equal(parseMatch('{"file":"f"}'), null);
  });
});

const match = (repo: string, path: string, index: number, line: number, text: string, end = line, captures: RepoMatch['captures'] = []): RepoMatch =>
  ({ repo, path, index, file: path, startLine: line, startColumn: 1, endLine: end, text, captures });
const SHA_A = 'a1'.repeat(20);
const SHA_B = 'b2'.repeat(20);
const answer = (over: Partial<AstGrepAnswer> = {}): AstGrepAnswer => ({
  language: lang('go'),
  pattern: 'fail($$$A)',
  rootKind: 'call_expression',
  matches: [
    match('beta', 'jobs/run.go', 1, 9, 'fail(reason)', 9, [{ name: '$$$A', value: 'reason' }]),
    match('acme', 'pkg/a.go', 0, 30, 'fail(\n\t"x",\n)', 32),
    match('acme', 'pkg/a.go', 0, 4, 'fail("`q`")', 4, [{ name: '$$$A', value: '"`q`"' }]),
  ],
  repos: new Map([['acme', { identity: { org: 'alpha', repo: 'acme' } as never, commit: SHA_A, date: '2031-01-02' }], ['beta', { identity: null, commit: SHA_B }]]),
  maxResults: 50,
  maxTokens: 10_000,
  concise: false,
  literals: ['fail'],
  candidates: 2,
  scanned: 2,
  stopped: null,
  maxMatches: 10_000,
  timeoutMs: 20_000,
  notScanned: { removed: 0, otherExtension: 0, tooLarge: 0, failed: 0, failure: null },
  tooLargeMatches: 0,
  unreadableRecords: 0,
  missing: [],
  notes: [],
  ...over,
});

describe('answers (U-15)', () => {
  it('detailed: header, notes, then the matches by file in candidate order', () => {
    assert.equal(renderAstGrep(answer({ notes: [goCallNote('fail($$$A)')] })), [
      'Found 3 matches in 2 files across 2 repos for ast-grep pattern "fail($$$A)" (go) (showing 3 matches in 2 files)',
      'truncated: no',
      `repos: acme 2 @ ${SHA_A.slice(0, 12)}, beta 1 @ ${SHA_B.slice(0, 12)}`,
      'coverage: 2 candidate files from the text index (literals "fail"), 2 scanned',
      '',
      'Note: in Go, "fail($$$A)" alone parses as a type conversion; it was searched as a call (pattern context "func _() { … }", selector call_expression).',
      '',
      '### acme/pkg/a.go (2 matches)',
      `https://github.com/alpha/acme/blob/${SHA_A}/pkg/a.go#L4`,
      '4:',
      '```go',
      'fail("`q`")',
      '```',
      '`$$$A` = ``"`q`"``',
      '30–32:',
      '```go',
      'fail(',
      '\t"x",',
      ')',
      '```',
      '',
      '### beta/jobs/run.go (1 match)',
      '9:',
      '```go',
      'fail(reason)',
      '```',
      '`$$$A` = `reason`',
    ].join('\n'));
  });
  it('concise: the same header, one line per match', () => {
    const text = renderAstGrep(answer({ concise: true }));
    assert.deepEqual(text.split('\n').slice(4), ['', 'acme/pkg/a.go:4 ``fail("`q`")``', 'acme/pkg/a.go:30-32 `fail(`', 'beta/jobs/run.go:9 `fail(reason)`']);
    assert.ok(!text.includes('```go'));
  });
  it('every truncation reason in order, lower bounds, and what was not scanned', () => {
    const lines = renderAstGrep(answer({
      stopped: 'match_cap', maxMatches: 3, maxResults: 1, candidates: 7_000, candidateCap: 5_000, scanned: 1_000,
      notScanned: { removed: 2, otherExtension: 1, tooLarge: 1, failed: 4, failure: 'Error: boom\x1b' },
      tooLargeMatches: 1, unreadableRecords: 2, missing: ['gamma (unknown repo)'],
    })).split('\n');
    assert.equal(lines[0], 'Found 3+ matches in 2 files across 2 repos for ast-grep pattern "fail($$$A)" (go) (showing 1 match in 1 file)');
    assert.equal(lines[1], 'truncated: yes, match cap: counting stopped at 3 matches; totals are lower bounds; candidate cap: 5,000 of 7,000 candidate files scanned (index order); narrow with repos or paths; 2 more matches not shown (maxResults 1; raise it, up to 500, or narrow the search with repos or paths)');
    assert.equal(lines[2], `repos: acme 2+ @ ${SHA_A.slice(0, 12)}, beta 1+ @ ${SHA_B.slice(0, 12)}`);
    assert.deepEqual(lines.slice(4, 8), [
      'missing: 8 candidate files not scanned (2 removed since indexing, 1 other extension, 1 minified or too large, 4 ast-grep error: Error: boom)',
      'missing: 1 match too large to show (over 1 MiB of ast-grep output each)',
      'missing: 2 ast-grep output records unreadable',
      'missing: gamma (unknown repo)',
    ]);
    assert.match(renderAstGrep(answer({ stopped: 'output_cap' })), /^truncated: yes, output cap: ast-grep printed 64 MiB; totals are lower bounds$/m);
    // A match too large to read is not counted: the totals are lower bounds.
    assert.deepEqual(renderAstGrep(answer({ tooLargeMatches: 1 })).split('\n').slice(0, 5), [
      'Found 3+ matches in 2 files across 2 repos for ast-grep pattern "fail($$$A)" (go) (showing 3 matches in 2 files)',
      'truncated: no',
      `repos: acme 2+ @ ${SHA_A.slice(0, 12)}, beta 1+ @ ${SHA_B.slice(0, 12)}`,
      'coverage: 2 candidate files from the text index (literals "fail"), 2 scanned',
      'missing: 1 match too large to show (over 1 MiB of ast-grep output each)',
    ]);
    assert.match(renderAstGrep(answer({ stopped: 'timeout', scanned: 1 })), /^truncated: yes, timed out after 20 s: 1 of 2 candidate files scanned$/m);
  });
  it('one repo: a Commit line instead of repos', () => {
    const text = renderAstGrep(answer({ matches: answer().matches.slice(1) }));
    assert.equal(text.split('\n')[3], `Commit: ${SHA_A} · 2031-01-02`);
    assert.doesNotMatch(text, /^repos:/m);
  });
  it('no match, no literal and no candidate', () => {
    assert.equal(renderAstGrep(answer({ matches: [], pattern: '$A == $A', rootKind: 'binary_expression', literals: [] })), [
      'Found 0 matches in 0 files across 0 repos for ast-grep pattern "$A == $A" (go)',
      'truncated: no',
      'coverage: no literal: every go file in the named repos (2), 2 scanned',
      '',
      'The pattern parsed as binary_expression; ast-grep matches syntax exactly, so check the pattern with a smaller part of it.',
    ].join('\n'));
    const none = renderAstGrep(answer({ matches: [], pattern: undefined, rootKind: undefined, literals: ['abc', 'def'], candidates: 0, scanned: 0 }));
    assert.equal(none, [
      'Found 0 matches in 0 files across 0 repos for ast-grep rule (go)',
      'truncated: no',
      'coverage: no file in the text index contains the literals "abc", "def"; nothing to scan',
    ].join('\n'));
  });
  it('is cut at maxTokens with the fence closed and a note', () => {
    const text = renderAstGrep(answer({ maxTokens: 1_000, matches: Array.from({ length: 50 }, (_, i) => match('acme', `f${i}.go`, i, 1, 'v'.repeat(500))) }));
    assert.ok(text.length <= 4_000);
    assert.equal(text.split('\n')[1], 'truncated: yes, answer cut at 1,000 tokens (lower maxResults or use response_format "concise")');
    assert.equal(text.match(/^```/gm)!.length % 2, 0);
  });
});

describe('with ast-grep', { skip: AST_GREP_SKIP_REASON }, () => {
  const ctx = () => ({ bin: AST_GREP_BIN!, deadline: Date.now() + 20_000 });
  const file = (name: string, content: string): string => {
    const p = join(tmp, name);
    writeFileSync(p, content);
    return p;
  };
  const search = async (language: StructuralLanguage, rules: string, paths: string[]) =>
    (await runAstGrep([paths], request({ bin: AST_GREP_BIN!, rules }))).matches;

  it('the Go rewrite finds the calls the plain pattern misses', async () => {
    const go = lang('go');
    const path = file('g.go', 'package a\n\n// fail.New("no")\nfunc f(t T) {\n\t_ = fail.New("one")\n\tt.Errorf("two %d", 2)\n}\n');
    assert.equal((await checkPattern('go', 'fail.New($$$A)', ctx())).goCall, true);
    assert.equal((await checkPattern('go', '$X.Errorf($$$A)', ctx())).goCall, true);
    assert.equal((await checkPattern('go', 'fail.Is($E, $T)', ctx())).goCall, false);
    assert.deepEqual(await search(go, inlineRules(go, patternRule('fail.New($$$A)')), [path]), []);
    const found = await search(go, inlineRules(go, patternRule('fail.New($$$A)', true)), [path]);
    assert.deepEqual(found.map((m) => [m.startLine, m.text, m.captures]), [[5, 'fail.New("one")', [{ name: '$$$A', value: '"one"' }]]]);
  });
  it('typescript reads .ts, .mts and .tsx', async () => {
    const ts = lang('typescript');
    const paths = [file('a.ts', 'useState(1);\n'), file('b.tsx', 'const x = <A/>; useState(2);\n'), file('c.mts', 'useState(3);\n')];
    const found = await search(ts, inlineRules(ts, patternRule('useState($A)')), paths);
    assert.deepEqual(found.map((m) => m.captures[0].value).sort(), ['1', '2', '3']);
  });
  it('refuses a broken pattern, two statements, and a NUL; accepts a leading "-"', async () => {
    await assert.rejects(checkPattern('typescript', 'foo(', ctx()), checkError('pattern_syntax', /^ERROR/));
    await assert.rejects(checkPattern('go', 'a := 1; b := 2', ctx()), checkError('invalid_pattern', /Multiple AST nodes/));
    await assert.rejects(checkPattern('go', 'a\0b', ctx()), checkError('invalid_pattern', /NUL/));
    assert.equal((await checkPattern('typescript', '-x', ctx())).rootKind, 'unary_expression');
    assert.equal((await checkPattern('python', 'x = """a\nERROR b\n"""', ctx())).rootKind, 'assignment');
  });
  it('validates rules and their positive patterns', async () => {
    const go = lang('go');
    await validateRule(go, parseRule('rule: {all: [{pattern: fail($A)}, {inside: {kind: function_declaration, stopBy: end}}]}', go), ctx());
    await assert.rejects(validateRule(go, parseRule('rule: {kind: no_such_kind}', go), ctx()), checkError('invalid_rule', /no_such_kind/));
    await assert.rejects(validateRule(go, parseRule('rule: {patern: x}', go), ctx()), checkError('invalid_rule', /patern/));
    const java = lang('java');
    await assert.rejects(validateRule(java, parseRule('rule: {kind: class_body, has: {pattern: "int x = ;", stopBy: end}}', java), ctx()), checkError('pattern_syntax'));
  });
  it('refuses the rule of a pattern that is a metavariable alone', async () => {
    const go = lang('go');
    assert.equal((await checkPattern('go', '$A', ctx())).rootKind, 'MetaVar');
    await assert.rejects(validatePatternRule(go, patternRule('$A'), ctx()), (e: unknown) =>
      e instanceof AstGrepCheckError && e.code === 'invalid_pattern' && e.lang === 'go' && /kind/.test(e.detail));
    await validatePatternRule(go, patternRule('fail.New($$$A)', true), ctx());
  });
  it('a check is ended by a client cancel, and by its deadline with TERM ignored', async () => {
    const hang = join(tmp, 'hang-check');
    writeFileSync(hang, '#!/bin/sh\ntrap "" TERM\nwhile :; do sleep 1; done\n');
    chmodSync(hang, 0o755);
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 200);
    let started = Date.now();
    await assert.rejects(checkPattern('go', 'x', { bin: hang, deadline: Date.now() + 20_000, signal: ctl.signal }), checkError('aborted'));
    assert.ok(Date.now() - started < STREAM_LIMITS.killGraceMs + 2_000, `${Date.now() - started} ms`);
    started = Date.now();
    await assert.rejects(checkPattern('go', 'x', { bin: hang, deadline: Date.now() + 300 }), checkError('timeout'));
    assert.ok(Date.now() - started < STREAM_LIMITS.killGraceMs + 2_000, `${Date.now() - started} ms`);
  });
  it('a missing binary is said so', async () => {
    await assert.rejects(checkPattern('go', 'x', { bin: join(tmp, 'absent'), deadline: Date.now() + 5_000 }), checkError('missing'));
  });
});
