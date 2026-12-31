# One Full Gate per Branch (Part 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A branch that touches the gate's own files or a root config runs the full gate once, before its push, instead of on every commit.

**Architecture:** Tasks 1 and 2 add a record of every full gate and a push guard that refuses a `global` or `unknown` file no recorded gate tested. They ship first. Task 3 gives every test that reads a `global` file a rule, so a partial gate finds it. Tasks 4 and 5 add the branch plan and let the commit hook accept it. Task 6 tells the sessions.

**Tech Stack:** Node 24 ESM (`.mjs`), Vitest 4.1, git 2.40 or newer (`git merge-tree --merge-base`), no new dependency.

**Spec:** `docs/superpowers/specs/2026-12-30-gate-reach-and-branch-gates-design.md`, Part 2 (sections 2.1 to 2.4, Phases 3 to 5). Part 1 is on `main`.

## Before Task 1

- Work in the worktree `.worktrees/gate-scripts-reach`, on `docs/gate-scripts-reach`. App-lane's Task 4 is on `main` (`f0a5bfce8`), and app-lane is paused until this plan is on `main`.
- Two unpushed branches also edit gate files: `feat/stored-values` (`gate-plan.mjs` and its test) and `feat/cron-monitor-trim` (those two and `review-gate.test.mjs`). Whoever lands second rebases. Once Tasks 1 and 2 are on `main`, each of them needs a recorded full gate before its push.
- Every line about current code below was read at `f0a5bfce8` on 2026-12-30. Re-read a symbol before editing it.

**Review status:** one adversarial review, 2026-12-30: `revise`, with 12 findings for the author and none for the owner. All 12 are settled below. Task 5's holder-line field was added after it, by agreement with app-lane. None of this changes the design, so there was no second review.

## Global Constraints

- `gate-plan.mjs`, `review-gate.mjs` and every module they or `scripts/pre-push.mjs` import load only Node builtins and other `scripts/_lib` modules. They run in worktrees with no `node_modules`. Prettier is loaded by `import()`, inside a gate only.
- `gate-select.mjs` must import nothing that reaches `node:child_process`.
- A new gate module needs its prefix in `GATE_LIB_PREFIXES`. The guard "the \_lib modules the global gate scripts import" in `gate-plan.test.mjs` fails otherwise.
- A new test that starts git goes in `SCRIPTS_SPAWN_TEST_FILES` (`vitest.scripts.config.ts`), and then where its case puts it:
  - it runs no repo script: `STARTS_NO_SCRIPT` (`spawn-closure-guard.test.mjs`);
  - it commits in a repo from `initRepo`, whose commits run pre-commit: `DECLARED_SPAWNS` (`spawn-reach.mjs`), as `PRE_COMMIT`;
  - it only loads a fixture module that holds the hooks path, and starts no hook: `MENTIONS_NO_HOOK` (`spawn-closure-guard.test.mjs`), with the reason.
- Each git call in the push guard starts with `--no-replace-objects` (`AS_PUSHED`).
- There is no override for the push guard, and no new environment variable.
- `main` behaves as it does today: a commit there with a `global` or `unknown` path needs a full gate.
- `--full`, `CI=true` and a git failure make a full plan anywhere.
- New gate lines must not match what `review-summary.mjs` reads: `review-gate: sealed`, `review-gate: stage`, `review-gate: waiting for the gate`, `review-gate: the chain hit the`, `review-gate run`, `review-gate seal failed:`, or anything that starts `gate-select:`.
- Each of Tasks 1 to 5 changes gate files, so its commit needs `npm run review -- --full`. Run focused tests with `npm run test:scripts -- <file>` first, and the gate once per task.
- Tasks 1, 2 and 5 touch more than five files, because a new gate module has to be named in several lists and texts at once. Where a task lists two commits, finish all its edits, run one gate on the combined tree, then commit the two subsets: one seal covers both.
- Test data is made up. No home path, session id or real log text in a fixture.

## Where this plan differs from the spec

| Spec                                                                                | Plan                                                                                                                         | Why                                                                                                                                       |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 2.2: `READS_ONLY_COVERED` ends up empty and goes away                               | It becomes `READS_ONLY_SPAWNED`: the tests that read repo paths only to run a script                                         | Part 1's walk (`spawn-reach.mjs`) already selects them. A row for each would repeat it by hand                                            |
| 2.2: rows for `.githooks/pre-commit` and `gate-time-limits-reporter.mjs`            | No row                                                                                                                       | Part 1 declared both in `DECLARED_SPAWNS`, so the walk selects those tests                                                                |
| 2.3: `seal` appends the record                                                      | The `seal` command does it, in a second step after the marker is written                                                     | Prettier's API is async and `seal()` isn't. And a record that can't be written should cost a gate later, not fail this one                |
| 2.3: each path on the line must end as it started, or as Prettier's version of that | Each `global` or `unknown` path that differs between the start tree and the end tree must be Prettier's version of its start | A file put back to `origin/main`'s content during the run is not on the line, though part of the chain ran on the other content           |
| 2.3: an unreadable record refuses the push                                          | A file that can't be read refuses it. One malformed line is skipped                                                          | A skipped line can only cost a gate, never let a push through. Refusing every push over one torn line would leave no way out              |
| 2.1: only a full plan runs `review:steps`                                           | A plan with a `global` area and neither `full` nor `branch` also still does                                                  | It is today's rule (`runsEverything`), and it fails safe if a record ever loses its `branch` field                                        |
| Not in the spec                                                                     | The gate-runs ledger line gains `branch: true` for a branch gate, and `head`, the commit checked out when the gate ended     | Phase 5 has to count branch gates, and to tell which full gate followed one with no commit between                                        |
| Not in the spec                                                                     | The lock holder's line gains `branch: true` for a branch gate                                                                | App-lane's Task 6 decides what an app gate does behind each kind of holder, and a branch gate and an app gate both announce `full: false` |

