// The Redline HTTP server: a JSON API for repositories and reviews, plus the
// static web UI. It only listens on the loopback interface and checks the
// Host and Origin headers, so other websites cannot drive it from a browser.
import { createServer } from 'node:http';
import { threads, reviewSummary, changeSummary, ValidationError, requirePositiveInt } from '../review/model.js';
import { MAX_BODY_BYTES, readJson, sendError, sendJson, send, serveStatic } from './http.js';
import { LARGE_FILE_LINES } from './repos.js';

/** @typedef {import('./repos.js').RepoRegistry} RepoRegistry */
/** @typedef {import('../review/store.js').ReviewStore} ReviewStore */
/** @typedef {import('../review/model.js').Change} Change */

/**
 * @typedef {object} AppOptions
 * @property {RepoRegistry} registry
 * @property {ReviewStore} store
 * @property {string} publicDir
 * @property {string} user      the name used for comments and reviews
 */

/**
 * @typedef {object} Ctx
 * @property {import('node:http').IncomingMessage} req
 * @property {import('node:http').ServerResponse} res
 * @property {URL} url
 * @property {string[]} params
 */

/** @typedef {(ctx: Ctx) => Promise<void> | void} Handler */

/**
 * @param {import('../git/objects.js').Commit} c
 */
function commitJson(c) {
  return {
    oid: c.oid,
    shortOid: c.oid.slice(0, 7),
    subject: c.message.split('\n')[0] ?? '',
    message: c.message,
    author: c.author.name,
    time: c.author.time,
    parents: c.parents,
  };
}

/**
 * @param {URL} url
 * @param {string} name
 */
function queryInt(url, name) {
  const raw = url.searchParams.get(name);
  if (raw === null || !/^\d{1,9}$/.test(raw)) throw new ValidationError(`query parameter ${name} must be a positive whole number`);
  return requirePositiveInt(Number(raw), name);
}

/**
 * @param {URL} url
 * @param {string} name
 */
function queryString(url, name) {
  const value = url.searchParams.get(name);
  if (value === null || value === '') throw new ValidationError(`query parameter ${name} is required`);
  return value;
}

/** @param {string} raw */
function changeId(raw) {
  if (!/^\d{1,9}$/.test(raw)) throw new ValidationError('invalid change id', 404);
  return Number(raw);
}

/**
 * @param {AppOptions} options
 */
