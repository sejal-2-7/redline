// Parsing of git's four object kinds: commits, trees, tags and blobs.
// Everything here works on raw bytes, because git object content is bytes
// (file names and messages are not guaranteed to be valid UTF-8).

/** @typedef {'commit' | 'tree' | 'blob' | 'tag'} ObjectType */

/**
 * @typedef {object} RawObject
 * @property {ObjectType} type
 * @property {Buffer} data
 */

/**
 * @typedef {object} Person
 * @property {string} name
 * @property {string} email
 * @property {number} time     seconds since the epoch
 * @property {string} tz       for example "+0530"
 */

/**
 * @typedef {object} Commit
 * @property {string} oid
 * @property {string} tree
 * @property {string[]} parents
 * @property {Person} author
 * @property {Person} committer
 * @property {string} message
 */

/**
 * @typedef {object} TreeEntry
 * @property {number} mode     numeric mode, for example 0o100644
 * @property {string} name     the raw name as a latin1 string (one char per byte)
 * @property {string} oid
 */

/**
 * @typedef {object} Tag
 * @property {string} oid
 * @property {string} object
 * @property {ObjectType} type
 * @property {string} tag
 * @property {Person | null} tagger
 * @property {string} message
 */

export const MODE_TREE = 0o040000;
export const MODE_FILE = 0o100644;
export const MODE_EXEC = 0o100755;
export const MODE_SYMLINK = 0o120000;
export const MODE_GITLINK = 0o160000;
export const S_IFMT = 0o170000;

const OBJECT_TYPES = new Set(['commit', 'tree', 'blob', 'tag']);

/**
 * @param {string} s
 * @returns {s is ObjectType}
 */
export function isObjectType(s) {
  return OBJECT_TYPES.has(s);
}

/** @param {string} s */
export function isOid(s) {
  return typeof s === 'string' && /^[0-9a-f]{40}$/.test(s);
}

export const NULL_OID = '0'.repeat(40);

/**
 * Splits a loose-object payload ("<type> <size>\0<data>") into its parts.
 * @param {Buffer} buf
 * @returns {RawObject}
 */
export function parseLooseObject(buf) {
  const nul = buf.indexOf(0);
  if (nul < 0) throw new Error('corrupt loose object: no header terminator');
  const header = buf.subarray(0, nul).toString('latin1');
  const space = header.indexOf(' ');
  const type = header.slice(0, space);
  const size = Number(header.slice(space + 1));
  if (!isObjectType(type)) throw new Error(`corrupt loose object: unknown type "${type}"`);
  const data = buf.subarray(nul + 1);
  if (!Number.isInteger(size) || data.length !== size) {
    throw new Error(`corrupt loose object: size ${size} does not match ${data.length}`);
  }
  return { type, data };
}

/**
 * @param {string} line   "Name <email> 1700000000 +0530"
 * @returns {Person}
 */
export function parsePerson(line) {
  const lt = line.lastIndexOf('<');
  const gt = line.lastIndexOf('>');
  if (lt < 0 || gt < lt) return { name: line.trim(), email: '', time: 0, tz: '+0000' };
  const name = line.slice(0, lt).trim();
  const email = line.slice(lt + 1, gt);
  const rest = line.slice(gt + 1).trim().split(/\s+/);
  const time = Number(rest[0] ?? 0);
  return { name, email, time: Number.isFinite(time) ? time : 0, tz: rest[1] ?? '+0000' };
}

/**
 * Splits the header block of a commit or tag into key/value pairs.
 * Continuation lines (starting with a space, as in gpgsig) are joined.
 * @param {string} text
 * @returns {{ headers: Array<[string, string]>, message: string }}
 */
function splitHeaders(text) {
  /** @type {Array<[string, string]>} */
  const headers = [];
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl < 0 ? text.length : nl;
    const line = text.slice(pos, end);
    pos = end + 1;
    if (line === '') return { headers, message: text.slice(pos) };
    if (line.startsWith(' ') && headers.length > 0) {
      const last = /** @type {[string, string]} */ (headers[headers.length - 1]);
      last[1] += '\n' + line.slice(1);
      continue;
    }
    const sp = line.indexOf(' ');
    headers.push(sp < 0 ? [line, ''] : [line.slice(0, sp), line.slice(sp + 1)]);
  }
  return { headers, message: '' };
}

