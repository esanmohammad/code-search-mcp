/**
 * find_package_usage (which repos use a package) and get_repo_dependencies
 * (what one repo depends on), from the dependency inventory built at index
 * time (CODE_SEARCH_INVENTORY=1). Package names, versions and paths come from
 * repos: each is printed as one safe line.
 */

import {
  getBlobStore, getInventoryStore, inventoryEnabled, matchesVersion, parseVersionQuery,
  type DepEntry, type DepsRecord, type Ecosystem, type InventoryStore, type ManifestInfo,
  type PackageUsageRow, type RepoStateRow, type VersionMatchMode, type VersionQuery,
} from '@esankhan3/anvil-knowledge-core';
import { resolvedKnowledgeConfig } from '../core/env-config.js';
import { redact } from '../history/redact.js';
import { getComponentLogger } from '../observability/logger.js';
import type { ServerContext } from '../server.js';
import { indexedFolders, indexedRepo } from './coverage.js';
import {
  ANSWER_MAX_TOK4, capAnswer, commitLine, formatArg, header, internalErrorText, oneLine, reposLine, truncatedLine,
} from './output.js';
import { newAnswer } from './untrusted.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

export const ROWS_PER_REPO = 20;
const MAX_REPO_ARGS = 2_000;
const ECOSYSTEMS = ['go', 'npm', 'composer', 'pypi'];

export const repoArg = { type: 'string', minLength: 1, description: 'Repository: name, org/name, github.com/org/name, or an <org>__<repo> folder name' };
export const reposArg = {
  anyOf: [{ type: 'string', minLength: 1 }, { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } }],
  description: 'Only these repos (a name or a list, at most 2,000). Default: all.',
};
const ecosystemArg = { type: 'string', enum: ECOSYSTEMS, description: 'Only this ecosystem. Default: all.' };
const scopeArg = { type: 'string', enum: ['prod', 'dev', 'any'], description: 'prod matches prod, optional and peer; dev matches dev. go and pypi entries have no scope and match only any (default).' };

const TOOLS = [
  {
    name: 'find_package_usage',
    description: 'Which indexed repos use a package, from manifests and lockfiles on the default branch as indexed. Ecosystems: go (go.mod, go.work), npm (package.json, package-lock.json v1–v3, npm-shrinkwrap.json, yarn.lock v1 and berry, pnpm-lock.yaml), composer (composer.json, composer.lock), pypi (requirements*.txt). Each row: repo, resolved version, direct or transitive, prod or dev, and the manifest or lockfile path. Versions are resolved only where a lockfile (or go.mod) pins them; a manifest without lockfile shows its declared constraint. version filters resolved versions: an exact version (1.4.2), a prefix (1.4, 1.x) or a semver range (^1.2, >=1.0 <2, ~1.4 || 2.x). A package name ending in * lists every package with that prefix (at least 3 characters before the *). Not supported: pom.xml, Gradle, .csproj, Cargo, Gemfile, uv.lock, poetry, pyproject.toml.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        package: { type: 'string', minLength: 1, description: 'Package name as published (npm @scope/name, Go module path, composer vendor/name, PyPI name). A trailing * matches a prefix of at least 3 characters.' },
        ecosystem: ecosystemArg,
        version: { type: 'string', minLength: 1, description: 'Version filter on resolved versions: 1.4.2, 1.4, 1.x or a semver range.' },
        versionMatch: { type: 'string', enum: ['auto', 'exact', 'prefix', 'range'], description: 'How to read version (default auto).' },
        direct: { type: 'boolean', description: 'true: direct only; false: transitive only. Default: both.' },
        scope: scopeArg,
        repos: reposArg,
        maxResults: { type: 'integer', minimum: 1, maximum: 500, description: 'Repos shown (default 50); totals cover all.' },
        response_format: formatArg,
      },
      required: ['package'],
    },
  },
  {
    name: 'get_repo_dependencies',
    description: 'What a repo depends on, from its manifests and lockfiles on the default branch as indexed: every go.mod / go.work, package.json with its lockfile (package-lock.json, npm-shrinkwrap.json, yarn.lock, pnpm-lock.yaml), composer.json with composer.lock, and requirements*.txt, in any folder (monorepos included; node_modules and vendor folders are skipped). Grouped by manifest. Direct dependencies by default; direct:false lists transitive ones, and all:true lists both. Shows the resolved version, declared constraint, prod or dev, and the source (registry, private registry host, git, path, workspace). Lists manifests found but not supported (pom.xml, Gradle, .csproj, Cargo, Gemfile, uv.lock, poetry, pyproject.toml) and files that could not be read.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoArg,
        path: { type: 'string', description: 'Only manifests in this folder or below (default: the whole repo).' },
        ecosystem: ecosystemArg,
        direct: { type: 'boolean', description: 'true (default): direct; false: transitive only. Ignored when all is true.' },
        all: { type: 'boolean', description: 'Direct and transitive (default false).' },
        scope: scopeArg,
        package: { type: 'string', minLength: 1, description: 'Only names containing this text (case-insensitive).' },
        maxResults: { type: 'integer', minimum: 1, maximum: 2000, description: 'Rows shown (default 200).' },
        maxTokens: { type: 'integer', minimum: 1000, maximum: 50000, description: 'The answer is cut there and marked truncated (default 10,000).' },
        response_format: { ...formatArg, description: 'detailed (default): one table per manifest, with names and versions. concise: counts per ecosystem, no names; use it to see what a repo is built on, then ask for detailed or use find_package_usage.' },
      },
      required: ['repo'],
    },
  },
];

