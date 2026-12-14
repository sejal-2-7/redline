// The review data model: changes, patch sets, comment threads and verdicts,
// with the validation rules that keep stored data consistent.

/**
 * @typedef {'open' | 'merged' | 'abandoned'} ChangeStatus
 * @typedef {'approve' | 'request_changes' | 'comment'} Verdict
 * @typedef {'old' | 'new'} Side
 */

/**
 * @typedef {object} PatchSet
 * @property {number} number      1-based
 * @property {string} headOid     tip of the head branch when the patch set was taken
 * @property {string} baseOid     tip of the base branch at that time
 * @property {string | null} mergeBase  the commit the diff is taken against (null: root commit)
 * @property {string} createdAt
 */

/**
 * @typedef {object} Comment
 * @property {string} id
 * @property {number} patchSet
 * @property {string} path
 * @property {Side} side
 * @property {number} line        1-based line number on that side
 * @property {string} body
 * @property {string} author
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {string | null} parentId  null for the first comment of a thread
 * @property {boolean} resolved   meaningful on thread roots only
 */

/**
 * @typedef {object} Review
 * @property {string} id
 * @property {number} patchSet
 * @property {Verdict} verdict
 * @property {string} body
 * @property {string} author
 * @property {string} createdAt
 */

/**
 * @typedef {object} Change
 * @property {number} id
 * @property {string} repo
 * @property {string} title
 * @property {string} description
 * @property {ChangeStatus} status
 * @property {string} baseRef
 * @property {string} headRef
 * @property {string} author
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {PatchSet[]} patchSets
 * @property {Comment[]} comments
 * @property {Review[]} reviews
 * @property {number} nextCommentId
 * @property {number} nextReviewId
 */

/** An error whose message is safe to show to the user, with an HTTP status. */
export class ValidationError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   */
  constructor(message, status = 400) {
    super(message);
    this.name = 'ValidationError';
    this.status = status;
  }
}

export const LIMITS = {
  title: 200,
  description: 20_000,
  body: 10_000,
  path: 4096,
  author: 100,
};

/**
 * @param {unknown} value
 * @param {string} field
 * @param {{ min?: number, max: number }} bounds
 * @returns {string}
 */
export function requireString(value, field, bounds) {
  if (typeof value !== 'string') throw new ValidationError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length < (bounds.min ?? 0)) throw new ValidationError(`${field} is required`);
  if (value.length > bounds.max) throw new ValidationError(`${field} is too long (at most ${bounds.max} characters)`);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
export function requirePositiveInt(value, field) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1e9) {
    throw new ValidationError(`${field} must be a positive whole number`);
  }
  return value;
}

/**
 * Returns the root comment of every thread, each with its replies.
 * @param {Change} change
 * @returns {Array<{ root: Comment, replies: Comment[] }>}
 */
export function threads(change) {
  /** @type {Map<string, { root: Comment, replies: Comment[] }>} */
  const byRoot = new Map();
  for (const c of change.comments) {
    if (c.parentId === null) byRoot.set(c.id, { root: c, replies: [] });
  }
  for (const c of change.comments) {
    if (c.parentId !== null) byRoot.get(c.parentId)?.replies.push(c);
  }
  return [...byRoot.values()];
}

/**
 * The latest verdict of every reviewer on the latest patch set, and the
 * overall state derived from them.
 * @param {Change} change
 */
export function reviewSummary(change) {
  const latest = change.patchSets.length;
  /** @type {Map<string, Verdict>} */
  const byAuthor = new Map();
  for (const r of change.reviews) {
    if (r.patchSet === latest && r.verdict !== 'comment') byAuthor.set(r.author, r.verdict);
  }
  const verdicts = [...byAuthor.entries()].map(([author, verdict]) => ({ author, verdict }));
  const blocked = verdicts.some((v) => v.verdict === 'request_changes');
  const approved = !blocked && verdicts.some((v) => v.verdict === 'approve');
  const openThreads = threads(change).filter((t) => !t.root.resolved).length;
  return {
    verdicts,
    state: blocked ? 'changes_requested' : approved ? 'approved' : 'pending',
    openThreads,
  };
}

/**
 * The summary shown in change lists.
 * @param {Change} change
 */
export function changeSummary(change) {
  const summary = reviewSummary(change);
  return {
    id: change.id,
    repo: change.repo,
    title: change.title,
    status: change.status,
    baseRef: change.baseRef,
    headRef: change.headRef,
    author: change.author,
    createdAt: change.createdAt,
    updatedAt: change.updatedAt,
    patchSets: change.patchSets.length,
    comments: change.comments.length,
    reviewState: summary.state,
    openThreads: summary.openThreads,
  };
}

/** @param {unknown} v @returns {v is ChangeStatus} */
export function isChangeStatus(v) {
  return v === 'open' || v === 'merged' || v === 'abandoned';
}

/** @param {unknown} v @returns {v is Verdict} */
export function isVerdict(v) {
  return v === 'approve' || v === 'request_changes' || v === 'comment';
}

/** @param {unknown} v @returns {v is Side} */
export function isSide(v) {
  return v === 'old' || v === 'new';
}

/**
 * Which status changes are allowed.
 * @param {ChangeStatus} from
 * @param {ChangeStatus} to
 */
export function canTransition(from, to) {
  if (from === 'open') return to === 'merged' || to === 'abandoned';
  if (from === 'abandoned') return to === 'open';
  return false;
}
