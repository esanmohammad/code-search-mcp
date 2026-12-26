import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ruleFileCounts } from '../inventory/codeowners.js';
import { computeDrift, extractOwners } from '../inventory/owners-extract.js';

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'owners-'));
  dirs.push(dir);
  return dir;
};

/** A committed repo holding `files`, then `links` (path -> target). */
function repo(files: Record<string, string>, links: Record<string, string> = {}) {
  const dir = tempDir();
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf-8',
    });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    symlinkSync(target, join(dir, path));
  }
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'init', '--allow-empty');
  return { dir, tracked: git('ls-files', '-z').split('\0').filter(Boolean), head: git('rev-parse', 'HEAD').trim() };
}

const catalog = (name: string, owner?: string, kind = 'Component') =>
  `apiVersion: backstage.io/v1alpha1\nkind: ${kind}\nmetadata:\n  name: ${name}\nspec:\n${owner ? `  owner: '${owner}'` : '  type: service'}\n`;

describe('extractOwners', () => {
  it('uses the first CODEOWNERS location and counts files per rule', () => {
    const r = repo({
      '.github/CODEOWNERS': '* @acme/core\n*.sql @acme/records\n!x @a\n',
      'CODEOWNERS': '* @other\n',
      'docs/CODEOWNERS': '* @third\n',
      'db/a.sql': '',
      'src/a.ts': '',
      'catalog-info.yaml': catalog('shelf', 'core'),
      'services/loans/catalog-info.yml': catalog('loans', 'circulation'),
      'node_modules/dep/catalog-info.yaml': catalog('vendored', 'x'),
      'test/fixtures/catalog-info.yaml': catalog('fixture', 'x'),
    });
    const record = extractOwners(r.dir, r.tracked);
    assert.equal(record.version, 2);
    assert.equal(record.state, 'ok');
    assert.equal(record.commit, r.head);
    assert.ok(!Number.isNaN(Date.parse(record.commitDate)));
    assert.equal(record.trackedFiles, r.tracked.length);
    assert.deepEqual(record.codeowners, {
      file: '.github/CODEOWNERS',
      ignored: ['CODEOWNERS', 'docs/CODEOWNERS'],
      rules: [
        { line: 1, pattern: '*', owners: ['@acme/core'], files: r.tracked.length - 1 },
        { line: 2, pattern: '*.sql', owners: ['@acme/records'], files: 1 },
      ],
      skipped: [{ line: 3, reason: 'negation is not supported' }],
    });
    assert.deepEqual(record.catalog.map((c) => c.path), ['catalog-info.yaml', 'services/loans/catalog-info.yml']);
    assert.equal(record.catalogTruncated, undefined);
  });

  it('keeps wildcard patterns intact and has no codeowners without the file', () => {
    const r = repo({ 'docs/CODEOWNERS': 'a?c/**/*.md @a\n' });
    assert.equal(extractOwners(r.dir, r.tracked).codeowners?.rules[0].pattern, 'a?c/**/*.md');
    const none = repo({ 'a.ts': '' });
    assert.equal(extractOwners(none.dir, none.tracked).codeowners, null);
  });

  it('loads no rules from a CODEOWNERS file of 3 MB or more', () => {
    const line = '* @a\n';
    const r = repo({ CODEOWNERS: line.repeat(Math.ceil((3 * 1024 * 1024) / line.length)) });
    const { codeowners } = extractOwners(r.dir, r.tracked);
    assert.equal(codeowners?.tooLarge, true);
    assert.deepEqual(codeowners?.rules, []);
  });

  it('counts files against the scrubbed patterns it stores', () => {
    const r = repo({
      CODEOWNERS: '* @acme/core\n/cfg/token=abcd1234/ @acme/ops\n',
      'cfg/token=abcd1234/a.txt': '',
      'cfg/b.txt': '',
    });
    const rules = extractOwners(r.dir, r.tracked).codeowners!.rules;
    assert.equal(rules[1].pattern, '/cfg/token=[redacted]');
    // What the query side computes from the stored rules is what was stored.
    assert.deepEqual(rules.map((rule) => rule.files), ruleFileCounts(rules, r.tracked, 60_000).counts);
  });

  it('drops the counts when counting passes its budget', () => {
    const r = repo({ CODEOWNERS: '* @a\n', 'a.ts': '', 'b.ts': '' });
    let clock = 0;
    const { codeowners } = extractOwners(r.dir, r.tracked, { now: () => (clock += 6000) });
    assert.equal(codeowners?.countsStopped, true);
    assert.deepEqual(codeowners?.rules.map((rule) => rule.files), [null]);
  });

  it('reads no catalog file over 1 MB and at most 200 files', () => {
    const files: Record<string, string> = {
      'big/catalog-info.yaml': catalog('big', 'a') + '#'.repeat(1024 * 1024),
    };
    for (let i = 100; i < 300; i++) files[`s${i}/catalog-info.yaml`] = catalog(`s${i}`, 'a');
    const r = repo(files);
    const record = extractOwners(r.dir, r.tracked);
    assert.equal(record.catalog.length, 200);
    assert.equal(record.catalogTruncated, true);
    assert.deepEqual(record.catalog[0].problems, [{ doc: 0, reason: 'over 1 MB, not read' }]);
  });

  it('reads nothing through a symlink, inside the repo or out of it', () => {
    const outside = tempDir();
    writeFileSync(join(outside, 'owners'), '* @outsider\n');
    writeFileSync(join(outside, 'catalog.yaml'), catalog('outsider', 'x'));
    const unreadable = 'not a regular file inside the repo';
    for (const target of [join(outside, 'owners'), '../real-owners']) {
      const r = repo(
        { 'real-owners': '* @a\n', 'real.yaml': catalog('a', 'x'), CODEOWNERS: '* @root\n' },
        {
          '.github/CODEOWNERS': target,
          'catalog-info.yaml': 'real.yaml',
          'out/catalog-info.yaml': join(outside, 'catalog.yaml'),
        },
      );
      const record = extractOwners(r.dir, r.tracked);
      assert.deepEqual(record.codeowners, {
        file: '.github/CODEOWNERS',
        ignored: ['CODEOWNERS'],
        rules: [],
        skipped: [],
        problem: unreadable,
      });
      assert.deepEqual(record.catalog, [
        { path: 'catalog-info.yaml', entities: [], problems: [{ doc: 0, reason: unreadable }] },
        { path: 'out/catalog-info.yaml', entities: [], problems: [{ doc: 0, reason: unreadable }] },
      ]);
    }
  });
});