export function registerDependencyTools() {
  return inventoryEnabled() ? TOOLS : [];
}

// ---------------------------------------------------------------- shared --

export const num = (x: number): string => x.toLocaleString('en-US');
export const count = (x: number, one: string, many = `${one}s`): string => `${num(x)} ${x === 1 ? one : many}`;
/** One table cell: one safe line that cannot end its column. */
export const cell = (text: string, max = 200): string => oneLine(text, max).replace(/\|/g, '\\|');
export const row = (...cells: string[]): string => `| ${cells.join(' | ')} |`;

export const readRecord = <T>(ctx: ServerContext, repo: string, file: 'deps' | 'owners'): Promise<T | null> =>
  getBlobStore(ctx.projectName, resolvedKnowledgeConfig()).getJson<T>(`${repo}/${file}.json`).then((r) => r ?? null, () => null);

export const inventoryStore = (ctx: ServerContext): Promise<InventoryStore | null> =>
  getInventoryStore(ctx.projectName, resolvedKnowledgeConfig());

export const notBuilt = (tool: string): ToolResult =>
  toolError(`${tool}: the dependency inventory is not built yet. index_status shows when the next index cycle ends.`);

/** The `repos` argument as folders, the unknown names as `missing:` items. */
export async function repoFilter(
  ctx: ServerContext, tool: string, value: unknown,
): Promise<{ folders?: string[]; missing: string[] } | ToolResult> {
  if (value === undefined || value === null) return { missing: [] };
  const inputs = (Array.isArray(value) ? value : [value]) as string[];
  if (inputs.length > MAX_REPO_ARGS) return toolError(`${tool}: repos holds more than 2,000 names. Give fewer, or leave it out for all repos.`);
  const found = await indexedFolders(ctx, inputs);
  if (!found) return { folders: inputs, missing: [] };
  return 'error' in found ? toolError(`${tool}: ${found.error}`) : { folders: found.folders, missing: found.missing };
}

type Kind = 'depsState' | 'ownersState';

/** The tool whose one-repo answer says why that repo has no good record. */
const SAYS_WHY: Record<Kind, string> = { depsState: 'get_repo_dependencies', ownersState: 'get_owners' };

/** What an answer says of an ok record that has no commit. */
export const EMPTY_REPO = 'empty repository, no commits';

/** The `missing:` items for repos without a good record. */
export function missingRecords(states: RepoStateRow[], kind: Kind, folders: string[] | undefined): string[] {
  if (!folders) {
    const without = states.filter((s) => s[kind] !== 'ok').length;
    return without ? [`${count(without, 'repo has', 'repos have')} no inventory record (${SAYS_WHY[kind]} on a repo says why)`] : [];
  }
  const byName = new Map(states.map((s) => [s.repo, s]));
  return folders.filter((f) => byName.get(f)?.[kind] !== 'ok')
    .map((f) => `${f} (${byName.get(f)?.[kind] === 'failed' ? 'extraction failed' : 'no inventory record yet'})`);
}

