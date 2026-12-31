# App Plans in the Small Lane Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An `app` gate whose tests are few runs beside a full gate in the small lane, instead of waiting in main's line. The full gate is the one holding the main lock.

**Architecture:**
- Tasks 1–5 add inert parts:
  - a gate-runs ledger and a warm-cache stamp;
  - a cap result from `runGate`;
  - time-limit failures on the ledger (Task 2b, added by the owner on 2026-12-29);
  - every other failure as a short note on the ledger (Task 2c, added by the owner on 2026-12-29);
  - a try-once lock that tells a full holder apart;
  - a way for gate-select to ask to leave the lane;
  - review-summary reading a moved gate.
- Task 6 switches the change on in `runPlan`: main first, then the lane only behind a full gate, then a single move to main when the lane doesn't fit.
- Task 7 is docs.
- Task 8 is the first week's measurement, which builds no code.

**Tech Stack:** Node ESM (`.mjs`) gate scripts, Vitest 4 (scripts config), Windows named pipes (`node:net`), Git.

**Status:** APPROVED by the owner on 2026-12-29, in the evening ("Approve, start Task 1"), after one adversarial review (verdict revise; all author findings settled; owner kept decision 5).

**Amended 2026-12-30, after gate-reach Part 1** (`docs/superpowers/specs/2026-12-30-gate-reach-and-branch-gates-design.md`, on main at 739de0501). Part 1 changed the selection and planning that Tasks 4–6 build on. The amendment changes no owner decision and no outcome the spec approved:
- Task 4's leave check becomes a pure function. It also sees a spawn test that only the new spawned-script walk selects, and it throws on an unknown stage.
- Task 5 also pins a lane run that gate-select asked to leave.
- Task 6's `laneKind` keeps an `app` plus `scripts` plan out by naming the area, since the folder filter it relied on is gone.

Task 3 is unchanged: Part 1 touched none of its files.

**Spec:** `docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md`. It was APPROVED on 2026-12-29 with its three defaults. Read it with this plan: its Facts section cites the code this plan changes.

## Global Constraints

- **Lane width and priority:**
  - Lane worker cap 1, unchanged (`VITEST_MAX_WORKERS: '1'`).
  - Lane priority normal, unchanged (spec Design 10).
- **Constants:**
  - `APP_LANE_HOLD_CAP_MS` = 8 min.
  - `APP_LANE_MAX_FILES` = 60 for the `vitest` stage and 30 for `scripts-vitest`.
- **No new env var (R7).** The lane kind travels in the plan record (spec Design 4).
- **Unchanged:**
  - one full gate at a time;
  - sync-deps holding both pipes, main first, then the lane;
  - the worktree lock;
  - small plans, with their 5 min cap and hint;
  - gate-select's behavior with no `lane` on record.
- **The lane is never held while waiting for main.** A moving gate gives the lane back first.
- **Owner decisions 1–5** (spec, "Owner decisions"):
  1. The build-file-set test may run in the lane for `app` gates.
  2. The first week is the test.
  3. Main first, lane if busy.
  4. A moved gate keeps its arrival time.
  5. The lane only behind a full gate, or behind a holder whose line has no `full`.
     - **Kept as is on 2026-12-29** ("Keep it, measure it"). The plan review found an app gate can still wait 18–25 min in main's line, behind a `scripts` gate or behind a short gate with a full gate waiting next.
     - The ledger's `mainHolder` (Task 6) and Task 8 measure those waits. If they show up, widening the rule is a follow-up.
- **Shipping (spec Phases 1–6):**
  - Each of Tasks 1–6 (2b and 2c included) is pushed to `main` once its review is clean, before the next task starts.
  - None of their files is a Railway or `nightly` watch path. Vercel skips a `scripts/`-only push, which covers every task but 2b.
  - **Task 2b's push deploys the app:** it changes `vite.config.ts` and an `api/__tests__/` file, which `vercel.json`'s `ignoreCommand` doesn't skip, and it wakes CI's app jobs. Production redeploys once CI's Deploy Gate passes. Neither change alters what the build produces, so the deploy should change nothing for users; watch it reach READY.
  - Task 1's push starts the ledger's baseline. The spec sets no minimum length, so the baseline is whatever accrues before Task 6's push.
- **The gate:**
  - Each of Tasks 1–6 touches a `global` file, so `npm run review` runs a full gate.
  - Start it from PowerShell after `Set-Location 'F:\dev\strike-calculator\.worktrees\<name>'`, with an uppercase `F:`. Started at a lowercase `f:` (the Bash tool), coverage reads 0% and the gate fails.
- **Data:**
  - Test data is made up.
  - No test touches a real database or outside host.
  - A test that holds a pipe uses a scratch pipe name, never the real gate's.

## Review Focus

- **A ledger write that fails** (the common dir not writable, the file locked during a rotation) must not change the gate's exit code or stop the chain. The gate prints one warning line and goes on. Task 1 pins it.
- **Two gates appending or rotating at the same moment** must leave whole lines: one `appendFileSync` call per line, and a rotation is a single `renameSync`. A reader of the ledger skips a line that doesn't parse. Task 1 pins the skip.
  - A rename that fails with ENOENT means another gate rotated first: it is ignored and the append goes ahead.
  - **Accepted, not pinned:** two gates rotating in the same instant can overwrite `gate-runs.1.jsonl`. A line is about 300 bytes, so a rotation comes about once per 3,000 gates.
- **A main-lock holder that exits between the refused listen and the connect** must not throw out of `runPlan`.
  - A hang-up before its line, or ENOENT on the last connect try, means the holder is leaving. `tryGateLock` resolves `{ holder: 'gone' }`, and the gate queues in main's line, which it will likely reach at once.
  - **A refusal (ECONNREFUSED):** retried, listen first, up to `REFUSALS_BEFORE_ANNOUNCING` tries in all. A listen that succeeds gives `{ lock }`. Refusals on every try give `{ holder: 'unknown' }` (Task 3's interface, as built in f488d525f).
- **A holder that doesn't say what it is** (no line within `HANDSHAKE_MS`, or a line that doesn't parse) resolves `{ holder: 'unknown' }`, and the gate takes the lane (owner decision 5). Task 3 pins both shapes.
- **A second process listing that fails after a cap** (a `listProcesses` timeout or tool error) gives `'unconfirmed'`, never an empty survivor list. Task 2 pins it.
- **A leave request that can't be parsed** (a partial write) after an app lane chain still moves the gate, with the reason "gate-select asked to leave (its request was unreadable)". Task 6 pins it.
- **A gate that throws partway** (`review-gate run failed`) still writes its ledger line, with code 1. Task 1 pins it.
- **A Vitest that a test starts inside a gate's chain** must not append to the running gate's time-limit file. Such a child uses its own config, which doesn't read `REVIEW_GATE_VITEST_REPORTERS`, and child gates drop the variable (`DROPPED_ENV`). Task 2b pins both.
- **A test failure whose text only quotes a timeout,** such as an assertion on a child's output, is not a time-limit failure. An `AssertionError` never counts. Task 2b pins it.
- **A failure that is a time limit** goes in `timeLimits` only, never also in `failures`, so no count doubles. Task 2c pins it.
- **A run where most tests fail** writes at most 200 notes per Vitest process and keeps 20 per hold, so neither the run's writes nor the ledger line grow without bound. Task 2c pins the 200.
- **A thrower whose wording changes** would stop its failures being counted, with no test failing. Task 2c's contract test ties each pattern to its thrower's source, the installed Vitest's included, and builds each sample from that source.
- **A spawn test that the selection finds but no RULES row names** lets the gate into the lane, since `laneKind` sees only the RULES tests. The gate must then leave at selection time, after its tools (and, in the scripts stage, its app Vitest) ran, rather than run that spawn test on one worker beside a full gate. Two routes:
  - **Common, already in the spec's estimate:** the import graph. Many app files reach a spawn test that imports them; for example, `index-candle-history-cli.test.ts` imports 28 app files, `api/_lib/db.ts` among them.
  - **New in Part 1, and rare:** the spawned-script walk (`spawnTestsReaching`). On main at 739de0501 the walk adds only one app file beyond what its spawn tests import themselves: `api/_lib/bulk-upsert.ts` → `greek-nope-backfill.cli.test.mjs`. A RULES row names that pair, so `laneKind` keeps such a gate out.
  - Task 4 pins the leave by both routes. Task 8 counts spawn-test leaves by the test named, and can't tell the two routes apart.
- **A lane run that gate-select asked to leave** prints `gate-select: leaving the small lane: <reason>`, which review-summary's `GATE_SELECT_FAILURE` reads as a failure that ends the run. The move line after it must reset the scan, so the summary reports the main run and passes. Task 5 pins it.
- **A wait that fails a stall through an assertion,** such as `gate-lock.test.mjs`'s `handover`, is never a `TimeLimit`. Task 2b's fix round 2 rewords it to the `gave up after <N> s waiting for …` shape, Task 2c's contract pins that, and Task 2c ranks stall-like assertion notes ahead of the rest of the 20 kept.

---

### Task 1: The gate-runs ledger and the warm stamp

**Files:**
- Modify: `scripts/_lib/review-gate.mjs` (new exports below)
- Modify: `scripts/review-gate.mjs` (`runPlan` writes the line and the stamp)
- Test: `scripts/_lib/review-gate.test.mjs`, `scripts/_lib/review-gate.plan.cli.test.mjs`

**Interfaces:**
- Produces, in `scripts/_lib/review-gate.mjs`:
  - `GATE_RUNS_FILE = 'gate-runs.jsonl'`.
  - `GATE_RUNS_MAX_BYTES = 1_000_000`.
  - `appendGateRun(commonDir: string, entry: GateRun): void`:
    - When the file is at least `GATE_RUNS_MAX_BYTES`, it first renames `gate-runs.jsonl` to `gate-runs.1.jsonl`, replacing the old one.
    - Then it appends `JSON.stringify(entry) + '\n'` with one `appendFileSync`.
    - It throws on failure; the caller warns.
  - `readGateRuns(commonDir: string): GateRun[]`: both files, oldest first. It skips any line that doesn't parse.
  - `WARM_STAMP = 'gate-warm.json'`, in `CACHE_DIR`.
  - `writeWarmStamp({ worktree, cwd }): void`: writes `{ cwd, writtenAt: Date.now() }`.
  - `cachesWarm({ worktree, cwd }): boolean`. True only when all hold:
    - the stamp parses;
    - `stamp.cwd === cwd`;
    - `stamp.writtenAt > statSync(<worktree>/node_modules/.package-lock.json).mtimeMs`, which follows a link.

    It returns false when the stamp or the lock file is missing.
- `GateRun` (version 1). Task 2 adds `cap`, which Task 2b moves onto each `Hold` with `timeLimits` and `timeLimitCount`. Task 6 adds the `'app'` kind, `moved` and `mainHolder`:
  `{ v: 1, worktree, queuedAt, holds: Hold[], end, full: boolean, areas: string[], code: number }`.
  - `Hold` is `{ pipe: 'main'|'lane', kind: 'main'|'small', lockedAt, releasedAt }`, one entry per lock the gate held, in order. A gate that moves holds two, so both holds and their overlap with other gates can be measured. A gate that gave up waiting for its first lock holds none. One that moved and then gave up on the gate lock holds the lane's only, so `holds: []` is not the only sign of a give-up: read `code` too.
  - The times are ISO strings.
  - `queuedAt` is the gate's first queue time.
  - `full` and `areas` come from the plan of the last chain it ran, or the early plan when it ran none. The spec's "plan label" is recorded as these two fields, which the label derives from.
