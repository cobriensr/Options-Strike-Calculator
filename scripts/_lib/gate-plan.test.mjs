// @vitest-environment node

/**
 * Tests for scripts/_lib/gate-plan.mjs, the pure core of the tiered gate: it
 * sorts changed paths into areas, builds a plan, picks the stages and builds
 * the command chain. No git and no processes here (the changed-path lists
 * come from gate-changes.mjs, a later task), so every case is a table of
 * paths in and a plan, stage list or string out. The real package.json feeds
 * the chain tests, so a change to `review:steps` that the chain builder
 * can't follow fails here, not in the next gate. Spec:
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md, Design 1 and 2.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import config, { SPAWN_TEST_FILES, TEST_INCLUDE } from '../../vite.config.ts';
import scriptsConfig, {
  SCRIPTS_SPAWN_TEST_FILES,
  SCRIPTS_TEST_INCLUDE,
} from '../../vitest.scripts.config.ts';
import {
  AREAS,
  AREA_PATTERNS,
  FULL_ONLY_AREAS,
  NOTHING_TO_CHECK,
  READS_ONLY_SPAWNED,
  READS_ONLY_TEMP,
  RULES,
  SEALED_AREAS,
  SMALL_MAX_TEST_FILES,
  SPAWN_RULE_TESTS,
  appRoute,
  branchHint,
  branchReminder,
  buildPlan,
  chainFor,
  classifyPath,
  formatPlanLine,
  formatStep,
  isNothingToCheck,
  isSmallPlan,
  laneKind,
  laneOf,
  mainHolderOf,
  matchesPath,
  needsFullGate,
  normalizePath,
  parsePlanLine,
  rulesFor,
  shouldClearCaches,
  stagesFor,
  vitestStageOf,
  vitestStagesOf,
} from './gate-plan.mjs';
import { STAGES } from './gate-stages.mjs';
import { walkImports } from './import-closure.mjs';
import { localImportClosure } from './local-imports.fixtures.mjs';

const PACKAGE_JSON = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);
const REVIEW_STEPS = PACKAGE_JSON.scripts['review:steps'];

const ALL_STAGES = STAGES.map(({ id }) => id);

const NIGHTLY_TEST = 'scripts/_lib/nightly-push-window.test.mjs';
const PRE_PUSH_TEST = 'scripts/_lib/pre-push.test.mjs';
const DEPLOY_GATE_TEST = 'scripts/_lib/deploy-gate.test.mjs';
const CI_SPLIT_TEST = 'scripts/_lib/ci-split.test.mjs';
const FOMC_TEST = 'api/__tests__/fomc-schedule.test.ts';
const CALENDAR_PY = 'ml/src/options_features/calendar.py';
const TAKEIT_SYNC_TEST = 'api/__tests__/takeit-model-sync.test.ts';
const TAKEIT_PARITY_TEST = 'api/__tests__/takeit-score.parity.test.ts';
const PLOT_PROMPTS_TEST = 'api/__tests__/plot-analysis-prompts.test.ts';
const PIN_ANALYSIS_PY = 'ml/src/pin_analysis.py';
const STORED_VALUES_TEST = 'api/__tests__/stored-values-tables.test.ts';
const STORED_VALUES_PY = 'nightly/src/stored_values_tables.py';
const STORED_VALUES_SQL_TEST = 'api/__tests__/stored-values-sql-pglite.test.ts';
const STORED_VALUES_SQL = 'nightly/tests/fixtures/stored_values_sql.json';
const TAKEIT_FIXTURES = 'sidecar/tests/fixtures/takeit';
const XGB_CLASSIFIER = `${TAKEIT_FIXTURES}/xgb-*_classifier.json`;

// The tests the `app` rules name, and the `guarded` one for scripts/README.md.
const NO_SESSION_SET_TEST = 'api/__tests__/no-session-set.test.ts';
const BOTID_SYNC_TEST = 'api/__tests__/botid-protect-sync.test.ts';
const CRON_SCHEDULES_TEST = 'api/__tests__/cron-schedules.test.ts';
const API_SRC_SCOPE_TEST = 'scripts/_lib/eslint-api-src-scope.test.mjs';
const API_GUARD_TEST = 'scripts/_lib/eslint-api-guard.test.mjs';
const BUILD_FILE_SET_TEST = 'scripts/_lib/vercel-build-file-set.test.mjs';
const SPAWN_GROUP_TEST = 'scripts/_lib/spawn-test-group.test.mjs';
const COVERAGE_THRESHOLDS_TEST = 'scripts/_lib/coverage-thresholds.test.mjs';
const IMPORT_CYCLES_TEST = 'scripts/_lib/import-cycles.test.mjs';
const ENVIRONMENT_LINES_TEST = 'scripts/_lib/test-environment-lines.test.mjs';
const FLOW_BACKFILL_TEST = 'scripts/_lib/flow-data-backfill.test.mjs';
const GREEK_NOPE_TEST = 'scripts/_lib/greek-nope-backfill.cli.test.mjs';
const SPAWN_CLOSURE_TEST = 'scripts/_lib/spawn-closure-guard.test.mjs';
const XLSX_GUARD_TEST = 'scripts/_lib/eslint-xlsx-guard.test.mjs';
const SONAR_CONFIG_TEST = 'scripts/_lib/eslint-sonar-config.test.mjs';
const PRIVATE_HOOK_TEST = 'scripts/_lib/private-content.hook.test.mjs';
const FULL_GATE_LIST_TEST = 'scripts/_lib/full-gate-paths.repo.test.mjs';
// The tests the `global` rows name, beside the ones above.
const DEPS_SYNC_ENTRY_TEST = 'scripts/_lib/deps-sync-entry.test.mjs';
const FORMAT_STAGED_TEST = 'scripts/_lib/format-staged.test.mjs';
const REVIEW_GATE_TEST = 'scripts/_lib/review-gate.test.mjs';
const REVIEW_SUMMARY_TEST = 'scripts/_lib/review-summary.test.mjs';
const GATE_SELECT_CLI_TEST = 'scripts/_lib/gate-select.cli.test.mjs';
const GEXBOT_DEPS_TEST = 'api/__tests__/gexbot-parquet-deps.test.ts';
const WASM_GC_TEST = 'api/__tests__/vitest-wasm-code-gc.test.ts';
const NO_DB_GUARD_TEST = 'api/__tests__/no-database-guard.test.ts';
const NET_GUARD_JSDOM_TEST = 'src/__tests__/no-network-guard.jsdom.test.ts';
/** The guard: the describe block at the end of this file. */
const GUARD_TEST = 'scripts/_lib/gate-plan.test.mjs';
const TREE_KILL_TEST = 'scripts/_lib/tree-kill-name.test.mjs';
const UNCHECKED_WRITERS_TEST = 'scripts/_lib/unchecked-writers.test.mjs';
const SIDECAR_HEADERS_TEST = 'scripts/_lib/sidecar-headers-wiring.test.mjs';
const SESSION_STATUS_TEST = 'scripts/_lib/session-status.test.mjs';
const WATCH_DEPLOY_TEST = 'scripts/_lib/watch-deploy.test.mjs';
const TIME_LIMITS_TEST = 'scripts/_lib/gate-time-limits-reporter.test.mjs';
const MAIN_TSX_TESTS = [
  'src/__tests__/live-session-signal.test.ts',
  'src/__tests__/owner-session-renewal.test.ts',
  BOTID_SYNC_TEST,
];
const APP_TSX_TESTS = [
  'src/__tests__/App.cluster-mult-wiring.test.ts',
  'src/__tests__/App.date-clock-wiring.test.ts',
  'src/__tests__/App.gexbot-ladder-wiring.test.ts',
  'src/__tests__/App.iv-mode-wiring.test.ts',
  'src/__tests__/App.live-spx-wiring.test.ts',
  'src/__tests__/App.nav-anchors.test.ts',
];
// The 8 the spec names, and the two the guard found that it doesn't.
const VERCEL_JSON_SPEC_TESTS = [
  'api/__tests__/archive-gexbot.test.ts',
  'api/__tests__/cron-check-live-snapshots.test.ts',
  CRON_SCHEDULES_TEST,
  'api/__tests__/fetch-gexbot-fast.test.ts',
  'api/__tests__/fire-flow-repair.test.ts',
  'api/__tests__/rollup-ws-gex-strike-expiry.test.ts',
  'api/__tests__/vercel-ignore-command.test.ts',
  'api/__tests__/vercel-security-headers.test.ts',
];
const VERCEL_JSON_FOUND_TESTS = [
  'api/__tests__/cron-jobs.test.ts',
  'api/__tests__/crontab.test.ts',
];
const VERCEL_JSON_TESTS = [
  ...VERCEL_JSON_SPEC_TESTS,
  ...VERCEL_JSON_FOUND_TESTS,
];
// The four the spec names, and the one the guard found that it doesn't.
const FIXTURE_SPEC_TESTS = [
  'api/__tests__/day-analog-builder.test.ts',
  'api/__tests__/futures-contracts.test.ts',
  'api/__tests__/lottery-score-weights-v2.test.ts',
  'api/__tests__/takeit-backfill-mapper.test.ts',
];
const FIXTURE_TESTS = [
  ...FIXTURE_SPEC_TESTS,
  'api/__tests__/net-flow-labels.test.ts',
];
const ARIA_TESTS = [
  'src/__tests__/no-generic-aria-name.test.ts',
  'src/__tests__/no-title-only-generic.test.ts',
];
/** A copy of a list, in the code-unit order `rulesFor` sorts by. */
const sorted = (list) => [...list].sort();

/** The tests that read every script file under scripts/. */
const EVERY_SCRIPT = sorted([
  SPAWN_CLOSURE_TEST,
  SPAWN_GROUP_TEST,
  TREE_KILL_TEST,
  UNCHECKED_WRITERS_TEST,
]);
/** What RULES names for a script directly in scripts/, such as scripts/a.mjs. */
const TOP_SCRIPT_TESTS = sorted([...EVERY_SCRIPT, SIDECAR_HEADERS_TEST]);

// The chain's two scripts-run segments: the marker that opens the scripts
// tests' zone in the summary, and the scripts Vitest run itself (the app
// run's `vitest run --coverage` has no `--config`).
const MARKER_STEP = 'node scripts/review-gate.mjs stage scripts-vitest';
const SCRIPTS_RUN = 'vitest run --config vitest.scripts.config.ts';
// What a plan with a `scripts` path runs in the scripts zone instead: the tests
// the change reaches, which gate-select finds when the chain runs.
const SCRIPTS_SELECT = 'node scripts/gate-select.mjs scripts-vitest';

/** A plan from changed paths, as `npm run review` would build it. */
function planFor(paths, { full = false, ci = false, onBranch } = {}) {
  return buildPlan({ paths, full, ci, onBranch });
}

describe('AREAS and SEALED_AREAS', () => {
  it('lists the areas in match order, frozen', () => {
    expect(AREAS).toEqual([
      'global',
      'guarded',
      'app',
      'scripts',
      'docs',
      'tooling',
      'python',
      'none',
    ]);
    expect(Object.isFrozen(AREAS)).toBe(true);
  });

  it('seals only the areas that run checks, frozen', () => {
    expect(SEALED_AREAS).toEqual([
      'global',
      'guarded',
      'app',
      'scripts',
      'tooling',
    ]);
    expect(Object.isFrozen(SEALED_AREAS)).toBe(true);
  });

  it('keeps a pattern list for every area and no other', () => {
    expect(Object.keys(AREA_PATTERNS)).toEqual([...AREAS]);
  });
});

describe('needsFullGate', () => {
  it('covers the areas only a full review checks, frozen', () => {
    expect(FULL_ONLY_AREAS).toEqual(['global', 'unknown']);
    expect(Object.isFrozen(FULL_ONLY_AREAS)).toBe(true);
  });

  it.each([
    ['package.json', true],
    ['scripts\\review-gate.mjs', true],
    ['scripts/_lib/full-gate-record.mjs', true],
    ['notes.txt', true],
    ['.claude/launch.json', true],
    ['src/utils/x.ts', false],
    ['scripts/x.mjs', false],
    ['docs/a.md', false],
    ['.claude/hooks/x.sh', false],
    ['ml/src/x.py', false],
    ['.github/workflows/ci.yml', false],
    ['audit-ci.jsonc', false],
  ])('%s: %s', (filePath, needs) => {
    expect(needsFullGate(filePath)).toBe(needs);
  });
});

describe('matchesPath', () => {
  it.each([
    // dir/** is a prefix test, so a dot segment can't stop it
    ['uw-stream/.gitignore', 'uw-stream/**', true],
    ['sidecar/.env.example', 'sidecar/**', true],
    ['uw-stream/src/a.py', 'uw-stream/**', true],
    ['uw-streams/a.py', 'uw-stream/**', false],
    ['uw-stream', 'uw-stream/**', false],
    // *.ext matches anywhere, dot directories included
    ['.claude/skills/x/SKILL.md', '*.md', true],
    ['README.md', '*.md', true],
    ['a/b/c.py', '*.py', true],
    ['a/b.mdx', '*.md', false],
    ['a/md', '*.md', false],
    // **/<glob> tests the last segment only
    ['tsconfig.json', '**/tsconfig*.json', true],
    ['e2e/tsconfig.json', '**/tsconfig*.json', true],
    ['a/b/tsconfig.app.json', '**/tsconfig*.json', true],
    ['a/tsconfig.json.bak', '**/tsconfig*.json', false],
    ['tsconfig/foo.json', '**/tsconfig*.json', false],
    // a gate-tooling _lib prefix tests the first segment under scripts/_lib/
    ['scripts/_lib/review-gate.test.mjs', 'scripts/_lib/review-gate*', true],
    [
      'scripts/_lib/review-gate-fixtures/a/b.txt',
      'scripts/_lib/review-gate*',
      true,
    ],
    ['scripts/_lib/x/review-gate.txt', 'scripts/_lib/review-gate*', false],
    ['scripts/other/review-gate.mjs', 'scripts/_lib/review-gate*', false],
    ['scripts/_lib/review-summary.mjs', 'scripts/_lib/review-gate*', false],
    // dir/**/*.{a,b} is a prefix plus an extension set, dot segments allowed
    ['scripts/a.mjs', 'scripts/**/*.{ts,mts,mjs,js,cjs}', true],
    ['scripts/sub/dir/a.cjs', 'scripts/**/*.{ts,mts,mjs,js,cjs}', true],
    ['scripts/.tmp/a.mjs', 'scripts/**/*.{ts,mts,mjs,js,cjs}', true],
    ['scripts/a.py', 'scripts/**/*.{ts,mts,mjs,js,cjs}', false],
    ['scripts/a.mjs.bak', 'scripts/**/*.{ts,mts,mjs,js,cjs}', false],
    ['other/a.mjs', 'scripts/**/*.{ts,mts,mjs,js,cjs}', false],
    // anything else is matchesGlob on the whole path: literals and one-level *
    ['package.json', 'package.json', true],
    ['docs/package.json', 'package.json', false],
    ['.prettierrc.json', '.prettierrc*', true],
    ['sub/.prettierrc', '.prettierrc*', false],
    ['.githooks/pre-commit', '.githooks/pre-commit', true],
    ['ml/data/takeit/a.json', 'ml/data/takeit/*', true],
    ['ml/data/takeit/sub/a.json', 'ml/data/takeit/*', false],
    // a * inside a file name stays within that name
    [`${TAKEIT_FIXTURES}/xgb-3.4.1_classifier.json`, XGB_CLASSIFIER, true],
    [`${TAKEIT_FIXTURES}/xgb-3.4_classifier.json`, XGB_CLASSIFIER, true],
    [`${TAKEIT_FIXTURES}/xgb-3.4.1_golden.json`, XGB_CLASSIFIER, false],
    [`${TAKEIT_FIXTURES}/generate_fixture.py`, XGB_CLASSIFIER, false],
    [`${TAKEIT_FIXTURES}/sub/xgb-3.4.1_classifier.json`, XGB_CLASSIFIER, false],
  ])('%s against %s is %s', (filePath, pattern, expected) => {
    expect(matchesPath(filePath, pattern)).toBe(expected);
  });
});

