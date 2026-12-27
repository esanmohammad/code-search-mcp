/**
 * inventory.sqlite: built from per-repo records, queried by the cross-repo
 * tools, rebuilt only when out of date, and never replaced by a failed build.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FsBlobStore } from '../storage/fs-blob-store.js';
import {
  buildInventory, inventoryDirty, openInventoryStore, readInventoryStatus, refreshInventory,
  INVENTORY_FILE, INVENTORY_QUERY_LIMIT, type InventoryStore,
} from '../inventory/store.js';
import type { DepEntry, DepsRecord, OwnersRecord } from '../inventory/types.js';
import { persistInventory } from '../inventory/run-extraction.js';
import { emptyRepo, repo, tempDir } from './_inventory-repo.js';

const base = { commit: 'c0ffee', commitDate: '2026-11-01T00:00:00Z', extractedAt: '2026-11-02T00:00:00Z' };

function dep(e: Partial<DepEntry> & { name: string }): DepEntry {
  return {
    ecosystem: 'npm', key: e.name.toLowerCase(), version: null, constraint: null, scope: 'prod', direct: true,
    manifest: 'package.json', lockfile: 'package-lock.json', source: 'registry', ...e,
  };
}

function deps(entries: DepEntry[], extra: Partial<DepsRecord> = {}): DepsRecord {
  return { version: 1, ...base, state: 'ok', manifests: [], entries, unsupported: [], problems: [], ...extra };
}

function owners(extra: Partial<OwnersRecord> = {}): OwnersRecord {
  return { version: 1, ...base, trackedFiles: 10, state: 'ok', codeowners: null, catalog: [], ...extra };
}

/** Three repos: a JS app, a Go service with replaces, a PHP app with CODEOWNERS and a catalog file. */
async function fixture(): Promise<{ dir: string; blobs: FsBlobStore }> {
  const dir = tempDir();
  const blobs = new FsBlobStore(dir);
  await blobs.putJson('shelf-web/deps.json', deps([
    dep({ name: '@acme/isbn-tools', key: '@acme/isbn-tools', version: '2.4.1', constraint: '^2.3.0' }),
    dep({ name: '@acme/isbn-tools', key: '@acme/isbn-tools', version: '2.0.3', direct: false, scope: 'dev', instances: 2 }),
    dep({ name: '@acme/isbn-kit', key: '@acme/isbn-kit', version: '1.0.0', alias: 'isbn-kit-v1' }),
    dep({ name: 'vitest', version: '2.1.8', scope: 'dev' }),
    dep({ name: 'left-pad', version: '1.3.0', direct: null, scope: null }),
  ], {
    manifests: [
      { path: 'package.json', kind: 'package.json', ecosystem: 'npm', declares: '@acme/shelf-web', declaresVersion: '0.1.0' },
      { path: 'package-lock.json', kind: 'package-lock.json', ecosystem: 'npm', lockfileVersion: '3', packages: 5 },
    ],
    unsupported: ['build/pom.xml'],
  }));
  await blobs.putJson('shelf-web/owners.json', owners());
  await blobs.putJson('loans-api/deps.json', deps([
    dep({ ecosystem: 'go', name: 'example.org/acme/kit', key: 'example.org/acme/kit', version: 'v1.4.0', scope: null, source: 'proxy',
      manifest: 'go.mod', lockfile: null, replacedBy: 'example.org/acme/kit-fork', replacedVersion: 'v1.4.1' }),
    dep({ ecosystem: 'go', name: 'example.org/acme/ledger', key: 'example.org/acme/ledger', version: 'v0.2.0', scope: null, source: 'path',
      manifest: 'go.mod', lockfile: null, replacedBy: '../ledger' }),
  ], { manifests: [{ path: 'go.mod', kind: 'go.mod', ecosystem: 'go', declares: 'example.org/acme/loans', goVersion: '1.22' }] }));
  await blobs.putJson('loans-api/owners.json', owners());
  await blobs.putJson('fines-php/deps.json', deps([
    dep({ ecosystem: 'composer', name: 'acme/isbn-tools', key: 'acme/isbn-tools', version: 'v3.0.0', manifest: 'composer.json', lockfile: 'composer.lock' }),
  ], { manifests: [{ path: 'composer.json', kind: 'composer.json', ecosystem: 'composer' }], problems: [{ file: 'old/composer.lock', reason: 'invalid JSON' }] }));
  await blobs.putJson('fines-php/owners.json', owners({
    trackedFiles: 40,
    codeowners: {
      file: '.github/CODEOWNERS', ignored: [], skipped: [],
      rules: [
        { line: 1, pattern: '*', owners: ['@acme/core'], files: 30 },
        { line: 2, pattern: '/services/', owners: ['@Acme/Circulation', '@abyron', 'desk@acme.example'], files: 9 },
        { line: 3, pattern: '/generated/', owners: [], files: 1 },
      ],
    },
    catalog: [{
      path: 'services/catalog-info.yaml',
      problems: [],
      entities: [
        { doc: 1, apiVersion: 'backstage.io/v1alpha1', kind: 'Component', namespace: 'default', name: 'fines',
          owner: { raw: 'group:default/circulation', kind: 'group', namespace: 'default', name: 'circulation' }, system: 'lending', annotations: {} },
        { doc: 2, apiVersion: 'backstage.io/v1alpha1', kind: 'API', namespace: 'default', name: 'fines-rest',
          owner: { raw: 'front-desk', kind: 'group', namespace: 'default', name: 'front-desk' }, annotations: {} },
        { doc: 3, apiVersion: 'backstage.io/v1alpha1', kind: 'Component', namespace: 'default', name: 'templated',
          owner: { raw: '${{ values.owner }}', kind: 'group', namespace: 'default', name: '${{ values.owner }}', template: true }, annotations: {} },
      ],
    }],
  }));
  return { dir, blobs };
}