- `runPlan`:
  - It passes `cwd: process.cwd()` explicitly, so there's no default for tests to lean on.
  - It writes the stamp after a chain exits 0 whose plan is full or has the `app` area. Only those type-check the `src` and `api` projects; a `scripts` plan checks the `scripts` project alone.
  - It writes the ledger line in a `finally`, once per gate that queued for a lock. A sealed nothing-to-check gate writes none.

- [ ] **Step 1: Write the failing unit tests** in `review-gate.test.mjs`:
  - `appendGateRun` then `readGateRuns` round-trips two entries in order.
  - A file at `GATE_RUNS_MAX_BYTES` rotates: afterwards `gate-runs.1.jsonl` holds the old lines, the new file holds one line, and `readGateRuns` returns all of them, old first.
  - A torn line (`'{"v":1,'`) is skipped.
  - `cachesWarm`:
    - warm;
    - no stamp;
    - another `cwd` spelling (`'f:\\x'` against `'F:\\x'`);
    - a stamp older than `.package-lock.json`;
    - no `.package-lock.json`.

    All but the first are false.
- [ ] **Step 2: Run** `npx vitest run --config vitest.scripts.config.ts scripts/_lib/review-gate.test.mjs`. Expected: FAIL, because the exports are missing.
- [ ] **Step 3: Implement** the exports in `scripts/_lib/review-gate.mjs`. Resolve the ledger path from `commonDir`, which `runPlan` already reads with `--git-common-dir`.
- [ ] **Step 4: Write the failing CLI tests** in `review-gate.plan.cli.test.mjs`, using the file's scratch repos and fake `review:steps`:
  - a passing gate writes one ledger line with one hold (`pipe`, `kind`), `code: 0`, and `queuedAt` ≤ `lockedAt` ≤ `releasedAt` ≤ `end`;
  - a small gate that moves to main records two holds, lane then main;
  - a gate that gives up at the wait cap records no hold;
  - a failing chain records its code;
  - a gate whose ledger write fails still exits with the chain's code and prints `review-gate: could not write the gate-runs ledger: <message>`. Make the common dir's `gate-runs.jsonl` a folder to cause it;
  - a passing app chain writes the stamp; a failing one, or a passing `scripts` chain, doesn't.
- [ ] **Step 5: Implement** the `runPlan` changes. Run the two test files; expected PASS.
- [ ] **Step 6: Gate** with `npm run review` (full). Expected: exit 0.
- [ ] **Step 7: Commit** `feat(gate): Log every gate run and stamp warm caches`, then push.

### Task 2: `runGate` reports a cap, and whether the kill was confirmed

**Files:**
- Modify: `scripts/_lib/gate-runner.mjs`, `scripts/review-gate.mjs`, `scripts/sync-deps.mjs`
- Test: `scripts/_lib/gate-runner.test.mjs`, `scripts/_lib/sync-deps.test.mjs`, `scripts/_lib/review-gate.plan.cli.test.mjs`

**Interfaces:**
- `runGate(...)` now resolves `{ code: number, cap: 'none' | 'confirmed' | 'unconfirmed' }`. Its arguments are unchanged.
- New pure export `survivorsOf(first, second, { checkCreation }): number[]`.
  - `first` is the root shell (its pid and `created`) plus the descendants from the kill-time listing. `chainProcesses` leaves the root out of `descendants`, so the caller adds it.
    - **Why the root counts:** at an app lane cap the chain is running normally, not hung. The shell can start a new step, such as `node scripts/gate-select.mjs vitest`, between the listing and the kill, and that process's parent is the root.
  - `second` is a listing taken after the chain's exit.
  - It returns the pids in `second` that are a `first` process still alive (same pid and, with `checkCreation`, the same `created`), or descend from one.
  - Descent follows `ppid`, with each child created after its parent, as `chainProcesses` checks.
- `cap` is `'confirmed'` only when all four hold:
  - the child's exit was seen after the kill, before the `KILL_WAIT_MS` give-up;
  - the kill-time walk's `noStartTime` is 0 and it wasn't `SHELL_ONLY`;
  - the second `listProcesses` resolved and holds the gate's own `process.pid`. A timeout (`LIST_TIMEOUT_MS`), a tool error, or a listing without that pid (an empty one included) makes the cap `'unconfirmed'`: a real listing always holds the process taking it, so an unreadable or silently failed listing is never read as an empty one (ruling R2, 2026-12-29);
  - `survivorsOf(...)` over it is empty.

  Every other capped end is `'unconfirmed'`, the give-up timer included.
- `runPlan` and `sync` read `.code`; their behavior is unchanged. `GateRun` gains `cap`.

- [ ] **Step 1: Write the failing tests** in `gate-runner.test.mjs`, with the file's `fakeChain`, `fakeTools`, `winLine`, `hitWindowsCap` and fake timers.
  - **Setup:** `fakeTools` returns the same `list` on every call today. Let it take a queue of listings, or a rejection, one per call.
  - A normal end gives `{ code: 0, cap: 'none' }`.
  - A Windows cap with the exit seen and a second listing holding only the gate's own process gives `{ code: 1, cap: 'confirmed' }`.
  - Each of these gives `'unconfirmed'`:
    - the give-up timer firing;
    - `SHELL_ONLY`;
    - a process with no start time;
    - a survivor in the second listing;
    - a worker absent from the first listing whose parent was listed;
    - a process absent from the first listing whose parent is the root shell;
    - a second listing that rejects;
    - a second listing without the gate's own pid, an empty one included.
  - A `survivorsOf` table covers:
    - an empty second listing;
    - a pid reused with another `created` (not a survivor);
    - an orphan created after its listed parent (a survivor);
    - a child of the root created after the first listing (a survivor);
    - the root itself still alive (a survivor);
    - a child dated before its parent (not a survivor);
    - Linux with `checkCreation: false` (pid alone).
