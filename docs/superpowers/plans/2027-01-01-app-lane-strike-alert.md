# App Lane Strike Alert Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** when a full or branch gate's spawn test times out while an app gate holds the small lane, every gate that ends reports it at once, labels it by the owner's rules, and at two counted gates writes a revert file that a session follows.

**Architecture:** the Vitest time-limits reporter records where each time-out came from (`where`), and each ledger line records the paths its gate planned from (`changed`). A new module, `scripts/_lib/review-gate-strikes.mjs`, judges the whole ledger and writes follow-up files; it imports only `node:` built-ins, so it loads and tests the same after a revert of the lane. `recordGateRun` in the gate CLI calls it after writing the gate's own line and prints what it returns.

**Tech Stack:** Node ESM (`.mjs`), JSDoc types checked by the scripts `tsc` config, Vitest (`vitest.scripts.config.ts`: `scripts-main` and `scripts-spawn` projects).

**Spec:** `docs/superpowers/specs/2027-01-01-app-lane-strike-alert-design.md` (on `main` at `03ecfb4e5`). Read it before any task: "The rule", "What the alert does" and "The alert must not break the revert" are binding. Where this plan and the spec differ, the spec wins.

## Global Constraints

- The module is `scripts/_lib/review-gate-strikes.mjs` and its test `scripts/_lib/review-gate-strikes.test.mjs`. The module imports only `node:fs`, `node:path` and `node:crypto`. Its test runs in `scripts-main`: never add it to `SCRIPTS_SPAWN_TEST_FILES`, and never import `./review-gate.mjs` from either file.
- No new spawn test file. The wiring cases go in `scripts/_lib/review-gate.cli.test.mjs`.
- Constants, exact: `WATCH_END = '2027-01-16T06:00:00Z'`; a null `ms` gives a 60,000 ms span; `MAX_CHANGED_PATHS = 500`; the lane commits, in revert order, `['9ad20c61a', '870ea1a29', '239fcacac']`, in one constant.
- File names, exact: `2027-01-01-0-app-lane-revert.md`; `2027-01-01-app-lane-strike-<id>.md`, `<id>` = the first 8 hex characters of the SHA-256 of `worktree`, `queuedAt`, `file`, `test` joined by `\n` (a null written as `null`); `2027-01-01-app-lane-note-<id>.md`, `<id>` from `worktree` and `queuedAt` the same way.
- Every stdout line the alert prints starts `review-gate: app lane strike`. Any error in the check is one stderr line, `review-gate: could not check for app lane strikes: <message>`, and the gate's exit code never changes.
- The revert must stay clean. No added or changed line may sit within 3 lines of a hunk of `239fcacac`, `870ea1a29` or `9ad20c61a` as `git blame` shows it today; each task names the safe spot. Task 5's acceptance check proves it.
- Times a person reads are in CT, formatted `YYYY-MM-DD HH:MM:SS CT` (ruling: the spec's example shows only the time; a week-long watch needs the date).
- Test data is made up: no real worktree path, home path or session id in a fixture.
- Skills for implementers: `test-master` (Vitest patterns), `typescript-expert` (JSDoc types and the scripts type-check).

## Review Focus

1. **Where the follow-up folder is.** `commonDir` is the relative `.git` in the main checkout, absolute in a worktree, with backslashes on Windows; a layout whose common dir isn't named `.git` has no folder. Expected: the right `<main checkout>/docs/tmp/follow-ups`, or a printed "Not written" line. Pinned in Task 4 (`followUpsDirOf`) and Task 5 (wiring from a main checkout).
2. **Missing `running/` or `done/` subfolders.** Expected: read as empty, never an error. Pinned in Task 4.
3. **Odd numbers in a ledger line.** A negative, non-finite or non-number `ms`, or an `at`, `lockedAt` or `end` that doesn't parse. Expected: the entry or hold is skipped, or a bad `ms` gets the 60 s span; the rest is judged. Pinned in Task 3.
4. **A failing chain.** A gate whose chain exits non-zero still runs the check and keeps its own exit code. Pinned in Task 5.
5. **The CT clock.** A fixed instant formats as `2027-01-02 14:23:05 CT`. Pinned in Task 3 (`ctTime`).

## Data-rule run

The spec's rule was run in its final text on 2027-01-01 ~18:40 CT (the spec's "Data-rule run": 227 lines, 0 strikes, 0 notes). This plan adds rulings on bad data and on merging (Task 3). They were run on 2027-01-01 ~18:46 CT against `F:\dev\strike-calculator\.git\gate-runs.jsonl` (229 lines, 231 holds; no `gate-runs.1.jsonl` yet), read-only:

