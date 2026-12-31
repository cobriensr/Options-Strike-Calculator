# Shorter gates: scripts tests by reach, and one full gate per branch

**Goal:** a gate runs only the `scripts/` tests its change can reach, and a branch that touches the gate's own files runs the full gate once, before its push, instead of on every commit.

**Status:** APPROVED by the owner, 2026-12-30. Part 1 is built (plan: `docs/superpowers/plans/2026-12-30-gate-scripts-reach.md`). Part 2 is built (plan: `docs/superpowers/plans/2026-12-30-branch-gates.md`); its week's measure (Phase 5) is still to come.

- The record of full gates and the push check (that plan's Tasks 1 and 2) are on `main` since 2026-12-31 03:02 CT (`959b6fd0f`).
- Branch gates are built, and go live with the push that carries this note.
- The first real branch gate (2026-12-31 05:58 CT, on the branch that built Part 2, whose code changes were all to the gate's own files) took 6 min 2 s and ran 27 of 177 `scripts/` test files and 0 of 928 app test files. The full gate on the same tree took 13 min 11 s. That is one run, not the week's measure.

## Owner decisions

1. **B first, then A** (2026-12-30). B is Part 1 below, A is Part 2. Each ships on its own.
2. **No gates on GitHub's machines for now** (2026-12-30). See Approaches.
3. **What this replaces.** Two rows of the table approved on 2026-12-04 (`2026-12-04-gate-tiers-design.md`, "Owner decisions") change. The owner approved both with this spec:
   - `scripts/`: from "the `scripts/` tests" to "the `scripts/` tests the change can reach" (Part 1).
   - Global config: from the full suite on every commit to the full suite before the push, with a branch gate on the commits before it (Part 2).
4. **Build order** (2026-12-30): the app-lane session finishes its current task, Part 1 is built, then app-lane resumes.
5. **The push check looks only at the files that need a full gate** (2026-12-30), not at every file in the push. All of them must match **one** full gate, not one gate per file (2026-12-30, after review 1).
6. **The push check applies to every push,** the owner's own included (2026-12-30).
7. **A branch that is overtaken doesn't run a second full gate** (2026-12-30). If another session pushes a full-gate file between a branch's full gate and its push, the branch rebases and pushes.
   - This is how it works today. CI tests the combination after the push, and Vercel holds an app deploy until CI passes. The hooks that sessions run from `main`, and probably Railway, don't wait.
   - The other choice was to match every `global` and `unknown` file in the pushed commit, not only the ones the push changes. In the logs, 22 pushes over 5.5 days changed such a file. Another session had pushed one within two hours before 3 of them, and within four hours before 5. So it would cost about one more full gate every one to two days.

## Why

Sessions on this machine spend hours waiting for each other's gates. A study of the saved gate logs, replayed as a queue, gives the size. It is in `docs/tmp/gate-scripts-reach-2026-12-30/` in the main checkout (untracked).

**Waiting, added up over all sessions, 2026-12-28 00:15 to 12-30 01:20 CT (2.05 days, 64 gates that took the main lock):**

| Rules        | Waiting, min/day | Gate run time saved, min/day |
| ------------ | ---------------- | ---------------------------- |
| Today's      | 278              | –                            |
| Part 2 alone | 194              | 126                          |
| Part 1 alone | 147 to 176       | 152 to 200                   |
| Both         | 86 to 98         | 278 to 326                   |

- **How good the replay is:** it gives 716 min of waiting where the logs show 772 (93%). On the older logs, 12-24 to 12-28, it gives 1,013 of 1,123 (90%).
- **Its assumptions:** a mid-branch gate takes 8 min and the reached `scripts/` tests take 1.5 min. With 15 min for the first, the low end of "Both" is 97 min/day.
- **The ranges:** about 7 of the 23 gates Part 1 shortens sit on a branch that changed `src/data/marketHours.ts`, which 109 of the 173 `scripts/` test files reach. The worse figure keeps those 7 at today's length. The better one gives them 1.5 min, which is too kind. The truth is between, because 1.4 runs the 109 and skips most of the slow ones.
- **Its limits:**
  - Two days, and one branch (`sentry-december-cleanup`) is 16 of the 23 gates Part 1 shortens.
  - On the older logs Part 1 would have saved almost nothing, because few branches touched `scripts/`. Part 2 would have cut waiting from 206 to 135 min/day.
  - Arrival times are held fixed. Real sessions that wait less queue their next gate sooner, so expect less than the table.
  - It assumes a branch's last gate is the full one. If all 9 full gates that weren't mid-branch had a branch gate just before them, that would add up to 35 min/day of run time. The instructions in Phase 4c are there to prevent it.
  - A branch that changes the gate itself reaches more tests. One like app-lane's reaches 17 `scripts/` tests, 12 of them spawn tests, so its branch gates may take longer than 8 min.

**The causes:**

- **23 gates that were not full ran every `scripts/` test.** The scripts stage took 8 to 32 min in them. App-only gates in the same period ran 6 to 20 `scripts/` test files, most in under a minute.
  - Example: a `vega-spike-series` gate ran 5 app test files in 3 s, then all 171 `scripts/` test files in 1,005 s.
- **19 of 28 full gates were mid-branch:** a later full gate in the same worktree followed with no push between them.
  - Example: `research-ledger-plan2` ran nine full gates, about 23 min each. Its only `global` file was `.gitattributes`. Most of the later commits changed only docs, Python or hook files.

## Facts (code read 2026-12-30, at `d3924391b`)

**How a `scripts` change gets every test.**

- `buildPlan` (`scripts/_lib/gate-plan.mjs`) adds `SCRIPTS_TESTS`, the folder filter `scripts/_lib/`, to `extraTests` when the areas include `scripts`.
- `chainFor` turns that into a plain `vitest run` over the folder. `appChainFor` does the same for an `app` plan with a `scripts` path. Only an `app` plan without one uses `gate-select scripts-vitest`.

**`gate-select` already does the selection.** `selectAndRun` (`scripts/_lib/gate-select.mjs`) takes the tests whose import graph reaches a changed file, plus the plan's rule tests. If more than half are selected, it runs all of them (`decideSelection`).

**Why the 2026-12-04 spec ran them all.** Its Design 2 says the spawn tests' "spawned-entry edges are exactly what a graph misses". A spawn test runs a repo script as a child process, and Vitest's import graph stops there.

**A walk that follows spawned scripts already exists,** inside a test. `spawn-closure-guard.test.mjs` finds the scripts each spawn test names in a quoted string (`spawnedScriptsOf`) and follows their imports with `walkImports` (`scripts/_lib/import-closure.mjs`, builtins only). It uses this only to check that `app` files have a rule. Its header lists what it can't see:

- a script name built at run time;
- a `node scripts/x.mjs` line inside a shell hook;
- a nested Vitest run's own imports.

**Tests that read `scripts/` files without importing them** are listed in `READS_ONLY_COVERED` (`gate-plan.mjs`). That list's premise is "`scripts` paths for a scripts test (that area runs every scripts test)". Part 1 removes that premise. The list's other premise, that a `global` path means a full plan, goes with Part 2.

The guard in `gate-plan.test.mjs` ("names every reader in RULES, READS_ONLY_TEMP or READS_ONLY_COVERED") does not find every gap. A test that already has a `RULES` row for its app paths passes it, whatever else it reads. `spawn-closure-guard.test.mjs` is one: it reads every script file under `scripts/` and `.githooks/`, and no row says so.

**One file selects every test by itself:** `src/__tests__/setup.ts`, because Vitest's `forceRerunTriggers` holds every `setupFiles` entry. `package.json` is on that list too, but its pattern can't cross the dot in `.worktrees/`, so in a worktree a change to it selects nothing by graph (pattern run 2026-12-30; the 2026-12-04 spec found the same).

**How many tests a real change would pick.** The study's `reach.mjs` applied import reach, spawned-script reach and today's rules to the 203 commits on `main` since 2026-12-04 that touched the `scripts` area and no `global` file:

|                               | Median | 75% | 90% | Most |
| ----------------------------- | ------ | --- | --- | ---- |
| Test files picked, of 173     | 7      | 10  | 14  | 65   |
| Spawn tests among them, of 41 | 1      | 2   | 3   | 7    |

- It uses a text scan of imports, not Vitest's graph, against today's tree. It also adds five always-run tests, about what 1.3 needs. Treat it as an estimate.
- **It counts one commit's `scripts` files.** A gate counts the whole branch, app files included, and a few app files are widely used:

| Changed file                | `scripts/` test files that reach it, of 173 | Spawn tests among them, of 41 |
| --------------------------- | ------------------------------------------- | ----------------------------- |
| `src/data/marketHours.ts`   | 108                                         | 8                             |
| `api/_lib/db-migrations.ts` | 100                                         | 4                             |
| `api/_lib/db.ts`            | 90                                          | 3                             |

- 130 of the 273 source files in the `scripts` area are reached by no test. Running every test tells nothing about a change to one of those today either.

**What makes a plan full.** `buildPlan` sets `full` when any path changed since the merge-base with `origin/main` is `global` or `unknown`. So one such file makes every later gate on the branch full, whatever the later commits touch.

**What the commit hook checks.** `decidePlanCoverage` (`scripts/_lib/review-gate.mjs`) blocks a commit with a staged `global` or `unknown` path unless the marker's plan was full.

**Nothing checks a gate at push.** `PUSH_GUARDS` (`scripts/_lib/pre-push.mjs`) holds only the deploy-window guards.

**What catches a miss later.** CI runs every test on each push to `main`. In `ci.yml`, `app` needs `scripts-vitest`, and the Deploy Gate needs `app`, so Vercel holds the build. The `ignoreCommand` in `vercel.json` skips `scripts/`, so a push that changes only `scripts/` normally starts no build to hold. That Railway doesn't wait for CI is unverified (its settings were not read).

**Every gate is now on record.** `appendGateRun` writes one line per queued gate to `gate-runs.jsonl` in the git common dir: worktree, queue and lock times, `full`, areas and exit code.

## Approaches

1. **Reach for `scripts/` tests, and one full gate per branch (chosen by the owner).** Everything stays on this machine, and nothing unreviewed becomes public.
2. **Full gates on GitHub Actions (not now).** The replay gives 83 min/day of waiting, about the same as both parts together. It needs a snapshot branch pushed before each commit in a public repo, a seal written from a remote result, and a Windows runner for the Windows-only tests. It can still be added later, for the one full gate per branch.
3. **More full gates at once locally (rejected).** On 2026-11-21, two or three at once pinned the CPU for hours (`gate-lock-2026-11-21.md`, "Goal").

For the spawned scripts in Part 1:

- **Derive the links at gate time from the walk that exists (chosen).** A new spawn test that names its script is covered the day it is written. One that doesn't fails a guard (1.2).
- **A hand-written rule per script (rejected).** About 40 spawn tests reach many modules each, and the list would go stale.
- **Always run every spawn test (rejected).** They are the slow ones.

## Part 1: `scripts/` tests by reach

### 1.1 The plan and the chain

- `buildPlan` stops adding `SCRIPTS_TESTS`, and the constant goes. A plan with a `scripts` path has `scripts-vitest` in its `vitest` field.
- `chainFor` and `appChainFor` run `node scripts/gate-select.mjs scripts-vitest` for any plan whose areas include `scripts`. `gate-select` reads the paths and rule tests from the plan record, as it does for `app` plans.
- A `guarded` or `tooling` plan without a `scripts` path keeps its direct test list.
- `chainFor`'s two refusals (`EMPTY_VITEST` and `STAGE_MISMATCH`) stay. As built, a `scripts` plan keeps `STAGE_MISMATCH`, with `scripts-vitest` counted as a stage it always needs. `EMPTY_VITEST` doesn't apply to that stage, because `gate-select` finds its tests at run time, though a plan that names no Vitest stage at all is still refused.
- Type-check, ESLint and Prettier stay as they are.

### 1.2 Spawned scripts

- A new module, `scripts/_lib/spawn-reach.mjs`, takes over `scriptFilesOf` and `spawnedScriptsOf` from `spawn-closure-guard.test.mjs`. The guard imports them from there, so there is one copy.
- It exports a function that takes the changed paths and the list of spawn tests, and returns the spawn tests whose named scripts reach a changed path. It also reads the quoted names in the fixture modules a spawn test imports, since several tests start their child from a fixture helper.
- `gate-select` adds those tests to the selection in the `scripts-vitest` stage. The line it prints gains the count: `N by import graph, N by spawned script, N by rule`.
- `spawn-reach` and `import-closure` join `GATE_LIB_PREFIXES`, so a change to either is `global`. (As built, `pushed-paths` joins them too: 2.2.)
- **A spawn test the walk can't follow fails a guard.** Each test in `SCRIPTS_SPAWN_TEST_FILES` must do one of these:
  - name a repo script, in its own source or in a fixture module it imports, as a whole quoted string: a path or a file name and nothing else;
  - have a `RULES` row for the script it runs;
  - be on a short list with a reason, such as a test that starts only `git`.

  **What doesn't count as naming a script:** an import specifier, the module name in `vi.mock` or `vi.importActual`, the name of a fixture or test file, and a name inside a longer string, such as a made-up process list. Every spawn test imports or mocks something from `scripts/_lib/`, so counting those would make the guard unable to fail. The selection itself keeps today's looser match, because running a test too many is safe.

  By a quick check, 15 of today's 41 need a row or a reason: `backup-dir-from-git`, `deps-sync`, `deps-sync-global-setup`, `gate-changes.git`, `gate-runner`, `gate-time-limits-reporter.spawn`, `git-run`, `ignored-adds`, `ignored-adds.cleanup`, `pre-push`, `prune-worktrees.ledger`, `prune-worktrees.races`, `scratch-git`, `spawn-timeout` and `uw-stream-push-window`. The guard gives the final list.

- **A test that runs a shell hook declares its rows by hand,** for the hook and for each script the hook runs. The guard fails a spawn test that mentions `.githooks`, in its own source or in a fixture module it imports, and has neither a row for a hook nor a reason. Ten mention it today, four of them only through a folder constant in a fixture module.
- **What's left uncovered:** a test that names one script in quotes and also builds a second name at run time. The proof run (1.5) finds today's cases. A new one is caught by CI.

**As built (2026-12-30), 1.2 differs in two ways.** The plan's deviation table has the reasons.

- **A `RULES` row doesn't satisfy the guard.** A test names its script, declares it in `DECLARED_SPAWNS` (`spawn-reach.mjs`), or is on the list with a reason (`STARTS_NO_SCRIPT` in `spawn-closure-guard.test.mjs`).
- **A test that runs a hook declares only the hook,** in `DECLARED_SPAWNS`. The scripts the hook runs are read from the hook's own text. A test that mentions `.githooks` and runs no hook says why in `MENTIONS_NO_HOOK`. The guard also fails on a file in `.githooks/` that no test declares. It doesn't catch a test that declares one hook and also runs another, when some other test declares that one.

### 1.3 Tests that read `scripts/` files

- `READS_ONLY_COVERED` narrows to tests that read only `global` paths. Every test that reads a `scripts`-area path gets a `RULES` row for it, unless 1.2 covers it. Two places to look: the entries whose comment says `(scripts)`, and every test already named in `RULES`, which the guard never checks for a second kind of read. Known today:

| Test                                               | Row for                                                                                |
| -------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `unchecked-writers.test.mjs`                       | `.ts`, `.mts` and `.mjs` under `scripts/`, and its waivers file                        |
| `sidecar-headers-wiring.test.mjs`                  | the script files directly in `scripts/`                                                |
| `spawn-closure-guard.test.mjs`                     | every script file under `scripts/` and `.githooks/`                                    |
| `spawn-test-group.test.mjs`                        | every script file under `scripts/`: it follows a test's imports into top-level scripts |
| `gate-plan.test.mjs`                               | the test files under `scripts/_lib/`                                                   |
| `session-status.test.mjs`, `watch-deploy.test.mjs` | `scripts/_lib/watch-deploy-fixtures/**`                                                |
| the push-guard and push-scan hook tests            | the `.githooks/` file each one runs                                                    |

- **The check for the Windows tree-kill tool's name moves to its own file.** It is the `the scripts folder` block in `gate-runner.test.mjs`, and it reads every file under `scripts/`. A row for the whole test would run `gate-runner.test.mjs`, a spawn test that kills real process trees, on every `scripts/` change.
  - The new file's row covers the script file types only (`.ts`, `.mts`, `.mjs`, `.js` and the like). The Python, shell and Markdown files it also reads stay with CI, by the owner decision recorded at `READS_ONLY_COVERED`. That note moves to the new row.

### 1.4 When to run them all anyway

**The half rule goes, for the scripts stage only.** Today `decideSelection` runs everything once more than half the files are selected. The app stage needs that, because only a full run can check its coverage thresholds. The scripts stage has no coverage, and its wide selections skip most of the slow spawn tests (Facts), so it always runs just what was selected. App plans without a `scripts` path get this too.

The scripts stage still runs every test when:

- `vitest.scripts.config.ts` changed. It sets how every one of them runs, is in the `scripts` area, and selects only 5 by graph;
- a changed `scripts`-area path no longer exists. A deleted or renamed module selects nothing by graph, and no tsconfig checks the `.mjs` files that may still import it;
- a changed `scripts`-area file with no script extension has no `RULES` row (added by the final review, 2026-12-30). Neither the graph nor the walk sees a file read with `fs`, so a new data file would select no test.

**A known gap.** A branch that changes both app code and scripts, and deletes or renames an `api/` or `src/` module, no longer runs the `.mjs` scripts tests that import it. A spawned script that still imports the module selects no test either, because the walk reaches only files that are there. `spawn-closure-guard.test.mjs`, which a change to any `.ts`, `.tsx` or `.mjs` file under `api/` or `src/` selects, does fail on that import when the test's own source names the script. The 2026-12-04 spec accepts the same gap for `app` plans ("Deleted modules"), and CI catches it.

### 1.5 Proof before it goes live

Rules and walks can be wrong about what a child process loads, so check them against a real run once:

- Run the spawn tests with a Node preload (`NODE_OPTIONS=--import …`) that logs every repo file each process loads as a module or reads through `fs`.
- **Tie each line to its test.** The Vitest worker puts the test file's path in an environment variable. Every child inherits it, and each logged line carries it. Parent process ids would not do: a hook's shell sits between the test and the script, and it logs nothing.
- **A line with no test on it fails the check,** except from Vitest's main process, which reads config and sources for all the tests.
- For each spawn test, every logged file in the `scripts` or `global` area must be one that 1.2 or a `RULES` row would select that test for. Part 2 relies on the same links for the gate's own modules, so both areas count. Fix each gap with a row.
- **What the preload can't see** is checked by reading: a test that replaces its child's environment, and a shell hook. The report names each one.
- It is one run of about 20 min (an estimate), off market hours, under the gate lock. The preload is a one-off and is not committed.

## Part 2: one full gate per branch

### 2.1 What changes, and what doesn't

- **Only gates that are full today are affected.** A branch with no `global` or `unknown` path never needed a full gate and still doesn't.
- **On a branch,** a plan that would be full only because of its paths becomes a **branch plan**: type-check, ESLint, Prettier, the tooling syntax check, `vite build` and its output check, then `gate-select` for both Vitest stages. That is the `app` chain.
  - It always runs that chain. A plan whose only path is `unknown` has no area on record, so without this `isNothingToCheck` would seal it with no check at all.
  - It takes the main lock, never the small lane.
  - **Its plan line starts with `branch`,** then its areas, then always its Vitest stages: `plan branch+global+scripts [vitest+scripts-vitest]`, or `plan branch [vitest+scripts-vitest]` for a lone `unknown` path. `parsePlanLine` returns `branch: true` with the areas, and null for a `branch` label without brackets. `review-summary` reads it as the `app` chain's stages. Today's code would print `plan nothing` for a lone `unknown` path, and the summary would then show a failing `scripts/` test as skipped.
- **Before the push,** the branch needs one passing full gate: `npm run review -- --full`. Its seal covers the last commit too, so that commit needs no branch gate first.
- **On `main`,** nothing changes. A commit made on `main` ships with the next session's push, so its gate stays full.
- **"On a branch" means** `HEAD` is a branch other than `main`. A detached `HEAD` counts as `main`, except during a rebase, when the branch's name comes from git's rebase state. (Whether git runs `pre-commit` after a rebase conflict was not tested. Read this way, it doesn't matter.)
  - As built, `main` is matched without regard to case: on Windows, `git switch Main` puts `HEAD` on `refs/heads/Main`, and commits there move `main`.
- `--full`, `CI=true` and a git failure still make a full plan anywhere.

### 2.2 What a branch gate can miss

Some `global` files change how tests run, and no import graph shows that: `package.json`, the lockfile, `vite.config.ts`, the TypeScript configs and the database and network guards. A branch gate over one of those still type-checks, lints and builds, but runs few tests. The break then shows up at the full gate, not at the commit that caused it.

**`src/__tests__/setup.ts` is the opposite:** it selects every test (Facts). A branch that touches it saves little until its final gate.

**Every test that reads a `global` file gets a row for it,** because no full plan stands behind it any more. As in 1.3, there are two places to look:

- The tests left in `READS_ONLY_COVERED`. Example: an edited file in `scripts/_lib/review-summary-fixtures/` selects nothing today, so `review-summary.test.mjs` would never run on it. After this the list is empty and goes away.
- Every test already named in `RULES`, which the guard never checks for a second kind of read. Known today:

| Test                                                            | Row for                                                |
| --------------------------------------------------------------- | ------------------------------------------------------ |
| `ci-split.test.mjs`, `gate-plan.test.mjs`                       | `package.json` and `eslint.config.ts`                  |
| `eslint-api-guard`, `eslint-xlsx-guard`, `eslint-api-src-scope` | `eslint.config.ts`                                     |
| `private-content.hook.test.mjs`                                 | `.githooks/pre-commit`                                 |
| `vercel-build-file-set.test.mjs`                                | `tsconfig*.json`                                       |
| `gate-time-limits-reporter.spawn.test.mjs`                      | `gate-time-limits-reporter.mjs`, which it loads by URL |

**Caches.** A branch plan starts cold, as a full one does, when it holds a file the cache keys can miss: `package.json`, the lockfile, `eslint.config.ts`, the Prettier files, `vite.config.ts` or a `tsconfig`. Any other branch plan keeps its caches.

The gate says what it left out. When a branch plan holds a `global` or `unknown` path, its last line names the paths and the command to run before the push. For a dependency bump or a config change, running `--full` early is the better choice, and the line says that too. A second line at the start of the gate says: if this is the branch's last commit, stop and run `--full` instead.

**As built (2026-12-31), the gate asks the record of full gates first.** When one recorded full gate already covers the branch's `global` and `unknown` paths, it gives no hint, and its last line says the push needs no other full gate unless one of those files changes. It asks the same comparison as the push check (`fullGateCovers`, `full-gate-push.mjs`): the hint of the working tree, the last line of the sealed tree. An error there counts as not covered. So `review-gate.mjs` loads the guard, and `pushed-paths` joins `GATE_LIB_PREFIXES` with `full-gate`.

### 2.3 The push guard

It ships before branch plans do, so loosening the commit check never opens a way for a `global` change to reach `main` without a full gate.

- **A record of full gates.** When a full plan seals, `seal` also appends a line to `gate-full-seals.jsonl` in the git common dir, so a push from the main folder can see a gate that ran in a worktree. The line holds the tree id, the time, the worktree and the `global` and `unknown` paths that differed from `origin/main`. The file keeps the last 100 lines. A gate that couldn't list its changed paths writes none.
- **A file edited while the gate ran is not recorded as tested.** `seal` takes the tree at the end, so today an edit made ten minutes in is sealed with content some checks never saw. The commit hook keeps that known gap. The record doesn't: `run` also takes the tree at the start, and each `global` or `unknown` path on the line must have the same content at the end, or what Prettier makes of the starting content (the chain runs `prettier --write`). Otherwise the gate still passes, writes no record, and says which file changed.
- **A new entry in `PUSH_GUARDS`,** for every push to `main`, whoever makes it, like the two window guards.
- **The rule.** Compare `main` as the remote has it with the pushed commit, and take every `global` or `unknown` path that differs. **One** recorded full-gate tree must hold all of them exactly as pushed. A path the push deletes must be missing from that tree too.
  - One tree, not one per file: `package.json` from one gate and the lockfile from another is a pair no gate ever ran.
  - Every path on that record's own line must be the same in the pushed commit too. Otherwise a gate that passed with an uncommitted edit would cover a push without it.
  - It compares the two trees and doesn't use `pushedPaths`, which also lists paths a merge of `main` brought in and edits undone within the push.
- **What it still lets through** (Owner decision 7): a branch passes its full gate with a new `vite.config.ts`, another session pushes a new `package.json`, and the branch rebases and pushes. No gate on this machine ran the two together. That is so today as well, because a rebased commit isn't gated again, and CI's full run after the push is what tests the pair.
- **Otherwise it refuses,** lists the paths that don't match the closest record and says to run `npm run review -- --full`.
- **It ignores every other file in the push.**
  - A rebase over other sessions' work asks for a second full gate only when it changed one of the branch's own `global` files.
  - Later commits in other areas don't ask for one either, because the commit hook already checked them.
  - A push that carries two branches' `global` changes needs one full gate over the two together.
- **A clean revert goes out at once,** as CLAUDE.md requires. A path is exempt when both of these hold for every commit in the push that changes it, so a bad conflict resolution that brings back an old file doesn't pass as a revert:
  - the commit carries git's own `This reverts commit <sha>` line, for a commit already on `origin/main` that is not itself a revert;
  - the path's content is what git gets by undoing that commit at that point with no conflict in the path (`git merge-tree`). Comparing with the file's old content instead would refuse most reverts, since later commits often touch the same file.
  - As built, no path is exempt unless the push is also a straight line on top of the remote's `main`: that `main` is an ancestor of the pushed commit, and no pushed commit is a merge. Off that line a change can be in no commit of its own, such as a merge that keeps one side, so checking each commit would miss it.
- **A revert with a conflict in one of these files needs a full gate,** as its commit does today, because the content was fixed by hand. Of the 160 commits on `main` since 12-04 that touch such a file, 102 could be undone ten commits later with no conflict in one. That counts each commit alone. Undoing a run of commits newest first conflicts less.
- **Errors:** a git failure or an unreadable record refuses the push. A recorded tree that git has pruned (after about two weeks) counts as no record.
- **There is no override.** The commit hook has none for these files today either, and the way out is one full gate.
- **On the day it ships,** a branch whose full gate ran earlier has no record, so it pays for one more.

### 2.4 The commit hook

- The marker's plan and the plan record gain `branch: true` for a branch plan. `readMarker` and `readPlanRecord` rebuild a plan from named fields, so both must carry it.
- `decidePlanCoverage` accepts a staged `global` or `unknown` path from a branch plan when the commit is on a branch, and still asks for a full plan on `main`.
- A marker without the field reads as it does today.
- **A branch plan's seal is refused when a new `global` or `unknown` path appeared during the run.** `assertPlanStillHolds` looks only at the plan's areas, and a plan made by a lone `unknown` path has none.

## Phases

| Phase | What                                                                                                                | Main files                                                                                                                          |
| ----- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Rows, `spawn-reach.mjs`, the guard on spawn tests, the tree-kill check in its own file. Nothing selects by them yet | `gate-plan.mjs`, `spawn-reach.mjs` (new), `spawn-closure-guard.test.mjs`, `gate-runner.test.mjs`, their tests                       |
| 2     | The proof run (1.5), then the switch (1.1, 1.4)                                                                     | `gate-plan.mjs`, `gate-select.mjs`, their tests, `scripts/README.md`, a note in the 2026-12-04 spec                                 |
| 3     | The full-gate record and the push guard                                                                             | both `review-gate.mjs` files, `pre-push.mjs`, a new guard module, their tests, the `.githooks/pre-push` header, `scripts/README.md` |
| 4a    | Rows for every test that reads a `global` file                                                                      | `gate-plan.mjs` and its test                                                                                                        |
| 4b    | Branch plans and the commit hook                                                                                    | `gate-plan.mjs`, `scripts/review-gate.mjs`, `review-gate.mjs`, `review-summary.mjs`, their tests                                    |
| 4c    | The instructions, in the same push as 4b                                                                            | CLAUDE.md, `implementer.md`, `scripts/README.md`, and the `commit` skill just after                                                 |
| 5     | Measure after a week (no code)                                                                                      | –                                                                                                                                   |

Every phase changes the gate's own files, so each one needs a full gate itself.

**What 4c tells sessions:** on a branch, run plain `npm run review` for each commit but the last, and `npm run review -- --full` for the last one before the push. A branch with one commit runs only the full one. The `commit` skill's file is not in git (`.gitignore`), and an edit to it reaches every session at once, so it is edited by hand once 4b is on `main`.

**Tests that must exist:**

- Phase 1:
  - a spawn test is selected through a script it names, through that script's import, and through a fixture helper;
  - the guard fails a spawn test that only imports or mocks a helper, one whose only script name sits inside a longer string, and one that reaches `.githooks` only through a fixture module and has no row.
- Phase 2:
  - a change to one leaf script selects a few tests and not the folder;
  - a deleted script runs them all, and so does a change to `vitest.scripts.config.ts`;
  - a selection past half runs only what was selected in the scripts stage, and still runs everything in the app stage;
  - an `app` plus `scripts` plan uses `gate-select` for both stages, and a selection of nothing passes.
- Phase 3:
  - a push with a `global` path and no record is refused, and one with a matching record passes, from another worktree too;
  - two paths that match two different records are refused;
  - a rebased branch passes, and so does a merge of `main` that leaves no `global` file different;
  - a push without an uncommitted `global` edit that the recorded gate had is refused;
  - a `global` file edited during a full gate leaves no record, and one that only Prettier changed leaves one;
  - a clean revert passes, also when a later commit touched the same file and when one push holds several;
  - a revert with a hand-fixed conflict, a revert of a revert, and an old version brought back by an ordinary commit are all refused;
  - a deleted `global` path passes only when the record lacks it too;
  - a git failure refuses.
- Phase 4:
  - the same paths give a branch plan on a branch, and a full one on `main` and on a detached `HEAD`;
  - a lone `unknown` path runs the chain and is not sealed unchecked;
  - the plan line for a lone `.gitattributes` and for a lone `unknown` path reads back as a branch plan, and a failing `scripts/` test in either log shows as failed;
  - a `global` path that appears during a branch gate refuses the seal;
  - the hook accepts a branch seal on a branch and refuses it on `main`;
  - a branch plan with `package.json` starts cold, and one with only `.gitattributes` keeps its caches.

## Data dependencies

No tables, migrations, services or environment variables. One new file in the git common dir (`gate-full-seals.jsonl`).

## Thresholds

| What                                   | Value                                        | Basis                                                                                                                                 |
| -------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| A `scripts`-only gate's run time       | 4 min or less, median                        | the 2026-12-04 spec's target, which it missed                                                                                         |
| A branch gate's run time               | 10 min or less, median, cold starts included | the replay used 8                                                                                                                     |
| Full-gate records kept                 | 100 lines                                    | about 12 full gates a day in the logs, so a week                                                                                      |
| Go back to running the folder (Part 1) | 2 misses in 14 days                          | a miss is a `scripts/` test that fails in CI on `main`, that the local gate didn't select, and whose failure the pushed change caused |

**The Phase 5 check** reads `gate-runs.jsonl` for the seven days after Phase 4 and reports the waiting and run time per day beside the table in "Why".

## What this doesn't cover

- **A miss that ships.** A `scripts/` test the selection leaves out is caught by CI after the push, not before it. Vercel holds an app deploy until CI passes. The hooks that sessions run from `main` don't wait, and Railway probably doesn't either (Facts).
- **Full gates that do need to run.** They still take about 24 min each and still queue.
- **Speeding up the `scripts/` tests themselves.** They are about two-thirds of a full gate, and worth their own look later.

## Related work in flight

The app-lane build (`2026-12-28-app-plans-small-lane-design.md`, worktree `app-lane`) still has tasks in `gate-select.mjs`, `gate-plan.mjs` and `review-gate.mjs`. It also uses the `scripts/_lib/` folder filter to keep an `app` plus `scripts` plan out of the small lane. Part 1 removes that filter, so its `laneKind` must check for the `scripts` area by name. It also keeps `global` changes out of the lane by asking that the plan is not full. A branch plan is not full, so `laneKind` must send one to the main lock by its `branch` field. `scripts` plans stay on the main lock.

## Open questions

None. The owner answered all three (Owner decisions, 5 to 7).

## Review status

**Review 1** (2026-12-30): verdict revise, 14 findings and 4 minor ones. Two went to the owner, who answered both (Owner decisions, 5 and 6). The rest are settled in this text.

**Review 2** (2026-12-30): verdict revise, 1 blocker (the revert rule in 2.3), 8 more findings and 4 minor ones. One went to the owner, who answered it (Owner decision 7). The rest are settled in this text. Two reviews is the limit, so nobody but the author has checked those last fixes. The largest are the record and revert rules in 2.3 and the guard's wording in 1.2. The review of each part's build plan covers them again.
