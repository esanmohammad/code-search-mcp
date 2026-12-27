/**
 * get_owners (CODEOWNERS, catalog-info and git authorship of a repo or path,
 * shown apart) and find_owned_by (what an owner owns across repos), from the
 * ownership records built at index time (CODE_SEARCH_INVENTORY=1). Author
 * emails are never printed.
 */

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  computeDrift, inventoryEnabled, matchingRules, ruleFileCounts,
  type CatalogEntity, type DriftRow, type DriftStatus, type OwnerRefRow, type OwnersRecord,
} from '@esankhan3/anvil-knowledge-core';
import { authorsForPath, HistoryReadTimeout, isBotAuthor, type PathAuthor } from '../history/git-read.js';
import { historyDays, historyState } from '../history/store.js';
import { BusyError } from '../zoekt/errors.js';
import type { ServerContext } from '../server.js';
import { indexedRepo } from './coverage.js';
import {
  capped, cell, count, cutLine, EMPTY_REPO, guarded, inventoryCommit, inventoryCoverage, inventoryStore, missingRecords, notBuilt, num,
  readRecord, repoArg, repoFilter, reposArg, row,
} from './dependencies.js';
import { ANSWER_MAX_TOK4, formatArg, header, inlineCode, oneLine, reposLine } from './output.js';
import { headFromFiles, trackedAt, type Tracked } from './tracked-files.js';
import { toolError, validateArgs, type InputSchema, type ToolResult } from './validate.js';

/** Mutable only so tests can stand in for the history store. */
export const OWNER_HOOKS = { historyState, authorsForPath };
/** Mutable only so tests can reach it with small inputs. */
export const OWNER_LIMITS = { breakdownMs: 1_000, answerTok4: ANSWER_MAX_TOK4 };

const MAX_BOTS = 5;
const MAX_ROWS = 20;
const MAX_SKIPPED = 10;
const DRIFT = ['same', 'differs', 'catalog-only', 'codeowners-only', 'no-owners'];

const TOOLS = [
  {
    name: 'get_owners',
    description: 'Who owns a repo, folder or file, from three sources shown separately with where each answer comes from: CODEOWNERS (GitHub\'s rules: .github/, root, then docs/ — the first found is used; the last matching pattern wins), catalog-info.yaml entities (spec.owner, spec.system, kind, name), and git authorship in the server\'s history window (humans and bots listed apart; bots are [bot] accounts and known dependency or CI bots such as dependabot and renovate). The sources often disagree; they are never merged, and the server cannot check whether a team exists or who is in it. For a folder, also counts its files by the CODEOWNERS rule that owns them. Default branch as indexed.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoArg,
        path: { type: 'string', description: 'File or folder relative to the repo root (default: the whole repo).' },
        authors: { type: 'boolean', description: 'Include git authorship (default true).' },
        sinceDays: { type: 'integer', minimum: 1, maximum: 365, description: 'Authorship window in days (default 365, at most the server\'s history window).' },
        maxAuthors: { type: 'integer', minimum: 1, maximum: 20, description: 'Human authors shown (default 5).' },
        response_format: formatArg,
      },
      required: ['repo'],
    },
  },
  {
    name: 'find_owned_by',
    description: 'What an owner owns across all indexed repos: the CODEOWNERS rules that name it (with how many files each rule owns) and the catalog-info.yaml entities whose spec.owner names it, per repo, with catalog-vs-CODEOWNERS drift as data. owner is a team or user as written in either source: @org/team, team, group:default/team, user:name or @login; matching uses the last name part, case-insensitive, and an @org/team matches that org\'s CODEOWNERS teams and catalog groups in the default namespace (or one named like the org); group:default/team matches both sources; any other namespace must match exactly. owner "*" with drift lists every repo with that drift status. Names are not validated: the server cannot see team membership or whether a team exists.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        owner: { type: 'string', minLength: 1, description: 'Team or user: @org/team, team, group:default/team, user:name, @login, or * with drift.' },
        source: { type: 'string', enum: ['codeowners', 'catalog', 'any'], description: 'Which source names the owner (default any).' },
        drift: { type: 'string', enum: ['any', ...DRIFT], description: 'Keep repos with a catalog entity of this status (default any).' },
        repos: reposArg,
        maxResults: { type: 'integer', minimum: 1, maximum: 500, description: 'Repos shown (default 50); totals cover all.' },
        response_format: formatArg,
      },
      required: ['owner'],
    },
  },
];