export function createApp(options) {
  const { registry, store, publicDir, user } = options;

  /**
   * @param {Change} change
   * @param {number} number
   */
  const patchSetOf = (change, number) => {
    const ps = change.patchSets.find((p) => p.number === number);
    if (!ps) throw new ValidationError(`patch set ${number} does not exist`, 404);
    return ps;
  };

  /** @param {Change} change */
  const changeJson = (change) => ({
    ...change,
    summary: { ...changeSummary(change), ...reviewSummary(change) },
    threads: threads(change),
  });

  /**
   * Checks that a new comment's anchor is a real line of a file in the diff.
   * @param {Change} change
   * @param {Record<string, unknown>} body
   */
  const checkAnchor = (change, body) => {
    if (body['parentId'] !== undefined && body['parentId'] !== null) return;
    const number = requirePositiveInt(body['patchSet'], 'patchSet');
    const ps = patchSetOf(change, number);
    const path = body['path'];
    const files = registry.diffJson(change.repo, ps.mergeBase, ps.headOid).filter((f) => f.path === path);
    if (files.length === 0) throw new ValidationError('comments must be on a file that is part of the change');
    const side = body['side'];
    const line = body['line'];
    const ok = files.some((f) => {
      const exists = side === 'old' ? f.oldMode !== null : f.newMode !== null;
      if (!exists || f.binary || typeof line !== 'number') return false;
      const commit = side === 'old' ? ps.mergeBase : ps.headOid;
      if (!commit) return false;
      const { total } = registry.fileLines(change.repo, commit, f.path, 1, 0);
      return line >= 1 && line <= total;
    });
    if (!ok) throw new ValidationError('comments must be on a line that exists on that side of the file');
  };

  /** @type {Array<{ method: string, pattern: RegExp, handler: Handler }>} */
  const routes = [];
  /**
   * @param {string} method
   * @param {string} path  with :param segments
   * @param {Handler} handler
   */
  const route = (method, path, handler) => {
    const pattern = new RegExp('^' + path.replace(/:[a-z]+/g, '([^/]+)') + '$');
    routes.push({ method, pattern, handler });
  };

  route('GET', '/api/info', ({ res }) => sendJson(res, 200, { user, largeFileLines: LARGE_FILE_LINES }));

  route('GET', '/api/repos', ({ res }) => {
    registry.rescan();
    sendJson(res, 200, registry.names().map((n) => registry.describe(n)));
  });

  route('GET', '/api/repos/:name', ({ res, params }) => {
    const name = /** @type {string} */ (params[0]);
    const info = registry.describe(name);
    const repo = registry.get(name);
    const refs = repo.listRefs().map((r) => ({ name: r.name, oid: r.peeled ?? r.oid }));
    sendJson(res, 200, { ...info, refs });
  });

  route('GET', '/api/repos/:name/log', ({ res, params, url }) => {
    const name = /** @type {string} */ (params[0]);
    const repo = registry.get(name);
    const rev = url.searchParams.get('rev') ?? 'HEAD';
    const limit = Math.min(url.searchParams.has('limit') ? queryInt(url, 'limit') : 30, 500);
    const start = registry.resolve(repo, rev, 'rev');
    sendJson(res, 200, repo.log(start, limit).map(commitJson));
  });

  route('GET', '/api/repos/:name/compare', ({ res, params, url }) => {
    const name = /** @type {string} */ (params[0]);
    const snap = registry.snapshot(name, url.searchParams.get('base'), url.searchParams.get('head'));
    const repo = registry.get(name);
    const commits = repo.log(snap.headOid, 100, new Set([snap.baseOid])).map(commitJson);
    const files = registry.diffJson(name, snap.mergeBase, snap.headOid).map(({ hunks: _h, ...rest }) => rest);
    sendJson(res, 200, { ...snap, commits, files });
  });

  route('GET', '/api/repos/:name/lines', ({ res, params, url }) => {
    const name = /** @type {string} */ (params[0]);
    const from = queryInt(url, 'from');
    const to = queryInt(url, 'to');
    if (to < from || to - from > 5000) throw new ValidationError('line range must be between 1 and 5000 lines');
    sendJson(res, 200, registry.fileLines(name, queryString(url, 'commit'), queryString(url, 'path'), from, to));
  });

  route('GET', '/api/changes', ({ res, url }) => {
    const repo = url.searchParams.get('repo') ?? undefined;
    const status = url.searchParams.get('status') ?? undefined;
    sendJson(res, 200, store.list({ repo, status }).map(changeSummary));
  });

  route('POST', '/api/changes', async ({ req, res }) => {
    const body = await readJson(req);
    registry.get(body['repo']);
    const name = String(body['repo']);
    const snap = registry.snapshot(name, body['base'], body['head']);
    if (snap.mergeBase === snap.headOid) throw new ValidationError('the head has no commits that are not already in the base', 409);
    const change = store.create({
      repo: name,
      title: body['title'],
      description: body['description'],
      baseRef: /** @type {string} */ (body['base']),
      headRef: /** @type {string} */ (body['head']),
      author: user,
      patchSet: { headOid: snap.headOid, baseOid: snap.baseOid, mergeBase: snap.mergeBase },
    });
    sendJson(res, 201, changeJson(change));
  });

  route('GET', '/api/changes/:id', ({ res, params }) => {
    sendJson(res, 200, changeJson(store.get(changeId(/** @type {string} */ (params[0])))));
  });

  route('PATCH', '/api/changes/:id', async ({ req, res, params }) => {
    const id = changeId(/** @type {string} */ (params[0]));
    const body = await readJson(req);
    store.get(id);
    if (body['title'] !== undefined || body['description'] !== undefined) {
      store.updateDetails(id, { title: body['title'], description: body['description'] });
    }
    if (body['status'] !== undefined) store.setStatus(id, body['status']);
    sendJson(res, 200, changeJson(store.get(id)));
  });

  route('POST', '/api/changes/:id/patchsets', async ({ req, res, params }) => {
    const id = changeId(/** @type {string} */ (params[0]));
    await readJson(req);
    const change = store.get(id);
    const snap = registry.snapshot(change.repo, change.baseRef, change.headRef);
    store.addPatchSet(id, { headOid: snap.headOid, baseOid: snap.baseOid, mergeBase: snap.mergeBase });
    sendJson(res, 201, changeJson(store.get(id)));
  });

  route('GET', '/api/changes/:id/diff', ({ res, params, url }) => {
    const change = store.get(changeId(/** @type {string} */ (params[0])));
    const ps = patchSetOf(change, url.searchParams.has('ps') ? queryInt(url, 'ps') : change.patchSets.length);
    sendJson(res, 200, { patchSet: ps, files: registry.diffJson(change.repo, ps.mergeBase, ps.headOid) });
  });

  route('GET', '/api/changes/:id/file', ({ res, params, url }) => {
    const change = store.get(changeId(/** @type {string} */ (params[0])));
    const ps = patchSetOf(change, queryInt(url, 'ps'));
    const index = url.searchParams.has('index') ? Number(url.searchParams.get('index')) : 0;
    if (!Number.isInteger(index) || index < 0 || index > 1) throw new ValidationError('index must be 0 or 1');
    sendJson(res, 200, registry.fileJson(change.repo, ps.mergeBase, ps.headOid, queryString(url, 'path'), index));
  });

  route('GET', '/api/changes/:id/patch', ({ res, params, url }) => {
    const change = store.get(changeId(/** @type {string} */ (params[0])));
    const ps = patchSetOf(change, url.searchParams.has('ps') ? queryInt(url, 'ps') : change.patchSets.length);
    send(res, 200, registry.patch(change.repo, ps.mergeBase, ps.headOid), 'text/plain; charset=utf-8', {
      'Content-Disposition': `inline; filename="change-${change.id}-ps${ps.number}.patch"`,
      'Cache-Control': 'no-store',
    });
  });

  route('POST', '/api/changes/:id/comments', async ({ req, res, params }) => {
    const id = changeId(/** @type {string} */ (params[0]));
    const body = await readJson(req);
    const change = store.get(id);
    store.requireOpen(change, 'comment');
    checkAnchor(change, body);
    const comment = store.addComment(id, {
      patchSet: body['patchSet'],
      path: body['path'],
      side: body['side'],
      line: body['line'],
      body: body['body'],
      parentId: body['parentId'],
      author: user,
    });
    sendJson(res, 201, comment);
  });

  route('PATCH', '/api/changes/:id/comments/:cid', async ({ req, res, params }) => {
    const id = changeId(/** @type {string} */ (params[0]));
    const cid = /** @type {string} */ (params[1]);
    if (!/^c\d{1,9}$/.test(cid)) throw new ValidationError('invalid comment id', 404);
    const body = await readJson(req);
    sendJson(res, 200, store.updateComment(id, cid, { body: body['body'], resolved: body['resolved'], author: user }));
  });

  route('POST', '/api/changes/:id/reviews', async ({ req, res, params }) => {
    const id = changeId(/** @type {string} */ (params[0]));
    const body = await readJson(req);
    const review = store.addReview(id, { patchSet: body['patchSet'], verdict: body['verdict'], body: body['body'], author: user });
    sendJson(res, 201, review);
  });

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  const handle = async (req, res) => {
    const method = req.method ?? 'GET';
    const address = /** @type {import('node:net').AddressInfo | null} */ (server.address());
    const port = address ? address.port : 0;
    const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
    const host = req.headers.host ?? '';
    if (!allowedHosts.includes(host)) return sendError(res, 403, 'unexpected Host header');

    if (method !== 'GET' && method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin !== undefined && origin !== `http://${host}`) return sendError(res, 403, 'cross-origin request refused');
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin' && site !== 'none') return sendError(res, 403, 'cross-site request refused');
    }

    let url;
    try {
      url = new URL(req.url ?? '/', `http://${host}`);
    } catch {
      return sendError(res, 400, 'bad request URL');
    }
    let path;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return sendError(res, 400, 'bad request URL');
    }

    if (path.startsWith('/api/')) {
      const matching = routes.filter((r) => r.pattern.test(url.pathname));
      const match = matching.find((r) => r.method === method);
      if (!match) {
        return matching.length > 0 ? sendError(res, 405, 'method not allowed') : sendError(res, 404, 'no such API endpoint');
      }
      const params = /** @type {RegExpExecArray} */ (match.pattern.exec(url.pathname)).slice(1).map((p) => decodeURIComponent(p));
      await match.handler({ req, res, url, params });
      return;
    }
    if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    if (await serveStatic(res, publicDir, path)) return;
    // Client-side routes all load the app shell.
    if (!path.includes('.') && (await serveStatic(res, publicDir, '/'))) return;
    sendError(res, 404, 'not found');
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof ValidationError) {
        if (err.status === 413) res.setHeader('Connection', 'close');
        sendError(res, err.status, err.message);
      } else {
        console.error(err);
        sendError(res, 500, 'internal error');
      }
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.maxHeadersCount = 100;
  return server;
}

export { MAX_BODY_BYTES };
