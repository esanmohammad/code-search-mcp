import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  compilePattern,
  matchesPath,
  matchingRules,
  owningRule,
  parseCodeowners,
  ruleFileCounts,
} from '../inventory/codeowners.js';

const matches = (pattern: string, path: string): boolean => matchesPath(compilePattern(pattern), path.split('/'));

/** One line per documented form, with invented owners. */
const EXAMPLE = [
  '# Default owners, unless a later rule matches.',
  '*       @acme-core @acme-ops',
  '*.js    @js-owner #This is an inline comment.',
  '*.go    docs@example.com',
  '*.txt   @acme/writers',
  '/build/logs/ @builder',
  'docs/*  docs@example.com',
  'apps/   @apps-owner',
  '/docs/  @docs-owner',
  '/scripts/ @builder @scripter',
  '**/logs @log-owner',
  '/services/ @service-owner',
  '/services/vendored',
  '/services/github @gh-owner',
].join('\n');

describe('CODEOWNERS: the documented forms', () => {
  const { rules, skipped } = parseCodeowners(EXAMPLE);
  const owners = (path: string) => owningRule(rules, path)?.owners;

  it('parses every line, keeping line numbers', () => {
    assert.deepEqual(skipped, []);
    assert.equal(rules.length, 13);
    assert.deepEqual(rules[1], { line: 3, pattern: '*.js', owners: ['@js-owner'] });
  });

  it('resolves each path to the last matching rule', () => {
    const expected: [string, string[]][] = [
      ['README.md', ['@acme-core', '@acme-ops']],
      ['web/src/app.js', ['@js-owner']],
      ['cmd/main.go', ['docs@example.com']],
      ['notes/a.txt', ['@acme/writers']],
      ['build/logs/x/y.out', ['@log-owner']],
      ['docs/intro.md', ['@docs-owner']],
      ['docs/guides/setup.md', ['@docs-owner']],
      ['nested/docs/page.md', ['@acme-core', '@acme-ops']],
      ['nested/apps/deep/main.py', ['@apps-owner']],
      ['scripts/run.sh', ['@builder', '@scripter']],
      ['deeply/nested/logs/today', ['@log-owner']],
      ['services/api/main.py', ['@service-owner']],
      ['services/github/hook.py', ['@gh-owner']],
    ];
    for (const [path, want] of expected) assert.deepEqual(owners(path), want, path);
  });

  it('leaves files of a rule without owners unowned', () => {
    assert.deepEqual(owners('services/vendored/lib.py'), []);
  });

  it('lists the owning rule, then the rules it overrides', () => {
    assert.deepEqual(matchingRules(rules, 'build/logs/x.txt', 6).map((r) => r.line), [11, 6, 5, 2]);
    assert.deepEqual(matchingRules(rules, 'build/logs/x.txt', 2).map((r) => r.line), [11, 6]);
    assert.equal(matchingRules(rules, 'web/a.js', 1)[0], owningRule(rules, 'web/a.js'));
    assert.deepEqual(matchingRules([{ pattern: 'x' }], 'y', 5), []);
  });

  it('matches a folder path by the rules that own what is below it', () => {
    assert.equal(owningRule(rules, 'build/logs/')?.pattern, '**/logs');
    assert.equal(owningRule(rules, 'scripts/')?.pattern, '/scripts/');
    // `docs/*` owns files only, so the folder falls to `/docs/`.
    assert.equal(owningRule(rules, 'docs/sub/')?.pattern, '/docs/');
    assert.equal(owningRule(rules, 'scripts'), rules[0], 'a file named scripts is not below scripts/');
  });
});

describe('CODEOWNERS: pattern forms', () => {
  it('matches', () => {
    const cases: [string, string, boolean][] = [
      ['docs/*', 'docs/a.md', true],
      ['docs/*', 'docs/sub/a.md', false],
      ['docs/*', 'x/docs/a.md', false],
      ['apps/', 'apps/a', true],
      ['apps/', 'x/y/apps/a/b', true],
      ['apps/', 'apps', false],
      ['apps/', 'x/apps', false],
      ['/apps/', 'x/apps/a', false],
      ['/apps/github', 'apps/github', true],
      ['/apps/github', 'apps/github/a/b', true],
      ['**/logs', 'logs', true],
      ['**/logs', 'a/b/logs/c', true],
      ['a/**/b', 'a/b', true],
      ['a/**/b', 'a/x/y/b', true],
      ['a/**/b', 'x/a/b', false],
      ['a/**', 'a/x', true],
      ['a/**', 'a/x/y', true],
      ['a/**', 'a', false],
      ['**', 'a', true],
      ['**/**/x', 'a/x', true],
      ['**/a/**/a/**/c', 'a/b/a/c', true],
      ['**/a/**/a/**/c', 'a/b/c', false],
      ['a/**/**/b', 'a/q/b', true],
      ['/*', 'README', true],
      ['/*', 'src/a', false],
      ['src/**/*', 'src/a/b', true],
      ['docs/*/', 'docs/a/b', true],
      ['docs/*/', 'docs/a', false],
      ['a?c', 'x/abc', true],
      ['a?c', 'ac', false],
      ['*.js', 'a.jsx', false],
      ['*a*b', 'xaxxb', true],
      ['*a*b', 'xbxa', false],
      ['src/*.ts', 'src/a.ts', true],
      ['src/*.ts', 'x/src/a.ts', false],
      ['My\\ Docs/', 'My Docs/a', true],
      ['\\*.md', '*.md', true],
      ['\\*.md', 'a.md', false],
      ['Docs/', 'docs/a', false],
      // A trailing `**/` owns only what is below a folder under the prefix.
      ['docs/**/', 'docs/a.md', false],
      ['docs/**/', 'docs/x/a.md', true],
      ['docs/**/', 'docs/x/y/a.md', true],
      ['docs/**/', 'docs', false],
      ['**/', 'README.md', false],
      ['**/', 'src/a.ts', true],
      ['a/**/b/**/', 'a/b/c', false],
      ['a/**/b/**/', 'a/x/b/c/d', true],
    ];
    for (const [pattern, path, want] of cases) {
      assert.equal(matches(pattern, path), want, `${pattern} vs ${path}`);
    }
  });
});