- [ ] **Step 2: Run** `npx vitest run --config vitest.scripts.config.ts scripts/_lib/gate-runner.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** it. Take the second listing in the child's exit path when `capped` is set, and resolve once.
- [ ] **Step 4: Update `sync`** to read `.code`. The test `logged('failed: the install step exited with code 1')` must still pass unchanged. In `runPlan`, read `.code` and record `cap` in the ledger line.
- [ ] **Step 5: Run** the three test files. Expected: PASS.
- [ ] **Step 6: Gate** (full). Expected: exit 0.
- [ ] **Step 7: Commit** `feat(gate): Say whether a capped chain was confirmed dead`, then push.

### Task 2b: The ledger records time-limit failures

Added at the owner's request on 2026-12-29, about 20:10 CT: "lets do this", to a note that the Phase 8 revert rule couldn't be checked from the ledger. Spec Design 6, "Time-limit failures".

**Files:**
- Create: `scripts/_lib/gate-time-limits-reporter.mjs`, a Vitest reporter (default export, a class). It imports only `node:fs` and `node:path`, so it reaches no `node:child_process` and its unit test stays in `scripts-main`.
- Modify:
  - `vite.config.ts` and `vitest.scripts.config.ts`: `test.reporters` read from `REVIEW_GATE_VITEST_REPORTERS` (Interfaces). The repo has no `vitest.config.ts` and must not get one: `vitest.scripts.config.ts`'s comment says it would shadow `vite.config.ts`;
  - `scripts/_lib/review-gate.mjs`: the file helpers and `chainReporters`;
  - `scripts/review-gate.mjs` (`runPlan`, and the `Hold` that `queueAndRecordHold` builds);
  - `scripts/_lib/gate-plan.mjs`: `'gate-time-limits'` joins `GATE_LIB_PREFIXES`, so the reporter is `global` like the rest of the gate (it is `scripts` today, by `classifyPath`). Otherwise an edit to the reporter alone runs a scripts plan, which never loads `vite.config.ts`, and a reporter that throws on the app run would pass its own gate and break every app and full gate after it;
  - `scripts/_lib/review-gate.fixtures.mjs`: `REVIEW_GATE_VITEST_REPORTERS` joins `DROPPED_ENV`;
  - `api/__tests__/no-database-guard.test.ts`: `runProbe` throws on its `spawnSync` timeout, with `spawnChild`'s message shape (`child process timed out after 120 s: <command> …`). Today a stall returns `status: null`, which fails as an `AssertionError` ("expected null to be 0") that no pattern can count. That file is a `spawn` test in every full gate's app stage.
- Test:
  - `scripts/_lib/gate-time-limits-reporter.test.mjs`: the reporter and the two configs' read. It imports nothing that reaches `node:child_process`, so it stays in `scripts-main`;
  - `scripts/_lib/gate-time-limits-reporter.spawn.test.mjs`: one real Vitest run. It goes in `SCRIPTS_SPAWN_TEST_FILES` in `vitest.scripts.config.ts`;
  - `scripts/_lib/review-gate.test.mjs`, for `chainReporters` and the helpers (it is in `SCRIPTS_SPAWN_TEST_FILES` already, since `review-gate.mjs` reaches `git-run.mjs`), and `scripts/_lib/review-gate.plan.cli.test.mjs`, plus `gate-plan.test.mjs` if a test there pins `GATE_LIB_PREFIXES`.

That is about twelve files, over the soft five. They are one feature that can't ship in halves: a reporter with no reader records nothing, and a reader with no reporter reads an empty file.

**What is checked already** (installed Vitest 4.1.12, and this repo):
- **Vitest's own limits:** `@vitest/runner` throws `` `${isHook ? "Hook" : "Test"} timed out in ${timeout}ms.` ``. `birpc` throws `[birpc] timeout on calling "<method>"` when a worker call times out, which is how heavy load usually shows.
- **This repo's own limits.** Its spawn tests set a child's limit below the test timeout on purpose, so a stall on a loaded box fails with a named limit rather than Vitest's (the header of `spawn-timeout.fixtures.mjs`). The four messages:
  - `spawnChild` (`spawn-timeout.fixtures.mjs`): `child process timed out after <N> s: <command> …`;
  - `gitTimeoutError` (`git-run.mjs`): `git <args>: timed out after <N> s`;
  - `scratch-git.fixtures.mjs`: `git <args> timed out after <N> ms in <cwd>`;
  - `soon` (`review-gate.fixtures.mjs`): `gave up after <N> s waiting for <what>`;
  - `until` (`sync-deps.test.mjs`): `timed out after <N> s waiting for <what>`.

  `vercel-build-file-set.test.mjs` (a plain 120 s `testTimeout`, no child limit) fails with Vitest's own message. `no-database-guard.test.ts` fails with no limit message at all until this task gives `runProbe` one (Files).
- **Near misses the patterns must not match:** `deploy-gate.mjs`'s `GET … timed out after 30 s` and the timeout text in `tooling-syntax.mjs` are product messages, not test limits. Anchoring each pattern at the start of the message's first line keeps them out.
- **Vitest's reporter pick:** with no `reporters` set, Vitest adds `isAgent ? 'agent' : 'default'`, plus `github-actions` when `GITHUB_ACTIONS` is `'true'` (the `if (!resolved.reporters.length)` branch in `node_modules/vitest/dist/chunks/coverage.*.js`). `isAgent` is std-env's, true in a Claude Code shell through `CLAUDECODE`. `'agent'` is the minimal reporter, which prints no passing file. Any list a config sets replaces that pick, so a list must name it again.
- **gate-select** passes no `reporters` to `createVitest` (`open` in `runGateSelect`), so an `app` plan's app stage takes the config's list.
- **CI** runs Vitest directly, never through the gate (`.github/workflows/ci.yml`), so it never sets the variable and keeps Vitest's own pick.
- The reporter hooks `onTestCaseResult(testCase)`, `onTestModuleEnd(testModule)` and `onTestRunEnd(testModules, unhandledErrors, reason)` exist in `node_modules/vitest/dist/chunks/reporters.d.*.d.ts`. Check the names of the suite and module error accessors there too, before using them.

**Interfaces:**
- `TimeLimit`: `{ kind: 'test' | 'hook' | 'rpc' | 'fixture', project: string | null, file: string | null, test: string | null, ms: number | null, message: string, at: string }`.
  - `kind`: `'test'` and `'hook'` for Vitest's own message, `'rpc'` for birpc's, `'fixture'` for any of the repo's five.
  - `file` is repo-relative with forward slashes. `test` is the test's full name; null for a suite or module hook, and for an RPC timeout.
  - `project` is the test module's project name. For an unhandled error, it is the project of the module whose path matches the error's `VITEST_TEST_PATH` (Vitest sets that on a worker's errors), and `file` is that path. Null when nothing matches.
  - `ms` is the limit from the message, with seconds times 1000; null for an RPC timeout.
  - `message` is the error message's first line, at most 200 characters.
  - `at` is the ISO time the reporter saw it. With it, Task 8 checks a failure against the overlap itself, not just against a hold that overlapped somewhere. An unhandled error reaches a reporter only at `onTestRunEnd`, so for those entries `at` is the run's end; Task 8 counts them by their own rule.
  - An error named `AssertionError` is never a `TimeLimit`, even when it quotes a timeout, such as a test asserting on a child's output.
- **The patterns,** each tried on the first line of `String(error.message ?? '')`, anchored at its start. (As built in Task 2c's fix round 1, ac98527ab: every such `String()` goes through `textOf`, which gives null where `String()` throws, so a message with no text is `''`.)

  | kind | pattern | `ms` from |
  |---|---|---|
  | `test` / `hook` | `/^(Test\|Hook) timed out in (\d+)ms\b/` | group 2 |
  | `rpc` | `/^\[birpc\] timeout on calling "/` | none |
  | `fixture` | `/^child process timed out after (\d+(?:\.\d+)?) s: /` | s |
  | `fixture` | `/^git .*: timed out after (\d+(?:\.\d+)?) s$/` | s |
  | `fixture` | `/^git .* timed out after (\d+) ms in /` | ms |
  | `fixture` | `/^gave up after (\d+(?:\.\d+)?) s waiting for /` | s |
  | `fixture` | `/^timed out after (\d+(?:\.\d+)?) s waiting for /` | s |

  The `\|` in the first row is the table's escape: the pattern itself is `(Test|Hook)`.

  **Added in fix round 1** (code review, ruling R8: spec Design 6's "What counts" binds over this table):
  - two `rpc` rows for Vitest's worker start-up limits (`cli-api.*.js`): `/^\[vitest-pool\]: Timeout starting \S+ runner\./`, and `/^\[vitest-pool\]: Failed to start \S+ worker for test files /` only when its `cause`'s first line matches `/^\[vitest-pool-runner\]: Timeout waiting for worker to respond/`. `[vitest-pool]: Timeout terminating …` reaches only Vitest's logger, never a reporter, so it gets no row;
  - `gate-lock.test.mjs`'s two waits, `no holder line within <N> s` and `clean-up gave up after <N> s with …`, are reworded to the `gave up after <N> s waiting for …` shape, so the `soon` row matches them and no pattern is added.

- **One entry per failure:** entries with the same `kind`, `file`, `test` and `message` are one. So two tests that each hit `Test timed out in 15000ms.` stay two, and a `beforeAll` error that Vitest reports on the suite and again on each skipped test stays one.
- **The channel, `REVIEW_GATE_VITEST_REPORTERS`:** a JSON array of Vitest reporter entries.
  - Each config reads it in one expression: the parsed list when the variable is set and not empty, `[]` otherwise. Unset, Vitest makes its own pick, as today.
    - **As built (2026-12-29):** the plan first said `undefined`. Vitest 4.1.12 crashes at start-up on that (`Cannot read properties of undefined (reading 'length')`), since `resolveConfig` spreads the options over its defaults. An empty list takes the same branch as setting nothing.
  - It is the gate's channel to its own chain, like the `VITEST_MAX_WORKERS` that `laneOf` already passes, not a setting (R7). Spec Design 4's rule, the lane kind in the plan record, is unchanged.
  - **R7's env-var checklist doesn't apply, and the reviewer should read why:** `env.ts`, `docs/ENVIRONMENT.md` and `.env.example` cover the app's deploy variables. This one is never read by `api/`, never set by a person, and never present on Vercel or Railway. Its home is `scripts/README.md`, beside `VITEST_MAX_WORKERS`, which Task 7 adds.
  - The configs hold no path literal and import nothing for it. `findStrippedAssetRefs` (`vercel-build-file-set.mjs`) flags a `./` literal in `vite.config.ts`, and `spawn-test-group.test.mjs` follows one to `node:child_process`. `vite build` bundles the config's imports, and `.vercelignore` strips `scripts/`.
- In `scripts/_lib/review-gate.mjs`, beside the plan record (`gitPath`):
  - `TIME_LIMITS_FILE = 'review-gate-time-limits.jsonl'`;
  - `readTimeLimits(): TimeLimit[]`, which skips lines that don't parse;
  - `clearTimeLimits(): void`;
  - `chainReporters({ agent: boolean, githubActions: boolean, file: string })`, pure. It returns `[agent ? 'agent' : 'default', ...(githubActions ? ['github-actions'] : []), [<the reporter's absolute path>, { file }]]`. The path must be one Vitest imports from a config on Windows; the spawn test proves it.
- `runPlan` calls `chainReporters` with:
  - `agent: Boolean(process.env.CLAUDECODE)`;
  - `githubActions: process.env.GITHUB_ACTIONS === 'true'`;
  - `TIME_LIMITS_FILE`'s absolute path.

  `CLAUDECODE` stands in for std-env's `isAgent`. This repo's gates run in Claude Code shells or the owner's terminal, and a wrong pick changes only how much the log prints, never what is recorded. No dependency is added.
- **The reporter** takes the constructor option `{ file }`. Without a `file`, it does nothing.
  - It collects a `TimeLimit` for each error that matches a pattern above:
    - on a test case's result (`onTestCaseResult`);
    - on a suite's or module's errors, a `beforeAll` or `afterAll` hook (`onTestModuleEnd`);
    - in the run's unhandled errors (`onTestRunEnd`).
  - **It writes each new entry as it sees it,** one `appendFileSync` per line. A chain killed at its hold cap never reaches `onTestRunEnd`, and a capped chain that starved is exactly the case Phase 8 counts. Entries written before a kill stay, so a capped hold's `timeLimits` is a floor, never a false "none".
  - **No hook can fail the run.** Vitest awaits every reporter's hook and a throw rejects the run (`report()` in `cli-api.*.js`), so each hook body is wrapped. Any throw, a write's or the parsing's, prints `gate-time-limits: could not record time limits: <message>` to stderr, and the run goes on. The message comes from `String(error?.message ?? error)`. (As built in Task 2c, ac98527ab: a hook's wrapper prints `could not record time limits or failures: <message>`, since a hook now writes both; a time-limit write that throws still prints `could not record time limits: <message>`. The message comes from `textOf`, which never throws, and reads `an error with no text` when `String()` would.)
- **Who carries it:** only a gate's chains, since only `runPlan` sets the variable.
  - A Vitest that a test starts inside a chain uses its own config: today, this task's spawn test, `gate-select-fixtures/project`, the `deps-sync-entry` test's project and `no-database-guard.test.ts`'s one-file project. So it never appends to the running gate's file.
  - A test that starts Vitest on the repo's own configs must drop the variable from its child's env. `DROPPED_ENV` drops it from child gates.
- `runPlan`:
  - Before each chain, it calls `clearTimeLimits()` and passes `REVIEW_GATE_VITEST_REPORTERS` in the chain's env beside `lane.env`.
  - After the chain, that chain's `Hold` gets:
    - `cap`, from `runGate`;
    - `timeLimits`, from `readTimeLimits()`, with at most 50 entries;
    - `timeLimitCount`, the full count.
  - **`cap` moves from `GateRun` to `Hold`,** because a gate that moves runs two chains, each with its own cap. Lines written between Task 2's push and this task's carry `cap` on the `GateRun`, and Task 8 reads both.
  - A hold under which no chain ran has `cap`, `timeLimits` and `timeLimitCount` all `null`.
  - A read that throws records `null` for `timeLimits` and `timeLimitCount`, prints one warning, and never changes the exit code.

- [ ] **Step 1: Write the failing tests.**
  - **The reporter unit test,** with fake `TestCase`, `TestSuite` and `TestModule` objects shaped like the `.d.ts`, and a temp `file`:
    - a test timeout gives `kind: 'test'` with its `ms`, project, file, full name, `message` and `at`;
    - a module `beforeAll` timeout gives `kind: 'hook'`;
    - an unhandled `[birpc] timeout on calling "onTaskUpdate"` gives `kind: 'rpc'` and `ms: null`;
    - each of the five fixture messages gives `kind: 'fixture'` with its `ms` (`after 60 s` gives 60000, `after 500 ms` gives 500);
    - `GET https://example.test/x timed out after 30 s` gives nothing (not anchored);
    - an `AssertionError` whose message quotes `timed out after 60 s` gives nothing;
    - an ordinary failure and a passing test give nothing, and no entries writes no file;
    - an entry is in the file right after `onTestCaseResult`, before any `onTestRunEnd`;
    - two tests with the same timeout message give two entries; one `beforeAll` error seen on the suite and on its skipped tests gives one;
    - an unhandled `rpc` error carrying a made-up `VITEST_TEST_PATH` gets that module's `file` and `project`, and one with no match gets `project: null`;
    - a write that throws (a `file` in a missing folder) prints the warning, and the hook resolves;
    - an error with no `message`, a non-string `message`, a thrown string, and a test case whose `module` lacks the expected fields each resolve the hook, with at most a warning;
    - no `file` option writes nothing.
  - **`chainReporters`,** in `review-gate.test.mjs`:
    - `agent` true and false;
    - `githubActions`;
    - the reporter entry's path is absolute and names a file that exists.
  - **The configs:** with `REVIEW_GATE_VITEST_REPORTERS` set by `vi.stubEnv` to a made-up list, each config's `test.reporters` equals the parsed list. Unset or empty, it is `[]`.
  - **The spawn test**, in its own scratch dir:
    - a temp project whose config reads the variable exactly as the repo's configs do;
    - one test that sleeps 200 ms under a 50 ms timeout, and one file whose `beforeAll` sleeps past its 50 ms hook timeout;
    - run the installed Vitest on it, with the variable set to `chainReporters({ agent: true, githubActions: false, file: <a temp file> })`;
    - assert the file holds one `'test'` and one `'hook'` entry, and that Vitest's own failure lines still print.

    It checks the real error objects, and a real reporter load by absolute path.
  - **The helpers:** the read and clear round trip; a torn line is skipped.
  - **`runPlan` CLI**, with a fake chain step that appends a made-up `TimeLimit` line to the file named in the variable's reporter entry:
    - the chain's env carries the variable;
    - the ledger's hold has the entry, with `timeLimitCount: 1` and `cap: 'none'`;
    - a stale file left before the chain is cleared;
    - a passing chain with none gives `timeLimits: []`;
    - a small gate that moves gives the lane hold `cap`, `timeLimits` and `timeLimitCount` of `null`, and the main hold its own.
