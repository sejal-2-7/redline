// Helpers for tests that build throwaway repositories with the real git CLI.
// Every git call runs with an isolated environment, so a developer's own
// ~/.gitconfig (diff.algorithm, core.abbrev, ...) can never change results.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** @returns {NodeJS.ProcessEnv} */
export function isolatedGitEnv() {
  return {
    PATH: process.env['PATH'],
    HOME: tmpdir(),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'author@example.com',
    GIT_COMMITTER_NAME: 'Test Committer',
    GIT_COMMITTER_EMAIL: 'committer@example.com',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00+0000',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00+0000',
    LC_ALL: 'C',
  };
}

/**
 * Runs git and returns stdout as a Buffer.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ input?: Buffer | string, env?: NodeJS.ProcessEnv }} [opts]
 */
export function gitRaw(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    env: { ...isolatedGitEnv(), ...opts.env },
    input: opts.input,
    maxBuffer: 1024 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/**
 * Runs git and returns trimmed stdout as a string.
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ input?: Buffer | string, env?: NodeJS.ProcessEnv }} [opts]
 */
export function git(cwd, args, opts) {
  return gitRaw(cwd, args, opts).toString('utf8').trim();
}

/** A temporary repository that tests can write commits into. */
export class Fixture {
  /** @param {{ bare?: boolean }} [opts] */
  constructor(opts = {}) {
    this.root = mkdtempSync(join(tmpdir(), 'redline-test-'));
    this.dir = join(this.root, opts.bare ? 'repo.git' : 'repo');
    mkdirSync(this.dir);
    git(this.dir, opts.bare ? ['init', '-q', '--bare', '-b', 'main'] : ['init', '-q', '-b', 'main']);
    this.tick = 0;
  }

  /**
   * Writes files into the working tree. A value of null deletes the file.
   * @param {Record<string, string | Buffer | null>} files
   */
  write(files) {
    for (const [path, content] of Object.entries(files)) {
      const full = join(this.dir, path);
      if (content === null) {
        rmSync(full, { force: true, recursive: true });
      } else {
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
    }
  }

  /**
   * Stages everything and commits with a deterministic, increasing date.
   * @param {string} message
   * @returns {string} the new commit id
   */
  commit(message) {
    this.tick += 1;
    const date = new Date(Date.UTC(2026, 0, 1) + this.tick * 60_000).toISOString();
    git(this.dir, ['add', '-A']);
    git(this.dir, ['commit', '-q', '--allow-empty', '-m', message], {
      env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    return git(this.dir, ['rev-parse', 'HEAD']);
  }

  /** @param {string[]} args */
  git(args) {
    return git(this.dir, args);
  }

  /** @param {string[]} args */
  gitRaw(args) {
    return gitRaw(this.dir, args);
  }

  cleanup() {
    rmSync(this.root, { recursive: true, force: true });
  }
}

/**
 * A small deterministic random number generator (mulberry32).
 * @param {number} seed
 */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
