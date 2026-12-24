/**
 * Static JS/TS import resolution for the code graph: tsconfig/jsconfig
 * `paths` and `baseUrl`, bundler / babel / jest aliases and module roots,
 * workspace packages and root-absolute specifiers. A target is always a file
 * among `knownFiles` (the walked sources), or `pkg::<name>` for a workspace
 * package.
 */

import { posix, relative } from 'node:path';
import type { WorkspaceMap } from '../types.js';
import { isRepoFile, isRepoDir, readRepoFile } from '../safe-fs.js';
import { parseJsonc } from './jsonc.js';
import {
  CONFIG_EVAL_LIMITS, emptyRules, evalConfigFile, isRepoSource, normalizeRel,
  type AliasEntry, type ConfigDiagnostics, type ConfigRules, type JestMapper,
} from './config-eval.js';

export const JS_RESOLVE_LIMITS = {
  configBytes: 256 * 1024,
  configFiles: 2000,
  extendsDepth: 10,
  specifierChars: 512,
  /** Alias → package → alias. */
  rewriteDepth: 2,
  /** Package rewrites per specifier: bounds aliases that feed each other. */
  rewrites: 64,
  /** Time spent running jest / babel regex keys per index. Each key is in the
   *  safe subset, but a scope may hold 500 and every specifier that reaches
   *  them runs them all. Sample scopes hold at most 10 mappers: 20,000
   *  specifiers through 10 path mappers measure 7.5 ms (14 ms with the timing),
   *  while 500 keys like `^(.*)(.*)x$` on 1,000 specifiers of 500 characters
   *  would take about 75 s (0.15 ms each). Past the budget the rest are skipped. */
  mapperMs: 1000,
};

export const RESOLVE_EXTENSIONS = [
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts',
  '/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/index.mjs',
];

/** ESM TypeScript imports `./x.js` for `./x.ts`. */
const TS_SOURCES: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

/** The known file a repo-relative module path stands for. */
export function resolveRepoModule(base: string, knownFiles: ReadonlySet<string>): string | null {
  const path = normalizeRel(base);
  if (!isRepoSource(path)) return null;
  if (knownFiles.has(path)) return path;
  for (const ext of RESOLVE_EXTENSIONS) {
    const candidate = path ? path + ext : ext.startsWith('/') ? ext.slice(1) : '';
    if (knownFiles.has(candidate)) return candidate;
  }
  const ext = posix.extname(path);
  for (const source of TS_SOURCES[ext] ?? []) {
    const candidate = path.slice(0, -ext.length) + source;
    if (knownFiles.has(candidate)) return candidate;
  }
  return null;
}

