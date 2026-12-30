# App Plans in the Small Lane Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An `app` gate whose tests are few runs beside a full gate in the small lane, instead of waiting in main's line. The full gate is the one holding the main lock.

**Architecture:**
- Tasks 1–5 add inert parts:
  - a gate-runs ledger and a warm-cache stamp;
  - a cap result from `runGate`;
  - time-limit failures on the ledger (Task 2b, added by the owner on 2026-12-29);
  - a try-once lock that tells a full holder apart;
  - a way for gate-select to ask to leave the lane;
  - review-summary reading a moved gate.
- Task 6 switches the change on in `runPlan`: main first, then the lane only behind a full gate, then a single move to main when the lane doesn't fit.
- Task 7 is docs.
- Task 8 is the first week's measurement, which builds no code.

**Tech Stack:** Node ESM (`.mjs`) gate scripts, Vitest 4 (scripts config), Windows named pipes (`node:net`), Git.

**Status:** APPROVED by the owner on 2026-12-29, in the evening ("Approve, start Task 1"), after one adversarial review (verdict revise; all author findings settled; owner kept decision 5).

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
  - Each of Tasks 1–6 (2b included) is pushed to `main` once its review is clean, before the next task starts.
  - None of their files is a Railway or `nightly` watch path, and Vercel skips a `scripts/`-only push.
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
- **A main-lock holder that exits between the refused listen and the connect** (ECONNREFUSED or ENOENT on connect, or a hang-up before its line) must not throw out of `runPlan`. `tryGateLock` resolves `{ holder: 'gone' }`, and the gate queues in main's line, which it will likely reach at once.
- **A holder that doesn't say what it is** (no line within `HANDSHAKE_MS`, or a line that doesn't parse) resolves `{ holder: 'unknown' }`, and the gate takes the lane (owner decision 5). Task 3 pins both shapes.
- **A second process listing that fails after a cap** (a `listProcesses` timeout or tool error) gives `'unconfirmed'`, never an empty survivor list. Task 2 pins it.
- **A leave request that can't be parsed** (a partial write) after an app lane chain still moves the gate, with the reason "gate-select asked to leave (its request was unreadable)". Task 6 pins it.
- **A gate that throws partway** (`review-gate run failed`) still writes its ledger line, with code 1. Task 1 pins it.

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
- `GateRun` (version 1). Task 2 adds `cap`; Task 6 adds the `'app'` kind, `moved` and `mainHolder`:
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
- Create: `scripts/_lib/gate-time-limits-reporter.mjs`, a Vitest reporter (default export, a class).
- Modify:
  - `vitest.config.ts` and `vitest.scripts.config.ts`: `reporters: ['default', './scripts/_lib/gate-time-limits-reporter.mjs']`;
  - `scripts/_lib/review-gate.mjs`: the file helpers below;
  - `scripts/review-gate.mjs` (`runPlan`).
- Test:
  - `scripts/_lib/gate-time-limits-reporter.test.mjs`, the unit test;
  - `scripts/_lib/gate-time-limits-reporter.spawn.test.mjs`, one real Vitest run. It goes in `SCRIPTS_SPAWN_TEST_FILES` in `vitest.scripts.config.ts`;
  - `scripts/_lib/review-gate.test.mjs` and `scripts/_lib/review-gate.plan.cli.test.mjs`.

**What is checked already** (installed Vitest 4.1.12):
- `@vitest/runner` throws `` `${isHook ? "Hook" : "Test"} timed out in ${timeout}ms.` `` for a test or hook timeout.
- `birpc` throws `[birpc] timeout on calling "<method>"` when a worker call times out, which is how heavy load usually shows.
- The reporter hooks `onTestCaseResult(testCase)`, `onTestModuleEnd(testModule)` and `onTestRunEnd(testModules, unhandledErrors, reason)` exist in `node_modules/vitest/dist/chunks/reporters.d.*.d.ts`.
- Check the names of the suite and module error accessors there too, before using them.

