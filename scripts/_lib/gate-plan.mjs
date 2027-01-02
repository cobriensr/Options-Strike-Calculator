/**
 * The gate's plan: which areas a change touches, which checks those areas
 * need, and the command chain that runs them. Pure: paths in, plan and
 * strings out, with no git and no processes, so the pre-commit hook can use
 * it in a worktree with no node_modules. The changed-path lists come from
 * gate-changes.mjs; scripts/review-gate.mjs and the hook wire the plan in.
 * Spec: docs/superpowers/specs/2026-12-04-gate-tiers-design.md, Design 1
 * and 2.
 *
 * Node builtins and this repo's builtin scripts/_lib modules only (it reads
 * the stage ids from gate-stages.mjs, and the pipe prefixes and hold caps of
 * the small lane and the main lock from gate-lock.mjs, for laneOf): never
 * node_modules, so no picomatch.
 * Paths are matched with `path.posix.matchesGlob`, which skips dot segments
 * (`uw-stream/.gitignore` doesn't match `uw-stream/**`, and
 * `.claude/skills/x/SKILL.md` doesn't match `**\/*.md`), so `matchesPath`
 * handles the forms this file uses itself and leaves only the rest to it.
 *
 * An `app` path (`src/`, `api/` and the files the app build reads) gives a
 * plan of its own, not the full one: its chain type-checks, lints, checks the
 * Claude Code tooling's syntax and builds as a full run does, then runs
 * `scripts/gate-select.mjs` once per Vitest config, which selects the tests the
 * change reaches (Design 3). A plan with a `scripts` path runs it for the
 * scripts config.
 *
 * A change that needs a full gate (a `global` or `unknown` path) gives the full
 * plan off a branch. On a branch other than main it gives a branch plan, which
 * runs the `app` chain: the full gate then runs once, before the branch's push
 * (buildPlan).
 *
 * The chain runs Vitest twice (gate-stages.mjs `VITEST_STAGES`): the app run
 * (`vitest`, over `src/` and `api/`) and the scripts run (`scripts-vitest`,
 * its own config, over `scripts/_lib/`). A plan's `vitest` field says which of
 * the two it runs, and the plan line shows it in brackets: the runs its extra
 * tests need, and the scripts run for a `scripts` path, whose tests are found
 * when `gate-select` runs. An `app` plan and a branch plan name both, whatever
 * their extra tests hold, for the same reason.
 * Spec: docs/superpowers/specs/2026-12-05-scripts-test-split-design.md and
 * 2026-12-30-gate-reach-and-branch-gates-design.md.
 *
 * A plan of a few test files, with at most Prettier and the tooling syntax
 * check beside them (isSmallPlan), can run in the small lane, a one-slot lock
 * beside the main one, and so can some `app` plans, under a longer hold cap,
 * when a full or branch gate holds the main lock (laneKind, appRoute). laneOf
 * says which of the two locks a held pipe is, with the hold cap and
 * environment the chain of such a gate runs under there. Specs:
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 1 and 7,
 * and docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md,
 * Design 1, 2 and 8.
 */
import path from 'node:path';
import {
  APP_LANE_HOLD_CAP_MS,
  HOLD_CAP_MS,
  LANE_PIPE_PREFIX,
  MAIN_PIPE_PREFIX,
  SMALL_HOLD_CAP_MS,
} from './gate-lock.mjs';
import { STAGES, VITEST_STAGES } from './gate-stages.mjs';

/** @typedef {'global' | 'guarded' | 'app' | 'scripts' | 'docs' | 'tooling' | 'python' | 'none'} Area */
/**
 * @typedef {object} Plan
 * @property {boolean} full Every check runs, as before the tiers.
 * @property {true} [branch] Present only on a branch plan, which is not full
 *   and runs the `app` chain.
 * @property {string[]} areas Every area the changed paths are in, in AREAS
 *   order. A path that matches no area is not listed: like a `global` one it
 *   needs a full gate (needsFullGate), so the plan is full or a branch plan.
 * @property {string[]} extraTests The tests the RULES name for the changed
 *   paths. The tests a `scripts` path reaches are not here: `gate-select` finds
 *   them when the chain runs.
 * @property {string[]} vitest The Vitest stage ids the plan runs, in STAGES
 *   order: `vitest` for a test under `src/` or `api/`, `scripts-vitest` for one
 *   under `scripts/`, and `scripts-vitest` for a plan with a `scripts` path,
 *   whether a rule names a test or not. An `app` plan and a branch plan name
 *   both whatever `extraTests` holds, since each `gate-select` walk finds its
 *   own tests at run time. The plan line carries it in brackets, but the plan
 *   record the seal reads does not: `readPlanRecord` rebuilds the plan from
 *   named fields, and the seal keeps `{ full, areas }`, and `branch` too.
 * @property {string[]} paths The changed paths: normalized, unique, sorted.
 * @property {string} reason Why the plan is full when the changed paths
 *   aren't the cause: `--full`, `CI` or `git could not list the changes`.
 *   Empty otherwise.
 */
/**
 * @typedef {'main' | 'small' | 'app'} LaneKind What a gate is to the small
 *   lane (laneKind): `small` and `app` can run there, `main` never does.
 */
/**
 * @typedef {object} Lane Which lock a gate holds, and what its chain runs
 *   under there (laneOf).
 * @property {LaneKind} lane The main lock (`main`), or the small lane with the
 *   kind of gate in it (`small` or `app`).
 * @property {string} label The lock's name in a waiting line and a give-up
 *   message (acquireGateLock's `label`): '' for the main lock.
 * @property {number} holdCapMs The hold cap its chain runs under.
 * @property {Record<string, string>} env What the chain's environment gains.
 * @property {string} capHint What a hold-cap line adds at its end; '' for
 *   nothing.
 * @property {string} line The line the gate prints after the plan line; ''
 *   for none.
 */

/**
 * The areas, in the order a path is matched against them: the first match
 * wins, and a path that matches none is `unknown`. `tooling` comes after
 * `docs`, so Markdown under `.claude/` stays `docs`, and before `python`, so a
 * Python hook gets the syntax check.
 */
export const AREAS = Object.freeze([
  'global',
  'guarded',
  'app',
  'scripts',
  'docs',
  'tooling',
  'python',
  'none',
]);

/** The areas whose checks run in the gate, so the seal records them. */
export const SEALED_AREAS = Object.freeze([
  'global',
  'guarded',
  'app',
  'scripts',
  'tooling',
]);

/**
 * The areas that need a full gate: `global` is the gate's own tooling and the
 * files every check reads, and `unknown` is a path no area names. `buildPlan`
 * gives such a change the full plan, or on a branch the branch plan.
 * `decidePlanCoverage` (review-gate.mjs) says which review's seal covers a
 * commit of one, and the record of full gates lists the changed paths that are
 * in them (full-gate-record.mjs).
 */
export const FULL_ONLY_AREAS = Object.freeze(['global', 'unknown']);

/**
 * The areas whose plan always runs a Vitest stage: a `scripts` change runs the
 * scripts one, whose tests `gate-select` finds, a `guarded` file has a RULES
 * row, and an `app` change runs both `gate-select` walks. A plan that is not
 * full and has one of them names a Vitest stage (`chainFor` refuses a
 * `scripts` or `guarded` plan that does not), and so does a branch plan,
 * whatever its areas. The line of either always carries the stages in brackets
 * (`parsePlanLine` reads a `scripts` or `guarded` one without them as a gate
 * from before the split, with the app Vitest stage, an `app` or `branch` one
 * without them as no plan line, and brackets on a label with neither `branch`
 * nor one of these areas as no plan line).
 */
const TESTED_AREAS = Object.freeze(['scripts', 'guarded', 'app']);

/**
 * The prefixes of the `scripts/_lib/` modules that make up the gate: the
 * spec's list, plus the modules the global gate scripts import that it left
 * out (`gate-lock`, `git-run`, `npm-sweep`, `sync-spawn`), the stage list
 * both gate-plan and review-summary import (`gate-stages`), the reporter a
 * chain's Vitest runs load (`gate-time-limits`: were it `scripts`, an edit to
 * it alone would never run the app's Vitest, and one that throws there would
 * pass its own gate), the test of scripts/sync-deps.mjs (`sync-deps`), the
 * two modules of scripts/check-tooling-syntax.mjs (`chain-shell`,
 * `tooling-syntax`), the two walks that say which tests a change reaches
 * (`spawn-reach`, and `import-closure`, which it follows imports with: a wrong
 * walk selects too few tests, so an edit to one runs them all), the record
 * of full gates with the Prettier step it judges an edit by (`full-gate`,
 * `prettier-text`), and the pre-push guards' reading of a push
 * (`pushed-paths`), which review-gate.mjs loads through full-gate-push.mjs to
 * ask what the record covers.
 * gate-plan.test.mjs reads those scripts' imports and fails when one isn't
 * global, so the list can't drift.
 */
const GATE_LIB_PREFIXES = [
  'review-gate',
  'review-summary',
  'gate-runner',
  'gate-plan',
  'gate-select',
  'gate-changes',
  'gate-lock',
  'gate-stages',
  'gate-time-limits',
  'coverage-floor',
  'build-output',
  'deps-sync',
  'sync-deps',
  'sync-spawn',
  'git-run',
  'npm-sweep',
  'chain-shell',
  'tooling-syntax',
  'spawn-reach',
  'import-closure',
  'full-gate',
  'prettier-text',
  'pushed-paths',
];

/**
 * The Claude Code tooling: the hooks, the scripts beside them and the settings
 * file. They are the `tooling` area (AREA_PATTERNS), and
 * scripts/check-tooling-syntax.mjs checks the files these match (it also
 * skips `tests/` folders and kinds with no checker, toolingFiles in
 * tooling-syntax.mjs). Three patterns and not `.claude/**`, so any other path
 * under `.claude/` stays `unknown`. Spec:
 * docs/superpowers/specs/2026-12-28-hooks-gate-area-design.md, Design 1.
 *
 * @type {readonly string[]}
 */
export const TOOLING_PATTERNS = Object.freeze([
  '.claude/hooks/**',
  '.claude/scripts/**',
  '.claude/settings.json',
]);

/**
 * Each area's path patterns, in the forms `matchesPath` understands. A change
 * to the gate's own tooling is `global`: the `scripts` tier would pass a
 * change to the coverage floors or a build-output rule without running it
 * against a real gate's output.
 */
