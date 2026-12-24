/** A repo's ownership record: its CODEOWNERS rules and catalog-info entities. */

import { join } from 'node:path';
import { readRepoFileChecked, repoRealRoot } from '../safe-fs.js';
import { parseCatalogFile } from './catalog-info.js';
import { owningRule, parseCodeowners, ruleFileCounts } from './codeowners.js';
import { headCommit, isSkippedPath } from './discover.js';
import { scrubInventoryString } from './scrub.js';
import {
  OWNERS_RECORD_VERSION,
  type CatalogFile,
  type DriftRow,
  type DriftStatus,
  type OwnersRecord,
} from './types.js';

/** GitHub's order: the first that exists is the only one used. */
const LOCATIONS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;
/** GitHub does not load a CODEOWNERS file of 3 MB or more. */
const CODEOWNERS_MAX_BYTES = 3 * 1024 * 1024;
const COUNT_BUDGET_MS = 5_000;
const CATALOG_MAX_BYTES = 1024 * 1024;
const CATALOG_MAX_FILES = 200;
const CATALOG_NAME = /(^|\/)catalog-info\.ya?ml$/;
/** The catalog kinds that have `spec.owner`, lower-cased: kinds compare case-insensitively. */
const OWNED_KINDS = new Set(['component', 'api', 'resource', 'system', 'domain']);

function readCodeowners(
  root: string,
  tracked: readonly string[],
  now?: () => number,
): OwnersRecord['codeowners'] {
  const present = new Set(tracked);
  const [file, ...ignored] = LOCATIONS.filter((p) => present.has(p));
  if (!file) return null;
  const record: NonNullable<OwnersRecord['codeowners']> = { file, ignored, rules: [], skipped: [] };
  // One capped read: a file of 3 MB or more is never read whole.
  const read = readRepoFileChecked(root, join(root, file), { maxBytes: CODEOWNERS_MAX_BYTES - 1 });
  if (read === null) return { ...record, problem: 'not a regular file inside the repo' };
  if ('tooLarge' in read) return { ...record, tooLarge: true };

  const parsed = parseCodeowners(read.text);
  // Scrubbed first, so the stored pattern, its count and the query-time match agree.
  const rules = parsed.rules.map((r) => ({
    line: r.line,
    pattern: scrubInventoryString(r.pattern),
    owners: r.owners.map(scrubInventoryString),
  }));
  const { counts, stopped } = ruleFileCounts(rules, tracked, COUNT_BUDGET_MS, now);
  record.skipped = parsed.skipped;
  record.rules = rules.map((r, i) => ({ ...r, files: stopped ? null : counts[i] }));
  if (stopped) record.countsStopped = true;
  return record;
}

function readCatalog(root: string, rel: string): CatalogFile {
  const failed = (reason: CatalogFile['problems'][number]['reason']): CatalogFile =>
    ({ path: scrubInventoryString(rel), entities: [], problems: [{ doc: 0, reason }] });
  const read = readRepoFileChecked(root, join(root, rel), { maxBytes: CATALOG_MAX_BYTES });
  if (read === null) return failed('not a regular file inside the repo');
  return 'tooLarge' in read ? failed('over 1 MB, not read') : parseCatalogFile(read.text, rel);
}

/**
 * `tracked` is every path `git ls-files` lists: CODEOWNERS counts cover all of
 * them. `opts.now` is the clock of the counting budget (tests).
 */
export function extractOwners(
  repoPath: string,
  tracked: readonly string[],
  opts: { now?: () => number } = {},
): OwnersRecord {
  const root = repoRealRoot(repoPath);
  const { commit, commitDate } = headCommit(root);
  const catalogPaths = tracked.filter((p) => CATALOG_NAME.test(p) && !isSkippedPath(p)).sort();
  const record: OwnersRecord = {
    version: OWNERS_RECORD_VERSION,
    commit,
    commitDate,
    extractedAt: new Date().toISOString(),
    trackedFiles: tracked.length,
    state: 'ok',
    codeowners: readCodeowners(root, tracked, opts.now),
    catalog: catalogPaths.slice(0, CATALOG_MAX_FILES).map((p) => readCatalog(root, p)),
  };
  if (catalogPaths.length > CATALOG_MAX_FILES) record.catalogTruncated = true;
  return record;
}

/** `@org/team` → team, `@login` → login; an email names nobody a catalog could. */
function ownerName(owner: string): string | null {
  return owner.startsWith('@') ? owner.slice(Math.max(1, owner.indexOf('/') + 1)).toLowerCase() : null;
}

/** Each catalog entity that can have an owner, compared with the CODEOWNERS rule owning its file. */
export function computeDrift(record: OwnersRecord): DriftRow[] {
  const rules = record.codeowners?.rules ?? [];
  const rows: DriftRow[] = [];
  for (const file of record.catalog) {
    const rule = owningRule(rules, file.path);
    for (const entity of file.entities) {
      if (!OWNED_KINDS.has(entity.kind.toLowerCase())) continue;
      const owner = entity.owner && !entity.owner.template ? entity.owner : null;
      let status: DriftStatus;
      if (rule && rule.owners.length === 0) status = 'no-owners';
      else if (!owner && rule) status = 'codeowners-only';
      else if (!owner) continue;
      else if (!rule) status = 'catalog-only';
      else status = rule.owners.map(ownerName).includes(owner.name.toLowerCase()) ? 'same' : 'differs';
      rows.push({
        catalogFile: file.path,
        entityKind: entity.kind,
        entityName: entity.name,
        catalogOwner: entity.owner?.raw ?? null,
        codeownersLine: rule?.line ?? null,
        codeownersOwners: rule?.owners ?? [],
        status,
      });
    }
  }
  return rows;
}