## File Structure

| File                                                                                                       | Change                                                                                      |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `scripts/_lib/full-gate-record.mjs` (new, with its test)                                                   | Writes and reads `gate-full-seals.jsonl`, and says whether a file changed during the gate   |
| `scripts/_lib/full-gate-push.mjs` (new, with its test)                                                     | The push guard                                                                              |
| `scripts/_lib/prettier-text.mjs` (new)                                                                     | What Prettier makes of a file's text, moved out of `format-staged.mjs` so both use one copy |
| `scripts/_lib/pushed-paths.mjs`                                                                            | The parsing of git's pre-push lines, shared by all three guards                             |
| `scripts/_lib/pre-push.mjs`, `.githooks/pre-push`                                                          | The third guard                                                                             |
| `scripts/_lib/gate-plan.mjs`                                                                               | `needsFullGate`, prefixes, rows, then the branch plan                                       |
| `scripts/_lib/gate-changes.mjs`                                                                            | `onBranch`                                                                                  |
| `scripts/_lib/review-gate.mjs`, `scripts/review-gate.mjs`                                                  | The start tree, the branch field, the hook's rule, the lines for people                     |
| `scripts/_lib/gate-lock.mjs`                                                                               | The holder line's `branch` field                                                            |
| `vitest.scripts.config.ts`, `scripts/_lib/spawn-reach.mjs`, `scripts/_lib/spawn-closure-guard.test.mjs`    | The new spawn tests, by name                                                                |
| `.githooks/private-content-push.sh`                                                                        | Its text about the hooks that stop, which names the new check too                           |
| `scripts/README.md`, `nightly/README.md`, CLAUDE.md, three files in `.claude/agents/`, the 2026-12-04 spec | What to run when, and what checks a push                                                    |

## Review Focus

Inputs the spec implies that are most likely to bite, with the task that pins each:

1. The full gate ran with a stray untracked file in the repo root (`unknown`), and the push doesn't have it. The refusal names that file and says the gate ran with it, so nobody pays for a second gate that fails the same way (Task 2).
2. The branch's commits were cherry-picked onto the main folder and pushed from there, so every commit id and tree id differs from the gate's. The push passes, because the files match (Task 2).
3. A push to a branch other than `main`, or of a tag, with a `global` change and no record. It passes, unchecked (Task 2).
4. The last line of the record file is torn. It is skipped, and an older matching line still lets the push through (Task 1).
5. A rebase stops on a conflict, which detaches `HEAD`. A gate and a commit made there count as on the branch (Task 4).

---

### Task 1: A record of every full gate (Phase 3)

**Files:**

- Create: `scripts/_lib/full-gate-record.mjs`, `scripts/_lib/full-gate-record.test.mjs`, `scripts/_lib/prettier-text.mjs`
- Modify: `scripts/_lib/gate-plan.mjs` (`GATE_LIB_PREFIXES`, `needsFullGate`), `scripts/_lib/review-gate.mjs` (`seal`, `writePlanRecord`, `readPlanRecord`, `jsonLinesIn`, `FULL_ONLY_AREAS`), `scripts/review-gate.mjs` (`runQueued`, the `seal` command, header), `scripts/_lib/format-staged.mjs` (`formatCandidate`, `EXTENSIONS`), `vitest.scripts.config.ts`, `scripts/_lib/spawn-closure-guard.test.mjs`, `scripts/_lib/spawn-reach.mjs` (`DECLARED_SPAWNS`, if the new test commits in a repo from `initRepo`)
- Test: also `gate-plan.test.mjs`, `review-gate.test.mjs`, `review-gate.cli.test.mjs`, `review-gate.plan.cli.test.mjs`, `review-summary.test.mjs`

**Interfaces:**

- Consumes: `changedPaths()` from `gate-changes.mjs`; `git(args, env)` from `git-run.mjs`.
- Produces:

```js
// gate-plan.mjs. FULL_ONLY_AREAS moves here from review-gate.mjs and is exported.
export function needsFullGate(filePath) // boolean: classifyPath gives 'global' or 'unknown'

// review-gate.mjs
export function workingTree()                              // string: the tree id seal() takes today, in its own function
export function writePlanRecord({ plan, lane, startTree }) // startTree is written only when given
export function readPlanRecord()                           // { plan, lane, startTree: string | null } | null
export function jsonLinesIn(file)                          // exported as it stands

// prettier-text.mjs. EXTENSIONS moves here; format-staged.mjs re-exports it.
export const EXTENSIONS
export async function prettierText({ prettier, root, name, text }) // string, or null when Prettier ignores the file

// full-gate-record.mjs
export const FULL_SEALS_FILE = 'gate-full-seals.jsonl'; // in the git common dir
export const MAX_FULL_SEALS = 100;
/** @typedef {{ v: 1, tree: string, sealedAt: string, worktree: string, paths: string[] }} FullSeal */
export function readFullSeals(commonDir)      // FullSeal[], oldest first
export function addFullSeal(commonDir, entry) // void
export async function recordFullGate({ tree, plan, startTree }) // { recorded: boolean, line: string }
```

- [x] **Step 1: Write the failing tests for the file itself** (`full-gate-record.test.mjs`)

