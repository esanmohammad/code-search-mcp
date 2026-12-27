/**
 * A synthetic repo for the history tests: commits at fixed dates over 24
 * months, so every SHA is the same on every run. It holds a rename, a binary
 * file, a merge of a branch older than the window, lockfile, vendored and
 * built files, a commit body with separator characters and look-alike
 * records, one secret of every redacted kind, a bot and a noreply author.
 * "Now" is NOW; the 365-day window starts 2025-12-23.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const NOW = new Date('2026-12-23T12:00:00Z');

export const DANA = { name: 'Dana Lee', email: 'dana@acme.example' };
export const SAM = { name: 'Sam Roe', email: 'sam@acme.example' };
export const KIM = { name: 'Kim Oh', email: '12345+kimoh@users.noreply.github.com' };
export const BOT = { name: 'dependabot[bot]', email: '49699333+dependabot[bot]@users.noreply.github.com' };

/** Assembled at run time, so that no scanner takes this file for a leak. */
export const SECRETS: Record<string, string> = {
  'private-key': ['-----BEGIN RSA PRIVATE', ' KEY-----\nMIIEowIBAAKCAQEAfake\n-----END RSA PRIVATE', ' KEY-----'].join(''),
  'aws-key': `AKIA${'ABCD2345'.repeat(2)}`,
  'gcp-key': `AIza${'x'.repeat(35)}`,
  'github-token': `ghp_${'a1'.repeat(18)}`,
  'slack-token': `xoxb-${'1234567890'}-abcdefghij`,
  'stripe-key': `sk_live_${'z9'.repeat(12)}`,
  'url-credentials': `postgres://svc:${'pw'.repeat(4)}@db.acme.example/loans`,
  assignment: `password = "${'hunter'}22"`,
};

export interface Author { name: string; email: string }

export function gitIn(dir: string, args: string[], who: Author = DANA, date = '2025-01-10T10:00:00Z', input?: string): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    input,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: who.name, GIT_AUTHOR_EMAIL: who.email, GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: who.name, GIT_COMMITTER_EMAIL: who.email, GIT_COMMITTER_DATE: date,
    },
  });
}

/** Writes `files` (bytes as given) and commits everything; returns the commit. */
export function commitAt(dir: string, who: Author, date: string, message: string, files: Record<string, string | Buffer> = {}): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  gitIn(dir, ['add', '-A']);
  gitIn(dir, ['commit', '-q', '--allow-empty', '--cleanup=verbatim', '-F', '-'], who, date, message);
  return gitIn(dir, ['rev-parse', 'HEAD']).trim();
}

/** What the store writes on a migrated clone: it makes the clone `ready`. */
export function markReady(dir: string): void {
  const head = gitIn(dir, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(dir, '.git', 'code-search-history.json'), `${JSON.stringify({ v: 2, days: 365, head, migratedAt: NOW.toISOString(), gcAt: NOW.toISOString() })}\n`);
}

/** A versioned clone of a repo with no commit: `<root>/<name>` links to `.versions/<name>/1-000000000000`. */
export function makeEmptyClone(root: string, name: string): string {
  const version = join('.versions', name, '1-000000000000');
  mkdirSync(join(root, version), { recursive: true });
  gitIn(join(root, version), ['init', '-q', '-b', 'main']);
  gitIn(join(root, version), ['remote', 'add', 'origin', `https://github.com/acme/${name}.git`]);
  symlinkSync(version, join(root, name));
  return join(root, name);
}

export interface HistoryRepo {
  dir: string;
  /** By name: first, sam, stale, rename, kim, bot, body, merge, secrets, built. */
  sha: Record<string, string>;
}

/** The repo at `dir`, on main. */
export function makeHistoryRepo(dir: string): HistoryRepo {
  mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-q', '-b', 'main']);
  const sha: Record<string, string> = {};
  sha.first = commitAt(dir, DANA, '2025-01-10T10:00:00Z', 'Add billing and loans\n', {
    'src/billing/invoice.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n',
    'src/core/money.ts': 'export const cents = (n: number) => Math.round(n * 100);\n',
    'services/loans/retry.ts': 'export const ceiling = 5;\n',
    'assets/logo.bin': Buffer.from([0, 1, 2, 3]),
    'package-lock.json': '{ "v": 1 }\n',
    'vendor/x.go': 'package x\n',
    'dist/app.min.js': 'var a=1;\n',
  });
  sha.sam = commitAt(dir, SAM, '2025-03-05T10:00:00Z', 'Change the second constant\n', {
    'src/billing/invoice.ts': 'export const a = 1;\nexport const b = 20;\nexport const c = 3;\n',
  });
  gitIn(dir, ['checkout', '-q', '-b', 'stale']);
  sha.stale = commitAt(dir, SAM, '2025-06-15T10:00:00Z', 'Describe the loan states\n', { 'docs/states.md': 'open, repaid\n' });
  gitIn(dir, ['checkout', '-q', 'main']);
  gitIn(dir, ['mv', 'src/core/money.ts', 'src/billing/money.ts']);
  sha.rename = commitAt(dir, DANA, '2026-01-20T10:00:00Z', 'Move money helpers into billing\n');
  sha.kim = commitAt(dir, KIM, '2026-03-09T10:00:00Z', 'Lower retry ceiling under rate limit\n', { 'services/loans/retry.ts': 'export const ceiling = 3;\n' });
  sha.bot = commitAt(dir, BOT, '2026-05-02T10:00:00Z', 'Bump the lockfile\n', { 'package-lock.json': '{ "v": 2 }\n' });
  sha.body = commitAt(dir, SAM, '2026-06-14T10:00:00Z',
    `Add VAT override\n\nSeparators \x1e and \x1f, then a look-alike record:\n${'0'.repeat(40)}\x1fMallory\x1fm@acme.example\x1e\n`,
    { 'services/loans/vat.ts': 'export const vat = 0.2;\n' });
  gitIn(dir, ['merge', '-q', '--no-ff', 'stale', '-m', "Merge branch 'stale'"], DANA, '2026-08-01T10:00:00Z');
  sha.merge = gitIn(dir, ['rev-parse', 'HEAD']).trim();
  sha.secrets = commitAt(dir, DANA, '2026-10-01T10:00:00Z', `Add settings\n\nRemove later: ${SECRETS['github-token']}\n`, {
    'config/settings.env': `${Object.values(SECRETS).join('\n')}\n`,
  });
  sha.built = commitAt(dir, DANA, '2026-11-30T10:00:00Z', 'Rebuild vendored and built files\n', {
    'vendor/x.go': 'package x // v2\n',
    'dist/app.min.js': 'var a=2;\n',
  });
  return { dir, sha };
}
