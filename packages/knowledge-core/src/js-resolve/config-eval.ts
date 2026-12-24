/**
 * Static reading of the module-resolution rules in bundler, jest and babel
 * config files. Config files are untrusted: they are parsed (tree-sitter or
 * JSONC), never executed, and every value is evaluated under fixed limits.
 * Anything outside the supported forms is skipped and counted.
 */

import { posix } from 'node:path';
import type { Node as TSNode } from 'web-tree-sitter';
import { parseTree } from '../tree-sitter-parser.js';
import { parseJsonc } from './jsonc.js';

export const CONFIG_EVAL_LIMITS = {
  depth: 8,
  bindingChain: 5,
  stringChars: 4096,
  targets: 16,
  entries: 500,
  /** Nodes evaluated per file: bounds repeated references (`f(x, x, x…)`). */
  steps: 50_000,
  mapperKeyChars: 200,
  /** Ways through a key's groups, multiplied: `(a|b)(c|d)` has four. */
  mapperKeyPaths: 16,
};

/** Where an alias points: a repo-relative path, a package to resolve again, or
 *  outside the repo's source. */
export type AliasTarget = { path: string } | { bare: string } | { external: true };

export interface AliasEntry {
  key: string;
  /** `key`: the specifier or a sub-path of it; `exact`: the specifier only;
   *  `prefix`: any specifier starting with it; `text`: the same, replaced as
   *  text (a `^literal` regex `find`). */
  mode: 'key' | 'exact' | 'prefix' | 'text';
  targets: AliasTarget[];
}

export interface JestMapper {
  re: RegExp;
  /** Repo-relative path templates holding `$n` captures. */
  targets: string[];
}

export interface ConfigRules {
  aliases: AliasEntry[];
  modules: string[];
  namedModules: string[];
  roots: string[];
  jestMappers: JestMapper[];
  jestDirs: string[];
  jestPaths: string[];
  babelAliases: AliasEntry[];
  /** babel aliases whose key is a regex (`^…`), `\\1` captures as `$1`. */
  babelMappers: JestMapper[];
  babelRoots: string[];
}

export interface ConfigDiagnostics {
  skipped: number;
  probed: number;
}

export interface EvalContext {
  /** The config file's folder, repo-relative ('' = repo root). */
  dir: string;
  /** Folder of the nearest package.json. */
  scopeRoot: string;
  /** True for an indexed file or a folder holding one. */
  exists: (rel: string) => boolean;
}

export function normalizeRel(path: string): string {
  const normal = posix.normalize(path).replace(/\/+$/, '');
  return normal === '.' ? '' : normal;
}

/** False for a normalised path that leaves the repo or enters node_modules. */
export function isRepoSource(rel: string): boolean {
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('/') && !/(^|\/)node_modules(\/|$)/.test(rel);
}

// A jest / babel key is a regex run against every specifier: only shapes that
// cannot backtrack badly are compiled.
const ESCAPE = String.raw`\\[./\\dw-]`;
const LITERAL = String.raw`(?:[^\\^$*+?()[\]{}|]|${ESCAPE})`;
const SAFE_ITEM = [
  String.raw`\(\.[*+]\)(?![*+?{])`,
  String.raw`\((?:\?:)?${LITERAL}*(?:\|${LITERAL}*)*\)(?![*+?{])`,
  String.raw`\[(?:[^\\\]]|\\.)+\](?![*+?{])`,
  String.raw`${LITERAL}(?![*+?{])`,
].join('|');
const SAFE_KEY = new RegExp(String.raw`^\^?(?:${SAFE_ITEM})*\$?$`);

