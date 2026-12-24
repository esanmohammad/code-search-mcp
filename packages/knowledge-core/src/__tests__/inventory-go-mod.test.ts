import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseGoMod, parseGoWork } from '../inventory/go-mod.js';
import { extract, line, lines } from './_inventory-repo.js';

const GO_MOD = `// the loans service
module example.org/acme/loans

go 1.22.0

toolchain go1.22.3

require example.org/acme/single v1.0.0

require (
	example.org/acme/direct v1.2.3 // pinned
	"example.org/acme/quoted" v0.4.0
	example.org/acme/indirect v2.0.0+incompatible // indirect
	example.org/x/pseudo v0.0.0-20240101000000-abcdefabcdef // indirect; test only
)

replace example.org/acme/direct => example.org/acme/direct-fork v1.2.4

replace (
	example.org/acme/single v1.0.0 => ../single
	example.org/acme/quoted v9.9.9 => example.org/acme/never v1.0.0
)

exclude example.org/acme/direct v1.0.0
retract (
	v1.0.1
)
godebug default=go1.21
`;

describe('parseGoMod', () => {
  it('reads require, replace and the go version, and ignores the rest', () => {
    const mod = parseGoMod(GO_MOD);
    assert.equal(mod.module, 'example.org/acme/loans');
    assert.equal(mod.goVersion, '1.22.0');
    assert.deepEqual(mod.requires.map((r) => `${r.name} ${r.version}${r.indirect ? ' indirect' : ''}`), [
      'example.org/acme/single v1.0.0',
      'example.org/acme/direct v1.2.3',
      'example.org/acme/quoted v0.4.0',
      'example.org/acme/indirect v2.0.0+incompatible indirect',
      'example.org/x/pseudo v0.0.0-20240101000000-abcdefabcdef indirect',
    ]);
    assert.deepEqual(mod.replaces, [
      { old: 'example.org/acme/direct', new: 'example.org/acme/direct-fork', newVersion: 'v1.2.4' },
      { old: 'example.org/acme/single', oldVersion: 'v1.0.0', new: '../single' },
      { old: 'example.org/acme/quoted', oldVersion: 'v9.9.9', new: 'example.org/acme/never', newVersion: 'v1.0.0' },
    ]);
  });

  it('reads go.work use and replace', () => {
    const work = parseGoWork('go 1.22\n\nuse (\n\t./services/a\n\t./services/b\n)\nuse ./tools\nreplace example.org/a => ./a\n');
    assert.deepEqual(work, {
      use: ['./services/a', './services/b', './tools'],
      replaces: [{ old: 'example.org/a', new: './a' }],
    });
  });

  it('refuses a malformed directive with its line number', () => {
    assert.throws(() => parseGoMod('module a\n\nrequire example.org/x\n'), { reason: 'parser error', line: 3 });
    assert.throws(() => parseGoMod('replace example.org/x\n'), { reason: 'parser error', line: 1 });
  });
});

describe('go.mod entries', () => {
  it('applies replaces and marks direct, indirect and vendored', () => {
    const record = extract({ 'go.mod': GO_MOD, 'vendor/modules.txt': '# x\n', 'vendor/x/go.mod': 'module x\n' });
    assert.deepEqual(record.entries.map(line), [
      'example.org/acme/single v1.0.0 direct - path in go.mod => ../single',
      'example.org/acme/direct v1.2.3 direct - proxy in go.mod => example.org/acme/direct-fork v1.2.4',
      'example.org/acme/quoted v0.4.0 direct - proxy in go.mod',
      'example.org/acme/indirect v2.0.0+incompatible transitive - proxy in go.mod',
      'example.org/x/pseudo v0.0.0-20240101000000-abcdefabcdef transitive - proxy in go.mod',
    ]);
    assert.deepEqual(record.manifests, [{
      path: 'go.mod', kind: 'go.mod', ecosystem: 'go', declares: 'example.org/acme/loans',
      goVersion: '1.22.0', transitiveComplete: true, vendored: true,
    }]);
    assert.equal(record.entries[0].key, 'example.org/acme/single');
  });

  it('lets a go.work replace override the module one, relative to each module', () => {
    const record = extract({
      'go.work': 'go 1.22\nuse (\n  ./services/a\n)\nreplace example.org/kit => ./kit\nreplace example.org/out => ../sibling\n',
      'services/a/go.mod':
        'module a\ngo 1.16\nrequire example.org/kit v1.0.0\nrequire example.org/out v1.0.0\nreplace example.org/kit => example.org/fork v2.0.0\n',
      'services/b/go.mod': 'module b\nrequire example.org/kit v1.0.0\n',
    });
    assert.deepEqual(record.entries.map(line), [
      'example.org/kit v1.0.0 direct - path in services/a/go.mod => ../../kit',
      'example.org/out v1.0.0 direct - path in services/a/go.mod => ../../../sibling',
      'example.org/kit v1.0.0 direct - proxy in services/b/go.mod',
    ]);
    assert.deepEqual(record.manifests.map((m) => [m.path, m.transitiveComplete]), [
      ['go.work', undefined],
      ['services/a/go.mod', false],
      ['services/b/go.mod', false],
    ]);
    assert.deepEqual(lines(record.entries).length, 3);
  });
});
