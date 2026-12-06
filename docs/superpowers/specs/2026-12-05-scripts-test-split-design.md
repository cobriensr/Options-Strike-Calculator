# Scripts tests: their own Vitest run

## Goal

Run the 120 Vitest files under `scripts/_lib/` from a config and command of their own, so `npm run test`, `test:run` and `test:coverage` run only the `src/` and `api/` tests. The scripts tests still run in every full `npm run review` and in CI, as a separate step and job.

## Why

Owner, 2026-12-05 ~02:40 CT: "lets break scripts into their own separate test because I want to be able to run npm run test:coverage to check code coverage on my actual used code". Earlier in the same exchange: "it's blowing up my npm run test:coverage because I don't feel like the scripts folder should be included with that".

- The scripts tests are 120 of the 968 files `vite.config.ts` collects (src 398, api 450). On CI run #2746 they took about 27% of the test time.
- 46 of them import `src/` or `api/` code directly (`from '../…/api/…'` or `'../…/src/…'`), for example `scripts/_lib/anchor-backfill.test.ts:27` (`api/_lib/anchor-legs.js`). Their hits count toward the app's coverage today, so `test:coverage` reports app coverage the app's own tests don't earn.
- `--exclude 'scripts/**'` can't drop them: the `main` project's own `exclude` overrides the CLI's (probed 2026-12-05, 89 scripts files stayed). Path filters `src/ api/` can, but every command would have to carry them.

## Today

**`vite.config.ts`.**

- **Includes.** `TEST_INCLUDE` (lines 13-17) holds three globs, the last `scripts/_lib/**/*.{test,spec}.{ts,mjs}`.
- **Spawn tests.** `SPAWN_TEST_FILES` (lines 34-68) lists 33 tests that start child processes: 31 under `scripts/_lib/` and 2 under `api/__tests__/` (`no-database-guard`, `vercel-ignore-command`).
- **Projects.** The `spawn` project (`include: SPAWN_TEST_FILES`, `groupOrder: 1`, at most 6 workers) runs before `main` (`include: TEST_INCLUDE`, the spawn files excluded, `groupOrder: 2`). There is no root `include` on purpose (comment at 229-237).
- **Root settings.**
  - `globals: true` and `environment: 'jsdom'`.
  - `testTimeout: 15_000` and `hookTimeout: 60_000`.
  - `setupFiles: ['./src/__tests__/setup.ts']`.
  - `globalSetup: ['scripts/_lib/deps-sync-global-setup.mjs']`, a bare path on purpose (comment at 218-227).
- **Coverage.** `coverage.include` is `src/**/*.ts`, `src/**/*.tsx` and `api/**/*.ts`. Nothing in the coverage block exists because of the scripts tests.

**The scripts tests.**

- 57 are `.test.mjs` and 63 `.test.ts`, with none in subfolders.
- All 120 start with `// @vitest-environment node` and import `describe`, `it`, `expect` and `vi` from `'vitest'` explicitly, so neither jsdom nor `globals` matters to them.
- They do depend on `src/__tests__/setup.ts`. In a node environment it still:
  - scrubs the database, Redis, Blob and R2 env names (line 27);
  - installs the network block (line 34);
  - mocks the Neon, Upstash, Blob and S3 clients (lines 39-86);
  - asserts no database attempts after each test.

  30 scripts tests use PGlite, and 34 mention `DATABASE_URL`.

**Code that assumes the scripts tests run under `vite.config.ts`.**

- **Guard tests that read `vite.config.ts`.**
  - `scripts/_lib/spawn-test-group.test.mjs` imports `config`, `SPAWN_TEST_FILES` and `TEST_INCLUDE` (line 8). It runs its child-process detector over every `TEST_INCLUDE` file (565-568) and pins four named spawning files, three of them scripts tests (573-583). It also pins the two projects' shape (615-672), including "spawn files + main files = every test file" (666).
  - `scripts/_lib/test-environment-lines.test.mjs` keeps the `TEST_INCLUDE` globs that start `api/` or `scripts/_lib/` (113-120). It asserts that its own file is among them (125-127).
  - `scripts/_lib/deps-sync-entry.test.mjs` pins `config.test.globalSetup` (473-481) and the `pre*` wiring in `package.json` (449-471).
- **`package.json`.** `test`, `test:run` and `test:coverage` pass no `--config`. `review:steps` segment 7 is `vitest run --coverage`, and segment 8 is the floor check.
- **`scripts/check-deps-sync.mjs:48`.** `VITEST_FOLLOWS` lists the three `pretest*` scripts whose Vitest run prints the lock warning.
- **The gate.**
  - `gate-plan.mjs` `chainFor` (553-578) builds one bare `vitest run <extraTests>` for a partial plan. For a scripts plan that is `vitest run scripts/_lib/`. A guarded plan can mix `api/` and `scripts/` tests in that one list.
  - `gate-stages.mjs` `STAGES` has one `vitest` stage.
  - `review-summary.mjs` finds the Vitest zone by its output (`RUN v…`, line 103). It keeps one `Test Files` and one `Tests` total (390-391), and its zones only move forward (456-458).
  - `review-gate.plan.cli.test.mjs:195-231` expects the args `run scripts/_lib/nightly-push-window.test.mjs`.
