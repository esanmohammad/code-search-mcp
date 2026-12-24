/**
 * The file prefilter of a structural search: translateCandidates and
 * filterAtoms without a server, and ZoektGrep.candidates against a real
 * zoekt-webserver (skipped, with the reason, when the binaries are not found).
 * The request it sends and its errors are in zoekt-client.test.ts.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  InvalidPathGlobError, NOT_INDEXED_PLACEHOLDER, RepoNotIndexedError, UnknownLanguageError, ZoektGrep,
  filterAtoms, resolveLanguages, translateCandidates,
  type CandidateQuery, type CandidateResult,
} from '../zoekt/index.js';
import { ZOEKT_SKIP_REASON, git, zoektFixture } from './_zoekt.js';

const HEAD = { branch: { pattern: 'HEAD', exact: true } };
const NO_PLACEHOLDER = { not: { regexp: { regexp: NOT_INDEXED_PLACEHOLDER, caseSensitive: true, content: true } } };

describe('translateCandidates', () => {
  it('ANDs every literal as a case-sensitive substring, then the languages, the case-insensitive paths, HEAD and no placeholder', () => {
    const t = translateCandidates({ literals: ['errors', 'New'], languages: ['TypeScript', 'TSX'], paths: ['src/'] });
    assert.deepEqual(t.query, {
      and: [
        { substring: { pattern: 'errors', caseSensitive: true, content: true } },
        { substring: { pattern: 'New', caseSensitive: true, content: true } },
        { or: [{ language: 'TypeScript' }, { language: 'TSX' }] },
        { regexp: { regexp: '\\A(?:src)/(?s:.)*\\z', caseSensitive: false, fileName: true } },
        HEAD,
        NO_PLACEHOLDER,
      ],
    });
    assert.deepEqual([t.languages, t.contextLines], [['TypeScript', 'TSX'], 0]);
  });

  it('has no content atom without a literal', () => {
    assert.deepEqual(translateCandidates({ literals: [], languages: ['go'] }).query, { and: [{ language: 'Go' }, HEAD, NO_PLACEHOLDER] });
  });

  it('any of the extensions, as a case-sensitive file-name regex after the literals', () => {
    assert.deepEqual(translateCandidates({ literals: ['x'], extensions: ['.ts', '.c++', '.ts'] }).query, {
      and: [
        { substring: { pattern: 'x', caseSensitive: true, content: true } },
        { regexp: { regexp: '(?:\\.ts|\\.c\\+\\+)\\z', caseSensitive: true, fileName: true } },
        HEAD,
        NO_PLACEHOLDER,
      ],
    });
  });

  it('throws on a bad path glob and on languages that are all unknown', () => {
    assert.throws(() => translateCandidates({ literals: ['x'], paths: ['[a'] }), InvalidPathGlobError);
    assert.throws(() => translateCandidates({ literals: ['x'], languages: ['nope'] }), UnknownLanguageError);
  });

  it('knows the languages a structural search asks for by the names Zoekt stores', () => {
    const names = ['Go', 'TypeScript', 'TSX', 'JavaScript', 'PHP', 'Python', 'Java', 'Kotlin', 'C#', 'Rust', 'Ruby', 'Scala', 'Swift', 'C', 'C++', 'Shell', 'Lua', 'Elixir', 'Haskell', 'Dart', 'Nix', 'Solidity', 'HTML', 'CSS', 'JSON', 'YAML', 'HCL'];
    assert.deepEqual(resolveLanguages(names), { names, unknown: [] });
  });
});

describe('filterAtoms', () => {
  it('is HEAD and no placeholder alone; path globs are case-sensitive only when asked', () => {
    assert.deepEqual(filterAtoms({}), { atoms: [HEAD, NO_PLACEHOLDER], languages: [], unknownLanguages: [] });
    for (const pathsCaseSensitive of [false, true]) {
      assert.deepEqual(filterAtoms({ paths: ['src/'], pathsCaseSensitive }).atoms[0], { regexp: { regexp: '\\A(?:src)/(?s:.)*\\z', caseSensitive: pathsCaseSensitive, fileName: true } });
    }
    assert.deepEqual(filterAtoms({ paths: ['src/', '.'] }).atoms, [HEAD, NO_PLACEHOLDER]);
  });
});

describe('ZoektGrep.candidates on a real zoekt-webserver', { skip: ZOEKT_SKIP_REASON }, () => {
  let fx: Awaited<ReturnType<typeof zoektFixture>>;
  let grep: ZoektGrep;
  const find = (q: CandidateQuery, maxFiles = 100) => grep.candidates(q, { maxFiles });
  const where = (r: CandidateResult) => r.files.map((f) => `${f.repo}/${f.path}`).sort();
  const call = 'package a\n\nvar e = errors.New("x")\n';

  before(async () => {
    fx = await zoektFixture([
      {
        folder: 'alpha',
        origin: 'https://github.com/acme/alpha.git',
        files: {
          // Many matching lines: the answer must not be bounded by a match count.
          'many.go': 'errors.New\n'.repeat(500),
          'a.go': call,
          'Src/b.go': call,
          'one-literal.go': 'package a // errors\n',
          'other-case.go': 'package a // ERRORS new\n',
          'app.ts': 'const errors = New;\n',
          'view.tsx': 'const errors = New;\n',
          'skipped.go': Buffer.from('errors New\0'),
        },
      },
      { folder: 'beta', files: { 'c.go': call, 'none.go': 'package b\n' } },
      {
        folder: 'gamma',
        files: {
          // The index names these "JSON with Comments" and "Hack", not JSON and PHP.
          'tsconfig.json': '{\n  // shelfMark\n  "shelfMark": true\n}\n',
          'plain.json': '{"shelfMark": true}\n',
          'hack.php': '<?hh\nshelfMark($a);\n',
          'plain.php': '<?php\nshelfMark($a);\n',
          'Upper.JSON': '{"shelfMark": true}\n',
          'not.json.txt': 'shelfMark\n',
        },
      },
    ]);
    grep = new ZoektGrep({ addr: fx.addr });
  });
  after(async () => { grep?.close(); await fx?.cleanup(); });

  it('returns every file holding all the literals, case included, with its repo folder, language and commit', async () => {
    const r = await find({ literals: ['errors', 'New'], languages: ['go'] });
    assert.deepEqual(where(r), ['alpha/Src/b.go', 'alpha/a.go', 'alpha/many.go', 'beta/c.go']);
    assert.deepEqual([r.totalFiles, r.shardsSkipped], [4, 0]);
    const commit = git(`${fx.root}/beta`, 'rev-parse', 'HEAD').trim();
    assert.deepEqual(r.files.find((f) => f.repo === 'beta'), { repo: 'beta', path: 'c.go', language: 'Go', commit });
    assert.deepEqual(await find({ literals: ['errors', 'New'], languages: ['go'] }), r, 'the same order every time');
  });

  it('narrows by repos, languages and case-insensitive paths', async () => {
    assert.deepEqual(where(await find({ literals: ['errors'], repos: ['beta'] })), ['beta/c.go']);
    assert.deepEqual(where(await find({ literals: ['errors'], languages: ['TypeScript', 'TSX'] })), ['alpha/app.ts', 'alpha/view.tsx']);
    assert.deepEqual(where(await find({ literals: ['errors'], paths: ['src/'] })), ['alpha/Src/b.go']);
  });

  it('narrows by extension whatever language name the index guessed', async () => {
    assert.deepEqual(where(await find({ literals: ['shelfMark'], languages: ['JSON'] })), ['gamma/Upper.JSON', 'gamma/plain.json']);
    assert.deepEqual(where(await find({ literals: ['shelfMark'], languages: ['PHP'] })), ['gamma/plain.php']);
    assert.deepEqual(where(await find({ literals: ['shelfMark'], extensions: ['.json'] })), ['gamma/plain.json', 'gamma/tsconfig.json']);
    assert.deepEqual(where(await find({ literals: [], extensions: ['.php'], repos: ['gamma'] })), ['gamma/hack.php', 'gamma/plain.php']);
  });

  it('without a literal returns every file of the languages in the repos', async () => {
    const r = await find({ literals: [], languages: ['go'], repos: ['beta'] });
    assert.deepEqual(where(r), ['beta/c.go', 'beta/none.go']);
    assert.equal(r.totalFiles, 2);
  });

  it('returns at most maxFiles files and counts them all', async () => {
    const all = await find({ literals: ['errors', 'New'], languages: ['go'] });
    const two = await find({ literals: ['errors', 'New'], languages: ['go'] }, 2);
    assert.deepEqual([two.files.length, two.totalFiles], [2, 4]);
    for (const f of two.files) assert.ok(all.files.some((x) => x.repo === f.repo && x.path === f.path));
  });

  it('counts every file whatever the match cap, and refuses a repo Zoekt has not indexed', async () => {
    const small = new ZoektGrep({ addr: fx.addr, maxMatches: 1 });
    try {
      const r = await small.candidates({ literals: ['errors'] }, { maxFiles: 100 });
      assert.deepEqual([r.totalFiles, r.files.length, r.shardsSkipped], [7, 7, 0]);
    } finally {
      small.close();
    }
    await assert.rejects(find({ literals: ['errors'], repos: ['gone'] }), RepoNotIndexedError);
  });
});
