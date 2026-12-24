/**
 * Symlink-safe reads of repository content. A repo's files are untrusted: a
 * committed symbolic link can point anywhere on the host, so every read of repo
 * content goes through here. A path is readable only when it is a regular file
 * (not a link, FIFO or device) whose real path stays inside the repo's real
 * root. The repo folder itself may be a link.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

// The native call: Node's own realpathSync stats every path segment in JS, and
// this runs twice for each file read.
export function repoRealRoot(repoPath: string): string {
  return realpathSync.native(repoPath);
}

function within(real: string, root: string): boolean {
  return real === root || real.startsWith(root.endsWith(sep) ? root : root + sep);
}

function isInside(path: string, repoRoot: string): boolean {
  return within(realpathSync.native(path), repoRealRoot(repoRoot));
}

/** Whether `path` (absolute, or relative to `repoRoot`) is a regular file inside the repo. */
export function isRepoFile(repoRoot: string, path: string): boolean {
  try {
    const abs = resolve(repoRoot, path);
    return lstatSync(abs).isFile() && isInside(abs, repoRoot);
  } catch {
    return false;
  }
}

/** A read of a repo file: its text, too large for the cap, or null when it is not a readable repo file. */
export type RepoFileRead = { text: string } | { tooLarge: true } | null;

/**
 * Reads a repo file through one open descriptor, so what is checked is what is
 * read: the parent folder's real path must stay inside the repo, the file is
 * opened without following a final link (O_NOFOLLOW) or blocking on a FIFO
 * (O_NONBLOCK), and fstat must show a regular file. With `maxBytes`, at most
 * `maxBytes` bytes are read; a larger file gives `{ tooLarge: true }`.
 */
export function readRepoFileChecked(repoRoot: string, path: string, opts?: { maxBytes?: number }): RepoFileRead {
  let fd: number | undefined;
  try {
    const abs = resolve(repoRoot, path);
    const parent = realpathSync.native(dirname(abs));
    if (!within(parent, repoRealRoot(repoRoot))) return null;
    // ELOOP (a final link) and every other open error mean "not a readable repo file".
    fd = openSync(join(parent, basename(abs)), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const max = opts?.maxBytes;
    if (max === undefined) return { text: readFileSync(fd, 'utf-8') };
    if (stat.size > max) return { tooLarge: true };
    // One byte more than fstat said: a file that grew since is not read whole.
    const buf = Buffer.allocUnsafe(stat.size + 1);
    let n = 0;
    while (n < buf.length) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
    }
    return n > stat.size ? null : { text: buf.toString('utf-8', 0, n) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function readRepoFile(repoRoot: string, path: string, opts?: { maxBytes?: number }): string | null {
  const read = readRepoFileChecked(repoRoot, path, opts);
  return read && 'text' in read ? read.text : null;
}

/** True for a folder of the repo that is not itself a link (the root may be one). */
export function isRepoDir(repoRoot: string, dir: string): boolean {
  try {
    const abs = resolve(repoRoot, dir);
    if (abs !== resolve(repoRoot) && !lstatSync(abs).isDirectory()) return false;
    return isInside(abs, repoRoot);
  } catch {
    return false;
  }
}

/** A repo folder's entries, symbolic links left out. */
export function listRepoDir(repoRoot: string, dir: string): Dirent[] {
  if (!isRepoDir(repoRoot, dir)) return [];
  try {
    return readdirSync(resolve(repoRoot, dir), { withFileTypes: true }).filter((e) => !e.isSymbolicLink());
  } catch {
    return [];
  }
}
