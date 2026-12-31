# Gate tiers: each commit runs only the checks for what it touches (2026-12-04)

## Goal

Make `npm run review` run only the checks a commit's changes can affect, so a small change no longer pays a 12–23 minute full gate. CI keeps running everything on every push.

## Why

- One full gate is about 12 minutes on a quiet box and 23 when the box is busy. On 2026-12-04, Vitest alone took 18.7 min at 23:56 CT and 8.0 min at 00:41 CT on the same suite and box. Tiny changes pay it: the gate-kill fix (`docs/superpowers/specs/gate-kill-pid-reuse-2026-12-03.md`, about 100 lines in `scripts/`) spent 49 minutes in its first build, 23 of them in one gate.
- Every Claude commit needs a seal, docs included (`commit-gate-2026-10-28.md`, "No exemptions"). The commit mix on main from 2026-11-04 to 2026-12-04 (1,832 commits):

| Commit touched | Share |
| --- | --- |
| `src/` or `api/` | 47% |
| `scripts/`, possibly with docs | 20% |
| docs only | 17% |
| `ml/`, Python services and other non-JS | 10% |
| global config | 6% |

About half the commits never touch `src/` or `api/`, yet each one runs all 961 test files.

## Owner decisions (2026-12-04)

The owner approved this table as written:

| A commit that touches… | Runs |
| --- | --- |
| only `ml/` or other Python (`sidecar/`, `uw-stream/`, `nightly/`) | no JS gate at all |
| only docs (`docs/`, `*.md`) | no Vitest; only the commit hook's spec-review check |
| `scripts/` | `scripts` type-check, lint and the `scripts/` tests, never the `src`/`api` suite (note 2026-12-30: only the `scripts/` tests the change reaches, see `2026-12-30-gate-reach-and-branch-gates-design.md`, Part 1) |
| `src/` or `api/` | type-check, lint, build, and only the `src`/`api` tests the change can reach |
| global config (package files, `vite.config`, tsconfig, test setup) | the full suite, as today |
| a mix | the union of the rows it touches |

**Note 2026-12-31:** the global config row, and Design 1's rule that a `global` or unknown path gets the full plan, now hold on `main` only. On a branch the commits before the last get a branch gate, and one full gate runs before the push. See `2026-12-30-gate-reach-and-branch-gates-design.md`, Part 2.

In the owner's words: "ml isnt vitest, its python, docs dont touch vitest and scripts shouldn't be tested with src and api." Cross-area edges are to be listed explicitly, not guessed. One example: a `scripts/` test that reads `api/` files as text has to run when `api/` changes. The owner also asked for the pre-steps to be cached.

## Facts (read from the code and installed packages, 2026-12-04)

### Today's gate

- `npm run review` → `prereview` (the deps-sync check) → `node scripts/review-gate.mjs run`. That takes the machine-wide lock and spawns the `review:steps` string from `package.json` (`scripts/review-gate.mjs:68`). The CLI takes no arguments (`:152`).
- `review:steps` = `review-gate clear && npm run type-check && eslint . && prettier --write "**/*.{ts,tsx,js,jsx,mjs,cjs}" && vite build && node scripts/check-build-output.mjs && vitest run --coverage && node scripts/check-coverage-floor.mjs && review-gate seal`.
- **The seal.** `seal` (`scripts/_lib/review-gate.mjs:79-109`) writes `{ tree, head, sealedAt }` to `$(git rev-parse --git-path review-gate.json)`.
  - `tree` is the whole working tree: `git add -A` into a copied index, then `write-tree`.
  - It refuses unless `npm_lifecycle_event === 'review'`.
  - `readMarker` accepts exactly those three fields and drops anything else (`:115-129`, `:166`).
- **The check.** `.githooks/pre-commit` exits 0 unless `CLAUDECODE=1`. It runs the spec-review check on newly added specs and plans, then `review-gate.mjs check`.
  - `check` blocks with no marker.
  - It also blocks when any staged path differs from the sealed tree (`decideCommit`, `:250-260`).
  - It uses Node builtins only, because the hook runs in worktrees with no `node_modules`.
- `scripts/_lib/review-summary.mjs:42-49` hardcodes the eight stages. Every stage before the last one reached is marked `pass` (`:604`), so a chain that leaves out middle stages would print them as passed. The stages after the last one reached print "not reached", and the summary exits 1.

### Measured cost

CI run 47284465125 (the review step, 1,123 s in all):

| Step | Time |
| --- | --- |
| tsc ×3 + ESLint | about 3 min 05 s |
| Prettier (2,195 files) | 38 s |
| `vite build` | 9 s |
| Vitest | 14 min 47 s |

Locally on 12-04, the pre-steps took 4.2–4.5 min and Vitest 8.0–18.7 min.

### CI and deploys

- **CI.** `ci.yml`'s app job ("App Quality Gate") runs `npm run review` when its `app` path filter matches (`ci.yml:43-69`). Its `changes` job skips the app job otherwise, docs-only pushes included.
  - Every push to main gets its own concurrency group (its SHA), so a later push never cancels an earlier one's run (`ci.yml:13-18`).
  - On the last six main pushes (12-04), the app job took 12–20 min. "E2E Tests" (`needs: [changes, app]`, Chromium) runs only when its own filter matches; it took 7 min on `d261871c3`.
- **Which pushes Vercel builds can't be predicted from the changed paths.**
  - The `ignoreCommand` in `vercel.json` skips a build when nothing changed outside `sidecar/`, `ml/`, `uw-stream/`, `nightly/`, `docs/`, `scripts/`, `pine/` and `*.md` since `$VERCEL_GIT_PREVIOUS_SHA`.
  - But it builds whenever that SHA can't be resolved in Vercel's shallow clone. `f09b27450` changed only `ml/` files, yet it has a Vercel Production deployment (GitHub deployment 8278954406). The ignored-only pushes `66d0aaf68`, `cdf451c9d` and `16ae0b530` have none.
  - The app filter lists specific paths. A push that touches only `.gitignore`, `.prettierrc*`, `.vercelignore` or `.githooks/` can deploy with no app job.
  - The filter lists only two of the Python files that app tests read (`ml/src/utils/__init__.py`, `uw-stream/src/futures_front_month.py`). The other drift-guard inputs (Facts, last table) start no app job, so CI never runs their guards on a Python-only push.
