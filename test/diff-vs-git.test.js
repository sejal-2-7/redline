// Differential test: Redline's patch output must be byte-identical to
// `git diff --no-renames --full-index A B` for randomly generated changes.
// (Rename detection is a roadmap milestone; until then Redline matches git
// with renames turned off.)
//
// REDLINE_DIFF_CASES sets how many random file pairs to check (default 1500,
// `npm run test:diff-long` runs 20,000). REDLINE_DIFF_SEED changes the seeds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Repository } from '../src/git/repo.js';
import { diffTrees } from '../src/diff/tree-diff.js';
import { formatPatch } from '../src/diff/patch.js';
import { Fixture, rng } from './helpers/git-fixture.js';
import { generateLines, int, joinLines, mutateLines, pick } from './helpers/random-files.js';

const TOTAL = Number(process.env['REDLINE_DIFF_CASES'] ?? 1500);
const SEED = Number(process.env['REDLINE_DIFF_SEED'] ?? 1);
const BATCH = 250;
const STYLES = ['tiny', 'code', 'slides', 'slides', 'dups', 'mixed', 'blanks', 'big'];

/**
 * Each variant pairs git's command-line options with Redline's options.
 * @type {Array<{ name: string, args: string[], options: import('../src/diff/patch.js').PatchOptions }>}
 */
const VARIANTS = [
  { name: 'default', args: [], options: {} },
  { name: 'minimal', args: ['--minimal'], options: { minimal: true } },
  { name: 'no-indent-heuristic', args: ['--no-indent-heuristic'], options: { indentHeuristic: false } },
  { name: 'U1', args: ['-U1'], options: { context: 1 } },
  { name: 'U8', args: ['-U8'], options: { context: 8 } },
];

/**
 * @param {string} dir
 * @param {Record<string, string | Buffer>} files
 */
