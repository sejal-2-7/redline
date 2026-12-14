// Builds file diffs from tree comparisons: git's patch text format (for
// export and for checking against `git diff`) and a structured form for
// the review UI.
import { MODE_GITLINK, NULL_OID, S_IFMT, bytesToDisplay, formatMode } from '../git/objects.js';
import { countChanges, diffHunks, formatHunks } from './hunks.js';

/** @typedef {import('./tree-diff.js').FilePair} FilePair */
/** @typedef {import('./hunks.js').Hunk} Hunk */

/**
 * @typedef {object} PatchOptions
 * @property {boolean} [fullIndex]       print full object ids on index lines
 * @property {number} [abbrev]           abbreviation length otherwise (default 7)
 * @property {number} [context]
 * @property {boolean} [minimal]
 * @property {boolean} [indentHeuristic]
 */

/** Bytes git inspects when deciding whether content is binary. */
const FIRST_FEW_BYTES = 8000;

/** @param {Buffer} buf */
export function isBinary(buf) {
  const n = Math.min(buf.length, FIRST_FEW_BYTES);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** @type {Record<number, string>} */
const NAMED_ESCAPES = { 7: 'a', 8: 'b', 9: 't', 10: 'n', 11: 'v', 12: 'f', 13: 'r', 0x22: '"', 0x5c: '\\' };

/**
 * Git's quote_c_style with core.quotePath=true (the default).
 * @param {string} bytes  latin1 byte string
 */
function needsQuote(bytes) {
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes.charCodeAt(i);
    if (c < 0x20 || c === 0x22 || c === 0x5c || c >= 0x7f) return true;
  }
  return false;
}

/** @param {string} bytes */
function escapeBytes(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes.charCodeAt(i);
    const named = NAMED_ESCAPES[c];
    if (named) out += '\\' + named;
    else if (c < 0x20 || c >= 0x7f) out += '\\' + c.toString(8).padStart(3, '0');
    else out += bytes[i];
  }
  return out;
}

/**
 * A prefixed path label such as a/src/x.js, quoted when necessary.
 * @param {string} prefix
 * @param {string} path  latin1 byte string
 */
export function pathLabel(prefix, path) {
  return needsQuote(path) ? `"${prefix}${escapeBytes(path)}"` : prefix + path;
}

/**
 * Splits pairs whose file type changes (file to symlink, for example) into a
 * deletion and a creation, as git does when printing patches.
 * @param {FilePair[]} pairs
 * @returns {FilePair[]}
 */
export function splitTypeChanges(pairs) {
  /** @type {FilePair[]} */
  const out = [];
  for (const p of pairs) {
    if (p.oldMode && p.newMode && (p.oldMode & S_IFMT) !== (p.newMode & S_IFMT)) {
      out.push({ path: p.path, oldMode: p.oldMode, newMode: 0, oldOid: p.oldOid, newOid: NULL_OID });
      out.push({ path: p.path, oldMode: 0, newMode: p.newMode, oldOid: NULL_OID, newOid: p.newOid });
    } else {
      out.push(p);
    }
  }
  return out;
}

/**
 * Content of one side of a pair, as git feeds it to the diff.
 * @param {import('../git/repo.js').Repository} repo
 * @param {number} mode
 * @param {string} oid
 */
export function sideContent(repo, mode, oid) {
  if (!mode) return Buffer.alloc(0);
  if ((mode & S_IFMT) === MODE_GITLINK) return Buffer.from(`Subproject commit ${oid}\n`);
  return repo.readBlob(oid);
}

/**
 * @typedef {object} FileDiff
 * @property {FilePair} pair
 * @property {'added' | 'deleted' | 'modified' | 'mode'} status
 * @property {boolean} binary
 * @property {Hunk[]} hunks
 * @property {number} additions
 * @property {number} deletions
 * @property {number} newLines   lines in the new version (0 for binary files)
 */

/** @param {Buffer} buf */
function lineCount(buf) {
  let n = 0;
  for (let i = buf.indexOf(0x0a); i >= 0; i = buf.indexOf(0x0a, i + 1)) n++;
  return buf.length > 0 && buf[buf.length - 1] !== 0x0a ? n + 1 : n;
}

/**
 * Diffs one file pair (which must not change file type).
 * @param {import('../git/repo.js').Repository} repo
 * @param {FilePair} pair
 * @param {PatchOptions} [options]
 * @returns {FileDiff}
 */