/** What an empty cross-repo answer searched. */
export async function inventoryCoverage(
  ctx: ServerContext, states: RepoStateRow[], kind: Kind, folders: string[] | undefined,
): Promise<string[]> {
  const byName = new Map(states.map((s) => [s.repo, s]));
  if (folders && folders.length <= 5) {
    return Promise.all(folders.map(async (repo) => {
      const state = byName.get(repo);
      if (!state || state[kind] === 'missing') return `${repo}: not extracted yet`;
      if (state[kind] === 'failed') return `${repo}: extraction failed`;
      const record = await readRecord<{ commit: string }>(ctx, repo, kind === 'depsState' ? 'deps' : 'owners');
      if (record?.commit === '') return `${repo}: ${EMPTY_REPO}`;
      const reason = kind === 'depsState' && !state.hasManifest ? ' (no supported manifest)' : '';
      return `${repo}: inventory at ${record?.commit.slice(0, 12) || 'an unknown commit'}${reason}`;
    }));
  }
  const scope = folders ? folders.map((f) => byName.get(f)) : states;
  const ok = scope.filter((s) => s?.[kind] === 'ok').length;
  const without = scope.length - ok;
  return [`searched ${num(ok)} of ${count(scope.length, 'repo')} with an inventory record (${num(without)} missing or failed${
    without ? `; ${SAYS_WHY[kind]} on a repo says why` : ''})`];
}

/** One handler's failure as the fixed error text; the exception goes to the log. */
export async function guarded(name: string, run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run();
  } catch (err) {
    getComponentLogger('code-search-mcp').error(`${name}: ${redact(err instanceof Error ? err.message : String(err)).text}`);
    return toolError(internalErrorText(name, 'E_INDEX_READ'));
  }
}

export const capped = (head: string, body: string[], maxTok4 = ANSWER_MAX_TOK4, how = 'narrow the call'): ToolResult =>
  toolText(capAnswer(body.length ? `${head}\n\n${body.join('\n')}` : head, maxTok4, newAnswer(), how));

export const cutLine = (cuts: string[]): string => (cuts.length ? `truncated: yes, ${cuts.join('; ')}` : truncatedLine());

/** Descending by the numeric parts; a release sorts above its pre-releases. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [, core, rest] = /^v?([\d.]*)(.*)$/s.exec(v)!;
    return { core: core.split('.').map(Number), rest };
  };
  const x = split(a);
  const y = split(b);
  for (let i = 0; i < Math.max(x.core.length, y.core.length); i++) {
    const d = (y.core[i] ?? 0) - (x.core[i] ?? 0);
    if (d) return d;
  }
  return Number(x.rest.startsWith('-')) - Number(y.rest.startsWith('-')) || y.rest.localeCompare(x.rest, 'en', { numeric: true });
}

// ------------------------------------------------------ find_package_usage --

type Usage = PackageUsageRow;

/** The version a filter compares: null when none is locked, undefined when it is not a version (a path). */
function effectiveVersion(r: Usage): string | null | undefined {
  if (r.replacedVersion) return r.replacedVersion;
  if (r.replacedBy && /^\.{0,2}(\/|$)/.test(r.replacedBy)) return undefined;
  return r.version;
}

const where = (r: Usage): string => {
  const file = r.lockfile ?? r.manifest ?? '';
  const slash = r.manifest?.lastIndexOf('/') ?? -1;
  return r.lockfile?.endsWith('pnpm-lock.yaml') && slash > 0 ? `${file} (importer ${r.manifest!.slice(0, slash)})` : file;
};

function versionText(r: Usage): string {
  let v = r.version ?? '';
  if (r.replacedBy) v += ` → ${r.replacedBy}${r.replacedVersion ? ` ${r.replacedVersion}` : /^[./]/.test(r.replacedBy) ? ' (path)' : ''}`;
  if (r.alias) v += ` (as ${r.alias})`;
  return v.trim();
}

const directness = (d: boolean | null): string => (d === null ? 'unknown' : d ? 'direct' : 'transitive');