function writeTree(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

/**
 * Splits a patch into per-file sections so a mismatch can be reported briefly.
 * @param {Buffer} patch
 */
function sections(patch) {
  return patch.toString('latin1').split(/(?=^diff --git )/m);
}

/**
 * @param {number} seed
 * @param {number} count
 * @param {(typeof VARIANTS)[number]} variant
 */
function runBatch(seed, count, variant) {
  const random = rng(seed);
  const fx = new Fixture();
  try {
    /** @type {Record<string, string | Buffer>} */
    const before = {};
    /** @type {Record<string, string | Buffer>} */
    const after = {};
    for (let i = 0; i < count; i++) {
      const style = pick(random, STYLES);
      const name = `d${i % 7}/case-${i}-${style}.txt`;
      const lines = generateLines(random, style);
      const mutated = random() < 0.05 ? lines : mutateLines(random, lines, style);
      const crlf = random() < 0.05;
      const r = random();
      if (r < 0.04) {
        after[name] = joinLines(mutated, true, crlf);
      } else if (r < 0.08) {
        before[name] = joinLines(lines, true, crlf);
      } else {
        before[name] = joinLines(lines, random() < 0.85, crlf);
        after[name] = joinLines(mutated, random() < 0.85, crlf);
      }
    }
    // Names that need quoting or a trailing tab, and other special cases.
    const special = ['dir with space/file name.txt', 'café/ünï.txt', 'quote"d.txt', 'back\\slash.txt', 'tab\tname.txt'];
    for (const name of special) {
      before[name] = `first ${name}\nsecond\n`;
      after[name] = `first ${name}\nsecond changed\nthird\n`;
    }
    before['image.bin'] = Buffer.from([1, 2, 0, 3, int(random, 255)]);
    after['image.bin'] = Buffer.from([1, 2, 0, 4, 5]);
    after['added.bin'] = Buffer.from([0, 0, 0]);
    after['empty-new.txt'] = '';
    before['gone/dir/file.txt'] = 'bye\n';
    before['swap'] = 'a file that becomes a directory\n';
    after['swap/inner.txt'] = 'now a directory\n';
    before['run.sh'] = '#!/bin/sh\necho hi\n';
    after['run.sh'] = '#!/bin/sh\necho hi\n';
    before['tool.sh'] = '#!/bin/sh\necho one\n';
    after['tool.sh'] = '#!/bin/sh\necho two\n';
    before['becomes-link'] = 'plain file\n';

    writeTree(fx.dir, before);
    symlinkSync('target-one', join(fx.dir, 'link'));
    chmodSync(join(fx.dir, 'tool.sh'), 0o644);
    const a = fx.commit('before');

    for (const path of Object.keys(before)) rmSync(join(fx.dir, path), { force: true, recursive: true });
    rmSync(join(fx.dir, 'gone'), { recursive: true, force: true });
    rmSync(join(fx.dir, 'link'));
    writeTree(fx.dir, after);
    symlinkSync('target-two', join(fx.dir, 'link'));
    symlinkSync('somewhere/else', join(fx.dir, 'becomes-link'));
    chmodSync(join(fx.dir, 'run.sh'), 0o755);
    chmodSync(join(fx.dir, 'tool.sh'), 0o755);
    const b = fx.commit('after');

    const expected = fx.gitRaw(['diff', '--no-renames', '--full-index', ...variant.args, a, b]);
    const repo = Repository.open(fx.dir);
    const pairs = diffTrees(repo, repo.readCommit(a).tree, repo.readCommit(b).tree);
    const actual = formatPatch(repo, pairs, { fullIndex: true, ...variant.options });
    if (!actual.equals(expected)) {
      const exp = sections(expected);
      const act = sections(actual);
      for (let i = 0; i < Math.max(exp.length, act.length); i++) {
        if (exp[i] !== act[i]) {
          assert.equal(act[i], exp[i], `seed ${seed}, variant ${variant.name}: first differing file section`);
        }
      }
      assert.fail('patches differ');
    }
    return pairs.length;
  } finally {
    fx.cleanup();
  }
}

test(`patch output is byte-identical to git diff (${TOTAL} random file pairs)`, () => {
  let checked = 0;
  for (let batch = 0; batch * BATCH < TOTAL; batch++) {
    const count = Math.min(BATCH, TOTAL - batch * BATCH);
    const variant = /** @type {(typeof VARIANTS)[number]} */ (VARIANTS[batch % VARIANTS.length]);
    checked += runBatch(SEED * 100_003 + batch, count, variant);
  }
  assert.ok(checked >= TOTAL * 0.9);
});

test('very large files reach git\'s snake-sampling heuristic and still match', () => {
  // The heuristic in xdl_split only runs once the edit cost passes 256 while
  // the cost limit is higher still, which needs files of ~33,000+ lines.
  const random = rng(SEED * 7919);
  const fx = new Fixture();
  try {
    /** @type {Record<string, string>} */
    const before = {};
    /** @type {Record<string, string>} */
    const after = {};
    for (let f = 0; f < 3; f++) {
      const n = 36_000 + int(random, 8000);
      /** @type {string[]} */
      const lines = [];
      for (let i = 0; i < n; i++) lines.push(random() < 0.08 ? '' : `entry ${f}-${i} ${int(random, 1e6)}`);
      // Swapping neighbouring blocks keeps every line matchable on both
      // sides (unique new lines would simply be discarded by xdiff), which
      // forces a real search with a high edit cost and long snakes between.
      const out = [...lines];
      for (let i = 0; i + 6 < out.length; i++) {
        if (random() < 0.05) {
          const len = 1 + int(random, 3);
          const first = out.slice(i, i + len);
          const second = out.slice(i + len, i + 2 * len);
          out.splice(i, 2 * len, ...second, ...first);
          i += 2 * len;
        }
      }
      before[`huge-${f}.txt`] = lines.join('\n') + '\n';
      after[`huge-${f}.txt`] = out.join('\n') + '\n';
    }
    writeTree(fx.dir, before);
    const a = fx.commit('before');
    writeTree(fx.dir, after);
    const b = fx.commit('after');
    const repo = Repository.open(fx.dir);
    const pairs = diffTrees(repo, repo.readCommit(a).tree, repo.readCommit(b).tree);
    for (const variant of [VARIANTS[0], VARIANTS[2]]) {
      const v = /** @type {(typeof VARIANTS)[number]} */ (variant);
      const expected = fx.gitRaw(['diff', '--no-renames', '--full-index', ...v.args, a, b]);
      const actual = formatPatch(repo, pairs, { fullIndex: true, ...v.options });
      assert.ok(actual.equals(expected), `variant ${v.name} differs from git`);
    }
  } finally {
    fx.cleanup();
  }
});
