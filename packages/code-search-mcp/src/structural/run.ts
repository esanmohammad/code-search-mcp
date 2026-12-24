/**
 * Running ast-grep: its settings, the private directory and environment it
 * runs in, and `scan` over batches of files with its output read line by line,
 * so a runaway search is stopped instead of buffered.
 *
 * ast-grep prints whole source lines in every record, so one record is capped
 * (STREAM_LIMITS.lineBytes) and so is the output of one call (totalBytes).
 */

import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

export interface AstGrepOptions {
  bin: string;
  /** `-j` of one scan. */
  threads: number;
  /** ast-grep calls running at once, across the pool. */
  concurrency: number;
  /** Candidate files scanned at most. */
  maxFiles: number;
  timeoutMs: number;
  /** Matches counted at most. */
  maxMatches: number;
}

const warned = new Set<string>();

export function astGrepOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): AstGrepOptions {
  const int = (name: string, def: number): number => {
    const v = env[name];
    if (v === undefined || v === '') return def;
    const n = Number(v);
    if (Number.isSafeInteger(n) && n > 0) return n;
    if (!warned.has(name)) {
      warned.add(name);
      console.error(`[ast-grep] ${name}=${JSON.stringify(v)} is not a positive integer; using ${def}`);
    }
    return def;
  };
  return {
    bin: env.CODE_SEARCH_AST_GREP_BIN || 'ast-grep',
    threads: int('CODE_SEARCH_AST_GREP_THREADS', 4),
    concurrency: int('CODE_SEARCH_AST_GREP_CONCURRENCY', 2),
    maxFiles: int('CODE_SEARCH_AST_GREP_MAX_FILES', 5_000),
    timeoutMs: int('CODE_SEARCH_AST_GREP_TIMEOUT_MS', 20_000),
    maxMatches: int('CODE_SEARCH_AST_GREP_MAX_MATCHES', 10_000),
  };
}

export interface Sandbox {
  /** An empty directory: no project file of any repo can be picked up from it. */
  cwd: string;
  /** The server's own sgconfig.yml, always passed with `-c`. */
  config: string;
  env: Record<string, string>;
}

let sandbox: Sandbox | null = null;

export function astGrepSandbox(): Sandbox {
  // Made again if a temp cleaner removed it under a long-running server.
  if (sandbox && existsSync(sandbox.config) && existsSync(sandbox.cwd)) return sandbox;
  const dir = mkdtempSync(join(tmpdir(), 'csm-ast-grep-'));
  const cwd = join(dir, 'cwd');
  mkdirSync(cwd);
  const config = join(dir, 'sgconfig.yml');
  writeFileSync(config, 'ruleDirs: []\n');
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  sandbox = { cwd, config, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: cwd } };
  return sandbox;
}

/** `name` as an absolute path: itself when it holds a "/", else the first executable file of that name on PATH; null when there is none. */
export function findExecutable(name: string): string | null {
  const paths = name.includes('/')
    ? [resolve(name)]
    : (process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => resolve(dir, name));
  return paths.find((p) => {
    try {
      accessSync(p, constants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  }) ?? null;
}

/**
 * The command that runs `bin args` and ends it by itself at `deadline` (TERM,
 * then KILL killGraceMs later), even when the process that started it dies
 * first: coreutils' `timeout` in front, when it is on PATH (it is in the
 * image; without it, as on macOS, only the caller's own kill applies). A
 * process it ended exits with one of TIMEOUT_EXIT_CODES.
 */
export function boundedCommand(bin: string, args: readonly string[], deadline: number): string[] {
  const timeout = findExecutable('timeout');
  if (!timeout) return [bin, ...args];
  const seconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
  return [timeout, '-k', String(STREAM_LIMITS.killGraceMs / 1000), `${seconds}s`, bin, ...args];
}

/** `timeout` sent TERM at the deadline (124), or KILL after it (128 + 9). */
export const TIMEOUT_EXIT_CODES: ReadonlySet<number | null> = new Set([124, 137]);

export const BATCH_FILES = 1_000;

export function batchesOf(paths: readonly string[], size = BATCH_FILES): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < paths.length; i += size) out.push(paths.slice(i, i + size));
  return out;
}

/** Tests may lower these. */
export const STREAM_LIMITS = {
  /** One record; a longer one is discarded unparsed. */
  lineBytes: 1024 * 1024,
  /** All the output of one call. */
  totalBytes: 64 * 1024 * 1024,
  matchLines: 30,
  matchChars: 3_000,
  captureChars: 120,
  captures: 20,
  killGraceMs: 2_000,
};

export interface AstGrepCapture { name: string; value: string }