const REPOS = ['shelf-web', 'loans-api', 'fines-php'];
const digests = (over: Record<string, string | undefined> = {}) =>
  new Map(REPOS.map((r) => [r, `d-${r}`] as [string, string | undefined]).concat(Object.entries(over)));

async function built(): Promise<{ dir: string; blobs: FsBlobStore; store: InventoryStore }> {
  const f = await fixture();
  await buildInventory(REPOS, f.blobs, f.dir, digests());
  return { ...f, store: (await openInventoryStore(join(f.dir, INVENTORY_FILE)))! };
}

describe('inventory store', () => {
  it('records per-repo state and the coverage counts', async () => {
    const { store, blobs, dir } = await built();
    try {
      const m = store.meta();
      assert.equal(m.schemaVersion, '1');
      assert.deepEqual([m.repoCount, m.withManifest, m.withDeps, m.withOwners, m.problemRepos], [3, 3, 3, 3, 1]);
      assert.ok(Date.parse(m.builtAt) > 0);
      const states = store.repoStates();
      assert.deepEqual(states.map((s) => s.repo), ['fines-php', 'loans-api', 'shelf-web']);
      const shelf = states.find((s) => s.repo === 'shelf-web')!;
      assert.deepEqual([shelf.depsState, shelf.ownersState, shelf.hasManifest, shelf.digest, shelf.unsupported],
        ['ok', 'ok', true, 'd-shelf-web', ['build/pom.xml']]);
      assert.equal(states.find((s) => s.repo === 'fines-php')!.problems, 1);
      assert.deepEqual(store.repoStates(['loans-api']).map((s) => s.repo), ['loans-api']);
    } finally { store.close(); }
    void blobs; void dir;
  });

  it('counts an empty repository as covered: no supported manifest, ownership known', async () => {
    const dir = tempDir();
    const blobs = new FsBlobStore(dir);
    await persistInventory(blobs, 'shelf-api', repo({ 'go.mod': 'module example.org/acme/shelf\n' }).dir);
    await persistInventory(blobs, 'loan-worker', emptyRepo());
    const m = await buildInventory(['shelf-api', 'loan-worker'], blobs, dir);
    assert.deepEqual([m.repoCount, m.withManifest, m.withDeps, m.withOwners, m.problemRepos], [2, 1, 1, 2, 0]);
    const store = (await openInventoryStore(join(dir, INVENTORY_FILE)))!;
    try {
      const [empty] = store.repoStates(['loan-worker']);
      assert.deepEqual([empty.depsState, empty.ownersState, empty.hasManifest, empty.trackedFiles], ['ok', 'ok', false, 0]);
    } finally { store.close(); }
  });

  it('builds from a mix of version 1 and version 2 records', async () => {
    const dir = tempDir();
    const blobs = new FsBlobStore(dir);
    for (const [name, version] of [['shelf-api', 1], ['loan-worker', 2]] as const) {
      await blobs.putJson(`${name}/deps.json`, { ...deps([dep({ name: 'left-pad', version: '1.3.0' })], {
        manifests: [{ path: 'package.json', kind: 'package.json', ecosystem: 'npm' }],
      }), version });
      await blobs.putJson(`${name}/owners.json`, { ...owners(), version });
    }
    const m = await buildInventory(['shelf-api', 'loan-worker'], blobs, dir);
    assert.deepEqual([m.withManifest, m.withDeps, m.withOwners, m.problemRepos], [2, 2, 2, 0]);
  });

  it('answers exact, case-insensitive, prefix, replaced-module and alias queries', async () => {
    const { store } = await built();
    try {
      const exact = store.packageUsage({ name: '@ACME/Isbn-Tools' });
      assert.deepEqual(exact.rows.map((r) => `${r.repo} ${r.ecosystem} ${r.version} ${r.direct} ${r.scope}`), [
        'shelf-web npm 2.0.3 false dev',
        'shelf-web npm 2.4.1 true prod',
      ]);
      assert.equal(exact.truncated, false);
      assert.equal(exact.rows[1].constraint, '^2.3.0');
      assert.equal(exact.rows[0].instances, 2);

      assert.deepEqual(store.packageUsage({ name: '@acme/isbn', prefix: true, ecosystem: 'npm' }).rows.map((r) => r.name).sort(),
        ['@acme/isbn-kit', '@acme/isbn-tools', '@acme/isbn-tools']);
      assert.deepEqual(store.packageUsage({ name: 'acme/isbn', prefix: true }).rows.map((r) => r.repo), ['fines-php']);

      // Go module paths are case-sensitive; the replacement path finds the entry too.
      assert.equal(store.packageUsage({ name: 'example.org/acme/kit-fork' }).rows[0].name, 'example.org/acme/kit');
      assert.equal(store.packageUsage({ name: 'example.org/acme/kit' }).rows[0].replacedVersion, 'v1.4.1');
      assert.equal(store.packageUsage({ name: 'example.org/ACME/kit' }).rows.length, 0);
      assert.equal(store.packageUsage({ name: '../ledger' }).rows.length, 0, 'a path replacement is not a module name');

      const aliased = store.packageUsage({ name: '@acme/isbn-kit' }).rows;
      assert.deepEqual(aliased.map((r) => [r.version, r.alias]), [['1.0.0', 'isbn-kit-v1']]);
    } finally { store.close(); }
  });

  it('filters by direct, scope and repos', async () => {
    const { store } = await built();
    try {
      const v = (q: Parameters<InventoryStore['packageUsage']>[0]) => store.packageUsage(q).rows.map((r) => r.version);
      assert.deepEqual(v({ name: '@acme/isbn-tools', direct: true }), ['2.4.1']);
      assert.deepEqual(v({ name: '@acme/isbn-tools', direct: false }), ['2.0.3']);
      assert.deepEqual(v({ name: '@acme/isbn-tools', scope: 'dev' }), ['2.0.3']);
      assert.deepEqual(v({ name: '@acme/isbn-tools', scope: 'prod' }), ['2.4.1']);
      assert.deepEqual(v({ name: 'left-pad', scope: 'prod' }), [], 'no scope matches only any');
      assert.deepEqual(v({ name: 'left-pad', direct: false }), [], 'unknown is neither direct nor transitive');
      assert.deepEqual(v({ name: 'left-pad' }), ['1.3.0']);
      assert.deepEqual(v({ name: '@acme/isbn-tools', repos: ['loans-api'] }), []);
    } finally { store.close(); }
  });

  it('lists declarers and similar names', async () => {
    const { store } = await built();
    try {
      assert.deepEqual(store.declaredBy('@acme/shelf-web'), [{ ecosystem: 'npm', name: '@acme/shelf-web', repo: 'shelf-web', manifest: 'package.json', version: '0.1.0' }]);
      assert.deepEqual(store.declaredBy('example.org/acme/loans', 'go').map((r) => r.repo), ['loans-api']);
      assert.deepEqual(store.similarPackages('@acme/nothing', 'npm'), ['@acme/isbn-kit', '@acme/isbn-tools']);
      assert.deepEqual(store.similarPackages('ve'), []);
    } finally { store.close(); }
  });

  it('answers owner queries and drift rows', async () => {
    const { store } = await built();
    try {
      const circ = store.ownedBy({ name: 'Circulation' }).rows;
      assert.deepEqual(circ.map((r) => `${r.repo} ${r.source} ${r.kind} ${r.qualifier} ${r.raw}`), [
        'fines-php codeowners group acme @Acme/Circulation',
        'fines-php catalog group default group:default/circulation',
      ]);
      assert.equal(circ[0].files, 9);
      assert.equal(circ[1].entityName, 'fines');
      assert.deepEqual(store.ownedBy({ name: 'circulation', qualifier: 'acme' }).rows.map((r) => r.source), ['codeowners']);
      assert.deepEqual(store.ownedBy({ name: 'circulation', source: 'catalog' }).rows.map((r) => r.source), ['catalog']);
      assert.deepEqual(store.ownedBy({ name: 'abyron', kind: 'user' }).rows.map((r) => r.ruleLine), [2]);
      assert.deepEqual(store.ownedBy({ name: 'DESK@acme.example' }).rows.map((r) => r.kind), ['email']);
      assert.equal(store.ownedBy({ name: '${{ values.owner }}' }).rows.length, 0, 'template owners are not indexed');
      assert.deepEqual(store.similarOwners('circus'), ['circulation']);

      const drift = store.driftRows().rows;
      assert.deepEqual(drift.map((d) => `${d.entityKind} ${d.entityName} ${d.status} ${d.codeownersLine}`), [
        'API fines-rest differs 2',
        'Component fines same 2',
        'Component templated codeowners-only 2',
      ]);
      assert.deepEqual(drift[1].codeownersOwners, ['@Acme/Circulation', '@abyron', 'desk@acme.example']);
      assert.deepEqual(store.driftRows({ status: 'differs' }).rows.map((d) => d.entityName), ['fines-rest']);
      assert.deepEqual(store.driftRows({ repos: ['shelf-web'] }).rows, []);
    } finally { store.close(); }
  });

  it('matches an @org team with catalog groups in the default namespace, and the reverse', async () => {
    const dir = tempDir();
    const blobs = new FsBlobStore(dir);
    await blobs.putJson('billing/deps.json', deps([]));
    await blobs.putJson('billing/owners.json', owners({
      codeowners: {
        file: 'CODEOWNERS', ignored: [], skipped: [],
        rules: [
          { line: 1, pattern: '/a/', owners: ['@acme/payments'], files: 1 },
          { line: 2, pattern: '/o/', owners: ['@other/payments'], files: 1 },
          { line: 3, pattern: '/u/', owners: ['@payments'], files: 1 },
        ],
      },
      catalog: [{
        path: 'catalog-info.yaml',
        problems: [],
        entities: ['default', 'acme', 'other'].map((namespace, i) => ({
          doc: i + 1, apiVersion: 'backstage.io/v1alpha1', kind: 'Component', namespace: 'default', name: `svc-${namespace}`,
          owner: { raw: `group:${namespace}/payments`, kind: 'group', namespace, name: 'payments' }, annotations: {},
        })),
      }],
    }));
    await buildInventory(['billing'], blobs, dir);
    const store = (await openInventoryStore(join(dir, INVENTORY_FILE)))!;
    try {
      const found = (qualifier: string, qualifierFrom?: 'org' | 'namespace') =>
        store.ownedBy({ name: 'payments', kind: 'group', qualifier, qualifierFrom }).rows.map((r) => `${r.source} ${r.qualifier}`);
      assert.deepEqual(found('Acme', 'org'), ['codeowners acme', 'catalog acme', 'catalog default']);
      assert.deepEqual(found('default', 'namespace'), ['codeowners acme', 'codeowners other', 'catalog default']);
      assert.deepEqual(found('other', 'namespace'), ['codeowners other', 'catalog other']);
      assert.deepEqual(found('acme'), ['codeowners acme', 'catalog acme']);
      assert.deepEqual(found('default'), ['catalog default']);
      // A namespace stands for a team's org, never for a user's empty one.
      const anyKind = store.ownedBy({ name: 'payments', qualifier: 'default', qualifierFrom: 'namespace' }).rows.map((r) => `${r.source} ${r.kind} ${r.qualifier}`);
      assert.deepEqual(anyKind, ['codeowners group acme', 'codeowners group other', 'catalog group default']);
    } finally { store.close(); }
  });

  it('marks a query over the row limit as truncated', async () => {
    const dir = tempDir();
    const blobs = new FsBlobStore(dir);
    const many = Array.from({ length: INVENTORY_QUERY_LIMIT + 5 }, (_, i) => dep({ name: `pkg-${String(i).padStart(6, '0')}`, version: '1.0.0' }));
    await blobs.putJson('big/deps.json', deps(many));
    await blobs.putJson('big/owners.json', owners());
    await buildInventory(['big'], blobs, dir);
    const store = (await openInventoryStore(join(dir, INVENTORY_FILE)))!;
    try {
      const r = store.packageUsage({ name: 'pkg-', prefix: true });
      assert.equal(r.rows.length, INVENTORY_QUERY_LIMIT);
      assert.equal(r.truncated, true);
      assert.equal(store.packageUsage({ name: 'pkg-00001', prefix: true }).truncated, false);
    } finally { store.close(); }
  });

  it('records missing and unreadable blobs as such and builds the rest', async () => {
    const { dir, blobs } = await fixture();
    mkdirSync(join(dir, 'broken'), { recursive: true });
    await blobs.putText('broken/deps.json', '{ not json');
    await blobs.putJson('broken/owners.json', { version: 99 });
    await blobs.putJson('failed/deps.json', deps([], { state: 'failed', problems: [{ file: '', reason: 'extraction timed out after 30 s' }] }));
    await blobs.putJson('failed/owners.json', owners({ state: 'failed', trackedFiles: 0 }));
    const meta = await buildInventory([...REPOS, 'broken', 'failed', 'absent'], blobs, dir);
    const store = (await openInventoryStore(join(dir, INVENTORY_FILE)))!;
    try {
      const s = Object.fromEntries(store.repoStates().map((r) => [r.repo, `${r.depsState}/${r.ownersState}/${r.hasManifest}`]));
      assert.deepEqual([s.broken, s.failed, s.absent], ['failed/failed/null', 'failed/failed/null', 'missing/missing/null']);
      assert.deepEqual([meta.repoCount, meta.withManifest, meta.withDeps, meta.withOwners, meta.problemRepos], [6, 6, 3, 3, 3]);
      assert.equal(store.packageUsage({ name: 'vitest' }).rows.length, 1);
    } finally { store.close(); }
  });

  it('marks a record that is malformed inside as failed and builds the other repos', async () => {
    const { dir, blobs } = await fixture();
    // Passes the shallow check (version 1, catalog is an array), then breaks the inserts.
    await blobs.putJson('odd/owners.json', { ...owners(), catalog: [{}] });
    await blobs.putJson('odd/deps.json', deps([dep({ name: 'odd-dep', version: '1.0.0' })]));
    await blobs.putJson('bad-deps/deps.json', { ...deps([dep({ name: 'rolled-back', version: '1.0.0' })]), manifests: 7 });
    await blobs.putJson('bad-deps/owners.json', owners());
    const meta = await buildInventory([...REPOS, 'odd', 'bad-deps'], blobs, dir);
    const store = (await openInventoryStore(join(dir, INVENTORY_FILE)))!;
    try {
      const s = Object.fromEntries(store.repoStates().map((r) => [r.repo, `${r.depsState}/${r.ownersState}`]));
      assert.deepEqual([s.odd, s['bad-deps'], s['shelf-web'], s['fines-php']], ['ok/failed', 'failed/ok', 'ok/ok', 'ok/ok']);
      assert.equal(store.packageUsage({ name: 'odd-dep' }).rows.length, 1, 'the good record of the repo is kept');
      assert.equal(store.packageUsage({ name: 'rolled-back' }).rows.length, 0, 'rows inserted before the error are rolled back');
      assert.equal(store.packageUsage({ name: 'vitest' }).rows.length, 1);
      assert.ok(store.ownedBy({ name: 'circulation' }).rows.some((r) => r.repo === 'fines-php'));
      assert.deepEqual([meta.repoCount, meta.withOwners, meta.problemRepos], [5, 4, 3]);
    } finally { store.close(); }
  });

  it('keeps the live file when a build throws', async () => {
    const { store, dir, blobs } = await built();
    store.close();
    const live = join(dir, INVENTORY_FILE);
    const before = readFileSync(live);
    mkdirSync(`${live}.tmp`); // the temp path cannot be replaced: the build fails before writing
    await assert.rejects(() => buildInventory(['shelf-web'], blobs, dir));
    assert.deepEqual(readFileSync(live), before);
    const again = (await openInventoryStore(live))!;
    try { assert.equal(again.meta().repoCount, 3); } finally { again.close(); }
  });

  it('inventoryDirty: digest change, repo added or removed, file missing, schema change, unchanged', async () => {
    const { store, dir } = await built();
    store.close();
    const live = join(dir, INVENTORY_FILE);
    assert.equal(await inventoryDirty(live, digests()), false, 'unchanged');
    assert.equal(await inventoryDirty(live, digests({ 'loans-api': 'd-new' })), true, 'digest change');
    assert.equal(await inventoryDirty(live, digests({ 'loans-api': undefined })), true, 'digest lost');
    assert.equal(await inventoryDirty(live, digests({ 'notes-app': 'd-x' })), true, 'repo added');
    const fewer = digests();
    fewer.delete('fines-php');
    assert.equal(await inventoryDirty(live, fewer), true, 'repo removed');
    assert.equal(await inventoryDirty(join(dir, 'nope.sqlite'), digests()), true, 'file missing');

    const { openSqliteDatabase } = await import('../graph-store.js');
    const db = (await openSqliteDatabase(live))!;
    db.exec("UPDATE meta SET v = '0' WHERE k = 'schemaVersion'");
    db.close();
    assert.equal(await inventoryDirty(live, digests()), true, 'schema change');
  });

  it('refreshInventory builds only when dirty and records the outcome', async () => {
    const { dir, blobs } = await fixture();
    const live = join(dir, INVENTORY_FILE);
    const logs: string[] = [];
    const log = (m: string) => logs.push(m);
    assert.equal(await refreshInventory(blobs, dir, digests(), { log }), 'built');
    const first = await readInventoryStatus(blobs);
    assert.equal(first?.lastError, null);
    assert.equal(first?.repoCount, 3);
    const mtime = statSync(live).mtimeMs;
    assert.equal(await refreshInventory(blobs, dir, digests(), { log }), 'current');
    assert.equal(statSync(live).mtimeMs, mtime);
    assert.equal(await refreshInventory(blobs, dir, digests(), { log, force: true }), 'built');

    mkdirSync(`${live}.tmp`);
    assert.equal(await refreshInventory(blobs, dir, digests({ 'loans-api': 'd-new' }), { log }), 'failed');
    const failed = await readInventoryStatus(blobs);
    assert.ok(failed?.builtAt && failed.builtAt >= first!.builtAt!, 'keeps the last good build time');
    assert.ok(failed?.lastError?.reason && Date.parse(failed.lastError.at) > 0);
    assert.ok(logs.some((l) => l.startsWith('WARN inventory: build failed')));
    assert.ok(existsSync(live));
  });
});
