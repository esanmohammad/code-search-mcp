/**
 * The fixture of the 3.0.0 output snapshots: a parcel depot, all names
 * invented. Commits are made at fixed dates, so every SHA is the same on every
 * run. It holds:
 *  - two orgs that both have a repo called depot-api;
 *  - registerParcel with 40 callers in 2 repos, each with a caller of its own,
 *    so the list caps of the graph tools are hit, with lines over 160 characters;
 *  - 60 uncalled functions, 60 types shared by two repos;
 *  - a comment holding a code fence, a symlink, a repo with nothing to index,
 *    a repo to quarantine and a repo to cap;
 *  - a public repo (parcel-sdk) with pull requests by an owner, a collaborator,
 *    a contributor, an outsider and a bot.
 */

import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { RepoProfile } from '@esankhan3/anvil-knowledge-core';
import type { FakeCommit, FakePull, FakeRepo } from '../../_github-fake.js';
import { BOT, DANA, KIM, SAM, commitAt, gitIn, type Author } from '../history-repo.js';

export const two = (i: number): string => String(i).padStart(2, '0');
const range = <T>(n: number, fn: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => fn(i));
const lines = (...rows: string[]): string => `${rows.join('\n')}\n`;
const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`;
/** Makes a source line longer than the 160 characters shown of it. */
const LONG = ` // ${'the parcel is weighed, labelled and put on the belt; '.repeat(3)}`;

export interface Folder { folder: string; org: string; repo: string; visibility: 'PUBLIC' | 'PRIVATE' | 'INTERNAL' }
export const FOLDERS: Folder[] = [
  { folder: 'acme-labs__depot-api', org: 'acme-labs', repo: 'depot-api', visibility: 'PRIVATE' },
  { folder: 'blank-shelf', org: 'acme', repo: 'blank-shelf', visibility: 'PRIVATE' },
  { folder: 'depot-api', org: 'acme', repo: 'depot-api', visibility: 'INTERNAL' },
  { folder: 'parcel-sdk', org: 'acme', repo: 'parcel-sdk', visibility: 'PUBLIC' },
  { folder: 'route-planner', org: 'acme', repo: 'route-planner', visibility: 'INTERNAL' },
  { folder: 'stale-feed', org: 'acme', repo: 'stale-feed', visibility: 'PRIVATE' },
];

/** The capped repo and its graph file cap. */
export const CAPPED = { folder: 'acme-labs__depot-api', files: 2 };
export const QUARANTINED = 'stale-feed';
/** Text only an outsider wrote, in the public repo: lockdown withholds every occurrence. */
export const OUTSIDE_TEXT = 'OUTSIDE_WORDS';
/** Commit bodies of the public repo: withheld whoever wrote them. */
export const PUBLIC_BODY = 'PUBLIC_BODY_WORDS';

export interface V3Fixture {
  /** Commits of depot-api and parcel-sdk by name. */
  sha: Record<string, string>;
  github: Map<string, FakeRepo>;
}

const caller = (name: string): string[] => [
  `export function ${name}(code: string) {${LONG}`,
  `  return registerParcel(code, '${name}');${LONG}`,
  '}',
];
const callerFile = (from: string, names: string[]): string => lines(`import { registerParcel } from '${from}';`, ...names.flatMap(caller));
export const SHELF_CALLERS = range(36, (i) => `receiveParcel${two(i)}`);
/** `count` interfaces, declared alike in two repos: one shared-type edge each. */
const sharedTypes = (count: number): string => lines(...range(count, (i) => [`export interface ShippingRecord${two(i)} {`, '  code: string;', '}']).flat());