- [ ] **Step 2: Run** `npx vitest run --config vitest.scripts.config.ts scripts/_lib/gate-time-limits-reporter.test.mjs scripts/_lib/review-gate.test.mjs scripts/_lib/review-gate.plan.cli.test.mjs`, then the spawn test alone. Expected: FAIL.
- [ ] **Step 3: Implement** the reporter, the helpers, `chainReporters`, the two config reads, `GATE_LIB_PREFIXES`, `DROPPED_ENV`, `runProbe`'s limit message and the `runPlan` change.
- [ ] **Step 4: Run** the same tests. Expected: PASS. Both guards, `spawn-test-group.test.mjs` and `vercel-build-file-set.test.mjs`, run in the gate and must pass with no list change beyond the spawn test's entry.
- [ ] **Step 5: Gate** (full). Expected: exit 0.
  - The gate's own ledger line has `cap`, `timeLimits` and `timeLimitCount` on its hold.
  - The gate log prints what it did before the change: the minimal reporter's lines under Claude Code.
- [ ] **Step 6: Commit** `feat(gate): Record each chain's time-limit failures in the gate-runs ledger`, then push.

### Task 2c: The ledger also notes every other failure

Added at the owner's request on 2026-12-29, about 21:20 CT: "Record every failure". It answers a note that the time-limit count is a floor: a time-out in wording no pattern knows never reaches `timeLimits`. Spec Design 6, "Other failures".

**Why it needs the ledger:** the gate writes no log of its own. The chain inherits the terminal (`stdio: 'inherit'` in `runGate`, `gate-runner.mjs`), so a log exists only when whoever ran the gate saved its output, wherever they chose, often a temp folder. Only some gates have one (spec Design 6: 47 app-gate logs against 81 commits). Task 8 reads these notes for the failures the patterns miss.

**Scope:** notes come from Vitest's reporter hooks, so they cover the chain's Vitest stages only. A failure in another stage (type-check, ESLint, Prettier, tooling syntax, `vite build`, the build-output check, the coverage floor) leaves `failures: []`, and Task 8 lists it as "reason unknown".

**Files:**
- Modify:
  - `scripts/_lib/gate-time-limits-reporter.mjs`: also writes a `FailureNote` for each failure that isn't a `TimeLimit`;
  - `scripts/_lib/review-gate.mjs`: `FAILURES_FILE`, `readFailures`, `clearFailures`, and `chainReporters`' `failuresFile`;
  - `scripts/review-gate.mjs`: `runPlan` clears and reads the second file, and the `Hold` gains two fields;
  - `scripts/_lib/gate-plan.mjs`: a `RULES` row, `api/__tests__/no-database-guard.test.ts` → `scripts/_lib/gate-time-limits-reporter.test.mjs`, for the thrower contract (below);
  - ~~`scripts/_lib/gate-lock.test.mjs`: `handover` throws `` `gave up after ${(FALLBACK_MS - RETRY_MS) / 1000} s waiting for a handover, on the fake clock` `` where it now calls `expect(Date.now() - started).toBeLessThan(FALLBACK_MS - RETRY_MS)`.~~ **Moved to Task 2b's fix round 2 (2026-12-30, ruling R11),** with `spawnHolder`'s `holder child did not hold the lock within <N> s`, reworded to `gave up after <N> s waiting for the holder child to hold the lock: …`. The condition is the same; only the error changes. A stalled handover used to fail as an `AssertionError` (`expected 14750 to be less than 14750`), which is never a `TimeLimit`, though spec Design 6's "What counts" names exactly this kind of wait. Task 2c keeps their contract rows.
  - `scripts/_lib/gate-lock.test.mjs`, still: `fakeHolderOnceFree` retries a listen that fails with `EADDRINUSE` for `WAIT_DEADLINE_MS`, then rethrows that error, which no pattern takes. It throws `` `gave up after ${WAIT_DEADLINE_MS / 1000} s waiting for ${pipeName} to be free: ${error.message}` `` instead, with the original as `cause`, and gets a contract row (ruling R12; found by Task 2b's implementer in fix round 2). Its other errors are rethrown as they are.
- Test: `gate-time-limits-reporter.test.mjs` (the notes and the thrower contract), `gate-time-limits-reporter.spawn.test.mjs`, `review-gate.test.mjs`, `review-gate.plan.cli.test.mjs`, and `gate-plan.test.mjs` if a test there pins `RULES` rows.

Ten files at most, one feature: the reporter's notes and the hold's read ship together. No config changes: the configs pass the JSON list through, and only the reporter entry's options grow. So Vercel skips this push (`scripts/` only), and no file is a Railway or `nightly` watch path.

**The reporter keeps its name** (ruling R5). A rename would touch `GATE_LIB_PREFIXES`, `SCRIPTS_SPAWN_TEST_FILES` and `vitest.scripts.config.ts`, a root config that deploys the app, for a name. Its header comment says it records time limits, then notes every other failure.

**Interfaces:**
- **Consumes (Task 2b):** the reporter class with `{ file }`; its three hooks and wrapped bodies; the patterns, the `AssertionError` rule, the first-line `message` of at most 200 characters, `at`, the `VITEST_TEST_PATH` lookup and the dedup key; `TIME_LIMITS_FILE`, `readTimeLimits`, `clearTimeLimits`, `chainReporters`; the `Hold`'s `cap`, `timeLimits` and `timeLimitCount`.
- `FailureNote`: `{ where: 'test' | 'suite' | 'error', name: string | null, project: string | null, file: string | null, test: string | null, message: string, expected: string | null, actual: string | null, at: string }`.
  - `where`: `'test'` for a test case's error; `'suite'` for a suite's or module's own error (a hook, or a file that fails to load); `'error'` for an unhandled error.
  - `name` is the error's `name` when it is a string (`AssertionError`, `TypeError`, …), else null.
  - `project`, `file`, `test`, `message` and `at` are built as for a `TimeLimit`, the `VITEST_TEST_PATH` lookup for unhandled errors included.
  - `expected` and `actual`: for an error that carries them (an `AssertionError`), each is `String(value)`'s first line, at most 80 characters; null otherwise. (As built, ac98527ab: also null for a value `String()` throws on, such as `toBeInstanceOf`'s serialized object. A JS `null` value is the string `'null'`, so in the ledger null means "no value, or no text", and `'null'` means the value was null.) A custom assertion message, as in `expect(status, output).toBe(0)` (about 30 uses, 16 in `gate-select.cli.test.mjs`), comes first in the message, so the first line is the child's output, not `expected null to be 0`. And `actual: 'null'` on a status check is a killed child, itself a stall sign.
- **A suite's own error names its suite** (this changes Task 2b's rule for both kinds): `test` is the suite's full name for a suite's own error, and stays null for a module's own error and an unhandled error. So two `describe` blocks in one file whose `beforeAll` both time out stay two entries.
  - Task 2b's reason for the key, a `beforeAll` error reported again on each skipped test, doesn't arise in Vitest 4.1.12: `markTasksAsSkipped` (`@vitest/runner`) skips the suite's tests, and `TestCase.result()` returns `errors: undefined` for a skipped test (Task 2b's report, its claims list).
  - So Task 2b's branch that gives a skipped test `test: null` is dead, and it goes (ruling R10). Its test, "writes one hook failure once, seen on its skipped tests and on the suite", is rewritten: the fake suite has a `fullName`, its hook failure gives one entry with `test` that name, and its skipped tests, which carry no errors, add none. Behavior on real runs is the same.
- **Which errors become notes:** every error the reporter sees on a failed test, suite or module, or among the run's unhandled errors, that is not a `TimeLimit`. An `AssertionError` is a note. An error that is a `TimeLimit` is never also a note. No config sets `retry`, so a passed test carries no errors and gives no note.
- **One note per failure:** the key is (`where`, `file`, `test`, `message`), as in Task 2b, with the suite rule above.
- **A bound:** each reporter instance writes at most `MAX_FAILURE_NOTES = 200` notes, then no more notes; time limits are still written. A run where nearly everything fails stays a small file and a few hundred writes. A hold that reaches the bound has a `failureCount` that is a floor.
- **Writes and errors:** one `appendFileSync` per entry, as it is seen, each in its own `try`, so a note write that throws never skips a later entry in the same hook, a time limit included. A note write that throws prints `gate-time-limits: could not record failures: <message>` to stderr, and the run goes on.
- The reporter takes `{ file, failuresFile }`. Each is optional, and each kind is written only when its file is given.
- In `scripts/_lib/review-gate.mjs`:
  - `FAILURES_FILE = 'review-gate-failures.jsonl'`, beside `TIME_LIMITS_FILE`;
  - `readFailures(): FailureNote[]`, which skips lines that don't parse;
  - `clearFailures(): void`;
  - `chainReporters({ agent, githubActions, file, failuresFile })`: the reporter entry's options become `{ file, failuresFile }`.
- `runPlan`:
  - before each chain, it also calls `clearFailures()` and passes `FAILURES_FILE`'s absolute path to `chainReporters`;
  - after the chain, that chain's `Hold` also gets `failures`, 20 notes from `readFailures()`, and `failureCount`, the number read. The 20 are kept in three tiers, each in the order seen:
    1. notes not named `AssertionError`, since an unknown-wording time-out is most likely among them;
    2. `AssertionError` notes that look like a stall: `actual` is `'null'` (a killed child's status), or the message reads `to be less than` (an elapsed-time check, such as `api/__tests__/backup-tables.test.ts`'s `expect(elapsedMs).toBeLessThan(MAX_REAL_MS_AT_DEADLINE)`);
    3. the other `AssertionError` notes;
  - a hold under which no chain ran has both `null`. A failed clear or read records both `null` with one warning, as Task 2b does for its two fields, and never changes the exit code.