async function findPackageUsage(ctx: ServerContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = 'find_package_usage';
  const fail = (text: string) => toolError(`${tool}: ${text}`);
  const raw = (args.package as string).trim();
  if (raw.length > 256) return fail('package is longer than 256 characters. Give the package name.');
  const star = raw.indexOf('*');
  if (star >= 0 && star < raw.length - 1) return fail('package takes a * only at its end. Give a name or a prefix.');
  const prefix = star >= 0;
  const name = prefix ? raw.slice(0, -1) : raw;
  if (prefix && name.length < 3) return fail(`package "${oneLine(raw)}" needs at least 3 characters before the *. Give a longer prefix.`);

  const versionArg = (args.version as string | undefined)?.trim();
  const mode = (args.versionMatch as VersionMatchMode | undefined) ?? 'auto';
  let query: VersionQuery | null = null;
  if (versionArg) {
    query = versionArg.length <= 100 ? parseVersionQuery(versionArg, mode) : null;
    if (!query) return fail(`version "${oneLine(versionArg, 100)}" is not a version, a prefix (1.4, 1.x) or a semver range (^1.2, >=1 <2). Fix the version.`);
  }
  const store = await inventoryStore(ctx);
  if (!store) return notBuilt(tool);
  const filter = await repoFilter(ctx, tool, args.repos);
  if ('content' in filter) return filter;

  const ecosystem = args.ecosystem as Ecosystem | undefined;
  const found = store.packageUsage({
    name, prefix, ecosystem, repos: filter.folders,
    direct: args.direct as boolean | undefined,
    scope: args.scope as 'prod' | 'dev' | 'any' | undefined,
  });
  const concise = args.response_format === 'concise';
  const states = store.repoStates(filter.folders);
  const missing = [...filter.missing, ...missingRecords(states, 'depsState', filter.folders)];

  const rows = found.rows.map((r) => {
    const version = effectiveVersion(r);
    const match = !query ? true : typeof version === 'string' ? matchesVersion(query, r.ecosystem, version) : null;
    return { ...r, match, unresolved: version === null };
  }).filter((r) => r.match !== false);
  rows.sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0)
    || compareVersions(a.version ?? '', b.version ?? '') || where(a).localeCompare(where(b), 'en'));
  const byRepo = new Map<string, typeof rows>();
  for (const r of rows) byRepo.set(r.repo, [...(byRepo.get(r.repo) ?? []), r]);
  const maxResults = (args.maxResults as number | undefined) ?? 50;
  const shown = [...byRepo].slice(0, maxResults);

  const label = ecosystem ?? ([...new Set(rows.map((r) => r.ecosystem))].sort().join(', ') || 'all ecosystems');
  const matching = [...byRepo.values()].filter((list) => list.some((r) => r.match)).length;
  const summary = `Found ${count(rows.length, 'place')} in ${count(byRepo.size, 'repo')} for "${oneLine(raw)}" (${label})`
    + (query ? `; version ${oneLine(versionArg!)} (${query.mode}): ${count(matching, 'repo matches', 'repos match')}` : '')
    + (rows.length ? ` (showing ${num(shown.length)})` : '');

  const cuts: string[] = [];
  if (found.truncated) cuts.push('more than 20,000 places match (narrow with ecosystem, version, direct, scope or repos)');
  if (byRepo.size > shown.length) cuts.push(`${count(byRepo.size - shown.length, 'more repo')} not shown (maxResults ${maxResults}; raise it, up to 500, or narrow with version, direct, scope or repos)`);
  const overCap = shown.reduce((sum, [, list]) => sum + Math.max(0, list.length - ROWS_PER_REPO), 0);
  if (overCap) cuts.push(`${count(overCap, 'place')} not shown (${ROWS_PER_REPO} per repo; narrow with version, direct, scope or repos)`);

  const head = header({
    summary,
    truncated: cutLine(cuts),
    repos: reposLine([...byRepo].map(([repo, list]) => [repo, list.length] as [string, number])),
    coverage: rows.length ? [] : await inventoryCoverage(ctx, states, 'depsState', filter.folders),
    missing,
  });

  const body: string[] = [];
  const declared = prefix ? [] : store.declaredBy(name, ecosystem, 5);
  if (!concise && declared.length) {
    body.push(`Declared by: ${declared.map((d) => `${cell(d.repo)} ${cell(d.manifest)}${d.version ? ` (version ${cell(d.version)})` : ''}`).join('; ')}`, '');
  }
  if (!rows.length) {
    const near = store.similarPackages(name, ecosystem, 5);
    if (near.length) body.push(`Did you mean: ${near.map((x) => oneLine(x, 100)).join(', ')}`);
    return capped(head, body);
  }

  if (concise) {
    for (const [repo, list] of shown) {
      const items = list.slice(0, ROWS_PER_REPO).map((r) => {
        const pkg = prefix ? `${oneLine(r.name, 100)} ` : '';
        if (r.match === null) return `${pkg}(${oneLine(r.unresolved ? `${r.constraint ?? 'no version'} declared` : versionText(r) || r.source, 100)}, not compared)`;
        const version = versionText(r) || (r.constraint ? `${r.constraint} declared` : `(${r.source})`);
        return `${pkg}${oneLine(version, 100)} ${directness(r.direct)}${r.scope ? ` ${r.scope}` : ''}`;
      });
      body.push(`${oneLine(repo)}: ${[...new Set(items)].join('; ')}`);
    }
    return capped(head, body);
  }

  const mixed = !ecosystem && new Set(rows.map((r) => r.ecosystem)).size > 1;
  const columns = ['Repo', ...(prefix ? ['Package'] : []), ...(mixed ? ['Ecosystem'] : []), 'Version', 'Direct', 'Scope', 'Where', 'Declared'];
  const table: string[] = [];
  for (const [repo, list] of shown) {
    for (const r of list.slice(0, ROWS_PER_REPO)) {
      if (r.match === null) continue;
      table.push(row(cell(repo), ...(prefix ? [cell(r.name)] : []), ...(mixed ? [r.ecosystem] : []),
        cell(versionText(r)), directness(r.direct), r.scope ?? '', cell(where(r)),
        r.constraint ? cell(`${r.constraint}${r.manifest ? ` in ${r.manifest}` : ''}`) : ''));
    }
    if (list.length > ROWS_PER_REPO) table.push(`… and ${count(list.length - ROWS_PER_REPO, 'more place')} in ${oneLine(repo)}`);
  }
  if (table.some((line) => line.startsWith('|'))) body.push(row(...columns), `|${'---|'.repeat(columns.length)}`, ...table);

  const skipped = shown.flatMap(([, list]) => list.filter((r) => r.match === null));
  if (skipped.length) {
    const group = (list: typeof rows, what: string, text: (r: Usage) => string): string[] => (list.length
      ? [`${count(list.length, 'entry', 'entries')} ${what} (${list.slice(0, 5).map((r) => cell(text(r))).join('; ')}${list.length > 5 ? `; +${num(list.length - 5)} more` : ''})`]
      : []);
    body.push('', `Not compared with the version filter: ${[
      ...group(skipped.filter((r) => r.unresolved), 'without a resolved version',
        (r) => `${r.repo} ${where(r)}${r.lockfile ? '' : ', no lockfile'}${r.constraint ? `, declares ${r.constraint}` : ''}`),
      ...group(skipped.filter((r) => !r.unresolved), 'with a non-semver version',
        (r) => `${r.repo} ${where(r)}, ${r.source}: ${versionText(r)}`),
    ].join('; ')}. Omit version to list them.`);
  }
  return capped(head, body);
}