- **The repo is public,** so GitHub-hosted Actions minutes are free.
- **Vercel deploys on push and is not ordered behind CI today:** no required checks, no branch protection; the only ruleset blocks force pushes and deletions. Push to deployment took 10–14 min on recent pushes (judging by when `vercel[bot]` created each GitHub deployment record: `152964404` 10 min, `63f2e65ce` 14, `d261871c3` 14, `f09b27450` 10.5). On `f09b27450` the deploy finished about 9 minutes before CI.
- **Vercel Deployment Checks** (<https://vercel.com/docs/deployment-checks>, read 2026-12-04):
  - Every push still builds. Vercel "will hold each production deployment until all required checks pass before assigning it to your custom production domains." Once they pass, "the deployment is aliased to your production domain(s) automatically."
  - Required checks can be any GitHub Actions job, named by its job name. `repository_dispatch` is not required.
  - "Force Promote" on the deployment page bypasses the checks.
  - Setup: the project's Settings → Build and Deployment → Deployment Checks → Add Checks → GitHub. It also needs "automatic aliasing for production" on.
  - **The docs don't cover:** the plan or price; a vercel.json key or API for it; a timeout; what a failed or skipped check does beyond holding; ignored builds; and whether an older deployment whose check passes late is aliased over a newer one already live.
  - Crons run on "the production deployment serving your production domain" (the cron docs), so while a build is held, crons keep running the old code.
- CI's `prettier --write` can't fail on drift, because nothing checks for changes after it. That is out of scope here; see "Found along the way".

### Caching

- **ESLint 10.4.1 is not type-aware.**
  - There is no `parserOptions.project` or `projectService`. The 53 sonarjs rules that need types turn themselves off.
  - So `eslint --cache` is safe. The cache key is the file's own content plus the config hash (`lint-result-cache.js:52-61`, `:143-169`).
  - It would stop being safe if type-aware rules were added.
- **TypeScript 5.9.3.** `tsc --noEmit --incremental --tsBuildInfoFile <path>` writes reusable build info. No tsconfig sets `incremental` today.
- **Prettier 3.8.3** has `--cache` (content strategy by default).
- **Where caches can live.** `.eslintcache` and two of the three default `.tsbuildinfo` paths are not gitignored, and `seal`'s `git add -A` would sweep them into the sealed tree. `npm ci` wipes `node_modules/.cache`, and worktrees share `node_modules` through a junction.

### Vitest 4.1.12 selection

- **How it selects.** `vitest related <files>` and `vitest --changed[=ref]` both use `filterTestsBySource` (`cli-api.B0Pz1_R7.js:11551-11591`). That function walks Vite's SSR transform graph from each test file.
  - It follows static imports and literal dynamic `import()`. Mocked modules that something imports are followed too.
  - It does not follow `setupFiles` or `globalSetup` imports, `?raw` queries, `fs` reads, `require`, or anything under `node_modules`.
  - Type-only imports are very likely erased first.
- **Changed test files.** A changed test file selects itself (`:11573`). On Windows that match compares drive-letter case exactly, which is unverified with a lowercase `f:` cwd.
- **`--changed` with no ref** means staged plus unstaged plus untracked against HEAD. With a ref it adds `git diff <ref>...HEAD`.
- **`forceRerunTriggers` can't be relied on here.** Its default `**/{vitest,vite}.config.*/**` never matches `vite.config.ts` (picomatch skips the trailing `/**` after `*`). Its `**/package.json/**` can't cross `.worktrees/` (dot segments). Only the setup file itself reliably forces a full run.
- **Coverage over a subset.** With `coverage.include` set, an ordinary subset run adds every file it didn't load at 0% (`coverage-v8/dist/provider.js:52-58`), so the global and folder thresholds fail.
  - `coverage.changed` limits coverage to the changed files themselves (`coverage.DM_a_rWm.js:679`, `:693`, `:778-789`). It's inherited from `--changed`, but `related` doesn't get it.
  - **The global and folder thresholds are still checked over that smaller map** (`resolveThresholds`, `coverage.DM_a_rWm.js:816-851`; each failure sets `exitCode = 1`, `:857-880`). One changed `api/_lib` file at 88% branches fails the `api/_lib/**` 89% floor, which the full run's aggregate absorbs. CLI flags can't switch the folder keys off: keys such as `api/!({_lib,cron,__tests__}/**)` don't fit a flag.
  - An empty map passes the thresholds, but `check-coverage-floor.mjs` fails on an empty `lcov.info` ("Refusing to pass an empty report", `coverage-floor.mjs:288-293`).
- **Listing without running.** `vitest list --filesOnly --changed=<ref>` lists the selection without running it. There is no `list` form of `related`.
- **Empty and huge selections.**
  - `vitest run` with an empty file list runs the whole suite.
  - `--changed` that selects nothing throws `FilesNotFoundError` and exits 1 unless `--passWithNoTests` is set (`cli-api.B0Pz1_R7.js:13528-13537`).
  - The chain runs as one `bash.exe -c` string (gate-runner.mjs:365). 239 api test files import `_lib/logger` directly, and the 450 api test paths come to about 39K characters as absolute paths. Passing the list on the command line can pass Windows' 32,767-character limit.
- **The Node API** has `getRelevantTestSpecifications(filters)` and `runTestSpecifications(specifications, allTestsRun)` (both in `cli-api.B0Pz1_R7.js`). They select and run without argv, and they reuse the walk's transforms.
- **globalSetup.** The deps-sync check runs only when at least one test file is selected.

### Tests whose inputs are not imports

Of 961 test files, about 66 (7%) read repo files at run time or spawn repo scripts. The rest depend only on their imports and the global inputs. The groups that matter for cross-area edges:

| A change to | Is read by (not imported) |
| --- | --- |
| `vercel.json` | 8 `api/__tests__` files: `archive-gexbot`, `cron-check-live-snapshots`, `fetch-gexbot-fast`, `fire-flow-repair`, `rollup-ws-gex-strike-expiry`, `cron-schedules`, `vercel-security-headers`, `vercel-ignore-command` |
| `src/App.tsx` | 6 `src/__tests__/App.*-wiring` / `App.nav-anchors` files |
| `src/main.tsx` | `live-session-signal`, `owner-session-renewal`, `api/__tests__/botid-protect-sync` |
| any `api/**/*.ts` | `api/__tests__/no-session-set`, `botid-protect-sync` (handlers), `cron-schedules` (`api/cron/*.ts`), `scripts/_lib/eslint-api-src-scope`, `eslint-api-guard` |
| any non-test `src/**/*.tsx` | `src/__tests__/no-generic-aria-name`, `no-title-only-generic` (via `helpers/app-source-files.ts`) |
| any file in `src/`, `api/` or `e2e/`, `index.html`, `.vercelignore`, `tsconfig*.json` | `scripts/_lib/vercel-build-file-set` |
| `api/_lib/db-migrations.ts` | `scripts/_lib/flow-data-backfill`, `no-session-set` |
| adding, removing or renaming a covered `src/`/`api/` file | `scripts/_lib/coverage-thresholds` |
| `api/__tests__/fixtures/*.json` | the tests that `readFileSync` them (`day-analog-builder`, `futures-contracts`, `lottery-score-weights-v2`, `takeit-backfill-mapper`) |
| `ml/src/options_features/calendar.py`, `ml/src/setups_backtest/econ_calendar.csv` | `fomc-schedule` |
| `ml/src/utils/__init__.py` | `ml-findings-merge-pglite` |
| `uw-stream/src/futures_front_month.py` | `api/__tests__/futures-front-month-python-sql-pglite` |
| `ml/tests/fixtures/takeit_parity_fixture.json` | `takeit-parity-fixture-shape`, `takeit-score.parity` |
| `ml/data/takeit/*` | `takeit-score.parity` |
| `nightly/Dockerfile`, `nightly/src/main.py`, `nightly/src/constants.py`, `.githooks/pre-push` | `scripts/_lib/nightly-push-window` |
| `docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md` (existence only) | `cron-schedules` |
| `scripts/<entry>.mjs` run by a `*.cli` or spawn test | that test, which imports only fixtures; e.g. `watch-deploy.cli` → `_lib/watch-deploy.mjs`. An `app` file the entry imports needs a rule of its own for that test, unless the test imports the file itself: `api/_lib/bulk-upsert.ts` → `greek-nope-backfill.cli`, through three backfill scripts. The guard enforces it (Design 3, Guard test) |
| any test file, or any module a test imports, in `src/`, `api/` or `scripts/_lib/` | `scripts/_lib/spawn-test-group` (it globs every `TEST_INCLUDE` file and follows its imports to check `SPAWN_TEST_FILES` membership, `:59`, `:559`) |

**Note 2026-12-30:** in the `scripts/<entry>.mjs` row above, an `app` file the entry imports no longer always needs a rule. The spawned-script walk (`spawn-reach.mjs`, which runs in `app` plans too) selects a scripts spawn test for it. A spawn test of the app config, which has no walk, still needs the rule. The `api/_lib/bulk-upsert.ts` rule stays.

There are 39 spawn tests as of 2026-12-24, counted from the two lists that name them: `SPAWN_TEST_FILES` in `vite.config.ts` holds 2 (`api/__tests__/no-database-guard`, which runs a nested Vitest with `src/__tests__/setup.ts`, and `api/__tests__/vercel-ignore-command`) and `SCRIPTS_SPAWN_TEST_FILES` in `vitest.scripts.config.ts` holds 37, all under `scripts/_lib/`. The lists are the count, not this number: `spawn-test-group.test.mjs` fails when one drifts from the test files that start a child process, and `spawn-closure-guard.test.mjs` reads both.

**`scripts/_lib` tests import app code too.** 46 of them import `api/` or `src/` directly; for example, `scripts/_lib/anchor-backfill-pglite.test.ts:49-50` imports `api/__tests__/pglite-migrations` and `api/_lib/anchor-legs.js`. `TEST_INCLUDE` (`vite.config.ts:13-17`) already makes every one of them a Vitest candidate.

## Approaches

1. **Vitest's own graph (chosen).** Select tests with Vitest's transform graph, the same resolver that runs the tests. The candidates are every `TEST_INCLUDE` file, `scripts/_lib` tests included, because 46 of those import app code. Add explicit rules for the inputs the graph can't see (the table above).
   - Cost: the graph walk transforms every spec's import graph. Its run time is unmeasured, so Phase 3 measures it first.
2. **Our own import scanner** (es-module-lexer over source text). It's fast and needs no transforms. But it would reimplement Vite's resolution (the `.js` → `.ts` mapping, `/@fs/` URLs, package exports), and every resolver difference is a silently missed test.
3. **Folder mapping** (`src/components/X` → `src/__tests__/components/X*`). Cheap, but it misses every cross-module import, which is most of what a change can break.

Approach 1 is my call: it fails toward running too much rather than too little, and nothing has to mirror the resolver.

## Design

### 1. The plan

A new builtin-only module, `scripts/_lib/gate-plan.mjs`, turns the changed paths into a plan. It is builtin-only because the pre-commit hook uses it in worktrees with no `node_modules`.

**Changed paths.** The union of two diffs:
1. The working tree (staged, unstaged and untracked-not-ignored) against the merge-base of `HEAD` with `origin/main`.
2. The working tree and the index against `HEAD`.

- My call: (1) covers every unpushed commit on the branch, not only the next one, so the push carries nothing the local gate didn't check.
- (2) is the hook's own view (Design 4). Without it, a file restored to its `origin/main` content in an unpushed branch drops out of (1), while the hook still sees it as staged against HEAD. Every gate would then seal a plan that leaves out the area the hook demands, and the commit could never go through.
- No `origin/main` ref, or any git failure, gives the full plan.
- **When.** The plan is computed after the gate takes the machine-wide lock, just before the chain starts, so a lock wait of up to 120 min can't leave it stale.
  - `seal` recomputes the changed-path set and refuses to seal when it differs from the plan's input: `review-gate seal failed: files changed during the run: <paths>; run npm run review again` (as built: the `review-gate seal failed:` prefix is the one every seal error carries).
  - Without that, a file in an area the plan covers, edited by another session during the run, would be sealed with tests that never ran on it. The area check in Design 4 can't tell.
  - As today, a later edit to a path the plan already had is sealed with its new content.

**Nothing to check.** When nothing changed, or every changed path is in `docs`, `python` or `none`, `npm run review` prints the plan line and `review-gate: nothing to check for this plan; --full runs everything`. It seals `{ full: false, areas: [] }` and exits 0. An agent that wants a whole-repo health check runs `npm run review -- --full` (Phase 4 says so in the agent definitions).

**Areas,** first match wins, in this order:

| Area | Paths |
| --- | --- |
| `global` | `package.json`, `package-lock.json`, `vite.config.ts`, `**/tsconfig*.json`, `eslint.config.ts`, `.prettierrc*`, `.prettierignore`, `.gitignore`, `.gitattributes`, `src/__tests__/setup.ts`, `src/__tests__/db-guard.ts`, `src/__tests__/net-guard.ts`; and the gate's own tooling: `scripts/review-gate.mjs`, `scripts/review-summary.mjs`, `scripts/check-coverage-floor.mjs`, `scripts/check-build-output.mjs`, `scripts/check-deps-sync.mjs`, `scripts/sync-deps.mjs`, `.githooks/pre-commit`, and their `scripts/_lib` modules, fixtures and tests (`review-gate*`, `review-summary*`, `gate-runner*`, `gate-plan*`, `gate-select*`, `coverage-floor*`, `build-output*`, `deps-sync*`) |
| `guarded` | files outside the JS tree that a JS test reads (Facts, last table): `ml/src/options_features/calendar.py`, `ml/src/setups_backtest/econ_calendar.csv`, `ml/src/utils/__init__.py`, `uw-stream/src/futures_front_month.py`, `ml/tests/fixtures/takeit_parity_fixture.json`, `ml/data/takeit/*`, `nightly/Dockerfile`, `nightly/src/main.py`, `nightly/src/constants.py`, and `docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md` (`cron-schedules.test.ts:96` checks that it exists) |
| `app` | `src/**`, `api/**`, `e2e/**`, `index.html`, `public/**`, `vercel.json`, `.vercelignore` |
| `scripts` | `scripts/**/*.{ts,mts,mjs,js,cjs}`, everything under `scripts/_lib/`, `.githooks/**` |
| `docs` | `docs/**`, `*.md` anywhere, `pine/**` |
| `python` | `ml/**`, `sidecar/**`, `uw-stream/**`, `nightly/**`, `*.py` anywhere, `.dockerignore`, and every other file under `scripts/` (`.py`, `.parquet`, `.txt`, `.toml`, `.sh`, `.sql`, data `.json`) |
| `none` | `.github/**` (CI checks itself) |
| unknown | anything else → the full plan |

`global` or unknown anywhere → full. Otherwise the plan is the union of what each area present runs.

- **Why the gate's tooling is `global`:** the `scripts` tier would pass a change to, say, `FLOORS` or a build-output rule without running it against a real gate's output. Every later full gate would then fail.
- **Why `scripts` is narrowed to JS:** 60 of the 463 commits since 11-04 that touched `scripts/` changed only `.py` files there. In the owner's words, "ml isnt vitest, its python." A JS test that reads one of the other `scripts/` files needs a rule (Design 3), and the guard test catches one that has none. One exception, by the same owner decision (Phase 3 build, 2026-12-24): `gate-runner.test.mjs` reads every file under `scripts/`, Python included, and is not given a rule for the Python ones, so a Python-only edit there stays out of Vitest. CI's full run checks it. `READS_ONLY_COVERED` in `gate-plan.mjs` names it as the only such entry.

**Forcing a full run.**
- `npm run review -- --full`.
- `CI=true`, so CI always runs everything.
- The plan is printed first, for example: `review-gate: plan scripts+app, 7 changed files since origin/main (merge-base 66d0aaf68); --full runs everything`.

### 2. What each area runs

| Step | `global` / full | `app` | `scripts` | `guarded` | `python`, `docs`, `none` |
| --- | --- | --- | --- | --- | --- |
| tsc | src, api, scripts | src, api, scripts | scripts only | — | — |
| ESLint (cached) | `eslint .` | `eslint .` | `eslint .` | — | — |
| Prettier (cached) | full glob | full glob | full glob | — | — |
| `vite build` + build-output check | yes | yes | — | — | — |
| Vitest | all, with coverage | the selection (section 3), coverage on the changed files only | every `scripts/_lib` test, no coverage | the guard tests the rules name for the changed files (seconds), no coverage | — |
| coverage floor | whole repo | the changed coverage-included files (section 3) | — | — | — |
| seal | yes, `full` | yes, areas listed | yes, areas listed | yes, areas listed | none needed (section 4) |

- **`scripts` runs every `scripts/_lib` test, the spawn tests among them, with no graph.** The files are the ones `SCRIPTS_TEST_INCLUDE` matches, and the spawn tests are the entries of `SCRIPTS_SPAWN_TEST_FILES`, both in `vitest.scripts.config.ts`. On 2026-12-24 that was 168 files, 39 of them spawn tests; the lists grow with the tests, so count them there. Their spawned-entry edges are exactly what a graph misses. The test-speed spec measured the spawn project at about 2 minutes.
  - **Note 2026-12-30:** no longer so. A `scripts` plan now runs only the scripts tests the change reaches, through `gate-select`, and all of them when `vitest.scripts.config.ts` changed, a `scripts` path is gone, or a data file in the `scripts` area changed that no rule names. See `2026-12-30-gate-reach-and-branch-gates-design.md`, Part 1.
- **`app` also runs tsc on `tsconfig.scripts.json`,** because scripts import `api/` code. Its selection includes the `scripts/_lib` tests that import or read `app` files (section 3).
- **`guarded`** runs only the tests that read the files that changed: `api/__tests__/fomc-schedule`, `ml-findings-merge-pglite`, `futures-front-month-python-sql-pglite`, `takeit-parity-fixture-shape` and `takeit-score.parity` (the first for the parity fixture only), `cron-schedules` (for the docs file), and `scripts/_lib/nightly-push-window`. It runs locally (owner decision 1).
- **Lint and Prettier run over the whole repo, cached.** A warm cache makes unchanged files nearly free, and one command is simpler than per-area globs.

**Caches.**
- ESLint: `--cache --cache-strategy content --cache-location .cache/eslint/`.
- tsc: `--incremental --tsBuildInfoFile .cache/tsc/<project>.tsbuildinfo` for each of the three projects.
- Prettier: `--cache --cache-location .cache/prettier/.prettier-cache`.
- `.cache/` goes in `.gitignore`. It sits in each worktree, not in `node_modules`, so `npm ci` doesn't wipe it, worktrees don't overwrite each other's tsc build info, and `seal` never sweeps it in.
- **A full plan clears `.cache/` first.** The cache keys miss some inputs:
  - Prettier's key is its own version, Node's version and the options (`legacy-cli.mjs:5105-5113`). It leaves out `prettier-plugin-tailwindcss` and `tailwindcss`, so after a Tailwind bump a warm cache would skip re-sorting classes.
  - ESLint's `import-x/extensions` and `no-restricted-paths` resolve imports on disk (`eslint.config.ts:118-124`, `211-224`), which its key ignores. tsc runs first and catches a missing import, so the risk is low.
  - Every dependency or config change is `global`, so clearing on a full plan covers both.
- Gates are serialized by the machine-wide lock, so no two writers share a cache file.
- CI starts cold. An `actions/cache` step is left for later.

### 3. Selecting tests for an `app` change

**Candidates** are every `TEST_INCLUDE` file (`src/`, `api/` and `scripts/_lib/`), not only `src`/`api` tests. The selection is the union of:
1. Every candidate whose Vitest transform graph reaches a changed `app` file (approach 1), plus changed test files themselves.
2. The test files that the rules in "Tests whose inputs are not imports" name for the changed paths. That includes `scripts/_lib/spawn-test-group` for any changed test or module, and the `scripts/_lib` tests that read `app` files as text.

**Since the scripts test split (2026-12-05)** the candidates sit in two configs: `vite.config.ts` (`src/`, `api/`, with coverage) and `vitest.scripts.config.ts` (`scripts/_lib/`, no coverage). `gate-select` walks each config's graph and runs each group under its own config. That is the default `2026-12-05-scripts-test-split-design.md` set for this phase; the plan's deviation 10 has the details. Coverage and the floor stay with the app config, as in the full gate.

The rules live in one table in `gate-plan.mjs`, as (path pattern → test files). `guarded` (Design 1) reads the same table.
- **Guard test.** `scripts/_lib/gate-plan.test.mjs` fails when a test file under `src/`, `api/` or `scripts/_lib/` reads a repo path at run time and appears in no rule and no "reads only temp dirs" allowlist.
  - "Reads a repo path" means the file imports `fs`, `node:fs` or `fs/promises` together with a repo-root anchor such as `process.cwd()`, `import.meta.url` or `__dirname` resolved upward, or `ROOT`.
  - The heuristic is the builder's to sharpen. It must at least catch every file in the facts table.
  - **A second guard, `scripts/_lib/spawn-closure-guard.test.mjs`, follows the scripts each spawn test runs.** It reads the quoted script names in each test of `SPAWN_TEST_FILES` and `SCRIPTS_SPAWN_TEST_FILES`, finds those files under `scripts/` and `.githooks/`, and follows their static imports (`.js` read as `.ts` where the `.js` file is missing, as Vite does). It fails when a `src/` or `api/` file a spawned script reaches is neither in the test's own import closure nor named by a rule for that test, and when an import of a spawned script names no file. The message gives the test, the script, the file and the import chain.
  - It can't see a script whose name the test builds at run time, or the `node scripts/x.mjs` line inside a shell hook. Such a test gets its rules by hand.
  - It is a file of its own, not a block of `gate-plan.test.mjs`, because it reads app files. A `RULES` row selects it for any `.ts`, `.tsx` or `.mjs` file under `src/` or `api/`, so an app-only change that adds an import inside a spawned script's closure runs it. `gate-plan.test.mjs` itself stays off app paths: it reads test files only (a non-test `api/x.ts` selects it nowhere). The new file starts no process, so it stays in `scripts-main`. It adds about 1.3 s to an `app` gate (measured 2026-12-24, idle box: 0.75 s to import `vite.config.ts` and the gate modules, 0.3 s of tests).

**How the selection reaches Vitest.** A new `scripts/_lib/gate-select.mjs` (it needs `node_modules`; `gate-plan.mjs` stays builtin-only) starts Vitest through the Node API.
- It gets the graph part from `getRelevantTestSpecifications`, adds the rule specs, and runs the union with `runTestSpecifications`.
- No file list goes through argv, so the Windows 32,767-character limit can't bite. The union is a plain set union, while CLI filters would intersect with `--changed`.
- **Empty selection:** no test reaches the change (for example, `public/**` only). The Vitest step prints that and passes; it never falls through to a whole-suite run. With a non-empty coverage set it fails instead (see Coverage).
- **Large selection:** if the selection is more than half of all test files, run the full plan instead. The subset would save little, and the full run also checks the aggregates.

**Coverage.**
- **The coverage set** is the changed files that `coverage.include` matches and `coverage.exclude` doesn't (the lists in `vite.config.ts`). `gate-select.mjs` computes it from the resolved Vitest config. For example, a change to only `src/App.tsx` has an empty coverage set, because `App.tsx` is excluded.
- Coverage is collected for the coverage set only. The global and folder thresholds are switched off for this run by `gate-select.mjs`'s own config override, not by a CLI flag (Facts: they are checked even over a subset, and flags can't name the folder keys).
  - A test pins it: a changed file above `FLOORS` but below its folder's floor passes the `app` run.
  - If the override can't work without editing `vite.config.ts`, that file joins Phase 3. It is `global`, so that commit runs the full plan.
  - CI checks the aggregates on every push, and Vercel waits for CI (Design 5).
