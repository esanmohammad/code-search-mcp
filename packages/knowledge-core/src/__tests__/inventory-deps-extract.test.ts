import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { scrubInventoryString } from '../inventory/scrub.js';
import { parseYarnBerry } from '../inventory/yarn-lock.js';
import { extract, lines, tempDir } from './_inventory-repo.js';

const lock = (name: string, version: string) =>
  ({ lockfileVersion: 3, packages: { '': {}, [`node_modules/${name}`]: { version } } });
const manifest = (deps: Record<string, string>) => ({ dependencies: deps });
// Built at run time so no token-shaped literal is committed.
const TOKEN = `ghp_${'a1B2'.repeat(9)}`;

describe('pairing', () => {
  it('uses the nearest lockfile that includes the manifest, else declared constraints', () => {
    const record = extract({
      'package.json': { workspaces: ['packages/**'], dependencies: { alpha: '^1' } },
      'package-lock.json': lock('alpha', '1.0.0'),
      'packages/group/member/package.json': manifest({ alpha: '^1' }),
      'packages/own/package.json': manifest({ beta: '^2' }),
      'packages/own/package-lock.json': lock('beta', '2.0.0'),
      'tools/import/package.json': manifest({ gamma: '^3' }),
      'alone/package-lock.json': lock('delta', '4.0.0'),
      'two/package.json': manifest({ eta: '^7' }),
      'two/package-lock.json': lock('eta', '7.0.0'),
      'two/yarn.lock': 'eta@^7:\n  version "7.1.0"\n',
    });
    assert.deepEqual(lines(record.entries), [
      'alpha 1.0.0 direct prod registry "^1" in package.json lock package-lock.json',
      'alpha 1.0.0 direct prod registry "^1" in packages/group/member/package.json lock package-lock.json',
      'beta 2.0.0 direct prod registry "^2" in packages/own/package.json lock packages/own/package-lock.json',
      'delta 4.0.0 ? prod registry lock alone/package-lock.json',
      'eta 7.0.0 direct prod registry "^7" in two/package.json lock two/package-lock.json',
      'eta 7.1.0 direct prod registry "^7" in two/package.json lock two/yarn.lock',
      'gamma - direct prod registry "^3" in tools/import/package.json',
    ]);
    const covered = new Map(record.manifests.map((m) => [m.path, m.coveredBy]));
    assert.equal(covered.get('tools/import/package.json'), undefined);
    assert.equal(covered.get('two/package.json'), 'two/package-lock.json');
  });

  it('reads the specs of an uncovered manifest', () => {
    const record = extract({
      'package.json': {
        dependencies: {
          a: 'npm:@acme/real@^1', b: 'workspace:*', c: 'file:../c', d: 'git+https://git.example/d.git', e: 'acme/e#v1',
          f: 'https://files.acme.example/f.tgz', g: 'latest',
        },
        devDependencies: { g: '^1' },
        peerDependencies: { h: 'npm:^2.0.0' },
      },
    });
    assert.deepEqual(lines(record.entries), [
      '@acme/real - direct prod registry "npm:@acme/real@^1" in package.json as a',
      'b - direct prod workspace "workspace:*" in package.json',
      'c - direct prod path "file:../c" in package.json',
      'd - direct prod git "git+https://git.example/d.git" in package.json',
      'e - direct prod git "acme/e#v1" in package.json',
      'f - direct prod url "https://files.acme.example/f.tgz" in package.json',
      'g - direct prod registry "latest" in package.json',
      'h - direct peer registry "npm:^2.0.0" in package.json',
    ]);
  });

  it('skips vendored and test folders and lists unsupported formats', () => {
    const record = extract({
      'node_modules/dep/package-lock.json': lock('alpha', '1.0.0'),
      'vendor/x/package.json': manifest({ a: '1' }),
      'testdata/go.mod': 'module t\n',
      'src/__fixtures__/requirements.txt': 'a==1\n',
      'build/pom.xml': '<project/>',
      'pyproject.toml': '',
      'app/App.csproj': '',
      'go.sum': 'example.org/a v1.0.0 h1:x\n',
    });
    assert.deepEqual(record.entries, []);
    assert.deepEqual(record.manifests, []);
    assert.deepEqual(record.unsupported, ['app/App.csproj', 'build/pom.xml', 'pyproject.toml']);
    assert.equal(record.state, 'ok');
    assert.match(record.commit, /^[0-9a-f]{40}$/);
  });
});

describe('safe reads', () => {
  it('reads no symlinked manifest, wherever it points', () => {
    const outside = join(tempDir(), 'secrets.json');
    writeFileSync(outside, JSON.stringify(manifest({ leaked: '1' })));
    const record = extract(
      { 'real/package.json': manifest({ alpha: '1' }) },
      { 'package.json': outside, 'inside/package.json': '../real/package.json' },
    );
    assert.deepEqual(lines(record.entries), ['alpha - direct prod registry "1" in real/package.json']);
    assert.deepEqual(record.problems, [
      { file: 'inside/package.json', reason: 'not a regular file inside the repo' },
      { file: 'package.json', reason: 'not a regular file inside the repo' },
    ]);
    assert.ok(!JSON.stringify(record).includes('leaked'));
  });
});