/** The files of depot-api at its first commit. */
function depotFiles(): Record<string, string> {
  return {
    'package.json': json({ name: '@acme/depot-api', version: '1.0.0', dependencies: Object.fromEntries([['express', '^4.19.0'], ['@acme/parcel-sdk', '^2.0.0'], ...range(60, (i) => [`parcel-plugin-${two(i)}`, '^1.0.0'])]) }),
    '.github/CODEOWNERS': lines('* @acme/depot', '/src/intake/ @acme/intake @dlee', '*.md @acme/writers'),
    'catalog-info.yaml': lines('apiVersion: backstage.io/v1alpha1', 'kind: Component', 'metadata:', '  name: depot-api', 'spec:', '  owner: group:default/depot', '  system: parcels'),
    'src/intake/register.ts': lines(
      `export function registerParcel(code: string, door: string) {${LONG}`,
      '  return { code, door };',
      '}',
      `export function dispatchBatch(codes: string[]) {${LONG}`,
      ...range(40, (i) => `  sortIntoChute${two(i)}(codes);${LONG}`),
      '}',
      ...range(40, (i) => [`export function sortIntoChute${two(i)}(codes: string[]) {${LONG}`, '  return codes.length;', '}']).flat(),
    ),
    'src/intake/north.ts': callerFile('./register', SHELF_CALLERS.slice(0, 18)),
    'src/intake/south.ts': callerFile('./register', SHELF_CALLERS.slice(18)),
    'src/intake/register.test.ts': callerFile('./register', ['aParcelIsRegisteredInTheTest']),
    'src/night.ts': lines(
      ...[0, 18].map((from) => `import { ${SHELF_CALLERS.slice(from, from + 18).join(', ')} } from './intake/${from ? 'south' : 'north'}';`),
      ...SHELF_CALLERS.flatMap((name, i) => [`export function nightShift${two(i)}(code: string) {${LONG}`, `  return ${name}(code);${LONG}`, '}']),
    ),
    'src/forgotten.ts': lines(...range(60, (i) => [`export function forgottenShelf${two(i)}() {${LONG}`, `  return ${i};`, '}']).flat()),
    'src/records.ts': sharedTypes(60),
    'src/notes.ts': lines('/**', ' * Weigh a parcel:', ' * ```ts', ' * weighParcel(1);', ' * ```', ' */', 'export function weighParcel(grams: number) {', '  return grams / 1000;', '}'),
    'src/manifest.ts': lines(...range(600, (i) => `export const manifestEntry${i} = ${i};`)),
    ...Object.fromEntries(range(10, (i) => [`src/bays/bay${two(i)}.ts`, lines(
      `export function parcelBay${two(i)}(parcel: string) {${LONG}`,
      ...range(30, (j) => `  const shelf${j} = parcel + 'parcel shelf ${j} of bay ${i}';`),
      '  return parcel;',
      '}',
    )])),
  };
}

function repo(root: string, f: Folder, build: (dir: string) => void): string {
  const dir = join(root, f.folder);
  mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-q', '-b', 'main']);
  build(dir);
  gitIn(dir, ['remote', 'add', 'origin', `https://github.com/${f.org}/${f.repo}.git`]);
  return dir;
}

const profile = (name: string, role: RepoProfile['role'], domain: string, description: string, extra: Partial<RepoProfile> = {}): RepoProfile => ({
  name, role, domain, description, technologies: ['typescript'], exposes: [], consumes: [], entryPoints: [],
  profiledAt: '2026-12-20T08:00:00.000Z', profiledBy: 'fixture', fingerprintHash: `fp-${name}`, ...extra,
});

/** Profile blobs by folder: one per clone, plus 40 profiled repos with no clone
 *  (35 domains; 30 of them are services), so get_architecture's 30-domain and
 *  5-repo caps are hit. */
export function repoProfiles(): Array<[string, RepoProfile]> {
  const own: Array<[string, RepoProfile]> = [
    ['acme-labs__depot-api', profile('depot-api', 'service', 'parcel-intake', 'The labs copy of the depot intake service.')],
    ['blank-shelf', profile('blank-shelf', 'config', 'shelving', 'Holds the shelf logo and nothing else.')],
    ['depot-api', profile('depot-api', 'service', 'parcel-intake', 'Registers parcels at the depot doors and sorts them into chutes.', {
      technologies: ['typescript', 'express'],
      entryPoints: ['src/intake/register.ts'],
      exposes: [
        { type: 'http', identifier: 'POST /parcels', description: 'register a parcel at a door' },
        { type: 'kafka-producer', identifier: 'parcel.registered', description: 'one event per registered parcel' },
      ],
      consumes: [{ type: 'database', identifier: 'parcels', description: 'the parcel ledger' }],
    })],
    ['parcel-sdk', profile('parcel-sdk', 'library', 'parcel-tracking', 'Client library to track parcels.')],
    ['route-planner', profile('route-planner', 'worker', 'routing', 'Plans the van routes each night.')],
    ['stale-feed', profile('stale-feed', 'worker', 'feeds', 'An old feed of parcel scans.')],
  ];
  const extra = range(40, (i): [string, RepoProfile] => {
    const name = `extra-${two(i)}`;
    return [name, profile(name, i < 30 ? 'service' : 'library', `depot-domain-${two(i % 35)}`, `Synthetic profiled repo ${two(i)}.`)];
  });
  return [...own, ...extra];
}

const fakeCommit = (dir: string, sha: string): FakeCommit => {
  const [authorName, authorEmail, date, message] = gitIn(dir, ['show', '-s', '--format=%an%x00%ae%x00%cI%x00%B', sha]).split('\0');
  return { sha, authorName, authorEmail, date, message };
};

