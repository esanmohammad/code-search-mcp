/**
 * explain_history: why some lines look the way they do. The lines (a range, or
 * an indexed symbol re-anchored in the clone's file) are blamed within the
 * history window; the commits owning most of them get their pull request from
 * GitHub (title, state, review state, closed issues, a description excerpt),
 * and a commit without one shows its message. Every text is redacted, wrapped
 * as untrusted and under lockdown; when GitHub cannot be read the answer keeps
 * the local part and says what is missing.
 */

import { join } from 'node:path';
import type { ServerContext } from '../server.js';
import { readRepoFile, repoRealRoot } from '@esankhan3/anvil-knowledge-core';
import { readHead } from '../fresh/clone-versions.js';
import { GITHUB_LIMITS, GitHubError } from '../github/client.js';
import { githubClient } from '../github/shared.js';
import { parseShow, type BlameLine } from '../history/git-read.js';
import { historyOn, historyState } from '../history/store.js';
import { redact } from '../history/redact.js';
import { fileToolsEnabled, n, repoProp } from './files.js';
import {
  HISTORY_TOOL_LIMITS, Redactions, Refused, author, blameRuns, blameableLines, checkRange, cutAt, cutLineText, openRepo,
  plural, readOk, repoPath, runHistoryCall, short, utc, withoutTrailerEmails,
  type Call, type Cut, type HistoryCall,
} from './history-tools.js';
import { capAnswer, commitLine, formatArg, header, oneLine } from './output.js';
import {
  authorOf, commitsQuery, labelsOf, liveVisibility, orderPulls, prQuery, pullRequestErrorText, refTitle, signed, titleOf,
} from './pull-requests.js';
import { lookupEntityChunks } from './search.js';
import {
  lockdownApplies, newAnswer, repoVisibility, untrusted, withheld, withheldCommitBody, type Answer, type Visibility,
} from './untrusted.js';
import { toolText, type InputSchema, type ToolResult } from './validate.js';

/** Mutable only so tests can reach them with small inputs. */
export const EXPLAIN_LIMITS = {
  /** The whole answer, in characters / 4. */
  maxTokens: 8_000,
  /** One commit's section. */
  sectionChars: 2_800,
  /** A pull request description, or the message of a commit without one. */
  excerptChars: 1_200,
  maxCommits: 3,
  reviews: 5,
  issues: 5,
};

const TOOL = 'explain_history';
const lineProp = (description: string) => ({ type: 'integer', minimum: 1, description });

const TOOLS = [
  {
    name: TOOL,
    description: 'Why some lines look the way they do, in one call: for a file\'s line range or a symbol, the commits that last changed those lines in the last 365 days, each commit\'s pull request (title, state, labels, review decision and reviewers, closed issues) and a description excerpt. Bounded to about 8,000 tokens. Blame is local; pull requests come from GitHub (live). Give path, startLine and endLine (at most 500 lines), or symbol.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoProp,
        path: { type: 'string', minLength: 1, description: 'File path relative to the repo root (with startLine and endLine)' },
        startLine: lineProp('First line, from 1'),
        endLine: lineProp('Last line, inclusive'),
        symbol: { type: 'string', minLength: 1, description: 'Instead of lines: an entity name, or path::entity' },
        maxCommits: { type: 'integer', minimum: 1, maximum: 5, description: 'Commits explained, those owning most lines first (default 3)' },
        response_format: formatArg,
      },
      required: ['repo'],
    },
  },
];

export function registerExplainHistoryTools() {
  return fileToolsEnabled() && historyOn() ? TOOLS : [];
}

const SCHEMA = TOOLS[0].inputSchema as InputSchema;

// ----------------------------------------------------------------- symbol --

/**
 * Where an indexed chunk is in the file now: the one place its first non-blank
 * line is (of several places, the one holding the whole chunk), else null.
 */