describe('failures and caps', () => {
  it('reports one bad file and reads the others', () => {
    const record = extract({
      'a/package.json': '{ not json',
      'b/package.json': manifest({ alpha: '1' }),
      'b/package-lock.json': '{\n  "x": 1\n<<<<<<< HEAD\n}\n',
      'c/yarn.lock': '__metadata:\n  version: 8\n a: [\n',
      'd/composer.lock': '[]',
      'e/package-lock.json': { lockfileVersion: 9 },
      'f/requirements.txt': '\uFEFFok==1\n',
    });
    assert.deepEqual(lines(record.entries), [
      'alpha - direct prod registry "1" in b/package.json',
      'ok 1 ? prod registry in f/requirements.txt',
    ]);
    assert.deepEqual(record.problems.map((p) => [p.file, p.reason]), [
      ['a/package.json', 'invalid JSON'],
      ['b/package-lock.json', 'merge conflict markers'],
      ['c/yarn.lock', 'invalid YAML'],
      ['d/composer.lock', 'invalid JSON'],
      ['e/package-lock.json', 'unsupported lockfile version'],
    ]);
    assert.equal(record.problems[1].line, 3);
  });

  it('does not read a file over 4 MB', () => {
    const record = extract({
      'package.json': manifest({ alpha: '^1' }),
      'package-lock.json': JSON.stringify(lock('alpha', '1.0.0')) + ' '.repeat(4 * 1024 * 1024),
    });
    assert.deepEqual(record.problems, [{ file: 'package-lock.json', reason: 'over 4 MB, not read' }]);
    assert.deepEqual(lines(record.entries), ['alpha - direct prod registry "^1" in package.json']);
  });

  it('stops at 1,000 manifest files', () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 1001; i++) files[`m${String(i).padStart(4, '0')}/requirements.txt`] = 'a==1\n';
    const record = extract(files);
    assert.equal(record.manifests.length, 1000);
    assert.equal(record.entries.length, 1000);
    assert.deepEqual(record.truncated, { manifests: true });
  });

  it('stops at 50,000 entries', () => {
    const record = extract({ 'requirements.txt': Array.from({ length: 50_001 }, (_, i) => `p${i}==1\n`).join('') });
    assert.equal(record.entries.length, 50_000);
    assert.deepEqual(record.truncated, { entries: true });
  });
});

describe('scrub', () => {
  it('removes credentials, queries and secrets from a string', () => {
    assert.equal(
      scrubInventoryString('git+https://user:tok3n@git.example/x.git#a1b2c3d'),
      'git+https://git.example/x.git#a1b2c3d',
    );
    assert.equal(scrubInventoryString('https://u:p@ss@git.example/x.tgz?sig=abc#frag'), 'https://git.example/x.tgz');
    assert.equal(scrubInventoryString(`^1.0 ${TOKEN}`), '^1.0 [redacted]');
    assert.equal(scrubInventoryString(`ghp_${'a1B2'.repeat(4)}\u0000${'a1B2'.repeat(5)}`), '[redacted]');
    assert.equal(scrubInventoryString('token=s3cr3tvalue'), 'token=[redacted]');
    assert.equal(scrubInventoryString('a'.repeat(300)).length, 256);
  });

  it('scrubs every stored string', () => {
    const record = extract({
      'package.json': manifest({ d: 'git+https://user:tok3n@git.example/x.git#a1b2c3d', t: TOKEN }),
      'requirements.txt': `dep @ https://user:tok3n@files.example/dep.tgz?key=${TOKEN}\n`,
    });
    const stored = JSON.stringify(record);
    assert.ok(!stored.includes('tok3n') && !stored.includes(TOKEN), stored);
    assert.deepEqual(record.entries.map((e) => e.constraint), [
      'git+https://git.example/x.git#a1b2c3d',
      '[redacted]',
      'https://files.example/dep.tgz',
    ]);
  });

  it('stores only a fixed reason and the line for a file that does not parse', () => {
    const record = extract({ 'go.mod': `module m\nrequire example.org/x https://user:tok3n@git.example ${TOKEN}\n` });
    assert.deepEqual(record.problems, [{ file: 'go.mod', reason: 'parser error', line: 2 }]);
    assert.ok(!JSON.stringify(record).includes('tok3n'));
  });
});

describe('YAML limits', () => {
  it('reads a 100,000-key map in linear time (at most 15x the time of 10,000 keys)', () => {
    const text = (n: number) => `__metadata:\n  version: 8\n${Array.from({ length: n }, (_, i) => `k${i}: 1`).join('\n')}\n`;
    // CPU time of this process, best of 3 after a warm-up: independent of machine speed and other suites.
    const cpuMs = (input: string): number => {
      let best = Infinity;
      for (let run = 0; run < 3; run++) {
        const started = process.cpuUsage();
        parseYarnBerry(input);
        const { user, system } = process.cpuUsage(started);
        best = Math.min(best, (user + system) / 1000);
      }
      return best;
    };
    const small = text(10_000);
    const large = text(100_000);
    parseYarnBerry(small);
    const tSmall = Math.max(cpuMs(small), 5);
    const tLarge = cpuMs(large);
    assert.ok(tLarge <= 15 * tSmall, `10,000 keys ${tSmall.toFixed(1)} ms, 100,000 keys ${tLarge.toFixed(1)} ms`);
    assert.deepEqual(parseYarnBerry(large).packages, []);
  });

  it('refuses an alias bomb', () => {
    let bomb = '__metadata:\n  version: 8\na0: &a0 [x, x, x, x, x, x, x, x, x, x]\n';
    for (let i = 1; i < 8; i++) bomb += `a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(', ')}]\n`;
    const record = extract({ 'yarn.lock': bomb });
    assert.deepEqual(record.problems.map((p) => p.reason), ['invalid YAML']);
  });
});