export function registerOwnerTools() {
  return inventoryEnabled() ? TOOLS : [];
}

// -------------------------------------------------------------- get_owners --

interface Target {
  /** Repo-relative, '' for the root. */
  path: string;
  folder: boolean;
}

/** The nearest tracked path to a missing one, case-insensitively. */
function nearest(path: string, tracked: Tracked): string | null {
  const all = [...tracked.dirs, ...tracked.files];
  const lower = new Map(all.map((p) => [p.toLowerCase(), p]));
  const exact = lower.get(path.toLowerCase());
  if (exact) return exact;
  const parts = path.toLowerCase().split('/');
  for (let k = parts.length - 1; k >= 0; k--) {
    const prefix = parts.slice(0, k).join('/');
    if (k > 0 && !lower.has(prefix)) continue;
    const want = parts[k];
    let best: { path: string; d: number } | null = null;
    for (const [low, real] of lower) {
      if (k > 0 && !low.startsWith(`${prefix}/`)) continue;
      const rest = low.slice(k > 0 ? prefix.length + 1 : 0);
      if (rest.includes('/')) continue;
      const d = distance(want, rest);
      if (d <= 2 && (!best || d < best.d)) best = { path: real, d };
    }
    return best?.path ?? (k > 0 ? lower.get(prefix)! : null);
  }
  return null;
}

function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2 || a.length > 100) return 3;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/** `path` as a tracked file or folder of the clone, or why it is neither. */
async function target(clone: string | undefined, path: string, repo: string, commit: string, tracked: Tracked | null): Promise<Target | { error: string }> {
  if (!path) return { path, folder: true };
  if (tracked) {
    const parts = path.split('/');
    const sub = parts.map((_, i) => parts.slice(0, i + 1).join('/')).find((p) => tracked.submodules.has(p));
    if (sub) return { error: `${oneLine(sub, 200)} is a submodule; its files are not in this repo.` };
    if (tracked.files.has(path)) return { path, folder: false };
    if (tracked.dirs.has(path)) return { path, folder: true };
    const near = nearest(path, tracked);
    return { error: `${oneLine(path, 200)} is not in ${repo}${commit ? ` at ${commit.slice(0, 12)}` : ''}.${near ? ` Did you mean ${oneLine(near, 200)}?` : ' Give a path of the repo.'}` };
  }
  const isFolder = clone ? await stat(join(clone, path)).then((s) => s.isDirectory(), () => false) : false;
  return { path, folder: isFolder };
}

const ownersText = (owners: string[]): string => (owners.length ? owners.map((o) => oneLine(o, 100)).join(' ') : '(no owners: left unowned)');
const ruleText = (r: { line: number; pattern: string; owners: string[] }): string =>
  `line ${r.line} ${inlineCode(oneLine(r.pattern, 256))} → ${ownersText(r.owners)}`;

interface Section {
  /** Lines of the detailed answer, the heading included. */
  detailed: string[];
  concise: string[];
  cuts: string[];
  /** Its part of the summary line; absent when the source has nothing. */
  found?: string;
}

/** `Extraction failed (<reason>): …`, the reason left out when the record has none. */
const failedText = (record: OwnersRecord): string =>
  `Extraction failed${record.problem ? ` (${record.problem})` : ''}: it is retried at the repo's next index.`;

