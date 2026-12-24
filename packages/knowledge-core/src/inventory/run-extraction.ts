/**
 * Inventory extraction of one checkout, isolated in a worker thread: a hostile
 * or huge manifest can cost at most 30 s and a 512 MB heap, and never fails the
 * repo's index job (the records then say `state: 'failed'`).
 */

import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { BlobStorePort } from '../storage/ports.js';
import { headCommit } from './discover.js';
import {
  DEPS_RECORD_VERSION,
  OWNERS_RECORD_VERSION,
  type DepsRecord,
  type OwnersRecord,
  type ProblemReason,
} from './types.js';

export interface Extraction {
  deps: DepsRecord;
  owners: OwnersRecord;
  digest: string;
}

/** What index_meta.json records about a repo's inventory records. */
export interface InventoryMetaFields {
  depsVersion: number;
  ownersVersion: number;
  inventoryDigest: string;
}

const TIMEOUT_MS = 30_000;
const MAX_OLD_GENERATION_MB = 512;

type Head = { commit: string; commitDate: string };

/** The checkout's commit, or empty strings when git cannot say. */
export function commitOf(repoPath: string): Head {
  try {
    return headCommit(repoPath);
  } catch {
    return { commit: '', commitDate: '' };
  }
}

export function failedDeps(head: Head, reason: ProblemReason): DepsRecord {
  return {
    version: DEPS_RECORD_VERSION,
    ...head,
    extractedAt: new Date().toISOString(),
    state: 'failed',
    manifests: [],
    entries: [],
    unsupported: [],
    problems: [{ file: '', reason }],
  };
}

export function failedOwners(head: Head, reason: ProblemReason): OwnersRecord {
  return {
    version: OWNERS_RECORD_VERSION,
    ...head,
    extractedAt: new Date().toISOString(),
    trackedFiles: 0,
    state: 'failed',
    problem: reason,
    codeowners: null,
    catalog: [],
  };
}

/** sha1 of both records without the fields that change on every extraction. */
export function inventoryDigest(deps: DepsRecord, owners: OwnersRecord): string {
  const strip = ({ commit: _c, commitDate: _d, extractedAt: _e, ...rest }: { commit: string; commitDate: string; extractedAt: string }) => rest;
  return createHash('sha1').update(JSON.stringify([strip(deps), strip(owners)])).digest('hex');
}

/**
 * Both records of the checkout at `repoPath`. Never throws: a timeout, an
 * out-of-memory kill or a crash gives failed records with a fixed reason.
 * `opts` exists for tests (a stand-in worker, a smaller heap).
 */
export function runExtraction(
  repoPath: string,
  opts: { workerUrl?: URL; maxOldGenerationSizeMb?: number; timeoutMs?: number } = {},
): Promise<Extraction> {
  const failed = (reason: ProblemReason): Extraction => {
    const head = commitOf(repoPath);
    const deps = failedDeps(head, reason);
    const owners = failedOwners(head, reason);
    return { deps, owners, digest: inventoryDigest(deps, owners) };
  };
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(opts.workerUrl ?? new URL('./extract-worker.js', import.meta.url), {
        workerData: { repoPath },
        resourceLimits: { maxOldGenerationSizeMb: opts.maxOldGenerationSizeMb ?? MAX_OLD_GENERATION_MB },
      });
    } catch {
      resolve(failed('parser error'));
      return;
    }
    let settled = false;
    const settle = (result: Extraction): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
      void worker.terminate().catch(() => { /* already gone */ });
    };
    const timer = setTimeout(() => settle(failed('extraction timed out after 30 s')), opts.timeoutMs ?? TIMEOUT_MS);
    worker.once('message', (m: Extraction) => settle(m));
    worker.once('error', (err: NodeJS.ErrnoException) =>
      settle(failed(err?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'extraction ran out of memory' : 'parser error')));
    worker.once('exit', () => settle(failed('parser error')));
  });
}

/** Records of a stored repo that are missing or in an older format. */
export function inventoryStale(meta: { depsVersion?: number; ownersVersion?: number }): boolean {
  return meta.depsVersion !== DEPS_RECORD_VERSION || meta.ownersVersion !== OWNERS_RECORD_VERSION;
}

/**
 * Extract and store `<repo>/deps.json` and `<repo>/owners.json`. Returns what
 * index_meta.json records, or null when a record could not be stored (the repo
 * is then extracted again next cycle).
 */
export async function persistInventory(
  blobs: BlobStorePort,
  repoName: string,
  repoPath: string,
): Promise<InventoryMetaFields | null> {
  const { deps, owners, digest } = await runExtraction(repoPath);
  try {
    await blobs.putJson(`${repoName}/deps.json`, deps);
    await blobs.putJson(`${repoName}/owners.json`, owners);
  } catch {
    return null;
  }
  return { depsVersion: deps.version, ownersVersion: owners.version, inventoryDigest: digest };
}
