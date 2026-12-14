// A line diff that makes the same choices as git's xdiff (the default
// "myers" algorithm): the same record classification and discarding of
// unmatchable lines, the same divide-and-conquer search with its cost
// heuristics, and the same post-processing that slides change groups and
// applies the indent heuristic. Matching git exactly matters because reviewers
// compare what Redline shows with what `git diff` prints.

/**
 * One block of change in the edit script.
 * @typedef {object} Change
 * @property {number} i1    first changed record in the old file (0-based)
 * @property {number} i2    first changed record in the new file (0-based)
 * @property {number} chg1  number of records removed
 * @property {number} chg2  number of records added
 */

/**
 * @typedef {object} DiffOptions
 * @property {boolean} [minimal]          like `git diff --minimal`
 * @property {boolean} [indentHeuristic]  git's default since 2.14 (true)
 */

const XDL_MAX_COST_MIN = 256;
const XDL_HEUR_MIN_COST = 256;
const XDL_SNAKE_CNT = 20;
const XDL_K_HEUR = 4;
const XDL_MAX_EQLIMIT = 1024;
const XDL_SIMSCAN_WINDOW = 100;
const XDL_KPDIS_RUN = 4;
const XDL_LINE_MAX = Number.MAX_SAFE_INTEGER;

const MAX_INDENT = 200;
const MAX_BLANKS = 20;
const INDENT_HEURISTIC_MAX_SLIDING = 100;
const START_OF_FILE_PENALTY = 1;
const END_OF_FILE_PENALTY = 21;
const TOTAL_BLANK_WEIGHT = -30;
const POST_BLANK_WEIGHT = 6;
const RELATIVE_INDENT_PENALTY = -4;
const RELATIVE_INDENT_WITH_BLANK_PENALTY = 10;
const RELATIVE_OUTDENT_PENALTY = 24;
const RELATIVE_OUTDENT_WITH_BLANK_PENALTY = 17;
const RELATIVE_DEDENT_PENALTY = 23;
const RELATIVE_DEDENT_WITH_BLANK_PENALTY = 17;
const INDENT_WEIGHT = 60;

/**
 * Splits a buffer into records the way xdiff does: each record runs up to
 * and including a newline; a final line without one is its own record.
 * @param {Buffer} buf
 * @returns {Buffer[]}
 */
export function splitRecords(buf) {
  /** @type {Buffer[]} */
  const recs = [];
  let start = 0;
  for (;;) {
    const nl = buf.indexOf(0x0a, start);
    if (nl < 0) break;
    recs.push(buf.subarray(start, nl + 1));
    start = nl + 1;
  }
  if (start < buf.length) recs.push(buf.subarray(start));
  return recs;
}

/** xdiff's cheap power-of-two square root estimate. */
/** @param {number} n */
function bogosqrt(n) {
  let i = 1;
  for (; n > 0; n = Math.floor(n / 4)) i *= 2;
  return i;
}

/**
 * One side of the diff.
 * @typedef {object} XdFile
 * @property {Buffer[]} recs
 * @property {number} nrec
 * @property {Int32Array} ha        class id of every record
 * @property {Uint8Array} rchg      changed flags, offset by one so rchg[-1] and rchg[nrec] exist
 * @property {Int32Array} rindex    record index of every kept record
 * @property {Int32Array} rha       class id of every kept record
 * @property {number} nreff
 * @property {number} dstart
 * @property {number} dend
 */

/**
 * @param {Buffer[]} recs
 * @param {Int32Array} ha
 * @returns {XdFile}
 */
function makeFile(recs, ha) {
  const nrec = recs.length;
  return {
    recs,
    nrec,
    ha,
    rchg: new Uint8Array(nrec + 2),
    rindex: new Int32Array(nrec + 1),
    rha: new Int32Array(nrec + 1),
    nreff: 0,
    dstart: 0,
    dend: nrec - 1,
  };
}

