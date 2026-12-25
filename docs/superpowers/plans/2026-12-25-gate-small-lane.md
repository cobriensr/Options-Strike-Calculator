# Small gates beside a full one: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a review gate whose plan is a few non-spawn tests run at once in a one-slot small lane beside the full gate, and refuse a second gate in a worktree that already has one.

**Architecture:** Three pipe names: the main gate lock (as today), the small lane, and one per worktree. Every gate first takes its worktree pipe once (refused at once when held), then queues for the lane or the main lock, which `acquireGateLock` serves alike with first-come order. A lane chain runs with `VITEST_MAX_WORKERS=1` and a 5 min hold cap. sync-deps takes the lane as well as the main lock around `npm ci`.

**Tech stack:** Node builtins only (`node:net` named pipes on Windows, abstract sockets on Linux), Vitest for the tests (`npm run test:scripts -- <file>`).

**Spec:** `docs/superpowers/specs/2026-12-23-gate-small-lane-design.md` (approved 2026-12-23, option 1, decisions 1–4). Read it with this plan: the plan argues from it.

**Worktree:** `.worktrees/gate-small-lane`, branch `feat/gate-small-lane`, cut from `origin/main` at `2f3892ff5`.

## What changed since the spec was written (code read 2026-12-25 at `2f3892ff5`)

- **The `app` tier is built** (gate-tiers Phase 3, pushed 12-24). The spec's Facts say it "was never built". An `app` plan now gets all nine stages from `stagesFor`, tsc, ESLint and Prettier among them, so `isSmallPlan` rejects it and decision 4 holds as written. Decision 4 said "until the `app` tier exists", and it now does. **Owner, 2026-12-25 ~14:20 CT: keep them out.** The lane is for test-only plans, and `app` plans stay in the main lock. It gets revisited once the lane is live and its real hold times are known.
- **First-come order is built** (pushed 12-25, `828853cee`). The holder line is `{pid,worktree,startedAt,queue:1}`, waiters send tickets, and a waiting line can end `; place k of n in line`. The lane gets this order for free: it is served by the same `acquireGateLock`. `holdCapMin` joins the holder line beside `queue` (spec, "First-come order").
- **Seven `RULES` tests are spawn tests, not two.** They are `nightly-push-window`, `pre-push`, `private-content.hook`, `flow-data-backfill`, `greek-nope-backfill.cli` and `vercel-build-file-set` (all under `scripts/_lib/`), plus `api/__tests__/vercel-ignore-command.test.ts`. That was checked against `SPAWN_TEST_FILES` (`vite.config.ts`) and `SCRIPTS_SPAWN_TEST_FILES` (`vitest.scripts.config.ts`). No `RULES` test is a folder filter.
- **A CLI test already runs a partial chain.** `review-gate.plan.cli.test.mjs`, 'runs the chain its plan builds, not review:steps…', uses a committed `scripts/review-gate.mjs` shim and a fake `vitest` on `PATH`. So the spec's "no existing CLI test runs a partial chain" is out of date, and the lane tests copy that fixture.
- **Two existing tests show what the worktree lock must keep.** In `review-gate.plan.cli.test.mjs`, `expectLockFree` runs a second gate in the same scratch repo. It does so while the first gate's process lingers after its run (`PRELOAD_LINGER_UNTIL`). That only passes if `runPlan` gives the worktree pipe back in its own `finally` and doesn't wait for the process to exit. Keep it passing.

## Global constraints

- **Pipe names**, each `<id>` being the first 12 hex of a sha1:
  - main lock: `strike-calc-review-gate-<id>`, unchanged;
  - lane: `strike-calc-review-gate-small-<id>`, with the main lock's `<id>`;
  - worktree: `strike-calc-review-gate-wt-<id>`, with `<id>` from `git rev-parse --absolute-git-dir` made as `gatePipeName` makes its own: `realpathSync.native`, lowercased on Windows, sha1.
  - Windows: `\\.\pipe\<name>`. Linux: `\0<name>`.
- **`SMALL_MAX_TEST_FILES` = 3.**
- **Lane worker cap:** `VITEST_MAX_WORKERS=1` in the chain's environment.
- **`SMALL_HOLD_CAP_MS` = 5 min.**
- **Lane wait cap:** `WAIT_CAP_MS` (120 min), shared with the main lock.
- **Worktree pipe: no wait.** A held pipe is refused at once.
  - **The blip is retried.** After `EADDRINUSE`, a connect that is refused (`ENOENT` or `ECONNREFUSED`), or a holder that hangs up before its line, is the handover blip. The gate tries the `listen` again after `RETRY_MS`.
  - **The third blip in a row refuses**, naming an unknown holder. That is `REFUSALS_BEFORE_ANNOUNCING` (3) blips, so the `listen` is tried at most 3 times.
  - **Departure:** the spec says "up to 3 times" beside the constant. The plan counts blips, as the constant does in `acquireGateLock`.
- **The refusal as printed:** `review-gate run failed: another gate holds this worktree (pid <pid>, since <HH:MM> CT, queued or running); let it finish, then run npm run review again`. For an unknown holder, `(an unknown holder, queued or running)` takes the place of the brackets.
- **A lane waiter's line:** `review-gate: waiting for the gate (small lane) in <worktree> (pid …, running … min)`, plus the first-come suffix when it has a place.
- **A hold-cap line** still starts `review-gate: the chain hit the`.
- **Order:** the worktree pipe comes first, then the lane or the main lock. A lane gate whose new plan is no longer small gives the lane back before it queues for the main lock.
- **One plan line per run,** printed under the lock that runs the chain.
- **Builtins only** in `gate-plan.mjs`, `gate-lock.mjs`, `scripts/review-gate.mjs` and `sync-deps.mjs`: the pre-commit hook loads them where there's no `node_modules`.
- **The owner's decisions (spec, "Decisions"):** option 1; a busy worktree's second gate is refused; first-come order has its own spec (already built); no tsc, ESLint or Prettier in the lane.
- **Tests run on Windows pipes and on Linux CI.** Never assert how fast a teardown is. Set in-between socket states inside one event (`prependListener`). Cap fake-clock advances below any grace.
- **CPU (owner rule):** no synthetic load, and one heavy command at a time. Every commit here runs the full gate, because the gate's own tooling is `global`.

