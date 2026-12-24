import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchesVersion, nameKey, parseVersionQuery, type VersionMatchMode } from '../inventory/version-match.js';

const match = (q: string, v: string, mode?: VersionMatchMode, ecosystem: 'npm' | 'go' = 'npm') =>
  matchesVersion(parseVersionQuery(q, mode)!, ecosystem, v);

describe('parseVersionQuery', () => {
  it('detects exact, prefix and range, and refuses the rest', () => {
    const modes = Object.fromEntries(
      ['1.4.2', '=1.4', 'v1.2.3-rc.1', '1.2.3.4', '1.4', '1', 'v2.x', '1.2.*', '^1.2', '>=1.0 <2', '~1.4 || 2.x', '*', 'latest', '1.x.y']
        .map((q) => [q, parseVersionQuery(q)?.mode ?? null]),
    );
    assert.deepEqual(modes, {
      '1.4.2': 'exact', '=1.4': 'exact', 'v1.2.3-rc.1': 'exact', '1.2.3.4': 'exact',
      '1.4': 'prefix', '1': 'prefix', 'v2.x': 'prefix', '1.2.*': 'prefix',
      '^1.2': 'range', '>=1.0 <2': 'range', '~1.4 || 2.x': 'range', '*': 'range',
      latest: null, '1.x.y': null,
    });
    assert.equal(parseVersionQuery('dev-main', 'exact')?.mode, 'exact');
    assert.equal(parseVersionQuery('^1.2', 'prefix'), null);
    assert.equal(parseVersionQuery('dev-main', 'range'), null);
  });
});

describe('matchesVersion', () => {
  it('compares exactly after dropping v, = and +incompatible', () => {
    assert.equal(match('1.4.2', 'v1.4.2'), true);
    assert.equal(match('v1.4.2', '1.4.2'), true);
    assert.equal(match('2.0.0', 'v2.0.0+incompatible', undefined, 'go'), true);
    assert.equal(match('1.4.2', '1.4.20'), false);
    assert.equal(match('1.2.3.4', '1.2.3.4'), true);
    assert.equal(match('dev-main', 'dev-main', 'exact'), true);
  });

  it('matches a prefix by whole segments', () => {
    assert.deepEqual(['1.2', '1.2.0', '1.2.9-rc.1', 'v1.2.3', '1.2.3.4'].map((v) => match('1.2', v)), [true, true, true, true, true]);
    assert.equal(match('1.2', '1.20.0'), false);
    assert.equal(match('1.2.x', '1.2.7'), true);
    assert.equal(match('1.2', '1'), false);
    assert.equal(match('2', '2.x-dev'), null);
    assert.equal(match('1', 'dev-main'), null);
  });

  it('matches a range on semver versions, pre-releases included', () => {
    assert.equal(match('^1.2', '1.9.0'), true);
    assert.equal(match('^1.2', '2.0.0'), false);
    assert.equal(match('>=1.0 <2', '1.5.0-rc.1'), true);
    assert.equal(match('<0.0.1', 'v0.0.0-20240101000000-abcdefabcdef', undefined, 'go'), true);
    assert.equal(match('^1.2', '1.2.3.4'), null);
    assert.equal(match('^1.2', 'dev-main'), null);
  });

  it('keys names by ecosystem', () => {
    assert.equal(nameKey('npm', '@Acme/Isbn'), '@acme/isbn');
    assert.equal(nameKey('composer', 'Acme/Alpha'), 'acme/alpha');
    assert.equal(nameKey('pypi', 'Alpha._-Kit'), 'alpha-kit');
    assert.equal(nameKey('go', 'example.org/Acme'), 'example.org/Acme');
  });
});