/**
 * Port of xdl_clean_mmatch: decides whether a line with many matches sits
 * inside a run of unmatched lines and can be discarded.
 * @param {Uint8Array} dis
 * @param {number} i
 * @param {number} s
 * @param {number} e
 */
function cleanMmatch(dis, i, s, e) {
  if (i - s > XDL_SIMSCAN_WINDOW) s = i - XDL_SIMSCAN_WINDOW;
  if (e - i > XDL_SIMSCAN_WINDOW) e = i + XDL_SIMSCAN_WINDOW;
  let rdis0 = 0;
  let rpdis0 = 1;
  for (let r = 1; i - r >= s; r++) {
    const d = dis[i - r];
    if (!d) rdis0++;
    else if (d === 2) rpdis0++;
    else break;
  }
  if (rdis0 === 0) return false;
  let rdis1 = 0;
  let rpdis1 = 1;
  for (let r = 1; i + r <= e; r++) {
    const d = dis[i + r];
    if (!d) rdis1++;
    else if (d === 2) rpdis1++;
    else break;
  }
  if (rdis1 === 0) return false;
  rdis1 += rdis0;
  rpdis1 += rpdis0;
  return rpdis1 * XDL_KPDIS_RUN < rpdis1 + rdis1;
}

/**
 * Classifies records, trims the common head and tail, and discards records
 * that cannot take part in a match (xdl_prepare_env + xdl_optimize_ctxs).
 * @param {Buffer[]} recs1
 * @param {Buffer[]} recs2
 */
function prepare(recs1, recs2) {
  /** @type {Map<string, number>} */
  const classes = new Map();
  /** @type {number[]} */
  const len1 = [];
  /** @type {number[]} */
  const len2 = [];
  /**
   * @param {Buffer[]} recs
   * @param {number[]} counts
   */
  const classify = (recs, counts) => {
    const ha = new Int32Array(recs.length);
    for (let i = 0; i < recs.length; i++) {
      const key = /** @type {Buffer} */ (recs[i]).toString('latin1');
      let id = classes.get(key);
      if (id === undefined) {
        id = len1.length;
        classes.set(key, id);
        len1.push(0);
        len2.push(0);
      }
      counts[id] = /** @type {number} */ (counts[id]) + 1;
      ha[i] = id;
    }
    return ha;
  };
  const xdf1 = makeFile(recs1, classify(recs1, len1));
  const xdf2 = makeFile(recs2, classify(recs2, len2));

  // xdl_trim_ends
  let lim = Math.min(xdf1.nrec, xdf2.nrec);
  let i = 0;
  for (; i < lim; i++) if (xdf1.ha[i] !== xdf2.ha[i]) break;
  xdf1.dstart = xdf2.dstart = i;
  lim -= i;
  let j = 0;
  for (; j < lim; j++) if (xdf1.ha[xdf1.nrec - 1 - j] !== xdf2.ha[xdf2.nrec - 1 - j]) break;
  xdf1.dend = xdf1.nrec - j - 1;
  xdf2.dend = xdf2.nrec - j - 1;

  // xdl_cleanup_records
  /**
   * @param {XdFile} xdf
   * @param {number[]} otherCounts
   */
  const discardFlags = (xdf, otherCounts) => {
    const dis = new Uint8Array(xdf.nrec + 1);
    let mlim = bogosqrt(xdf.nrec);
    if (mlim > XDL_MAX_EQLIMIT) mlim = XDL_MAX_EQLIMIT;
    for (let k = xdf.dstart; k <= xdf.dend; k++) {
      const nm = /** @type {number} */ (otherCounts[/** @type {number} */ (xdf.ha[k])]);
      // git 2.43 discards over-frequent lines even with --minimal, so its
      // "minimal" diff is not always the smallest one; Redline does the same.
      dis[k] = nm === 0 ? 0 : nm >= mlim ? 2 : 1;
    }
    return dis;
  };
  const dis1 = discardFlags(xdf1, len2);
  const dis2 = discardFlags(xdf2, len1);
  /**
   * @param {XdFile} xdf
   * @param {Uint8Array} dis
   */
  const keep = (xdf, dis) => {
    let nreff = 0;
    for (let k = xdf.dstart; k <= xdf.dend; k++) {
      if (dis[k] === 1 || (dis[k] === 2 && !cleanMmatch(dis, k, xdf.dstart, xdf.dend))) {
        xdf.rindex[nreff] = k;
        xdf.rha[nreff] = /** @type {number} */ (xdf.ha[k]);
        nreff++;
      } else {
        xdf.rchg[k + 1] = 1;
      }
    }
    xdf.nreff = nreff;
  };
  keep(xdf1, dis1);
  keep(xdf2, dis2);
  return { xdf1, xdf2 };
}