describe('classifyPath', () => {
  it.each([
    // global: package and config files, test setup, the gate's own tooling
    ['package.json', 'global'],
    ['package-lock.json', 'global'],
    ['vite.config.ts', 'global'],
    ['vitest.shard.config.ts', 'global'],
    ['eslint.config.ts', 'global'],
    ['tsconfig.api.json', 'global'],
    ['e2e/tsconfig.json', 'global'],
    ['a/b/tsconfig.app.json', 'global'],
    ['.prettierrc.json', 'global'],
    ['.prettierignore', 'global'],
    ['.gitignore', 'global'],
    ['.gitattributes', 'global'],
    ['src/__tests__/setup.ts', 'global'],
    ['src/__tests__/db-guard.ts', 'global'],
    ['src/__tests__/net-guard.ts', 'global'],
    ['scripts/review-gate.mjs', 'global'],
    ['scripts/review-summary.mjs', 'global'],
    ['scripts/check-coverage-floor.mjs', 'global'],
    ['scripts/check-build-output.mjs', 'global'],
    ['scripts/check-tooling-syntax.mjs', 'global'],
    ['scripts/check-deps-sync.mjs', 'global'],
    ['scripts/sync-deps.mjs', 'global'],
    ['scripts/gate-select.mjs', 'global'],
    ['.githooks/pre-commit', 'global'],
    ['scripts/_lib/gate-runner.mjs', 'global'],
    ['scripts/_lib/gate-time-limits-reporter.mjs', 'global'],
    ['scripts/_lib/review-gate.test.mjs', 'global'],
    ['scripts/_lib/review-summary.mjs', 'global'],
    ['scripts/_lib/gate-plan.mjs', 'global'],
    ['scripts/_lib/gate-select.mjs', 'global'],
    ['scripts/_lib/spawn-reach.mjs', 'global'],
    ['scripts/_lib/import-closure.mjs', 'global'],
    ['scripts/_lib/coverage-floor.test.mjs', 'global'],
    ['scripts/_lib/build-output.mjs', 'global'],
    ['scripts/_lib/tooling-syntax.mjs', 'global'],
    ['scripts/_lib/chain-shell.mjs', 'global'],
    ['scripts/_lib/deps-sync-global-setup.mjs', 'global'],
    ['scripts/_lib/review-summary-fixtures/pass.txt', 'global'],
    ['scripts/_lib/gate-changes.git.test.mjs', 'global'],
    // the _lib modules the global gate scripts import
    ['scripts/_lib/gate-lock.mjs', 'global'],
    ['scripts/_lib/gate-lock.test.mjs', 'global'],
    ['scripts/_lib/gate-lock.fixtures.mjs', 'global'],
    ['scripts/_lib/git-run.mjs', 'global'],
    ['scripts/_lib/git-run.test.mjs', 'global'],
    ['scripts/_lib/npm-sweep.mjs', 'global'],
    ['scripts/_lib/npm-sweep.test.mjs', 'global'],
    ['scripts/_lib/sync-spawn.mjs', 'global'],
    ['scripts/_lib/sync-deps.test.mjs', 'global'],
    ['scripts/_lib/full-gate-record.mjs', 'global'],
    ['scripts/_lib/full-gate-record.test.mjs', 'global'],
    ['scripts/_lib/prettier-text.mjs', 'global'],
    ['scripts/_lib/full-gate-push.mjs', 'global'],
    ['scripts/_lib/pushed-paths.mjs', 'global'],
    // guarded: files outside the JS tree that a JS test reads
    ['nightly/src/constants.py', 'guarded'],
    ['nightly/src/main.py', 'guarded'],
    ['nightly/Dockerfile', 'guarded'],
    [STORED_VALUES_PY, 'guarded'],
    [STORED_VALUES_SQL, 'guarded'],
    ['ml/src/options_features/calendar.py', 'guarded'],
    ['ml/src/setups_backtest/econ_calendar.csv', 'guarded'],
    ['ml/src/utils/__init__.py', 'guarded'],
    [PIN_ANALYSIS_PY, 'guarded'],
    ['uw-stream/src/futures_front_month.py', 'guarded'],
    ['uw-stream/src/db.py', 'guarded'],
    ['ml/tests/fixtures/takeit_parity_fixture.json', 'guarded'],
    ['ml/tests/fixtures/takeit_ci_parity_fixture.json', 'guarded'],
    ['ml/tests/fixtures/takeit_ci_model.json', 'guarded'],
    ['ml/data/takeit/model.json', 'guarded'],
    ['ml/src/takeit/export_model.py', 'guarded'],
    ['ml/requirements.txt', 'guarded'],
    ['sidecar/src/takeit_bundles.py', 'guarded'],
    ['sidecar/requirements.txt', 'guarded'],
    [`${TAKEIT_FIXTURES}/xgb-3.4.1_classifier.json`, 'guarded'],
    ['docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md', 'guarded'],
    ['.github/workflows/ci.yml', 'guarded'],
    ['.github/workflows/full-gate.yml', 'guarded'],
    // private-content.hook.test.mjs reads its "Push scan setup" lines, so an
    // edit to the README needs a seal and that test
    ['scripts/README.md', 'guarded'],
    // app: what the browser, Vercel and the app suite load
    ['src/utils/x.ts', 'app'],
    ['src/x.md', 'app'],
    ['src/__tests__/other.test.ts', 'app'],
    ['api/x.ts', 'app'],
    ['api/_lib/db.ts', 'app'],
    ['e2e/a.spec.ts', 'app'],
    ['index.html', 'app'],
    ['public/vix-data.json', 'app'],
    ['vercel.json', 'app'],
    ['.vercelignore', 'app'],
    // scripts: JS under scripts/, everything under scripts/_lib/, git hooks,
    // and the config the scripts tests run under (it stands alone, with no
    // app plugins or `define`)
    ['vitest.scripts.config.ts', 'scripts'],
    ['scripts/a.mjs', 'scripts'],
    ['scripts/migrate-db.ts', 'scripts'],
    ['scripts/tag-periscope-source.mts', 'scripts'],
    ['scripts/probe.tsx', 'scripts'],
    ['scripts/probe.jsx', 'scripts'],
    ['scripts/sub/b.cjs', 'scripts'],
    ['scripts/.tmp/c.mjs', 'scripts'],
    ['scripts/_lib/fixture.json', 'scripts'],
    ['scripts/_lib/watch-deploy.mjs', 'scripts'],
    ['scripts/_lib/vitest-shard-coverage.mjs', 'scripts'],
    ['.githooks/pre-push', 'scripts'],
    // docs
    ['docs/superpowers/specs/other-spec.md', 'docs'],
    ['docs/tmp/report.csv', 'docs'],
    ['README.md', 'docs'],
    ['CLAUDE.md', 'docs'],
    ['scripts/NOTES.md', 'docs'],
    ['pine/x.pine', 'docs'],
    ['.claude/skills/periscope/SKILL.md', 'docs'],
    // tooling: the hooks, the scripts beside them and the settings file, their
    // tests and fixtures included, and the Python hook ahead of `python`.
    // Markdown there is still docs, which is matched first.
    ['.claude/settings.json', 'tooling'],
    ['.claude/hooks/no-verify-guard.sh', 'tooling'],
    ['.claude/hooks/env-shell-guard.py', 'tooling'],
    ['.claude/hooks/tests/no-verify-guard.test.mjs', 'tooling'],
    ['.claude/hooks/tests/fixtures/x.json', 'tooling'],
    ['.claude/scripts/watch-agent.mjs', 'tooling'],
    ['.claude/scripts/weekly-review/lib/x.mjs', 'tooling'],
    ['.claude\\hooks\\no-verify-guard.sh', 'tooling'],
    ['.claude/hooks/README.md', 'docs'],
    ['.claude/agents/implementer.md', 'docs'],
    // python: ml/, the Railway services, .py anywhere, non-JS under scripts/
    ['ml/src/x.py', 'python'],
    ['ml/plots/periscope-eda/.gitkeep', 'python'],
    ['ml/src/takeit/train.py', 'python'],
    ['sidecar/requirements.in', 'python'],
    ['sidecar/src/takeit_server.py', 'python'],
    [`${TAKEIT_FIXTURES}/xgb-3.4.1_golden.json`, 'python'],
    [`${TAKEIT_FIXTURES}/generate_fixture.py`, 'python'],
    ['sidecar/.env.example', 'python'],
    ['uw-stream/.gitignore', 'python'],
    ['nightly/src/other.py', 'python'],
    ['tools/helper.py', 'python'],
    ['.dockerignore', 'python'],
    ['scripts/feature_audit.py', 'python'],
    ['scripts/data/foo.json', 'python'],
    ['scripts/run-nightly.sh', 'python'],
    // none: the rest of .github/ (CI checks itself), and the audit allowlist
    ['audit-ci.jsonc', 'none'],
    ['.github/dependabot.yml', 'none'],
    ['.github/workflows/ml-pipeline.yml', 'none'],
    ['.github/CODEOWNERS', 'none'],
    // unknown: matches no area, so it needs a full gate
    ['LICENSE', 'unknown'],
    ['.vscode/mcp.json', 'unknown'],
    // Only the three tooling patterns: any other path under .claude/ stays
    // unknown, so a new folder there needs a full gate until it has an area.
    ['.claude/launch.json', 'unknown'],
    ['.claude/settings.local.json', 'unknown'],
    ['.claude/hooks', 'unknown'],
    ['.claude/new-folder/x.mjs', 'unknown'],
    ['Makefile', 'unknown'],
    // separators and a leading ./ are normalized
    ['src\\utils\\x.ts', 'app'],
    ['./api/x.ts', 'app'],
    ['.\\scripts\\_lib\\gate-plan.mjs', 'global'],
    ['scripts\\_lib\\fixture.json', 'scripts'],
  ])('%s is %s', (filePath, area) => {
    expect(classifyPath(filePath)).toBe(area);
  });

  it('keeps one top-level global file from catching a nested namesake', () => {
    expect(classifyPath('docs/package.json')).toBe('docs');
    expect(classifyPath('sidecar/vite.config.ts')).toBe('python');
    expect(classifyPath('ml/.gitignore')).toBe('python');
  });
});

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

describe('the _lib modules the global gate scripts import', () => {
  it('are all global, so a change to one runs the full gate', () => {
    const gateScripts = AREA_PATTERNS.global.filter(
      (pattern) =>
        /^scripts\/[^*/]+\.mjs$/.test(pattern) &&
        existsSync(path.join(REPO_ROOT, pattern)),
    );
    const { reached, edges, missing } = walkImports(REPO_ROOT, gateScripts);
    // the walk found the gate: a regex that read no imports would pass below
    expect(gateScripts).toEqual(
      expect.arrayContaining([
        'scripts/review-gate.mjs',
        'scripts/sync-deps.mjs',
        'scripts/check-deps-sync.mjs',
      ]),
    );
    expect(reached).toEqual(
      expect.arrayContaining([
        'scripts/_lib/build-output.mjs',
        'scripts/_lib/chain-shell.mjs',
        'scripts/_lib/coverage-floor.mjs',
        'scripts/_lib/deps-sync.mjs',
        'scripts/_lib/full-gate-push.mjs',
        'scripts/_lib/full-gate-record.mjs',
        'scripts/_lib/prettier-text.mjs',
        'scripts/_lib/pushed-paths.mjs',
        'scripts/_lib/gate-lock.mjs',
        'scripts/_lib/gate-runner.mjs',
        'scripts/_lib/git-run.mjs',
        'scripts/_lib/npm-sweep.mjs',
        'scripts/_lib/review-gate.mjs',
        'scripts/_lib/review-summary.mjs',
        'scripts/_lib/sync-spawn.mjs',
        'scripts/_lib/tooling-syntax.mjs',
      ]),
    );
    expect(missing).toEqual([]);
    const offenders = edges
      .filter(({ target }) => classifyPath(target) !== 'global')
      .map(
        ({ importer, target }) =>
          `${importer} imports ${target}, which is ${classifyPath(target)}`,
      );
    expect(offenders).toEqual([]);
  });

  // .githooks/pre-commit runs the CLI in worktrees with no node_modules.
  it("need no package for the gate's CLI to load", () => {
    const { files, packages } = localImportClosure(
      REPO_ROOT,
      'scripts/review-gate.mjs',
    );
    expect(files).toContain('scripts/_lib/full-gate-gh.mjs');
    // Loaded with import() inside a gate, never as the CLI loads:
    // full-gate-record.test.mjs runs it with no node_modules.
    expect(packages).toEqual([
      'scripts/_lib/full-gate-record.mjs imports prettier',
    ]);
  });
});

/**
 * A concrete path that a rule pattern matches: the first of each `{a,b}`
 * choice, a file in a subfolder for `**\/*`, and a name for any other `*`.
 *
 * @param {string} pattern
 * @returns {string}
 */
function sampleOf(pattern) {
  return pattern
    .replace(/\{(\w+)(?:,\w+)*\}/g, '$1')
    .replace('**/*', 'sub/sample')
    .replace('*', 'sample.json');
}

describe('sampleOf', () => {
  it.each([
    ['vercel.json', 'vercel.json'],
    ['api/**', 'api/sample.json*'],
    ['ml/data/takeit/*', 'ml/data/takeit/sample.json'],
    ['api/**/*.ts', 'api/sub/sample.ts'],
    ['src/**/*.{ts,tsx,mjs}', 'src/sub/sample.ts'],
    ['src/**/*.{test,spec}.{ts,tsx}', 'src/sub/sample.test.ts'],
    ['api/cron/*.ts', 'api/cron/sample.json.ts'],
  ])('%s becomes %s', (pattern, sample) => {
    expect(sampleOf(pattern)).toBe(sample);
  });
});

describe('the guarded area and RULES', () => {
  it('gives every guarded pattern a RULES row, so no guarded file runs no test', () => {
    const rulePatterns = new Set(RULES.map(({ pattern }) => pattern));
    for (const pattern of AREA_PATTERNS.guarded) {
      expect(rulePatterns.has(pattern), pattern).toBe(true);
    }
  });

  it('gives every RULES row a pattern, test files and a reason', () => {
    for (const { pattern, tests, why } of RULES) {
      expect(pattern).not.toBe('');
      expect(tests.length, pattern).toBeGreaterThan(0);
      for (const test of tests)
        expect(test, pattern).toMatch(/\.test\.(?:ts|mjs)$/);
      expect(why, pattern).not.toBe('');
    }
  });

  it('names test files that exist', () => {
    const missing = RULES.flatMap(({ tests }) => tests).filter(
      (test) => !existsSync(new URL(`../../${test}`, import.meta.url)),
    );
    expect(missing).toEqual([]);
  });

  it.each(RULES.map((rule) => [rule.pattern, rule]))(
    'sends %s to an area whose plan runs vitest, so its rule can run',
    (pattern, rule) => {
      const sample = sampleOf(pattern);
      expect(matchesPath(sample, rule.pattern), sample).toBe(true);
      expect(SEALED_AREAS, `${sample} is ${classifyPath(sample)}`).toContain(
        classifyPath(sample),
      );
    },
  );

  it.each(RULES.map((rule) => [rule.pattern, rule]))(
    'keeps the rule for %s read-only, tests included',
    (_pattern, rule) => {
      expect(Object.isFrozen(rule)).toBe(true);
      expect(Object.isFrozen(rule.tests)).toBe(true);
      expect(() => rule.tests.push('api/__tests__/x.test.ts')).toThrow(
        TypeError,
      );
    },
  );
});

describe('rulesFor', () => {
  it.each([
    [[], []],
    // a Markdown file at the root has no rule, so the api/x.ts list is all
    [
      ['api/x.ts', 'README.md'],
      sorted([
        NO_SESSION_SET_TEST,
        BOTID_SYNC_TEST,
        API_SRC_SCOPE_TEST,
        API_GUARD_TEST,
        BUILD_FILE_SET_TEST,
        SPAWN_GROUP_TEST,
        COVERAGE_THRESHOLDS_TEST,
        IMPORT_CYCLES_TEST,
        SPAWN_CLOSURE_TEST,
        FULL_GATE_LIST_TEST,
      ]),
    ],
    [['vercel.json'], sorted(VERCEL_JSON_TESTS)],
    [['scripts/README.md'], [PRIVATE_HOOK_TEST]],
    [
      ['ml/src/options_features/calendar.py'],
      ['api/__tests__/fomc-schedule.test.ts'],
    ],
    [
      ['ml/src/setups_backtest/econ_calendar.csv'],
      ['api/__tests__/fomc-schedule.test.ts'],
    ],
    [
      ['ml/src/utils/__init__.py'],
      ['api/__tests__/ml-findings-merge-pglite.test.ts'],
    ],
    [[PIN_ANALYSIS_PY], [PLOT_PROMPTS_TEST]],
    [
      ['uw-stream/src/futures_front_month.py'],
      ['api/__tests__/futures-front-month-python-sql-pglite.test.ts'],
    ],
    [
      ['uw-stream/src/db.py'],
      ['api/__tests__/uw-stream-table-shape-sql-pglite.test.ts'],
    ],
    [
      ['ml/tests/fixtures/takeit_parity_fixture.json'],
      [
        'api/__tests__/takeit-parity-fixture-shape.test.ts',
        'api/__tests__/takeit-score.parity.test.ts',
      ],
    ],
    [['ml/tests/fixtures/takeit_ci_parity_fixture.json'], [TAKEIT_PARITY_TEST]],
    [
      ['ml/tests/fixtures/takeit_ci_model.json'],
      [TAKEIT_SYNC_TEST, TAKEIT_PARITY_TEST],
    ],
    [
      ['ml/data/takeit/model.json'],
      ['api/__tests__/takeit-score.parity.test.ts'],
    ],
    [['ml/src/takeit/export_model.py'], [TAKEIT_SYNC_TEST]],
    // the sync test reads the pin, and the parity test scores the CI model that
    // the pin's release wrote
    [['ml/requirements.txt'], [TAKEIT_SYNC_TEST, TAKEIT_PARITY_TEST]],
    [['sidecar/src/takeit_bundles.py'], [TAKEIT_SYNC_TEST]],
    [['sidecar/requirements.txt'], [TAKEIT_SYNC_TEST]],
    [[`${TAKEIT_FIXTURES}/xgb-3.4.1_classifier.json`], [TAKEIT_SYNC_TEST]],
    // the rest of the Take-It sidecar and fixture files read by no Vitest test
    [
      [
        'sidecar/requirements.in',
        'ml/src/takeit/train.py',
        `${TAKEIT_FIXTURES}/xgb-3.4.1_golden.json`,
        `${TAKEIT_FIXTURES}/generate_fixture.py`,
      ],
      [],
    ],
    [['nightly/Dockerfile'], [NIGHTLY_TEST]],
    [['nightly/src/main.py'], [NIGHTLY_TEST]],
    [['nightly/src/constants.py'], [NIGHTLY_TEST]],
    [[STORED_VALUES_PY], [STORED_VALUES_TEST]],
    [[STORED_VALUES_SQL], [STORED_VALUES_SQL_TEST]],
    [['.githooks/pre-push'], [NIGHTLY_TEST, PRE_PUSH_TEST, SPAWN_CLOSURE_TEST]],
    [
      ['docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md'],
      ['api/__tests__/cron-schedules.test.ts'],
    ],
    [['.github/workflows/ci.yml'], [CI_SPLIT_TEST, DEPLOY_GATE_TEST]],
    [['.github/workflows/full-gate.yml'], [CI_SPLIT_TEST]],
    // a backslash path finds its rule too
    [['nightly\\src\\main.py'], [NIGHTLY_TEST]],
  ])('%j names %j', (paths, tests) => {
    expect(rulesFor(paths)).toEqual(tests);
  });

  it('returns each test once, sorted, however many paths name it', () => {
    expect(
      rulesFor([
        'nightly/src/main.py',
        'ml/src/utils/__init__.py',
        'nightly/Dockerfile',
        '.github/workflows/ci.yml',
        'nightly/src/constants.py',
      ]),
    ).toEqual([
      'api/__tests__/ml-findings-merge-pglite.test.ts',
      CI_SPLIT_TEST,
      DEPLOY_GATE_TEST,
      NIGHTLY_TEST,
    ]);
  });
});

/**
 * The `API_COMPILED_SRC` list in eslint.config.ts, read from its source text.
 * The const is not exported, and importing the config would load every ESLint
 * plugin (2.4 s idle here, 80 s on a loaded gate), so the pin reads the text.
 * Throws when the const is missing or empty, so a rename fails loudly.
 *
 * @param {string} configSource
 * @returns {string[]}
 */
function apiCompiledSrcOf(configSource) {
  const body = /\bconst API_COMPILED_SRC = \[([^\]]*)\]/.exec(
    configSource,
  )?.[1];
  if (body == null) throw new Error('no `const API_COMPILED_SRC = [` found');
  const patterns = [...body.replace(/\/\/[^\n]*/g, '').matchAll(/'([^']+)'/g)];
  if (patterns.length === 0)
    throw new Error('API_COMPILED_SRC holds no pattern');
  return patterns.map((match) => match[1]);
}

describe('apiCompiledSrcOf', () => {
  it('reads the quoted patterns, skipping comments and blank lines', () => {
    const source = [
      '// src/ modules that api/ compiles, so they get the `.js` rule: "x".',
      'const API_COMPILED_SRC = [',
      "  'src/utils/**/*.ts', // the first",
      '',
      "  // 'src/old/**/*.ts',",
      "  'src/components/LotteryFinder/ct-window.ts',",
      '];',
      "const SRC_TESTS = ['src/__tests__/**'];",
    ].join('\n');
    expect(apiCompiledSrcOf(source)).toEqual([
      'src/utils/**/*.ts',
      'src/components/LotteryFinder/ct-window.ts',
    ]);
  });

  it('fails loudly on a config with no such const, or an empty one', () => {
    expect(() => apiCompiledSrcOf('const SRC_TESTS = [];')).toThrow(
      /no `const API_COMPILED_SRC = \[` found/,
    );
    expect(() => apiCompiledSrcOf('const API_COMPILED_SRC = [];')).toThrow(
      /holds no pattern/,
    );
  });

  it('reads the real list from eslint.config.ts', () => {
    const patterns = apiCompiledSrcOf(
      readFileSync(path.join(REPO_ROOT, 'eslint.config.ts'), 'utf8'),
    );
    expect(patterns.every((pattern) => pattern.startsWith('src/'))).toBe(true);
  });
});