function reanchor(file: string[], chunk: string): { start: number; end: number } | null {
  const lines = chunk.split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first < 0) return null;
  let starts = file.flatMap((l, i) => (l === lines[first] && i >= first ? [i - first] : []));
  if (starts.length > 1) starts = starts.filter((s) => lines.every((l, j) => file[s + j] === l));
  return starts.length === 1 ? { start: starts[0] + 1, end: Math.min(file.length, starts[0] + lines.length) } : null;
}

/** The file and lines `symbol` names now, from the search index and the clone's file. */
async function symbolLines(ctx: ServerContext, call: Call, symbol: string): Promise<{ path: string; start: number; end: number }> {
  const parts = symbol.split('::');
  // An id as other tools print it: repo::path::entity.
  if (parts.length > 2 && (parts[0] === call.folder || parts[0] === call.where)) parts.shift();
  const file = parts.length > 1 ? repoPath(parts.shift()!) : undefined;
  const entity = parts.join('::');
  const named = `"${oneLine(symbol, 200)}"`;

  const found = await lookupEntityChunks(ctx, call.folder, file, entity);
  const chunks = file === undefined ? found : found.filter((c) => c.filePath === file);
  if (chunks.length === 0) throw new Refused(`no symbol ${named} in the index of ${call.where}. Give path, startLine and endLine.`);
  if (chunks.length > 1) {
    const places = chunks.slice(0, 5).map((c) => `${oneLine(c.filePath)}:${c.startLine}-${c.endLine}`).join(', ');
    throw new Refused(`symbol ${named} names several places: ${places}. Give ${file === undefined ? 'path::entity, or ' : ''}path, startLine and endLine.`);
  }

  const path = repoPath(chunks[0].filePath);
  // Never a symlink, nor a file outside the clone.
  const text = readRepoFile(repoRealRoot(call.dir), join(call.dir, path), { maxBytes: HISTORY_TOOL_LIMITS.fileCap });
  const lines = text?.split('\n') ?? [];
  if (lines[lines.length - 1] === '') lines.pop();
  const at = reanchor(lines, chunks[0].content);
  if (!at) throw new Refused(`symbol ${named} moved since it was indexed. Give path, startLine and endLine.`);
  return { path, ...at };
}

// ----------------------------------------------------------------- GitHub --

interface Owner { line: BlameLine; lines: number }

interface PullDetail { pr?: any; issuesRefused?: boolean; error?: string }

interface Pulls {
  /** Per commit: its first pull request, null for none; absent when GitHub could not say. */
  first: Map<string, any>;
  details: Map<number, PullDetail>;
  visibility: Visibility;
  missing: string[];
}

/** A GitHub failure in words, without the tool's name. */
const why = (err: GitHubError): string => pullRequestErrorText(err, TOOL).replace(`${TOOL}: `, '').replace(/\.$/, '');

