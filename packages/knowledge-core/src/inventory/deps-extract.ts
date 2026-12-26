/**
 * A repo's dependency record, from the manifests and lockfiles of its checkout.
 * Lockfiles decide the resolved versions; manifests decide what is direct.
 */

import { join, posix, relative } from 'node:path';
import { isRepoFile, readRepoFile, repoRealRoot } from '../safe-fs.js';
import { expandGlobs } from '../workspace-detector.js';
import { parseComposerJson, parseComposerLock, type ComposerDep, type ComposerJson, type ComposerPackage } from './composer.js';
import { headCommit, isSkippedPath, isUnsupportedManifest, manifestKind, type ManifestKind } from './discover.js';
import { parseGoMod, parseGoWork, type GoMod, type GoReplace, type GoWork } from './go-mod.js';
import { entriesOf, isObject, parsePackageLock, type JsLock, type LockPackage } from './npm-lock.js';
import { ParseError } from './parse-error.js';
import { parsePnpmLock } from './pnpm-lock.js';
import { classifyScopes } from './reachability.js';
import { parseRequirements, type Requirement } from './requirements.js';
import { scrubInventoryString } from './scrub.js';
import {
  DEPS_RECORD_VERSION,
  type DepEntry,
  type DepsRecord,
  type Ecosystem,
  type ManifestInfo,
  type ProblemReason,
  type Scope,
  type Source,
} from './types.js';
import { nameKey } from './version-match.js';
import { isBerryLock, parseYarnBerry, parseYarnV1 } from './yarn-lock.js';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_MANIFESTS = 1_000;
const MAX_ENTRIES = 50_000;
const MAX_UNSUPPORTED = 50;
const MAX_PROBLEMS = 100;

const ECOSYSTEM: Record<ManifestKind, Ecosystem> = {
  'go.mod': 'go',
  'go.work': 'go',
  'package.json': 'npm',
  'package-lock.json': 'npm',
  'npm-shrinkwrap.json': 'npm',
  'yarn.lock': 'npm',
  'pnpm-lock.yaml': 'npm',
  'composer.json': 'composer',
  'composer.lock': 'composer',
  'requirements.txt': 'pypi',
};

type Section = 'prod' | 'dev' | 'optional' | 'peer';
/** Later ones win when a name is listed twice. */
const SECTIONS: [string, Section][] = [
  ['devDependencies', 'dev'], ['peerDependencies', 'peer'],
  ['dependencies', 'prod'], ['optionalDependencies', 'optional'],
];

interface PackageManifest {
  path: string;
  /** Its folder, '' for the repo root. */
  dir: string;
  info: ManifestInfo;
  declared: Map<string, { spec: string; section: Section }>;
  workspaces: string[];
}

interface Lockfile {
  path: string;
  dir: string;
  lock: JsLock;
}

const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
/** `dir` as seen from `base`, an ancestor or itself. */
const relativeTo = (base: string, dir: string): string => (base ? dir.slice(base.length + 1) : dir);
const joinDir = (dir: string, path: string): string => {
  const joined = posix.join(dir || '.', path).replace(/\/$/, '');
  return joined === '.' ? '' : joined;
};

function parseJson(text: string): Record<string, any> {
  const json = JSON.parse(text);
  if (!isObject(json)) throw new ParseError('invalid JSON');
  return json;
}

function readPackageJson(path: string, text: string): PackageManifest {
  const json = parseJson(text);
  const declared: PackageManifest['declared'] = new Map();
  for (const [field, section] of SECTIONS) {
    for (const [name, spec] of entriesOf(json[field])) declared.set(name, { spec: String(spec), section });
  }
  const globs = Array.isArray(json.workspaces) ? json.workspaces : json.workspaces?.packages;
  return {
    path,
    dir: dirOf(path),
    info: {
      path,
      kind: 'package.json',
      ecosystem: 'npm',
      ...(typeof json.name === 'string' ? { declares: json.name } : {}),
      ...(typeof json.version === 'string' ? { declaresVersion: json.version } : {}),
    },
    declared,
    workspaces: Array.isArray(globs) ? globs.filter((g): g is string => typeof g === 'string') : [],
  };
}

