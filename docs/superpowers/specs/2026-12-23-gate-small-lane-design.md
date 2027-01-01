# Small gates beside a full one (2026-12-23)

**Status:** APPROVED by the owner on 2026-12-23 at 19:07 CT: option 1, with every open question at its default (see "Decisions"). After two spec reviews, the most allowed. Built 2026-12-25: see "As built".

**First-come order:** the lane pipe gets the order that `2026-12-23-gate-first-come-design.md` builds, through `acquireGateLock`, which serves the main and lane pipes alike. The holder's `holdCapMin` (Design 5) joins `queue` in the holder line. "Facts" below (code read 12-23) describes the race that order replaces.

## Goal

Let a review gate whose plan is tiny run at once, beside a full gate, without bringing back the CPU overload that the machine-wide lock was built to stop.

## Why

- Every `npm run review` that has something to check waits for one machine-wide lock. `runPlan` in `scripts/review-gate.mjs` takes it with `acquireGateLock` from `scripts/_lib/gate-lock.mjs`. Only a plan with nothing to check (`isNothingToCheck`) skips it.
- On the evening of 12-23, two gates whose whole Vitest run was one file and under 1.5 s each waited about 47 minutes for it, behind full gates. Each then held the lock for about 2 seconds. The details are under "Measured".
- The lock's reason still holds (`gate-lock-2026-11-21.md`, "Goal"). A full gate runs about 15 Vitest workers on the 16-core box. On 11-21, two or three gates at once pinned the CPU for hours and failed gates on load timeouts. The owner's CPU-load rule in CLAUDE.md stands. This spec keeps that protection: never more than one full gate at a time.

## Facts (code read 2026-12-23 at HEAD `771828d73`)

### How a gate takes its turn

- `runPlan` plans first, with no lock (`currentPlan`). A plan with nothing to check seals at once. Any other plan calls `acquireGateLock` with the pipe name from `gatePipeName(commonDir, cwd)`, one name per repo. Under the lock it plans again, builds the chain (`chainFor`), deletes `coverage/`, writes the plan record (`writePlanRecord`) and hands the chain to `runGate` in `scripts/_lib/gate-runner.mjs`.
- **Holding the lock means listening on the pipe**, so the OS frees it when the holder exits.
- **Handover is a race, with no queue and no order.** When the holder releases, each waiter's connection closes, and each one calls `listen` at once (`connectToHolder`'s `gone` handler, then `tryListen`). The first `listen` to land wins. `FALLBACK_MS` (15 s) only covers a close event that never came. This was owner decision 3 on 11-22: "No first-come order; … Revisit if a gate loses twice in a row."
- **The 3-minute poll is the agents', not the lock's.** `implementer.md`, `db-migration-specialist.md` and `build-error-resolver.md` in `.claude/agents/` tell an agent to poll its gate log every 3 minutes while the log's last line is a waiting line. So an agent can learn up to 3 minutes late that its gate finished. The lock itself hands over in about a second.
- The caps: a waiter gives up after 120 min (`WAIT_CAP_MS`). A holder's chain is killed after 75 min (`HOLD_CAP_MS`, enforced by `runGate`).

### What each plan runs today

`buildPlan` in `scripts/_lib/gate-plan.mjs` makes the plan full for any `global`, `unknown` or `app` path, and for `--full`, `CI` or a git failure. **The `app` tier (Phase 3 of `2026-12-04-gate-tiers-design.md`) was never built.** The file's header says: "Phase 2 of the plan: any `app` path still gives the full plan." So any change under `src/` or `api/` runs the full gate.

| Plan                                                    | What it runs (`stagesFor`, `chainFor`)                                                                                                                                         | Vitest width                                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| full                                                    | `review:steps`: three tsc projects, ESLint, Prettier, `vite build`, the build-output check, the app Vitest run with coverage, the coverage floor, the scripts Vitest run, seal | Each run has two projects in turn: `spawn` at 6 workers, then `main` at 15 |
| `scripts` (with or without `docs`, `python`, `guarded`) | `type-check:scripts`, ESLint, Prettier, then every `scripts/_lib/` test (157–162 files)                                                                                        | 6, then 15                                                                 |
| `guarded` (with or without `docs`, `python`, `none`)    | Only the tests that `RULES` names for the changed files                                                                                                                        | One worker per file; the plans seen so far named 1–3 files                 |
| nothing to check                                        | The seal alone, with no lock                                                                                                                                                   | none                                                                       |

- **15 workers** is Vitest's run-mode default: `resolveMaxWorkers` returns `availableParallelism() - 1` when neither the project nor the root sets `maxWorkers` (`node_modules/vitest/dist/chunks/cli-api.B0Pz1_R7.js`). The `spawn` projects set 6 (`vite.config.ts`, `vitest.scripts.config.ts`).
- **A worker cap on the command line wouldn't reach the `spawn` project.** `resolveMaxWorkers` reads the project's own `maxWorkers` before the root's, and `maxWorkers` isn't among the CLI's project overrides, so a `--maxWorkers` flag loses to the `spawn` project's 6.
- **The environment variable `VITEST_MAX_WORKERS` does reach every project.** `TestProject._configureServer` calls `resolveConfig` once per project (`cli-api.B0Pz1_R7.js`). That function, imported from `coverage.DM_a_rWm.js`, sets `resolved.maxWorkers` from the variable after the project's own config has been merged, so it overrides the `spawn` project's 6 as well.
- **tsc, ESLint and Prettier each run as one process on one thread.** ESLint 10.4.1's `concurrency` option defaults to `"off"` (`node_modules/eslint/lib/options.js`), and the chain passes no `--concurrency`. `tsc --noEmit` and the Prettier CLI are single-threaded.
- **State a gate writes in its own worktree:**
  - the seal marker (`markerPath`: `git rev-parse --git-path review-gate.json`);
  - the plan record (`writePlanRecord`);
  - `coverage/`, which `runPlan` deletes before every chain;
  - `.cache/`, which `clearCaches` empties when `shouldClearCaches` says so.

  Today nothing but the machine-wide lock stops two gates in one worktree from overwriting each other's files. Once two gates can run at once, something else has to. It has happened before: on 11-05 a second `npm run review` started in the same worktree ran `review-gate clear` and wiped the first one's seal mid-run.