export const AREA_PATTERNS = Object.freeze({
  global: Object.freeze([
    'package.json',
    'package-lock.json',
    'vite.config.ts',
    'vitest.shard.config.ts',
    '**/tsconfig*.json',
    'eslint.config.ts',
    '.prettierrc*',
    '.prettierignore',
    '.gitignore',
    '.gitattributes',
    'src/__tests__/setup.ts',
    'src/__tests__/db-guard.ts',
    'src/__tests__/net-guard.ts',
    'scripts/review-gate.mjs',
    'scripts/review-summary.mjs',
    'scripts/check-coverage-floor.mjs',
    'scripts/check-build-output.mjs',
    'scripts/check-tooling-syntax.mjs',
    'scripts/check-deps-sync.mjs',
    'scripts/sync-deps.mjs',
    'scripts/gate-select.mjs',
    '.githooks/pre-commit',
    ...GATE_LIB_PREFIXES.map((prefix) => `scripts/_lib/${prefix}*`),
  ]),
  // Files outside the JS tree that a JS test reads. Each has a RULES row, and
  // an edit to one runs that test. A docs or python file is `guarded` only
  // because a test reads it: without the entry, a commit that changes only that
  // file would run nothing.
  guarded: Object.freeze([
    'ml/src/options_features/calendar.py',
    'ml/src/setups_backtest/econ_calendar.csv',
    'ml/src/utils/__init__.py',
    'ml/src/pin_analysis.py',
    'uw-stream/src/futures_front_month.py',
    'uw-stream/src/db.py',
    'ml/tests/fixtures/takeit_parity_fixture.json',
    'ml/tests/fixtures/takeit_ci_parity_fixture.json',
    'ml/tests/fixtures/takeit_ci_model.json',
    'ml/data/takeit/*',
    'ml/src/takeit/export_model.py',
    'ml/requirements.txt',
    'sidecar/src/takeit_bundles.py',
    'sidecar/requirements.txt',
    'sidecar/tests/fixtures/takeit/xgb-*_classifier.json',
    'nightly/Dockerfile',
    'nightly/src/main.py',
    'nightly/src/constants.py',
    'nightly/src/stored_values_tables.py',
    'nightly/tests/fixtures/stored_values_sql.json',
    'docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md',
    '.github/workflows/ci.yml',
    // ci-split.test.mjs holds the full gate on GitHub to review:steps.
    '.github/workflows/full-gate.yml',
    // private-content.hook.test.mjs reads its "Push scan setup" lines. Markdown
    // is `docs`, which runs nothing, so without this entry an edit to the
    // README would run no test; `guarded` comes ahead of `docs` in AREAS.
    'scripts/README.md',
  ]),
  app: Object.freeze([
    'src/**',
    'api/**',
    'e2e/**',
    'index.html',
    'public/**',
    'vercel.json',
    '.vercelignore',
  ]),
  scripts: Object.freeze([
    // Every extension CI's Prettier and ESLint check reads, so a .tsx or .jsx
    // under scripts/ gets this plan rather than the seal-only `python` one.
    'scripts/**/*.{ts,tsx,mts,mjs,js,jsx,cjs}',
    'scripts/_lib/**',
    '.githooks/**',
    // The config the scripts tests run under. Only they read it, now that the
    // app config collects none of them, so the scripts run checks it.
    'vitest.scripts.config.ts',
  ]),
  docs: Object.freeze(['docs/**', '*.md', 'pine/**']),
  // No type-check or ESLint reads the tooling, but Prettier does (its `.mjs`
  // files), and a file it rejects on main turns CI's `checks` job red, which
  // holds app deploys. A hook that can't be parsed blocks sessions or switches
  // a guard off, so the syntax check runs beside it.
  tooling: TOOLING_PATTERNS,
  python: Object.freeze([
    'ml/**',
    'sidecar/**',
    'uw-stream/**',
    'nightly/**',
    '*.py',
    '.dockerignore',
    'scripts/**',
  ]),
  // audit-ci.jsonc: only the CI Security Audit reads it, no local check does.
  none: Object.freeze(['.github/**', 'audit-ci.jsonc']),
});

const GUARD_TEST = 'scripts/_lib/gate-plan.test.mjs';
const SPAWN_GROUP_TEST = 'scripts/_lib/spawn-test-group.test.mjs';
const COVERAGE_THRESHOLDS_TEST = 'scripts/_lib/coverage-thresholds.test.mjs';
export const BUILD_FILE_SET_TEST =
  'scripts/_lib/vercel-build-file-set.test.mjs';
const IMPORT_CYCLES_TEST = 'scripts/_lib/import-cycles.test.mjs';
const SPAWN_CLOSURE_TEST = 'scripts/_lib/spawn-closure-guard.test.mjs';
const TREE_KILL_TEST = 'scripts/_lib/tree-kill-name.test.mjs';
const UNCHECKED_WRITERS_TEST = 'scripts/_lib/unchecked-writers.test.mjs';
const NO_SESSION_SET_TEST = 'api/__tests__/no-session-set.test.ts';
const BOTID_SYNC_TEST = 'api/__tests__/botid-protect-sync.test.ts';
const API_SRC_SCOPE_TEST = 'scripts/_lib/eslint-api-src-scope.test.mjs';
const STORED_VALUES_TEST = 'api/__tests__/stored-values-tables.test.ts';
const CI_SPLIT_TEST = 'scripts/_lib/ci-split.test.mjs';
const DEPS_SYNC_ENTRY_TEST = 'scripts/_lib/deps-sync-entry.test.mjs';
const ESLINT_API_GUARD_TEST = 'scripts/_lib/eslint-api-guard.test.mjs';
const ESLINT_XLSX_GUARD_TEST = 'scripts/_lib/eslint-xlsx-guard.test.mjs';
const ESLINT_SONAR_TEST = 'scripts/_lib/eslint-sonar-config.test.mjs';
const FORMAT_STAGED_TEST = 'scripts/_lib/format-staged.test.mjs';
const REVIEW_GATE_TEST = 'scripts/_lib/review-gate.test.mjs';
const TIME_LIMITS_TEST = 'scripts/_lib/gate-time-limits-reporter.test.mjs';
const GEXBOT_DEPS_TEST = 'api/__tests__/gexbot-parquet-deps.test.ts';
const NO_DB_GUARD_TEST = 'api/__tests__/no-database-guard.test.ts';

/**
 * The tests that read a file the JS tree doesn't import, so no graph finds
 * them (spec Facts, "Tests whose inputs are not imports"): the `guarded` files
 * outside the JS tree, the `scripts` files that a test reads as text or walks,
 * the `app` files that a test reads as text or lints, and the `global` files a
 * test reads. The `guarded` area runs the first kind for the files it covers.
 * A full plan runs every test, so the rows of a `global` path change nothing
 * about its run. A branch plan, which such a path gives on a branch, runs only
 * the tests it selects, those the rows name among them.
 *
 * Every test file that reads repo files at run time is named here (in `tests`),
 * or in READS_ONLY_TEMP or READS_ONLY_SPAWNED below. The guard in
 * gate-plan.test.mjs walks both Vitest configs' test files and fails on a
 * reader that is in none of them, so a new one can't be left out of a selected
 * run. The `app` rows are the spec's table plus what the guard found beyond
 * it. The guard asks only whether a test is named, so a test that has a row for
 * one path can read another with no row, and no guard sees it: the `global`
 * rows were found by logging what each scripts test reads, and by search.
 *
 * A second guard, spawn-closure-guard.test.mjs, follows the scripts each spawn
 * test runs, and looks for an `app` file such a script imports that the test
 * does not import itself. The spawned-script walk (spawn-reach.mjs) selects a
 * scripts spawn test for that file, so only a test of the app config's spawn
 * list, which has no walk, needs a row for it; the guard fails on one with
 * neither. It reads app files, so it has rows of its own below (any source
 * file under `src/` or `api/`), not a READS_ONLY_SPAWNED entry.
 *
 * This file has no node_modules, so it can't import `TEST_INCLUDE` or
 * `coverage.include` from vite.config.ts, or `API_COMPILED_SRC` from
 * eslint.config.ts: the catch-all rows copy them, and the guard test fails when
 * a copy drifts.
 *
 * @type {ReadonlyArray<{ pattern: string, tests: string[], why: string }>}
 */
