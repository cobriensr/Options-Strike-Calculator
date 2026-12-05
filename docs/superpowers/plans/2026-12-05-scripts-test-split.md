# Scripts Tests: Their Own Vitest Run — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the `scripts/_lib/` Vitest files into their own config and command, so `npm run test`, `test:run` and `test:coverage` run only the `src/` and `api/` tests, while every full gate and every CI run still runs the scripts tests as a separate stage and job.

**Architecture:** A standalone `vitest.scripts.config.ts` owns the scripts test lists. `vite.config.ts` first imports them (no behaviour change), then drops them. The gate gains a `scripts-vitest` stage, opened in the log by a marker line that `node scripts/review-gate.mjs stage scripts-vitest` prints. A partial plan picks its Vitest stages from the folders of the tests it runs (`plan.vitest`), and its plan line names them in brackets so review-summary can rebuild them. CI gets a `scripts-vitest` job that `app` waits on.

**Tech Stack:** Vitest 4 (projects, `--config`), Node ESM scripts under `scripts/`, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-05-scripts-test-split-design.md` (owner-approved 2026-12-05 11:09 CT). Precondition met: the CI test split landed in full (ee3a1b363).

## Global Constraints

- The config file is `vitest.scripts.config.ts` at the repo root. Never `vitest.config.ts`: Vitest would load it before `vite.config.ts` for every bare `vitest` command.
- `vitest.scripts.config.ts` stands alone. It doesn't import `vite.config.ts`, and it has no `plugins`, no `define` and no `coverage` block.
- Its root `test` settings: `environment: 'node'`. `globals`, `testTimeout`, `hookTimeout`, `setupFiles` and `globalSetup` are the same values as in `vite.config.ts` (`true`, `15_000`, `60_000`, `['./src/__tests__/setup.ts']`, `['scripts/_lib/deps-sync-global-setup.mjs']`). It has no root `include`.
- Its exports:
  - `SCRIPTS_TEST_INCLUDE = ['scripts/_lib/**/*.{test,spec}.{ts,mjs}']`.
  - `SCRIPTS_SPAWN_TEST_FILES`: the 32 `scripts/_lib/` entries now in `SPAWN_TEST_FILES`, sorted.
- Its projects, both `extends: true`:
  - `scripts-spawn`: `include: SCRIPTS_SPAWN_TEST_FILES`, `sequence: { groupOrder: 1 }`, `maxWorkers: Math.min(6, Math.max(1, availableParallelism() - 1))`.
  - `scripts-main`: `include: SCRIPTS_TEST_INCLUDE`, `exclude: [...configDefaults.exclude, ...SCRIPTS_SPAWN_TEST_FILES]`, `sequence: { groupOrder: 2 }`.
- New scripts in `package.json`: `"test:scripts": "vitest run --config vitest.scripts.config.ts"` and `"pretest:scripts": "node scripts/check-deps-sync.mjs"`.
- `review:steps` becomes 11 segments:
  - segment 9 is `node scripts/review-gate.mjs stage scripts-vitest`;
  - segment 10 is `vitest run --config vitest.scripts.config.ts`;
  - segment 11 is `node scripts/review-gate.mjs seal`;
  - segments 1–8 are unchanged.
- New stage in `gate-stages.mjs`: `{ id: 'scripts-vitest', label: 'scripts tests' }`, placed right after `coverage-floor`.
- The marker line: `review-gate: stage <id>`.
- The plan-line brackets: `review-gate: plan <label> [<stage ids joined by +>], …`. They appear only on a partial plan that runs a Vitest stage.
- The CI job:
  - id `scripts-vitest`, name `Scripts Tests (Vitest)`;
  - `needs: [changes]`, with the shared `if:` that `checks`, `vitest`, `app` and `audit` use;
  - `timeout-minutes: 20`;
  - env `FORCE_JAVASCRIPT_ACTIONS_TO_NODE24: true` and `NODE_OPTIONS: '--max-old-space-size=6144'`.
- `app` gets `needs: [changes, checks, vitest, scripts-vitest]`.
- Counts at baa706743:
  - 123 scripts test files (63 `.ts`, 60 `.mjs`); 32 of them spawn child processes.
  - `src/` + `api/` hold 848 test files; `TEST_INCLUDE` resolves to 971.
  - The spec's 120 and 31 are from before the CI split.
- No task touches a Railway watch path, so the 15:00 CT hold doesn't apply. The controller pushes (`git push origin HEAD:main`). Implementers never push.
- Run the gate from PowerShell at the uppercase path `F:\dev\strike-calculator\.worktrees\gate-tiers`.
- No new app tests for the five files that earn less coverage without the scripts tests (spec, Out of scope).

## Review Focus

1. **The marker after PowerShell's `npm : ` prefix.** `npm : review-gate: stage scripts-vitest` still opens the scripts zone, as the other gate lines allow. (Task 2)
2. **A typo in the marker's id.** `stage scripts-vitst` exits 1, so the chain stops. A log that ends there shows `scripts tests` as not reached, never as pass, and `reviewOk` is false. (Task 2)
3. **A plan line in the old format.** `review-summary.mjs` is a hand-run CLI that reads any log, including one from before this change. A `scripts` or `guarded` plan line with no brackets makes `parsePlanLine` return null, and the summary falls back to a full plan. A failing test in that log then fails the summary, and the CLI exits 1. It never passes it as skipped. (Task 3)
4. **Brackets that don't belong.** A bracket group after `full` or `nothing`, or one naming a stage that isn't a Vitest stage, makes `parsePlanLine` return null. The summary then falls back to a full plan, as it does today for an unreadable line. (Task 3)
5. **The old habit after Task 5.** `npx vitest run scripts/_lib/<file>` fails loudly ("No test files found", exit 1) and never passes with zero tests. The app config never sets `passWithNoTests`. (Task 5)

## Deviations from the spec (builder's calls)

1. **Phase 2 lands as two reviewed commits, pushed together** (Tasks 2 and 3), not as one.
   - Task 2 is the stage, its marker command and the summary's handling of it. Task 3 is the plan, the chain and CI.
   - Each commit passes its own gate, and main only ever gets both at once, so the "lands together" rule holds at the push.
   - Between the two commits, a full-gate log has no marker, so its summary would pass `scripts tests` by the pass rule. Only that unpushed gate log is affected.
2. **`parsePlanLine` is stricter than the spec.**
   - It reads only Vitest stage ids in the brackets. `VITEST_STAGES` is `['vitest', 'scripts-vitest']`, exported from `gate-stages.mjs`. The spec said "an id not in STAGES", which would let `[eslint]` add a stage.
   - Brackets after `full` or `nothing` give null.
   - A `scripts` or `guarded` label with no brackets also gives null (Review Focus 3). Since `buildPlan` always gives such a plan tests, its line always has brackets, so a line without them isn't from this gate.
3. **Whose result a line is.** A `FAIL` line, an unhandled error or a totals line belongs to the last Vitest zone the log entered (`state.vitestStage`, `'vitest'` until a zone is entered). So lines in the coverage-floor zone go to `vitest`, and lines in the seal zone go to `scripts-vitest` once its zone opened. Today every zone from `vitest` on feeds `vitest`; this keeps that rule per run.
4. **`pass-two-vitest.txt` is a mixed partial plan**, `guarded+scripts [vitest+scripts-vitest]`. The full-plan case with both runs is the spliced `pass.txt`.
5. **The seal is unchanged.** The plan record and the seal marker keep `{ full, areas }`. `readPlanRecord` already rebuilds the plan from named fields, so it drops `vitest`.
6. **Task 5 also fixes two stale counts:**
   - `ci.yml`'s "970 test files" heap comment on the `vitest` job;
   - `docs/DEPLOYMENT.md`'s test-file counts (lines 66 and 73–76), which date from 2026-10-29.
7. **`isNothingToCheck` reads the areas, not the stages.** It becomes true only for a plan that is not full and has no area in `SEALED_AREAS`.
   - The problem with the old definition: once the Vitest stages come from `plan.vitest`, a `guarded` plan with no tests would reduce to the seal alone. `run` would then seal it without the lock and without running anything, before `chainFor`'s empty-Vitest throw could fire.
   - With areas, such a plan reaches `chainFor` and throws, so the spec's rule holds for `guarded` as well as `scripts`.
   - Every real plan gets the same answer as today. A `guarded` plan always has tests: `gate-plan.test.mjs:440` pins that every guarded pattern has a `RULES` row, and `:447` that every row has tests.

**Before Task 1 (controller).** Commit the spec and this plan together, as a docs-only commit: `docs(test): Add the scripts test split spec and plan`. Push it with Task 1.

---

### Task 1: The scripts config and `npm run test:scripts` (spec Phase 1)

**Files:**
- Create: `vitest.scripts.config.ts`
- Modify: `vite.config.ts:13-69` (the two lists)
- Modify: `package.json` (`test:scripts`, `pretest:scripts`)
- Modify: `scripts/check-deps-sync.mjs:48` (`VITEST_FOLLOWS`)
- Modify: `scripts/_lib/gate-plan.mjs:97` (the new config is `global`)
- Test: `scripts/_lib/spawn-test-group.test.mjs`, `scripts/_lib/deps-sync-entry.test.mjs`, `scripts/_lib/gate-plan.test.mjs:140-141`

**Interfaces:**
- Produces:
  - `vitest.scripts.config.ts` exports `SCRIPTS_TEST_INCLUDE: string[]` and `SCRIPTS_SPAWN_TEST_FILES: string[]` as named exports, and the config as the default export.
  - `vite.config.ts` still exports `TEST_INCLUDE` and `SPAWN_TEST_FILES` with the same 971 and 34 resolved entries as today:
    - `TEST_INCLUDE = ['src/**/*.{test,spec}.{ts,tsx}', 'api/**/*.{test,spec}.{ts,tsx}', ...SCRIPTS_TEST_INCLUDE]`;
    - `SPAWN_TEST_FILES = ['api/__tests__/no-database-guard.test.ts', 'api/__tests__/vercel-ignore-command.test.ts', ...SCRIPTS_SPAWN_TEST_FILES]`, still sorted.

- [ ] **Step 1: Write the failing tests.**
  - In `spawn-test-group.test.mjs`, add `describe('vitest.scripts.config.ts')`. It imports the default export and both lists from `'../../vitest.scripts.config.ts'`, beside today's `vite.config.ts` import.
    - `it('takes globals, the timeouts, setupFiles and globalSetup from vite.config.ts')`: for each of `globals`, `testTimeout`, `hookTimeout`, `setupFiles` and `globalSetup`, `expect(scripts.test[key]).toEqual(config.test[key])`.
    - `it('runs in node, with no coverage, plugins or define')`:
      - `scripts.test.environment` is `'node'`;
      - `scripts.test.coverage`, `scripts.plugins` and `scripts.define` are `undefined`.
    - `it('has only the scripts-spawn and scripts-main projects, both extending the root, and no root include')`: the same shape checks as today's 620/631, by project name.
    - `it('orders, sizes and splits its projects as the app config does')`:
      - groupOrder 1 and 2;
      - `scripts-spawn`'s `maxWorkers` equals the app `spawn` project's;
      - `scripts-spawn.include` is `SCRIPTS_SPAWN_TEST_FILES`, and `scripts-main.include` is `SCRIPTS_TEST_INCLUDE`;
      - `scripts-main.exclude` is `[...configDefaults.exclude, ...SCRIPTS_SPAWN_TEST_FILES]`.
    - `it('keeps SCRIPTS_SPAWN_TEST_FILES sorted and under scripts/_lib/')`.
    - `it('is where vite.config.ts takes its scripts lists from')`:
      - `TEST_INCLUDE.slice(-1)` equals `SCRIPTS_TEST_INCLUDE`;
      - `SPAWN_TEST_FILES.filter((f) => f.startsWith('scripts/'))` equals `SCRIPTS_SPAWN_TEST_FILES`.
      - Task 5 replaces this test.
  - In `deps-sync-entry.test.mjs`:
    - add `'pretest:scripts'` to the `it.each` at 455-461 (its script is `node scripts/check-deps-sync.mjs`);
    - add it to the "is silent under %s" `it.each` at 241-254;
    - add `it('gives the scripts config the same globalSetup')`, which expects `['scripts/_lib/deps-sync-global-setup.mjs']`.
  - In `gate-plan.test.mjs`, add the classify row `['vitest.scripts.config.ts', 'global']` beside 140-141.

- [ ] **Step 2: Run the three files and see them fail.**
  - Run: `npx vitest run scripts/_lib/spawn-test-group.test.mjs scripts/_lib/deps-sync-entry.test.mjs scripts/_lib/gate-plan.test.mjs`
  - Expected: FAIL. The new config doesn't exist, `pretest:scripts` is missing, and the classify row reads `unknown`.

- [ ] **Step 3: Make them pass.**
  - Write `vitest.scripts.config.ts` per Global Constraints:
    - imports: `defineConfig` and `configDefaults` from `'vitest/config'`, and `availableParallelism` from `'node:os'`;
    - a header comment naming the spec and the "never `vitest.config.ts`" rule.
  - Rebuild the two lists in `vite.config.ts` from the imports, per Interfaces, and say where they come from in the comment above them.
  - Add the two `package.json` scripts.
  - Add `'pretest:scripts'` to `VITEST_FOLLOWS`.
  - Add `'vitest.scripts.config.ts'` after `'vitest.shard.config.ts'` in gate-plan's `global` list.

- [ ] **Step 4: Prove it.**
  - Run: `npm run test:scripts`. Expected: `Test Files  123 passed (123)`, or more if tests landed since. Every file runs under `scripts-spawn` or `scripts-main`.
  - Run: `npm run review` (PowerShell, uppercase `F:\`). Expected: sealed, and the Vitest `Test Files` total is the same as before this task.
- [ ] **Step 5: Commit.**
  - Stage the eight files by path.
  - Subject: `build(test): Add the scripts Vitest config and npm run test:scripts`.
  - Body: the gate's Vitest `Duration` line and the chain's wall time, labelled `baseline (one Vitest run):`. Task 6 reads them from `git log`.

---

### Task 2: The `scripts-vitest` stage, its marker command and its summary zone (spec Phase 2, first commit)

**Files:**
- Modify: `scripts/_lib/gate-stages.mjs` (the stage, and `VITEST_STAGES`)
- Modify: `scripts/review-gate.mjs` (the `stage <id>` command, `USAGE`, the header comment)
- Modify: `scripts/_lib/review-summary.mjs` (the marker zone; results per Vitest stage)
- Modify: `scripts/review-summary.mjs:9-17` (the header lists nine stages, "eight skipped" for a nothing-to-check run)
- Modify (splice): `scripts/_lib/review-summary-fixtures/pass.txt`, `pass-cached.txt`, `pass-after-wait.txt`, `fail-seal.txt`
- Create: `scripts/_lib/review-summary-fixtures/fail-scripts-vitest.txt`, `fail-ends-in-scripts-vitest.txt`, `fail-hold-cap-scripts-vitest.txt`, `fail-vitest-child-banner.txt`
- Test: `scripts/_lib/review-summary.test.mjs`, `scripts/_lib/review-gate.cli.test.mjs`

**Interfaces:**
- Produces:
  - `gate-stages.mjs` exports `STAGES`, nine entries in this order: type-check, eslint, prettier, vite, build-output, vitest, coverage-floor, scripts-vitest, seal.
  - `gate-stages.mjs` exports `VITEST_STAGES = Object.freeze(['vitest', 'scripts-vitest'])`.
  - `node scripts/review-gate.mjs stage <id>`:
    - for an id in `STAGES`, prints `review-gate: stage <id>` on stdout and exits 0;
    - for any other id, throws a plain `Error` naming the id, which `main` prints as `review-gate stage failed: …`, exit 1;
    - with no id or more than one argument, prints `USAGE` and exits 2.
  - `USAGE` is `'usage: node scripts/review-gate.mjs <clear|seal|check|run [--full]|stage <id>>'`.

- [ ] **Step 1: Write the failing CLI tests** in `review-gate.cli.test.mjs`.
  - `stage scripts-vitest` exits 0 and prints exactly `review-gate: stage scripts-vitest`.
  - `stage vitest` exits 0.
  - `stage scripts-vitst` exits 1, and stderr names `scripts-vitst`.
  - `['stage']` and `['stage', 'vitest', 'seal']` join the usage `it.each` at 480-497, which expects the new `USAGE`.

- [ ] **Step 2: Splice the old fixtures and write the new ones.**
  - **Splice.** In `pass.txt`, `pass-cached.txt` and `pass-after-wait.txt`, insert these lines right after the `coverage floor: OK` line:
    - `review-gate: stage scripts-vitest`;
    - a ` RUN  v4.1.12 <root>` banner, with the root the file already uses;
    - ` Test Files  123 passed (123)`;
    - `      Tests  6890 passed (6890)`.

    In `fail-seal.txt`, insert the same lines at the same point.
  - **New fixtures.** Each is a full log, built from `pass.txt`:
    - `fail-scripts-vitest.txt`: the scripts run has one ` FAIL  scripts/_lib/gate-plan.test.mjs > chainFor > …` line, its totals read `1 failed | 122 passed (123)`, and the log ends without a seal line.
    - `fail-ends-in-scripts-vitest.txt`: the log ends after the scripts run's `RUN` banner and a few progress lines.
    - `fail-hold-cap-scripts-vitest.txt`: the same as the last, then `review-gate: the chain hit the 75 min hold cap …`.
    - `fail-vitest-child-banner.txt`: inside the app run, a ` FAIL  api/__tests__/no-database-guard.test.ts > …` failure whose message holds a child run's own ` RUN  v4.1.12 …` and ` Test Files  1 failed (1)` lines. After the message come the app run's own totals, `1 failed | 717 passed | 1 skipped (719)`. The log ends after them, with no floor line and no marker.

- [ ] **Step 3: Write the failing summary tests** in `review-summary.test.mjs`.
  - **The stage pins.** Pin the nine ids and labels (118-131), with `scripts tests` at index 7, and pin `VITEST_STAGES`.
  - **Counts.** Every count that follows from eight stages rises by one. Line numbers are at baa706743:
    - `expectedStatuses(8, …)` at 138, 206, 665, 679, 688, 699, 1121, 1152, 1251, 1377, 1392, 1462, 1537, 1563, 1586 and 1600;
    - `toHaveLength(9)` at 145, 434, 521, 543, 592, 1799 and 1817;
    - `toHaveLength(10)` at 1258 and 1857;
    - `stageLines(...).toHaveLength(8)` at 1265 and 1393;
    - `slice(0, 8)` at 146, 156 and 438;
    - `fail-seal.txt`'s passing-stage index at 317-318 moves from 7 to 8;
    - the 8-word status list at 355-364 gains a ninth word;
    - the CLI's "seven stages it skipped" (1811) becomes "eight".
  - **pass.txt.**
    - `it('shows each Vitest run its own totals')`: the vitest line holds `Test Files 718 passed | 1 skipped (719)` and `Tests 16179 passed | 4 skipped (16183)`; the scripts tests line holds `Test Files 123 passed (123)` and `Tests 6890 passed (6890)`; neither holds the other's.
  - **fail-scripts-vitest.txt.**
    - `scripts-vitest` fails, and its details are the `FAIL` name, then its totals;
    - `vitest` passes, with the app totals in its note;
    - seal is not reached.
  - **fail-ends-in-scripts-vitest.txt.**
    - `scripts-vitest` fails with `no result: the log ends in this stage`;
    - `vitest` and `coverage-floor` pass.
  - **fail-hold-cap-scripts-vitest.txt.**
    - `scripts-vitest` fails, and its first detail is the hold-cap line.
  - **fail-vitest-child-banner.txt.**
    - `vitest` fails, with the `FAIL` name and the app's `1 failed | 717 passed | 1 skipped (719)` totals;
    - `scripts-vitest` is not reached;
    - the child's `1 failed (1)` totals appear in no stage's note.
  - **Marker edge cases** (each made with `insertBefore` or `cutAfter` on `pass.txt`):
    - `npm : review-gate: stage scripts-vitest` opens the zone (Review Focus 1);
    - a ` RUN  v…` line after the marker leaves the zone at `scripts-vitest`;
    - a log that has `review-gate stage failed: no stage scripts-vitst …` after the floor line and then ends shows `scripts tests` as not reached, and `reviewOk` is false (Review Focus 2).

- [ ] **Step 4: Run both test files and see them fail.**
  - Run: `npx vitest run scripts/_lib/review-summary.test.mjs scripts/_lib/review-gate.cli.test.mjs`
  - Expected: FAIL on the new pins and cases.

- [ ] **Step 5: Implement.**
  - **gate-stages.mjs.** Add the stage and `VITEST_STAGES`.
  - **review-gate.mjs.**
    - Add a `stage` entry to `COMMANDS`, and an arity rule so that `stage` takes exactly one argument. Today's `FLAGS` check would reject any argument at all.
    - Import `STAGES` from `./_lib/gate-stages.mjs`.
    - Give `stage` a line in the header comment.
  - **review-summary.mjs.**
    - Add `STAGE_MARKER = /^(?:\S+ : )?review-gate: stage scripts-vitest$/` and a `ZONE_STARTS` row for `ZONE['scripts-vitest']` that matches only it.
    - Replace the global `failedTests`, `vitestErrors`, `testFiles` and `tests` with one record per id in `VITEST_STAGES`, filled for `state.vitestStage` (Deviation 3).
    - `settleVitest`, `detailsFor` and the pass note run per Vitest stage: `VITEST_STAGES.includes(id)` where the code tests `id === 'vitest'` today.
    - `floorViolations` stays global.

- [ ] **Step 6: Run both files, then the gate.**
  - Run: `npx vitest run scripts/_lib/review-summary.test.mjs scripts/_lib/review-gate.cli.test.mjs`. Expected: PASS.
  - Run: `npm run review`. Expected: sealed. Its log has no marker yet (Deviation 1).

- [ ] **Step 7: Commit.** Don't push.
  - Subject: `feat(gate): Add the scripts-vitest stage, its marker command and its summary zone`.

---

### Task 3: The plan, the chain and CI run the scripts config (spec Phase 2, second commit; push point)

**Files:**
- Modify: `scripts/_lib/gate-plan.mjs`:
  - the `Plan` typedef and `buildPlan`;
  - `vitestStagesOf`, `stagesFor` and `chainFor`;
  - `formatPlanLine`, `PLAN_LINE` and `parsePlanLine`.
- Modify: `scripts/_lib/review-summary.mjs:65` (`FULL_PLAN` gains `vitest: []`)
- Modify: `package.json` (`review:steps`, segments 9 and 10)
- Modify: `scripts/_lib/review-gate.fixtures.mjs`:
  - `planLine(label, count, mergeBase, vitest = [])`;
  - `RAN_MARKER_CHAIN` (208-209) is a single `node -e` with no seal. It gains ` && vitest run --config vitest.scripts.config.ts` on the end, so a partial plan finds a scripts segment in it. None of its users let the chain run in full: each asserts that `ran.txt` is never written.
- Test: `scripts/_lib/review-gate.test.mjs:557-567,578`. These compare a `buildPlan` result with `readPlanRecord()`. They now compare it with that plan minus `vitest`, and a new assertion pins that the record drops the field (Deviation 5).
- Modify (plan lines): `scripts/_lib/review-summary-fixtures/pass-scripts-plan.txt`, `pass-guarded-plan.txt`, `fail-scripts-plan-eslint.txt`
- Create: `scripts/_lib/review-summary-fixtures/pass-two-vitest.txt`
- Modify: `.github/workflows/ci.yml` (the new job, `app`'s `needs`, the `app` filter)
- Test: `scripts/_lib/gate-plan.test.mjs`, `scripts/_lib/review-gate.plan.cli.test.mjs`, `scripts/_lib/review-summary.test.mjs`, `scripts/_lib/ci-split.test.mjs`

**Interfaces:**
- Consumes: `STAGES` and `VITEST_STAGES` from Task 2; `stage <id>` from Task 2.
- Produces:
  - `Plan` gains `vitest: string[]`. These are Vitest stage ids in `STAGES` order, placed after `extraTests` in the object.
  - `export function vitestStagesOf(tests: string[]): string[]` sorts each path into a stage:
    - a path under `src/` or `api/` gives `vitest`;
    - a path under `scripts/` gives `scripts-vitest`;
    - any other path throws `gate-plan: <path> is under neither src/, api/ nor scripts/`.
  - `buildPlan` sets `vitest: vitestStagesOf(extraTests)`.
  - `stagesFor(plan)`:
    - for `runsEverything` it returns all nine stages;
    - otherwise it returns `stageList([...(scripts area ? ['type-check', 'eslint', 'prettier'] : []), ...plan.vitest, 'seal'])`.
  - `isNothingToCheck(plan)` is `!plan.full && !plan.areas.some((area) => SEALED_AREAS.includes(area))` (Deviation 7).
  - `chainFor` builds the marker step from a constant, as it does `clear` and `seal`: `const SCRIPTS_MARKER_STEP = 'node scripts/review-gate.mjs stage scripts-vitest'`. It copies only the scripts Vitest segment from `review:steps`.
  - `parsePlanLine(line)` returns `{ full, areas, vitest } | null`.
    - For `full` and `nothing` it returns `vitest: []`.
    - A partial label with no brackets returns `vitest: []`, unless its areas include `scripts` or `guarded`; then it returns null (Deviation 2).

- [ ] **Step 1: Write the failing gate-plan tests** in `gate-plan.test.mjs`.
  - **`buildPlan`'s `vitest`.**
    - `ml/src/options_features/calendar.py` gives `['vitest']`.
    - `scripts/a.mjs` gives `['scripts-vitest']`.
    - `scripts/a.mjs` + `calendar.py` gives `['vitest', 'scripts-vitest']`.
    - `nightly/src/constants.py` and `.github/workflows/ci.yml` each give `['scripts-vitest']`.
    - The two `toEqual` cases at 551-557 and 640-646 gain the field.
  - **`vitestStagesOf`.**
    - `it('throws for a test path outside src/, api/ and scripts/')`, with `['ml/tests/x.test.ts']`.
    - `it('sorts every RULES test into a Vitest stage')`: no `RULES` test path throws.
  - **`stagesFor` table** (675-714):
    - full, app and global give all nine stages;
    - scripts gives `['type-check', 'eslint', 'prettier', 'scripts-vitest', 'seal']`;
    - guarded with `calendar.py` gives `['vitest', 'seal']`;
    - guarded with `constants.py` gives `['scripts-vitest', 'seal']`;
    - scripts + `calendar.py` gives `['type-check', 'eslint', 'prettier', 'vitest', 'scripts-vitest', 'seal']`.
    - The hand-made plans at 716-728 call `stagesFor({ full: false, areas })`. They gain a `vitest` field that matches their areas.
  - **`isNothingToCheck`.**
    - `it('never calls a guarded or scripts plan nothing to check, even with no tests')`: `isNothingToCheck({ full: false, areas: ['guarded'], vitest: [] })` is false.
    - The `docs`, `python`, `none` and empty-areas cases stay true.
  - **`chainFor`, on the real `review:steps`.** Let `M` be `node scripts/review-gate.mjs stage scripts-vitest` and `S` be `vitest run --config vitest.scripts.config.ts`.
    - A scripts plan: `clear && npm run type-check:scripts && <eslint> && <prettier> && M && S scripts/_lib/ && seal`.
    - A guarded plan with `constants.py`: `clear && M && S scripts/_lib/nightly-push-window.test.mjs && seal`.
    - A guarded plan with `calendar.py`: `clear && vitest run api/__tests__/fomc-schedule.test.ts && seal`.
    - The spec's example, `ci.yml` + `calendar.py`: `clear && vitest run api/__tests__/fomc-schedule.test.ts && M && S scripts/_lib/ci-split.test.mjs scripts/_lib/deploy-gate.test.mjs && seal`.
  - **`chainFor`, on made-up chains.**
    - The made-up `review:steps` at 821-841 gains `M` and a scripts segment that carries an extra flag (`vitest run --config vitest.scripts.config.ts --reporter=dot`). The flag must reach the partial chain.
    - "needs no ESLint or Prettier segment for a guarded plan" (849-857). Its made-up `review:steps`, today `clear` alone, gains the scripts segment. The `constants.py` plan then gives `clear && M && S scripts/_lib/nightly-push-window.test.mjs && seal`.
    - The mixed case at 859-864 expects `M && S ${NIGHTLY_TEST} scripts/_lib/` in place of `vitest run ${NIGHTLY_TEST} scripts/_lib/`.
    - `it('throws when review:steps has no scripts Vitest segment')`.
    - "refuses a vitest stage with no tests" (903-912) keeps its name and both halves. Each half is a hand-made plan with `extraTests: []` and `vitest: []`:
      - `areas: ['scripts']`, `paths: ['scripts/a.mjs']`;
      - `areas: ['guarded']`, `paths: ['nightly/src/constants.py']`.

      Each throws the empty-Vitest error, not "nothing to check".
  - **The plan line.**
    - `formatPlanLine` gives `review-gate: plan guarded+scripts [vitest+scripts-vitest], …`.
    - It prints no brackets for a full plan, for `nothing`, or for a partial plan with no Vitest stage.
  - **`parsePlanLine`.**
    - Brackets come back as `vitest`, in `STAGES` order.
    - A `docs` or `python+none` line with no brackets gives `vitest: []`.
    - A `scripts` or `guarded` line with no brackets gives null (Review Focus 3).
    - These lines give null: `[eslint]`, `[vitest+bogus]`, `full [vitest]` and `nothing [scripts-vitest]` (Review Focus 4).
    - The round trip at 1049-1072 covers a bracketed plan.

- [ ] **Step 2: Write the failing CLI, summary and CI tests.**
  - **`review-gate.plan.cli.test.mjs:193-230`.**
    - The trace is `run --config vitest.scripts.config.ts scripts/_lib/nightly-push-window.test.mjs`.
    - The plan line is `planLine('guarded', 1, mergeBase, ['scripts-vitest'])`.
    - `sealed().plan` still equals `{ full: false, areas: ['guarded'] }`.
  - **`review-summary.test.mjs`.**
    - `pass-scripts-plan.txt` (now `plan scripts [scripts-vitest]`, with the marker before its `RUN`): the four planned stages pass, and the rest are skipped.
    - `pass-guarded-plan.txt` ran `nightly-push-window.test.mjs`, a scripts test: 92 tests, and its `HOLD_CAP_LINE` at 401 names the file.
      - It becomes `plan guarded [scripts-vitest]`, with the marker before its `RUN`.
      - `scripts tests` and `seal` pass, and `vitest` is skipped.
      - The tests that pin `vitest` as this plan's Vitest stage now pin `scripts-vitest`: 505-525 (the line indexes at 523-524 included), 736, 797, 812, 814, 831 and 833.
    - **A plan that names only `vitest`.** Take `pass-two-vitest.txt`, set its line to `guarded [vitest]`, and cut the marker and the scripts run. `vitest` passes with the app totals, and `scripts tests` is skipped.
    - `pass-two-vitest.txt` as written: both Vitest stages pass, each with its own totals, and vite, build-output and coverage-floor are skipped.
    - **An old-format line** (Review Focus 3). Take `pass-scripts-plan.txt`, cut the brackets off its plan line, and insert a ` FAIL  scripts/_lib/x.test.mjs > y` line plus ` Test Files  1 failed (1)` into its scripts run. The summary reads it as a full plan, `scripts tests` fails, and `reviewOk` is false.
  - **`ci-split.test.mjs`.**
    - The segment-count test reads `review:steps is eleven segments, from clear to seal`. Its pins:
      - `SEGMENTS[0]` and `SEGMENTS[10]`;
      - `SEGMENTS[8]` is the marker;
      - `SEGMENTS[9]` is `vitest run --config vitest.scripts.config.ts`.
    - A new test: `stepRuns(ciJob('scripts-vitest')).map(npx)` equals `['npm ci', SEGMENTS[9]]`.
    - Add `scripts-vitest` to the shared-`if:` ids.
    - In the exact `needs`, `scripts-vitest` is `['changes']` and `app` is `['changes', 'checks', 'vitest', 'scripts-vitest']`.
    - Add `scripts-vitest` to these job-settings tests:
      - the timeouts test, with `20`;
      - the 6 GB heap test;
      - the names test, with `'Scripts Tests (Vitest)'`.

- [ ] **Step 3: Run the five test files and see them fail.**
  - Run: `npx vitest run scripts/_lib/gate-plan.test.mjs scripts/_lib/review-gate.test.mjs scripts/_lib/review-gate.plan.cli.test.mjs scripts/_lib/review-summary.test.mjs scripts/_lib/ci-split.test.mjs`
  - Expected: FAIL.

- [ ] **Step 4: Implement.**
  - **gate-plan.mjs.**
    - Write `vitestStagesOf`, the new `stagesFor` and the new `isNothingToCheck` per Interfaces.
    - `SCRIPTS_STAGES` and `GUARDED_STAGES` lose their Vitest ids, or go entirely.
  - **`chainFor`.**
    - It splits `extraTests` by stage. The app tests go to `vitest run <files>`; the scripts tests go to the marker step, then `<scripts segment> <files>`.
    - The scripts segment is the one `review:steps` segment that contains `--config vitest.scripts.config.ts`. `segmentFor` would return the app's `vitest run --coverage`.
    - It throws for a partial plan whose areas include `scripts` or `guarded` but whose `vitest` is empty.
  - **`PLAN_LINE`.** It becomes `/^(?:\S+ : )?review-gate: plan ([a-z+]+)(?: \[([a-z-]+(?:\+[a-z-]+)*)\])?, /`.
  - **package.json.** Insert segments 9 and 10.
  - **The fixtures.**
    - Update the three plan-line fixtures: brackets, and the marker before `RUN` wherever a scripts test ran.
    - Write `pass-two-vitest.txt` from `pass-guarded-plan.txt`:
      - the plan line `review-gate: plan guarded+scripts [vitest+scripts-vitest], 2 changed files since origin/main …`;
      - the type-check, eslint and prettier lines from `pass-scripts-plan.txt`;
      - a one-file app run with its own totals, then the marker, then a scripts run with its own totals, then the seal.
  - **ci.yml.**
    - Add the `scripts-vitest` job between `vitest` and `app`. It has the Global Constraints settings and a comment pointing to the spec. Its steps:
      - `actions/checkout@v6` with `fetch-depth: 1`;
      - `actions/setup-node@v6` with `node-version: '24'` and `cache: 'npm'`;
      - `run: npm ci`;
      - `run: npx vitest run --config vitest.scripts.config.ts`.
    - Set `app`'s `needs`, and say in its comment why it waits for the job (spec, CI).
    - Add `- 'vitest.scripts.config.ts'` to the `app` filter after `'vitest.shard.config.ts'`.

- [ ] **Step 5: Run the five files, then the gate.**
  - Run: the Step 3 command. Expected: PASS.
  - Run: `npm run review`. Expected: sealed.
  - Its summary (`node scripts/review-summary.mjs <log>`) shows `vitest` and `scripts tests` passing with their own totals. That is the spec's Acceptance line 3.

- [ ] **Step 6: Commit.**
  - Subject: `ci(gate): Run the scripts tests under their own config in the gate and in CI`.

- [ ] **Step 7 (controller): Check, push, watch.**
  1. Run `npx vitest run --config vitest.scripts.config.ts` once on the tree being pushed (the spec's pre-push check).
  2. Push Tasks 2 and 3 together.
  3. Watch the first CI run to completion.
     - **Green:** confirm that `Scripts Tests (Vitest)` passed and that `App Quality Gate` started only after it (spec Acceptance 5).
     - **Red in a job this phase changed:** revert both commits in one revert commit, push it, then find the cause (spec Phase 2 revert rule).

---

### Task 4: Docs for the new command and stage (spec Phase 3)

Start only after Task 3's first CI run is green.

**Files:**
- Modify: `CLAUDE.md`. Four places:
  - the Commands block: `npm run test:scripts   # vitest for scripts/_lib (vitest.scripts.config.ts)`;
  - the Verify chain in "The Loop", step 2: the marker and scripts segments;
  - the Testing section's "Install check" bullet: `npm run test:scripts` joins the list;
  - a Testing bullet: the `scripts/_lib` tests run under `vitest.scripts.config.ts`; run one with `npm run test:scripts -- <file>`; `test`, `test:run` and `test:coverage` run only `src/` and `api/`.