| Case                                                                           | Expected                                                       |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `readFullSeals` with no file                                                   | `[]`                                                           |
| 100 lines there, one added                                                     | 100 lines, the oldest gone, the new one last                   |
| A torn last line, a line whose `tree` is not an object id, one with no `paths` | Skipped; the good lines come back in order                     |
| The path is a folder, so it can't be read                                      | Throws                                                         |
| Two worktrees of one scratch repo                                              | A line added from one is read from the other (same common dir) |

- [x] **Step 2: Write the failing tests for `recordFullGate`,** in a scratch repo with an `origin/main` (`levelWithOrigin` in `review-gate.fixtures.mjs`)

| During the run                                                                         | Recorded                                         |
| -------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Nothing changes; `package.json`, `notes.txt` and `docs/a.md` differ from `origin/main` | Yes, with `paths: ['notes.txt', 'package.json']` |
| `package.json` is edited                                                               | No; the line names `package.json`                |
| `vite.config.ts` goes from unformatted to exactly Prettier's output                    | Yes                                              |
| `vite.config.ts` goes from unformatted to Prettier's output plus one edit              | No                                               |
| `package.json` goes from edited back to `origin/main`'s content                        | No                                               |
| A new `global` file appears, or one is deleted                                         | No                                               |
| `docs/a.md` is edited                                                                  | Yes                                              |
| `origin/main` is missing, so `changedPaths()` is null                                  | No                                               |
| `startTree` is null                                                                    | No                                               |

- [x] **Step 3: Write the failing CLI tests** (`review-gate.plan.cli.test.mjs`)
  - A passing `run --full` with a `package.json` change adds one line, whose `tree` is the marker's.
  - A chain that fails adds none, and neither does a passing plan that is not full.
  - The record file's path is a folder: the gate still exits 0 and seals, stdout holds the "NOT on record" line, and stderr is empty.
  - A `seal` of a full plan whose plan record has no start tree exits 0, prints "NOT on record" with `the tree it started from is unknown`, and adds no line.
  - `review-summary` over a passing full log that ends with either new line still reads every stage as `pass`.
- [x] **Step 4: Run them, and watch them fail**

Run: `npm run test:scripts -- scripts/_lib/full-gate-record.test.mjs`
Expected: FAIL, cannot find module `./full-gate-record.mjs`

- [x] **Step 5: Implement**
  - `runQueued` takes `workingTree()` just before `writePlanRecord`, for a full plan only. A failure there stops the gate before its chain: the same call would fail at the seal, 27 minutes later.
  - `recordFullGate` lists the paths of `changedPaths()` that `needsFullGate`. It compares the two trees with `git diff --name-only --no-renames -z <start> <end>`, keeps the paths that `needsFullGate`, and checks each: the blob at the end must equal `prettierText` of the blob at the start. It imports Prettier only when there is a path to check, and only for an extension in `EXTENSIONS`. Any other difference counts as an edit.
  - `addFullSeal` reads the lines, keeps the last 99, adds the new one, writes a temp file beside the target and renames it. Only a full gate writes here, and it holds the main lock, so there is one writer. Say so in its comment.
  - The `seal` command prints the sealed line, then the record's line. A throw from `recordFullGate` is caught there and gives the "NOT on record" line. The exit code stays 0.
  - A recorded gate prints this on stdout, with the first nine characters of the tree:

```text
review-gate: full gate on record for the push (tree 1a2b3c4d5)
```

- One that isn't prints this, where `<why>` is `package.json changed while it ran`, `the changed files could not be listed`, `the tree it started from is unknown`, or the error's message. It goes to stdout too: the gate passed, and `review-gate*.test.mjs` expect an empty stderr in 22 places, some of them after a full seal in a repo with no `origin/main`, where this line always prints:

```text
review-gate: this full gate is NOT on record for the push: <why>. Run `npm run review -- --full` again before you push a file that needs one.
```

- `format-staged.mjs` calls `prettierText` with the `prettier` it loads itself, so a missing Prettier fails the way it does today.
- Add the prefixes `full-gate` and `prettier-text`. `EXTENSIONS` moves so that no gate module imports `format-staged.mjs`, which would then need a prefix of its own.
- [x] **Step 6: Run the touched test files, then the gate.** `format-staged.test.mjs` passes unedited, and so does every `stderr` assertion in `review-gate*.test.mjs`.

Run: `npm run review -- --full`
Expected: exit 0, and the log's last lines hold `full gate on record for the push`.

- [x] **Step 7: Make two commits** under that one gate: `refactor(format): Move the Prettier step into a module of its own` (`prettier-text.mjs` and `format-staged.mjs`), then `feat(gate): Record every full gate so a push can be checked against it`

---

### Task 2: The push guard (Phase 3)

**Files:**

- Create: `scripts/_lib/full-gate-push.mjs`, `scripts/_lib/full-gate-push.test.mjs`
- Modify: `scripts/_lib/pushed-paths.mjs`, `scripts/_lib/pre-push.mjs` (`PUSH_GUARDS`, header), `scripts/_lib/pre-push.test.mjs`, `.githooks/pre-push`, `scripts/README.md`, `vitest.scripts.config.ts`, `scripts/_lib/spawn-closure-guard.test.mjs`
- Modify, for a changed line of text only (Step 8): `scripts/_lib/nightly-push-window.test.mjs`, `.githooks/private-content-push.sh`, `scripts/_lib/private-content.hook.test.mjs`, `nightly/README.md`

**Interfaces:**

- Consumes: `readFullSeals`, `addFullSeal`, `FULL_SEALS_FILE` (Task 1), `needsFullGate`, `hasCommit`, `git`, `runGit`.
- Produces:

