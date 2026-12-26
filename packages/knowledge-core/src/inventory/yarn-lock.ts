/** `yarn.lock`: the v1 text format, and berry's YAML. */

import { entriesOf, isObject, npmSource, packageSet, type JsLock, type LockPackage, type Resolved } from './npm-lock.js';
import { ParseError, parseYaml } from './parse-error.js';

export const isBerryLock = (text: string): boolean => /^__metadata:/m.test(text);

const unquote = (s: string): string => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);

/** `name@rest`, split at the first `@` that does not start a scope. */
function splitDescriptor(descriptor: string): [string, string] {
  const at = descriptor.indexOf('@', 1);
  return at < 0 ? [descriptor, ''] : [descriptor.slice(0, at), descriptor.slice(at + 1)];
}

/** A v1 header key: an alias key names the real package after `npm:`. */
function realName(descriptor: string): { name: string; alias: boolean } {
  const [name, spec] = splitDescriptor(descriptor);
  if (!spec.startsWith('npm:')) return { name, alias: false };
  return { name: splitDescriptor(spec.slice(4))[0], alias: true };
}

interface V1Block {
  keys: string[];
  version: string | null;
  resolved?: string;
  deps: string[];
}

export function parseYarnV1(text: string): JsLock {
  const blocks: V1Block[] = [];
  let block: V1Block | undefined;
  let inDeps = false;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!line.trim() || line.startsWith('#')) continue;
    if (!line.startsWith(' ')) {
      if (!line.endsWith(':')) continue;
      const keys = line.slice(0, -1).split(',').map((k) => unquote(k.trim()));
      block = { keys, version: null, deps: [] };
      blocks.push(block);
      inDeps = false;
    } else if (!block) {
      continue;
    } else if (line.startsWith('    ')) {
      if (!inDeps) continue;
      const dep = /^ {4}("[^"]*"|[^\s"]+)\s+("[^"]*"|[^\s"]+)/.exec(line);
      if (dep) block.deps.push(`${unquote(dep[1])}@${unquote(dep[2])}`);
    } else {
      inDeps = /^ {2}(dependencies|optionalDependencies):/.test(line);
      const field = /^ {2}(version|resolved):? +"?([^"]*)"?/.exec(line);
      if (field?.[1] === 'version') block.version = field[2];
      else if (field) block.resolved = field[2];
    }
  }

  const set = packageSet(true);
  const byKey = new Map<string, number>();
  const indexes = blocks.map((b) => {
    const names = b.keys.map(realName);
    const [key, spec] = splitDescriptor(b.keys[0]);
    const real = names.find((n) => !n.alias);
    const index = set.add({
      name: (real ?? names[0]).name,
      // Installed under an alias only: a block also asked for by its own name is that package.
      ...(real ? {} : { alias: key }),
      version: b.version,
      ...(b.resolved ? npmSource(b.resolved) : { source: /^(file|link):/.test(spec) ? 'path' as const : 'registry' as const }),
    });
    for (const key of b.keys) byKey.set(key, index);
    return index;
  });
  const edges: number[][] = set.packages.map(() => []);
  blocks.forEach((b, i) => {
    for (const dep of b.deps) {
      const to = byKey.get(dep);
      if (to !== undefined) edges[indexes[i]].push(to);
    }
  });
  return {
    lockfileVersion: 'yarn-v1',
    // yarn v1 does not count instances of one version: it installs once.
    packages: set.packages.map(({ instances: _instances, ...p }) => p),
    importers: [],
    resolve(_importer, name, spec) {
      const index = byKey.get(`${name}@${spec}`);
      return index === undefined ? null : { pkg: index };
    },
    edges,
  };
}

/** `patch:<inner>#<patch files>` patches the inner resolution. */
function innerOfPatch(protocol: string): string | null {
  try {
    return decodeURIComponent(protocol.slice('patch:'.length).split('#')[0]);
  } catch {
    return null;
  }
}

function berrySource(protocol: string): LockPackage['source'] {
  if (protocol.startsWith('npm:')) return 'registry';
  if (/^(git|ssh:)|#commit=/.test(protocol)) return 'git';
  if (/^(file|portal|link):/.test(protocol)) return 'path';
  return /^https?:/.test(protocol) ? 'url' : 'registry';
}

export function parseYarnBerry(text: string): JsLock {
  const doc = parseYaml(text);
  if (!isObject(doc)) throw new ParseError('invalid YAML');
  const set = packageSet();
  const byKey = new Map<string, Resolved>();
  const importers: string[] = [];
  const workspaceDeps = new Map<string, Record<string, unknown>>();
  const found: { index: number; deps: [string, unknown][] }[] = [];
  let resolutions = 0;
  for (const [key, value] of Object.entries(doc)) {
    if (key === '__metadata' || !isObject(value) || typeof value.resolution !== 'string') continue;
    resolutions++;
    // A portal, file or link descriptor ends in `::locator=…`, which no package.json writes.
    const descriptors = key.split(', ').map((d) => d.split('::', 1)[0]);
    let [name, protocol] = splitDescriptor(value.resolution);
    if (protocol.startsWith('patch:')) {
      const inner = innerOfPatch(protocol);
      if (inner) [name, protocol] = splitDescriptor(inner);
    }
    if (protocol.startsWith('workspace:')) {
      const path = protocol.slice('workspace:'.length);
      const folder = path === '.' ? '' : path;
      importers.push(folder);
      workspaceDeps.set(folder, isObject(value.dependencies) ? value.dependencies : {});
      for (const d of descriptors) byKey.set(d, { link: folder || '.' });
      continue;
    }
    const index = set.add({
      name,
      version: value.version === undefined ? null : String(value.version),
      source: berrySource(protocol),
    });
    for (const d of descriptors) byKey.set(d, { pkg: index });
    found.push({ index, deps: [...entriesOf(value.dependencies), ...entriesOf(value.optionalDependencies)] });
  }
  const version = doc.__metadata?.version;
  if (!resolutions && !(version >= 4 && version <= 8)) throw new ParseError('unsupported lockfile version');

  // Older berry writes the bare range as a dependency value, newer the protocol too.
  const lookup = (name: string, range: unknown): Resolved =>
    byKey.get(`${name}@${range}`) ?? byKey.get(`${name}@npm:${range}`) ?? null;
  const edges: number[][] = set.packages.map(() => []);
  for (const { index, deps } of found) {
    for (const [name, range] of deps) {
      const to = lookup(name, range);
      if (to && 'pkg' in to) edges[index].push(to.pkg);
    }
  }
  return {
    lockfileVersion: `berry-${version}`,
    // A patched package is listed twice; it is one package.
    packages: set.packages.map(({ instances: _instances, ...p }) => p),
    importers,
    // The workspace's own list carries the descriptor a `resolutions` override gave it.
    resolve: (importer, name, spec) =>
      lookup(name, spec) ?? lookup(name, workspaceDeps.get(importer)?.[name]),
    edges,
  };
}