export const RULES = Object.freeze(
  [
    {
      pattern: 'ml/src/options_features/calendar.py',
      tests: ['api/__tests__/fomc-schedule.test.ts'],
      why: 'fomc-schedule.test.ts parses FOMC_DATES from it',
    },
    {
      pattern: 'ml/src/setups_backtest/econ_calendar.csv',
      tests: ['api/__tests__/fomc-schedule.test.ts'],
      why: 'fomc-schedule.test.ts compares its FOMC rows with api/_lib/fomc-schedule.ts',
    },
    {
      pattern: 'ml/src/utils/__init__.py',
      tests: ['api/__tests__/ml-findings-merge-pglite.test.ts'],
      why: 'ml-findings-merge-pglite.test.ts runs the ml_findings merge SQL it holds',
    },
    {
      pattern: 'ml/src/pin_analysis.py',
      tests: ['api/__tests__/plot-analysis-prompts.test.ts'],
      why: "plot-analysis-prompts.test.ts compares SRC_PIN_TIME_DECAY's CHECKPOINTS with it",
    },
    {
      pattern: 'uw-stream/src/futures_front_month.py',
      tests: ['api/__tests__/futures-front-month-python-sql-pglite.test.ts'],
      why: 'futures-front-month-python-sql-pglite.test.ts runs the SQL it holds',
    },
    {
      pattern: 'uw-stream/src/db.py',
      tests: ['api/__tests__/uw-stream-table-shape-sql-pglite.test.ts'],
      why: 'uw-stream-table-shape-sql-pglite.test.ts runs the SQL it holds',
    },
    {
      pattern: 'ml/tests/fixtures/takeit_parity_fixture.json',
      tests: [
        'api/__tests__/takeit-parity-fixture-shape.test.ts',
        'api/__tests__/takeit-score.parity.test.ts',
      ],
      why: 'takeit-score.parity.test.ts scores its rows, and takeit-parity-fixture-shape.test.ts checks their shape',
    },
    {
      pattern: 'ml/tests/fixtures/takeit_ci_parity_fixture.json',
      tests: ['api/__tests__/takeit-score.parity.test.ts'],
      why: 'takeit-score.parity.test.ts scores its rows on the CI model',
    },
    {
      pattern: 'ml/tests/fixtures/takeit_ci_model.json',
      tests: [
        'api/__tests__/takeit-model-sync.test.ts',
        'api/__tests__/takeit-score.parity.test.ts',
      ],
      why: 'takeit-score.parity.test.ts scores this model, and takeit-model-sync.test.ts holds its xgboost release to the pin',
    },
    {
      pattern: 'ml/data/takeit/*',
      tests: ['api/__tests__/takeit-score.parity.test.ts'],
      why: 'takeit-score.parity.test.ts loads the bundle from this folder',
    },
    {
      pattern: 'ml/src/takeit/export_model.py',
      tests: ['api/__tests__/takeit-model-sync.test.ts'],
      why: 'takeit-model-sync.test.ts parses the schema the writer stamps from it',
    },
    {
      pattern: 'ml/requirements.txt',
      tests: [
        'api/__tests__/takeit-model-sync.test.ts',
        'api/__tests__/takeit-score.parity.test.ts',
      ],
      why: 'takeit-model-sync.test.ts reads the trainer xgboost pin from it, and holds the CI model scored by takeit-score.parity.test.ts to that release',
    },
    {
      pattern: 'sidecar/src/takeit_bundles.py',
      tests: ['api/__tests__/takeit-model-sync.test.ts'],
      why: 'takeit-model-sync.test.ts parses the sidecar schema set from it',
    },
    {
      pattern: 'sidecar/requirements.txt',
      tests: ['api/__tests__/takeit-model-sync.test.ts'],
      why: "takeit-model-sync.test.ts reads the sidecar's locked xgboost from it",
    },
    {
      pattern: 'sidecar/tests/fixtures/takeit/xgb-*_classifier.json',
      tests: ['api/__tests__/takeit-model-sync.test.ts'],
      why: 'takeit-model-sync.test.ts lists this folder for the pinned release fixture',
    },
    {
      pattern: 'nightly/Dockerfile',
      tests: ['scripts/_lib/nightly-push-window.test.mjs'],
      why: 'nightly-push-window.test.mjs parses the image sources from it',
    },
    {
      pattern: 'nightly/src/main.py',
      tests: ['scripts/_lib/nightly-push-window.test.mjs'],
      why: 'nightly-push-window.test.mjs reads the run start from its crontab literal',
    },
    {
      pattern: 'nightly/src/constants.py',
      tests: ['scripts/_lib/nightly-push-window.test.mjs'],
      why: 'nightly-push-window.test.mjs reads the run length from its constants',
    },
    {
      pattern: 'nightly/src/stored_values_tables.py',
      tests: [STORED_VALUES_TEST],
      why: 'stored-values-tables.test.ts reads the table list from it',
    },
    {
      pattern: 'nightly/tests/fixtures/stored_values_sql.json',
      tests: ['api/__tests__/stored-values-sql-pglite.test.ts'],
      why: 'stored-values-sql-pglite.test.ts runs the SQL it holds',
    },
    {
      pattern: '.githooks/pre-push',
      tests: [
        'scripts/_lib/nightly-push-window.test.mjs',
        'scripts/_lib/pre-push.test.mjs',
      ],
      why: 'pre-push.test.mjs checks the hook file and its mode; it and nightly-push-window.test.mjs push through the hook',
    },
    {
      pattern: 'docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md',
      tests: ['api/__tests__/cron-schedules.test.ts'],
      why: 'cron-schedules.test.ts checks that it exists',
    },
    {
      pattern: '.github/workflows/ci.yml',
      tests: [
        'scripts/_lib/ci-split.test.mjs',
        'scripts/_lib/deploy-gate.test.mjs',
      ],
      why: "deploy-gate.test.mjs pins the Deploy Gate job's name and if:; ci-split.test.mjs pins the split jobs against review:steps",
    },
    {
      pattern: '.github/workflows/full-gate.yml',
      tests: [CI_SPLIT_TEST],
      why: 'ci-split.test.mjs holds its jobs to review:steps, and pins its trigger, permissions, runners and step conditions',
    },
    {
      pattern: 'scripts/README.md',
      tests: ['scripts/_lib/private-content.hook.test.mjs'],
      why: 'private-content.hook.test.mjs registers the push scan in its scratch repos from the setup lines of its "Push scan setup" section',
    },
    // The `scripts` rows: the tests that read a scripts file or a hook without
    // importing it, which neither Vitest's graph nor the spawned-script walk
    // (spawn-reach.mjs) finds. None of them names a Python, shell or Markdown
    // file directly in scripts/, whose plan runs no Vitest stage
    // (scripts/README.md has its own guarded row above). Inside scripts/_lib/ a
    // file of any kind is in the `scripts` area.
    {
      pattern: 'scripts/**/*.{ts,tsx,mts,mjs,js,jsx,cjs}',
      tests: [
        SPAWN_CLOSURE_TEST,
        SPAWN_GROUP_TEST,
        TREE_KILL_TEST,
        UNCHECKED_WRITERS_TEST,
      ],
      why: 'spawn-closure-guard reads each spawn test and the scripts it runs, spawn-test-group follows the imports of every scripts test file, unchecked-writers scans the scripts for production writes, and tree-kill-name reads every file under scripts/. That last one also reads the Python, shell and Markdown files, which no row names: by owner decision ("ml isnt vitest, its python", gate-tiers spec Design 1) only CI\'s full run checks those, and it is no precedent for another reader',
    },
    {
      pattern: 'scripts/*.{ts,mts,mjs,js}',
      tests: ['scripts/_lib/sidecar-headers-wiring.test.mjs'],
      why: 'sidecar-headers-wiring.test.mjs reads every script directly in scripts/, to check that each sidecar archive call passes its headers',
    },
    {
      pattern: 'scripts/_lib/unchecked-writers-waivers.json',
      tests: [TREE_KILL_TEST, UNCHECKED_WRITERS_TEST],
      why: 'unchecked-writers.test.mjs reads its waivers from it, and tree-kill-name.test.mjs reads every file under scripts/',
    },
    {
      pattern: 'scripts/_lib/watch-deploy-fixtures/**',
      tests: [
        'scripts/_lib/session-status.test.mjs',
        TREE_KILL_TEST,
        'scripts/_lib/watch-deploy.test.mjs',
      ],
      why: 'session-status.test.mjs and watch-deploy.test.mjs read their payloads from this folder, and tree-kill-name.test.mjs reads every file under scripts/',
    },
    {
      pattern: '.githooks/**',
      tests: [SPAWN_CLOSURE_TEST],
      why: 'spawn-closure-guard.test.mjs reads each hook a spawn test declares, for the scripts the hook runs, and lists the folder, so a hook that no test declares fails it',
    },
    ...[
      'scripts/_lib/spawn-timeout.fixtures.mjs',
      'scripts/_lib/scratch-git.fixtures.mjs',
      'scripts/_lib/gate-lock.test.mjs',
      'scripts/_lib/gate-runner.test.mjs',
      'scripts/_lib/git-run.mjs',
      'scripts/_lib/review-gate.fixtures.mjs',
      'scripts/_lib/sync-deps.test.mjs',
    ].map((pattern) => ({
      pattern,
      tests: [TIME_LIMITS_TEST],
      why: "gate-time-limits-reporter.test.mjs reads this file's time-limit message, to hold the reporter's pattern to the wording",
    })),
    // The `global` rows: a row names the tests that read a file of that area,
    // whether or not the graph also finds them.
    {
      pattern: 'package.json',
      tests: [
        CI_SPLIT_TEST,
        DEPS_SYNC_ENTRY_TEST,
        ESLINT_API_GUARD_TEST,
        ESLINT_XLSX_GUARD_TEST,
        ESLINT_SONAR_TEST,
        FORMAT_STAGED_TEST,
        GUARD_TEST,
        REVIEW_GATE_TEST,
        UNCHECKED_WRITERS_TEST,
        BUILD_FILE_SET_TEST,
        GEXBOT_DEPS_TEST,
      ],
      why: 'ci-split, deps-sync-entry, format-staged, gate-plan and review-gate read its scripts; vercel-build-file-set reads its build script; ESLint and TypeScript read it for eslint-api-guard, eslint-xlsx-guard, eslint-sonar-config and unchecked-writers; gexbot-parquet-deps reads the installed uuid version, which its overrides set',
    },
    {
      pattern: 'package-lock.json',
      tests: [GEXBOT_DEPS_TEST, ESLINT_SONAR_TEST],
      why: 'gexbot-parquet-deps.test.ts reads the installed thrift and uuid packages, whose versions it locks; eslint-sonar-config.test.mjs reads the installed eslint-plugin-sonarjs rules',
    },
    {
      pattern: 'eslint.config.ts',
      tests: [
        CI_SPLIT_TEST,
        ESLINT_API_GUARD_TEST,
        API_SRC_SCOPE_TEST,
        ESLINT_XLSX_GUARD_TEST,
        ESLINT_SONAR_TEST,
        GUARD_TEST,
      ],
      why: 'ci-split and the four eslint tests run ESLint under it; gate-plan and eslint-api-src-scope hold rows and files to its API_COMPILED_SRC list',
    },
    ...['.prettierrc*', '.prettierignore'].map((pattern) => ({
      pattern,
      tests: [CI_SPLIT_TEST],
      why: 'ci-split.test.mjs asks Prettier, which reads its config and its ignore list, what CI would check',
    })),
    ...['tsconfig.json', 'tsconfig.api.json'].map((pattern) => ({
      pattern,
      tests: [BUILD_FILE_SET_TEST],
      why: 'vercel-build-file-set.test.mjs reads it, to see that the build project needs no file .vercelignore strips',
    })),
    {
      pattern: 'tsconfig.scripts.json',
      tests: [UNCHECKED_WRITERS_TEST],
      why: 'unchecked-writers.test.mjs builds its TypeScript program, to see which production writers it type-checks',
    },
    {
      pattern: 'scripts/tsconfig.json',
      tests: [TREE_KILL_TEST],
      why: 'tree-kill-name.test.mjs reads every file under scripts/',
    },
    {
      pattern: 'vitest.shard.config.ts',
      tests: [SPAWN_GROUP_TEST],
      why: 'spawn-test-group.test.mjs follows the imports of the test files, and ci-split.test.mjs imports this one',
    },
    {
      pattern: 'vite.config.ts',
      tests: [BUILD_FILE_SET_TEST, 'api/__tests__/vitest-wasm-code-gc.test.ts'],
      why: 'vercel-build-file-set.test.mjs reads it, and vitest-wasm-code-gc.test.ts checks the worker flag its test.execArgv sets',
    },
    // Vitest already selects every test for a setup file, but not for a module
    // the setup file imports: a test of one that does not import it itself
    // needs a row.
    ...['src/__tests__/setup.ts', 'src/__tests__/db-guard.ts'].map(
      (pattern) => ({
        pattern,
        tests: [NO_DB_GUARD_TEST],
        why: "no-database-guard.test.ts's nested Vitest run loads setup.ts, and db-guard.ts with it",
      }),
    ),
    {
      pattern: 'src/__tests__/net-guard.ts',
      tests: [NO_DB_GUARD_TEST, 'src/__tests__/no-network-guard.jsdom.test.ts'],
      why: "no-database-guard.test.ts's nested Vitest run loads it through setup.ts, and no-network-guard.jsdom.test.ts checks its block, which it too gets through setup.ts and not by an import",
    },
    {
      pattern: 'scripts/_lib/review-summary-fixtures/**',
      tests: ['scripts/_lib/review-summary.test.mjs', TREE_KILL_TEST],
      why: 'review-summary.test.mjs reads its logs from this folder, and tree-kill-name.test.mjs reads every file under scripts/',
    },
    {
      pattern: 'scripts/_lib/gate-select-fixtures/**',
      tests: ['scripts/_lib/gate-select.cli.test.mjs'],
      why: 'gate-select.cli.test.mjs copies this folder with cpSync and runs the copy, which no quoted name shows',
    },
    // The guard reads each gate script, and each module it imports, as text:
    // one row for each pattern of theirs in the `global` area.
    ...AREA_PATTERNS.global
      .filter((pattern) => pattern.startsWith('scripts/'))
      .map((pattern) => ({
        pattern,
        tests: [GUARD_TEST],
        why: 'gate-plan.test.mjs, the guard, follows the imports of the gate scripts and fails on a module that is not global',
      })),
    // The `app` rows.
    {
      pattern: 'vercel.json',
      tests: [
        'api/__tests__/archive-gexbot.test.ts',
        'api/__tests__/cron-check-live-snapshots.test.ts',
        'api/__tests__/cron-jobs.test.ts',
        'api/__tests__/cron-schedules.test.ts',
        'api/__tests__/crontab.test.ts',
        'api/__tests__/fetch-gexbot-fast.test.ts',
        'api/__tests__/fire-flow-repair.test.ts',
        'api/__tests__/rollup-ws-gex-strike-expiry.test.ts',
        'api/__tests__/vercel-ignore-command.test.ts',
        'api/__tests__/vercel-security-headers.test.ts',
      ],
      why: 'each of these reads vercel.json at run time, for its crons, its security headers or its ignoreCommand (the spec names eight; cron-jobs and crontab read it too)',
    },
    {
      pattern: 'src/App.tsx',
      tests: [
        'src/__tests__/App.cluster-mult-wiring.test.ts',
        'src/__tests__/App.date-clock-wiring.test.ts',
        'src/__tests__/App.gexbot-ladder-wiring.test.ts',
        'src/__tests__/App.iv-mode-wiring.test.ts',
        'src/__tests__/App.live-spx-wiring.test.ts',
        'src/__tests__/App.nav-anchors.test.ts',
      ],
      why: 'each of these reads the text of App.tsx to check what it wires up',
    },
    {
      pattern: 'src/main.tsx',
      tests: [
        'src/__tests__/live-session-signal.test.ts',
        'src/__tests__/owner-session-renewal.test.ts',
        BOTID_SYNC_TEST,
      ],
      why: 'live-session-signal and owner-session-renewal read main.tsx for the calls it wires up; botid-protect-sync reads its protect list',
    },
    {
      pattern: 'api/**/*.ts',
      tests: [
        NO_SESSION_SET_TEST,
        BOTID_SYNC_TEST,
        'scripts/_lib/eslint-api-guard.test.mjs',
        API_SRC_SCOPE_TEST,
      ],
      why: 'no-session-set scans every api/ source file; botid-protect-sync reads each handler; eslint-api-guard lints against the api/ import rules; eslint-api-src-scope walks the api/ import graph into src/, so a new api/ import can reach a src/ file the .js extension rule misses (the src/ side is the API_COMPILED_SRC rows below)',
    },
    // eslint-api-src-scope also reads the src/ files api/ imports. A new import
    // inside one of them can reach a file outside API_COMPILED_SRC, so an edit
    // to a file in that list runs it. A copy of API_COMPILED_SRC in
    // eslint.config.ts.
    ...[
      'src/utils/**/*.ts',
      'src/types/**/*.ts',
      'src/data/**/*.ts',
      'src/constants/**/*.ts',
      'src/components/LotteryFinder/ct-window.ts',
    ].map((pattern) => ({
      pattern,
      tests: [API_SRC_SCOPE_TEST],
      why: 'eslint-api-src-scope.test.mjs walks the import graph from api/ into src/ and fails on a reached file the .js extension rule does not cover; an import added here can reach one (each pattern is one API_COMPILED_SRC entry)',
    })),
    {
      pattern: 'api/cron/*.ts',
      tests: ['api/__tests__/cron-schedules.test.ts'],
      why: 'cron-schedules.test.ts reads api/cron/<job>.ts for each SCHEDULE_MAP job, to check the check-in wrapper and the time gate',
    },
    {
      pattern: 'api/_lib/lottery-macro-snapshot.ts',
      tests: ['api/__tests__/lottery-finder.test.ts'],
      why: 'lottery-finder.test.ts imports TICKERS_WITH_GEX_STRIKE from that file and checks that classifyMode gives none of those tickers a mode its expiry-less strike lookup could misread',
    },
    {
      pattern: 'api/_lib/db-migrations.ts',
      tests: [
        'scripts/_lib/flow-data-backfill.test.mjs',
        NO_SESSION_SET_TEST,
        STORED_VALUES_TEST,
      ],
      why: "flow-data-backfill.test.mjs reads migration #4's CREATE TABLE for flow_data; no-session-set.test.ts checks its SET LOCAL lines (flow-data-backfill-pglite imports the migrations, so a graph finds it); stored-values-tables.test.ts reads which tables it creates",
    },
    {
      pattern: 'api/_lib/db.ts',
      tests: [STORED_VALUES_TEST],
      why: 'stored-values-tables.test.ts reads the base tables it creates',
    },
    {
      pattern: 'api/__tests__/no-database-guard.test.ts',
      tests: ['scripts/_lib/gate-time-limits-reporter.test.mjs'],
      why: "gate-time-limits-reporter.test.mjs reads runProbe's time-limit message from it, to hold the reporter's pattern to the wording",
    },
    // A spawn test whose spawned scripts import an `src/` or `api/` file that
    // the test does not import itself: no graph links the file to the test.
    // The spawned-script walk now selects a scripts spawn test for such a
    // file, so this row is a second cover. It stays because it puts that spawn
    // test in the plan before Vitest starts, where a check of SPAWN_RULE_TESTS
    // sees it, and the walk runs only inside the chain.
    {
      pattern: 'api/_lib/bulk-upsert.ts',
      tests: ['scripts/_lib/greek-nope-backfill.cli.test.mjs'],
      why: 'greek-nope-backfill.cli.test.mjs runs backfill-greek-flow-etf.mjs, backfill-greek-flow-etf-0dte.mjs and backfill-nope.mjs as child processes, and each imports bulk-upsert.ts through _lib/greek-nope-backfill.mjs; the test imports none of them, so no graph reaches it, and only a real node run catches an import that node cannot load or a change to the driver call',
    },
    {
      pattern: 'src/**/*.tsx',
      tests: [
        'src/__tests__/no-generic-aria-name.test.ts',
        'src/__tests__/no-title-only-generic.test.ts',
      ],
      why: 'both parse every non-test .tsx file under src/ (helpers/app-source-files.ts lists them)',
    },
    {
      pattern: 'src/utils/export/*.ts',
      tests: ['scripts/_lib/eslint-xlsx-guard.test.mjs'],
      why: 'eslint-xlsx-guard.test.mjs lints three real export files (exportPnLComparison, exportBWBComparison, helpers) to check the xlsx rule leaves them clean',
    },
    {
      pattern: 'src/utils/gex-target/scorers.ts',
      tests: [ESLINT_SONAR_TEST],
      why: "eslint-sonar-config.test.mjs lints the real file to check that its one inline directive suppresses the float rule's one hit",
    },
    {
      pattern: 'api/__tests__/fixtures/*.json',
      tests: [
        'api/__tests__/day-analog-builder.test.ts',
        'api/__tests__/futures-contracts.test.ts',
        'api/__tests__/lottery-score-weights-v2.test.ts',
        'api/__tests__/lottery-streaming-parity.test.ts',
        'api/__tests__/net-flow-labels.test.ts',
        'api/__tests__/takeit-backfill-mapper.test.ts',
      ],
      why: 'each of these reads a fixture from this folder with readFileSync (the spec names four; net-flow-labels reads net-flow-label-grid.json, and lottery-streaming-parity reads lottery-streaming-parity.json)',
    },
    {
      pattern: 'api/__tests__/fixtures/*.json',
      tests: [
        'scripts/_lib/streaming-parity-cut.test.ts',
        'scripts/_lib/streaming-parity-tape.test.ts',
      ],
      why: 'both read lottery-streaming-parity.json from this folder with readFileSync: the cut test holds inCutStudy to its inCut table, and the tape test holds the fires read from a tape to its days',
    },
    // vercel-build-file-set reads the files the Vercel build compiles and the
    // ones .vercelignore strips: src/, api/ and e2e/, index.html, .vercelignore.
    ...['src/**', 'api/**', 'e2e/**', 'index.html', '.vercelignore'].map(
      (pattern) => ({
        pattern,
        tests: [BUILD_FILE_SET_TEST],
        why: 'vercel-build-file-set.test.mjs walks the build project (src/, api/, e2e/) and index.html, and reads .vercelignore, to check that none of them needs a file the build strips',
      }),
    ),
    // full-gate-paths.repo holds the list of what may not go to a GitHub gate
    // to the repo's files. A listed or new Python file is in the `python` area,
    // which runs no test: only a full run checks those.
    ...[
      'api/**/*.ts',
      'src/utils/auth.ts',
      'scripts/_lib/schwab-local.mjs',
      'scripts/_lib/backfill-cli.mjs',
      'scripts/_lib/db-host.ts',
      'scripts/_lib/tastytrade-probe.ts',
    ].map((pattern) => ({
      pattern,
      tests: ['scripts/_lib/full-gate-paths.repo.test.mjs'],
      why: 'full-gate-paths.repo.test.mjs reads every api/ code file for a comparison of a secret, which must be on the list, and fails when a listed file no longer exists',
    })),
    // import-cycles builds the runtime import graph of the non-test .ts and .tsx
    // files under api/ and src/.
    ...['api/**/*.{ts,tsx}', 'src/**/*.{ts,tsx}'].map((pattern) => ({
      pattern,
      tests: [IMPORT_CYCLES_TEST],
      why: 'import-cycles.test.mjs reads every non-test .ts and .tsx file under api/ and src/ for its imports, to find a new cycle (an import added in one file can close a cycle through others)',
    })),
    // spawn-closure-guard follows the imports of the scripts the spawn tests run
    // into src/ and api/, so an import added to any file there (a test file
    // too, as a spawn test's own source is read) can change what it sees. The
    // extensions are the ones spawn-test-group's rows use, further down.
    ...['src/**/*.{ts,tsx,mjs}', 'api/**/*.{ts,tsx,mjs}'].map((pattern) => ({
      pattern,
      tests: [SPAWN_CLOSURE_TEST],
      why: 'spawn-closure-guard.test.mjs follows the imports of every script a spawn test runs into src/ and api/, and fails on a file the spawn test does not import itself and that neither a row nor the spawned-script walk selects it for; an import added to a file under src/ or api/ can put one there, and an app plan would not otherwise run the guard',
    })),
    // coverage-thresholds lists the files coverage.include matches. The Facts
    // row says "adding, removing or renaming a covered file", which a path alone
    // can't tell from an edit, so every covered path runs it (one fast file).
    ...['src/**/*.ts', 'src/**/*.tsx', 'api/**/*.ts'].map((pattern) => ({
      pattern,
      tests: [COVERAGE_THRESHOLDS_TEST],
      why: 'coverage-thresholds.test.mjs globs the files coverage.include matches, to check that every per-folder floor still matches some (each pattern here is one coverage.include entry)',
    })),
    // spawn-test-group globs every TEST_INCLUDE test file and follows its
    // imports, so an added test or a changed module can change which files spawn.
    ...['src/**/*.{ts,tsx,mjs}', 'api/**/*.{ts,tsx,mjs}'].map((pattern) => ({
      pattern,
      tests: [SPAWN_GROUP_TEST],
      why: 'spawn-test-group.test.mjs globs every test file and follows the modules each imports, to check SPAWN_TEST_FILES holds exactly the files that start a child process',
    })),
    // The guard reads every test file of both Vitest configs: a new or changed
    // one can be a reader with no rule, and without these rows only CI would
    // find it. A copy of TEST_INCLUDE in vite.config.ts and of
    // SCRIPTS_TEST_INCLUDE in vitest.scripts.config.ts.
    {
      pattern: 'src/**/*.{test,spec}.{ts,tsx}',
      tests: [GUARD_TEST],
      why: 'gate-plan.test.mjs, the guard, fails on a test file that reads repo files and is in no rule',
    },
    {
      pattern: 'api/**/*.{test,spec}.{ts,tsx}',
      tests: [GUARD_TEST, 'scripts/_lib/test-environment-lines.test.mjs'],
      why: 'gate-plan.test.mjs, the guard, fails on a test file that reads repo files and is in no rule; test-environment-lines.test.mjs reads every api/ test file for its environment comment',
    },
    {
      pattern: 'scripts/_lib/**/*.{test,spec}.{ts,mjs}',
      tests: [GUARD_TEST],
      why: 'gate-plan.test.mjs, the guard, fails on a test file that reads repo files and is in no rule',
    },
  ].map((rule) =>
    Object.freeze({ ...rule, tests: Object.freeze([...rule.tests]) }),
  ),
);