- **Shared across worktrees: `node_modules`, through the junction.**
  - **The main lock also guards the shared install.** After a push that changes `package-lock.json` fast-forwards the main folder, `scripts/sync-deps.mjs` takes the same lock, as holder `<root> (npm ci after a lockfile change)`, and runs `npm ci` under it through `runGate`. Its header says why: "Gates in every worktree share the install, so none may run while it is replaced." `.claude/main-ff.log` shows it running for real on 12-10. So `runGate` has a second caller.
  - **Vitest's results cache lives there too** (`node_modules/.vite/vitest/<hash>/results.json`, one file for every worktree and both configs). A torn read can't fail a run: `readFromCache` is called inside `try { … } catch {}` (`cli-api.B0Pz1_R7.js`). The worst case is a run whose files aren't ordered by their last durations.

## Measured (existing gate logs, no new load)

**Source.** 835 gate logs under `%TEMP%\claude`, in the sessions' `scratchpad` folders and the harness's `tasks\*.output` files, from 12-05 to 12-23. After dropping copies, 630 remain.

- The logs have no timestamps of their own. Times come from four places:
  - Vitest's `Start at` and `Duration` lines;
  - each log file's creation and last-write times. Creation time is wrong for a file name that was reused, so those logs are left out of any number that needs it;
  - the waiting lines, which print one a minute and name the holder and how many minutes it has held;
  - the holders' own logs.
- Logs written through PowerShell wrap some waiting lines, so the parser undercounts their waits. Waits below come from handover times, not from line counts.
- The parser is in `docs/tmp/gate-logs/` (gitignored, local only): `parse-gate-logs.mjs`, `summarize.mjs`, `stats.mjs`, and their output, `rows.jsonl`.

### Full gates

App and scripts run figures are the 101 sealed full gates since 12-20, which ran the current suite size. Pre-step figures are the gates since 12-05 that never waited and whose log file wasn't reused.

| Step                                                                                                                   | p50              | p90                | Worst   |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------ | ------- |
| Steps before Vitest (three tsc projects, ESLint, Prettier, `vite build`, build-output check), warm `.cache/` (n = 170) | 39 s             | 73 s               |         |
| The same, cold `.cache/`: a new worktree, or `--full` (n = 95)                                                         | 223 s            | 323 s              |         |
| App Vitest, 909–913 files                                                                                              | 227 s            | 291 s              | 1,062 s |
| Scripts Vitest, 157–162 files                                                                                          | 243 s            | 544 s              | 1,202 s |
| Whole hold with no wait, from log creation to seal (n = 54 since 12-20)                                                | 704 s (11.7 min) | 1,181 s (19.7 min) |         |

- **Busy workers.** Vitest's per-file times (transform, setup, import, tests, environment) are summed over all workers. Dividing that sum by wall time gives how many workers were busy on average. The app run's p50 is 11.9 (p10 11.1, p90 12.5). The scripts run's is 7.5.
  - This is an upper bound on CPU: it includes time a worker spends waiting on a child process or on disk.
  - The box has 16 logical CPUs.

### Small plans

| Plan                                                                     | Logs            | Vitest                   | Hold, from lock to seal                    |
| ------------------------------------------------------------------------ | --------------- | ------------------------ | ------------------------------------------ |
| `guarded`, one `api/` test file (9–253 tests)                            | about 20        | 0.3–1.5 s on one worker  | 3–5 s                                      |
| `guarded` naming a spawn test (`nightly-push-window.test.mjs`, 92 tests) | the 12-04 probe | 30 s                     | 35 s                                       |
| `scripts`                                                                | 28              | 157–162 files, 180–670 s | warm pre-steps plus Vitest: about 4–11 min |

### What tsc, ESLint and Prettier cost a small plan

The only plan short of full that runs them today is `scripts`. Measured from `scripts` plans with no wait, from log creation to the scripts Vitest's `Start at`:

- **Warm caches:** 11–13 s across five runs (12-21 to 12-23). That includes npm's start and the deps-sync check.
- **Cold caches:** 187 s at 05:59 CT on 12-23 (Prettier uncached, 34 s of it). About 10 minutes for `ci-guarded-filter`'s first gate at 18:13 CT on 12-22, a new worktree on a loaded box.
- **Per tool, cold and then warm** (`2026-12-04-gate-tiers-design.md`, "As built", Phase 1, all three tsc projects): tsc 47.7 s and 9.5 s, ESLint 170.7 s and 5.5 s, Prettier 41.3 s and 2.0 s.

Each tool is one thread, so beside a full gate it adds about one busy core. That costs the full gate little. What it does cost is time in the lane: 10–15 s warm and 3–10 min cold.

### The evening of 12-23, CT

Holders in lock order, from the holders' own logs and the waiting lines in the other gates' logs. Times marked ~ are good to about a minute.

| Lock taken | Released               | Holder (worktree)         | Plan                                       | Queued   | Waited      |
| ---------- | ---------------------- | ------------------------- | ------------------------------------------ | -------- | ----------- |
| ~16:14     | 16:33                  | `uw-stream-tier2`         | full (a scripts test failed)               |          |             |
| ~16:33     | 17:10                  | `pin-checkpoints-central` | full: app Vitest 1,062 s, scripts 1,043 s  |          |             |
| 17:10:00   | 17:10:01               | `takeit-json-model`       | `guarded`: 1 file, 35 tests, Vitest 0.46 s | ~16:23   | **~47 min** |
| ~17:10     | 17:29:49               | `net-flow-repair`         | full                                       |          |             |
| ~17:30     | 17:48:41               | `publish-claude-tooling`  | full                                       | 16:35    | ~55 min     |
| 17:48:43   | 17:48:45               | `research-ledger`         | `guarded`: 1 file, 9 tests, Vitest 1.4 s   | ~17:01   | **~47 min** |
| ~17:49     | 18:00:12               | `takeit-json-model`       | `guarded`+`scripts`: 1 + 162 files         | 17:12:49 | ~36 min     |
| ~18:00     | still running at 18:20 | `net-flow-repair`         | full                                       | 17:42    | ~18 min     |

- **Still waiting at 18:14:**
  - `uw-stream-tier2`'s second gate, queued at 16:34. It lost all six handovers after it queued, including one to a gate that queued 68 minutes after it. At 18:34:22 it gave up on the 120-minute wait cap without ever holding the lock (`review-gate run failed: gave up after waiting 120 min`).
  - `tt-probe`, queued at 17:24.
  - Two more, queued at 17:18 and 18:03.