- Modify: `README.md:53-57`, the Tests block:
  - the `review` line gains the scripts tests;
  - `test:run` becomes "Vitest for `src/` and `api/`";
  - a `test:scripts` line;
  - the "As of 2026-10-29" counts line stays (Task 5 owns the counts).
- Modify: `scripts/README.md`:
  - the "Build and review" bullet (:106): four `pretest*` scripts, and the `_lib` tests run under `vitest.scripts.config.ts`;
  - the review-summary stage list (:109): "the scripts tests" after the coverage floor.
- Modify: `docs/DEPLOYMENT.md`:
  - the npm table: a `test:scripts` row, and the `review` row gains the scripts tests;
  - the ci.yml paragraph (:241): the Scripts Tests (Vitest) job, which `app` waits for.
- Modify (local, gitignored, in the main folder `F:\dev\strike-calculator\.claude\`, not committed):
  - `skills/test-master/SKILL.md` (16, 25, 159-165);
  - `agents/implementer.md`, `agents/build-error-resolver.md` and `agents/verifier.md`: one scripts test is `npm run test:scripts -- <file>`;
  - `agents/build-error-resolver.md` (42, 102): the stage numbers;
  - `agents/code-reviewer.md` (36): the chain.

- [ ] **Step 1: Make the edits.** Each line reflects the chain and the counts as they are now on main.
- [ ] **Step 2: Run `npm run review`.** Expected: it prints `nothing to check for this plan` and seals.
- [ ] **Step 3: Commit the four tracked files.**
  - Subject: `docs(test): Document npm run test:scripts and the scripts tests stage`.
  - The controller pushes.

---

### Task 5: The app config drops the scripts tests (spec Phase 4; push point)

**Files:**
- Modify: `vite.config.ts`:
  - `TEST_INCLUDE` holds the `src/` and `api/` globs only;
  - `SPAWN_TEST_FILES` holds the two `api/` entries;
  - it no longer imports from `vitest.scripts.config.ts`;
  - the comment says where the scripts tests went.
- Modify: `scripts/_lib/gate-plan.mjs`: `vitest.scripts.config.ts` leaves the `global` list. It joins the `scripts` area's patterns as a literal path.
- Modify: `.github/workflows/ci.yml:329`, a comment only: "970 test files" becomes the app's count.
- Modify: `docs/DEPLOYMENT.md:66,73-76`: today's counts, with `scripts/_lib/` named as its own run.
- Modify: `README.md:60`, the "As of 2026-10-29" counts line: the same date and Vitest counts as `DEPLOYMENT.md`, app and scripts files named apart (Task 4 left it to this task).
- Test: `scripts/_lib/spawn-test-group.test.mjs`, `scripts/_lib/test-environment-lines.test.mjs`, `scripts/_lib/gate-plan.test.mjs` (the classify row becomes `'scripts'`)

**Interfaces:**
- Consumes: `SCRIPTS_TEST_INCLUDE`, `SCRIPTS_SPAWN_TEST_FILES` and the scripts config's default export (Task 1).

- [ ] **Step 1: Write the failing tests.**
  - **`spawn-test-group.test.mjs`.**
    - The detector runs over each config's include. `it.each` over `[['vite.config.ts', …], ['vitest.scripts.config.ts', …]]` checks that every spawning file is in its own config's spawn list.
    - Keep the four named spawning files pinned:
      - `api/__tests__/no-database-guard.test.ts` in `SPAWN_TEST_FILES`;
      - the `spawn-timeout`, `prune-worktrees` and `vercel-build-file-set` tests in `SCRIPTS_SPAWN_TEST_FILES`.
    - "Spawn + main = every test file" holds for each config.
    - `it('puts no test file in both configs')`.
    - `it('never lets the app config pass with no test files')`: `config.test.passWithNoTests` is not `true` (Review Focus 5).
    - The Task 1 test "is where vite.config.ts takes its scripts lists from" goes. In its place:
      - `TEST_INCLUDE` has no `scripts/` glob;
      - `SPAWN_TEST_FILES` is the two `api/` entries.
  - **`test-environment-lines.test.mjs`.**
    - Drop the `scripts/_lib/` glob from what it reads.
    - Replace the self-membership assertion (125-127) with `it('reads the api/ glob')`.
  - **`gate-plan.test.mjs`.** The row becomes `['vitest.scripts.config.ts', 'scripts']`.

- [ ] **Step 2: Run the three files and see them fail.**
  - Run: `npx vitest run --config vitest.scripts.config.ts scripts/_lib/spawn-test-group.test.mjs scripts/_lib/test-environment-lines.test.mjs scripts/_lib/gate-plan.test.mjs`
  - Expected: FAIL.

- [ ] **Step 3: Make the edits** listed under Files.

- [ ] **Step 4: Prove it.**
  - Run: `npm run test:coverage`. Expected:
    - `Test Files` covers 848 files, or more if tests landed since, with none under `scripts/`;
    - every global and folder threshold passes.
  - Run: `npm run review`. Expected:
    - sealed;
    - its per-file floor check reads `coverage/lcov.info` from this same app-only run, since `check-coverage-floor.mjs` takes no path;
    - the `vitest` stage shows the app's totals, and `scripts tests` shows the scripts totals.

- [ ] **Step 5: Commit.**
  - Subject: `build(test): Drop the scripts tests from the app Vitest config`.

- [ ] **Step 6 (controller): Push and watch.**
  - Push, then watch the first CI run to completion.
  - **Red in the shards, `app` or the Scripts Tests job:** revert this commit, push the revert, then find the cause (spec Phase 4 revert rule).

---

### Task 6: Measure, probe and record (spec Phase 5; controller)

**Files:**
- Modify (Edit, not Write): `docs/superpowers/specs/2026-12-05-scripts-test-split-design.md`, with an "As built" section.

- [ ] **Step 1: One full local gate.** Run `npm run review -- --full`.
  - Record each Vitest run's `Duration` and the gate's total, against Task 1's one-run gate log.
  - If the total grew by more than 2 min, say where the time went.
- [ ] **Step 2: The first two CI runs after Task 5.** For each, record:
  - the Scripts Tests job's time;
  - the four shards' times;
  - push → Deploy Gate;
  - whether any job waited for a runner: a gap between its `created_at` and `started_at`, from `gh api repos/{owner}/{repo}/actions/runs/<id>/jobs`.
- [ ] **Step 3: The failing-test probe** (spec Acceptance 6). It is never staged.
  1. In this worktree, create the untracked file `scripts/_lib/zz-probe-fail.test.mjs`, holding one `it` with `expect(1).toBe(2)`.
  2. Run `npm run test:scripts`. Expected: exit 1.
  3. Run `npm run review`. Expected: `plan scripts [scripts-vitest]`, then a failure. `node scripts/review-summary.mjs` names `scripts tests` as the failed stage.
  4. Delete the file. `git status` is clean.
- [ ] **Step 4: Write "As built".**
  - The spec gets the numbers from Steps 1-3 and the `npm run test:coverage` file count from Task 5.
  - Commit with the subject `docs(test): Record the scripts test split as built`, then push.
