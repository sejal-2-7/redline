# Redline

Redline is a self-hosted code review tool for local git repositories. You
point it at a folder of repositories, pick a branch to review against its
base, and review the change in the browser: patch sets, line comments with
threads, verdicts, and a diff that matches what `git diff` prints.

It reads git's object database directly (loose objects, packfiles and delta
chains) and has its own port of git's diff algorithm, so it needs neither the
git command line nor any npm packages at run time.

![The change page: patch sets, file list and a diff with comment threads](docs/screenshot.png)

## Quick start

Needs Node 22 or later. Git is only needed to create the sample data and to
run the tests.

```sh
npm install        # dev tools only: TypeScript and Node's type definitions
npm run seed       # two made-up sample repositories and four reviews in data/
npm start          # http://127.0.0.1:4320/
```

To review your own repositories, pass the folder that contains them:

```sh
npm start -- --repos ~/code --user "Your Name"
```

Every git repository directly inside a `--repos` folder (working copies and
bare repositories) appears in Redline. Reviews are stored as JSON files in
`data/changes/`. Use `--data DIR` to keep them elsewhere and `--port` to pick
another port.

## What works today

- **Repositories:** branch lists, recent history, and a comparison preview
  (commits, files, line counts) before you start a review.
- **Changes:** a change reviews a head branch against a base branch, diffed
  from their merge base, like `git diff base...head`. "Update from branch"
  takes a new patch set when either branch moves; every patch set keeps its
  own diff, comments and verdicts.
- **Diff view:** unified and split layouts, git's hunk headers with function
  names, hidden context you can expand, binary files, mode changes, type
  changes, files without a final newline. Very large file diffs load on
  request.
- **Comments:** click a line number to comment on either side of the diff,
  reply in threads, resolve and reopen threads, and edit your own comments.
- **Reviews:** approve, request changes, or comment. A change is "approved"
  when someone approved the latest patch set and nobody asked for changes.
  Changes can be abandoned, reopened and marked as merged.
- **Keyboard:** `j`/`k` files, `n`/`p` hunks, `u` layout, `r` review, `?` help.
- **Command line:** `node src/cli.js diff <repo> <base> <head>` prints the
  patch between two revisions.

## How correctness is checked

Redline uses git as its reference: the tests build real repositories with the
git command line and compare Redline's answers with git's.

| Area | Checked against |
| --- | --- |
| Object reader | every object of loose, packed (deep OFS_DELTA chains) and REF_DELTA repositories, byte for byte against `git cat-file --batch` |
| Refs | branches, annotated and nested tags, packed refs, detached HEAD, bare repositories and linked worktrees against `git rev-parse` and `git for-each-ref`; ref-name rules against `git check-ref-format` |
| Merge bases | random histories with criss-cross merges against `git merge-base --all` |
| Diff engine | random file pairs in seven shapes (tiny alphabets, code, sliding blocks, heavy duplication, long blank runs, large rewrites) plus 36,000+ line files, byte for byte against `git diff --no-renames --full-index` with default options, `--minimal`, `--no-indent-heuristic`, `-U1` and `-U8` |
| API | creating changes, the patch endpoint against `git diff base...head`, comments, reviews, patch sets, status changes, and the security checks below |
| Web UI | `npm run ui-smoke` clicks through every main flow in headless Chrome and fails on any console error |

```sh
npm test               # everything, under a minute (1,500 random diff cases)
npm run test:diff-long # 20,000 random diff cases
npm run typecheck      # tsc --noEmit in strict mode over all JavaScript
npm run ui-smoke       # needs Playwright with Chromium
npm run bench          # reading packs and diffing large files, next to git
```

`REDLINE_DIFF_CASES` and `REDLINE_DIFF_SEED` change the size and seeds of the
random diff test.

## Known differences from git

These are deliberate gaps in the baseline; most are milestones in
[ROADMAP.md](ROADMAP.md).

- No rename or copy detection yet. Git turns it on by default for
  `git diff`, so Redline matches `git diff --no-renames`.
- Only git's default (Myers) algorithm: no patience or histogram diffs, no
  whitespace-ignoring modes and no word-level highlighting.
- `.gitattributes` is not read, so custom binary rules, text conversion and
  language-specific function names are not applied.
- Comments stay on the patch set they were written on; they are listed on
  other patch sets but not carried forward.
- SHA-1 repositories only. Packfiles are read into memory whole, and merge
  bases are found by walking the full history, which is fine for small and
  medium repositories.
- "Mark as merged" only records the decision; Redline never writes to your
  repositories.
- Commit messages are decoded as UTF-8; the `encoding` header is ignored.

## Security

Redline is a local, single-user tool. The server listens on 127.0.0.1 only and
refuses requests whose `Host` header is not its own address, so other
websites cannot reach it through DNS rebinding. Writes must be JSON, same-origin
(checked through `Origin` and `Sec-Fetch-Site`) and at most 1 MB. Every response
carries a strict Content Security Policy, and the UI inserts all text with
`textContent`. Ref names are validated with git's rules before touching the
file system, and static files cannot be served from outside `public/`.

## Project layout

```
src/git/       object, pack and ref reading; merge bases
src/diff/      xdiff port, hunks, tree comparison, git patch format
src/review/    changes, patch sets, threads, verdicts; atomic JSON storage
src/server/    HTTP API, repository registry, security checks
src/cli.js     `redline serve` and `redline diff`
public/        the web UI (ES modules, no framework, no build step)
scripts/       seed data, benchmark, browser click-through
test/          node:test suites and helpers
```

The code is plain JavaScript with JSDoc types, checked by TypeScript in strict
mode. There is no build step.

## Licence

MIT. See [LICENSE](LICENSE).
