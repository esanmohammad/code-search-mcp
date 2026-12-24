/**
 * GitHub Organization source — clone/update repos from a GitHub org.
 *
 * Lists repos with the `gh` CLI (preferred) or the GitHub API. Clones and
 * updates authenticate with the same token mechanism as the rest of the
 * server (GitHub App, GITHUB_TOKEN or GITHUB_TOKEN_FILE; else a logged-in
 * `gh`): the token reaches git only as an auth header in git's environment,
 * never in a URL, an argument or .git/config, and is redacted from every
 * error. Called at startup and again before each scheduled re-index, so new
 * commits and new repos are picked up.
 */

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { gitEnv, redactToken, runNice, runTimed, type RunFn } from '../git-exec.js';
import { githubCredentials } from '../github/shared.js';
import type { GitHubCredentials } from '../github/credentials.js';

export interface OrgRepo {
  name: string;
  cloneUrl: string;
  language: string;
}

export interface OrgSyncOptions {
  /** Glob filter on repo names (e.g. "api-*"), case-insensitive. */
  pattern?: string;
  /** GitHub token (`--token`); default: the server's credentials, then CODE_SEARCH_GITHUB_TOKEN, then a logged-in gh. */
  token?: string;
  /** Where to clone (default: ~/.code-search/{org}/). */
  workspacePath?: string;
  /** At most this many repos (those the pattern keeps) are cloned; 0 or unset: all of them. A cap that is hit is logged. */
  maxRepos?: number;
  onProgress?: (msg: string) => void;
  /** Tests: how all of the org's repos are listed (default: gh CLI, else the GitHub API). */
  list?: (org: string, token: string | null) => Promise<OrgRepo[]>;
  /** Tests: credentials (default: from the environment, shared with the GitHub tools). */
  creds?: Pick<GitHubCredentials, 'tokenFor'>;
  /** Tests: how git runs (default: niced, no shell). */
  run?: RunFn;
  /** The auth header goes only to URLs under this https server (default GITHUB_SERVER_URL or https://github.com). */
  serverUrl?: string;
}

/** Per git call: a depth-1 clone or fetch of a large repo can take a while. */
const GIT_TIMEOUT_MS = 120_000;
/** Repos cloned or updated at once. */
const CONCURRENCY = 4;
const GIT_HOME = join(tmpdir(), 'code-search-git-home');
/** gh lists at most --limit repos; this is far above any org's count. */
const GH_LIST_LIMIT = 100_000;

/**
 * Clone or update repos from a GitHub organization. A repo that fails to
 * clone or update is logged (token redacted) and skipped; the others go on.
 *
 * @param org - GitHub org name (e.g., "acme")
 */