**Interfaces:**
- `TimeLimit`: `{ kind: 'test' | 'hook' | 'rpc', project: string, file: string | null, test: string | null, ms: number | null }`.
  - `file` is repo-relative with forward slashes.
  - `test` is the test's full name; null for a hook on a module, and for an RPC timeout.
  - `ms` is the timeout from the message; null for an RPC timeout.
- In `scripts/_lib/review-gate.mjs`, beside the plan record (`gitPath`):
  - `TIME_LIMITS_FILE = 'review-gate-time-limits.jsonl'`;
  - `appendTimeLimits(items: TimeLimit[]): void`, with one `appendFileSync` for the batch;
  - `readTimeLimits(): TimeLimit[]`, which skips lines that don't parse;
  - `clearTimeLimits(): void`.
- The reporter:
  - It collects a `TimeLimit` for each error that matches one of the two messages above:
    - on a test case's result;
    - on a suite's or module's errors (a `beforeAll` or `afterAll` hook);
    - in the run's unhandled errors.
  - Other failures and passing tests are ignored.
  - At `onTestRunEnd` it calls `appendTimeLimits` once, when it has any.
  - A write that throws prints `gate-time-limits: could not record time limits: <message>` to stderr and never fails the run.
  - **Every Vitest run carries it,** CI's and a developer's included, since the configs set it. Outside a gate the file just collects timeouts until the next gate clears it.
  - **gate-select:** if its `createVitest` options set `reporters`, add the reporter there too, so the app stage of an `app` plan carries it.
- `runPlan`:
  - It calls `clearTimeLimits()` before each chain.
  - After the chain, it puts `readTimeLimits()` on that chain's `Hold` as `timeLimits`, with at most 50 entries, plus `timeLimitCount`, the full count.
  - A hold under which no chain ran has `timeLimits: null` and `timeLimitCount: null`.
  - A read that throws records `null` for both and prints one warning, never changing the exit code.