/** `head`: the commit whose files `tracked` lists, when it is not the record's. */
function codeownersSection(record: OwnersRecord | null, t: Target, tracked: Tracked | null, head: string | null): Section {
  const note = (heading: string, text: string): Section => ({ detailed: [heading, text], concise: [`CODEOWNERS: ${text}`], cuts: [] });
  if (!record) return note('## CODEOWNERS', 'Not extracted yet: the repo is extracted at its next index.');
  if (record.state === 'failed') return note('## CODEOWNERS', failedText(record));
  const file = record.codeowners;
  if (!file) return note('## CODEOWNERS', 'No CODEOWNERS file (.github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS).');
  const heading = `## CODEOWNERS (${file.file})`;
  if (file.tooLarge) return note(heading, `${file.file} is over 3 MB: GitHub does not load it, so no owners apply.`);
  if (file.problem) return note(heading, `${file.file} could not be read: ${file.problem}.`);

  const key = t.folder ? `${t.path}/` : t.path;
  // The owning rule, then up to 5 it overrides.
  const [rule, ...overridden] = matchingRules(file.rules, key, 6);
  const shownPath = oneLine(t.path ? key : 'the repo root', 200);
  const out: Section = { detailed: [heading], concise: [], cuts: [], found: 'CODEOWNERS' };
  if (head && t.path) out.detailed.push(`Files counted at ${head.slice(0, 12)}; rules from ${record.commit.slice(0, 12)}.`);
  out.detailed.push(rule ? `Rule for ${shownPath} (last match wins): ${ruleText(rule)}` : `No rule matches ${shownPath} itself.`);
  if (overridden.length) out.detailed.push(`Overridden by it: ${overridden.map(ruleText).join('; ')}`);

  let share = '';
  if (t.folder) {
    const prefix = t.path ? `${t.path}/` : '';
    let counts: number[] | null = null;
    let total = record.trackedFiles;
    let unmatched = 0;
    if (!t.path) {
      if (file.countsStopped) out.detailed.push('file counts unavailable: counting stopped after 5 s at index time');
      else counts = file.rules.map((r) => r.files ?? 0);
    } else if (tracked) {
      const files = [...tracked.files].filter((f) => f.startsWith(prefix));
      const counted = ruleFileCounts(file.rules, files, OWNER_LIMITS.breakdownMs);
      counts = counted.counts;
      total = files.length;
      if (counted.stopped) {
        out.cuts.push(`file breakdown stopped after 1 s (${num(counted.counted)} of ${num(total)} files counted; ask for a smaller folder)`);
        unmatched = -1;
      }
    }
    if (counts) {
      const owned = file.rules.map((r, i) => ({ r, files: counts![i] })).filter((x) => x.files > 0)
        .sort((a, b) => b.files - a.files || a.r.line - b.r.line);
      if (unmatched === 0) unmatched = total - owned.reduce((sum, x) => sum + x.files, 0);
      out.detailed.push(`Files under ${t.path ? oneLine(prefix, 200) : 'the repo'} by owning rule (${count(total, 'file')}):`,
        row('Rule', 'Owners', 'Files'), '|---|---|---|',
        ...owned.slice(0, MAX_ROWS).map(({ r, files }) => row(`line ${r.line} ${cell(inlineCode(oneLine(r.pattern, 256)), 300)}`, cell(ownersText(r.owners)), num(files))));
      if (owned.length > MAX_ROWS) out.cuts.push(`${count(owned.length - MAX_ROWS, 'more CODEOWNERS rule')} not shown (${MAX_ROWS} rows; ask for a smaller folder)`);
      if (unmatched > 0) out.detailed.push(row('(no rule matches)', '', num(unmatched)));
      if (rule) share = ` (${num(counts[file.rules.indexOf(rule)])} of ${count(total, 'file')})`;
    }
  }
  for (const other of file.ignored) {
    out.detailed.push(`Ignored by GitHub: ${other === 'CODEOWNERS' ? 'CODEOWNERS (root)' : other} — ${file.file} is used first.`);
  }
  if (file.skipped.length) {
    const lines = file.skipped.slice(0, MAX_SKIPPED).map((s) => `line ${s.line} (${s.reason})`).join('; ');
    out.detailed.push(`Skipped lines (GitHub skips invalid lines too): ${lines}${file.skipped.length > MAX_SKIPPED ? `; +${num(file.skipped.length - MAX_SKIPPED)} more` : ''}.`);
  }
  out.concise = [rule
    ? `CODEOWNERS: line ${rule.line} ${oneLine(rule.pattern, 256)} → ${ownersText(rule.owners)}${share}`
    : `CODEOWNERS: no rule matches ${shownPath} itself.`];
  return out;
}