- **CI.**
  - Today `ci.yml`'s `app` job runs `npm run review`.
  - After the CI test split, the four shard jobs run `vitest.shard.config.ts`, which is `vite.config.ts` by spread. It drops whatever the base drops.
  - `ci-split.test.mjs` pins `review:steps` at nine segments.

## Measured: the app tests alone (2026-12-05, local, `F:` uppercase)

`vitest run --coverage src/ api/` under `vite.config.ts`:

- **Run.** 848 files (847 passed, 1 skipped), 25,598 tests, 297 s.
- **Totals.** `All files` 96.50 / 90.71 / 97.63 / 97.85 (statements, branches, functions, lines).
- **Floors.** Both runs list 904 coverage records. The per-file floor check passes, and so does every global and folder threshold.
- **Five files earn less without the scripts tests.** None falls below its floor:
  - `api/_lib/uw-stock-candles.ts`, branches 100 → 93.8
  - `api/_lib/build-features-gex.ts`, branches 86.4 → 80.5 and lines 100 → 97.7
  - `api/cron/capture-regime-0dte.ts`, branches 65.9 → 61.4 (floor 50)
  - `api/cron/build-features.ts`, functions 100 → 96.9
  - `api/_lib/regime-0dte.ts`, lines 100 → 98.2

So the split needs no new app tests first. The owner may want tests for those five later; that is outside this work.

## Approaches

1. **A second config, `vitest.scripts.config.ts` (chosen).** Each config owns its own test files. `vite.config.ts` knows nothing of `scripts/` once the switch lands, so no command, flag or tool can pad app coverage by accident.
   - Cost: two runs in the gate and CI, and `npx vitest run scripts/_lib/<file>` stops finding the file. Vitest says "No test files found" and exits 1, so it fails loudly. The new form is `npm run test:scripts -- <file>`.
