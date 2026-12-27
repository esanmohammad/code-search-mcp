/**
 * The history store (CODE_SEARCH_HISTORY_DAYS with CODE_SEARCH_FRESH_CLONES=1):
 * each versioned clone keeps its default branch's full history (single branch,
 * no tags, full blobs, never shallow once migrated); the tools apply the window
 * at read time. A migrated clone carries `.git/code-search-history.json`, whose
 * `head` must equal the clone's HEAD and which no shallow clone may carry, so a
 * clone that a depth-1 fetch truncated (an older server, or a run with the flag
 * off) reads as `pending` and is migrated again. No git runs here.
 *
 * Also: the disk guard (migration and gc pause while the data disk is short;
 * incremental fetches always run) and the operator state file
 * `<data dir>/history/migrate-state.json` that the clone-update CLI writes and
 * index_status reads.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { emptyClone, readHead } from '../fresh/clone-versions.js';

/** Mutable only so tests can reach them with small inputs (like FRESH_LIMITS). */
export const HISTORY_LIMITS = {
  /** Migrations per sync cycle, across every org run of the cycle. */
  migrationsPerCycle: 150,
  /** Migrations at once inside one clone-update run. */
  migrationConcurrency: 4,
  /** No migration starts later than this after its clone-update run began. */
  migrationStartCutoffMs: 600_000,
  /** Kill a migration's clone after this long. */
  migrationCloneTimeoutMs: 780_000,
  /** A migration is discarded after this long (lockStaleMs 900 s − 45 s). */
  migrationDeadlineMs: 855_000,
  /** Failures in a row before a folder is skipped for `failureBackoffMs`. */
  failuresBeforeBackoff: 3,
  failureBackoffMs: 86_400_000,
  /** Maintenance gc runs per sync cycle (one at a time). */
  gcPerCycle: 50,
  /** gc is due when the marker's gcAt is older than this... */
  gcEveryMs: 30 * 86_400_000,
  /** ...or `count-objects -v` shows more loose objects... */
  gcLooseObjects: 5000,
  /** ...or more packs than this. */
  gcPacks: 20,
  /** Free bytes the data disk keeps at least (D2). */
  diskFloorBytes: 120e9,
  /** Margin over the side index's fold-in need. */
  foldMarginBytes: 20e9,
  /** Expected size of a migration whose GitHub disk size is unknown. */
  defaultReserveBytes: 1e9,
  /** How long a fold-in need estimate is reused. */
  foldNeedCacheMs: 600_000,
};

export const MARKER_FILE = 'code-search-history.json';
/** Left in `.git` by a depth-1 fetch over a full clone with history off: the next sync's maintenance reclaims the space once. */
export const RECLAIM_FILE = 'code-search-history-reclaim';

export type HistoryState = 'off' | 'ready' | 'empty' | 'pending';

export interface HistoryMarker {
  v: 2;
  days: number;
  head: string;
  migratedAt: string;
  gcAt: string;
}

type Warn = (line: string) => void;
const stderrWarn: Warn = (line) => { process.stderr.write(`${line}\n`); };
const warned = new Set<string>();
function warnOnce(key: string, line: string, warn: Warn): void {
  if (warned.has(key)) return;
  warned.add(key);
  warn(line);
}
/** Tests only: forget which one-time warnings were given. */
export function resetHistoryWarnings(): void { warned.clear(); }

/** The window in days, or null when history is off (unset, or invalid: one warning). */
export function historyDays(env: NodeJS.ProcessEnv = process.env, warn: Warn = stderrWarn): number | null {
  const raw = env.CODE_SEARCH_HISTORY_DAYS;
  if (raw === undefined || raw === '') return null;
  if (!/^[1-9]\d*$/.test(raw.trim()) || !Number.isSafeInteger(Number(raw.trim()))) {
    warnOnce(`days:${raw}`, `WARN history: CODE_SEARCH_HISTORY_DAYS=${JSON.stringify(raw)} is not a positive integer; history stays off`, warn);
    return null;
  }
  return Number(raw.trim());
}

/** History is on: a positive CODE_SEARCH_HISTORY_DAYS and CODE_SEARCH_FRESH_CLONES=1 (else one warning, and off). */
export function historyOn(env: NodeJS.ProcessEnv = process.env, warn: Warn = stderrWarn): boolean {
  if (historyDays(env, warn) === null) return false;
  if (env.CODE_SEARCH_FRESH_CLONES !== '1') {
    warnOnce('fresh', 'WARN history needs CODE_SEARCH_FRESH_CLONES=1; history stays off', warn);
    return false;
  }
  return true;
}

/** UTC midnight of (today − days): the window's start, stable within a day. */
export function windowStart(now: Date = new Date(), days: number = historyDays() ?? 0): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days));
}

// ----------------------------------------------------------------- marker --

const SHA40 = /^[0-9a-f]{40}$/;

export async function readMarker(dir: string): Promise<HistoryMarker | null> {
  try {
    const m = JSON.parse(await readFile(join(dir, '.git', MARKER_FILE), 'utf-8')) as HistoryMarker;
    return m && m.v === 2 && typeof m.head === 'string' && SHA40.test(m.head) ? m : null;
  } catch { return null; }
}

export async function writeMarker(dir: string, m: HistoryMarker): Promise<void> {
  await writeFile(join(dir, '.git', MARKER_FILE), `${JSON.stringify(m)}\n`);
}

export async function deleteMarker(dir: string): Promise<void> {
  await rm(join(dir, '.git', MARKER_FILE), { force: true });
}

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

/** `.git/shallow` exists: the clone is truncated. */
export function isShallow(dir: string): Promise<boolean> { return exists(join(dir, '.git', 'shallow')); }

