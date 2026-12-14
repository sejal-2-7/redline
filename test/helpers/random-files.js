// Random file contents shaped to exercise different parts of the diff engine.

/** @typedef {() => number} Random */

/**
 * @param {Random} random
 * @param {number} n
 */
export function int(random, n) {
  return Math.floor(random() * n);
}

/**
 * @template T
 * @param {Random} random
 * @param {T[]} items
 * @returns {T}
 */
export function pick(random, items) {
  return /** @type {T} */ (items[int(random, items.length)]);
}

const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'total', 'count', 'name', 'value', 'item', 'list', 'user', 'order', 'price', 'é', 'naïve', '日本'];

/**
 * A code-like line at the given indent level.
 * @param {Random} random
 * @param {number} level
 */
function codeLine(random, level) {
  const indent = random() < 0.15 ? '\t'.repeat(level) : '  '.repeat(level);
  const kind = int(random, 9);
  const w = pick(random, WORDS);
  switch (kind) {
    case 0:
      return `${indent}function ${w}${int(random, 30)}(${pick(random, WORDS)}) {`;
    case 1:
      return `${indent}if (${w} > ${int(random, 10)}) {`;
    case 2:
      return `${indent}}`;
    case 3:
      return '';
    case 4:
      return `${indent}return ${w};`;
    case 5:
      return `${indent}// ${w} ${pick(random, WORDS)}`;
    case 6:
      return `${indent}${w}${int(random, 5)} = ${w} + ${int(random, 100)};`;
    case 7:
      return `${indent}${pick(random, ['class', 'export', '$var', '_private', 'struct'])} ${w} ${'x'.repeat(int(random, 90))}`;
    default:
      return `${indent}${w}.${pick(random, WORDS)}(${int(random, 3)});`;
  }
}

/**
 * Generates a file as a list of lines in one of several styles.
 * @param {Random} random
 * @param {string} style
 * @returns {string[]}
 */
export function generateLines(random, style) {
  /** @type {string[]} */
  const lines = [];
  if (style === 'tiny') {
    const n = int(random, 30);
    for (let i = 0; i < n; i++) lines.push(pick(random, ['a', 'b', 'c', 'd', '', ' ', '\tx']));
  } else if (style === 'code') {
    const n = int(random, 220);
    let level = 0;
    for (let i = 0; i < n; i++) {
      const line = codeLine(random, level);
      lines.push(line);
      if (line.endsWith('{')) level = Math.min(level + 1, 6);
      else if (line.trim() === '}') level = Math.max(level - 1, 0);
    }
  } else if (style === 'dups') {
    const n = 100 + int(random, 800);
    for (let i = 0; i < n; i++) {
      lines.push(random() < 0.55 ? pick(random, ['}', '', 'end', '  }', '    return;']) : `unique ${i} ${int(random, 1e6)}`);
    }
  } else if (style === 'blanks') {
    // Long runs of blank lines around indented blocks reach the indent
    // heuristic's 20-blank-line cap.
    const n = int(random, 300);
    for (let i = 0; i < n; i++) {
      const r = random();
      if (r < 0.1) for (let k = int(random, 30); k > 0; k--) lines.push(random() < 0.2 ? '   ' : '');
      else lines.push(codeLine(random, int(random, 4)));
    }
  } else if (style === 'slides') {
    // Many small functions separated by blank lines: inserting or removing a
    // whole function leaves several equally small diffs, and the indent
    // heuristic has to pick one.
    const n = 3 + int(random, 25);
    for (let f = 0; f < n; f++) {
      const depth = int(random, 3);
      const pad = '  '.repeat(depth);
      lines.push(`${pad}${pick(random, ['function', 'if (x)', 'class', 'for (;;)'])} ${pick(random, WORDS)} {`);
      for (let k = int(random, 4); k > 0; k--) lines.push(`${pad}  ${pick(random, ['return x;', 'x++;', '', 'call();'])}`);
      lines.push(`${pad}}`);
      if (random() < 0.7) lines.push('');
    }
  } else if (style === 'big') {
    const n = 1500 + int(random, 2500);
    for (let i = 0; i < n; i++) lines.push(random() < 0.1 ? '' : `row ${i} ${pick(random, WORDS)} ${int(random, 1000)}`);
  } else {
    const n = int(random, 60);
    for (let i = 0; i < n; i++) lines.push(codeLine(random, int(random, 3)));
  }
  return lines;
}

/**
 * Applies random edits: inserts, deletes, replacements, block moves,
 * duplications and re-indentation.
 * @param {Random} random
 * @param {string[]} input
 * @param {string} style
 * @returns {string[]}
 */
export function mutateLines(random, input, style) {
  const lines = [...input];
  const edits = style === 'big' ? 150 + int(random, 700) : 1 + int(random, 12);
  for (let e = 0; e < edits; e++) {
    const at = int(random, lines.length + 1);
    const len = 1 + int(random, style === 'big' ? 4 : 6);
    const op = int(random, style === 'dups' || style === 'slides' ? 9 : 7);
    if (op === 7 && style === 'dups') {
      // Rewrite a long stretch: new unique lines mixed with very common ones
      // make long runs of unmatched lines around frequent lines.
      const span = 40 + int(random, 160);
      const block = [];
      for (let k = 0; k < span; k++) block.push(random() < 0.4 ? pick(random, ['}', '', 'end']) : `rewritten ${int(random, 1e9)}`);
      lines.splice(at, span, ...block);
    } else if (op >= 7) {
      // Copy a whole block next to itself (or drop one), the classic
      // ambiguous case for change sliding.
      let start = at;
      while (start > 0 && !(lines[start - 1] ?? '').endsWith('{')) start--;
      let end = start;
      while (end < lines.length && (lines[end] ?? '').trim() !== '}') end++;
      const block = lines.slice(Math.max(0, start - 1), end + 2);
      if (random() < 0.5) lines.splice(Math.min(end + 2, lines.length), 0, ...block);
      else lines.splice(Math.max(0, start - 1), block.length);
    } else if (op === 0) {
      const block = [];
      for (let k = 0; k < len; k++) {
        if (style === 'tiny') block.push(pick(random, ['a', 'b', 'e', '']));
        else if (style === 'blanks' && random() < 0.4) block.push('');
        else block.push(codeLine(random, int(random, 4)));
      }
      lines.splice(at, 0, ...block);
    } else if (op === 1) {
      lines.splice(at, len);
    } else if (op === 2) {
      lines.splice(at, len, ...lines.slice(at, at + len).map((l) => (random() < 0.5 ? l + ' changed' : `new ${int(random, 1e5)}`)));
    } else if (op === 3 && lines.length > 0) {
      const moved = lines.splice(at, len);
      lines.splice(int(random, lines.length + 1), 0, ...moved);
    } else if (op === 4) {
      lines.splice(at, 0, ...lines.slice(at, at + len));
    } else if (op === 5) {
      for (let k = at; k < Math.min(at + len, lines.length); k++) lines[k] = '  ' + lines[k];
    } else {
      // An edit that duplicates a nearby block, to give the sliding logic work.
      const src = Math.max(0, at - len);
      lines.splice(at, 0, ...lines.slice(src, at), '');
    }
  }
  return lines;
}

/**
 * @param {string[]} lines
 * @param {boolean} finalNewline
 * @param {boolean} crlf
 */
export function joinLines(lines, finalNewline, crlf) {
  if (lines.length === 0) return '';
  const nl = crlf ? '\r\n' : '\n';
  return lines.join(nl) + (finalNewline ? nl : '');
}
