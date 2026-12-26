/** Which files of a repo the inventory reads. */

import { execFileSync } from 'node:child_process';
import type { ManifestInfo } from './types.js';

export type ManifestKind = ManifestInfo['kind'];

/** Folders whose manifests are vendored copies or test data, never the repo's own. */
const SKIP_SEGMENTS = new Set([
  'node_modules', 'vendor', 'bower_components', 'third_party', 'testdata', 'fixtures', '__fixtures__',
]);

/** Tracked paths the inventory never reads. */
export function isSkippedPath(path: string): boolean {
  return path.includes('\n') || path.split('/').some((s) => s === '..' || SKIP_SEGMENTS.has(s));
}

const BY_NAME = new Set<string>([
  'go.mod', 'go.work', 'package.json', 'package-lock.json', 'npm-shrinkwrap.json',
  'yarn.lock', 'pnpm-lock.yaml', 'composer.json', 'composer.lock',
]);
/** Recognised, but not parsed: the tools say so instead of "no dependencies". */
const UNSUPPORTED = new Set([
  'uv.lock', 'pyproject.toml', 'poetry.lock', 'Cargo.toml', 'Cargo.lock', 'Gemfile', 'Gemfile.lock',
  'pom.xml', 'build.gradle', 'build.gradle.kts',
]);

/** The supported manifest or lockfile a path is, or null. `go.sum` is deliberately not one. */
export function manifestKind(path: string): ManifestKind | null {
  const parts = path.split('/');
  const name = parts[parts.length - 1];
  if (BY_NAME.has(name)) return name as ManifestKind;
  const requirements = name.endsWith('.txt') &&
    (name.startsWith('requirements') || parts[parts.length - 2] === 'requirements');
  return requirements ? 'requirements.txt' : null;
}

export function isUnsupportedManifest(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return UNSUPPORTED.has(name) || name.endsWith('.csproj');
}

/** Every path git tracks. */
export function listTracked(repoPath: string): string[] {
  return execFileSync('git', ['ls-files', '-z'], {
    cwd: repoPath, encoding: 'utf-8', stdio: 'pipe', timeout: 30_000, maxBuffer: 256 * 1024 * 1024,
  }).split('\0').filter(Boolean);
}

/**
 * The checked-out commit and its committer date; both '' in a repository with
 * no commits. Any other git failure throws.
 */
export function headCommit(repoPath: string): { commit: string; commitDate: string } {
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: repoPath, encoding: 'utf-8', stdio: 'pipe', timeout: 30_000 });
  try {
    const [commit, commitDate] = git('log', '-1', '--no-show-signature', '--format=%H%n%cI').split('\n');
    return { commit, commitDate };
  } catch (err) {
    // Empty: no ref, HEAD included, reaches a commit. A broken ref makes this throw too.
    if (git('rev-list', '-n', '1', '--all')) throw err;
    return { commit: '', commitDate: '' };
  }
}
