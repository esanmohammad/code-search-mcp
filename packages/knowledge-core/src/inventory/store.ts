/**
 * inventory.sqlite: every repo's dependency and ownership records in one file
 * the cross-repo tools query. Derived data: rebuilt from the per-repo blobs
 * (`<repo>/deps.json`, `<repo>/owners.json`) only when something changed, and
 * swapped in by rename, so readers see the old complete file or the new one.
 */

import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openSqliteDatabase, publishSqliteFile, type SqliteDb } from '../graph-store.js';
import type { BlobStorePort } from '../storage/ports.js';
import { computeDrift } from './owners-extract.js';
import { scrubInventoryString } from './scrub.js';
import {
  DEPS_RECORD_VERSION,
  OWNERS_RECORD_VERSION,
  type DepsRecord,
  type DriftStatus,
  type Ecosystem,
  type OwnersRecord,
} from './types.js';
import { nameKey } from './version-match.js';

export const INVENTORY_FILE = 'inventory.sqlite';
export const INVENTORY_SCHEMA_VERSION = '1';
/** Rows any one query returns; more sets `truncated`. */
export const INVENTORY_QUERY_LIMIT = 20_000;
/** What the index cycle records about the last build, for index_status and the gauges. */
export const INVENTORY_STATUS_KEY = 'inventory_status.json';

const ECOSYSTEMS: Ecosystem[] = ['go', 'npm', 'composer', 'pypi'];

const SCHEMA = `
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE repos(repo TEXT PRIMARY KEY, deps_state TEXT, owners_state TEXT, has_manifest INTEGER,
  tracked_files INTEGER, problems INTEGER, unsupported TEXT, digest TEXT);
CREATE TABLE deps(repo TEXT NOT NULL, ecosystem TEXT NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL,
  version TEXT, constraint_text TEXT, scope TEXT, direct INTEGER, manifest TEXT, lockfile TEXT,
  source TEXT, source_host TEXT, alias TEXT, replaced_by TEXT, replaced_key TEXT, replaced_version TEXT, instances INTEGER);
CREATE TABLE declared(ecosystem TEXT, name_key TEXT, name TEXT, repo TEXT, manifest TEXT, version TEXT);
CREATE TABLE owner_refs(repo TEXT, source TEXT, kind TEXT, qualifier TEXT, name_key TEXT, raw TEXT,
  rule_line INTEGER, pattern TEXT, files INTEGER, catalog_file TEXT, entity_kind TEXT, entity_name TEXT, system TEXT);
CREATE TABLE drift(repo TEXT, catalog_file TEXT, entity_kind TEXT, entity_name TEXT, catalog_owner TEXT,
  codeowners_line INTEGER, codeowners_owners TEXT, status TEXT);
`;

/** Created after the inserts: one sort per index instead of a b-tree update per row. */
const INDEXES = `
CREATE INDEX idx_deps_key ON deps(name_key, ecosystem);
CREATE INDEX idx_deps_replaced ON deps(replaced_key) WHERE replaced_key IS NOT NULL;
CREATE INDEX idx_deps_repo ON deps(repo);
CREATE INDEX idx_declared ON declared(name_key, ecosystem);
CREATE INDEX idx_owner_name ON owner_refs(name_key);
CREATE INDEX idx_drift_status ON drift(status, repo);
CREATE INDEX idx_drift_repo ON drift(repo);
`;

export type RecordState = 'ok' | 'missing' | 'failed';

export interface InventoryMeta {
  schemaVersion: string;
  builtAt: string;
  repoCount: number;
  /** Repos with a supported manifest, plus those whose dependency record is missing or failed (unknown counts against coverage). */
  withManifest: number;
  /** Repos with a supported manifest and a good dependency record. */
  withDeps: number;
  withOwners: number;
  /** Repos with a failed record or any recorded problem. */
  problemRepos: number;
}

export interface InventoryStatus extends Partial<Omit<InventoryMeta, 'schemaVersion' | 'builtAt'>> {
  /** The last successful build; null before the first one. */
  builtAt: string | null;
  lastError: { reason: string; at: string } | null;
}