const within = (path: string, dir: string): boolean => !dir || path === dir || path.startsWith(`${dir}/`);
const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const ownerRaw = (e: CatalogEntity): string => (!e.owner ? '' : e.owner.template ? `${e.owner.raw} (template, not resolved)` : e.owner.raw);

function catalogSection(record: OwnersRecord | null, t: Target): Section {
  const note = (text: string): Section => ({ detailed: ['## Catalog (catalog-info.yaml)', text], concise: [`Catalog: ${text}`], cuts: [] });
  if (!record) return note('Not extracted yet: the repo is extracted at its next index.');
  if (record.state === 'failed') return note(failedText(record));
  if (!record.catalog.length) return note('No catalog-info.yaml file.');
  let files = record.catalog;
  if (t.path) {
    const containing = files.filter((f) => within(t.path, dirOf(f.path)));
    const depth = Math.max(-1, ...containing.map((f) => dirOf(f.path).length));
    files = containing.filter((f) => dirOf(f.path).length === depth);
  }
  const entities = files.flatMap((f) => f.entities.map((e) => ({ path: f.path, e })));
  const shown = entities.slice(0, MAX_ROWS);
  const others = record.catalog.reduce((sum, f) => sum + f.entities.length, 0) - entities.length;
  const drift = computeDrift(record).filter((d) => files.some((f) => f.path === d.catalogFile));
  const statusOf = (path: string, e: CatalogEntity): DriftRow | undefined =>
    drift.find((d) => d.catalogFile === path && d.entityKind === e.kind && d.entityName === e.name);

  const out: Section = { detailed: ['## Catalog (catalog-info.yaml)'], concise: [], cuts: [] };
  if (entities.length) out.found = count(entities.length, 'catalog entity', 'catalog entities');
  if (t.path) out.detailed.push(files.length ? `Nearest catalog file: ${files.map((f) => oneLine(f.path, 200)).join(', ')}` : 'No catalog file in this folder or above it.');
  if (shown.length) {
    out.detailed.push(row('File', 'Kind', 'Name', 'Owner (as written)', 'System', 'Lifecycle'), '|---|---|---|---|---|---|',
      ...shown.map(({ path, e }) => row(cell(path), cell(e.kind), cell(e.name), cell(ownerRaw(e)), cell(e.system ?? ''), cell(e.lifecycle ?? ''))));
  }
  if (entities.length > MAX_ROWS) out.cuts.push(`${count(entities.length - MAX_ROWS, 'more catalog entity', 'more catalog entities')} not shown (${MAX_ROWS} rows; give a path)`);
  if (others) out.detailed.push(`Other catalog entities in this repo: ${num(others)} (call without path to list them)`);
  if (record.catalogTruncated) out.detailed.push('More than 200 catalog files: the rest were not read.');
  for (const f of files) {
    for (const p of f.problems.slice(0, 3)) out.detailed.push(oneLine(`Could not read: ${f.path}${p.doc ? ` document ${p.doc}` : ''} (${p.reason})`, 300));
  }
  const lines = new Set(drift.slice(0, MAX_ROWS).map((d) => oneLine(
    `Catalog vs CODEOWNERS for ${d.catalogFile}: catalog owner ${d.catalogOwner?.replace(/^.*[:/]/, '') ?? '(none)'}; CODEOWNERS ${d.codeownersOwners.join(' ') || '(none)'} → ${d.status}`, 300)));
  out.detailed.push(...lines);
  out.concise = shown.map(({ path, e }) => {
    const status = statusOf(path, e)?.status;
    return oneLine(`Catalog: ${e.kind} ${e.name} → ${ownerRaw(e) || '(no owner)'} (${path})${status ? `; drift ${status}` : ''}`, 300);
  });
  if (!out.concise.length) out.concise = ['Catalog: no entity for this path.'];
  return out;
}

