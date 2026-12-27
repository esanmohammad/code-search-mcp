/**
 * get_diff (one commit, or base...head) and get_blame (who last changed each
 * line), from the clone's local history where the commit is on its default
 * branch, else (get_diff only) from GitHub. No git runs on a clone whose
 * history is not migrated. Commit messages are untrusted text, lockdown
 * applies to their bodies, secrets in known formats are redacted, author
 * emails are not printed, and every call is logged.
 */

import { posix } from 'node:path';
import type { ServerContext } from '../server.js';
import { repoIdentityAt, type RepoIdentity } from '../repo-identity.js';
import { readHead } from '../fresh/clone-versions.js';
import { metrics } from '../observability/metrics.js';
import { getComponentLogger } from '../observability/logger.js';
import { GITHUB_LIMITS, GitHubError, validRef, type DiffFile } from '../github/client.js';
import { githubClient } from '../github/shared.js';
import {
  HistoryReadTimeout, historyGates, parseBlame, parseNameStatus, parseNumstat, parseShow, resolveLocal, runGitRead,
  type BlameLine, type GitReadResult,
} from '../history/git-read.js';
import { historyDays, historyOn, historyState, windowStart } from '../history/store.js';
import { redact, redactionNote, type Redaction } from '../history/redact.js';
import { BusyError } from '../zoekt/errors.js';
import { errorText } from './commits.js';
import { fileToolsEnabled, n, noSources, repoProp, resolveRepo, sourcesRoot } from './files.js';
import {
  ANSWER_MAX_TOK4, capAnswer, commitLine, fence, formatArg, header, internalErrorText, oneLine, truncatedLine,
} from './output.js';
import { lockdownApplies, newAnswer, repoVisibility, untrusted, withheldCommitBody, type Answer } from './untrusted.js';
import { toolError, toolText, validateArgs, type InputSchema, type ToolResult } from './validate.js';

/** Mutable only so tests can reach them with small inputs. */
export const HISTORY_TOOL_LIMITS = {
  /** One git read, the wait for a slot included. */
  readTimeoutMs: 15_000,
  /** Output caps of the reads, in characters. */
  showCap: 256 * 1024,
  listCap: 2 * 1024 * 1024,
  patchCap: 4 * 1024 * 1024,
  blameCap: 2 * 1024 * 1024,
  /** A larger file is not blamed. */
  fileCap: 8 * 1024 * 1024,
  /** get_diff's default maxFiles. */
  maxFiles: 100,
  linesPerFile: 200,
  lineChars: 400,
  messageChars: 4_000,
  /** Lines one get_blame call covers. */
  blameLines: 500,
};

const MAX_PATHS = 20;

const refProp = (description: string) => ({ type: 'string', minLength: 1, description });
const lineProp = (description: string) => ({ type: 'integer', minimum: 1, description });

const TOOLS = [
  {
    name: 'get_diff',
    description: 'The diff of one commit (`commit`), or between two refs (`base`, optionally `head`) as GitHub\'s compare shows it (changes on head since its merge base with base). Shows author, dates, parents, the message, changed files with line counts, and the diff (capped). Reads the server\'s local copy of the default branch. Other branches, tags and commits not on the default branch come from GitHub (live; compare lists at most 300 files). Merges are diffed against their first parent. Secrets in known formats are redacted. Find commits with list_commits, get_blame or search_history.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoProp,
        commit: refProp('Commit: full or short SHA (at least 7 characters), branch or tag. Either this, or base'),
        base: refProp('Branch, tag or commit to compare from'),
        head: refProp('Branch, tag or commit to compare to (only with base; default: the indexed commit)'),
        paths: { type: 'array', minItems: 1, items: { type: 'string' }, description: `Only these files or directories, relative to the repo root (1 to ${MAX_PATHS})` },
        diff: { type: 'boolean', description: 'false: header, message and file table only (default true)' },
        maxFiles: { type: 'integer', minimum: 1, maximum: 300, description: 'Changed files listed (default 100)' },
        response_format: formatArg,
      },
      required: ['repo'],
    },
  },
  {
    name: 'get_blame',
    description: 'Who last changed each line of a file in the last 365 days (the server\'s local copy of the default branch): line runs with commit, date, author and subject. Lines not changed in that window are marked as older (get_line_history follows them further back). Starts at the commit read_file serves.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        repo: repoProp,
        path: { type: 'string', minLength: 1, description: 'File path relative to the repo root' },
        startLine: lineProp('First line, from 1 (default 1)'),
        endLine: lineProp('Last line, inclusive (default: startLine + 499, or the end of the file)'),
        ref: refProp('Commit of the default branch (7 to 40 hex characters) to start from (default: the indexed commit)'),
        ignoreWhitespace: { type: 'boolean', description: 'Look past commits that only changed whitespace (default false)' },
      },
      required: ['repo', 'path'],
    },
  },
];

export function registerHistoryTools() {
  return fileToolsEnabled() && historyOn() ? TOOLS : [];
}