export interface RepoStateRow {
  repo: string;
  depsState: RecordState;
  ownersState: RecordState;
  /** null when the dependency record is missing or failed. */
  hasManifest: boolean | null;
  trackedFiles: number | null;
  problems: number;
  unsupported: string[];
  digest: string | null;
}

export interface PackageUsageRow {
  repo: string;
  ecosystem: Ecosystem;
  name: string;
  nameKey: string;
  version: string | null;
  constraint: string | null;
  scope: string | null;
  direct: boolean | null;
  manifest: string | null;
  lockfile: string | null;
  source: string;
  sourceHost: string | null;
  alias: string | null;
  replacedBy: string | null;
  replacedVersion: string | null;
  instances: number | null;
}

export interface PackageUsageQuery {
  /** As published; normalised per ecosystem here. */
  name: string;
  /** `name` is a prefix (the caller strips the `*`). */
  prefix?: boolean;
  ecosystem?: Ecosystem;
  /** true: direct only; false: transitive only (unknown excluded). */
  direct?: boolean;
  /** prod matches prod, optional and peer; dev matches dev; entries without a scope match only any. */
  scope?: 'prod' | 'dev' | 'any';
  repos?: readonly string[];
}

export interface DeclaredRow { ecosystem: Ecosystem; name: string; repo: string; manifest: string; version: string | null }

export interface OwnerRefRow {
  repo: string;
  source: 'codeowners' | 'catalog';
  /** codeowners: group (a team), user or email; catalog: the reference's kind. */
  kind: string;
  /** codeowners: the org of a team, '' otherwise; catalog: the namespace. Lower case. */
  qualifier: string;
  nameKey: string;
  raw: string;
  ruleLine: number | null;
  pattern: string | null;
  files: number | null;
  catalogFile: string | null;
  entityKind: string | null;
  entityName: string | null;
  system: string | null;
}

export interface OwnerQuery {
  /** Compared lower-cased with the stored name (a whole email for an email). */
  name: string;
  qualifier?: string;
  /** How `qualifier` was written: an `@org/team` org or a Backstage namespace. Absent: it matches exactly. */
  qualifierFrom?: 'org' | 'namespace';
  kind?: string;
  source?: 'codeowners' | 'catalog' | 'any';
  repos?: readonly string[];
}

export interface DriftRowOut {
  repo: string;
  catalogFile: string;
  entityKind: string;
  entityName: string;
  catalogOwner: string | null;
  codeownersLine: number | null;
  codeownersOwners: string[];
  status: DriftStatus;
}

export interface InventoryStore {
  meta(): InventoryMeta;
  repoStates(repos?: readonly string[]): RepoStateRow[];
  packageUsage(q: PackageUsageQuery): { rows: PackageUsageRow[]; truncated: boolean };
  /** Repos whose manifest declares this name (package.json/composer.json `name`, go.mod `module`). */
  declaredBy(name: string, ecosystem?: Ecosystem, limit?: number): DeclaredRow[];
  /** Up to `limit` known package names sharing the first 3 characters of `name`. */
  similarPackages(name: string, ecosystem?: Ecosystem, limit?: number): string[];
  ownedBy(q: OwnerQuery): { rows: OwnerRefRow[]; truncated: boolean };
  /** Up to `limit` known owner names sharing the first 3 characters of `name`. */
  similarOwners(name: string, limit?: number): string[];
  driftRows(q?: { status?: DriftStatus; repos?: readonly string[] }): { rows: DriftRowOut[]; truncated: boolean };
  close(): void;
}

const PREFIX_END = '\uffff';

/** The record at `key`: null when absent, 'failed' when unreadable or not version 1 to `version`. */
async function readRecord<T extends { version: number; state: string }>(
  blobs: BlobStorePort, key: string, version: number,
): Promise<T | null | 'failed'> {
  try {
    const r = await blobs.getJson<T>(key);
    if (r === null || r === undefined) return null;
    return typeof r === 'object' && r.version >= 1 && r.version <= version && Array.isArray((r as any).entries ?? (r as any).catalog) ? r : 'failed';
  } catch {
    return 'failed';
  }
}

