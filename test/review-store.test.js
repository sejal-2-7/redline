import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReviewStore } from '../src/review/store.js';
import { reviewSummary, threads, canTransition } from '../src/review/model.js';

const PS = { headOid: 'b'.repeat(40), baseOid: 'a'.repeat(40), mergeBase: 'a'.repeat(40) };

/** @param {(store: ReviewStore, dir: string) => void} fn */
function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'redline-store-'));
  let t = Date.UTC(2026, 0, 1);
  try {
    fn(new ReviewStore(dir, { now: () => new Date((t += 1000)) }), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {ReviewStore} store */
function newChange(store) {
  return store.create({ repo: 'demo', title: '  Add tags  ', description: 'Why', baseRef: 'main', headRef: 'feature', author: 'Ana', patchSet: PS });
}

test('creates changes with increasing ids and reloads them from disk', () => {
  withStore((store, dir) => {
    const a = newChange(store);
    const b = newChange(store);
    assert.equal(a.id, 1);
    assert.equal(b.id, 2);
    assert.equal(a.title, 'Add tags');
    assert.equal(a.patchSets[0]?.number, 1);
    const reloaded = new ReviewStore(dir);
    assert.deepEqual(reloaded.list().map((c) => c.id), [2, 1]);
    assert.deepEqual(reloaded.get(1), store.get(1));
    assert.deepEqual(readdirSync(join(dir, 'changes')).sort(), ['1.json', '2.json'], 'no temporary files are left behind');
  });
});

test('validates titles, bodies and anchors', () => {
  withStore((store) => {
    assert.throws(() => store.create({ repo: 'demo', title: '   ', description: '', baseRef: 'main', headRef: 'f', author: 'A', patchSet: PS }), /title is required/);
    assert.throws(() => store.create({ repo: 'demo', title: 'x'.repeat(201), description: '', baseRef: 'main', headRef: 'f', author: 'A', patchSet: PS }), /too long/);
    assert.throws(() => store.create({ repo: 'demo', title: 7, description: '', baseRef: 'main', headRef: 'f', author: 'A', patchSet: PS }), /must be a string/);
    const change = newChange(store);
    const base = { patchSet: 1, path: 'a.js', side: 'new', line: 3, body: 'Looks off', author: 'Ben' };
    assert.throws(() => store.addComment(change.id, { ...base, body: '' }), /body is required/);
    assert.throws(() => store.addComment(change.id, { ...base, body: 'x'.repeat(10_001) }), /too long/);
    assert.throws(() => store.addComment(change.id, { ...base, side: 'left' }), /side must be/);
    assert.throws(() => store.addComment(change.id, { ...base, line: 0 }), /positive whole number/);
    assert.throws(() => store.addComment(change.id, { ...base, line: 1.5 }), /positive whole number/);
    assert.throws(() => store.addComment(change.id, { ...base, patchSet: 2 }), /does not exist/);
    assert.throws(() => store.addComment(change.id, { ...base, parentId: 'c99' }), /does not exist/);
    assert.throws(() => store.get(99), /not found/);
  });
});

test('threads, replies, resolution and edits', () => {
  withStore((store) => {
    const change = newChange(store);
    const root = store.addComment(change.id, { patchSet: 1, path: 'a.js', side: 'old', line: 2, body: 'Why remove this?', author: 'Ben' });
    const reply = store.addComment(change.id, { parentId: root.id, body: 'It was unused.', author: 'Ana' });
    assert.equal(reply.path, 'a.js');
    assert.equal(reply.side, 'old');
    assert.equal(reply.line, 2);
    assert.throws(() => store.addComment(change.id, { parentId: reply.id, body: 'nested', author: 'Ben' }), /first comment of a thread/);
    assert.throws(() => store.updateComment(change.id, reply.id, { resolved: true, author: 'Ana' }), /only a thread/);
    assert.throws(() => store.updateComment(change.id, root.id, { body: 'edit', author: 'Ana' }), /only the author/);
    store.updateComment(change.id, root.id, { body: 'Why remove this line?', author: 'Ben' });
    assert.equal(reviewSummary(store.get(change.id)).openThreads, 1);
    const edited = store.get(change.id).comments[0];
    assert.notEqual(edited?.updatedAt, edited?.createdAt, 'a text edit is recorded');
    const reply2 = store.updateComment(change.id, reply.id, { body: 'It was unused, see #12.', author: 'Ana' });
    assert.equal(reply2.body, 'It was unused, see #12.');
    const before = store.get(change.id).comments[0]?.updatedAt;
    store.updateComment(change.id, root.id, { resolved: true, author: 'Ana' });
    assert.equal(store.get(change.id).comments[0]?.updatedAt, before, 'resolving is not an edit');
    const t = threads(store.get(change.id));
    assert.equal(t.length, 1);
    assert.equal(t[0]?.replies.length, 1);
    assert.equal(t[0]?.root.body, 'Why remove this line?');
    assert.equal(reviewSummary(store.get(change.id)).openThreads, 0);
  });
});

test('review verdicts apply to the latest patch set only', () => {
  withStore((store) => {
    const change = newChange(store);
    assert.equal(reviewSummary(store.get(change.id)).state, 'pending');
    store.addReview(change.id, { patchSet: 1, verdict: 'request_changes', body: 'Needs tests', author: 'Ben' });
    store.addReview(change.id, { patchSet: 1, verdict: 'approve', author: 'Cleo' });
    assert.equal(reviewSummary(store.get(change.id)).state, 'changes_requested');
    store.addReview(change.id, { patchSet: 1, verdict: 'approve', author: 'Ben' });
    assert.equal(reviewSummary(store.get(change.id)).state, 'approved');
    assert.throws(() => store.addReview(change.id, { patchSet: 1, verdict: 'comment', body: ' ', author: 'Ben' }), /needs some text/);
    assert.throws(() => store.addReview(change.id, { patchSet: 1, verdict: 'lgtm', author: 'Ben' }), /verdict must be/);

    assert.throws(() => store.addPatchSet(change.id, PS), /have not moved/);
    store.addPatchSet(change.id, { ...PS, headOid: 'c'.repeat(40) });
    assert.equal(reviewSummary(store.get(change.id)).state, 'pending', 'a new patch set resets verdicts');
    assert.throws(() => store.addReview(change.id, { patchSet: 1, verdict: 'approve', author: 'Ben' }), /latest patch set/);
  });
});

test('status transitions', () => {
  withStore((store) => {
    const change = newChange(store);
    assert.equal(canTransition('open', 'merged'), true);
    assert.equal(canTransition('merged', 'open'), false);
    store.setStatus(change.id, 'abandoned');
    assert.throws(() => store.addComment(change.id, { patchSet: 1, path: 'a', side: 'new', line: 1, body: 'x', author: 'A' }), /is abandoned/);
    assert.throws(() => store.addReview(change.id, { patchSet: 1, verdict: 'approve', author: 'A' }), /is abandoned/);
    assert.throws(() => store.setStatus(change.id, 'merged'), /cannot become merged/);
    store.setStatus(change.id, 'open');
    store.setStatus(change.id, 'merged');
    assert.throws(() => store.setStatus(change.id, 'open'), /cannot become open/);
    assert.throws(() => store.setStatus(change.id, 'deleted'), /status must be/);
    assert.deepEqual(store.list({ status: 'merged' }).map((c) => c.id), [change.id]);
    assert.deepEqual(store.list({ repo: 'other' }), []);
  });
});