async function authorsSection(
  clone: string | undefined, t: Target, sinceDays: number, maxAuthors: number, empty: boolean,
): Promise<Section> {
  const unavailable = (why: string): Section => {
    const text = `Git authorship unavailable: ${why}`;
    return { detailed: ['## Git authorship', text], concise: [text], cuts: [] };
  };
  if (!clone) return unavailable('this repo has no local clone on this server.');
  const state = await OWNER_HOOKS.historyState(clone);
  if (state === 'off') return unavailable('history is off on this server.');
  if (state === 'empty') return unavailable(`${EMPTY_REPO}.`);
  // A plain clone of an empty repo gets no history marker, so it stays 'pending' until it has a commit.
  if (state === 'pending') {
    return unavailable(empty && !await headFromFiles(clone) ? `${EMPTY_REPO}.` : 'this repo\'s history is not migrated yet.');
  }
  const days = Math.min(sinceDays, historyDays() ?? sinceDays);
  let authors: PathAuthor[];
  try {
    authors = await OWNER_HOOKS.authorsForPath(clone, t.path, { sinceDays: days });
  } catch (err) {
    return unavailable(err instanceof HistoryReadTimeout ? 'timed out after 10 s' : err instanceof BusyError ? 'the server is busy' : 'git failed');
  }
  const heading = `## Git authorship (last ${days} days, default branch)`;
  if (!authors.length) {
    const text = t.path ? `No commits touching ${oneLine(t.folder ? `${t.path}/` : t.path, 200)} in the last ${days} days.` : `No commits in the last ${days} days (window of retained history).`;
    return { detailed: [heading, text], concise: [text], cuts: [] };
  }
  /** Never an email: a name that is one loses its domain. */
  const name = (a: PathAuthor): string => oneLine(a.name, 200).replace(/@[^\s@]+\.[^\s@]+/g, '');
  const humans = authors.filter((a) => !isBotAuthor(a));
  const bots = authors.filter((a) => isBotAuthor(a)).slice(0, MAX_BOTS);
  const botCount = authors.length - humans.length;
  const shown = humans.slice(0, maxAuthors);
  const botText = bots.map((a) => `${name(a)} ${num(a.commits)} (last ${a.lastCommitAt.slice(0, 10)})`).join('; ');
  const out: Section = {
    detailed: [heading],
    concise: [],
    cuts: humans.length > shown.length
      ? [`${count(humans.length - shown.length, 'more human author')} not shown (maxAuthors ${maxAuthors}; raise it, up to 20)`] : [],
    found: `${num(humans.length)} human and ${count(botCount, 'bot author')}`,
  };
  if (shown.length) {
    out.detailed.push(row('Author', 'Login', 'Commits', 'Last commit'), '|---|---|---|---|',
      ...shown.map((a) => row(cell(name(a)), cell(a.login ?? ''), num(a.commits), a.lastCommitAt.slice(0, 10))));
  } else {
    out.detailed.push('Only bot commits in this window.');
  }
  if (bots.length) out.detailed.push(`Bots, listed apart: ${botText}`);
  out.concise = [`Authors (${days} days): ${shown.map((a) => `${name(a)} ${num(a.commits)}`).join(', ') || 'only bot commits'}`
    + (bots.length ? `; bots: ${bots.map((a) => `${name(a)} ${num(a.commits)}`).join(', ')}` : '')];
  return out;
}

