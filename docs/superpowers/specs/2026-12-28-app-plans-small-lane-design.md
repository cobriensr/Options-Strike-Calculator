# App plans in the small lane

**Goal:** an `app` gate (a change under `src/` or `api/`) that finds a full gate holding the main lock, and whose tests are few, runs beside it in the small lane instead of waiting 20-odd minutes.

**Status:** APPROVED by the owner 2026-12-29, about 14:15 CT ("Approve with defaults"), revision 3. The three open questions below take their defaults.
- **Origin:** written at the owner's request ("Write the spec", 2026-12-28, about 01:00 CT), after the log estimate below.
- **Review 1:** verdict revise, 15 findings. Four were the owner's, answered on 2026-12-28 at about 13:20 CT ("Owner decisions" below).
- **Review 2:** verdict revise, no blockers. One finding was the owner's, answered the same afternoon (owner decision 5); this revision settles the rest. Both allowed reviews are done.
- **Built:** 2026-12-29 to 2027-01-01, live since 2027-01-01. See "As built".
- **Next:** the first week (Phase 8), booked for 2027-01-08.
- **Amendment (owner, 2026-12-29 ~20:10 CT):** the ledger also records time-limit failures (Design 6), so the Phase 8 revert rule can be checked without saved logs.
- **Amendment (owner, 2026-12-29 ~21:20 CT, "Record every failure"):** each hold also notes its chain's other failed tests (Design 6), because only some failed gates keep a log to read, and Phase 8 reports every time-limit count as a floor.

## Owner decisions (2026-12-28)

1. **The build-file-set test may run in the lane for `app` gates** ("Allow it").
   - **The test:** `scripts/_lib/vercel-build-file-set.test.mjs`, `BUILD_FILE_SET_TEST` in `gate-plan.mjs`.
   - **Why it matters:** every `app` path brings it in, and it is a spawn test.
   - **What it reverses:** the small-lane rule "spawn tests stay out", for this one file, in `app` lane gates only. Every other spawn test still sends a gate to the main lock.
2. **The first week is the test** ("First week is the test").
   - **The condition not met:** the owner's condition of 12-25 for lifting small-lane decision 4 asked for the lane's real hold times beside a running full gate. This spec doesn't meet it: it has app-gate holds measured in the main lock and a one-worker estimate, not lane holds.
   - **What happens instead:** the change ships and the first week measures it (Phase 8).
   - **The way back:** if full gates suffer, reverting one commit switches it off.
     - Each worktree runs its own `review-gate.mjs`, so a worktree branched before the revert keeps using the app lane until it rebases.
     - **Revert the rest with it (final review, 2027-01-01):** the docs commit `870ea1a29` and the final review's fix commit ("As built") go back too, newest first, in one push, so no doc describes a lane that is off.
3. **Main first, lane if busy** ("Main first, lane if busy"). An eligible `app` gate takes the main lock when it is free, and runs there as today: 15 workers, the 75 min cap. It uses the lane only when the main lock is held, and decision 5 narrows that to a full gate holding it.
4. **A gate that moves from the lane to the main lock keeps its arrival time** ("Keep its arrival time"). It joins main's line at the time it first queued, not at the back.
5. **The lane only behind a full gate** ("Only behind a full gate", answering review 2).
   - **The rule:** an app gate goes to the lane only when the main lock's holder is a full gate, or a holder that doesn't say what it is, such as a gate from an older worktree.
   - **Otherwise:** behind an app or `scripts` gate, it waits in main's line as today.
   - **Why:** those waits run about 2 min. Waiting and then running at full width beats 2–5 min on one worker, and keeps the lane free for small gates.