describe('rulesFor: the app rules', () => {
  // `toEqual(expect.arrayContaining(...))`: these paths match several rows, so
  // each case names the tests its own row is for, and the next block pins the
  // rows every src/ or api/ path shares.
  it.each([
    ['src/App.tsx', APP_TSX_TESTS],
    ['src/main.tsx', MAIN_TSX_TESTS],
    [
      'api/_lib/db-migrations.ts',
      [FLOW_BACKFILL_TEST, NO_SESSION_SET_TEST, STORED_VALUES_TEST],
    ],
    // the base tables, which the stored-values list must name too
    ['api/_lib/db.ts', [STORED_VALUES_TEST]],
    // the three backfill scripts that greek-nope-backfill.cli runs import it
    ['api/_lib/bulk-upsert.ts', [GREEK_NOPE_TEST]],
    ['api/x.ts', [NO_SESSION_SET_TEST, BOTID_SYNC_TEST]],
    ['api/x.ts', [API_SRC_SCOPE_TEST, API_GUARD_TEST]],
    ['api/cron/x.ts', [CRON_SCHEDULES_TEST]],
    ['api/__tests__/fixtures/new.json', FIXTURE_TESTS],
    ['src/components/X/Panel.tsx', ARIA_TESTS],
    ['src/utils/export/helpers.ts', [XLSX_GUARD_TEST]],
    // eslint-sonar-config lints this file for its one inline directive
    ['src/utils/gex-target/scorers.ts', [SONAR_CONFIG_TEST]],
    // the tests a src/ or api/ test file adds: the guard, and for api/ the
    // environment-line check
    ['api/__tests__/new-reader.test.ts', [GUARD_TEST, SPAWN_GROUP_TEST]],
    ['api/__tests__/new-reader.test.ts', [ENVIRONMENT_LINES_TEST]],
    ['src/__tests__/new-reader.test.tsx', [GUARD_TEST, SPAWN_GROUP_TEST]],
  ])('%s names %j', (filePath, tests) => {
    expect(rulesFor([filePath])).toEqual(expect.arrayContaining(tests));
  });

  it.each([
    ['index.html'],
    ['.vercelignore'],
    ['e2e/a.spec.ts'],
    ['src/data/x.json'],
    ['api/data/x.json'],
  ])('%s names the build file set test', (filePath) => {
    expect(rulesFor([filePath])).toContain(BUILD_FILE_SET_TEST);
  });

  it.each([
    ['src/utils/x.ts'],
    ['src/components/X/Panel.tsx'],
    ['api/x.ts'],
    ['api/cron/x.ts'],
    ['api/__tests__/x.test.ts'],
  ])('%s names the tests every src/ or api/ file shares', (filePath) => {
    expect(rulesFor([filePath])).toEqual(
      expect.arrayContaining([
        BUILD_FILE_SET_TEST,
        SPAWN_GROUP_TEST,
        COVERAGE_THRESHOLDS_TEST,
        IMPORT_CYCLES_TEST,
        SPAWN_CLOSURE_TEST,
      ]),
    );
  });

  it('names the spawned-script guard for any .ts, .tsx or .mjs file under src/ or api/, test files included', () => {
    // The guard follows the imports of the scripts a spawn test runs into
    // src/ and api/, so an import added to any file there can change what it
    // sees. It sits in its own file, apart from gate-plan.test.mjs, so these
    // rows do not run the guard that the pins below keep off app paths.
    for (const filePath of [
      'api/x.ts',
      'api/_lib/bulk-upsert.ts',
      'api/__tests__/x.test.ts',
      'api/x.mjs',
      'src/x.ts',
      'src/x.tsx',
      'src/__tests__/x.test.tsx',
    ]) {
      expect(rulesFor([filePath]), filePath).toContain(SPAWN_CLOSURE_TEST);
    }
    for (const filePath of [
      'api/x.json',
      'api/x.py',
      'src/x.css',
      'e2e/x.ts',
      'public/vix-data.json',
    ]) {
      expect(rulesFor([filePath]), filePath).not.toContain(SPAWN_CLOSURE_TEST);
    }
  });

  it('keeps the api/ rules off paths that are not api/ source or the other way round', () => {
    // a non-test api/ file does not run the guard or the environment check
    expect(rulesFor(['api/x.ts'])).not.toContain(GUARD_TEST);
    expect(rulesFor(['api/x.ts'])).not.toContain(ENVIRONMENT_LINES_TEST);
    // a src/ test file runs the guard, but the environment check reads api/ only
    expect(rulesFor(['src/__tests__/a.test.ts'])).toContain(GUARD_TEST);
    expect(rulesFor(['src/__tests__/a.test.ts'])).not.toContain(
      ENVIRONMENT_LINES_TEST,
    );
    // a file under api/cron/ only: not one in a deeper folder
    expect(rulesFor(['api/cron/sub/x.ts'])).not.toContain(CRON_SCHEDULES_TEST);
    // the api/ source rules leave src/ alone (the API scope test has its own
    // src/ rows, below)
    for (const test of [NO_SESSION_SET_TEST, BOTID_SYNC_TEST, API_GUARD_TEST]) {
      expect(rulesFor(['src/utils/x.ts']), test).not.toContain(test);
    }
    // the .tsx rule is for .tsx
    expect(rulesFor(['src/utils/x.ts'])).not.toEqual(
      expect.arrayContaining(ARIA_TESTS),
    );
  });

  it.each([
    ['src/utils/x.ts'],
    ['src/utils/deep/er/x.ts'],
    ['src/types/x.ts'],
    ['src/data/x.ts'],
    ['src/constants/x.ts'],
    ['src/components/LotteryFinder/ct-window.ts'],
  ])('%s, a file api/ compiles, names the API scope test', (filePath) => {
    expect(rulesFor([filePath])).toContain(API_SRC_SCOPE_TEST);
  });

  it.each([
    ['src/hooks/useX.ts'],
    ['src/components/X/Panel.tsx'],
    ['src/components/LotteryFinder/other.ts'],
    ['src/utils/x.tsx'],
    ['src/App.tsx'],
    ['src/main.tsx'],
    ['api/x.json'],
  ])(
    '%s, a file api/ does not compile, leaves the API scope test out',
    (filePath) => {
      expect(rulesFor([filePath])).not.toContain(API_SRC_SCOPE_TEST);
    },
  );

  it('copies API_COMPILED_SRC from eslint.config.ts into the src/ rows of the API scope test', () => {
    const rows = RULES.filter(
      ({ pattern, tests }) =>
        pattern.startsWith('src/') && tests.includes(API_SRC_SCOPE_TEST),
    ).map(({ pattern }) => pattern);
    const listed = apiCompiledSrcOf(
      readFileSync(path.join(REPO_ROOT, 'eslint.config.ts'), 'utf8'),
    );
    expect(rows.sort()).toEqual(listed.sort());
  });

  // The scripts tests that read a scripts file (or a hook) without importing
  // it. Whole lists, so a row that stops matching fails here as much as one
  // that matches too much. None of these rows names a Python, shell or Markdown
  // file directly in scripts/, whose plan runs no Vitest stage
  // (scripts/README.md has its own guarded row). Inside scripts/_lib/ a file of
  // any kind is in the `scripts` area.
  it.each([
    ['a module', 'scripts/_lib/x.mjs', EVERY_SCRIPT],
    ['a TypeScript script', 'scripts/_lib/x.ts', EVERY_SCRIPT],
    ['a top-level script', 'scripts/x.mjs', TOP_SCRIPT_TESTS],
    [
      'a test file',
      'scripts/_lib/x.test.mjs',
      sorted([...EVERY_SCRIPT, GUARD_TEST]),
    ],
    [
      'the waivers file',
      'scripts/_lib/unchecked-writers-waivers.json',
      sorted([TREE_KILL_TEST, UNCHECKED_WRITERS_TEST]),
    ],
    [
      'a watch-deploy fixture',
      'scripts/_lib/watch-deploy-fixtures/a.json',
      sorted([SESSION_STATUS_TEST, TREE_KILL_TEST, WATCH_DEPLOY_TEST]),
    ],
    [
      'the spawn-timeout fixtures',
      'scripts/_lib/spawn-timeout.fixtures.mjs',
      sorted([...EVERY_SCRIPT, TIME_LIMITS_TEST]),
    ],
    [
      'the scratch-git fixtures',
      'scripts/_lib/scratch-git.fixtures.mjs',
      sorted([...EVERY_SCRIPT, TIME_LIMITS_TEST]),
    ],
    [
      'the private-content hook',
      '.githooks/private-content-push.sh',
      [SPAWN_CLOSURE_TEST],
    ],
    ['a Python script', 'scripts/x.py', []],
    ['a shell script', 'scripts/x.sh', []],
    ['a Markdown file', 'scripts/x.md', []],
  ])('names the scripts tests that read %s', (_what, file, expected) => {
    expect(rulesFor([file])).toEqual(expected);
  });

  it.each([
    ['public/vix-data.json'],
    ['src/x.css'],
    ['api/x.py'],
    ['e2e/README.md'],
  ])('%s names the tests of no api/ or src/ source rule', (filePath) => {
    const tests = rulesFor([filePath]);
    for (const test of [
      NO_SESSION_SET_TEST,
      SPAWN_GROUP_TEST,
      COVERAGE_THRESHOLDS_TEST,
      IMPORT_CYCLES_TEST,
      SPAWN_CLOSURE_TEST,
    ]) {
      expect(tests, test).not.toContain(test);
    }
  });

  it('names the coverage test for the paths coverage.include matches, and not for api/ .tsx', () => {
    expect(rulesFor(['api/newdir/x.ts'])).toContain(COVERAGE_THRESHOLDS_TEST);
    expect(rulesFor(['src/newdir/x.tsx'])).toContain(COVERAGE_THRESHOLDS_TEST);
    expect(rulesFor(['api/newdir/x.tsx'])).not.toContain(
      COVERAGE_THRESHOLDS_TEST,
    );
    expect(rulesFor(['src/x.mjs'])).not.toContain(COVERAGE_THRESHOLDS_TEST);
  });

  it('names the spawn test for .ts, .tsx and .mjs under src/ and api/ only', () => {
    for (const filePath of ['src/x.ts', 'src/x.tsx', 'api/x.mjs']) {
      expect(rulesFor([filePath]), filePath).toContain(SPAWN_GROUP_TEST);
    }
    for (const filePath of ['src/x.json', 'api/x.py', 'e2e/x.ts']) {
      expect(rulesFor([filePath]), filePath).not.toContain(SPAWN_GROUP_TEST);
    }
  });

  it('copies coverage.include into the coverage rows, so a new include entry fails here', () => {
    const rows = RULES.filter(({ tests }) =>
      tests.includes(COVERAGE_THRESHOLDS_TEST),
    ).map(({ pattern }) => pattern);
    expect(rows.sort()).toEqual([...config.test.coverage.include].sort());
  });

  it("copies both configs' test globs into the guard rows, so a new test glob fails here", () => {
    // The guard is named for other paths too (the `global` files it reads), so
    // only the rows whose pattern is a test-file glob are the copies.
    const rows = RULES.filter(
      ({ pattern, tests }) =>
        pattern.includes('.{test,spec}.') && tests.includes(GUARD_TEST),
    ).map(({ pattern }) => pattern);
    expect(rows.sort()).toEqual(
      [...TEST_INCLUDE, ...SCRIPTS_TEST_INCLUDE].sort(),
    );
  });

  it('sends every RULES test to the Vitest run whose config collects it', () => {
    for (const test of RULES.flatMap((rule) => rule.tests)) {
      const include = test.startsWith('scripts/')
        ? SCRIPTS_TEST_INCLUDE
        : TEST_INCLUDE;
      expect(
        include.some((glob) => path.posix.matchesGlob(test, glob)),
        `${test} matches no include glob of the config its stage runs under`,
      ).toBe(true);
    }
  });
});

// These rows name the tests that read a `global` file, whether or not the graph
// also finds them. A full plan runs every test anyway, and a branch plan runs
// the ones the rows name.
describe('rulesFor: the global files', () => {
  it.each([
    [
      'package.json',
      [
        CI_SPLIT_TEST,
        DEPS_SYNC_ENTRY_TEST,
        API_GUARD_TEST,
        XLSX_GUARD_TEST,
        SONAR_CONFIG_TEST,
        FORMAT_STAGED_TEST,
        GUARD_TEST,
        REVIEW_GATE_TEST,
        UNCHECKED_WRITERS_TEST,
        BUILD_FILE_SET_TEST,
        GEXBOT_DEPS_TEST,
      ],
    ],
    ['package-lock.json', [GEXBOT_DEPS_TEST, SONAR_CONFIG_TEST]],
    [
      'eslint.config.ts',
      [
        CI_SPLIT_TEST,
        API_GUARD_TEST,
        API_SRC_SCOPE_TEST,
        XLSX_GUARD_TEST,
        SONAR_CONFIG_TEST,
        GUARD_TEST,
      ],
    ],
    ['.prettierrc', [CI_SPLIT_TEST]],
    // the `global` area takes every spelling of the Prettier config
    ['.prettierrc.json', [CI_SPLIT_TEST]],
    ['.prettierignore', [CI_SPLIT_TEST]],
    ['tsconfig.json', [BUILD_FILE_SET_TEST]],
    ['tsconfig.api.json', [BUILD_FILE_SET_TEST]],
    ['tsconfig.scripts.json', [UNCHECKED_WRITERS_TEST]],
    ['scripts/tsconfig.json', [TREE_KILL_TEST]],
    ['vitest.shard.config.ts', [SPAWN_GROUP_TEST]],
    ['vite.config.ts', [BUILD_FILE_SET_TEST, WASM_GC_TEST]],
    // Vitest already selects every test for a setup file, but not for a module
    // the setup file imports: the jsdom test gets the network block that way
    ['src/__tests__/setup.ts', [NO_DB_GUARD_TEST]],
    ['src/__tests__/db-guard.ts', [NO_DB_GUARD_TEST]],
    ['src/__tests__/net-guard.ts', [NO_DB_GUARD_TEST, NET_GUARD_JSDOM_TEST]],
    [
      'scripts/_lib/review-summary-fixtures/pass.txt',
      [REVIEW_SUMMARY_TEST, TREE_KILL_TEST],
    ],
    ['scripts/_lib/gate-select-fixtures/drive.mjs', [GATE_SELECT_CLI_TEST]],
    [
      'scripts/_lib/gate-select-fixtures/project/src/a.mjs',
      [GATE_SELECT_CLI_TEST],
    ],
    ['scripts/_lib/gate-lock.test.mjs', [TIME_LIMITS_TEST]],
    ['scripts/_lib/gate-runner.test.mjs', [TIME_LIMITS_TEST]],
    ['scripts/_lib/git-run.mjs', [TIME_LIMITS_TEST]],
    ['scripts/_lib/review-gate.fixtures.mjs', [TIME_LIMITS_TEST]],
    ['scripts/_lib/sync-deps.test.mjs', [TIME_LIMITS_TEST]],
  ])('%s names the tests that read it', (filePath, tests) => {
    expect(classifyPath(filePath)).toBe('global');
    expect(rulesFor([filePath])).toEqual(expect.arrayContaining(tests));
  });

  // The guard reads the gate scripts and follows their imports as text, so it
  // is named for each pattern of theirs in the `global` area, from the list.
  const gateScripts = AREA_PATTERNS.global.filter((pattern) =>
    pattern.startsWith('scripts/'),
  );

  it('takes the gate script patterns from the global area', () => {
    expect(gateScripts).toEqual(
      expect.arrayContaining([
        'scripts/review-gate.mjs',
        'scripts/_lib/gate-plan*',
      ]),
    );
  });

  // a prefix pattern becomes the module it is named for
  it.each(gateScripts.map((pattern) => pattern.replace(/\*$/, '.mjs')))(
    '%s names the guard, which reads the gate modules',
    (filePath) => {
      expect(classifyPath(filePath)).toBe('global');
      expect(rulesFor([filePath])).toContain(GUARD_TEST);
    },
  );
});

// What the `setup.ts` row relies on: Vitest itself selects every test for a
// setup file. A release that stopped doing so would leave a branch gate with
// the row's one test for a change to it.
describe('the setup file of both Vitest configs', () => {
  it.each([
    ['vite.config.ts', config],
    ['vitest.scripts.config.ts', scriptsConfig],
  ])(
    'is a forceRerunTriggers entry once %s is resolved, so a change to it selects every test',
    async (_name, loaded) => {
      const { resolveConfig } = await import('vitest/node');
      // The imported `test` block, with `config: false`: resolving the file
      // itself would bundle it and build its plugins, which start processes.
      const { vitestConfig } = await resolveConfig({
        ...loaded.test,
        projects: undefined,
        config: false,
        root: REPO_ROOT,
      });

      expect(vitestConfig.forceRerunTriggers).toContainEqual(
        expect.stringMatching(/\/src\/__tests__\/setup\.ts$/),
      );
    },
  );
});