/** Build the clones under `root` (with their .repo-meta.tsv) and describe their GitHub side. */
export function makeV3Fixture(root: string): V3Fixture {
  const sha: Record<string, string> = {};
  const at = (folder: string): Folder => FOLDERS.find((f) => f.folder === folder)!;

  const labs = repo(root, at('acme-labs__depot-api'), (dir) => {
    commitAt(dir, DANA, '2026-02-01T10:00:00Z', 'Start the labs depot\n', Object.fromEntries(range(5, (i) => [`src/part${i}.ts`, lines(`export function labsPart${i}() {`, `  return ${i};`, '}')])));
  });
  repo(root, at('blank-shelf'), (dir) => {
    commitAt(dir, DANA, '2026-02-01T10:00:00Z', 'Add a logo\n', { 'logo.bin': Buffer.from([0, 1, 2, 3]) });
  });

  const depot = repo(root, at('depot-api'), (dir) => {
    mkdirSync(join(dir, 'src'), { recursive: true });
    symlinkSync('notes.ts', join(dir, 'src', 'link.ts'));
    sha.first = commitAt(dir, DANA, '2026-02-02T10:00:00Z', 'Add the depot intake\n\nParcels are registered at a door.\n', depotFiles());
    // A file every later commit rewrites in part: a long history of one range and a large diff.
    const ledger = (round: number) => lines(...range(40, (i) => `export const ledgerRow${i} = ${i < round * 3 ? round : 0};`));
    for (let i = 1; i <= 24; i++) {
      const who: Author = [DANA, SAM, KIM][i % 3];
      sha[`ledger${i}`] = commitAt(dir, who, `2026-${two(3 + Math.floor(i / 4))}-${two(1 + i)}T10:00:00Z`,
        `Parcel ledger round ${i}: count the parcels of the night shift again\n\n${'The count of the night shift did not match the belt scanner, so it is taken again. '.repeat(6)}\n\nCo-authored-by: Kim Oh <${KIM.email}>\n`,
        { 'src/ledger.ts': ledger(i) });
    }
    sha.bot = commitAt(dir, BOT, '2026-10-01T10:00:00Z', 'Bump the parcel lockfile\n', { 'package-lock.json': json({ name: '@acme/depot-api', lockfileVersion: 3, packages: { '': {}, 'node_modules/express': { version: '4.19.2' } } }) });
    sha.wide = commitAt(dir, SAM, '2026-11-02T10:00:00Z', 'Rename the manifest entries\n\nEvery parcel entry gets a new value.\n', {
      'src/manifest.ts': lines(...range(600, (i) => `export const manifestEntry${i} = ${i < 400 ? i + 1 : i};`)),
    });
  });

  const sdk = repo(root, at('parcel-sdk'), (dir) => {
    sha.sdkBase = commitAt(dir, DANA, '2026-03-01T10:00:00Z', 'Add the parcel client\n', {
      'package.json': json({ name: '@acme/parcel-sdk', version: '2.0.0' }),
      'src/client.ts': lines(
        'export function trackParcel(code: string) {',
        '  return code;',
        '}',
        'export function followParcel(code: string) {',
        '  return trackParcel(code);',
        '}',
      ),
      'src/screens.ts': lines("import { trackParcel } from './client';", ...range(20, (i) => [`export function trackingScreen${two(i)}(code: string) {${LONG}`, '  return trackParcel(code);', '}']).flat()),
    });
    const by: Array<[string, Author]> = [['owner', DANA], ['collaborator', SAM], ['contributor', KIM], ['bot', BOT], ['outsider', { name: 'Reader Fortytwo', email: 'reader42@example.org' }]];
    by.forEach(([name, who], i) => {
      sha[name] = commitAt(dir, who, `2026-0${4 + i}-10T10:00:00Z`, `Track parcels by ${name}\n\n${PUBLIC_BODY} of the ${name}.\n`, {
        'src/client.ts': lines(
          'export function trackParcel(code: string) {',
          `  return code + '${name}';`,
          '}',
          'export function followParcel(code: string) {',
          '  return trackParcel(code);',
          '}',
        ),
      });
    });
    gitIn(dir, ['checkout', '-q', '-b', 'topic']);
    sha.head = commitAt(dir, SAM, '2026-09-01T10:00:00Z', 'Take a depot in trackParcel\n', {
      'src/client.ts': lines(
        'export function trackParcel(code: string, depot: string) {',
        '  return code + depot;',
        '}',
        'export function followParcel(code: string) {',
        "  return trackParcel(code, 'north');",
        '}',
      ),
    });
    gitIn(dir, ['checkout', '-q', 'main']);
  });

  const route = repo(root, at('route-planner'), (dir) => {
    commitAt(dir, SAM, '2026-04-01T10:00:00Z', 'Plan the routes\n', {
      'package.json': json({ name: '@acme/route-planner', version: '1.0.0', dependencies: { express: '^5.0.0' } }),
      'src/register.ts': lines('export function registerParcel(code: string, door: string) {', '  return { code, door, route: true };', '}'),
      'src/plan.ts': callerFile('./register', ['planMorningRoute', 'planEveningRoute', 'planNightRoute']),
      'src/records.ts': sharedTypes(60),
    });
  });

  repo(root, at('stale-feed'), (dir) => {
    commitAt(dir, DANA, '2026-02-01T10:00:00Z', 'Add the feed\n', { 'src/feed.ts': lines('export function readFeed() {', '  return [];', '}') });
  });

  writeFileSync(join(root, '.repo-meta.tsv'), lines(...FOLDERS.map((f) => `${f.folder}\t${f.org}/${f.repo}\t2026-12-01T00:00:00Z\t${f.visibility}`)));

  const all = (dir: string): FakeCommit[] => gitIn(dir, ['rev-list', '--all', '--date-order']).split('\n').filter(Boolean).map((s) => fakeCommit(dir, s));
  const pull = (number: number, author: string, association: string, commit: string, extra: Partial<FakePull> = {}): FakePull => ({
    number, title: `Track parcels, change ${number}`, state: 'MERGED', mergedAt: '2026-09-02T10:00:00Z', createdAt: '2026-09-01T10:00:00Z',
    author, authorAssociation: association, mergeCommit: commit, body: `Why change ${number} is needed. It closes #${number + 100}.`, labels: ['tracking'], ...extra,
  });
  const outside = (n: number) => ({ title: `${OUTSIDE_TEXT} title ${n}`, body: `${OUTSIDE_TEXT} description ${n}. See #${n + 100}.` });
  const review = { author: 'reader42', authorAssociation: 'NONE', state: 'COMMENTED', submittedAt: '2026-09-02T09:00:00Z' };
  const sdkPulls = [
    pull(1, 'dlee', 'OWNER', sha.owner, { reviews: [review] }),
    pull(2, 'sroe', 'COLLABORATOR', sha.collaborator),
    pull(3, 'kimoh', 'CONTRIBUTOR', sha.contributor, outside(3)),
    pull(4, 'reader42', 'NONE', sha.outsider, {
      ...outside(4), baseRefOid: sha.outsider, headRefOid: sha.head, headRefName: 'topic', state: 'OPEN', mergedAt: null, mergeCommit: null,
      closing: [{ number: 104, title: `${OUTSIDE_TEXT} issue`, state: 'OPEN', repo: 'acme/parcel-sdk', author: 'reader42', authorAssociation: 'NONE' }],
    }),
    pull(5, 'github-actions', 'NONE', sha.bot),
  ];
  const github = new Map<string, FakeRepo>([
    ['acme/parcel-sdk', {
      commits: all(sdk), refs: {}, git: sdk, visibility: 'PUBLIC', pulls: sdkPulls,
      commitPulls: { [sha.owner]: [1], [sha.collaborator]: [2], [sha.contributor]: [3], [sha.outsider]: [4], [sha.bot]: [5] },
    }],
    ['acme/depot-api', {
      commits: all(depot), refs: {}, git: depot, visibility: 'INTERNAL',
      pulls: [pull(7, 'sroe', 'MEMBER', sha.wide, {
        title: 'Rename the manifest entries', body: `Every entry gets a new value. ${'The belt scanner reads the new numbers, the old ones confused the night shift. '.repeat(15)}`,
        reviews: [{ author: 'dlee', authorAssociation: 'MEMBER', state: 'APPROVED', submittedAt: '2026-11-01T09:00:00Z' }],
        closing: [{ number: 107, title: 'The belt scanner rejects the manifest', state: 'CLOSED', repo: 'acme/depot-api', author: 'dlee', authorAssociation: 'MEMBER' }],
      })],
      commitPulls: { [sha.wide]: [7] },
    }],
    ['acme/route-planner', { commits: all(route), refs: {}, git: route, visibility: 'INTERNAL' }],
    ['acme-labs/depot-api', { commits: all(labs), refs: {}, git: labs, visibility: 'PRIVATE' }],
  ]);
  return { sha, github };
}