const SCHEMAS = new Map(TOOLS.map((t) => [t.name, t.inputSchema as InputSchema]));

// ------------------------------------------------------------------ audit --

const audit = getComponentLogger('history');

export interface HistoryCall {
  tool: string;
  /** search_history's `in`. */
  mode?: string;
  repos: string[];
  query?: string;
  /** A diff search's literal or regex. */
  pattern?: string;
  results: number;
  outcome: 'ok' | 'error' | 'partial';
}

/** The one log line of a history-tool call. There is no caller identity to record. */
export function logHistoryCall(call: HistoryCall, ms: number): void {
  const repos = call.repos.slice(0, 20).join(',') + (call.repos.length > 20 ? `,+${call.repos.length - 20}` : '');
  audit.info(`tool=${call.tool} in=${call.mode ?? '-'} repos=${oneLine(repos, 2_000) || '-'} query=${oneLine(redact(call.query ?? '').text, 200) || '-'} pattern=${oneLine(redact(call.pattern ?? '').text, 200) || '-'} results=${call.results} ms=${ms} outcome=${call.outcome}`);
}

// ----------------------------------------------------------------- shared --

/** A refusal in words: the tool's name is put before it. */
export class Refused extends Error {}
/** A git read that failed: the answer carries a code, the log the reason. */
class GitFailed extends Error {}

export interface Call {
  /** The pinned clone: every read of one call comes from this version. */
  dir: string;
  folder: string;
  /** "org/repo", or the folder name when the clone has no GitHub origin. */
  where: string;
  origin: RepoIdentity | null;
  signal?: AbortSignal;
}

export async function openRepo(tool: string, ctx: ServerContext, repoArg: string, log: HistoryCall, signal?: AbortSignal): Promise<Call | ToolResult> {
  const root = sourcesRoot(ctx);
  if (!root) return noSources(tool);
  const repo = await resolveRepo(root, repoArg);
  if ('error' in repo) return toolError(`${tool}: ${repo.error}`);
  log.repos = [repo.name];
  const origin = await repoIdentityAt(repo.path, repo.name);
  return { dir: repo.path, folder: repo.name, where: origin ? `${origin.org}/${origin.repo}` : repo.name, origin, signal };
}

async function read(call: Call, args: string[], outCap: number): Promise<GitReadResult> {
  const timeoutMs = HISTORY_TOOL_LIMITS.readTimeoutMs;
  const r = await runGitRead(call.dir, args, { gate: historyGates.point, timeoutMs, outCap, signal: call.signal });
  call.signal?.throwIfAborted();
  if (r.timedOut) throw new HistoryReadTimeout(call.folder, timeoutMs);
  return r;
}

export async function readOk(call: Call, args: string[], outCap: number): Promise<GitReadResult> {
  const r = await read(call, args, outCap);
  if (r.code !== 0) throw new GitFailed(r.stderr);
  return r;
}

/** `input` as a normalized path inside the repo. */
export function repoPath(input: string): string {
  if (input.includes('\0')) throw new Refused('the path contains a NUL character.');
  if (posix.isAbsolute(input)) throw new Refused(`"${input}" is an absolute path: give the path relative to the repo root (without the leading /).`);
  const path = posix.normalize(input).replace(/\/+$/, '');
  if (path === '..' || path.startsWith('../')) throw new Refused(`"${input}" leaves the repo root.`);
  if (path === '.' || path === '') throw new Refused(`"${input}" is the repo root; give a path inside it.`);
  if (path.split('/').some((s) => s.toLowerCase() === '.git')) throw new Refused(`"${input}" is inside .git, which is never served.`);
  return path;
}

export const short = (sha: string): string => sha.slice(0, 12);
export const plural = (count: number, noun: string): string => `${n(count)} ${noun}${count === 1 ? '' : 's'}`;