- The per-file floors (`FLOORS`, 50/50/60) apply to the coverage set.
- **Every chain deletes `coverage/` before Vitest starts,** so the floor step never reads an old report. `check-coverage-floor.mjs` checks "whatever report is on disk, however old" (its header).
- **An empty coverage set** skips the coverage collection and the floor step.
- **A non-empty coverage set with an empty selection** fails, naming each file: `no test reaches api/_lib/old.ts; the full gate would fail it at 0%`. Example: deleting a module's only test while editing the module.
- **A non-empty coverage set with none of its files in `lcov.info`** fails loudly. The message names the files and says a lowercase-drive cwd is the known cause: a gate started from a lowercase `f:` cwd reads 0% coverage everywhere, which is why gates run from PowerShell at `F:\`. It never passes on an empty report.

**Windows paths.** The selection and the coverage must both work from `F:\` and `f:\` working directories.
- A test changes one test file and one source file from a lowercase-drive cwd. It checks that both select and that the source file shows up in `lcov.info` with its real numbers.
- If Vitest's drive-letter comparison drops them, `gate-select.mjs` normalizes the cwd before starting Vitest.

**Before building Phase 3, measure the graph walk:** `vitest list --filesOnly --changed=<ref>` for one changed `api/_lib` file, on a quiet box.
- If it takes more than 60 s, stop and bring the numbers to the owner before going on. A slow walk can cost more than running the tests it would skip.

### 4. Seal and hook

- **Marker.** `{ tree, head, sealedAt, plan: { full: boolean, areas: string[] } }`. `readMarker` treats a missing `plan` as `full: true`, so a marker sealed before this change still works.
- **`check`.**
  1. Classify the staged paths (index vs HEAD) with the same `gate-plan.mjs`.
  2. If every staged path is in `python`, `docs` or `none`, allow the commit with no marker. The spec-review check before it still runs. A staged `guarded` file is not in `python`, so it needs a marker (owner decision 1).
  3. Otherwise, require a marker as today: per-path drift against the sealed tree.
  4. Also require the marker's plan to cover every area the staged paths need. `full` covers all. A `scripts`-only seal doesn't cover a staged `api/` file, and the block message says so and names the area.
  5. Every block message ends with the way out: re-run `npm run review`, or `npm run review -- --full` if the plan still leaves the area out.
- **`clear` and `seal`** keep their guards. `seal` records the plan the run used.
- **`review-summary.mjs`** reads the plan line from the log to learn which stages the plan left out. It shows them as `skipped (not in this plan)`, not as `pass` (which `:604` would give a left-out middle stage) or `not reached`. It exits 0 when every stage that ran passed.
  - The plan line's format is fixed for that: `review-gate: plan <full | area+area+…>, …`.
  - A log with no plan line, from before this change, reads as `full`.
- **The hold cap** stays at 75 min, measured over whatever chain runs.

### 5. CI, and Vercel waiting for it

- CI runs `npm run review` with `CI=true`, which is the full plan, as today. A test the local plan misses is caught there.
- **Owner decision (2026-12-04): "yeah we need vercel to wait for CI to pass first."** A lighter local gate must not let a missed break go live before CI has run.

**Mechanism: Vercel Deployment Checks** (Facts, "CI and deploys"). Every push still builds at once. Vercel holds the build off the production domain until the required check passes, then aliases it automatically.
- My call, over the alternative: switch off Vercel's git deploys (`git.deploymentEnabled: false`) and deploy from CI with a Vercel token. That would need a token secret in GitHub and our own build-and-upload steps, including the `--archive=tgz` workaround for the 10 MB prebuilt-upload limit. Deployment Checks needs no secret and no deploy code.

**The required check: one new CI job, "Deploy Gate".** It is the only check selected in Vercel's settings.
- **The app job runs on every push to `main`.** Pull requests keep the path filter.
  - My call. Vercel's build trigger can't be predicted from the changed paths (Facts: it built the `ml`-only `f09b27450`). So the only exact rule is that every commit Vercel might build carries its own app verdict.
  - The repo is public, so the extra runs are free. Docs and Python pushes now take 12–20 min of GitHub's runner time, none of it on this box.
  - It also makes CI run the `guarded` drift guards on every Python-only push, which today it never does.
  - Considered instead: a fail-safe filter (run the app job unless every changed path is known not to affect the build), with a skipped commit inheriting the previous push's verdict. It saves only free runner time, at the cost of logic that has to be exactly right.
- **The verdict.** Deploy Gate `needs: [changes, app, e2e]` and runs `if: always()`, so it reports on every push.
  - It passes when the app job succeeded on this commit, and E2E succeeded or was skipped because its own filter didn't match (owner decision 2).
  - Anything else fails it: a failure, a cancel, a timeout, or a skipped app job.
- **Order.** Before it reports, Deploy Gate waits until the Deploy Gate of every earlier commit pushed to `main` has finished.
  - It polls the GitHub API every 30 s over the first-parent commits pushed in the last 24 h. Only a run that is still queued or in progress holds it; a failed or cancelled one doesn't. After 40 min of waiting it fails, naming the commit it waited on.
  - Checks then pass in push order, so Vercel never gets the go-ahead for an older build after a newer one. Vercel's docs don't say whether it would put an older build live over a newer one, and this makes the question moot.
  - It replaces the "superseded" check of the previous draft. That check would have failed a good build whenever a later docs or `scripts/` push, which Vercel never builds, passed first.
  - Remaining gap: Vercel aliases a build when both its check has passed and its build is done. If one build runs longer than its own CI (builds take about 10–14 min, CI 12–20 min), two pushes could still go live out of order. That is rare, and the next push corrects it.
- **Where the logic lives, and its tests.**
  - `scripts/deploy-gate.mjs` (the CLI the job runs) and `scripts/_lib/deploy-gate.mjs`. Both are builtin-only (Node's own `fetch`), so the job needs no `npm ci`.
  - `scripts/_lib/deploy-gate.test.mjs` covers: the verdict table (app and E2E results × the E2E filter); the wait (a predecessor running and then done, and one that never finishes, which hits the 40 min cap); and GitHub API failures, which fail the gate by name and never pass it.
- **Permissions.** A job-level `permissions:` block replaces the workflow's, so the job lists both `contents: read` and `actions: read`. The `gha-security-review` skill reviews the job.
  - The plan's review changed `checks: read` to `actions: read`: the wait reads earlier CI runs, not per-commit check runs (plan, deviation 1).
- **What the owner does once:** in the Vercel project, Settings → Build and Deployment → Deployment Checks → Add Checks → GitHub → "Deploy Gate". Also confirm automatic aliasing for production is on. The job has to have run once on `main` before it shows up in that search.

**Effects to expect.**
- A push goes live at the later of its Vercel build (10–14 min on recent pushes) and its Deploy Gate (CI's 12–20 min, about 7 min more when E2E runs, plus any wait for an earlier push's CI). Most pushes go live a few minutes later than today.
- While a build waits, crons keep running the previous deployment's code.
- A failed check leaves the previous version live. Fix forward with a new push, re-run the job, or use "Force Promote" on the deployment page when the failure is known to be harmless (for example, a flaky test).
  - A re-run fails the gate when a later push's Deploy Gate has already passed (owner decision 6), so a re-run never puts older code live over newer.
- `npm run audit` runs in its own "Security Audit" job, outside Deploy Gate's `needs` (owner decision 7). A newly published advisory turns CI red but holds no deploy.
- Railway (sidecar, uw-stream, nightly, ws-canary) still deploys on push. Railway has its own "Wait for CI", but it waits for the whole workflow, so a failing ML job would also hold a uw-stream deploy. Out of scope; the owner asked about Vercel.

**Checked on the first `app` push after it's on.** Record the push time, the time Deploy Gate passed, and the time the deployment was aliased; a held deployment shows as not yet promoted. This also answers the docs' gap on timeouts, because a 15–20 min hold either promotes or it doesn't.

## What this doesn't cover

- **Type-only changes.** A change to a module that only type-imports another selects no tests through the graph. tsc still checks it in the same run.
- **A helper that reads repo files** on a test's behalf. Only `helpers/app-source-files.ts` is known today. The guard heuristic may miss a new one.
- **Deleted modules.** Vitest's graph walk keeps only dependencies that exist on disk (`existsSync`, `cli-api.B0Pz1_R7.js` near `:11598`), so a deleted module selects nothing. tsc catches its `.ts` importers. It doesn't catch the 10 `scripts/_lib/*.test.mjs` files that import `api/` or `src/` code (`flow-data-backfill-pglite`, `rebuild-backup-pglite`, `vega-writer-parity-pglite` and others). Deleting an app file one of them imports goes unselected locally, and CI catches it before the deploy goes live.
- **A change to a test or a caller that lowers an unchanged module's coverage** below its per-file floor or its folder aggregate. The coverage set is the changed files, and measuring an unchanged module from only the selected tests would fail it for no reason, so the `app` tier doesn't judge it. The full gate does, and so does CI: it merges the shard coverage and runs `check-coverage-floor.mjs`, which holds the deploy (Design 5).
  - Example: deleting a module's only test, with the module unchanged. The deleted test is excluded from coverage and gone from disk, so the coverage set is empty and nothing is selected; the `app` tier passes, while the full gate fails the module at 0% (found in the Phase 3 plan review, 2026-12-23).
  - Another: a change to `a.ts` that removes the only call path into an unchanged `b.ts`, or an edit to a test that drops the cases that reached a branch of one (found in the final Phase 3 review, 2026-12-24).
- **Python tests.** `ml/`, `sidecar/`, `uw-stream/` and `nightly/` keep their own pytest suites in CI. The local gate doesn't run them, as today.
- **e2e (Playwright)** stays in CI, and the deploy waits for it (owner decision 2).

## Found along the way (not in scope)

- CI's Prettier step can never fail on drift. `format:check` is unused.
- `marker.head` is written but never read.
- `eslint.config.ts:149-153` has a stale comment about typescript-eslint's TSConfigRootDirs error. It only applies to type-aware linting, which this config doesn't use.

## Phases

Each phase is shippable on its own. Each gets the full gate, since it changes the gate itself. **Phase 0 must be live, with the Vercel setting on, before Phase 3 ships**, because Phase 3 is the first phase where a local gate stops running the full app suite. Phases 1 and 2 don't depend on it.

**Phase 0: Vercel waits for CI (small).**
- **What:** in `ci.yml`, the app job running on every push to `main`, and the "Deploy Gate" job with its verdict and its wait for earlier pushes (Design 5). The logic and its tests go in `scripts/deploy-gate.mjs` and `scripts/_lib/deploy-gate.mjs`.
- **Then the owner** turns on Deployment Checks with "Deploy Gate" selected (Design 5). Before that, the first push has to run the job once on `main`.
- **Then the first-push check** (Design 5) is recorded in this doc.
- **Docs, in the same phase:**
  - CLAUDE.md "Deployment", which today says a push deploys.
  - `.claude/skills/vercel-deployment/SKILL.md` ("`git push origin main` is the deploy", and the verify steps) and `.claude/skills/github/SKILL.md` section 1 (the deploy-status check). Both are local-only.
- **Files:** `.github/workflows/ci.yml`, `scripts/deploy-gate.mjs` (new), `scripts/_lib/deploy-gate.mjs` (new) and its test, CLAUDE.md. Add the test to `SPAWN_TEST_FILES` in `vite.config.ts` only if it spawns the CLI. `vite.config.ts` is `global`, so that commit runs the full plan anyway.
- **Push timing:** a `ci.yml` change makes Vercel build, because `.github/` isn't in the `ignoreCommand`. It redeploys no code change and touches no Railway service, so it can go during market hours.

**Phase 1: cached pre-steps (small).**
- **What:** the three caches, `.cache/` in `.gitignore`, and the cache clear.
  - The tsc flags go on each of the three tsc calls inside the `type-check` script, not inline in `review:steps`. Two reasons: `npm run type-check -- --incremental` would reach only the last call, and the summary uses the `> … type-check` banner (`review-summary.mjs:71`, `:386`) to find the type-check and ESLint zone.
  - **The clear.** `review-gate.mjs` itself deletes `.cache/` before it spawns the chain. Until Phase 2 exists every run is full, so in Phase 1 it clears only on `--full` or `CI=true`.
  - Phase 1 therefore teaches the CLI `--full`; today it rejects any extra argument (`:152`, exit 2). The clear can't be left to a person, because deleting a folder by hand waits for the owner's approval here.
- **Measure:** a cold and then a warm full gate on a quiet box, with type-check, ESLint and Prettier times before and after.
- **Files:** `package.json`, `.gitignore`, `scripts/review-gate.mjs` and its CLI test, `scripts/_lib/review-summary.mjs` and its test.
  - The summary edit is certain: a warm Prettier prints `<file> Nms (unchanged) (cached)` (`legacy-cli.mjs:5873-5875`), and `PRETTIER_TIMING` (`review-summary.mjs:78`) allows only one parenthetical, so on a warm run the stage scanner never enters the Prettier zone.

**Phase 2: the plan, the hook and the `python`, `docs`, `scripts` and `guarded` tiers (medium).**
- **What:** `gate-plan.mjs` (areas, changed paths, `--full`, `CI`, the rules table that `guarded` reads), the plan-built chain, the marker's `plan`, the hook's `check`, and skipped stages in `review-summary`.
- **The `app` tier is full for now:** any `app` change gives the full plan, so this phase changes nothing for `src`/`api` commits.
- **Files:** `scripts/_lib/gate-plan.mjs` (new) and its test, `scripts/review-gate.mjs`, `scripts/_lib/review-gate.mjs`, `scripts/_lib/review-summary.mjs`, plus their tests (`review-gate.test.mjs`, `review-gate.cli.test.mjs`, `review-summary.test.mjs`), `package.json` (`review:steps` may give way to plan-built commands), and `vite.config.ts` if `gate-plan.test.mjs` builds scratch git repos. A test that spawns processes must be in `SPAWN_TEST_FILES`, or `spawn-test-group.test.mjs` fails.
- This is more than 5 files. The split, if any, is the builder's to choose: the owner treats the 5-file limit as soft.

**Phase 3: the `app` tier (medium-large).**
- **First:** the graph-walk measurement and its 60 s stop line.
- **Then:**
  - the selection (graph plus the rules table), through the Node API in `gate-select.mjs`, with the empty-selection and half-the-suite rules;
  - the guard test;
  - the coverage set, the aggregate-threshold override, and the floor check over the coverage set;
  - the Windows drive-letter test, on both the selection and the coverage.
- **Files:** `scripts/_lib/gate-select.mjs` (new) and its test, `scripts/_lib/gate-plan.mjs` and its test, `scripts/_lib/coverage-floor.mjs` and its test, and `vitest.scripts.config.ts`. `check-coverage-floor.mjs` stays as it is (the plan's deviation 6).
  - Since the scripts test split, the lowercase-drive test goes in `SCRIPTS_SPAWN_TEST_FILES` in `vitest.scripts.config.ts`, not in `SPAWN_TEST_FILES` in `vite.config.ts` (revised 2026-12-23).
  - `vite.config.ts` joins only if the threshold override needs it (Design 3).

**Phase 4: the docs (small).**
- CLAUDE.md "The Loop" and "Commit gate".
- `commit-gate-2026-10-28.md`: "No exemptions" is replaced by a pointer here.
- `gate-lock-2026-11-21.md` where it describes the chain.
- `.claude/skills/test-master/SKILL.md` section 9 (local-only).
- `.claude/agents/implementer.md`, `verifier.md` and `code-reviewer.md` (local-only). They treat `npm run review` as "the gate". They need to say that it now checks only what changed, and that `npm run review -- --full` is the whole-repo health check.

## Data dependencies

- No tables, migrations or env vars beyond CI's standard `CI`.
- **Vercel:** the Deployment Checks setting (a dashboard setting; the docs name no vercel.json key or API), and automatic aliasing for production left on.
- **GitHub:** the Deploy Gate job reads workflow runs and their jobs with the workflow's own `GITHUB_TOKEN` (`actions: read`). No new secret.

## Thresholds and constants

- **Graph-walk stop line:** 60 s for one changed file's selection on a quiet box (Phase 3).
- **Large selection:** more than half of all test files selected → run the full plan instead (Design 3).
- **Coverage floors:** unchanged values (`FLOORS` 50/50/60; the folder and global thresholds in `vite.config.ts`). Only where each applies changes.
- **Targets, measured on a quiet box with warm caches:**

| Commit | Target gate time |
| --- | --- |
| docs or Python only | no gate |
| a `guarded` file | under a minute |
| `scripts` only | 4 min or less |
| a typical `app` change (one `api/_lib` module and its tests) | 5 min or less |
| full | whatever Phase 1 plus test-speed leave |

## Decisions (owner, 2026-12-04 10:35 CT; spec approved)

Every open question is settled. The owner approved the spec with these answers.

1. **Commits that touch a file outside the JS tree that a JS test reads: run the matching test locally (owner).**
   - These are the ten files of the `guarded` area in Design 1, nine of them Python or data; `nightly/src/constants.py` alone changed 15 times since 11-04.
   - Six Vitest files read them: `fomc-schedule`, `ml-findings-merge-pglite`, `futures-front-month-python-sql-pglite`, `takeit-score.parity`, `cron-schedules` and `nightly-push-window`. (As of 2026-12-24 a seventh, `takeit-parity-fixture-shape`, reads the parity fixture.)
   - The run takes seconds, and the commit needs a seal. Rejected: leaving these to CI.
2. **The Deploy Gate waits for E2E (owner).** That is about 7 more minutes, only on pushes that change what the browser loads. A flaky E2E run holds a deploy until it's re-run or force-promoted. Rejected: the app gate only.
3. **CI runs the app job on every push to `main`, docs and Python pushes included (owner, Design 5).** Rejected: keeping the path filter, with a fail-safe filter and inherited verdicts.
4. **Changed paths are the union of the tree against the merge-base and against `HEAD`** (my call, Design 1). The merge-base part checks every unpushed commit. The `HEAD` part keeps the gate's plan and the hook's view the same.
5. **No aggregate coverage thresholds in an `app` run** (my call, Design 3). CI still enforces them on every push, and Vercel waits for CI.
6. **A re-run of an older CI run can't put older code live (owner, 2026-12-04 about 11:55 CT, from the plan review).**
   - On a re-run, the Deploy Gate fails when a later `main` push's Deploy Gate has already passed. To ship that build, push a change Vercel builds (a docs-only push or an empty commit doesn't rebuild), or use Force Promote.
   - Rejected: only documenting "don't re-run an older run".
7. **The npm audit doesn't hold deploys (owner, same time).** It moves to its own CI job that the Deploy Gate doesn't wait on.
   - Rejected: keeping it in the app job, where every newly published advisory would hold every deploy until it was allowlisted.

## Review status

- **Review 1 (2026-12-04): revise, 12 findings, all settled by the author.**
  - The Python drift guards became their own area (`guarded`), and CI's `app` filter lists their files.
  - Selection candidates are every `TEST_INCLUDE` file. The selection runs through the Node API, with defined empty and large cases.
  - Aggregate thresholds are switched off by a named override. The floor skip is keyed on the coverage set, and the lowercase-drive test covers the coverage too.
  - Changed paths are a union with the hook's view.
  - `scripts` is narrowed to JS files, and the gate's own tooling is `global`.
  - `spawn-test-group` was added to the rules. A full plan clears the caches. Phase 1's summary edit is listed outright. The spawn-test count was corrected.
- **Added after review 1:** Design 5's Vercel wait (owner decision, 2026-12-04) and Phase 0.
- **Review 2 (2026-12-04): revise, 13 findings, all settled by the author.**
  - Design 5 is rebuilt. Vercel built an `ml`-only push (`f09b27450`), so no path filter can mirror its trigger. The app job now runs on every push to `main` (free, as the repo is public).
  - The "superseded" check, which could have kept good builds from ever going live, is replaced by a wait for earlier pushes' gates. The Deploy Gate logic gets a tested home, and the job's permissions list `contents: read` again.
  - Every chain deletes `coverage/` first, and an empty selection over changed source files fails.
  - The plan is computed after the lock, and `seal` refuses when the changed paths moved during the run.
  - The "nothing to check" result is defined, and the agent definitions join Phase 4.
  - Phase 1 gains `--full` in the CLI, and tsc's flags stay inside `type-check`.
  - `vite.config.ts` joins Phases 2 and 3 for `SPAWN_TEST_FILES`.
  - The summary reads the plan line, so a left-out stage shows as skipped, not passed.
  - The docs file `cron-schedules` reads joined `guarded`. Deleted modules were added to the known gaps. Today's push-to-live time was corrected to 10–14 min.
- **No third review.** The spec-review rule allows two. What a builder should still check first: whether Vercel creates its GitHub deployment record before or after promotion (nothing here depends on it now), and the graph-walk timing (Phase 3's stop line).

## As built

### Phase 0 (pushed 2026-12-04 14:17 CT, `7b0e5fb6b..889b2866a`)

- **Deploy Gate job.** It runs on every run that isn't a pull request. Any event other than `push` fails it at once, so a manual dispatch leaves a failing check, never a skipped one. On a re-run it reads every attempt's jobs (`filter=all`, paged) for a later push whose gate passed. Two review fix rounds produced these. The plan's deviation 2 and Task 0.1 record them.
- **First CI run (#2741, `889b2866a`, all green).** Times are CT.
  - Push 14:17:28.
  - App Quality Gate ran on a push that changed no app path: 14:17:49–14:36:12 (18.4 min).
  - E2E 14:36:14–14:43:55.
  - Deploy Gate 14:43:57–14:44:09 (12 s), `deploy-gate: pass (app success, e2e success)`.
  - Vercel, before the Deployment Check was set, built 14:17:31 and finished at 14:27:36.
  - So from push to gate pass took about 27 min, against about 10 min from push to Vercel ready. While E2E stays in the gate, the hold adds about 17 min to each deploy.
- **Vercel Deployment Check:** on, confirmed by the owner on 2026-12-23 (the date it was set wasn't recorded). The first push Vercel builds after that is timed under Phase 3 below: the Deploy Gate passed before the build finished, so the hold is still unobserved.

### Phase 1 (pushed 2026-12-04 16:07 CT, `708065aee..35beec5d2`)

- **Caches.** They live in `.cache/` (`/.cache/` in `.gitignore`). `npm run review -- --full`, `CI=true` and npm 11's `npm run review --full` (`npm_config_full`) delete them after the lock is taken. The delete retries up to 5 times and fails closed as `could not clear .cache: …`.
- **Measured (Task 1.3).** The numbers come from Task 1.1's two gates, 2026-12-04 14:52–15:14 CT, while the owner was still trading, so the box was not quiet. The first run had no `.cache/`, which is what `--full` produces.

  | Stage | Cold | Warm |
  | --- | --- | --- |
  | tsc (`type-check`) | 47.7 s | 9.5 s |
  | ESLint | 170.7 s | 5.5 s |
  | Prettier | 41.3 s | 2.0 s (2,201 `(cached)` lines) |
  | Whole gate | 691 s | 380 s |

  About 68 s of the whole-gate difference is Vitest's run-to-run variance; the caches themselves save about 243 s.

### Phase 2 measured (2026-12-04, pushed 20:56 CT, `35beec5d2..168255af5`)

Task 2.6 timed three local gates on `origin/main` = HEAD `168255af5`, one probe edit each (comment line only, edited back after the run, tree clean between runs). Wall time is from `npm run review` start to exit, run one after another from PowerShell between 20:58 and 21:05 CT. No run printed `review-gate: waiting for the gate`, so none waited for the lock and each time below is the run itself. Warm `.cache/` (the Prettier log shows `(cached)` lines).

| Probe | Plan line | Wall | Target | Result |
| --- | --- | --- | --- | --- |
| Comment in `scripts/_lib/backup-dir-from-git.mjs` (20:58:42 CT) | `plan scripts, 1 changed files since origin/main` | 256.2 s (4 min 16 s) | 4 min or less | **Missed by 16 s** |
| Comment in `nightly/src/constants.py` (21:03:32 CT) | `plan guarded, 1 changed files since origin/main` | 35 s | under 1 min | Met |
| HTML comment in `docs/tmp/README.md` (21:04:31 CT) | `plan docs, 1 changed files since origin/main`, then `nothing to check for this plan`, then `sealed` | 2.4 s | no gate | Met (no chain, no lock) |

- **Scripts probe.** The summary reads type-check, eslint, prettier, vitest and seal `pass`, and vite build, build-output and coverage floor `skipped (not in this plan)`. Vitest ran `scripts/_lib/` (120 files, 6,792 tests) and took 237 s of the 256 s. The other stages and npm's start came to about 19 s on warm caches, so the time is almost all the vitest stage.
- **Guarded probe.** Vitest ran `nightly-push-window.test.mjs` (1 file, 92 tests) in 30 s; the other six stages `skipped`.
- **Docs probe.** The plan names `docs`, not `nothing` (that label is for zero changed files). Seven stages `skipped`, seal `pass`, no `gate lock` line.
- **Box.** Not quiet. Total CPU read 73, 92 and 94 % just before the scripts run (46–66 % before the guarded run), from the owner's game client (about 2 cores), the VS Code TypeScript servers (about 1 core each, five or six of them) and other Claude sessions. No other gate was running. The 16 s miss is inside that noise, and no tuning was done; a rerun on a quiet box is the way to tell.

### Phase 3: graph walks measured (Task 3.0, 2026-12-23)

The worktree was at HEAD `3d82daeb9` (origin/main `e497ebf82` plus the revised plan). The probe was one comment line at the top of `api/_lib/max-pain.ts`, edited back afterward, leaving the tree clean. Each walk ran from PowerShell at `F:\…`, timed with `Measure-Command`.

| Walk | Command | Wall | Files listed | Stop line |
| --- | --- | --- | --- | --- |
| App config (23:43:46 CT) | `npx vitest list --filesOnly --changed=HEAD` | 14.9 s | 11 (`api/__tests__`, all `main` project; `max-pain.test.ts` among them) | 60 s: **met** |
| Scripts config (23:44:08 CT) | `npx vitest list --filesOnly --changed=HEAD --config vitest.scripts.config.ts` | 6.5 s | 15 (`scripts-main`: the `late-snapshot-picks*`, `morning-features-repair*`, `options-volume-repair*`, `snapshot-price-context*` and `stale-opening-range*` tests in plain, `-pglite` and `-cli` forms, plus `econ-label-backfill-pglite`) | 60 s: **met** |

- **Box: not quiet, by the owner's choice** (2026-12-23, "Measure under load now"). CPU read 76% before the app walk and 94% before the scripts walk. Other sessions' gates and `ml` pytest runs were going (5, then 7, such processes), along with the owner's game client and the VS Code TypeScript servers. Load can only slow a walk, so both are under 60 s on an idle box too.
- The scripts walk's 15 files match the static import scan from pre-flight, which found 15 scripts tests reaching `max-pain.ts`.
- The two walks together came to about 21 s, the cost an `app` gate pays for selection before any test runs.

### Phase 3 (pushed 2026-12-24 15:41 CT, `df9d649ca..08d8dca21`)

- **Before the push.** The branch was rebased onto `origin/main` (89 commits newer, no conflicts). The first full gate on the rebased branch failed under load: four timing-bound tests in three files this branch doesn't touch (two scale tests over their limits, a 15 s CLI timeout and the case after it). Its scripts stage took 1,415 s against 560 s before the rebase, while another session's `ml` pytest held about 5 cores. The re-run, started when that pytest exited, passed (app 913 files, 32,893 tests; scripts 168 files, 10,619 tests). The four upstream commits that landed during it touched only Python research-ledger files, so the branch was rebased over them and pushed without a third gate (owner rule: a disjoint rebase after a green gate may push).
- **First CI run (`51671933792`, `08d8dca21`, all green).** Times are CT.
  - Push 15:41:23.
  - App test shards done by 15:45:47, Scripts Tests 15:46:54, App Checks 15:47:01.
  - App Quality Gate 15:47:07–15:48:36; Deploy Gate 15:48:42–15:48:55.
  - E2E, Sidecar, uw-stream and nightly skipped (their paths unchanged). Railway: all three services "No deployment needed".
- **Vercel with the Deployment Check on (the record Task 0.2, Step 3 never made).** Deployment `dpl_4zndjh1a9vehJcmGxJPpotERiJvL`: created 15:41:24, build completed 15:54:00 (Vercel logs "Build Completed … [12m]"), production ready and aliased 15:54:19.
  - The Deploy Gate passed about 5 min before the build finished, so the hold had nothing to hold. The push before it (`35e93a18d`) ran the same way: Deploy Gate 06:19:21, build done 06:23:57.
  - With E2E skipped on a push that changes no E2E path, CI (about 7.5 min to the Deploy Gate) now beats Vercel's build (about 12 min). A green push never shows the hold.
  - The last red CI run on `main` (`71f26563e`, 2026-12-23) failed outside the Deploy Gate. So the hold is still unobserved: only a push whose Deploy Gate fails, or outlasts the build, will show it.
- **Probes (Task 3.4, 2026-12-24).** One comment line each, edited back afterward, tree clean. Every log line was time-stamped, so the time below runs from the plan line (the lock taken) to `sealed`. Each probe first waited 20 to 30 min for the lock behind other sessions' gates; that wait is left out.

  | Probe | Plan line | Wall | Target | Result |
  | --- | --- | --- | --- | --- |
  | `api/_lib/max-pain.ts` and its test (16:31:08 CT) | `plan app [vitest+scripts-vitest], 2 changed files since origin/main` | 89 s | 5 min or less | Met |
  | `src/App.tsx` only (16:54:14 CT) | `plan app [vitest+scripts-vitest], 1 changed files since origin/main` | 66 s | none set | — |

  - **`max-pain.ts`.** Type-check, ESLint, Prettier, vite build and the build-output check took 31 s on warm caches. App: `gate-select: 13 of 914 test files selected (11 by import graph, 2 by rule); coverage on 1 changed files`, 1,356 tests, floor OK, 17 s. Scripts: `24 of 168 test files selected (15 by import graph, 9 by rule)`, 2,462 tests, 39 s, the largest stage.
  - **`App.tsx`.** App: `9 of 914 test files selected (1 by import graph, 8 by rule); coverage on 0 changed files`, 374 tests, then `coverage floor: skipped (no changed coverage-included files)`. Scripts: `5 of 168 test files selected (0 by import graph, 5 by rule)`, 265 tests, 18 s.
  - **Box.** Not quiet, by the same choice as Task 3.0. Load read 60% before and 50% after the first probe, 62% and 46% for the second. The gate lock kept other gates from running beside either probe; the load was the owner's game client and other sessions' own test runs.
- **Fixtures against the real logs.** `summarizeReviewLog` on both real logs, with the time stamps stripped, gives the same ten summary lines and verdicts as the hand-made fixtures; only the counts differed. `b7cebff7a` gave `pass-app-plan.txt` the `max-pain.ts` gate's counts and added `pass-app-plan-floor-skipped-tests-ran.txt` for the `App.tsx` case (tests ran, then the floor was skipped), which no fixture covered. `pass-app-plan-floor-skipped.txt` stays as the case where nothing is selected.
- **The reader guard's findings (Task 3.1).** It walked 1,076 test files and found 71 that read repo files: 48 covered by `RULES`, 4 by `READS_ONLY_TEMP` and 19 by `READS_ONLY_COVERED`. Six were missing from this spec's table and got rows:
  - `api/__tests__/cron-jobs.test.ts` and `crontab.test.ts`, which read `vercel.json`;
  - `api/__tests__/net-flow-labels.test.ts`, which reads `net-flow-label-grid.json`;
  - `scripts/_lib/import-cycles.test.mjs`, which reads every non-test `.ts` and `.tsx` file under `api/` and `src/`;
  - `scripts/_lib/test-environment-lines.test.mjs`, which reads every `api/` test file;
  - `scripts/_lib/eslint-xlsx-guard.test.mjs`, which lints three real export files.
- **gate-select (Task 3.2).** It loads picomatch and tinyglobby through Vitest's own dependency tree and adds no direct dependency. tinyglobby supplies `escapePath`, so a changed path with `(` or `{` in it matches the glob coverage-v8 runs; Vitest declares `^0.2.15`, resolved 0.2.17. Measured:
  - the real scripts config, one changed `coverage-floor.mjs`: 2 of 164 files, 133 tests, 5.4 s;
  - from the last output to exit, 0.06 s (scripts) and 0.11 s (app: `max-pain.ts`, 11 of 914, 17.2 s), so no open handle keeps the process alive;
  - `gate-select.cli.test.mjs` runs 92 s in the spawn project, 7th of the 37 spawn tests then listed, so it was not split.
- **Spawned scripts (final review).** A script that a spawn test runs can reach app code the test never imports: `greek-nope-backfill.cli.test.mjs` runs three backfill scripts that import `api/_lib/bulk-upsert.ts`. A `RULES` row now maps that file to the test. `scripts/_lib/spawn-closure-guard.test.mjs`, which the `src/**` and `api/**` rows select, follows every spawn test's scripts and fails on an app file reached that way that no row names. This was the only such case among the 39 spawn tests at the time (2 in `SPAWN_TEST_FILES`, 37 in `SCRIPTS_SPAWN_TEST_FILES`; the lists have grown since).
  - **Note 2026-12-30:** the guard now accepts a file the spawned-script walk selects a scripts spawn test for, without a row. It still asks for a row for an app-config spawn test. It also fails on a file in `.githooks/` that no test declares in `DECLARED_SPAWNS`.
- **Flaky under load.** Three scripts tests fail when the box is busy, as in the first rebased gate above: the scale tests in `index-candle-classify.test.ts` and `index-candle-h2.test.ts`, and the first case of `flow-sign-repair-cli.test.ts`, whose timeout leaves the next case reading a cleared `process.exitCode` (that mechanism unverified). They are outside this spec; a fix was suggested as its own session.
