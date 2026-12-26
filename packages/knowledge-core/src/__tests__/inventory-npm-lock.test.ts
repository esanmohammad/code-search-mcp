import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extract, lines } from './_inventory-repo.js';

const reg = (name: string, version: string) =>
  `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`;

const V3 = {
  'package.json': {
    name: 'shelf', version: '1.0.0', workspaces: ['packages/*'],
    dependencies: { alpha: '^1.0.0', 'beta-v2': 'npm:@acme/beta@^2.0.0', gitdep: 'git+https://git.example/acme/gitdep.git' },
    devDependencies: { tool: '^3.0.0' },
  },
  'packages/api/package.json': {
    name: '@acme/api', version: '0.2.0',
    dependencies: { alpha: '^2.0.0', '@acme/core': '*', local: 'file:../../local' },
    peerDependencies: { peer: '^1.0.0' },
    optionalDependencies: { opt: '1.0.0' },
  },
  'packages/core/package.json': { name: '@acme/core', version: '0.3.0', dependencies: { late: '^1.0.0' } },
  'package-lock.json': {
    name: 'shelf', lockfileVersion: 3,
    packages: {
      '': { name: 'shelf' },
      'packages/api': { name: '@acme/api', version: '0.2.0' },
      'packages/core': { name: '@acme/core', version: '0.3.0' },
      local: { name: 'local', version: '0.0.1' },
      'node_modules/@acme/api': { resolved: 'packages/api', link: true },
      'node_modules/@acme/core': { resolved: 'packages/core', link: true },
      'node_modules/local': { resolved: 'local', link: true },
      'node_modules/alpha': { version: '1.4.0', resolved: reg('alpha', '1.4.0') },
      'packages/api/node_modules/alpha': { version: '2.0.0', resolved: reg('alpha', '2.0.0') },
      'node_modules/beta-v2': { name: '@acme/beta', version: '2.1.0', resolved: 'https://npm.acme.example/@acme/beta/-/beta-2.1.0.tgz' },
      'node_modules/gitdep': { version: '0.1.0', resolved: 'git+ssh://git@git.example/acme/gitdep.git#0123456789abcdef0123456789abcdef01234567' },
      'node_modules/tool': { version: '3.0.0', resolved: reg('tool', '3.0.0'), dev: true },
      'node_modules/peer': { version: '1.0.0', resolved: reg('peer', '1.0.0'), peer: true },
      'node_modules/opt': { version: '1.0.0', resolved: reg('opt', '1.0.0'), optional: true },
      'node_modules/shared': { version: '5.0.0', resolved: reg('shared', '5.0.0'), devOptional: true },
      'node_modules/tool/node_modules/shared': { version: '5.0.0', resolved: reg('shared', '5.0.0') },
      'node_modules/opt/node_modules/shared': { version: '5.0.0', resolved: reg('shared', '5.0.0'), dev: true },
    },
  },
};

describe('package-lock v2/v3', () => {
  it('pairs workspaces, follows links and counts nested copies', () => {
    const record = extract({ ...V3, 'local/package.json': { name: 'local', version: '0.0.1' } });
    const L = 'lock package-lock.json';
    assert.deepEqual(lines(record.entries), [
      `@acme/beta 2.1.0 direct prod private-registry "npm:@acme/beta@^2.0.0" in package.json ${L} as beta-v2 host npm.acme.example`,
      `@acme/core 0.3.0 direct prod workspace "*" in packages/api/package.json ${L}`,
      `alpha 1.4.0 direct prod registry "^1.0.0" in package.json ${L}`,
      `alpha 2.0.0 direct prod registry "^2.0.0" in packages/api/package.json ${L}`,
      // Behind the manifest: the lockfile has no `late`.
      `late - direct prod registry "^1.0.0" in packages/core/package.json ${L}`,
      `local - direct prod path "file:../../local" in packages/api/package.json ${L}`,
      `gitdep 0.1.0 direct prod git "git+https://git.example/acme/gitdep.git" in package.json ${L}`,
      `opt 1.0.0 direct optional registry "1.0.0" in packages/api/package.json ${L}`,
      `peer 1.0.0 direct peer registry "^1.0.0" in packages/api/package.json ${L}`,
      `shared 5.0.0 transitive prod registry in package.json ${L} x3`,
      `tool 3.0.0 direct dev registry "^3.0.0" in package.json ${L}`,
    ].sort());
    assert.deepEqual(record.manifests.map((m) => [m.path, m.coveredBy, m.lockfileVersion, m.packages]), [
      ['local/package.json', 'package-lock.json', undefined, undefined],
      ['package-lock.json', undefined, '3', 8],
      ['package.json', 'package-lock.json', undefined, undefined],
      ['packages/api/package.json', 'package-lock.json', undefined, undefined],
      ['packages/core/package.json', 'package-lock.json', undefined, undefined],
    ]);
    assert.deepEqual(record.problems, []);
  });

  it('reads npm-shrinkwrap.json the same way', () => {
    const record = extract({
      'package.json': { dependencies: { alpha: '1' } },
      'npm-shrinkwrap.json': { lockfileVersion: 2, packages: { '': {}, 'node_modules/alpha': { version: '1.0.0' } } },
    });
    assert.deepEqual(lines(record.entries), ['alpha 1.0.0 direct prod registry "1" in package.json lock npm-shrinkwrap.json']);
    assert.equal(record.manifests[0].kind, 'npm-shrinkwrap.json');
  });
});