describe('CODEOWNERS: lines', () => {
  it('handles a BOM, CRLF, comments and escaped spaces', () => {
    const { rules, skipped } = parseCodeowners('\uFEFF* @a\r\n\r\n  # note\r\n\\#file @a\r\nMy\\ Docs/ @b # why\r\n');
    assert.deepEqual(rules, [
      { line: 1, pattern: '*', owners: ['@a'] },
      { line: 5, pattern: 'My\\ Docs/', owners: ['@b'] },
    ]);
    assert.deepEqual(skipped, []);
  });

  it('splits on ASCII spaces and tabs only, as git does', () => {
    const { rules, skipped } = parseCodeowners('my\u00a0file @a\nx\t@b\n');
    assert.deepEqual(rules, [
      { line: 1, pattern: 'my\u00a0file', owners: ['@a'] },
      { line: 2, pattern: 'x', owners: ['@b'] },
    ]);
    assert.deepEqual(skipped, []);
  });

  it('skips invalid lines with a fixed reason', () => {
    const { rules, skipped } = parseCodeowners([
      '!keep.js @a',
      'file[0-9].js @a',
      '// @a',
      `${'x'.repeat(257)} @a`,
      '*.py alice',
      '*.py @a @acme/team/extra',
      `*.py ${'a'.repeat(300)}@example.com`,
      `${'x'.repeat(256)} @a`,
      'a\\[1\\] @a',
    ].join('\n'));
    const owner = 'owner is not @user, @org/team or an email';
    assert.deepEqual(skipped, [
      { line: 1, reason: 'negation is not supported' },
      { line: 2, reason: 'character ranges are not supported' },
      { line: 3, reason: 'empty pattern' },
      { line: 4, reason: 'pattern over 256 characters' },
      { line: 5, reason: owner },
      { line: 6, reason: owner },
      { line: 7, reason: owner },
    ]);
    assert.deepEqual(rules.map((r) => r.line), [8, 9]);
  });

  it('records at most 200 skipped lines', () => {
    assert.equal(parseCodeowners('!a\n'.repeat(500)).skipped.length, 200);
  });
});

describe('CODEOWNERS: file counts', () => {
  const { rules } = parseCodeowners('* @a\n*.sql @b\n/gen/\nnever/ @c');
  const tracked = ['a.ts', 'db/x.sql', 'gen/y.sql', 'z'];

  it('counts each file once, for its owning rule', () => {
    assert.deepEqual(ruleFileCounts(rules, tracked, 5000), { counts: [2, 1, 1, 0], counted: 4, stopped: false });
  });

  it('stops at the deadline', () => {
    let clock = 0;
    const result = ruleFileCounts(rules, tracked, 5000, () => (clock += 2000));
    assert.equal(result.stopped, true);
    assert.equal(result.counted, 2);
  });
});

describe('CODEOWNERS: hostile patterns', () => {
  const paths: string[] = [];
  for (let i = 0; i < 25_000; i++) paths.push(`aaaaaaaa/aaaaaaaaaaaa/d${i % 50}/${'a'.repeat(20)}${i}`);
  paths.push('a'.repeat(100));

  for (const pattern of ['*a*a*a*a*a*a*b', '**/**/**/**/**/**/**/**/x', '**/a*a*a*b/**/a*a*a*b/**/c']) {
    it(`matches ${pattern} over 25,001 paths in under 100 ms`, () => {
      const rules = [{ pattern }];
      // CPU time of this test process: other suites running at once do not count.
      const started = process.cpuUsage();
      const { counted } = ruleFileCounts(rules, paths, 60_000);
      const { user, system } = process.cpuUsage(started);
      const elapsed = (user + system) / 1000;
      assert.equal(counted, paths.length);
      assert.ok(elapsed < 100, `${elapsed.toFixed(0)} ms`);
    });
  }
});