/**
 * @param {string} oid
 * @param {Buffer} data
 * @returns {Commit}
 */
export function parseCommit(oid, data) {
  const { headers, message } = splitHeaders(data.toString('utf8'));
  let tree = '';
  /** @type {string[]} */
  const parents = [];
  /** @type {Person | null} */
  let author = null;
  /** @type {Person | null} */
  let committer = null;
  for (const [key, value] of headers) {
    if (key === 'tree') tree = value;
    else if (key === 'parent') parents.push(value);
    else if (key === 'author') author = parsePerson(value);
    else if (key === 'committer') committer = parsePerson(value);
  }
  if (!isOid(tree)) throw new Error(`corrupt commit ${oid}: missing tree`);
  const unknown = { name: '', email: '', time: 0, tz: '+0000' };
  return {
    oid,
    tree,
    parents,
    author: author ?? unknown,
    committer: committer ?? author ?? unknown,
    message,
  };
}

/**
 * @param {string} oid
 * @param {Buffer} data
 * @returns {Tag}
 */
export function parseTag(oid, data) {
  const { headers, message } = splitHeaders(data.toString('utf8'));
  /** @type {Tag} */
  const tag = { oid, object: '', type: 'commit', tag: '', tagger: null, message };
  for (const [key, value] of headers) {
    if (key === 'object') tag.object = value;
    else if (key === 'type' && isObjectType(value)) tag.type = value;
    else if (key === 'tag') tag.tag = value;
    else if (key === 'tagger') tag.tagger = parsePerson(value);
  }
  if (!isOid(tag.object)) throw new Error(`corrupt tag ${oid}: missing object`);
  return tag;
}

/**
 * @param {Buffer} data
 * @returns {TreeEntry[]}
 */
export function parseTree(data) {
  /** @type {TreeEntry[]} */
  const entries = [];
  let pos = 0;
  while (pos < data.length) {
    const sp = data.indexOf(0x20, pos);
    const nul = data.indexOf(0, sp);
    if (sp < 0 || nul < 0 || nul + 21 > data.length) throw new Error('corrupt tree object');
    const mode = parseInt(data.subarray(pos, sp).toString('latin1'), 8);
    const name = data.subarray(sp + 1, nul).toString('latin1');
    const oid = data.subarray(nul + 1, nul + 21).toString('hex');
    entries.push({ mode, name, oid });
    pos = nul + 21;
  }
  return entries;
}

/** @param {number} mode */
export function isTreeMode(mode) {
  return (mode & S_IFMT) === MODE_TREE;
}

/**
 * Formats a mode the way git prints it in diffs: six octal digits.
 * @param {number} mode
 */
export function formatMode(mode) {
  return mode.toString(8).padStart(6, '0');
}

/**
 * Git's tree ordering: names compare bytewise, with a directory name compared
 * as if it ended in "/". Names here are latin1 strings, so char codes are bytes.
 * @param {string} a
 * @param {number} modeA
 * @param {string} b
 * @param {number} modeB
 */
export function compareTreeNames(a, modeA, b, modeB) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const d = a.charCodeAt(i) - b.charCodeAt(i);
    if (d !== 0) return d;
  }
  const ca = a.length > len ? a.charCodeAt(len) : isTreeMode(modeA) ? 0x2f : 0;
  const cb = b.length > len ? b.charCodeAt(len) : isTreeMode(modeB) ? 0x2f : 0;
  return ca - cb;
}

/**
 * Converts a latin1 (byte) string to a display string, decoding UTF-8.
 * @param {string} bytes
 */
export function bytesToDisplay(bytes) {
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

/**
 * Converts a display string back to a latin1 byte string.
 * @param {string} display
 */
export function displayToBytes(display) {
  return Buffer.from(display, 'utf8').toString('latin1');
}
