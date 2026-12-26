/** Temp git repos for the dependency inventory tests. */

import { after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { extractDependencies } from '../inventory/deps-extract.js';
import type { DepEntry } from '../inventory/types.js';

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

export const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'deps-'));
  dirs.push(dir);
  return dir;
};

/** A repository with no commits: `git init`, or with `clone` a clone of one. */
export function emptyRepo(clone = false): string {
  const dir = tempDir();
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (!clone) return dir;
  const to = tempDir();
  execFileSync('git', ['clone', '-q', dir, to], { stdio: 'pipe' });
  return to;
}

/** A committed repo holding `files` (objects are written as JSON), then `links` (path -> target). */
export function repo(files: Record<string, string | object>, links: Record<string, string> = {}) {
  const dir = tempDir();
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf-8',
    });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    symlinkSync(target, join(dir, path));
  }
  git('init', '-q');
  git('add', '-A', '-f');
  git('commit', '-qm', 'init', '--allow-empty');
  return { dir, tracked: git('ls-files', '-z').split('\0').filter(Boolean), head: git('rev-parse', 'HEAD').trim() };
}

export function extract(files: Record<string, string | object>, links?: Record<string, string>) {
  const r = repo(files, links);
  return extractDependencies(r.dir, r.tracked);
}

/** One entry as one line: every field that is set, `ecosystem` and `key` aside. */
export const line = (e: DepEntry): string => [
  e.name,
  e.version ?? '-',
  e.direct === null ? '?' : e.direct ? 'direct' : 'transitive',
  e.scope ?? '-',
  e.source,
  e.constraint !== null && `"${e.constraint}"`,
  e.manifest && `in ${e.manifest}`,
  e.lockfile && `lock ${e.lockfile}`,
  e.alias && `as ${e.alias}`,
  e.sourceHost && `host ${e.sourceHost}`,
  e.instances && `x${e.instances}`,
  e.replacedBy && `=> ${e.replacedBy}${e.replacedVersion ? ` ${e.replacedVersion}` : ''}`,
].filter(Boolean).join(' ');

export const lines = (entries: DepEntry[]): string[] => entries.map(line).sort();