## Review focus

These are the failure modes most likely to bite that no spec test names. Each line has its test in the task named.

1. **A refused gate must touch nothing of the running gate's.** It writes no marker, plan record, `coverage/` or `.cache/`, because the refusal comes before `clear()` and `writePlanRecord`. Task 1 pins it: the files are byte-identical after a refused nothing-to-check run.
2. **The worktree pipe goes back when the run ends, not when the process exits.** A gate whose process lingers must not refuse the next gate in its worktree. Task 1 extends `expectLockFree`.
3. **A holder line from older code has no `holdCapMin`.** Only the main lock ever had such a holder, so the give-up message quotes 75 min for it, never "undefined min". Task 2.
4. **The holder's line can arrive in two chunks, or run past `MAX_LINE_LENGTH`.** The worktree refusal reads it the way `acquireGateLock` does: a line split across writes is read whole, and an overlong one is an unknown holder. Task 1.
5. **`VITEST_MAX_WORKERS` can leak in from the environment.** If a test run or a shell has it set, a CLI test's child gate would inherit it, and the main-lane assertions would read a cap the gate never set. So `gateEnv` drops it. Task 4.

---

## Phase 1: the worktree lock

### Task 1: Refuse a second gate in a worktree that has one

**Files:**

- Modify: `scripts/_lib/gate-lock.mjs` (a shared name maker, `worktreePipeName`, `takeWorktreeLock`, `WORKTREE_BUSY`)
- Modify: `scripts/review-gate.mjs` (`runPlan` takes the worktree pipe first)
- Modify: `scripts/_lib/review-gate.fixtures.mjs` (`startHolder` takes an optional pipe name)
- Test: `scripts/_lib/gate-lock.test.mjs`, `scripts/_lib/review-gate.cli.test.mjs`, `scripts/_lib/review-gate.plan.cli.test.mjs`, `scripts/_lib/review-summary.test.mjs`
- Docs: `.claude/agents/implementer.md`, `db-migration-specialist.md`, `build-error-resolver.md`, `code-reviewer.md`, each with the agent line below

**Interfaces:**

- Produces in `gate-lock.mjs`:
  - `WORKTREE_PIPE_PREFIX = 'strike-calc-review-gate-wt-'`;
  - `worktreePipeName(rawGitDir: string, cwd: string): string`;
  - `takeWorktreeLock({ pipeName: string, holder: { worktree: string } }): Promise<{ release: () => Promise<void> }>`;
  - `WORKTREE_BUSY = 'review-gate: another gate holds this worktree'`.
- `gatePipeName` keeps its signature and output. It and `worktreePipeName` share one private maker that takes the prefix, so the realpath, lowercasing, sha1 and platform wrapper live in one place.

