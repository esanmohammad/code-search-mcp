/**
 * `repo` and `repos` arguments as indexed repos: name, org/name,
 * github.com/org/name, a URL or an <org>__<repo> folder name,
 * case-insensitively.
 */

import { statSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { discoverRepos } from '@esankhan3/anvil-knowledge-core';
import { retryEinval } from '../fs-retry.js';
import { parseOrigin } from '../repo-identity.js';

/**
 * A clone and the repo it is: host, org and name from its origin URL, else
 * from an <org>__<repo> folder name, else the folder name (org unknown).
 */
interface RepoIdentity { name: string; path: string; host: string; org: string | null; repo: string }

let repoCache: { root: string; mtimeMs: number; repos: Promise<RepoIdentity[]> } | null = null;

/** A link a sync has made for a moment, to rename it onto a clone's folder (the versioned layout): not a repo. */
const SWAP_LINK = /^\..+\.lnk-[A-Za-z0-9]+$/;

/** The repos the indexer finds under `root`, with their identities, read again whenever the folder changes. */
function indexedRepos(root: string): Promise<RepoIdentity[]> {
  const mtimeMs = statSync(root).mtimeMs;
  if (!repoCache || repoCache.root !== root || repoCache.mtimeMs !== mtimeMs) {
    repoCache = { root, mtimeMs, repos: Promise.all(discoverRepos(root).filter((r) => !SWAP_LINK.test(r.name)).map((r) => identify(r.name, r.path))) };
  }
  return repoCache.repos;
}

async function identify(name: string, path: string): Promise<RepoIdentity> {
  let url: string | undefined;
  try {
    const config = await readFile(join(path, '.git', 'config'), 'utf-8');
    url = /\[remote "origin"\][^[]*?\burl\s*=\s*(\S+)/.exec(config)?.[1];
  } catch { /* no readable config: a worktree's .git file, say */ }
  const origin = url ? parseOrigin(url) : null;
  if (origin) return { name, path, host: origin.host, org: origin.org, repo: origin.repo };
  const prefixed = /^(.+?)__(.+)$/.exec(name);
  return prefixed
    ? { name, path, host: 'github.com', org: prefixed[1], repo: prefixed[2] }
    : { name, path, host: 'github.com', org: null, repo: name };
}

/** A repo argument as lower-case segments: scheme, ".git" and outer slashes dropped. */
function repoValueParts(value: string): string[] {
  let v = value.trim().toLowerCase();
  for (const scheme of ['https://', 'http://']) if (v.startsWith(scheme)) v = v.slice(scheme.length);
  v = v.replace(/^\/+|\/+$/g, '');
  if (v.endsWith('.git')) v = v.slice(0, -4);
  return v.split('/');
}

/**
 * True when the argument names this clone, case-insensitively: its folder
 * name, its repo name, org/name or host/org/name. A clone whose org is
 * unknown (no origin URL, no <org>__ prefix) answers its bare name only.
 */
function namesRepo(r: RepoIdentity, parts: string[]): boolean {
  const lc = (s: string) => s.toLowerCase();
  if (parts.length === 1) return parts[0] !== '' && (parts[0] === lc(r.name) || parts[0] === lc(r.repo));
  if (parts.length > 3 || r.org === null) return false;
  const [host, org, repo] = parts.length === 3 ? parts : [lc(r.host), ...parts];
  if (org === '' || org === '.' || org === '..') return false;
  return host === lc(r.host) && repo === lc(r.repo) && org === lc(r.org);
}

/**
 * The clone's real directory when its folder resolves (through a symlink,
 * say) to a directory inside the clone root; else why it is refused. The
 * root's own real path is compared, so a root reached through a symlink still
 * works. The real directory is the one version a call then reads: a sync that
 * moves the folder's link to a new version does not change it.
 */
export async function pinInRoot(root: string, r: Repo): Promise<{ real: string } | { refused: string }> {
  try {
    const [realRoot, realRepo] = await Promise.all([retryEinval(() => realpath(root)), retryEinval(() => realpath(r.path))]);
    if (realRepo === realRoot || realRepo.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) return { real: realRepo };
  } catch { /* gone since it was listed */ }
  return { refused: `Repo folder ${r.name} does not resolve to a directory inside the clone root: refused.` };
}

const identityOf = (r: RepoIdentity): string => `${r.host}/${r.org ?? '?'}/${r.repo}`;

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/** Up to 5 repo names close to `input`'s last segment: the same name in another org, a containing name, or a few edits away. */
function closeMatches(input: string, names: string[]): string[] {
  const want = (input.split('/').pop() ?? '').toLowerCase().slice(0, 100);
  if (!want) return [];
  return names
    .map((n) => {
      const base = n.toLowerCase().replace(/^.*__/, '');
      const score = base === want ? 0
        : base.includes(want) || (base.length >= 3 && want.includes(base)) ? 1
        : 2 + editDistance(want, base.slice(0, 100));
      return { n, score };
    })
    .filter((s) => s.score <= 2 + Math.max(2, Math.floor(want.length / 4)))
    .sort((a, b) => a.score - b.score || (a.n < b.n ? -1 : 1))
    .slice(0, 5)
    .map((s) => s.n);
}

export type Repo = { name: string; path: string };

/** Why `input` names no clone: the same name under another identity, close names, or none. */
function unknownRepo(input: string, repos: RepoIdentity[]): string {
  const parts = repoValueParts(input);
  const last = parts[parts.length - 1];
  const sameName = parts.length > 1 ? repos.filter((r) => r.repo.toLowerCase() === last) : [];
  if (sameName.length > 0) {
    return `Unknown repo "${input}": ${last} is indexed as ${sameName.map((r) => `${identityOf(r)} (folder ${r.name})`).join(', ')}.`;
  }
  const close = closeMatches(input.trim().replace(/\/+$/, ''), repos.map((r) => r.name));
  return close.length > 0
    ? `Unknown repo "${input}". Close matches: ${close.join(', ')}.`
    : `Unknown repo "${input}": no indexed repo has a similar name (${repos.length} repos; list_repos lists them).`;
}

/**
 * `input` as one indexed repo (namesRepo, case-insensitive). A bare name held
 * by two orgs is ambiguous (repo_ambiguous): the
 * answer names each, to be picked by org/name or folder.
 */
export async function resolveRepo(root: string, input: string): Promise<Repo | { error: string }> {
  const repos = await indexedRepos(root);
  const parts = repoValueParts(input);
  const hits = repos.filter((r) => namesRepo(r, parts));
  if (hits.length === 1) {
    const pin = await pinInRoot(root, hits[0]);
    return 'refused' in pin ? { error: pin.refused } : { name: hits[0].name, path: pin.real };
  }
  if (hits.length > 1) {
    return { error: `Ambiguous repo "${input}": it names ${hits.map((r) => `${identityOf(r)} (folder ${r.name})`).join(' and ')}. Give org/name or the folder name.` };
  }
  return { error: unknownRepo(input, repos) };
}

/** Every repo each argument names (a bare name held by two orgs selects both), and the arguments naming none. */
function matchRepos(repos: RepoIdentity[], inputs: string[]): { hits: Map<string, RepoIdentity>; unknown: string | null; missing: string[] } {
  const hits = new Map<string, RepoIdentity>();
  const unknown: string[] = [];
  const missing: string[] = [];
  for (const input of new Set(inputs)) {
    const named = repos.filter((r) => namesRepo(r, repoValueParts(input)));
    if (named.length === 0) {
      unknown.push(unknownRepo(input, repos));
      const close = closeMatches(input.trim().replace(/\/+$/, ''), repos.map((r) => r.name));
      missing.push(`${input} (unknown repo${close.length > 0 ? `; close matches: ${close.join(', ')}` : ''})`);
    }
    for (const r of named) hits.set(r.name, r);
  }
  const text = unknown.length > 0 ? unknown.slice(0, 5).join(' ') + (unknown.length > 5 ? ` (and ${unknown.length - 5} more unknown repos)` : '') : null;
  return { hits, unknown: text, missing };
}

/** `folders` found, `unknown` as one sentence per unknown name, `missing` as the items of `missing:` lines. */
export type RepoFolders = { folders: string[]; unknown: string | null; missing: string[] } | { error: string };

/**
 * Repo arguments as clone folders, for a search. Unknown names, listed with
 * close matches, sit beside the known ones; an error when no name is known.
 */
export async function resolveRepoFolders(root: string, inputs: string[]): Promise<RepoFolders> {
  const { hits, unknown, missing } = matchRepos(await indexedRepos(root), inputs);
  if (hits.size === 0) return { error: unknown! };
  for (const r of hits.values()) {
    const pin = await pinInRoot(root, r);
    if ('refused' in pin) return { error: pin.refused };
  }
  return { folders: [...hits.keys()], unknown, missing };
}

/** resolveRepoFolders without a clone root (local mode): the arguments matched against the indexed repo names. */
export function resolveIndexedRepos(names: string[], inputs: string[]): RepoFolders {
  const repos = names.map((name) => {
    const prefixed = /^(.+?)__(.+)$/.exec(name);
    return { name, path: '', host: 'github.com', org: prefixed?.[1] ?? null, repo: prefixed?.[2] ?? name };
  });
  const { hits, unknown, missing } = matchRepos(repos, inputs);
  return hits.size === 0 ? { error: unknown! } : { folders: [...hits.keys()], unknown, missing };
}