/**
 * @typedef {object} Split
 * @property {number} i1
 * @property {number} i2
 * @property {boolean} minLo
 * @property {boolean} minHi
 */

/**
 * Port of xdl_split: finds the middle snake of the box, or a good-enough
 * split point once the cost heuristics kick in.
 * @param {Int32Array} ha1
 * @param {number} off1
 * @param {number} lim1
 * @param {Int32Array} ha2
 * @param {number} off2
 * @param {number} lim2
 * @param {Float64Array} kvdf
 * @param {Float64Array} kvdb
 * @param {number} base     offset of diagonal 0 in the k-vectors
 * @param {boolean} needMin
 * @param {number} mxcost
 * @returns {Split}
 */
function split(ha1, off1, lim1, ha2, off2, lim2, kvdf, kvdb, base, needMin, mxcost) {
  const dmin = off1 - lim2;
  const dmax = lim1 - off2;
  const fmid = off1 - off2;
  const bmid = lim1 - lim2;
  const odd = (fmid - bmid) & 1;
  let fmin = fmid;
  let fmax = fmid;
  let bmin = bmid;
  let bmax = bmid;

  kvdf[base + fmid] = off1;
  kvdb[base + bmid] = lim1;

  for (let ec = 1; ; ec++) {
    let gotSnake = false;

    if (fmin > dmin) kvdf[base + --fmin - 1] = -1;
    else ++fmin;
    if (fmax < dmax) kvdf[base + ++fmax + 1] = -1;
    else --fmax;

    for (let d = fmax; d >= fmin; d -= 2) {
      let i1;
      const lo = /** @type {number} */ (kvdf[base + d - 1]);
      const hi = /** @type {number} */ (kvdf[base + d + 1]);
      if (lo >= hi) i1 = lo + 1;
      else i1 = hi;
      const prev1 = i1;
      let i2 = i1 - d;
      while (i1 < lim1 && i2 < lim2 && ha1[i1] === ha2[i2]) {
        i1++;
        i2++;
      }
      if (i1 - prev1 > XDL_SNAKE_CNT) gotSnake = true;
      kvdf[base + d] = i1;
      if (odd && bmin <= d && d <= bmax && /** @type {number} */ (kvdb[base + d]) <= i1) {
        return { i1, i2, minLo: true, minHi: true };
      }
    }

    if (bmin > dmin) kvdb[base + --bmin - 1] = XDL_LINE_MAX;
    else ++bmin;
    if (bmax < dmax) kvdb[base + ++bmax + 1] = XDL_LINE_MAX;
    else --bmax;

    for (let d = bmax; d >= bmin; d -= 2) {
      let i1;
      const lo = /** @type {number} */ (kvdb[base + d - 1]);
      const hi = /** @type {number} */ (kvdb[base + d + 1]);
      if (lo < hi) i1 = lo;
      else i1 = hi - 1;
      const prev1 = i1;
      let i2 = i1 - d;
      while (i1 > off1 && i2 > off2 && ha1[i1 - 1] === ha2[i2 - 1]) {
        i1--;
        i2--;
      }
      if (prev1 - i1 > XDL_SNAKE_CNT) gotSnake = true;
      kvdb[base + d] = i1;
      if (!odd && fmin <= d && d <= fmax && i1 <= /** @type {number} */ (kvdf[base + d])) {
        return { i1, i2, minLo: true, minHi: true };
      }
    }

    if (needMin) continue;

    if (gotSnake && ec > XDL_HEUR_MIN_COST) {
      let best = 0;
      /** @type {Split} */
      const spl = { i1: 0, i2: 0, minLo: true, minHi: false };
      for (let d = fmax; d >= fmin; d -= 2) {
        const dd = d > fmid ? d - fmid : fmid - d;
        const i1 = /** @type {number} */ (kvdf[base + d]);
        const i2 = i1 - d;
        const v = i1 - off1 + (i2 - off2) - dd;
        if (v > XDL_K_HEUR * ec && v > best && off1 + XDL_SNAKE_CNT <= i1 && i1 < lim1 && off2 + XDL_SNAKE_CNT <= i2 && i2 < lim2) {
          for (let k = 1; ha1[i1 - k] === ha2[i2 - k]; k++) {
            if (k === XDL_SNAKE_CNT) {
              best = v;
              spl.i1 = i1;
              spl.i2 = i2;
              break;
            }
          }
        }
      }
      if (best > 0) return spl;

      best = 0;
      spl.minLo = false;
      spl.minHi = true;
      for (let d = bmax; d >= bmin; d -= 2) {
        const dd = d > bmid ? d - bmid : bmid - d;
        const i1 = /** @type {number} */ (kvdb[base + d]);
        const i2 = i1 - d;
        const v = lim1 - i1 + (lim2 - i2) - dd;
        if (v > XDL_K_HEUR * ec && v > best && off1 < i1 && i1 <= lim1 - XDL_SNAKE_CNT && off2 < i2 && i2 <= lim2 - XDL_SNAKE_CNT) {
          for (let k = 0; ha1[i1 + k] === ha2[i2 + k]; k++) {
            if (k === XDL_SNAKE_CNT - 1) {
              best = v;
              spl.i1 = i1;
              spl.i2 = i2;
              break;
            }
          }
        }
      }
      if (best > 0) return spl;
    }

    if (ec >= mxcost) {
      let fbest = -1;
      let fbest1 = -1;
      for (let d = fmax; d >= fmin; d -= 2) {
        let i1 = Math.min(/** @type {number} */ (kvdf[base + d]), lim1);
        let i2 = i1 - d;
        if (lim2 < i2) {
          i1 = lim2 + d;
          i2 = lim2;
        }
        if (fbest < i1 + i2) {
          fbest = i1 + i2;
          fbest1 = i1;
        }
      }
      let bbest = XDL_LINE_MAX;
      let bbest1 = XDL_LINE_MAX;
      for (let d = bmax; d >= bmin; d -= 2) {
        let i1 = Math.max(off1, /** @type {number} */ (kvdb[base + d]));
        let i2 = i1 - d;
        if (i2 < off2) {
          i1 = off2 + d;
          i2 = off2;
        }
        if (i1 + i2 < bbest) {
          bbest = i1 + i2;
          bbest1 = i1;
        }
      }
      if (lim1 + lim2 - bbest < fbest - (off1 + off2)) {
        return { i1: fbest1, i2: fbest - fbest1, minLo: true, minHi: false };
      }
      return { i1: bbest1, i2: bbest - bbest1, minLo: false, minHi: true };
    }
  }
}