async function getOwners(ctx: ServerContext, args: Record<string, unknown>): Promise<ToolResult> {
  const fail = (text: string) => toolError(`get_owners: ${text}`);
  const raw = ((args.path as string | undefined) ?? '').trim();
  if (raw.length > 1024) return fail('path is longer than 1,024 characters. Give a path of the repo.');
  const path = raw.replace(/^(\.?\/)+/, '').replace(/\/+$/, '').replace(/^\.$/, '');
  if (path.split('/').includes('..')) return fail('path must not contain "..". Give a path relative to the repo root.');
  const repo = await indexedRepo(ctx, args.repo as string);
  if ('error' in repo) return fail(repo.error);
  const record = await readRecord<OwnersRecord>(ctx, repo.folder, 'owners');
  const tracked = repo.path ? await trackedAt(repo.path) : null;
  // Paths are checked and counted at the clone's HEAD; a sync can move it past the indexed commit.
  const cloneHead = tracked && repo.path ? await headFromFiles(repo.path) : null;
  const t = await target(repo.path, path, repo.folder, cloneHead ?? record?.commit ?? '', tracked);
  if ('error' in t) return fail(t.error);

  const empty = record?.state === 'ok' && !record.commit;
  const moved = cloneHead && record?.commit && cloneHead !== record.commit ? cloneHead : null;
  const sections = [codeownersSection(record, t, tracked, moved), catalogSection(record, t)];
  if (args.authors !== false) {
    sections.push(await authorsSection(
      repo.path, t, (args.sinceDays as number | undefined) ?? 365, (args.maxAuthors as number | undefined) ?? 5, empty));
  }
  const found = sections.flatMap((s) => (s.found ? [s.found] : []));
  const shownPath = t.path ? `${t.folder ? `${t.path}/` : t.path} in ` : '';
  const head = header({
    title: `# Owners of ${shownPath}${repo.folder}`,
    summary: `Found ${count(found.length, 'source')}${found.length ? `: ${found.join(', ')}` : ''}`,
    truncated: cutLine(sections.flatMap((s) => s.cuts)),
    coverage: empty ? [`${repo.folder}: ${EMPTY_REPO}`] : [],
    commit: inventoryCommit(record),
  });
  const body = args.response_format === 'concise'
    ? sections.flatMap((s) => s.concise)
    : ['Three sources, shown separately and never merged. Team names are not validated: the server cannot see team membership or whether a team exists.',
      ...sections.flatMap((s) => ['', ...s.detailed])];
  return capped(head, body);
}

// ----------------------------------------------------------- find_owned_by --

/** `@org/team`, `@login`, `group:ns/x`, `user:x`, `ns/x`, `x` or an email, as the store compares them. */
export function parseOwnerQuery(owner: string): { name: string; qualifier?: string; qualifierFrom?: 'org' | 'namespace'; kind?: string } {
  if (/^[^@\s]+@[^@\s]+$/.test(owner)) return { name: owner.toLowerCase(), kind: 'email' };
  const at = owner.startsWith('@');
  const kind = /^([A-Za-z]+):/.exec(owner)?.[1].toLowerCase();
  const rest = owner.slice(at ? 1 : kind ? kind.length + 1 : 0);
  const slash = rest.lastIndexOf('/');
  return {
    name: rest.slice(slash + 1).toLowerCase(),
    ...(slash >= 0 ? { qualifier: rest.slice(0, slash).toLowerCase(), qualifierFrom: at ? 'org' as const : 'namespace' as const } : {}),
    // CODEOWNERS `@org/team` is a team, so a group; `@login` a user.
    ...(kind ? { kind } : at ? { kind: slash < 0 ? 'user' : 'group' } : {}),
  };
}

/** The first 3, then `+N`. */
const three = (items: string[], join = ', '): string => (items.length > 3 ? `${items.slice(0, 3).join(join)}${join}+${num(items.length - 3)}` : items.join(join));

