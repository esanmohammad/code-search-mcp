/** `composer.json` and `composer.lock`. */

import { entriesOf, isObject } from './npm-lock.js';
import { ParseError } from './parse-error.js';
import type { Source } from './types.js';

export interface ComposerDep {
  name: string;
  constraint: string;
  scope: 'prod' | 'dev';
  /** PHP itself or one of its extensions or libraries: never in a lockfile. */
  platform: boolean;
}

export interface ComposerJson {
  name?: string;
  version?: string;
  requires: ComposerDep[];
}

export interface ComposerPackage {
  name: string;
  version: string | null;
  scope: 'prod' | 'dev';
  source: Source;
  sourceHost?: string;
}

const PLATFORM = /^(php|php-64bit|composer-plugin-api|composer-runtime-api|(ext|lib)-.+)$/;
const PUBLIC_HOSTS = new Set(['repo.packagist.org', 'packagist.org', 'codeload.github.com']);

function parseObject(text: string): Record<string, any> {
  const json = JSON.parse(text);
  if (!isObject(json)) throw new ParseError('invalid JSON');
  return json;
}

export function parseComposerJson(text: string): ComposerJson {
  const json = parseObject(text);
  const requires: ComposerDep[] = [];
  for (const [section, scope] of [['require', 'prod'], ['require-dev', 'dev']] as const) {
    for (const [name, constraint] of entriesOf(json[section])) {
      requires.push({ name, constraint: String(constraint), scope, platform: PLATFORM.test(name.toLowerCase()) });
    }
  }
  return {
    ...(typeof json.name === 'string' ? { name: json.name } : {}),
    ...(typeof json.version === 'string' ? { version: json.version } : {}),
    requires,
  };
}

function hostOf(url: unknown): string | null {
  try {
    return typeof url === 'string' ? new URL(url).hostname || null : null;
  } catch {
    return null;
  }
}

function composerSource(p: any): { source: Source; sourceHost?: string } {
  if (p.dist?.type === 'path') return { source: 'path' };
  // Packagist serves downloads from GitHub's API; this field is what marks a package as its own.
  if (hostOf(p['notification-url']) === 'packagist.org') return { source: 'registry' };
  const host = hostOf(p.dist?.url) ?? hostOf(p.source?.url);
  if (!host || PUBLIC_HOSTS.has(host)) return { source: 'registry' };
  return { source: 'private-registry', sourceHost: host };
}

export function parseComposerLock(text: string): ComposerPackage[] {
  const json = parseObject(text);
  const packages: ComposerPackage[] = [];
  for (const [section, scope] of [['packages', 'prod'], ['packages-dev', 'dev']] as const) {
    for (const p of Array.isArray(json[section]) ? json[section] : []) {
      if (typeof p?.name !== 'string') continue;
      packages.push({
        name: p.name,
        version: typeof p.version === 'string' ? p.version : null,
        scope,
        ...composerSource(p),
      });
    }
  }
  return packages;
}