/**
 * Test files that read repo-root paths at run time (the guard's heuristic
 * flags them) but only temp dirs, so no change to a repo file can alter what
 * they see. The guard skips them. Each entry says what it reads.
 *
 * @type {readonly string[]}
 */
export const READS_ONLY_TEMP = Object.freeze([
  // The repair's work dir is a temp dir it chdirs into; process.cwd() only
  // saves the start dir.
  'scripts/_lib/futures-bar-repair.test.ts',
  // Writes NDJSON files into temp dirs. The heuristic matched `{ROOT}` in a
  // test name, the futures root symbol, not a repo root.
  'scripts/_lib/futures-contract-repair.test.ts',
  // Scratch git repos in temp dirs; process.cwd() is saved and restored around
  // each chdir into one.
  'scripts/_lib/gate-changes.git.test.mjs',
  // The repair's plan and backup files, in a temp dir it chdirs into;
  // process.cwd() only saves the start dir.
  'scripts/_lib/iv-single-reading-pglite.test.ts',
  // A made-up home folder under a temp dir, with `fs` mocked over the real one.
  'scripts/_lib/private-content.test.mjs',
  // Made-up trees in temp dirs. The heuristic matched `import.meta.url` in a
  // source line a case quotes.
  'scripts/_lib/spawn-reach.test.mjs',
]);

