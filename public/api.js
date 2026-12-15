// A thin wrapper around the Redline JSON API.

/**
 * @param {string} path
 * @param {RequestInit} [init]
 * @returns {Promise<any>}
 */
async function request(path, init) {
  const res = await fetch(path, init);
  const type = res.headers.get('content-type') ?? '';
  const body = type.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    const message = body && typeof body === 'object' && 'error' in body ? String(body.error) : `HTTP ${res.status}`;
    throw new Error(message);
  }
  return body;
}

/**
 * @param {string} path
 * @param {string} method
 * @param {unknown} body
 */
function sendJson(path, method, body) {
  return request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
}

/** @param {Record<string, string | number | undefined>} params */
function query(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

export const api = {
  info: () => request('/api/info'),
  repos: () => request('/api/repos'),
  /** @param {string} name */
  repo: (name) => request(`/api/repos/${encodeURIComponent(name)}`),
  /** @param {string} name @param {string} rev @param {number} limit */
  log: (name, rev, limit) => request(`/api/repos/${encodeURIComponent(name)}/log${query({ rev, limit })}`),
  /** @param {string} name @param {string} base @param {string} head */
  compare: (name, base, head) => request(`/api/repos/${encodeURIComponent(name)}/compare${query({ base, head })}`),
  /** @param {string} name @param {string} commit @param {string} path @param {number} from @param {number} to */
  lines: (name, commit, path, from, to) => request(`/api/repos/${encodeURIComponent(name)}/lines${query({ commit, path, from, to })}`),
  /** @param {{ repo?: string, status?: string }} filter */
  changes: (filter) => request(`/api/changes${query(filter)}`),
  /** @param {{ repo: string, base: string, head: string, title: string, description: string }} input */
  createChange: (input) => sendJson('/api/changes', 'POST', input),
  /** @param {number} id */
  change: (id) => request(`/api/changes/${id}`),
  /** @param {number} id @param {Record<string, unknown>} patch */
  updateChange: (id, patch) => sendJson(`/api/changes/${id}`, 'PATCH', patch),
  /** @param {number} id */
  newPatchSet: (id) => sendJson(`/api/changes/${id}/patchsets`, 'POST', {}),
  /** @param {number} id @param {number} ps */
  diff: (id, ps) => request(`/api/changes/${id}/diff${query({ ps })}`),
  /** @param {number} id @param {number} ps @param {string} path @param {number} index */
  file: (id, ps, path, index) => request(`/api/changes/${id}/file${query({ ps, path, index })}`),
  /** @param {number} id @param {Record<string, unknown>} input */
  addComment: (id, input) => sendJson(`/api/changes/${id}/comments`, 'POST', input),
  /** @param {number} id @param {string} cid @param {Record<string, unknown>} patch */
  updateComment: (id, cid, patch) => sendJson(`/api/changes/${id}/comments/${encodeURIComponent(cid)}`, 'PATCH', patch),
  /** @param {number} id @param {Record<string, unknown>} input */
  addReview: (id, input) => sendJson(`/api/changes/${id}/reviews`, 'POST', input),
  /** @param {number} id @param {number} ps */
  patchUrl: (id, ps) => `/api/changes/${id}/patch${query({ ps })}`,
};