- [ ] **Step 1: Write the failing tests.**
  - **The reporter unit test** (`vi.mock` of `review-gate.mjs`'s `appendTimeLimits`, R3), with fake `TestCase`, `TestSuite` and `TestModule` objects shaped like the `.d.ts`:
    - a test timeout gives `kind: 'test'` with its `ms`, project, file and full name;
    - a module `beforeAll` timeout gives `kind: 'hook'`;
    - an unhandled `[birpc] timeout on calling "onTaskUpdate"` gives `kind: 'rpc'`;
    - an ordinary assertion failure and a passing test give nothing;
    - no entries means no append;
    - an append that throws prints the warning and the hook resolves.
  - **The spawn test:**
    - write a temp project with one test that sleeps 200 ms under a 50 ms timeout, and one file whose `beforeAll` sleeps past its 50 ms hook timeout;
    - run Vitest on it with the reporter;
    - assert the file holds one `'test'` and one `'hook'` entry.

    This checks the real error objects, not the fakes.
  - **The helpers:** the read, append and clear round trip; a torn line is skipped.
  - **`runPlan` CLI**, with a fake chain step that appends a made-up `TimeLimit` line to the file:
    - the ledger's hold has it, with `timeLimitCount: 1`;
    - a stale file left before the chain is cleared;
    - a passing chain with none gives `timeLimits: []`;
    - a small gate that moves gives the lane hold `timeLimits: null`.
- [ ] **Step 2: Run** `npx vitest run --config vitest.scripts.config.ts scripts/_lib/gate-time-limits-reporter.test.mjs scripts/_lib/review-gate.test.mjs scripts/_lib/review-gate.plan.cli.test.mjs`, then the spawn test alone. Expected: FAIL.
- [ ] **Step 3: Implement** the reporter, the helpers, the two config entries and the `runPlan` change.
- [ ] **Step 4: Run** the same tests. Expected: PASS. Check that a normal run's output is unchanged: the default reporter is still listed first.
- [ ] **Step 5: Gate** (full). Expected: exit 0.
- [ ] **Step 6: Commit** `feat(gate): Record each chain's time-limit failures in the gate-runs ledger`, then push.

### Task 3: Try the main lock once, announce `full`, keep an arrival time

**Files:**
- Modify: `scripts/_lib/gate-lock.mjs`, `scripts/review-gate.mjs` (`queueFor` passes `full` and `queuedAt`)
- Test: `scripts/_lib/gate-lock.test.mjs`, `scripts/_lib/gate-lock.fixtures.mjs`, `scripts/_lib/review-gate.plan.cli.test.mjs`

**Interfaces:**
- `acquireGateLock({ pipeName, holder, onWait, label = '', queuedAt })`:
  - `queuedAt` is optional; without it, `Date.now()` as today.
  - The holder may carry `full: boolean`, which goes into the holder line beside `holdCapMin`.
- New `tryGateLock({ pipeName, holder }): Promise<{ lock } | { holder: object | 'unknown' | 'gone' }>`:
  - **A free pipe:** it listens and resolves `{ lock }`, the same `{ release }` object `acquireGateLock` gives, serving the same queue.
  - **On EADDRINUSE:** it connects, reads the holder line within `HANDSHAKE_MS`, hangs up without a ticket, and resolves `{ holder: <parsed line> }`.
  - **A holder that doesn't say what it is:** no line within `HANDSHAKE_MS`, or a line that doesn't parse. It resolves `{ holder: 'unknown' }`. Owner decision 5 sends a gate to the lane behind such a holder; on a loaded box a full gate's line can arrive late.
  - **A holder that is leaving:** a connect error (ECONNREFUSED, ENOENT) or a hang-up before its line. It resolves `{ holder: 'gone' }`. Main is about to be free, so the gate queues for it.
  - **Any other listen error:** it rejects.
- `APP_LANE_HOLD_CAP_MS = 8 * 60_000` goes in `gate-lock.mjs`, beside `SMALL_HOLD_CAP_MS`.
  - The caps live there because the wait-cap message names them, and `gate-plan.mjs` already imports them from there.
  - Task 6 uses it; nothing reads it in this task.
- `queueFor(pipeName, worktree, { full, queuedAt })` in `scripts/review-gate.mjs` passes both through.
  - `runPlan` passes `early.plan.full` and its first queue time.
  - **What changes today:** a small gate that moves to main now keeps its arrival time there (owner decision 4).

- [ ] **Step 1: Write the failing tests** in `gate-lock.test.mjs`, using its real scratch pipes and raw-socket waiters:
  - `tryGateLock` on a free pipe resolves `{ lock }`, and a second `acquireGateLock` waiter is ranked by it;
  - on a held pipe it resolves the holder's line, `full: true` included, and the holder's queue gains no waiter (a third waiter gets `{ place: 1, of: 1 }`);
  - a raw-socket holder that never sends a line gives `{ holder: 'unknown' }` after `HANDSHAKE_MS`, and so does one that sends a line that doesn't parse;
  - a holder that closes before sending its line gives `{ holder: 'gone' }`, and so does a connect error;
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
  - `scripts/_lib/gate-plan.mjs` (export `BUILD_FILE_SET_TEST`; add `APP_LANE_MAX_FILES`);
  - `scripts/_lib/review-gate.mjs` (the record's `lane`, the leave request);
  - `scripts/gate-select.mjs`;
  - `scripts/_lib/gate-select.mjs`.
- Test: `scripts/_lib/review-gate.test.mjs`, `scripts/_lib/gate-select.test.mjs`, `scripts/_lib/gate-select.cli.test.mjs`

That is seven files where the spec counted six. The difference is `gate-plan.mjs`, which gains the two exports.

**Interfaces:**
- `APP_LANE_MAX_FILES = Object.freeze({ vitest: 60, 'scripts-vitest': 30 })` in `gate-plan.mjs`.
- `writePlanRecord({ plan, lane })`:
  - It writes `lane` only when it is `'app'`.
  - `readPlanRecord()` returns `{ plan, lane: 'app' | null }`.
- Leave request, beside the plan record (`gitPath`):
  - `LEAVE_LANE_FILE = 'review-gate-leave-lane.json'`;
  - `writeLeaveRequest({ stage, reason })`;
  - `readLeaveRequest(): { stage, reason } | 'unreadable' | null`;
  - `clearLeaveRequest()`.
- In `scripts/_lib/gate-select.mjs`, the decision:
  - `runGateSelect` takes `lane` from its caller.
  - With `lane === 'app'`, once `selected` and `all` are known and before any Vitest run, it asks to leave when:
    - `decideSelection(...) === 'run-all'`;
    - a selected spec's `spec.project.name` is `spawn` or `scripts-spawn` and its repo path isn't `BUILD_FILE_SET_TEST`. `TestSpecification.project` is a `TestProject` with `name` (checked in `node_modules/vitest/dist/chunks/reporters.d.*.d.ts`);
    - `selected.length > APP_LANE_MAX_FILES[stage]`.
  - Asking to leave means it resolves `{ leave: { stage, reason } }` instead of an exit code, and runs no Vitest.
  - It writes no file. The module's header requires that it reach nothing importing `node:child_process`, so `gate-select.test.mjs` stays in `scripts-main`, and `scripts/_lib/review-gate.mjs` reaches it through `git-run.mjs`.
- In the CLI `scripts/gate-select.mjs`, which already reads the plan record:
  - it passes `record.lane` to `runGateSelect`;
  - on `{ leave }` it calls `writeLeaveRequest(leave)`, prints `gate-select: leaving the small lane: <reason>` and returns 1.
- With no `lane` on record, nothing changes.

- [ ] **Step 1: Write the failing tests:**
  - the record round-trips `lane: 'app'` and reads `lane: null` when absent;
  - the leave request round-trips, reads `'unreadable'` for a torn file, and is gone after `clearLeaveRequest`.
  - `runGateSelect` with `lane: 'app'` (`gate-select.test.mjs`): each of the three triggers resolves `{ leave }` with its stage and reason, and runs no test.
  - The CLI with `lane: 'app'` (`gate-select.cli.test.mjs`):
    - a trigger writes the request file and exits 1;
    - a small selection holding only the build-file-set test runs;
    - with no `lane`, the run is unchanged.
  - **The CLI fixture:**
    - it needs `spawn` and `scripts-spawn` projects, and a file at `scripts/_lib/vercel-build-file-set.test.mjs`;
    - write that file into the test's temp copy at run time. It can't sit in `gate-select-fixtures/`, because the real scripts config collects `scripts/_lib/**/*.test.mjs`.
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement** it.
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Gate** (full). Expected: exit 0.
- [ ] **Step 6: Commit** `feat(gate): Let gate-select ask an app gate to leave the small lane`, then push.

### Task 5: review-summary reads a moved gate

**Files:**
- Modify: `scripts/_lib/review-summary.mjs`
- Create: `scripts/_lib/review-summary-fixtures/pass-moved-to-main.txt` (made up)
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
- [ ] **Step 2: Run** `npx vitest run --config vitest.scripts.config.ts scripts/_lib/review-summary.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** it.
- [ ] **Step 4: Run** it. Expected: PASS.
- [ ] **Step 5: Gate** (full). Expected: exit 0.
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
- `laneKind(plan): 'small' | 'app' | 'main'`, as spec Design 1 defines it.
- `appRoute(result): 'hold' | 'lane' | 'queue'`, pure, in `gate-plan.mjs`. It maps what `tryGateLock` gave an app gate with warm caches:
  - `{ lock }` → `'hold'`;
  - a holder with `full === true`, a holder whose line has no `full`, or `'unknown'` → `'lane'` (owner decision 5);
  - a holder with `full === false`, `'gone'`, or `{ error }` (a rejection, which `runPlan` catches and passes in) → `'queue'` for main.

  So the rejection case is a table row here and needs no way to cause a listen error in a CLI test.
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
- `queueFor(pipeName, worktree, { full, queuedAt, kind })`:
  - It takes the label and `holdCapMin` from `laneOf(pipeName, kind)`. So an app gate queueing for the lane tells its waiters 8 min, and a small one tells them 5.
  - A gate that queued as small and became app under the lock (spec Design 3) runs under the 8 min cap, while its holder line said 5. The spec accepts this. `describeHoldCap`'s wording covers only a holder whose line can't be read.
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

    A gate holding main never moves.
  - **The ledger:**
    - `Hold.kind` gains `'app'`;
    - `moved: { reason, at } | null`;
    - `mainHolder`: what `tryGateLock` gave an app gate, as `'free'`, `'full'`, `'not-full'`, `'no-full-field'`, `'unknown'`, `'gone'` or `'error'`; `null` for any other gate or a cold one. It lets Task 8 measure the app gates that waited in main's line.

- [ ] **Step 1: Write the failing tests:**
  - a `laneKind` table with the spec's ten rows (spec "Tests", `laneKind`);
  - an `appRoute` table with every input above, `{ error }` included;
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
    - a silent raw-socket holder (`'unknown'`) → lane;
    - cold caches → main;
    - a leave request → moves once, keeping its `queuedAt` (a later waiter on main ranks behind it);
    - an `'unreadable'` request → moves;
    - a confirmed cap → moves;
    - an unconfirmed cap → exit 1 without moving, even with a request present;
    - a stale request before a chain → deleted;
    - a request after a main chain → ignored;
    - a small-lane cap → today's exit and hint;
    - the moved gate's ledger line → `moved`, two holds and `mainHolder`.
- [ ] **Step 2: Run** the changed test files. Expected: FAIL.
- [ ] **Step 3: Implement** it.
- [ ] **Step 4: Run** them. Expected: PASS.
- [ ] **Step 5: Gate** (full). Expected: exit 0. Check the log by eye: this worktree's own gate is a full plan and must not take the lane.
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

- [ ] **Step 1: Make the edits.** Name the two lane caps (5 min small, 8 min app) and the "behind a full gate only" rule.
- [ ] **Step 2: Gate** (guarded plus docs) and run the claim-gate test by hand. Expected: both pass.
- [ ] **Step 3: Commit** `docs(gate): Describe app gates in the small lane`, then push.

### Task 8: The first week (no code)

**The start:**
- After Task 6's push, the controller records the push time in CT, and the day-8 date, in two places: the SDD progress ledger, and the gate-tiers memory note.
- If this session is still open, it also sets a one-time in-session reminder for day 8 at 15:10 CT. Otherwise the memory line is the reminder.

**The analysis:** on the eighth day, or later if fewer than 10 full gates have overlapped an app lane gate (spec Phase 8, up to a second week), a read-only analyst reads `gate-runs.jsonl` and its rotated copy. It reports:
- lane app holds, from the lane `Hold` entries;
- moves, by reason;
- caps, confirmed and not;
- app gates that waited in main's line, by `mainHolder`, with their waits;
- full gates' hold times with and without an overlapping app lane hold;
- failed full gates whose hold overlapped an app lane hold, against the week's other failed full gates.

**What the ledger can't show, and how the report handles it:**
- **The metric:** the spec asks for full gates' Vitest times. The ledger records holds, not stage times, so hold time is the measure. Vitest stage times come from saved gate logs where they exist, and the report says which numbers are which.
- **Time-limit failures:** each hold's `timeLimits` (Task 2b) lists them by project. The revert rule counts full gates whose main hold overlapped an app lane hold and has a `timeLimits` entry from the `spawn` or `scripts-spawn` project.
  - Other failure reasons come from saved logs where they exist, and are reported as "reason unknown" otherwise.
  - Gates from worktrees that predate Task 2b have no `timeLimits` field; the report counts them apart.
- **Worktrees the ledger can't see:** each worktree runs its own `review-gate.mjs`, so one branched before Task 1 writes no line. The analyst lists worktrees from `git worktree list` with no ledger line in the window, and reports every count as a floor.

**The result** goes to the owner with a recommendation: keep, keep with a lowered lane priority, or revert Task 6. The author proposes reverting at once if a full gate's spawn test fails on a time limit twice while an app lane gate overlapped it.
