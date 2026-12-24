/**
 * Worker entry of {@link runExtraction}: lists the tracked files once, then
 * builds the dependency and ownership records of the checkout at
 * `workerData.repoPath` and posts both with their digest.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { extractDependencies } from './deps-extract.js';
import { listTracked } from './discover.js';
import { extractOwners } from './owners-extract.js';
import { commitOf, failedDeps, failedOwners, inventoryDigest, type Extraction } from './run-extraction.js';
import type { DepsRecord, OwnersRecord } from './types.js';

const { repoPath } = workerData as { repoPath: string };
let deps: DepsRecord;
let owners: OwnersRecord;
let tracked: string[] | null = null;
try {
  tracked = listTracked(repoPath);
} catch {
  const head = commitOf(repoPath);
  deps = failedDeps(head, 'git ls-files failed');
  owners = failedOwners(head, 'git ls-files failed');
}
if (tracked) {
  try {
    deps = extractDependencies(repoPath, tracked);
  } catch {
    deps = failedDeps(commitOf(repoPath), 'parser error');
  }
  try {
    owners = extractOwners(repoPath, tracked);
  } catch {
    owners = failedOwners(commitOf(repoPath), 'parser error');
  }
}
parentPort!.postMessage({ deps: deps!, owners: owners!, digest: inventoryDigest(deps!, owners!) } satisfies Extraction);