/**
 * Port of xdl_recs_cmp, with an explicit stack instead of recursion so very
 * large inputs cannot overflow the JavaScript call stack.
 * @param {XdFile} xdf1
 * @param {XdFile} xdf2
 * @param {boolean} needMin
 */
function compareRecords(xdf1, xdf2, needMin) {
  const ha1 = xdf1.rha;
  const ha2 = xdf2.rha;
  const ndiags = xdf1.nreff + xdf2.nreff + 3;
  const kvdf = new Float64Array(ndiags + 2);
  const kvdb = new Float64Array(ndiags + 2);
  const base = xdf2.nreff + 1;
  let mxcost = bogosqrt(ndiags);
  if (mxcost < XDL_MAX_COST_MIN) mxcost = XDL_MAX_COST_MIN;

  /** @type {Array<[number, number, number, number, boolean]>} */
  const stack = [[0, xdf1.nreff, 0, xdf2.nreff, needMin]];
  while (stack.length > 0) {
    let [off1, lim1, off2, lim2, min] = /** @type {[number, number, number, number, boolean]} */ (stack.pop());
    while (off1 < lim1 && off2 < lim2 && ha1[off1] === ha2[off2]) {
      off1++;
      off2++;
    }
    while (off1 < lim1 && off2 < lim2 && ha1[lim1 - 1] === ha2[lim2 - 1]) {
      lim1--;
      lim2--;
    }
    if (off1 === lim1) {
      for (; off2 < lim2; off2++) xdf2.rchg[/** @type {number} */ (xdf2.rindex[off2]) + 1] = 1;
    } else if (off2 === lim2) {
      for (; off1 < lim1; off1++) xdf1.rchg[/** @type {number} */ (xdf1.rindex[off1]) + 1] = 1;
    } else {
      const spl = split(ha1, off1, lim1, ha2, off2, lim2, kvdf, kvdb, base, min, mxcost);
      // Order does not matter: each half only marks its own records.
      stack.push([spl.i1, lim1, spl.i2, lim2, spl.minHi]);
      stack.push([off1, spl.i1, off2, spl.i2, spl.minLo]);
    }
  }
}