- [ ] **Step 1: Write the failing tests in `gate-lock.test.mjs`.** Add `describe('worktreePipeName')`, beside `describe('gatePipeName')`, using its scratch-git helpers:
  - 'is the same from the worktree root and from a subfolder, and differs in another worktree': run `git rev-parse --absolute-git-dir` in each place and feed the output in;
  - 'differs from gatePipeName in a lone checkout, where the git dir and the common dir are one folder';
  - 'is the same from f: and F: working directories': Windows only (`it.runIf(process.platform === 'win32')`), with the drive letter's case flipped in both arguments;
  - 'starts with strike-calc-review-gate-wt- and has the platform form': `\\.\pipe\` on Windows, a leading NUL on Linux.

  Add `describe('takeWorktreeLock')`:
  - 'resolves on a free name and serves the holder line, then frees the name on release';
  - 'refuses at once when another process holds the name, naming its pid and since when': the holder is a fake server that writes `{"pid":4321,"worktree":"fake-wt","startedAt":<Date.UTC(2026, 11, 25, 21, 7)>,"queue":1}\n`. The rejection message is exactly `` `${WORKTREE_BUSY} (pid 4321, since 15:07 CT, queued or running); let it finish, then run npm run review again` ``. It comes with no `listen` retry, and it must arrive well inside the test timeout; assert on arrival, not on how long teardown takes;
  - 'reads a holder line that arrives in two writes': split it mid-JSON (Review Focus 4);
  - 'refuses, naming an unknown holder, for a line that is not a holder line or runs past MAX_LINE_LENGTH';
  - 'refuses, naming an unknown holder, when the holder says nothing for HANDSHAKE_MS': use fake timers, as the existing handshake tests do;
  - 'tries the listen again after a refused connect, and takes the name when it frees': `listen` is mocked to `EADDRINUSE` once and nothing is there to connect to, then a real listen follows. It resolves;
  - 'tries the listen again when the holder hangs up before its line': a fake server that ends each connection without writing, for the first connect only. Then the name frees and the listen resolves;
  - 'refuses, naming an unknown holder, on the third blip in a row': `listen` mocked to `EADDRINUSE` every time, with nothing to connect to. The `listen` runs exactly `REFUSALS_BEFORE_ANNOUNCING` (3) times;
  - 'fails closed on a listen error other than EADDRINUSE': `EACCES` rejects with a message naming the code, and nothing connects.

- [ ] **Step 2: Run it and watch it fail.** `npm run test:scripts -- scripts/_lib/gate-lock.test.mjs`. Expected: FAIL, because `worktreePipeName` and `takeWorktreeLock` are not exported.

- [ ] **Step 3: Implement it in `gate-lock.mjs`.**
  - `takeWorktreeLock` listens once. On a win it resolves `hold(server, pipeName, holder)`, so the worktree pipe serves the same holder line as the main lock.
  - On `EADDRINUSE` it connects and reads the first line as `acquireGateLock` does: utf8, joined until `\n`, capped at `MAX_LINE_LENGTH`. It parses that line with `parseHolder` and rejects with the refusal.
  - A blip (a refused connect, or a holder that hangs up before its line) is retried as Global Constraints says. Anything else rejects at once: `review-gate: cannot take the worktree lock <shown name>: <code>`.
  - The time is the holder's `startedAt` as `HH:MM` on a 24-hour clock in `America/Chicago` (`Intl.DateTimeFormat`).
  - The R6 notes go in the function's doc comment. There is no renew and no TTL, because the OS frees the name when the process dies. It never waits. It fails closed.

- [ ] **Step 4: Run it and watch it pass.** Same command. Expected: PASS.

- [ ] **Step 5: Write the failing CLI tests.**
  - `startHolder(repo, worktree, pipeName = gatePipeName('.git', repo))` in the fixtures, so a test can hold any of the three names.
  - In `review-gate.cli.test.mjs`:
    - 'refuses a second gate in a worktree whose pipe another gate holds, at once, with the gate lock free': exit 1, and stderr has `review-gate run failed: another gate holds this worktree (pid <holder pid>, since `. `ran.txt` is never written, and the stderr has no `waiting for the gate`;
    - 'refuses a nothing-to-check run there too, and leaves the marker and plan record as they were': write the marker and the plan record first, and compare their bytes after (Review Focus 1);
    - 'does not refuse a gate in another worktree of the same repository': hold worktree A's pipe, and the gate in linked worktree B runs and seals;
    - 'holds the worktree pipe for the whole chain': extend 'holds the lock for the whole chain, as the worktree it runs in' so that, while the chain runs, a connect to the worktree pipe reads this gate's holder line;
    - 'fails closed when the worktree pipe cannot be taken': a `--require` preload makes `net.Server.prototype.listen` fail with `EACCES` for a name containing `-wt-`. Exit 1, `review-gate run failed: cannot take the worktree lock`, and the chain never runs.
  - In `review-gate.plan.cli.test.mjs`, 'seals without the chain when the changes it waited behind leave nothing to check, and gives the lock back' stays as it is, as a kept guard (Review Focus 2). Its `expectLockFree` runs the next gate in the same repo while the waiter's process lingers. It passes today, and it fails once the worktree pipe is held until the process exits. It is not a new test, so it isn't expected to fail in Step 6.
  - In `review-summary.test.mjs`: 'fails the gate lock with the refusal when another gate holds the worktree'. The log ends in the refusal line, and the gate lock is `fail` with that line as the detail. `GATE_RUN_FAILED` should already read it, so this may pass at once. Keep it as a guard either way, and say which in the report.

- [ ] **Step 6: Run them and watch them fail.** `npm run test:scripts -- scripts/_lib/review-gate.cli.test.mjs scripts/_lib/review-gate.plan.cli.test.mjs scripts/_lib/review-summary.test.mjs`. Expected: the new CLI tests FAIL, and the rest PASS, the two guards included.

- [ ] **Step 7: Take the worktree pipe in `runPlan`.**
  - After `readScripts()` and the `git rev-parse` calls, with `--absolute-git-dir` added, `runPlan` awaits `takeWorktreeLock({ pipeName: worktreePipeName(gitDir, process.cwd()), holder: { worktree } })` before `currentPlan`.
  - Everything after it sits in a `try` whose `finally` calls `await releaseLock(worktreeLock)`. That includes `sealWithoutChain`, the main lock and `runGate`.
  - Update the header comment of `scripts/review-gate.mjs`, the `run` paragraph, and `runPlan`'s doc comment: step 0 takes the worktree pipe, plus the order rule.

- [ ] **Step 8: Run them and watch them pass.** Same command as Step 6. Expected: PASS, the existing tests too.

- [ ] **Step 9: Add the agent line.**
  - In `implementer.md`, `db-migration-specialist.md` and `build-error-resolver.md`, add this after each one's "Don't stop a queued gate" sentence: "A run that ends with `review-gate run failed: another gate holds this worktree` isn't a code failure: another gate already runs or waits in this worktree. Poll that gate's log as usual, and once it has ended, run `npm run review` again. Never stop another gate's process, your own earlier one included."
  - In `code-reviewer.md`, the line that names `gave up after waiting` and `the chain hit the` also names `another gate holds this worktree` as not a code failure.

- [ ] **Step 10: Verify.** Run `npm run review` from PowerShell at `F:\`. Expected: a full plan, sealed.

- [ ] **Step 11: Commit.** Stage the files above by path. Use the message `feat(gate): Refuse a second gate in a worktree that already has one`.

**Phase 1 lands here.** It goes through task review, then the push, under the disjoint-rebase rule. Then tell the peer sessions: let a queued or running gate finish before you merge main into its worktree (spec, "Rollout").

---

## Phase 2: the small lane

**Ordering rule (spec, Phase 2).** The lane goes live in Task 4 and no earlier. Tasks 2 and 3 add pieces that nothing calls with a lane yet, and Task 3 makes sync-deps take the lane before any gate uses it. Phase 2 pushes once, after Task 4.

### Task 2: The lane's pieces: what is small, the lane pipe, and the holder's cap

**Files:**

- Modify: `scripts/_lib/gate-plan.mjs`: `SMALL_MAX_TEST_FILES`, `SPAWN_RULE_TESTS`, `isSmallPlan`, `laneOf`, and a header line saying it now also imports `gate-lock.mjs`
- Modify: `scripts/_lib/gate-lock.mjs`: `LANE_PIPE_PREFIX`, `MAIN_PIPE_PREFIX`, `lanePipeName`, `SMALL_HOLD_CAP_MS`, `holdCapMin`, a `label` option, and `onCap`
- Test: `scripts/_lib/gate-plan.test.mjs`, `scripts/_lib/gate-lock.test.mjs`

**Interfaces:**

- Produces in `gate-lock.mjs`:
  - `MAIN_PIPE_PREFIX = 'strike-calc-review-gate-'`;
  - `LANE_PIPE_PREFIX = 'strike-calc-review-gate-small-'`;
  - `lanePipeName(rawCommonDir: string, cwd: string): string`, with the same id as `gatePipeName`;
  - `SMALL_HOLD_CAP_MS = 5 * 60_000`;
  - `acquireGateLock({ pipeName, holder: { worktree, holdCapMin? }, onWait, label = '' })`.
- Produces in `gate-plan.mjs`:
  - `SMALL_MAX_TEST_FILES = 3`;
  - `SPAWN_RULE_TESTS`: a frozen, sorted list of the seven `RULES` tests above;
  - `isSmallPlan(plan: Plan): boolean`;
  - `laneOf(pipeName: string): Lane`.
- The `Lane` type: `{ lane: 'main' | 'small', label: string, holdCapMs: number, env: Record<string, string>, capHint: string, line: string }`.
  - **Main:** `{ lane: 'main', label: '', holdCapMs: HOLD_CAP_MS, env: {}, capHint: '', line: '' }`.
  - **Small:**
    - `lane: 'small'`, `label: 'small lane'`, `holdCapMs: SMALL_HOLD_CAP_MS`, `env: { VITEST_MAX_WORKERS: '1' }`;
    - `capHint: 'A small-lane gate should take seconds: a test hung, or isSmallPlan let through a plan that is not small. Report to the owner.'`;
    - `line: 'review-gate: running in the small lane: Vitest on 1 worker, 5 min hold cap'`.
  - Any other name throws, the worktree pipe's included, so a chain never runs under a lane that was guessed.

- [ ] **Step 1: Write the failing tests in `gate-plan.test.mjs`.**
  - `describe('isSmallPlan')` is a table over `buildPlan({ paths, full: false, ci: false })`. Each row first asserts the areas and the `extraTests` count it expects, so a later `RULES` change shows there and not as a wrong verdict:

    | Paths                                                                                                                           | Areas               | Tests | Small |
    | ------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ----- | ----- |
    | `ml/src/pin_analysis.py`                                                                                                        | guarded             | 1     | yes   |
    | `.github/workflows/ci.yml`                                                                                                      | guarded             | 2     | yes   |
    | `ml/src/pin_analysis.py`, `ml/src/utils/__init__.py`, `ml/src/options_features/calendar.py`, `docs/notes.md`, `ml/src/other.py` | guarded+docs+python | 3     | yes   |
    | the first three of those, plus `ml/src/takeit/export_model.py`                                                                  | guarded             | 4     | no    |
    | `nightly/src/constants.py` (a spawn test)                                                                                       | guarded             | 1     | no    |
    | `ml/src/pin_analysis.py`, `nightly/src/constants.py`                                                                            | guarded             | 2     | no    |
    | `scripts/foo.mjs` (lint stages and a folder filter)                                                                             | scripts             | 1     | no    |
    | `src/App.tsx` (all nine stages)                                                                                                 | app                 |       | no    |
    | `package.json`                                                                                                                  | full                |       | no    |
    | `docs/notes.md` (nothing to check, harmless: spec, Design 7)                                                                    | docs                | 0     | yes   |

    Add one hand-made row: a `guarded` plan whose `extraTests` is `['scripts/_lib/']` with `vitest: ['scripts-vitest']`. It is not small, because it is a folder filter.

  - 'SPAWN_RULE_TESTS holds exactly the RULES tests that SPAWN_TEST_FILES or SCRIPTS_SPAWN_TEST_FILES list': import both lists as `spawn-test-group.test.mjs` does. Every entry is a `RULES` test, and every `RULES` test in either list is an entry.
  - `describe('laneOf')` is a table of literal names only. `gate-plan.test.mjs` starts no child process today, and must not start one: the scratch-git helpers would make it a spawn test that `spawn-test-group.test.mjs` fails.
    - `\0strike-calc-review-gate-small-0123456789ab` and `\\.\pipe\strike-calc-review-gate-small-0123456789ab` give the small `Lane`, exactly (`toEqual`);
    - `\0strike-calc-review-gate-0123456789ab` and `\\.\pipe\strike-calc-review-gate-0123456789ab` give the main `Lane`, exactly;
    - `\\.\pipe\strike-calc-review-gate-wt-0123456789ab` throws, and so do `\\.\pipe\something-else` and a 12-character id that isn't hex;
    - main stays main whatever plan the gate now has (a plan that shrank to small under the main lock), which is the point of reading the lock and not the plan. The test says this in its name; `laneOf` has no plan argument to give it.
  - The round trip through the real name makers is in `gate-lock.test.mjs`, which already makes scratch repos (Step 2).

- [ ] **Step 2: Write the failing tests in `gate-lock.test.mjs`.**
  - `describe('lanePipeName')`:
    - its prefix is `LANE_PIPE_PREFIX`, its 12-hex id equals `gatePipeName`'s, and the two names differ;
    - it has the platform form;
    - the round trip: `laneOf(gatePipeName('.git', repo))` is the main `Lane`, `laneOf(lanePipeName('.git', repo))` the small one, and `laneOf(worktreePipeName(gitDir, repo))` throws.
  - 'the lane and the gate lock can be held at once by two processes': a `holderArgv` child holds the main name, and `acquireGateLock` on the lane name resolves in the test.
  - 'two lane waiters: one takes the lane per release'.
  - 'the holder line carries holdCapMin when the holder names one, and leaves it out when not'.
  - The waiting line and the give-up message, all using the existing fake-clock wait-cap pattern:
    - with `label: 'small lane'`, the line is `review-gate: waiting for the gate (small lane) in fake-wt (pid 4321, running 0 min)`, and the give-up message says `for the gate (small lane) in fake-wt`;
    - the give-up message quotes the holder's own cap: a holder line with `"holdCapMin":5` gives `The hold cap ends a hung holder at 5 min`;
    - a holder line with no `holdCapMin` gives 75 min (Review Focus 3);
    - an unknown holder gives `The hold cap ends a hung holder at 75 min, or 5 min in the small lane, so a long wait is queue, not a hang.`;
    - a cap that falls during a hold-back, after the holder left, names an unknown holder and both caps, not the gate that left. This fixes the item parked at the first-come final review. Update the test that pins the old naming.

- [ ] **Step 3: Run them and watch them fail.** `npm run test:scripts -- scripts/_lib/gate-plan.test.mjs scripts/_lib/gate-lock.test.mjs`. Expected: FAIL on the missing exports.

- [ ] **Step 4: Implement it.**
  - **`isSmallPlan(plan)`** is true when all of these hold:
    - the plan is not full;
    - `stagesFor(plan)` holds only `VITEST_STAGES` ids and `seal`;
    - `extraTests` has at most `SMALL_MAX_TEST_FILES` entries;
    - none of them ends in `/`;
    - none is in `SPAWN_RULE_TESTS`.
  - **`laneOf`** strips the platform wrapper and matches the prefix plus 12 hex.
  - **`parseHolder`** returns `{ holder, queue, holdCapMin }`. `holdCapMin` is the line's value when it is a positive integer, and null otherwise. It is kept out of `GateHolder`, so `onWait`'s `holder` keeps today's shape.
  - **`hold()`** writes `holdCapMin` only when the holder gives one.
  - **The parked doc wrap.** Rewrap the ragged lines in `acquireGateLock`'s "The turn" bullet.
  - **The header.** Update `gate-lock.mjs`'s: a main lock that one full gate holds at a time, a one-slot lane beside it, and a pipe per worktree. Cite this spec.

- [ ] **Step 5: Run them and watch them pass.** Same command. Expected: PASS.

- [ ] **Step 6: Verify, then commit.** Run `npm run review`. Commit with `feat(gate): Say which plans are small and name the small lane's pipe and caps`.

### Task 3: The runner's cap and environment, and sync-deps takes the lane

**Files:**

- Modify: `scripts/_lib/gate-runner.mjs`: the `runGate` arguments, `capMessage`, and `jointLock`
- Modify: `scripts/sync-deps.mjs`: `sync()` takes the lane after the main lock and passes the cap; header step 3
- Modify: `scripts/_lib/deps-sync.mjs`: the `syncFix` text says the sync queues on both gate locks
- Modify: `scripts/review-gate.mjs`: `runPlan`'s `runGate` call passes `holdCapMs: HOLD_CAP_MS`, a one-line change. Without it, the gate can't run its own chain once `holdCapMs` is required, and this task's own `npm run review` fails. Task 4 replaces it with the held lane's cap.
- Test: `scripts/_lib/gate-runner.test.mjs`, `scripts/_lib/sync-deps.test.mjs`, and `scripts/_lib/deps-sync.test.mjs`, which pins the `syncFix` text

**Interfaces:**

- Consumes from Task 2: `HOLD_CAP_MS`, `lanePipeName`, and `acquireGateLock`'s `label` and `holder.holdCapMin`.
- Produces:
  - `runGate({ stepsCmd, shell, lock, holdCapMs, env = {}, capHint = '' }): Promise<number>`. `holdCapMs` is required: anything but a positive finite number rejects before the spawn, and the lock is still released;
  - `jointLock(locks: { release: () => Promise<void> }[]): { release: () => Promise<void> }`. It frees each lock in order through `releaseLock`, so a release that fails is printed and the rest still run.

- [ ] **Step 1: Write the failing tests in `gate-runner.test.mjs`.** These run in-process with fake timers, like today's hold-cap tests. Existing calls gain `holdCapMs: HOLD_CAP_MS`.
  - 'kills at the cap it is given': with `holdCapMs: SMALL_HOLD_CAP_MS`, advancing `SMALL_HOLD_CAP_MS - 1` kills nothing, and the next ms kills. The cap line starts `review-gate: the chain hit the 5 min hold cap` and ends with the `capHint` given.
  - 'gives the chain the env it was given, on top of its own': the spawn's options have `env.VITEST_MAX_WORKERS === '1'` and keep `PATH` (whichever case the platform uses).
  - 'runs as today with sync-deps arguments': `holdCapMs: HOLD_CAP_MS` and no `env`. The spawn's env equals `{ ...process.env }`, and the cap line has no hint.
  - 'rejects a missing or bad holdCapMs before it spawns, and releases the lock': try `undefined`, `0` and `NaN`.
  - `describe('jointLock')`: it releases in the order given; when the first release throws, the error is printed (`could not release the gate lock`) and the second still runs; it resolves.

- [ ] **Step 2: Write the failing tests in `sync-deps.test.mjs`.** The fixture's fake `npm` also records who holds the lane name when it runs.
  - 'runs npm ci with both the gate lock and the small lane held, under the same holder name'.
  - 'waits while another gate holds the small lane, saying so, and runs npm ci once it is released': the output has `review-gate: waiting for the gate (small lane) in the test`, and there are no `npm` calls before the release.
  - 'gives up on the small lane after the wait cap, exits 1 and runs no npm': use the fast-wait-cap `--require` preload, the way `review-gate.cli.test.mjs` does. Put it on the sync's own command line, not in `NODE_OPTIONS`, so the `--install` child doesn't get it.
  - 'gives back both the gate lock and the small lane when the install passes, and when it fails, while its process is still up': a `--require` preload on the sync's own command line keeps the process up after its work until a file exists. That is `gatePreload`'s `PRELOAD_LINGER_UNTIL` idea, in `review-gate.plan.cli.test.mjs`. While the process lingers, the test takes both names. Only a release in code passes this: a `sync()` that handed `runGate` the main lock alone would hold the lane until the process exits. Run it on a fake `npm` that succeeds and on one that fails another way.

- [ ] **Step 3: Run them and watch them fail.** `npm run test:scripts -- scripts/_lib/gate-runner.test.mjs scripts/_lib/sync-deps.test.mjs scripts/_lib/deps-sync.test.mjs`. Expected: FAIL.

- [ ] **Step 4: Implement it.**
  - **`runChain`** takes `holdCapMs` and spawns with `env: { ...process.env, ...env }`.
  - **`capMessage`** quotes `holdCapMs` and adds `capHint` at the end of the line.
  - **The validation** goes inside the `try`, whose `finally` releases the lock.
  - **`sync()`:**
    - it takes the main lock as today, with `holdCapMin: 75`;
    - it then takes `lanePipeName(commonDir, root)` with `label: 'small lane'` and the same holder;
    - if the lane rejects, it releases the main lock and rethrows;
    - it calls `runGate` with `lock: jointLock([lane, main])` and `holdCapMs: HOLD_CAP_MS`.
  - **The comments** in `sync()` and the header state the order (main, then the lane; release the lane, then main) and why it can't deadlock (spec, Design 3).

- [ ] **Step 5: Run them and watch them pass.** Same command, then `npm run test:scripts -- scripts/_lib/review-gate.cli.test.mjs scripts/_lib/review-gate.plan.cli.test.mjs`, to confirm `runPlan`'s call still runs its chain. Expected: PASS.

- [ ] **Step 6: Verify, then commit.** Run `npm run review`. Commit with `feat(gate): Give the gate runner a cap and environment per call, and take the small lane around npm ci`.

### Task 4: `runPlan` takes the lane (the lane goes live)

**Files:**

- Modify: `scripts/review-gate.mjs`: `runPlan`, and the header and doc comments
- Modify: `scripts/_lib/review-gate.fixtures.mjs`: `DROPPED_ENV` gains `VITEST_MAX_WORKERS` (Review Focus 5)
- Test: `scripts/_lib/review-gate.plan.cli.test.mjs`, `scripts/_lib/review-gate.cli.test.mjs`, `scripts/_lib/review-summary.test.mjs`

**Interfaces:**

- Consumes:
  - from Task 1: `takeWorktreeLock`, `worktreePipeName`;
  - from Task 2: `isSmallPlan`, `laneOf`, `lanePipeName`, and `acquireGateLock`'s `label` and `holdCapMin`;
  - from Task 3: `runGate`'s `holdCapMs`, `env` and `capHint`.

- [ ] **Step 1: Write the failing CLI tests in `review-gate.plan.cli.test.mjs`.**
  - **The fixture.** Copy it from 'runs the chain its plan builds…': a committed `scripts/review-gate.mjs` shim, `RAN_MARKER_CHAIN`, and a fake `vitest` first on `PATH`. The fake appends `"$VITEST_MAX_WORKERS|$@"` to a trace file.
  - **The tests:**
    - 'runs a small plan in the small lane while another gate holds the gate lock, with Vitest on one worker':
      - a `startHolder` child holds the main name, and `ml/src/pin_analysis.py` changes;
      - the gate exits 0 and never waits;
      - stdout has `planLine('guarded', 1, mergeBase, ['vitest'])`, then the small `Lane`'s `line`;
      - the trace is `1|run api/__tests__/plot-analysis-prompts.test.ts`;
      - the holder child still holds the main name.
    - 'sends a guarded plan that names a spawn test to the gate lock, with the lane free': `nightly/src/constants.py` changes and a child holds the main name. The gate waits with `review-gate: waiting for the gate in holder-wt`, and never `(small lane)`.
    - 'waits for the lane behind another lane gate': a child holds the lane name as `holder-lane`. The waiting line is `review-gate: waiting for the gate (small lane) in holder-lane`, and the gate runs when the child goes.
    - 'moves a lane gate whose plan grew while it waited to the gate lock, prints one plan line, and leaves the lane free while it waits there':
      - child L holds the lane, child M holds the main lock, and `ml/src/pin_analysis.py` changes;
      - once the lane waiting line shows, `nightly/src/constants.py` changes too, and L is killed;
      - the gate prints `review-gate: waiting for the gate in holder-main`. Then a third child takes the lane name and reaches `held`: that is the deadlock order (spec, Design 3);
      - when M is killed, the gate exits 0;
      - stdout has exactly one `review-gate: plan ` line, `planLine('guarded', 2, mergeBase, ['vitest', 'scripts-vitest'])`, and no small-lane line;
      - both trace lines start `|`, with no worker cap.
    - 'gives up on the lane at the wait cap, exits 1, runs no chain, and frees its worktree': use the fast-wait-cap preload. A second gate in the same repo is then not refused.
  - **In `review-gate.cli.test.mjs`:**
    - 'leaves out an inherited VITEST_MAX_WORKERS, so a test run or shell that sets it does not cap a spawned gate': put it beside 'leaves out an inherited CI and npm_config_full' (Review Focus 5);
    - 'holds the lock for the whole chain, as the worktree it runs in' reads the main holder line with `toEqual({ pid, worktree, startedAt: expect.any(Number), queue: QUEUE_VERSION })`. The main holder now names its cap, so the expected line gains `holdCapMin: 75`.
  - **The existing tests** whose small plan used to wait on the main lock now run in the lane. Update their expectations, and name each change in the report.

- [ ] **Step 2: Write the failing tests in `review-summary.test.mjs`.** Use inline, made-up logs:
  - 'passes a small-lane gate's log and names the lane in the gate lock note':
    - the log has a `(small lane)` waiting line with a place, the `guarded [vitest]` plan line, the lane line, a passing Vitest run and the seal;
    - the gate lock is `pass` with the note `waited for the gate (small lane) in …`;
    - type-check, ESLint, Prettier and the other stages the plan leaves out are `skipped (not in this plan)`;
    - the lane line marks no stage failed.
  - If it passes before any change (the regexes may already read both lines), keep it as a guard, and note in the report that `review-summary.mjs` needed no change. The refusal's summary test is Task 1's.

- [ ] **Step 3: Run them and watch them fail.** `npm run test:scripts -- scripts/_lib/review-gate.plan.cli.test.mjs scripts/_lib/review-gate.cli.test.mjs scripts/_lib/review-summary.test.mjs`. Expected: the new CLI tests FAIL, and so do the `VITEST_MAX_WORKERS` and `holdCapMin: 75` cases.

- [ ] **Step 4: Implement `runPlan`.** Order matters here, so here is the algorithm. Names are as above.

  ```text
  scripts, commonDir, gitDir, worktree         (as today, plus --absolute-git-dir)
  worktreeLock = takeWorktreeLock(...)         (Task 1)
  try:
    early = currentPlan; nothing to check -> seal
    pipe = isSmallPlan(early.plan) ? lanePipeName : gatePipeName
    lock = acquire(pipe, label and holdCapMin from laneOf(pipe))
    try:
      planned = currentPlan; nothing to check -> seal
      if laneOf(pipe).lane is 'small' and not isSmallPlan(planned.plan):
        releaseLock(lock); lock = null           (the lane goes back BEFORE the main queue)
        pipe = gatePipeName; lock = acquire(pipe, main label and cap)
        planned = currentPlan; nothing to check -> seal
      lane = laneOf(pipe)                        (the lock held, never the plan)
      print planned.line; if lane.line, print lane.line
      chainFor, caches, coverage/, writePlanRecord   (as today)
      runGate({ ..., lock, holdCapMs, env, capHint from lane })
    finally: release lock unless it is null or was handed to runGate
  finally: releaseLock(worktreeLock)
  ```

  - **Two wait caps after a move.** Each `acquireGateLock` call has its own 120 min cap, so a gate that moves can wait on the lane, then up to 120 min on the main lock, then hold for 75. Lane waits are seconds, or one `npm ci` at worst, so that's at most a few minutes past the agents' 200 min poll bound, and only for a rare move. It is accepted, not built around: carrying the rest of the wait budget into the second call would add an option to `acquireGateLock` for one call site.

  Update the header's `run` paragraph and `runPlan`'s doc comment: the lane, the move, the one plan line, and the R6 order.

- [ ] **Step 5: Run them and watch them pass.** Same command as Step 3. Expected: PASS.

- [ ] **Step 6: Verify, then commit.** Run `npm run review`. Commit with `feat(gate): Run small plans in a one-slot lane beside the full gate`.

**Phase 2 lands here.** It goes through task review, then one push of Tasks 2–4. Then, in this order:

1. **Check that the post-push hook fast-forwarded the main folder:** `git -C F:/dev/strike-calculator log -1` against the pushed tip, and the hook's lines in `.claude/main-ff.log`. Until it has, the main folder's sync-deps is old code that doesn't take the lane.
2. **If the hook skipped it** (it does when the main folder has dirty tracked files, from other sessions), don't touch their files. Wait until `git -C F:/dev/strike-calculator status --porcelain --untracked-files=no` is empty. Then fast-forward the main folder by hand (`git -C F:/dev/strike-calculator merge --ff-only origin/main`), and start the sync as the hook would: `node scripts/sync-deps.mjs --detach --log .claude/main-ff.log`, from the main folder. If the merge refuses (the main folder has commits of its own, or an untracked file in the way), stop and tell the owner. Never stash, reset or clean there.
3. **Only then tell the peer sessions to rebase onto main** before their next gate. A peer that rebases first could run lane gates beside an old sync-deps's `npm ci`, the case spec Design 3 exists to stop.

### Task 5: Check the lane's worker cap on a real run (controller, no code)

This is spec Design 4's one-time check. It runs after the Phase 2 push, in this worktree once it is level with `origin/main`, so the gate's plan is not full. There's no throwaway worktree to make and remove.

**What it counts.** A one-file run starts one worker whether or not the cap is set. Vitest's pool starts runners on demand, at most `min(maxWorkers, files)` (`node_modules/vitest/dist/chunks/cli-api*.js`). And with `isolate` on, each file gets a fresh fork, so the number of forks started says nothing either. The check is therefore the most worker processes alive at once, on a three-file plan.

- [ ] **Step 1: Make a three-file small plan.** In this worktree, level with `origin/main`, add one comment line to each of `ml/src/pin_analysis.py`, `ml/src/utils/__init__.py` and `ml/src/options_features/calendar.py`. Don't commit them. The plan is `guarded [vitest]` with three app tests: `plot-analysis-prompts`, `ml-findings-merge-pglite` and `fomc-schedule` (Task 2's table, row 3).
- [ ] **Step 2: Write the preload.** It goes in the scratchpad, outside the repo, and appends `pid ppid start argv` for every Node process that loads it, plus each one's end time on exit.
- [ ] **Step 3: Run the real gate.** From PowerShell at `F:\`, run `npm run review` with `NODE_OPTIONS=--require <preload>`. Expected:
  - the plan line `guarded [vitest]` with 3 tests;
  - the small-lane line;
  - a seal;
  - from the preload's times, at most **1** Vitest worker alive at once. A worker is a Node process whose parent is the Vitest main process.
- [ ] **Step 4: Run the control.** Run `npx vitest run` on the same three files with the same preload and no `VITEST_MAX_WORKERS`. Expect more than 1 alive at once, up to 3, which shows what the cap changed. If the control also peaks at 1, the check proves nothing: say so in the As built and leave it unconfirmed.
- [ ] **Step 5: Clean up and keep the numbers.** Undo the three comment lines with Edit, and check that `git status --short` lists none of the three files. Then delete the preload and its log from the scratchpad. Keep both peaks and the gate's lock-to-seal time for Task 6's As built.

---

## Phase 3: the docs

### Task 6: Say what the lane and the worktree lock do

**Files:**

- `CLAUDE.md`, the "Commit gate" bullet on one gate at a time
- `scripts/README.md`: the `review-gate.mjs` entry under "Build and review", and the `sync-deps.mjs` entry ("under the machine-wide gate lock")
- `.claude/agents/implementer.md`, `db-migration-specialist.md`, `build-error-resolver.md` and `code-reviewer.md`, wherever they say the gate waits behind another gate or takes "the machine-wide gate lock"
- `docs/superpowers/specs/gate-lock-2026-11-21.md`: a pointer to the small-lane spec
- `docs/superpowers/specs/2026-12-23-gate-small-lane-design.md`: an "As built" section, and a Status line

- [ ] **Step 1: Edit `CLAUDE.md`.** The bullet "One gate runs at a time across every worktree and session, in the order they queued, so yours may wait its turn." says instead:
  - one full gate at a time, in the order they queued;
  - a gate whose plan is a few non-spawn tests runs at once in a small lane beside it;
  - a second gate in a busy worktree is refused.

  The 120 min give-up and "never stop another session's process" stay.

- [ ] **Step 2: Edit the README and the agents.**
  - In `scripts/README.md`, update the two entries.
  - In `build-error-resolver.md`, fix the cap line: `review-gate: gave up after waiting` becomes `review-gate run failed: gave up after waiting` (spec, "Found along the way").
  - In the four agents, a small plan waits only behind another small one. The 200 min poll bound is unchanged.
- [ ] **Step 3: Edit the specs.**
  - In `gate-lock-2026-11-21.md`, add a pointer under decision 3's "Revisited" bullet, or under Goal: the lane and the worktree pipe, with the spec's path.
  - In the small-lane spec, add the "As built" section:
    - the commits;
    - the departures, starting with the seven spawn tests and the `app`-tier note;
    - the existing tests that changed;
    - Task 5's counts and the first lane holds;
    - what's still to do.
  - The Status line gains "Built 2026-12-xx".
- [ ] **Step 4: Check the formatting by hand.** Run `npx prettier --check` on each changed `.md`. A `git commit -- <paths>` skips format-staged, so nothing else checks it.
- [ ] **Step 5: Verify, then commit.** `scripts/README.md` is `guarded`, so run `npm run review` (its plan runs `private-content.hook.test.mjs`, a spawn test, in the main lock). Commit with `docs(gate): Say how the small lane and the worktree lock change the gate's turns`, then push.