export interface AstGrepMatch {
  /** The path as it was passed. */
  file: string;
  /** 1-based, as are the columns. */
  startLine: number;
  startColumn: number;
  endLine: number;
  /** Cut to STREAM_LIMITS.matchLines and matchChars, with a note of what was cut. */
  text: string;
  /** `$A` or `$$$A`, in the order they appear in the match. */
  captures: AstGrepCapture[];
}

interface Node { text?: unknown; range?: { byteOffset?: { start?: number } } }
interface AstGrepRecord {
  file?: unknown;
  text?: unknown;
  range?: { start?: { line?: number; column?: number }; end?: { line?: number } };
  metaVariables?: { single?: Record<string, Node>; multi?: Record<string, Node[]>; transformed?: Record<string, unknown> };
}

/** The first `max` characters, never half of a surrogate pair. */
function head(s: string, max: number): string {
  if (s.length <= max) return s;
  const code = s.charCodeAt(max - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

function cutText(text: string): string {
  const lines = text.split('\n');
  const kept = lines.slice(0, STREAM_LIMITS.matchLines).join('\n');
  const short = head(kept, STREAM_LIMITS.matchChars);
  if (short === text) return text;
  const more = lines.length - short.split('\n').length;
  return more > 0 ? `${short}\n… (${more.toLocaleString('en-US')} more lines)` : `${short}…`;
}

function cutCapture(value: string): string {
  const flat = value.replace(/\r\n|\r|\n/g, '⏎');
  const short = head(flat, STREAM_LIMITS.captureChars);
  return short === flat ? flat : `${short}…`;
}

/** Captured metavariables: named ones only (`$_…` captures nothing). */
function capturesOf(meta: AstGrepRecord['metaVariables']): AstGrepCapture[] {
  const found: Array<AstGrepCapture & { at: number }> = [];
  const add = (sigil: string, name: string, value: string, at: number): void => {
    if (name && !name.startsWith('_') && value !== '') found.push({ name: `${sigil}${name}`, value: cutCapture(value), at });
  };
  const at = (n: Node | undefined): number => n?.range?.byteOffset?.start ?? Number.MAX_SAFE_INTEGER;
  for (const [name, n] of Object.entries(meta?.single ?? {})) add('$', name, String(n.text ?? ''), at(n));
  for (const [name, nodes] of Object.entries(meta?.multi ?? {})) {
    // The separators between list items are nodes too.
    const items = nodes.filter((n) => n.text !== ',');
    add('$$$', name, items.map((n) => String(n.text ?? '')).join(', '), at(items[0]));
  }
  for (const [name, value] of Object.entries(meta?.transformed ?? {})) add('$', name, String(value), Number.MAX_SAFE_INTEGER);
  // ast-grep's JSON object order varies between runs.
  found.sort((a, b) => a.at - b.at || (a.name < b.name ? -1 : 1));
  return found.slice(0, STREAM_LIMITS.captures).map(({ name, value }) => ({ name, value }));
}

/** One `--json=stream` line, keeping only what is shown (the `lines` field is dropped), or null when it is no match record. */
export function parseMatch(line: string): AstGrepMatch | null {
  let r: AstGrepRecord;
  try { r = JSON.parse(line) as AstGrepRecord; } catch { return null; }
  const start = r?.range?.start;
  const end = r?.range?.end;
  if (typeof r?.file !== 'string' || typeof r.text !== 'string' || typeof start?.line !== 'number' || typeof end?.line !== 'number') return null;
  return {
    file: r.file,
    startLine: start.line + 1,
    startColumn: (start.column ?? 0) + 1,
    endLine: end.line + 1,
    text: cutText(r.text),
    captures: capturesOf(r.metaVariables),
  };
}

export interface RunRequest {
  bin: string;
  /** `--inline-rules` value: one rule document per ast-grep language, separated by `---`. */
  rules: string;
  threads: number;
  /** Epoch milliseconds. */
  deadline: number;
  maxMatches: number;
  signal?: AbortSignal;
}

export type StopReason = 'match_cap' | 'output_cap' | 'timeout' | 'aborted';

export interface RunOutcome {
  matches: AstGrepMatch[];
  /** Why the run ended early; `matches` then holds what came before. */
  stopped: StopReason | null;
  /** Files known to have been scanned. */
  scanned: number;
  /** Records over STREAM_LIMITS.lineBytes, discarded. */
  tooLarge: number;
  /** Files ast-grep failed on, with the first error. */
  failed: number;
  failure: string | null;
  /** Output records that were no match record, discarded. */
  unreadableRecords: number;
}

const STDERR_CHARS = 64 * 1024;

/** `scan` over each batch in turn. Never throws for what ast-grep does: see the outcome. */
export async function runAstGrep(batches: readonly (readonly string[])[], req: RunRequest): Promise<RunOutcome> {
  const out: RunOutcome = { matches: [], stopped: null, scanned: 0, tooLarge: 0, failed: 0, failure: null, unreadableRecords: 0 };
  const budget = { bytes: 0 };
  for (const batch of batches) {
    if (req.signal?.aborted) out.stopped = 'aborted';
    else if (Date.now() >= req.deadline) out.stopped = 'timeout';
    if (out.stopped) break;
    await runBatch(batch, req, out, budget);
    if (out.stopped) break;
  }
  return out;
}

function runBatch(batch: readonly string[], req: RunRequest, out: RunOutcome, budget: { bytes: number }): Promise<void> {
  const box = astGrepSandbox();
  const args = ['-n', '10', ...boundedCommand(req.bin, ['scan', '-c', box.config, '--inline-rules', req.rules, '-j', String(req.threads), '--json=stream', '--', ...batch], req.deadline)];
  return new Promise<void>((resolve) => {
    const fail = (files: number, reason: string): void => {
      out.failed += files;
      out.failure ??= reason;
    };
    let child: ReturnType<typeof spawn>;
    try {
      // Its own process group, so the kill reaches everything it starts.
      child = spawn('nice', args, { env: box.env, cwd: box.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      fail(batch.length, (e as Error).message);
      resolve();
      return;
    }
    let settled = false;
    let stopped = false;
    let killTimer: NodeJS.Timeout | undefined;
    let stderr = '';
    let parts: Buffer[] = [];
    let length = 0;
    let skipping = false;
    const seen = new Set<string>();

    const kill = (sig: NodeJS.Signals): void => {
      try { process.kill(-child.pid!, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
    };
    const stop = (reason: StopReason): void => {
      if (stopped || settled) return;
      stopped = true;
      out.stopped = reason;
      parts = [];
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), STREAM_LIMITS.killGraceMs);
    };
    const take = (line: string): void => {
      if (line === '') return;
      const match = parseMatch(line);
      if (!match) out.unreadableRecords++;
      else if (out.matches.length >= req.maxMatches) stop('match_cap');
      else {
        out.matches.push(match);
        seen.add(match.file);
      }
    };
    const flush = (): void => {
      if (!skipping) take(Buffer.concat(parts).toString('utf8'));
      parts = [];
      length = 0;
      skipping = false;
    };

    const onAbort = (): void => stop('aborted');
    // Node fires a delay over 2^31-1 ms at once.
    const timer = setTimeout(() => stop('timeout'), Math.min(req.deadline - Date.now(), 2 ** 31 - 1));
    req.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout!.on('data', (chunk: Buffer) => {
      if (stopped) return;
      budget.bytes += chunk.length;
      if (budget.bytes > STREAM_LIMITS.totalBytes) {
        stop('output_cap');
        return;
      }
      for (let from = 0; !stopped && from < chunk.length;) {
        const nl = chunk.indexOf(10, from);
        const end = nl === -1 ? chunk.length : nl;
        if (!skipping) {
          length += end - from;
          if (length > STREAM_LIMITS.lineBytes) {
            skipping = true;
            out.tooLarge++;
            parts = [];
          } else parts.push(chunk.subarray(from, end));
        }
        if (nl !== -1) flush();
        from = end + 1;
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (d: string) => { if (stderr.length < STDERR_CHARS) stderr += d; });

    const done = (code: number | null, error?: string): void => {
      if (settled) return;
      if (!stopped && parts.length > 0) flush();
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      req.signal?.removeEventListener('abort', onAbort);
      if (!stopped && TIMEOUT_EXIT_CODES.has(code)) out.stopped = 'timeout';
      if (stopped || TIMEOUT_EXIT_CODES.has(code)) {
        // Only the files that answered are known to have been read.
        out.scanned += seen.size;
      } else if (code === 0 || code === 1) {
        // A file it could not read is reported, and the run goes on.
        const unread = stderr.split('\n').filter((l) => l.startsWith('ERROR: '));
        if (unread.length > 0) fail(unread.length, unread[0]);
        out.scanned += batch.length - unread.length;
      } else {
        // The files that answered were read: their matches stay.
        fail(batch.length - seen.size, error ?? (stderr.split('\n').find((l) => l.trim() !== '')?.trim() || `exit code ${code}`));
        out.scanned += seen.size;
      }
      resolve();
    };
    child.on('error', (e) => done(null, e.message));
    child.on('close', (code) => done(code));
  });
}