- Took nothing: no line without `holds`, no hold whose `lockedAt` or end doesn't parse, no hold without `releasedAt`, no `timeLimits` that is neither an array nor null, no time limit whose `at` doesn't parse, no bad `ms` (1 good, 2 null, which get the 60 s span).
- Merging: one group of two entries in one line, the two `rpc` entries with null `file` and `test`; they merge as one. No group disagrees on `where`, since no entry has `where` yet.
- Missed and chance matches: none to see. The bad-data rulings guard against lines that don't exist yet; Task 3's tests build them.

---

## File Structure

| File                                                                          | Task | Responsibility                                                           |
| ----------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------ |
| `scripts/_lib/gate-time-limits-reporter.mjs`                                  | 1    | adds `where` to each `TimeLimit`                                         |
| `scripts/_lib/gate-time-limits-reporter.test.mjs`, `…reporter.spawn.test.mjs` | 1    | expect `where`                                                           |
| `scripts/_lib/review-gate.mjs`                                                | 2    | `MAX_CHANGED_PATHS`, `ledgerChanged`, `changed` in the `GateRun` typedef |
| `scripts/review-gate.mjs`                                                     | 2, 5 | `recordGateRun` adds `changed` (2), then calls the alert (5)             |
| `scripts/_lib/review-gate.test.mjs`                                           | 2    | `ledgerChanged` table                                                    |
| `scripts/_lib/review-gate.plan.cli.test.mjs`                                  | 2    | the whole-line ledger expectation gains `changed`                        |
| `scripts/_lib/review-gate.cli.test.mjs`                                       | 2, 5 | wiring cases                                                             |
| `scripts/_lib/review-gate-strikes.mjs`                                        | 3, 4 | judge the ledger (3); write files and lines (4)                          |
| `scripts/_lib/review-gate-strikes.test.mjs`                                   | 3, 4 | the spec's test list                                                     |
| `scripts/README.md`, four `.claude/agents/*.md`                               | 6    | docs                                                                     |

---

### Task 1: The reporter records `where`

**Files:**

- Modify: `scripts/_lib/gate-time-limits-reporter.mjs` (`TimeLimit` typedef, `#add`, `#limit`)
- Test: `scripts/_lib/gate-time-limits-reporter.test.mjs`, `scripts/_lib/gate-time-limits-reporter.spawn.test.mjs`

**Interfaces:**

- Produces: every `TimeLimit` entry carries `where: 'test' | 'suite' | 'error'`, the same value `#add` already receives as its third argument (`'test'` from `onTestCaseResult`, `'suite'` from `onTestModuleEnd` for a module's or a suite's own error, `'error'` from `onTestRunEnd`). Ruling: the spec names only `test` and `suite`; `#add` also passes `'error'` for unhandled errors, and the alert treats anything but `'test'` as suite, so storing the argument as-is is exact.

- [ ] **Step 1: Write the failing tests.** In `gate-time-limits-reporter.test.mjs`, add `where` to every whole-entry `toEqual` that lists a time limit's fields, with the value its hook gives. Add three cases: `'records where: test for a time-out in a test case'` (an `onTestCaseResult` with a "Test timed out in 15000ms" error → `where: 'test'`), `'records where: suite for a suite hook and for a module error'` (an `onTestModuleEnd` whose module and one suite each carry a "Hook timed out in 10000ms" error → both entries `where: 'suite'`, the suite's with `test` = its full name, the module's with `test: null`), `'records where: error for an unhandled time-out'` (an `onTestRunEnd` with a birpc timeout → `where: 'error'`). In `gate-time-limits-reporter.spawn.test.mjs`, add `where: 'test'` to the two test-case entries and `where: 'suite'` to the module-hook and suite-hook entries of the real-Vitest case's `objectContaining` list.
- [ ] **Step 2: Run them and watch them fail.** `npm run test:scripts -- scripts/_lib/gate-time-limits-reporter.test.mjs scripts/_lib/gate-time-limits-reporter.spawn.test.mjs`. Expected: FAIL on the missing `where`.
- [ ] **Step 3: Implement.** Pass `where` from `#add` to `#limit` and put it on the entry (after `kind`). Add `@property {FailureNote['where']} where` to the `TimeLimit` typedef with a one-line description: which hook saw it, so a suite's time-out, stamped when its module ends, is never taken for a test's. Leave the dedupe key alone.
- [ ] **Step 4: Run the tests again.** Same command. Expected: PASS.
- [ ] **Step 5: Gate and commit.** `npm run review` (its plan line says `branch`: leave the full gate to the controller). Commit the three files: `feat(gate): Record where each time-out came from`.

---

### Task 2: Each ledger line records `changed`

**Files:**