describe('buildPlan', () => {
  it('plans nothing for no changes', () => {
    expect(planFor([])).toEqual({
      full: false,
      areas: [],
      extraTests: [],
      vitest: [],
      paths: [],
      reason: '',
    });
  });

  it('lists docs and python, and stays not full', () => {
    expect(planFor(['README.md', 'ml/a.py'])).toMatchObject({
      full: false,
      areas: ['docs', 'python'],
      extraTests: [],
    });
  });

  it('plans scripts with the rule tests alone, no folder, and the scripts run', () => {
    const plan = planFor(['scripts/a.mjs']);

    expect(plan).toMatchObject({
      full: false,
      areas: ['scripts'],
      extraTests: rulesFor(['scripts/a.mjs']),
      vitest: ['scripts-vitest'],
    });
    expect(plan.extraTests).toEqual(TOP_SCRIPT_TESTS);
  });

  // The selection is found when gate-select runs, so the plan names the run
  // even when no rule names a test.
  it('names the scripts run for a scripts path that no rule names', () => {
    expect(planFor(['scripts/_lib/data.json'])).toMatchObject({
      full: false,
      areas: ['scripts'],
      extraTests: [],
      vitest: ['scripts-vitest'],
    });
  });

  it('plans a guarded file with the test that reads it', () => {
    expect(planFor(['nightly/src/constants.py'])).toMatchObject({
      full: false,
      areas: ['guarded'],
      extraTests: [NIGHTLY_TEST],
    });
  });

  it('plans scripts/README.md as guarded, with the push-scan hook test, and not as seal-only docs', () => {
    expect(planFor(['scripts/README.md'])).toMatchObject({
      full: false,
      areas: ['guarded'],
      extraTests: [PRIVATE_HOOK_TEST],
      vitest: ['scripts-vitest'],
    });
  });

  it('keeps another Markdown file under scripts/ seal-only docs', () => {
    expect(planFor(['scripts/NOTES.md'])).toMatchObject({
      full: false,
      areas: ['docs'],
      extraTests: [],
      vitest: [],
    });
  });

  it('plans a change to only ml/src/pin_analysis.py as guarded, not full, with the plot-prompts test', () => {
    expect(planFor([PIN_ANALYSIS_PY])).toMatchObject({
      full: false,
      areas: ['guarded'],
      extraTests: [PLOT_PROMPTS_TEST],
      vitest: ['vitest'],
    });
  });

  it('keeps the rest of ml/src seal-only, so only pin_analysis.py runs the plot-prompts test', () => {
    expect(planFor(['ml/src/pin_analysis_extra.py'])).toMatchObject({
      full: false,
      areas: ['python'],
      extraTests: [],
      vitest: [],
    });
  });

  it('plans a change to only ml/requirements.txt as guarded, not full, with the model-sync and parity tests', () => {
    expect(planFor(['ml/requirements.txt'])).toMatchObject({
      full: false,
      areas: ['guarded'],
      extraTests: [TAKEIT_SYNC_TEST, TAKEIT_PARITY_TEST],
      vitest: ['vitest'],
    });
  });

  it('plans a change to only the CI parity model as guarded, with the sync and parity tests', () => {
    expect(planFor(['ml/tests/fixtures/takeit_ci_model.json'])).toMatchObject({
      full: false,
      areas: ['guarded'],
      extraTests: [TAKEIT_SYNC_TEST, TAKEIT_PARITY_TEST],
      vitest: ['vitest'],
    });
  });

  it('plans a change to only the CI parity fixture as guarded, with the parity test', () => {
    expect(
      planFor(['ml/tests/fixtures/takeit_ci_parity_fixture.json']),
    ).toMatchObject({
      full: false,
      areas: ['guarded'],
      extraTests: [TAKEIT_PARITY_TEST],
      vitest: ['vitest'],
    });
  });

  it('keeps a Take-It fixture the model-sync test never reads seal-only', () => {
    expect(planFor([`${TAKEIT_FIXTURES}/xgb-3.4.1_golden.json`])).toMatchObject(
      { full: false, areas: ['python'], extraTests: [], vitest: [] },
    );
  });

  it('plans ci.yml as guarded, with the ci-split and deploy-gate tests', () => {
    expect(planFor(['.github/workflows/ci.yml'])).toMatchObject({
      full: false,
      areas: ['guarded'],
      extraTests: [CI_SPLIT_TEST, DEPLOY_GATE_TEST],
    });
  });

  it('plans full-gate.yml as guarded, with the ci-split test alone', () => {
    expect(planFor(['.github/workflows/full-gate.yml'])).toMatchObject({
      full: false,
      areas: ['guarded'],
      extraTests: [CI_SPLIT_TEST],
      vitest: ['scripts-vitest'],
    });
  });

  it('keeps the rest of .github/ out of any check', () => {
    expect(planFor(['.github/dependabot.yml'])).toMatchObject({
      full: false,
      areas: ['none'],
      extraTests: [],
    });
  });

  it('gives the rule tests of a scripts plan and nothing else', () => {
    expect(planFor(['.githooks/pre-push', 'scripts/a.mjs'])).toMatchObject({
      areas: ['scripts'],
      extraTests: sorted([NIGHTLY_TEST, PRE_PUSH_TEST, ...TOP_SCRIPT_TESTS]),
    });
  });

  it('lists areas in AREAS order, whatever order the paths come in', () => {
    expect(
      planFor([
        'ml/a.py',
        'README.md',
        'scripts/a.mjs',
        'nightly/src/main.py',
        '.github/dependabot.yml',
      ]).areas,
    ).toEqual(['guarded', 'scripts', 'docs', 'python', 'none']);
  });

  it.each([
    ['a global path', ['package.json'], {}],
    ['a global path among docs', ['README.md', 'package.json'], {}],
    ['a global path among app paths', ['api/x.ts', 'package.json'], {}],
    ['an unknown path', ['LICENSE'], {}],
    ['an unknown path among app paths', ['api/x.ts', 'LICENSE'], {}],
    ['git failing', null, {}],
    ['--full', [], { full: true }],
    ['--full with an app path', ['api/x.ts'], { full: true }],
    ['CI', [], { ci: true }],
    ['CI with an app path', ['api/x.ts'], { ci: true }],
    ['--full with docs only', ['README.md'], { full: true }],
  ])('plans full for %s', (_label, paths, options) => {
    expect(planFor(paths, options).full).toBe(true);
  });

  it.each([
    ['src/utils/x.ts'],
    ['api/x.ts'],
    ['e2e/a.spec.ts'],
    ['public/vix-data.json'],
    ['vercel.json'],
    ['index.html'],
  ])('does not plan full for the app path %s', (file) => {
    expect(planFor([file])).toMatchObject({
      full: false,
      areas: ['app'],
      reason: '',
    });
  });

  it('gives an app plan both Vitest stages, whatever its extra tests hold', () => {
    // `index.html` has one rule (a scripts test), `api/x.ts` several of both
    // kinds, and `public/x.json` none: what gate-select selects is known only
    // when it runs, so each plan runs both stages.
    for (const file of ['api/x.ts', 'index.html', 'public/x.json']) {
      expect(planFor([file]).vitest, file).toEqual([
        'vitest',
        'scripts-vitest',
      ]);
    }
    expect(planFor(['public/x.json']).extraTests).toEqual([]);
  });

  it('selects the spawned-script guard for a non-test api/ file and for a src/ file', () => {
    // An import added to a file that a spawned script reaches is an app change
    // only: no scripts file changes, so no scripts test would run without it.
    for (const file of ['api/x.ts', 'src/x.tsx']) {
      expect(planFor([file]).extraTests, file).toContain(SPAWN_CLOSURE_TEST);
    }
  });

  it('keeps the other areas an app change touches, and the scripts tests it adds', () => {
    expect(planFor(['api/x.ts', 'README.md'])).toMatchObject({
      full: false,
      areas: ['app', 'docs'],
      vitest: ['vitest', 'scripts-vitest'],
    });
    const plan = planFor(['api/x.ts', 'scripts/a.mjs']);
    expect(plan).toMatchObject({
      full: false,
      areas: ['app', 'scripts'],
      vitest: ['vitest', 'scripts-vitest'],
    });
    expect(plan.extraTests).toEqual(expect.arrayContaining(TOP_SCRIPT_TESTS));
    expect(plan.extraTests).not.toContain('scripts/_lib/');
  });

  it('names the areas present in a full plan, unknown left out', () => {
    expect(planFor(['LICENSE', 'README.md', 'package.json'])).toMatchObject({
      full: true,
      areas: ['global', 'docs'],
    });
  });

  it('keeps no paths or areas when git failed', () => {
    expect(planFor(null)).toEqual({
      full: true,
      areas: [],
      extraTests: [],
      vitest: [],
      paths: [],
      reason: 'git could not list the changes',
    });
  });

  it.each([
    ['no paths', [], []],
    ['a docs path', ['README.md'], []],
    ['a guarded path whose test is an api test', [CALENDAR_PY], ['vitest']],
    ['a scripts path', ['scripts/a.mjs'], ['scripts-vitest']],
    [
      'a scripts path and an api-test rule',
      ['scripts/a.mjs', CALENDAR_PY],
      ['vitest', 'scripts-vitest'],
    ],
    [
      'a guarded path whose tests are scripts tests',
      ['nightly/src/constants.py'],
      ['scripts-vitest'],
    ],
    [
      'ci.yml, whose tests are scripts tests',
      ['.github/workflows/ci.yml'],
      ['scripts-vitest'],
    ],
    [
      'an app test rule and a scripts test rule, in stage order',
      ['nightly/src/constants.py', CALENDAR_PY],
      ['vitest', 'scripts-vitest'],
    ],
    [
      'an app path, which has rules',
      ['api/x.ts'],
      ['vitest', 'scripts-vitest'],
    ],
    [
      'an app path with no rule',
      ['public/x.json'],
      ['vitest', 'scripts-vitest'],
    ],
    [
      'an app path next to a guarded path with an app rule',
      ['api/x.ts', CALENDAR_PY],
      ['vitest', 'scripts-vitest'],
    ],
  ])('names the Vitest stages for %s', (_what, paths, vitest) => {
    expect(planFor(paths).vitest).toEqual(vitest);
  });

  it('puts vitest after extraTests in the plan, so the plan reads tests then stages', () => {
    expect(Object.keys(planFor(['scripts/a.mjs']))).toEqual([
      'full',
      'areas',
      'extraTests',
      'vitest',
      'paths',
      'reason',
    ]);
  });

  it('keeps the stages a full plan would run apart from its vitest field', () => {
    // A full plan runs every stage whatever `vitest` says; the field still
    // records which Vitest runs the extra tests belong to. .gitattributes is
    // `global`, and no rule names a test for it.
    expect(planFor(['.gitattributes', CALENDAR_PY])).toMatchObject({
      full: true,
      vitest: ['vitest'],
    });
  });

  it.each([
    ['--full', [], { full: true }, '--full'],
    ['CI', ['README.md'], { ci: true }, 'CI'],
    ['git failing', null, {}, 'git could not list the changes'],
    ['git failing in CI', null, { ci: true }, 'CI'],
    ['--full and CI together', [], { full: true, ci: true }, '--full'],
    ['a global path alone', ['package.json'], {}, ''],
    ['an app path alone', ['api/x.ts'], {}, ''],
    ['an app path with --full', ['api/x.ts'], { full: true }, '--full'],
    ['a plain scripts change', ['scripts/a.mjs'], {}, ''],
  ])('gives the reason for %s', (_label, paths, options, reason) => {
    expect(planFor(paths, options).reason).toBe(reason);
  });

  it('normalizes, dedupes and sorts the paths it keeps', () => {
    expect(
      planFor(['src\\b.ts', './src/a.ts', 'src/b.ts', 'README.md']).paths,
    ).toEqual(['README.md', 'src/a.ts', 'src/b.ts']);
  });

  it('does not touch the paths it was given', () => {
    const paths = ['src\\b.ts', 'README.md'];
    planFor(paths);
    expect(paths).toEqual(['src\\b.ts', 'README.md']);
  });
});

describe('normalizePath', () => {
  // Exported for gate-select.mjs, which reads a plan's extra tests the way the
  // areas read a changed path.
  it.each([
    ['src/a.ts', 'src/a.ts'],
    ['src\\a\\b.ts', 'src/a/b.ts'],
    ['./src/a.ts', 'src/a.ts'],
    ['.\\.\\src\\a.ts', 'src/a.ts'],
    ['././src/a.ts', 'src/a.ts'],
    ['src/./a.ts', 'src/./a.ts'],
    ['scripts/_lib/', 'scripts/_lib/'],
  ])('reads %s as %s', (given, expected) => {
    expect(normalizePath(given)).toBe(expected);
  });
});

describe('vitestStageOf', () => {
  // Exported for gate-select.mjs, which sorts a plan's extra tests into the
  // two Vitest runs with it.
  it.each([
    ['src/__tests__/a.test.ts', 'vitest'],
    ['api/__tests__/a.test.ts', 'vitest'],
    ['scripts/_lib/a.test.mjs', 'scripts-vitest'],
    ['scripts/_lib/', 'scripts-vitest'],
  ])('puts %s in the %s stage', (test, stage) => {
    expect(vitestStageOf(test)).toBe(stage);
  });

  it('throws for a path outside src/, api/ and scripts/', () => {
    expect(() => vitestStageOf('ml/tests/x.test.ts')).toThrow(
      'gate-plan: ml/tests/x.test.ts is under neither src/, api/ nor scripts/',
    );
  });
});

describe('vitestStagesOf', () => {
  it.each([
    [[], []],
    [['src/__tests__/a.test.ts'], ['vitest']],
    [['api/__tests__/a.test.ts'], ['vitest']],
    [['scripts/_lib/a.test.mjs'], ['scripts-vitest']],
    [['scripts/_lib/'], ['scripts-vitest']],
    // each stage once, in the stages' own order, whatever order the tests come in
    [
      ['scripts/_lib/a.test.mjs', 'api/__tests__/a.test.ts'],
      ['vitest', 'scripts-vitest'],
    ],
    [
      ['api/__tests__/a.test.ts', 'src/__tests__/b.test.ts', 'api/b.test.ts'],
      ['vitest'],
    ],
  ])('sorts %j into %j', (tests, stages) => {
    expect(vitestStagesOf(tests)).toEqual(stages);
  });

  it('throws for a test path outside src/, api/ and scripts/', () => {
    expect(() => vitestStagesOf(['ml/tests/x.test.ts'])).toThrow(
      'gate-plan: ml/tests/x.test.ts is under neither src/, api/ nor scripts/',
    );
  });

  it('throws for a path that only starts like one of the three folders', () => {
    for (const test of [
      'srcs/a.test.ts',
      'apis/a.test.ts',
      'scripts.test.ts',
    ]) {
      expect(() => vitestStagesOf([test]), test).toThrow(
        `gate-plan: ${test} is under neither`,
      );
    }
  });

  it('names the first bad path, even after good ones', () => {
    expect(() =>
      vitestStagesOf(['api/a.test.ts', 'e2e/b.spec.ts', 'ml/c.test.ts']),
    ).toThrow('gate-plan: e2e/b.spec.ts is under neither');
  });

  it('sorts every RULES test into a Vitest stage', () => {
    const tests = RULES.flatMap((rule) => rule.tests);
    expect(tests.length).toBeGreaterThan(0);
    for (const test of tests) {
      expect(() => vitestStagesOf([test]), test).not.toThrow();
      expect(vitestStagesOf([test]), test).toHaveLength(1);
    }
  });
});

describe('stagesFor', () => {
  const SCRIPTS_LINT = ['type-check', 'eslint', 'prettier'];

  it.each([
    ['full', { full: true, areas: [], vitest: [] }, ALL_STAGES],
    ['full with docs', { full: true, areas: ['docs'], vitest: [] }, ALL_STAGES],
    // a full plan runs every stage, whatever its vitest field says
    [
      'full with a vitest field',
      { full: true, areas: ['guarded'], vitest: ['vitest'] },
      ALL_STAGES,
    ],
    ['app', { full: false, areas: ['app'], vitest: [] }, ALL_STAGES],
    // an app plan runs all ten, whatever its vitest field says: what each
    // gate-select walk selects is known only when it runs
    [
      'app with both Vitest stages, as the builder names them',
      { full: false, areas: ['app'], vitest: ['vitest', 'scripts-vitest'] },
      ALL_STAGES,
    ],
    [
      'app and docs',
      {
        full: false,
        areas: ['app', 'docs'],
        vitest: ['vitest', 'scripts-vitest'],
      },
      ALL_STAGES,
    ],
    [
      'guarded and app',
      {
        full: false,
        areas: ['guarded', 'app'],
        vitest: ['vitest', 'scripts-vitest'],
      },
      ALL_STAGES,
    ],
    [
      'app and scripts',
      { full: false, areas: ['scripts', 'app'], vitest: ['scripts-vitest'] },
      ALL_STAGES,
    ],
    ['global', { full: false, areas: ['global'], vitest: [] }, ALL_STAGES],
    [
      'scripts',
      { full: false, areas: ['scripts'], vitest: ['scripts-vitest'] },
      [...SCRIPTS_LINT, 'scripts-vitest', 'seal'],
    ],
    [
      'scripts and docs',
      { full: false, areas: ['scripts', 'docs'], vitest: ['scripts-vitest'] },
      [...SCRIPTS_LINT, 'scripts-vitest', 'seal'],
    ],
    [
      'scripts and guarded, both tests scripts tests',
      {
        full: false,
        areas: ['guarded', 'scripts'],
        vitest: ['scripts-vitest'],
      },
      [...SCRIPTS_LINT, 'scripts-vitest', 'seal'],
    ],
    [
      'scripts and calendar.py: both Vitest stages',
      {
        full: false,
        areas: ['guarded', 'scripts'],
        vitest: ['vitest', 'scripts-vitest'],
      },
      [...SCRIPTS_LINT, 'vitest', 'scripts-vitest', 'seal'],
    ],
    [
      'guarded with calendar.py',
      { full: false, areas: ['guarded'], vitest: ['vitest'] },
      ['vitest', 'seal'],
    ],
    [
      'guarded with constants.py',
      { full: false, areas: ['guarded'], vitest: ['scripts-vitest'] },
      ['scripts-vitest', 'seal'],
    ],
    [
      'guarded and python',
      { full: false, areas: ['guarded', 'python'], vitest: ['scripts-vitest'] },
      ['scripts-vitest', 'seal'],
    ],
    ['docs', { full: false, areas: ['docs'], vitest: [] }, ['seal']],
    ['python', { full: false, areas: ['python'], vitest: [] }, ['seal']],
    ['none', { full: false, areas: ['none'], vitest: [] }, ['seal']],
    [
      'docs, python and none',
      { full: false, areas: ['docs', 'python', 'none'], vitest: [] },
      ['seal'],
    ],
    [
      'tooling',
      { full: false, areas: ['tooling'], vitest: [] },
      ['prettier', 'tooling-syntax', 'seal'],
    ],
    ['no areas', { full: false, areas: [], vitest: [] }, ['seal']],
  ])('%s runs %j', (_label, plan, stages) => {
    expect(stagesFor(plan)).toEqual(stages);
  });

  // The two forms built by the plan itself, as the chain and the summary see them.
  it.each([
    ['README.md', 'docs only', ['seal']],
    ['scripts/a.mjs', 'scripts', [...SCRIPTS_LINT, 'scripts-vitest', 'seal']],
    [CALENDAR_PY, 'calendar.py', ['vitest', 'seal']],
    ['nightly/src/constants.py', 'constants.py', ['scripts-vitest', 'seal']],
    ['api/x.ts', 'an api path', ALL_STAGES],
    ['public/x.json', 'an app path with no rule', ALL_STAGES],
  ])('%s (%s) gets the stages its built plan runs', (file, _what, stages) => {
    expect(stagesFor(planFor([file]))).toEqual(stages);
  });

  it('only names stage ids that gate-stages knows', () => {
    for (const plan of [
      { full: false, areas: ['scripts'], vitest: ['scripts-vitest'] },
      { full: false, areas: ['guarded'], vitest: ['vitest'] },
      { full: false, areas: ['docs'], vitest: [] },
      { full: false, areas: ['app'], vitest: [] },
      { full: false, areas: ['tooling'], vitest: [] },
    ]) {
      for (const id of stagesFor(plan)) {
        expect(ALL_STAGES).toContain(id);
      }
    }
  });

  it('keeps the stages in chain order, whatever order the vitest field is in', () => {
    const stages = stagesFor({
      full: false,
      areas: ['scripts'],
      vitest: ['scripts-vitest', 'vitest'],
    });
    expect(stages).toEqual(ALL_STAGES.filter((id) => stages.includes(id)));
  });

  it('refuses a vitest field that names a stage gate-stages does not have', () => {
    expect(() =>
      stagesFor({ full: false, areas: ['guarded'], vitest: ['nope'] }),
    ).toThrow('gate-plan: gate-stages has no stage nope');
  });
});

describe('isNothingToCheck', () => {
  it.each([
    [[], true],
    [['README.md'], true],
    [['ml/a.py'], true],
    [['.github/dependabot.yml'], true],
    [['README.md', 'ml/a.py'], true],
    [['nightly/src/main.py'], false],
    [['scripts/README.md'], false],
    [['scripts/NOTES.md'], true],
    [['scripts/a.mjs'], false],
    [['api/x.ts'], false],
    [['package.json'], false],
    [['LICENSE'], false],
    [['.claude/hooks/a.sh'], false],
    [['.claude/settings.json', 'README.md'], false],
  ])('%j is %s', (paths, expected) => {
    expect(isNothingToCheck(planFor(paths))).toBe(expected);
  });

  it('is false for a full plan with nothing in it', () => {
    expect(isNothingToCheck(planFor([], { full: true }))).toBe(false);
    expect(isNothingToCheck(planFor(null))).toBe(false);
  });

  // It reads the areas, not the stages: a guarded or scripts plan with no tests
  // would otherwise reduce to the seal alone, and `run` would seal it with no
  // lock and no check before chainFor could refuse it.
  it('never calls a guarded or scripts plan nothing to check, even with no tests', () => {
    for (const area of ['guarded', 'scripts', 'app', 'global']) {
      expect(
        isNothingToCheck({ full: false, areas: [area], vitest: [] }),
        area,
      ).toBe(false);
    }
  });

  it('is false when one sealed area sits among areas that run nothing', () => {
    expect(
      isNothingToCheck({
        full: false,
        areas: ['guarded', 'docs', 'python', 'none'],
        vitest: [],
      }),
    ).toBe(false);
  });

  it.each([
    ['docs', ['docs']],
    ['python', ['python']],
    ['none', ['none']],
    ['all three', ['docs', 'python', 'none']],
    ['no areas', []],
  ])('is true for %s with no tests', (_what, areas) => {
    expect(isNothingToCheck({ full: false, areas, vitest: [] })).toBe(true);
  });
});

// The small lane: which plans it takes, and which lane a held pipe is. Spec:
// docs/superpowers/specs/2026-12-23-gate-small-lane-design.md, Design 1 and 7.
describe('isSmallPlan', () => {
  const UTILS_PY = 'ml/src/utils/__init__.py';
  const CONSTANTS_PY = 'nightly/src/constants.py';

  // Each row first checks the plan's areas and its count of extra tests, so a
  // later change to RULES or the areas shows there, not as a wrong verdict. A
  // null count is a plan whose tests don't decide it.
  it.each([
    ['is small with one guarded test', [PIN_ANALYSIS_PY], ['guarded'], 1, true],
    [
      'is small with two guarded tests in the scripts run',
      ['.github/workflows/ci.yml'],
      ['guarded'],
      2,
      true,
    ],
    [
      'is small with SMALL_MAX_TEST_FILES guarded tests, beside docs and python',
      [
        PIN_ANALYSIS_PY,
        UTILS_PY,
        CALENDAR_PY,
        'docs/notes.md',
        'ml/src/other.py',
      ],
      ['guarded', 'docs', 'python'],
      SMALL_MAX_TEST_FILES,
      true,
    ],
    [
      'is not small with one test past SMALL_MAX_TEST_FILES',
      [PIN_ANALYSIS_PY, UTILS_PY, CALENDAR_PY, 'ml/src/takeit/export_model.py'],
      ['guarded'],
      SMALL_MAX_TEST_FILES + 1,
      false,
    ],
    ['is not small with a spawn test', [CONSTANTS_PY], ['guarded'], 1, false],
    [
      'is not small with a spawn test beside one that is not',
      [PIN_ANALYSIS_PY, CONSTANTS_PY],
      ['guarded'],
      2,
      false,
    ],
    [
      'is not small for scripts: its lint stages keep it out',
      ['scripts/foo.mjs'],
      ['scripts'],
      // the five tests RULES names for a top-level script
      5,
      false,
    ],
    [
      'is not small for app: all ten stages',
      ['src/App.tsx'],
      ['app'],
      null,
      false,
    ],
    [
      'is not small for app with no tests at all: its stages alone keep it out',
      ['public/icon.png'],
      ['app'],
      0,
      false,
    ],
    ['is not small for a full plan', ['package.json'], ['global'], null, false],
    // Harmless: `run` seals a plan with nothing to check before it asks (spec,
    // Design 7).
    ['is small with nothing to check', ['docs/notes.md'], ['docs'], 0, true],
  ])('%s', (_what, paths, areas, count, small) => {
    const plan = planFor(paths);

    expect(plan.areas).toEqual(areas);
    if (count !== null) expect(plan.extraTests).toHaveLength(count);
    expect(isSmallPlan(plan)).toBe(small);
  });

  it('is not small for a full plan, whatever its tests: a full plan runs every stage', () => {
    const plan = { ...planFor([PIN_ANALYSIS_PY]), full: true };

    expect(plan.extraTests).toHaveLength(1);
    expect(isSmallPlan(plan)).toBe(false);
  });

  // The lane takes Prettier and the tooling syntax check, which a tooling plan
  // runs without type-check, but no other lint stage. This hand-made plan has a
  // test the lane would take, so only its stages keep it out.
  it('is not small when type-check and ESLint run, even with one non-spawn test', () => {
    const plan = {
      full: false,
      areas: ['scripts', 'tooling'],
      extraTests: [PLOT_PROMPTS_TEST],
      vitest: ['vitest'],
      paths: [],
      reason: '',
    };

    expect(stagesFor(plan)).toEqual([
      'type-check',
      'eslint',
      'prettier',
      'tooling-syntax',
      'vitest',
      'seal',
    ]);
    expect(isSmallPlan(plan)).toBe(false);
  });

  it('allows three test files', () => {
    expect(SMALL_MAX_TEST_FILES).toBe(3);
  });
});