export async function cloneOrUpdateOrg(
  org: string,
  opts?: OrgSyncOptions,
): Promise<Array<{ name: string; path: string; language: string }>> {
  const log = opts?.onProgress ?? ((m: string) => console.error(`[github] ${m}`));
  const workspacePath = opts?.workspacePath ?? join(homedir(), '.code-search', org);
  const maxRepos = opts?.maxRepos && opts.maxRepos > 0 ? Math.floor(opts.maxRepos) : 0;
  const run = opts?.run ?? runNice;
  const serverUrl = (opts?.serverUrl ?? process.env.GITHUB_SERVER_URL ?? 'https://github.com').replace(/\/+$/, '');

  let token: string | null = opts?.token ?? null;
  if (!token) {
    try {
      token = (await (opts?.creds ?? githubCredentials()).tokenFor(org))?.token ?? null;
    } catch (err) {
      log(`GitHub credentials unusable, going on without them: ${redactToken((err as Error).message, null)}`);
    }
  }
  token ??= process.env.CODE_SEARCH_GITHUB_TOKEN || null;

  mkdirSync(workspacePath, { recursive: true });

  // List every repo of the org, then filter by pattern, then cap: the glob
  // sees all of them, so a matching repo is never lost behind others.
  log(`Fetching repos from github:${org}...`);
  let listed: OrgRepo[];
  let via = 'GitHub API';
  if (opts?.list) {
    listed = await opts.list(org, token);
  } else {
    try {
      listed = listReposViaGhCli(org);
      via = 'gh CLI';
      token ??= ghAuthToken();
    } catch {
      if (!token) {
        throw new Error('gh CLI not available and no GitHub credentials set. Install gh CLI, or set GITHUB_TOKEN or a GitHub App (GITHUB_APP_*).');
      }
      listed = await listReposViaApi(org, token);
    }
  }

  let orgRepos = listed;
  if (opts?.pattern) {
    const pattern = opts.pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const re = new RegExp(`^${pattern}$`, 'i');
    orgRepos = listed.filter(r => re.test(r.name));
  }
  log(`Listed ${listed.length} repos via ${via}; kept ${orgRepos.length}${opts?.pattern ? ` matching "${opts.pattern}"` : ''}`);
  if (maxRepos && orgRepos.length > maxRepos) {
    log(`WARN kept the first ${maxRepos} of ${orgRepos.length} repos (CODE_SEARCH_GITHUB_MAX_REPOS=${maxRepos}); the other ${orgRepos.length - maxRepos} are not cloned`);
    orgRepos = orgRepos.slice(0, maxRepos);
  }

  // With a token, git gets it as an auth header for the server only; without
  // one, the user's own git credentials apply.
  const env = token && serverUrl.startsWith('https:')
    ? gitEnv({ home: GIT_HOME, serverUrl, token })
    : { ...process.env, GIT_TERMINAL_PROMPT: '0' } as Record<string, string>;
  const git = (args: string[]) => runTimed(run, 'git', args, env, GIT_TIMEOUT_MS);
  const why = (r: { stderr: string; code: number | null; timedOut: boolean }): string =>
    (r.timedOut ? `timed out after ${GIT_TIMEOUT_MS / 1000} s` : redactToken(r.stderr.trim() || `git exited with ${r.code}`, token))
      .replace(/\s+/g, ' ').slice(0, 200);

  const counts = { cloned: 0, updated: 0, same: 0, failed: 0 };
  const present = new Array<boolean>(orgRepos.length).fill(false);

  async function syncOne(i: number): Promise<void> {
    const repo = orgRepos[i];
    const repoPath = join(workspacePath, repo.name);
    const tag = `[${i + 1}/${orgRepos.length}]`;
    if (existsSync(join(repoPath, '.git'))) {
      present[i] = true;
      const local = (await git(['-C', repoPath, 'rev-parse', '--verify', '--quiet', 'HEAD'])).stdout.trim();
      const ls = await git(['-C', repoPath, 'ls-remote', '--', repo.cloneUrl, 'HEAD']);
      if (ls.code !== 0) {
        counts.failed++;
        log(`  ${tag} ${repo.name} — update failed (kept as it was): ${why(ls)}`);
        return;
      }
      const remote = /^([0-9a-f]{40})\s+HEAD$/m.exec(ls.stdout)?.[1];
      if (!remote || remote === local) {
        counts.same++;
        return;
      }
      const f = await git(['-C', repoPath, '-c', 'gc.auto=0', 'fetch', '--quiet', '--depth=1', '--no-tags', '--', repo.cloneUrl, 'HEAD']);
      const r = f.code === 0 ? await git(['-C', repoPath, 'reset', '--hard', '--quiet', 'FETCH_HEAD']) : f;
      if (r.code !== 0) {
        counts.failed++;
        log(`  ${tag} ${repo.name} — update failed (kept as it was): ${why(r)}`);
        return;
      }
      counts.updated++;
      log(`  ${tag} Updated ${repo.name}`);
    } else {
      const c = await git(['clone', '--depth=1', '--quiet', '--', repo.cloneUrl, repoPath]);
      if (c.code !== 0) {
        counts.failed++;
        log(`  ${tag} ${repo.name} — clone failed: ${why(c)}`);
        return;
      }
      present[i] = true;
      counts.cloned++;
      log(`  ${tag} Cloned ${repo.name}`);
    }
  }

  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, orgRepos.length) }, async () => {
    while (next < orgRepos.length) await syncOne(next++);
  }));

  const results = orgRepos
    .filter((_, i) => present[i])
    .map((repo) => ({ name: repo.name, path: join(workspacePath, repo.name), language: repo.language || 'unknown' }));
  log(`Ready: ${results.length} repos in ${workspacePath} (${counts.cloned} cloned, ${counts.updated} updated, ${counts.same} unchanged, ${counts.failed} failed)`);
  return results;
}

/** The logged-in gh CLI's token, or null. */
function ghAuthToken(): string | null {
  try {
    return execSync('gh auth token', { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim() || null;
  } catch {
    return null;
  }
}

function listReposViaGhCli(org: string): OrgRepo[] {
  const output = execSync(
    `gh repo list "${org}" --json name,url,primaryLanguage --limit ${GH_LIST_LIMIT} --no-archived`,
    { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 300_000, maxBuffer: 256 * 1024 * 1024 },
  );
  const repos = JSON.parse(output);
  return repos.map((r: any) => ({
    name: r.name,
    cloneUrl: r.url.endsWith('.git') ? r.url : `${r.url}.git`,
    language: (r.primaryLanguage?.name ?? '').toLowerCase(),
  }));
}

/** Every non-archived source repo of the org, 100 per page until a short page. */
export async function listReposViaApi(org: string, token: string): Promise<OrgRepo[]> {
  const api = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  const allRepos: OrgRepo[] = [];
  let page = 1;

  for (;;) {
    const url = `${api}/orgs/${encodeURIComponent(org)}/repos?per_page=100&page=${page}&type=sources`;
    const res = await fetch(url, {
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github.v3+json',
      },
    });

    if (!res.ok) {
      throw new Error(`GitHub API error: ${res.status} ${res.statusText}`);
    }

    const repos = await res.json() as any[];

    for (const r of repos) {
      if (r.archived) continue;
      allRepos.push({
        name: r.name,
        cloneUrl: r.clone_url,
        language: (r.language ?? '').toLowerCase(),
      });
    }

    if (repos.length < 100) break;
    page++;
  }

  return allRepos;
}