/**
 * Spawn tests that read repo paths only to run a script: spawn-reach.mjs
 * follows each script, or hook, with its imports, and selects the test for a
 * change to any of them, so no RULES row has to. A test that reads a repo file
 * as data needs a RULES row instead. The guard skips these, and holds each
 * entry to SCRIPTS_SPAWN_TEST_FILES. Each entry says what it runs.
 *
 * @type {readonly string[]}
 */
export const READS_ONLY_SPAWNED = Object.freeze([
  // Runs scripts/check-build-output.mjs in a temp dir.
  'scripts/_lib/build-output.test.mjs',
  // Runs scripts/check-coverage-floor.mjs in a temp dir.
  'scripts/_lib/coverage-floor.test.mjs',
  // Copies full-gate-record.mjs and the modules it imports into a temp dir, and
  // runs them there over scratch repos, whose commits run pre-commit.
  'scripts/_lib/full-gate-record.test.mjs',
  // Child processes import scripts/_lib/gate-lock.mjs.
  'scripts/_lib/gate-lock.test.mjs',
  // A nested Vitest run in a temp dir that loads
  // scripts/_lib/gate-time-limits-reporter.mjs.
  'scripts/_lib/gate-time-limits-reporter.spawn.test.mjs',
  // Runs scripts/prune-merged-worktrees.mjs over scratch repos.
  'scripts/_lib/prune-worktrees.test.mjs',
  // Runs scripts/review-gate.mjs, scripts/check-tooling-syntax.mjs and the
  // pre-commit hook over scratch repos.
  'scripts/_lib/review-gate.cli.test.mjs',
  // Runs scripts/session-status.mjs and scripts/prune-merged-worktrees.mjs.
  'scripts/_lib/session-status.cli.test.mjs',
  // Runs scripts/spec-review-check.mjs over scratch repos.
  'scripts/_lib/spec-review-check.cli.test.mjs',
  // Runs scripts/sync-deps.mjs and copies the modules it imports.
  'scripts/_lib/sync-deps.test.mjs',
  // Runs scripts/check-tooling-syntax.mjs in a temp dir.
  'scripts/_lib/tooling-syntax.test.mjs',
  // Runs scripts/watch-deploy.mjs.
  'scripts/_lib/watch-deploy.cli.test.mjs',
]);

/**
 * The RULES tests that start child processes: those that SPAWN_TEST_FILES
 * (vite.config.ts) or SCRIPTS_SPAWN_TEST_FILES (vitest.scripts.config.ts)
 * list. A plan that names one is never small (isSmallPlan): beside a full
 * gate, a child process starts about ten times slower than on an idle box
 * (spec: docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design
 * 1). This file can't import those TS configs (no node_modules), so it keeps
 * its own list, sorted, and gate-plan.test.mjs fails when the list and the two
 * configs disagree about any RULES test.
 *
 * @type {readonly string[]}
 */
export const SPAWN_RULE_TESTS = Object.freeze([
  'api/__tests__/no-database-guard.test.ts',
  'api/__tests__/vercel-ignore-command.test.ts',
  'scripts/_lib/deps-sync-entry.test.mjs',
  'scripts/_lib/flow-data-backfill.test.mjs',
  'scripts/_lib/format-staged.test.mjs',
  'scripts/_lib/gate-select.cli.test.mjs',
  'scripts/_lib/greek-nope-backfill.cli.test.mjs',
  'scripts/_lib/nightly-push-window.test.mjs',
  'scripts/_lib/pre-push.test.mjs',
  'scripts/_lib/private-content.hook.test.mjs',
  'scripts/_lib/review-gate.test.mjs',
  'scripts/_lib/review-summary.test.mjs',
  BUILD_FILE_SET_TEST,
]);

/** The folder whose first segment names a gate module and its fixtures. */
const LIB_DIR = 'scripts/_lib/';

/** `dir/**`: everything under a folder. */
const PREFIX_FORM = /^([^*?[\]{}]+)\/\*\*$/;
/** `dir/*`: the files directly in a folder. */
const CHILD_FORM = /^([^*?[\]{}]+)\/\*$/;
/** `*.ext`: a file with that extension anywhere. */
const EXTENSION_FORM = /^\*(\.\w+)$/;
/** `dir/**\/*.{a,b}`: a file with one of those extensions under a folder. */
const FOLDER_EXTENSIONS_FORM = /^([^*?[\]{}]+)\/\*\*\/\*\.\{(\w+(?:,\w+)*)\}$/;
/** `**\/<glob>`: a file whose own name matches, in any folder. */
const LAST_SEGMENT_FORM = /^\*\*\/([^/]+)$/;

/**
 * A path as the areas see it: forward slashes, no leading `./`.
 *
 * @param {string} filePath
 * @returns {string}
 */
export function normalizePath(filePath) {
  return filePath.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '');
}

/**
 * The part of `filePath` after its last slash.
 *
 * @param {string} filePath
 * @returns {string}
 */
function baseName(filePath) {
  return filePath.slice(filePath.lastIndexOf('/') + 1);
}

/**
 * Whether a normalized path matches a pattern. `path.posix.matchesGlob` skips
 * dot segments, so these forms are tested by hand and only the rest go to it:
 *
 * - `dir/**` is a prefix test;
 * - `dir/*` is a direct-child test;
 * - `*.ext` is an extension test, anywhere;
 * - `dir/**\/*.{a,b}` is a prefix test plus an extension test;
 * - `**\/<glob>` tests the last segment with `matchesGlob`;
 * - `scripts/_lib/<name>*`, a gate module's prefix, tests the first segment
 *   under `scripts/_lib/`, so it covers the module's fixture folder too;
 * - anything else is `matchesGlob` on the whole path (a literal path, a
 *   `.prettierrc*` at the root).
 *
 * @param {string} filePath A normalized path.
 * @param {string} pattern
 * @returns {boolean}
 */
export function matchesPath(filePath, pattern) {
  const prefix = PREFIX_FORM.exec(pattern);
  if (prefix) return filePath.startsWith(`${prefix[1]}/`);

  const child = CHILD_FORM.exec(pattern);
  if (child) {
    const rest = filePath.slice(child[1].length + 1);
    return (
      filePath.startsWith(`${child[1]}/`) && rest !== '' && !rest.includes('/')
    );
  }

  const extension = EXTENSION_FORM.exec(pattern);
  if (extension) return filePath.endsWith(extension[1]);

  const folderExtensions = FOLDER_EXTENSIONS_FORM.exec(pattern);
  if (folderExtensions) {
    const name = baseName(filePath);
    const dot = name.lastIndexOf('.');
    return (
      filePath.startsWith(`${folderExtensions[1]}/`) &&
      dot >= 0 &&
      folderExtensions[2].split(',').includes(name.slice(dot + 1))
    );
  }

  const lastSegment = LAST_SEGMENT_FORM.exec(pattern);
  if (lastSegment) {
    return path.posix.matchesGlob(baseName(filePath), lastSegment[1]);
  }

  if (
    pattern.startsWith(LIB_DIR) &&
    pattern.endsWith('*') &&
    !pattern.includes('/', LIB_DIR.length)
  ) {
    if (!filePath.startsWith(LIB_DIR)) return false;
    const rest = filePath.slice(LIB_DIR.length);
    const slash = rest.indexOf('/');
    return path.posix.matchesGlob(
      slash < 0 ? rest : rest.slice(0, slash),
      pattern.slice(LIB_DIR.length),
    );
  }

  return path.posix.matchesGlob(filePath, pattern);
}

/**
 * The area a path is in: the first of AREAS with a matching pattern, else
 * `unknown`, which needs a full gate (needsFullGate).
 *
 * @param {string} filePath Either slash direction, with or without a leading `./`.
 * @returns {Area | 'unknown'}
 */
export function classifyPath(filePath) {
  const normalized = normalizePath(filePath);
  const area = AREAS.find((candidate) =>
    AREA_PATTERNS[candidate].some((pattern) =>
      matchesPath(normalized, pattern),
    ),
  );
  return area ?? 'unknown';
}

/**
 * Whether only a full review checks `filePath` (FULL_ONLY_AREAS).
 *
 * @param {string} filePath As `classifyPath` takes it.
 * @returns {boolean}
 */
export function needsFullGate(filePath) {
  return FULL_ONLY_AREAS.includes(classifyPath(filePath));
}