describe('SPAWN_RULE_TESTS', () => {
  it('holds exactly the RULES tests that SPAWN_TEST_FILES or SCRIPTS_SPAWN_TEST_FILES list', () => {
    const spawnTests = new Set([
      ...SPAWN_TEST_FILES,
      ...SCRIPTS_SPAWN_TEST_FILES,
    ]);
    const ruleTests = new Set(RULES.flatMap((rule) => rule.tests));

    // Every entry is a RULES test, and a spawn test.
    for (const test of SPAWN_RULE_TESTS) {
      expect(ruleTests.has(test), `${test} is in no RULES row`).toBe(true);
      expect(spawnTests.has(test), `${test} is on no spawn list`).toBe(true);
    }
    // Every RULES test on either list is an entry.
    expect(SPAWN_RULE_TESTS).toEqual(
      sorted([...ruleTests].filter((test) => spawnTests.has(test))),
    );
  });

  it('is frozen and sorted, with no repeats', () => {
    expect(Object.isFrozen(SPAWN_RULE_TESTS)).toBe(true);
    expect(SPAWN_RULE_TESTS).toEqual(sorted(new Set(SPAWN_RULE_TESTS)));
  });
});

// Which gates the small lane takes, and as what. Spec:
// docs/superpowers/specs/2026-12-28-app-plans-small-lane-design.md, Design 1.
describe('laneKind', () => {
  const APP_TS = 'src/made-up.ts';
  const TOOLING_JS = '.claude/hooks/made-up.mjs';

  // Each row first checks the plan's areas and that it names `spawnTest`, so a
  // later change to RULES or the areas shows there, not as a wrong verdict.
  it.each([
    ['a full plan', ['package.json'], {}, ['global'], null, 'main'],
    [
      'a global path, off a branch',
      ['.gitattributes'],
      {},
      ['global'],
      null,
      'main',
    ],
    ['app with no test at all', ['public/icon.png'], {}, ['app'], null, 'app'],
    [
      'app with the build-file-set test',
      [APP_TS],
      {},
      ['app'],
      BUILD_FILE_SET_TEST,
      'app',
    ],
    [
      'app with another spawn test',
      ['api/_lib/bulk-upsert.ts'],
      {},
      ['app'],
      GREEK_NOPE_TEST,
      'main',
    ],
    [
      'app beside scripts, which it stays out of the lane for',
      [APP_TS, 'scripts/foo.mjs'],
      {},
      ['app', 'scripts'],
      null,
      'main',
    ],
    [
      'app beside tooling',
      [APP_TS, TOOLING_JS],
      {},
      ['app', 'tooling'],
      null,
      'app',
    ],
    ['tooling alone', [TOOLING_JS], {}, ['tooling'], null, 'small'],
    ['a small plan', [PIN_ANALYSIS_PY], {}, ['guarded'], null, 'small'],
    ['scripts', ['scripts/foo.mjs'], {}, ['scripts'], null, 'main'],
    [
      'a branch plan with app files',
      [APP_TS, '.gitattributes'],
      { onBranch: true },
      ['global', 'app'],
      null,
      'main',
    ],
    [
      'the same files off a branch, which make a full plan',
      [APP_TS, '.gitattributes'],
      { onBranch: false },
      ['global', 'app'],
      null,
      'main',
    ],
  ])('gives %s its kind', (_what, paths, options, areas, spawnTest, kind) => {
    const plan = planFor(paths, options);

    expect(plan.areas).toEqual(areas);
    if (spawnTest !== null) expect(plan.extraTests).toContain(spawnTest);
    expect(laneKind(plan)).toBe(kind);
  });

  // A branch plan is not full, so the areas alone would let a branch plan of
  // app files into the lane.
  it('keeps a branch plan out by its own field, not by its areas', () => {
    const plan = { ...planFor([APP_TS]), branch: true };

    expect(plan.full).toBe(false);
    expect(laneKind({ ...plan, branch: undefined })).toBe('app');
    expect(laneKind(plan)).toBe('main');
  });

  it('keeps a full plan out, whatever its areas', () => {
    const plan = planFor([APP_TS], { full: true });

    expect(plan.areas).toEqual(['app']);
    expect(laneKind(plan)).toBe('main');
  });
});

// What the lock told an app gate of the main lock, and where it goes then.
// Spec: the same, Design 2, and owner decisions 5 and 6.
describe('appRoute and mainHolderOf', () => {
  const holder = (told = {}) => ({
    pid: 7,
    worktree: 'F:/made-up',
    startedAt: 0,
    ...told,
  });

  it.each([
    ['a free main lock', { lock: {} }, 'free', 'hold'],
    ['a full gate', { holder: holder({ full: true }) }, 'full', 'lane'],
    [
      'a holder whose line says nothing of its plan',
      { holder: holder() },
      'no-full-field',
      'lane',
    ],
    [
      'a holder that does not say what it is',
      { holder: 'unknown' },
      'unknown',
      'lane',
    ],
    [
      'a branch gate, whose line says full: false too',
      { holder: holder({ full: false, branch: true }) },
      'branch',
      'lane',
    ],
    [
      'any other gate',
      { holder: holder({ full: false }) },
      'not-full',
      'queue',
    ],
    ['a holder that is leaving', { holder: 'gone' }, 'gone', 'queue'],
    ['a listen that failed', { error: new Error('made-up') }, 'error', 'queue'],
  ])('reads %s', (_what, result, told, route) => {
    expect(mainHolderOf(result)).toBe(told);
    expect(appRoute(result)).toBe(route);
  });
});

describe('laneOf', () => {
  const ID = '0123456789ab';
  const onWindows = (name) => `\\\\.\\pipe\\${name}`;
  const onLinux = (name) => `\0${name}`;
  const SMALL_LANE = {
    lane: 'small',
    label: 'small lane',
    holdCapMs: 5 * 60_000,
    env: { VITEST_MAX_WORKERS: '1' },
    capHint:
      'A small-lane gate should take seconds: a test hung, or isSmallPlan let through a plan that is not small. Report to the owner.',
    line: 'review-gate: running in the small lane: Vitest on 1 worker, 5 min hold cap',
  };
  const APP_LANE = {
    lane: 'app',
    label: 'small lane',
    holdCapMs: 8 * 60_000,
    env: { VITEST_MAX_WORKERS: '1' },
    capHint:
      'An app gate in the small lane moves to the main lock when its kill is confirmed.',
    line: 'review-gate: running in the small lane: app gate, Vitest on 1 worker, 8 min hold cap',
  };
  const MAIN_LANE = {
    lane: 'main',
    label: '',
    holdCapMs: 75 * 60_000,
    env: {},
    capHint: '',
    line: '',
  };

  it.each([
    [
      'the small lane, as Linux names it, for a small gate',
      onLinux,
      'strike-calc-review-gate-small-',
      'small',
      SMALL_LANE,
    ],
    [
      'the small lane, as Windows names it, for a small gate',
      onWindows,
      'strike-calc-review-gate-small-',
      'small',
      SMALL_LANE,
    ],
    [
      'the small lane, as Linux names it, for an app gate',
      onLinux,
      'strike-calc-review-gate-small-',
      'app',
      APP_LANE,
    ],
    [
      'the small lane, as Windows names it, for an app gate',
      onWindows,
      'strike-calc-review-gate-small-',
      'app',
      APP_LANE,
    ],
    [
      'the gate lock, as Linux names it',
      onLinux,
      'strike-calc-review-gate-',
      'main',
      MAIN_LANE,
    ],
    [
      'the gate lock, as Windows names it',
      onWindows,
      'strike-calc-review-gate-',
      'main',
      MAIN_LANE,
    ],
  ])('gives %s its lane', (_what, form, prefix, kind, lane) => {
    expect(laneOf(form(`${prefix}${ID}`), kind)).toEqual(lane);
  });

  it.each([['main'], ['queue'], [undefined]])(
    'throws for the small lane with the kind %s: the lane takes a small or an app gate',
    (kind) => {
      expect(() =>
        laneOf(onWindows(`strike-calc-review-gate-small-${ID}`), kind),
      ).toThrow(
        `gate-plan: the small lane takes a 'small' or an 'app' gate, not ${kind}`,
      );
    },
  );

  it.each([
    ['the worktree pipe', onWindows(`strike-calc-review-gate-wt-${ID}`)],
    [
      'the worktree pipe, as Linux names it',
      onLinux(`strike-calc-review-gate-wt-${ID}`),
    ],
    ['some other pipe', onWindows('something-else')],
    [
      'an id of 12 characters that is not hex',
      onWindows('strike-calc-review-gate-0123456789xy'),
    ],
    [
      'an id in capitals',
      onWindows('strike-calc-review-gate-small-0123456789AB'),
    ],
    [
      'an id one character short',
      onWindows('strike-calc-review-gate-0123456789a'),
    ],
    [
      'an id one character long',
      onWindows('strike-calc-review-gate-0123456789abc'),
    ],
    ['a name with no platform form', `strike-calc-review-gate-${ID}`],
  ])(
    'throws for %s, so no chain runs under a lane that was guessed',
    (_what, name) => {
      expect(() => laneOf(name, 'small')).toThrow(
        /is not the gate lock's pipe or the small lane's/,
      );
    },
  );

  it('shows a Linux name in its error without the NUL', () => {
    expect(() =>
      laneOf(onLinux(`strike-calc-review-gate-wt-${ID}`), 'small'),
    ).toThrow(
      `gate-plan: @strike-calc-review-gate-wt-${ID} is not the gate lock's pipe or the small lane's`,
    );
  });

  it('keeps the gate lock main whatever plan the gate now has, a plan that shrank to small under it included: it reads the lock held, not the plan', () => {
    // A gate that queued for the gate lock with a full plan, and planned again
    // under it to find only one guarded test left.
    expect(isSmallPlan(planFor([PIN_ANALYSIS_PY]))).toBe(true);

    // Nor does the kind it was queued as: the gate lock takes every kind, and
    // the main one is what its chain runs as.
    for (const kind of ['main', 'small', 'app']) {
      expect(laneOf(onWindows(`strike-calc-review-gate-${ID}`), kind)).toEqual(
        MAIN_LANE,
      );
    }
  });

  it.each([
    ['small', SMALL_LANE],
    ['app', APP_LANE],
  ])(
    'gives a lane of its own on every call for a %s gate, so a caller that changes one changes no other',
    (kind, lane) => {
      const name = onWindows(`strike-calc-review-gate-small-${ID}`);
      const first = laneOf(name, kind);
      first.env.EXTRA = 'x';

      expect(laneOf(name, kind)).toEqual(lane);
    },
  );
});

describe('shouldClearCaches', () => {
  it.each([
    ['--full', [], { full: true }, true],
    ['CI', [], { ci: true }, true],
    ['git failing', null, {}, true],
    ['package.json', ['package.json'], {}, true],
    [
      'a global path among scripts',
      ['scripts/a.mjs', 'vite.config.ts'],
      {},
      true,
    ],
    ['an unknown path', ['LICENSE'], {}, true],
    ['an unknown path among docs', ['README.md', 'LICENSE'], {}, true],
    // an app plan is not full, so it keeps the caches: their keys cover it
    ['an app path', ['api/x.ts'], {}, false],
    ['an app path with scripts', ['api/x.ts', 'scripts/a.mjs'], {}, false],
    ['an app path with --full', ['api/x.ts'], { full: true }, true],
    ['an app path with a global path', ['api/x.ts', 'package.json'], {}, true],
    ['a scripts path', ['scripts/a.mjs'], {}, false],
    ['a guarded path', ['nightly/src/main.py'], {}, false],
    ['a docs path', ['README.md'], {}, false],
    ['no changes', [], {}, false],
  ])('for %s is %s', (_label, paths, options, expected) => {
    expect(shouldClearCaches(planFor(paths, options))).toBe(expected);
  });
});