- **Line size:** a hold with 20 notes adds about 8 KB to its ledger line. A week of about 200 gates stays under the 1 MB rotation unless many fail; Task 8 says so if its window was cut.
- **The thrower contract:** the reporter's patterns copy wording from the repo's throwers, and today nothing ties the two, so a reworded thrower would quietly stop being counted. A table in `gate-time-limits-reporter.test.mjs` ties them. It reads files with `node:fs` only, so the test stays in `scripts-main`.
  - **How it names the files,** because two guards read the test:
    - Each path is a bare repo-relative string joined to a `ROOT` constant, as `vitest.scripts.config.ts`'s `globalSetup` comment does. No quoted `./` or `../` path, and no `new URL('./…')`: `spawn-test-group.test.mjs` follows those to `node:child_process`, which every thrower file reaches. That would make the reporter test a spawn test, move it into `SCRIPTS_SPAWN_TEST_FILES` in the root `vitest.scripts.config.ts`, and make this push deploy.
    - Reading repo files makes `readsRepoFiles` flag the test, so `gate-plan.test.mjs` needs it named. The `RULES` row in Files names it, and makes an `app` edit to `runProbe` select it. Without the row, such an edit would run a plan that skips the contract, and the drift would show only in CI. The `scripts` and `global` thrower files are covered by their own areas.
    - A bare cwd-relative `readFileSync('scripts/_lib/…')` slips past both guards, and with it the `RULES` row's purpose, so it is not used.
  - Each row has a thrower's file (or, for Vitest, a folder), one or more regexes that each capture a piece of its message template from the source, a fixed value for each `${…}` in order, and the `TimeLimit` kind and `ms` expected.
  - **The sample is built from the source,** never typed into the row: the test takes each captured template, puts the row's values in its `${…}`s, joins the pieces in the order the thrower joins them, and hands that message to the reporter. So a reworded thrower whose row regex is updated still can't leave a stale sample behind: the sample follows the source.
  - The test asserts that each regex still matches the source, and that the reporter turns the built message into a `TimeLimit` of the row's kind and `ms`. The regexes allow any expression inside `${…}`, so renaming a variable isn't a failure; changing the words is. A failing row names its file and says to change the pattern and the row together.
  - Rows, each checked against the source before it is written:
    - `spawnChild`'s two pieces (`spawn-timeout.fixtures.mjs`): `` `timed out after ${…} s` `` and `` `child process ${why}: ` ``;
    - `gitTimeoutError` (`git-run.mjs`): the `GitError` message `` `git ${…}: ${detail}` `` with the detail `` `timed out after ${…} s` ``;
    - the scratch-git runner (`scratch-git.fixtures.mjs`);
    - `soon` (`review-gate.fixtures.mjs`) and its copies in `gate-lock.test.mjs` and `gate-runner.test.mjs`, plus `gate-runner.test.mjs`'s `waitFor`, which throws the same wording;
    - `gate-lock.test.mjs`'s `readHolderLine` and `drain`, in the `gave up after <N> s waiting for …` wording that Task 2b's fix round 1 gave them (ruling R8); its `inGrace`, `` `gave up after ${…} s waiting for ${what}, ` + 'with the clock stopped short of the grace' ``; and its `handover` and `spawnHolder`, in the wording Task 2b's fix round 2 gave them (ruling R11);
    - `until` (`sync-deps.test.mjs`);
    - `runProbe` (`api/__tests__/no-database-guard.test.ts`);
    - **Vitest's own wording**, read from the installed package, so a Vitest bump that rewords a limit fails this test (a `package-lock.json` change is `global`, so its plan runs it). Chunk file names carry a hash, so each of these rows names a folder and passes when one `.js` file in it matches:
      - `node_modules/@vitest/runner/dist/`: `` `${…} timed out in ${…}ms.` ``, built as both `Test` and `Hook`;
      - `node_modules/vitest/dist/chunks/`: birpc's `` `[birpc] timeout on calling "${…}"` `` (birpc is bundled into Vitest, not installed apart), and the two `[vitest-pool]` start-up messages with the `[vitest-pool-runner]` cause, from fix round 1's rows.
  - The implementer also runs `grep -rnE "timed out|gave up|within \\$\\{|[Tt]imeout" scripts/_lib api src`, plus `grep -rnE "toBeLessThan\\(" scripts/_lib api src | grep -iE "elapsed|now\\(\\)|started|duration|_MS"` (22 lines on 2026-12-29, of 423 `toBeLessThan` uses) for waits written as an elapsed-time assertion, as `handover` was. It adds a row for any other test-side thrower, or a rewording where a wait fails a stall through an assertion. A product message, such as `gate-lock.mjs`'s `gave up after waiting <N> min for …`, `deploy-gate.mjs`'s `GET … timed out after 30 s` or `tooling-syntax.mjs`'s per-file limit, is not a test limit and gets no row. Neither does a library's own message in a test helper, such as Testing Library's `waitFor` time-out: Task 8's word list finds those among the notes. An elapsed-time assertion that checks a product deadline rather than guarding a wait, such as `backup-tables.test.ts`'s, stays as it is, and its notes rank in the second tier.

- [ ] **Step 1: Write the failing tests.**
  - **The reporter unit test**, with Task 2b's fakes and a temp `failuresFile`:
    - an `AssertionError` (`expected 1 to be 2`) gives a note with `where: 'test'`, `name: 'AssertionError'`, and its project, file, full name, `message` and `at`;
    - an unmatched `connect ETIMEDOUT 10.0.0.1:443` gives a note with `name: 'Error'`;
    - a `Test timed out in 15000ms.` gives a time-limit entry and no note;
    - an `AssertionError` quoting `timed out after 60 s` gives a note and no time-limit entry;
    - a module that fails to load gives `where: 'suite'`;
    - an unhandled `TypeError` with a made-up `VITEST_TEST_PATH` gives `where: 'error'`, with that module's file and project;
    - a passing test gives nothing, and no failures writes no file;
    - the same failure seen twice gives one note, and two tests with the same message give two;
    - 201 distinct failures give 200 notes, and a time limit after them is still written;
    - no `failuresFile` writes no notes, while `file` alone still writes time limits;
    - a note write that throws prints `gate-time-limits: could not record failures: …`, the hook resolves, and a time limit later in the same module's errors is still written;
    - an `AssertionError` with a custom message (`expect(null, 'child said: x').toBe(0)`) gives `expected: '0'` and `actual: 'null'`; a `TypeError` gives both null; an `actual` of 500 characters is cut to 80;
    - two suites in one file whose `beforeAll` both fail with `Hook timed out in 50ms.` give two time-limit entries, each `test` the suite's full name; a module's own error keeps `test: null`;
    - the thrower contract, one row per thrower.
  - **`chainReporters`:** the reporter entry's options carry both files.
  - **The spawn test:** the temp project gains one plain failing test (`expect(1).toBe(2)`). The failures file holds one `AssertionError` note for it, and the time-out test and the hooks appear only in the time-limits file.
  - **The helpers:** the read and clear round trip; a torn line is skipped.
  - **`runPlan` CLI**, with the fake chain step appending made-up notes to the file named in the reporter entry's `failuresFile`:
    - the hold has the note, with `failureCount: 1`;
    - 25 notes give 20 in `failures` and `failureCount: 25`;
    - 18 plain `AssertionError` notes, then 2 with `actual: 'null'`, then 1 reading `expected 61000 to be less than 60000`, then 4 `TypeError` notes, keep the 4 `TypeError` notes, then the 3 stall-like ones in the order seen, then the first 13 plain ones;
    - a stale failures file left before the chain is cleared;
    - a passing chain with none gives `failures: []` and `failureCount: 0`;
    - a small gate that moves gives its lane hold `failures` and `failureCount` of `null`, and the main hold its own.
- [ ] **Step 2: Run** `npx vitest run --config vitest.scripts.config.ts scripts/_lib/gate-time-limits-reporter.test.mjs scripts/_lib/review-gate.test.mjs scripts/_lib/review-gate.plan.cli.test.mjs`, then the spawn test alone. Expected: FAIL.
- [ ] **Step 3: Implement** the notes, the bound, the helpers, `chainReporters`' option, the `runPlan` change and the contract table.
- [ ] **Step 4: Run** the same tests. Expected: PASS. Then, one at a time, reword one thrower's message by a word and confirm its contract row fails; restore it byte for byte. Do this for a repo thrower and for `handover`; for Vitest's rows, point one row's folder at an empty temp folder and confirm it fails, since `node_modules` is not edited.
- [ ] **Step 5: Gate** (full). Expected: exit 0, and the gate's own ledger line has `failures: []` and `failureCount: 0` on its hold.
- [ ] **Step 6: Commit** `feat(gate): Note every other chain failure in the gate-runs ledger`, then push.

### Task 3: Try the main lock once, announce `full`, keep an arrival time

**Files:**
- Modify: `scripts/_lib/gate-lock.mjs`, `scripts/review-gate.mjs` (`queueFor` passes `full` and `queuedAt`)
- Test: `scripts/_lib/gate-lock.test.mjs`, `scripts/_lib/gate-lock.fixtures.mjs`, `scripts/_lib/review-gate.plan.cli.test.mjs`

**Interfaces:**
- `acquireGateLock({ pipeName, holder, onWait, label = '', queuedAt })`:
  - `queuedAt` is optional; without it, `Date.now()` as today.
  - The holder may carry `full: boolean`, which goes into the holder line beside `holdCapMin`. `parseHolder` drops fields it doesn't know today, so it learns `full`; the holder-line test catches it if it doesn't.
- New `tryGateLock({ pipeName, holder }): Promise<{ lock } | { holder: object | 'unknown' | 'gone' }>`:
  - **A free pipe:** it listens and resolves `{ lock }`, the same `{ release }` object `acquireGateLock` gives, serving the same queue.
  - **On EADDRINUSE:** it connects, reads the holder line within `HANDSHAKE_MS`, hangs up without a ticket, and resolves `{ holder: <parsed line> }`.
  - **A holder that doesn't say what it is:** no line within `HANDSHAKE_MS`, or a line that doesn't parse. It resolves `{ holder: 'unknown' }`. Owner decision 5 sends a gate to the lane behind such a holder; on a loaded box a full gate's line can arrive late.
  - **A holder that is leaving:** a hang-up before its line, or a connect error (ECONNREFUSED, ENOENT) that holds. It resolves `{ holder: 'gone' }`. Main is about to be free, so the gate queues for it.
    - **One refusal is a blip, as elsewhere in this file:** `takeWorktreeLock` and `acquireGateLock` ride out up to `REFUSALS_BEFORE_ANNOUNCING` (3) refusals in a row. So on a connect error, `tryGateLock` tries again, listen first, up to that many times.
    - A listen that now succeeds resolves `{ lock }`.
    - Refusals on every try resolve `{ holder: 'unknown' }`: a name that is taken but answers nobody doesn't say what it is (owner decision 5). An ENOENT on the last try, meaning the pipe is gone, resolves `'gone'`.
    - Otherwise one refusal at a busy moment would send an app gate to wait about 20 min in main's line.
  - **Any other listen error:** it rejects.
- `APP_LANE_HOLD_CAP_MS = 8 * 60_000` goes in `gate-lock.mjs`, beside `SMALL_HOLD_CAP_MS`.
  - The caps live there because the wait-cap message names them, and `gate-plan.mjs` already imports them from there.
  - Task 6 uses it; nothing reads it in this task.