/** The pull request of each commit (one request) and, with `detail`, each distinct one read in full. */
async function readPulls(call: Call, shas: string[], detail: boolean): Promise<Pulls> {
  const pulls: Pulls = { first: new Map(), details: new Map(), visibility: await repoVisibility(call.folder), missing: [] };
  if (!call.origin) {
    pulls.missing.push('pull requests not read (the clone has no GitHub origin)');
    return pulls;
  }
  const { org, repo, defaultBranch } = call.origin;
  const signal = AbortSignal.any([AbortSignal.timeout(GITHUB_LIMITS.timeoutMs), ...(call.signal ? [call.signal] : [])]);
  const lives: unknown[] = [];
  const variables: Record<string, unknown> = { owner: org, name: repo };
  shas.forEach((s, i) => { variables[`s${i}`] = s; });
  try {
    const { data } = await githubClient().queryRepo(org, repo, commitsQuery(shas.length), variables, signal);
    const node = data.repository;
    lives.push(node?.visibility);
    shas.forEach((sha, i) => {
      const commit = node?.[`c${i}`];
      if (typeof commit?.oid !== 'string') return;
      const nodes = commit.associatedPullRequests?.nodes ?? [];
      pulls.first.set(sha, orderPulls(nodes, node.defaultBranchRef?.name ?? defaultBranch)[0] ?? null);
    });
    if (pulls.first.size < shas.length) pulls.missing.push('pull requests of some commits not read (GitHub does not have them)');
  } catch (err) {
    if (!(err instanceof GitHubError)) throw err;
    pulls.missing.push(`pull requests not read (${why(err)})`);
    return pulls;
  }

  const numbers = detail ? [...new Set([...pulls.first.values()].filter(Boolean).map((p) => Number(p.number)))] : [];
  await Promise.all(numbers.map(async (number) => {
    const ask = (issues: boolean) => githubClient().queryRepo(org, repo, prQuery(issues), { owner: org, name: repo, number }, signal);
    try {
      let issuesRefused = false;
      const { data } = await ask(true).catch((err) => {
        // As get_pull_request: a refusal inside GraphQL may be the issue nodes only.
        if (!(err instanceof GitHubError) || err.code !== 'forbidden' || err.status !== 200) throw err;
        issuesRefused = true;
        return ask(false);
      });
      lives.push(data.repository?.visibility);
      pulls.details.set(number, { pr: data.repository?.pullRequest ?? undefined, issuesRefused });
    } catch (err) {
      if (!(err instanceof GitHubError)) throw err;
      pulls.details.set(number, { error: why(err) });
    }
  }));
  for (const [number, d] of pulls.details) if (d.error) pulls.missing.push(`pull request #${number} not read in full (${d.error})`);
  const live = lives.includes('PUBLIC') ? 'PUBLIC' : liveVisibility(lives[0]);
  pulls.visibility = await repoVisibility(call.folder, live);
  return pulls;
}

// ----------------------------------------------------------------- render --

interface Page { call: Call; answer: Answer; redactions: Redactions; pulls: Pulls; shown: Set<number> }

const day = (date: unknown): string => (typeof date === 'string' && date ? utc(date).slice(0, 10) : '?');
const committed = (line: BlameLine): string => day(new Date(line.committerTime * 1000).toISOString());

/** Text people wrote, safe to show: secrets replaced, then each line made safe. */
function clean(page: Page, text: string): string {
  const safe = page.redactions.add(redact(withoutTrailerEmails(text.replace(/\r\n?/g, '\n'))));
  return safe.split('\n').map((l) => oneLine(l)).join('\n').trim();
}

/** `text` within `max` characters, saying where the rest is. */
function excerpt(text: string, max: number, rest: string): string {
  if (text.length <= max) return text;
  const kept = cutAt(text, max);
  return `${kept}\n…(${n(text.length - kept.length)} more characters: ${rest})`;
}

const stateOf = (p: any): string => (p.state === 'MERGED' ? 'merged' : String(p.state ?? '?').toLowerCase());

