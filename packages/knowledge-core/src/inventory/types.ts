/** Records of the dependency and ownership inventory. */

/**
 * A bump extracts every repo once more. Version 2 has the format of version 1:
 * the store reads both.
 */
export const OWNERS_RECORD_VERSION = 2;
export const DEPS_RECORD_VERSION = 2;

/** Fixed texts only: a problem never carries file content or a parser message. */
export type ProblemReason =
  | 'over 4 MB, not read'
  | 'merge conflict markers'
  | 'invalid JSON'
  | 'invalid YAML'
  | 'unsupported lockfile version'
  | 'lockfile has no packages'
  | 'not a regular file inside the repo'
  | 'extraction timed out after 30 s'
  | 'extraction ran out of memory'
  | 'parser error'
  | 'git ls-files failed'
  | 'over 1 MB, not read'
  | 'over 200 documents, the rest not read'
  | 'not a Backstage entity'
  | 'owner is not a string'
  | 'owner reference is not valid';

export type SkipReason =
  | 'negation is not supported'
  | 'character ranges are not supported'
  | 'empty pattern'
  | 'pattern over 256 characters'
  | 'owner is not @user, @org/team or an email';

export interface CodeownersRule {
  line: number;
  pattern: string;
  owners: string[];
}

export interface OwnersRecord {
  version: 1 | 2;
  /** '' with `commitDate`: no commits (an ok record), or git could not say (a failed one). */
  commit: string;
  commitDate: string;
  extractedAt: string;
  trackedFiles: number;
  state: 'ok' | 'failed';
  /** Why a failed record failed. */
  problem?: ProblemReason;
  codeowners: null | {
    file: '.github/CODEOWNERS' | 'CODEOWNERS' | 'docs/CODEOWNERS';
    /** Other locations present, shadowed by `file`. */
    ignored: string[];
    /** 3 MB or more: GitHub does not load it, so `rules` is empty. */
    tooLarge?: true;
    /** `file` was not read; `rules` is empty. */
    problem?: ProblemReason;
    /** `files` = tracked files this rule owns (last match); null when counting stopped. */
    rules: (CodeownersRule & { files: number | null })[];
    countsStopped?: true;
    skipped: { line: number; reason: SkipReason }[];
  };
  catalog: CatalogFile[];
  /** More than 200 catalog files: the rest were not read. */
  catalogTruncated?: true;
}

export interface CatalogFile {
  path: string;
  entities: CatalogEntity[];
  /** `doc` counts from 1; 0 = the whole file. */
  problems: { doc: number; reason: ProblemReason }[];
}

export interface CatalogEntity {
  doc: number;
  apiVersion: string;
  kind: string;
  namespace: string;
  name: string;
  owner: null | { raw: string; kind: 'group' | 'user' | string; namespace: string; name: string; template?: true };
  system?: string;
  domain?: string;
  type?: string;
  lifecycle?: string;
  annotations: {
    'github.com/project-slug'?: string;
    'github.com/team-slug'?: string;
    'backstage.io/source-location'?: string;
  };
}

export type DriftStatus = 'same' | 'differs' | 'catalog-only' | 'codeowners-only' | 'no-owners';

export interface DriftRow {
  catalogFile: string;
  entityKind: string;
  entityName: string;
  catalogOwner: string | null;
  codeownersLine: number | null;
  codeownersOwners: string[];
  status: DriftStatus;
}

export type Ecosystem = 'go' | 'npm' | 'composer' | 'pypi';
export type Scope = 'prod' | 'dev' | 'optional' | 'peer' | 'unknown';
export type Source =
  | 'registry' | 'private-registry' | 'proxy' | 'git' | 'path' | 'workspace' | 'platform' | 'url';

export interface DepsRecord {
  version: 1 | 2;
  /** As `OwnersRecord.commit`. */
  commit: string;
  commitDate: string;
  extractedAt: string;
  state: 'ok' | 'failed';
  /** Every file parsed, sorted by path. */
  manifests: ManifestInfo[];
  entries: DepEntry[];
  /** Paths of recognised manifests of unsupported formats. */
  unsupported: string[];
  problems: { file: string; reason: ProblemReason; line?: number }[];
  truncated?: { manifests?: true; entries?: true };
}

export interface ManifestInfo {
  path: string;
  kind:
    | 'go.mod' | 'go.work' | 'package.json' | 'package-lock.json' | 'npm-shrinkwrap.json'
    | 'yarn.lock' | 'pnpm-lock.yaml' | 'composer.json' | 'composer.lock' | 'requirements.txt';
  ecosystem: Ecosystem;
  /** '3', 'yarn-v1', 'berry-8', '9.0'; absent for composer. */
  lockfileVersion?: string;
  /** package.json and composer.json name and version, go.mod module. */
  declares?: string;
  declaresVersion?: string;
  goVersion?: string;
  transitiveComplete?: boolean;
  vendored?: boolean;
  /** The lockfile path governing this manifest. */
  coveredBy?: string;
  /** Lockfile: package count. */
  packages?: number;
}

export interface DepEntry {
  ecosystem: Ecosystem;
  name: string;
  /** The normalised name (`nameKey`). */
  key: string;
  /** Resolved; null when not locked. */
  version: string | null;
  /** The declared spec of a direct dependency. */
  constraint: string | null;
  /** null for go. */
  scope: Scope | null;
  /** null = unknown (a lockfile without a manifest, pip files). */
  direct: boolean | null;
  manifest: string | null;
  lockfile: string | null;
  source: Source;
  /** Host only. */
  sourceHost?: string;
  /** npm alias name. */
  alias?: string;
  /** go replace target (module path or ./path). */
  replacedBy?: string;
  replacedVersion?: string;
  /** npm: nested copies of the same name@version. */
  instances?: number;
}