// --------------------------------------------------- get_repo_dependencies --

const SCOPE_RANK: Record<string, number> = { prod: 0, optional: 1, peer: 2, unknown: 3, dev: 4 };

const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const baseOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

const packageCell = (e: DepEntry): string => (e.alias ? `${e.alias} → ${e.name}` : e.name);

function depVersion(e: DepEntry): string {
  if (e.replacedBy) return `${e.version} → ${e.replacedBy}${e.replacedVersion ? ` ${e.replacedVersion}` : ''}`;
  if (e.version) return e.version;
  return e.source === 'path' || e.source === 'workspace' ? `(${e.source})` : '';
}

function depSource(e: DepEntry): string {
  if (e.replacedBy) return e.source === 'path' ? `replaced by path ${e.replacedBy}` : `replaced by ${e.replacedBy}`;
  const host = e.sourceHost ? ` ${e.sourceHost}` : '';
  if (e.source === 'private-registry') return `private registry${host}`;
  if (e.source === 'path') {
    const path = e.constraint?.replace(/^(file|link|portal):/, '');
    return path ? `path ${path}` : 'path';
  }
  return e.source === 'git' || e.source === 'url' ? `${e.source}${host}` : e.source;
}

/** The inventory's commit of a single-repo answer. */
export const inventoryCommit = (r: { commit: string; commitDate: string } | null): string | undefined =>
  (r?.commit ? commitLine(r.commit, r.commitDate, 'inventory') : undefined);

