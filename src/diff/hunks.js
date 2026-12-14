// Turns an edit script into hunks with context, the way xdiff's
// xdl_emit_diff does, including git's default "function name" in the
// hunk header.
import { diffRecords, splitRecords } from './xdiff.js';

/**
 * @typedef {object} DiffLine
 * @property {' ' | '-' | '+'} kind
 * @property {number | null} oldNo   1-based line number in the old file
 * @property {number | null} newNo   1-based line number in the new file
 * @property {Buffer} content        the record, including its newline if any
 */

/**
 * @typedef {object} Hunk
 * @property {number} oldStart  as printed in the header
 * @property {number} oldCount
 * @property {number} newStart
 * @property {number} newCount
 * @property {Buffer} funcName  text after the second "@@" (may be empty)
 * @property {DiffLine[]} lines
 */

/**
 * @typedef {object} HunkOptions
 * @property {number} [context]           lines of context (default 3)
 * @property {number} [interHunkContext]  like --inter-hunk-context (default 0)
 * @property {boolean} [minimal]
 * @property {boolean} [indentHeuristic]
 */

const FUNC_LINE_MAX = 80;

/**
 * xdiff's default function-name matcher: a line starting with a letter,
 * "_" or "$", cut to 80 bytes with trailing whitespace removed.
 * @param {Buffer} rec
 * @returns {Buffer | null}
 */
function defaultFuncName(rec) {
  if (rec.length === 0) return null;
  const c = /** @type {number} */ (rec[0]);
  const isAlpha = (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
  if (!isAlpha && c !== 0x5f && c !== 0x24) return null;
  let len = Math.min(rec.length, FUNC_LINE_MAX);
  while (len > 0) {
    const t = /** @type {number} */ (rec[len - 1]);
    if (t === 0x20 || (t >= 0x09 && t <= 0x0d)) len--;
    else break;
  }
  return rec.subarray(0, len);
}

/**
 * Diffs two buffers and returns hunks.
 * @param {Buffer} oldBuf
 * @param {Buffer} newBuf
 * @param {HunkOptions} [options]
 * @returns {Hunk[]}
 */
export function diffHunks(oldBuf, newBuf, options = {}) {
  const recs1 = splitRecords(oldBuf);
  const recs2 = splitRecords(newBuf);
  const script = diffRecords(recs1, recs2, options);
  return emitHunks(recs1, recs2, script, options);
}

/**
 * @param {Buffer[]} recs1
 * @param {Buffer[]} recs2
 * @param {import('./xdiff.js').Change[]} script
 * @param {HunkOptions} options
 * @returns {Hunk[]}
 */
export function emitHunks(recs1, recs2, script, options = {}) {
  const ctxlen = options.context ?? 3;
  const maxCommon = 2 * ctxlen + (options.interHunkContext ?? 0);
  /** @type {Hunk[]} */
  const hunks = [];
  let funcLinePrev = -1;
  /** @type {Buffer} */
  let funcName = Buffer.alloc(0);

  let first = 0;
  while (first < script.length) {
    // xdl_get_hunk: extend the hunk while the gap between changes is small.
    let last = first;
    while (last + 1 < script.length) {
      const prev = /** @type {import('./xdiff.js').Change} */ (script[last]);
      const next = /** @type {import('./xdiff.js').Change} */ (script[last + 1]);
      if (next.i1 - (prev.i1 + prev.chg1) > maxCommon) break;
      last++;
    }
    const xch = /** @type {import('./xdiff.js').Change} */ (script[first]);
    const xche = /** @type {import('./xdiff.js').Change} */ (script[last]);

    let s1 = Math.max(xch.i1 - ctxlen, 0);
    let s2 = Math.max(xch.i2 - ctxlen, 0);
    let lctx = ctxlen;
    lctx = Math.min(lctx, recs1.length - (xche.i1 + xche.chg1));
    lctx = Math.min(lctx, recs2.length - (xche.i2 + xche.chg2));
    const e1 = xche.i1 + xche.chg1 + lctx;
    const e2 = xche.i2 + xche.chg2 + lctx;

    // get_func_line searches backwards in the old file, but never past the
    // line already examined for the previous hunk; if nothing is found the
    // previous hunk's function name carries over.
    for (let l = s1 - 1; l !== funcLinePrev && l >= 0 && l < recs1.length; l--) {
      const name = defaultFuncName(/** @type {Buffer} */ (recs1[l]));
      if (name) {
        funcName = name;
        break;
      }
    }
    funcLinePrev = s1 - 1;

    /** @type {DiffLine[]} */
    const lines = [];
    const hunk = {
      oldStart: e1 - s1 ? s1 + 1 : s1,
      oldCount: e1 - s1,
      newStart: e2 - s2 ? s2 + 1 : s2,
      newCount: e2 - s2,
      funcName,
      lines,
    };
    // Context lines are taken from the new file, as xdiff does.
    /** @param {number} a @param {number} b */
    const context = (a, b) => {
      lines.push({ kind: ' ', oldNo: a + 1, newNo: b + 1, content: /** @type {Buffer} */ (recs2[b]) });
    };
    for (; s2 < xch.i2; s2++, s1++) context(s1, s2);
    for (let k = first; k <= last; k++) {
      const ch = /** @type {import('./xdiff.js').Change} */ (script[k]);
      for (; s1 < ch.i1 && s2 < ch.i2; s1++, s2++) context(s1, s2);
      for (s1 = ch.i1; s1 < ch.i1 + ch.chg1; s1++) {
        lines.push({ kind: '-', oldNo: s1 + 1, newNo: null, content: /** @type {Buffer} */ (recs1[s1]) });
      }
      for (s2 = ch.i2; s2 < ch.i2 + ch.chg2; s2++) {
        lines.push({ kind: '+', oldNo: null, newNo: s2 + 1, content: /** @type {Buffer} */ (recs2[s2]) });
      }
      s1 = ch.i1 + ch.chg1;
      s2 = ch.i2 + ch.chg2;
    }
    for (; s2 < e2; s1++, s2++) context(s1, s2);
    hunks.push(hunk);
    first = last + 1;
  }
  return hunks;
}

/**
 * Formats hunks as the body of a unified diff.
 * @param {Hunk[]} hunks
 * @returns {Buffer}
 */
export function formatHunks(hunks) {
  /** @type {Buffer[]} */
  const parts = [];
  const noNewline = Buffer.from('\n\\ No newline at end of file\n');
  for (const h of hunks) {
    let header = `@@ -${h.oldStart}`;
    if (h.oldCount !== 1) header += `,${h.oldCount}`;
    header += ` +${h.newStart}`;
    if (h.newCount !== 1) header += `,${h.newCount}`;
    header += ' @@';
    parts.push(Buffer.from(header, 'latin1'));
    if (h.funcName.length > 0) parts.push(Buffer.from(' '), h.funcName);
    parts.push(Buffer.from('\n'));
    for (const line of h.lines) {
      parts.push(Buffer.from(line.kind), line.content);
      if (line.content.length > 0 && line.content[line.content.length - 1] !== 0x0a) parts.push(noNewline);
    }
  }
  return Buffer.concat(parts);
}

/**
 * Counts added and removed lines in a list of hunks.
 * @param {Hunk[]} hunks
 */
export function countChanges(hunks) {
  let additions = 0;
  let deletions = 0;
  for (const h of hunks) {
    for (const line of h.lines) {
      if (line.kind === '+') additions++;
      else if (line.kind === '-') deletions++;
    }
  }
  return { additions, deletions };
}