```js
// pushed-paths.mjs. pushedPaths() keeps its signature and results, and is built on these.
export const AS_PUSHED                    // exported as it stands
export function pushesToMain(pushText, env)
// { localOid: string, remote: string, newMain: boolean }[]. `remote` is the remote's oid,
// or 'origin/main' when the remote has no main. Deletions and other refs are left out.
// Throws UnfetchedRemoteError.
export function diffPaths(revs, env)      // string[]: `git diff --name-only --no-renames -z ...revs --`

// full-gate-push.mjs
export function main({ pushText, env })   // 0 | 1
```

- [x] **Step 1: Write the failing tests** (`full-gate-push.test.mjs`), over `seededRepo`, `commitOn`, `mergeOn` and `pushLine` from `push-repo.fixtures.mjs`. Lines are added with `addFullSeal`, and a tree id comes from `git rev-parse <commit>^{tree}`.

| Push                                                                       | Result                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------- |
| Only `api/x.ts` and `docs/a.md`, no record                                 | 0                                                 |
| `package.json`, no record file                                             | 1, names `package.json` and the command           |
| `package.json` and a file in no area, with a matching record               | 0                                                 |
| The same, with the record written from a linked worktree                   | 0                                                 |
| The commits cherry-picked onto another base, so all ids differ             | 0                                                 |
| `package.json` matches one record and `package-lock.json` another          | 1                                                 |
| Rebased over a commit that changed `vite.config.ts` on the remote's main   | 0                                                 |
| A merge of `main` that leaves no `global` file different, no record        | 0                                                 |
| The record's line lists `vite.config.ts`, an edit that was never committed | 1, says the gate ran with it                      |
| The record's line lists `stray.txt`, untracked during the gate             | 1, says the gate ran with it                      |
| `package.json` edited in a later commit than the gate saw                  | 1                                                 |
| `.githooks/pre-commit` changes only its mode                               | 1 with no record that has the mode, 0 with one    |
| Deletes `vitest.shard.config.ts`; the record's tree still has it           | 1                                                 |
| Deletes `vitest.shard.config.ts`; the record's tree lacks it too           | 0                                                 |
| The only matching tree has been pruned (a made-up object id)               | 1, and no git error in the text                   |
| Two records miss, by three paths and by one                                | 1, lists the one path                             |
| To `refs/heads/topic`, or a tag, with `package.json`                       | 0                                                 |
| Deletes `main`                                                             | 0                                                 |
| The remote has no `main`; `package.json` changed since `origin/main`       | 1 without a record, 0 with one                    |
| The remote's `main` is a commit this clone lacks                           | 1, says to run `git fetch origin`                 |
| The record file's path is a folder                                         | Throws (`pre-push.mjs` turns that into a refusal) |
| The local commit is an id this clone doesn't have, so `git diff` fails     | Throws                                            |

- [x] **Step 2: Write the failing tests for reverts,** with real `git revert` commits of commits already on the remote's main, and no record

| Push                                                                                      | Result                                |
| ----------------------------------------------------------------------------------------- | ------------------------------------- |
| One clean revert of a `package.json` change                                               | 0                                     |
| The same, after a later commit on `main` edited another part of `package.json`            | 0                                     |
| Two clean reverts of two commits, newest first, both on `package.json`                    | 0                                     |
| A clean revert, and an ordinary commit that also edits `package.json`                     | 1                                     |
| A revert that conflicted in `package.json` and was fixed by hand                          | 1                                     |
| A revert that conflicted only in `api/x.ts` and undid `package.json` cleanly              | 0                                     |
| A revert of a revert                                                                      | 1                                     |
| A revert of a commit that is only in this push, not on the remote's main                  | 1                                     |
| An old `package.json` brought back by an ordinary commit                                  | 1                                     |
| An ordinary commit whose message quotes `This reverts commit <sha>.`, with other content  | 1                                     |
| A revert of a merge commit                                                                | 1                                     |
| A clean revert, while `git merge-tree` exits 128 (mock only that call in `./git-run.mjs`) | Throws, and is not read as a conflict |

- [x] **Step 3: Extend `pre-push.test.mjs`:** `PUSH_GUARDS` names, in order: `nightly-push-window`, `uw-stream-push-window`, `full-gate-push`. Push a `package.json` change through the real hook (`hookedPush`): refused with no record, accepted with one. An older case in any test that pushes a path in no area through the hook moves to a path the guard ignores.
- [x] **Step 4: Run them, and watch them fail**

Run: `npm run test:scripts -- scripts/_lib/full-gate-push.test.mjs`
Expected: FAIL, cannot find module `./full-gate-push.mjs`

- [x] **Step 5: Implement the rule.** For each of `pushesToMain`:
  1. `base` is `remote`, or `git merge-base origin/main <local>` for a new main. `needed` is `diffPaths([base, local])` filtered by `needsFullGate`. None: go on to the next push.
  2. Drop the paths a clean revert explains (below). None left: go on.
  3. Read the records from `git rev-parse --path-format=absolute --git-common-dir`, newest first. Drop the ones whose tree is gone, asked in one `git cat-file --batch-check`.
  4. For each record, a mismatch is a path in `needed` or in its own `paths` that `diffPaths([record.tree, local])` lists. No mismatch: covered, stop there. Otherwise keep the record with the fewest, the newer one on a tie.
  5. Nothing covers it: print the refusal and return 1.