2. **A third project in `vite.config.ts`, filtered out with `--project`.** `npx vitest run <scripts file>` keeps working. But every app command (`test`, `test:run`, `test:coverage`, the gate's segment) would have to carry `--project spawn --project main`, and a bare `vitest run --coverage` would still pad the numbers. That is the failure the owner wants gone.
3. **`--exclude` on the app commands.** It doesn't work: the project-level `exclude` wins (Why).

## Design

### `vitest.scripts.config.ts` (new, repo root)

- **Not named `vitest.config.ts`.** Vitest loads `vitest.config.*` before `vite.config.*` (`vitest/dist/chunks/constants.CPYnjOGj.js:6`), so that name would take over every bare `vitest` command.
- **It stands alone.** It doesn't import `vite.config.ts`, and it has no plugins and no `define`.
  - The app's plugins (React, Tailwind, PWA, Sentry, the Vercel toolbar) do nothing for these tests.
  - `define`'s names (`__BUILD_SHA__`, `import.meta.env.VITE_SENTRY_DSN`) are read only by `src/main.tsx` (`api/version.ts` names `__BUILD_SHA__` only in a comment), which no scripts test imports. Phase 1 proves it by running all 120 files under the new config.
- **It owns the scripts lists.**
  - `SCRIPTS_TEST_INCLUDE = ['scripts/_lib/**/*.{test,spec}.{ts,mjs}']`.
  - `SCRIPTS_SPAWN_TEST_FILES`: the 31 scripts entries moved from `SPAWN_TEST_FILES`, plus any the CI test split adds first (`scripts/_lib/format-staged.test.mjs`). It stays sorted.
- **Two projects, `scripts-spawn` and `scripts-main`,** with the same group orders, width rule (`Math.min(6, Math.max(1, availableParallelism() - 1))`) and exclude rule as the app's `spawn` and `main`. The names tell the two runs apart in a log.
- **Root test settings.**
  - `environment: 'node'`. Every scripts file already asks for it.
  - The same `globals`, `testTimeout`, `hookTimeout`, `setupFiles` and `globalSetup` as `vite.config.ts`. A test pins each of the five to the base's value, so the configs can't drift.
  - No coverage block. Nothing runs it with `--coverage`.

### `vite.config.ts` after the switch

- **The lists.** `TEST_INCLUDE` holds the `src/` and `api/` globs only, and `SPAWN_TEST_FILES` holds the two `api/` entries.
- **Unchanged.** The projects, the root settings and the coverage block.
- **The header comment** on the two lists says where the scripts tests went.

### Commands

- **`test`, `test:run` and `test:coverage`** are unchanged and now run the app tests only. That is the owner's goal.
- **New `test:scripts`: `vitest run --config vitest.scripts.config.ts`.**
  - It has a `pretest:scripts` of `node scripts/check-deps-sync.mjs`, like the other three.
  - `pretest:scripts` joins `VITEST_FOLLOWS`, since the scripts config's `globalSetup` prints the warning.
  - `deps-sync-entry.test.mjs` pins both, and the scripts config's `globalSetup`.
- **`review:steps` gains two segments** between the floor check and the seal: a stage marker, then the scripts run. The chain becomes 11 segments:

  `… && vitest run --coverage && node scripts/check-coverage-floor.mjs && node scripts/review-gate.mjs stage scripts-vitest && vitest run --config vitest.scripts.config.ts && node scripts/review-gate.mjs seal`

  - The floor check runs before the new segments. So `coverage/lcov.info` is read before the scripts run starts, and that run takes no `--coverage`, so it never touches `coverage/`.
  - The app run goes first so that a failing app test, the more common case, shows up first.
  - **The marker.** `node scripts/review-gate.mjs stage <id>` prints `review-gate: stage <id>` and exits 0 for an id in `STAGES`. For any other id it prints an error and exits 1. It is how review-summary tells where the scripts run starts (The gate › `review-summary.mjs`). Vitest's own `RUN v…` banner can't mark it: an app test whose failure message holds a child Vitest's output prints that banner inside the app run. Two such tests exist: `api/__tests__/no-database-guard.test.ts` (`expect(status, output)`) and `scripts/_lib/deps-sync-entry.test.mjs:441`.

### The gate

- **Stages.** `gate-stages.mjs` gains `{ id: 'scripts-vitest', label: 'scripts tests' }` after `coverage-floor`.
- **`stagesFor`.**
  - A plan that runs everything today (`runsEverything`) runs all nine stages.
  - Any other plan keeps today's static stages for its areas (a `scripts` plan: type-check, eslint, prettier; every plan: the seal). Its Vitest stages come from the folders of the tests it runs (`extraTests`), whatever its areas: `vitest` when one is under `src/` or `api/`, `scripts-vitest` when one is under `scripts/`.
  - One function decides it: `buildPlan` stores the plan's Vitest stages as `plan.vitest`, an array of stage ids in `STAGES` order, computed from `extraTests`. `formatPlanLine`, `stagesFor` and `chainFor` all read that field.
  - A test path under neither `src/`/`api/` nor `scripts/` throws when `buildPlan` builds the field. Today every `extraTests` entry runs, and a future `RULES` row must not add one that silently doesn't.
  - Today's throw for "a vitest stage with no tests" (`gate-plan.mjs:571-573`) becomes: a partial plan whose areas include `scripts` or `guarded` but whose `plan.vitest` is empty throws. Its test, "refuses a vitest stage with no tests", is kept under the new rule.
  - So a `scripts`-only plan runs `scripts-vitest` and never the app's `vitest`. That is the owner's gate-tiers row: "scripts shouldn't be tested with src and api".
  - A mixed plan keeps every test its areas name. Example: `scripts/a.mjs` plus `ml/src/options_features/calendar.py` (`scripts` + `guarded`) runs `api/__tests__/fomc-schedule.test.ts` under `vitest` and `scripts/_lib/` under `scripts-vitest`, as today's single run does. Choosing the Vitest stages from the areas instead (today `stagesFor` returns the scripts stages before it looks at guarded, `gate-plan.mjs:467-468`) would drop that app test while the seal still records both areas. A `gate-plan.test.mjs` case pins this example.
- **The plan line names its Vitest stages.** review-summary rebuilds the plan from the log's plan line (`parsePlanLine`, called at `review-summary.mjs:430`), which today carries only the label, so it can't know a plan's tests.
  - A partial plan that runs a Vitest stage prints its `plan.vitest` in brackets after the label: `review-gate: plan guarded+scripts [vitest+scripts-vitest], …`. `parsePlanLine` returns it as `vitest`, so the result is `{ full, areas, vitest }`, and `stagesFor` reads that field whether the plan came from `buildPlan` or from a log.
  - A full plan, and a partial plan with no Vitest stage (a nothing-to-check plan included), prints no brackets, never `[]`. `parsePlanLine` then returns `vitest: []`, and a full plan's stages ignore the field.
  - `PLAN_LINE` (`gate-plan.mjs:616`) takes an optional bracketed group (a space, then `[<ids>]`) between the label and the comma that follows it, ids `[a-z-]+` joined by `+`. An id not in `STAGES` makes `parsePlanLine` return null, as an unknown area does today (`gate-plan.test.mjs:1036-1037`).
  - Without the brackets the summary would have to guess for a guarded log, and a guess of both stages would print "scripts tests pass" for a run that never happened (the pass rule at `review-summary.mjs:712`).
- **`chainFor` (partial plans).** It splits `extraTests` by folder.
  - The `src/` and `api/` tests go to `vitest run <files>`.
  - The `scripts/` tests go to the marker segment, then the scripts segment's own text from `review:steps` plus their paths, so a flag added there reaches partial plans too.
  - That segment is found by its config flag: the one segment that holds `--config vitest.scripts.config.ts`. `segmentFor`'s rule, the first segment starting with the tool's name (`gate-plan.mjs:530-537`), would return `vitest run --coverage`, the app's segment.
  - The two runs keep `STAGES` order.
  - Example: a `ci.yml` plus `calendar.py` change gives `vitest run api/__tests__/fomc-schedule.test.ts && node scripts/review-gate.mjs stage scripts-vitest && vitest run --config vitest.scripts.config.ts scripts/_lib/ci-split.test.mjs scripts/_lib/deploy-gate.test.mjs`.
  - The made-up `review:steps` in `gate-plan.test.mjs:842-850` and `review-gate.plan.cli.test.mjs:211` gain a scripts segment.
- **`review-summary.mjs`.**
  - The `RUN v…` line opens the `vitest` zone, as today. Only the marker line `review-gate: stage scripts-vitest` (with the optional shell prefix the other gate lines allow) opens the `scripts-vitest` zone. A `RUN v…` line after the marker moves nothing, since zones only move forward.
  - The `Test Files` and `Tests` totals, failures and unhandled errors belong to the stage whose zone holds them. Each stage's note shows its own totals. Within a zone the last totals win, as today, so a child run's totals printed in a failure message give way to the run's own.
  - **The existing fixtures.** Every fixture with no plan line whose log reaches the seal (at least `pass.txt`, `pass-cached.txt`, `pass-after-wait.txt` and `fail-seal.txt`) gets the marker and a short scripts run, with its own totals, spliced in after the floor check. Without it a full plan plans both Vitest stages, and `scripts-vitest` would pass on the pass rule at `review-summary.mjs:712` with no output of its own. A fixture that ends before the floor check stays as it is: it is a valid log that stopped before the scripts run. The summary reads only the log of the run it ends, so it never sees a log from before this change.
  - New fixtures, each a full log, cover the failure paths as well as the pass (R4):
    - `pass-two-vitest.txt`: both pass, each stage with its own totals;
    - a scripts test fails: the failure is charged to `scripts-vitest`, and `vitest` passes;
    - the log ends inside the scripts run: `scripts-vitest` is the stage that stopped;
    - the hold cap kills the chain during the scripts run: the cap is charged to `scripts-vitest`;
    - an app test fails with a child Vitest's banner and totals in its failure message, as `no-database-guard.test.ts` prints: the failure and the app's own totals are charged to `vitest`, and `scripts-vitest` is not reached.
  - A guarded log whose plan line names only `vitest` plans no `scripts-vitest`, and one that names only `scripts-vitest` plans no `vitest`.
- **Classification.**
  - `vitest.scripts.config.ts` is `global` while `vite.config.ts` imports it (Phase 1).
  - After the switch it moves to the `scripts` area. That area's plan runs every scripts test under it, and its eslint segment lints the whole repo.
  - `vite.config.ts` stays `global`.

### CI (on top of the CI test split)

- **A new job, `scripts-vitest`: Scripts Tests (Vitest).**
  - Steps: checkout, setup-node, `npm ci`, then `npx` + `review:steps`' scripts segment.
  - Settings: the shared `if:`, `needs: [changes]`, timeout 20 min, `NODE_OPTIONS: --max-old-space-size=6144`.
  - The name says Vitest because the ML job already has a pytest step called "Scripts tests" (`ci.yml:452`).
- **Estimate.** About 416 s of test time on #2746 (27% of 1,540 s), run at the runner's 3 workers. With `npm ci`, about 4 min, under the heaviest shard's 6.5–7 min, so `app` waits no longer.
- **The job count (my call).** The CI split chose 4 shards so that two typical pushes fit GitHub Free's 20 concurrent jobs (9 + 9 + 1 = 19, its Constants). This job makes that 10 + 10 + 1 = 21, so when two pushes overlap, one job of the second waits for a runner.
  - The job stays separate, and that wait is accepted. It is one job, it waits only until any job of the earlier run ends, and only when two pushes overlap. Phase 5 records whether it happened.
  - A step in `checks` instead would stretch `checks` from about 5 min to about 8, past the shards, which lose the scripts tests and get faster, so `app` would start later on every run.
  - A step in `app` before the merge would put the scripts run on the critical path of every run.
  - The tier itself is unverified; the CI split assumes Free.
- **`app` needs `[changes, checks, vitest, scripts-vitest]`.** A failing scripts test then fails the run and the Deploy Gate without any change to `deploy-gate.mjs`, which reads only `app` and `e2e`.
  - The cost: when a scripts test fails, `app` is skipped, so that run has no coverage merge and no floor verdict, and the Deploy Gate's reason reads "app job skipped". The red Scripts Tests job is the failure to read. A skipped `app` here says nothing about coverage.
- **The `app` path filter** gains `vitest.scripts.config.ts`.
- **The shards drop the scripts tests on their own**, since `vitest.shard.config.ts` spreads the base.
- **`ci-split.test.mjs` follows the new chain.**
  - `review:steps` has exactly 11 segments: segment 9 is the marker, 10 the scripts run, 11 the seal.
  - The `scripts-vitest` job runs `npx` + segment 10, after `npm ci`. It doesn't run the marker, since only review-summary reads it.
  - `app` runs the merge, then segment 8.
  - The `if:` list and the `needs` lists include the new job.

### Guard tests after the switch

- **`spawn-test-group.test.mjs`** checks both configs. It runs the detector over each config's include, and every spawning file must be in its own config's spawn list. It pins each config's two projects as it pins the app's today, and the scripts files it names as spawning stay named. "Spawn + main = every test file" holds per config, and no file is in both configs.
- **`test-environment-lines.test.mjs`** keeps checking the `api/` tests, whose root environment is still jsdom. It drops the scripts glob, since that config's environment is node, and replaces the self-membership check (125-127) with a check that the `api/` glob is among the globs it reads. The 120 existing comment lines stay; removing them is churn.
- **`deps-sync-entry.test.mjs`** pins the scripts config's `globalSetup` and `pretest:scripts`.

### Docs

- **`CLAUDE.md`.**
  - The Commands block gains `npm run test:scripts`.
  - The Verify chain shows the marker and scripts segments.
  - The Testing section's "Install check" bullet gains `test:scripts` among the commands whose `pre*` script checks the install.
  - The Testing section says `scripts/_lib` tests run under `vitest.scripts.config.ts`, and to run one with `npm run test:scripts -- <file>`.
- **Other repo docs.** `scripts/README.md:106` (how to run the tests) and `:109` (the summary's stage list), and `docs/DEPLOYMENT.md`'s npm table (186-192). `DEPLOYMENT.md`'s file counts (66, 76) change only when the app config drops the scripts tests, so they move with that phase.
- **Local, gitignored `.claude/` files** (main folder):
  - `skills/test-master/SKILL.md` (lines 16, 25 and 159-165);
  - `agents/implementer.md`, `build-error-resolver.md` and `verifier.md`, which suggest `npx vitest run <file>`;
  - `agents/build-error-resolver.md:42,102`, which number the gate's stages;
  - `agents/code-reviewer.md:36`, which names the gate's chain.

## Phases

Each phase lands as one reviewed commit and is pushed before the next starts. None touches a Railway watch path.

**Precondition: the CI test split (`2026-12-05-ci-test-split-design.md`) has landed in full before Phase 1 starts.** Phase 1 moves `scripts/_lib/format-staged.test.mjs` out of `SPAWN_TEST_FILES`, which only exists there after the CI split's Phase 3. Phase 2 edits the split `ci.yml` jobs and the 9-segment pins in `ci-split.test.mjs` from its Phase 4. If this Phase 1 landed first, the CI-split plan's step that adds `format-staged.test.mjs` to `SPAWN_TEST_FILES` in `vite.config.ts` would target the wrong list.

1. **The scripts config and command** (additive; 8 files).
   - New `vitest.scripts.config.ts` with the lists and projects above.
   - `vite.config.ts` imports `SCRIPTS_TEST_INCLUDE` and `SCRIPTS_SPAWN_TEST_FILES` from it and builds today's `TEST_INCLUDE` and `SPAWN_TEST_FILES` from them, so the app run is unchanged. The lists now live in their final home.
   - `package.json` (`test:scripts`, `pretest:scripts`), `check-deps-sync.mjs`, `deps-sync-entry.test.mjs`, the five-settings drift test, `gate-plan.mjs` and its test (the new config is `global`).
   - Over the 5-file guide: the config owns the lists `vite.config.ts` now imports, and the tests that pin those lists and the command's deps-sync wiring must change in the same commit, or one of them fails.
   - Proof: `npm run test:scripts` passes all 120 files, and the full gate passes.
2. **The gate and CI run the scripts config** (about 15 files with the fixtures).
   - `review:steps`' marker and scripts segments, the `stage` command in `scripts/review-gate.mjs` with its test in `review-gate.cli.test.mjs`, `gate-stages.mjs`, `gate-plan.mjs` and its test (`plan.vitest`, `stagesFor`, `chainFor`, the plan line), `review-gate.plan.cli.test.mjs`, `review-summary.mjs` with its test, the new fixtures and the spliced old ones, `ci.yml` (the new job, `app`'s `needs`, the filter), and `ci-split.test.mjs`.
   - The commit is atomic, which is why it runs over the 5-file guide: the new segment, its stage, the plan line, its summary zone and its CI job must land together, or `ci-split.test.mjs` and the summary disagree with the chain.
   - From this commit until Phase 4, every full gate and every CI run runs the scripts tests twice, about 4 min more each. Phase 3 is docs only, runs no Vitest and waits only for this phase's first CI run, so Phase 4 follows in the same sitting.
   - **Before the push**, the controller runs the scripts job's command once on the tree being pushed. (The gate has already run it, so this catches only a gap between the gate's tree and the pushed one.)
   - **If the first CI run after the push fails** in a job this phase changed, the controller reverts the Phase 2 commit and pushes the revert, which brings back the single run, then finds the cause. This matters more here than in the CI split: the owner turns on the Vercel Deployment Check after the CI split's timings, so this phase likely lands with it on, when a red Deploy Gate holds every deploy until the revert.
