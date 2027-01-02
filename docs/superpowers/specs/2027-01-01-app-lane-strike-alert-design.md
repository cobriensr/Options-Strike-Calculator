# App lane strike alert

**Status:** spec, 2027-01-01. Not built. Reviewed twice (spec-reviewer, verdict revise both times). This version settles both reviews' findings and the owner's answers of ~18:19 CT (decisions 4–7). By decision 7, no third review.
**Parent:** `docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md`, owner decision 6 and Phase 8 (the first week).
**Goal:** when a full or branch gate's spawn test times out while an app gate holds the small lane, say so as soon as a gate ends, count it by the owner's rules (decisions 2 and 4–6), and at two counted gates hand a session a revert that is checked to work.

## Owner decisions

1. **Build the alert** (2027-01-01 ~15:55 CT, "Build the alert"): each gate checks its own results. A strike prints a warning with the count so far; at two, it prints the revert command; the session that ran the gate tells the owner. A short spec and a review come before any code.
2. **The same-test check** (2027-01-01 ~17:30 CT, "Same-test check"): a strike counts toward the automatic revert only if that same test (its file and full test name) has never timed out without an app lane hold beside it, in the gate-runs ledger since it began recording time limits (2026-12-30). Two such strikes revert at once. A strike from a test that also times out on its own goes to the owner, who decides. Risk accepted: a test that timed out once on its own is excused for the rest of the week, even if the lane makes it fail more often.
3. **The revert rule it serves** (parent spec, owner decision 2, with "Count it" of 2026-12-31 ~22:55 CT): "revert at once on two overlapped spawn time-limit failures in full gates; otherwise the owner decides from the numbers", widened to branch gates.
4. **A branch's own test goes to the owner** (2027-01-01 ~18:19 CT, "Send it to me"): a strike whose gate's branch changed that test's file (against `origin/main`) doesn't count toward the automatic revert; the alert reports it and the owner judges. The owner knows this misses a bug in code the test runs when the test file itself is unchanged.
5. **One strike per gate** (2027-01-01 ~18:19 CT, "One strike per gate"): two different spawn tests timing out in one gate beside the lane count as one. The automatic revert needs counted strikes from two separate gates. This narrows decision 3's reading of "two failures". The cost: a real lane problem needs a second gate before the revert.
6. **The two known flaky tests are excused by name** (2027-01-01 ~18:19 CT, "Excuse the two by name"): for the first week, strikes from `review-gate run > the small lane > waits for the lane behind another lane gate` and `review-gate run > the small lane > records a moved gate's two holds, the lane's and then the gate lock's` (both in `scripts/_lib/review-gate.plan.cli.test.mjs`) go to the owner and never count. Their 60 s time-outs under load on 2026-12-31 happened outside any gate, so the ledger can't excuse them.
7. **No third spec review** (2027-01-01 ~18:19 CT, "Go on, no third review"): the build plan gets its own hostile review.

## Why

The app lane went live 2027-01-01 00:58 CT (`239fcacac`; docs `870ea1a29`; fix `9ad20c61a` at 03:14 CT). Today nothing looks for strikes until the check booked for 2027-01-08 (`docs/tmp/follow-ups/2027-01-08-app-lane-first-week.md`, untracked). A strike on day 2 would sit unseen for six days while the lane keeps running beside full gates.

## What exists today