/** The lines of one pull request: from its full read, else from what the commit query gave. */
function pullBlock(page: Page, listed: any, room: number): string[] {
  const { call, answer, pulls } = page;
  const detail = pulls.details.get(Number(listed.number));
  const pr = detail?.pr ?? listed;
  const url = String(pr.url);
  const author = authorOf(pr);
  const base = oneLine(String(pr.baseRefName ?? '?'), 100);
  const state = pr.state === 'MERGED' ? `merged ${day(pr.mergedAt)}` : `${stateOf(pr)}${pr.isDraft ? ' (draft)' : ''}`;
  const lines = [`PR #${pr.number} ${state} into ${base} · labels: ${labelsOf(pr.labels)} · ${signed(pr)}`];
  if (page.shown.has(Number(pr.number))) return [`${lines[0]} (described above)`];
  page.shown.add(Number(pr.number));
  const locked = lockdownApplies(pulls.visibility, pr.authorAssociation, pr.author?.login);
  lines.push(locked ? withheld(author, url) : untrusted(answer, 'pr-title', clean(page, String(pr.title ?? '')), author));
  if (!detail?.pr) return lines;

  const reviews = (pr.latestReviews?.nodes ?? []).slice(0, EXPLAIN_LIMITS.reviews)
    .map((r: any) => `${signed(r)} ${oneLine(String(r.state ?? '?'), 40)} ${day(r.submittedAt)}`);
  // Metadata only (decision, logins, states, counts), as get_pull_request prints it: no block.
  lines.push([
    `Review: ${oneLine(String(pr.reviewDecision ?? 'no decision'), 40)}`,
    ...reviews,
    `${plural(Number(pr.comments?.totalCount ?? 0), 'comment')}, ${plural(Number(pr.reviewThreads?.totalCount ?? 0), 'review thread')}`,
  ].join(' · '));

  const closing: any[] = pr.closingIssuesReferences?.nodes ?? [];
  if (detail.issuesRefused) lines.push('Closes: not read (the token lacks issues: read)');
  else if (closing.length > 0) {
    const about = { id: call.origin!, visibility: pulls.visibility };
    const here = `${call.origin!.org}/${call.origin!.repo}`.toLowerCase();
    const issues = closing.slice(0, EXPLAIN_LIMITS.issues).map((issue) => {
      const [org, repo] = String(issue.repository?.nameWithOwner).split('/');
      const name = `${org}/${repo}`.toLowerCase() === here ? `#${issue.number}` : `${org}/${repo}#${issue.number}`;
      const title = refTitle(org, repo, issue, issue.repository?.visibility, about);
      // The server's own text in place of a title: the lockdown placeholder, or the not-public note.
      const held = title === null || title === withheld(authorOf(issue), String(issue.url));
      return { issue, name, held, title: title === null ? '(title not shown: not a public repo)' : clean(page, title) };
    });
    const more = closing.length > issues.length ? `, +${closing.length - issues.length} more` : '';
    lines.push(`Closes: ${issues.map((i) => `${i.name} ${stateOf(i.issue)}`).join(', ')}${more}`);
    lines.push(issues.length > 1
      ? untrusted(answer, 'issue-titles', issues.map((i) => `${i.name}: ${i.title}`).join('\n'))
      : issues[0].held ? issues[0].title : untrusted(answer, 'issue-title', issues[0].title, authorOf(issues[0].issue)));
  }

  const body = typeof pr.body === 'string' ? pr.body : '';
  if (!body.trim()) return lines;
  if (locked) return [...lines, withheld(author, url)];
  // The description gets what is left of the section, its tags and cut note counted.
  const left = room - lines.join('\n').length - 300;
  const rest = `get_pull_request with repo=${call.where}, number=${pr.number}`;
  if (left < 100) return [...lines, `description not shown: ${rest}`];
  lines.push(untrusted(answer, 'pr-body', excerpt(clean(page, body), Math.min(EXPLAIN_LIMITS.excerptChars, left), rest), author));
  return lines;
}

/** A commit that has no pull request: its message, the body withheld in a public repo. */
async function messageBlock(page: Page, sha: string): Promise<string[]> {
  const { call, answer } = page;
  const show = await readOk(call, ['show', '-s', '-z', '--format=%H%x00%P%x00%aN%x00%aE%x00%aI%x00%cI%x00%B', sha], HISTORY_TOOL_LIMITS.showCap);
  const commit = parseShow(show.stdout);
  if (!commit) return [];
  const [subject, ...rest] = clean(page, commit.message).split('\n');
  const body = rest.join('\n').trim();
  const hidden = body !== '' && lockdownApplies(page.pulls.visibility, null, null);
  const text = hidden || body === '' ? subject : `${subject}\n\n${body}`;
  const block = untrusted(answer, 'commit-message', excerpt(text, EXPLAIN_LIMITS.excerptChars, `get_diff with repo=${call.where}, commit=${short(sha)}`));
  return [block, ...(hidden ? [withheldCommitBody(`https://github.com/${call.where}/commit/${sha}`)] : [])];
}

