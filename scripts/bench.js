#!/usr/bin/env node
// Measures the parts that the "scale" milestone will speed up: reading packed
// objects, diffing large files, and diffing a large tree. Prints a table, with
// git's own time for the same work where that comparison makes sense.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Repository } from '../src/git/repo.js';
import { diffTrees } from '../src/diff/tree-diff.js';
import { formatPatch } from '../src/diff/patch.js';
import { diffHunks } from '../src/diff/hunks.js';

const env = {
  PATH: process.env['PATH'],
  HOME: tmpdir(),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Bench',
  GIT_AUTHOR_EMAIL: 'bench@example.com',
  GIT_COMMITTER_NAME: 'Bench',
  GIT_COMMITTER_EMAIL: 'bench@example.com',
};
/** @param {string} cwd @param {string[]} args */
const git = (cwd, args) => execFileSync('git', args, { cwd, env, maxBuffer: 1 << 30 });

/** Deterministic pseudo-random numbers. */
let seed = 12345;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

/**
 * @template T
 * @param {() => T} fn
 * @param {number} [runs]
 */
function time(fn, runs = 3) {
  let best = Infinity;
  /** @type {T | undefined} */
  let result;
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    result = fn();
    best = Math.min(best, performance.now() - t);
  }
  return { ms: best, result: /** @type {T} */ (result) };
}

/** @type {Array<[string, string, string]>} */
const rows = [];
const root = mkdtempSync(join(tmpdir(), 'redline-bench-'));
try {
  // 1. A repository with many files and a long history, fully packed.
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir);
  git(repoDir, ['init', '-q', '-b', 'main']);
  const files = 2000;
  const content = Array.from({ length: files }, (_, f) => Array.from({ length: 60 }, (_, l) => `file ${f} line ${l} ${Math.floor(random() * 1e6)}`));
  /** @param {number} f */
  const writeFile = (f) => {
    const p = join(repoDir, `dir${f % 40}`, `file${f}.txt`);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, /** @type {string[]} */ (content[f]).join('\n') + '\n');
  };
  for (let f = 0; f < files; f++) writeFile(f);
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-qm', 'base']);
  for (let c = 0; c < 30; c++) {
    for (let k = 0; k < 60; k++) {
      const f = Math.floor(random() * files);
      /** @type {string[]} */ (content[f])[Math.floor(random() * 60)] = `edit ${c}.${k}`;
      writeFile(f);
    }
    git(repoDir, ['add', '-A']);
    git(repoDir, ['commit', '-qm', `edit ${c}`]);
  }
  git(repoDir, ['repack', '-adq', '--depth=50']);
  const ids = git(repoDir, ['cat-file', '--batch-all-objects', '--batch-check=%(objectname)']).toString().trim().split('\n');

  const readAll = time(() => {
    const repo = Repository.open(repoDir);
    let bytes = 0;
    for (const id of ids) bytes += repo.readObject(id).data.length;
    return bytes;
  });
  const gitRead = time(() => git(repoDir, ['cat-file', '--batch-all-objects', '--batch']).length);
  rows.push([`Read all ${ids.length} packed objects (cold cache)`, `${readAll.ms.toFixed(0)} ms`, `${gitRead.ms.toFixed(0)} ms`]);

  const head = git(repoDir, ['rev-parse', 'HEAD']).toString().trim();
  const first = git(repoDir, ['rev-list', '--max-parents=0', 'HEAD']).toString().trim();
  const treeDiff = time(() => {
    const repo = Repository.open(repoDir);
    const pairs = diffTrees(repo, repo.readCommit(first).tree, repo.readCommit(head).tree);
    return formatPatch(repo, pairs).length;
  });
  const gitTreeDiff = time(() => git(repoDir, ['diff', '--no-renames', first, head]).length);
  if (treeDiff.result !== gitTreeDiff.result) throw new Error('tree diff output differs from git');
  rows.push([`Patch for 30 commits of edits over ${files} files`, `${treeDiff.ms.toFixed(0)} ms`, `${gitTreeDiff.ms.toFixed(0)} ms`]);

  // 2. Single large files, edited lightly and heavily.
  for (const [lines, edits] of [[50_000, 50], [50_000, 5000], [200_000, 500]]) {
    const a = Array.from({ length: lines }, (_, i) => `line ${i} ${Math.floor(random() * 1e6)}`);
    const b = [...a];
    for (let e = 0; e < edits; e++) {
      const at = Math.floor(random() * b.length);
      if (random() < 0.5) b.splice(at, 1);
      else b.splice(at, 0, `inserted ${e}`);
    }
    const A = Buffer.from(a.join('\n') + '\n');
    const B = Buffer.from(b.join('\n') + '\n');
    const ours = time(() => diffHunks(A, B).length);
    writeFileSync(join(root, 'a.txt'), A);
    writeFileSync(join(root, 'b.txt'), B);
    const theirs = time(() => {
      try {
        git(root, ['diff', '--no-index', 'a.txt', 'b.txt']);
      } catch {
        // exit code 1 means "differences found"
      }
      return 0;
    });
    rows.push([`Diff one ${lines.toLocaleString('en')}-line file, ${edits.toLocaleString('en')} edits`, `${ours.ms.toFixed(0)} ms`, `${theirs.ms.toFixed(0)} ms`]);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

const width = Math.max(...rows.map((r) => r[0].length));
console.log(`${'Task'.padEnd(width)}  ${'Redline'.padStart(9)}  ${'git'.padStart(9)}`);
for (const [task, ours, theirs] of rows) console.log(`${task.padEnd(width)}  ${ours.padStart(9)}  ${theirs.padStart(9)}`);
console.log('\nBest of 3 runs. git times include starting the git process.');