- `queueFor(pipeName, worktree, { full, queuedAt })` in `scripts/review-gate.mjs` passes both through.
  - `runPlan` passes `early.plan.full` and its first queue time.
  - **`queuedAt` is epoch ms:** `Date.now()`, taken once before the first `queueFor`. A ticket needs a number (`parseTicket` in `gate-lock.mjs` checks `Number.isFinite`). An ISO string would make the holder log "ignored a waiting gate's ticket", and the moved gate would quietly lose its place (owner decision 4). The ledger's `queuedAt` stays the ISO form of that same number.
  - **What changes today:** a small gate that moves to main now keeps its arrival time there (owner decision 4).
  - **Accepted: `full` comes from the queue-time plan.** The holder line is written when the lock is won, before the re-plan. So a gate that queued for main as app and became full while it waited runs a full chain that announces `full: false`. App gates behind it then wait in main's line instead of taking the lane. That costs an overlap, never safety.

- [ ] **Step 1: Write the failing tests** in `gate-lock.test.mjs`, using its real scratch pipes and raw-socket waiters:
  - `tryGateLock` on a free pipe resolves `{ lock }`, and a second `acquireGateLock` waiter is ranked by it;
  - on a held pipe it resolves the holder's line, `full: true` included, and the holder's queue gains no waiter (a third waiter gets `{ place: 1, of: 1 }`);
  - a raw-socket holder that never sends a line gives `{ holder: 'unknown' }` after `HANDSHAKE_MS`, and so does one that sends a line that doesn't parse;
  - a holder that closes before sending its line gives `{ holder: 'gone' }`;
  - a holder that refuses once, then answers with a `full: true` line, gives that line; one that refuses every try gives `{ holder: 'unknown' }`;
  - an `acquireGateLock` given an older `queuedAt` ranks ahead of a waiter that queued earlier in wall time;
  - the holder line carries `full` when given.

  And in `review-gate.plan.cli.test.mjs`: a small gate that moves to main ranks ahead of a waiter that queued for main after the gate first queued.
- [ ] **Step 2: Run** `npx vitest run --config vitest.scripts.config.ts scripts/_lib/gate-lock.test.mjs scripts/_lib/review-gate.plan.cli.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** it, sharing the listen-success path with `acquireGateLock`, not copying it.
- [ ] **Step 4: Run** both files. Expected: PASS.
- [ ] **Step 5: Gate** (full). Expected: exit 0.
- [ ] **Step 6: Commit** `feat(gate): Try the gate lock once and announce whether the holder is full`, then push.

### Task 4: gate-select can ask to leave the lane

**Files:**
- Modify:
  - `scripts/_lib/gate-plan.mjs` (export `BUILD_FILE_SET_TEST`; add `APP_LANE_MAX_FILES`; reword one comment, below);
  - `scripts/_lib/review-gate.mjs` (the record's `lane`, the leave request);
  - `scripts/gate-select.mjs`;
  - `scripts/_lib/gate-select.mjs`.
- Test: `scripts/_lib/review-gate.test.mjs`, `scripts/_lib/gate-select.test.mjs`, `scripts/_lib/gate-select.cli.test.mjs`

That is seven files where the spec counted six. The difference is `gate-plan.mjs`, which gains the two exports.

**Amended after the amendment's review (2026-12-30):** also these test files.
- **`scripts/_lib/gate-select-fixtures/drive.mjs`:** today it is one line, `process.exitCode = await runGateSelect(options);`. Node 24 throws `ERR_INVALID_ARG_TYPE` when `process.exitCode` is set to an object, so it can't report `{ leave }` as it stands. Its contract (below) changes.
- **The fixture project:** a new app file the spawned script imports (below).

**What gate-reach Part 1 changed here** (on main at 739de0501; read in `scripts/_lib/gate-select.mjs`, `selectAndRun`):
- **The spawned-script walk.** The scripts stage also selects each `scripts-spawn` test whose spawned scripts are, or import, a changed path (`spawnTestsReaching`, `scripts/_lib/spawn-reach.mjs`). It does this in `app` plans too.
  - No RULES row has to name such a test, so `laneKind` (Task 6) may not see it before the gate takes the lane. Only this check can.
  - Today the walk adds one app file beyond what its spawn tests import themselves, `api/_lib/bulk-upsert.ts`, and a RULES row names its test (the review's node probe over the 41 `SCRIPTS_SPAWN_TEST_FILES`). Most spawn-test leaves will come from the import graph, as before Part 1.
- **Running every test.** `decideSelection` takes `coverage` and gives `'run-all'` in the app stage only.
  - The scripts stage runs every test when `scriptsRunAllReason` gives a reason. `selected` is then every test file, and `decideSelection` says `'run'`.
- **The count line.** In the scripts stage it now has three parts: `(N by import graph, N by spawned script, N by rule); no coverage`.
- **Where `runGateSelect` is tested.** `gate-select.test.mjs` tests pure functions only. `runGateSelect` runs in `gate-select.cli.test.mjs`, through `drive.mjs` (`describe('gate-select, the scripts stage, through drive.mjs')`).

**Interfaces:**
- `APP_LANE_MAX_FILES = Object.freeze({ vitest: 60, 'scripts-vitest': 30 })` in `gate-plan.mjs`.
- **The comment above the `api/_lib/bulk-upsert.ts` RULES row.** It says the row stays because "the paused app-lane work reads" it. Reword that clause to a lasting reason: the row puts that spawn test in the plan before Vitest starts, where a check of `SPAWN_RULE_TESTS` sees it, and the spawned-script walk runs only inside the chain.
  - The gate-reach session asked for this. It left the comment alone because changing it costs a full gate.
- `writePlanRecord({ plan, lane })`:
  - It writes `lane` only when it is `'app'`.
  - `readPlanRecord()` returns `{ plan, lane: 'app' | null }`.
- Leave request, beside the plan record (`gitPath`):
  - `LEAVE_LANE_FILE = 'review-gate-leave-lane.json'`;
  - `writeLeaveRequest({ stage, reason })`;
  - `readLeaveRequest(): { stage, reason } | 'unreadable' | null`;
  - `clearLeaveRequest()`.
- In `scripts/_lib/gate-select.mjs`, the decision:
  - **A new pure function** decides: `appLaneLeaveReason({ stage, decision, runAllReason, selected }): string | null`.
    - `selected` is `{ id, project }[]`: each selected file's repo path and its `spec.project.name`. `TestSpecification.project` is a `TestProject` with `name` (checked in `node_modules/vitest/dist/chunks/reporters.d.*.d.ts`).
    - It returns the first of these that holds, in this order, else null:
      1. **The stage would run every test file:** `` `the whole ${stage} suite would run (${why})` ``.
         - `why` is `more than half the test files are selected` when `decision === 'run-all'` (the app stage);
         - it is the `runAllReason` when that isn't null (the scripts stage, from `scriptsRunAllReason`).
      2. **The selection holds a spawn test:** a file whose `project` is `spawn` or `scripts-spawn` and whose `id` isn't `BUILD_FILE_SET_TEST`. The reason is `` `the selection holds the spawn test ${id}` ``, naming the first such `id` in sorted order.
      3. **Too many files:** `selected.length > APP_LANE_MAX_FILES[stage]`. The reason is `` `${selected.length} test files selected, more than ${max}` ``.
    - The reasons are fixed text because Task 6 puts them in the ledger's `moved.reason`, and Task 8 counts moves by reason.
    - **The `runAllReason` row can't come from `runPlan`.** Every path `scriptsRunAllReason` reads is in the `scripts` area, `vitest.scripts.config.ts` included (`classifyPath` gives `scripts`), and `laneKind` keeps that area out of the lane.
      - It is checked anyway, as a safety net: gate-select takes the record as it finds it. The code comment on the row says no `runPlan` route reaches it, and why.
      - Without it, only the file count would catch it. That works for the real 175 scripts test files, but not in a fixture with a handful.
    - **An unknown `stage` throws** (`gate-select: unknown stage <stage> for the small lane`). Any `stage` other than a key of `APP_LANE_MAX_FILES` counts as unknown.
      - Without the throw, `APP_LANE_MAX_FILES[undefined]` would make the count check `n > undefined`, which is always false. The count trigger would be silently off.
      - The CLI's `catch` turns the throw into a `gate-select:` line and exit 1.
  - **The wiring:** `runGateSelect` takes `lane` and `stage` from its caller. With `lane === 'app'`, `selectAndRun` calls `appLaneLeaveReason` once `decision` is known.
    - That is after the count line, so the log shows what was selected, and before the `unreached` branch.
    - On a reason it resolves `{ leave: { stage, reason } }` instead of an exit code, and runs no Vitest.
  - **The exit timer:** `runGateSelect`'s `finally` arms `setTimeout(() => process.exit(code), teardownMs)` for a Vitest that keeps the process alive. For a leave, that `code` must be 1, never the `{ leave }` object: `process.exit` with an object throws a TypeError, with a stack trace in the gate log. Keep the number apart from the resolved value.
  - It writes no file. The module's header requires that it reach nothing importing `node:child_process`, so `gate-select.test.mjs` stays in `scripts-main`, and `scripts/_lib/review-gate.mjs` reaches it through `git-run.mjs`.
- In the CLI `scripts/gate-select.mjs`, which already reads the plan record:
  - it passes `record.lane` and the stage to `runGateSelect`;
  - on `{ leave }` it calls `writeLeaveRequest(leave)`, prints `gate-select: leaving the small lane: <reason>` and returns 1.
- With no `lane` on record, nothing changes.

- [ ] **Step 1: Write the failing tests:**
  - the record round-trips `lane: 'app'` and reads `lane: null` when absent;
  - the leave request round-trips, reads `'unreadable'` for a torn file, and is gone after `clearLeaveRequest`.
  - **`appLaneLeaveReason`, a table** in `gate-select.test.mjs`:
    - each of the three triggers, with its exact reason;
    - both whole-suite forms, for `'run-all'` and for a `runAllReason`;
    - the order when several hold: the whole suite first, then a spawn test;
    - a `spawn` file and a `scripts-spawn` file;
    - `BUILD_FILE_SET_TEST` alone in `scripts-spawn` gives null;
    - exactly `APP_LANE_MAX_FILES[stage]` files gives null, and one more gives the count reason, for each stage;
    - with no trigger, null;
    - an unknown or missing `stage` throws.
  - **`runGateSelect` with `lane: 'app'`,** in `gate-select.cli.test.mjs` through `drive.mjs`, on the scripts stage. The change is an app file, since a lane plan holds no `scripts` path:
    - **The fixture file:** add a new app file to the fixture project, such as `api/spawned.mjs`, and import it from `scripts/deep-s.mjs`.
      - Put it under `api/`, not `src/`. The fixture's app coverage include is `src/**/*.mjs`, so an untested new `src/` file would read 0% in the cases that run every test, and could fail their thresholds.
    - **The case:** a change to that file selects `scripts/s.fixture-test.mjs` by spawned script only, and the run resolves `{ leave }` naming that test and runs no test.
      - This builds on Part 1's own fixture: `s.fixture-test.mjs` names `run-s.mjs`, which imports `deep-s.mjs`.
    - **The existing cases:** re-check every count the scripts-stage and app-stage cases pin after adding the file and the import, and say in the report which, if any, moved.
    - **`drive.mjs`'s contract:** a number result sets `process.exitCode` as today. An object result (`{ leave }`) prints `JSON.stringify(result)` as one stdout line and sets `process.exitCode = 1`. The case asserts on that line.
  - **The CLI with `lane: 'app'`,** in `gate-select.cli.test.mjs` through the CLI:
    - a trigger writes the request file and exits 1;
    - a small selection holding only the build-file-set test runs;
    - with no `lane`, the run is unchanged.
  - **The CLI fixture:**
    - **The projects:** the fixture's app config (`vitest.config.mjs`) has no projects. In the lane cases' temp copy only, it gains two, `spawn` and a main one, each with its own `include`, and **no root `include`**. The checked-in config stays as it is, so the other cases don't change.
      - Why no root include: a project with `extends: true` joins its own `include` onto the root one. With the root include kept, every app test would land in `spawn`, and every lane app selection would leave, so the trigger test would pass for the wrong reason.
      - The fixture's `vitest.scripts.config.ts` already has this shape; its comment says why.
      - The scripts config already has `scripts-spawn` (`scripts/s.fixture-test.mjs`), added by Part 1.
    - **The build-file-set file:** write `scripts/_lib/vercel-build-file-set.test.mjs` into the test's temp copy at run time, and add it to the copy's `scripts-spawn` include.
      - It can't sit in `gate-select-fixtures/`, because the real scripts config collects `scripts/_lib/**/*.test.mjs`.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement** it.
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Gate** (full). Expected: exit 0.
- [ ] **Step 6: Commit** `feat(gate): Let gate-select ask an app gate to leave the small lane`, then push.

### Task 5: review-summary reads a moved gate

**Files:**
- Modify: `scripts/_lib/review-summary.mjs`
- Create, both made up:
  - `scripts/_lib/review-summary-fixtures/pass-moved-to-main.txt`;
  - `scripts/_lib/review-summary-fixtures/pass-left-lane.txt` (amended 2026-12-30).
- Test: `scripts/_lib/review-summary.test.mjs`

**Interfaces:**
- `MOVED = /^(?:\S+ : )?review-gate: moving to the main lock: /`. When `parseReviewLog` sees it, the scan starts again from `emptyScan()` with `state.zone = -1`, so the run after it is the run it reports.
- The exact line, which Task 6 prints: `review-gate: moving to the main lock: <reason>`.

- [ ] **Step 1: Write the failing test.** The fixture holds:
  - a lane plan line;
  - a hold-cap line in `scripts-vitest`;
  - the move line;
  - a main plan line;
  - a passing run.

  `summarizeReviewLog` reads it as passing, with the main run's plan and stages, and no hold-cap detail.

  And a second test, on `pass-left-lane.txt` (amended 2026-12-30), for a lane run that gate-select asked to leave. It holds:
  - a lane plan line;
  - the app stage's count line and a passing run;
  - the scripts stage's count line in Part 1's form: `(N by import graph, N by spawned script, N by rule); no coverage`;
  - `gate-select: leaving the small lane: the selection holds the spawn test <a scripts/_lib test path>`;
  - the move line;
  - a main plan line;
  - a passing run.

  `summarizeReviewLog` reads it as passing, with the main run's plan and stages, and no failure from the leave line.
  - **Why it needs its own test:** `GATE_SELECT_FAILURE` in `review-summary.mjs` reads every `gate-select:` line but the count and run-all lines as a failure that ends the run. So without the reset at the move line, the summary would fail.
  - **The count lines:** copy their shape from the current code, `selectAndRun` in `scripts/_lib/gate-select.mjs`, not from older fixtures.
- [ ] **Step 2: Run** `npx vitest run --config vitest.scripts.config.ts scripts/_lib/review-summary.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** it.
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Gate** (full). Expected: exit 0. The same push rule as Task 6, Step 5 applies (amended 2026-12-31): rebase first, then the full gate on the final tree, then push.
- [ ] **Step 6: Commit** `feat(gate): Read a gate that moved to the main lock as its main run`, then push.

