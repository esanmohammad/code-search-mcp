/**
 * Repo arguments (tools/repo-args.ts): the list and local-mode resolvers give
 * what read_file's single-repo resolver gives.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { resolveRepo, resolveRepoFolders, resolveIndexedRepos } from '../tools/repo-args.js';
import { tmp } from './_harness.js';

describe('repo arguments', () => {
  let root = '';
  const repos: Array<[string, string]> = [['alpha', 'acme/alpha'], ['shared', 'acme/shared'], ['globex__shared', 'globex/shared']];
  before(() => {
    root = tmp('cs-repo-args-');
    for (const [folder, full] of repos) {
      const dir = join(root, folder);
      mkdirSync(dir);
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${full}.git`], { cwd: dir });
    }
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  const folders = async (input: string): Promise<string[]> => {
    const r = await resolveRepoFolders(root, [input]);
    assert.ok('folders' in r, `${input}: ${JSON.stringify(r)}`);
    return r.folders.sort();
  };

  it('accepts name, org/name, host/org/name, URL and folder in any case', async () => {
    for (const input of ['alpha', 'ALPHA', 'acme/alpha', 'github.com/Acme/Alpha', 'https://github.com/acme/alpha', 'https://github.com/acme/alpha.git']) {
      assert.deepEqual(await folders(input), ['alpha'], input);
      assert.equal((await resolveRepo(root, input) as { name: string }).name, 'alpha', input);
    }
    assert.deepEqual(await folders('globex__shared'), ['globex__shared']);
  });

  it('takes a bare name held by two orgs as both in a list, and as ambiguous alone', async () => {
    assert.deepEqual(await folders('shared'), ['globex__shared', 'shared']);
    const single = await resolveRepo(root, 'shared') as { error: string };
    assert.match(single.error, /Ambiguous repo "shared"/);
    for (const named of ['acme/shared (folder shared)', 'globex/shared (folder globex__shared)']) assert.ok(single.error.includes(named), single.error);
  });

  it('reports unknown names beside known ones, and fails when none is known', async () => {
    const mixed = await resolveRepoFolders(root, ['alpha', 'alph']);
    assert.ok('folders' in mixed);
    assert.deepEqual(mixed.folders, ['alpha']);
    assert.deepEqual(mixed.missing, ['alph (unknown repo; close matches: alpha)']);
    assert.equal(mixed.unknown, 'Unknown repo "alph". Close matches: alpha.');
    const none = await resolveRepoFolders(root, ['alph']);
    assert.deepEqual(none, await resolveRepo(root, 'alph'));
  });

  it('matches the indexed names the same way without a clone root', async () => {
    const names = ['alpha', 'shared', 'globex__shared'];
    const pick = (input: string) => resolveIndexedRepos(names, [input]);
    assert.deepEqual((pick('ALPHA') as { folders: string[] }).folders, ['alpha']);
    assert.deepEqual((pick('shared') as { folders: string[] }).folders, ['shared', 'globex__shared']);
    assert.deepEqual((pick('globex/shared') as { folders: string[] }).folders, ['globex__shared']);
    assert.match((pick('alph') as { error: string }).error, /Unknown repo "alph"\. Close matches: alpha\./);
  });
});
