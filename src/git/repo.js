// A read-only view of a git repository on disk, with no dependency on the
// git command-line tool: loose objects, packs, alternates and refs.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  isOid,
  parseCommit,
  parseLooseObject,
  parseTag,
  parseTree,
  isTreeMode,
} from './objects.js';
import { Pack } from './pack.js';

/** @typedef {import('./objects.js').RawObject} RawObject */
/** @typedef {import('./objects.js').Commit} Commit */
/** @typedef {import('./objects.js').TreeEntry} TreeEntry */
/** @typedef {import('./objects.js').Tag} Tag */

/**
 * @typedef {object} Ref
 * @property {string} name     full name, for example refs/heads/main
 * @property {string} oid      what the ref points at
 * @property {string | null} peeled  for annotated tags, the commit they point at
 */

export class NotFoundError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
  }
}

/**
 * Checks a ref name against git's rules (check-ref-format), so that user
 * input can never be used to reach files outside the refs directory.
 * @param {string} name
 */
export function isValidRefName(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) return false;
  if (name === '@' || name.startsWith('-') || name.startsWith('/') || name.endsWith('/')) return false;
  if (name.endsWith('.') || name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  // Control characters, space and the special characters git forbids.
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  for (const part of name.split('/')) {
    if (part.startsWith('.') || part.endsWith('.lock')) return false;
  }
  return true;
}

export class Repository {
  /**
   * @param {string} gitDir  path of the .git directory (or a bare repository)
   * @param {string | null} workTree
   */
  constructor(gitDir, workTree) {
    this.gitDir = gitDir;
    this.workTree = workTree;
    // A linked worktree keeps HEAD in its own gitdir, and shares objects and
    // refs with the main repository through the "commondir" file.
    const commonFile = join(gitDir, 'commondir');
    this.commonDir = existsSync(commonFile) ? resolve(gitDir, readFileSync(commonFile, 'utf8').trim()) : gitDir;
    /** @type {string[]} */
    this.objectDirs = [];
    this.addObjectDir(join(this.commonDir, 'objects'), 0);
    /** @type {Pack[] | null} */
    this._packs = null;
    /** @type {Map<string, Commit>} */
    this.commitCache = new Map();
  }

  /**
   * Opens a repository from a working tree or a bare repository directory.
   * @param {string} dir
   */
  static open(dir) {
    const root = resolve(dir);
    const dotGit = join(root, '.git');
    if (existsSync(dotGit)) {
      const st = statSync(dotGit);
      if (st.isDirectory()) return new Repository(dotGit, root);
      const text = readFileSync(dotGit, 'utf8');
      const m = /^gitdir: (.+)$/m.exec(text);
      if (!m || !m[1]) throw new Error(`${dotGit} is not a valid gitdir file`);
      const target = m[1].trim();
      return new Repository(isAbsolute(target) ? target : resolve(root, target), root);
    }
    if (existsSync(join(root, 'HEAD')) && existsSync(join(root, 'objects')) && existsSync(join(root, 'refs'))) {
      return new Repository(root, null);
    }
    throw new NotFoundError(`${root} is not a git repository`);
  }

