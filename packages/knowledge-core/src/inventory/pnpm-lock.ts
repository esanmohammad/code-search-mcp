/** `pnpm-lock.yaml`, layouts 5.4, 6 and 9. */

import { posix } from 'node:path';
import { entriesOf, isObject, npmSource, packageSet, type JsLock, type LockPackage } from './npm-lock.js';
import { ParseError, parseYaml } from './parse-error.js';

/** A key or version without its peer suffix: `(…)` since 6, `_…` in 5. */
function withoutPeers(ref: string, major: number): string {
  if (major >= 6) {
    const at = ref.indexOf('(');
    return at < 0 ? ref : ref.slice(0, at);
  }
  if (/^(file|link):/.test(ref)) return ref;
  const at = ref.indexOf('_', ref.lastIndexOf('/') + 1);
  return at < 0 ? ref : ref.slice(0, at);
}

/** name and version from a `packages` key; a git or file key carries them as fields instead. */
function fromKey(key: string, major: number): [string, string] | null {
  const m = major >= 6
    ? /^\/?((?:@[^/@]+\/)?[^/@]+)@(.+)$/.exec(key)
    : /^\/((?:@[^/]+\/)?[^/]+)\/([^/]+)$/.exec(key);
  return m && [m[1], m[2]];
}

function source(key: string, resolution: any): { source: LockPackage['source']; sourceHost?: string } {
  if (resolution?.type === 'git' || resolution?.repo) return { source: 'git' };
  if (resolution?.type === 'directory' || resolution?.directory) return { source: 'path' };
  if (typeof resolution?.tarball === 'string') return npmSource(resolution.tarball);
  return { source: /(^|@)file:/.test(key) ? 'path' : 'registry' };
}

const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;

export function parsePnpmLock(text: string): JsLock {
  const doc = parseYaml(text);
  if (!isObject(doc)) throw new ParseError('invalid YAML');
  const lockfileVersion = String(doc.lockfileVersion ?? '');
  const major = parseInt(lockfileVersion, 10);
  if (!(major <= 9) && !doc.importers && !doc.packages) throw new ParseError('unsupported lockfile version');

  const set = packageSet();
  const byKey = new Map<string, number>();
  for (const [rawKey, p] of entriesOf(doc.packages)) {
    const key = withoutPeers(rawKey, major);
    const parsed = fromKey(key, major);
    const name = typeof p?.name === 'string' ? p.name : parsed?.[0];
    if (!name) continue;
    const fromRef = parsed && !/^(file:|https?:|git)/.test(parsed[1]) ? parsed[1] : null;
    byKey.set(key, set.add({
      name,
      version: p?.version === undefined ? fromRef : String(p.version),
      ...source(key, p?.resolution),
      // Before 9 every package says whether only dev dependencies lead to it.
      ...(major < 9 ? { scope: p?.dev ? 'dev' as const : p?.optional ? 'optional' as const : 'prod' as const } : {}),
    }));
  }
  const lookup = (name: string, ref: string): number | undefined => {
    const v = withoutPeers(ref, major);
    return byKey.get(v) ?? byKey.get(`${name}@${v}`) ?? byKey.get(`/${name}@${v}`) ?? byKey.get(`/${name}/${v}`);
  };

  // A single-package lockfile has its dependencies at the top level.
  const importers = new Map<string, Map<string, string>>();
  for (const [path, data] of entriesOf(doc.importers ?? { '.': doc })) {
    const deps = new Map<string, string>();
    for (const section of DEP_SECTIONS) {
      for (const [name, value] of entriesOf(data?.[section])) {
        const ref = isObject(value) ? value.version : value;
        if (ref !== undefined) deps.set(name, String(ref));
      }
    }
    importers.set(path === '.' ? '' : path, deps);
  }

  let edges: number[][] | undefined;
  if (major >= 9) {
    edges = set.packages.map(() => []);
    for (const [rawKey, snapshot] of entriesOf(doc.snapshots)) {
      const from = byKey.get(withoutPeers(rawKey, major));
      if (from === undefined) continue;
      for (const [name, ref] of [...entriesOf(snapshot?.dependencies), ...entriesOf(snapshot?.optionalDependencies)]) {
        const to = lookup(name, String(ref));
        if (to !== undefined) edges[from].push(to);
      }
    }
  }

  return {
    lockfileVersion,
    // Two keys of one version differ only in their peers.
    packages: set.packages.map(({ instances: _instances, ...p }) => p),
    importers: [...importers.keys()],
    resolve(importer, name) {
      const ref = importers.get(importer)?.get(name);
      if (ref === undefined) return null;
      if (ref.startsWith('link:')) return { link: posix.join(importer, ref.slice('link:'.length)) };
      const pkg = lookup(name, ref);
      return pkg === undefined ? null : { pkg };
    },
    edges,
  };
}