3. **Docs** (docs only), pushed once Phase 2's first CI run is green. Pushed earlier, a Phase 2 revert would leave `CLAUDE.md`'s Verify chain, `scripts/README.md:109`'s stage list and the local agents' stage numbers describing a chain main no longer has.
   - `CLAUDE.md`: the Commands block, the Verify chain, the "Install check" bullet and the Testing note (Docs, above).
   - `scripts/README.md:106` and `:109`, and `docs/DEPLOYMENT.md`'s npm table.
   - Then the local `.claude/` edits. `npm run test:scripts -- <file>` already works from Phase 1, so the new advice is right before Phase 4 lands.
4. **The app config drops them** (6 files).
   - `vite.config.ts` stops including the scripts lists.
   - `spawn-test-group.test.mjs` and `test-environment-lines.test.mjs`.
   - `vitest.scripts.config.ts` → the `scripts` area, with its `gate-plan.test.mjs` row.
   - `docs/DEPLOYMENT.md`'s file counts (66, 76), which this commit changes.
   - One over the 5-file guide: the guard tests read the lists this commit moves, so they change with it, and the counts describe what it changes.
   - **If the first CI run after the push fails** in the shards, `app` or the Scripts Tests job, the controller reverts the Phase 4 commit and pushes the revert, then finds the cause. This phase changes what the shards run (848 files) and likely lands with the Vercel Deployment Check on, as Phase 2 does. The measured run makes a red run unlikely, but a red Deploy Gate would hold every deploy.
