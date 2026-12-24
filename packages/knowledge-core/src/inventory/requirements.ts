/** pip requirement files. `-r` includes are not followed: each file is read on its own. */

import type { Source } from './types.js';

export interface Requirement {
  name: string;
  version: string | null;
  constraint: string | null;
  scope: 'prod' | 'dev';
  source: Source;
}

const DEV_FILE = /(dev|test|lint|ci|doc)/i;
const EGG = /[#&]egg=([A-Za-z0-9._-]+)/;
const NAMED = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*([\s\S]*)$/;
const PINNED = /^===?\s*([^\s,*]+)$/;

const urlSource = (url: string): Source =>
  /^(git|hg|svn|bzr)[+@:]/.test(url) ? 'git' : /^file:|^[./]/.test(url) ? 'path' : 'url';

function requirement(line: string): Omit<Requirement, 'scope'> | null {
  const editable = /^(?:-e|--editable)[\s=]+(.*)$/.exec(line);
  const rest = editable ? editable[1] : line;
  if (!editable && rest.startsWith('-')) return null;
  // A bare URL or path names its project only in `#egg=`.
  if (editable || /^[A-Za-z0-9+.-]+:\/\/|^[./]/.test(rest)) {
    const egg = EGG.exec(rest);
    return egg ? { name: egg[1], version: null, constraint: rest, source: urlSource(rest) } : null;
  }
  const m = NAMED.exec(rest);
  if (!m) return null;
  const [, name, , after] = m;
  if (after.startsWith('@')) {
    const url = after.slice(1).trim().split(/\s/, 1)[0];
    return { name, version: null, constraint: url, source: urlSource(url) };
  }
  const specifiers = after.split(';', 1)[0].trim();
  if (specifiers && !/^[<>=!~(]/.test(specifiers)) return null;
  const pinned = PINNED.exec(specifiers);
  return {
    name,
    version: pinned ? pinned[1] : null,
    constraint: pinned ? null : specifiers || null,
    source: 'registry',
  };
}

export function parseRequirements(text: string, fileName: string): Requirement[] {
  const scope = DEV_FILE.test(fileName.slice(fileName.lastIndexOf('/') + 1)) ? 'dev' : 'prod';
  const requirements: Requirement[] = [];
  let joined = '';
  for (const raw of [...text.split('\n'), '']) {
    const part = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (part.endsWith('\\')) {
      joined += part.slice(0, -1);
      continue;
    }
    // A `#` starts a comment at the start of a line or after a space; options such as --hash follow the requirement.
    const line = (joined + part).split(/(?:^|\s)#/, 1)[0].split(/\s--/, 1)[0].trim();
    joined = '';
    const found = line ? requirement(line) : null;
    if (found) requirements.push({ ...found, scope });
  }
  return requirements;
}