- Modify: `scripts/_lib/review-gate.mjs`: the `GateRun` typedef, and a new export placed right after `readGateRuns`
- Modify: `scripts/review-gate.mjs`: the body of `recordGateRun`
- Test: `scripts/_lib/review-gate.test.mjs`, `scripts/_lib/review-gate.plan.cli.test.mjs`, `scripts/_lib/review-gate.cli.test.mjs`

**Interfaces:**

- Consumes: `changedPaths()` from `scripts/_lib/gate-changes.mjs` (`{ paths: string[], mergeBase: string } | null`; null on a git failure or no `origin/main`).
- Produces: `export const MAX_CHANGED_PATHS = 500;` and `export function ledgerChanged(changes: { paths: string[] } | null): string[] | null` in `scripts/_lib/review-gate.mjs`: the paths, or null when `changes` is null or holds more than 500. Each new ledger line has `changed: string[] | null`. Task 3 reads it.

Placement (revert safety): in the `GateRun` typedef, the new `@property {string[] | null} [changed]` goes between `areas` and `head` (three lines clear of `239fcacac`'s `moved`). In `recordGateRun` the change stays inside its body: `appendGateRun(commonDir, { ...run, changed: ledgerChanged(changedPaths()) })`. `scripts/review-gate.mjs` already imports `changedPaths`; add `ledgerChanged` to the `./_lib/review-gate.mjs` import block on the line after `readTimeLimits,`, not in alphabetical place: that place is next to `239fcacac`'s `readLeaveRequest`. The typedef text says what `changed` holds and that lines written before it have no such key. Ruling: `changed` is computed at the gate's end inside the existing `try`, so a throw there is reported by the ledger's own warning; `changedPaths` already turns every git failure into null.

- [ ] **Step 1: Write the failing tests.**
  - `review-gate.test.mjs`: `describe('ledgerChanged')` with a table: `null` → `null`; `{ paths: [] }` → `[]`; 500 paths → the same 500; 501 paths → `null`.
  - `review-gate.plan.cli.test.mjs`, in `'writes one line for a gate that passes, with its hold and its times in order'`: add `changed: ['vite.config.ts']` to the whole-line expectation, right after `areas: ['global'],` (not beside `moved`). If the fixture's `changedPaths()` gives a different list, use the list it gives and say so in the report.
  - `review-gate.cli.test.mjs`, a new `describe('the changed paths on a ledger line', …)` at the end of the file (its own describe: it stays when the alert is deleted): `'records the paths the gate planned from, an uncommitted edit included'`. After `levelWithOrigin(repo)` and `writePackage(repo, 'node chain.cjs')`, write an uncommitted `scripts/made-up.mjs`, run `runCli(repo)`, and expect the last ledger line's `changed` to contain `'scripts/made-up.mjs'`.
- [ ] **Step 2: Run them and watch them fail.** `npm run test:scripts -- scripts/_lib/review-gate.test.mjs scripts/_lib/review-gate.plan.cli.test.mjs scripts/_lib/review-gate.cli.test.mjs`. Expected: FAIL (`ledgerChanged` is not exported; no `changed` key).
- [ ] **Step 3: Implement** as the Interfaces and Placement above say.
- [ ] **Step 4: Run the tests again.** Same command. Expected: PASS.
- [ ] **Step 5: Gate and commit.** `npm run review`, then commit the five files: `feat(gate): Record the changed paths on each ledger line`. Each fixture gate now runs `changedPaths()` once more at its end. In the report, give the Vitest durations of `review-gate.cli.test.mjs` and `review-gate.plan.cli.test.mjs` from Step 2's run and from Step 4's, so the cost is on record.

---

### Task 3: Judge the ledger

**Files:**

- Create: `scripts/_lib/review-gate-strikes.mjs`
- Create: `scripts/_lib/review-gate-strikes.test.mjs`

**Interfaces:**

- Consumes: ledger lines as `readGateRuns` returns them, with Task 1's `where` and Task 2's `changed` (either may be absent on older lines).
- Produces, all exported:
  - constants `WATCH_END`, `NULL_SPAN_MS = 60_000`, `SPAWN_PROJECTS = ['spawn', 'scripts-spawn']`, `LANE_COMMITS`, and `NAMED_TESTS`: the two `{ file, test }` pairs of the spec's owner decision 6, with `file: 'scripts/_lib/review-gate.plan.cli.test.mjs'` and the test names copied verbatim from the spec;
  - `ctTime(iso: string): string`, e.g. `ctTime('2027-01-02T20:23:05.000Z') === '2027-01-02 14:23:05 CT'` (`Intl.DateTimeFormat` with `timeZone: 'America/Chicago'`);
  - `judgeLedger(runs: unknown[]): { strikes: Strike[], notes: LineNotes[], countedGates: number }`.
- `Strike` (JSDoc typedef): `id` (8 hex, as in Global Constraints); `worktree`, `queuedAt` and `gate` (`'full' | 'branch'`) of the full or branch gate's line; `project`, `file`, `test`; `at`, the earliest of its entries inside a lane hold; `lane`, the app lane hold it fell in, as `{ worktree, lockedAt, until }` (the first such hold in ledger order; `until` is `releasedAt`, else the line's `end`); `hold`, its main hold as `{ lockedAt, until }`; `label`, one of `'suite' | 'unmatched' | 'named' | 'own test' | 'excused' | 'counted'`; `lone`, the `at` of each lone time-out with the same `file` and `test`, oldest first (empty unless excused); `gateNumber`, 1-based among the lines with a counted strike in ledger order, for a counted strike, else null.
- `LineNotes`: `id`, `worktree`, `queuedAt`, `end`, `gate`, and `notes`: a list of `{ kind: 'near miss' | 'null project', limit }`, where `limit` is the time limit as the ledger holds it.
- `strikes` are in ledger order, then in the order the entries appear. `countedGates` is the number of lines with a counted strike.