5. **Measure** (docs only).
   - One full local gate: each Vitest run's time and the gate's total, against the last single-run gate. A second process costs its own startup, and the single run's overlap between the app's last slow files and the scripts files is lost. If the full gate grows by more than 2 min, the note says where the time went, for the test-speed work.
   - The first two CI runs: the scripts job, the shards (now 848 files), push → Deploy Gate, and whether a job queued on the 20-job limit.
   - One `npm run test:coverage` showing 848 files. It is written up as an "As built" note here.

## Files

| Phase | File | Change |
| --- | --- | --- |
| 1 | `vitest.scripts.config.ts` | new |
| 1 | `vite.config.ts` | lists built from the scripts config's |
| 1 | `package.json` | `test:scripts`, `pretest:scripts` |
| 1 | `scripts/check-deps-sync.mjs` | `pretest:scripts` in `VITEST_FOLLOWS` |
| 1 | `scripts/_lib/deps-sync-entry.test.mjs` | the new wiring |
| 1 | `scripts/_lib/spawn-test-group.test.mjs` | the five-settings drift check and the scripts projects' shape |
| 1 | `scripts/_lib/gate-plan.mjs`, `gate-plan.test.mjs` | `vitest.scripts.config.ts` → `global` |
| 2 | `package.json` | `review:steps` segments 9 (marker) and 10 (scripts run) |
| 2 | `scripts/review-gate.mjs`, `scripts/_lib/review-gate.cli.test.mjs` | the `stage <id>` command |
| 2 | `scripts/_lib/gate-stages.mjs` | `scripts-vitest` |
| 2 | `scripts/_lib/gate-plan.mjs`, `gate-plan.test.mjs` | `plan.vitest` and its throws, `stagesFor`, `chainFor` with the marker, the plan line's Vitest stages, the mixed-plan case, the marker and scripts segments in the made-up chain |
| 2 | `scripts/_lib/review-gate.plan.cli.test.mjs` | the scripts plan's args; the marker and scripts segments in its made-up chain |
| 2 | `scripts/_lib/review-summary.mjs`, `review-summary.test.mjs`, `review-summary-fixtures/` (the new logs, and the old full logs that reach the seal) | the marker opens the scripts zone; one set of totals per Vitest run; the plan line's stages |
| 2 | `.github/workflows/ci.yml`, `scripts/_lib/ci-split.test.mjs` | the `scripts-vitest` job |
| 3 | `CLAUDE.md`, `scripts/README.md`, `docs/DEPLOYMENT.md` | the new command and chain |
| 4 | `vite.config.ts` | app lists only |
| 4 | `scripts/_lib/spawn-test-group.test.mjs`, `test-environment-lines.test.mjs` | both configs |
| 4 | `scripts/_lib/gate-plan.mjs`, `gate-plan.test.mjs` | the config → `scripts` |
| 4 | `docs/DEPLOYMENT.md` | the file counts |
| 5 | this spec | As built |