  /** @param {string} dir */
  static isRepository(dir) {
    try {
      Repository.open(dir);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * @param {string} dir
   * @param {number} depth
   */
  addObjectDir(dir, depth) {
    if (this.objectDirs.includes(dir) || depth > 5) return;
    this.objectDirs.push(dir);
    const alternates = join(dir, 'info', 'alternates');
    if (!existsSync(alternates)) return;
    for (const line of readFileSync(alternates, 'utf8').split('\n')) {
      const path = line.trim();
      if (!path || path.startsWith('#')) continue;
      this.addObjectDir(isAbsolute(path) ? path : resolve(dir, path), depth + 1);
    }
  }

  /** All packs in all object directories, loaded lazily. */
  get packs() {
    if (!this._packs) {
      /** @type {Pack[]} */
      const packs = [];
      for (const dir of this.objectDirs) {
        const packDir = join(dir, 'pack');
        if (!existsSync(packDir)) continue;
        for (const name of readdirSync(packDir).sort()) {
          if (!name.endsWith('.idx')) continue;
          const packPath = join(packDir, name.slice(0, -4) + '.pack');
          if (existsSync(packPath)) packs.push(new Pack(packPath, join(packDir, name)));
        }
      }
      this._packs = packs;
    }
    return this._packs;
  }

  /** Forgets cached pack lists and refs, for example after the repository changed. */
  refresh() {
    this._packs = null;
  }

  /**
   * Reads any object by its full id.
   * @param {string} oid
   * @returns {RawObject}
   */
  readObject(oid) {
    if (!isOid(oid)) throw new NotFoundError(`invalid object id "${oid}"`);
    for (const dir of this.objectDirs) {
      const path = join(dir, oid.slice(0, 2), oid.slice(2));
      if (existsSync(path)) return parseLooseObject(inflateSync(readFileSync(path)));
    }
    const raw = Buffer.from(oid, 'hex');
    for (const pack of this.packs) {
      const offset = pack.index.find(raw);
      if (offset >= 0) return pack.readAt(offset, (base) => this.readObject(base));
    }
    // A new pack may have appeared since the list was loaded (gc, fetch).
    if (this._packs) {
      this._packs = null;
      for (const pack of this.packs) {
        const offset = pack.index.find(raw);
        if (offset >= 0) return pack.readAt(offset, (base) => this.readObject(base));
      }
    }
    throw new NotFoundError(`object ${oid} not found`);
  }

  /** @param {string} oid */
  hasObject(oid) {
    try {
      this.readObject(oid);
      return true;
    } catch (err) {
      if (err instanceof NotFoundError) return false;
      throw err;
    }
  }

  /**
   * @param {string} oid
   * @param {import('./objects.js').ObjectType} type
   */
  readTyped(oid, type) {
    const obj = this.readObject(oid);
    if (obj.type !== type) throw new Error(`object ${oid} is a ${obj.type}, not a ${type}`);
    return obj.data;
  }

  /**
   * @param {string} oid
   * @returns {Commit}
   */
  readCommit(oid) {
    const hit = this.commitCache.get(oid);
    if (hit) return hit;
    const commit = parseCommit(oid, this.readTyped(oid, 'commit'));
    this.commitCache.set(oid, commit);
    return commit;
  }

  /**
   * @param {string} oid
   * @returns {TreeEntry[]}
   */
  readTree(oid) {
    return parseTree(this.readTyped(oid, 'tree'));
  }

  /** @param {string} oid */
  readBlob(oid) {
    return this.readTyped(oid, 'blob');
  }

  /**
   * @param {string} oid
   * @returns {Tag}
   */
  readTag(oid) {
    return parseTag(oid, this.readTyped(oid, 'tag'));
  }

  /**
   * Follows annotated tags until reaching a non-tag object.
   * @param {string} oid
   */
  peel(oid) {
    let current = oid;
    for (let i = 0; i < 20; i++) {
      const obj = this.readObject(current);
      if (obj.type !== 'tag') return current;
      current = parseTag(current, obj.data).object;
    }
    throw new Error(`tag chain from ${oid} is too long`);
  }

  /**
   * Reads one ref file or packed-refs entry, following symbolic refs.
   * Returns null when the ref does not exist.
   * @param {string} name   full ref name or HEAD
   * @returns {string | null}
   */
  readRef(name) {
    let current = name;
    for (let depth = 0; depth < 10; depth++) {
      if (current !== 'HEAD' && !(current.startsWith('refs/') && isValidRefName(current))) return null;
      const perWorktree = current === 'HEAD' || current.startsWith('refs/worktree/') || current.startsWith('refs/bisect/');
      const path = join(perWorktree ? this.gitDir : this.commonDir, current);
      let text = null;
      if (existsSync(path) && statSync(path).isFile()) text = readFileSync(path, 'utf8').trim();
      if (text === null) {
        const packed = this.packedRefs().get(current);
        return packed ? packed.oid : null;
      }
      if (text.startsWith('ref: ')) {
        current = text.slice(5).trim();
        continue;
      }
      return isOid(text) ? text : null;
    }
    return null;
  }

  /**
   * The ref HEAD points at (for example refs/heads/main), or null when detached.
   * @returns {string | null}
   */
  headTarget() {
    const path = join(this.gitDir, 'HEAD');
    if (!existsSync(path)) return null;
    const text = readFileSync(path, 'utf8').trim();
    return text.startsWith('ref: ') ? text.slice(5).trim() : null;
  }

  /** @returns {Map<string, {oid: string, peeled: string | null}>} */
  packedRefs() {
    /** @type {Map<string, {oid: string, peeled: string | null}>} */
    const refs = new Map();
    const path = join(this.commonDir, 'packed-refs');
    if (!existsSync(path)) return refs;
    let last = null;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('^')) {
        if (last) last.peeled = line.slice(1).trim();
        continue;
      }
      const sp = line.indexOf(' ');
      const oid = line.slice(0, sp);
      const name = line.slice(sp + 1).trim();
      if (!isOid(oid)) continue;
      last = { oid, peeled: /** @type {string | null} */ (null) };
      refs.set(name, last);
    }
    return refs;
  }

