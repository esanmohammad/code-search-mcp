/** `package-lock.json` / `npm-shrinkwrap.json`, and what every JS lockfile parser shares. */

import { posix } from 'node:path';
import { ParseError } from './parse-error.js';
import type { Scope, Source } from './types.js';

export interface LockPackage {
  name: string;
  version: string | null;
  source: Source;
  sourceHost?: string;
  alias?: string;
  /** From the lockfile's own flags; absent when reachability decides. */
  scope?: Scope;
  instances?: number;
}

/** What a declared dependency resolves to: a package, a local folder, or nothing. */
export type Resolved = { pkg: number } | { link: string } | null;

export interface JsLock {
  lockfileVersion: string;
  /** One per name@version (yarn v1: and one more for each alias it is installed under). */
  packages: LockPackage[];
  /** Folders, relative to the lockfile's ('' = its own), that the lockfile lists as members. */
  importers: string[];
  resolve(importer: string, name: string, spec: string): Resolved;
  /** Dependencies by package index; absent when the lockfile carries its own prod/dev flags. */
  edges?: number[][];
}

export const isObject = (v: unknown): v is Record<string, any> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const entriesOf = (v: unknown): [string, any][] => (isObject(v) ? Object.entries(v) : []);

/** A dependency reached in several ways takes the strongest of its scopes. */
const RANK: Record<Scope, number> = { prod: 0, optional: 1, peer: 2, dev: 3, unknown: 4 };

export function packageSet(perAlias = false) {
  const packages: LockPackage[] = [];
  const byId = new Map<string, number>();
  return {
    packages,
    /** The index of name@version; `instances` counts how often it was added. */
    add(p: LockPackage): number {
      const id = `${p.name}\0${p.version}\0${perAlias ? p.alias ?? '' : ''}`;
      const i = byId.get(id);
      if (i === undefined) {
        byId.set(id, packages.length);
        return packages.push(p) - 1;
      }
      const seen = packages[i];
      seen.instances = (seen.instances ?? 1) + 1;
      // Installed under its own name anywhere, it is that package: no alias.
      if (!p.alias) delete seen.alias;
      if (p.scope && (!seen.scope || RANK[p.scope] < RANK[seen.scope])) seen.scope = p.scope;
      return i;
    },
  };
}

const PUBLIC_REGISTRIES = new Set(['registry.npmjs.org', 'registry.npmjs.com', 'registry.yarnpkg.com']);

/** Where a `resolved` or `tarball` value of a JS lockfile points. */
export function npmSource(resolved: unknown): { source: Source; sourceHost?: string } {
  if (typeof resolved !== 'string' || !resolved) return { source: 'registry' };
  if (/^(git[+:@]|github:|ssh:)/.test(resolved)) return { source: 'git' };
  if (!/^https?:\/\//i.test(resolved)) return { source: 'path' };
  let host: string;
  try {
    host = new URL(resolved).hostname;
  } catch {
    return { source: 'url' };
  }
  if (host === 'codeload.github.com') return { source: 'git' };
  return PUBLIC_REGISTRIES.has(host) ? { source: 'registry' } : { source: 'private-registry', sourceHost: host };
}

const NODE_MODULES = 'node_modules/';

const flagScope = (v: any): Scope =>
  v.dev || v.devOptional ? 'dev' : v.optional ? 'optional' : v.peer ? 'peer' : 'prod';

/** v2 and v3: the `packages` map, keyed by install path. */
function fromPackages(lockfileVersion: string, raw: Record<string, any>): JsLock {
  const set = packageSet();
  const installed = new Map<string, Resolved>();
  const importers: string[] = [];
  for (const [key, v] of Object.entries(raw)) {
    if (!isObject(v)) continue;
    const at = key.lastIndexOf(NODE_MODULES);
    if (at < 0) {
      if (key) importers.push(key);
      continue;
    }
    if (v.link) {
      installed.set(key, { link: posix.normalize(String(v.resolved ?? '.')) });
      continue;
    }
    const alias = key.slice(at + NODE_MODULES.length);
    const name = typeof v.name === 'string' ? v.name : alias;
    installed.set(key, {
      pkg: set.add({
        name,
        version: typeof v.version === 'string' ? v.version : null,
        ...npmSource(v.resolved),
        ...(name === alias ? {} : { alias }),
        scope: flagScope(v),
      }),
    });
  }
  return {
    lockfileVersion,
    packages: set.packages,
    importers,
    // Node's lookup: the importer's own node_modules, then each parent's.
    resolve(importer, name) {
      for (let dir = importer; ; dir = dir.slice(0, Math.max(0, dir.lastIndexOf('/')))) {
        const found = installed.get(`${dir ? `${dir}/` : ''}${NODE_MODULES}${name}`);
        if (found || !dir) return found ?? null;
      }
    },
  };
}

/** v1: nested `dependencies`. */
function fromDependencies(lockfileVersion: string, raw: Record<string, any>): JsLock {
  const set = packageSet();
  const top = new Map<string, number>();
  const stack: [Record<string, any>, boolean][] = [[raw, true]];
  while (stack.length) {
    const [deps, isTop] = stack.pop()!;
    for (const [alias, v] of Object.entries(deps)) {
      if (!isObject(v)) continue;
      let name = alias;
      let version = typeof v.version === 'string' ? v.version : null;
      if (version?.startsWith('npm:')) {
        const at = version.lastIndexOf('@');
        name = version.slice(4, at);
        version = version.slice(at + 1);
      }
      // A git or file dependency has its URL as the version.
      const local = version !== null && (/^(git[+:]|github:|file:)/.test(version) || version.includes('://'));
      const index = set.add({
        name,
        version,
        ...npmSource(local ? version : v.resolved),
        ...(name === alias ? {} : { alias }),
        scope: flagScope(v),
      });
      if (isTop) top.set(alias, index);
      if (isObject(v.dependencies)) stack.push([v.dependencies, false]);
    }
  }
  return {
    lockfileVersion,
    packages: set.packages,
    importers: [],
    resolve: (_importer, name) => (top.has(name) ? { pkg: top.get(name)! } : null),
  };
}

export function parsePackageLock(text: string): JsLock {
  const json = JSON.parse(text);
  if (!isObject(json)) throw new ParseError('invalid JSON');
  const version = json.lockfileVersion ?? 1;
  if (isObject(json.packages)) return fromPackages(String(version), json.packages);
  if (isObject(json.dependencies)) return fromDependencies(String(version), json.dependencies);
  if (version > 3) throw new ParseError('unsupported lockfile version');
  return fromDependencies(String(version), {});
}