/**
 * xdiff's get_indent: the visual width of leading whitespace, or -1 for a
 * line that is entirely whitespace.
 * @param {Buffer} rec
 */
function getIndent(rec) {
  let ret = 0;
  for (let i = 0; i < rec.length; i++) {
    const c = /** @type {number} */ (rec[i]);
    // isspace: space, \t, \n, \v, \f, \r
    if (!(c === 0x20 || (c >= 0x09 && c <= 0x0d))) return ret;
    if (c === 0x20) ret += 1;
    else if (c === 0x09) ret += 8 - (ret % 8);
    if (ret >= MAX_INDENT) return MAX_INDENT;
  }
  return -1;
}

/**
 * @typedef {object} SplitMeasurement
 * @property {boolean} endOfFile
 * @property {number} indent
 * @property {number} preBlank
 * @property {number} preIndent
 * @property {number} postBlank
 * @property {number} postIndent
 */

/**
 * @param {XdFile} xdf
 * @param {number} at
 * @returns {SplitMeasurement}
 */
function measureSplit(xdf, at) {
  const m = { endOfFile: false, indent: -1, preBlank: 0, preIndent: -1, postBlank: 0, postIndent: -1 };
  if (at >= xdf.nrec) {
    m.endOfFile = true;
    m.indent = -1;
  } else {
    m.indent = getIndent(/** @type {Buffer} */ (xdf.recs[at]));
  }
  for (let i = at - 1; i >= 0; i--) {
    m.preIndent = getIndent(/** @type {Buffer} */ (xdf.recs[i]));
    if (m.preIndent !== -1) break;
    m.preBlank += 1;
    if (m.preBlank === MAX_BLANKS) {
      m.preIndent = 0;
      break;
    }
  }
  for (let i = at + 1; i < xdf.nrec; i++) {
    m.postIndent = getIndent(/** @type {Buffer} */ (xdf.recs[i]));
    if (m.postIndent !== -1) break;
    m.postBlank += 1;
    if (m.postBlank === MAX_BLANKS) {
      m.postIndent = 0;
      break;
    }
  }
  return m;
}

/**
 * @param {SplitMeasurement} m
 * @param {{effectiveIndent: number, penalty: number}} s
 */