/** What a declared spec alone says: the real name of an alias, and the source. */
function declaredSpec(name: string, spec: string): { name: string; alias?: string; source: Source } {
  // `npm:` names another package, except before a bare range.
  if (spec.startsWith('npm:') && !/^npm:([\d^~*<>=]|v\d)/.test(spec)) {
    const at = spec.indexOf('@', 5);
    const real = spec.slice(4, at < 0 ? undefined : at);
    return { name: real, ...(real === name ? {} : { alias: name }), source: 'registry' };
  }
  if (spec.startsWith('workspace:')) return { name, source: 'workspace' };
  if (isPathSpec(spec)) return { name, source: 'path' };
  if (/^https?:\/\//.test(spec)) return { name, source: /\.git(#|$)/.test(spec) ? 'git' : 'url' };
  if (/^(git[+:@]|ssh:|github:|gitlab:|bitbucket:)|^[\w.-]+\/[\w.-]+(#.*)?$/.test(spec)) return { name, source: 'git' };
  return { name, source: 'registry' };
}

const isPathSpec = (spec: string): boolean => /^(file|link|portal):|^(\.{1,2}|~)?\//.test(spec);

/**
 * The local packages only development leads to, which pass dev on to their own
 * dependencies. Those nothing else uses are prod, and so are cycles among them.
 */
function developmentOnly(
  covered: PackageManifest[],
  declarations: { manifest: PackageManifest; member?: PackageManifest; section: Section }[],
): Set<PackageManifest> {
  const uses = new Map<PackageManifest, { member: PackageManifest; dev: boolean }[]>();
  const used = new Set<PackageManifest>();
  for (const { manifest, member, section } of declarations) {
    if (!member || member === manifest) continue;
    const list = uses.get(manifest) ?? [];
    uses.set(manifest, list);
    list.push({ member, dev: section === 'dev' });
    used.add(member);
  }
  // Sets grow while iterated, which walks the whole graph.
  const prod = new Set(covered.filter((m) => !used.has(m)));
  for (const from of prod) {
    for (const { member, dev } of uses.get(from) ?? []) if (!dev) prod.add(member);
  }
  const devOnly = new Set<PackageManifest>();
  for (const from of prod) {
    for (const { member, dev } of uses.get(from) ?? []) if (dev && !prod.has(member)) devOnly.add(member);
  }
  for (const from of devOnly) {
    for (const { member } of uses.get(from) ?? []) if (!prod.has(member)) devOnly.add(member);
  }
  return devOnly;
}

/** The entries of one JS lockfile and the manifests it covers. */
function jsEntries({ path, dir, lock }: Lockfile, covered: PackageManifest[], byDir: Map<string, PackageManifest>): DepEntry[] {
  const members = new Map(covered.flatMap((m) => (m.info.declares ? [[m.info.declares, m] as const] : [])));
  /** Every declaration with what the lockfile resolves it to. */
  const declarations = covered.flatMap((manifest) =>
    [...manifest.declared].map(([name, { spec, section }]) => {
      const resolved = lock.resolve(relativeTo(dir, manifest.dir), name, spec);
      const member = resolved && 'link' in resolved
        ? byDir.get(joinDir(dir, resolved.link))
        : resolved ? undefined : members.get(name);
      return { manifest, name, spec, section, resolved, member };
    }));

  const devOnly = developmentOnly(covered, declarations);

  let scopes: Map<number, 'prod' | 'dev'> | undefined;
  if (lock.edges) {
    const roots = { prod: new Set<number>(), dev: new Set<number>() };
    for (const d of declarations) {
      if (d.resolved && 'pkg' in d.resolved) {
        roots[d.section === 'dev' || devOnly.has(d.manifest) ? 'dev' : 'prod'].add(d.resolved.pkg);
      }
    }
    scopes = classifyScopes(lock.edges, roots.prod, roots.dev);
  }
  const scopeOf = (p: LockPackage, i: number): Scope => (scopes ? scopes.get(i) ?? 'unknown' : p.scope ?? 'unknown');

  const entries: DepEntry[] = [];
  const directs = new Set<number>();
  const base = (name: string) => ({ ecosystem: 'npm' as const, name, key: '', lockfile: path });
  const fromPackage = (p: LockPackage) => ({
    ...base(p.name),
    version: p.version,
    source: p.source,
    ...(p.sourceHost ? { sourceHost: p.sourceHost } : {}),
    ...(p.instances ? { instances: p.instances } : {}),
  });
  for (const { manifest, name, spec, section, resolved, member } of declarations) {
    const own = { constraint: spec, direct: true, manifest: manifest.path };
    const stated = declaredSpec(name, spec);
    if (resolved && 'pkg' in resolved) {
      const p = lock.packages[resolved.pkg];
      directs.add(resolved.pkg);
      const alias = stated.alias ?? p.alias;
      entries.push({
        ...fromPackage(p),
        ...own,
        scope: scopeOf(p, resolved.pkg),
        ...(alias ? { alias } : {}),
      });
    } else if (resolved || member) {
      // A local folder: a workspace member, or a path dependency.
      const workspace = spec.startsWith('workspace:') || (member !== undefined && !isPathSpec(spec));
      entries.push({
        ...base(stated.name),
        ...own,
        version: workspace ? member?.info.declaresVersion ?? null : null,
        source: workspace ? 'workspace' : 'path',
        scope: section,
      });
    } else {
      // The lockfile is behind the manifest.
      entries.push({ ...base(stated.name), ...own, ...stated, version: null, scope: section });
    }
  }

  const root = covered.find((m) => m.dir === dir)?.path ?? null;
  lock.packages.forEach((p, i) => {
    if (directs.has(i)) return;
    entries.push({
      ...fromPackage(p),
      ...(p.alias ? { alias: p.alias } : {}),
      constraint: null,
      scope: scopeOf(p, i),
      direct: covered.length ? false : null,
      manifest: root,
    });
  });
  return entries;
}

/** A manifest no lockfile governs: its declared constraints only. */
function declaredEntries(manifest: PackageManifest): DepEntry[] {
  return [...manifest.declared].map(([name, { spec, section }]) => ({
    ecosystem: 'npm' as const,
    key: '',
    ...declaredSpec(name, spec),
    version: null,
    constraint: spec,
    scope: section,
    direct: true,
    manifest: manifest.path,
    lockfile: null,
  }));
}

function composerEntries(
  json: { path: string; data: ComposerJson } | undefined,
  lock: { path: string; data: ComposerPackage[] } | undefined,
): DepEntry[] {
  const declared = new Map<string, ComposerDep>(json?.data.requires.map((d) => [d.name.toLowerCase(), d]));
  const base = { ecosystem: 'composer' as const, key: '', manifest: json?.path ?? null };
  const entries: DepEntry[] = [];
  const locked = new Set<string>();
  for (const { name, version, scope, source, sourceHost } of lock?.data ?? []) {
    const d = declared.get(name.toLowerCase());
    locked.add(name.toLowerCase());
    entries.push({
      ...base,
      name,
      version,
      constraint: d?.constraint ?? null,
      scope,
      direct: json ? d !== undefined : null,
      lockfile: lock!.path,
      source,
      ...(sourceHost ? { sourceHost } : {}),
    });
  }
  for (const [key, d] of declared) {
    if (locked.has(key)) continue;
    entries.push({
      ...base,
      name: d.name,
      version: null,
      constraint: d.constraint,
      scope: d.scope,
      direct: true,
      lockfile: null,
      source: d.platform ? 'platform' : 'registry',
    });
  }
  return entries;
}

/** Keeps paths that leave the repo from being clamped at `/`. */
const ABOVE_ROOT = '/1/2/3/4/5/6/7/8/9/10/11/12/13/14/15/16';

/** A go.work replacement path as seen from a module's folder. */
function rebase(path: string, from: string, to: string): string {
  if (path.startsWith('/')) return path;
  const rel = posix.relative(posix.join(ABOVE_ROOT, to), posix.join(ABOVE_ROOT, from, path)) || '.';
  return rel.startsWith('.') ? rel : `./${rel}`;
}

/** A replacement that is a folder, not a module path. */
const isLocalModule = (target: string): boolean => /^\.{0,2}(\/|$)/.test(target);

function goEntries(path: string, mod: GoMod, work: GoReplace[]): DepEntry[] {
  // A replace naming the version beats one for every version; go.work beats go.mod.
  const find = (replaces: GoReplace[], name: string, version: string) =>
    replaces.find((r) => r.old === name && r.oldVersion === version) ??
    replaces.find((r) => r.old === name && r.oldVersion === undefined);
  return mod.requires.map(({ name, version, indirect }) => {
    const r = find(work, name, version) ?? find(mod.replaces, name, version);
    const toPath = r !== undefined && isLocalModule(r.new);
    return {
      ecosystem: 'go' as const,
      name,
      key: '',
      version,
      constraint: null,
      scope: null,
      direct: !indirect,
      manifest: path,
      lockfile: null,
      source: toPath ? 'path' as const : 'proxy' as const,
      ...(r ? { replacedBy: r.new, ...(r.newVersion ? { replacedVersion: r.newVersion } : {}) } : {}),
    };
  });
}

function requirementEntries(path: string, requirements: Requirement[]): DepEntry[] {
  return requirements.map((r) => ({ ecosystem: 'pypi' as const, key: '', ...r, direct: null, manifest: path, lockfile: null }));
}

/** `tracked` is every path `git ls-files` lists. */
export function extractDependencies(repoPath: string, tracked: readonly string[]): DepsRecord {
  const root = repoRealRoot(repoPath);
  const problems: DepsRecord['problems'] = [];
  const manifests: ManifestInfo[] = [];
  const problem = (file: string, reason: ProblemReason, line?: number) => {
    if (problems.length < MAX_PROBLEMS) problems.push({ file, reason, ...(line ? { line } : {}) });
  };

  const unsupported: string[] = [];
  const found: { path: string; kind: ManifestKind }[] = [];
  const present = new Set(tracked);
  for (const path of [...tracked].sort()) {
    if (isSkippedPath(path)) continue;
    const kind = manifestKind(path);
    if (kind) found.push({ path, kind });
    else if (isUnsupportedManifest(path) && unsupported.length < MAX_UNSUPPORTED) unsupported.push(path);
  }
  const truncated: NonNullable<DepsRecord['truncated']> = {};
  if (found.length > MAX_MANIFESTS) {
    truncated.manifests = true;
    found.length = MAX_MANIFESTS;
  }

  /** The file's text, or null with the problem recorded. */
  const read = (path: string): string | null => {
    const abs = join(root, path);
    if (!isRepoFile(root, abs)) {
      problem(path, 'not a regular file inside the repo');
      return null;
    }
    const text = readRepoFile(root, abs, { maxBytes: MAX_BYTES });
    if (text === null) {
      problem(path, 'over 4 MB, not read');
      return null;
    }
    const conflict = text.search(/^<{7} /m);
    if (conflict >= 0) {
      problem(path, 'merge conflict markers', text.slice(0, conflict).split('\n').length);
      return null;
    }
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  };

  const packageJsons = new Map<string, PackageManifest>();
  const jsLocks = new Map<string, Lockfile[]>();
  const composerJsons = new Map<string, { path: string; data: ComposerJson }>();
  const composerLocks = new Map<string, { path: string; data: ComposerPackage[] }>();
  const goMods: { path: string; mod: GoMod; info: ManifestInfo }[] = [];
  const goWorks: { dir: string; work: GoWork }[] = [];
  const requirements: { path: string; data: Requirement[] }[] = [];

  const parseFile = (path: string, kind: ManifestKind, text: string): void => {
    const dir = dirOf(path);
    const info: ManifestInfo = { path, kind, ecosystem: ECOSYSTEM[kind] };
    switch (kind) {
      case 'go.mod': {
        const mod = parseGoMod(text);
        if (mod.module) info.declares = mod.module;
        if (mod.goVersion) info.goVersion = mod.goVersion;
        const [major, minor] = (mod.goVersion ?? '').split('.').map(Number);
        // Since 1.17 go.mod lists every module of the build.
        info.transitiveComplete = major > 1 || (major === 1 && minor >= 17);
        if (present.has(posix.join(dir || '.', 'vendor/modules.txt'))) info.vendored = true;
        goMods.push({ path, mod, info });
        break;
      }
      case 'go.work':
        goWorks.push({ dir, work: parseGoWork(text) });
        break;
      case 'package.json': {
        const manifest = readPackageJson(path, text);
        packageJsons.set(dir, manifest);
        manifests.push(manifest.info);
        return;
      }
      case 'composer.json': {
        const data = parseComposerJson(text);
        if (data.name) info.declares = data.name;
        if (data.version) info.declaresVersion = data.version;
        composerJsons.set(dir, { path, data });
        break;
      }
      case 'composer.lock': {
        const data = parseComposerLock(text);
        info.packages = data.length;
        composerLocks.set(dir, { path, data });
        break;
      }
      case 'requirements.txt':
        requirements.push({ path, data: parseRequirements(text, path) });
        break;
      default: {
        const lock = kind === 'pnpm-lock.yaml' ? parsePnpmLock(text)
          : kind !== 'yarn.lock' ? parsePackageLock(text)
          : isBerryLock(text) ? parseYarnBerry(text) : parseYarnV1(text);
        info.lockfileVersion = lock.lockfileVersion;
        info.packages = lock.packages.length;
        // An empty yarn.lock stands in for one in some repos: it governs nothing.
        if (lock.lockfileVersion === 'yarn-v1' && lock.packages.length === 0) problem(path, 'lockfile has no packages');
        else jsLocks.set(dir, [...(jsLocks.get(dir) ?? []), { path, dir, lock }]);
      }
    }
    manifests.push(info);
  };

  for (const { path, kind } of found) {
    const text = read(path);
    if (text === null) continue;
    try {
      parseFile(path, kind, text);
    } catch (err) {
      // The message can quote the file: logged scrubbed, never stored.
      console.warn(`[inventory] ${scrubInventoryString(path)}: ${scrubInventoryString(String((err as Error).message))}`);
      if (err instanceof ParseError) problem(path, err.reason, err.line);
      else problem(path, err instanceof SyntaxError ? 'invalid JSON' : 'parser error');
    }
  }

  const entries: DepEntry[] = [];
  const add = (more: DepEntry[]) => {
    for (const entry of more) {
      if (entries.length >= MAX_ENTRIES) {
        truncated.entries = true;
        return;
      }
      entries.push(entry);
    }
  };

  for (const { path, mod } of goMods) {
    const work = goWorks.flatMap((w) =>
      w.work.use.some((u) => joinDir(w.dir, u) === dirOf(path))
        ? w.work.replaces.map((r) => (isLocalModule(r.new) ? { ...r, new: rebase(r.new, w.dir, dirOf(path)) } : r))
        : []);
    add(goEntries(path, mod, work));
  }

  // A manifest belongs to the lockfiles of the nearest folder, its own or above, that include it.
  const memberDirs = new Map<string, Set<string>>();
  const globbed = (dir: string): Set<string> => {
    let dirs = memberDirs.get(dir);
    if (!dirs) {
      const globs = packageJsons.get(dir)?.workspaces ?? [];
      dirs = new Set(expandGlobs(join(root, dir), globs).map((d) => relative(root, d)));
      memberDirs.set(dir, dirs);
    }
    return dirs;
  };
  const coveredBy = new Map<Lockfile, PackageManifest[]>();
  for (const manifest of packageJsons.values()) {
    for (let dir = manifest.dir; ; dir = dirOf(dir)) {
      const locks = (jsLocks.get(dir) ?? []).filter(({ lock }) =>
        dir === manifest.dir || lock.importers.includes(relativeTo(dir, manifest.dir)) || globbed(dir).has(manifest.dir));
      for (const lock of locks) {
        const covered = coveredBy.get(lock) ?? [];
        coveredBy.set(lock, covered);
        covered.push(manifest);
      }
      if (locks.length) manifest.info.coveredBy = locks[0].path;
      if (locks.length || !dir) break;
    }
  }
  for (const lock of [...jsLocks.values()].flat()) add(jsEntries(lock, coveredBy.get(lock) ?? [], packageJsons));
  for (const manifest of packageJsons.values()) {
    if (!manifest.info.coveredBy) add(declaredEntries(manifest));
  }

  for (const dir of new Set([...composerJsons.keys(), ...composerLocks.keys()])) {
    const json = composerJsons.get(dir);
    const lock = composerLocks.get(dir);
    if (json && lock) manifests.find((m) => m.path === json.path)!.coveredBy = lock.path;
    add(composerEntries(json, lock));
  }
  for (const { path, data } of requirements) add(requirementEntries(path, data));

  // Every stored string goes through the scrub; the key comes from the scrubbed name.
  const memo = new Map<string, string>();
  const scrub = (s: string): string => {
    let out = memo.get(s);
    if (out === undefined) memo.set(s, (out = scrubInventoryString(s)));
    return out;
  };
  const clean = <T extends object>(o: T): T => {
    for (const [k, v] of Object.entries(o)) if (typeof v === 'string') (o as Record<string, unknown>)[k] = scrub(v);
    return o;
  };
  for (const entry of entries) {
    clean(entry);
    entry.key = nameKey(entry.ecosystem, entry.name);
  }

  return {
    version: DEPS_RECORD_VERSION,
    ...headCommit(root),
    extractedAt: new Date().toISOString(),
    state: 'ok',
    manifests: manifests.map(clean).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
    entries,
    unsupported: unsupported.map(scrub),
    problems: problems.map(clean),
    ...(truncated.manifests || truncated.entries ? { truncated } : {}),
  };
}