- [x] **Step 6: Implement the revert exemption.** If no commit in `remote..local` has the revert line, skip all of it. Otherwise a path is exempt when at least one commit in the range changes it against its first parent, and each such commit `c` passes all of these:
  - its message has exactly one match of `/^This reverts commit ([0-9a-f]{40})\b/gm`, and it has one parent;
  - the target `t` has one parent, is an ancestor of the remote's main, and has no such line itself;
  - `git --no-replace-objects merge-tree --write-tree -z --name-only --no-messages --merge-base=<t> <c>^ <t>^` exits 0 or 1. Its output is a tree id, then the conflicted paths, each ended by a NUL (probed 2026-12-30, git 2.55). The path is not among the conflicted ones, and `diffPaths([<that tree>, c])` doesn't list it.
  - Any other exit is a git failure, and throws.
  - (as built) No path is exempt unless the push is a straight line: the remote's main is an ancestor of the pushed commit, and no commit in between is a merge (`revertedPaths` in `scripts/_lib/full-gate-push.mjs`). Off that line a change can be in no commit of its own.
- [x] **Step 7: Write the refusal.** (as built) A block with no paths is left out. The first line keeps its second sentence whenever it lists files, also when there is no record at all:

```text
full-gate-push: push to main refused. These files still need a full gate, run on all of the push's gate and config files together:
  package.json
The closest full gate also ran with these, which the push doesn't have that way. Before the next one, commit them, take them out, or, if they came from main, rebase onto origin/main:
  stray.txt
Run `npm run review -- --full`, then push again. A clean `git revert` of a commit on main needs no gate, unless the push has a merge commit: then rebase onto origin/main first.
```

- [x] **Step 8: Update the texts**
  - `.githooks/pre-push` header: the third guard, that it has no override, and the line for a missing node, which becomes `pre-push: node not found, push guards skipped`. (The push scan refuses such a push anyway.) Two tests hold the old line: `pre-push.test.mjs` and `nightly-push-window.test.mjs`.
  - `scripts/README.md`: the record under the `review-gate.mjs` entry, and the guard where it lists `pre-push`'s checks. Include the limit: the guard that runs is the one in the checkout that pushes.
  - The texts that name what stops while `core.hooksPath` is off, which gain "the full-gate push check": `private-content-push.sh` (the comment above `hooks_off`, and `hooks_off`), its copy in `private-content.hook.test.mjs`, and `scripts/README.md`, "Push scan setup".
  - `nightly/README.md`: with no `node`, the hook lets the push through "with every push guard skipped", not "both". The file is not on the nightly watch paths, so the push needs no window.
- [x] **Step 9: Run the touched files and the gate, then make two commits** under it: `refactor(push): Share the parsing of git's pre-push lines` (`pushed-paths.mjs`), then `feat(gate): Refuse a push whose gate files no full gate tested`

**After the task review, the controller pushes Tasks 1 and 2.** The new guard checks that very push, against the record Task 2's gate wrote. Then tell the user and the other sessions, `feat/stored-values` and `feat/cron-monitor-trim` by name: a branch with an unpushed `global` change whose full gate ran before this has no record, and needs one more.

---

### Task 3: A rule for every test that reads a `global` file (Phase 4a)

**Files:**

- Modify: `scripts/_lib/gate-plan.mjs` (`RULES`, `READS_ONLY_COVERED`, `SPAWN_RULE_TESTS`), `scripts/_lib/gate-plan.test.mjs`

**Interfaces:**

- Produces: `READS_ONLY_SPAWNED` in place of `READS_ONLY_COVERED`. Its premise: each entry is a spawn test that reads repo paths only to run a script, which `spawn-reach.mjs` follows.

- [x] **Step 1: Write the failing test:** a table of path → tests `rulesFor([path])` must hold. The first seven rows come from Part 1's proof run (its list 2). The rest were found by search, because the proof covered only the `scripts` config and didn't log `cpSync`.

| Path                                                                                                                             | Tests                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                                                                                                                   | in `scripts/_lib/`: `ci-split`, `deps-sync-entry`, `eslint-api-guard`, `eslint-xlsx-guard`, `format-staged`, `gate-plan`, `review-gate`, `unchecked-writers`, `vercel-build-file-set`; and `api/__tests__/gexbot-parquet-deps.test.ts` |
| `eslint.config.ts`                                                                                                               | `ci-split`, `eslint-api-guard`, `eslint-api-src-scope`, `eslint-xlsx-guard`, `gate-plan`                                                                                                                                               |
| `.prettierrc`, `.prettierignore`                                                                                                 | `ci-split`                                                                                                                                                                                                                             |
| `tsconfig.json`, `tsconfig.api.json`; `tsconfig.scripts.json`; `scripts/tsconfig.json`; `vitest.shard.config.ts`                 | `vercel-build-file-set`; `unchecked-writers`; `tree-kill-name`; `spawn-test-group`                                                                                                                                                     |
| `scripts/_lib/review-summary-fixtures/**`                                                                                        | `review-summary`, `tree-kill-name`                                                                                                                                                                                                     |
| `gate-lock.test.mjs`, `gate-runner.test.mjs`, `git-run.mjs`, `review-gate.fixtures.mjs`, `sync-deps.test.mjs` in `scripts/_lib/` | `gate-time-limits-reporter` (extend the row that holds `spawn-timeout.fixtures.mjs`)                                                                                                                                                   |
| each `AREA_PATTERNS.global` pattern that starts with `scripts/`                                                                  | `gate-plan`, which reads the gate scripts and their modules as text (derive these rows from the list)                                                                                                                                  |
| `vite.config.ts`                                                                                                                 | `vercel-build-file-set`, and `api/__tests__/vitest-wasm-code-gc.test.ts`, which checks a worker flag set there                                                                                                                         |
| `package-lock.json`                                                                                                              | `api/__tests__/gexbot-parquet-deps.test.ts`, which reads two installed packages                                                                                                                                                        |
| `setup.ts`, `db-guard.ts`, `net-guard.ts` in `src/__tests__/`                                                                    | `api/__tests__/no-database-guard.test.ts`, whose nested Vitest run loads them                                                                                                                                                          |
| `scripts/_lib/gate-select-fixtures/**`                                                                                           | `gate-select.cli`, which copies the folder with `cpSync`                                                                                                                                                                               |