function scoreAddSplit(m, s) {
  if (m.preIndent === -1 && m.preBlank === 0) s.penalty += START_OF_FILE_PENALTY;
  if (m.endOfFile) s.penalty += END_OF_FILE_PENALTY;
  const postBlank = m.indent === -1 ? 1 + m.postBlank : 0;
  const totalBlank = m.preBlank + postBlank;
  s.penalty += TOTAL_BLANK_WEIGHT * totalBlank;
  s.penalty += POST_BLANK_WEIGHT * postBlank;
  const indent = m.indent !== -1 ? m.indent : m.postIndent;
  const anyBlanks = totalBlank !== 0;
  s.effectiveIndent += indent;
  if (indent === -1 || m.preIndent === -1) {
    // no adjustment
  } else if (indent > m.preIndent) {
    s.penalty += anyBlanks ? RELATIVE_INDENT_WITH_BLANK_PENALTY : RELATIVE_INDENT_PENALTY;
  } else if (indent === m.preIndent) {
    // no adjustment
  } else if (m.postIndent !== -1 && m.postIndent > indent) {
    s.penalty += anyBlanks ? RELATIVE_OUTDENT_WITH_BLANK_PENALTY : RELATIVE_OUTDENT_PENALTY;
  } else {
    s.penalty += anyBlanks ? RELATIVE_DEDENT_WITH_BLANK_PENALTY : RELATIVE_DEDENT_PENALTY;
  }
}

/**
 * @param {{effectiveIndent: number, penalty: number}} s1
 * @param {{effectiveIndent: number, penalty: number}} s2
 */
function scoreCmp(s1, s2) {
  const cmpIndents = Number(s1.effectiveIndent > s2.effectiveIndent) - Number(s1.effectiveIndent < s2.effectiveIndent);
  return INDENT_WEIGHT * cmpIndents + (s1.penalty - s2.penalty);
}

/**
 * A group of changed records [start, end) in one file.
 * @typedef {{start: number, end: number}} Group
 */

/** @param {XdFile} xdf */
function groupInit(xdf) {
  const g = { start: 0, end: 0 };
  while (xdf.rchg[g.end + 1]) g.end++;
  return g;
}

/**
 * @param {XdFile} xdf
 * @param {Group} g
 */
function groupNext(xdf, g) {
  if (g.end === xdf.nrec) return false;
  g.start = g.end + 1;
  for (g.end = g.start; xdf.rchg[g.end + 1]; g.end++);
  return true;
}

/**
 * @param {XdFile} xdf
 * @param {Group} g
 */
function groupPrevious(xdf, g) {
  if (g.start === 0) return false;
  g.end = g.start - 1;
  for (g.start = g.end; xdf.rchg[g.start]; g.start--);
  return true;
}

/**
 * @param {XdFile} xdf
 * @param {Group} g
 */
function groupSlideDown(xdf, g) {
  if (g.end < xdf.nrec && xdf.ha[g.start] === xdf.ha[g.end]) {
    xdf.rchg[g.start++ + 1] = 0;
    xdf.rchg[g.end++ + 1] = 1;
    while (xdf.rchg[g.end + 1]) g.end++;
    return true;
  }
  return false;
}

/**
 * @param {XdFile} xdf
 * @param {Group} g
 */
function groupSlideUp(xdf, g) {
  if (g.start > 0 && xdf.ha[g.start - 1] === xdf.ha[g.end - 1]) {
    xdf.rchg[--g.start + 1] = 1;
    xdf.rchg[--g.end + 1] = 0;
    while (xdf.rchg[g.start]) g.start--;
    return true;
  }
  return false;
}

/**
 * Port of xdl_change_compact: slides each group of changes to merge with
 * neighbours, line up with changes in the other file, or (with the indent
 * heuristic) land on the most readable position.
 * @param {XdFile} xdf
 * @param {XdFile} xdfo
 * @param {boolean} indentHeuristic
 */