/** `@org/team` → group org/team, `@login` → user, else email. */
function codeownersRef(owner: string): { kind: string; qualifier: string; name: string } {
  if (!owner.startsWith('@')) return { kind: 'email', qualifier: '', name: owner.toLowerCase() };
  const slash = owner.indexOf('/');
  return slash < 0
    ? { kind: 'user', qualifier: '', name: owner.slice(1).toLowerCase() }
    : { kind: 'group', qualifier: owner.slice(1, slash).toLowerCase(), name: owner.slice(slash + 1).toLowerCase() };
}

const isPathTarget = (t: string): boolean => t.startsWith('./') || t.startsWith('../') || t.startsWith('/');

/**
 * Build `<basePath>/inventory.sqlite` from the records of `repoNames` and swap
 * it in. `digests` (index_meta.json's inventoryDigest per repo) are stored for
 * {@link inventoryDirty}. Throws when the file cannot be written; the live
 * file is then untouched.
 */
export async function buildInventory(
  repoNames: readonly string[],
  blobs: BlobStorePort,
  basePath: string,
  digests?: ReadonlyMap<string, string | undefined>,
): Promise<InventoryMeta> {
  const live = join(basePath, INVENTORY_FILE);
  const tmp = `${live}.tmp`;
  for (const f of [tmp, `${tmp}-wal`, `${tmp}-shm`, `${tmp}-journal`]) rmSync(f, { force: true });
  const db = await openSqliteDatabase(tmp);
  if (!db) throw new Error('no SQLite driver');
  let meta: InventoryMeta;
  try {
    // A memory journal, not none: each repo's rows sit in a savepoint that a
    // malformed record rolls back, and ROLLBACK needs a journal.
    db.exec('PRAGMA journal_mode=MEMORY; PRAGMA synchronous=OFF;');
    db.exec(SCHEMA);
    db.exec('BEGIN');
    meta = await insertAll(db, [...repoNames].sort(), blobs, digests);
    db.exec(INDEXES);
    const putMeta = db.prepare('INSERT INTO meta(k, v) VALUES (?, ?)');
    for (const [k, v] of Object.entries(meta)) putMeta.run(k, String(v));
    db.exec('COMMIT');
  } catch (err) {
    try { db.close(); } catch { /* closed */ }
    rmSync(tmp, { force: true });
    throw err;
  }
  db.close();
  await publishSqliteFile(tmp, live);
  return meta;
}

