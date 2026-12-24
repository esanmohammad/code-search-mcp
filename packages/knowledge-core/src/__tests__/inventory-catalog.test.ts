import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseCatalogFile, parseOwnerRef } from '../inventory/catalog-info.js';

/** CPU milliseconds of this test process since `start`: other suites' load does not count. */
const cpuMs = (start: NodeJS.CpuUsage): number => {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
};

const entity = (name: string, spec = '', kind = 'Component') =>
  `apiVersion: backstage.io/v1alpha1\nkind: ${kind}\nmetadata:\n  name: ${name}\nspec:\n${spec || '  type: service'}\n`;

describe('catalog-info', () => {
  it('reads every document with its fields and annotations', () => {
    const text = [
      `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: loans-service
  annotations:
    github.com/project-slug: acme/shelf-web
    github.com/team-slug: acme/circulation
    backstage.io/source-location: url:https://user:tok3n@git.example/acme/shelf-web/
    example.org/other: ignored
spec:
  type: service
  lifecycle: production
  owner: group:default/circulation
  system: lending
  domain: library
`,
      entity('loans-rest', '  owner: circulation', 'API'),
    ].join('---\n');
    const file = parseCatalogFile(`${text}---\n`, 'services/loans/catalog-info.yaml');
    assert.deepEqual(file.problems, []);
    assert.deepEqual(file.entities[0], {
      doc: 1,
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'Component',
      namespace: 'default',
      name: 'loans-service',
      owner: { raw: 'group:default/circulation', kind: 'group', namespace: 'default', name: 'circulation' },
      system: 'lending',
      domain: 'library',
      type: 'service',
      lifecycle: 'production',
      annotations: {
        'github.com/project-slug': 'acme/shelf-web',
        'github.com/team-slug': 'acme/circulation',
        'backstage.io/source-location': 'url:https://git.example/acme/shelf-web/',
      },
    });
    assert.equal(file.entities[1].doc, 2);
    assert.equal(file.entities[1].kind, 'API');
    assert.equal(file.entities.length, 2);
  });

  it('skips a bad document and keeps the others', () => {
    const file = parseCatalogFile(
      [entity('a'), 'kind: [unclosed\n', 'kind: Component\nmetadata: {name: b}\n', 'just text\n', entity('c')].join('---\n'),
      'catalog-info.yaml',
    );
    assert.deepEqual(file.entities.map((e) => e.name), ['a', 'c']);
    assert.deepEqual(file.problems, [
      { doc: 2, reason: 'invalid YAML' },
      { doc: 3, reason: 'not a Backstage entity' },
      { doc: 4, reason: 'not a Backstage entity' },
    ]);
  });

  it('parses the owner reference forms', () => {
    assert.deepEqual(
      ['group:default/x', 'group:x', 'x', 'user:default/x', 'team-ns/x', 'User:x'].map((raw) => {
        const o = parseOwnerRef(raw, 'home')!;
        return [o.kind, o.namespace, o.name];
      }),
      [
        ['group', 'default', 'x'],
        ['group', 'home', 'x'],
        ['group', 'home', 'x'],
        ['user', 'default', 'x'],
        ['group', 'team-ns', 'x'],
        ['user', 'home', 'x'],
      ],
    );
    assert.equal(parseOwnerRef('group:', 'home'), null);
    assert.equal(parseOwnerRef('group:a/b/c', 'home'), null, 'a name holding a slash');
    assert.equal(parseOwnerRef('a/b/c', 'home'), null);
  });

  it('records an owner reference that is not valid as a problem', () => {
    const file = parseCatalogFile(entity('a', '  owner: group:a/b/c'), 'catalog-info.yaml');
    assert.equal(file.entities[0].owner, null);
    assert.deepEqual(file.problems, [{ doc: 1, reason: 'owner reference is not valid' }]);
  });

  it('takes the namespace from the entity and marks templates', () => {
    const text = 'apiVersion: backstage.io/v1beta3\nkind: Template\nmetadata: {name: t, namespace: tools}\nspec:\n  owner: ${{ parameters.owner }}\n';
    const [e] = parseCatalogFile(text, 'catalog-info.yaml').entities;
    assert.equal(e.namespace, 'tools');
    assert.equal(e.owner?.template, true);
    assert.equal(e.owner?.raw, '${{ parameters.owner }}');
  });

  it('keeps an entity whose owner is missing or not a string', () => {
    const file = parseCatalogFile(
      [entity('a', '  owner: [x, y]'), entity('b', '  owner: 7'), entity('c')].join('---\n'),
      'catalog-info.yaml',
    );
    assert.deepEqual(file.entities.map((e) => e.owner), [null, null, null]);
    assert.deepEqual(file.problems, [
      { doc: 1, reason: 'owner is not a string' },
      { doc: 2, reason: 'owner is not a string' },
    ]);
  });

  it('cuts strings at 200 characters and strips control characters', () => {
    const [e] = parseCatalogFile(entity('n'.repeat(500), '  system: "a\\tb\\u0007c"'), 'catalog-info.yaml').entities;
    assert.equal(e.name.length, 200);
    assert.equal(e.system, 'abc');
  });

  it('reads at most 200 documents', () => {
    const file = parseCatalogFile(Array.from({ length: 205 }, (_, i) => entity(`e${i}`)).join('---\n'), 'catalog-info.yaml');
    assert.equal(file.entities.length, 200);
    assert.deepEqual(file.problems, [{ doc: 0, reason: 'over 200 documents, the rest not read' }]);
  });

  it('parses a 100,000-key map in linear time (at most 15x the time of 10,000 keys)', () => {
    const text = (n: number): string => {
      let t = entity('big') + 'extra:\n';
      for (let i = 0; i < n; i++) t += `  k${i}: 1\n`;
      return t;
    };
    // CPU time of this process, best of 3 after a warm-up: independent of machine speed and other suites.
    const best = (input: string): number => {
      let ms = Infinity;
      for (let run = 0; run < 3; run++) {
        const started = process.cpuUsage();
        parseCatalogFile(input, 'catalog-info.yaml');
        ms = Math.min(ms, cpuMs(started));
      }
      return ms;
    };
    const small = text(10_000);
    const large = text(100_000);
    parseCatalogFile(small, 'catalog-info.yaml');
    const tSmall = Math.max(best(small), 5);
    const tLarge = best(large);
    assert.ok(tLarge <= 15 * tSmall, `10,000 keys ${tSmall.toFixed(1)} ms, 100,000 keys ${tLarge.toFixed(1)} ms`);
    assert.equal(parseCatalogFile(large, 'catalog-info.yaml').entities.length, 1);
  });

  it('refuses an alias bomb and deep nesting', () => {
    let bomb = 'a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n';
    for (let i = 1; i < 9; i++) bomb += `a${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(', ')}]\n`;
    const started = process.cpuUsage();
    const file = parseCatalogFile(bomb, 'catalog-info.yaml');
    assert.deepEqual(file.problems, [{ doc: 1, reason: 'invalid YAML' }]);
    const deep = parseCatalogFile('['.repeat(50_000), 'catalog-info.yaml');
    assert.equal(deep.entities.length, 0);
    assert.equal(deep.problems.length, 1);
    assert.ok(cpuMs(started) < 2000);
  });
});