export function diffFilePair(repo, pair, options = {}) {
  const status = !pair.oldMode ? 'added' : !pair.newMode ? 'deleted' : pair.oldOid === pair.newOid ? 'mode' : 'modified';
  if (pair.oldOid === pair.newOid) return { pair, status, binary: false, hunks: [], additions: 0, deletions: 0, newLines: 0 };
  const oldBuf = sideContent(repo, pair.oldMode, pair.oldOid);
  const newBuf = sideContent(repo, pair.newMode, pair.newOid);
  if (isBinary(oldBuf) || isBinary(newBuf)) {
    return { pair, status, binary: true, hunks: [], additions: 0, deletions: 0, newLines: 0 };
  }
  const hunks = diffHunks(oldBuf, newBuf, options);
  return { pair, status, binary: false, hunks, ...countChanges(hunks), newLines: lineCount(newBuf) };
}

/**
 * Formats one file diff as git's patch text.
 * @param {FileDiff} fd
 * @param {PatchOptions} [options]
 * @returns {Buffer}
 */
export function formatFileDiff(fd, options = {}) {
  const { pair } = fd;
  const abbrev = options.fullIndex ? 40 : (options.abbrev ?? 7);
  const a = pathLabel('a/', pair.path);
  const b = pathLabel('b/', pair.path);
  const lblOld = pair.oldMode ? a : '/dev/null';
  const lblNew = pair.newMode ? b : '/dev/null';
  let header = `diff --git ${a} ${b}\n`;
  const index =
    pair.oldOid !== pair.newOid
      ? `index ${pair.oldOid.slice(0, abbrev)}..${pair.newOid.slice(0, abbrev)}${pair.oldMode === pair.newMode ? ' ' + formatMode(pair.oldMode) : ''}\n`
      : '';
  if (!pair.oldMode) {
    header += `new file mode ${formatMode(pair.newMode)}\n${index}`;
  } else if (!pair.newMode) {
    header += `deleted file mode ${formatMode(pair.oldMode)}\n${index}`;
  } else {
    if (pair.oldMode !== pair.newMode) {
      header += `old mode ${formatMode(pair.oldMode)}\nnew mode ${formatMode(pair.newMode)}\n`;
    }
    header += index;
  }
  if (fd.binary) {
    header += `Binary files ${lblOld} and ${lblNew} differ\n`;
    return Buffer.from(header, 'latin1');
  }
  if (fd.hunks.length === 0) return Buffer.from(header, 'latin1');
  // GNU diff compatibility: git adds a tab after a label containing a space.
  header += `--- ${lblOld}${lblOld.includes(' ') ? '\t' : ''}\n`;
  header += `+++ ${lblNew}${lblNew.includes(' ') ? '\t' : ''}\n`;
  return Buffer.concat([Buffer.from(header, 'latin1'), formatHunks(fd.hunks)]);
}

/**
 * Produces the full patch between two trees, byte-for-byte like
 * `git diff <old> <new>` with default settings.
 * @param {import('../git/repo.js').Repository} repo
 * @param {FilePair[]} pairs  from diffTrees
 * @param {PatchOptions} [options]
 * @returns {Buffer}
 */
export function formatPatch(repo, pairs, options = {}) {
  const parts = splitTypeChanges(pairs).map((p) => formatFileDiff(diffFilePair(repo, p, options), options));
  return Buffer.concat(parts);
}

/**
 * A JSON-friendly view of a file diff for the review UI.
 * @param {FileDiff} fd
 */
export function fileDiffToJson(fd) {
  return {
    path: bytesToDisplay(fd.pair.path),
    status: fd.status,
    oldMode: fd.pair.oldMode ? formatMode(fd.pair.oldMode) : null,
    newMode: fd.pair.newMode ? formatMode(fd.pair.newMode) : null,
    oldOid: fd.pair.oldOid,
    newOid: fd.pair.newOid,
    binary: fd.binary,
    additions: fd.additions,
    deletions: fd.deletions,
    newLines: fd.newLines,
    hunks: fd.hunks.map((h) => ({
      oldStart: h.oldStart,
      oldCount: h.oldCount,
      newStart: h.newStart,
      newCount: h.newCount,
      header: h.funcName.toString('utf8'),
      lines: h.lines.map((l) => {
        const endsWithNewline = l.content.length > 0 && l.content[l.content.length - 1] === 0x0a;
        return {
          kind: l.kind,
          oldNo: l.oldNo,
          newNo: l.newNo,
          text: l.content.subarray(0, endsWithNewline ? l.content.length - 1 : l.content.length).toString('utf8'),
          noNewline: !endsWithNewline,
        };
      }),
    })),
  };
}
