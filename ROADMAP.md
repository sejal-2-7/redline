# Roadmap

Each milestone is a few hours of focused work with a bar that can be checked:
a test suite, a comparison with git, or a measured target. The first four
together are the next ten-plus hours.

## 1. Comments that follow the code across patch sets

When a branch is updated, every open thread should move to the same line in
the new patch set, or be marked "outdated" when its line was changed. It must
never land on a wrong line. Also adds an interdiff view: what changed between
patch set N and N+1, not just each patch set against the base.

- **Done when:** a corpus of at least 200 scripted rewrites (edits above the
  line, edits to the line, moved blocks, rebases onto a moved base,
  whitespace-only changes) puts every comment on its correct line or marks it
  outdated, with zero misplacements; the interdiff matches `git range-diff`'s
  view of the same changes.
- **See it:** update the expiry-alerts sample branch and watch its threads move.

## 2. Diff quality: renames, other algorithms, word highlights

Rename and copy detection with similarity scores, patience and histogram
algorithms, whitespace modes (`-w`, `-b`, `--ignore-blank-lines`), and
word-level highlighting inside changed lines.

- **Done when:** output is byte-identical to `git diff` (renames on by default)
  and to `--patience`, `--histogram`, `-M`, `-C`, `-w` and `-b` across at least
  5,000 random cases each, added to the existing differential test.
- **See it:** a renamed file shows as one "renamed from" entry with its edits.

## 3. Syntax highlighting

Hand-written tokenizers for JavaScript/TypeScript, Python, CSS, HTML, JSON and
Markdown that carry state across lines (comments, strings, template literals),
so a hunk from the middle of a file is highlighted correctly.

- **Done when:** golden-file tests per language pass, and a property test shows
  that highlighting any hunk with its starting state equals the same slice of
  the whole highlighted file.
- **See it:** both sample repositories render with colour in both themes.

## 4. Scale

A virtualised diff view, pack indexes and objects read on demand instead of
whole files, a cached commit graph for merge bases, and diffs computed off the
request thread.

- **Done when:** a 10,000-file, 50,000-changed-line change shows its first
  screen in under 300 ms and scrolls without dropped frames (Playwright
  trace); merge bases on a 100,000-commit history take under 50 ms;
  `npm run bench` numbers are within 2× of git's.

## 5. Blame and file history

Per-line blame for any file at any patch set, and file history.

- **Done when:** output matches `git blame --porcelain` on random histories.

## 6. Merge preview

Three-way merge of the change into its base: mergeability, a conflict preview
in the UI, and conflict markers.

- **Done when:** merged content and conflict markers match `git merge-file`
  and `git merge-tree --write-tree` on random histories.

## 7. Review rules

Required reviewers, an ownership file mapping paths to reviewers, approvals
that reset when a new patch set touches owned files, and a merge queue whose
"CI" runs the repository's own tests (`npm test`, `pytest`) on the merged
result in a temporary worktree.

- **Done when:** a rules test suite covers each policy, and the queue refuses
  a change whose merged result fails its tests.

## 8. Code search

A trigram index over a repository at any commit, with plain and regular
expression search.

- **Done when:** results match `git grep` (including `-E`) on the sample and
  benchmark repositories.

## 9. Several reviewers at once

Local accounts for the app itself (hashed passwords, sessions), presence,
live updates over server-sent events, draft comments published together with
a review, and a notifications inbox.

- **Done when:** a two-browser Playwright test sees the other reviewer's
  comments appear without reloading, and the API tests cover the session rules.

## 10. Writing to git

Create commits natively (blobs, trees, commits, ref updates with locks) so a
"suggested edit" in a comment can be applied as a real commit, and "merge"
can perform the merge.

- **Done when:** `git fsck --strict` is clean after every write in a
  randomised test, and the resulting trees match what git produces for the
  same edits.

## 11. Review analytics

Time to first review, review rounds per change, files that churn the most,
drawn as hand-written SVG charts.

- **Done when:** numbers match a reference computation over the seeded data,
  and the charts render without console errors in both themes.
