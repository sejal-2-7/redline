import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RepoRegistry, LARGE_FILE_LINES } from '../src/server/repos.js';
import { ReviewStore } from '../src/review/store.js';
import { createApp } from '../src/server/app.js';
import { Fixture } from './helpers/git-fixture.js';

// The API does not need the web UI; point at an empty directory.
const PUBLIC = mkdtempSync(join(tmpdir(), 'redline-public-'));

/** @type {Fixture} */
let fx;
/** @type {import('node:http').Server} */
let server;
/** @type {string} */
let base;
/** @type {string} */
let dataDir;

before(async () => {
  fx = new Fixture();
  fx.write({
    'src/app.js': 'function main() {\n  console.log("hello");\n}\n',
    'README.md': '# Demo\n',
    'docs/guide.md': 'Step one\nStep two\n',
  });
  fx.commit('Initial commit');
  fx.git(['checkout', '-qb', 'feature/greeting']);
  fx.write({
    'src/app.js': 'function main() {\n  console.log("hello, reviewer");\n}\n\nmain();\n',
    'src/big.txt': Array.from({ length: LARGE_FILE_LINES + 10 }, (_, i) => `row ${i}`).join('\n') + '\n',
    'docs/guide.md': null,
  });
  fx.commit('Greet the reviewer');
  fx.git(['checkout', '-q', 'main']);
  fx.write({ 'README.md': '# Demo\n\nMore words.\n' });
  fx.commit('Expand the README');

  dataDir = mkdtempSync(join(tmpdir(), 'redline-data-'));
  const registry = new RepoRegistry([fx.root]);
  const store = new ReviewStore(dataDir);
  server = createApp({ registry, store, publicDir: PUBLIC, user: 'Tester' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  base = `http://127.0.0.1:${address.port}`;
});

after(() => {
  server.close();
  fx.cleanup();
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(PUBLIC, { recursive: true, force: true });
});

/**
 * @param {string} path
 * @param {RequestInit} [init]
 */
async function api(path, init) {
  const res = await fetch(base + path, init);
  const text = await res.text();
  /** @type {any} */
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {
    // plain text response
  }
  return { status: res.status, body, headers: res.headers };
}

/**
 * @param {string} path
 * @param {string} method
 * @param {unknown} body
 */
function send(path, method, body) {
  return api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

/**
 * A raw request, for headers that fetch does not let us set.
 * @param {{ path: string, method?: string, headers?: Record<string, string>, body?: string }} opts
 * @returns {Promise<{ status: number, body: string }>}
 */
function raw(opts) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: opts.path, method: opts.method ?? 'GET', headers: opts.headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test('lists repositories and compares branches', async () => {
  const repos = await api('/api/repos');
  assert.equal(repos.status, 200);
  assert.deepEqual(repos.body, [{ name: 'repo', defaultBranch: 'main', branches: ['feature/greeting', 'main'], bare: false }]);

  const cmp = await api('/api/repos/repo/compare?base=main&head=feature%2Fgreeting');
  assert.equal(cmp.status, 200);
  assert.equal(cmp.body.commits.length, 1);
  assert.equal(cmp.body.commits[0].subject, 'Greet the reviewer');
  assert.equal(cmp.body.mergeBase, fx.git(['merge-base', 'main', 'feature/greeting']));
  assert.deepEqual(
    cmp.body.files.map((/** @type {any} */ f) => [f.path, f.status]),
    [['docs/guide.md', 'deleted'], ['src/app.js', 'modified'], ['src/big.txt', 'added']],
  );

  const log = await api('/api/repos/repo/log?rev=main&limit=5');
  assert.deepEqual(log.body.map((/** @type {any} */ c) => c.subject), ['Expand the README', 'Initial commit']);
  assert.equal((await api('/api/repos/repo/compare?base=main&head=nope')).status, 404);
  assert.equal((await api('/api/repos/repo/compare?base=..%2Fx&head=main')).status, 400);
  assert.equal((await api('/api/repos/missing')).status, 404);
  assert.equal((await api('/api/repos/bad%20name')).status, 400);
});

test('a change shows the same patch as git diff base...head', async () => {
  const created = await send('/api/changes', 'POST', { repo: 'repo', base: 'main', head: 'feature/greeting', title: 'Greet the reviewer', description: 'Friendlier output.' });
  assert.equal(created.status, 201);
  const id = created.body.id;
  const patch = await api(`/api/changes/${id}/patch`);
  assert.equal(patch.status, 200);
  assert.equal(patch.body, fx.gitRaw(['diff', '--no-renames', 'main...feature/greeting']).toString('utf8'));

  const diff = await api(`/api/changes/${id}/diff`);
  const big = diff.body.files.find((/** @type {any} */ f) => f.path === 'src/big.txt');
  assert.equal(big.tooLarge, true);
  assert.equal(big.hunks.length, 0);
  const full = await api(`/api/changes/${id}/file?ps=1&path=src%2Fbig.txt`);
  assert.equal(full.body.hunks[0].lines.length, LARGE_FILE_LINES + 10);
  const app = diff.body.files.find((/** @type {any} */ f) => f.path === 'src/app.js');
  assert.deepEqual(app.hunks[0].lines.map((/** @type {any} */ l) => l.kind + l.text), [
    ' function main() {', '-  console.log("hello");', '+  console.log("hello, reviewer");', ' }', '+', '+main();',
  ]);

  const lines = await api(`/api/repos/repo/lines?commit=${created.body.patchSets[0].headOid}&path=src%2Fapp.js&from=2&to=9`);
  assert.deepEqual(lines.body, { from: 2, lines: ['  console.log("hello, reviewer");', '}', '', 'main();'], total: 5 });
  assert.equal((await api(`/api/repos/repo/lines?commit=main&path=src%2Fapp.js&from=5&to=1`)).status, 400);
  assert.equal((await api(`/api/changes/${id}/file?ps=1&path=nope.txt`)).status, 404);

  assert.equal((await send('/api/changes', 'POST', { repo: 'repo', base: 'feature/greeting', head: 'main~0', title: 'x' })).status, 400);
  assert.equal((await send('/api/changes', 'POST', { repo: 'repo', base: 'feature/greeting', head: 'feature/greeting', title: 'x' })).status, 409);
});

test('comments, replies, reviews and new patch sets', async () => {
  const { body: change } = await send('/api/changes', 'POST', { repo: 'repo', base: 'main', head: 'feature/greeting', title: 'Second' });
  const id = change.id;
  const anchor = { patchSet: 1, path: 'src/app.js', side: 'new', line: 2 };
  const c1 = await send(`/api/changes/${id}/comments`, 'POST', { ...anchor, body: 'Nice wording.' });
  assert.equal(c1.status, 201);
  assert.equal(c1.body.author, 'Tester');
  assert.equal((await send(`/api/changes/${id}/comments`, 'POST', { ...anchor, line: 99, body: 'x' })).status, 400);
  assert.equal((await send(`/api/changes/${id}/comments`, 'POST', { ...anchor, path: 'README.md', body: 'x' })).status, 400);
  assert.equal((await send(`/api/changes/${id}/comments`, 'POST', { ...anchor, path: 'docs/guide.md', side: 'new', line: 1, body: 'x' })).status, 400);
  assert.equal((await send(`/api/changes/${id}/comments`, 'POST', { ...anchor, path: 'docs/guide.md', side: 'old', line: 2, body: 'Why delete?' })).status, 201);
  const reply = await send(`/api/changes/${id}/comments`, 'POST', { parentId: c1.body.id, body: 'Agreed.' });
  assert.equal(reply.status, 201);
  assert.equal((await send(`/api/changes/${id}/comments/${c1.body.id}`, 'PATCH', { resolved: true })).status, 200);
  assert.equal((await send(`/api/changes/${id}/comments/c999`, 'PATCH', { resolved: true })).status, 404);
  assert.equal((await send(`/api/changes/${id}/comments/x1`, 'PATCH', { resolved: true })).status, 404);

  const full = await api(`/api/changes/${id}`);
  assert.equal(full.body.threads.length, 2);
  assert.equal(full.body.summary.openThreads, 1);

  assert.equal((await send(`/api/changes/${id}/reviews`, 'POST', { patchSet: 1, verdict: 'approve' })).status, 201);
  assert.equal((await api(`/api/changes/${id}`)).body.summary.state, 'approved');
  assert.equal((await send(`/api/changes/${id}/patchsets`, 'POST', {})).status, 409, 'nothing moved yet');

  fx.git(['checkout', '-q', 'feature/greeting']);
  fx.write({ 'src/app.js': 'function main() {\n  console.log("hello, careful reviewer");\n}\n\nmain();\n' });
  fx.commit('Address review');
  fx.git(['checkout', '-q', 'main']);
  const refreshed = await send(`/api/changes/${id}/patchsets`, 'POST', {});
  assert.equal(refreshed.status, 201);
  assert.equal(refreshed.body.patchSets.length, 2);
  assert.equal(refreshed.body.summary.state, 'pending');
  assert.equal((await send(`/api/changes/${id}/reviews`, 'POST', { patchSet: 1, verdict: 'approve' })).status, 409);
  const ps1 = await api(`/api/changes/${id}/diff?ps=1`);
  const ps2 = await api(`/api/changes/${id}/diff?ps=2`);
  assert.notDeepEqual(ps1.body.files, ps2.body.files, 'old patch sets keep their own diff');

  assert.equal((await send(`/api/changes/${id}`, 'PATCH', { status: 'abandoned' })).status, 200);
  assert.equal((await send(`/api/changes/${id}/comments`, 'POST', { ...anchor, patchSet: 2, body: 'late' })).status, 409);
  assert.equal((await send(`/api/changes/${id}`, 'PATCH', { status: 'merged' })).status, 409);
  assert.equal((await send(`/api/changes/${id}`, 'PATCH', { status: 'open', title: 'Renamed' })).body.title, 'Renamed');

  const list = await api('/api/changes?repo=repo&status=open');
  assert.ok(list.body.some((/** @type {any} */ c) => c.id === id && c.patchSets === 2));
  assert.equal((await api('/api/changes/abc')).status, 404);
  assert.equal((await api('/api/changes/9999')).status, 404);
  assert.equal((await api(`/api/changes/${id}/diff?ps=7`)).status, 404);

  // Everything survived on disk, with no temporary files left behind.
  const reloaded = new ReviewStore(dataDir);
  assert.equal(reloaded.get(id).comments.length, 3);
  assert.ok(readdirSync(join(dataDir, 'changes')).every((n) => n.endsWith('.json')));
});

test('refuses foreign hosts, cross-origin writes and bad bodies', async () => {
  const port = new URL(base).port;
  assert.equal((await raw({ path: '/api/repos', headers: { Host: 'evil.example' } })).status, 403);
  assert.equal((await raw({ path: '/api/repos', headers: { Host: `attacker.example:${port}` } })).status, 403);
  const json = { 'Content-Type': 'application/json' };
  const cross = await raw({ path: '/api/changes', method: 'POST', headers: { ...json, Origin: 'http://evil.example' }, body: '{}' });
  assert.equal(cross.status, 403);
  const site = await raw({ path: '/api/changes', method: 'POST', headers: { ...json, 'Sec-Fetch-Site': 'cross-site' }, body: '{}' });
  assert.equal(site.status, 403);
  const form = await raw({ path: '/api/changes', method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(form.status, 415);
  const big = await raw({ path: '/api/changes', method: 'POST', headers: json, body: JSON.stringify({ title: 'x'.repeat(1024 * 1024 + 10) }) });
  assert.equal(big.status, 413);
  assert.equal((await raw({ path: '/api/changes', method: 'POST', headers: json, body: '{bad' })).status, 400);
  assert.equal((await raw({ path: '/api/changes', method: 'POST', headers: json, body: '[1]' })).status, 400);
  assert.equal((await raw({ path: '/api/changes', method: 'DELETE' })).status, 405);
  assert.equal((await raw({ path: '/api/nothing' })).status, 404);
});