async function findOwnedBy(ctx: ServerContext, args: Record<string, unknown>): Promise<ToolResult> {
  const tool = 'find_owned_by';
  const fail = (text: string) => toolError(`${tool}: ${text}`);
  const owner = (args.owner as string).trim();
  if (owner.length > 200) return fail('owner is longer than 200 characters. Give a team or user name.');
  const drift = (args.drift as string | undefined) ?? 'any';
  const every = owner === '*';
  if (every && drift === 'any') return fail('owner "*" needs drift (same, differs, catalog-only, codeowners-only or no-owners). Add a drift filter.');
  const store = await inventoryStore(ctx);
  if (!store) return notBuilt(tool);
  const filter = await repoFilter(ctx, tool, args.repos);
  if ('content' in filter) return filter;

  const source = (args.source as 'codeowners' | 'catalog' | 'any' | undefined) ?? 'any';
  const states = store.repoStates(filter.folders);
  const ofStatus = drift === 'any' ? null : store.driftRows({ status: drift as DriftStatus, repos: filter.folders });
  const refs = every ? { rows: [] as OwnerRefRow[], truncated: false } : store.ownedBy({ ...parseOwnerQuery(owner), source, repos: filter.folders });
  const keep = ofStatus && new Set(ofStatus.rows.map((r) => r.repo));
  const byRepo = new Map<string, OwnerRefRow[]>();
  for (const r of every ? [] : refs.rows) {
    if (keep && !keep.has(r.repo)) continue;
    const list = byRepo.get(r.repo);
    if (list) list.push(r);
    else byRepo.set(r.repo, [r]);
  }
  const names = every ? [...keep!].sort() : [...byRepo.keys()].sort();
  const maxResults = (args.maxResults as number | undefined) ?? 50;
  const shown = names.slice(0, maxResults);
  const reposWith = (from: string) => [...byRepo.values()].filter((l) => l.some((r) => r.source === from)).length;
  const cuts: string[] = [];
  if (refs.truncated || ofStatus?.truncated) cuts.push('more than 20,000 places match (narrow with source, drift or repos)');
  const repos = every ? '' : reposLine([...byRepo].map(([repo, list]) => [repo, list.length] as [string, number]));
  const coverage = names.length ? [] : await inventoryCoverage(ctx, states, 'ownersState', filter.folders);
  const missing = [...filter.missing, ...missingRecords(states, 'ownersState', filter.folders)];
  /** The header of an answer that holds `rows` repos: fewer than `shown` when the token budget cuts. */
  const headOf = (rows: number): string => {
    const showing = names.length ? ` (showing ${num(rows)})` : '';
    const summary = every
      ? `Found ${count(names.length, 'repo')} with drift ${drift}${showing}`
      : `Found ${count(names.length, 'repo')} for owner "${oneLine(owner)}"`
        + (names.length ? ` (last name part, case-insensitive): CODEOWNERS in ${count(reposWith('codeowners'), 'repo')}, catalog-info in ${count(reposWith('catalog'), 'repo')}` : '')
        + showing;
    const why = rows < shown.length
      ? `answer cut at ${num(OWNER_LIMITS.answerTok4)} tokens; narrow with source, drift or repos`
      : `maxResults ${maxResults}; raise it, up to 500, or narrow with source, drift or repos`;
    const more = names.length > rows ? [`${count(names.length - rows, 'more repo')} not shown (${why})`] : [];
    return header({ summary, truncated: cutLine([...cuts, ...more]), repos, coverage, missing });
  };
  if (!names.length) {
    const near = every ? [] : store.similarOwners(parseOwnerQuery(owner).name, 5);
    return capped(headOf(0), near.length ? [`Known owner names that start alike: ${near.map((x) => oneLine(x, 100)).join(', ')}`] : []);
  }

  const drifts = new Map<string, ReturnType<typeof store.driftRows>['rows']>();
  for (const d of store.driftRows({ repos: shown }).rows) drifts.set(d.repo, [...(drifts.get(d.repo) ?? []), d]);
  const tracked = new Map(states.map((s) => [s.repo, s.trackedFiles]));
  const concise = args.response_format === 'concise';
  const intro = concise ? [] : [
    'Not validated: the server cannot see team membership or whether a team exists. The two sources often use different names.', '',
    row('Repo', 'CODEOWNERS rules naming it (files owned)', 'Catalog entities naming it', 'Drift'), '|---|---|---|---|',
  ];
  const lines: string[] = [];
  for (const repo of shown) {
    const mine = byRepo.get(repo) ?? [];
    const rows = drifts.get(repo) ?? [];
    // With owner "*" the cells show the owners the drift compared.
    const compared = every ? rows.filter((d) => d.status === drift) : [];
    const rules = mine.filter((r) => r.source === 'codeowners');
    const entities = mine.filter((r) => r.source === 'catalog').map((r) => `${r.entityKind} ${r.entityName}`);
    const statuses = [...new Set(rows.map((d) => d.status))];
    if (concise) {
      const ruleLines = every
        ? compared.flatMap((d) => (d.codeownersLine ? [String(d.codeownersLine)] : []))
        : rules.map((r) => `${r.ruleLine}${r.files === null ? '' : ` (${count(r.files, 'file')})`}`);
      const items = every ? compared.map((d) => `${d.entityKind} ${d.entityName}`) : entities;
      lines.push(oneLine(`${repo}: ${[
        ...(ruleLines.length ? [`codeowners line ${three([...new Set(ruleLines)])}`] : []),
        ...(items.length ? [`catalog ${three(items)}`] : []),
        ...(statuses.length ? [`drift ${three(statuses)}`] : []),
      ].join('; ')}`, 400));
      continue;
    }
    const total = tracked.get(repo);
    const byOwner = new Map<string, string[]>();
    for (const r of rules) {
      const text = `line ${r.ruleLine} ${inlineCode(oneLine(r.pattern ?? '', 256))}${r.files === null ? '' : ` (${num(r.files)}${total ? ` of ${num(total)}` : ''})`}`;
      byOwner.set(r.raw, [...(byOwner.get(r.raw) ?? []), text]);
    }
    const ruleCell = every
      ? three([...new Set(compared.filter((d) => d.codeownersLine).map((d) => `line ${d.codeownersLine} → ${d.codeownersOwners.join(' ') || '(no owners)'}`))], '; ')
      : [...byOwner].map(([name, list]) => `${oneLine(name, 100)}: ${three(list)}`).join('; ');
    const entityCell = every
      ? compared.map((d) => `${d.entityKind} ${d.entityName} (${d.catalogOwner ?? 'no owner'})`)
      : mine.filter((r) => r.source === 'catalog').map((r) => `${r.entityKind} ${r.entityName} (${r.raw})`);
    const driftCell = rows.map((d) => (d.status === 'differs' ? `differs: CODEOWNERS ${d.codeownersOwners.join(' ')}`
      : d.status === 'catalog-only' ? `catalog-only: ${d.catalogFile} owner ${d.catalogOwner?.replace(/^.*[:/]/, '')}` : d.status));
    lines.push(row(cell(repo), cell(ruleCell, 400), cell(three(entityCell), 300), cell(three(driftCell), 300)));
  }
  let rows = lines.length;
  const bodyOf = (n: number): string[] => [...intro, ...lines.slice(0, n)];
  // bodyOf(n).join('\n').length from running sums, so the cut does not rejoin the body for each row.
  const sums = [intro.reduce((s, l) => s + l.length, 0)];
  for (const l of lines) sums.push(sums[sums.length - 1] + l.length);
  const bodyLength = (n: number): number => sums[n] + Math.max(0, intro.length + n - 1);
  while (rows > 0 && headOf(rows).length + 2 + bodyLength(rows) > OWNER_LIMITS.answerTok4 * 4) rows--;
  return capped(headOf(rows), bodyOf(rows), OWNER_LIMITS.answerTok4);
}

const HANDLERS: Record<string, (ctx: ServerContext, args: Record<string, unknown>) => Promise<ToolResult>> = {
  get_owners: getOwners,
  find_owned_by: findOwnedBy,
};

export async function handleOwnerTool(
  name: string, args: Record<string, unknown>, ctx: ServerContext,
): Promise<ToolResult | null> {
  const tool = registerOwnerTools().find((t) => t.name === name);
  if (!tool) return null;
  const invalid = validateArgs(tool.inputSchema as InputSchema, args);
  if (invalid) return toolError(`${name}: ${invalid}`);
  return guarded(name, () => HANDLERS[name](ctx, args));
}