## Data dependencies

None. No table, migration, env var or outside API.

## Acceptance

- `npm run test:coverage` runs 848 files, the `src/` and `api/` tests only, with no file under `scripts/` in its list. Its totals and floors match the Measured section, give or take tests added since.
- `npm run test:scripts` runs the 120 scripts files, plus any added since, and passes.
- A full `npm run review` shows both Vitest stages passing in its summary, each with its own totals.
- A `scripts`-only commit's plan runs no app test, and its chain names the scripts config.
- A CI run shows the Scripts Tests (Vitest) job passing, and `app` waiting on it.
- A deliberately failing scripts test, probed in a scratch copy and never committed, fails `test:scripts` and the gate's `scripts-vitest` stage, and the summary names that stage.

## Open questions (defaults picked)

- **Does a failing scripts test hold deploys?** Default yes, through `app`'s `needs`. The scripts tests guard the gate, the CI wiring and backfill scripts that import `api/` code, and today's `npm run review` already holds a push for them.
- **Gate-tiers Phase 3** (only the app tests a change can reach) is not built yet. Its spec takes candidates from every `TEST_INCLUDE` file, scripts tests included, because 46 of them import app code. After this split, Phase 3 takes candidates from both configs and runs each group under its own config. Default: Phase 3's plan picks this up. Until then, the full and `app` plans run everything.
- **The CI test split's timings** include the scripts tests in the shards. Phase 5 re-times them.
- **Does Phase 2 land before or after the Vercel Deployment Check is on?** Default: after. The CI split lands first, and the owner turns the setting on after its timings. Phase 2's revert rule covers a red first run either way.