  /**
   * Lists every ref under refs/, loose refs taking precedence over packed ones.
   * @returns {Ref[]}
   */
  listRefs() {
    /** @type {Map<string, Ref>} */
    const result = new Map();
    for (const [name, value] of this.packedRefs()) {
      result.set(name, { name, oid: value.oid, peeled: value.peeled });
    }
    /** @param {string} dir @param {string} prefix */
    const walk = (dir, prefix) => {
      if (!existsSync(dir)) return;
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const name = `${prefix}/${ent.name}`;
        if (ent.isDirectory()) walk(join(dir, ent.name), name);
        else if (ent.isFile() && isValidRefName(name)) {
          const oid = this.readRef(name);
          if (oid) result.set(name, { name, oid, peeled: null });
        }
      }
    };
    walk(join(this.commonDir, 'refs'), 'refs');
    const refs = [...result.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ref of refs) {
      if (ref.name.startsWith('refs/tags/') && ref.peeled === null) {
        try {
          const peeled = this.peel(ref.oid);
          if (peeled !== ref.oid) ref.peeled = peeled;
        } catch {
          // A dangling tag is listed without a peeled value.
        }
      }
    }
    return refs;
  }

  /** @returns {string[]} short branch names */
  branches() {
    return this.listRefs()
      .filter((r) => r.name.startsWith('refs/heads/'))
      .map((r) => r.name.slice('refs/heads/'.length));
  }

  /**
   * Resolves a revision to a commit id: a full object id, HEAD, a full ref
   * name, or a short branch, tag or remote name (in git's lookup order).
   * Annotated tags are peeled.
   * @param {string} rev
   * @returns {string}
   */
  resolveCommit(rev) {
    let oid = null;
    if (isOid(rev)) {
      oid = rev;
    } else if (rev === 'HEAD' || rev.startsWith('refs/')) {
      oid = this.readRef(rev);
    } else if (isValidRefName(rev)) {
      for (const candidate of [`refs/${rev}`, `refs/tags/${rev}`, `refs/heads/${rev}`, `refs/remotes/${rev}`, `refs/remotes/${rev}/HEAD`]) {
        oid = this.readRef(candidate);
        if (oid) break;
      }
    }
    if (!oid) throw new NotFoundError(`unknown revision "${rev}"`);
    const peeled = this.peel(oid);
    if (this.readObject(peeled).type !== 'commit') throw new NotFoundError(`"${rev}" is not a commit`);
    return peeled;
  }

  /**
   * Commits reachable from a starting point, newest first by committer date.
   * @param {string} start  commit id
   * @param {number} limit
   * @param {Set<string>} [exclude]  stop at (and hide) these commits and their ancestors
   * @returns {Commit[]}
   */
  log(start, limit, exclude) {
    const hidden = exclude ? this.ancestors([...exclude]) : new Set();
    /** @type {Commit[]} */
    const out = [];
    /** @type {Commit[]} */
    const queue = [];
    const seen = new Set();
    if (!hidden.has(start)) {
      queue.push(this.readCommit(start));
      seen.add(start);
    }
    while (queue.length > 0 && out.length < limit) {
      // Pick the newest commit in the queue (queues stay small in practice).
      let best = 0;
      for (let i = 1; i < queue.length; i++) {
        const a = /** @type {Commit} */ (queue[i]);
        const b = /** @type {Commit} */ (queue[best]);
        if (a.committer.time > b.committer.time) best = i;
      }
      const commit = /** @type {Commit} */ (queue.splice(best, 1)[0]);
      out.push(commit);
      for (const parent of commit.parents) {
        if (seen.has(parent) || hidden.has(parent)) continue;
        seen.add(parent);
        queue.push(this.readCommit(parent));
      }
    }
    return out;
  }

  /**
   * Every commit reachable from the given commits, including themselves.
   * @param {string[]} starts
   * @returns {Set<string>}
   */
  ancestors(starts) {
    const seen = new Set();
    const stack = [...starts];
    while (stack.length > 0) {
      const oid = /** @type {string} */ (stack.pop());
      if (seen.has(oid)) continue;
      seen.add(oid);
      for (const parent of this.readCommit(oid).parents) {
        if (!seen.has(parent)) stack.push(parent);
      }
    }
    return seen;
  }

  /**
   * The best common ancestors of two commits, like `git merge-base --all`.
   * A common ancestor is "best" when no other common ancestor descends from it.
   * @param {string} a
   * @param {string} b
   * @returns {string[]}
   */
  mergeBases(a, b) {
    const fromA = this.ancestors([a]);
    // Walk from b, stopping at the first common commit on every path.
    /** @type {Set<string>} */
    const candidates = new Set();
    const seen = new Set();
    const stack = [b];
    while (stack.length > 0) {
      const oid = /** @type {string} */ (stack.pop());
      if (seen.has(oid)) continue;
      seen.add(oid);
      if (fromA.has(oid)) {
        candidates.add(oid);
        continue;
      }
      for (const parent of this.readCommit(oid).parents) stack.push(parent);
    }
    if (candidates.size <= 1) return [...candidates];
    // Drop candidates that are ancestors of another candidate.
    const dominated = new Set();
    for (const c of candidates) {
      const parents = this.readCommit(c).parents;
      for (const anc of this.ancestors(parents)) {
        if (candidates.has(anc)) dominated.add(anc);
      }
    }
    return [...candidates].filter((c) => !dominated.has(c)).sort();
  }

  /**
   * Looks up a path (latin1 byte string, "/"-separated) in a tree.
   * @param {string} treeOid
   * @param {string} path
   * @returns {TreeEntry | null}
   */
  lookupPath(treeOid, path) {
    const parts = path.split('/');
    let tree = treeOid;
    for (let i = 0; i < parts.length; i++) {
      const entry = this.readTree(tree).find((e) => e.name === parts[i]);
      if (!entry) return null;
      if (i === parts.length - 1) return entry;
      if (!isTreeMode(entry.mode)) return null;
      tree = entry.oid;
    }
    return null;
  }

  /** Every object id stored in the repository (loose and packed). */
  allObjectIds() {
    const ids = new Set();
    for (const dir of this.objectDirs) {
      if (!existsSync(dir)) continue;
      for (const fan of readdirSync(dir)) {
        if (!/^[0-9a-f]{2}$/.test(fan)) continue;
        for (const rest of readdirSync(join(dir, fan))) {
          if (/^[0-9a-f]{38}$/.test(rest)) ids.add(fan + rest);
        }
      }
    }
    for (const pack of this.packs) for (const oid of pack.index.oids()) ids.add(oid);
    return ids;
  }
}