/** A git or GitHub date as UTC, to the second. */
export function utc(date: string): string {
  const d = new Date(date);
  return Number.isNaN(d.getTime()) ? oneLine(date) : d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The author's name, never an email: a name that is one loses its domain. */
function authorName(name: string): string {
  const clean = oneLine(name, 200);
  return /^[^\s@]+@[^\s@]+$/.test(clean) ? clean.slice(0, clean.indexOf('@')) : clean;
}

/** The name, with the login a GitHub noreply address carries. */
export function author(name: string, email: string): string {
  const login = /^(?:\d+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/i.exec(email)?.[1];
  return `${authorName(name)}${login ? ` (@${login})` : ''}`;
}

/** `text` cut to `max` characters, never inside a surrogate pair. */
export function cutAt(text: string, max: number): string {
  const c = text.charCodeAt(max - 1);
  return text.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

/** The redactions of one answer. */
export class Redactions {
  private count = 0;
  private readonly kinds = new Set<string>();

  add(r: Redaction): string {
    this.count += r.count;
    for (const kind of r.kinds) this.kinds.add(kind);
    return r.text;
  }

  /** `text` within the answer cap, the redaction note kept after it. */
  finish(text: string, answer: Answer, how: string, maxTok4 = ANSWER_MAX_TOK4): { text: string; cut: boolean } {
    const note = redactionNote(this.count, this.kinds);
    const capped = capAnswer(text, maxTok4 - (note ? Math.ceil((note.length + 1) / 4) : 0), answer, how);
    return { text: note ? `${capped}\n${note}` : capped, cut: capped !== text };
  }
}

// --------------------------------------------------------------- get_diff --

interface FileChange {
  /** `A`, `M`, `D`, `T`, `R097`, `C075`. */
  status: string;
  path: string;
  oldPath?: string;
  /** null: a binary file. undefined: the count was past the output limit. */
  added?: number | null;
  deleted?: number | null;
  /** The file's part of the patch, its `diff --git` line first. */
  patch?: string[];
  /** The patch was past the output limit. */
  cutOff?: boolean;
}

export interface Cut { what: string; limit: string; how: string }

interface Files { files: FileChange[]; cuts: Cut[] }

interface DiffOptions {
  paths: string[];
  maxFiles: number;
  /** Patches are read and shown: detailed, and diff not false. */
  patches: boolean;
  concise: boolean;
}

const outputCut = (what: string, cap: number): Cut => ({ what, limit: `output limit ${cap / (1024 * 1024)} MiB`, how: 'pass paths' });

/** A patch as one list of lines per file. A change of type is two sections under one header: they stay together. */
function patchSections(out: string): string[][] {
  const sections: string[][] = [];
  for (const line of out.replace(/\n$/, '').split('\n')) {
    const last = sections[sections.length - 1];
    if (line.startsWith('diff --git ') && line !== last?.[0]) sections.push([line]);
    else last?.push(line);
  }
  return sections;
}

/** The changed files of `git <command> <revs>`, which shows `oldRev` to `newRev`. */
async function localFiles(call: Call, command: string[], revs: string[], oldRev: string | undefined, newRev: string, opts: DiffOptions): Promise<Files> {
  const pathArgs = ['--', ...opts.paths.map((p) => `:(literal)${p}`)];
  // A file over 4 MB diffs as binary (bytes shown), not in memory (git's default threshold is 512 MB).
  const git = (kind: string[], cap: number) => readOk(call, ['-c', 'core.bigFileThreshold=4m', ...command, ...kind, '-M', '-l400', ...revs, ...pathArgs], cap);
  const cuts: Cut[] = [];
  const numstat = await git(['--numstat', '-z'], HISTORY_TOOL_LIMITS.listCap);
  const names = await git(['--name-status', '-z'], HISTORY_TOOL_LIMITS.listCap);
  if (numstat.truncated) cuts.push(outputCut('the line counts of some files', HISTORY_TOOL_LIMITS.listCap));
  if (names.truncated) cuts.push(outputCut('some changed files', HISTORY_TOOL_LIMITS.listCap));
  const counts = new Map(parseNumstat(numstat.stdout).map((e) => [e.path, e]));
  const files: FileChange[] = parseNameStatus(names.stdout).map((e) => ({ ...e, added: counts.get(e.path)?.added, deleted: counts.get(e.path)?.deleted }));
  if (!opts.patches) return { files, cuts };

  const patch = await git(['--patch', '--no-ext-diff', '--no-textconv'], HISTORY_TOOL_LIMITS.patchCap);
  const sections = patchSections(patch.stdout);
  // The last section of a cut patch may be a part of one.
  if (patch.truncated) sections.pop();
  const size = async (rev: string, path: string): Promise<number> => {
    const r = await read(call, ['cat-file', '-s', `${rev}:${path}`], 64);
    return r.code === 0 ? Number(r.stdout.trim()) : 0;
  };
  for (const [i, f] of files.slice(0, opts.maxFiles).entries()) {
    if (!sections[i]) { f.cutOff = patch.truncated; continue; }
    f.patch = sections[i];
    if (f.added !== null) continue;
    const before = f.status === 'A' || oldRev === undefined ? 0 : await size(oldRev, f.oldPath ?? f.path);
    const after = f.status === 'D' ? 0 : await size(newRev, f.path);
    f.patch = [sections[i][0], `binary file: ${n(before)} → ${n(after)} bytes`];
  }
  return { files, cuts };
}

const GITHUB_STATUS: Record<string, string> = { added: 'A', removed: 'D', modified: 'M', renamed: 'R', copied: 'C', changed: 'T' };

/** The files GitHub listed, under `paths`, as the local reads give them. */
function githubFiles(listed: DiffFile[], paths: string[]): FileChange[] {
  const under = (file: string | undefined): boolean => file !== undefined && paths.some((p) => file === p || file.startsWith(`${p}/`));
  return listed
    .filter((f) => paths.length === 0 || under(f.filename) || under(f.previousFilename))
    .map((f) => {
      const old = f.previousFilename;
      const renamedOnly = f.status === 'renamed' && f.additions === 0 && f.deletions === 0;
      const body = f.patch !== undefined ? f.patch.split('\n')
        : [renamedOnly ? 'renamed without changes' : 'diff not provided by GitHub (file too large)'];
      return {
        status: GITHUB_STATUS[f.status] ?? '?',
        path: f.filename,
        ...(old !== undefined ? { oldPath: old } : {}),
        added: f.additions,
        deleted: f.deletions,
        patch: [`diff --git a/${oneLine(old ?? f.filename)} b/${oneLine(f.filename)}`, ...body],
      };
    });
}

const count = (v: number | null | undefined): string => (v === undefined ? '?' : v === null ? '-' : String(v));
const cell = (path: string): string => oneLine(path, 300).replace(/\|/g, '\\|');
const NOT_SHOWN_SIZE = ' (diff not shown: answer size limit)';
const NOT_SHOWN_OUTPUT = ' (diff not shown: output limit)';

function table(files: FileChange[], marks: ReadonlyMap<number, string>): string[] {
  return ['| status | file | + | - |', '|---|---|---|---|', ...files.map((f, i) =>
    `| ${f.status} | ${f.oldPath !== undefined ? `${cell(f.oldPath)} → ` : ''}${cell(f.path)}${marks.get(i) ?? ''} | ${count(f.added)} | ${count(f.deleted)} |`)];
}

/** One file's patch as a fenced block: redacted first, then cut. */
function diffBlock(patch: string[]): { block: string; redaction: Redaction; dropped: number } {
  const redaction = redact(patch.join('\n'));
  const lines = redaction.text.split('\n');
  const max = HISTORY_TOOL_LIMITS.lineChars;
  const shown = lines.slice(0, HISTORY_TOOL_LIMITS.linesPerFile).map((l) => (l.length > max ? `${cutAt(l, max)}…` : l));
  const dropped = lines.length - shown.length;
  if (dropped > 0) shown.push(`... ${n(dropped)} more lines of this file`);
  return { block: fence(shown.join('\n'), 'diff'), redaction, dropped };
}

export function cutLineText(cuts: Cut[]): string {
  if (cuts.length === 0) return truncatedLine();
  return truncatedLine({ what: cuts.map((c) => c.what).join(' and '), limit: cuts.map((c) => c.limit).join(', '), how: cuts[0].how });
}

interface DiffAnswer {
  title: string;
  /** What follows "Found N changed files (+a -d) ". */
  scope: string;
  commit?: string;
  missing?: string[];
  /** The body above the file table. */
  intro: string[];
  /** The body below the diffs. */
  notes: string[];
}

function renderDiff(a: DiffAnswer, found: Files, opts: DiffOptions, redactions: Redactions, answer: Answer, log: HistoryCall): ToolResult {
  const all = found.files;
  const shown = all.slice(0, opts.maxFiles);
  const cuts = [...found.cuts];
  if (all.length > shown.length) {
    cuts.unshift({ what: plural(all.length - shown.length, 'more file'), limit: `maxFiles ${opts.maxFiles}`, how: opts.maxFiles < 300 ? 'raise it, up to 300, or pass paths' : 'pass paths' });
  }

  const marks = new Map<number, string>();
  const blocks: string[] = [];
  if (opts.patches) {
    // Every file starts out marked as not shown; a diff that is shown gives its mark's room back.
    const fixed = [...a.intro, ...table(shown, marks), ...a.notes].join('\n').length + 1_000;
    let room = ANSWER_MAX_TOK4 * 4 - fixed - shown.length * NOT_SHOWN_SIZE.length;
    let hidden = 0;
    let lines = 0;
    let cutFiles = 0;
    let cutOff = 0;
    shown.forEach((f, i) => {
      if (!f.patch) {
        if (f.cutOff) { marks.set(i, NOT_SHOWN_OUTPUT); cutOff++; }
        return;
      }
      const d = diffBlock(f.patch);
      if (d.block.length + 1 > room + NOT_SHOWN_SIZE.length) {
        marks.set(i, NOT_SHOWN_SIZE);
        hidden++;
        return;
      }
      room += NOT_SHOWN_SIZE.length - d.block.length - 1;
      redactions.add(d.redaction);
      blocks.push(d.block);
      if (d.dropped > 0) { lines += d.dropped; cutFiles++; }
    });
    if (hidden > 0) cuts.push({ what: `the diffs of ${plural(hidden, 'file')}`, limit: `answer cap ${n(ANSWER_MAX_TOK4)} tokens`, how: 'pass paths' });
    if (lines > 0) cuts.push({ what: `${plural(lines, 'diff line')} of ${plural(cutFiles, 'file')}`, limit: `${HISTORY_TOOL_LIMITS.linesPerFile} lines per file`, how: 'read_file shows the files' });
    if (cutOff > 0) cuts.push(outputCut(`the diffs of ${plural(cutOff, 'file')} past the output limit`, HISTORY_TOOL_LIMITS.patchCap));
  }

  const total = (key: 'added' | 'deleted'): number => all.reduce((sum, f) => sum + (f[key] ?? 0), 0);
  const head = header({
    title: a.title,
    summary: `Found ${plural(all.length, 'changed file')} (+${n(total('added'))} -${n(total('deleted'))}) ${a.scope}`,
    truncated: cutLineText(cuts),
    missing: a.missing,
    commit: a.commit,
  });
  const body = [...a.intro, ...table(shown, marks), ...(blocks.length > 0 ? ['', ...blocks] : []), ...a.notes];
  const done = redactions.finish([head, '', ...body].join('\n'), answer, 'pass paths');
  log.results = all.length;
  log.outcome = cuts.length > 0 || done.cut ? 'partial' : 'ok';
  return toolText(done.text);
}

/** A commit or ref as a SHA, and whether the local clone can read it (else GitHub serves it). */
async function resolveInput(call: Call, ready: boolean, input: string): Promise<{ sha: string; local: boolean }> {
  const ambiguous = () => new Refused(`"${input}" is ambiguous in ${call.where}. Give more characters.`);
  if (ready) {
    const found = await resolveLocal(call.dir, input);
    if (found && 'ambiguous' in found) throw ambiguous();
    if (found && 'sha' in found) return { sha: found.sha, local: true };
  }
  const { org, repo } = call.origin!;
  let sha: string;
  try {
    sha = await githubClient().resolveRef(org, repo, input, call.signal);
  } catch (err) {
    if (err instanceof GitHubError && err.code === 'unknown_ref') {
      throw new Refused(`unknown commit or ref "${input}" in ${call.where}. list_commits shows recent commits.`);
    }
    throw err;
  }
  const found = ready ? await resolveLocal(call.dir, sha) : null;
  return { sha, local: found !== null && 'sha' in found };
}

/** Why an answer came from GitHub: the clone has no commit to read, or its history is not migrated. */
const pendingLine = ({ where, origin }: Call): string => (origin!.commit
  ? `local history of ${where} not migrated yet (answered from GitHub)`
  : `the clone of ${where} has no commits yet (answered from GitHub)`);
const FROM_GITHUB = 'Source: GitHub (not on the default branch, or a tag or branch name)';

/** Committer emails in "…-by:" trailers: author emails are not printed. */
export const withoutTrailerEmails = (message: string): string => message.split('\n').map((line) => {
  if (!/^[A-Za-z-]+-by:/i.test(line) || !line.trimEnd().endsWith('>')) return line;
  const open = line.lastIndexOf('<');
  return open > 0 && line.indexOf('@', open) > 0 ? line.slice(0, open).trimEnd() : line;
}).join('\n');

interface CommitHead { sha: string; parents: string[]; authorName: string; authorEmail: string; authorDate: string; commitDate: string; message: string }

async function commitDiff(call: Call, ready: boolean, input: string, opts: DiffOptions, log: HistoryCall): Promise<ToolResult> {
  const target = await resolveInput(call, ready, input);
  let commit: CommitHead;
  let found: Files;
  if (target.local) {
    const show = await readOk(call, ['show', '-s', '-z', '--format=%H%x00%P%x00%aN%x00%aE%x00%aI%x00%cI%x00%B', target.sha], HISTORY_TOOL_LIMITS.showCap);
    const parsed = parseShow(show.stdout);
    if (!parsed) throw new GitFailed('git show gave no commit');
    commit = parsed;
    // A merge is shown against its first parent.
    const command = ['show', '--format=', ...(commit.parents.length > 1 ? ['--first-parent'] : [])];
    found = await localFiles(call, command, [target.sha], commit.parents[0], target.sha, opts);
  } else {
    const got = await githubClient().getCommit(call.origin!.org, call.origin!.repo, target.sha, call.signal);
    commit = { ...got, commitDate: got.date };
    found = { files: githubFiles(got.files, opts.paths), cuts: got.moreFiles ? [{ what: 'changed files past the first 300', limit: 'GitHub limit 300', how: 'open the commit on GitHub' }] : [] };
  }

  const sha = commit.sha.toLowerCase();
  const answer = newAnswer();
  const redactions = new Redactions();
  const message = redactions.add(redact(withoutTrailerEmails(commit.message.replace(/\r\n?/g, '\n')))).split('\n');
  const subject = message[0];
  const body = message.slice(1).join('\n').trim();
  const hidden = body !== '' && lockdownApplies(await repoVisibility(call.folder), null, null);
  let text = opts.concise || hidden || body === '' ? subject : `${subject}\n\n${body}`;
  const max = HISTORY_TOOL_LIMITS.messageChars;
  if (text.length > max) {
    const kept = cutAt(text, max);
    found.cuts.push({ what: `${n(text.length - kept.length)} characters of the message`, limit: `${n(max)} characters`, how: 'read it on GitHub' });
    text = `${kept}\n…(${n(text.length - kept.length)} more characters)`;
  }

  const parents = commit.parents.length === 0 ? 'no parent'
    : commit.parents.length === 1 ? `parent ${short(commit.parents[0])}`
    : `merge of ${commit.parents.length} parents; diff against the first parent (${short(commit.parents[0])})`;
  const intro = [`Author: ${author(commit.authorName, commit.authorEmail)} · authored ${utc(commit.authorDate)} · ${parents}`];
  if (!opts.concise) {
    intro.push(`Pull requests: get_commit_pull_requests with repo=${call.where}, commits=["${short(sha)}"]`);
    if (!target.local && ready) intro.push(FROM_GITHUB);
  }
  const block = untrusted(answer, 'commit-message', text.split('\n').map((l) => oneLine(l)).join('\n'));
  if (block) intro.push(block);
  if (hidden && !opts.concise) intro.push(withheldCommitBody(`https://github.com/${call.where}/commit/${sha}`));

  return renderDiff({
    title: `# ${call.where} · commit ${short(sha)}`,
    scope: `in commit ${short(sha)}`,
    commit: commitLine(sha, utc(commit.commitDate), target.local ? 'history' : 'GitHub'),
    missing: ready ? [] : [pendingLine(call)],
    intro,
    notes: [],
  }, found, opts, redactions, answer, log);
}

async function rangeDiff(call: Call, ready: boolean, baseInput: string, headInput: string | undefined, opts: DiffOptions, log: HistoryCall): Promise<ToolResult> {
  const base = await resolveInput(call, ready, baseInput);
  if (headInput === undefined && !call.origin!.commit) throw new Refused(`${call.where} is an empty repository (no commits).`);
  const head = await resolveInput(call, ready, headInput ?? call.origin!.commit);
  let mergeBase = '';
  if (base.local && head.local) {
    const r = await read(call, ['merge-base', base.sha, head.sha], 128);
    // Exit 1: unrelated histories.
    if (r.code !== 0 && r.code !== 1) throw new GitFailed(r.stderr);
    mergeBase = r.stdout.trim();
  }

  const local = mergeBase !== '';
  let found: Files;
  let commits: number;
  let headDate: string | undefined;
  const notes: string[] = [];
  if (local) {
    found = await localFiles(call, ['diff'], [mergeBase, head.sha], mergeBase, head.sha, opts);
    commits = Number((await readOk(call, ['rev-list', '--count', `${mergeBase}..${head.sha}`], 64)).stdout.trim());
    headDate = (await readOk(call, ['show', '-s', '--format=%cI', head.sha], 128)).stdout.trim();
  } else {
    const got = await githubClient().compare(call.origin!.org, call.origin!.repo, base.sha, head.sha, call.signal);
    found = { files: githubFiles(got.files, opts.paths), cuts: [] };
    if (got.moreFiles) {
      found.cuts.push({ what: 'changed files past the first 300', limit: 'GitHub limit 300', how: 'compare a narrower range' });
      notes.push('GitHub\'s compare lists at most 300 changed files; the rest are not shown.');
    }
    mergeBase = got.mergeBase;
    commits = got.aheadBy;
    headDate = got.headDate;
  }

  const named = (input: string, sha: string): string => (sha.startsWith(input.toLowerCase()) ? short(sha) : `${short(sha)} ("${oneLine(input, 100)}")`);
  const intro = [`Range: base ${named(baseInput, base.sha)} · head ${named(headInput ?? head.sha, head.sha)} · merge base ${short(mergeBase)} · ${plural(commits, 'commit')}`];
  if (!local && ready && !opts.concise) intro.push(FROM_GITHUB);
  return renderDiff({
    title: `# ${call.where} · ${short(base.sha)}...${short(head.sha)}`,
    scope: `between ${short(base.sha)} and ${short(head.sha)}`,
    commit: headDate ? commitLine(head.sha, utc(headDate), local ? 'history' : 'GitHub') : undefined,
    missing: ready ? [] : [pendingLine(call)],
    intro,
    notes,
  }, found, opts, new Redactions(), newAnswer(), log);
}

async function getDiff(args: Record<string, unknown>, ctx: ServerContext, signal: AbortSignal | undefined, log: HistoryCall): Promise<ToolResult> {
  const tool = 'get_diff';
  const [commit, base, head] = ['commit', 'base', 'head'].map((k) => (typeof args[k] === 'string' ? args[k] as string : undefined));
  log.query = commit ?? (base !== undefined ? `${base}...${head ?? 'HEAD'}` : '');
  if (commit !== undefined && (base !== undefined || head !== undefined)) throw new Refused('pass commit, or base (and optionally head), not both.');
  if (head !== undefined && base === undefined) throw new Refused('head needs base.');
  if (commit === undefined && base === undefined) throw new Refused('pass commit, or base.');
  for (const ref of [commit, base, head]) {
    if (ref !== undefined && !validRef(ref)) throw new Refused(`"${oneLine(ref, 100)}" is not a valid branch, tag or commit name.`);
  }
  const input = (args.paths as string[] | undefined) ?? [];
  if (input.length > MAX_PATHS) throw new Refused(`"paths" has ${input.length} entries; at most ${MAX_PATHS}.`);
  const concise = args.response_format === 'concise';
  const opts: DiffOptions = {
    paths: input.map(repoPath),
    maxFiles: (args.maxFiles as number | undefined) ?? HISTORY_TOOL_LIMITS.maxFiles,
    patches: !concise && args.diff !== false,
    concise,
  };

  const call = await openRepo(tool, ctx, args.repo as string, log, signal);
  if ('content' in call) return call;
  if (!call.origin) throw new Refused(`${call.folder} has no GitHub origin; its history cannot be read.`);
  const ready = await historyState(call.dir) === 'ready';
  return commit !== undefined
    ? commitDiff(call, ready, commit, opts, log)
    : rangeDiff(call, ready, base!, head, opts, log);
}

// -------------------------------------------------------------- get_blame --

export interface Run { first: number; last: number; line: BlameLine; older: boolean }

/** Consecutive lines of one commit; all lines from before the window run together. */
function runsOf(lines: BlameLine[], sinceMs: number): Run[] {
  const runs: Run[] = [];
  for (const line of lines) {
    // By date, not by the boundary mark alone: blame also marks the repo's first commit.
    const older = line.committerTime * 1000 < sinceMs;
    const prev = runs[runs.length - 1];
    if (prev && prev.older === older && (older || prev.line.sha === line.sha)) prev.last = line.line;
    else runs.push({ first: line.line, last: line.line, line, older });
  }
  return runs;
}

/** The line count of `path` at `sha`; refused for a file that is not there, is binary, empty or too large. */
export async function blameableLines(call: Call, sha: string, path: string): Promise<number> {
  const blob = await read(call, ['cat-file', 'blob', `${sha}:${path}`], HISTORY_TOOL_LIMITS.fileCap);
  if (blob.code !== 0) throw new Refused(`${path} not found at ${short(sha)}.`);
  if (blob.truncated) throw new Refused(`${path} is over ${n(HISTORY_TOOL_LIMITS.fileCap)} characters; it is not blamed.`);
  if (blob.stdout.includes('\0')) throw new Refused(`${path} is a binary file.`);
  const total = blob.stdout === '' ? 0 : blob.stdout.split('\n').length - (blob.stdout.endsWith('\n') ? 1 : 0);
  if (total === 0) throw new Refused(`${path} is an empty file.`);
  return total;
}

export function checkRange(path: string, start: number, end: number, total: number): void {
  const max = HISTORY_TOOL_LIMITS.blameLines;
  if (end < start) throw new Refused(`endLine ${end} is before startLine ${start}.`);
  if (end > total) throw new Refused(`lines ${start}-${end} end past the end of ${path}, which has ${plural(total, 'line')}.`);
  if (end - start + 1 > max) throw new Refused(`lines ${start}-${end} are ${n(end - start + 1)} lines; at most ${n(max)} per call.`);
}

/** Lines `start` to `end` of `path` at `sha`, blamed within the history window. */
export async function blameRuns(call: Call, sha: string, path: string, start: number, end: number, ignoreWhitespace = false): Promise<{ runs: Run[]; since: Date; days: number }> {
  const days = historyDays()!;
  const since = windowStart(new Date(), days);
  // blame takes a file name after "--", not a pathspec: no :(literal) here.
  const blame = await readOk(call, [
    'blame', '--porcelain', ...(ignoreWhitespace ? ['-w'] : []),
    `--since=${utc(since.toISOString())}`, '-L', `${start},${end}`, sha, '--', path,
  ], HISTORY_TOOL_LIMITS.blameCap);
  if (blame.truncated) throw new Refused(`lines ${start}-${end} of ${path} are too large to blame; ask for fewer lines.`);
  return { runs: runsOf(parseBlame(blame.stdout), since.getTime()), since, days };
}

async function getBlame(args: Record<string, unknown>, ctx: ServerContext, signal: AbortSignal | undefined, log: HistoryCall): Promise<ToolResult> {
  const tool = 'get_blame';
  const path = repoPath(args.path as string);
  log.query = path;
  const call = await openRepo(tool, ctx, args.repo as string, log, signal);
  if ('content' in call) return call;
  const state = await historyState(call.dir);
  if (state === 'empty') throw new Refused(`${call.where} is an empty repository (no commits).`);
  if (state !== 'ready') throw new Refused(`local history of ${call.where} is not migrated yet. Use get_line_history.`);

  const ref = typeof args.ref === 'string' ? args.ref : undefined;
  let sha: string;
  if (ref === undefined) {
    sha = (await readHead(call.dir))?.commit ?? '';
    if (!sha) throw new Refused(`${call.where} is an empty repository (no commits).`);
  } else {
    const found = await resolveLocal(call.dir, ref);
    const shown = oneLine(ref, 100);
    if (found && 'ambiguous' in found) throw new Refused(`"${shown}" is ambiguous in ${call.where}. Give more characters.`);
    if (!found || !('sha' in found)) throw new Refused(`ref "${shown}" is not on the local default branch of ${call.where}. Use get_line_history with ref=${shown}.`);
    sha = found.sha;
  }

  const total = await blameableLines(call, sha, path);

  const max = HISTORY_TOOL_LIMITS.blameLines;
  const askedEnd = args.endLine as number | undefined;
  const start = (args.startLine as number | undefined) ?? 1;
  const end = askedEnd ?? Math.max(start, Math.min(total, start + max - 1));
  checkRange(path, start, end, total);
  log.query = `${path}:${start}-${end}`;

  const { runs, since, days } = await blameRuns(call, sha, path, start, end, args.ignoreWhitespace === true);
  const date = (await readOk(call, ['show', '-s', '--format=%cI', sha], 128)).stdout.trim();

  const answer = newAnswer();
  const redactions = new Redactions();
  const sinceDay = since.toISOString().slice(0, 10);
  const labels = runs.map((r) => (r.first === r.last ? `line  ${r.first}` : `lines ${r.first}-${r.last}`));
  const width = Math.max(...labels.map((l) => l.length));
  const rows = runs.map((r, i) => {
    const label = labels[i].padEnd(width);
    if (r.older) return `${label}  older than the window (unchanged since before ${sinceDay})`;
    const subject = oneLine(redactions.add(redact(r.line.summary)), 200);
    return `${label}  ${short(r.line.sha)}  ${utc(new Date(r.line.committerTime * 1000).toISOString()).slice(0, 10)}  ${authorName(r.line.authorName)}  ${subject}`;
  });
  const commits = new Set(runs.filter((r) => !r.older).map((r) => r.line.sha)).size;
  const rest = askedEnd === undefined && end < total;
  const head = header({
    title: `# ${call.where}/${path} · blame of lines ${start}-${end}`,
    summary: `Found ${plural(runs.length, 'line run')} from ${plural(commits, 'commit')} in lines ${start}-${end} (${plural(end - start + 1, 'line')})`,
    truncated: truncatedLine(rest ? { what: `lines ${end + 1}-${total}`, limit: `${max} lines per call`, how: `pass startLine=${end + 1}` } : undefined),
    commit: commitLine(sha, utc(date), 'history'),
  });
  const text = [
    head,
    '',
    `Window: since ${sinceDay} (${days} days)`,
    untrusted(answer, 'commit-subjects', rows.join('\n')),
    `Next: explain_history with repo=${call.where}, path=${oneLine(path)}, startLine=${start}, endLine=${end}`,
  ].join('\n');
  const done = redactions.finish(text, answer, 'ask for fewer lines');
  log.results = runs.length;
  log.outcome = rest || done.cut ? 'partial' : 'ok';
  return toolText(done.text);
}

// ---------------------------------------------------------------- dispatch --

/** The error text of a failed call; unexpected failures give a code, and the log the reason. */
function failureText(tool: string, err: unknown, signal: AbortSignal | undefined): string {
  if (err instanceof Refused) return `${tool}: ${err.message}`;
  if (signal?.aborted) return `${tool}: cancelled by the client.`;
  if (err instanceof BusyError) return `${tool}: the server is busy with history queries. Retry in a few seconds.`;
  if (err instanceof HistoryReadTimeout) {
    return `${tool}: reading the local history timed out after ${Math.round(err.timeoutMs / 1000)} s. Retry, or ask for less${tool === 'get_diff' ? ' (paths)' : ' (fewer lines)'}.`;
  }
  if (err instanceof GitHubError) {
    return err.code === 'timeout' ? `${tool}: GitHub did not answer within ${GITHUB_LIMITS.timeoutMs / 1000} s; retry.` : errorText(err, tool);
  }
  audit.warn(`${tool} failed: ${oneLine(redact(err instanceof Error ? err.message : String(err)).text, 500)}`);
  return internalErrorText(tool, err instanceof GitFailed ? 'E_GIT' : 'E_INTERNAL');
}

/** One history-tool call: the arguments checked, the failures worded, the metrics and the log line. */
export async function runHistoryCall(
  name: string,
  schema: InputSchema,
  args: Record<string, unknown>,
  signal: AbortSignal | undefined,
  run: (log: HistoryCall) => Promise<ToolResult>,
): Promise<ToolResult> {
  const started = Date.now();
  const log: HistoryCall = { tool: name, repos: typeof args.repo === 'string' ? [args.repo] : [], results: 0, outcome: 'error' };
  const invalid = validateArgs(schema, args);
  let result: ToolResult;
  if (invalid) {
    result = toolError(`${name}: ${invalid}`);
  } else {
    try {
      result = await run(log);
    } catch (err) {
      result = toolError(failureText(name, err, signal));
    }
  }
  if (result.isError) metrics.errors.inc({ kind: name });
  metrics.queriesTotal.inc({ mode: name, outcome: result.isError ? 'error' : 'ok' });
  metrics.queryDuration.observe((Date.now() - started) / 1000, { mode: name });
  logHistoryCall(log, Date.now() - started);
  return result;
}

export async function handleHistoryTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  signal?: AbortSignal,
): Promise<ToolResult | null> {
  if (!registerHistoryTools().some((t) => t.name === name)) return null;
  return runHistoryCall(name, SCHEMAS.get(name)!, args, signal, (log) => (name === 'get_diff' ? getDiff : getBlame)(args, ctx, signal, log));
}