## Constants

- Scripts spawn width: the app's rule, `Math.min(6, Math.max(1, availableParallelism() - 1))`.
- Scripts CI job: timeout 20 min, heap 6144 MB.
- `review:steps`: 11 segments (9 marker, 10 scripts run, 11 seal).

## Out of scope

- Deleting finished one-off repair tools and their tests. That is offered separately, and the owner approves a list first.
- New tests for the five files that lose coverage.
- Sharding the scripts job. At about 4 min it is off the critical path.
- The `ml/`, `sidecar/`, `uw-stream/` and `nightly/` pytest suites.

## As built (2026-12-05)

**Commits on main:**

| Commit | What |
| --- | --- |
| `04c0c4d71` | This spec and its plan |
| `1add9ff83` | Phase 1: `vitest.scripts.config.ts` and `npm run test:scripts`; the baseline gate is in its body |
| `720cee21d` | Phase 1 review fix: the spawn-test-group check builds the scripts set from the scripts config |
| `23486a079` | Phase 2: the `scripts-vitest` stage, `review-gate.mjs stage <id>` and the summary's scripts zone |
| `814f25772` | Phase 2 review fixes: a failed stage marker shows in the summary, and the marker tests are tighter |
| `23b34673b` | Phase 2: `review:steps` segments 9 and 10, the plan line's Vitest brackets, `chainFor`, and CI's Scripts Tests (Vitest) job |
| `957e0edcc` | Phase 3: docs, pushed together with Phase 4 so they never described a state main didn't have |
| `75a0efa5a` | Phase 4: the app config drops the scripts tests, with 13 review fixes folded in (listed in its body) |
| `42c113cc0` | Phase 4 review fixes: exact spawn pins, a check that every test file has a config, Python counts |
| `8f5ff7d85` | Re-review fixes: the nightly re-run count and the ML test table |

**Deviations.**