/**
 * `off` with history off; `ready` when the marker exists, its head is the
 * clone's HEAD and the clone is not shallow; `empty` for a versioned clone of a
 * repo with no commit (there is nothing to migrate); `pending` otherwise. Runs
 * no git.
 */
export async function historyState(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<HistoryState> {
  if (!historyOn(env)) return 'off';
  if (await cloneReady(dir)) return 'ready';
  return (await emptyClone(dir)) ? 'empty' : 'pending';
}

/** The marker check alone (no flag check). */
export async function cloneReady(dir: string): Promise<boolean> {
  const m = await readMarker(dir);
  if (!m) return false;
  if (await isShallow(dir)) return false;
  return m.head === (await readHead(dir))?.commit;
}

// ------------------------------------------------------------- disk guard --

/** Free bytes the data disk must keep before a migration or gc starts. */
export function needBytes(foldNeedBytes: number | null): number {
  return Math.max(HISTORY_LIMITS.diskFloorBytes, foldNeedBytes === null ? 0 : foldNeedBytes + HISTORY_LIMITS.foldMarginBytes);
}

export const gbText = (bytes: number): string => (bytes / 1e9).toFixed(1);

export interface DiskGuardOptions {
  /** A path on the disk (the clone root). */
  path: string;
  /** The side index's fold-in need; null when it cannot be measured (then only the floor applies). */
  foldNeedBytes?: () => Promise<number | null>;
  freeBytes?: (path: string) => Promise<number>;
  now?: () => number;
}

export async function statfsFreeBytes(path: string): Promise<number> {
  const s = await statfs(path);
  return Number(s.bavail) * Number(s.bsize);
}

/**
 * Migration and gc run only while free − in-flight reservations − this one's
 * size ≥ needBytes; each running migration reserves its expected size so
 * several at once cannot overshoot.
 */
export class DiskGuard {
  private reserved = 0;
  private fold: { at: number; value: number | null } | null = null;
  lastFree = 0;
  lastNeed = HISTORY_LIMITS.diskFloorBytes;

  constructor(private readonly o: DiskGuardOptions) {}

  private async foldNeed(): Promise<number | null> {
    const now = (this.o.now ?? Date.now)();
    if (this.fold && now - this.fold.at < HISTORY_LIMITS.foldNeedCacheMs) return this.fold.value;
    let value: number | null = null;
    try { value = this.o.foldNeedBytes ? await this.o.foldNeedBytes() : 0; } catch { value = null; }
    this.fold = { at: now, value };
    return value;
  }

  /** Reserves `bytes` and returns a release function, or null when the disk is short. */
  async reserve(bytes: number): Promise<(() => void) | null> {
    // A disk that cannot be measured counts as short.
    const free = await (this.o.freeBytes ?? statfsFreeBytes)(this.o.path).catch(() => 0);
    const need = needBytes(await this.foldNeed());
    this.lastFree = free;
    this.lastNeed = need;
    if (free - this.reserved - bytes < need) return null;
    this.reserved += bytes;
    let done = false;
    return () => { if (!done) { done = true; this.reserved -= bytes; } };
  }
}

// ------------------------------------------------------------- state file --

export interface FailingFolder { folder: string; failures: number; lastError: string; lastTry: string }
export type PauseReason = 'disk' | 'auth' | 'time' | null;

export interface MigrateState {
  v: 1;
  cycle: string;
  lastRun: string;
  migratedThisCycle: number;
  gcThisCycle: number;
  /** `empty`: clones with no commit, in neither other count (absent in a file an older release wrote). */
  totals: { ready: number; pending: number; empty?: number };
  failing: FailingFolder[];
  pauseReason: PauseReason;
  /** Migration attempts by outcome, over all cycles. */
  migrations?: Partial<Record<'migrated' | 'failed' | 'auth', number>>;
  freeBytes: number;
  needBytes: number;
  /** The cycle whose disk warning was logged (one per cycle). */
  diskWarnedCycle?: string;
}

/** `<CODE_SEARCH_DATA_DIR>/history` (the data dir falls back as knowledge-core's does). */
export function historyDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(dataDirOf(env), 'history');
}

/** CODE_SEARCH_DATA_DIR, or knowledge-core's own fallback when it is unset. */
export function dataDirOf(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODE_SEARCH_DATA_DIR || join(env.ANVIL_HOME || join(homedir(), '.anvil'), 'knowledge-base');
}

export const migrateStatePath = (env: NodeJS.ProcessEnv = process.env): string => join(historyDataDir(env), 'migrate-state.json');

export function emptyMigrateState(cycle: string): MigrateState {
  return {
    v: 1, cycle, lastRun: '', migratedThisCycle: 0, gcThisCycle: 0, totals: { ready: 0, pending: 0, empty: 0 },
    failing: [], pauseReason: null, freeBytes: 0, needBytes: HISTORY_LIMITS.diskFloorBytes,
  };
}

export async function readMigrateState(path: string): Promise<MigrateState | null> {
  try {
    const s = JSON.parse(await readFile(path, 'utf-8')) as MigrateState;
    return s && s.v === 1 && typeof s.cycle === 'string' && Array.isArray(s.failing) ? s : null;
  } catch { return null; }
}

/** Atomic: tmp file + rename. */
export async function writeMigrateState(path: string, s: MigrateState): Promise<void> {
  const dir = join(path, '..');
  await mkdir(dir, { recursive: true });
  const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
  await writeFile(tmp, `${JSON.stringify(s)}\n`);
  try { await rename(tmp, path); } catch (e) { await rm(tmp, { force: true }); throw e; }
}