describe('chainFor', () => {
  const scriptsPlan = planFor(['scripts/a.mjs']);
  const guardedPlan = planFor(['nightly/src/constants.py']);
  const TOOLING_SYNTAX = 'node scripts/check-tooling-syntax.mjs';

  /** The ESLint and Prettier segments of the real review:steps. */
  function segmentOf(tool) {
    const match = new RegExp(`${tool} [^&]+?(?= &&)`).exec(REVIEW_STEPS);
    if (match === null) throw new Error(`no ${tool} segment in review:steps`);
    return match[0];
  }

  it('gives a full plan the real review:steps, verbatim', () => {
    for (const plan of [
      planFor(['package.json']),
      planFor([], { full: true }),
      planFor(null),
      planFor(['api/x.ts'], { full: true }),
      planFor(['api/x.ts', 'package.json']),
    ]) {
      expect(chainFor(plan, PACKAGE_JSON.scripts)).toBe(REVIEW_STEPS);
    }
  });

  it('builds the scripts chain from the real ESLint and Prettier segments', () => {
    const chain = chainFor(scriptsPlan, PACKAGE_JSON.scripts);
    const eslint = segmentOf('eslint');
    const prettier = segmentOf('prettier');
    expect(eslint).toContain('--cache');
    expect(prettier).toContain('--cache');
    expect(chain).toBe(
      [
        'node scripts/review-gate.mjs clear',
        'npm run type-check:scripts',
        eslint,
        prettier,
        MARKER_STEP,
        SCRIPTS_SELECT,
        'node scripts/review-gate.mjs seal',
      ].join(' && '),
    );
    expect(chain).not.toContain('vite build');
    expect(chain).not.toContain('--coverage');
    expect(chain).not.toContain('npm run type-check &&');
  });

  it('leaves the scripts tests of a scripts plan to gate-select: no folder filter and no vitest run', () => {
    for (const paths of [['scripts/a.mjs'], ['scripts/_lib/x.ts']]) {
      const chain = chainFor(planFor(paths), PACKAGE_JSON.scripts);
      // the ESLint and Prettier segments name no test folder of their own
      expect(chain, String(paths)).not.toContain('scripts/_lib/');
      expect(chain, String(paths)).not.toContain('vitest run');
      expect(chain, String(paths)).toContain(
        `${MARKER_STEP} && ${SCRIPTS_SELECT} && `,
      );
    }
  });

  it('builds a chain for a scripts plan that no rule names a test for', () => {
    const plan = planFor(['scripts/_lib/data.json']);

    expect(plan.extraTests).toEqual([]);
    const chain = chainFor(plan, PACKAGE_JSON.scripts);
    expect(chain.split(' && ').slice(-3)).toEqual([
      MARKER_STEP,
      SCRIPTS_SELECT,
      'node scripts/review-gate.mjs seal',
    ]);
  });

  it("a scripts plan's chain has no tooling syntax check", () => {
    // The step is in review:steps, so a chain that leaves it out chose to.
    expect(REVIEW_STEPS.split(' && ')).toContain(TOOLING_SYNTAX);
    expect(chainFor(scriptsPlan, PACKAGE_JSON.scripts)).not.toContain(
      TOOLING_SYNTAX,
    );
  });

  it('copies the segments from the scripts it is given, not from a constant', () => {
    const steps = [
      'node scripts/review-gate.mjs clear',
      'npm run type-check',
      'eslint . --max-warnings 0',
      'prettier --check "x/**"',
      'vite build',
      'vitest run --coverage',
      MARKER_STEP,
      `${SCRIPTS_RUN} --reporter=dot`,
      'node scripts/review-gate.mjs seal',
    ].join(' && ');

    expect(chainFor(scriptsPlan, { 'review:steps': steps })).toBe(
      [
        'node scripts/review-gate.mjs clear',
        'npm run type-check:scripts',
        'eslint . --max-warnings 0',
        'prettier --check "x/**"',
        MARKER_STEP,
        SCRIPTS_SELECT,
        'node scripts/review-gate.mjs seal',
      ].join(' && '),
    );
    // a guarded plan still copies the scripts segment, flags and all
    expect(chainFor(guardedPlan, { 'review:steps': steps })).toContain(
      `${SCRIPTS_RUN} --reporter=dot ${NIGHTLY_TEST}`,
    );
  });

  it('runs only the scripts run, behind its marker, for a guarded plan of scripts tests', () => {
    expect(chainFor(guardedPlan, PACKAGE_JSON.scripts)).toBe(
      `node scripts/review-gate.mjs clear && ${MARKER_STEP} && ${SCRIPTS_RUN} ${NIGHTLY_TEST} && node scripts/review-gate.mjs seal`,
    );
  });

  it('runs only the app run, with no marker, for a guarded plan of app tests', () => {
    const plan = planFor([CALENDAR_PY]);
    const chain = chainFor(plan, PACKAGE_JSON.scripts);

    expect(chain).toBe(
      `node scripts/review-gate.mjs clear && vitest run ${FOMC_TEST} && node scripts/review-gate.mjs seal`,
    );
    expect(chain).not.toContain('stage scripts-vitest');
    expect(chain).not.toContain('--config');
    expect(chain).not.toContain('--coverage');
  });

  it("builds the spec's example: ci.yml and calendar.py run the app test, then the scripts tests behind the marker", () => {
    const plan = planFor(['.github/workflows/ci.yml', CALENDAR_PY]);
    expect(chainFor(plan, PACKAGE_JSON.scripts)).toBe(
      [
        'node scripts/review-gate.mjs clear',
        `vitest run ${FOMC_TEST}`,
        MARKER_STEP,
        `${SCRIPTS_RUN} ${CI_SPLIT_TEST} ${DEPLOY_GATE_TEST}`,
        'node scripts/review-gate.mjs seal',
      ].join(' && '),
    );
  });

  it('needs no ESLint, Prettier or app segment for a guarded plan', () => {
    expect(
      chainFor(guardedPlan, {
        'review:steps': [
          'node scripts/review-gate.mjs clear',
          SCRIPTS_RUN,
        ].join(' && '),
      }),
    ).toBe(
      `node scripts/review-gate.mjs clear && ${MARKER_STEP} && ${SCRIPTS_RUN} ${NIGHTLY_TEST} && node scripts/review-gate.mjs seal`,
    );
  });

  it('needs no scripts segment when the plan runs no scripts tests', () => {
    expect(
      chainFor(planFor([CALENDAR_PY]), {
        'review:steps': 'node scripts/review-gate.mjs clear',
      }),
    ).toBe(
      `node scripts/review-gate.mjs clear && vitest run ${FOMC_TEST} && node scripts/review-gate.mjs seal`,
    );
  });

  // gate-select reads the rule tests from the plan record, so none of them
  // reaches the command line, the guarded file's included.
  it('leaves every scripts test of a plan that mixes scripts and guarded files to gate-select', () => {
    const plan = planFor(['scripts/a.mjs', 'nightly/src/constants.py']);
    const chain = chainFor(plan, PACKAGE_JSON.scripts);

    expect(plan.extraTests).toContain(NIGHTLY_TEST);
    expect(chain).toContain(`${MARKER_STEP} && ${SCRIPTS_SELECT} && `);
    expect(chain).not.toContain(NIGHTLY_TEST);
    expect(chain).toContain('npm run type-check:scripts');
  });

  it('runs the app run, then the marker and the scripts run, for a plan that has both', () => {
    const plan = planFor(['scripts/a.mjs', CALENDAR_PY]);

    expect(plan.vitest).toEqual(['vitest', 'scripts-vitest']);
    expect(chainFor(plan, PACKAGE_JSON.scripts)).toBe(
      [
        'node scripts/review-gate.mjs clear',
        'npm run type-check:scripts',
        segmentOf('eslint'),
        segmentOf('prettier'),
        `vitest run ${FOMC_TEST}`,
        MARKER_STEP,
        SCRIPTS_SELECT,
        'node scripts/review-gate.mjs seal',
      ].join(' && '),
    );
  });

  it('ignores the docs and python parts of a mixed plan', () => {
    const plan = planFor(['scripts/a.mjs', 'README.md', 'ml/a.py']);
    expect(chainFor(plan, PACKAGE_JSON.scripts)).toBe(
      chainFor(scriptsPlan, PACKAGE_JSON.scripts),
    );
  });

  it.each([
    ['eslint', 'prettier --write x'],
    ['prettier', 'eslint .'],
  ])('throws when review:steps has no %s step', (missing, other) => {
    const steps = `node scripts/review-gate.mjs clear && ${other} && vitest run`;
    expect(() => chainFor(scriptsPlan, { 'review:steps': steps })).toThrow(
      `review:steps has no ${missing} step`,
    );
  });

  it('does not take a tool name inside another segment for the tool', () => {
    const steps =
      'node scripts/review-gate.mjs clear && echo eslint . && echo prettier .';
    expect(() => chainFor(scriptsPlan, { 'review:steps': steps })).toThrow(
      'review:steps has no eslint step',
    );
  });

  // A gate on GitHub formats here first, because its workflow only checks.
  it('gives the Prettier step of the full chain on its own', () => {
    const step = formatStep(PACKAGE_JSON.scripts);

    expect(step).toMatch(/^prettier --write /);
    expect(REVIEW_STEPS.split(' && ')).toContain(step);
    expect(() => formatStep({ 'review:steps': 'eslint .' })).toThrow(
      'review:steps has no prettier step',
    );
  });

  describe('when review:steps has no scripts Vitest segment', () => {
    // The app run's `vitest run --coverage` is a Vitest segment too, and the
    // one a partial plan must not take for the scripts run.
    const NO_SCRIPTS_RUN = [
      'node scripts/review-gate.mjs clear',
      'npm run type-check',
      'eslint .',
      'prettier --write x',
      'vitest run --coverage',
      'node scripts/review-gate.mjs seal',
    ].join(' && ');

    it('throws for a guarded plan of scripts tests', () => {
      expect(() =>
        chainFor(guardedPlan, { 'review:steps': NO_SCRIPTS_RUN }),
      ).toThrow('review:steps has no scripts Vitest segment');
    });

    it('builds the chain of a scripts plan, which copies no segment for it', () => {
      expect(
        chainFor(scriptsPlan, { 'review:steps': NO_SCRIPTS_RUN }),
      ).toContain(`${MARKER_STEP} && ${SCRIPTS_SELECT} && `);
    });

    it('does not take a segment that only mentions the config for the scripts run', () => {
      const steps = `${NO_SCRIPTS_RUN} && echo --config vitest.scripts.config.ts`;
      expect(() => chainFor(guardedPlan, { 'review:steps': steps })).toThrow(
        'review:steps has no scripts Vitest segment',
      );
    });

    it('does not take the app run for it, though it is also a vitest segment', () => {
      const steps = `${NO_SCRIPTS_RUN} && vitest run --config vitest.shard.config.ts`;
      expect(() => chainFor(guardedPlan, { 'review:steps': steps })).toThrow(
        'review:steps has no scripts Vitest segment',
      );
    });
  });

  describe('an app plan', () => {
    const GATE_SELECT = 'node scripts/gate-select.mjs';
    const SEAL = 'node scripts/review-gate.mjs seal';
    const VITE_BUILD = 'vite build';
    const BUILD_OUTPUT = 'node scripts/check-build-output.mjs';

    /** The chain up to the app stage's step, and the steps after it. */
    const appHead = () => [
      'node scripts/review-gate.mjs clear',
      'npm run type-check',
      segmentOf('eslint'),
      segmentOf('prettier'),
      TOOLING_SYNTAX,
      VITE_BUILD,
      BUILD_OUTPUT,
      `${GATE_SELECT} vitest`,
      MARKER_STEP,
    ];
    const appChain = () =>
      [...appHead(), `${GATE_SELECT} scripts-vitest`, SEAL].join(' && ');

    it('the app chain runs the tooling syntax check right after Prettier', () => {
      const steps = chainFor(planFor(['api/x.ts']), PACKAGE_JSON.scripts).split(
        ' && ',
      );

      expect(steps[steps.indexOf(segmentOf('prettier')) + 1]).toBe(
        TOOLING_SYNTAX,
      );
      expect(steps.filter((step) => step === TOOLING_SYNTAX)).toHaveLength(1);
    });

    it('copies vite build, the build-output check, the tooling syntax check and the type-check from a review:steps that has them as segments', () => {
      // The expected chain above names all four, so they must be whole segments.
      expect(REVIEW_STEPS.split(' && ')).toContain(TOOLING_SYNTAX);
      expect(REVIEW_STEPS.split(' && ')).toContain(VITE_BUILD);
      expect(REVIEW_STEPS.split(' && ')).toContain(BUILD_OUTPUT);
      expect(REVIEW_STEPS.split(' && ')).toContain('npm run type-check');
    });

    it('copies the type-check from the scripts it is given, not from a constant', () => {
      const steps = REVIEW_STEPS.replace(
        'npm run type-check',
        'npm run type-check -- --pretty false',
      );
      expect(steps).not.toBe(REVIEW_STEPS);
      expect(
        chainFor(planFor(['api/x.ts']), { 'review:steps': steps }).split(
          ' && ',
        )[1],
      ).toBe('npm run type-check -- --pretty false');
    });

    it('does not take type-check:scripts for the type-check', () => {
      const steps = REVIEW_STEPS.split(' && ')
        .map((part) =>
          part === 'npm run type-check' ? 'npm run type-check:scripts' : part,
        )
        .join(' && ');
      expect(steps).not.toBe(REVIEW_STEPS);
      expect(() =>
        chainFor(planFor(['api/x.ts']), { 'review:steps': steps }),
      ).toThrow('review:steps has no npm run type-check step');
    });

    it('type-checks all three projects, lints, builds, then runs gate-select once per Vitest config', () => {
      const chain = chainFor(planFor(['api/x.ts']), PACKAGE_JSON.scripts);

      expect(chain).toBe(appChain());
      const steps = chain.split(' && ');
      // `npm run type-check` and not `type-check:scripts`, which is only the
      // scripts project
      expect(steps[1]).toBe('npm run type-check');
      expect(steps.filter((s) => s.startsWith(GATE_SELECT))).toEqual([
        `${GATE_SELECT} vitest`,
        `${GATE_SELECT} scripts-vitest`,
      ]);
    });

    it('gives an app+docs plan that chain, with no vitest run and no coverage floor step', () => {
      const chain = chainFor(
        planFor(['api/x.ts', 'README.md']),
        PACKAGE_JSON.scripts,
      );

      expect(chain).toBe(appChain());
      expect(chain).not.toContain('vitest run');
      expect(chain).not.toContain('check-coverage-floor');
      expect(chain).not.toContain('--coverage');
      expect(chain).not.toContain('type-check:scripts');
    });

    it('opens the scripts zone with the marker between the two gate-select steps', () => {
      const steps = chainFor(
        planFor(['src/utils/x.ts']),
        PACKAGE_JSON.scripts,
      ).split(' && ');

      expect(steps.slice(-3)).toEqual([
        MARKER_STEP,
        `${GATE_SELECT} scripts-vitest`,
        SEAL,
      ]);
      expect(steps.indexOf(`${GATE_SELECT} vitest`)).toBe(
        steps.indexOf(MARKER_STEP) - 1,
      );
    });

    it('copies the cached ESLint and Prettier segments of review:steps, flags and all', () => {
      expect(segmentOf('eslint')).toContain('--cache');
      expect(segmentOf('prettier')).toContain('--cache');
      const steps = chainFor(planFor(['api/x.ts']), PACKAGE_JSON.scripts).split(
        ' && ',
      );
      expect(steps[2]).toBe(segmentOf('eslint'));
      expect(steps[3]).toBe(segmentOf('prettier'));
    });

    it('gives an app+scripts plan the app chain, with gate-select for both Vitest configs', () => {
      const plan = planFor(['api/x.ts', 'scripts/a.mjs']);
      const chain = chainFor(plan, PACKAGE_JSON.scripts);

      expect(plan.areas).toEqual(['app', 'scripts']);
      expect(chain).toBe(appChain());
      expect(chain).toContain(`${GATE_SELECT} vitest`);
      expect(chain).toContain(`${GATE_SELECT} scripts-vitest`);
      expect(chain).not.toContain('vitest run');
    });

    it('gives an app+guarded plan the app+docs chain: each gate-select step takes its own tests from the plan record', () => {
      // The guarded rules name one api/__tests__ test (fomc-schedule) and one
      // scripts/_lib test (nightly-push-window); neither reaches the chain.
      const plan = planFor([
        'api/x.ts',
        CALENDAR_PY,
        'nightly/src/constants.py',
      ]);

      expect(plan.areas).toEqual(['guarded', 'app']);
      expect(plan.extraTests).toContain(FOMC_TEST);
      expect(plan.extraTests).toContain(NIGHTLY_TEST);
      const chain = chainFor(plan, PACKAGE_JSON.scripts);
      expect(chain).toBe(appChain());
      expect(chain).not.toContain(FOMC_TEST);
      expect(chain).not.toContain(NIGHTLY_TEST);
    });

    it('does not apply the empty-stage or stage-mismatch checks: its vitest field is fixed and gate-select may have no rule tests', () => {
      for (const [extraTests, vitest] of [
        [[], []],
        [[], ['vitest', 'scripts-vitest']],
        [[FOMC_TEST], ['scripts-vitest']],
        [['scripts/_lib/x.test.mjs'], ['vitest']],
      ]) {
        const plan = {
          full: false,
          areas: ['app'],
          paths: ['api/x.ts'],
          extraTests,
          vitest,
          reason: '',
        };
        expect(chainFor(plan, PACKAGE_JSON.scripts), String(vitest)).toBe(
          appChain(),
        );
      }
    });

    it.each([
      ['npm run type-check', 'npm run type-check'],
      ['eslint', 'eslint'],
      ['prettier', 'prettier'],
      ['node scripts/check-tooling-syntax.mjs', TOOLING_SYNTAX],
      ['vite build', VITE_BUILD],
      ['node scripts/check-build-output.mjs', BUILD_OUTPUT],
    ])('throws when review:steps has no %s step', (missing, segment) => {
      const steps = REVIEW_STEPS.split(' && ')
        .filter((part) => part !== segment && !part.startsWith(`${segment} `))
        .join(' && ');
      expect(steps).not.toBe(REVIEW_STEPS);
      expect(() =>
        chainFor(planFor(['api/x.ts']), { 'review:steps': steps }),
      ).toThrow(`review:steps has no ${missing} step`);
    });

    it('needs no scripts segment in review:steps, with scripts paths or without', () => {
      const steps = REVIEW_STEPS.split(' && ')
        .filter((part) => !part.includes('--config vitest.scripts.config.ts'))
        .join(' && ');
      expect(steps).not.toBe(REVIEW_STEPS);
      for (const paths of [['api/x.ts'], ['api/x.ts', 'scripts/a.mjs']]) {
        expect(
          chainFor(planFor(paths), { 'review:steps': steps }),
          String(paths),
        ).toBe(appChain());
      }
    });
  });

  it.each([
    ['a full plan', planFor(['package.json'])],
    ['a scripts plan', scriptsPlan],
    ['an app plan', planFor(['api/x.ts'])],
  ])('throws for %s when review:steps is missing', (_label, plan) => {
    expect(() => chainFor(plan, {})).toThrow(
      'review:steps is missing from the package.json scripts',
    );
    expect(() => chainFor(plan, { 'review:steps': '' })).toThrow(
      'review:steps is missing from the package.json scripts',
    );
  });

  it('refuses a vitest stage with no tests: a bare vitest run is the whole suite', () => {
    // Hand-made plans with no tests and no Vitest stage: not "nothing to
    // check", since their areas are sealed ones, so the chain must refuse.
    const guardedNoTests = {
      full: false,
      areas: ['guarded'],
      paths: ['nightly/src/constants.py'],
      extraTests: [],
      vitest: [],
    };
    expect(() => chainFor(guardedNoTests, PACKAGE_JSON.scripts)).toThrow(
      'a vitest stage with no tests would run the whole suite',
    );
    const scriptsNoTests = {
      full: false,
      areas: ['scripts'],
      paths: ['scripts/a.mjs'],
      extraTests: [],
      vitest: [],
    };
    expect(() => chainFor(scriptsNoTests, PACKAGE_JSON.scripts)).toThrow(
      'a vitest stage with no tests would run the whole suite',
    );
  });

  it('refuses a Vitest stage whose tests the plan does not list', () => {
    const plan = {
      full: false,
      areas: ['guarded'],
      paths: ['nightly/src/constants.py'],
      extraTests: [FOMC_TEST],
      vitest: ['scripts-vitest'],
    };
    expect(() => chainFor(plan, PACKAGE_JSON.scripts)).toThrow(
      'a vitest stage with no tests would run the whole suite',
    );
  });

  // The other direction: a test whose Vitest stage the plan does not name would
  // be dropped from the chain, and the plan sealed with that test never run. A
  // `scripts` plan needs the scripts stage whether a rule names a test for it or
  // not.
  it.each([
    [
      'a scripts path next to an app test, with only the app stage named',
      ['scripts/a.mjs', CALENDAR_PY],
      ['vitest'],
    ],
    [
      'a scripts path next to an app test, with only the scripts stage named',
      ['scripts/a.mjs', CALENDAR_PY],
      ['scripts-vitest'],
    ],
    [
      'a scripts path no rule names, with only the app stage named',
      ['scripts/_lib/data.json', CALENDAR_PY],
      ['vitest'],
    ],
  ])('refuses %s', (_what, paths, vitest) => {
    const plan = { ...planFor(paths), vitest };
    expect(() => chainFor(plan, PACKAGE_JSON.scripts)).toThrow(
      'the plan lists Vitest stages that differ from the ones its tests need',
    );
  });

  it.each([
    ['docs only', ['README.md']],
    ['python only', ['ml/a.py']],
    ['none only', ['.github/dependabot.yml']],
    ['no changes', []],
  ])('refuses to build a chain for %s: run never does', (_label, paths) => {
    expect(() => chainFor(planFor(paths), PACKAGE_JSON.scripts)).toThrow(
      'nothing to check',
    );
  });
});

// The Claude Code tooling has an area of its own: Prettier, the syntax check
// and the seal, in the small lane. Spec:
// docs/superpowers/specs/2026-12-28-hooks-gate-area-design.md.
describe('a plan with tooling paths', () => {
  const HOOK = '.claude/hooks/no-verify-guard.sh';
  const CLEAR = 'node scripts/review-gate.mjs clear';
  const SEAL = 'node scripts/review-gate.mjs seal';
  const SYNTAX = 'node scripts/check-tooling-syntax.mjs';
  const segments = REVIEW_STEPS.split(' && ');
  const PRETTIER = segments.find((part) => part.startsWith('prettier '));
  const ESLINT = segments.find((part) => part.startsWith('eslint '));
  const TOOLING_STAGES = ['prettier', 'tooling-syntax', 'seal'];
  const TOOLING_CHAIN = [CLEAR, PRETTIER, SYNTAX, SEAL].join(' && ');
  const chainOf = (plan) => chainFor(plan, PACKAGE_JSON.scripts);

  it('only tooling paths', () => {
    const plan = planFor([
      HOOK,
      '.claude/settings.json',
      '.claude/scripts/watch-agent.mjs',
    ]);

    expect(plan).toMatchObject({
      full: false,
      areas: ['tooling'],
      extraTests: [],
      vitest: [],
    });
    expect(stagesFor(plan)).toEqual(TOOLING_STAGES);
    expect(isSmallPlan(plan)).toBe(true);
    expect(isNothingToCheck(plan)).toBe(false);
    // the real Prettier segment of review:steps, cache flags and all
    expect(PRETTIER).toContain('--cache');
    expect(chainOf(plan)).toBe(TOOLING_CHAIN);
  });

  it('tooling plus scripts/README.md', () => {
    const plan = planFor([HOOK, 'scripts/README.md']);

    expect(plan.areas).toEqual(['guarded', 'tooling']);
    expect(plan.extraTests).toEqual([PRIVATE_HOOK_TEST]);
    // its RULES test starts child processes, so the lane takes neither
    expect(SPAWN_RULE_TESTS).toContain(PRIVATE_HOOK_TEST);
    expect(isSmallPlan(plan)).toBe(false);
    expect(stagesFor(plan)).toEqual([
      'prettier',
      'tooling-syntax',
      'scripts-vitest',
      'seal',
    ]);
    expect(chainOf(plan)).toBe(
      [
        CLEAR,
        PRETTIER,
        SYNTAX,
        MARKER_STEP,
        `${SCRIPTS_RUN} ${PRIVATE_HOOK_TEST}`,
        SEAL,
      ].join(' && '),
    );
  });

  it('tooling plus a scripts/ file', () => {
    const plan = planFor([HOOK, 'scripts/a.mjs']);

    expect(plan.areas).toEqual(['scripts', 'tooling']);
    expect(stagesFor(plan)).toEqual([
      'type-check',
      'eslint',
      'prettier',
      'tooling-syntax',
      'scripts-vitest',
      'seal',
    ]);
    expect(isSmallPlan(plan)).toBe(false);
    // one Prettier segment, not two, then the syntax check
    expect(chainOf(plan).split(' && ')).toEqual([
      CLEAR,
      'npm run type-check:scripts',
      ESLINT,
      PRETTIER,
      SYNTAX,
      MARKER_STEP,
      SCRIPTS_SELECT,
      SEAL,
    ]);
  });

  it('tooling plus a src/ file', () => {
    const plan = planFor([HOOK, 'src/utils/x.ts']);

    expect(plan.areas).toEqual(['app', 'tooling']);
    expect(stagesFor(plan)).toEqual(ALL_STAGES);
    expect(isSmallPlan(plan)).toBe(false);
    // the app chain, which runs the check after Prettier
    expect(chainOf(plan)).toBe(chainOf(planFor(['src/utils/x.ts'])));
    const steps = chainOf(plan).split(' && ');
    expect(steps.indexOf(SYNTAX)).toBe(steps.indexOf(PRETTIER) + 1);
    expect(steps).toContain('node scripts/gate-select.mjs vitest');
  });

  it('tooling plus package.json', () => {
    const plan = planFor([HOOK, 'package.json']);

    expect(plan.full).toBe(true);
    expect(isSmallPlan(plan)).toBe(false);
    expect(chainOf(plan)).toBe(REVIEW_STEPS);
  });

  it('tooling plus docs and python paths', () => {
    const plan = planFor([HOOK, 'README.md', 'ml/a.py']);

    expect(plan.areas).toEqual(['docs', 'tooling', 'python']);
    expect(stagesFor(plan)).toEqual(TOOLING_STAGES);
    expect(isSmallPlan(plan)).toBe(true);
    expect(chainOf(plan)).toBe(TOOLING_CHAIN);
  });

  it('runs a Vitest stage after the syntax check, and stays small with one non-spawn test', () => {
    const plan = planFor([HOOK, PIN_ANALYSIS_PY]);

    expect(stagesFor(plan)).toEqual([
      'prettier',
      'tooling-syntax',
      'vitest',
      'seal',
    ]);
    expect(isSmallPlan(plan)).toBe(true);
    expect(chainOf(plan)).toBe(
      [CLEAR, PRETTIER, SYNTAX, `vitest run ${PLOT_PROMPTS_TEST}`, SEAL].join(
        ' && ',
      ),
    );
  });

  it('copies its two segments from the scripts it is given, not from a constant', () => {
    const steps = `prettier --check "x/**" && ${SYNTAX} --quiet`;

    expect(chainFor(planFor([HOOK]), { 'review:steps': steps })).toBe(
      [CLEAR, 'prettier --check "x/**"', `${SYNTAX} --quiet`, SEAL].join(
        ' && ',
      ),
    );
  });

  it.each([
    ['prettier', PRETTIER],
    [SYNTAX, SYNTAX],
  ])('throws when review:steps has no %s step', (missing, segment) => {
    const steps = segments.filter((part) => part !== segment).join(' && ');

    expect(steps).not.toBe(REVIEW_STEPS);
    expect(() => chainFor(planFor([HOOK]), { 'review:steps': steps })).toThrow(
      `review:steps has no ${missing} step`,
    );
  });

  it('names the plan `tooling`, with no brackets, and reads that line back', () => {
    const line = formatPlanLine(planFor([HOOK]), { mergeBase: '66d0aaf68' });

    expect(line).toBe(
      'review-gate: plan tooling, 1 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
    );
    expect(parsePlanLine(line)).toEqual({
      full: false,
      areas: ['tooling'],
      vitest: [],
    });
  });
});