(as built) The `net-guard.ts` row also names `src/__tests__/no-network-guard.jsdom.test.ts`, which gets the network block through `setup.ts` and not by an import.

- [x] **Step 2: Write the failing guard test:** every `READS_ONLY_SPAWNED` entry is in `SCRIPTS_SPAWN_TEST_FILES`. (`spawn-closure-guard.test.mjs` already fails a spawn test there that neither names its script, declares it nor gives a reason.)
- [x] **Step 3: Run them, and watch them fail**

Run: `npm run test:scripts -- scripts/_lib/gate-plan.test.mjs`
Expected: FAIL on the missing rows and the missing export

- [x] **Step 4: Add the rows,** each with its `why`. A test that gains a row leaves the `READS_ONLY` list, which the guard "in one place only" checks. These 11 stay: `build-output`, `coverage-floor`, `gate-lock`, `gate-time-limits-reporter.spawn`, `prune-worktrees`, `review-gate.cli`, `session-status.cli`, `spec-review-check.cli`, `sync-deps`, `tooling-syntax`, `watch-deploy.cli`. Add the new spawn tests to `SPAWN_RULE_TESTS`; its test names them.
- [x] **Step 5: Check the rows against the proof run.** Copy `F:\dev\strike-calculator\docs\tmp\gate-scripts-reach-2026-12-30\proof` to a scratch folder and run its `compare.mjs` there (it reads this worktree's code).

Expected: list 2, the `global` gaps, is empty.

- [x] **Step 6: Search for readers the proof could not see,** and put the result in the report as a table: each test file in `src/`, `api/` and `scripts/_lib/` that holds a `global` file's name in a quoted string, and why it needs a row, or doesn't (the name is in a scratch repo, a message or a comment; or the import graph or the walk finds it). Add any row that is missing.
- [x] **Step 7: Run the gate and commit** `feat(gate): Name the tests that read the gate's own files`

---

### Task 4: The branch plan (Phase 4b, the planning half)

Nothing uses it yet: `scripts/review-gate.mjs` doesn't pass `onBranch` until Task 5.

**Files:**

- Modify: `scripts/_lib/gate-plan.mjs`, `scripts/_lib/gate-changes.mjs`
- Test: `gate-plan.test.mjs`, `gate-changes.git.test.mjs`, `review-summary.test.mjs`

**Interfaces:**

- Produces:

```js
// gate-changes.mjs
export function onBranch() // boolean. Throws GitError when git fails

// gate-plan.mjs. Plan gains `branch?: true`, present only on a branch plan.
export function buildPlan({ paths, full, ci, onBranch = false })
export function branchHint(plan)     // string, '' when the plan is not a branch plan
export function branchReminder(plan) // string, '' when the plan is not a branch plan
```

- [x] **Step 1: Write the failing tests for `onBranch`,** in scratch repos

| `HEAD`                                                                                            | Result            |
| ------------------------------------------------------------------------------------------------- | ----------------- |
| `main`                                                                                            | false             |
| `topic`, and `feature/main`                                                                       | true              |
| Detached                                                                                          | false             |
| A rebase of `topic` stopped on a conflict, with the default backend and with `git rebase --apply` | true              |
| A rebase of `main` stopped on a conflict                                                          | false             |
| A linked worktree on `topic`, with the main checkout on `main`                                    | true              |
| Not a repository                                                                                  | Throws `GitError` |

- [x] **Step 2: Write the failing tests for the plan**

| `buildPlan` input                                                         | Expected                                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `['.gitattributes']`, on a branch                                         | `full: false, branch: true, areas: ['global']`, both Vitest stages |
| `['notes.txt']` (no area), on a branch                                    | `full: false, branch: true, areas: []`, both Vitest stages         |
| Either, not on a branch, or with no `onBranch`                            | `full: true`, no `branch` key                                      |
| `['package.json']`, on a branch, with `full`, with `ci`, or `paths: null` | `full: true`, no `branch` key                                      |
| `['api/x.ts']`, on a branch                                               | The same plan as off a branch                                      |

For each of the first two plans:

- `chainFor` gives exactly the chain of `['api/x.ts']`; `stagesFor` gives all ten stages; `isNothingToCheck` and `isSmallPlan` are false.
- The plan line starts `review-gate: plan branch+global [vitest+scripts-vitest], ` or `review-gate: plan branch [vitest+scripts-vitest], `. `parsePlanLine` gives back `full: false`, `branch: true`, the areas and both stages, with and without PowerShell's `npm : ` prefix.

And for the rest:

- `parsePlanLine` is null for `branch` or `branch+global` without brackets, with one stage in the brackets, and for `global+branch`.
- A plan with a `global` area and neither `full` nor `branch` still gives the `review:steps` chain (the case is there today; keep it).
- `shouldClearCaches` is true for a branch plan with any one of `package.json`, `package-lock.json`, `eslint.config.ts`, `.prettierrc`, `.prettierignore`, `vite.config.ts` or `tsconfig.api.json`, and false for one with only `.gitattributes`, `scripts/_lib/gate-plan.mjs` or `notes.txt`.
- [x] **Step 3: Write the failing `review-summary` tests:** a made-up log of each of the two plans with a failing `scripts/` test shows `scripts tests` as `fail` and no stage as skipped. A passing log that holds the hint and the reminder shows every stage as `pass`.
- [x] **Step 4: Run them, and watch them fail**

Run: `npm run test:scripts -- scripts/_lib/gate-plan.test.mjs scripts/_lib/gate-changes.git.test.mjs`
Expected: FAIL on `onBranch` and the `branch` field

- [x] **Step 5: Implement**
  - `onBranch`: `git symbolic-ref --quiet HEAD` gives the ref, or exits 1 for a detached `HEAD` (any other exit is a `GitError`). When detached, read `rebase-merge/head-name`, then `rebase-apply/head-name`, through `git rev-parse --git-path`. Checked 2026-12-30: a stopped rebase of `topic` has `refs/heads/topic` in the first. A ref counts when it starts with `refs/heads/` and is not `refs/heads/main`.
  - `runsEverything` stays true for `full`, and for a `global` area unless `plan.branch === true`. `stagesFor`, `chainFor`, `isNothingToCheck` and the plan's `vitest` field treat a branch plan as an `app` one. Test the field as `plan.branch === true`.
  - A deleted or renamed `global` module does not make a branch gate run every `scripts/` test: `scriptsRunAllReason` (`gate-select.mjs`) looks only at the `scripts` area. Leave it so, and say it in the comment on the branch plan: the full gate before the push covers it.
  - The hint and the reminder. The reminder names up to five paths, then `and N more`:

```text
review-gate: this is a branch gate, not the full one. If this is the branch's last commit, stop it and run `npm run review -- --full` instead.
review-gate: before the push, run `npm run review -- --full`, which package.json, vite.config.ts need. After a dependency or config change, run it now: this gate runs few of the tests such a change can break.
```

- [x] **Step 6: Run the gate and commit** `feat(gate): Plan a branch gate for a change that needs a full one`

---

### Task 5: Branch gates go live (Phase 4b, the wiring half)

**Files:**

- Modify: `scripts/review-gate.mjs` (`currentPlan`, `runPlan`, `runQueued`, `queueFor`, `queueAndRecordHold`, `check`, header), `scripts/_lib/review-gate.mjs` (`MarkerPlan`, `isMarkerPlan`, `readMarker`, `readPlanRecord`, `seal`, `assertPlanStillHolds`, `lacksCoverage`, `uncoveredBecause`, `decidePlanCoverage`, `GateRun`), `scripts/_lib/gate-lock.mjs` (`hold`, `parseHolder`, `toldBy`, and the holder types of `acquireGateLock` and `tryGateLock`), `scripts/README.md`
- Test: `review-gate.test.mjs`, `review-gate.cli.test.mjs`, `review-gate.plan.cli.test.mjs`, `gate-lock.test.mjs`

**Interfaces:**

- Consumes: everything Task 4 produces.
- Produces: `decidePlanCoverage({ staged, plan, onBranch })`; the marker's plan, the plan record, the gate-runs line and the lock holder's line each with `branch: true` for a branch gate and no such key otherwise; `head` on every gate-runs line, a commit id, or null when it can't be read. App-lane's Task 6 reads `plan.branch === true` in `laneKind`, and `holder.branch === true` from `tryGateLock`.

- [x] **Step 1: Write the failing unit tests** (`review-gate.test.mjs`)

| Staged                      | Marker's plan                                      | On a branch | Commit                                                           |
| --------------------------- | -------------------------------------------------- | ----------- | ---------------------------------------------------------------- |
| `package.json`, `notes.txt` | `{ full: false, areas: ['global'], branch: true }` | yes         | allowed                                                          |
| the same                    | the same                                           | no          | blocked, says only a full review checks it                       |
| `package.json`              | `{ full: false, areas: ['app'] }`                  | yes         | blocked, says the last review was neither a branch gate nor full |
| `api/x.ts`                  | `{ full: false, areas: ['global'], branch: true }` | yes         | blocked, the `app` area was not checked                          |
| `package.json`              | `{ full: true, areas: [] }`                        | either      | allowed                                                          |

- A marker and a plan record with `branch: true` keep it through `readMarker` and `readPlanRecord`. One without it has no such key. `branch: 'yes'` is corrupt, and throws.
- `seal` for a branch plan throws `files changed during the run: …` when a new `global` path appears, and when a new `unknown` one does, also for a plan whose `areas` are empty.
- In `gate-lock.test.mjs`, beside the cases for `full`: a holder given `branch: true` writes it, and `tryGateLock` hands back `full: false, branch: true`. A holder given none, or `branch: false`, writes no such key. A line whose `branch` is not `true` (`'true'`, `1`, `null`) is read as having none. `onWait`'s holder keeps its three fields.
- [x] **Step 2: Write the failing CLI tests**
  - On `topic`, with a changed `.gitattributes`: a plain `run` prints the hint before it queues, the `plan branch+global` line, and the reminder last. While its chain runs, the holder's line has `branch: true`. It seals with `branch: true`, writes the warm stamp and a gate-runs line with `branch: true` and the checked-out commit as `head`, and adds no line to `gate-full-seals.jsonl`. `claudeCommit` then succeeds.
  - The same with only `notes.txt`: the chain runs, and the plan is not sealed as nothing to check.
  - The chain fails: no reminder.
  - After that seal, `git switch main` with the change still staged: `claudeCommit` is blocked.
  - On `main`, and on a detached `HEAD`: the plan is full, as today.
  - A rebase of `topic` stopped on a conflict in `.gitattributes`: `run` gives a branch plan, and the hook accepts the commit.
  - `run --full` on `topic`: a full plan, no hint, no reminder, and a line on record.
  - A branch gate with `package.json` changed starts without `.cache/`, and one with only `.gitattributes` keeps it.
- [x] **Step 3: Run them, and watch them fail**

Run: `npm run test:scripts -- scripts/_lib/review-gate.test.mjs scripts/_lib/review-gate.plan.cli.test.mjs`
Expected: FAIL on the plan line and the blocked commits

- [x] **Step 4: Implement**
  - `currentPlan` passes `onBranch()`. A `GitError` from it counts as `false`, which gives today's full plan. Any other error is thrown.
  - `check` passes `onBranch()` and lets a `GitError` through, so the commit is blocked.
  - `runPlan` prints the hint from the early plan, before it queues, because stopping then saves the wait as well. `runQueued` prints the reminder from the plan it ran, on exit code 0 only.
  - The lock holder announces `full: false, branch: true` for a branch gate. Like `full`, the field comes from the last plan made before the queue, so it can be stale by the time the chain runs. That costs an overlap, never safety (`runPlan`'s comment, step 3).
  - The warm stamp also goes down after a branch gate that passed, whatever its `areas`: its chain type-checks src and api.
  - `head` is `git rev-parse HEAD` as the ledger line is made. A failure there gives null and never changes the exit code.
  - `scripts/README.md`: what a branch gate is, when a plan is one, and what the commit hook accepts.
- [x] **Step 5: Run the full gate and commit** `feat(gate): Run a branch gate on a branch, and the full one before its push`
  - (as built) It became two commits under that one gate, to stay at five files each: `54e5e22a9` (the seal, the hook's rule and the lock) and `ae9e7b184` (the wiring, with the subject above). `4ca068271` went in ahead of them with Task 4's review minors.
- [x] **Step 6: Run one real branch gate,** a plain `npm run review` on the committed tree (it differs from `origin/main` in gate files, so it is one). Report its queue time, its run time, the test counts of both `gate-select` lines, and what `review-summary` prints.

Expected: exit 0. This branch changes the gate itself, so more than 10 min is no failure (spec, "Why"). Report the number either way.

---

### Task 6: Tell the sessions (Phase 4c)

Markdown only, so no gate and no review tier. It goes in the same push as Tasks 4 and 5.

**Files:**

- Modify: `CLAUDE.md` ("Commit gate"), `.claude/agents/implementer.md` ("Gate"), `.claude/agents/code-reviewer.md` (the gate bullet under "Get It Right loop"), `.claude/agents/build-error-resolver.md` (the paragraph on smaller plans), the Part 2 spec (status), the 2026-12-04 spec (a note under its "Owner decisions" table)
- Modify by hand, once the push is on `main`: `.claude/skills/commit/SKILL.md` in the main checkout. It is not in git, and an edit reaches every session at once

- [ ] **Step 1: Add to CLAUDE.md,** after the bullet that starts "`npm run review` plans its checks":

```markdown
- **One full gate per branch, only for a branch that changes a `global` or `unknown` file** (the gate's own files, a root config, a path in no area). There, plain `npm run review` runs a shorter gate, and its plan line says `branch`. Run the plain one for each commit but the last, and `npm run review -- --full` for the last one before the push; a branch with one commit runs only the full one. Every other branch runs the plain review each time and needs no full gate. On `main`, a change to such a file always runs in full.
- A push to `main` is refused when it changes such a file and no recorded full gate ran on it as pushed (`scripts/_lib/full-gate-push.mjs`). There is no override. A clean `git revert` passes.
```

- [ ] **Step 2: Add to `implementer.md`'s "Gate" section,** after its first bullet, then run `claim-gate.test.mjs` as that file says:

```markdown
- When the brief says to run the full gate for this commit, run `npm run review -- --full` instead of the plain review. Otherwise run the plain one, also when its plan line says `branch` and it prints that a full gate is needed before the push: the main session sees to that. Its line about stopping the gate is for the main session too, so leave yours running.
```

In the same section, the bullet on commits that need no seal gives as its reason that "a review on a branch that already carries a gate-tooling change runs in full". Make that "still runs a whole branch gate".

- [ ] **Step 3: Correct `code-reviewer.md`:** "a gate-tooling or config path" makes a full plan on `main` only. On a branch it makes a branch plan, whose chain is the `app` one. Add the branch plan to `build-error-resolver.md`'s paragraph on smaller plans, in one sentence.
- [ ] **Step 4: Update the two specs' status notes, then commit** `docs(gate): Tell sessions to run the full gate once per branch`
- [ ] **Step 5 (controller):** after the final review, run `npm run review -- --full` if any gate file changed since the last one, and push. Then:
  - add to the `commit` skill's "Run the gate" step: on a branch whose plan line says `branch`, plain review for each commit but the last, and `--full` for the last before the push; any other branch never needs `--full`;
  - tell app-lane that Part 2 is on `main`, with the commit ids;
  - update the memory note.

---

### Task 7: Measure after a week (Phase 5, no code)

- [ ] Seven days after Task 6's push, read `gate-runs.jsonl` and `gate-runs.1.jsonl` with `readGateRuns` and report beside the table in the spec's "Why":
  - waiting and run time per day;
  - full gates and branch gates per day, and the branch gates' median run time (target: 10 min or less, cold starts included);
  - passing branch gates followed by a full gate in the same worktree with the same `head`, so with no commit between them, which is what the instructions in Task 6 are there to prevent.
- [ ] Count the pushes the guard refused, from the session logs, and say which of them a better message would have prevented.
