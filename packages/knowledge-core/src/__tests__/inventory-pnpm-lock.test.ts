import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extract, lines } from './_inventory-repo.js';

const L = 'lock pnpm-lock.yaml';

const root = {
  dependencies: { alpha: '^1.0.0', 'isbn-v2': 'npm:@acme/isbn@^2.0.0' },
  devDependencies: { tool: '^1.0.0' },
};

const rows = [
  `@acme/isbn 2.0.0 direct prod registry "npm:@acme/isbn@^2.0.0" in package.json ${L} as isbn-v2`,
  `alpha 1.0.0 direct prod registry "^1.0.0" in package.json ${L}`,
  `beta 2.0.0 transitive prod registry in package.json ${L}`,
  `tool 1.0.0 direct dev registry "^1.0.0" in package.json ${L}`,
  `tool-only 1.0.0 transitive dev registry in package.json ${L}`,
];

describe('pnpm-lock.yaml', () => {
  it('v9: importers, snapshots, peer suffixes and workspace links', () => {
    const record = extract({
      'package.json': root,
      'services/fines/package.json': { name: 'fines', dependencies: { '@acme/core': 'workspace:^', alpha: '^1.0.0' } },
      'libs/core/package.json': { name: '@acme/core', version: '2.4.1' },
      'pnpm-lock.yaml': `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      alpha:
        specifier: ^1.0.0
        version: 1.0.0(beta@2.0.0)
      isbn-v2:
        specifier: npm:@acme/isbn@^2.0.0
        version: '@acme/isbn@2.0.0'
    devDependencies:
      tool:
        specifier: ^1.0.0
        version: 1.0.0
  libs/core: {}
  services/fines:
    dependencies:
      '@acme/core':
        specifier: workspace:^
        version: link:../../libs/core
      alpha:
        specifier: ^1.0.0
        version: 1.0.0(beta@2.0.0)
packages:
  '@acme/isbn@2.0.0': {resolution: {integrity: sha512-a}}
  alpha@1.0.0: {resolution: {integrity: sha512-b}}
  beta@2.0.0: {resolution: {integrity: sha512-c}}
  tool@1.0.0: {resolution: {integrity: sha512-d}}
  tool-only@1.0.0: {resolution: {integrity: sha512-e}}
snapshots:
  '@acme/isbn@2.0.0': {}
  alpha@1.0.0(beta@2.0.0):
    dependencies:
      beta: 2.0.0
  beta@2.0.0: {}
  tool@1.0.0:
    dependencies:
      beta: 2.0.0
      tool-only: 1.0.0
  tool-only@1.0.0: {}
`,
    });
    assert.deepEqual(lines(record.entries), [
      ...rows,
      `@acme/core 2.4.1 direct prod workspace "workspace:^" in services/fines/package.json ${L}`,
      `alpha 1.0.0 direct prod registry "^1.0.0" in services/fines/package.json ${L}`,
    ].sort());
    assert.deepEqual(
      record.manifests.filter((m) => m.kind === 'package.json').map((m) => m.coveredBy),
      ['pnpm-lock.yaml', 'pnpm-lock.yaml', 'pnpm-lock.yaml'],
    );
  });

  it('v6: /name@version keys, dev flags, git and directory packages', () => {
    const record = extract({
      'package.json': root,
      'pnpm-lock.yaml': `lockfileVersion: '6.0'
dependencies:
  alpha:
    specifier: ^1.0.0
    version: 1.0.0(beta@2.0.0)
  isbn-v2:
    specifier: npm:@acme/isbn@^2.0.0
    version: /@acme/isbn@2.0.0
devDependencies:
  tool:
    specifier: ^1.0.0
    version: 1.0.0
packages:
  /@acme/isbn@2.0.0:
    resolution: {integrity: sha512-a}
    dev: false
  /alpha@1.0.0(beta@2.0.0):
    resolution: {integrity: sha512-b}
    dev: false
  /beta@2.0.0:
    dev: false
  /tool@1.0.0:
    dev: true
  /tool-only@1.0.0:
    dev: true
  github.com/acme/hub/0123456:
    resolution: {tarball: https://codeload.github.com/acme/hub/tar.gz/0123456}
    name: hub
    version: 0.3.0
    dev: false
  file:libs/dir:
    resolution: {directory: libs/dir, type: directory}
    name: dir
    optional: true
    dev: false
  /private@1.0.0:
    resolution: {tarball: https://npm.acme.example/private/-/private-1.0.0.tgz}
    dev: false
`,
    });
    assert.deepEqual(lines(record.entries), [
      ...rows,
      `dir - transitive optional path in package.json ${L}`,
      `hub 0.3.0 transitive prod git in package.json ${L}`,
      `private 1.0.0 transitive prod private-registry in package.json ${L} host npm.acme.example`,
    ].sort());
  });

  it('v5.4: /name/version keys and underscore peer suffixes', () => {
    const record = extract({
      'package.json': root,
      'pnpm-lock.yaml': `lockfileVersion: 5.4
specifiers:
  alpha: ^1.0.0
  isbn-v2: npm:@acme/isbn@^2.0.0
  tool: ^1.0.0
dependencies:
  alpha: 1.0.0_beta@2.0.0
  isbn-v2: /@acme/isbn/2.0.0
devDependencies:
  tool: 1.0.0
packages:
  /@acme/isbn/2.0.0: {dev: false}
  /alpha/1.0.0_beta@2.0.0: {dev: false}
  /beta/2.0.0: {dev: false}
  /tool/1.0.0: {dev: true}
  /tool-only/1.0.0: {dev: true}
`,
    });
    assert.deepEqual(lines(record.entries), rows);
    assert.equal(record.manifests.find((m) => m.kind === 'pnpm-lock.yaml')!.lockfileVersion, '5.4');
  });

  it('reports a layout it does not know', () => {
    const record = extract({ 'package.json': root, 'pnpm-lock.yaml': "lockfileVersion: '12.0'\nprojects: {}\n" });
    assert.deepEqual(record.problems, [{ file: 'pnpm-lock.yaml', reason: 'unsupported lockfile version' }]);
    assert.equal(record.entries.length, 3);
    assert.ok(record.entries.every((e) => e.version === null && e.lockfile === null));
  });
});