describe('formatPlanLine and parsePlanLine', () => {
  const MERGE_BASE = '66d0aaf68';

  it('prints the exact nothing-to-check line', () => {
    expect(NOTHING_TO_CHECK).toBe(
      'review-gate: nothing to check for this plan; --full runs everything',
    );
  });

  it('prints areas, the Vitest stages in brackets, the file count and the merge-base', () => {
    const plan = planFor(['scripts/a.mjs', 'scripts/b.mjs', 'README.md']);
    expect(formatPlanLine(plan, { mergeBase: MERGE_BASE })).toBe(
      'review-gate: plan scripts+docs [scripts-vitest], 3 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
    );
  });

  it('cuts a full merge-base to nine characters', () => {
    const plan = planFor(['scripts/a.mjs']);
    expect(
      formatPlanLine(plan, {
        mergeBase: '66d0aaf68c1e2b34f5a6978d0e1f2a3b4c5d6e7f',
      }),
    ).toBe(
      'review-gate: plan scripts [scripts-vitest], 1 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
    );
  });

  it.each([
    [
      'both Vitest stages, joined by +',
      ['scripts/a.mjs', CALENDAR_PY],
      'guarded+scripts [vitest+scripts-vitest]',
    ],
    ['the app stage alone', [CALENDAR_PY], 'guarded [vitest]'],
    [
      'the scripts stage alone',
      ['nightly/src/constants.py'],
      'guarded [scripts-vitest]',
    ],
    [
      'both stages for an app plan',
      ['api/x.ts'],
      'app [vitest+scripts-vitest]',
    ],
    [
      'both stages for an app plan beside docs',
      ['api/x.ts', 'README.md'],
      'app+docs [vitest+scripts-vitest]',
    ],
    [
      'both stages for an app plan beside a guarded path',
      ['api/x.ts', CALENDAR_PY],
      'guarded+app [vitest+scripts-vitest]',
    ],
    [
      'both stages for an app plan beside scripts',
      ['api/x.ts', 'scripts/a.mjs'],
      'app+scripts [vitest+scripts-vitest]',
    ],
  ])('prints %s in the brackets', (_what, paths, head) => {
    expect(formatPlanLine(planFor(paths), { mergeBase: MERGE_BASE })).toBe(
      `review-gate: plan ${head}, ${paths.length} changed files since origin/main (merge-base 66d0aaf68); --full runs everything`,
    );
  });

  it.each([
    ['a full plan', ['package.json', CALENDAR_PY], 'full'],
    ['a docs plan', ['README.md'], 'docs'],
    ['a plan with no changes', [], 'nothing'],
    ['a python plan', ['ml/a.py'], 'python'],
  ])('prints no brackets for %s', (_what, paths, label) => {
    const line = formatPlanLine(planFor(paths), { mergeBase: MERGE_BASE });
    expect(line).toMatch(new RegExp(`^review-gate: plan ${label}, `));
    expect(line).not.toContain('[');
  });

  it('prints no brackets for a plan with no Vitest stage, whatever its areas', () => {
    const plan = { ...planFor(['scripts/a.mjs']), vitest: [] };
    expect(formatPlanLine(plan, { mergeBase: MERGE_BASE })).toBe(
      'review-gate: plan scripts, 1 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
    );
  });

  it('prints full for a plan made full by a path', () => {
    expect(
      formatPlanLine(planFor(['package.json', 'api/x.ts']), {
        mergeBase: MERGE_BASE,
      }),
    ).toBe(
      'review-gate: plan full, 2 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
    );
  });

  it.each([
    ['CI', ['README.md'], { ci: true }, 'CI'],
    ['--full', [], { full: true }, '--full'],
    ['a git failure', null, {}, 'git could not list the changes'],
  ])(
    'prints the reason, not a merge-base, for %s',
    (_l, paths, options, reason) => {
      expect(
        formatPlanLine(planFor(paths, options), { mergeBase: MERGE_BASE }),
      ).toBe(`review-gate: plan full, ${reason}; --full runs everything`);
      expect(formatPlanLine(planFor(paths, options), { mergeBase: null })).toBe(
        `review-gate: plan full, ${reason}; --full runs everything`,
      );
    },
  );

  it('prints "nothing" for a plan with no areas', () => {
    expect(formatPlanLine(planFor([]), { mergeBase: MERGE_BASE })).toBe(
      'review-gate: plan nothing, 0 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
    );
  });

  it('leaves the merge-base out when a plan with no reason has none', () => {
    expect(formatPlanLine(planFor(['README.md']), { mergeBase: null })).toBe(
      'review-gate: plan docs, 1 changed files since origin/main; --full runs everything',
    );
  });

  it('parses the example line from the spec, brackets and all', () => {
    expect(
      parsePlanLine(
        'review-gate: plan scripts+docs [scripts-vitest], 3 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
      ),
    ).toEqual({
      full: false,
      areas: ['scripts', 'docs'],
      vitest: ['scripts-vitest'],
    });
  });

  it('parses a full plan line, which names no areas and no Vitest stage', () => {
    expect(
      parsePlanLine('review-gate: plan full, CI; --full runs everything'),
    ).toEqual({ full: true, areas: [], vitest: [] });
    expect(
      parsePlanLine(
        'review-gate: plan full, 2 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
      ),
    ).toEqual({ full: true, areas: [], vitest: [] });
  });

  it('parses a plan with no areas', () => {
    expect(
      parsePlanLine(
        'review-gate: plan nothing, 0 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
      ),
    ).toEqual({ full: false, areas: [], vitest: [] });
  });

  it.each([
    ['one stage', 'guarded [vitest]', ['guarded'], ['vitest']],
    [
      'the scripts stage',
      'guarded [scripts-vitest]',
      ['guarded'],
      ['scripts-vitest'],
    ],
    [
      'both, in stage order',
      'guarded+scripts [vitest+scripts-vitest]',
      ['guarded', 'scripts'],
      ['vitest', 'scripts-vitest'],
    ],
    // the builder never writes this, but a line read back is put in stage order
    [
      'both, written in the wrong order',
      'guarded+scripts [scripts-vitest+vitest]',
      ['guarded', 'scripts'],
      ['vitest', 'scripts-vitest'],
    ],
    [
      'a stage named twice',
      'scripts [scripts-vitest+scripts-vitest]',
      ['scripts'],
      ['scripts-vitest'],
    ],
    [
      'both stages on an app plan',
      'app [vitest+scripts-vitest]',
      ['app'],
      ['vitest', 'scripts-vitest'],
    ],
    [
      'both stages on an app plan beside docs',
      'app+docs [vitest+scripts-vitest]',
      ['app', 'docs'],
      ['vitest', 'scripts-vitest'],
    ],
    [
      'both stages on an app plan beside a guarded path',
      'guarded+app [vitest+scripts-vitest]',
      ['guarded', 'app'],
      ['vitest', 'scripts-vitest'],
    ],
    // the builder gives an app plan both, but the line is read as it names them
    ['one stage on an app plan', 'app [vitest]', ['app'], ['vitest']],
  ])('reads the brackets of a plan line: %s', (_what, head, areas, vitest) => {
    expect(
      parsePlanLine(
        `review-gate: plan ${head}, 2 changed files since origin/main`,
      ),
    ).toEqual({ full: false, areas, vitest });
  });

  it.each([
    ['docs', ['docs']],
    ['python+none', ['python', 'none']],
  ])(
    'reads a %s line with no brackets as a plan with no Vitest stage',
    (head, areas) => {
      expect(
        parsePlanLine(
          `review-gate: plan ${head}, 2 changed files since origin/main`,
        ),
      ).toEqual({ full: false, areas, vitest: [] });
    },
  );

  // No gate ever printed an `app` label without brackets: an `app` path made
  // the plan full until this gate, and this gate's `app` plan always has them.
  // So it is not the pre-split form `scripts` and `guarded` have, which reads
  // as a plan with the app Vitest stage; it is no plan line.
  it.each([
    ['app'],
    ['app+docs'],
    ['guarded+app'],
    ['app+scripts'],
    ['guarded+app+scripts+docs'],
    ['global+app'],
  ])('reads the %s line with no brackets as no plan line', (head) => {
    expect(
      parsePlanLine(
        `review-gate: plan ${head}, 2 changed files since origin/main`,
      ),
    ).toBeNull();
  });

  // A `scripts` or `guarded` plan always has tests, so its line always has
  // brackets: one without them is from a gate that ran those tests in the app
  // run (the pre-split layout). It reads as that gate's own plan, one app
  // Vitest run, so a failing scripts test lands in a stage the plan runs, and
  // the stages that gate never ran stay skipped.
  it.each([
    ['scripts', ['scripts']],
    ['guarded', ['guarded']],
    ['scripts+docs', ['scripts', 'docs']],
    ['guarded+python+none', ['guarded', 'python', 'none']],
    ['guarded+scripts', ['guarded', 'scripts']],
  ])(
    'reads an old-format %s line, with no brackets, as a plan with the app Vitest stage',
    (head, areas) => {
      expect(
        parsePlanLine(
          `review-gate: plan ${head}, 1 changed files since origin/main`,
        ),
      ).toEqual({ full: false, areas, vitest: ['vitest'] });
    },
  );

  // What those stages are: the old SCRIPTS_STAGES and GUARDED_STAGES, which a
  // gate before the split ran. Nothing after the app run but the seal, and no
  // scripts tests stage, since they ran inside the app run.
  it.each([
    ['scripts', ['type-check', 'eslint', 'prettier', 'vitest', 'seal']],
    ['scripts+docs', ['type-check', 'eslint', 'prettier', 'vitest', 'seal']],
    ['guarded', ['vitest', 'seal']],
    ['guarded+python+none', ['vitest', 'seal']],
    ['guarded+scripts', ['type-check', 'eslint', 'prettier', 'vitest', 'seal']],
  ])('runs the pre-split stages for an old-format %s line', (head, stages) => {
    const parsed = parsePlanLine(
      `review-gate: plan ${head}, 1 changed files since origin/main`,
    );
    expect(stagesFor(parsed)).toEqual(stages);
  });

  it('reads an old-format line the same with the npm : prefix', () => {
    expect(
      parsePlanLine(
        'npm : review-gate: plan scripts, 1 changed files since origin/main',
      ),
    ).toEqual({ full: false, areas: ['scripts'], vitest: ['vitest'] });
  });

  it.each([
    ['a stage that is not a Vitest stage', 'scripts [eslint]'],
    ['an id that is not a stage', 'scripts [vitest+bogus]'],
    ['brackets after full', 'full [vitest]'],
    ['brackets after nothing', 'nothing [scripts-vitest]'],
    ['empty brackets', 'scripts []'],
    ['a trailing plus', 'scripts [vitest+]'],
    ['a leading plus', 'scripts [+vitest]'],
    ['a doubled plus', 'scripts [vitest++scripts-vitest]'],
    ['an unclosed bracket', 'scripts [vitest'],
    ['text after the bracket', 'scripts [vitest]x'],
    ['an unknown area', 'bogus [vitest]'],
    ['an uppercase id', 'scripts [Vitest]'],
    // A plan runs a Vitest stage only for a scripts, guarded or app area, so
    // brackets on a label with none of them are not from this gate.
    ['brackets on docs, which has no tests', 'docs [vitest]'],
    ['brackets on python, which has no tests', 'python [scripts-vitest]'],
    ['brackets on none, which has no tests', 'none [vitest+scripts-vitest]'],
    ['brackets on several untested areas', 'docs+python [vitest]'],
    ['brackets on tooling, which has no tests', 'tooling [vitest]'],
    [
      'an app label with an id that is not a Vitest stage',
      'app [vitest+eslint]',
    ],
    ['empty brackets on an app label', 'app []'],
  ])('reads %s as no plan line', (_what, head) => {
    expect(
      parsePlanLine(
        `review-gate: plan ${head}, 1 changed files since origin/main`,
      ),
    ).toBeNull();
  });

  it('accepts the npm : prefix PowerShell puts on a stderr line', () => {
    expect(
      parsePlanLine(
        'npm : review-gate: plan app+docs [vitest+scripts-vitest], 4 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
      ),
    ).toEqual({
      full: false,
      areas: ['app', 'docs'],
      vitest: ['vitest', 'scripts-vitest'],
    });
    expect(
      parsePlanLine(
        'npm : review-gate: plan full, --full; --full runs everything',
      ),
    ).toEqual({ full: true, areas: [], vitest: [] });
    expect(
      parsePlanLine(
        'npm : review-gate: plan guarded [vitest], 1 changed files since origin/main',
      ),
    ).toEqual({ full: false, areas: ['guarded'], vitest: ['vitest'] });
  });

  it.each([
    [''],
    ['review-gate: nothing to check for this plan; --full runs everything'],
    ['review-gate: waiting for the gate in x (pid 1, running 2 min)'],
    ['plan full, CI; --full runs everything'],
    ['review-gate: plan'],
    ['review-gate: plan full'],
    ['review-gate: plan , 3 changed files'],
    ['review-gate: plan bogus, 3 changed files'],
    ['review-gate: plan scripts+bogus, 3 changed files'],
    ['review-gate: plan scripts++docs, 3 changed files'],
    ['review-gate: plan unknown, 3 changed files'],
    ['some other line review-gate: plan full, CI'],
    ['npm : something else : review-gate: plan full, CI'],
  ])('reads %j as no plan line', (line) => {
    expect(parsePlanLine(line)).toBeNull();
  });

  it('round-trips every plan the builder makes', () => {
    const cases = [
      [[], {}],
      [['README.md'], {}],
      [['scripts/a.mjs', 'README.md'], {}],
      [['nightly/src/main.py', 'ml/a.py', '.github/dependabot.yml'], {}],
      [['nightly/src/constants.py'], {}],
      [[CALENDAR_PY], {}],
      [['.github/workflows/ci.yml', CALENDAR_PY], {}],
      [['scripts/a.mjs', CALENDAR_PY, 'README.md'], {}],
      [['api/x.ts'], {}],
      [['api/x.ts', 'README.md'], {}],
      [['api/x.ts', CALENDAR_PY], {}],
      [['api/x.ts', 'scripts/a.mjs', 'ml/a.py'], {}],
      [['public/x.json'], {}],
      [['api/x.ts'], { full: true }],
      [['package.json'], {}],
      [['package.json', CALENDAR_PY], {}],
      [['LICENSE'], {}],
      [null, {}],
      [['README.md'], { full: true }],
      [['README.md'], { ci: true }],
      [['.claude/hooks/a.sh'], {}],
      [['.claude/hooks/a.sh', 'scripts/a.mjs'], {}],
    ];
    for (const [paths, options] of cases) {
      const plan = planFor(paths, options);
      const parsed = parsePlanLine(
        formatPlanLine(plan, { mergeBase: MERGE_BASE }),
      );
      expect(parsed, JSON.stringify([paths, options])).toEqual({
        full: plan.full,
        areas: plan.full ? [] : plan.areas,
        vitest: plan.full ? [] : plan.vitest,
      });
    }
  });

  it('round-trips a plan whose Vitest stages the line names, to the same stages', () => {
    for (const paths of [
      ['scripts/a.mjs'],
      [CALENDAR_PY],
      ['scripts/a.mjs', CALENDAR_PY],
      ['nightly/src/constants.py', CALENDAR_PY],
      ['api/x.ts'],
      ['api/x.ts', 'README.md'],
      ['api/x.ts', 'scripts/a.mjs'],
    ]) {
      const plan = planFor(paths);
      const parsed = parsePlanLine(
        formatPlanLine(plan, { mergeBase: MERGE_BASE }),
      );
      expect(plan.vitest.length, paths.join()).toBeGreaterThan(0);
      expect(stagesFor(parsed), paths.join()).toEqual(stagesFor(plan));
    }
  });
});

// ── The branch plan: a change that needs a full gate, on a branch ───────────
//
// Off a branch such a change gives the full plan. On one, `buildPlan` gives a
// plan with `branch: true`, which runs the `app` chain: the full gate runs once,
// before the branch's push. Spec:
// docs/superpowers/specs/2026-12-30-gate-reach-and-branch-gates-design.md, 2.1.

/** A plan from changed paths, for a HEAD on a branch. */
const onTopic = (paths, options) =>
  planFor(paths, { ...options, onBranch: true });

const BOTH_VITEST_STAGES = ['vitest', 'scripts-vitest'];

describe('buildPlan on a branch', () => {
  it.each([
    ['a global path', ['.gitattributes'], ['global']],
    ['a path in no area', ['notes.txt'], []],
  ])(
    'plans a branch gate for %s, with both Vitest stages',
    (_what, paths, areas) => {
      expect(onTopic(paths)).toEqual({
        full: false,
        branch: true,
        areas,
        extraTests: rulesFor(paths),
        vitest: BOTH_VITEST_STAGES,
        paths,
        reason: '',
      });
    },
  );

  it.each([
    ['off a branch', { onBranch: false }],
    ['with no onBranch', {}],
  ])(
    'plans full, with no branch key, for either of them %s',
    (_what, options) => {
      for (const paths of [['.gitattributes'], ['notes.txt']]) {
        const plan = planFor(paths, options);

        expect(plan.full, paths.join()).toBe(true);
        expect(plan, paths.join()).not.toHaveProperty('branch');
      }
    },
  );

  it.each([
    ['--full', ['package.json'], { full: true }],
    ['CI', ['package.json'], { ci: true }],
    ['git that could not list the changes', null, {}],
  ])(
    'plans full on a branch too for %s, with no branch key',
    (_what, paths, options) => {
      const plan = onTopic(paths, options);

      expect(plan.full).toBe(true);
      expect(plan).not.toHaveProperty('branch');
    },
  );

  it.each([
    [['api/x.ts']],
    [['scripts/a.mjs']],
    [['nightly/src/constants.py']],
    [['README.md']],
    [[]],
  ])('plans %j the same on a branch as off it', (paths) => {
    expect(onTopic(paths)).toEqual(planFor(paths));
  });
});