### Task 6: App plans take the lane

**Files:**
- Modify:
  - `scripts/_lib/gate-plan.mjs`: `laneKind`, `appRoute` and `laneOf(pipe, kind)`, importing `APP_LANE_HOLD_CAP_MS` from `gate-lock.mjs` (Task 3);
  - `scripts/review-gate.mjs`;
  - `scripts/_lib/gate-lock.mjs` (`describeHoldCap`);
  - `scripts/sync-deps.mjs` (the lane-wait comment).
- Test:
  - `scripts/_lib/gate-plan.test.mjs`, `scripts/_lib/review-gate.plan.cli.test.mjs` and `scripts/_lib/gate-lock.test.mjs`;
  - `scripts/_lib/review-summary.test.mjs`, which calls `laneOf` for the lane line's text;
  - `scripts/_lib/review-gate.fixtures.mjs`, whose `startHolder` gains `full`.

  That makes about eleven files, on purpose: this is the commit that switches the change on.

**Interfaces:**
- `laneKind(plan): 'small' | 'app' | 'main'`, as spec Design 1 defines it (amended 2026-12-30):
  - `'small'` when `isSmallPlan(plan)`;
  - `'app'` when the plan has the `app` area, is not full, has no `scripts` area, and names no test in `SPAWN_RULE_TESTS` but `BUILD_FILE_SET_TEST`;
  - `'main'` otherwise.
  - **The `scripts` check is by area name.** Gate-reach Part 1 dropped the `scripts/_lib/` folder filter that used to keep an `app` plus `scripts` plan out of the lane.
    - No RULES test is a folder any more: checked with a node probe over the exported `RULES` at 739de0501.
    - So the spec's old condition, that every `extraTests` entry be a file, is gone, not kept as a branch nothing reaches.
  - **A gate-reach Part 2 branch plan** (`branch: true`) is not full, so `laneKind` sends it to main by that field, checked first: `plan.branch === true` → `'main'` (amended 2026-12-31).
    - Part 2 is on main (959b6fd0f..b0b176d0c), so this task adds the check. `buildPlan` in `gate-plan.mjs` makes a branch plan when it is given `onBranch: true` and a path needs a full gate; it runs the `app` chain (`runsAppChain`) and never takes the lane.
    - Not taken: the review's suggested extra guard, sending any plan whose areas include `global` to main. `full` and `branch` already cover `global` between them.
- `appRoute(result): 'hold' | 'lane' | 'queue'`, pure, in `gate-plan.mjs`. It maps what `tryGateLock` gave an app gate with warm caches:
  - `{ lock }` → `'hold'`;
  - a holder with `full === true`, a holder whose line has no `full`, or `'unknown'` → `'lane'` (owner decision 5);
  - a holder with `branch === true` → `'lane'` (owner decision 6, amended 2026-12-31). Its line also says `full: false`, so this row is checked before the next one. `tryGateLock` gives `branch: true` only when the line says exactly that (`toldBy` in `gate-lock.mjs`);
  - any other holder with `full === false`, `'gone'`, or `{ error }` (a rejection, which `runPlan` catches and passes in) → `'queue'` for main.

  So the rejection case is a table row here and needs no way to cause a listen error in a CLI test.
  - **Accepted gap:** the `try`/`catch` in `runPlan` that turns a rejection into `{ error }` has no CLI test. A portable way to make a named-pipe listen fail with anything but EADDRINUSE doesn't exist, and a test-only hook would break R3. The reviewer checks the catch by eye. Without it, the gate would end with "review-gate run failed" instead of queueing for main.
- `laneOf(pipeName, kind)`:
  - **The lane pipe:** `kind` must be `'small'` or `'app'`, or it throws. `'app'` returns:
    - `lane: 'app'`;
    - `holdCapMs: APP_LANE_HOLD_CAP_MS`;
    - the same `env`;
    - `capHint: 'An app gate in the small lane moves to the main lock when its kill is confirmed.'`;
    - `line: 'review-gate: running in the small lane: app gate, Vitest on 1 worker, 8 min hold cap'`.

    `'small'` returns today's values, its `line` included. That line already names the small lane, and seven test and fixture files check its exact text, so it doesn't change (spec Designs 12 and 13).
  - **The main pipe:** `kind` is ignored.
  - **Callers:** every caller passes `kind`: `queueFor`, the two calls in `runPlan`, and the tests in `gate-lock.test.mjs`, `gate-plan.test.mjs`, `review-gate.plan.cli.test.mjs` and `review-summary.test.mjs`.
- `queueFor(pipeName, worktree, { full, branch, queuedAt, kind })`:
  - `branch` is Part 2's, already there: it passes it on to the holder line. This task adds `kind`.
  - It takes the label and `holdCapMin` from `laneOf(pipeName, kind)`. So an app gate queueing for the lane tells its waiters 8 min, and a small one tells them 5.
  - **Accepted, and the spec now says so (Design 3):** a gate that queued as small and became app under the lock runs under the 8 min cap, while its holder line said 5. `describeHoldCap` names both lane caps only for a holder whose line can't be read. So a waiter that gives up after 120 min names the 5 min cap. Only that message's wording is wrong.
- `describeHoldCap`, for an unknown holder: `` `${main} min, or ${small} min in the small lane (${app} for an app gate)` ``.
- `runPlan`, per spec Designs 2, 3, 7 and 8:
  - **Before queueing:** `k = laneKind(early.plan)`. For `'app'`:
    - cold caches (`cachesWarm({ worktree, cwd: process.cwd() })` false) send it to main;
    - otherwise it calls `tryGateLock(main)` and follows `appRoute`;
    - once queued for the lane, it stays there even if main frees up while it waits.
  - **Under the lane:** it re-plans. `'small'` runs small; `'app'` with warm caches runs app; anything else moves.
  - **After an app lane chain:**
    - `cap 'none'` with a leave request moves it (an `'unreadable'` request moves it too);
    - `cap 'confirmed'` moves it;
    - `cap 'unconfirmed'` exits 1 and doesn't move, even with a request. It prints `review-gate: the old chain may still be running, so this gate will not start another in this worktree.` after the runner's own cap line and process-list hint.
  - **Leave requests:** they are cleared before every chain, and one found after a non-app chain is deleted and ignored.
  - **A move:**
    - it prints `review-gate: moving to the main lock: <reason>`;
    - it queues for main with the first `queuedAt`;
    - it re-plans and prints the plan line;
    - it writes the record with no `lane`, removes `coverage/` and runs the chain from the start.
    - **The record:** `writePlanRecord({ plan, lane, startTree })`. `startTree` is Part 2's, written for a full plan only (`runQueued`); an app lane chain writes `lane: 'app'` and no `startTree`.

    A gate holding main never moves.
  - **The ledger:**
    - **`Hold.pipe` comes from the pipe taken:** `'lane'` for the lane pipe, `'main'` for main. As built, `queueAndRecordHold` derives it from `laneOf(pipeName).lane === 'small'`, which would log every app lane hold as `pipe: 'main'`;
    - **`Hold.kind` is the kind the chain ran as,** set after the re-plan. A gate that queued as small and runs as app records `'app'`;
    - `Hold.kind` gains `'app'`;
    - each `Hold` keeps its own `cap` (Task 2b), so a confirmed lane cap followed by a main run shows both;
    - `moved: { reason, at } | null`;
    - `mainHolder`: what `tryGateLock` gave an app gate, as `'free'`, `'full'`, `'branch'`, `'not-full'`, `'no-full-field'`, `'unknown'`, `'gone'` or `'error'`; `null` for any other gate or a cold one. `'branch'` is a holder with `branch: true` (amended 2026-12-31). It lets Task 8 measure the app gates that waited in main's line.
    - These sit beside Part 2's `branch` and `head` on the same gate-runs line (`runPlan`'s `appendGateRun` call).