/** The package a bare specifier names (`@scope/name` or `name`). */
export function packageHead(spec: string): string {
  const parts = spec.split('/');
  return spec.startsWith('@') && parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

/** Drop webpack loader prefixes (`raw-loader!x`, `!!x`) and query or fragment
 *  suffixes (`x?inline`, `x#frag`). */
export function stripLoaderAndQuery(spec: string): string {
  let out = spec.slice(spec.lastIndexOf('!') + 1);
  const query = out.indexOf('?');
  if (query >= 0) out = out.slice(0, query);
  const fragment = out.indexOf('#', 1);
  return fragment > 0 ? out.slice(0, fragment) : out;
}

/** A workspace package import: the file it names, else the package node. */
export function resolveWorkspaceImport(spec: string, knownFiles: ReadonlySet<string>, workspaceMap: WorkspaceMap): string | null {
  const name = packageHead(spec);
  const pkg = workspaceMap.nameToPackage.get(name);
  if (!pkg) return null;
  if (spec !== name) {
    const sub = spec.slice(name.length + 1);
    const file = resolveRepoModule(posix.join(pkg.relativePath, sub), knownFiles)
      ?? resolveRepoModule(posix.join(pkg.relativePath, 'src', sub), knownFiles);
    if (file) return file;
  }
  return `pkg::${pkg.name}`;
}

export interface JsResolution {
  target: string | null;
  via: string;
}

interface TsOptions {
  /** Repo-relative. */
  baseUrl?: string;
  paths?: Record<string, unknown>;
  /** Folder of the config that defines `paths`. */
  pathsDir?: string;
}

interface TsConfig extends TsOptions {
  references: string[];
}

interface Scope extends ConfigRules {
  /** A bundler config lives here. */
  bundler: boolean;
}

export interface JsResolveIndex {
  repoPath: string;
  knownFiles: ReadonlySet<string>;
  folders: Set<string>;
  workspaceMap: WorkspaceMap | undefined;
  /** Folder → its tsconfig.json. */
  tsConfigs: Map<string, string>;
  /** Folder → its jsconfig.json: used only when no ancestor has a tsconfig.json. */
  jsConfigs: Map<string, string>;
  /** package.json folder → declared dependency names. */
  dependencies: Map<string, Set<string>>;
  packageDirs: Map<string, string>;
  scopes: Map<string, Scope>;
  meteorRoots: Set<string>;
  diagnostics: ConfigDiagnostics;
  /** Config files read and parsed as JSON, and those extended so far. */
  json: Map<string, unknown>;
  filesRead: number;
  tsCache: Map<string, TsConfig | null>;
  /** Nearest tsconfig → it and what it references, duplicates dropped. */
  tsLists: Map<string, TsConfig[]>;
  cache: Map<string, JsResolution>;
  /** Milliseconds spent in regex keys so far (JS_RESOLVE_LIMITS.mapperMs). */
  mapperMs: number;
}

function ancestors(dir: string): string[] {
  const out: string[] = [];
  let current = dir === '.' ? '' : dir;
  while (current) {
    out.push(current);
    const parent = posix.dirname(current);
    current = parent === '.' ? '' : parent;
  }
  out.push('');
  return out;
}

const parentDir = (rel: string): string => normalizeRel(posix.dirname(rel));

/** A config file's text, within the size and count limits, never via a link. */
function readConfig(index: JsResolveIndex, rel: string): string | null {
  if (index.filesRead >= JS_RESOLVE_LIMITS.configFiles) {
    index.diagnostics.skipped++;
    return null;
  }
  index.filesRead++;
  const content = readRepoFile(index.repoPath, rel, { maxBytes: JS_RESOLVE_LIMITS.configBytes });
  if (content === null) index.diagnostics.skipped++;
  return content;
}

function readJson(index: JsResolveIndex, rel: string): Record<string, unknown> | null {
  if (!index.json.has(rel)) {
    const content = readConfig(index, rel);
    const json = content === null ? undefined : parseJsonc(content);
    if (content !== null && json === undefined) index.diagnostics.skipped++;
    index.json.set(rel, json);
  }
  const json = index.json.get(rel);
  return json && typeof json === 'object' ? json as Record<string, unknown> : null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// ---------------------------------------------------------------------------
// tsconfig / jsconfig
// ---------------------------------------------------------------------------

/** The file an `extends` or `references` entry names, or null. */
function configTarget(index: JsResolveIndex, path: string): string | null {
  const base = normalizeRel(path);
  if (!isRepoSource(base)) return null;
  const candidates = [base, `${base}.json`, posix.join(base, 'tsconfig.json')];
  return candidates.find((c) => isRepoFile(index.repoPath, c)) ?? null;
}

/** `extends`: a relative path, or a path into a workspace package of the repo. */
function extendsTarget(index: JsResolveIndex, dir: string, spec: string): string | null {
  if (spec.startsWith('.')) return configTarget(index, posix.join(dir, spec));
  const name = packageHead(spec);
  const packageDir = index.packageDirs.get(name);
  if (packageDir === undefined) return null;
  return configTarget(index, posix.join(packageDir, spec.slice(name.length + 1) || 'tsconfig.json'));
}

/** A config's effective options. `chain` holds the files being extended, so a
 *  cycle or a chain over the limit stops with what was read. */
function loadTsOptions(index: JsResolveIndex, rel: string, chain: Set<string>, done: Map<string, TsOptions>): TsOptions {
  const known = done.get(rel);
  if (known) return known;
  const json = readJson(index, rel);
  if (!json) return {};
  const dir = parentDir(rel);
  chain.add(rel);
  let options: TsOptions = {};
  for (const spec of [json.extends].flat()) {
    if (typeof spec !== 'string') continue;
    const target = extendsTarget(index, dir, spec);
    if (!target || chain.has(target) || chain.size > JS_RESOLVE_LIMITS.extendsDepth) {
      index.diagnostics.skipped++;
      continue;
    }
    const parent = loadTsOptions(index, target, chain, done);
    options = {
      baseUrl: parent.baseUrl ?? options.baseUrl,
      paths: parent.paths ?? options.paths,
      pathsDir: parent.paths ? parent.pathsDir : options.pathsDir,
    };
  }
  chain.delete(rel);
  const own = record(json.compilerOptions);
  if (typeof own.baseUrl === 'string') options.baseUrl = normalizeRel(posix.join(dir, own.baseUrl));
  if (own.paths && typeof own.paths === 'object') {
    options.paths = record(own.paths);
    options.pathsDir = dir;
  }
  done.set(rel, options);
  return options;
}

function loadTsConfig(index: JsResolveIndex, rel: string): TsConfig | null {
  let config = index.tsCache.get(rel);
  if (config !== undefined) return config;
  const json = readJson(index, rel);
  if (!json) {
    config = null;
  } else {
    const references = (Array.isArray(json.references) ? json.references : []).flatMap((r) => {
      const path = record(r).path;
      const target = typeof path === 'string' ? configTarget(index, posix.join(parentDir(rel), path)) : null;
      return target ? [target] : [];
    });
    config = { ...loadTsOptions(index, rel, new Set(), new Map()), references };
  }
  index.tsCache.set(rel, config);
  return config;
}

/** The nearest tsconfig of `dir` (the nearest jsconfig when no ancestor has
 *  one), then the configs it references. A
 *  solution config can reference hundreds of configs extending one base: those
 *  resolving alike are consulted once. */
function tsConfigsFor(index: JsResolveIndex, dir: string): TsConfig[] {
  const dirs = ancestors(dir);
  const nearest = dirs.map((d) => index.tsConfigs.get(d)).find((rel) => rel !== undefined)
    ?? dirs.map((d) => index.jsConfigs.get(d)).find((rel) => rel !== undefined);
  if (nearest === undefined) return [];
  let list = index.tsLists.get(nearest);
  if (!list) {
    const config = loadTsConfig(index, nearest);
    const all = config ? [config, ...config.references.map((rel) => loadTsConfig(index, rel))] : [];
    list = [];
    for (const c of all) {
      if (c && !list.some((o) => o.paths === c.paths && o.baseUrl === c.baseUrl && o.pathsDir === c.pathsDir)) list.push(c);
    }
    index.tsLists.set(nearest, list);
  }
  return list;
}

interface PathPattern {
  prefix: string;
  suffix: string;
  targets: unknown;
}

/** A `paths` map's `*` patterns, longest prefix first; split once per map. */
const compiledPatterns = new WeakMap<Record<string, unknown>, PathPattern[]>();

function patternsOf(paths: Record<string, unknown>): PathPattern[] {
  let patterns = compiledPatterns.get(paths);
  if (!patterns) {
    patterns = Object.entries(paths).flatMap(([key, targets]) => {
      const [prefix, suffix, extra] = key.split('*');
      return suffix === undefined || extra !== undefined ? [] : [{ prefix, suffix, targets }];
    }).sort((a, b) => b.prefix.length - a.prefix.length);
    compiledPatterns.set(paths, patterns);
  }
  return patterns;
}

/** `paths` targets for `spec`: an exact key, else the `*` pattern with the
 *  longest prefix. */
function pathsTargets(paths: Record<string, unknown>, spec: string): string[] {
  let targets: unknown;
  let star = '';
  if (!spec.includes('*') && Object.hasOwn(paths, spec)) {
    targets = paths[spec];
  } else {
    const match = patternsOf(paths).find((p) => spec.length >= p.prefix.length + p.suffix.length && spec.startsWith(p.prefix) && spec.endsWith(p.suffix));
    if (!match) return [];
    targets = match.targets;
    star = spec.slice(match.prefix.length, spec.length - match.suffix.length);
  }
  if (!Array.isArray(targets)) return [];
  return targets
    .filter((t): t is string => typeof t === 'string' && !t.startsWith('/'))
    .slice(0, CONFIG_EVAL_LIMITS.targets)
    .map((t) => t.replace('*', () => star));
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

function scopeRootOf(index: JsResolveIndex, dir: string): string {
  return ancestors(dir).find((d) => index.dependencies.has(d)) ?? '';
}

function scopeAt(index: JsResolveIndex, root: string): Scope {
  let scope = index.scopes.get(root);
  if (!scope) index.scopes.set(root, scope = { ...emptyRules(), bundler: false });
  return scope;
}

const RULE_KEYS = Object.keys(emptyRules()) as Array<keyof ConfigRules>;
const ruleCount = (scope: Scope): number => RULE_KEYS.reduce((n, key) => n + scope[key].length, 0);

/** Append a file's rules to its scope, up to the per-scope entry limit. */
function addRules(index: JsResolveIndex, scope: Scope, rules: ConfigRules): void {
  let room = CONFIG_EVAL_LIMITS.entries - ruleCount(scope);
  for (const key of RULE_KEYS) {
    const added: unknown[] = rules[key].slice(0, Math.max(room, 0));
    index.diagnostics.skipped += rules[key].length - added.length;
    (scope[key] as unknown[]).push(...added);
    room -= added.length;
  }
}

const BUNDLER_FILE = /^(webpack|(vite|vitest|rollup|nuxt|craco|vue|rspack|rsbuild)\.config\.|config-overrides\.)/;

/** Read the config files `walkDir` collected (absolute paths). tsconfigs are
 *  resolved when first needed. */
export async function buildJsResolveIndex(
  repoPath: string,
  configFiles: readonly string[],
  knownFiles: ReadonlySet<string>,
  workspaceMap?: WorkspaceMap,
): Promise<JsResolveIndex> {
  const index: JsResolveIndex = {
    repoPath, knownFiles, workspaceMap,
    folders: new Set(),
    tsConfigs: new Map(),
    jsConfigs: new Map(),
    dependencies: new Map(),
    packageDirs: new Map(),
    scopes: new Map(),
    meteorRoots: new Set(),
    diagnostics: { skipped: 0, probed: 0 },
    json: new Map(),
    filesRead: 0,
    tsCache: new Map(),
    tsLists: new Map(),
    cache: new Map(),
    mapperMs: 0,
  };
  for (const file of knownFiles) {
    for (const dir of ancestors(parentDir(file))) index.folders.add(dir);
  }
  const files = configFiles.map((f) => relative(repoPath, f)).sort();
  const manifests = files.filter((f) => posix.basename(f) === 'package.json');
  const others: string[] = [];
  for (const rel of files) {
    const name = posix.basename(rel);
    const dir = parentDir(rel);
    if (name === 'release') {
      index.meteorRoots.add(parentDir(dir));
    } else if (name === 'tsconfig.json') {
      index.tsConfigs.set(dir, rel);
    } else if (name === 'jsconfig.json') {
      index.jsConfigs.set(dir, rel);
    } else if (name !== 'package.json' && !name.startsWith('tsconfig.')) {
      others.push(rel);
    }
  }

  // Manifests first: they set the scopes and what counts as a dependency.
  const settingsIn: Array<{ rel: string; content: string }> = [];
  for (const rel of manifests) {
    const dir = parentDir(rel);
    const json = readJson(index, rel);
    const names = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']
      .flatMap((key) => Object.keys(record(json?.[key])));
    index.dependencies.set(dir, new Set(names));
    if (typeof json?.name === 'string') index.packageDirs.set(json.name, dir);
    if (json?.jest || json?.babel) settingsIn.push({ rel, content: JSON.stringify({ jest: json.jest, babel: json.babel }) });
  }
  for (const pkg of workspaceMap?.packages ?? []) {
    index.packageDirs.set(pkg.name, pkg.relativePath === '.' ? '' : pkg.relativePath);
  }

  const exists = (rel: string): boolean => knownFiles.has(rel) || index.folders.has(rel) || isRepoDir(repoPath, rel);
  const apply = async (rel: string, content: string): Promise<void> => {
    const dir = parentDir(rel);
    const scopeRoot = scopeRootOf(index, dir);
    const { diagnostics, ...rules } = await evalConfigFile(rel, content, { dir, scopeRoot, exists });
    index.diagnostics.skipped += diagnostics.skipped;
    index.diagnostics.probed += diagnostics.probed;
    const scope = scopeAt(index, scopeRoot);
    addRules(index, scope, rules);
    if (BUNDLER_FILE.test(posix.basename(rel))) scope.bundler = true;
  };
  for (const { rel, content } of settingsIn) await apply(rel, content);
  for (const rel of others) {
    const content = readConfig(index, rel);
    if (content !== null) await apply(rel, content);
  }
  addDefaultAliases(index, others);
  return index;
}

/** Aliases a framework sets up without naming them, after any explicit ones. */
function addDefaultAliases(index: JsResolveIndex, configFiles: readonly string[]): void {
  const add = (scope: Scope, key: string, path: string): void => {
    scope.aliases.push({ key, mode: 'key', targets: [{ path }] });
  };
  const nuxtScopes = new Set(configFiles
    .filter((rel) => posix.basename(rel).startsWith('nuxt.config.'))
    .map((rel) => scopeRootOf(index, parentDir(rel))));
  for (const root of nuxtScopes) {
    for (const key of ['~~', '@@', '~', '@']) add(scopeAt(index, root), key, root);
  }
  for (const [root, dependencies] of index.dependencies) {
    if (dependencies.has('@vue/cli-service')) add(scopeAt(index, root), '@', posix.join(root, 'src'));
  }
}

// ---------------------------------------------------------------------------
// Resolve
// ---------------------------------------------------------------------------

const UNRESOLVED: JsResolution = { target: null, via: 'unresolved' };

/** True when a package.json between `dir` and the repo root declares `name`. */
export function isDeclaredDependency(index: JsResolveIndex, name: string, dir: string): boolean {
  return ancestors(dir).some((d) => index.dependencies.get(d)?.has(name));
}

function found(target: string | null, via: string): JsResolution | null {
  return target ? { target, via } : null;
}

function firstModule(index: JsResolveIndex, bases: Iterable<string>): string | null {
  for (const base of bases) {
    const target = resolveRepoModule(base, index.knownFiles);
    if (target) return target;
  }
  return null;
}

function resolveRootAbsolute(index: JsResolveIndex, spec: string, dirs: string[]): JsResolution {
  const rest = spec.slice(1);
  const bundler = dirs.map((d) => index.scopes.get(d)).find((s) => s?.bundler);
  const fromRoots = found(firstModule(index, (bundler?.roots ?? []).map((r) => posix.join(r, rest))), 'bundler-roots');
  if (fromRoots) return fromRoots;
  const meteor = dirs.find((d) => index.meteorRoots.has(d));
  if (meteor === undefined) return UNRESOLVED;
  return found(resolveRepoModule(posix.join(meteor, rest), index.knownFiles), 'meteor-root') ?? UNRESOLVED;
}

function matchRest(entry: AliasEntry, spec: string): string | null {
  const { key, mode } = entry;
  if (mode === 'exact') return spec === key ? '' : null;
  if (mode === 'key' && spec !== key && !spec.startsWith(`${key}/`)) return null;
  if ((mode === 'prefix' || mode === 'text') && !spec.startsWith(key)) return null;
  return mode === 'text' ? spec.slice(key.length) : spec.slice(key.length).replace(/^\//, '');
}

/** A regex `find` replaces text: `^~` turns `~a` into `<target>a`, not `<target>/a`.
 *  A key ending in `/` reads as a folder alias, its slash kept. */
const textual = (entry: AliasEntry): boolean => entry.mode === 'text' && !entry.key.endsWith('/');

/** Where an alias path target and the rest of the specifier lead. */
function aliasBase(entry: AliasEntry, path: string, rest: string): string {
  if (!textual(entry)) return posix.join(path, rest);
  return path ? path + rest : rest.replace(/^\//, '');
}

/** The first regex key (jest mapper, babel regex alias) leading to a file,
 *  within the index's time budget for them. */
function resolveMappers(index: JsResolveIndex, mappers: JestMapper[], spec: string, via: string): JsResolution | null {
  for (const [i, mapper] of mappers.entries()) {
    if (index.mapperMs >= JS_RESOLVE_LIMITS.mapperMs) {
      index.diagnostics.skipped += mappers.length - i;
      return null;
    }
    const started = performance.now();
    const match = mapper.re.exec(spec);
    index.mapperMs += performance.now() - started;
    if (!match) continue;
    const target = firstModule(index, mapper.targets.map((t) => t.replace(/\$(\d)/g, (_, n: string) => match[Number(n)] ?? '')));
    if (target) return { target, via };
  }
  return null;
}

interface Budget { rewrites: number }

function resolveAlias(
  index: JsResolveIndex, spec: string, dir: string, scope: Scope, depth: number, budget: Budget,
): JsResolution | null {
  let external = false;
  for (const [entries, via] of [[scope.aliases, 'bundler-alias'], [scope.babelAliases, 'babel-alias']] as const) {
    for (const entry of entries) {
      const rest = matchRest(entry, spec);
      if (rest === null) continue;
      for (const target of entry.targets) {
        if ('path' in target) {
          const file = resolveRepoModule(aliasBase(entry, target.path, rest), index.knownFiles);
          if (file) return { target: file, via };
          continue;
        }
        if ('bare' in target && depth < JS_RESOLVE_LIMITS.rewriteDepth && budget.rewrites > 0) {
          budget.rewrites--;
          const next = textual(entry) ? target.bare + rest : rest ? `${target.bare.replace(/\/$/, '')}/${rest}` : target.bare;
          const rewritten = resolveBare(index, next, dir, depth + 1, budget);
          if (rewritten.target) return { target: rewritten.target, via };
        }
        external = true;
      }
    }
  }
  const mapped = resolveMappers(index, scope.babelMappers, spec, 'babel-alias');
  if (mapped) return mapped;
  return external ? { target: null, via: 'alias-to-package' } : null;
}

/** The nearest package scope that has any rule; outer ones aren't consulted. */
function scopeFor(index: JsResolveIndex, dirs: string[]): Scope | undefined {
  return dirs.map((d) => index.scopes.get(d)).find((s) => s && ruleCount(s) > 0);
}

/** `resolve.modules`, babel `root`, jest `moduleDirectories` / `modulePaths`. */
function resolveRootRules(index: JsResolveIndex, spec: string, dirs: string[], scope: Scope): JsResolution | null {
  const scopeDir = dirs.findIndex((d) => index.scopes.get(d) === scope);
  // Named folders are looked up through each ancestor up to the scope.
  const upward = dirs.slice(0, scopeDir + 1);
  const under = (folders: string[]) => folders.map((f) => posix.join(f, spec));
  const named = (names: string[]) => names.flatMap((n) => upward.map((d) => posix.join(d, n, spec)));
  return found(firstModule(index, [...under(scope.modules), ...named(scope.namedModules)]), 'bundler-modules')
    ?? found(firstModule(index, under(scope.babelRoots)), 'babel-root')
    ?? found(firstModule(index, [...named(scope.jestDirs), ...under(scope.jestPaths)]), 'jest-dirs');
}

/** A non-relative specifier: depends only on the importing file's folder. */
function resolveBare(index: JsResolveIndex, spec: string, dir: string, depth: number, budget: Budget): JsResolution {
  const dirs = ancestors(dir);
  if (spec.startsWith('/')) return resolveRootAbsolute(index, spec, dirs);
  if (index.workspaceMap) {
    const target = resolveWorkspaceImport(spec, index.knownFiles, index.workspaceMap);
    if (target) return { target, via: 'workspace' };
  }
  // A declared dependency is never taken for a local folder of the same name.
  const isDependency = isDeclaredDependency(index, packageHead(spec), dir);
  for (const config of tsConfigsFor(index, dir)) {
    if (config.paths) {
      const base = config.baseUrl ?? config.pathsDir ?? '';
      const target = firstModule(index, pathsTargets(config.paths, spec).map((t) => posix.join(base, t)));
      if (target) return { target, via: 'tsconfig-paths' };
    }
    if (config.baseUrl !== undefined && !isDependency) {
      const target = resolveRepoModule(posix.join(config.baseUrl, spec), index.knownFiles);
      if (target) return { target, via: 'tsconfig-baseUrl' };
    }
  }
  const scope = scopeFor(index, dirs);
  if (!scope) return UNRESOLVED;
  const aliased = resolveAlias(index, spec, dir, scope, depth, budget);
  if (aliased) return aliased;
  if (!isDependency) {
    const rooted = resolveRootRules(index, spec, dirs, scope);
    if (rooted) return rooted;
  }
  return resolveMappers(index, scope.jestMappers, spec, 'jest-mapper') ?? UNRESOLVED;
}

/** What `spec`, imported by the repo-relative file `fromFile`, refers to. */
export function resolveJsSpecifier(index: JsResolveIndex, spec: string, fromFile: string): JsResolution {
  if (spec.length > JS_RESOLVE_LIMITS.specifierChars) return UNRESOLVED;
  const normal = stripLoaderAndQuery(spec);
  if (!normal) return UNRESOLVED;
  try {
    if (normal.startsWith('.')) {
      // `..` is clamped at the repo root.
      const base = posix.resolve('/', posix.dirname(fromFile), normal).slice(1);
      return found(resolveRepoModule(base, index.knownFiles), 'relative') ?? UNRESOLVED;
    }
    const dir = parentDir(fromFile);
    const key = `${dir}\0${normal}`;
    let resolution = index.cache.get(key);
    if (!resolution) {
      resolution = resolveBare(index, normal, dir, 0, { rewrites: JS_RESOLVE_LIMITS.rewrites });
      index.cache.set(key, resolution);
    }
    return resolution;
  } catch {
    return UNRESOLVED;
  }
}