async function insertAll(
  db: SqliteDb,
  names: string[],
  blobs: BlobStorePort,
  digests?: ReadonlyMap<string, string | undefined>,
): Promise<InventoryMeta> {
  const putRepo = db.prepare('INSERT INTO repos VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const putDep = db.prepare('INSERT INTO deps VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const putDeclared = db.prepare('INSERT INTO declared VALUES (?, ?, ?, ?, ?, ?)');
  const putRef = db.prepare('INSERT INTO owner_refs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const putDrift = db.prepare('INSERT INTO drift VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  let withManifest = 0;
  let withDeps = 0;
  let withOwners = 0;
  let problemRepos = 0;
  const b = (v: boolean | null | undefined): number | null => (v === null || v === undefined ? null : v ? 1 : 0);

  /** Its rows, or none: a record that is malformed inside (it passed readRecord's shallow check) is rolled back. */
  const isolated = <T>(insert: () => T): T | null => {
    db.exec('SAVEPOINT record');
    try {
      const result = insert();
      db.exec('RELEASE record');
      return result;
    } catch {
      db.exec('ROLLBACK TO record');
      db.exec('RELEASE record');
      return null;
    }
  };
  /** Problems counted and whether a manifest was found. */
  const insertDeps = (repo: string, d: DepsRecord): { problems: number; hasManifest: boolean } => {
    for (const e of d.entries) {
      const replacedKey = e.replacedBy && !isPathTarget(e.replacedBy) ? nameKey(e.ecosystem, e.replacedBy) : null;
      putDep.run(repo, e.ecosystem, e.name, e.key, e.version, e.constraint, e.scope, b(e.direct), e.manifest, e.lockfile,
        e.source, e.sourceHost ?? null, e.alias ?? null, e.replacedBy ?? null, replacedKey, e.replacedVersion ?? null, e.instances ?? null);
    }
    for (const m of d.manifests) {
      if (m.declares) putDeclared.run(m.ecosystem, nameKey(m.ecosystem, m.declares), m.declares, repo, m.path, m.declaresVersion ?? null);
    }
    return { problems: d.problems.length, hasManifest: d.manifests.length > 0 };
  };
  /** Problems counted. */
  const insertOwners = (repo: string, o: OwnersRecord): number => {
    let problems = 0;
    const co = o.codeowners;
    if (co?.problem) problems++;
    for (const rule of co?.rules ?? []) {
      for (const owner of rule.owners) {
        const ref = codeownersRef(owner);
        putRef.run(repo, 'codeowners', ref.kind, ref.qualifier, ref.name, owner, rule.line, rule.pattern, rule.files,
          null, null, null, null);
      }
    }
    for (const file of o.catalog) {
      problems += file.problems.length;
      for (const ent of file.entities) {
        if (!ent.owner || ent.owner.template) continue;
        putRef.run(repo, 'catalog', String(ent.owner.kind).toLowerCase(), ent.owner.namespace.toLowerCase(),
          ent.owner.name.toLowerCase(), ent.owner.raw, null, null, null, file.path, ent.kind, ent.name, ent.system ?? null);
      }
    }
    for (const row of computeDrift(o)) {
      putDrift.run(repo, row.catalogFile, row.entityKind, row.entityName, row.catalogOwner, row.codeownersLine,
        row.codeownersOwners.join(' '), row.status);
    }
    return problems;
  };

  for (const repo of names) {
    const deps = await readRecord<DepsRecord>(blobs, `${repo}/deps.json`, DEPS_RECORD_VERSION);
    const owners = await readRecord<OwnersRecord>(blobs, `${repo}/owners.json`, OWNERS_RECORD_VERSION);
    const stateOf = (r: { state: string } | null | 'failed'): RecordState =>
      r === null ? 'missing' : r === 'failed' || r.state !== 'ok' ? 'failed' : 'ok';
    let depsState = stateOf(deps);
    let ownersState = stateOf(owners);
    const d = depsState === 'ok' ? isolated(() => insertDeps(repo, deps as DepsRecord)) : null;
    if (depsState === 'ok' && !d) depsState = 'failed';
    const o = ownersState === 'ok' ? owners as OwnersRecord : null;
    const ownerProblems = o ? isolated(() => insertOwners(repo, o)) : null;
    if (o && ownerProblems === null) ownersState = 'failed';
    const ownersOk = ownersState === 'ok';

    const problems = (d?.problems ?? 0) + (ownerProblems ?? 0);
    const hasManifest = d ? d.hasManifest : null;
    const trackedFiles = ownersOk && typeof o!.trackedFiles === 'number' ? o!.trackedFiles : null;
    const unsupported = d && Array.isArray((deps as DepsRecord).unsupported) ? (deps as DepsRecord).unsupported : [];
    putRepo.run(repo, depsState, ownersState, b(hasManifest), trackedFiles, problems,
      JSON.stringify(unsupported), digests?.get(repo) ?? null);
    if (hasManifest !== false) withManifest++;
    if (hasManifest) withDeps++;
    if (ownersOk) withOwners++;
    if (depsState === 'failed' || ownersState === 'failed' || problems > 0) problemRepos++;
  }
  return {
    schemaVersion: INVENTORY_SCHEMA_VERSION,
    builtAt: new Date().toISOString(),
    repoCount: names.length,
    withManifest,
    withDeps,
    withOwners,
    problemRepos,
  };
}

/**
 * Whether the live file is out of date: missing or unreadable, another schema,
 * another set of repos, or a repo whose digest differs from the one it was
 * built with. Reads the file's repos table only, never the records.
 */
export async function inventoryDirty(
  livePath: string,
  digests: ReadonlyMap<string, string | undefined>,
): Promise<boolean> {
  if (!existsSync(livePath)) return true;
  let db: SqliteDb | null = null;
  try {
    db = await openSqliteDatabase(livePath, { readonly: true });
    if (!db) return true;
    if (db.prepare("SELECT v FROM meta WHERE k = 'schemaVersion'").get()?.v !== INVENTORY_SCHEMA_VERSION) return true;
    const rows = db.prepare('SELECT repo, digest FROM repos').all() as { repo: string; digest: string | null }[];
    if (rows.length !== digests.size) return true;
    for (const { repo, digest } of rows) {
      if (!digests.has(repo) || (digests.get(repo) ?? null) !== (digest ?? null)) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    try { db?.close(); } catch { /* closed */ }
  }
}

/** The read-only store at `path`, or null when the file or a SQLite driver is missing. */
export async function openInventoryStore(path: string): Promise<InventoryStore | null> {
  if (!existsSync(path)) return null;
  const db = await openSqliteDatabase(path, { readonly: true });
  return db ? new SqliteInventoryStore(db) : null;
}

const inRepos = (repos: readonly string[] | undefined, col = 'repo'): [string, unknown[]] =>
  repos ? [` AND ${col} IN (SELECT value FROM json_each(?))`, [JSON.stringify(repos)]] : ['', []];

const limited = <T>(rows: T[]): { rows: T[]; truncated: boolean } =>
  rows.length > INVENTORY_QUERY_LIMIT
    ? { rows: rows.slice(0, INVENTORY_QUERY_LIMIT), truncated: true }
    : { rows, truncated: false };

class SqliteInventoryStore implements InventoryStore {
  constructor(private readonly db: SqliteDb) {}

  meta(): InventoryMeta {
    const kv = new Map((this.db.prepare('SELECT k, v FROM meta').all() as { k: string; v: string }[]).map((r) => [r.k, r.v]));
    const n = (k: string): number => Number(kv.get(k) ?? 0);
    return {
      schemaVersion: kv.get('schemaVersion') ?? '',
      builtAt: kv.get('builtAt') ?? '',
      repoCount: n('repoCount'),
      withManifest: n('withManifest'),
      withDeps: n('withDeps'),
      withOwners: n('withOwners'),
      problemRepos: n('problemRepos'),
    };
  }

  repoStates(repos?: readonly string[]): RepoStateRow[] {
    const [where, params] = inRepos(repos);
    return (this.db.prepare(`SELECT * FROM repos WHERE 1 = 1${where} ORDER BY repo`).all(...params) as any[]).map((r) => ({
      repo: r.repo,
      depsState: r.deps_state,
      ownersState: r.owners_state,
      hasManifest: r.has_manifest === null ? null : r.has_manifest === 1,
      trackedFiles: r.tracked_files ?? null,
      problems: Number(r.problems ?? 0),
      unsupported: JSON.parse(r.unsupported ?? '[]'),
      digest: r.digest ?? null,
    }));
  }

  /** (key, ecosystem) pairs the name stands for: one per ecosystem, as each normalises names. */
  private keys(name: string, ecosystem?: Ecosystem): [string, Ecosystem][] {
    return (ecosystem ? [ecosystem] : ECOSYSTEMS).map((eco) => [nameKey(eco, name), eco]);
  }

  packageUsage(q: PackageUsageQuery): { rows: PackageUsageRow[]; truncated: boolean } {
    const match: string[] = [];
    const params: unknown[] = [];
    for (const [key, eco] of this.keys(q.name, q.ecosystem)) {
      if (q.prefix) {
        match.push('(name_key >= ? AND name_key < ? AND ecosystem = ?)', '(replaced_key >= ? AND replaced_key < ? AND ecosystem = ?)');
        params.push(key, key + PREFIX_END, eco, key, key + PREFIX_END, eco);
      } else {
        match.push('(name_key = ? AND ecosystem = ?)', '(replaced_key = ? AND ecosystem = ?)');
        params.push(key, eco, key, eco);
      }
    }
    let where = `(${match.join(' OR ')})`;
    if (q.direct !== undefined) where += ` AND direct = ${q.direct ? 1 : 0}`;
    if (q.scope === 'prod') where += " AND scope IN ('prod', 'optional', 'peer')";
    else if (q.scope === 'dev') where += " AND scope = 'dev'";
    const [reposWhere, reposParams] = inRepos(q.repos);
    const rows = this.db.prepare(
      `SELECT * FROM deps WHERE ${where}${reposWhere} ORDER BY repo, name_key, ecosystem, version, manifest, lockfile LIMIT ${INVENTORY_QUERY_LIMIT + 1}`,
    ).all(...params, ...reposParams) as any[];
    return limited(rows.map((r) => ({
      repo: r.repo,
      ecosystem: r.ecosystem,
      name: r.name,
      nameKey: r.name_key,
      version: r.version ?? null,
      constraint: r.constraint_text ?? null,
      scope: r.scope ?? null,
      direct: r.direct === null ? null : r.direct === 1,
      manifest: r.manifest ?? null,
      lockfile: r.lockfile ?? null,
      source: r.source,
      sourceHost: r.source_host ?? null,
      alias: r.alias ?? null,
      replacedBy: r.replaced_by ?? null,
      replacedVersion: r.replaced_version ?? null,
      instances: r.instances ?? null,
    })));
  }

  declaredBy(name: string, ecosystem?: Ecosystem, limit = 5): DeclaredRow[] {
    const pairs = this.keys(name, ecosystem);
    const rows: DeclaredRow[] = [];
    const stmt = this.db.prepare(
      'SELECT ecosystem, name, repo, manifest, version FROM declared WHERE name_key = ? AND ecosystem = ? ORDER BY repo, manifest LIMIT ?',
    );
    for (const [key, eco] of pairs) {
      for (const r of stmt.all(key, eco, limit) as any[]) rows.push({ ...r, version: r.version ?? null });
    }
    return rows.slice(0, limit);
  }

  similarPackages(name: string, ecosystem?: Ecosystem, limit = 5): string[] {
    const out = new Set<string>();
    const stmt = this.db.prepare(
      'SELECT DISTINCT name, name_key FROM deps WHERE name_key >= ? AND name_key < ? AND ecosystem = ? ORDER BY name_key LIMIT ?',
    );
    for (const [key, eco] of this.keys(name, ecosystem)) {
      const head = key.slice(0, 3);
      if (head.length < 3) continue;
      for (const r of stmt.all(head, head + PREFIX_END, eco, limit) as any[]) out.add(r.name);
    }
    return [...out].sort().slice(0, limit);
  }

  ownedBy(q: OwnerQuery): { rows: OwnerRefRow[]; truncated: boolean } {
    let where = 'name_key = ?';
    const params: unknown[] = [q.name.toLowerCase()];
    if (q.qualifier !== undefined) {
      const qualifier = q.qualifier.toLowerCase();
      // A Backstage entity's namespace is `default` unless set, whatever the org of the CODEOWNERS team.
      if (q.qualifierFrom === 'org') where += " AND (qualifier = ? OR (source = 'catalog' AND qualifier = 'default'))";
      else if (q.qualifierFrom === 'namespace' && qualifier === 'default') where += " AND (qualifier = ? OR (source = 'codeowners' AND qualifier <> ''))";
      else where += ' AND qualifier = ?';
      params.push(qualifier);
    }
    if (q.kind !== undefined) { where += ' AND kind = ?'; params.push(q.kind.toLowerCase()); }
    if (q.source && q.source !== 'any') { where += ' AND source = ?'; params.push(q.source); }
    const [reposWhere, reposParams] = inRepos(q.repos);
    const rows = this.db.prepare(
      `SELECT * FROM owner_refs WHERE ${where}${reposWhere} ORDER BY repo, source DESC, rule_line, catalog_file, entity_name LIMIT ${INVENTORY_QUERY_LIMIT + 1}`,
    ).all(...params, ...reposParams) as any[];
    return limited(rows.map((r) => ({
      repo: r.repo,
      source: r.source,
      kind: r.kind,
      qualifier: r.qualifier ?? '',
      nameKey: r.name_key,
      raw: r.raw,
      ruleLine: r.rule_line ?? null,
      pattern: r.pattern ?? null,
      files: r.files ?? null,
      catalogFile: r.catalog_file ?? null,
      entityKind: r.entity_kind ?? null,
      entityName: r.entity_name ?? null,
      system: r.system ?? null,
    })));
  }

  similarOwners(name: string, limit = 5): string[] {
    const head = name.toLowerCase().slice(0, 3);
    if (head.length < 3) return [];
    return (this.db.prepare(
      'SELECT DISTINCT name_key FROM owner_refs WHERE name_key >= ? AND name_key < ? ORDER BY name_key LIMIT ?',
    ).all(head, head + PREFIX_END, limit) as { name_key: string }[]).map((r) => r.name_key);
  }

  driftRows(q: { status?: DriftStatus; repos?: readonly string[] } = {}): { rows: DriftRowOut[]; truncated: boolean } {
    let where = '1 = 1';
    const params: unknown[] = [];
    if (q.status) { where += ' AND status = ?'; params.push(q.status); }
    const [reposWhere, reposParams] = inRepos(q.repos);
    const rows = this.db.prepare(
      `SELECT * FROM drift WHERE ${where}${reposWhere} ORDER BY repo, catalog_file, entity_kind, entity_name LIMIT ${INVENTORY_QUERY_LIMIT + 1}`,
    ).all(...params, ...reposParams) as any[];
    return limited(rows.map((r) => ({
      repo: r.repo,
      catalogFile: r.catalog_file,
      entityKind: r.entity_kind,
      entityName: r.entity_name,
      catalogOwner: r.catalog_owner ?? null,
      codeownersLine: r.codeowners_line ?? null,
      codeownersOwners: r.codeowners_owners ? String(r.codeowners_owners).split(' ') : [],
      status: r.status,
    })));
  }

  close(): void {
    this.db.close();
  }
}

export async function readInventoryStatus(blobs: BlobStorePort): Promise<InventoryStatus | null> {
  try {
    return await blobs.getJson<InventoryStatus>(INVENTORY_STATUS_KEY);
  } catch {
    return null;
  }
}

/**
 * Rebuild the inventory when it is out of date, and record the outcome in
 * {@link INVENTORY_STATUS_KEY}. `force` (records re-extracted in a new format
 * this cycle) rebuilds even when the digests match. Never throws: a failed
 * build keeps the previous file live and records the error.
 */
export async function refreshInventory(
  blobs: BlobStorePort,
  basePath: string,
  digests: ReadonlyMap<string, string | undefined>,
  opts: { force?: boolean; log?: (m: string) => void } = {},
): Promise<'built' | 'current' | 'failed'> {
  const log = opts.log ?? (() => {});
  if (!opts.force && !(await inventoryDirty(join(basePath, INVENTORY_FILE), digests))) return 'current';
  const prev = await readInventoryStatus(blobs);
  const started = Date.now();
  try {
    const meta = await buildInventory([...digests.keys()], blobs, basePath, digests);
    const { schemaVersion: _s, ...counts } = meta;
    await blobs.putJson(INVENTORY_STATUS_KEY, { ...counts, lastError: null } satisfies InventoryStatus);
    log(`Inventory: built for ${meta.repoCount} repos in ${Date.now() - started} ms (dependencies for ${meta.withDeps} of ${meta.withManifest}, ownership for ${meta.withOwners}, ${meta.problemRepos} with problems)`);
    return 'built';
  } catch (err) {
    const reason = scrubInventoryString(err instanceof Error ? err.message : String(err)).slice(0, 200);
    log(`WARN inventory: build failed, the previous inventory stays live (${reason})`);
    try {
      await blobs.putJson(INVENTORY_STATUS_KEY, {
        ...(prev ?? { builtAt: null }),
        lastError: { reason, at: new Date().toISOString() },
      } satisfies InventoryStatus);
    } catch { /* status is informational */ }
    return 'failed';
  }
}