- **The brief's figures.** The brief put the 35-test gate's wait at about 54 minutes. Its log has 47 one-minute waiting lines, from 16:23 to 17:10, so this spec uses 47. Six gates queued between 16:34 and 17:24, as the brief says.
- **The box was busy beyond the gates.** A 10-second sample at 18:17, all processes:
  - a Python process, 4.6 cores;
  - the owner's game client, 3.3 cores;
  - VS Code, about 1 core;
  - TypeScript servers, about 0.5 core each across several worktrees.

  That load, with no second gate, is what stretched `pin-checkpoints-central`'s full gate to 37 minutes.

## Options

### 1. A one-slot small lane beside the full gate (recommended)

- **How it works.** A second pipe holds the small lane. A plan that meets the "small" test (Design 1) takes the lane, not the main lock, and runs with Vitest capped at one worker.
  - One small gate runs at a time. Small gates queue only behind each other, a few seconds each.
  - The full gate's lock is untouched, so there is never more than one full gate.
  - A worktree lock keeps two gates out of the same worktree (Design 6).
  - `sync-deps` takes the lane as well as the main lock while it replaces the shared install (Design 3).
- **What it adds to the box:** Vitest's main process and one worker, for seconds. That is at most about two cores beside the full gate's 12–15 busy workers. Spawn tests stay out of the lane, because their process starts collapse once the CPU is full (Design 1).
- **On 12-23:** both one-file gates run when they're queued, so their waits go from about 47 minutes each to none. Nothing else changes: the full queue loses only their 2-second holds.
- **What it doesn't fix:** full gates still race with no order (`uw-stream-tier2`'s gate gave up after 120 minutes), and `scripts` plans still queue.
- **Size:** medium.
  - `gate-plan.mjs`;
  - `review-gate.mjs`;
  - `gate-lock.mjs`: the new pipe names, and the hold cap its give-up message quotes;
  - `gate-runner.mjs`: a hold cap and an environment per call;
  - `sync-deps.mjs`;
  - their tests, and the docs.

### 2. Shortest plan first, still one at a time

- **How it works.** The order is advisory. Each waiter tells the holder, over the connection it already opens, its plan's size and when it queued. On release, the holder names the next gate to every waiter before it closes; the others hold back their `listen` for about 2 s so the named one wins.
  - The rule: shortest plan first, then first come. An aging rule lets a gate that has waited past a set time (say 30 min) go first.
  - Only one gate holds at a time, and `listen` still decides who holds. If the named waiter is gone, or the holder dies, it is today's race.
- **What it adds to the box:** nothing.
- **On 12-23:** a small gate waits for the current holder to finish, then runs.
  - `takeit-json-model`'s 35-test gate: about 10 minutes (16:23 to 16:33), against 47.
  - `research-ledger`'s gate: about 9 minutes (17:01 to 17:10), against 47.
  - The 11-minute `guarded`+`scripts` gate would go ahead of the waiting full gates, delaying each of them by 11 minutes.
  - First come among equals would have ended `uw-stream-tier2`'s starvation.
- **Risk:** it is new handover logic in `gate-lock.mjs`, the gate's most carefully tested file. Without the aging rule, a steady run of small gates could hold a full gate back indefinitely.
- **Size:** medium.

### 3. Two gates at once, each at half width