function groupTitle(manifest: ManifestInfo | undefined, lock: ManifestInfo | undefined, locks: ManifestInfo[]): string {
  const first = manifest ?? lock!;
  const parts = [`## ${first.ecosystem}`, oneLine(first.path)];
  if (first.kind === 'go.mod') {
    const facts = [first.declares ? `module ${first.declares}` : '', first.goVersion ? `go ${first.goVersion}` : ''].filter(Boolean).join(', ');
    return `${parts.join(' · ')}${facts ? ` (${oneLine(facts)})` : ''}`
      + (first.transitiveComplete === false ? ' (transitive list incomplete: go < 1.17)' : '')
      + (first.vendored ? ' (vendored)' : '');
  }
  if (lock) {
    const v = lock.lockfileVersion;
    const facts = [v ? (/^\d/.test(v) ? `v${v}` : v) : '', lock.packages === undefined ? '' : count(lock.packages, 'package')].filter(Boolean).join(', ');
    const title = manifest ? `${parts.join(' · ')} · lockfile ${oneLine(baseOf(lock.path))}` : parts.join(' · ');
    const others = locks.filter((l) => l.path !== lock.path && dirOf(l.path) === dirOf(lock.path) && l.ecosystem === lock.ecosystem);
    return `${title}${facts ? ` (${oneLine(facts)})` : ''}`
      + (others.length ? ` (another lockfile in this folder: ${others.map((l) => oneLine(baseOf(l.path))).join(', ')})` : '');
  }
  return `${parts.join(' · ')}${first.kind === 'requirements.txt' ? '' : ' (no lockfile: declared constraints only)'}`;
}

const isLockfile = (m: ManifestInfo): boolean => /lock|shrinkwrap/.test(m.kind);

/** The concise body: one line per ecosystem with its counts over all rows, no names. */
function ecosystemLines(entries: DepEntry[], all: boolean): string[] {
  const byEcosystem = new Map<Ecosystem, DepEntry[]>();
  for (const e of entries) {
    const list = byEcosystem.get(e.ecosystem);
    if (list) list.push(e);
    else byEcosystem.set(e.ecosystem, [e]);
  }
  return [...byEcosystem].sort(([a], [b]) => (a < b ? -1 : 1)).map(([ecosystem, list]) => {
    const tally = (label: string, of: (e: DepEntry) => boolean): string => {
      const found = list.filter(of).length;
      return found ? `${num(found)} ${label}` : '';
    };
    const facts = [
      Object.keys(SCOPE_RANK).map((s) => tally(s === 'unknown' ? 'of unknown scope' : s, (e) => e.scope === s)),
      all ? [tally('direct', (e) => e.direct === true), tally('transitive', (e) => e.direct === false), tally('of unknown directness', (e) => e.direct === null)] : [],
    ].map((group) => group.filter(Boolean).join(', ')).filter(Boolean).join('; ');
    const paths = [...new Set(list.map((e) => e.manifest ?? e.lockfile ?? ''))];
    return `${ecosystem}: ${count(list.length, 'dependency', 'dependencies')}${facts ? ` (${facts})` : ''} in ${
      paths.length === 1 ? oneLine(paths[0], 200) : count(paths.length, 'manifest')}`;
  });
}

