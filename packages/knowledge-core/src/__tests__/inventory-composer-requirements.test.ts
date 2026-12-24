import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseRequirements } from '../inventory/requirements.js';
import { extract, lines } from './_inventory-repo.js';

const composerJson = {
  name: 'acme/shelf',
  version: '1.0.0',
  require: { php: '>=8.1', 'ext-json': '*', 'Acme/Alpha': '^6.4', 'acme/private': 'dev-main', 'acme/local': '*', 'acme/virtual': '^1' },
  'require-dev': { 'acme/tool': '2.x-dev' },
};

describe('composer', () => {
  it('takes prod and dev from the lockfile and direct from composer.json', () => {
    const record = extract({
      'composer.json': composerJson,
      'composer.lock': {
        packages: [
          {
            name: 'acme/alpha', version: 'v6.4.1', 'notification-url': 'https://packagist.org/downloads/',
            dist: { type: 'zip', url: 'https://api.github.com/repos/acme/alpha/zipball/abc' },
          },
          { name: 'acme/private', version: 'dev-main', source: { type: 'git', url: 'https://git.acme.example/acme/private.git' } },
          { name: 'acme/local', version: '1.0.0', dist: { type: 'path', url: '../local' } },
          { name: 'acme/deep', version: '1.0.0', dist: { type: 'zip', url: 'https://codeload.github.com/acme/deep/zip/abc' } },
        ],
        'packages-dev': [{ name: 'acme/tool', version: '2.x-dev' }],
      },
    });
    const J = 'in composer.json';
    const L = 'lock composer.lock';
    assert.deepEqual(lines(record.entries), [
      `acme/alpha v6.4.1 direct prod registry "^6.4" ${J} ${L}`,
      `acme/deep 1.0.0 transitive prod registry ${J} ${L}`,
      `acme/local 1.0.0 direct prod path "*" ${J} ${L}`,
      `acme/private dev-main direct prod private-registry "dev-main" ${J} ${L} host git.acme.example`,
      `acme/tool 2.x-dev direct dev registry "2.x-dev" ${J} ${L}`,
      `acme/virtual - direct prod registry "^1" ${J}`,
      `ext-json - direct prod platform "*" ${J}`,
      `php - direct prod platform ">=8.1" ${J}`,
    ].sort());
    assert.deepEqual(record.manifests, [
      { path: 'composer.json', kind: 'composer.json', ecosystem: 'composer', declares: 'acme/shelf', declaresVersion: '1.0.0', coveredBy: 'composer.lock' },
      { path: 'composer.lock', kind: 'composer.lock', ecosystem: 'composer', packages: 5 },
    ]);
  });

  it('reads a null packages-dev, a lockfile alone and a manifest alone', () => {
    const record = extract({
      'a/composer.lock': { packages: [{ name: 'Acme/Alpha', version: '1.0.0' }], 'packages-dev': null },
      'b/composer.json': { require: { 'acme/beta': '^2' } },
    });
    assert.deepEqual(lines(record.entries), [
      'Acme/Alpha 1.0.0 ? prod registry lock a/composer.lock',
      'acme/beta - direct prod registry "^2" in b/composer.json',
    ]);
    assert.equal(record.entries.find((e) => e.name === 'Acme/Alpha')!.key, 'acme/alpha');
  });
});

const REQUIREMENTS = `# pinned
--index-url https://pypi.acme.example/simple
--extra-index-url=https://pypi.acme.example/extra
-r base.txt
-c constraints.txt
-f https://files.acme.example/
Alpha.Kit==1.4.2  # inline comment
beta_pkg[extra,other]>=2.0,<3 ; python_version >= "3.9"
gamma
delta==1.*
epsilon===2.0
zeta==3.1.0 \\
    --hash=sha256:aaaa \\
    --hash=sha256:bbbb
eta >= 1.0, \\
    < 2.0
-e git+https://git.example/acme/editable.git@v1#egg=editable
-e .
theta @ https://files.acme.example/theta-1.0.tar.gz
iota @ git+ssh://git@git.example/acme/iota.git
not a requirement line
./local_pkg
`;

describe('requirements', () => {
  it('reads pins, ranges, extras, markers, continuations and URLs', () => {
    assert.deepEqual(
      parseRequirements(REQUIREMENTS, 'requirements.txt').map((r) => `${r.name} ${r.version ?? '-'} ${r.constraint ?? '-'} ${r.source}`),
      [
        'Alpha.Kit 1.4.2 - registry',
        'beta_pkg - >=2.0,<3 registry',
        'gamma - - registry',
        'delta - ==1.* registry',
        'epsilon 2.0 - registry',
        'zeta 3.1.0 - registry',
        'eta - >= 1.0,     < 2.0 registry',
        'editable - git+https://git.example/acme/editable.git@v1#egg=editable git',
        'theta - https://files.acme.example/theta-1.0.tar.gz url',
        'iota - git+ssh://git@git.example/acme/iota.git git',
      ],
    );
  });

  it('takes dev from the file name and reads requirements/ folders', () => {
    const record = extract({
      'requirements-dev.txt': 'Alpha.Kit==1.0\n',
      'requirements/prod.txt': 'beta==2.0\n',
      'requirements/test.txt': 'gamma>=1\n',
      'notes.txt': 'delta==1\n',
    });
    assert.deepEqual(lines(record.entries), [
      'Alpha.Kit 1.0 ? dev registry in requirements-dev.txt',
      'beta 2.0 ? prod registry in requirements/prod.txt',
      'gamma - ? dev registry ">=1" in requirements/test.txt',
    ]);
    assert.equal(record.entries.find((e) => e.name === 'Alpha.Kit')!.key, 'alpha-kit');
  });
});