- **How it works.** Two slots, as two pipe names a gate can take either of. Every gate's Vitest is capped at about 7 workers, with the `spawn` projects at 3.
- **What it adds to the box:**
  - The workers stay about the same: 2 × 7 ≈ 15 today.
  - But two gates' work outside the workers runs at once: three tsc projects, ESLint, `vite build`, coverage merging and Vitest's main process, each doubled.
  - So do two `spawn` groups. Process starts collapse once runnable threads outnumber cores (`gate-spawn-test-group-2026-11-19.md`, quoted in `vite.config.ts`'s `projects` comment): git `rev-parse` took 60 ms with 8 busy cores, 674 ms with 16 and 22.9 s with 48.
  - Overlapping gates is the 11-21 failure itself.
- **On 12-23:** four to six gates were queued, so both slots would mostly hold full gates, and a small gate would still wait for the sooner of two holds. Each full gate's Vitest runs longer: the app run averaged 11.9 busy workers and would get 7.
- **Risk:** it can't be shown safe without running two real gates at once on the owner's box. A synthetic run is ruled out by the CPU-load rule, and a real one fails real gates if the answer is no.
- **Size:** medium, plus that trial.

### Side by side

|                                 | 1. Small lane                                    | 2. Shortest first     | 3. Two half-width                        |
| ------------------------------- | ------------------------------------------------ | --------------------- | ---------------------------------------- |
| Most gates running at once      | 1 full + 1 small                                 | 1                     | 2 full                                   |
| Extra CPU beside a full gate    | about 2 cores, for seconds                       | none                  | a second gate's overhead, unmeasured     |
| A one-file gate on 12-23 waited | 0 min                                            | about 10 min          | the sooner of two holds                  |
| Full gates get an order         | no                                               | yes                   | no                                       |
| Can be checked without load     | yes: the lane adds seconds                       | yes                   | no: it needs a real two-gate trial       |
| New logic in the lock           | two new pipe names; sync-deps takes the lane too | the handover protocol | a second pipe name; sync-deps takes both |

## Recommendation

Option 1. It removes the worst waits, a 2-second check sitting behind 47 minutes of full gates, at a CPU cost that can be bounded: one capped worker for seconds. It leaves the full gate's protection exactly as it is.

It doesn't touch full-gate fairness. That is a separate question for the owner (open question 2), because decision 3's revisit trigger ("loses twice in a row") was hit six times over on 12-23.

## Design (Option 1)

1. **What "small" means:** `isSmallPlan(plan)` in `gate-plan.mjs`, pure and builtin-only like the rest of the file. A plan is small when all of these hold:
   - **It is not full.**
   - **`stagesFor(plan)` holds only Vitest stages and the seal.** That leaves out tsc, ESLint, Prettier, `vite build`, the build-output check and the coverage floor. Today every `guarded` plan without `scripts` passes this, and no `scripts` plan does.
     - Why no lint stages: by the measurements above, they would cost the full gate about one core, which is fine. But they would hold the lane for 10–15 s warm and 3–10 min cold. And no plan short of full runs them with few tests today: `scripts` runs 157 files or more.
     - Revisit when the `app` tier lands.
   - **`extraTests` names at most `SMALL_MAX_TEST_FILES` (3) files, and no folder filter.** The scripts tier's `scripts/_lib/` is a folder filter.
   - **None of those files is a spawn test.** The spawn tests are `SPAWN_TEST_FILES` in `vite.config.ts` and `SCRIPTS_SPAWN_TEST_FILES` in `vitest.scripts.config.ts`.
     - Today that keeps out `nightly-push-window.test.mjs` and `pre-push.test.mjs`. Beside a full gate, their child processes would start about 10 times slower (674 ms against 50 ms idle, per the spawn-group measurement).
     - `gate-plan.mjs` can't import those TS configs (no `node_modules`), so it keeps its own set of the `RULES` tests that are spawn tests. `gate-plan.test.mjs` fails when that set and the two config lists disagree about any `RULES` test.
2. **Three pipe names, each with its own prefix.** `gatePipeName` keeps the main lock's name as it is. Two new names sit beside it, each with a prefix of its own:
   - **the lane:** `strike-calc-review-gate-small-<id>`, with the same `<id>` as the main lock;
   - **the worktree:** `strike-calc-review-gate-wt-<id>`, with `<id>` from that worktree's `git rev-parse --absolute-git-dir`.

   - **How the worktree's `<id>` is made:** the same way `gatePipeName` makes the repo's: `realpathSync.native`, lowercased on Windows, then sha1. Otherwise a gate started from `f:` and one from `F:` would get two names, and both would run.
   - **Why the worktree pipe needs its own prefix:** in the main checkout (or any lone clone), `--absolute-git-dir` and `--git-common-dir` resolve to the same directory. On the same prefix they would hash to the main lock's own name: the gate would hold the worktree pipe, then wait on itself for the main lock for 120 minutes, with every full gate on the box queued behind it.

   `acquireGateLock` serves the main and lane pipes as it is. A small gate never takes the main lock, and a full gate never takes the lane.

3. **`sync-deps` takes the lane too.** `npm ci` replaces the `node_modules` every gate shares, so no lane gate may run during it, just as no full gate may today.
   - **Where.** `sync()` in `scripts/sync-deps.mjs` takes the main lock, as today, and then the lane pipe.
     - It hands `runGate` one lock whose `release` frees both, lane first. `runGate` takes a single `lock: { release }`.
     - `install()` is the `--install` child that `runGate` starts. It still takes no lock: its header says it "assumes the caller holds the gate lock".
     - Tests cover the release on both paths, install passed and install failed.
   - **No deadlock.** sync-deps takes main, then the lane. A lane gate holds only the lane while it runs, and gives the lane back before it ever queues for the main lock (Design 7). So nothing holds the lane while waiting for main.
   - **What it prevents:** a lane gate's Vitest loading from a half-removed install, which fails on a missing module or in the deps-sync `globalSetup`. Worse, on Windows its open native `.node` files could make `npm ci` fail with EPERM or EBUSY, which sends sync-deps into its sweep-and-move path. VS Code holding a `.node` file causes the same EPERM today.
4. **The lane's worker cap.** Its chain runs with `VITEST_MAX_WORKERS=1` in the environment. It reaches every project, `spawn` included (Facts).
   - `runGate` takes it as an `env` argument.
   - Phase 2 confirms it once, on a real one-file lane run, by checking that only one fork worker starts.
5. **The lane's hold cap:** `SMALL_HOLD_CAP_MS`, 5 min.
   - **What it's measured against.** Small holds took 3–5 s, but always with no other gate running. A lane gate runs beside a full gate, and its path makes about 20 process starts: npm, the prereview check, two rounds of git for `currentPlan`, `clear`, Vitest, and the seal's `git add -A`, `write-tree` and `rev-parse`. At 674 ms or more per start with 16 cores busy, that's tens of seconds, still well under 5 minutes. The first real lane holds go in the "As built" notes.
   - **The kill.** A lane chain still running at 5 minutes is killed the way the hold cap kills one today.
     - The gate exits 1 with a line that starts `review-gate: the chain hit the`, so `review-summary.mjs` reads it as a cap and not as a test failure.
     - The line names both causes: a hung test, or a plan `isSmallPlan` shouldn't have let through. It ends with the usual "report to the owner".
   - **`runGate` takes the cap as an argument** instead of reading `HOLD_CAP_MS` directly. sync-deps, its other caller, passes today's `HOLD_CAP_MS` and no `env`.
   - **The wait-cap message.** `onCap` in `gate-lock.mjs` writes the 75 min hold cap into its give-up message. For a lane waiter that's wrong, and the lane's holder can be a small gate (5 min) or sync-deps (75 min).
     - So the holder's JSON line gains an optional `holdCapMin`, and `onCap` quotes the cap of the holder it names. `parseHolder` already ignores extra fields, so older holders still parse.
     - When the holder is unknown, the message names both caps.
6. **The worktree lock: taken once, and refused when it's held (pending the owner, open question 4).** Every gate first tries once to `listen` on its worktree pipe, then queues for its lane. That includes a nothing-to-check gate, because `sealWithoutChain` writes the same marker and plan record a running gate in that worktree would read at its seal (my call).
   - **When another gate already holds the worktree pipe,** running or queued, the new gate doesn't wait.
     - It connects, reads the holder's line, and throws.
     - `main()` prints every `run` failure as `review-gate run failed: <message>` (it strips the message's own `review-gate: `). So the printed line is `review-gate run failed: another gate holds this worktree (pid …, since HH:MM CT, queued or running); let it finish, then run npm run review again`.
     - `review-summary.mjs` reads it through `GATE_RUN_FAILED`, as it does today's wait-cap give-up.
   - **When the connect is refused** (`ENOENT` or `ECONNREFUSED` after `EADDRINUSE`): that is the handover blip `REFUSALS_BEFORE_ANNOUNCING` describes. The gate tries the `listen` again after `RETRY_MS`, up to 3 times, then refuses with the holder named as unknown.
   - **Why refuse rather than wait (the default):**
     - A second concurrent gate in one worktree is rare, and usually a mistake, like the duplicate gate that wiped a seal on 11-05 (Facts).
     - On 12-23 every worktree's gates ran one after another. `takeit-json-model`'s second gate queued at 17:12:49, after its first sealed at 17:10:01.
     - Waiting would add a wait the caps don't cover. The gate ahead can hold the worktree pipe through its own queue and run (up to 120 + 75 min). The second gate then still has its own queue and run to go. That is past its 120 min wait cap and past the agents' 200 min poll bound.
     - Refusing keeps both numbers as they are, and no waiting line ever calls a queued holder "running".
   - **What refusing costs:** the agent waits by hand. Today a second gate is already in the queue. With a refusal, the agent waits for its first gate's result, then runs again.
     - If that first gate is stale (it started before the agent's latest edits), the agent waits through a run it doesn't need.
     - Phase 1's agent line covers it. The refusal isn't a code failure. Poll the first gate's log as usual. When that gate has ended, run `npm run review` again. Never stop another gate's process, the agent's own included.
   - **Order:** worktree first, then the lane or main, so no two gates can deadlock.
   - **What it keeps:** today's guarantee, which only the single lock gives now, that no two gates share one worktree's marker, plan record, `coverage/` or `.cache/`.
7. **Choosing the lane, and planning again.** `runPlan` plans first with no lock, as today.
   - **`laneOf` reads the lock actually held, not the plan.** The pure helper `laneOf(lock)` returns the pipe name's prefix, the hold cap and the `env`: the lane gives 5 min and `VITEST_MAX_WORKERS=1`; main gives 75 min and no `env`. `runPlan` uses it, and tests table-test it.
   - A small plan queues for the lane. Anything else queues for the main lock.
   - Once the lock is held, it plans again, as today. A plan that now has nothing to check seals, as today.
   - **A lane gate whose new plan is no longer small** gives the lane back first, then queues for the main lock, keeping its worktree pipe. The deadlock argument in Design 3 rests on that order, and a test pins it. There it plans again, under today's rule that the plan is made again after the lock.
   - **A main-lane gate whose plan shrank to small** just runs, under main's cap and with no worker cap. Holding the main lock is always safe.
   - `isSmallPlan` returns true for a nothing-to-check plan (not full, only the seal, no files). That is harmless, because `runPlan` seals those before it asks. The test table includes the case.
8. **What the logs say.**
   - **The plan line prints only under the lock that runs the chain.** A gate that moves lanes prints exactly one plan line. `review-summary.mjs` keeps only the first one (`scan.plan ??= plan`), so a stale small-plan line would show the real plan's tsc and ESLint stages as skipped.
   - **A lane waiter's line keeps the prefix `review-gate: waiting for the gate`**, because `review-summary.mjs` and the agent definitions match on it. It adds the lane, for example `review-gate: waiting for the gate (small lane) in <worktree> (pid …, running … min)`.
   - **Which lane ran** goes on a line `parsePlanLine` won't mistake for a plan. The wording is the builder's call.
9. **Unchanged:**
   - the seal, the marker, the plan record's format and the pre-commit `check`;
   - CI, which never runs `review-gate.mjs` (no workflow under `.github/workflows/` calls it; `ci.yml` runs the steps as separate jobs);
   - the Linux abstract-socket naming, which the new pipe names use too;
   - the hard-kill gap (`gate-lock-2026-11-21.md`, Design 7). It applies to each pipe the same way.

## Thresholds and constants

| Name                   | Value                                | Why                                                                                                                                                                           |
| ---------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SMALL_MAX_TEST_FILES` | 3                                    | `guarded` plans so far named 1–3 files, each 0.3–1.5 s                                                                                                                        |
| Lane worker cap        | `VITEST_MAX_WORKERS=1`               | Vitest's main process plus one worker is about 2 cores at most, beside a full gate's 12–15 busy workers                                                                       |
| `SMALL_HOLD_CAP_MS`    | 5 min                                | Small holds were 3–5 s with nothing else running, and should be tens of seconds beside a full gate. A hung test or a misclassified plan can't sit beside a full gate for long |
| Lane wait cap          | 120 min (`WAIT_CAP_MS`, shared)      | Lane holds are seconds, and sync-deps's install is the longest thing the lane waits behind, so in practice this never binds                                                   |
| Worktree pipe wait     | none: a held pipe is refused at once | Keeps the 120 min wait cap and the agents' 200 min poll bound as they are (Design 6)                                                                                          |

## Phases

Each phase changes the gate's own tooling, which is `global`, so each commit runs the full gate.

1. **The worktree lock.**
   - What it changes on its own: a second gate in a busy worktree is refused at once instead of waiting its turn (Design 6).
   - Files:
     - `gate-lock.mjs`: the worktree pipe's name, with its own prefix, and a try-once `listen` that reads the holder's line on `EADDRINUSE`;
     - `review-gate.mjs`: `runPlan` takes the worktree pipe first;
     - `gate-lock.test.mjs` and `review-gate.cli.test.mjs`.
   - **The agent line lands with this phase,** because this is the phase that starts refusing. It goes in `implementer.md`, `db-migration-specialist.md` and `build-error-resolver.md`, which run `npm run review` (`verifier.md` is denied it). The line: a run that ends with `review-gate run failed: another gate holds this worktree` isn't a code failure. Poll the first gate's log as usual, then run again once it has ended (Design 6).
2. **The small lane.**
   - **Ordering rule: the lane goes live only in the commit where sync-deps takes it, or after.** A lane that ships first could run beside an `npm ci`, which Design 3 exists to stop. The pure helpers in `gate-plan.mjs` and the new `gate-runner.mjs` arguments can land earlier, since nothing calls them yet.
   - `isSmallPlan`, `laneOf` and the spawn-test set with its drift test: `gate-plan.mjs` and its test.
   - The lane pipe, the lane choice, the one plan line and the re-plan: `review-gate.mjs` and its CLI test.
   - The `env` and cap arguments: `gate-runner.mjs` and its test.
   - The holder's `holdCapMin` and the give-up message that quotes it: `gate-lock.mjs` and its test.
   - The lane taken around `npm ci`: `sync-deps.mjs` and `sync-deps.test.mjs`.
   - The waiting line: `review-summary.mjs` and its test, if the lane label needs it.
   - Then the one-time check that a real lane run starts one fork worker (Design 4).
   - This is more than 5 files. The owner treats that limit as soft. Within the ordering rule above, the split is the builder's call.
3. **The docs.**
   - **CLAUDE.md "Commit gate":** "One gate runs at a time across every worktree and session" becomes one full gate at a time, one small gate beside it, and one gate per worktree.
   - **Text that still says one gate at a time:**
     - `scripts/README.md`, the `review-gate.mjs` entry under "Build and review";
     - the header of `gate-lock.mjs`;
     - `syncFix` in `scripts/_lib/deps-sync.mjs`.
   - **`gate-lock-2026-11-21.md`:** a pointer to this spec.
   - **`build-error-resolver.md`:** its existing cap line quotes `review-gate: gave up after waiting`, but the printed line is `review-gate run failed: gave up after waiting` (Found along the way). Fix it in the same edit.

## Rollout

- **A gate started on the old code takes no worktree pipe.** If its worktree merges main while that gate is still queued, a new gate there can run beside it.
- After the Phase 1 push, tell the peer sessions to let a queued or running gate finish before they merge main into its worktree. As with the lock's own rollout (`gate-lock-2026-11-21.md`, "Rollout").

## Tests (TDD)

- **`gate-plan.test.mjs`:**
  - `isSmallPlan` across a table of cases.
    - Small: `guarded` with 1 file; `guarded`+`docs`+`python` with 3.
    - Not small: 4 files; a spawn test; `scripts`; full; any lint stage; a folder filter.
    - A nothing-to-check plan: true, which is harmless (Design 7).
  - `laneOf` for each lock: lane, then main. That includes main held for a plan that shrank to small, which gets 75 min and no `env`.
  - The spawn-set drift guard.
- **`gate-lock.test.mjs`:**
  - The worktree pipe name is the same from the worktree's root and from a subfolder, and different in another worktree.
  - In a lone checkout, the worktree pipe differs from `gatePipeName('.git', repo)`. This is the main-checkout case.
  - The worktree pipe name is the same from `f:` and `F:` working directories.
  - The lane pipe and the main pipe can be held at once by two processes.
  - Two lane waiters: one wins per release.
  - The try-once `listen`: a held pipe returns its holder; a refused connect after `EADDRINUSE` is retried up to 3 times, then reported as an unknown holder.
  - The give-up message quotes the cap from the holder's `holdCapMin`, and names both caps when the holder is unknown.
- **`gate-runner.test.mjs`** (in-process, fake timers, as today's hold-cap tests):
  - The cap kills at the value passed in.
  - The chain sees the `env` it was given.
  - sync-deps's call, with today's cap and no `env`, behaves exactly as today.
- **`review-gate.cli.test.mjs`** (scratch repos, real child processes, no fake timers):
  - **Fixtures it needs.** A small plan's chain comes from `chainFor` (`node scripts/review-gate.mjs clear && vitest run … && … seal`), not from `review:steps`. No existing CLI test runs a partial chain (`RAN_MARKER_CHAIN`'s header). So the scratch repo needs a committed `scripts/review-gate.mjs`, and a fake `vitest` on `PATH` that prints `$VITEST_MAX_WORKERS`.
  - A small plan runs while a child process holds the main pipe, and the fake `vitest` prints 1.
  - A full plan waits for the main pipe.
  - A second gate in a worktree whose pipe is held exits 1 at once, printing `review-gate run failed: another gate holds this worktree`, even with both lanes free. A nothing-to-check run there is refused the same way.
  - A lane gate whose plan grows while it waits moves to the main lock and prints exactly one plan line.
  - **The deadlock order.** While that moved gate waits for main, a second process can take the lane. This pins the release-before-queue order Design 3 rests on.
- **`sync-deps.test.mjs`:**
  - The install waits while a child process holds the lane pipe, and runs after it is released.
  - Both pipes are released after a passing install and after a failing one.
- **R4 failure modes:**
  - An error taking the worktree pipe or the lane, other than `EADDRINUSE`, fails closed (the chain never runs), the same as today's lock errors.
  - A failed release of any pipe is printed, and the exit code still comes back.

## Data dependencies

None: no tables, migrations, env vars or services. `VITEST_MAX_WORKERS` is set by the gate for its own child process and isn't a repo setting.

## Open questions for the owner

1. **Which option?** Default: 1.
2. **Order in the main lane.** Decision 3 (11-22) said to revisit if a gate loses twice in a row. On 12-23, `uw-stream-tier2`'s second gate lost six in a row and then gave up on the 120 min wait cap without ever running.
   - Default: a follow-up spec for first-come order in the main lane, using option 2's advisory handover without the shortest-first rule.
   - The other way: add it here as Phase 4.
3. **tsc, ESLint and Prettier in the lane.** Default: not allowed until the `app` tier exists. They would cost the full gate about one core but hold the lane for 3–10 min on a cold cache. The other way: allow them when the worktree's `.cache/` already has tsc build info and an ESLint cache.
4. **A second gate in a busy worktree (Design 6).** The single lock queues it today; the worktree lock has to do something with it.
   - **Refuse (default).** It exits at once. The agent waits for its first gate by hand, then runs again. Every cap and the agents' poll bound stay as they are.
   - **Refuse, and let the agent stop its own stale gate.** Faster when the first gate predates the agent's edits. But it relaxes "never stop another session's process" for this one case, and needs a safe way to tell "my own".
   - **Wait in a queue, as today.** Fully automatic. It needs its own wait cap (about 195 min, the gate ahead's worst wait plus run) and new agent poll bounds of about 4.5 hours.

## Decisions (owner, 2026-12-23 19:07 CT)

1. **Option 1, the small lane.** Rejected: shortest plan first (option 2), and two gates at half width (option 3).
2. **A second gate in a busy worktree is refused at once** (Design 6). Rejected: letting an agent stop its own stale gate, and queueing it as today.
3. **First-come order in the main lane gets a follow-up spec of its own.** Rejected: folding it in here as Phase 4, and leaving the race as it is.
4. **No tsc, ESLint or Prettier in the lane** until the `app` tier exists. Rejected: allowing them when the caches are warm.
   - **Revisited 2026-12-25 (owner):** the `app` tier shipped on 12-24. Keep them out: `app` plans stay in the main lock, and the question comes back once the lane is live and its real hold times are known. Plan: `docs/superpowers/plans/2026-12-25-gate-small-lane.md`.
   - **Exception 2026-12-28 (owner):** Prettier and the syntax check of the Claude Code tooling may run in the lane, for a `tooling` plan. tsc and ESLint stay out. Spec: `docs/superpowers/specs/2026-12-28-hooks-gate-area-design.md`.
   - **Lifted for `app` plans 2026-12-28 (owner), live since 2027-01-01 (`239fcacac`):** an eligible `app` gate runs its whole chain, tsc, ESLint and Prettier included, in the lane behind a full or branch gate. The 12-25 condition (the lane's real hold times) was not met, so the first week is the test: owner decision 2 of `docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md`.

**How much it helps.** The lane covers only `guarded` plans. In the 630 logs, that is about 20–25 gates, under 5%. On 12-23 it would have spared 2 gates their 47-minute waits. The rest of that evening's queue was full gates waiting on each other. What shortens those is the `app` tier (gate-tiers Phase 3), not this lane. First-come order (decision 3) cuts only their worst waits, not the average (corrected 12-23; see `2026-12-23-gate-first-come-design.md`).

## Found along the way

- **`build-error-resolver.md` quotes the wrong cap line.** It tells the agent to look for `review-gate: gave up after waiting`. The printed line is `review-gate run failed: gave up after waiting` (`main()` in `review-gate.mjs` rewrites the prefix; 12-23's give-up at 18:34:22 printed it that way). Phase 3 fixes it.
- **`unverified`:** a nothing-to-check run in a worktree whose gate is mid-run may overwrite that gate's plan record. `sealWithoutChain` takes no lock and calls `writePlanRecord`, and the running gate's `seal` reads the plan record at its end. If so, that gate would seal the docs-only plan instead of its own. This comes from reading the code only, with no run. It goes to the `verifier` before it's reported or fixed. Design 6 closes it either way, by having nothing-to-check runs take the worktree pipe.

## Not in scope

- The `app` tier (gate-tiers Phase 3). Once it lands, many `src/`/`api/` changes may become small, and `SMALL_MAX_TEST_FILES` and open question 3 should be looked at again.
- The agents' 3-minute poll while queued.
- Vitest's shared results cache under `node_modules/.vite/vitest/`. A torn read only loses the run's duration ordering (Facts), and concurrent runs already happen today, through agents' one-file runs beside gates.

## As built (2026-12-25)

Built on `feat/gate-small-lane`, off `2f3892ff5`, by subagent-driven execution of `docs/superpowers/plans/2026-12-25-gate-small-lane.md` (plan commit `16923ed47`). Phase 1 went out alone, the lane a few hours later.

- **Commits** (this plan's own, by push):
  - **Phase 1, the worktree lock:** pushed 16:31 CT as `b4f96b74c..92bfdb7a7`; CI run 51857853819 was green.
    - `5dc1e9983` feat(gate): Refuse a second gate in a worktree that already has one
    - `57c986628` test(gate): Pin the summary of a gate refused for a busy worktree
    - `92bfdb7a7` docs(claude): Say a gate refused for a busy worktree is no code failure
  - **The timing-test fix:** pushed 17:45 CT as `86c14d850..9aeeaafd3`. Phase 1's fix-round gate had gone red twice on three load-sensitive tests outside its diff (`index-candle-h2`, `index-candle-classify`, `flow-sign-repair-cli`), and the owner chose to make them load-proof before the lane. Spec `2a9e71a87` (`2026-12-25-load-proof-timing-tests.md`); code `9aeeaafd3` test(scripts): Make three timing tests fail on their bug, not on machine load.
  - **Phase 2, the lane:** pushed 22:49 CT as `a0269c7c1..e8af15cd7`, 9 commits; CI run 51898853099 was green.
    - `15fd3a52c` fix(gate): Say runPlan takes the worktree pipe after the review:steps read and the git calls
    - `91b8dd0b4` test(scripts): Type-check the warm-import helper's test
    - `f4ffcd015` feat(gate): Say which plans are small and name the small lane's pipe and caps
    - `522e5e3d1` feat(gate): Give the gate runner a cap and environment per call, and take the small lane around npm ci
    - `80e64a0ee` feat(gate): Say the npm ci fix queues on both gate locks
    - `44355bab0` docs(gate): Say why the give-up message names both caps, and which gates hold the main lock
    - `833829095` fix(gate): Refuse a hold cap past Node's longest timer, and fix the lane wording
    - `5b97d2b4a` feat(gate): Run small plans in a one-slot lane beside the full gate
    - `e8af15cd7` test(scripts): Take the sync tests' preloads from the gate fixtures
    - The lane went live in `5b97d2b4a`, after `522e5e3d1` made sync-deps take it, as Phase 2's ordering rule asks.
  - **Two test-only follow-ups:** pushed 23:46 CT as `e8af15cd7..7642f7497`. `a4493082d` test(scripts): Pin the gate lock give-up after a lane move, and name the cap helpers by what they do. `7642f7497` test(scripts): Time only the gate lock wait in the lane-move give-up test. The re-review of the first found its new test load-sensitive (both waits ran under one cut cap), and the second fixed that.
  - **Docs (Phase 3), three commits:**
    - `e7adec2b8` docs(gate): Say how the small lane and the worktree lock change the gate's turns
    - `f6a45006e` docs(claude): Tell the agents how the small lane changes a gate's wait
    - `187a6bf9f` docs(spec): Record how the small lane was built, and mark first-come's evening check done
- **Where the build goes past this spec's wording:**
  - **Seven `RULES` tests are spawn tests, not two.** `SPAWN_RULE_TESTS` lists `nightly-push-window`, `pre-push`, `private-content.hook`, `flow-data-backfill`, `greek-nope-backfill.cli` and `vercel-build-file-set` (all under `scripts/_lib/`), and `api/__tests__/vercel-ignore-command.test.ts`. Design 1 named the first two. So a gate for `scripts/README.md` (`guarded`, with `private-content.hook.test.mjs`) or for `nightly/src/constants.py` (which names `nightly-push-window`) is not small and takes the main lock.
  - **The `app` tier exists.** Facts said it "was never built"; it shipped on 12-24. An `app` plan gets every stage from `stagesFor`, so `isSmallPlan` rejects it, and decision 4's ban stands, by the owner's 12-25 revisit ("Decisions", 4): lint stages stay out of the lane until its real hold times are known.
  - **First-come order was built first** (pushed 12-25, `828853cee`), so the lane's waiters get `; place k of n in line` from `acquireGateLock`. `holdCapMin` joins `queue` in the holder line as the spec says: a lane gate names 5 min, a main-lock gate and sync-deps (on both pipes) name 75, and the worktree pipe names none, because nobody waits on it.
  - **The worktree pipe refuses on the third blip in a row** (`REFUSALS_BEFORE_ANNOUNCING`), so the `listen` runs at most 3 times with two pauses between. Design 6 and its test list say "retried up to 3 times".
  - **`laneOf` takes the pipe name and returns six fields:** `{ lane, label, holdCapMs, env, capHint, line }`. It throws for any other name, the worktree pipe's included. It lives in `gate-plan.mjs` as Design 7 says, and imports the caps and prefixes from `gate-lock.mjs`.
  - **The give-up message no longer names a holder that left.** In a first-come hold-back it used to (accepted in `2026-12-23-gate-first-come-design.md`, "As built"). Its text was being rewritten for the caps anyway, so it now names an unknown holder and both caps, `75 min, or 5 min in the small lane`.
  - **`runGate` also refuses a hold cap Node can't time.** A cap above `2 ** 31 - 1` ms fires after 1 ms and would kill the chain at once. No caller passes one (`833829095`).
  - **Wording the spec left to the builder:** the line after the plan line is `review-gate: running in the small lane: Vitest on 1 worker, 5 min hold cap`. A lane cap kill ends with `A small-lane gate should take seconds: a test hung, or isSmallPlan let through a plan that is not small. Report to the owner.`
  - **The CLI fixtures:** the spec said no existing CLI test runs a partial chain, but `review-gate.plan.cli.test.mjs` already did, so the lane tests copy that fixture (`partialChain`). The fixtures drop `VITEST_MAX_WORKERS` from a child gate's environment, and the wait-cap and lingering-process preloads moved into `review-gate.fixtures.mjs`.
  - **The `unverified` item under "Found along the way"** (a nothing-to-check run overwriting a running gate's plan record) is closed by Design 6 either way: such a run takes the worktree pipe first, and a test pins that a refused one leaves the marker and plan record as they were.
- **Existing tests that changed:**
  - In `review-gate.cli.test.mjs`, 'holds the lock for the whole chain, as the worktree it runs in' is now '... and the worktree pipe with it'. It reads the worktree pipe's line as well, and the main holder line gains `holdCapMin: 75`.
  - In `gate-lock.test.mjs`, 'stops its hold-back too when the wait cap fires in one' now expects the unknown-holder message with both caps, and no `wt-A` in it.
  - In `gate-runner.test.mjs`, the spawn-options case now expects `env: { ...process.env }`, and every `runGate` call passes `holdCapMs`.
  - In `deps-sync.test.mjs`, the `syncFix` text says sync-deps "queues on both gate locks, the main lock and the small lane".
  - In `sync-deps.test.mjs`, the fake npm records the holders of both pipes, and the tests take their preloads from `review-gate.fixtures.mjs`.
- **Task 5's check (Design 4), on a real lane run:**
  - The plan was `guarded [vitest]`: three changed files, 341 tests. It ran three files, not the spec's one: with `isolate` on, Vitest starts a fork per file, and a one-file run starts one worker either way. A `NODE_OPTIONS` preload logged each Node process's start and, from a 100 ms heartbeat, its end.
  - **With the lane, at most 1 worker was alive at once.** The three forks ran one after another, for 3.70 s, then 1.03 s, then 0.31 s.
  - **The control, `npx vitest run` on the same three files with no `VITEST_MAX_WORKERS`, peaked at 3.** All three forks started within 54 ms.
  - **Caveat:** the gaps between the lane's forks (125 ms and 360 ms) are near the heartbeat's 100 ms, so the times alone can't rule out an overlap under 100 ms. Vitest's pool, at one worker, doesn't start a runner before the last one is released.
  - The probe also saw one 70 ms bare `node` child of Vitest's main process before the first fork. It is not a test worker and moves neither peak.
- **The first lane holds:** two `npm run review` runs of that plan took 21 s and 17 s wall time, with Vitest's own Duration 4.36 s. That is the whole command, npm's start and the install check included, not lock to seal. Both are far inside the 5 min cap.
- **Gates:**
  - Every code commit passed a full gate (`plan full`, because the gate's own tooling is `global`). Scripts: 10,784 tests at Task 4's.
  - By-hand mutation checks killed 23 of 23, 17 of 17 and 16 of 16 mutants in Tasks 2, 3 and 4.
  - The one flake class was the three timing tests above.
- **Still to do:**
  - Read the lane's hold times from real lane gates beside a running full gate. The 5 min cap and `SMALL_MAX_TEST_FILES` rest on estimates (Thresholds), and Task 5's runs were two. Decision 4's revisit, whether the lane may run lint stages for `app` plans, waits on those numbers.

## Review status

- **Review 1 (2026-12-23): revise, 7 findings, all settled by the author.**
  - The blocker: the main lock also guards sync-deps's `npm ci` of the shared `node_modules`, which a lane gate would have skipped. sync-deps now takes the lane too (Design 3), and `runGate`'s second caller is listed.
  - The worktree pipe has its own prefix. On the main lock's prefix it would have hashed to the main lock's own name in the main checkout and in CI, so a gate would have waited on itself (Design 2).
  - A held worktree pipe is refused at once, not waited for. That keeps the wait-cap arithmetic and the agents' poll bound as they are (Design 6, my call).
  - The lane hold-cap test moved in-process to `gate-runner.test.mjs`, and a pure `laneOf` carries the wiring.
  - The plan line prints only under the lock that runs the chain.
  - The cap line names both causes. The give-up message quotes the lane's own cap. The 3–5 s holds are marked as measured with no other gate running.
  - Two items marked `unverified` were settled from Vitest's source: `VITEST_MAX_WORKERS` reaches every project, and a torn results cache can't fail a run.
- **Review 2 (2026-12-23): revise, no blockers, 13 findings. The author settled 12; one went to the owner as open question 4.**
  - sync-deps's lock is taken in `sync()`, not `install()`. It hands `runGate` one lock that frees both pipes (Design 3).
  - The refusal's printed line is given exactly, as `review-gate run failed: …`, along with how `review-summary` reads it. The agent line matches.
  - Phase 2 has an ordering rule: the lane goes live no earlier than sync-deps taking it.
  - A test pins the release-before-queue order that the no-deadlock argument rests on.
  - The minor ones:
    - `laneOf` reads the lock held, not the plan.
    - Nothing-to-check runs take the worktree pipe too.
    - The refused-connect blip is retried.
    - The worktree id is made the way `gatePipeName` makes the repo's.
    - The give-up message quotes the holder's own cap.
    - The CI claims are dropped, since CI never runs `review-gate.mjs`.
    - The CLI fixtures are named.
    - The docs list is fixed: `verifier.md` is out, the README, the lock header and `syncFix` are in.
    - A rollout note is added.
  - Review 2's owner finding is the second gate in a busy worktree: refusing it trades an automatic queue for a manual retry. Default: refuse.
- **No third review.** The spec-review rule allows two.