6. **Behind a branch gate, the lane** ("Run in the lane", 2026-12-30 ~23:20 CT, after gate-reach Part 2's plan).
   - **The rule:** an app gate that finds a branch gate holding the main lock goes to the lane, as it does behind a full gate. A branch gate's holder line says `full: false` and `branch: true` (gate-reach Part 2, `tryGateLock` in `gate-lock.mjs`).
   - **Why:** decision 5's reason doesn't carry over. A branch gate is aimed at about 10 min (median), so the wait usually costs more than 2–5 min in the lane.
   - **What Phase 8 adds:** it counts branch gates beside app lane gates the same way as full gates, listed apart from them.
   - **The revert rule (owner, 2026-12-31 ~22:55 CT, "Count it"):** a branch gate's spawn time-limit failure that an app lane hold overlapped counts toward Phase 8's rule (two, revert at once) the same as a full gate's. The report lists which gate type each strike came from.
   - **The same-test check (owner, 2027-01-01 ~17:30 CT, "Same-test check"):** a strike counts toward the automatic revert only if that same test (its file and full test name) has never timed out without an app lane hold beside it. The check covers the gate-runs ledger since it began recording time limits (Task 2b, 2026-12-30). Two such strikes revert at once. A strike from a test that also times out on its own goes to the owner, who decides; it never reverts by itself.
     - **Why:** the final review found that two old `review-gate.plan.cli.test.mjs` cases reached their 60 s fixture limit under load with no lane gate running. So a strike could come from flakiness that was already there, not from the lane.
     - **Risk, accepted:** a test that timed out once on its own is excused for the rest of the week, even if the lane makes it fail more often.
     - **Alert:** the owner also asked, on 2027-01-01, for an alert that reports a strike as it happens instead of on day 8. Its design is its own spec.

## Facts (code read 2026-12-28 at `cba7e39dc`; logs from 12-24 15:41 to 12-28 00:20 CT)

**The logs:** the study's report, CSV and stage tables are in `docs/tmp/app-lane-logs-2026-12-28/` in the main checkout (untracked): `waits-report.md`, `gates.csv`, `app_gates.md`, `full_gates.md` and `derived.json`.

### What app gates wait for, and what removing the wait could save

From a read-only scan of 113 gate logs: 47 app gates, plus waiting-line fragments.
- **Waiting behind full gates:** 47 app gates waited 656 min in all, and 498 min of that was behind full gates.
  - That is 148 min a day summed over gates, or 130 min a day of wall clock with at least one app gate waiting.
  - Since the lane went live (12-25 22:49 CT), it is 93 min a day.
  - Days vary widely: 12-25 had 296 min and 12-27 had 34.
- **Per gate:** among the 21 app gates that waited behind a full gate, the median wait was 23.7 min.
- **Behind other holders:**
  - 12 app gates waited behind another app gate, 91 min in all, mostly on 12-24, with a median of 1.9 min;
  - 4 waited behind `scripts`/`guarded` gates, 2 min in all, with a median of 0.5 min.

  These waits are short, so under owner decision 5 they stay in main's line.
- **The totals are a floor.** 81 commits touched `src/` or `api/` in the period, against 47 logged app gates.

### How long app gates hold, and why the long ones are long

- **Overall:** 41 app gates have an anchored hold. The median is 88 s; 21 held 100 s or less and 6 held over 300 s.
- **Two gates with a clock stamp on every line** held 66 s and 89 s. Their stage times, in seconds:
  - tsc `src` + `api`: 9–10;
  - tsc `scripts` + ESLint: 9;
  - Prettier: 3;
  - `vite build`: 8;
  - gate-select's walk for the app stage: 11;
  - app Vitest: 4–6;
  - the scripts walk: 3;
  - scripts Vitest: 18–36;
  - seal: 1.
- **Test files run:** 40 of 45 gates ran at most 49 app test files and 24 scripts test files.
- **Five of the six long holds ran a whole stage.** gate-select runs every file of a stage when more than half are selected (`decideSelection` in `scripts/_lib/gate-select.mjs`).
  - Three ran all 914 app files and all 168 scripts files.
  - Two selected 363 app files, under half, so those ran as selected; their scripts stage selected 96 of 168 and ran all 168.
  - All five took 12–27 min.
  - The sixth (12-27 18:27) had a cold cache, with no "(cached)" Prettier line, and spent about 440 s before Vitest started.

### The one-worker estimate, and its method

- **Method:** for each app gate, a one-worker hold ≈ its measured time before Vitest (`pre` in `derived.json`) + each Vitest stage's summed per-file time + 10 s.
  - The summed per-file time is everything Vitest's `Duration` line lists for the stage, added up: transform, setup, import, tests and environment (`aWork` and `sWork` in `derived.json`).
  - The sums come from runs at 15 workers, where contention inflates them. The estimate leaves out any slowdown from running beside a full gate.
- **Tool time before Vitest, warm gates:** a median of 52 s and a maximum of 212 s.
- **Result:**
  - 41 app gates have all three numbers.
  - The 5 whole-stage runs above would leave the lane on their selection (Design 5).
  - That leaves 36 within the file caps: a median of 128 s, a 90th percentile of 280 s, and a largest of 516 s for a warm gate (12-26 00:19) and 525 s for a cold one.
  - Against the 8 min cap, 34 of the 35 warm gates fit. The cold one would go to main (Design 2).
  - **The count may be optimistic:** it subtracts only whole-stage leaves. A selection holding another spawn-project file also leaves (Design 5). For example, `api/__tests__/no-database-guard.test.ts` (the `spawn` project) imports `api/_lib/db.js`, which reaches `constants.js`, `sentry.js`, `db-migrations.js` and the `db-*` modules. An app change there leaves after tools and build, then reruns in main. `derived.json` holds no file lists, so Phase 8 counts these leaves by reason.

### Every app change brings a spawn test

- **The rule:** in `RULES` (`scripts/_lib/gate-plan.mjs`), the paths `src/**`, `api/**`, `e2e/**`, `index.html` and `.vercelignore` all map to `BUILD_FILE_SET_TEST`.
- **The lists:** that file is in `SPAWN_RULE_TESTS` and in `SCRIPTS_SPAWN_TEST_FILES` (`vitest.scripts.config.ts`). A plan for any `src/` or `api/` file has it in `extraTests`, so it runs in the scripts stage of every `app` gate.
- **The test itself:** 24 tests, each starting `git` synchronously, under a 120 s `testTimeout`.
- **Its time is not in the logs.** Vitest prints no per-file time for a passing file, so the one-worker estimate holds it only inside the scripts stage's sum.
- **Others:** `vercel.json` maps to `api/__tests__/vercel-ignore-command.test.ts`, also a spawn test. Only a change confined to `public/**` gets no spawn test.

### What a full gate uses while it holds the lock

- **The box:** 16 logical processors (Ryzen 7 9800X3D, 8 cores) and 190 GiB of RAM.
- **Vitest width:** with `VITEST_MAX_WORKERS` unset, Vitest runs `availableParallelism() - 1` = 15 workers (`resolveMaxWorkers`, Vitest 4.1.12). The `spawn` and `scripts-spawn` projects cap themselves at 6.
- **Stage shares:** 31 full gates with anchored totals had a median of 23.8 min (14.9–65.2). Their time splits into:
  - **before Vitest:** 17%;
  - **app Vitest:** 19%, about 12 effective Vitest workers;
  - **scripts Vitest:** 64%, about **4.2** effective Vitest workers.
- **What "effective" counts:** the stage's summed per-file time divided by its wall time. That counts busy Vitest workers, not busy CPUs. The scripts-spawn tests' child processes (`git`, `node`, nested Vitest) use CPU outside those sums.
- **So:** for about two-thirds of a full gate most Vitest workers are idle. How busy the CPUs are then is not measured.
- **Interference so far:** two small-lane gates ran inside a full gate's app Vitest window (12-25 23:46 and 23:47) and left no visible mark. That full gate's app Vitest ranked 4th of 6 among its worktree's full gates. Run-to-run spread is ±25% or more, so this can't show an effect of a few seconds either way.
- **Why gates were ever serialized:** on 11-21, two or three gates at about 15 workers each pinned the CPU for hours and failed gates on load timeouts (`gate-lock-2026-11-21.md`). The small-lane spec turned down "two gates at once" for that reason, and kept spawn tests out of the lane. Process starts collapse once runnable threads outnumber cores: git `rev-parse` took 60 ms with 8 busy cores, 674 ms with 16 and 22.9 s with 48.

### How the lane works today

- **Choosing the lane:** `runPlan` in `scripts/review-gate.mjs` picks the pipe from the early plan, before queueing: `isSmallPlan(early.plan) ? lanePipe : mainPipe`. After taking the lock it plans again. A lane gate whose plan is no longer small releases the lane and queues for main.
- **Arrival time:** `acquireGateLock` in `scripts/_lib/gate-lock.mjs` sets `queuedAt = Date.now()` when it is called, and sends that as its ticket. Tickets rank by `queuedAt` (`rank`). So today a gate that moves joins main's line at the back.
- **`isSmallPlan`** in `scripts/_lib/gate-plan.mjs` requires:
  - only Vitest stages and the seal;
  - at most `SMALL_MAX_TEST_FILES` (3) test files;
  - no folder filter (removed by gate-reach Part 1; `isSmallPlan` has no folder check at 739de0501);
  - nothing in `SPAWN_RULE_TESTS`.

  `stagesFor` gives an `app` plan all nine stages, so an `app` plan is never small.
- **`laneOf(pipe)`:** for the lane it returns `SMALL_HOLD_CAP_MS` (5 min) and `env: { VITEST_MAX_WORKERS: '1' }`. The env var overrides every project's `maxWorkers`, the spawn projects' 6 included.
- **A cap kill:** `runChain` in `scripts/_lib/gate-runner.mjs` kills the chain at the cap.
  - The tree goes deepest first on Windows, or by process group on Linux.
  - It prints the lane's hint ("…isSmallPlan let through a plan that is not small. Report to the owner.").
  - It resolves `finish(capped ? 1 : (code ?? 1))`. Its give-up timer (`KILL_WAIT_MS`, 10 s) also resolves 1. So the caller can't tell a cap from a failure.
  - Nor can it tell a clean kill from one that may have left processes running:
    - the `SHELL_ONLY` case, where only the shell could be stopped;
    - processes with no start time, which `capMessage` reports as "left running";
    - processes the chain started after the process list was read. `gate-kill-pid-reuse-2026-12-03.md` accepted that window because "At a real cap the chain is hung, so that is rare".
  - Nothing requeues it: the agent re-runs `npm run review`.
- **Callers of `runGate`:** `runPlan` in `scripts/review-gate.mjs`, and `sync` in `scripts/sync-deps.mjs`, which logs the result as an exit code ("failed: the install step exited with code N", pinned in `scripts/_lib/sync-deps.test.mjs`) and passes it to `process.exit`.
- **Exit codes a chain already uses:** the chain's code is the failing step's code, under cmd.exe and Git Bash alike. `tsc --noEmit` exits 2 on a type error, ESLint 2 on a crash, and Node reserves 1–14 (13 is an unsettled top-level await, which `scripts/gate-select.mjs` uses). No exit code is free to mean "leave the lane".
- **App test selection happens inside the chain, not at plan time.**
  - `appChainFor` emits `node scripts/gate-select.mjs vitest` and `… scripts-vitest`. Each walks Vitest's module graph (`createVitest` with `related`).
  - `gate-select` reads the plan record (`readPlanRecord` in `scripts/_lib/review-gate.mjs`; `writePlanRecord` writes it in the git dir before the chain starts).
  - `buildPlan` gives an `app` plan only `rulesFor(paths)` as `extraTests`, so its real test count is unknown when the lane is chosen.
  - Walking at plan time would need `node_modules` and Vite, which `gate-plan.mjs` must not import (`review-gate.mjs` runs in worktrees with none). It costs about 21 s on a busy box (`2026-12-04-gate-tiers-design.md`).
- **Caches:** `.cache/` is per worktree. An `app` plan keeps it; only `shouldClearCaches` clears it.
  - The tsc build info lives at `.cache/tsc/{src,api,scripts}.tsbuildinfo` and Prettier's cache at `.cache/prettier/.prettier-cache`.
  - **Their dates say nothing about freshness.** TypeScript (`emitBuildInfo`) and Prettier (`save()`) rewrite their cache only when something changed. In the main checkout, `src.tsbuildinfo` dates from 12-18 while `scripts.tsbuildinfo` dates from 12-22, written by the same run.
  - **ESLint keys its cache by working folder.** It writes one file per folder string in `.cache/eslint/`, named `.cache_<hash>` (`getCacheFile` in ESLint's `eslint-helpers.js`). The main checkout holds two, which fits its `f:` and `F:` spellings. A gate started under the other spelling runs ESLint cold.
  - **A dependency bump makes them stale.** Many worktrees use the main checkout's `node_modules`. After sync-deps' `npm ci` with a bump, every cache in those worktrees goes stale at once, while its files still exist.
    - **How many (corrected by the final review, 2027-01-01):** of 65 worktrees, 21 share it through a link, 18 hold a real install, 7 hold only dot folders (`.vite`, `.vite-temp`, `.cache`) and 19 have no `node_modules`. The last two kinds use the main checkout's install through Node's parent lookup.
  - **Cost:** cold, then warm, the tools take: tsc 47.7 s then 9.5 s, ESLint 170.7 s then 5.5 s, Prettier 41.3 s then 2.0 s.
- **sync-deps** takes the main lock, then the lane, around `npm ci` (`sync` in `scripts/sync-deps.mjs`, `jointLock`). While it waits for the lane it holds main idle.
- **Order:** each pipe keeps its own first-come line (`queuedAt` and `rank` in `scripts/_lib/gate-lock.mjs`). `acquireGateLock` can't be cancelled.
- **review-summary** (`scripts/_lib/review-summary.mjs`) reads a whole log as one run.
  - The first plan line wins (`scan.plan ??=`).
  - A hold-cap line fails the stage it interrupted (`scan.holdCap ??=`).
  - Its zones only move forward.

  A log holding a lane run and then a main run would be misread.
- **Priority:** a process started from a below-normal process starts below-normal. Review 1 probed it on Windows under cmd.exe and Git Bash: grandchildren, later `&&` steps and processes run after `npm` all came out at priority 10. This spec doesn't use it (Design 10).
- **Decision 4 of the small-lane spec** (2026-12-23): no tsc, ESLint or Prettier in the lane until the `app` tier exists. On 12-25, after the `app` tier shipped, the owner kept them out "until the lane's real hold times are known". Owner decision 2 above settles this differently: the first week is the test. The tooling spec (`2026-12-28-hooks-gate-area-design.md`) has since let Prettier and a syntax check into the lane, for tooling plans only.

## The case, by the owner rule of 2026-12-27

That rule says to show the time saved, from existing numbers, before building.

- **Saving:** up to 93 min a day of app gates waiting behind full gates since the lane went live, with a median of 23.7 min per waiting gate.
  - Under owner decision 3 those gates use the lane, since a full gate holds main.
  - On the one-worker estimate, 34 of the 41 app gates with full numbers would have run start to finish in the lane:
    - 5 would have left on their selection;
    - 1 had a cold cache and would have gone to main;
    - 1 would have hit the cap and moved.
- **Noise:** day-to-day the waits run from 34 to 296 min. Even the quietest day has waits a lane would remove.
- **Cost, to the full gate:** estimated, not measured.
  - **Work added:** a lane app gate is one-thread tools plus one Vitest worker, about 1–2 busy threads for 2–5 minutes.
  - **Beside the full gate's scripts Vitest** (64% of its time, about 4 busy Vitest workers): probably spare capacity, though the spawn tests' child processes make that unmeasured.
  - **Beside its app Vitest** (19%, about 12 busy): it competes. An upper bound is under a minute added to a full gate per overlapping app gate, against a ±25% run-to-run spread.
- **The real risk is not average slowdown but time limits.** Owner decision 1 puts the build-file-set test, 24 tests that each start `git`, beside the full gate's own spawn tests. Either side could be slowed past a time limit when the two overlap. The first week watches for it (Phase 8).
- **Cost, to the app gate itself:** on one worker an app gate holds 2–5 minutes where today it holds about 1.5. It pays that only when main is held.
  - Behind a full gate, it would have waited a median of 23.7 min.
  - Behind another app gate or a `scripts` gate, it would wait about 2 min and then run fast, which beats the lane. Owner decision 5 keeps it in main's line there.
- **Cost, to small gates:** the lane holds one gate at a time. A few-seconds Vitest-only gate can now wait up to 8 min behind an app gate in the lane, and a second app gate waits behind the first.
- **Cost, to sync-deps:** while it waits for the lane it holds main idle, now for up to 8 min per app gate in the lane ahead of it. It is rare: no `npm ci` ran in the study period.

## Design

1. **Which plans are `app` lane plans: `laneKind`.** A new pure function `laneKind(plan)` in `gate-plan.mjs` returns `'small'`, `'app'` or `'main'`:
   - `'small'` when `isSmallPlan(plan)`, unchanged. Under the tooling spec that includes a `tooling` plan.
   - `'app'` when all of these hold:
     - the plan has an `app` area;
     - it is not full (no `global` or `unknown` path);
     - it has no `scripts` area;
     - none of its `extraTests` is in `SPAWN_RULE_TESTS`, except `BUILD_FILE_SET_TEST` (owner decision 1).

     **Amended 2026-12-30, after gate-reach Part 1** (`2026-12-30-gate-reach-and-branch-gates-design.md`, on main at 739de0501). The outcome is unchanged; only its wording follows the code. Changes:
     - **Before:** the list required every `extraTests` entry to be a file, not a folder filter. An `app` plus `scripts` plan was `'main'` because it carried the `scripts/_lib/` folder filter.
     - **What Part 1 changed:** it removed that filter. A `scripts` path now runs only the scripts tests it reaches, and no RULES test is a folder.
     - **The new wording:** an `app` plus `scripts` plan stays `'main'` by naming the area.
     - **Part 2's branch plans:** a branch plan (`branch: true`) is not full. Once Part 2 exists, it also goes to main, by that field.
     - **Amended 2026-12-31:** Part 2 is on main (959b6fd0f..b0b176d0c). `laneKind` checks `plan.branch === true` first, and gives `'main'`.
   - `'main'` otherwise.

   `isSmallPlan` keeps its meaning, a few tests only. A plan with `app` plus `tooling` is `'app'` when it meets the same conditions.
2. **Choosing the pipe in `runPlan`.**
   - **`'small'`:** queue for the lane, as today.
   - **`'main'`:** queue for main, as today.
   - **`'app'` with cold caches:** queue for main.
   - **Telling warm from cold: a stamp.** A cache file's date can't say whether it's fresh (Facts), so the gate keeps its own stamp.
     - **Writing it:** after a chain exits 0 whose plan ran type-check, ESLint and Prettier, `runPlan` writes `.cache/gate-warm.json`, holding the `process.cwd()` string the chain ran under.
     - **Where it lives:** in `.cache/`, so `shouldClearCaches` removes it with the caches.
     - **The test:** `cachesWarm(worktree)` in `scripts/_lib/review-gate.mjs`, so `gate-plan.mjs` stays pure and the function can be unit-tested. Warm means all of these:
       - the stamp exists;
       - its folder string equals this run's `process.cwd()` exactly, so ESLint's per-folder cache matches;
       - it is newer than `.package-lock.json` in the install Node uses: the nearest `node_modules` at or above the worktree that holds a package (`findInstall` in `scripts/_lib/deps-sync.mjs`), read through a link where there is one;
       - a missing install or lock file counts as cold.
     - **Why it doesn't stick cold:** a gate sent to main for cold caches rewrites the stamp when it passes. So after a dependency bump only the first gate in each worktree goes to main.
     - **Run on every worktree (2027-01-01, 02:34 CT),** each judged with the folder its own stamp names. Until the final review's fix, the test read only the worktree's own `node_modules/.package-lock.json`. There were 67 worktrees (23 link, 18 real install, 7 dot folders only, 19 none), two linked ones more than the Facts count, added in between.

       | Verdict | Old rule | New rule |
       | --- | --- | --- |
       | warm | 13 | 15 |
       | cold: no stamp | 44 | 44 |
       | cold: stamp older than the install | 7 | 8 |
       | cold: no lock file | 3 | 0 |
       | cold: spelling | 0 | 0 |

       - **What changed:** 3 worktrees, each with only dot folders and a stamp. 2 are now warm, and 1 is cold on its stamp's age.
       - **What the run can't show:** spelling, since each stamp is judged with its own folder (all 23 stamps were written under `F:`). The 19 with no `node_modules` have no stamp yet; the unit tests cover them.
       - **What it can take wrongly:** a worktree whose own install is deleted after a passing gate is judged by the install above it, so it can read warm with caches built against the deleted one. At worst that is a slow lane gate, and one that passes 8 min is moved to main.
   - **`'app'` with warm caches:** try the main lock once, without waiting, through a new `tryGateLock({ pipeName, holder })` in `gate-lock.mjs`.
     - **What it resolves:** `{ lock }`, the same lock object `acquireGateLock` gives, when the listen succeeds. When the pipe is held, it resolves `{ holder }`: it connects, reads the holder's line as `acquireGateLock` does, and hangs up without sending a ticket. It never joins the line.
     - **What the holder says:** a gate's holder info gains `full`, true for a full plan and false for any other. sync-deps holds both locks, so a gate behind it waits either way.
     - **Other listen errors:** on any error other than "held", `runPlan` queues for main with `acquireGateLock`, as today.
     - **Main free:** hold it and run as today (owner decision 3).
     - **Main held by a full gate, or by a holder whose line has no `full`:** queue for the lane (owner decision 5).
     - **Main held by a branch gate** (`branch: true` on its line, beside `full: false`): queue for the lane (owner decision 6).
     - **Main held by any other gate:** queue for main with `acquireGateLock`, as today.
     - **After that:** once queued for the lane, the gate stays there even if main frees up meanwhile.
3. **Re-planning under the lock.** Once a gate holds the lane, it plans again (as today) and works out `laneKind` again, along with `cachesWarm` for an `'app'` result. A gate in the lane:
   - stays and runs as small when the kind is now `'small'`;
   - stays and runs as app when the kind is now `'app'` with warm caches. This holds even for a gate that queued as `'small'`, which therefore never tried main. It happens only when the worktree changed during a lane wait of seconds, so the exception to owner decision 3 is accepted;
   - otherwise moves to main (Design 7).

   A gate holding main stays there, as today. The lane's holder line has already told waiters one cap, and it stays. A gate that queued as small and runs as app announced 5 min, but holds up to 8. `describeHoldCap` names both lane caps only for a holder whose line can't be read. So a waiter that gives up after 120 min may name the 5 min cap. Only that message's wording is affected, and the spec accepts it.
4. **The lane kind goes in the plan record, not the environment.**
   - `writePlanRecord({ plan, lane })` gains an optional `lane` field: `'app'` for an app chain in the lane, absent otherwise. `readPlanRecord` returns it.
   - No env var is added (R7).
   - `laneOf` takes the kind as well as the pipe: `laneOf(pipe, kind)`. For `'app'` it returns `APP_LANE_HOLD_CAP_MS`, the same `VITEST_MAX_WORKERS: '1'`, its own label and its own cap hint. The small lane's values don't change.
5. **gate-select can ask to leave the lane.**
   - **When:** with `lane: 'app'` on record, gate-select checks its selection before running Vitest, and asks to leave if any of these holds:
     - `decideSelection` chose the whole suite;
     - the selection holds a file of the `spawn` or `scripts-spawn` project other than `BUILD_FILE_SET_TEST`;
     - it selected more than `APP_LANE_MAX_FILES` for its stage.
   - **How it asks:** it writes a marker file, `LEAVE_LANE_FILE`, in the git dir beside the plan record, holding `{ stage, reason }`, and exits 1. The chain stops there, since its steps are joined with `&&`.
   - **How `runPlan` reads it:** after an app lane chain ends by itself with a non-zero exit, the marker means "leave", and no marker means an ordinary result. After exit 0 it isn't read: gate-select exits 1 once it has written one, so a marker there can only be a stale one (final-review fix, 2027-01-01). After an `'unconfirmed'` cap (Design 8), the marker is ignored: the gate doesn't move.
   - **No stale markers:** `runPlan` deletes any marker before it starts a chain. A marker found after any other chain is deleted and ignored.
   - **Why a file, not an exit code:** every small exit code is taken (Facts).
6. **The gate-runs ledger.** `runPlan` appends one JSON line per gate to `gate-runs.jsonl` in the git common dir, with one `appendFileSync` call per line.
   - **What a line holds:**
     - start and end in ISO time;
     - the pipe and the lane kind;
     - the worktree and the plan label;
     - the exit code and the cap result;
     - any move and its reason.
   - **Time-limit failures (owner, 2026-12-29 ~20:10 CT, "lets do this"):** each lock hold that ran a chain also lists that chain's time-limit failures, each with the time it was seen. What counts:
     - Vitest's own limits: a test or hook that timed out, or a worker call that timed out;
     - the repo's own limits, which its spawn tests use on purpose so that a stall fails below the test timeout: a child process, a git call or a wait that timed out (`spawnChild`, `gitTimeoutError`, the scratch-git runner, `soon`, and the gate-lock test's waits, `handover` among them).
     - An assertion failure that only quotes a timeout doesn't count.
     - **Why:** the Phase 8 revert rule turns on spawn tests failing on a time limit while an app gate ran beside them. Without this field, only a saved log could show that, and only some gates have one.
     - **How:** the gate hands its chain a Vitest reporter list in one environment variable, as it already hands it `VITEST_MAX_WORKERS`. Both Vitest configs read it. Without it they set an empty list, which Vitest treats as none set (an `undefined` crashes Vitest 4.1.12 at start-up), so Vitest's own pick and every run outside a gate stay as they are.
       - The list names Vitest's own pick again, `agent` in a Claude Code shell, then the recording reporter.
       - The reporter writes each failure to a file in the git dir. `runPlan` clears that file before each chain and copies its entries onto the hold afterwards.
       - The variable is the gate's channel to its own chain, not a setting; Design 4's rule for the lane kind stands.
     - **Each hold also carries its chain's cap result,** since a gate that moves runs two chains.
   - **Other failures (owner, 2026-12-29 ~21:20 CT, "Record every failure"):** each hold also notes up to 20 of its chain's other failed tests: where it failed, the error's name, the file and test, the message's first line, an assertion's expected and actual values, and the time seen.
     - **Why:** the time-limit list is a floor. A time-out in wording no pattern knows lands here instead, where Phase 8 can read it. The gate writes no log of its own, since its chain prints straight to the terminal; a log exists only where whoever ran the gate saved one, and only some gates have one.
     - **Scope (owner, 2026-12-29 ~22:50 CT, "Vitest only, say so"):** Vitest stages only, since the notes come from Vitest's reporter. A failure in another stage, such as tooling syntax with its 60 s per-file limit, leaves no note, and Phase 8 lists it as "reason unknown".
     - **How:** the same reporter, writing a second file. A time limit is never also a note, and each Vitest process writes at most 200 notes.
     - **Drift:** the patterns copy the repo's throwers' wording. A test ties each pattern to its thrower's source, so rewording a thrower fails a test instead of quietly lowering the count.
   - **Size:** past about 1 MB the writer renames the file to `gate-runs.1.jsonl` and starts a new one, keeping one old file.
   - **Why:** the first week's numbers need every gate's times and outcome, and saved logs cover only some gates (47 app gates logged against 81 commits). Shipped first (Phase 1), it also gives a before-the-switch baseline.
7. **Moving to main.** A lane gate moves to main when gate-select asks (Design 5), when its kind changes under the lock (Design 3), or when an app gate is capped with a confirmed kill (Design 8).
   - **Order:** it gives back the lane first, then queues for main, as today. The lane is never held while waiting for main, because sync-deps takes them in the other order.
   - **Its place:** it queues with the arrival time of its first queue in this run (owner decision 4). `acquireGateLock` takes an optional `queuedAt`; without one it uses `Date.now()`, as today.
   - **What it prints:** `review-gate: moving to the main lock: <reason>`, then, once it holds main, the plan line again.
   - **What it re-runs:** the chain starts again from the beginning. The record is written with no `lane` and `coverage/` is removed. The tools re-run warm, in about a minute.
   - **At most once:** a gate in main never moves again, so there is no loop.
8. **The app hold cap and a confirmed kill.**
   - **The value:** an app gate in the lane gets `APP_LANE_HOLD_CAP_MS`, 8 min.
     - On the estimate, 34 of 35 warm gates fit. The one that doesn't is 516 s.
     - A gate that hits the cap moves to main keeping its place in main's line (owner decision 4), so it loses little beyond the lane time it overlapped with waiting.
     - Phase 8 counts cap moves.
   - **The new return:** `runGate` resolves `{ code, cap }`, where `cap` is one of:
     - `'none'`: the chain ended by itself;
     - `'confirmed'`: capped, and all three of these hold:
       - the chain's own exit was seen after the kill;
       - no process under it lacked a start time;
       - a second process listing taken after that exit finds no live process descended from the first listing. Descent follows parent pids, each child created after its parent, as `chainProcesses` already checks. A Vitest worker started after the first listing still has a listed parent, so this catches it;
     - `'unconfirmed'`: capped, and any of the above failed, the `KILL_WAIT_MS` give-up and the shell-only case included.
   - **Callers:** `runPlan` and `sync` (`sync-deps.mjs`) both read `code` from the result. Behavior doesn't change for main or small-lane chains.
   - **An app lane gate at the cap:**
     - with `'confirmed'`, it moves to main (Design 7), and the message says it was moved for the cap;
     - with `'unconfirmed'`, it does not move. It exits 1 with the cap line and says the old chain may still be running, so it can't start another in this worktree. Today's process-list hint follows.
   - **A small lane gate at the cap:** unchanged. It exits 1 with today's hint.
9. **Workers.** The lane keeps `VITEST_MAX_WORKERS=1` for app gates. The estimate assumes it. A second worker is the first thing to try if lane app gates run long.
10. **No priority change.** Below-normal priority for the lane was in revision 1. Review 1 raised its cost:
    - **The risk:** when normal-priority threads fill all 16 logical processors, which the full gate's spawn and main groups can do, a below-normal thread runs only on Windows' boosts for starved threads.
    - **What that would cause:** a lane test could then hit its 15 s `testTimeout`, the build-file-set test its 120 s one, or the hold cap. A small-lane cap prints "Report to the owner", so these would be false alarms.
    - **The decision:** priority stays normal. If the first week shows full gates slowed, lowering the lane's priority is the first thing to try before a revert.
11. **review-summary reads a moved gate.** The `moving to the main lock` line is a run boundary. review-summary starts afresh there:
    - zones, the plan, the cap state, failures and stage totals all reset;
    - the plan line that follows is the plan it reads;
    - the summary reports the run in main.
12. **Log lines.**
    - Every lane gate prints its kind on the lane line.
    - A gate that leaves prints the reason (Design 7).
    - Times and outcomes go to the ledger (Design 6), not the log.
13. **Unchanged:**
    - one full gate at a time;
    - sync-deps holding both pipes (its comment about lane waits is updated);
    - the worktree lock;
    - small plans, with their cap and message;
    - gate-select's behavior with no `lane` on record.

## Thresholds and constants

| Name | Value | Why |
|---|---|---|
| `APP_LANE_HOLD_CAP_MS` | 8 min | On the estimate, 34 of 35 warm gates fit; a capped gate keeps its place in main's line |
| `APP_LANE_MAX_FILES` | 60 app, 30 scripts | 40 of 45 app gates ran at most 49 and 24 |
| Lane worker cap | 1 (unchanged) | The estimate assumes it |
| Lane priority | normal (unchanged) | Design 10 |

## Phases

**Order:** this builds after the tooling spec (`2026-12-28-hooks-gate-area-design.md`), so `laneKind` sees the `tooling` area and the `tooling-syntax` stage.

**The gates:** Phases 1–6 each touch a file `classifyPath` calls `global`, so each runs a full gate. Phase 7 is docs and `guarded` files.

1. **The ledger and the warm stamp** (Design 6, and Design 2's stamp and `cachesWarm`).
   - **Files:** `scripts/review-gate.mjs` and `scripts/_lib/review-gate.mjs` with their tests.
   - **Effect:** nothing reads the stamp yet. The ledger starts the baseline.
   - **Ship:** push.
2. **`runGate` reports a cap and whether the kill was confirmed** (Design 8's `runGate` half).
   - **Files:**
     - `scripts/_lib/gate-runner.mjs` and its test;
     - `scripts/review-gate.mjs`;
     - `scripts/sync-deps.mjs` and `scripts/_lib/sync-deps.test.mjs`, reading `code` from the new shape with no change in behavior.
   - **Ship:** push.
3. **The lock: try once, say whether the holder is full, and keep an arrival time** (Design 2's `tryGateLock` and the holder's `full`, Design 7's `queuedAt`).
   - **Files:** `scripts/_lib/gate-lock.mjs` and its tests, plus `scripts/review-gate.mjs` passing `full` in its holder info.
   - **Effect:** gates start announcing `full`, which no gate reads yet.
   - **Ship:** push.
4. **gate-select can ask to leave** (Designs 4 and 5).
   - **Files:**
     - `scripts/gate-select.mjs`;
     - `scripts/_lib/gate-select.mjs`;
     - the plan record's `lane` field and the `LEAVE_LANE_FILE` helpers in `scripts/_lib/review-gate.mjs`;
     - their tests: six files.
   - **Effect:** nothing writes `lane: 'app'` yet, so behavior doesn't change.
   - **Ship:** push.
5. **review-summary reads a moved gate** (Design 11).
   - **Files:** `scripts/_lib/review-summary.mjs`, its test and fixtures.
   - **Ship:** push.
6. **App plans take the lane** (Designs 1–3, 7, 8's `runPlan` half, and 12).
   - **Files:**
     - `scripts/_lib/gate-plan.mjs`: `laneKind`, `laneOf(pipe, kind)` and the two constants;
     - `gate-plan.test.mjs`;
     - `scripts/review-gate.mjs`: main first, re-planning and the move;
     - its tests;
     - `describeHoldCap`'s wording in `gate-lock.mjs`, and the lines in `gate-lock.test.mjs` that pin it;
     - the lane-wait comment in `sync` in `sync-deps.mjs`.

     That is about nine files, over the soft five, on purpose: this is the one commit that switches the change on.
   - **Ship:** push. Reverting this commit switches it off, and Phases 1–5 stay inert. The docs commit `870ea1a29` and the final review's fix commit ("As built") are reverted with it, newest first, in one push, so no doc describes a lane that is off. Owner decision 2 notes how worktrees branched before a revert behave.
7. **Docs:**
   - the `CLAUDE.md` commit-gate sentence;
   - `scripts/README.md`;
   - `.claude/agents/implementer.md`, restating its poll bound. A gate that moves can wait for the lane, hold it up to 8 min, wait up to 120 min for main, then hold main up to 75 min. After this edit, run `.claude/hooks/tests/claim-gate.test.mjs` by hand: only CI runs it;
   - a decision-4 status line in `2026-12-23-gate-small-lane-design.md`, citing owner decision 2;
   - this spec's As built notes.
8. **The first week, starting from Phase 6's push** (owner decision 2).
   - **The data:** the ledger (Design 6), against its own baseline from Phase 1 on. Time-limit failures come from the ledger's own field, and other failures from its notes (Design 6). Saved logs add detail where they exist.
     - Every time-limit count is a floor, reported as "at least N". Before the recommendation, the notes of every hold that has any are read for time-outs the patterns missed, a passing gate's included: a lane hold can be capped mid-run, notes written, and its gate then move and pass in main.
   - **What it measures:**
     - lane app holds, and moves to main by reason;
     - caps, confirmed or not;
     - full gates' Vitest times with and without an app gate beside them;
     - any gate, full or lane, that failed on a time limit while the two overlapped, against the week's other time-limit failures;
     - small-lane caps.
   - **Enough data:** the week counts once at least 10 full gates have overlapped an app lane gate. The week includes New Year's Day, so it may fall short. If it does, it runs on for up to a second week, then reports what it has.
   - **What happens next:** the result goes to the owner with the numbers and a recommendation: keep, keep with the lane lowered (Design 10), or revert Phase 6.
     - The author proposes reverting at once if a full gate's spawn test fails on a time limit twice while an app lane gate overlapped it. "While" means the failure's own time falls inside the app gate's hold.
     - Below that, it is the owner's call.

## Tests (TDD)

- **`laneKind`:** a table with these rows:
  - full and `global` plans;
  - `app`;
  - `app` with the build-file-set test;
  - `app` with another spawn test;
  - `app` plus `scripts`;
  - `app` with `tooling`;
  - `tooling` alone;
  - small;
  - `scripts`.

  (Amended 2026-12-30: the "`app` with a folder filter" row is gone, since no plan can have one after gate-reach Part 1.)
- **`laneOf(pipe, kind)`:** the small and app kinds give their caps, `env`, labels and hints; main gives no `env`.
- **The stamp and `cachesWarm`:**
  - a passing chain with the tool stages writes the stamp; a failing one, or one without those stages, doesn't;
  - warm;
  - cold with no stamp;
  - cold under another folder spelling;
  - cold with a stamp older than `.package-lock.json`;
  - cold with no lock file.
- **The ledger:**
  - each gate writes one line with every field;
  - a moved gate's line records the move;
  - past the size limit, the file rotates to `gate-runs.1.jsonl`.
- **`tryGateLock`:** takes a free pipe; on a held one, resolves the holder's info, `full` included, without joining its line, and the holder's line gains no waiter.
- **`acquireGateLock` with `queuedAt`:** an older ticket ranks ahead of a waiter that queued earlier in wall time.
- **gate-select with `lane: 'app'`:**
  - each of these writes the marker and exits 1 without running Vitest: a whole-suite decision, a spawn-project file other than the build-file-set test, an over-cap count;
  - a whole-suite decision includes the scripts stage's own (`scriptsRunAllReason`, gate-reach Part 1), and a spawn-project file includes one that only the spawned-script walk selected (amended 2026-12-30);
  - a small selection with the build-file-set test runs;
  - with no `lane`, nothing changes.
- **`runGate`:**
  - a normal end gives `cap: 'none'`;
  - a cap with the chain's exit seen and a second listing that holds the gate's own process but no survivor gives `'confirmed'`;
  - each of these gives `'unconfirmed'`: the give-up timer, the shell-only case, a process without a start time, a descendant in the second listing, a second listing without the gate's own process (an empty one included). A real listing always holds the process taking it, so one without it means the listing tool failed silently (ruling R2, 2026-12-29).
- **`sync`:** still logs "failed: the install step exited with code N" from the new result.
- **`runPlan`:**
  - an app gate takes main when main is free; the lane when a full gate holds main, or a holder with no `full`; and main's line when any other gate holds it;
  - a listen error other than "held" queues for main. The mapping is a pure table row; the catch that feeds it has no CLI test, since no portable way makes a named-pipe listen fail otherwise, and the reviewer checks it by eye;
  - cold caches send an app gate to main;
  - a marker, and a confirmed app cap, each move the gate to main once, with its first `queuedAt`;
  - an unconfirmed app cap exits 1 without moving, even with a marker present;
  - a stale marker before a chain is deleted;
  - a marker after a main chain is ignored;
  - a small-lane cap still exits 1 with today's hint.
- **review-summary:** a log with a capped lane run, the move line and a passing main run reads as passing, with the main run's plan and stages. So does one whose lane run ended on gate-select's leave line (amended 2026-12-30).

## Data dependencies

No tables, migrations or APIs. Four new local files:
- `.cache/gate-warm.json`, per worktree;
- `gate-runs.jsonl` and its one rotated copy, in the git common dir;
- `review-gate-time-limits.jsonl` and `review-gate-failures.jsonl`, per worktree in its git dir. `runPlan` clears both before each chain.

One environment variable, `REVIEW_GATE_VITEST_REPORTERS` (Design 6). The gate sets it for its own chain only, as it already sets `VITEST_MAX_WORKERS`. Nothing in `api/` reads it, no person sets it, and it is never present on Vercel or Railway, so it goes in `scripts/README.md`, not `docs/ENVIRONMENT.md`.

The lane kind travels in the plan record, and the leave request is a file in the git dir.

## Open questions for the owner (defaults in bold; all three taken as the default, 2026-12-29)

1. `APP_LANE_HOLD_CAP_MS` 8 min, and `APP_LANE_MAX_FILES` 60 app / 30 scripts: **yes**.
2. The revert rule for the first week (Phase 8): **revert at once on two overlapped spawn time-limit failures in full gates; otherwise the owner decides from the numbers**. It was widened to branch gates on 2026-12-31 ("Count it"). On 2027-01-01 it was narrowed by the same-test check: a strike counts only if its test has never timed out without an app lane hold beside it (owner decision 6, "The same-test check").
3. Normal priority for the lane, as today (Design 10): **yes**.

## Found along the way

- **The full gate's long pole is the scripts Vitest stage.** It is 64% of a full gate at about 4 effective Vitest workers of 15. Speeding it up would shorten every wait behind a full gate, app or not. Per the owner rule of 2026-12-27, that needs its own time-saved check first. Not in scope here.
- **The reason Design 1 first gave for keeping `app` plus `scripts` out of the lane is gone** (2026-12-30). Since gate-reach Part 1, such a gate runs only the scripts tests its change reaches, not the whole scripts suite. It stays out by area name, as approved.
  - If it were let in, Design 5's checks would still apply to its scripts stage.
  - Whether to let it in is a question for after the first week's numbers, not this build.
- **Two `research-ledger` gates on 12-25/26 waited 19–27 min in the main lock with plans that look small** (`guarded+docs+python`). The same worktree used the lane on 12-26 at 12:32. The likely cause is that the worktree's branch predated the lane commit, since each worktree runs its own `review-gate.mjs`. Unverified.

## Not in scope

- Two full gates at once (turned down in the small-lane spec).
- Changing gate-select's whole-suite rule.
- A second lane slot.
- Lowering the lane's priority (Design 10), unless the first week calls for it.

## As built (2027-01-01)

Built by subagent-driven execution of `docs/superpowers/plans/2026-12-29-app-plans-small-lane.md`. Tasks 1–6 are on `main`, Task 7 is the docs, and Task 8 is the first week.

- **Commits:**
  - Task 1, the ledger and the warm stamp: `bacaa979e`.
  - Task 2, `runGate` says whether a capped chain was confirmed dead: `15264b209`, fixed by `c21e21389`.
  - Task 2b, time-limit failures in the ledger (the first amendment): pushed as `f3ed8a925..d3924391b`.
  - Task 2c, every other failure (the second amendment): pushed as `c87a10026..02bf9d669`.
  - Task 3, the lock tries once, says whether the holder is full and keeps an arrival time: pushed as `739de0501..09120fe88`.
  - Task 4, gate-select asks to leave: pushed as `f52499cfd..f0a5bfce8`.
  - Task 5, review-summary reads a moved gate: `8fe451d92`.
  - Task 6, app plans take the lane: `239fcacac`, pushed 2027-01-01 00:58 CT. It is the switch-on commit: revert it to switch the lane off for app gates, with the two commits Phase 6's "Ship" names.
  - Task 7, the docs (CLAUDE.md, `scripts/README.md`, the agent files and this spec): `870ea1a29`, pushed 2027-01-01 01:49 CT.
  - Final-review fixes, one commit, `9ad20c61a`: `cachesWarm` judges the install Node uses (Design 2), a passing lane chain no longer reads a leave request (a stale one could run the gate again in main), and the ledger's `mainHolder` is `cold` for an app gate with cold caches.
- **Task 6's picks where the plan was silent:**
  - two move reasons, `its plan no longer fits the small lane` and `its caches are cold`;
  - the lane's label, `small lane`, for an app gate too;
  - a warning line when `tryGateLock` rejects, `<message>; queueing for the gate lock instead`.
- **Lane priority:** the constants table says normal. Since `70e0ca8f8` (2026-12-31) every gate chain, in either lock, runs at below-normal CPU priority, so the first week measures with it in place.
- **First-week check:** booked in the follow-up list for 2027-01-08 (`docs/tmp/follow-ups/2027-01-08-app-lane-first-week.md`, main checkout, untracked).