---

## Review status

**Review 1 (2026-12-25): revise, with one blocker and 13 findings. The author settled all of them but one, which is the owner's.**

- **The blocker.** Task 3 made `holdCapMs` required, but `runPlan` didn't pass it until Task 4, so Task 3's own gate couldn't run. Task 3 now passes `HOLD_CAP_MS` from `runPlan` too.
- **Task 5** counts the most workers alive at once on a three-file plan, with a control on the same files. A one-file run starts one worker either way, and with `isolate` on, forks are started per file. It now runs in this worktree, so there's no throwaway to remove.
- **Task 4:**
  - names the existing holder-line test that `holdCapMin: 75` breaks;
  - adds the `gateEnv` test for `VITEST_MAX_WORKERS`;
  - guards against releasing a null lock;
  - accepts the two wait caps of a moved gate, with the reason.
- **Task 2's `laneOf` rows** use literal names, so `gate-plan.test.mjs` starts no child process. The round trip through the real name makers is in `gate-lock.test.mjs`.
- **sync-deps** now tests that both locks go back while the process is still up, as the spec asks.
- **The Phase 2 rollout** waits for the main folder's fast-forward before the peers are told to rebase, and says what to do when the hook skipped it.
- **The worktree pipe's retry rule** is one rule: blips, the third in a row refuses. The hang-up case has a test.
- **The refusal's summary test** moved into Task 1. The lingering-process check is called a kept guard.
- **The owner's finding.** Decision 4 said no lint stages in the lane until the `app` tier exists, and it now does. The owner kept them out on 2026-12-25 (see "What changed since the spec was written"). The owner approved the plan and said to start Task 1 the same day.