describe('computeDrift', () => {
  const statuses = (files: Record<string, string>) => {
    const r = repo(files);
    return computeDrift(extractOwners(r.dir, r.tracked)).map((d) => [d.entityName, d.status]);
  };

  it('gives each status', () => {
    const r = repo({
      CODEOWNERS: '/same/ @acme/Circulation @abyron\n/differs/ @acme/desk\n/mail/ team@example.com\n/none/\n/blank/ @a\n',
      'same/catalog-info.yaml': catalog('same', 'group:default/circulation'),
      'differs/catalog-info.yaml': catalog('differs', 'circulation'),
      'mail/catalog-info.yaml': catalog('mail', 'team'),
      'none/catalog-info.yaml': catalog('none', 'circulation'),
      'blank/catalog-info.yaml': `${catalog('blank')}---\n${catalog('templated', '${{ values.owner }}', 'API')}`,
      'free/catalog-info.yaml': `${catalog('free', 'circulation')}---\n${catalog('nobody')}---\n${catalog('g', 'x', 'Group')}`,
    });
    const rows = computeDrift(extractOwners(r.dir, r.tracked));
    assert.deepEqual(rows.map((d) => [d.entityName, d.status]), [
      ['blank', 'codeowners-only'],
      ['templated', 'codeowners-only'],
      ['differs', 'differs'],
      ['free', 'catalog-only'],
      ['mail', 'differs'],
      ['none', 'no-owners'],
      ['same', 'same'],
    ]);
    assert.deepEqual(rows[6], {
      catalogFile: 'same/catalog-info.yaml',
      entityKind: 'Component',
      entityName: 'same',
      catalogOwner: 'group:default/circulation',
      codeownersLine: 1,
      codeownersOwners: ['@acme/Circulation', '@abyron'],
      status: 'same',
    });
  });

  it('compares a user owner with a @login and ignores a repo without catalog files', () => {
    assert.deepEqual(statuses({ CODEOWNERS: '* @ABYRON\n', 'catalog-info.yaml': catalog('a', 'user:abyron') }), [['a', 'same']]);
    assert.deepEqual(statuses({ CODEOWNERS: '* @a\n' }), []);
  });

  it('compares kinds case-insensitively, as the catalog does', () => {
    assert.deepEqual(statuses({
      CODEOWNERS: '* @acme/core\n',
      'catalog-info.yaml': `${catalog('a', 'core', 'component')}---\n${catalog('b', 'desk', 'api')}---\n${catalog('g', 'x', 'group')}`,
    }), [['a', 'same'], ['b', 'differs']]);
  });

  it('is catalog-only without a usable CODEOWNERS file', () => {
    assert.deepEqual(statuses({ 'catalog-info.yaml': catalog('a', 'x') }), [['a', 'catalog-only']]);
  });
});