async function section(page: Page, owner: Owner, total: number): Promise<string> {
  const { line } = owner;
  const heading = `## ${short(line.sha)} · ${committed(line)} · ${author(line.authorName, line.authorEmail)} · ${owner.lines} of ${plural(total, 'line')}`;
  const subject = untrusted(page.answer, 'commit-subjects', oneLine(page.redactions.add(redact(line.summary)), 200));
  const listed = page.pulls.first.get(line.sha);
  let lines: string[];
  if (listed === null) lines = [heading, 'no pull request', ...await messageBlock(page, line.sha)];
  else if (listed === undefined) lines = [heading, subject, 'pull request not read'];
  else {
    const room = EXPLAIN_LIMITS.sectionChars - heading.length - subject.length;
    lines = [heading, subject, ...pullBlock(page, listed, room)];
  }
  return capAnswer(lines.filter(Boolean).join('\n'), EXPLAIN_LIMITS.sectionChars / 4, page.answer, `get_diff with repo=${page.call.where}, commit=${short(line.sha)}`);
}

/** The concise body: one line per commit, the subjects in one block. */
function conciseBody(page: Page, owners: Owner[], total: number): string[] {
  const rows = owners.map(({ line, lines }) => {
    const p = page.pulls.first.get(line.sha);
    const pr = p === undefined ? 'pull request not read' : p === null ? 'no pull request' : `PR #${p.number} ${stateOf(p)}`;
    return `${short(line.sha)} ${committed(line)} ${author(line.authorName, line.authorEmail)} (${lines} of ${plural(total, 'line')}) ${pr}`;
  });
  const subjects = owners.map(({ line }) => `${short(line.sha)}  ${oneLine(page.redactions.add(redact(line.summary)), 200)}`);
  return [...rows, untrusted(page.answer, 'commit-subjects', subjects.join('\n'))];
}

// ------------------------------------------------------------------- tool --

