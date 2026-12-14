// Compares two trees, like `git diff-tree -r` without rename detection.
import { NULL_OID, compareTreeNames, isTreeMode } from '../git/objects.js';

/**
 * @typedef {object} FilePair
 * @property {string} path      latin1 byte string, "/"-separated
 * @property {number} oldMode   0 when the file did not exist
 * @property {number} newMode   0 when the file no longer exists
 * @property {string} oldOid
 * @property {string} newOid
 */

/**
 * Lists the files that differ between two trees, in git's output order.
 * Either tree may be null (an empty tree).
 * @param {import('../git/repo.js').Repository} repo
 * @param {string | null} oldTree
 * @param {string | null} newTree
 * @returns {FilePair[]}
 */
export function diffTrees(repo, oldTree, newTree) {
  /** @type {FilePair[]} */
  const out = [];
  walk(repo, oldTree, newTree, '', out);
  return out;
}

/**
 * @param {import('../git/repo.js').Repository} repo
 * @param {string | null} oldTree
 * @param {string | null} newTree
 * @param {string} prefix
 * @param {FilePair[]} out
 */
function walk(repo, oldTree, newTree, prefix, out) {
  if (oldTree === newTree) return;
  const a = oldTree ? repo.readTree(oldTree) : [];
  const b = newTree ? repo.readTree(newTree) : [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const ea = a[i];
    const eb = b[j];
    let cmp;
    if (!ea) cmp = 1;
    else if (!eb) cmp = -1;
    else cmp = compareTreeNames(ea.name, ea.mode, eb.name, eb.mode);
    if (cmp < 0 && ea) {
      removed(repo, ea, prefix, out);
      i++;
    } else if (cmp > 0 && eb) {
      added(repo, eb, prefix, out);
      j++;
    } else if (ea && eb) {
      const path = prefix + ea.name;
      if (isTreeMode(ea.mode)) {
        if (ea.oid !== eb.oid) walk(repo, ea.oid, eb.oid, path + '/', out);
      } else if (ea.oid !== eb.oid || ea.mode !== eb.mode) {
        out.push({ path, oldMode: ea.mode, newMode: eb.mode, oldOid: ea.oid, newOid: eb.oid });
      }
      i++;
      j++;
    }
  }
}

/**
 * @param {import('../git/repo.js').Repository} repo
 * @param {import('../git/objects.js').TreeEntry} entry
 * @param {string} prefix
 * @param {FilePair[]} out
 */
function removed(repo, entry, prefix, out) {
  const path = prefix + entry.name;
  if (isTreeMode(entry.mode)) walk(repo, entry.oid, null, path + '/', out);
  else out.push({ path, oldMode: entry.mode, newMode: 0, oldOid: entry.oid, newOid: NULL_OID });
}

/**
 * @param {import('../git/repo.js').Repository} repo
 * @param {import('../git/objects.js').TreeEntry} entry
 * @param {string} prefix
 * @param {FilePair[]} out
 */
function added(repo, entry, prefix, out) {
  const path = prefix + entry.name;
  if (isTreeMode(entry.mode)) walk(repo, null, entry.oid, path + '/', out);
  else out.push({ path, oldMode: 0, newMode: entry.mode, oldOid: NULL_OID, newOid: entry.oid });
}