function changeCompact(xdf, xdfo, indentHeuristic) {
  const g = groupInit(xdf);
  const go = groupInit(xdfo);
  const bug = (/** @type {string} */ what) => {
    throw new Error(`diff compaction invariant broken: ${what}`);
  };
  for (;;) {
    if (g.end !== g.start) {
      let groupsize;
      let earliestEnd;
      let endMatchingOther;
      do {
        groupsize = g.end - g.start;
        endMatchingOther = -1;
        while (groupSlideUp(xdf, g)) if (!groupPrevious(xdfo, go)) bug('group sync broken sliding up');
        earliestEnd = g.end;
        if (go.end > go.start) endMatchingOther = g.end;
        for (;;) {
          if (!groupSlideDown(xdf, g)) break;
          if (!groupNext(xdfo, go)) bug('group sync broken sliding down');
          if (go.end > go.start) endMatchingOther = g.end;
        }
      } while (groupsize !== g.end - g.start);

      if (g.end === earliestEnd) {
        // no shifting was possible
      } else if (endMatchingOther !== -1) {
        while (go.end === go.start) {
          if (!groupSlideUp(xdf, g)) bug('match disappeared');
          if (!groupPrevious(xdfo, go)) bug('group sync broken sliding to match');
        }
      } else if (indentHeuristic) {
        let shift = earliestEnd;
        if (g.end - groupsize - 1 > shift) shift = g.end - groupsize - 1;
        if (g.end - INDENT_HEURISTIC_MAX_SLIDING > shift) shift = g.end - INDENT_HEURISTIC_MAX_SLIDING;
        let bestShift = -1;
        let bestScore = { effectiveIndent: 0, penalty: 0 };
        for (; shift <= g.end; shift++) {
          const score = { effectiveIndent: 0, penalty: 0 };
          scoreAddSplit(measureSplit(xdf, shift), score);
          scoreAddSplit(measureSplit(xdf, shift - groupsize), score);
          if (bestShift === -1 || scoreCmp(score, bestScore) <= 0) {
            bestScore = score;
            bestShift = shift;
          }
        }
        while (g.end > bestShift) {
          if (!groupSlideUp(xdf, g)) bug('best shift unreached');
          if (!groupPrevious(xdfo, go)) bug('group sync broken sliding to blank line');
        }
      }
    }
    if (!groupNext(xdf, g)) break;
    if (!groupNext(xdfo, go)) bug('group sync broken moving to next group');
  }
}

/**
 * Collects the changed flags into a forward list of change blocks.
 * @param {XdFile} xdf1
 * @param {XdFile} xdf2
 * @returns {Change[]}
 */
function buildScript(xdf1, xdf2) {
  /** @type {Change[]} */
  const script = [];
  const r1 = xdf1.rchg;
  const r2 = xdf2.rchg;
  for (let i1 = xdf1.nrec, i2 = xdf2.nrec; i1 >= 0 || i2 >= 0; i1--, i2--) {
    if (r1[i1] || r2[i2]) {
      const l1 = i1;
      const l2 = i2;
      while (r1[i1]) i1--;
      while (r2[i2]) i2--;
      script.push({ i1, i2, chg1: l1 - i1, chg2: l2 - i2 });
    }
  }
  return script.reverse();
}

/**
 * Diffs two lists of records and returns git's edit script.
 * @param {Buffer[]} recs1
 * @param {Buffer[]} recs2
 * @param {DiffOptions} [options]
 * @returns {Change[]}
 */
export function diffRecords(recs1, recs2, options = {}) {
  const needMin = Boolean(options.minimal);
  const indentHeuristic = options.indentHeuristic ?? true;
  const { xdf1, xdf2 } = prepare(recs1, recs2);
  compareRecords(xdf1, xdf2, needMin);
  changeCompact(xdf1, xdf2, indentHeuristic);
  changeCompact(xdf2, xdf1, indentHeuristic);
  return buildScript(xdf1, xdf2);
}
