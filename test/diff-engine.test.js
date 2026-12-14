import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffRecords, splitRecords } from '../src/diff/xdiff.js';
import { countChanges, diffHunks, formatHunks } from '../src/diff/hunks.js';
import { isBinary, pathLabel, splitTypeChanges } from '../src/diff/patch.js';
import { rng } from './helpers/git-fixture.js';
import { generateLines, joinLines, mutateLines, pick } from './helpers/random-files.js';

/** @param {string} s */
const buf = (s) => Buffer.from(s, 'utf8');

test('splitRecords keeps newlines and a final unterminated line', () => {
  assert.deepEqual(splitRecords(buf('')).map(String), []);
  assert.deepEqual(splitRecords(buf('a\nb\n')).map(String), ['a\n', 'b\n']);
  assert.deepEqual(splitRecords(buf('a\nb')).map(String), ['a\n', 'b']);
  assert.deepEqual(splitRecords(buf('\n\n')).map(String), ['\n', '\n']);
});

test('the edit script always turns the old file into the new one', () => {
  const random = rng(42);
  for (let i = 0; i < 600; i++) {
    const style = pick(random, ['tiny', 'code', 'dups', 'blanks', 'mixed']);
    const a = generateLines(random, style);
    const b = mutateLines(random, a, style);
    const recs1 = splitRecords(buf(joinLines(a, random() < 0.8, false)));
    const recs2 = splitRecords(buf(joinLines(b, random() < 0.8, false)));
    for (const options of [{}, { minimal: true }, { indentHeuristic: false }]) {
      const script = diffRecords(recs1, recs2, options);
      /** @type {Buffer[]} */
      const rebuilt = [];
      let pos1 = 0;
      for (const ch of script) {
        assert.ok(ch.i1 >= pos1, 'changes are ordered');
        // Unchanged records between changes must be identical on both sides.
        for (; pos1 < ch.i1; pos1++) {
          const expect = recs2[rebuilt.length];
          assert.ok(expect && /** @type {Buffer} */ (recs1[pos1]).equals(expect), 'common records match');
          rebuilt.push(/** @type {Buffer} */ (recs1[pos1]));
        }
        assert.equal(rebuilt.length, ch.i2, 'new-file position lines up');
        for (let k = 0; k < ch.chg2; k++) rebuilt.push(/** @type {Buffer} */ (recs2[ch.i2 + k]));
        pos1 = ch.i1 + ch.chg1;
      }
      for (; pos1 < recs1.length; pos1++) rebuilt.push(/** @type {Buffer} */ (recs1[pos1]));
      assert.ok(Buffer.concat(rebuilt).equals(Buffer.concat(recs2)), `case ${i} rebuilds`);
    }
  }
});

test('identical inputs produce no hunks; empty to content and back', () => {
  assert.deepEqual(diffHunks(buf('a\nb\n'), buf('a\nb\n')), []);
  assert.equal(formatHunks(diffHunks(buf(''), buf('x\ny\n'))).toString(), '@@ -0,0 +1,2 @@\n+x\n+y\n');
  assert.equal(formatHunks(diffHunks(buf('x\n'), buf(''))).toString(), '@@ -1 +0,0 @@\n-x\n');
});

test('missing final newlines are marked like git', () => {
  const out = formatHunks(diffHunks(buf('a\nb'), buf('a\nb\n'))).toString();
  assert.equal(out, '@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n');
  const both = formatHunks(diffHunks(buf('a\nb'), buf('a\nc'))).toString();
  assert.equal(both, '@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n');
});

test('hunks merge when the gap is at most twice the context', () => {
  const base = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  /** @param {number[]} at */
  const edit = (at) => {
    const copy = [...base];
    for (const i of at) copy[i] = `changed ${i}`;
    return buf(copy.join('\n') + '\n');
  };
  const old = buf(base.join('\n') + '\n');
  assert.equal(diffHunks(old, edit([5, 12])).length, 1, 'gap of 6 merges');
  assert.equal(diffHunks(old, edit([5, 13])).length, 2, 'gap of 7 splits');
  assert.equal(diffHunks(old, edit([5, 13]), { interHunkContext: 1 }).length, 1);
  assert.equal(diffHunks(old, edit([5, 9]), { context: 1 }).length, 2);
});

test('function names come from the old file and carry over between hunks', () => {
  const lines = ['function first() {', ...Array.from({ length: 20 }, (_, i) => `  body ${i}`), '}'];
  const old = buf(lines.join('\n') + '\n');
  const changed = [...lines];
  changed[8] = '  edited 8';
  changed[18] = '  edited 18';
  const hunks = diffHunks(old, buf(changed.join('\n') + '\n'));
  assert.equal(hunks.length, 2);
  assert.equal(hunks[0]?.funcName.toString(), 'function first() {');
  // The second hunk's search stops where the first one's began, finds
  // nothing new, and reuses the previous name.
  assert.equal(hunks[1]?.funcName.toString(), 'function first() {');
  const long = buf(`$${'x'.repeat(100)}   \nkeep\nkeep\nkeep\nold\n`);
  const hunk = diffHunks(long, buf(`$${'x'.repeat(100)}   \nkeep\nkeep\nkeep\nnew\n`))[0];
  assert.equal(hunk?.funcName.length, 80, 'cut to 80 bytes');
  assert.equal(countChanges(diffHunks(old, buf(changed.join('\n') + '\n'))).additions, 2);
});

test('path labels are quoted like git core.quotePath', () => {
  const latin1 = (/** @type {string} */ s) => Buffer.from(s, 'utf8').toString('latin1');
  assert.equal(pathLabel('a/', 'src/x.js'), 'a/src/x.js');
  assert.equal(pathLabel('a/', latin1('café.md')), '"a/caf\\303\\251.md"');
  assert.equal(pathLabel('b/', 'tab\there'), '"b/tab\\there"');
  assert.equal(pathLabel('b/', 'q"uote\\'), '"b/q\\"uote\\\\"');
  assert.equal(pathLabel('a/', 'with space'), 'a/with space');
});

test('binary detection looks for NUL in the first 8000 bytes', () => {
  assert.equal(isBinary(buf('plain text')), false);
  assert.equal(isBinary(Buffer.from([65, 0, 66])), true);
  const late = Buffer.alloc(9000, 65);
  late[8500] = 0;
  assert.equal(isBinary(late), false);
});

test('type changes split into a deletion and a creation', () => {
  const pairs = splitTypeChanges([
    { path: 'l', oldMode: 0o100644, newMode: 0o120000, oldOid: 'a'.repeat(40), newOid: 'b'.repeat(40) },
    { path: 'm', oldMode: 0o100644, newMode: 0o100755, oldOid: 'a'.repeat(40), newOid: 'a'.repeat(40) },
  ]);
  assert.equal(pairs.length, 3);
  assert.equal(pairs[0]?.newMode, 0);
  assert.equal(pairs[1]?.oldMode, 0);
  assert.equal(pairs[2]?.path, 'm');
});
