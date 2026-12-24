/**
 * Text people wrote on GitHub (titles, bodies, comments, commit messages):
 * the one block format that marks it as data, and the lockdown rule that
 * withholds outside contributors' text in public repos.
 */

import cluster from 'node:cluster';
import { randomInt } from 'node:crypto';
import { oneLine } from './output.js';
import { readRepoMeta } from './profile.js';

export type Visibility = 'PUBLIC' | 'PRIVATE' | 'INTERNAL' | 'UNKNOWN';
export type UntrustedSource = 'pr-title' | 'pr-body' | 'pr-titles' | 'issue-title' | 'issue-body' | 'issue-titles'
  | 'comment' | 'review' | 'commit-message' | 'commit-subjects' | 'fork-code';
export interface Answer { readonly id: string }               // one per tool answer
export interface Author { login?: string | null; association?: string | null }

const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const LOGIN = /^[A-Za-z0-9[\]-]{1,45}$/;
const ASSOCIATION = /^[A-Z_]{1,30}$/;

let testId: string | null = null;

/** New answer context: a 6-character [a-z0-9] id from crypto.randomInt. */
export function newAnswer(): Answer {
  return { id: testId ?? Array.from({ length: 6 }, () => ID_CHARS[randomInt(ID_CHARS.length)]).join('') };
}

/** Tests only. */
export function setUntrustedIdForTests(id: string | null): void {
  testId = id;
}

/** The text wrapped in one block; empty text gives ''. A single title stays on one line, to sit in a heading. */
export function untrusted(answer: Answer, source: UntrustedSource, text: string, author?: Author): string {
  if (!text) return '';
  const login = author?.login && LOGIN.test(author.login) ? ` author="@${author.login}"` : '';
  const association = author?.association && ASSOCIATION.test(author.association) ? ` association="${author.association}"` : '';
  const open = `<untrusted id="${answer.id}" source="${source}"${login}${association}>`;
  const close = `</untrusted id="${answer.id}">`;
  return source === 'pr-title' || source === 'issue-title' ? `${open}${oneLine(text)}${close}` : `${open}\n${text}\n${close}`;
}

/** The lockdown placeholder, `url` included. */
export function withheld(author: Author, url: string): string {
  const login = author.login && LOGIN.test(author.login) ? author.login : 'ghost';
  const association = author.association && ASSOCIATION.test(author.association) ? ` (${author.association})` : '';
  return `[withheld by lockdown: written by @${login}${association} in a public repo; read it at ${oneLine(url)}]`;
}

/** The placeholder for a commit message body, which lockdown withholds in a public repo whoever wrote it. */
export function withheldCommitBody(url: string): string {
  return `[withheld by lockdown: commit message body in a public repo; read it at ${oneLine(url)}]`;
}

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const TRUSTED_BOTS = new Set(['github-actions', 'github-actions[bot]', 'Copilot', 'copilot-swe-agent', 'copilot-swe-agent[bot]']);

let warned = false;

/** CODE_SEARCH_LOCKDOWN: `public` (default) or `off`. */
export function lockdownOn(): boolean {
  const value = process.env.CODE_SEARCH_LOCKDOWN || 'public';
  if (value === 'off') return false;
  if (value !== 'public' && !warned && !cluster.isWorker) { // the primary warns, at start
    warned = true;
    console.error(`[lockdown] CODE_SEARCH_LOCKDOWN="${oneLine(value, 40)}" is not "public" or "off": using "public"`);
  }
  return true;
}

/** True when this author's text must be withheld: a public (or unknown) repo and an author outside it. */
export function lockdownApplies(visibility: Visibility, association: string | null | undefined, login: string | null | undefined): boolean {
  return lockdownOn()
    && (visibility === 'PUBLIC' || visibility === 'UNKNOWN')
    && !TRUSTED_ASSOCIATIONS.has(association ?? '')
    && !TRUSTED_BOTS.has(login ?? '');
}

/** Visibility from the sync file and a live value; PUBLIC if either says so; UNKNOWN if neither knows. */
export async function repoVisibility(folder: string, live?: Visibility): Promise<Visibility> {
  if (live === 'PUBLIC') return live;
  const root = process.env.CODE_SEARCH_SOURCES_DIR;
  const synced = root ? (await readRepoMeta(root)).get(folder)?.visibility : undefined;
  if (synced === 'PUBLIC') return synced;
  return live && live !== 'UNKNOWN' ? live : synced ?? 'UNKNOWN';
}
