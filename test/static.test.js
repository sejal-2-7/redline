import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RepoRegistry } from '../src/server/repos.js';
import { ReviewStore } from '../src/review/store.js';
import { createApp } from '../src/server/app.js';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** @type {import('node:http').Server} */
let server;
/** @type {string} */
let base;
/** @type {string} */
let dataDir;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'redline-static-'));
  server = createApp({ registry: new RepoRegistry([]), store: new ReviewStore(dataDir), publicDir: PUBLIC, user: 'Tester' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
});

after(() => {
  server.close();
  rmSync(dataDir, { recursive: true, force: true });
});

/**
 * @param {{ path: string, method?: string, headers?: Record<string, string>, body?: string }} opts
 * @returns {Promise<{ status: number, body: string, headers: import('node:http').IncomingHttpHeaders }>}
 */
function raw(opts) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: opts.path, method: opts.method ?? 'GET', headers: opts.headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

test('serves the UI with security headers and blocks path traversal', async () => {
  const home = await raw({ path: '/' });
  assert.equal(home.status, 200);
  assert.match(home.body, /<title>Redline<\/title>/);
  assert.match(String(home.headers['content-security-policy']), /default-src 'none'/);
  assert.equal(home.headers['x-content-type-options'], 'nosniff');
  assert.equal(home.headers['x-frame-options'], 'DENY');
  for (const asset of ['/app.js', '/api.js', '/dom.js', '/shared.js', '/views/change.js', '/views/diff-view.js', '/style.css', '/favicon.svg']) {
    assert.equal((await raw({ path: asset })).status, 200, asset);
  }
  assert.equal((await raw({ path: '/change/1' })).status, 200, 'client-side routes load the app');
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd', '/.hidden.js', '/app.js%00.html']) {
    const res = await raw({ path });
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(res.body, /"license"|root:/, path);
  }
  assert.equal((await raw({ path: '/', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 405);
});
