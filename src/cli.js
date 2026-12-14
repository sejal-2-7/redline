#!/usr/bin/env node
// Command-line entry point: `redline serve` runs the review server and
// `redline diff` prints a git-style patch between two revisions.
import { parseArgs } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RepoRegistry } from './server/repos.js';
import { ReviewStore } from './review/store.js';
import { createApp } from './server/app.js';
import { Repository } from './git/repo.js';
import { diffTrees } from './diff/tree-diff.js';
import { formatPatch } from './diff/patch.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

const HELP = `Redline: self-hosted code review for local git repositories

Usage:
  redline serve [--port 4320] [--repos DIR]... [--data DIR] [--user NAME]
  redline diff <repo-dir> <base> <head> [--full-index] [--minimal]

serve   Starts the review server on http://127.0.0.1:<port>. Every git
        repository directly inside a --repos directory (default: data/repos)
        can be reviewed. Reviews are stored under --data (default: data).
diff    Prints the patch between two revisions, like \`git diff --no-renames\`.
`;

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'serve') return serve(rest);
  if (command === 'diff') return diff(rest);
  process.stdout.write(HELP);
  if (command && command !== 'help' && command !== '--help') process.exitCode = 1;
}

/** @param {string[]} args */
async function serve(args) {
  const { values } = parseArgs({
    args,
    options: {
      port: { type: 'string', default: '4320' },
      host: { type: 'string', default: '127.0.0.1' },
      repos: { type: 'string', multiple: true },
      data: { type: 'string', default: join(ROOT, 'data') },
      user: { type: 'string', default: process.env['REDLINE_USER'] ?? 'You' },
    },
  });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port ${values.port}`);
  if (!LOOPBACK.has(values.host)) throw new Error('Redline only listens on the loopback interface (127.0.0.1, localhost or ::1)');
  const repos = values.repos && values.repos.length > 0 ? values.repos : [join(values.data, 'repos')];
  const registry = new RepoRegistry(repos);
  const store = new ReviewStore(values.data);
  const server = createApp({ registry, store, publicDir: join(ROOT, 'public'), user: values.user });
  server.listen(port, values.host, () => {
    const address = /** @type {import('node:net').AddressInfo} */ (server.address());
    const shown = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    console.log(`Redline is running at http://${shown}:${address.port}/`);
    console.log(`Repositories: ${registry.names().join(', ') || '(none yet: run npm run seed)'}`);
  });
}

/** @param {string[]} args */
function diff(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { 'full-index': { type: 'boolean' }, minimal: { type: 'boolean' } },
  });
  const [dir, base, head] = positionals;
  if (!dir || !base || !head) throw new Error('usage: redline diff <repo-dir> <base> <head>');
  const repo = Repository.open(dir);
  const a = repo.readCommit(repo.resolveCommit(base)).tree;
  const b = repo.readCommit(repo.resolveCommit(head)).tree;
  process.stdout.write(formatPatch(repo, diffTrees(repo, a, b), { fullIndex: values['full-index'], minimal: values.minimal }));
}

main().catch((err) => {
  console.error(`redline: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