describe.each([
  ['a global path', '.gitattributes', ['global'], 'branch+global'],
  ['a path in no area', 'notes.txt', [], 'branch'],
])('the branch plan for %s', (_what, file, areas, label) => {
  const plan = onTopic([file]);
  const line = () => formatPlanLine(plan, { mergeBase: '66d0aaf68' });

  it('gives the chain of an app plan', () => {
    expect(chainFor(plan, PACKAGE_JSON.scripts)).toBe(
      chainFor(planFor(['api/x.ts']), PACKAGE_JSON.scripts),
    );
  });

  it('runs all ten stages', () => {
    expect(stagesFor(plan)).toEqual(ALL_STAGES);
  });

  // With no area on record, only the field keeps the second one from reducing
  // to the seal alone, with no check at all.
  it('is never nothing to check, nor small', () => {
    expect(isNothingToCheck(plan)).toBe(false);
    expect(isSmallPlan(plan)).toBe(false);
  });

  it('prints a plan line that says branch, with both Vitest stages', () => {
    expect(line()).toBe(
      `review-gate: plan ${label} [vitest+scripts-vitest], 1 changed files since origin/main (merge-base 66d0aaf68); --full runs everything`,
    );
  });

  it.each([[''], ['npm : ']])(
    'reads that line back behind %j as a branch plan with those stages',
    (prefix) => {
      expect(parsePlanLine(`${prefix}${line()}`)).toEqual({
        full: false,
        branch: true,
        areas,
        vitest: BOTH_VITEST_STAGES,
      });
      expect(stagesFor(parsePlanLine(`${prefix}${line()}`))).toEqual(
        stagesFor(plan),
      );
    },
  );
});

describe('parsePlanLine on a branch label', () => {
  it('reads the areas after branch, several of them included', () => {
    expect(
      parsePlanLine(
        'review-gate: plan branch+global+app+docs [vitest+scripts-vitest], 3 changed files since origin/main',
      ),
    ).toEqual({
      full: false,
      branch: true,
      areas: ['global', 'app', 'docs'],
      vitest: BOTH_VITEST_STAGES,
    });
  });

  it.each([
    ['branch with no brackets', 'branch'],
    ['branch+global with no brackets', 'branch+global'],
    ['branch with the app stage alone', 'branch [vitest]'],
    [
      'branch+global with the scripts stage alone',
      'branch+global [scripts-vitest]',
    ],
    [
      'a stage that is not a Vitest one',
      'branch [vitest+scripts-vitest+eslint]',
    ],
    ['branch after an area', 'global+branch [vitest+scripts-vitest]'],
    ['branch twice', 'branch+branch [vitest+scripts-vitest]'],
    ['an unknown area after branch', 'branch+bogus [vitest+scripts-vitest]'],
  ])('reads %s as no plan line', (_what, head) => {
    expect(
      parsePlanLine(
        `review-gate: plan ${head}, 1 changed files since origin/main`,
      ),
    ).toBeNull();
  });

  it('round-trips the branch plans of mixed changes', () => {
    for (const paths of [
      ['api/x.ts', 'package.json'],
      ['README.md', 'notes.txt'],
      ['.gitattributes', 'scripts/a.mjs', CALENDAR_PY],
    ]) {
      const plan = onTopic(paths);

      expect(
        parsePlanLine(formatPlanLine(plan, { mergeBase: null })),
        paths.join(),
      ).toEqual({
        full: false,
        branch: true,
        areas: plan.areas,
        vitest: BOTH_VITEST_STAGES,
      });
    }
  });
});

describe('a plan with a global area that is neither full nor a branch plan', () => {
  it('runs review:steps as it stands', () => {
    const plan = { full: false, areas: ['global'], vitest: [] };

    expect(chainFor(plan, PACKAGE_JSON.scripts)).toBe(REVIEW_STEPS);
  });
});

describe('shouldClearCaches for a branch plan', () => {
  it.each([
    ['package.json'],
    ['package-lock.json'],
    ['eslint.config.ts'],
    ['.prettierrc'],
    ['.prettierignore'],
    ['vite.config.ts'],
    ['tsconfig.api.json'],
    ['scripts/tsconfig.json'],
  ])('starts cold with %s, which the cache keys can miss', (file) => {
    const plan = onTopic([file]);

    expect(plan.branch).toBe(true);
    expect(shouldClearCaches(plan)).toBe(true);
  });

  it.each([['.gitattributes'], ['scripts/_lib/gate-plan.mjs'], ['notes.txt']])(
    'keeps the caches for a change to only %s',
    (file) => {
      const plan = onTopic([file]);

      expect(plan.branch).toBe(true);
      expect(shouldClearCaches(plan)).toBe(false);
    },
  );

  it('starts cold when one of those files sits among others', () => {
    expect(shouldClearCaches(onTopic(['.gitattributes', 'package.json']))).toBe(
      true,
    );
  });
});

describe('branchHint and branchReminder', () => {
  const HINT =
    "review-gate: this is a branch gate, not the full one. If this is the branch's last commit, stop it and run `npm run review -- --full` instead.";
  const reminder = (named, verb) =>
    `review-gate: before the push, run \`npm run review -- --full\`, which ${named} ${verb}. After a dependency or config change, run it now: this gate runs few of the tests such a change can break.`;
  const COVERED =
    "review-gate: a recorded full gate already covers this branch's gate and config files as they are now, so the push needs no other unless one of them changes.";

  it('says nothing for a plan that is not a branch plan, covered or not', () => {
    for (const plan of [
      planFor(['api/x.ts']),
      planFor(['package.json']),
      planFor([]),
      onTopic(['api/x.ts']),
      onTopic(['package.json'], { full: true }),
    ]) {
      for (const covered of [false, true]) {
        const label = `${plan.paths.join()} covered: ${covered}`;
        expect(branchHint(plan, { covered }), label).toBe('');
        expect(branchReminder(plan, { covered }), label).toBe('');
      }
    }
  });

  it.each([
    ['nothing is said of the record', undefined],
    ['the record does not cover it', { covered: false }],
  ])(
    'hints that the last commit of a branch should run the full gate when %s',
    (_when, options) => {
      expect(branchHint(onTopic(['package.json']), options)).toBe(HINT);
    },
  );

  it('gives no hint once a recorded full gate covers the branch', () => {
    expect(branchHint(onTopic(['package.json']), { covered: true })).toBe('');
  });

  it('says once a recorded full gate covers the branch that the push needs no other', () => {
    const plan = onTopic(['vite.config.ts', 'package.json']);

    expect(branchReminder(plan, { covered: true })).toBe(COVERED);
    expect(branchReminder(plan, { covered: false })).toBe(
      reminder('package.json, vite.config.ts', 'need'),
    );
  });

  it('names the paths that need the full gate, and no other', () => {
    const plan = onTopic(['vite.config.ts', 'api/x.ts', 'package.json']);

    expect(branchReminder(plan)).toBe(
      reminder('package.json, vite.config.ts', 'need'),
    );
  });

  it('says "needs" for a single path', () => {
    expect(branchReminder(onTopic(['README.md', 'notes.txt']))).toBe(
      reminder('notes.txt', 'needs'),
    );
  });

  it.each([
    ['all five', 5, 'a.txt, b.txt, c.txt, d.txt, e.txt'],
    ['five of seven', 7, 'a.txt, b.txt, c.txt, d.txt, e.txt and 2 more'],
  ])('names up to five paths: %s', (_what, count, named) => {
    const paths = [...'abcdefg'].slice(0, count).map((name) => `${name}.txt`);

    expect(branchReminder(onTopic(paths))).toBe(reminder(named, 'need'));
  });
});

// ── The guard: tests whose inputs are not imports ───────────────────────────
//
// A selected run (Phase 3) starts from Vitest's import graph, which can't see a
// file a test reads with `fs`, or a script it spawns. RULES names those, and this
// guard fails when a test file reads repo files and no list names it, so a new
// reader can't slip past the selection and surface only in CI.

/** A repo-root anchor: the working directory, this file's URL or folder, or a ROOT constant. */
const ROOT_ANCHOR =
  /process\.cwd\(\)|import\.meta\.url|\b__dirname\b|\b(?:[A-Z][A-Z0-9]*_)*ROOT\b/;
/** A quoted `fs`, `node:fs`, `fs/promises` or `node:fs/promises`: an import, a require or a mock. */
const FS_IMPORT = /(['"`])(?:node:)?fs(?:\/promises)?\1/;
/** A glob library or call: `tinyglobby`, `globSync` or `fs.glob(`. */
const GLOB_USE = /\btinyglobby\b|\bglobSync\b|\b\w+\.glob\(/;
const NEW_ESLINT = /\bnew ESLint\(/;
const CWD_WORD = /\bcwd\b/;

/**
 * Whether a test file's source reads repo files at run time: a repo-root anchor
 * together with an `fs` import, a glob, or an `ESLint` built with a `cwd` (how
 * coverage-thresholds and eslint-api-guard read the repo, which a plain-`fs`
 * check missed). It reads text, comments and strings included, so it flags more
 * than it should (a root constant in a string, a mock of `fs`).
 *
 * It can also miss a test that only spawns a repo script: an anchor but no `fs`
 * import (backfill-cli.test.mjs and backfill-sidecar-startup.test.mjs resolve
 * `scripts/<file>` from `process.cwd()` and run it). Such a test is not a
 * reader, and an edit to the script it spawns is safe: the script is in the
 * `scripts` area, whose selection follows the scripts each spawn test names
 * (spawn-reach.mjs). The `src/` or `api/` file the script imports is followed
 * the same way for a scripts spawn test (greek-nope-backfill.cli.test.mjs and
 * `api/_lib/bulk-upsert.ts` were the first such case), and not at all for a
 * spawn test of the app config, which no walk reaches: a change to the file
 * selects that one only by a RULES row. spawn-closure-guard.test.mjs holds
 * this: every `src/` or `api/` file a spawned script reaches must be in the
 * test's own import closure, selected for it by the walk, or in a RULES row
 * that names the test. What it still can't see is a script whose name the test
 * builds at run time (a join or a template with a variable), since it reads
 * names from quoted strings; a spawn test that builds its script names needs
 * its RULES rows by hand.
 *
 * @param {string} source
 * @returns {boolean}
 */
function readsRepoFiles(source) {
  if (!ROOT_ANCHOR.test(source)) return false;
  return (
    FS_IMPORT.test(source) ||
    GLOB_USE.test(source) ||
    (NEW_ESLINT.test(source) && CWD_WORD.test(source))
  );
}

/**
 * The files under a repo-relative folder, as repo-relative forward-slash
 * paths, without `node_modules`.
 *
 * @param {string} root
 * @param {string} dir
 * @returns {string[]}
 */
function filesUnder(root, dir) {
  const out = [];
  for (const entry of readdirSync(path.join(root, dir), {
    withFileTypes: true,
  })) {
    const rel = `${dir}/${entry.name}`;
    if (!entry.isDirectory()) out.push(rel);
    else if (entry.name !== 'node_modules') out.push(...filesUnder(root, rel));
  }
  return out;
}

/**
 * The test files a Vitest config's include globs collect, walked with `fs`: the
 * folder each glob names (the text before its first `/**`), filtered by the
 * glob. No glob library, and the same files `globSync` finds in
 * spawn-test-group.test.mjs. Throws on a glob with no folder before a `/**`,
 * which would otherwise slice a wrong folder name.
 *
 * @param {string} root
 * @param {readonly string[]} includes
 * @returns {string[]}
 */
function testFilesOf(root, includes) {
  const dirs = new Set(
    includes.map((glob) => {
      const at = glob.indexOf('/**');
      if (at < 1) {
        throw new Error(`include glob ${glob} has no folder before a /**`);
      }
      return glob.slice(0, at);
    }),
  );
  return [...dirs]
    .flatMap((dir) => filesUnder(root, dir))
    .filter((file) =>
      includes.some((glob) => path.posix.matchesGlob(file, glob)),
    )
    .sort();
}

/**
 * Every test file the spec's Facts table, "Tests whose inputs are not imports",
 * names: the heuristic must flag each one. The six App files are the table's
 * "6 `src/App.*-wiring` / `App.nav-anchors` files".
 */
const FACTS_TABLE_TESTS = [
  ...VERCEL_JSON_SPEC_TESTS,
  ...APP_TSX_TESTS,
  ...MAIN_TSX_TESTS,
  NO_SESSION_SET_TEST,
  API_SRC_SCOPE_TEST,
  API_GUARD_TEST,
  ...ARIA_TESTS,
  BUILD_FILE_SET_TEST,
  FLOW_BACKFILL_TEST,
  COVERAGE_THRESHOLDS_TEST,
  ...FIXTURE_SPEC_TESTS,
  'api/__tests__/fomc-schedule.test.ts',
  'api/__tests__/ml-findings-merge-pglite.test.ts',
  'api/__tests__/futures-front-month-python-sql-pglite.test.ts',
  'api/__tests__/takeit-score.parity.test.ts',
  NIGHTLY_TEST,
  SPAWN_GROUP_TEST,
  // the table's example of a script a spawn test runs
  'scripts/_lib/watch-deploy.cli.test.mjs',
];

describe('readsRepoFiles', () => {
  it.each([
    [
      'fs, then process.cwd()',
      "import fs from 'node:fs';\nconst r = process.cwd();",
    ],
    [
      'node:fs/promises and import.meta.url',
      "import { readFile } from 'node:fs/promises';\nconst u = import.meta.url;",
    ],
    [
      'a bare fs require and __dirname',
      "const fs = require('fs');\nconst d = __dirname;",
    ],
    [
      'fs and a ROOT constant',
      "import { readFileSync } from 'node:fs';\nconst ROOT = here();",
    ],
    [
      'fs and a prefixed root constant',
      "import { readFileSync } from 'fs';\nconst REPO_ROOT = here();",
    ],
    [
      'tinyglobby and process.cwd(), no fs import',
      "const { globSync } = req('tinyglobby');\nglobSync(p, { cwd: process.cwd() });",
    ],
    [
      'a globSync call and a ROOT constant',
      'globSync(include, { cwd: ROOT });',
    ],
    [
      'an fs.glob call and import.meta.url',
      'for await (const f of fs.glob(p)) use(f, import.meta.url);',
    ],
    [
      'an ESLint built with a cwd, no fs import',
      'const e = new ESLint({ cwd: ROOT });',
    ],
    [
      'an ESLint built with process.cwd()',
      'const e = new ESLint({ cwd: process.cwd() });',
    ],
  ])('flags %s', (_what, source) => {
    expect(readsRepoFiles(source)).toBe(true);
  });

  it.each([
    [
      'an fs import with no root anchor',
      "import { mkdtempSync } from 'node:fs';\nconst d = mkdtempSync(tmp);",
    ],
    [
      'a root anchor with no fs, glob or ESLint',
      'const ROOT = process.cwd();\nrun(ROOT);',
    ],
    [
      'an ESLint with no cwd and no anchor',
      'const e = new ESLint({ fix: true });',
    ],
    ['a glob with no root anchor', "globSync('*.txt', { cwd: tmp });"],
    [
      'a word that only contains fs',
      "import { a } from './fsm';\nconst d = process.cwd();",
    ],
    [
      'a word that only contains ROOT',
      'const GROOT = 1;\nconst x = fs.glob(p);',
    ],
    ['an empty file', ''],
  ])('does not flag %s', (_what, source) => {
    expect(readsRepoFiles(source)).toBe(false);
  });
});

describe('the tests whose inputs are not imports', () => {
  let appFiles = [];
  let scriptsFiles = [];
  let readers = [];

  // Reads about 1,000 test files (a few hundred ms idle). A loaded gate has
  // stretched a walk like this past the 15 s testTimeout, so it runs here, under
  // the hook's own limit, and the tests assert its result.
  beforeAll(() => {
    appFiles = testFilesOf(REPO_ROOT, TEST_INCLUDE);
    scriptsFiles = testFilesOf(REPO_ROOT, SCRIPTS_TEST_INCLUDE);
    readers = [...appFiles, ...scriptsFiles].filter((file) =>
      readsRepoFiles(readFileSync(path.join(REPO_ROOT, file), 'utf8')),
    );
  }, 120_000);

  const ruleTests = () => new Set(RULES.flatMap(({ tests }) => tests));

  it('walks the test files of both configs, not an empty or wrong folder', () => {
    // each include glob collects something, and every file is a test file under
    // the folders the globs name (no helper, fixture or other non-test file)
    for (const [files, includes] of [
      [appFiles, TEST_INCLUDE],
      [scriptsFiles, SCRIPTS_TEST_INCLUDE],
    ]) {
      for (const glob of includes) {
        expect(
          files.some((file) => path.posix.matchesGlob(file, glob)),
          `${glob} collects no file`,
        ).toBe(true);
      }
      expect(files.length).toBeGreaterThan(0);
      expect(files.every((file) => /\.(?:test|spec)\.\w+$/.test(file))).toBe(
        true,
      );
    }
    expect(appFiles.every((f) => /^(?:src|api)\//.test(f))).toBe(true);
    expect(scriptsFiles.every((f) => f.startsWith('scripts/_lib/'))).toBe(true);
    // the files this suite itself names (the RULES-names-real-files test fails
    // first if one is renamed)
    expect(appFiles).toContain(CRON_SCHEDULES_TEST);
    expect(scriptsFiles).toContain(GUARD_TEST);
    // a test next to its source, outside any __tests__ folder, and a .tsx test
    expect(appFiles.some((f) => !f.includes('/__tests__/'))).toBe(true);
    expect(appFiles.some((f) => f.endsWith('.test.tsx'))).toBe(true);
  });

  it('walks a config glob with no folder before a /** as an error, not as a wrong folder', () => {
    expect(() => testFilesOf(REPO_ROOT, ['**/*.test.ts'])).toThrow(
      /no folder before a \/\*\*/,
    );
    expect(() => testFilesOf(REPO_ROOT, ['src/*.test.ts'])).toThrow(
      /no folder before a \/\*\*/,
    );
    expect(() => testFilesOf(REPO_ROOT, ['/**/*.test.ts'])).toThrow(
      /no folder before a \/\*\*/,
    );
  });

  it('flags every test file the spec names as one whose inputs are not imports', () => {
    expect(FACTS_TABLE_TESTS.filter((file) => !readers.includes(file))).toEqual(
      [],
    );
  });

  it('names every reader in RULES, READS_ONLY_TEMP or READS_ONLY_SPAWNED', () => {
    const named = ruleTests();
    const unnamed = readers.filter(
      (file) =>
        !named.has(file) &&
        !READS_ONLY_TEMP.includes(file) &&
        !READS_ONLY_SPAWNED.includes(file),
    );
    expect(
      unnamed,
      'these test files read repo files and no list names them. A change to a ' +
        'file they read would not select them, and only CI would catch it. Add a ' +
        'RULES row for the path they read, or list them in READS_ONLY_TEMP (they ' +
        'read only temp dirs) or READS_ONLY_SPAWNED (spawn tests that read repo ' +
        'paths only to run a script, which spawn-reach.mjs follows), with a ' +
        'comment saying what they read',
    ).toEqual([]);
  });

  // READS_ONLY_SPAWNED rests on spawn-reach.mjs, which looks at the spawn
  // tests only. spawn-closure-guard.test.mjs fails one of those that neither
  // names its script, declares it nor gives a reason.
  it('lists only scripts spawn tests in READS_ONLY_SPAWNED', () => {
    expect(
      READS_ONLY_SPAWNED.filter(
        (file) => !SCRIPTS_SPAWN_TEST_FILES.includes(file),
      ),
    ).toEqual([]);
  });

  it('keeps the READS_ONLY lists to test files that are still readers, each in one place only', () => {
    const named = ruleTests();
    const stale = [...READS_ONLY_TEMP, ...READS_ONLY_SPAWNED].filter(
      (file) => !readers.includes(file),
    );
    expect(
      stale,
      'these are no test file, or no longer read repo files: remove them',
    ).toEqual([]);
    const both = [...READS_ONLY_TEMP, ...READS_ONLY_SPAWNED].filter((file) =>
      named.has(file),
    );
    expect(both, 'a RULES test needs no READS_ONLY entry').toEqual([]);
    const all = [...READS_ONLY_TEMP, ...READS_ONLY_SPAWNED];
    expect(new Set(all).size).toBe(all.length);
  });

  it('keeps the READS_ONLY lists read-only', () => {
    for (const list of [READS_ONLY_TEMP, READS_ONLY_SPAWNED]) {
      expect(Object.isFrozen(list)).toBe(true);
      expect(() => list.push('scripts/_lib/x.test.mjs')).toThrow(TypeError);
    }
  });
});
