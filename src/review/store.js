// Persistent storage for reviews: one JSON file per change, written
// atomically (temporary file, fsync, rename) so a crash never leaves a
// half-written change behind.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import {
  LIMITS,
  ValidationError,
  canTransition,
  isChangeStatus,
  isSide,
  isVerdict,
  requirePositiveInt,
  requireString,
} from './model.js';

/** @typedef {import('./model.js').Change} Change */
/** @typedef {import('./model.js').PatchSet} PatchSet */
/** @typedef {import('./model.js').Comment} Comment */
/** @typedef {import('./model.js').Review} Review */

/**
 * Writes a file so that readers see either the old or the new content.
 * @param {string} path
 * @param {string} content
 */
export function writeFileAtomic(path, content) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export class ReviewStore {
  /**
   * @param {string} dataDir
   * @param {{ now?: () => Date }} [options]
   */
  constructor(dataDir, options = {}) {
    this.dir = join(dataDir, 'changes');
    mkdirSync(this.dir, { recursive: true });
    this.now = options.now ?? (() => new Date());
    /** @type {Map<number, Change>} */
    this.changes = new Map();
    for (const name of readdirSync(this.dir)) {
      if (!/^\d+\.json$/.test(name)) continue;
      const change = /** @type {Change} */ (JSON.parse(readFileSync(join(this.dir, name), 'utf8')));
      this.changes.set(change.id, change);
    }
  }

  /** @returns {string} */
  timestamp() {
    return this.now().toISOString();
  }

  /** @param {Change} change */
  save(change) {
    change.updatedAt = this.timestamp();
    writeFileAtomic(join(this.dir, `${change.id}.json`), JSON.stringify(change, null, 2) + '\n');
    this.changes.set(change.id, change);
  }

  /**
   * @param {{ repo?: string, status?: string }} [filter]
   * @returns {Change[]} newest first
   */
  list(filter = {}) {
    return [...this.changes.values()]
      .filter((c) => (!filter.repo || c.repo === filter.repo) && (!filter.status || c.status === filter.status))
      .sort((a, b) => b.id - a.id);
  }

  /**
   * @param {number} id
   * @returns {Change}
   */
  get(id) {
    const change = this.changes.get(id);
    if (!change) throw new ValidationError(`change ${id} not found`, 404);
    return change;
  }

  /**
   * @param {{ repo: string, title: unknown, description: unknown, baseRef: string, headRef: string, author: string, patchSet: Omit<PatchSet, 'number' | 'createdAt'> }} input
   * @returns {Change}
   */
  create(input) {
    const title = requireString(input.title, 'title', { min: 1, max: LIMITS.title }).trim();
    const description = input.description === undefined ? '' : requireString(input.description, 'description', { max: LIMITS.description });
    const id = Math.max(0, ...this.changes.keys()) + 1;
    const now = this.timestamp();
    /** @type {Change} */
    const change = {
      id,
      repo: input.repo,
      title,
      description,
      status: 'open',
      baseRef: input.baseRef,
      headRef: input.headRef,
      author: input.author,
      createdAt: now,
      updatedAt: now,
      patchSets: [{ number: 1, ...input.patchSet, createdAt: now }],
      comments: [],
      reviews: [],
      nextCommentId: 1,
      nextReviewId: 1,
    };
    this.save(change);
    return change;
  }

  /**
   * @param {Change} change
   * @param {string} action
   */
  requireOpen(change, action) {
    if (change.status !== 'open') throw new ValidationError(`cannot ${action}: change ${change.id} is ${change.status}`, 409);
  }

  /**
   * @param {number} id
   * @param {Omit<PatchSet, 'number' | 'createdAt'>} patchSet
   */
  addPatchSet(id, patchSet) {
    const change = this.get(id);
    this.requireOpen(change, 'add a patch set');
    const last = change.patchSets[change.patchSets.length - 1];
    if (last && last.headOid === patchSet.headOid && last.mergeBase === patchSet.mergeBase) {
      throw new ValidationError('the branches have not moved since the last patch set', 409);
    }
    const ps = { number: change.patchSets.length + 1, ...patchSet, createdAt: this.timestamp() };
    change.patchSets.push(ps);
    this.save(change);
    return ps;
  }

  /**
   * Adds a comment or a reply. The caller checks that the anchor exists in
   * the patch set's diff; this checks everything that is purely structural.
   * @param {number} id
   * @param {{ patchSet?: unknown, path?: unknown, side?: unknown, line?: unknown, body: unknown, parentId?: unknown, author: string }} input
   * @returns {Comment}
   */
  addComment(id, input) {
    const change = this.get(id);
    this.requireOpen(change, 'comment');
    const body = requireString(input.body, 'body', { min: 1, max: LIMITS.body });
    const now = this.timestamp();
    /** @type {Comment} */
    let comment;
    if (input.parentId !== undefined && input.parentId !== null) {
      const parent = change.comments.find((c) => c.id === input.parentId);
      if (!parent) throw new ValidationError('the comment being replied to does not exist', 404);
      if (parent.parentId !== null) throw new ValidationError('replies go to the first comment of a thread');
      comment = {
        id: `c${change.nextCommentId}`,
        patchSet: parent.patchSet,
        path: parent.path,
        side: parent.side,
        line: parent.line,
        body,
        author: input.author,
        createdAt: now,
        updatedAt: now,
        parentId: parent.id,
        resolved: false,
      };
    } else {
      const patchSet = requirePositiveInt(input.patchSet, 'patchSet');
      if (patchSet > change.patchSets.length) throw new ValidationError(`patch set ${patchSet} does not exist`, 404);
      const path = requireString(input.path, 'path', { min: 1, max: LIMITS.path });
      if (!isSide(input.side)) throw new ValidationError('side must be "old" or "new"');
      const line = requirePositiveInt(input.line, 'line');
      comment = {
        id: `c${change.nextCommentId}`,
        patchSet,
        path,
        side: input.side,
        line,
        body,
        author: input.author,
        createdAt: now,
        updatedAt: now,
        parentId: null,
        resolved: false,
      };
    }
    change.nextCommentId += 1;
    change.comments.push(comment);
    this.save(change);
    return comment;
  }

  /**
   * Edits a comment's text (author only) or resolves/reopens a thread.
   * @param {number} id
   * @param {string} commentId
   * @param {{ body?: unknown, resolved?: unknown, author: string }} input
   */
  updateComment(id, commentId, input) {
    const change = this.get(id);
    const comment = change.comments.find((c) => c.id === commentId);
    if (!comment) throw new ValidationError(`comment ${commentId} not found`, 404);
    if (input.body !== undefined) {
      if (comment.author !== input.author) throw new ValidationError('only the author can edit a comment', 403);
      comment.body = requireString(input.body, 'body', { min: 1, max: LIMITS.body });
      // updatedAt records text edits only, so the UI can show "edited".
      comment.updatedAt = this.timestamp();
    }
    if (input.resolved !== undefined) {
      if (typeof input.resolved !== 'boolean') throw new ValidationError('resolved must be true or false');
      if (comment.parentId !== null) throw new ValidationError('only a thread (its first comment) can be resolved');
      comment.resolved = input.resolved;
    }
    this.save(change);
    return comment;
  }

  /**
   * @param {number} id
   * @param {{ patchSet: unknown, verdict: unknown, body?: unknown, author: string }} input
   * @returns {Review}
   */
  addReview(id, input) {
    const change = this.get(id);
    this.requireOpen(change, 'review');
    const patchSet = requirePositiveInt(input.patchSet, 'patchSet');
    if (patchSet !== change.patchSets.length) {
      throw new ValidationError(`reviews apply to the latest patch set (${change.patchSets.length})`, 409);
    }
    if (!isVerdict(input.verdict)) throw new ValidationError('verdict must be approve, request_changes or comment');
    const body = input.body === undefined ? '' : requireString(input.body, 'body', { max: LIMITS.body });
    if (input.verdict === 'comment' && body.trim() === '') throw new ValidationError('a comment-only review needs some text');
    /** @type {Review} */
    const review = {
      id: `r${change.nextReviewId}`,
      patchSet,
      verdict: input.verdict,
      body,
      author: input.author,
      createdAt: this.timestamp(),
    };
    change.nextReviewId += 1;
    change.reviews.push(review);
    this.save(change);
    return review;
  }

  /**
   * @param {number} id
   * @param {unknown} status
   */
  setStatus(id, status) {
    const change = this.get(id);
    if (!isChangeStatus(status)) throw new ValidationError('status must be open, merged or abandoned');
    if (!canTransition(change.status, status)) {
      throw new ValidationError(`a change that is ${change.status} cannot become ${status}`, 409);
    }
    change.status = status;
    this.save(change);
    return change;
  }

  /**
   * Edits the title and description.
   * @param {number} id
   * @param {{ title?: unknown, description?: unknown }} input
   */
  updateDetails(id, input) {
    const change = this.get(id);
    if (input.title !== undefined) change.title = requireString(input.title, 'title', { min: 1, max: LIMITS.title }).trim();
    if (input.description !== undefined) change.description = requireString(input.description, 'description', { max: LIMITS.description });
    this.save(change);
    return change;
  }
}
