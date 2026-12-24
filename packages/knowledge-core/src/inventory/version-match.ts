/** How a caller's version filter and package name compare with inventory entries. */

import semver from 'semver';
import type { Ecosystem } from './types.js';

export type VersionMatchMode = 'auto' | 'exact' | 'prefix' | 'range';

export type VersionQuery =
  | { mode: 'exact'; value: string }
  | { mode: 'prefix'; segments: number[] }
  | { mode: 'range'; range: string };

const EXACT = /^v?\d+(\.\d+){2,}([-+].*)?$/;
const PREFIX = /^v?\d+(\.(\d+|x|X|\*))?(\.(x|X|\*))?$/;
const NUMERIC = /^\d+(\.\d+)*$/;
const SEMVER = { loose: true, includePrerelease: true };

/** The name an entry is found by: npm and composer ignore case, PyPI follows PEP 503, Go is exact. */
export function nameKey(ecosystem: Ecosystem, name: string): string {
  if (ecosystem === 'go') return name;
  const lower = name.toLowerCase();
  return ecosystem === 'pypi' ? lower.replace(/[-_.]+/g, '-') : lower;
}

/** A leading `v` or `=` and Go's `+incompatible` carry no version information. */
const normalise = (v: string): string => v.replace(/^(=|v(?=\d))/, '').replace(/\+incompatible$/, '');

function prefixSegments(q: string): number[] | null {
  const parts = normalise(q).split('.');
  while (parts.length && /^[xX*]$/.test(parts[parts.length - 1])) parts.pop();
  return parts.length && parts.every((p) => /^\d+$/.test(p)) ? parts.map(Number) : null;
}

/** null when `q` is not a version, a prefix or a semver range of the asked mode. */
export function parseVersionQuery(q: string, mode: VersionMatchMode = 'auto'): VersionQuery | null {
  const as = mode !== 'auto' ? mode
    : q.startsWith('=') || EXACT.test(q) ? 'exact'
    : PREFIX.test(q) ? 'prefix'
    : 'range';
  if (as === 'exact') return { mode: 'exact', value: normalise(q) };
  if (as === 'prefix') {
    const segments = prefixSegments(q);
    return segments && { mode: 'prefix', segments };
  }
  return semver.validRange(q, SEMVER) === null ? null : { mode: 'range', range: q };
}

/** null = the version cannot be compared by this query (not numeric, or not semver for a range). */
export function matchesVersion(query: VersionQuery, ecosystem: Ecosystem, version: string): boolean | null {
  const v = ecosystem === 'go' ? normalise(version) : version.replace(/^(=|v(?=\d))/, '');
  if (query.mode === 'exact') return v === query.value;
  if (query.mode === 'prefix') {
    const core = v.split(/[-+]/, 1)[0];
    if (!NUMERIC.test(core)) return null;
    const parts = core.split('.').map(Number);
    return query.segments.every((s, i) => parts[i] === s);
  }
  return semver.valid(v, SEMVER) === null ? null : semver.satisfies(v, query.range, SEMVER);
}