export function isSafeMapperKey(key: string): boolean {
  if (key.length > CONFIG_EVAL_LIMITS.mapperKeyChars || !SAFE_KEY.test(key)) return false;
  // At most two `(.*)` / `(.+)`; one when the key is unanchored, which adds a
  // factor of its own.
  const wildcards = key.match(/\(\.[*+]\)/g)?.length ?? 0;
  if (wildcards > (key.startsWith('^') ? 2 : 1)) return false;
  // Groups in a row multiply: `(a|a)(a|a)…` backtracks exponentially.
  let paths = 1;
  let alternatives = 1;
  for (const [token] of key.matchAll(/\\.|\[(?:[^\\\]]|\\.)*\]|[\s\S]/g)) {
    if (token === '(') alternatives = 1;
    else if (token === '|') alternatives++;
    else if (token === ')') paths *= alternatives;
  }
  return paths <= CONFIG_EVAL_LIMITS.mapperKeyPaths;
}

type Kind = 'bundler' | 'jest' | 'babel' | 'package';

function kindOf(name: string): Kind {
  if (name === 'package.json') return 'package';
  if (name.startsWith('jest.config.')) return 'jest';
  if (name === '.babelrc' || name.startsWith('.babelrc.') || name.startsWith('babel.config.')) return 'babel';
  return 'bundler';
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

function unescapeJs(text: string): string {
  return text.replace(/\\(u\{[0-9a-fA-F]{1,6}\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_, e: string) => {
    if (e.length === 1) return ESCAPES[e] ?? e;
    const code = parseInt(e.replace(/[ux{}]/g, ''), 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

const literalString = (node: TSNode): string => unescapeJs(node.text.slice(1, -1));

function keyOf(pair: TSNode): string | undefined {
  const key = pair.childForFieldName('key');
  if (key?.type === 'property_identifier') return key.text;
  return key?.type === 'string' ? literalString(key) : undefined;
}

const field = (node: TSNode, name: string): TSNode | null => node.childForFieldName(name);
const namedChildren = (node: TSNode): TSNode[] => node.namedChildren.filter((c): c is TSNode => !!c && c.type !== 'comment');
const callArgs = (call: TSNode): TSNode[] => {
  const args = field(call, 'arguments');
  return args ? namedChildren(args) : [];
};

type Value = { path: string } | { lit: string };
const textOf = (v: Value): string => ('path' in v ? v.path || '.' : v.lit);

const TRANSPARENT = new Set(['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression']);
const RESOLVE_CALLS = new Set(['path.resolve', 'resolve', 'path.posix.resolve', 'upath.resolve']);
const JOIN_CALLS = new Set(['path.join', 'join', 'path.posix.join', 'upath.join']);

class Evaluator {
  private steps = 0;
  private readonly memo = new Map<string, Value[]>();

  constructor(
    private readonly ctx: EvalContext,
    private readonly bindings: Map<string, TSNode>,
    private readonly diagnostics: ConfigDiagnostics,
  ) {}

  /** Follow `const x = y` chains to the bound expression. */
  deref(node: TSNode): TSNode {
    let current = node;
    for (let i = 0; i < CONFIG_EVAL_LIMITS.bindingChain && current.type === 'identifier'; i++) {
      const bound = this.bindings.get(current.text);
      if (!bound) break;
      current = bound;
    }
    return current;
  }

  binding(name: string): TSNode | undefined {
    return this.bindings.get(name);
  }

  /** The values an expression can take (two or more for `a ? b : c`); empty
   *  when it isn't a supported form. */
  values(node: TSNode, depth = 0, chain = 0): Value[] {
    if (depth > CONFIG_EVAL_LIMITS.depth || ++this.steps > CONFIG_EVAL_LIMITS.steps) return [];
    return this.evaluate(node, depth, chain)
      .filter((v) => textOf(v).length <= CONFIG_EVAL_LIMITS.stringChars)
      .slice(0, CONFIG_EVAL_LIMITS.targets);
  }

  /** Every combination of the values of `nodes`; empty when one is unsupported. */
  private combine(nodes: TSNode[], depth: number, chain: number): Value[][] {
    let rows: Value[][] = [[]];
    for (const node of nodes) {
      const values = this.values(node, depth + 1, chain);
      rows = rows.flatMap((row) => values.map((v) => [...row, v])).slice(0, CONFIG_EVAL_LIMITS.targets);
      if (rows.length === 0) break;
    }
    return rows;
  }

  private evaluate(node: TSNode, depth: number, chain: number): Value[] {
    if (TRANSPARENT.has(node.type)) {
      const inner = namedChildren(node)[0];
      return inner ? this.values(inner, depth + 1, chain) : [];
    }
    switch (node.type) {
      case 'string':
        return [{ lit: literalString(node) }];
      case 'template_string':
        return this.template(node, depth, chain);
      case 'identifier':
        return this.identifier(node.text, depth, chain);
      case 'binary_expression': {
        const left = field(node, 'left');
        const right = field(node, 'right');
        if (field(node, 'operator')?.text !== '+' || !left || !right) return [];
        return this.combine([left, right], depth, chain).flatMap(([a, b]): Value[] => {
          if ('path' in b) return [];
          return 'path' in a ? [{ path: normalizeRel(textOf(a) + b.lit) }] : [{ lit: a.lit + b.lit }];
        });
      }
      case 'ternary_expression': {
        const then = field(node, 'consequence');
        const other = field(node, 'alternative');
        return then && other ? [...this.values(then, depth + 1, chain), ...this.values(other, depth + 1, chain)] : [];
      }
      case 'member_expression': {
        const object = field(node, 'object');
        return object?.type === 'new_expression' && field(node, 'property')?.text === 'pathname'
          ? this.values(object, depth + 1, chain)
          : [];
      }
      case 'new_expression':
        return this.url(node, depth, chain);
      case 'call_expression':
        return this.call(node, depth, chain);
      default:
        return [];
    }
  }

  private identifier(name: string, depth: number, chain: number): Value[] {
    if (name === '__dirname') return [{ path: this.ctx.dir }];
    const bound = this.bindings.get(name);
    if (!bound || chain >= CONFIG_EVAL_LIMITS.bindingChain) return [];
    const key = `${name}:${chain}:${depth}`;
    let values = this.memo.get(key);
    if (!values) {
      this.memo.set(key, []); // `const a = a + 'x'`
      this.memo.set(key, values = this.values(bound, depth + 1, chain + 1));
    }
    return values;
  }

  private template(node: TSNode, depth: number, chain: number): Value[] {
    let parts: Array<{ text: string; isPath: boolean }> = [{ text: '', isPath: false }];
    for (const child of node.children) {
      if (!child || child.type === '`') continue;
      let next: Value[];
      if (child.type === 'string_fragment') next = [{ lit: child.text }];
      else if (child.type === 'escape_sequence') next = [{ lit: unescapeJs(child.text) }];
      else if (child.type === 'template_substitution' && namedChildren(child)[0]) {
        next = this.values(namedChildren(child)[0], depth + 1, chain);
      } else return [];
      parts = parts
        .flatMap((p) => next.map((v) => ({ text: p.text + textOf(v), isPath: p.isPath || 'path' in v })))
        .filter((p) => p.text.length <= CONFIG_EVAL_LIMITS.stringChars)
        .slice(0, CONFIG_EVAL_LIMITS.targets);
    }
    return parts.map((p) => (p.isPath ? { path: normalizeRel(p.text) } : { lit: p.text }));
  }

  /** `new URL('./x', import.meta.url)`. */
  private url(node: TSNode, depth: number, chain: number): Value[] {
    const args = callArgs(node);
    if (field(node, 'constructor')?.text !== 'URL' || args.length !== 2 || args[1].text !== 'import.meta.url') return [];
    return this.values(args[0], depth + 1, chain)
      .flatMap((v) => ('lit' in v ? [{ path: normalizeRel(posix.join(this.ctx.dir, v.lit)) }] : []));
  }

  private call(node: TSNode, depth: number, chain: number): Value[] {
    const name = field(node, 'function')?.text ?? '';
    const args = callArgs(node);
    if (name === 'process.cwd') return [{ path: this.ctx.scopeRoot }];
    if (name === 'fileURLToPath' || name === 'url.fileURLToPath') return args[0] ? this.values(args[0], depth + 1, chain) : [];
    if (name === 'require.resolve') {
      return (args[0] ? this.values(args[0], depth + 1, chain) : [])
        .flatMap((v) => ('lit' in v && v.lit.startsWith('.') ? [{ path: normalizeRel(posix.join(this.ctx.dir, v.lit)) }] : []));
    }
    if (RESOLVE_CALLS.has(name)) {
      return this.combine(args, depth, chain).flatMap((row): Value[] => {
        let current: string | undefined;
        for (const v of row) {
          if ('path' in v) current = v.path;
          else if (v.lit.startsWith('/')) return []; // a path of the build machine
          else current = posix.join(current ?? this.ctx.scopeRoot, v.lit);
        }
        return [{ path: normalizeRel(current ?? this.ctx.scopeRoot) }];
      });
    }
    if (JOIN_CALLS.has(name)) {
      return this.combine(args, depth, chain).map((row): Value => {
        const joined = posix.join(...row.map(textOf), '');
        return row[0] && 'path' in row[0] ? { path: normalizeRel(joined) } : { lit: joined.replace(/(.)\/$/, '$1') };
      });
    }
    // An unknown helper taking one literal path (`paths.base('./app')`): accept
    // it only where the repo has that file or folder.
    if (name === 'require' || args.length !== 1 || args[0].type !== 'string') return [];
    const literal = literalString(args[0]);
    for (const base of [this.ctx.dir, this.ctx.scopeRoot, '']) {
      const path = normalizeRel(posix.join(base, literal));
      if (path && isRepoSource(path) && this.ctx.exists(path)) {
        this.diagnostics.probed++;
        return [{ path }];
      }
    }
    return [];
  }

  target(v: Value): AliasTarget {
    let path: string;
    if ('path' in v) path = v.path;
    else if (/^\.\.?(\/|$)/.test(v.lit)) path = normalizeRel(posix.join(this.ctx.dir, v.lit));
    else if (v.lit.startsWith('/')) {
      const inRepo = normalizeRel(v.lit.slice(1));
      path = this.ctx.exists(inRepo) ? inRepo : normalizeRel(posix.join(this.ctx.scopeRoot, v.lit.slice(1)));
    } else {
      return /(^|\/)node_modules(\/|$)/.test(v.lit) ? { external: true } : { bare: v.lit };
    }
    return isRepoSource(path) ? { path } : { external: true };
  }

  /** One alias key and every value it can point to. */
  entry(key: string, mode: AliasEntry['mode'], values: Value[], out: AliasEntry[]): void {
    const targets = values.map((v) => this.target(v));
    if (mode === 'key' && key.endsWith('$')) {
      mode = 'exact';
      key = key.slice(0, -1);
    } else if (mode === 'key' && key.endsWith('/')) {
      mode = 'prefix';
    }
    if (!key || targets.length === 0 || out.length >= CONFIG_EVAL_LIMITS.entries) {
      this.diagnostics.skipped++;
      return;
    }
    if (targets.length > CONFIG_EVAL_LIMITS.targets) this.diagnostics.skipped++;
    out.push({ key, mode, targets: targets.slice(0, CONFIG_EVAL_LIMITS.targets) });
  }

  /** An `alias` value: the object form, the `[{ find, replacement }]` form, or
   *  a binding or ternary of them. */
  aliases(node: TSNode, out: AliasEntry[], depth = 0): void {
    if (depth > CONFIG_EVAL_LIMITS.depth || ++this.steps > CONFIG_EVAL_LIMITS.steps) return;
    const value = this.deref(node);
    if (TRANSPARENT.has(value.type)) {
      for (const child of namedChildren(value).slice(0, 1)) this.aliases(child, out, depth + 1);
    } else if (value.type === 'ternary_expression') {
      for (const name of ['consequence', 'alternative']) {
        const branch = field(value, name);
        if (branch) this.aliases(branch, out, depth + 1);
      }
    } else if (value.type === 'object' || value.type === 'array') {
      for (const child of namedChildren(value)) {
        if (out.length >= CONFIG_EVAL_LIMITS.entries || this.steps > CONFIG_EVAL_LIMITS.steps) {
          this.diagnostics.skipped++;
          break;
        }
        if (child.type === 'spread_element') {
          const spread = namedChildren(child)[0];
          if (spread) this.aliases(spread, out, depth + 1);
        } else if (value.type === 'array') {
          this.findReplacement(child, out);
        } else {
          this.property(child, out);
        }
      }
    } else {
      this.diagnostics.skipped++;
    }
  }

  private property(child: TSNode, out: AliasEntry[]): void {
    if (child.type === 'shorthand_property_identifier') {
      const bound = this.bindings.get(child.text);
      this.entry(child.text, 'key', bound ? this.values(bound) : [], out);
      return;
    }
    const key = child.type === 'pair' ? keyOf(child) : undefined;
    const value = child.type === 'pair' ? field(child, 'value') : null;
    if (key === undefined || !value) {
      this.diagnostics.skipped++;
    } else if (value.type !== 'false') { // webpack "ignore module"
      const nodes = value.type === 'array' ? namedChildren(value).slice(0, CONFIG_EVAL_LIMITS.entries) : [value];
      this.entry(key, 'key', nodes.flatMap((n) => this.values(n)), out);
    }
  }

  private findReplacement(element: TSNode, out: AliasEntry[]): void {
    const pairs = new Map(namedChildren(element).filter((c) => c.type === 'pair').map((c) => [keyOf(c), field(c, 'value')]));
    const find = pairs.get('find');
    const replacement = pairs.get('replacement');
    if (!find || !replacement) {
      this.diagnostics.skipped++;
      return;
    }
    if (find.type === 'string') {
      this.entry(literalString(find), 'key', this.values(replacement), out);
      return;
    }
    // A regex `find` only as `^literal`.
    const pattern = find.type === 'regex' ? field(find, 'pattern')?.text : undefined;
    const literal = pattern?.match(/^\^((?:[^\\^$.*+?()[\]{}|]|\\[^A-Za-z0-9])+)$/)?.[1];
    if (literal === undefined) this.diagnostics.skipped++;
    else this.entry(literal.replace(/\\(.)/g, '$1'), 'text', this.values(replacement), out);
  }
}

interface JestSettings {
  rootDir: string;
  mappers: Array<{ key: string; targets: Value[] }>;
  directories: Value[];
  paths: Value[];
}

function addJest(settings: JestSettings, ctx: EvalContext, rules: ConfigRules, diagnostics: ConfigDiagnostics): void {
  const rootDir = settings.rootDir;
  /** `<rootDir>/x` and `./x` as repo paths; anything else is a package name. */
  const repoPath = (v: Value): string | undefined => {
    if ('path' in v) return v.path;
    if (v.lit.startsWith('<rootDir>')) return normalizeRel(posix.join(rootDir || '.', v.lit.slice('<rootDir>'.length)));
    return /^\.\.?(\/|$)/.test(v.lit) ? normalizeRel(posix.join(rootDir || '.', v.lit)) : undefined;
  };
  for (const { key, targets } of settings.mappers) {
    // Mappers into test doubles say nothing about the code.
    const paths = targets.filter((v) => !/mock/i.test(textOf(v))).map(repoPath).filter((p): p is string => p !== undefined);
    if (paths.length === 0) continue;
    let re: RegExp | undefined;
    if (isSafeMapperKey(key)) {
      try { re = new RegExp(key); } catch { /* counted below */ }
    }
    if (!re) diagnostics.skipped++;
    else rules.jestMappers.push({ re, targets: paths.slice(0, CONFIG_EVAL_LIMITS.targets) });
  }
  for (const v of settings.directories) {
    if ('path' in v) rules.jestPaths.push(v.path);
    else if (v.lit === 'node_modules') continue;
    else if (v.lit.startsWith('<rootDir>')) rules.jestPaths.push(repoPath(v)!);
    else if (v.lit.includes('/')) rules.jestPaths.push(normalizeRel(posix.join(ctx.scopeRoot, v.lit)));
    else rules.jestDirs.push(v.lit);
  }
  for (const v of settings.paths) {
    rules.jestPaths.push(repoPath(v) ?? normalizeRel(posix.join(rootDir, textOf(v))));
  }
}

const BABEL_PLUGINS = new Set(['module-resolver', 'babel-plugin-module-resolver']);

/** A babel alias whose key starts with `^` is a regex, its target holding `\\1`
 *  (or `$1`) captures: compiled only inside the safe subset, like a jest mapper. */
function addBabelMapper(key: string, targets: AliasTarget[], rules: ConfigRules, diagnostics: ConfigDiagnostics): void {
  const paths = targets.flatMap((t) => ('path' in t ? [t.path.replace(/\\(\d)/g, '$$$1')] : []));
  let re: RegExp | undefined;
  if (paths.length > 0 && isSafeMapperKey(key)) {
    try { re = new RegExp(key); } catch { /* counted below */ }
  }
  if (!re) diagnostics.skipped++;
  else rules.babelMappers.push({ re, targets: paths.slice(0, CONFIG_EVAL_LIMITS.targets) });
}

/** A babel `root` entry: a folder, relative to the config, possibly a glob. */
function babelRoot(v: Value, ctx: EvalContext): string {
  return 'path' in v ? v.path : normalizeRel(posix.join(ctx.dir, v.lit.replace(/(^|\/)\*\*?$/, '') || '.'));
}

/** jest / babel settings held as data: JSON config files and package.json keys. */
function fromJson(json: unknown, kind: Kind, ctx: EvalContext, rules: ConfigRules, evaluator: Evaluator, diagnostics: ConfigDiagnostics): void {
  if (!json || typeof json !== 'object') return;
  const object = json as Record<string, unknown>;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter(
    (s): s is string => typeof s === 'string' && s.length <= CONFIG_EVAL_LIMITS.stringChars,
  );
  const lits = (v: unknown): Value[] => strings(v).slice(0, CONFIG_EVAL_LIMITS.entries).map((lit) => ({ lit }));
  const jest = kind === 'package' ? object.jest : kind === 'jest' ? object : undefined;
  if (jest && typeof jest === 'object') {
    const settings = jest as Record<string, unknown>;
    const rootDir = typeof settings.rootDir === 'string' ? normalizeRel(posix.join(ctx.dir, settings.rootDir)) : ctx.dir;
    const mappers = Object.entries(settings.moduleNameMapper ?? {}).slice(0, CONFIG_EVAL_LIMITS.entries)
      .map(([key, v]) => ({ key, targets: lits(v) }));
    addJest({ rootDir, mappers, directories: lits(settings.moduleDirectories ?? []), paths: lits(settings.modulePaths ?? []) }, ctx, rules, diagnostics);
  }
  const babel = kind === 'package' ? object.babel : kind === 'babel' ? object : undefined;
  const stack: unknown[] = [babel];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node) && typeof node[0] === 'string' && BABEL_PLUGINS.has(node[0]) && node[1] && typeof node[1] === 'object') {
      const options = node[1] as { root?: unknown; alias?: unknown };
      rules.babelRoots.push(...lits(options.root).map((v) => babelRoot(v, ctx)));
      for (const [key, v] of Object.entries(options.alias ?? {})) {
        if (typeof v !== 'string' || v.length > CONFIG_EVAL_LIMITS.stringChars) diagnostics.skipped++;
        else if (key.startsWith('^')) addBabelMapper(key, [evaluator.target({ lit: v })], rules, diagnostics);
        else evaluator.entry(key, 'key', [{ lit: v }], rules.babelAliases);
      }
    } else {
      stack.push(...Object.values(node).reverse());
    }
  }
}

const PAIR_KEYS = new Set(['alias', 'modules', 'roots', 'moduleNameMapper', 'moduleDirectories', 'modulePaths', 'rootDir']);

/** `x.alias` or `x.alias.set(…)` — the receiver of a webpack-chain `.set`. */
function isAliasChain(node: TSNode): boolean {
  let current = node;
  while (current.type === 'call_expression') {
    const fn = field(current, 'function');
    const object = fn && field(fn, 'object');
    if (!object || field(fn, 'property')?.text !== 'set') return false;
    current = object;
  }
  return current.type === 'member_expression' && field(current, 'property')?.text === 'alias';
}

interface Found {
  bindings: Map<string, TSNode>;
  /** `key: value` pairs of interest, in file order. */
  pairs: Array<{ key: string; value: TSNode }>;
  /** webpack-chain `alias.set(key, value)` argument pairs. */
  sets: TSNode[][];
  /** `['module-resolver', options]` options. */
  resolverOptions: TSNode[];
}

function scan(root: TSNode): Found {
  const found: Found = { bindings: new Map(), pairs: [], sets: [], resolverOptions: [] };
  const shorthand: string[] = [];
  const stack: TSNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const children = namedChildren(node);
    if (node.type === 'variable_declarator') {
      const name = field(node, 'name');
      const value = field(node, 'value');
      if (name?.type === 'identifier' && value && !found.bindings.has(name.text)) found.bindings.set(name.text, value);
    } else if (node.type === 'pair') {
      const key = keyOf(node);
      const value = field(node, 'value');
      if (key !== undefined && value && PAIR_KEYS.has(key)) found.pairs.push({ key, value });
    } else if (node.type === 'shorthand_property_identifier' && PAIR_KEYS.has(node.text)) {
      shorthand.push(node.text);
    } else if (node.type === 'call_expression') {
      const fn = field(node, 'function');
      const args = callArgs(node);
      const object = fn?.type === 'member_expression' ? field(fn, 'object') : null;
      if (object && field(fn!, 'property')?.text === 'set' && args.length === 2 && isAliasChain(object)) {
        found.sets.push(args);
      } else if (fn?.text === 'alias' && args[0]?.type === 'object') {
        // @rollup/plugin-alias: `alias({ entries })`.
        for (const pair of namedChildren(args[0])) {
          const value = pair.type === 'pair' && keyOf(pair) === 'entries' ? field(pair, 'value') : null;
          if (value) found.pairs.push({ key: 'alias', value });
        }
      }
    } else if (node.type === 'array' && children[0]?.type === 'string' && children[1] && BABEL_PLUGINS.has(literalString(children[0]))) {
      found.resolverOptions.push(children[1]);
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  for (const key of shorthand) {
    const value = found.bindings.get(key);
    if (value) found.pairs.push({ key, value });
  }
  // A chain nests its first call innermost: restore the written order.
  found.sets.sort((a, b) => a[0].startIndex - b[0].startIndex);
  return found;
}

/** Bundler, jest or babel settings written as code. */
function fromSyntax(found: Found, kind: Kind, ctx: EvalContext, rules: ConfigRules, evaluator: Evaluator, diagnostics: ConfigDiagnostics): void {
  const elements = (node: TSNode): TSNode[] => {
    const value = evaluator.deref(node);
    return value.type === 'array' ? namedChildren(value).slice(0, CONFIG_EVAL_LIMITS.entries) : [];
  };
  const valuesOf = (key: string): Value[] => found.pairs
    .filter((p) => p.key === key).flatMap((p) => elements(p.value)).slice(0, CONFIG_EVAL_LIMITS.entries)
    .flatMap((n) => evaluator.values(n));

  if (kind === 'bundler') {
    for (const { key, value } of found.pairs) {
      if (key === 'alias') evaluator.aliases(value, rules.aliases);
    }
    for (const [key, value] of found.sets) {
      if (key.type === 'string') evaluator.entry(literalString(key), 'key', evaluator.values(value), rules.aliases);
      else diagnostics.skipped++;
    }
    rules.roots.push(...valuesOf('roots').flatMap((v) => ('path' in v ? [v.path] : [])));
    for (const v of valuesOf('modules')) {
      if ('path' in v) rules.modules.push(v.path);
      else if (v.lit.startsWith('/')) rules.modules.push(normalizeRel(posix.join(ctx.scopeRoot, v.lit.slice(1))));
      else if (v.lit !== 'node_modules') rules.namedModules.push(normalizeRel(v.lit));
    }
  } else if (kind === 'jest') {
    const rootDirPair = found.pairs.find((p) => p.key === 'rootDir');
    const rootDirValue = rootDirPair ? evaluator.values(rootDirPair.value)[0] : undefined;
    let rootDir = ctx.dir;
    if (rootDirValue) rootDir = 'path' in rootDirValue ? rootDirValue.path : normalizeRel(posix.join(ctx.dir, rootDirValue.lit));
    const mappers: JestSettings['mappers'] = [];
    for (const { key, value } of found.pairs) {
      if (key !== 'moduleNameMapper') continue;
      const object = evaluator.deref(value);
      if (object.type !== 'object') continue;
      for (const pair of namedChildren(object).slice(0, CONFIG_EVAL_LIMITS.entries)) {
        const name = pair.type === 'pair' ? keyOf(pair) : undefined;
        const target = pair.type === 'pair' ? field(pair, 'value') : null;
        if (name === undefined || !target) {
          diagnostics.skipped++;
          continue;
        }
        const nodes = target.type === 'array' ? namedChildren(target).slice(0, CONFIG_EVAL_LIMITS.targets) : [target];
        mappers.push({ key: name, targets: nodes.flatMap((n) => evaluator.values(n)) });
      }
    }
    addJest({ rootDir, mappers, directories: valuesOf('moduleDirectories'), paths: valuesOf('modulePaths') }, ctx, rules, diagnostics);
  } else if (kind === 'babel') {
    for (const node of found.resolverOptions) {
      const options = evaluator.deref(node);
      if (options.type !== 'object') continue;
      for (const pair of namedChildren(options)) {
        const value = pair.type === 'pair' ? field(pair, 'value') : null;
        if (!value) continue;
        if (keyOf(pair) === 'alias') {
          const entries: AliasEntry[] = [];
          evaluator.aliases(value, entries);
          for (const e of entries) {
            if (!e.key.startsWith('^')) rules.babelAliases.push(e);
            // entry() took a trailing `$` off the key: give it back.
            else addBabelMapper(e.mode === 'exact' ? `${e.key}$` : e.key, e.targets, rules, diagnostics);
          }
        } else if (keyOf(pair) === 'root') {
          const root = evaluator.deref(value);
          const nodes = root.type === 'array' ? elements(root) : [root];
          rules.babelRoots.push(...nodes.flatMap((n) => evaluator.values(n)).map((v) => babelRoot(v, ctx)));
        }
      }
    }
  }
}

export function emptyRules(): ConfigRules {
  return {
    aliases: [], modules: [], namedModules: [], roots: [], jestMappers: [], jestDirs: [], jestPaths: [],
    babelAliases: [], babelMappers: [], babelRoots: [],
  };
}

/** The resolution rules of one bundler, jest, babel or package.json file.
 *  Never throws: what can't be read is counted in `diagnostics.skipped`. */
export async function evalConfigFile(relPath: string, src: string, ctx: EvalContext): Promise<ConfigRules & { diagnostics: ConfigDiagnostics }> {
  const rules = emptyRules();
  const diagnostics: ConfigDiagnostics = { skipped: 0, probed: 0 };
  const name = posix.basename(relPath);
  const kind = kindOf(name);
  try {
    if (name.endsWith('.json') || name === '.babelrc') {
      const json = parseJsonc(src);
      if (json === undefined) diagnostics.skipped++;
      else fromJson(json, kind, ctx, rules, new Evaluator(ctx, new Map(), diagnostics), diagnostics);
    } else {
      const tree = await parseTree(src, 'typescript');
      if (!tree) {
        diagnostics.skipped++;
      } else {
        try {
          const found = scan(tree.rootNode);
          fromSyntax(found, kind, ctx, rules, new Evaluator(ctx, found.bindings, diagnostics), diagnostics);
        } finally {
          tree.delete();
        }
      }
    }
  } catch {
    diagnostics.skipped++; // a parser abort, or a shape nobody expected
  }
  return { ...rules, diagnostics };
}