async function explain(args: Record<string, unknown>, ctx: ServerContext, signal: AbortSignal | undefined, log: HistoryCall): Promise<ToolResult> {
  const symbol = args.symbol as string | undefined;
  const given = [args.path, args.startLine, args.endLine];
  log.query = symbol ?? `${String(args.path ?? '')}:${String(args.startLine ?? '')}-${String(args.endLine ?? '')}`;
  if (symbol !== undefined && given.some((v) => v !== undefined)) throw new Refused('give path, startLine and endLine, or symbol (an entity name or path::entity), not both.');
  if (symbol === undefined && given.some((v) => v === undefined)) throw new Refused('give path, startLine and endLine, or symbol.');
  const askedPath = symbol === undefined ? repoPath(args.path as string) : '';

  const call = await openRepo(TOOL, ctx, args.repo as string, log, signal);
  if ('content' in call) return call;
  const state = await historyState(call.dir);
  if (state === 'empty') throw new Refused(`${call.where} is an empty repository (no commits).`);
  if (state !== 'ready') throw new Refused(`local history of ${call.where} is not migrated yet. Use get_line_history.`);
  const sha = (await readHead(call.dir))?.commit ?? '';
  if (!sha) throw new Refused(`${call.where} is an empty repository (no commits).`);

  const target = symbol === undefined
    ? { path: askedPath, start: args.startLine as number, end: args.endLine as number }
    : await symbolLines(ctx, call, symbol);
  const { path, start } = target;
  let { end } = target;
  const fileLines = await blameableLines(call, sha, path);
  const cuts: Cut[] = [];
  // A symbol longer than one blame: its first lines.
  const max = HISTORY_TOOL_LIMITS.blameLines;
  if (symbol !== undefined && end - start + 1 > max) {
    cuts.push({ what: `lines ${start + max}-${end}`, limit: `${max} lines per call`, how: 'pass path, startLine and endLine' });
    end = start + max - 1;
  }
  checkRange(path, start, end, fileLines);
  const { runs, since, days } = await blameRuns(call, sha, path, start, end);
  const date = (await readOk(call, ['show', '-s', '--format=%cI', sha], 128)).stdout.trim();

  const total = end - start + 1;
  let older = 0;
  const bySha = new Map<string, Owner>();
  for (const run of runs) {
    const count = run.last - run.first + 1;
    if (run.older) { older += count; continue; }
    const owner = bySha.get(run.line.sha);
    if (owner) owner.lines += count;
    else bySha.set(run.line.sha, { line: run.line, lines: count });
  }
  const ranked = [...bySha.values()].sort((a, b) => b.lines - a.lines || b.line.committerTime - a.line.committerTime);
  const asked = (args.maxCommits as number | undefined) ?? EXPLAIN_LIMITS.maxCommits;
  const owners = ranked.slice(0, asked);
  if (ranked.length > owners.length) {
    cuts.push({ what: plural(ranked.length - owners.length, 'more commit'), limit: `maxCommits ${asked}`, how: asked < 5 ? 'raise it, up to 5' : 'ask for fewer lines' });
  }

  const sinceDay = since.toISOString().slice(0, 10);
  const title = `# ${call.where}/${path} · why lines ${start}-${end}`;
  const commit = commitLine(sha, utc(date), 'history');
  log.query = symbol ?? `${path}:${start}-${end}`;
  if (ranked.length === 0) {
    const lines = total === 1 ? 'The 1 line is' : `All ${n(total)} lines are`;
    const summary = `${lines} unchanged in the last ${days} days (since before ${sinceDay}). For older history: get_line_history with repo=${call.where}, path=${path}, startLine=${start}, endLine=${end}`;
    log.outcome = 'ok';
    return toolText(header({ title, summary, truncated: cutLineText(cuts), commit }));
  }

  const concise = args.response_format === 'concise';
  const page: Page = {
    call,
    answer: newAnswer(),
    redactions: new Redactions(),
    pulls: await readPulls(call, owners.map((o) => o.line.sha), !concise),
    shown: new Set(),
  };
  signal?.throwIfAborted();
  const owned = total - older;
  const head = (): string => header({
    title,
    summary: `Found ${plural(ranked.length, 'commit')} owning ${n(owned)} of ${plural(total, 'line')}${older > 0 ? ` (${plural(older, 'line')} older than the window)` : ''}`,
    truncated: cutLineText(cuts),
    missing: page.pulls.missing,
    commit,
  });
  const window = `Window: since ${sinceDay} (${days} days)`;

  const body: string[] = [];
  if (concise) body.push(...conciseBody(page, owners, total));
  else {
    // The header, the window line and the notes take about 1,500 characters.
    let room = EXPLAIN_LIMITS.maxTokens * 4 - 1_500;
    const left: string[] = [];
    for (const owner of owners) {
      // Once one does not fit, the later ones are left out too.
      const text = left.length > 0 ? '' : await section(page, owner, total);
      if (left.length > 0 || text.length + 2 > room) { left.push(short(owner.line.sha)); continue; }
      room -= text.length + 2;
      body.push('', text);
    }
    if (left.length > 0) {
      cuts.push({ what: `the sections of commits ${left.join(', ')}`, limit: `answer limit ${n(EXPLAIN_LIMITS.maxTokens)} tokens`, how: 'ask for fewer lines' });
    }
  }

  const done = page.redactions.finish([head(), '', window, ...body].join('\n'), page.answer, 'ask for fewer lines', EXPLAIN_LIMITS.maxTokens);
  log.results = owners.length;
  log.outcome = cuts.length > 0 || page.pulls.missing.length > 0 || done.cut ? 'partial' : 'ok';
  return toolText(done.text);
}

export async function handleExplainHistoryTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  if (!registerExplainHistoryTools().some((t) => t.name === name)) return null;
  return runHistoryCall(name, SCHEMA, args, signal, (log) => explain(args, ctx, signal, log));
}