- **The ledger.** `recordGateRun(commonDir, run)` in `scripts/review-gate.mjs` (a CLI: no exports, a top-level `main`) appends one line per gate to `<git common dir>/gate-runs.jsonl` through `appendGateRun` (`scripts/_lib/review-gate.mjs`), in `runPlan`'s `finally`, after the chain ends. A ledger it can't write is a warning line, never a changed exit code. `readGateRuns(commonDir)` returns every line of `gate-runs.1.jsonl` then `gate-runs.jsonl`, oldest first, skipping lines that don't parse. The file rotates at `GATE_RUNS_MAX_BYTES` (1,000,000 bytes) over the one older file; at today's ~33 KB a day that is a month per file.
- **A ledger line** (`GateRun`): `worktree`, `queuedAt`, `holds[]`, `end`, `full`, `branch` (present only when true), `areas`, `head`, `code`, `moved`, `mainHolder`. Each hold (`Hold` typedef): `pipe` (`main` or `lane`), `kind` (`main`, `small` or `app`), `lockedAt`, `releasedAt` (absent if the gate never released it), `cap`, `timeLimits` (`TimeLimit[] | null`), `failures`. Lines written before time limits were recorded (28 holds, all on 2026-12-30) have no `timeLimits` key at all.
- **A time limit** (`TimeLimit`, `scripts/_lib/gate-time-limits-reporter.mjs`): `kind` (`test`, `hook`, `rpc`, `fixture`), `project`, `file`, `test` (the full test name; null for a module's own error, an unhandled one and every `rpc`), `ms`, `message`, `at`. `at` is when the reporter saw the failure, never when the wait began:
  - A test's own time-out, or its `beforeEach` or `afterEach` (`onTestCaseResult`), is stamped at the end of that test.
  - A `beforeAll` or `afterAll` time-out, or a module's own error (`onTestModuleEnd`), is stamped when the whole module ends. That can be minutes after the wait; its `test` is the suite's full name, or null for the module.
  - `kind` comes from the message alone (`limitOf`). Vitest's "Hook timed out" gives `hook`. A repo limit ("child process timed out after", "git … timed out after", "gave up after", `FIXTURE_LIMITS`) gives `fixture`, even inside a `beforeAll`: `scratch-git.fixtures.mjs` throws the git one from `beforeAll` blocks in `prune-worktrees.test.mjs`, a `scripts-spawn` file. The reporter knows whether an error came from a test or a suite (the third argument of its `#add`), but doesn't store it. So today a suite-level entry can't be told from a test's.
  - An `rpc` entry reaches the reporter only at the run's end.
  - One test can give two entries: a body that times out and an `afterEach` that times out are two errors with two messages.
- **Spawn projects:** `spawn` (app, `vite.config.ts`) and `scripts-spawn` (`SCRIPTS_SPAWN_TEST_FILES` in `vitest.scripts.config.ts`). `review-gate.plan.cli.test.mjs` is in `scripts-spawn`.
- **The follow-up list** (`.claude/scripts/follow-ups.mjs`, `.claude/README.md` "Follow-up list"): one `.md` per check in `<main checkout>/docs/tmp/follow-ups/`, named `<YYYY-MM-DD>-<slug>.md`, with `Window:`, `If missed:`, `Blocker:`, `## Steps`, `## Pass`, `## If it fails` (which quotes any go the owner already gave). A session-start hook lists files dated today or earlier, at most 10 (`MAX_DUE`) in name order, then "and N more"; a prompt hook does the same but stays quiet for 3 hours (`QUIET_MS`). The reminder tells a session to offer what is due and not start it unasked. `claim` moves a file to `running/` (only one session can), `finish` to `done/` and refuses a file with no `## Result`, `release` renames it to a new date. Thirteen files dated on or before 2027-01-04 are waiting today.
- **The git folder the gate gets.** `runPlan` takes `commonDir` from `git rev-parse --git-common-dir` without an absolute-path flag. In the main checkout that is the relative `.git`; in a worktree it is absolute.
- **Spawn tests by import.** `scripts/_lib/review-gate.mjs` imports `./git-run.mjs`, which imports `node:child_process`. So a test whose imports reach it must be listed in `SCRIPTS_SPAWN_TEST_FILES`, or `spawn-test-group.test.mjs` fails.
- **Gate file classes** (`classifyPath` in `scripts/_lib/gate-plan.mjs`): `scripts/_lib/review-gate-strikes.mjs` is `global` (a gate lib prefix); `scripts/_lib/lane-strikes.mjs` would be `scripts` and fail `gate-plan.test.mjs`. `scripts/README.md` is `guarded`; specs, `CLAUDE.md` and `.claude/agents/*.md` are `docs`.

## The revert, as it stands on `main`

The 2027-01-08 follow-up's recipe, `git revert --no-edit 9ad20c61a 870ea1a29 239fcacac`, no longer applies cleanly. Run on 2027-01-01 ~17:55 CT with `git merge-tree --write-tree --merge-base=<c> <tip> <c>^`, each revert on top of the last (origin/main `360bb539d`):

- `9ad20c61a`: conflicts only in the parent spec (`bc3306133` rewrote its As built lines).
- `870ea1a29`: conflicts in the parent spec and `scripts/README.md` (`25a11e844` edited the line beside the small-lane text).
- `239fcacac`: clean.
- Every code file reverts without a conflict.

A conflicted `git revert --continue` runs the pre-commit hook, which wants a passing `npm run review` on the resolved tree first, and a hand-resolved gate file needs a full gate before the push guard lets it through. Both would turn "at once" into an hour or more.

**The recipe this spec uses instead:** `git revert -X ours --no-edit 9ad20c61a 870ea1a29 239fcacac`. On a conflicting hunk `-X ours` keeps `main`'s text; everything else is reverted. Checked the same way on 2027-01-01 ~17:57 CT: no conflict at any step, and the code files came out identical to the plain sequence above, so each gate file is still a clean revert to the push guard (`uncleanPaths` and `revertedPaths` in `scripts/_lib/full-gate-push.mjs` judge only the paths that need a full gate, by redoing each revert with the default strategy). A clean `git revert` runs no pre-commit hook (checked in a throwaway repository with a hook that fails every commit: the revert committed; a plain commit was refused). What `-X ours` leaves behind is lane text in the conflicting hunks of the parent spec and `scripts/README.md`, fixed by a docs commit right after.

Two limits, both handled in the revert file's steps:

- If a later commit on `main` makes any path other than those two docs conflict, `-X ours` would keep `main`'s side of a code hunk. So the steps check first, and fall back to a hand-resolved revert and `npm run review -- --full`.
- If a revert comes out empty under `-X ours`, git stops with "nothing to commit". Same fallback.

The 2027-01-08 follow-up file is corrected to this recipe now, whatever becomes of the alert.

## Approaches

1. **In the gate, right after its ledger line is written (chosen).** Every gate reads the ledger it just appended to and looks for new strikes. It costs one read of at most two ~1 MB files per gate. It reaches the session that ran the gate at once, with no session needing to be open for the check itself.
2. **A session-start hook that reads the ledger.** It only runs when a session starts or gets a prompt, and the prompt reminder is quiet for 3 hours at a time. Turned down: slower, and the owner asked for the gate to check.
3. **A Sentry or email alert sent by the gate.** It would reach the owner's phone, but the gate would need the network and a secret, and tests may not touch an outside host. Turned down: too much machinery for a one-week rule.

## The rule

Evaluated over every line `readGateRuns(commonDir)` returns. A hold whose `timeLimits` is absent or null has none.

- **An app lane hold** is a hold with `pipe === 'lane'` and `kind === 'app'`, from any line, moved gates included. It runs from `lockedAt` to `releasedAt`, or to the line's `end` when `releasedAt` is absent. Both ends count as inside.
- **A time-out's span** runs from `at − ms` to `at`, or from `at − 60 s` to `at` when `ms` is null.
- **A strike** is a time limit that meets all of:
  - its line has `full === true` or `branch === true`, and its hold has `pipe === 'main'`;
  - its `project` is `spawn` or `scripts-spawn`;
  - its `at` falls inside an app lane hold (the owner's definition: "the failure's own time falls inside the app gate's hold");
  - its `at` is before the end of the watch (below).
- **One failure is one strike.** Entries with the same line (`worktree` and `queuedAt`), `file` and `test` are one strike, even with two messages (a body's and an `afterEach`'s). Such entries share `where` too: a suite entry's `test` is the suite's name, never a test's, so suite and test entries never merge. The strike is inside a lane hold if any of its entries is. Its printed time is the earliest such entry's. Its label comes from the fields its entries share.
- **A lone time-out** is any time limit, in any hold of any line and any project, whose span touches no app lane hold. The span, not `at`, decides here: a time-out the lane caused can end just after the lane gate lets go, and judged by `at` it would excuse its test for the week.
- **Every strike gets exactly one label.** The first that fits, in this order:
  1. **Suite:** its `where` (a new field, Phase 1) isn't `test`. That covers a `beforeAll`, an `afterAll` or the module's own error, whatever its `kind`, and any entry with no `where`, written before Phase 1 or by an out-of-date worktree. Its `at` is the module's end, not its wait, so neither the strike test nor the span is reliable. Goes to the owner. A test-level `beforeEach` or `afterEach` time-out (`where: 'test'`, `kind: 'hook'`) is judged like the test's own.
  2. **Unmatched:** its `file` or `test` is null. Goes to the owner.
  3. **Named:** its `file` and `test` are one of the two tests of owner decision 6. Goes to the owner.
  4. **Own test:** its line's `changed` list holds its `file`, or the line has no `changed` list (owner decision 4; "Changed files" below). Goes to the owner.
  5. **Excused:** a lone time-out has the same `file` and `test` (exact match on both). Its report lists their times. Goes to the owner.
  6. **Counted:** none of the above.
- **Counted gates.** A line with at least one counted strike is one counted gate (owner decision 5). Two counted gates mean revert at once.
- **Changed files.** Each ledger line gets a new field, `changed`: the paths the gate itself planned from, recorded when it ends.
  - The paths come from `changedPaths()` in `scripts/_lib/gate-changes.mjs`: staged, unstaged and untracked files against the merge base with `origin/main`. So a gate that ran before its commit still lists the test it edited.
  - The list is fixed when the line is written. A later push or rebase can't change what a strike is judged by.
  - A list over 500 paths is stored as `null`, which keeps the line small.
  - If `changed` is `null` or absent (a line written before Phase 2, or by an out-of-date worktree), the strike is own test.
  - Nothing runs git to judge a strike. A `head` is never diffed: the gate runs on the working tree before its commit, so `head` would miss the edits the gate tested.
- **Notes** go to the owner and never count:
  - a near miss: a spawn time limit in a full or branch gate's main hold whose `at` is outside every app lane hold but whose span touches one;
  - a time limit with a null `project` (an `rpc` entry, say) in a full or branch gate's main hold that overlapped an app lane hold in time. Its `at` is the run's end, so only the hold can place it.
- The ledger is judged as it stands when the gate ends (open question 1). A lone time-out that lands later can excuse a strike the alert already counted. A revert already made stands, and the 2027-01-08 check re-judges the whole week.
- **The end of the watch:** `WATCH_END = 2027-01-16T06:00:00Z` (the end of 2027-01-15 CT, the latest day the 2027-01-08 check can be released to), or sooner: the alert stops as soon as `done/` holds a file whose name ends `-app-lane-first-week.md`, because then the first week has been decided.

## What the alert does

It runs inside `recordGateRun`, after `appendGateRun`, for every gate, not only full and branch gates. The two lines a strike needs (the full or branch gate's, and the app gate's) land at different times, and only the second one can see the overlap. It lives in `scripts/_lib/review-gate-strikes.mjs`, a `global` gate file. That module imports only `node:` built-ins (`node:fs`, `node:path`, `node:crypto`), never `./review-gate.mjs` or anything the three lane commits added. So its test stays in `scripts-main`, and the module still loads after a revert.

- **It is handed data.** The ledger's lines, the follow-up folder's path and the time all come in as arguments.
- **The CLI does the rest**, inside `recordGateRun` in `scripts/review-gate.mjs`:
  - before `appendGateRun`, it adds `changed` to the line (`changedPaths()?.paths`; `null` over 500 paths or when git fails);
  - after it, it resolves `commonDir` to an absolute path, since the main checkout gets the relative `.git`;
  - it reads `readGateRuns(commonDir)`;
  - it calls the module and prints the lines the module returns.

Nothing it does changes the gate's exit code. Any error becomes one `review-gate: could not check for app lane strikes: <message>` line on stderr, as for the ledger.

For each strike or note not reported before, and once for the revert, it:

1. **Writes a follow-up file** in `<main checkout>/docs/tmp/follow-ups/`. The main checkout is the parent of `commonDir` when `commonDir`'s last part is `.git`. With any other layout, or with no such folder, it writes nothing and its printed line says so.
2. **Prints one line on stdout** after the chain's output. Every line starts `review-gate: app lane strike`, so any agent can find it. Example lines are below.

**File names.** Every alert file is dated `2027-01-01`, the day the lane went live, so it sorts ahead of the waiting backlog; the `If missed:` line says so. The revert file's name sorts before any other file of that date, so it is never folded into "and N more".

- Revert: `2027-01-01-0-app-lane-revert.md`, one name for the whole week.
- Strike: `2027-01-01-app-lane-strike-<id>.md`, where `<id>` is the first 8 hex characters of the SHA-256 (`node:crypto`) of the line's `worktree`, `queuedAt`, `file` and `test`, joined by newlines. Each null is written as `null`.
- Note: `2027-01-01-app-lane-note-<id>.md`, one per line that has notes, listing all of them. Here `<id>` is built from the line's `worktree` and `queuedAt`.

**Once only.** A report counts as made when the folder, `running/` or `done/` holds a name ending in the same part after the date (`-app-lane-strike-<id>.md`, `-app-lane-note-<id>.md`, `-0-app-lane-revert.md`). That way a `release` that renames it doesn't bring it back, and no second revert file is ever written. The alert creates each file with the `wx` flag, so when two gates end together only one writes and prints. A claim that moves the file between the look and the create could leave a second copy. That needs a claim within milliseconds of a gate's end, and the copy only repeats a report.

**Printed lines.** The count is of counted gates so far. Each line ends with the file's absolute path, for reading. The `claim` command takes the bare name: `follow-ups.mjs` refuses a path, and from a worktree a relative path doesn't exist.

- `review-gate: app lane strike (counted, gate 1 of 2): scripts/_lib/x.test.mjs > a case timed out at 14:23:05 CT in <worktree>'s full gate while <worktree>'s app gate held the lane. Main session: tell the owner now. A subagent: put this line first in your report. F:\dev\strike-calculator\docs\tmp\follow-ups\2027-01-01-app-lane-strike-3fa91c0e.md`
- Every other label uses the same shape, with a reason in place of the count:
  - `(suite: a beforeAll, afterAll or module time-out can't be placed in time)`;
  - `(unmatched: no test name)`;
  - `(named: a known flaky test)`;
  - `(own test: this gate's branch changed the test file)`;
  - `(excused: the same test timed out with no lane gate at <CT time>)`;
  - `(note: …)`.
- At the second counted gate, once: `review-gate: app lane strike: TWO counted gates. Main session: run node .claude/scripts/follow-ups.mjs claim 2027-01-01-0-app-lane-revert.md and follow it now; the owner's go is in it (<absolute path>). A subagent: put this line first in your report and do nothing else about it.`

**Strike and note files** follow the follow-up format: a title, `Window: any time`, `If missed: not missed; alert files are dated 2027-01-01 so they list first. Run it now.`, `Blocker: none`, and what happened: the test, project, time, both gates' worktrees and hold times, the count so far, and for an excused strike its lone time-outs. `## Steps`: tell the owner in one message with a push notification, and for any label but counted, ask them to judge it. `## Pass`: the owner has been told. `## If it fails`: tell the owner it couldn't be reported. Then add `## Result` and `finish` it.

**The revert file** has the same header, with the title `# REVERT the app lane now: two counted gates (the owner's go is inside)`, and:

- `## If it fails` quotes decisions 2–6 of this spec, with their dates, as the owner's go: on two counted gates, revert these three commits at once without asking. Its limits: only these three commits, and only while the 2027-01-08 check hasn't decided.
- `## Steps`:
  1. Confirm the two counted gates from their ledger lines against "The rule", labels included. Confirm that `done/` holds no `*-app-lane-first-week.md`: once that check has decided, whatever it decided (keep, lower the lane or revert), the owner's go here has ended. If either fails, tell the owner and stop.
  2. `git fetch origin`, then run the revert check that the file gives as a ready-to-paste loop. For each commit in turn, run `git merge-tree --write-tree --name-only --merge-base=<c> <tip> <c>^` with git's default strategy, building each `<tip>` with `git commit-tree`. This is the same way this spec's numbers were made. Nothing outside the parent spec and `scripts/README.md` may conflict. Keep the conflicted versions of those two files that the loop writes (`git show <tree>:<path>`): step 5 needs them.
  3. If that holds, in a new worktree off `origin/main`, run `git revert -X ours --no-edit 9ad20c61a 870ea1a29 239fcacac` and push it as one push. If git stops partway ("nothing to commit", or a conflict), run `git revert --abort` first: the reverts before it are already committed, and the abort puts the branch back at `origin/main`. Then, or at once when step 2 found another path, do a plain `git revert --no-edit` of the three. Resolve the conflicts by hand, run `npm run review -- --full`, then push.
  4. Tell the owner: what was reverted, when, and the two counted gates.
  5. Fix the docs `-X ours` kept. The conflict markers kept in step 2 show exactly the hunks where `-X ours` kept `main`'s text: take the revert side of each by hand. Don't go by a diff against `239fcacac^`, which also shows later edits and the alert's own text. Run a plain `npm run review` (`scripts/README.md` is `guarded`), commit, then push.
  6. Tell the owner that worktrees branched before the revert keep the lane until they rebase onto it (parent decision 2). Strikes from them still reach the owner as strike files, but never a second revert.
  7. Add `## Result`, then `finish` it.

The three ids live in one constant in `review-gate-strikes.mjs`.

**Who hears it.**

- **The session that ran the gate.** The gate's output reaches it. The line tells a main session to tell the owner, and a subagent to put the line first in its report.
- **Other agents.** One line in each agent definition that runs gates tells that agent the same: `implementer.md`, `build-error-resolver.md`, `db-migration-specialist.md` and `ml-pipeline-analyst.md`. After editing `implementer.md`, run `claim-gate.test.mjs` by hand (`.claude/README.md`).
- **Every other case.** The follow-up file reaches the next session start. On that path the reminder tells the session to offer what is due, not start it unasked. So the session offers the revert, with its title, and the owner's yes starts it. That is a short wait, accepted: the gate line is the main path, and on it the session starts at once.
- **An out-of-date worktree.** A gate from a worktree branched before the alert commit runs its own old `review-gate.mjs`. When its line is the second to land, the strike waits for the next up-to-date gate to end. So "as soon as a gate ends" means as soon as an up-to-date gate ends.

**The alert must not break the revert.** `recordGateRun`'s lines all come from `bacaa979e` (`git blame`), before the lane. The nearest lane hunk (`239fcacac`'s `QueuedRun` typedef) begins three lines after its closing brace. The reviewer checked that a call inside its body leaves the revert of `scripts/review-gate.mjs` clean. Everything else the alert adds also stays out of the lane commits' hunks:

- the new module;
- the reporter's new `where` field (`gate-time-limits-reporter.mjs` and its test, in none of the three commits);
- the `changed` property in the `GateRun` typedef (`scripts/_lib/review-gate.mjs`), placed away from the lines `239fcacac` and `9ad20c61a` changed there;
- its `scripts/README.md` text, in its own subsection outside "The small lane";
- the agent lines, away from the lines `870ea1a29` changed;
- the wiring test's case, in `review-gate.cli.test.mjs`, which none of the three commits touch, if its fixtures can run a gate to the ledger; otherwise in `review-gate.plan.cli.test.mjs`, placed away from `239fcacac`'s hunks. A new spawn file would need the config and a `DECLARED_SPAWNS` entry (`spawn-reach.mjs`), so it is the last choice.

A clean merge isn't enough: after a revert the alert must still load and work. Three rules make sure of it:

- the module imports only `node:` built-ins;
- the CLI's call passes it only what `recordGateRun` already has, plus what it reads itself;
- the CLI's new import line sits after the `./_lib/review-gate.mjs` import block, where the second review's test revert stayed clean.

**Acceptance,** run on the tip that will be pushed, with Phase 3's files included:

1. The revert check from the revert file's step 2 shows no conflict outside the parent spec and `scripts/README.md`.
2. The `-X ours` chain reverts all three commits with no conflict.
3. The `-X ours` result's `scripts/` is exported with `git archive` into a fresh scratch folder (no worktree). There, `node scripts/review-gate.mjs` with no arguments exits 2 with its usage line, which proves the CLI and every module it imports load, and the module's own test file passes when run against that folder. (`node --check` would not do: it parses a file without loading its imports.)

## Data-rule run

The rule above, in its final text (labels from `where` and the line's `changed`, merged strikes, one strike per gate, named tests), was run on 2027-01-01 ~18:40 CT against `F:\dev\strike-calculator\.git\gate-runs.jsonl`. The script was read-only: it imports `readGateRuns` and runs no git. There is no `gate-runs.1.jsonl` yet. Earlier runs at ~17:40, ~18:00 and ~18:25 CT, on 215, 217 and 224 lines and with the earlier label rules, found the same.

- 227 lines, 2026-12-30T01:12Z to 2027-01-02T00:33Z; 103 full or branch lines; 28 holds with no `timeLimits` key, read as none.
- No line has a `changed` field and no entry has a `where` field yet, since Phases 1 and 2 add them. Until a line carries both, any strike on it would be labelled suite. That is by design: the label goes to the owner.
- 4 app lane holds, all on 2027-01-01 (2 from `net-flow-rest-holes`, 2 from `prev-rec-time-bound`). 5 full or branch gates' main holds overlapped one of them in time.
- 3 time limits in the whole ledger, none from a spawn project, none with a span that touches a lane hold:
  - 1 in `scripts-main`, a `test` kind at 15,000 ms: `scripts/_lib/spawn-closure-guard.test.mjs > what a spawn test shows it runs > follows a declared hook: …`, in a full gate at 2027-01-01T02:05Z;
  - 2 `rpc` entries with null project, file and test, 2 ms apart, in a full gate at 2027-01-01T02:33Z, whose hold overlapped no lane hold.
- Took: 0 strikes, so no label (suite, unmatched, named, own test, excused, counted) was used; 0 counted gates; 0 near misses; 0 null-project notes. Neither named test appears anywhere in the ledger. Missed: none found, since no spawn time-out exists to miss. Chance matches: none.
- The rule has no real positive case yet. Its tests build ledgers that have each one.
- **What the ledger doesn't hold.** The two old `review-gate.plan.cli.test.mjs` cases that reached their 60 s fixture limit under load ('waits for the lane behind another lane gate' and 'records a moved gate's two holds…') failed in a single-file run on 2026-12-31 ~19:44 CT, outside any gate. So the ledger has no lone time-out for either, and the same-test check alone would count a lane-overlapped time-out of either one. Owner decision 6 names both instead.

## Tests

**`scripts/_lib/review-gate-strikes.test.mjs`**, in `scripts-main` (no child processes). Ledgers and the follow-up folder are made-up files in a temp folder. Each case names what it checks:

- **What is a strike:**
  - a spawn time-out inside an app lane hold, in a full gate, is a counted strike; the same in a branch gate; in a plain gate it isn't;
  - one in a `scripts-main` or `small` hold, or in the lane hold itself, isn't a strike;
  - the hold edges count as inside; one millisecond outside doesn't;
  - a hold with no `releasedAt` runs to its line's `end`;
  - a moved gate's lane hold counts as an app lane hold;
  - two entries for one test in one line (body and `afterEach`) are one strike.
- **How it is judged** (one case per label, and the label order):
  - a strike with `where: 'suite'` is labelled suite, whatever its `kind` (a `fixture` entry from a `beforeAll` included), even when its test also has a lone time-out; one with no `where` is labelled suite too;
  - a test-level hook entry (`where: 'test'`, `kind: 'hook'`) is judged like a test's own; a body and an `afterEach` entry of one test in one line are one strike with one label, counted when nothing else applies;
  - null `test` or null `file`: unmatched;
  - each of the two tests of owner decision 6, by its exact file and name: named; a test with the same name in another file isn't;
  - a strike whose line's `changed` holds its `file`: own test; a line whose `changed` is `null` or absent: own test; a line whose `changed` doesn't hold it, judged again after a later line lands: still not own test;
  - a lone time-out of the same file and test excuses the strike, including one from a later line; a lone time-out of the same test name in another file doesn't;
  - a time-out whose `at` falls just after a lane hold but whose span touches it is not lone, and in a full gate's main hold it is a near-miss note;
  - null `ms` uses a 60 s span;
  - a null-project entry in a main hold that overlapped a lane hold: a note, one file per line.
- **Counting gates:**
  - two counted strikes in one line are one counted gate, and write no revert file;
  - counted strikes in two lines write the revert file.
- **Missing fields:** holds with no `timeLimits` key, and with `timeLimits: null`, are read as none.
- **When the watch ends:** a strike at or after `WATCH_END` is ignored; a `*-app-lane-first-week.md` in `done/` stops the alert.
- **Reports and the revert:**
  - two counted gates write the revert file once; a third writes none;
  - a revert file already in `done/` stops a new one, even after one strike is excused and another counted;
  - a second run over the same ledger prints nothing and writes nothing;
  - a report already in `running/` or `done/`, or renamed to another date, stops its repeat;
  - two writers racing for one name: the `wx` loser prints nothing.
- **Failure modes,** each asserting what it returns or prints:
  - no follow-up folder: the line still prints and says the file wasn't written;
  - a write that fails;
  - a line with missing fields (no `holds`, a hold with no `lockedAt`): skipped, the rest judged.

**The wiring,** in the spawn file "The alert must not break the revert" names:

- a gate run through the CLI with a seeded ledger, holding a lane hold and a full gate's spawn time-out inside it, writes one strike file and prints its line;
- the gate's own ledger line carries `changed`, listing an uncommitted edit in the fixture repo;
- the same run from a main checkout, where `commonDir` is the relative `.git`, writes into that checkout's folder;
- an unreadable ledger, and a malformed line (skipped, the rest judged), each give the stderr line and leave the gate's exit code alone;
- a check that throws leaves the gate's exit code alone.

## Phases

1. **The reporter's `where`.** `gate-time-limits-reporter.mjs` stores its `#add` source on each entry as `where`: `'test'` from `onTestCaseResult`, `'suite'` from `onTestModuleEnd` (a module's own error included). Also add the field to `TimeLimit`, and a test in the reporter's test file for each source. Two files, independently shippable. After it, no entry can be mistaken for a test's when it came from a suite.
2. **The alert.** Five files:
   - `scripts/_lib/review-gate-strikes.mjs` and its test;
   - `recordGateRun`'s two additions (`changed`, then the call) in `scripts/review-gate.mjs`;
   - `changed` in the `GateRun` typedef (`scripts/_lib/review-gate.mjs`);
   - the wiring case.
   - The branch changes gate files, so the last commit before the push runs `npm run review -- --full` (CLAUDE.md, "Commit gate").
   - The acceptance check runs on the tip that will be pushed, after Phase 3 if it ships in the same push.
   - No push window applies: no Railway or nightly watch path.