- The `review:steps` edit needed the owner's direct OK: auto mode's permission check holds changes to the gate's own chain for a human.
- After `814f25772`, review fixes rode in a later task's commit instead of their own gated commit: every task here touched global paths, so each gate was a full one of about 14 min. That is why `75a0efa5a` carries 13 of them, from four earlier reviews and reports.
- The review added three hardenings to `gate-plan.mjs`. `parsePlanLine` returns null for brackets on a label with no tested area (`docs [vitest]`). `chainFor` throws when the plan's Vitest stages differ from the stages its extra tests need. One frozen `TESTED_AREAS` list serves both.
- `spawn-test-group.test.mjs` gained a guard the spec didn't list. Every file Vitest's default include matches (`configDefaults.include`, so `.js`, `.cjs`, `.mts` and the rest as well) outside `node_modules`, `e2e/`, `.worktrees/` and the Python trees must belong to exactly one of the two configs.
- `test-environment-lines.test.mjs` no longer checks the scripts tests' environment line, as designed. The scripts config sets `environment: 'node'` for all of them.
- Phase 5's measured full gate is Phase 4's own gate (plan `full`, the final config), not a separate `--full` run.
- The failing-test probe ran as an untracked file in the worktree, as the plan says, rather than in a scratch copy.
- Final review (owner OK 2026-12-05): a `scripts` or `guarded` plan line with no brackets, which only a pre-split gate log has, reads as that gate's own stages (one app Vitest run) instead of as a full plan, so stages it never ran show as skipped. A failing test in it still fails the summary.

**Acceptance.**

1. `npm run test:coverage`: 848 files (847 passed, 1 skipped), 25,598 tests, no `scripts/` row. `All files` 96.50 / 90.71 / 97.63 / 97.85, and every threshold passes. This matches the Measured section exactly.
2. The scripts tests: 123 files and 7,093 tests pass. That is the 120 files of this spec plus three added since.
3. A full `npm run review` (Phase 4) shows `vitest` (848 files) and `scripts tests` (123 files) passing, each with its own totals.
4. A scripts-only change plans `scripts [scripts-vitest]`, or `scripts+docs [scripts-vitest]` with docs, and skips vite build, the app run and the coverage floor. Its chain runs `vitest run --config vitest.scripts.config.ts`. The gate for `8f5ff7d85` (`scripts+docs [scripts-vitest]`) took 4 min 38 s, against 14 min 21 s for the full one.
5. In CI run 47577805270 (`23b34673b`), Scripts Tests (Vitest) passed, and `app` started at 22:42:19 UTC, after Scripts Tests (22:39:13) and the last shard (22:42:17).
6. The probe, an untracked `scripts/_lib/zz-probe-fail.test.mjs` with `expect(1).toBe(2)` on top of `8f5ff7d85`:
   - `npm run test:scripts` exits 1 (1 failed, 123 passed);
   - `npm run review` plans `scripts [scripts-vitest]` and exits 1;
   - the summary marks `scripts tests` failed and names the test, and the seal is not reached.

   The file was deleted after, and the tree was clean.

**Local gate (one full run each).**

| | Before (Phase 1) | After (Phase 4) |
| --- | --- | --- |
| App Vitest run | 536.31 s, 971 files (scripts included) | 314.76 s, 848 files |
| Scripts tests | inside the app run | 250.44 s, 123 files |
| Whole chain | 821 s (13:41) | 861 s (14:21) |

- The full gate grew by 40 s, under the 2 min limit. The time went to the scripts tests: they no longer share the app run's workers and now run after it. On their own they take 250 to 272 s.

**CI (the first two runs after Phase 4).**

| | Run 1 (47584708600, `75a0efa5a`) | Run 2 (47585770140, `42c113cc0`) |
| --- | --- | --- |
| Push → Deploy Gate done | 7:12 | 7:33 |
| Scripts Tests (Vitest) | 3:20 | 2:54 |
| App Tests shards 1–4 | 5:28, 2:40, 2:58, 3:07 | 4:19, 2:55, 2:36, 2:48 |
| App Checks | 3:22 | 5:21 |
| App Quality Gate | 1:13 | 1:30 |
| Waited for a runner | none (1–2 s per job) | none (1–2 s per job) |
| Jobs run | 16 (the push edited `ci.yml`) | 11; E2E, sidecar, uw-stream and nightly skipped by path filter |

- Scripts Tests finished before the slowest app job in both runs, so it is off the critical path. Push → Deploy Gate stays in the CI test split's 6.9 to 8.1 min range.
- The slowest job was shard 1 in run 1 and App Checks in run 2.

**Left open.**

- Test output still carries pino `Redis not configured` warnings (65 in the scripts run, 46 in the app run) and `feature value does not fit` warnings, from existing error-path tests. The split only moved them into their own run.
- The every-test-file guard skips the Python trees, so a JS or TS test file put under `ml/`, `sidecar/`, `uw-stream/` or `nightly/` would be collected by neither config, and nothing would report it. No such file exists.
