// Small HTTP helpers: security headers, JSON bodies with a size limit,
// and static files that can never escape the public directory.
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { ValidationError } from '../review/model.js';

export const MAX_BODY_BYTES = 1024 * 1024;

export const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/** @type {Record<string, string>} */
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string | Buffer} body
 * @param {string} contentType
 * @param {Record<string, string>} [extra]
 */
export function send(res, status, body, contentType, extra = {}) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    ...extra,
  });
  res.end(body);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} value
 */
export function sendJson(res, status, value) {
  send(res, status, JSON.stringify(value), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store' });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} message
 */
export function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

/**
 * Reads and parses a JSON request body, enforcing the content type and size.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Record<string, unknown>>}
 */
export async function readJson(req) {
  const type = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json') throw new ValidationError('requests must be sent as application/json', 415);
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new ValidationError('request body is too large', 413);
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ValidationError('request body is too large', 413);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  /** @type {unknown} */
  let value;
  try {
    value = text === '' ? {} : JSON.parse(text);
  } catch {
    throw new ValidationError('request body is not valid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError('request body must be a JSON object');
  }
  return /** @type {Record<string, unknown>} */ (value);
}

/**
 * Serves a file from the public directory. Returns false if there is none.
 * @param {import('node:http').ServerResponse} res
 * @param {string} publicDir
 * @param {string} urlPath  the decoded path from the request URL
 */
export async function serveStatic(res, publicDir, urlPath) {
  const root = resolve(publicDir);
  const relative = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  if (relative.includes('\0') || relative.split('/').some((part) => part === '..' || part.startsWith('.'))) return false;
  const full = resolve(join(root, relative));
  if (full !== root && !full.startsWith(root + sep)) return false;
  const type = CONTENT_TYPES[extname(full)];
  if (!type) return false;
  let body;
  try {
    body = await readFile(full);
  } catch {
    return false;
  }
  send(res, 200, body, type, { 'Cache-Control': 'no-cache' });
  return true;
}