describe('package-lock v1', () => {
  it('walks nested dependencies, aliases, git versions and flags', () => {
    const record = extract({
      'package.json': {
        dependencies: { alpha: '^1.0.0', 'b2': 'npm:beta@^2.0.0', gitdep: 'github:acme/gitdep' },
        devDependencies: { tool: '1.0.0' },
      },
      'package-lock.json': {
        lockfileVersion: 1,
        dependencies: {
          alpha: {
            version: '1.0.0', resolved: reg('alpha', '1.0.0'),
            dependencies: { nested: { version: '0.1.0', resolved: reg('nested', '0.1.0') } },
          },
          b2: { version: 'npm:beta@2.0.0', resolved: reg('beta', '2.0.0') },
          gitdep: { version: 'github:acme/gitdep#0123456' },
          tool: { version: '1.0.0', dev: true },
          extra: { version: '1.0.0', optional: true },
        },
      },
    });
    const L = 'lock package-lock.json';
    assert.deepEqual(lines(record.entries), [
      `alpha 1.0.0 direct prod registry "^1.0.0" in package.json ${L}`,
      `beta 2.0.0 direct prod registry "npm:beta@^2.0.0" in package.json ${L} as b2`,
      `extra 1.0.0 transitive optional registry in package.json ${L}`,
      `gitdep github:acme/gitdep#0123456 direct prod git "github:acme/gitdep" in package.json ${L}`,
      `nested 0.1.0 transitive prod registry in package.json ${L}`,
      `tool 1.0.0 direct dev registry "1.0.0" in package.json ${L}`,
    ]);
  });
});

describe('npm aliases of an installed name@version', () => {
  // `shelf-ui` asks for isbn-kit under its own name, `loan-ui` under an alias.
  const manifest = { dependencies: { 'isbn-kit': '^4.0.0', 'loan-ui': '1.0.0' } };
  const want = [
    'isbn-kit 4.2.3 direct prod registry "^4.0.0" in package.json lock package-lock.json x2',
    'loan-ui 1.0.0 direct prod registry "1.0.0" in package.json lock package-lock.json',
  ];

  it('v3: one entry per name@version, under its own name', () => {
    const record = extract({
      'package.json': manifest,
      'package-lock.json': {
        lockfileVersion: 3,
        packages: {
          '': {},
          'node_modules/isbn-kit': { version: '4.2.3', resolved: reg('isbn-kit', '4.2.3') },
          'node_modules/isbn-kit-cjs': { name: 'isbn-kit', version: '4.2.3', resolved: reg('isbn-kit', '4.2.3') },
          'node_modules/loan-ui': { version: '1.0.0', resolved: reg('loan-ui', '1.0.0') },
        },
      },
    });
    assert.deepEqual(lines(record.entries), want);
    assert.equal(record.manifests.find((m) => m.path === 'package-lock.json')?.packages, 2);
  });

  it('v1: one entry per name@version, under its own name', () => {
    const record = extract({
      'package.json': manifest,
      'package-lock.json': {
        lockfileVersion: 1,
        dependencies: {
          'isbn-kit': { version: '4.2.3', resolved: reg('isbn-kit', '4.2.3') },
          'isbn-kit-cjs': { version: 'npm:isbn-kit@4.2.3', resolved: reg('isbn-kit', '4.2.3') },
          'loan-ui': { version: '1.0.0', resolved: reg('loan-ui', '1.0.0') },
        },
      },
    });
    assert.deepEqual(lines(record.entries), want);
  });

  const installed = { version: '4.2.3', resolved: reg('isbn-kit', '4.2.3') };
  const underAlias = { name: 'isbn-kit', ...installed };
  /** The entry lines of a v3 lockfile for a repo declaring `dependencies`. */
  const v3 = (dependencies: Record<string, string>, packages: Record<string, unknown>) => lines(extract({
    'package.json': { dependencies },
    'package-lock.json': { lockfileVersion: 3, packages: { '': {}, ...packages } },
  }).entries);

  it('an undeclared name@version installed under its own name has no alias, whichever comes first', () => {
    const own = { 'node_modules/loan-ui/node_modules/isbn-kit': installed };
    const alias = { 'node_modules/isbn-kit-cjs': underAlias };
    for (const packages of [{ ...own, ...alias }, { ...alias, ...own }]) {
      assert.deepEqual(v3({}, packages), [
        'isbn-kit 4.2.3 transitive prod registry in package.json lock package-lock.json x2',
      ]);
    }
  });

  it('installed under an alias only, it keeps the alias', () => {
    assert.deepEqual(v3({}, { 'node_modules/isbn-kit-cjs': underAlias }), [
      'isbn-kit 4.2.3 transitive prod registry in package.json lock package-lock.json as isbn-kit-cjs',
    ]);
  });

  it('a declaration by alias keeps it next to an install under the own name', () => {
    assert.deepEqual(v3({ 'isbn-kit-cjs': 'npm:isbn-kit@^4.0.0' }, {
      'node_modules/isbn-kit-cjs': underAlias,
      'node_modules/loan-ui/node_modules/isbn-kit': installed,
    }), [
      'isbn-kit 4.2.3 direct prod registry "npm:isbn-kit@^4.0.0" in package.json lock package-lock.json as isbn-kit-cjs x2',
    ]);
  });
});