async function getRepoDependencies(ctx: ServerContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = 'get_repo_dependencies';
  const under = ((args.path as string | undefined) ?? '').trim().replace(/^(\.?\/)+/, '').replace(/\/+$/, '');
  if (under.length > 1024) return toolError(`${tool}: path is longer than 1,024 characters. Give a folder of the repo.`);
  const repo = await indexedRepo(ctx, args.repo as string);
  if ('error' in repo) return toolError(`${tool}: ${repo.error}`);
  const name = repo.folder;
  const record = await readRecord<DepsRecord>(ctx, name, 'deps');
  if (!record) return toolError(`${tool}: no dependency inventory for ${name} yet. It is extracted at the repo's next index; index_status shows the cycle.`);

  const within = (path: string): boolean => !under || under === '.' || path === under || path.startsWith(`${under}/`);
  const ecosystem = args.ecosystem as Ecosystem | undefined;
  const scope = (args.scope as string | undefined) ?? 'any';
  const text = (args.package as string | undefined)?.toLowerCase();
  const all = args.all === true;
  const direct = (args.direct as boolean | undefined) ?? true;
  const considered = record.entries.filter((e) =>
    within(e.manifest ?? e.lockfile ?? '')
    && (!ecosystem || e.ecosystem === ecosystem)
    && (scope === 'any' || (scope === 'dev' ? e.scope === 'dev' : ['prod', 'optional', 'peer'].includes(e.scope ?? '')))
    && (!text || e.name.toLowerCase().includes(text) || !!e.alias?.toLowerCase().includes(text)));
  // A requirements file or a lockfile without a manifest cannot say what is direct: shown with the direct ones.
  const selected = all ? considered : considered.filter((e) => (direct ? e.direct !== false : e.direct === false));
  const transitive = considered.filter((e) => e.direct === false).length;
  const unknown = selected.filter((e) => e.direct === null).length;

  const byPath = new Map(record.manifests.map((m) => [m.path, m]));
  // What a covered manifest declares without a locked version (a composer platform requirement) sits with its lockfile.
  const lockOf = (e: DepEntry): string | null => e.lockfile ?? (e.manifest ? byPath.get(e.manifest)?.coveredBy ?? null : null);
  const groups = new Map<string, DepEntry[]>();
  for (const e of selected) {
    const key = JSON.stringify([e.manifest, lockOf(e)]);
    const list = groups.get(key);
    if (list) list.push(e);
    else groups.set(key, [e]);
  }
  const sortKey = (e: DepEntry): string => {
    const path = e.manifest ?? e.lockfile ?? '';
    return `${dirOf(path)}\0${path}\0${e.ecosystem}\0${lockOf(e) ?? ''}`;
  };
  const ordered = [...groups.values()].sort((a, b) => (sortKey(a[0]) < sortKey(b[0]) ? -1 : 1));
  for (const list of ordered) {
    list.sort((a, b) => (SCOPE_RANK[a.scope ?? 'unknown'] - SCOPE_RANK[b.scope ?? 'unknown'])
      || a.name.localeCompare(b.name, 'en') || compareVersions(a.version ?? '', b.version ?? ''));
  }

  const maxResults = (args.maxResults as number | undefined) ?? 200;
  const total = selected.length;
  const manifests = count(new Set(selected.map((e) => e.manifest ?? e.lockfile)).size, 'manifest');
  // The concise form counts every row, so maxResults leaves nothing out of it.
  const concise = args.response_format === 'concise';
  const showing = concise ? '' : `showing ${num(Math.min(total, maxResults))}`;
  const found = all
    ? `Found ${count(total, 'dependency', 'dependencies')} (${num(considered.length - transitive - unknown)} direct, ${num(transitive)} transitive) in ${manifests}`
    : `Found ${count(total, `${direct ? 'direct' : 'transitive'} dependency`, `${direct ? 'direct' : 'transitive'} dependencies`)} in ${manifests}`;
  const asides = (all ? [showing] : [
    unknown ? `${num(unknown)} of them of unknown directness` : '',
    showing,
    direct && transitive ? `${num(transitive)} transitive not shown: direct:false or all:true` : '',
  ]).filter(Boolean).join('; ');
  const summary = asides ? `${found} (${asides})` : found;
  const cuts: string[] = [];
  if (!concise && total > maxResults) cuts.push(`${count(total - maxResults, 'more row')} not shown (maxResults ${maxResults}; raise it, up to 2,000, or narrow with path, ecosystem, scope or package)`);
  if (record.truncated) cuts.push('the record holds only part of the repo (limits: 1,000 manifests, 50,000 entries)');

  const unsupported = record.unsupported.filter(within);
  const problems = record.problems.filter((p) => !p.file || within(p.file));
  const hasManifest = record.manifests.length > 0;
  const head = header({
    title: `# ${name} dependencies`,
    summary,
    truncated: cutLine(cuts),
    coverage: total ? [] : [record.state === 'ok' && !record.commit ? `${name}: ${EMPTY_REPO}`
      : `${name}: inventory at ${record.commit.slice(0, 12) || 'an unknown commit'}${
        record.state === 'failed' ? ' (extraction failed)' : hasManifest ? '' : ' (no supported manifest)'}`],
    commit: inventoryCommit(record),
  });

  const locks = record.manifests.filter(isLockfile);
  const internal = new Map<string, string>();
  const store = concise ? null : await inventoryStore(ctx);
  /** The other indexed repo whose manifest declares this name, '' when none. */
  const declaredIn = (e: DepEntry): string => {
    const key = `${e.ecosystem}\0${e.name}`;
    let other = internal.get(key);
    if (other === undefined) {
      other = store?.declaredBy(e.name, e.ecosystem, 2).find((d) => d.repo !== name)?.repo ?? '';
      internal.set(key, other);
    }
    return other;
  };

  const body: string[] = concise ? ecosystemLines(selected, all) : [];
  let left = concise ? 0 : maxResults;
  for (const list of ordered) {
    if (left <= 0) break;
    const shown = list.slice(0, left);
    left -= shown.length;
    const { manifest } = shown[0];
    const lockfile = lockOf(shown[0]);
    const go = shown[0].ecosystem === 'go';
    if (body.length) body.push('');
    body.push(groupTitle(manifest ? byPath.get(manifest) : undefined, lockfile ? byPath.get(lockfile) : undefined, locks),
      row(go ? 'Module' : 'Package', 'Version', 'Scope', 'Declared', 'Source'), '|---|---|---|---|---|');
    for (const e of shown) {
      const other = declaredIn(e);
      body.push(row(cell(packageCell(e)), cell(depVersion(e)), e.scope ?? '', cell(go ? 'require' : e.constraint ?? ''),
        cell(`${depSource(e)}${other ? ` · declared by ${other}` : ''}`)));
    }
  }

  const notes: string[] = [];
  if (unsupported.length) notes.push(`Also found, not supported in 3.0.0: ${unsupported.map((p) => oneLine(p, 200)).join(', ')}`);
  for (const p of problems) {
    const uncovered = record.manifests.filter((m) => m.kind === 'package.json' && !m.coveredBy && p.file && dirOf(m.path) === dirOf(p.file) && m.path !== p.file);
    notes.push(oneLine(`Could not read: ${p.file || name} (${p.reason}${p.line ? ` at line ${p.line}` : ''})`
      + (/lock|shrinkwrap/.test(baseOf(p.file)) && uncovered.length ? `: ${uncovered.map((m) => m.path).join(', ')} shown with declared constraints only` : ''), 300));
  }
  if (notes.length) body.push(...(body.length ? [''] : []), ...notes);
  if (concise && total) body.push('Names and versions: response_format "detailed", or find_package_usage for one package.');
  return capped(head, body, (args.maxTokens as number | undefined) ?? ANSWER_MAX_TOK4, 'raise maxTokens or narrow with path, ecosystem, scope or package');
}

const HANDLERS: Record<string, (ctx: ServerContext, args: Record<string, unknown>) => Promise<ToolResult>> = {
  find_package_usage: findPackageUsage,
  get_repo_dependencies: getRepoDependencies,
};

export async function handleDependencyTool(
  name: string, args: Record<string, unknown>, ctx: ServerContext,
): Promise<ToolResult | null> {
  const tool = registerDependencyTools().find((t) => t.name === name);
  if (!tool) return null;
  const invalid = validateArgs(tool.inputSchema as InputSchema, args);
  if (invalid) return toolError(`${name}: ${invalid}`);
  return guarded(name, () => HANDLERS[name](ctx, args));
}
