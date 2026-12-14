import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Repository, isValidRefName } from '../src/git/repo.js';
import { applyDelta } from '../src/git/pack.js';
import { Fixture, git, rng, isolatedGitEnv } from './helpers/git-fixture.js';

/**
 * Reads every object with `git cat-file --batch` and checks that Redline
 * returns the same type and bytes.
 * @param {Fixture} fx
 */
function assertAllObjectsMatch(fx) {
  const ids = fx.git(['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).split('\n').filter(Boolean);
  assert.ok(ids.length > 0);
  const batch = execFileSync('git', ['cat-file', '--batch'], {
    cwd: fx.dir,
    env: isolatedGitEnv(),
    input: ids.join('\n') + '\n',
    maxBuffer: 1 << 30,
  });
  const repo = Repository.open(fx.dir);
  let pos = 0;
  for (const id of ids) {
    const nl = batch.indexOf(0x0a, pos);
    const [oid, type, size] = batch.subarray(pos, nl).toString('latin1').split(' ');
    assert.equal(oid, id);
    const data = batch.subarray(nl + 1, nl + 1 + Number(size));
    pos = nl + 1 + Number(size) + 1;
    const obj = repo.readObject(id);
    assert.equal(obj.type, type, `type of ${id}`);
    assert.ok(obj.data.equals(data), `content of ${id}`);
  }
  assert.ok(repo.allObjectIds().size >= ids.length);
  return ids.length;
}

/**
 * Builds a history with many small edits to the same files, so that a repack
 * produces long delta chains, plus binary data and a large file.
 * @param {Fixture} fx
 */
function buildHistory(fx) {
  const random = rng(7);
  /** @type {string[]} */
  let lines = [];
  for (let i = 0; i < 400; i++) lines.push(`line ${i} ${'x'.repeat(i % 37)}`);
  const big = Buffer.alloc(300_000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 7)) & 0xff;
  for (let rev = 0; rev < 60; rev++) {
    const at = Math.floor(random() * lines.length);
    lines.splice(at, 1, `edited in revision ${rev}`, `added in revision ${rev}`);
    big[(rev * 4099) % big.length] ^= 0xff;
    fx.write({
      'src/main.txt': lines.join('\n') + '\n',
      [`notes/rev-${rev % 7}.md`]: `# Revision ${rev}\n`,
      'assets/blob.bin': big,
    });
    fx.commit(`revision ${rev}`);
  }
}

test('reads loose objects exactly like git cat-file', () => {
  const fx = new Fixture();
  try {
    buildHistory(fx);
    const count = assertAllObjectsMatch(fx);
    assert.ok(count > 100);
  } finally {
    fx.cleanup();
  }
});

test('reads packed objects with deep OFS_DELTA chains', () => {
  const fx = new Fixture();
  try {
    buildHistory(fx);
    fx.git(['repack', '-adq', '-f', '--depth=50', '--window=250']);
    const idx = readdirSync(join(fx.dir, '.git', 'objects', 'pack')).find((n) => n.endsWith('.idx'));
    const verify = fx.git(['verify-pack', '-v', join('.git', 'objects', 'pack', String(idx))]);
    const chains = [...verify.matchAll(/chain length = (\d+)/g)].map((m) => Number(m[1]));
    assert.ok(Math.max(...chains) >= 20, 'expected long delta chains');
    const packs = fx.git(['count-objects', '-v']);
    assert.match(packs, /packs: 1/);
    assert.match(packs, /count: 0/);
    assertAllObjectsMatch(fx);
  } finally {
    fx.cleanup();
  }
});

test('reads packs that use REF_DELTA bases', () => {
  const fx = new Fixture();
  try {
    buildHistory(fx);
    git(fx.dir, ['-c', 'repack.useDeltaBaseOffset=false', 'repack', '-adq', '-f', '--depth=20']);
    const pack = /** @type {import('../src/git/pack.js').Pack} */ (Repository.open(fx.dir).packs[0]);
    let refDeltas = 0;
    for (let i = 0; i < pack.index.count; i++) {
      if (pack.readEntryHeader(pack.index.offsetAt(i)).kind === 7) refDeltas++;
    }
    assert.ok(refDeltas > 10, `expected REF_DELTA entries, found ${refDeltas}`);
    assertAllObjectsMatch(fx);
  } finally {
    fx.cleanup();
  }
});

test('reads a mix of loose and packed objects across several packs', () => {
  const fx = new Fixture();
  try {
    fx.write({ 'a.txt': 'one\n' });
    fx.commit('one');
    fx.git(['repack', '-dq']);
    fx.write({ 'a.txt': 'one\ntwo\n' });
    fx.commit('two');
    fx.git(['repack', '-dq']);
    fx.write({ 'a.txt': 'one\ntwo\nthree\n' });
    fx.commit('three');
    assertAllObjectsMatch(fx);
  } finally {
    fx.cleanup();
  }
});

test('applyDelta handles the 0x10000 copy size and rejects bad deltas', () => {
  const base = Buffer.alloc(0x10000 + 5, 7);
  // base size, result size (0x10000), then a copy op with offset 0 and no size bytes.
  const delta = Buffer.from([0x85, 0x80, 0x04, 0x80, 0x80, 0x04, 0x80]);
  const out = applyDelta(base, delta);
  assert.equal(out.length, 0x10000);
  assert.ok(out.every((b) => b === 7));
  assert.throws(() => applyDelta(Buffer.alloc(3), Buffer.from([4, 1, 0])), /base size/);
  assert.throws(() => applyDelta(Buffer.alloc(1), Buffer.from([1, 1, 0])), /reserved/);
  assert.throws(() => applyDelta(Buffer.alloc(1), Buffer.from([1, 2, 0x91, 0, 2])), /out of range/);
});

test('resolves branches, tags, packed refs and HEAD like git rev-parse', () => {
  const fx = new Fixture();
  try {
    fx.write({ 'a.txt': 'a\n' });
    const first = fx.commit('first');
    fx.git(['tag', 'light']);
    fx.git(['tag', '-a', 'v1.0', '-m', 'release one']);
    fx.git(['checkout', '-qb', 'feature/deep/name']);
    fx.write({ 'b.txt': 'b\n' });
    const second = fx.commit('second');
    fx.git(['tag', '-a', 'v2.0', '-m', 'release two']);
    fx.git(['tag', '-a', 'v2.0-of-tag', '-m', 'tag of a tag', 'v2.0']);
    fx.git(['pack-refs', '--all']);
    fx.git(['checkout', '-q', 'main']);
    fx.write({ 'c.txt': 'c\n' });
    const third = fx.commit('third'); // loose refs/heads/main now overrides the packed one

    const repo = Repository.open(fx.dir);
    for (const rev of ['HEAD', 'main', 'refs/heads/main', 'feature/deep/name', 'light', 'v1.0', 'v2.0', 'v2.0-of-tag', 'refs/tags/v1.0', first]) {
      assert.equal(repo.resolveCommit(rev), fx.git(['rev-parse', `${rev}^{commit}`]), rev);
    }
    assert.equal(repo.resolveCommit('HEAD'), third);
    assert.equal(repo.resolveCommit('feature/deep/name'), second);
    assert.equal(repo.headTarget(), 'refs/heads/main');
    assert.deepEqual(repo.branches(), ['feature/deep/name', 'main']);

    const refs = repo.listRefs();
    const expected = fx.git(['for-each-ref', '--format=%(refname) %(objectname)']).split('\n');
    assert.deepEqual(refs.map((r) => `${r.name} ${r.oid}`), expected);
    const v1 = refs.find((r) => r.name === 'refs/tags/v1.0');
    assert.equal(v1?.peeled, first);
    const tagOfTag = refs.find((r) => r.name === 'refs/tags/v2.0-of-tag');
    assert.equal(tagOfTag?.peeled, second);

    assert.throws(() => repo.resolveCommit('nope'), /unknown revision/);
    assert.throws(() => repo.resolveCommit('../config'), /unknown revision/);
    const blob = fx.git(['rev-parse', 'HEAD:a.txt']);
    assert.throws(() => repo.resolveCommit(blob), /not a commit/);

    fx.git(['checkout', '-q', '--detach', first]);
    const detached = Repository.open(fx.dir);
    assert.equal(detached.headTarget(), null);
    assert.equal(detached.resolveCommit('HEAD'), first);
  } finally {
    fx.cleanup();
  }
});

test('opens bare repositories and linked worktrees', () => {
  const fx = new Fixture();
  try {
    fx.write({ 'a.txt': 'a\n' });
    const head = fx.commit('first');
    const bareDir = join(fx.root, 'clone.git');
    git(fx.root, ['clone', '-q', '--bare', fx.dir, bareDir]);
    assert.equal(Repository.open(bareDir).resolveCommit('main'), head);
    const wtDir = join(fx.root, 'wt');
    fx.git(['worktree', 'add', '-q', '-b', 'side', wtDir]);
    const wt = Repository.open(wtDir);
    assert.equal(wt.resolveCommit('main'), head);
    assert.equal(Repository.isRepository(fx.root), false);
  } finally {
    fx.cleanup();
  }
});

test('commit, tree and tag parsing', () => {
  const fx = new Fixture();
  try {
    fx.write({ 'dir/sub/x.txt': 'x\n', 'run.sh': '#!/bin/sh\n', 'café.md': 'é\n' });
    chmodSync(join(fx.dir, 'run.sh'), 0o755);
    const oid = fx.commit('Subject line\n\nBody with ünïcode.\n');
    const repo = Repository.open(fx.dir);
    const commit = repo.readCommit(oid);
    assert.equal(commit.tree, fx.git(['rev-parse', 'HEAD^{tree}']));
    assert.deepEqual(commit.parents, []);
    assert.equal(commit.author.name, 'Test Author');
    assert.equal(commit.author.email, 'author@example.com');
    assert.equal(commit.message, 'Subject line\n\nBody with ünïcode.\n');
    const entries = repo.readTree(commit.tree);
    const lsTree = fx.git(['ls-tree', '-z', 'HEAD']).split('\0').filter(Boolean);
    assert.equal(entries.length, lsTree.length);
    const run = entries.find((e) => e.name === 'run.sh');
    assert.equal(run?.mode, 0o100755);
    const entry = repo.lookupPath(commit.tree, 'dir/sub/x.txt');
    assert.equal(entry?.oid, fx.git(['rev-parse', 'HEAD:dir/sub/x.txt']));
    assert.equal(repo.lookupPath(commit.tree, 'dir/missing'), null);
    assert.equal(repo.lookupPath(commit.tree, 'run.sh/x'), null);
  } finally {
    fx.cleanup();
  }
});

test('merge bases match git merge-base --all on random histories', () => {
  for (let seed = 1; seed <= 6; seed++) {
    const fx = new Fixture();
    try {
      const random = rng(seed);
      /** @type {string[]} */
      const branches = ['main'];
      fx.write({ 'f.txt': 'start\n' });
      fx.commit('root');
      for (let step = 0; step < 40; step++) {
        const r = random();
        const current = /** @type {string} */ (branches[Math.floor(random() * branches.length)]);
        fx.git(['checkout', '-q', current]);
        if (r < 0.2 && branches.length < 6) {
          const name = `b${step}`;
          fx.git(['checkout', '-qb', name]);
          branches.push(name);
        } else if (r < 0.45 && branches.length > 1) {
          const other = /** @type {string} */ (branches[Math.floor(random() * branches.length)]);
          if (other !== current) {
            fx.git(['merge', '-q', '--no-ff', '-s', 'ours', '-m', `merge ${other}`, other]);
            continue;
          }
        }
        fx.write({ [`f${step % 5}.txt`]: `step ${step}\n` });
        fx.commit(`step ${step}`);
      }
      const repo = Repository.open(fx.dir);
      for (const a of branches) {
        for (const b of branches) {
          const expected = fx.git(['merge-base', '--all', a, b]).split('\n').filter(Boolean).sort();
          const actual = repo.mergeBases(repo.resolveCommit(a), repo.resolveCommit(b));
          assert.deepEqual(actual, expected, `seed ${seed}: ${a} vs ${b}`);
        }
      }
      for (const b of branches) {
        const expected = fx.git(['rev-list', '--max-count=15', b]).split('\n');
        assert.deepEqual(repo.log(repo.resolveCommit(b), 15).map((c) => c.oid), expected);
      }
    } finally {
      fx.cleanup();
    }
  }
});

test('ref name validation agrees with git check-ref-format', () => {
  const names = [
    'refs/heads/main', 'refs/heads/feature/x', 'refs/heads/a..b', 'refs/heads/.hidden', 'refs/heads/x.lock',
    'refs/heads/sp ace', 'refs/heads/tab\t', 'refs/heads/ti~lde', 'refs/heads/ca^ret', 'refs/heads/co:lon',
    'refs/heads/q?', 'refs/heads/st*r', 'refs/heads/br[acket', 'refs/heads/back\\slash', 'refs/heads/end.',
    'refs/heads/end/', 'refs/heads//double', 'refs/heads/at@{x}', 'refs/heads/ok@name', 'refs/heads/ünï',
    'refs/heads/-dash', 'refs/heads/a-b_c.d',
  ];
  for (const name of names) {
    let ok = true;
    try {
      execFileSync('git', ['check-ref-format', name], { env: isolatedGitEnv(), stdio: 'ignore' });
    } catch {
      ok = false;
    }
    assert.equal(isValidRefName(name), ok, name);
  }
});
