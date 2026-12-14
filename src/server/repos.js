// The repositories Redline serves, and the diff work done on them, with a
// small cache so reopening a change does not recompute every file diff.
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { Repository, isValidRefName } from '../git/repo.js';
import { NULL_OID, bytesToDisplay, displayToBytes, isOid } from '../git/objects.js';
import { diffTrees } from '../diff/tree-diff.js';
import { diffFilePair, fileDiffToJson, formatFileDiff, sideContent, splitTypeChanges } from '../diff/patch.js';
import { splitRecords } from '../diff/xdiff.js';
import { ValidationError } from '../review/model.js';

/** Files with more changed lines than this are sent without hunks until asked for. */
export const LARGE_FILE_LINES = 3000;

const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

export class RepoRegistry {
  /** @param {string[]} roots  directories that are, or contain, git repositories */
  constructor(roots) {
    this.roots = roots.map((r) => resolve(r));
    /** @type {Map<string, Repository>} */
    this.repos = new Map();
    /** @type {Map<string, ReturnType<typeof diffFilePair>[]>} */
    this.diffCache = new Map();
    this.rescan();
  }

  /** Finds repositories in the configured directories. */
  rescan() {
    /** @type {Map<string, Repository>} */
    const found = new Map();
    /** @param {string} dir */
    const add = (dir) => {
      const name = basename(dir).replace(/\.git$/, '');
      if (!REPO_NAME.test(name) || found.has(name)) return;
      try {
        found.set(name, Repository.open(dir));
      } catch {
        // not a repository
      }
    };
    for (const root of this.roots) {
      if (!existsSync(root)) continue;
      if (Repository.isRepository(root)) {
        add(root);
        continue;
      }
      for (const ent of readdirSync(root, { withFileTypes: true })) {
        if (ent.isDirectory() && !ent.name.startsWith('.')) add(join(root, ent.name));
      }
    }
    this.repos = found;
  }

  /** @returns {string[]} */
  names() {
    return [...this.repos.keys()].sort();
  }

  /**
   * @param {unknown} name
   * @returns {Repository}
   */
  get(name) {
    if (typeof name !== 'string' || !REPO_NAME.test(name)) throw new ValidationError('invalid repository name');
    let repo = this.repos.get(name);
    if (!repo) {
      this.rescan();
      repo = this.repos.get(name);
    }
    if (!repo) throw new ValidationError(`repository "${name}" not found`, 404);
    return repo;
  }

  /**
   * Resolves a user-supplied revision (branch, tag or commit id).
   * @param {Repository} repo
   * @param {unknown} rev
   * @param {string} field
   */
  resolve(repo, rev, field) {
    if (typeof rev !== 'string' || !(isOid(rev) || rev === 'HEAD' || isValidRefName(rev))) {
      throw new ValidationError(`${field} is not a valid branch, tag or commit`);
    }
    try {
      return repo.resolveCommit(rev);
    } catch (err) {
      throw new ValidationError(`${field}: ${err instanceof Error ? err.message : String(err)}`, 404);
    }
  }

  /**
   * Works out what a change between two revisions contains.
   * @param {string} name
   * @param {unknown} base
   * @param {unknown} head
   */
  snapshot(name, base, head) {
    const repo = this.get(name);
    const baseOid = this.resolve(repo, base, 'base');
    const headOid = this.resolve(repo, head, 'head');
    const bases = repo.mergeBases(baseOid, headOid);
    const mergeBase = bases[0] ?? null;
    return { baseOid, headOid, mergeBase, mergeBaseCount: bases.length };
  }

  /**
   * File diffs for a merge base and head commit (cached).
   * @param {string} name
   * @param {string | null} mergeBase
   * @param {string} headOid
   */
  fileDiffs(name, mergeBase, headOid) {
    const key = `${name}:${mergeBase ?? NULL_OID}:${headOid}`;
    const hit = this.diffCache.get(key);
    if (hit) {
      this.diffCache.delete(key);
      this.diffCache.set(key, hit);
      return hit;
    }
    const repo = this.get(name);
    const oldTree = mergeBase ? repo.readCommit(mergeBase).tree : null;
    const newTree = repo.readCommit(headOid).tree;
    const pairs = splitTypeChanges(diffTrees(repo, oldTree, newTree));
    const diffs = pairs.map((p) => diffFilePair(repo, p));
    this.diffCache.set(key, diffs);
    while (this.diffCache.size > 32) {
      const oldest = this.diffCache.keys().next().value;
      if (oldest === undefined) break;
      this.diffCache.delete(oldest);
    }
    return diffs;
  }

  /**
   * The diff in JSON form. Very large files come without hunks.
   * @param {string} name
   * @param {string | null} mergeBase
   * @param {string} headOid
   */
  diffJson(name, mergeBase, headOid) {
    return this.fileDiffs(name, mergeBase, headOid).map((fd) => {
      const json = fileDiffToJson(fd);
      const tooLarge = fd.additions + fd.deletions > LARGE_FILE_LINES;
      return tooLarge ? { ...json, hunks: [], tooLarge: true } : { ...json, tooLarge: false };
    });
  }

  /**
   * One file of a diff in full, found by its display path. A type change
   * yields two entries with the same path; `index` picks between them.
   * @param {string} name
   * @param {string | null} mergeBase
   * @param {string} headOid
   * @param {string} path
   * @param {number} [index]
   */
  fileJson(name, mergeBase, headOid, path, index = 0) {
    const matches = this.fileDiffs(name, mergeBase, headOid).filter((fd) => bytesToDisplay(fd.pair.path) === path);
    const fd = matches[index];
    if (!fd) throw new ValidationError(`file "${path}" is not part of this diff`, 404);
    return { ...fileDiffToJson(fd), tooLarge: false };
  }

  /**
   * The whole diff as git patch text.
   * @param {string} name
   * @param {string | null} mergeBase
   * @param {string} headOid
   */
  patch(name, mergeBase, headOid) {
    return Buffer.concat(this.fileDiffs(name, mergeBase, headOid).map((fd) => formatFileDiff(fd)));
  }

  /**
   * Lines of a file at a commit, for expanding context in the diff view.
   * @param {string} name
   * @param {string} commit
   * @param {string} path   display path
   * @param {number} from   1-based, inclusive
   * @param {number} to     1-based, inclusive
   */
  fileLines(name, commit, path, from, to) {
    const repo = this.get(name);
    const oid = this.resolve(repo, commit, 'commit');
    const entry = repo.lookupPath(repo.readCommit(oid).tree, displayToBytes(path));
    if (!entry) throw new ValidationError(`file "${path}" does not exist in ${oid.slice(0, 7)}`, 404);
    const content = sideContent(repo, entry.mode, entry.oid);
    const recs = splitRecords(content);
    const start = Math.max(1, from);
    const end = Math.min(recs.length, to);
    /** @type {string[]} */
    const lines = [];
    for (let i = start; i <= end; i++) {
      const rec = /** @type {Buffer} */ (recs[i - 1]);
      const trimmed = rec[rec.length - 1] === 0x0a ? rec.subarray(0, rec.length - 1) : rec;
      lines.push(trimmed.toString('utf8'));
    }
    return { from: start, lines, total: recs.length };
  }

  /**
   * Basic information for the repository list.
   * @param {string} name
   */
  describe(name) {
    const repo = this.get(name);
    const target = repo.headTarget();
    const branches = repo.branches();
    const defaultBranch = target && target.startsWith('refs/heads/') ? target.slice('refs/heads/'.length) : (branches[0] ?? null);
    return { name, defaultBranch, branches, bare: repo.workTree === null };
  }
}
