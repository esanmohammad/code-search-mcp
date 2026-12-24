/** leaseRefTargets (tools/files.ts) over a scripted ref store. */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { RefError, type RefLease, type RefRequest, type RefTarget } from '../ref-cache.js';
import { leaseRefTargets, setRefStore } from '../tools/files.js';

const at = (folder: string, commit: string): RefTarget => ({ kind: 'default', folder, commit });
const tree = (folder: string, commit: string): RefTarget => ({ kind: 'tree', folder, commit, dir: `/refs/${folder}`, zoektFolder: `z-${folder}` });

/** Answers by folder; counts releases. */
function script(answer: (req: RefRequest) => RefTarget | RefError): { requests: RefRequest[]; released: () => number } {
  const requests: RefRequest[] = [];
  let released = 0;
  setRefStore({
    async acquire(req): Promise<RefLease> {
      requests.push(req);
      const a = answer(req);
      if (a instanceof RefError) throw a;
      return { target: a, release: () => { released++; } };
    },
  });
  return { requests, released: () => released };
}

describe('leaseRefTargets', () => {
  after(() => setRefStore(null));

  it('keeps default-branch folders as they are and notes a folder without the ref', async () => {
    const s = script((r) => (r.folder === 'beta' ? new RefError('unknown_ref', 'no') : at(r.folder, 'aaa')));
    const r = await leaseRefTargets('/root', ['alpha', 'beta'], 'main');
    assert.equal(r.onRefs, false);
    assert.deepEqual(r.targets, [{ folder: 'alpha', target: at('alpha', 'aaa') }]);
    assert.deepEqual([...r.refNotes], ['ref "main" is the default branch of alpha: served at the indexed commit aaa.']);
    assert.deepEqual(r.notes, [...r.refNotes, 'beta has no branch, tag or commit "main" (GitHub): not searched.']);
    assert.equal(r.zoektOf.size + r.folderOf.size, 0);
    assert.equal(r.leases.length, 1);
    assert.equal(s.released(), 0, 'the caller releases');
  });

  it('with one checkout, searches default-branch folders as checkouts too and drops a clone with no commit', async () => {
    const s = script((r) => {
      if (r.folder === 'alpha') return tree('alpha', 'bbb');
      if (r.folder === 'empty') return at('empty', '');
      return r.tree ? tree(r.folder, r.ref) : at(r.folder, 'ccc');
    });
    const r = await leaseRefTargets('/root', ['alpha', 'beta', 'empty'], 'dev');
    assert.equal(r.onRefs, true);
    assert.deepEqual(r.targets.map((t) => [t.folder, t.target.kind, t.target.commit]), [['alpha', 'tree', 'bbb'], ['beta', 'tree', 'ccc']]);
    assert.deepEqual([...r.zoektOf], [['alpha', 'z-alpha'], ['beta', 'z-beta']]);
    assert.deepEqual([...r.folderOf], [['z-alpha', 'alpha'], ['z-beta', 'beta']]);
    assert.equal(r.notes.length, 3);
    assert.match(r.notes[1], /^ref "dev" is the default branch of beta: served at the indexed commit ccc\.$/);
    assert.deepEqual(s.requests.filter((q) => q.tree).map((q) => [q.folder, q.ref]), [['beta', 'ccc']]);
    assert.equal(r.leases.length, 4);
  });

  for (const [when, failing] of [['the first pass', (r: RefRequest) => r.folder === 'beta'], ['the checkout pass', (r: RefRequest) => r.tree === true]] as const) {
    it(`releases every lease and throws when ${when} fails`, async () => {
      const s = script((r) => (failing(r) ? new RefError('fetch_failed', 'boom') : r.folder === 'alpha' ? tree('alpha', 'bbb') : at(r.folder, 'ccc')));
      await assert.rejects(leaseRefTargets('/root', ['alpha', 'beta'], 'dev'), { code: 'fetch_failed' });
      assert.equal(s.released(), s.requests.length - 1);
    });
  }
});