/** Ascending string order: the one ordering a plan's lists use. */
function byText(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * The test files that RULES name for these paths, unique and sorted.
 *
 * @param {string[]} paths
 * @returns {string[]}
 */
export function rulesFor(paths) {
  const tests = new Set();
  for (const filePath of paths.map(normalizePath)) {
    for (const rule of RULES) {
      if (!matchesPath(filePath, rule.pattern)) continue;
      for (const test of rule.tests) tests.add(test);
    }
  }
  return [...tests].sort(byText);
}

/**
 * Why a plan is full when its paths aren't the cause, or ''. A person's
 * `--full` outranks CI, which outranks a git failure.
 *
 * @param {{ paths: string[] | null, full: boolean, ci: boolean }} input
 * @returns {string}
 */
function reasonFor({ paths, full, ci }) {
  if (full) return '--full';
  if (ci) return 'CI';
  return paths === null ? 'git could not list the changes' : '';
}

/**
 * The Vitest stage a test path runs in: the app run for `src/` and `api/`, the
 * scripts run (its own config) for `scripts/`. Any other folder is a path no
 * run of the chain would pick up, so it throws.
 *
 * @param {string} test A normalized test path or filter.
 * @returns {string} A `VITEST_STAGES` id.
 */
export function vitestStageOf(test) {
  if (test.startsWith('src/') || test.startsWith('api/')) return 'vitest';
  if (test.startsWith('scripts/')) return 'scripts-vitest';
  throw new Error(
    `gate-plan: ${test} is under neither src/, api/ nor scripts/`,
  );
}

/**
 * The Vitest stages a set of test paths need, each once, in stage order.
 *
 * @param {string[]} tests
 * @returns {string[]}
 */
export function vitestStagesOf(tests) {
  const found = new Set(tests.map(vitestStageOf));
  return VITEST_STAGES.filter((id) => found.has(id));
}

/**
 * Whether the plan runs the `app` chain: it has an `app` area, or it is a
 * branch plan, which runs that chain whatever its areas, none included.
 *
 * @param {{ areas: string[], branch?: boolean }} plan
 * @returns {boolean}
 */
function runsAppChain(plan) {
  return plan.branch === true || plan.areas.includes('app');
}

/**
 * The Vitest stages a plan runs, in stage order. A plan that runs the `app`
 * chain runs both: what each `gate-select` walk selects is known only when it
 * runs. Any other plan runs the stages its `extraTests` need, and the scripts
 * stage for a `scripts` path, whose tests `gate-select` finds the same way.
 *
 * @param {{ areas: string[], extraTests: string[], branch?: boolean }} plan
 * @returns {string[]}
 */
function vitestStagesFor(plan) {
  if (runsAppChain(plan)) return [...VITEST_STAGES];
  const needed = new Set(vitestStagesOf(plan.extraTests));
  if (plan.areas.includes('scripts')) needed.add('scripts-vitest');
  return VITEST_STAGES.filter((id) => needed.has(id));
}

/**
 * The plan for a set of changed paths.
 *
 * It is full when git failed (`paths` is null), or when `--full` or CI asks for
 * it, whatever `onBranch` says. A changed path that is `global` or `unknown`
 * needs a full gate too: off a branch the plan is full, and with `onBranch` it
 * is a branch plan instead (`branch: true`, not full). An `app` path needs no
 * full gate: its plan names both Vitest stages (`gate-select` finds the tests
 * of each at run time), whatever the rules in `extraTests` need.
 *
 * A branch plan runs the `app` chain, so `gate-select` runs the tests the
 * change reaches and no more. A deleted or renamed `global` module does not
 * make it run every `scripts/` test: `scriptsRunAllReason` (gate-select.mjs)
 * looks only at the `scripts` area. The full gate before the push covers it.
 *
 * @param {{
 *   paths: string[] | null,
 *   full: boolean,
 *   ci: boolean,
 *   onBranch?: boolean,
 * }} input `onBranch` is whether HEAD is on a branch other than main
 *   (gate-changes.mjs).
 * @returns {Plan}
 */
export function buildPlan({ paths, full, ci, onBranch = false }) {
  const kept =
    paths === null ? [] : [...new Set(paths.map(normalizePath))].sort(byText);
  const found = new Set(kept.map(classifyPath));
  const areas = AREAS.filter((area) => found.has(area));
  const extraTests = rulesFor(kept);
  const reason = reasonFor({ paths, full, ci });
  const needsFull = FULL_ONLY_AREAS.some((area) => found.has(area));
  const branch = needsFull && reason === '' && onBranch;
  return {
    full: reason !== '' || (needsFull && !branch),
    ...(branch ? { branch: true } : {}),
    areas,
    extraTests,
    vitest: vitestStagesFor({ areas, extraTests, branch }),
    paths: kept,
    reason,
  };
}

const STAGE_IDS = STAGES.map(({ id }) => id);

/**
 * The stage ids, in chain order. Throws on an id gate-stages doesn't have,
 * so a renamed stage breaks this file at load.
 *
 * @param {string[]} ids
 * @returns {string[]}
 */
function stageList(ids) {
  const missing = ids.filter((id) => !STAGE_IDS.includes(id));
  if (missing.length > 0) {
    throw new Error(`gate-plan: gate-stages has no stage ${missing[0]}`);
  }
  return STAGE_IDS.filter((id) => ids.includes(id));
}

/** The checks a `scripts` change adds ahead of its Vitest stages. */
const SCRIPTS_LINT_STAGES = ['type-check', 'eslint', 'prettier'];

/**
 * The checks a `tooling` change adds: Prettier and the syntax check. Without
 * type-check beside them, only a tooling plan has them, and the small lane
 * takes them (isSmallPlan).
 */
const TOOLING_STAGES = ['prettier', 'tooling-syntax'];

/**
 * Whether the plan runs the `review:steps` chain as it stands: a full plan, or
 * one with a `global` area that is not a branch plan. `buildPlan` makes no
 * other with a `global` area that is not full, so this also gives a plan that
 * lost its `branch` field the longer chain.
 *
 * @param {{ full: boolean, areas: string[], branch?: boolean }} plan
 * @returns {boolean}
 */
function runsEverything(plan) {
  return plan.full || (plan.areas.includes('global') && plan.branch !== true);
}

/**
 * The stage ids the plan runs, from gate-stages.mjs's STAGES. A stage a plan
 * leaves out shows in the summary as skipped. A full plan, an `app` plan and a
 * branch plan run all ten: the `app` chain, which the last two run, has every
 * step of the full one, with `gate-select` in the two Vitest places. Any other
 * plan runs the type-check, ESLint and Prettier when `scripts` is among its
 * areas, Prettier and the tooling syntax check when `tooling` is, then the
 * Vitest stages its `vitest` field names, then the seal.
 *
 * @param {{
 *   full: boolean,
 *   areas: string[],
 *   vitest: string[],
 *   branch?: boolean,
 * }} plan
 * @returns {string[]}
 */
export function stagesFor(plan) {
  if (runsEverything(plan) || runsAppChain(plan)) return [...STAGE_IDS];
  return stageList([
    ...(plan.areas.includes('scripts') ? SCRIPTS_LINT_STAGES : []),
    ...(plan.areas.includes('tooling') ? TOOLING_STAGES : []),
    ...plan.vitest,
    'seal',
  ]);
}

/**
 * Whether only the seal runs: the plan is neither full nor a branch plan and
 * none of its areas is one whose checks run (`SEALED_AREAS`), so every changed
 * path is in `docs`, `python` or `none`, or nothing changed.
 *
 * A branch plan made by a lone `unknown` path has no area on record, so it is
 * the field that keeps it from being sealed with no check at all.
 *
 * It reads the areas, not the stages. A `guarded` plan with no tests has only
 * the seal among its stages, and `run` would seal it with no lock and no check
 * before `chainFor` could refuse it. Read from the areas, it reaches
 * `chainFor`, which throws for the empty Vitest stage.
 *
 * @param {{ full: boolean, areas: string[], branch?: boolean }} plan
 * @returns {boolean}
 */
export function isNothingToCheck(plan) {
  return (
    !plan.full &&
    plan.branch !== true &&
    !plan.areas.some((area) => SEALED_AREAS.includes(area))
  );
}

/** The most test files a small plan names (isSmallPlan). */
export const SMALL_MAX_TEST_FILES = 3;

/**
 * The most test files each Vitest stage of an app gate may select in the small
 * lane. Past it, gate-select asks to leave (gate-select.mjs,
 * appLaneLeaveReason). Spec:
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 5.
 */
export const APP_LANE_MAX_FILES = Object.freeze({
  vitest: 60,
  'scripts-vitest': 30,
});

/**
 * Whether the plan is small, so its gate can run in the small lane beside a
 * full gate (spec: docs/superpowers/specs/2026-12-23-gate-small-lane-design.md,
 * Design 1). It is when all of these hold:
 *
 * - it is not full;
 * - `stagesFor(plan)` holds only Vitest stages, the seal and the tooling
 *   plan's Prettier and syntax check: no tsc, ESLint, build, build-output
 *   check or coverage floor. A scripts or app plan gets Prettier too, but
 *   beside type-check, which keeps it out;
 * - `extraTests` names at most SMALL_MAX_TEST_FILES files;
 * - none of them is a spawn test (SPAWN_RULE_TESTS).
 *
 * The first is checked through the second: stagesFor gives a full plan every
 * stage, so no full plan gets past it.
 *
 * A plan with nothing to check is small as well (not full, only the seal, no
 * files). That is harmless: `run` seals such a plan before it asks (Design 7).
 *
 * @param {Plan} plan
 * @returns {boolean}
 */
export function isSmallPlan(plan) {
  const laneStages = stagesFor(plan).every(
    (id) =>
      id === 'seal' ||
      VITEST_STAGES.includes(id) ||
      TOOLING_STAGES.includes(id),
  );
  if (!laneStages) return false;
  if (plan.extraTests.length > SMALL_MAX_TEST_FILES) return false;
  return plan.extraTests.every((test) => !SPAWN_RULE_TESTS.includes(test));
}

/**
 * What the plan's gate is to the small lane (spec:
 * docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 1),
 * in this order:
 *
 * - a branch plan is `main`;
 * - a small plan (isSmallPlan) is `small`;
 * - a plan with `app` among its areas is `app` when it is not full, names no
 *   `scripts` path (those tests start processes), and names no spawn test
 *   (SPAWN_RULE_TESTS) but BUILD_FILE_SET_TEST, which most `app` plans name.
 *   How many tests it selects is not known here: gate-select.mjs counts them
 *   when the chain runs, and asks to leave past APP_LANE_MAX_FILES;
 * - any other is `main`.
 *
 * @param {Plan} plan
 * @returns {LaneKind}
 */
export function laneKind(plan) {
  if (plan.branch === true) return 'main';
  if (isSmallPlan(plan)) return 'small';
  const laneTakesApp =
    plan.areas.includes('app') &&
    !plan.full &&
    !plan.areas.includes('scripts') &&
    plan.extraTests.every(
      (test) =>
        test === BUILD_FILE_SET_TEST || !SPAWN_RULE_TESTS.includes(test),
    );
  return laneTakesApp ? 'app' : 'main';
}

/**
 * What an `app` gate does with each thing tryGateLock can tell it of the main
 * lock (mainHolderOf). The lane is for waiting out a long gate: a full or a
 * branch one, and one that does not say, which is treated as one.
 */
const APP_ROUTES = Object.freeze({
  free: 'hold',
  full: 'lane',
  branch: 'lane',
  'no-full-field': 'lane',
  unknown: 'lane',
  'not-full': 'queue',
  gone: 'queue',
  error: 'queue',
});

/**
 * What tryGateLock told of the main lock, in one word, for appRoute and the
 * gate-runs ledger: `free` (it is now the caller's), the holder's kind
 * (`full`, `branch`, `not-full`, `no-full-field` for a line that says neither,
 * `unknown` or `gone`), or `error` for a call that failed. A branch gate's line
 * says `full: false` too, so `branch` is read first.
 *
 * @param {Awaited<ReturnType<typeof import('./gate-lock.mjs').tryGateLock>>
 *   | { error: unknown }} result
 * @returns {keyof typeof APP_ROUTES}
 */
export function mainHolderOf(result) {
  if ('lock' in result) return 'free';
  if ('error' in result) return 'error';
  const { holder } = result;
  if (typeof holder === 'string') return holder;
  if (holder.branch === true) return 'branch';
  if (holder.full === undefined) return 'no-full-field';
  return holder.full ? 'full' : 'not-full';
}

/**
 * Where an `app` gate goes on what the main lock told it: `hold` it (the call
 * took it), run in the small `lane`, or `queue` in the main lock's line (spec:
 * the same, Design 2, and owner decisions 5 and 6).
 *
 * @param {Parameters<typeof mainHolderOf>[0]} result
 * @returns {'hold' | 'lane' | 'queue'}
 */
export function appRoute(result) {
  return APP_ROUTES[mainHolderOf(result)];
}

/**
 * The forms a pipe name takes (gate-lock.mjs, pipeNameFor): a Windows pipe
 * path, or a Linux abstract socket, which starts with NUL.
 */
const PIPE_FORMS = Object.freeze(['\\\\.\\pipe\\', '\0']);

/** A pipe name's id: the first 12 hex of a sha1 (gate-lock.mjs, pipeNameFor). */
const PIPE_ID = /^[0-9a-f]{12}$/;

/** Vitest's workers in the small lane (spec, "Thresholds and constants"). */
const LANE_VITEST_WORKERS = 1;

/**
 * Whether `name`, out of its platform form, is `prefix` and a pipe id.
 *
 * @param {string} name
 * @param {string} prefix
 * @returns {boolean}
 */
function isPipeOf(name, prefix) {
  return name.startsWith(prefix) && PIPE_ID.test(name.slice(prefix.length));
}

/**
 * What sets a small-lane gate of each kind apart: the hold cap its chain runs
 * under, what its lane line names it, and what a hold-cap line adds.
 */
const LANE_GATES = Object.freeze({
  small: Object.freeze({
    holdCapMs: SMALL_HOLD_CAP_MS,
    named: '',
    capHint:
      'A small-lane gate should take seconds: a test hung, or isSmallPlan ' +
      'let through a plan that is not small. Report to the owner.',
  }),
  app: Object.freeze({
    holdCapMs: APP_LANE_HOLD_CAP_MS,
    named: 'app gate, ',
    capHint:
      'An app gate in the small lane moves to the main lock when its kill ' +
      'is confirmed.',
  }),
});

/**
 * The lane of the pipe a gate holds, and what its chain runs under there:
 *
 * - the small lane (gate-lock.mjs lanePipeName): Vitest on one worker, through
 *   `VITEST_MAX_WORKERS` in the chain's environment (it reaches every Vitest
 *   project, `spawn` included), and the hold cap of `kind`, SMALL_HOLD_CAP_MS
 *   for `small` and APP_LANE_HOLD_CAP_MS for `app`;
 * - the main lock (gatePipeName): no worker cap and HOLD_CAP_MS, for any
 *   `kind`.
 *
 * It reads the lock held and the `kind` the caller passes, never a plan, and
 * on the main lock it ignores `kind`. So a gate that holds the main lock runs
 * as main whatever its plan is now, a plan that shrank to small while it
 * waited included: holding the main lock is always safe (spec,
 * docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 7). Any
 * other name throws, the worktree pipe's included, and so does a lane pipe
 * with a kind the lane does not take, so a chain never runs under a lane that
 * was guessed. Each call gives a new Lane.
 *
 * @param {string} pipeName A name gatePipeName or lanePipeName made, in
 *   either platform's form.
 * @param {LaneKind} kind What the gate is (laneKind). Only the small lane
 *   reads it.
 * @returns {Lane}
 */
export function laneOf(pipeName, kind) {
  const form = PIPE_FORMS.find((prefix) => pipeName.startsWith(prefix));
  const name = form === undefined ? '' : pipeName.slice(form.length);
  if (isPipeOf(name, LANE_PIPE_PREFIX)) {
    if (kind !== 'small' && kind !== 'app') {
      throw new Error(
        `gate-plan: the small lane takes a 'small' or an 'app' gate, not ${kind}`,
      );
    }
    const { holdCapMs, named, capHint } = LANE_GATES[kind];
    return {
      lane: kind,
      label: 'small lane',
      holdCapMs,
      env: { VITEST_MAX_WORKERS: String(LANE_VITEST_WORKERS) },
      capHint,
      line:
        `review-gate: running in the small lane: ${named}Vitest on ` +
        `${LANE_VITEST_WORKERS} worker, ${holdCapMs / 60_000} min hold cap`,
    };
  }
  if (isPipeOf(name, MAIN_PIPE_PREFIX)) {
    return {
      lane: 'main',
      label: '',
      holdCapMs: HOLD_CAP_MS,
      env: {},
      capHint: '',
      line: '',
    };
  }
  throw new Error(
    `gate-plan: ${pipeName.replaceAll('\0', '@')} is not the gate lock's ` +
      "pipe or the small lane's",
  );
}

/**
 * The dependency and config files the `.cache/` keys can miss. A branch plan
 * that holds one starts cold, as a full plan does.
 */
const CACHE_MISSED_PATTERNS = Object.freeze([
  'package.json',
  'package-lock.json',
  'eslint.config.ts',
  '.prettierrc*',
  '.prettierignore',
  'vite.config.ts',
  '**/tsconfig*.json',
]);

/**
 * Whether the run deletes `.cache/` before its chain. The cache keys miss
 * some inputs (a Tailwind bump for Prettier, an import resolved on disk for
 * ESLint), and dependency and config changes are `global`, so a full plan
 * that `--full`, CI, a git failure, or a `global` or `unknown` path caused
 * starts cold. Those are every cause of a full plan: an `app` path no longer
 * makes one, and an `app` plan keeps its caches. A branch plan starts cold
 * only for a changed file of CACHE_MISSED_PATTERNS.
 *
 * @param {Plan} plan
 * @returns {boolean}
 */
export function shouldClearCaches(plan) {
  if (plan.branch === true) {
    return plan.paths.some((filePath) =>
      CACHE_MISSED_PATTERNS.some((pattern) => matchesPath(filePath, pattern)),
    );
  }
  if (!plan.full) return false;
  return (
    plan.reason !== '' ||
    plan.areas.includes('global') ||
    plan.paths.some((filePath) => classifyPath(filePath) === 'unknown')
  );
}

const CLEAR_STEP = 'node scripts/review-gate.mjs clear';
const SEAL_STEP = 'node scripts/review-gate.mjs seal';
/**
 * The step that prints the line review-summary opens the scripts tests' zone
 * on. Built here, as `clear` and `seal` are, so a partial chain carries it
 * without reading it out of `review:steps`.
 */
const SCRIPTS_MARKER_STEP = 'node scripts/review-gate.mjs stage scripts-vitest';
/**
 * The type-check of all three projects, as `review:steps` starts its segment:
 * `type-check:scripts` is only one project, and `segmentFor` takes the segment
 * that is this or starts with it and a space, so it never takes that one.
 */
const TYPE_CHECK_TOOL = 'npm run type-check';
/**
 * The `review:steps` segments an `app` chain copies after Prettier. A plan with
 * `tooling` paths copies the first of them too.
 */
const TOOLING_SYNTAX_TOOL = 'node scripts/check-tooling-syntax.mjs';
const VITE_BUILD_TOOL = 'vite build';
const BUILD_OUTPUT_TOOL = 'node scripts/check-build-output.mjs';
/**
 * The selected-tests step of an `app` chain, which takes a Vitest stage id and
 * reads the plan's paths and rule tests from the plan record `run` writes.
 */
const GATE_SELECT_STEP = 'node scripts/gate-select.mjs';
/** What marks the scripts run among the Vitest segments of `review:steps`. */
const SCRIPTS_CONFIG_FLAG = '--config vitest.scripts.config.ts';
/** A bare `vitest run` would run every test file, so a stage needs its own. */
const EMPTY_VITEST = 'a vitest stage with no tests would run the whole suite';
/** The other way round: a test would be left out of a chain that is sealed. */
const STAGE_MISMATCH =
  'the plan lists Vitest stages that differ from the ones its tests need';

/**
 * The `review:steps` script, which a full plan runs as it stands and the
 * other plans copy segments from.
 *
 * @param {Record<string, string>} scripts package.json's `scripts`.
 * @returns {string}
 */
function reviewSteps(scripts) {
  const steps = scripts['review:steps'];
  if (typeof steps !== 'string' || steps === '') {
    throw new Error('review:steps is missing from the package.json scripts');
  }
  return steps;
}

/**
 * The segment of `review:steps` that runs `tool`, copied as it stands, cache
 * flags and all: the part that is `tool` or starts with it and a space.
 *
 * @param {string} steps The `review:steps` script.
 * @param {string} tool A command as `review:steps` starts a segment with it.
 * @returns {string}
 */
function segmentFor(steps, tool) {
  const segment = steps
    .split(' && ')
    .find((part) => part === tool || part.startsWith(`${tool} `));
  if (segment === undefined)
    throw new Error(`review:steps has no ${tool} step`);
  return segment;
}

/**
 * The Prettier step of the full chain on its own, which a full gate on GitHub
 * runs here before it sends anything: the workflow only checks.
 *
 * @param {Record<string, string>} scripts package.json's `scripts`.
 * @returns {string}
 */
export function formatStep(scripts) {
  return segmentFor(reviewSteps(scripts), 'prettier');
}

/**
 * The segment of `review:steps` that runs the scripts tests under their own
 * config, copied as it stands. It is the one Vitest segment with the scripts
 * config's flag: `vitest run --coverage`, the app run, is another.
 *
 * @param {string} steps The `review:steps` script.
 * @returns {string}
 */
function scriptsVitestSegment(steps) {
  const segment = steps
    .split(' && ')
    .find(
      (part) =>
        part.startsWith('vitest ') && part.includes(SCRIPTS_CONFIG_FLAG),
    );
  if (segment === undefined) {
    throw new Error('review:steps has no scripts Vitest segment');
  }
  return segment;
}

/**
 * The chain of an `app` plan (one that is not full), and of a branch plan:
 * `clear && npm run type-check && eslint && prettier && check-tooling-syntax &&
 * vite build && check-build-output && gate-select vitest && stage marker &&
 * gate-select scripts-vitest && seal`. Every step before `gate-select` is
 * copied from `review:steps`, except `clear`, which is a fixed one as the full
 * chain has it. `gate-select` takes the Vitest stage's own tests and the
 * changed paths from the plan record, so the plan's `extraTests` never reach
 * the command line. The chain is the same whether or not the plan has
 * `scripts` paths.
 *
 * The per-stage checks of the other chains (`EMPTY_VITEST` for a stage with no
 * tests, `STAGE_MISMATCH` for stages that differ from the plan's) don't apply
 * here: the `vitest` field of these plans is fixed, and `gate-select` may
 * have no rule tests for a stage.
 *
 * @param {Record<string, string>} scripts package.json's `scripts`.
 * @returns {string}
 */
function appChainFor(scripts) {
  const steps = reviewSteps(scripts);
  return [
    CLEAR_STEP,
    segmentFor(steps, TYPE_CHECK_TOOL),
    segmentFor(steps, 'eslint'),
    segmentFor(steps, 'prettier'),
    segmentFor(steps, TOOLING_SYNTAX_TOOL),
    segmentFor(steps, VITE_BUILD_TOOL),
    segmentFor(steps, BUILD_OUTPUT_TOOL),
    `${GATE_SELECT_STEP} vitest`,
    SCRIPTS_MARKER_STEP,
    `${GATE_SELECT_STEP} scripts-vitest`,
    SEAL_STEP,
  ].join(' && ');
}

/**
 * The shell command that runs the plan's stages. A full plan gets the
 * `review:steps` script as it stands, and a branch plan or a plan with an `app`
 * area gets the chain `appChainFor` builds. Any other plan gets
 * `clear && [type-check:scripts && eslint &&] [prettier &&] [syntax check &&]
 * [vitest run <app tests> &&] [stage marker && <scripts part> &&] seal`, with
 * the ESLint, Prettier and syntax-check segments copied from `review:steps` so
 * their flags stay in one place. The scripts part is `gate-select
 * scripts-vitest` for a plan with a `scripts` path, which finds the tests when
 * it runs. For any other plan it is the scripts segment of `review:steps` with
 * the rule tests. The marker step comes ahead of it, as it does in
 * `review:steps`: review-summary opens the scripts zone on it.
 *
 * It throws for a plan that has nothing to run, and for a `vitest run` with no
 * tests: a bare one would run every test file. A partial plan whose areas
 * include `scripts` or `guarded` always runs a Vitest stage, so one with an
 * empty `vitest` field is refused here, not sealed. It also throws when the
 * plan's `vitest` field differs from the stages `vitestStagesFor` gives, so no
 * stage is dropped from the chain. An `app` plan and a branch plan are exempt
 * from both: see `appChainFor`.
 *
 * @param {Plan} plan
 * @param {Record<string, string>} scripts package.json's `scripts`.
 * @returns {string}
 */
export function chainFor(plan, scripts) {
  if (runsEverything(plan)) return reviewSteps(scripts);
  if (isNothingToCheck(plan)) {
    throw new Error(
      'nothing to check for this plan: run never builds a chain for it',
    );
  }
  if (runsAppChain(plan)) return appChainFor(scripts);
  const stages = stagesFor(plan);
  const chain = [CLEAR_STEP];
  if (stages.includes('type-check')) {
    chain.push(
      'npm run type-check:scripts',
      segmentFor(reviewSteps(scripts), 'eslint'),
    );
  }
  if (stages.includes('prettier')) {
    chain.push(segmentFor(reviewSteps(scripts), 'prettier'));
  }
  if (stages.includes('tooling-syntax')) {
    chain.push(segmentFor(reviewSteps(scripts), TOOLING_SYNTAX_TOOL));
  }
  // A `scripts` or `guarded` area always runs a Vitest stage, so it is refused
  // when the plan lists none: its areas are sealed ones, so `isNothingToCheck`
  // let it through, and a chain with only the seal would seal a change nothing
  // checked.
  const hasTests = plan.areas.some((area) => TESTED_AREAS.includes(area));
  if (hasTests && plan.vitest.length === 0) throw new Error(EMPTY_VITEST);
  for (const id of VITEST_STAGES.filter((stage) => stages.includes(stage))) {
    // gate-select takes the paths and the rule tests from the plan record.
    if (id === 'scripts-vitest' && plan.areas.includes('scripts')) {
      chain.push(SCRIPTS_MARKER_STEP, `${GATE_SELECT_STEP} ${id}`);
      continue;
    }
    const tests = plan.extraTests.filter((test) => vitestStageOf(test) === id);
    if (tests.length === 0) throw new Error(EMPTY_VITEST);
    if (id === 'scripts-vitest') {
      const run = scriptsVitestSegment(reviewSteps(scripts));
      chain.push(SCRIPTS_MARKER_STEP, `${run} ${tests.join(' ')}`);
    } else {
      chain.push(`vitest run ${tests.join(' ')}`);
    }
  }
  // The loop above takes only the stages the plan lists, so a stage it leaves
  // out would be dropped and the plan sealed without its tests running. Every
  // `vitest run` the loop added has tests, so a difference here is a stage the
  // plan lacks.
  if (vitestStagesFor(plan).join() !== plan.vitest.join()) {
    throw new Error(STAGE_MISMATCH);
  }
  chain.push(SEAL_STEP);
  return chain.join(' && ');
}

const FULL_HINT = '--full runs everything';

/** What `npm run review` prints when the plan leaves only the seal to run. */
export const NOTHING_TO_CHECK = `review-gate: nothing to check for this plan; ${FULL_HINT}`;

/** What leads a branch plan's name in the plan line, ahead of its areas. */
const BRANCH_LABEL = 'branch';

/**
 * The plan's name in the plan line: `full`; `branch` and the areas joined by
 * `+`, or `branch` alone, for a branch plan; else the areas joined by `+`, or
 * `nothing` when no path changed.
 *
 * @param {Plan} plan
 * @returns {string}
 */
function labelOf(plan) {
  if (plan.full) return 'full';
  if (plan.branch === true) return [BRANCH_LABEL, ...plan.areas].join('+');
  return plan.areas.length > 0 ? plan.areas.join('+') : 'nothing';
}

/**
 * The plan's name and, for a plan that is not full and runs a Vitest stage, the
 * stages in brackets: `guarded+scripts [vitest+scripts-vitest]`. A full plan
 * runs every stage and `nothing` runs none, so neither has brackets.
 *
 * @param {Plan} plan
 * @returns {string}
 */
function headOf(plan) {
  const label = labelOf(plan);
  if (plan.full || plan.vitest.length === 0) return label;
  return `${label} [${plan.vitest.join('+')}]`;
}

/**
 * The line `npm run review` prints before it runs the plan, which
 * review-summary reads back (`parsePlanLine`) to learn which stages the plan
 * left out. A plan made full by `--full`, CI or a git failure names that
 * reason in place of the changed-file count.
 *
 * @param {Plan} plan
 * @param {{ mergeBase: string | null }} base The merge-base of HEAD with origin/main.
 * @returns {string}
 */
export function formatPlanLine(plan, { mergeBase }) {
  const count = `${plan.paths.length} changed files since origin/main`;
  let detail = count;
  if (plan.reason !== '') detail = plan.reason;
  else if (mergeBase) detail = `${count} (merge-base ${mergeBase.slice(0, 9)})`;
  return `review-gate: plan ${headOf(plan)}, ${detail}; ${FULL_HINT}`;
}

/**
 * What `npm run review` says before it queues for a branch plan, so that the
 * gate of a branch's last commit can be stopped for the full one. '' for any
 * other plan, and for a branch plan that a recorded full gate covers: there is
 * nothing to stop it for.
 *
 * @param {Plan} plan
 * @param {{ covered?: boolean }} [record] `covered` is whether one recorded
 *   full gate covers the paths that need one (fullGateCovers).
 * @returns {string}
 */
export function branchHint(plan, { covered = false } = {}) {
  if (plan.branch !== true || covered) return '';
  return (
    'review-gate: this is a branch gate, not the full one. If this is the ' +
    "branch's last commit, stop it and run `npm run review -- --full` instead."
  );
}

/**
 * What a branch gate says last: the changed paths that need a full gate before
 * the push, up to five by name, or, when a recorded full gate covers them
 * already, that the push needs no other. '' for any other plan.
 *
 * @param {Plan} plan
 * @param {{ covered?: boolean }} [record] As `branchHint` takes it.
 * @returns {string}
 */
export function branchReminder(plan, { covered = false } = {}) {
  if (plan.branch !== true) return '';
  if (covered) {
    return (
      "review-gate: a recorded full gate already covers this branch's gate " +
      'and config files as they are now, so the push needs no other unless ' +
      'one of them changes.'
    );
  }
  const needing = plan.paths.filter(needsFullGate);
  const shown = 5;
  const named = needing.slice(0, shown).join(', ');
  const rest = needing.length - shown;
  const list = rest > 0 ? `${named} and ${rest} more` : named;
  return (
    'review-gate: before the push, run `npm run review -- --full`, which ' +
    `${list} ${needing.length === 1 ? 'needs' : 'need'}. After a dependency ` +
    'or config change, run it now: this gate runs few of the tests such a ' +
    'change can break.'
  );
}

/**
 * The start of a plan line, which PowerShell may prefix with `npm : `: the
 * label, then optionally the Vitest stages in brackets (`+`-joined ids).
 */
const PLAN_LINE =
  /^(?:\S+ : )?review-gate: plan ([a-z+]+)(?: \[([a-z-]+(?:\+[a-z-]+)*)\])?, /;

/**
 * What a plan line says: whether the plan was full, whether it was a branch
 * plan (`branch: true`, else no such key), its areas and its Vitest stages in
 * STAGES order. A full plan's line names no areas and no stages, so both come
 * back empty, as for `nothing`, and brackets after either make the line null.
 * So do brackets that name anything but a Vitest stage, and brackets on a
 * label with neither `branch` nor a `scripts`, `guarded` or `app` area (a plan
 * runs a Vitest stage only for those). A `branch` label without brackets that
 * name both Vitest stages is null: a branch plan runs the `app` chain. Any
 * other line is null.
 *
 * An `app` label with no brackets is null too, not the old-log form below: no
 * gate ever printed one, since an `app` path made the plan full until now.
 *
 * A `scripts` or `guarded` label with no brackets reads as the plan of a gate
 * from before the scripts tests had their own run: one app Vitest run, which
 * included them (`vitest: ['vitest']`). This gate's plan always has tests for
 * those areas, so its line always has brackets, and only an old log has one
 * without. Reading it as a plan with no Vitest stage would pass a failing
 * scripts test in the log as skipped, since a failure in the app run's zone
 * would have no stage to fail. Reading it as null would make the summary fall
 * back to a full plan, which shows stages that gate never ran (vite build, the
 * build-output check, the coverage floor, the scripts tests) as passed. This
 * way a failing test still fails the app run, and those stages read as
 * skipped, as they did before the split.
 *
 * @param {string} line
 * @returns {{
 *   full: boolean,
 *   branch?: true,
 *   areas: string[],
 *   vitest: string[],
 * } | null}
 */
export function parsePlanLine(line) {
  const match = PLAN_LINE.exec(line);
  if (match === null) return null;
  const [, label = '', brackets] = match;
  if (label === 'full' || label === 'nothing') {
    if (brackets !== undefined) return null;
    return { full: label === 'full', areas: [], vitest: [] };
  }
  const areas = label.split('+');
  const branch = areas[0] === BRANCH_LABEL;
  if (branch) areas.shift();
  if (!areas.every((area) => AREAS.includes(area))) return null;
  const hasTests = branch || areas.some((area) => TESTED_AREAS.includes(area));
  if (brackets === undefined) {
    // No gate printed an `app` or `branch` label without brackets: an `app`
    // path made the plan full until the gate that gave it a plan of its own,
    // and both plans always have them. So neither is the pre-split form, which
    // only `scripts` and `guarded` have.
    if (branch || areas.includes('app')) return null;
    return { full: false, areas, vitest: hasTests ? ['vitest'] : [] };
  }
  if (!hasTests) return null;
  const named = brackets.split('+');
  if (!named.every((id) => VITEST_STAGES.includes(id))) return null;
  const vitest = VITEST_STAGES.filter((id) => named.includes(id));
  if (branch && vitest.length < VITEST_STAGES.length) return null;
  return { full: false, ...(branch ? { branch: true } : {}), areas, vitest };
}
