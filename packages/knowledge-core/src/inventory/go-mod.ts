/** `go.mod` and `go.work`, read line by line. */

import { ParseError } from './parse-error.js';

export interface GoReplace {
  old: string;
  /** Absent: every version of `old`. */
  oldVersion?: string;
  new: string;
  newVersion?: string;
}

export interface GoMod {
  module?: string;
  goVersion?: string;
  requires: { name: string; version: string; indirect: boolean }[];
  replaces: GoReplace[];
}

export interface GoWork {
  use: string[];
  replaces: GoReplace[];
}

const TOKEN = /"[^"]*"|`[^`]*`|[()]|[^\s()"`]+/g;

/** Every directive with its arguments, `( … )` blocks expanded. */
function* directives(text: string): Generator<{ name: string; args: string[]; line: number; comment: string }> {
  let block: string | null = null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const at = lines[i].indexOf('//');
    const code = at < 0 ? lines[i] : lines[i].slice(0, at);
    const comment = at < 0 ? '' : lines[i].slice(at);
    const tokens = (code.match(TOKEN) ?? []).map((t) => (t[0] === '"' || t[0] === '`' ? t.slice(1, -1) : t));
    if (tokens.length === 0) continue;
    if (block) {
      if (tokens[0] === ')') block = null;
      else yield { name: block, args: tokens, line: i + 1, comment };
    } else if (tokens[1] === '(') {
      if (tokens[2] !== ')') block = tokens[0];
    } else {
      yield { name: tokens[0], args: tokens.slice(1), line: i + 1, comment };
    }
  }
}

/** `old [v] => new [v]` */
function replaceDirective(args: string[], line: number): GoReplace {
  const arrow = args.indexOf('=>');
  const after = args.length - arrow - 1;
  if (arrow < 1 || arrow > 2 || after < 1 || after > 2) throw new ParseError('parser error', line);
  return {
    old: args[0],
    ...(arrow === 2 ? { oldVersion: args[1] } : {}),
    new: args[arrow + 1],
    ...(after === 2 ? { newVersion: args[arrow + 2] } : {}),
  };
}

export function parseGoMod(text: string): GoMod {
  const mod: GoMod = { requires: [], replaces: [] };
  for (const { name, args, line, comment } of directives(text)) {
    if (name === 'module') mod.module = args[0];
    else if (name === 'go') mod.goVersion = args[0];
    else if (name === 'replace') mod.replaces.push(replaceDirective(args, line));
    else if (name === 'require') {
      if (args.length !== 2 || !args[1].startsWith('v')) throw new ParseError('parser error', line);
      mod.requires.push({ name: args[0], version: args[1], indirect: /^\/\/\s*indirect\b/.test(comment) });
    }
  }
  return mod;
}

export function parseGoWork(text: string): GoWork {
  const work: GoWork = { use: [], replaces: [] };
  for (const { name, args, line } of directives(text)) {
    if (name === 'use' && args[0]) work.use.push(args[0]);
    else if (name === 'replace') work.replaces.push(replaceDirective(args, line));
  }
  return work;
}