The rule is the spec's "The rule", applied exactly. Three points it leaves to the builder, settled here:

- Merging: entries of one line with the same `file` and `test` are one strike. If they disagree on `where`, it is suite when any entry's `where` isn't `'test'`.
- Bad data: a line, hold or time limit that isn't a plain object (a line that parsed to `null`, say) is skipped. So is a line with no `holds` array, a hold whose `lockedAt` doesn't parse, or whose end (`releasedAt`, else the line's `end`) doesn't parse, and a time limit whose `at` doesn't parse are skipped. A `timeLimits` that is absent, null or not an array is none. An `ms` that isn't a finite number of at least 0 gets the 60 s span.
- `now` plays no part in judging. A strike needs `at` before `WATCH_END`; a note the same.

- [ ] **Step 1: Write the failing tests.** Each ledger is a made-up array built in the test with small helpers (a lane line, a full or branch line with a main hold and its time limits). Times are fixed instants on 2027-01-02, never `Date.now()`. Any temp folder comes from `mkdtempSync(path.join(tmpdir(), 'review-gate-strikes-'))` (`node:fs`, `node:os`), never `makeTempDir` from `scratch-git.fixtures.mjs`: that one imports `node:child_process` and would make this a spawn-reaching test. One `it` per bullet of the spec's "Tests" list under **What is a strike**, **How it is judged**, **Counting gates** (the counting only, as `countedGates` and `gateNumber`), **Missing fields** and the `WATCH_END` half of **When the watch ends**, plus:
  - `'labels the first rule that fits'`: a strike that is both named and has a lone time-out is named; one that is own test and has a lone time-out is own test;
  - `'reads a bad ms as a 60 s span, and skips what does not parse'` (Review Focus 3): `ms: -5`, `ms: 'x'` and `ms: null` each give `[at − 60 s, at]`; a hold with `lockedAt: 'soon'` and an entry with `at: 'never'` are skipped while a good strike on the same line is still found; a `null` line, a `null` hold and a `null` time limit are skipped the same way;
  - `'formats CT times'` (Review Focus 5): the `ctTime` example above.
- [ ] **Step 2: Run them and watch them fail.** `npm run test:scripts -- scripts/_lib/review-gate-strikes.test.mjs`. Expected: FAIL (the module doesn't exist).
- [ ] **Step 3: Implement** `judgeLedger`, `ctTime` and the constants. The module's header comment names the spec and says it imports only `node:` built-ins so it still loads after the lane is reverted.
- [ ] **Step 4: Run the tests again.** Same command. Expected: PASS.
- [ ] **Step 5: Gate and commit.** `npm run review`, then commit both files: `feat(gate): Judge the ledger for app lane strikes`.

---

### Task 4: Write the reports and the revert file

**Files:**

- Modify: `scripts/_lib/review-gate-strikes.mjs`
- Modify: `scripts/_lib/review-gate-strikes.test.mjs`

**Interfaces:**

- Consumes: Task 3's `judgeLedger`, `ctTime`, `LANE_COMMITS`.
- Produces, exported:
  - `followUpsDirOf(commonDir: string): string | null`: `path.resolve(commonDir)`; when its last part is `.git`, the absolute `<its parent>/docs/tmp/follow-ups`, else null.
  - `checkLaneStrikes({ runs, followUpsDir, now }: { runs: unknown[], followUpsDir: string | null, now: Date }): string[]`: judges, writes any new reports, returns the lines to print, in this order: new strikes (in `strikes` order), new notes, then the revert line.

What it does, in order:

1. When `followUpsDir` is set and `<followUpsDir>/done/` holds a name ending `-app-lane-first-week.md`, return `[]` and write nothing.
2. A report exists when `followUpsDir`, its `running/` or its `done/` holds a name ending in the report's suffix (`-app-lane-strike-<id>.md`, `-app-lane-note-<id>.md`, `-0-app-lane-revert.md`). A missing subfolder is empty. Skip every strike and note whose report exists.
3. For each remaining one, write its file with `writeFileSync(file, text, { flag: 'wx' })`. On `EEXIST`, print nothing for it. On any other error, print its line with `Not written: <error message>.` in place of the path. With `followUpsDir` null, or a folder that doesn't exist, print the line with `Not written: no follow-up folder at <path, or "this checkout's layout">.` in place of the path.
4. When `countedGates >= 2` and no revert report exists, write `2027-01-01-0-app-lane-revert.md` the same way, and add the revert line.

Printed lines, exact (`<wt>` is `path.basename` of a worktree path; `<where>` is the file's absolute path or the `Not written …` text):

- Strike: `review-gate: app lane strike (<reason>): <file> > <test> timed out at <ctTime(at)> in <wt>'s <gate> gate while <lane wt>'s app gate held the lane. Main session: tell the owner now. A subagent: put this line first in your report. <where>`, with a null file or test written `null`. `<reason>` by label: `counted, gate <gateNumber> of 2` (from a third counted gate on, `counted, gate <gateNumber>; two were enough for the revert`); `suite: a beforeAll, afterAll or module time-out can't be placed in time`; `unmatched: no test name`; `named: a known flaky test`; `own test: this gate's branch changed the test file`; `excused: the same test timed out with no lane gate at <ctTime of each lone, joined by ", ">`.
- Note: `review-gate: app lane strike (note: <n> time limit(s) near an app lane hold): <wt>'s <gate> gate, ended <ctTime(end)>. Main session: tell the owner now. A subagent: put this line first in your report. <where>`, `time limit` when n is 1, `time limits` otherwise.
- Revert, written: the spec's line, exact: `review-gate: app lane strike: TWO counted gates. Main session: run node .claude/scripts/follow-ups.mjs claim 2027-01-01-0-app-lane-revert.md and follow it now; the owner's go is in it (<absolute path>). A subagent: put this line first in your report and do nothing else about it.`
- Revert, not written: `review-gate: app lane strike: TWO counted gates, but the revert file could not be written (<why>). Main session: tell the owner now; the revert steps are in docs/superpowers/specs/2027-01-01-app-lane-strike-alert-design.md. A subagent: put this line first in your report and do nothing else about it.`

Strike and note files follow the spec's "Strike and note files" paragraph: a `# ` title naming the label and the test (or "notes" and the gate), then `Window: any time`, `If missed: not missed; alert files are dated 2027-01-01 so they list first. Run it now.`, `Blocker: none`; then what happened, one fact a bullet (test, project, time in CT and ISO, the gate's worktree, kind and main hold, the app gate's worktree and hold, label and reason, counted gates so far, for excused each lone time-out's CT time; for a note file, each note's kind and limit); `Reported: <ctTime(now)>`; then `## Steps` (1. tell the owner in one message with a push notification, and for any label but counted ask them to judge it; 2. add `## Result`, then `node .claude/scripts/follow-ups.mjs finish <bare file name>`), `## Pass` (the owner has been told), `## If it fails` (tell the owner it couldn't be reported). `now` is used only for `Reported:`.

The revert file is exact copy the spec fixes. Build it from this template, with the ids from `LANE_COMMITS` (`<ids>` = the three, space-separated, in that order) and the two counted gates filled in:

````markdown
# REVERT the app lane now: two counted gates (the owner's go is inside)

Window: any time
If missed: not missed; alert files are dated 2027-01-01 so they list first. Run it now.
Blocker: none

- Counted gate 1: <wt>'s <gate> gate, queued <ctTime(queuedAt)>: <file> > <test> at <ctTime(at)>, beside <lane wt>'s app gate, then "and <k> more counted strikes in it" when the line has more.
- Counted gate 2: the same, for the second line. Each names its first counted strike, in `strikes` order.
- Reported: <ctTime(now)>. Spec: docs/superpowers/specs/2027-01-01-app-lane-strike-alert-design.md, "The revert file".

## Steps

1. Confirm the two counted gates from their lines in `gate-runs.jsonl` (and `gate-runs.1.jsonl`) in the main checkout's `.git`, against the spec's "The rule", labels included. Confirm that `docs/tmp/follow-ups/done/` holds no `*-app-lane-first-week.md`: once that check has decided, whatever it decided, the go below has ended. If either fails, tell the owner and stop.
2. From the main checkout, check the revert. Paste this; it changes no branch:

   ```bash
   git fetch origin
   keep=$(mktemp -d)
   tip=$(git rev-parse origin/main)
   for c in <ids>; do
     res=$(git merge-tree --write-tree --name-only --merge-base="$c" "$tip" "$c^")
     tree=$(printf '%s\n' "$res" | head -n 1)
     [ -n "$tree" ] || { echo "$c: merge-tree failed, check stopped"; break; }
     conflicted=$(printf '%s\n' "$res" | sed -n '2,/^$/p' | sed '/^$/d')
     echo "$c conflicts: ${conflicted:-none}"
     for f in $conflicted; do git show "$tree:$f" > "$keep/$c-$(basename "$f")"; done
     tip=$(git commit-tree "$tree" -p "$tip" -m "check: revert $c")
   done
   echo "conflicted versions kept in $keep"
   ```

   Nothing but `docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md` and `scripts/README.md` may be listed, and no `merge-tree failed` line may print. Keep the folder it prints: step 5 reads it.

3. If that holds: `git worktree add .worktrees/app-lane-revert -b revert/app-lane origin/main`, then in it `git revert -X ours --no-edit <ids>` and `git push origin HEAD:main`, as one push. If git stops partway (it says "nothing to commit", or reports a conflict), run `git revert --abort` first: the reverts before it are already committed, and the abort puts the branch back at `origin/main`. Then, or at once when step 2 listed another path, run a plain `git revert --no-edit <ids>` in that worktree, resolve the conflicts by hand, run `npm run review -- --full`, then push.
4. Tell the owner: what was reverted, when, and the two counted gates.
5. Fix the docs `-X ours` kept. The files kept in step 2 show, between conflict markers, each hunk where `-X ours` kept `main`'s text: take the revert side of each by hand, in the same worktree. Don't go by a diff against `239fcacac^`, which also shows later edits. Run a plain `npm run review`, commit, then push.
6. Tell the owner that worktrees branched before the revert keep the lane until they rebase onto it. Their strikes still reach the owner as strike files, never as a second revert.
7. Add `## Result`, then `node .claude/scripts/follow-ups.mjs finish 2027-01-01-0-app-lane-revert.md`.

## Pass

The three commits are reverted on `origin/main`, the docs fix is pushed, and the owner has been told.

## If it fails

Tell the owner at once what failed. The owner's go, from docs/superpowers/specs/2027-01-01-app-lane-strike-alert-design.md (2027-01-01): on two counted gates, revert these three commits at once without asking. Only these three commits, and only while the 2027-01-08 check hasn't decided. The decisions it rests on, verbatim:

<owner decisions 2 to 6 of the spec, copied verbatim, one numbered paragraph each>
````

- [ ] **Step 1: Write the failing tests.** The follow-up folder is a fresh temp folder per test; `now` is a fixed `Date`. One `it` per bullet of the spec's "Tests" list under **Counting gates** (the revert-file half), **When the watch ends** (the `done/` half), **Reports and the revert** and **Failure modes**, each asserting the returned lines (exact text for one strike of each label, one note and both revert lines) and the files written. Also:
  - `'finds the follow-up folder of a main checkout only'` (Review Focus 1): `followUpsDirOf(path.join(tmp, '.git'))` is `path.join(tmp, 'docs', 'tmp', 'follow-ups')`; a relative `.git` resolves against the working directory; `path.join(tmp, 'repo.git')` is null;
  - `'reads a missing running/ or done/ as empty'` (Review Focus 2);
  - `'writes a revert file that names the three commits in order and quotes the owner'`: the file contains `git revert -X ours --no-edit 9ad20c61a 870ea1a29 239fcacac`, the loop's `for c in 9ad20c61a 870ea1a29 239fcacac; do`, and the first sentence of each of owner decisions 2 to 6 as the spec words it;
  - `'makes an id from the line and the test'`: the strike id equals the first 8 hex of `createHash('sha256').update([wt, q, file, test].map((v) => v ?? 'null').join('\n'))`, and a null test hashes as the text `null` (a bare `join` would write it as an empty string);
  - `'stops the revert check when merge-tree fails'`: the revert file's loop contains the `merge-tree failed` guard line;
    To make a write fail, mock at the module boundary: `vi.mock('node:fs', async (importOriginal) => { const fs = await importOriginal(); return { ...fs, writeFileSync: vi.fn(fs.writeFileSync) }; })`, then in that one case `vi.mocked(writeFileSync).mockImplementationOnce(() => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); })` after the fixtures are written. (An existing name can't stand in: the once-only check would skip it first.)
- [ ] **Step 2: Run them and watch them fail.** `npm run test:scripts -- scripts/_lib/review-gate-strikes.test.mjs`. Expected: FAIL (`checkLaneStrikes` and `followUpsDirOf` don't exist).
- [ ] **Step 3: Implement** `followUpsDirOf` and `checkLaneStrikes` as above.
- [ ] **Step 4: Run the tests again.** Same command. Expected: PASS.
- [ ] **Step 5: Gate and commit.** `npm run review`, then commit both files: `feat(gate): Report app lane strikes and write the revert file`.

---

### Task 5: Call the alert from the gate, and prove the revert

**Files:**

- Modify: `scripts/review-gate.mjs` (`recordGateRun`, one new import line)
- Test: `scripts/_lib/review-gate.cli.test.mjs` (Task 2's describe)

**Interfaces:**

- Consumes: Task 4's `checkLaneStrikes` and `followUpsDirOf`; `readGateRuns` from `./_lib/review-gate.mjs`.

Placement: the new line `import { checkLaneStrikes, followUpsDirOf } from './_lib/review-gate-strikes.mjs';` goes right after the `} from './_lib/review-gate.mjs';` line that closes the import block. `readGateRuns` joins that block beside Task 2's `ledgerChanged` (after `readTimeLimits,`). In `recordGateRun`, after the ledger's `try`/`catch`, add a second `try`: resolve `commonDir` with `path.resolve`, then print each line of `checkLaneStrikes({ runs: readGateRuns(dir), followUpsDir: followUpsDirOf(dir), now: new Date() })` with `console.log`; its `catch` prints the Global Constraints' stderr line. Update the function's JSDoc to say it also checks for strikes. Nothing else in the file changes.

- [ ] **Step 1: Write the failing tests** in the `describe('the app lane strike alert', …)` of `review-gate.cli.test.mjs`. A helper seeds `<repo>/.git/gate-runs.jsonl` with two made-up lines: an app lane line (`holds: [{ pipe: 'lane', kind: 'app', lockedAt: '2027-01-02T20:00:00.000Z', releasedAt: '2027-01-02T20:10:00.000Z', … }]`) and a full gate line with `changed: []` and a main hold holding one time limit (`kind: 'test'`, `where: 'test'`, `project: 'scripts-spawn'`, `file: 'scripts/_lib/made-up.test.mjs'`, `test: 'made up > a case'`, `ms: 60000`, `at: '2027-01-02T20:05:00.000Z'`). Then:
  - `'writes one strike file and prints its line, from a linked worktree'`: create `docs/tmp/follow-ups/` in `repo`, add a linked worktree, run the gate there; expect one `2027-01-01-app-lane-strike-*.md` in `repo`'s folder and one stdout line starting `review-gate: app lane strike (counted, gate 1 of 2)`;
  - `'writes into the main checkout's folder when the gate runs there'`: the same from `repo` itself (Review Focus 1);
  - `'keeps a failing chain's exit code and still reports'`: `CHAIN_EXIT: '3'`, status 3, the strike line printed (Review Focus 4);
  - `'says so on stderr and keeps the exit code when the ledger cannot be read'`: make `gate-runs.1.jsonl` a directory; expect `/^review-gate: could not check for app lane strikes: \S/m` on stderr, the chain's exit code, and no strike line;
  - `'skips a line that does not parse and judges the rest'`: a torn line between the two seeded ones; the strike file is still written;
  - `'keeps the exit code when the check throws'`: seed `docs/tmp/follow-ups` as a file, not a folder, so the `done/` read throws `ENOTDIR`; expect the stderr line and the chain's exit code. If `checkLaneStrikes` handles that case without throwing, pick another input that reaches its `catch`, and say which in the report.
- [ ] **Step 2: Run them and watch them fail.** `npm run test:scripts -- scripts/_lib/review-gate.cli.test.mjs`. Expected: FAIL (no strike line).
- [ ] **Step 3: Implement** as the Placement paragraph says.
- [ ] **Step 4: Run the tests again.** Same command. Expected: PASS.
- [ ] **Step 5: Prove the revert stays clean and the alert survives it.** Commit Step 6's files first if you like, but run this on a committed tip. It writes only git objects and a temp folder; it changes no branch.
  1. Run Task 4's revert-check loop with `tip=$(git rev-parse HEAD)` in place of `origin/main`. Expected: `9ad20c61a` and `870ea1a29` list only the parent spec and `scripts/README.md`; `239fcacac` lists none; no `merge-tree failed` line.
  2. Run the same loop again from `tip=$(git rev-parse HEAD)`, with `-X ours` added to `git merge-tree`, and keep the last `tip`. Expected: every step prints `conflicts: none` (checked on `03ecfb4e5`: git 2.56 takes `-X ours` in `merge-tree`).
  3. `exp=$(mktemp -d) && git archive "$tip" scripts | tar -x -C "$exp"`. Then `node "$exp/scripts/review-gate.mjs"`, with no arguments, exits 2 and prints the line starting `usage: node scripts/review-gate.mjs` on stderr. That proves the CLI and every module it imports load, the strikes module included: `main` prints its usage before any git call. (`node --check` is not enough: it parses without loading imports, so a missing module passes it.) And `npx vitest run --root "$exp" scripts/_lib/review-gate-strikes.test.mjs`, from the worktree, passes. (Checked: a made-up test in a temp folder runs this way.)
     Put every command and its output in the report. If a check fails, stop and report it: the fix is a placement change, not a test change.
- [ ] **Step 6: Gate and commit.** `npm run review`, then commit both files: `feat(gate): Check for app lane strikes after each gate`.

---

### Task 6: The docs

**Files:**

- Modify: `scripts/README.md` (a new bullet in "Tooling and operations")
- Modify: `.claude/agents/implementer.md`, `.claude/agents/build-error-resolver.md`, `.claude/agents/db-migration-specialist.md`, `.claude/agents/ml-pipeline-analyst.md`

Placement, each spot at least 3 unchanged lines from a line `870ea1a29` changed (as of `03ecfb4e5`):

- The README bullet, `- **The app lane strike alert**: …`, goes directly before the `- **Take-It**` bullet, below all of "Session status"'s sub-bullets. (Before "Session status" would be 2 lines from `870ea1a29`'s `review-summary.mjs` sub-bullet.)
- `implementer.md`: a new bullet in `## Gate`, right after the bullet `When the brief asks for a whole-repo health check, …` (its changed line is 101).
- `build-error-resolver.md`: a new paragraph right after the closing fence of the ` ```bash ` block under "Step 4 — Verify clean", before the paragraph that begins `Its last stage`. Nothing after that paragraph: line 133 is `870ea1a29`'s.
- `db-migration-specialist.md`: a new section at the very end of the file, `## Gate output`, holding only the line. Its only `npm run review` text is item 7, whose sub-bullet is `870ea1a29`'s line 82, so no spot beside it is clear.
- `ml-pipeline-analyst.md`: a new bullet right after the `npm run review` (the TypeScript gate) bullet in "Tests and the quality gate" (`870ea1a29` didn't touch the file).

- The README bullet says, in four to six sentences: what a strike is (one line, pointing to the spec's "The rule"); that every gate checks after writing its ledger line (`recordGateRun` → `checkLaneStrikes` in `_lib/review-gate-strikes.mjs`); the line prefix `review-gate: app lane strike`; where files go and their names; that the alert stops at `WATCH_END` or when the first-week check is done, and is deleted by that check.
- Each agent line, the same words: `If a gate prints a line starting "review-gate: app lane strike", put that line first in your report, word for word, and do nothing else about it: the main session handles it.`

- [ ] **Step 1: Make the edits.**
- [ ] **Step 2: Run the hook test.** `node --test .claude/hooks/tests/claim-gate.test.mjs`. Expected: pass.
- [ ] **Step 3: Gate and commit.** `npm run review` (the README is guarded), then commit the five files: `docs(gate): Describe the app lane strike alert`.
- [ ] **Step 4: Check the revert.** Run Task 5 Step 5's first check (the default-strategy loop from `HEAD`). Expected: as there; no agent file listed. If one is listed, move its line further from the lane's line, gate and commit again, and rerun the check.

---

### Task 7 (controller): Push and bookkeeping

Not an implementer task.

- [ ] Rebase onto `origin/main`. Rerun Task 5 Step 5 on the rebased tip, with Task 6's commit in it (the spec's Acceptance: on the tip that will be pushed). Then run `npm run review -- --full` (the branch changes gate files), then push to `main`. No push window applies.
- [ ] By Edit only (status, no review):
  - the parent spec's As built names the alert's commits;
  - the 2027-01-08 follow-up (`docs/tmp/follow-ups/2027-01-08-app-lane-first-week.md`, untracked) gets two additions. Its verifier reads every `app-lane-strike`, `app-lane-note` and `app-lane-revert` file in the folder, `running/` and `done/`. A last step, for every outcome, deletes the alert in one commit with its own gate: the module, its test, the call and its import line in `scripts/review-gate.mjs`, `readGateRuns` in that import block if nothing else uses it, the wiring describe, the README bullet and the four agent lines. `changed`, `ledgerChanged` and the reporter's `where` stay: they are ledger fields;
  - memory `project_gate_tiers.md`.