3. **Its docs.** The `scripts/README.md` subsection and the four agent lines, then `claim-gate.test.mjs` by hand; five files. Tier None, apart from the README's guarded tests in the plain gate. It can ship in the same push as Phase 2.
4. **Bookkeeping** (Edit only, no review):
   - the parent spec's As built names the alert's commits;
   - the 2027-01-08 follow-up tells its verifier to read every `app-lane-strike`, `app-lane-note` and `app-lane-revert` file in the folder, `running/` and `done/`;
   - the 2027-01-08 follow-up gains a step for every outcome (keep, lower the lane, or revert): delete the alert. That means the module, its test, the call and import in `scripts/review-gate.mjs`, the wiring case, the README subsection and the four agent lines, in one commit with its own gate;
   - memory `project_gate_tiers.md`.

Done now, before any build: the 2027-01-08 follow-up's revert recipe is corrected to "The revert, as it stands on `main`".

Once the 2027-01-08 check decides, the alert stops by itself. Its delete then follows as that check's last step, whatever it decided.

## Open questions (default picks)

1. **A later lone time-out.** Default as in "The rule": the alert judges the ledger as it stands, and the 2027-01-08 check re-judges. A revert made on two counted gates isn't undone when one of them is later excused.

The two earlier open questions were settled by the owner as decisions 5 (one strike per gate) and 6 (the two flaky tests excused by name).

## Not in scope

- The alert never runs git, pushes or reverts. A session does, from the revert file.
- No change to what a strike is. No change to the 2027-01-08 check beyond its recipe fix and the files it reads; it still judges the whole week.
- It doesn't see failures that aren't time limits (`failures`), gates killed before writing their line, single-file runs outside a gate, or CI runs (no lane there).