- [ ] **Step 1: Write the failing tests:**
  - a `laneKind` table with the spec's rows (spec "Tests", `laneKind`, as amended 2026-12-30). Build each plan with `buildPlan` from real paths, so the rows follow `RULES`:
    - `api/_lib/bulk-upsert.ts`, whose row names `greek-nope-backfill.cli.test.mjs`, gives `'main'`;
    - a `src/` file, which brings `BUILD_FILE_SET_TEST`, gives `'app'`.
    - a branch plan, `buildPlan` with `onBranch: true` over a `src/` file plus `.gitattributes`, gives `'main'`; the same paths with `onBranch: false` give a full plan, also `'main'` (amended 2026-12-31).
    - The removed row is "`app` with a folder filter", which no plan can have any more.
  - an `appRoute` table with every input above, `{ error }` included, and a holder with both `full: false` and `branch: true` → `'lane'`;
  - `laneOf(pipe, kind)` for small, app and main, plus a throw on a bad kind;
  - the `describeHoldCap` wording.
  - The `runPlan` CLI cases. Each uses fake holders announcing `full` (extend `startHolder` in `review-gate.fixtures.mjs`) and a warm stamp plus a `node_modules/.package-lock.json` in the scratch repo:
    - **How to set them up:**
      - **The app cap:** cut it with the existing `fastCapPreload` in `review-gate.fixtures.mjs`, given `APP_LANE_HOLD_CAP_MS`.
      - **An unconfirmed cap:** use real processes, not a test hook (R3, R7). Give the chain a step that starts two kinds of child, each exiting by itself within 20 s:
        - one `detached` child at once, which a Linux process-group kill misses;
        - a new short-lived child every 100 ms, which a Windows tree kill working from the first listing misses.
    - main free → main;
    - full holder → lane;
    - holder with no `full` → lane;
    - non-full holder → main's line;
    - branch holder (`full: false`, `branch: true`) → lane, with `mainHolder: 'branch'` (amended 2026-12-31);
    - a silent raw-socket holder (`'unknown'`) → lane;
    - cold caches → main;
    - a leave request → moves once, keeping its `queuedAt` (a later waiter on main ranks behind it);
    - an `'unreadable'` request → moves;
    - a confirmed cap → moves;
    - an unconfirmed cap → exit 1 without moving, even with a request present;
    - a stale request before a chain → deleted;
    - a request after a main chain → ignored;
    - a small-lane cap → today's exit and hint;
    - **re-planning under the lane (spec Design 3).** A fake holder keeps the lane while the test changes the scratch repo; then it lets go:
      - queued small, re-planned app with warm caches → runs app in the lane under the 8 min cap, with a hold of `pipe: 'lane'`, `kind: 'app'`;
      - queued app, re-planned small → runs small under the 5 min cap;
      - queued app, re-planned app with the stamp removed meanwhile (caches now cold) → moves;
    - an app lane gate's ledger line → `holds[0]` is `pipe: 'lane'`, `kind: 'app'`, with its own `cap`;
    - the moved gate's ledger line → `moved`, two holds, each with its `cap`, and `mainHolder`.
- [ ] **Step 2: Run** the changed test files. Expected: FAIL.
- [ ] **Step 3: Implement** it.
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Gate** (full). Expected: exit 0. Check the log by eye: this worktree's own gate is a full plan and must not take the lane. A plain `npm run review` here gives a branch plan (the gate's own files are `global`), which must not take the lane either.
  - **Before the push (amended 2026-12-31, Part 2's push guard):** the push is refused unless a recorded full gate ran on the tree as pushed. So the controller rebases onto `origin/main` first, then runs `npm run review -- --full` on the final tree, then pushes. A full gate from before the rebase doesn't count.
- [ ] **Step 6: Commit** `feat(gate): Run a few-test app gate beside a full gate in the small lane`. Push it alone, so reverting this one commit switches the change off.

### Task 7: Docs

**Files:**
- `CLAUDE.md`: the commit-gate sentence on what runs in the small lane.
- `scripts/README.md`.
- The poll bound in `.claude/agents/implementer.md`, `build-error-resolver.md` and `db-migration-specialist.md` (each says 200 min today):
  - A moving gate can meet four caps in turn: up to 120 min waiting for the lane, 8 min holding it, up to 120 min waiting for main, then 75 min holding main. That is 323 min, so the bound becomes 330 min.
  - Afterwards, run `node --test .claude/hooks/tests/claim-gate.test.mjs` by hand.
- Any other agent file that lists what takes the lane. `grep -rn "small lane\|200 min" .claude/agents docs/LOCAL_DEV.md docs/DEPLOYMENT.md` finds them.
- The decision-4 status line in `docs/superpowers/specs/2026-12-23-gate-small-lane-design.md`, citing this spec's owner decision 2.
- This spec's As built notes, made with Edit.

- `scripts/README.md` also names `REVIEW_GATE_VITEST_REPORTERS` (Task 2b) beside `VITEST_MAX_WORKERS`: what the gate puts in it (the reporter and its two files, Tasks 2b and 2c), that both Vitest configs read it, and that a test starting Vitest on the repo's configs must drop it.

- [ ] **Step 1: Make the edits.** Name the two lane caps (5 min small, 8 min app) and the "behind a full gate only" rule.
- [ ] **Step 2: Gate** (guarded plus docs) and run the claim-gate test by hand. Expected: both pass.
- [ ] **Step 3: Commit** `docs(gate): Describe app gates in the small lane`, then push.

### Task 8: The first week (no code)

**The start:**
- After Task 6's push, the controller records the push time in CT, and the day-8 date, in two places: the SDD progress ledger, and the gate-tiers memory note.
- If this session is still open, it also sets a one-time in-session reminder for day 8 at 15:10 CT. Otherwise the memory line is the reminder.

**The analysis:** on the eighth day, or later if fewer than 10 full gates have overlapped an app lane gate (spec Phase 8, up to a second week), a read-only analyst reads `gate-runs.jsonl` and its rotated copy. It reports:
- lane app holds, from the `Hold` entries with `pipe: 'lane'` and `kind: 'app'`;
- moves, by reason. Among the leaves, how many came from a selection holding a spawn-project file, such as `api/__tests__/no-database-guard.test.ts` (the `spawn` project), which imports `api/_lib/db.js`, with the spawn test each named. The reason doesn't say whether the import graph or the spawned-script walk selected the test, so the report doesn't split them. The spec's fit estimate counted only whole-stage leaves, so it may be optimistic (spec, "The one-worker estimate");
- caps, confirmed and not, from each hold's `cap`, or the `GateRun`'s on lines from before Task 2b;
- app gates that waited in main's line, by `mainHolder`, with their waits;
- full gates' hold times with and without an overlapping app lane hold;
- failed full gates whose hold overlapped an app lane hold, against the week's other failed full gates.
- **Branch gates (amended 2026-12-31, owner decision 6):** for branch gates (`branch: true` on the gate-runs line), their hold times with and without an overlapping app lane hold, the failed ones whose hold overlapped an app lane hold, and their time-limit failures, each listed apart from the full gates'. Their main holds count toward the revert rule below with the full gates', and the report says which strikes came from which.

**What the ledger can't show, and how the report handles it:**
- **The metric:** the spec asks for full gates' Vitest times. The ledger records holds, not stage times, so hold time is the measure. Vitest stage times come from saved gate logs where they exist, and the report says which numbers are which.
- **Time-limit failures:** each hold's `timeLimits` (Task 2b) lists them by project. The revert rule counts full gates whose main hold has a `timeLimits` entry from the `spawn` or `scripts-spawn` project whose `at` falls inside an app lane hold. A full hold that overlapped a lane hold only at its start, with the failure 20 minutes later, doesn't count.
  - **`rpc` entries** carry the run's end as `at` (Task 2b). They count when an app lane hold overlapped the main hold at any point before that `at`, and the report lists them apart from the others, since this rule is looser.
  - **Every time-limit count is reported as "at least N"** (owner, 2026-12-29 ~21:20 CT). A time limit can slip past the ledger in four ways, plus a fifth under "Other failures" below:
    - its message is in wording no pattern knows (Task 2c's contract test covers the known throwers, not new ones);
    - **a capped chain's entries are a floor:** what was written before the kill;
    - **blind spot:** a test that blocks synchronously with no limit of its own fails only through Vitest's check after it returns, if at all. One example is `vercel-ignore-command.test.ts`, with an `execFileSync` and no timeout;
    - its gate wrote no line, or wrote one from before Task 2b (next bullet).
  - Gates from worktrees that predate Task 2b have no `timeLimits` field, and those that predate Task 2c no `failures`; the report counts them apart.
- **Other failures (Task 2c):** before the recommendation, the analyst reads the `failures` of every hold in the window with a `failureCount` above 0, lane and main, whatever the gate's exit code. A lane hold capped mid-run after writing notes, whose gate then moved and passed in main, is the lane-side interference case, so a passing gate's holds count too.
  - It lists apart any note that reads like a time-out or a stall but matched no pattern: wording with `timed out`, `timeout`, `ETIMEDOUT`, `gave up`, `within`, `stalled` or `hung`; an `AssertionError` with `actual: 'null'` on a status check (a killed child); or an `AssertionError` reading `to be less than` on an elapsed time. It says whether counting those would change the revert verdict, and proposes a pattern for each new wording, for the owner to decide.
  - **A failed hold** is one whose chain failed. A `Hold` has no exit code, so it is read from the gate: the gate's last hold when its `GateRun`'s `code` isn't 0, or a lane hold the gate moved from for any reason but a leave (`moved`). A lane hold that gate-select asked to leave ends its chain with exit 1 by design, with no failure in it, so it is not a failed hold.
  - A failed hold with neither `timeLimits` nor `failures` is "reason unknown": it was killed, froze, or failed outside Vitest. Notes cover Vitest stages only, so a limit in another stage, such as `tooling-syntax.mjs`'s 60 s per-file limit (`FILE_CHECK_TIMEOUT_MS`, in every full and app chain), is a fifth way a time limit slips past. Saved logs add detail where they exist.
  - **Notes are floors too:** a hold keeps 20 notes, in Task 2c's three tiers (not `AssertionError`, then stall-like assertions, then the rest), so with a `failureCount` above 20 the rest go unread; and a process stops writing at 200.
- **Rotation:** if `gate-runs.1.jsonl` has already rotated past the window's start, the earliest holds are gone, and the report says from when its data runs.
- **Worktrees the ledger can't see:** each worktree runs its own `review-gate.mjs`, so one branched before Task 1 writes no line. The analyst lists worktrees from `git worktree list` with no ledger line in the window, and reports every count as a floor.

**The result** goes to the owner with a recommendation: keep, keep with a lowered lane priority, or revert Task 6. The author proposes reverting at once if a full gate's spawn test fails on a time limit twice while an app lane gate overlapped it.
