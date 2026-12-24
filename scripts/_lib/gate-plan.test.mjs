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

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import config, { SPAWN_TEST_FILES, TEST_INCLUDE } from '../../vite.config.ts';
import {
  SCRIPTS_SPAWN_TEST_FILES,
  SCRIPTS_TEST_INCLUDE,
} from '../../vitest.scripts.config.ts';
import {
  AREAS,
  AREA_PATTERNS,
  NOTHING_TO_CHECK,
  READS_ONLY_COVERED,
  READS_ONLY_TEMP,
  RULES,
  SEALED_AREAS,
  buildPlan,
  chainFor,
  classifyPath,
  formatPlanLine,
  isNothingToCheck,
  matchesPath,
  normalizePath,
  parsePlanLine,
  rulesFor,
  shouldClearCaches,
  stagesFor,
  vitestStageOf,
  vitestStagesOf,
} from './gate-plan.mjs';
import { STAGES } from './gate-stages.mjs';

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
const PLOT_PROMPTS_TEST = 'api/__tests__/plot-analysis-prompts.test.ts';
const PIN_ANALYSIS_PY = 'ml/src/pin_analysis.py';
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
const XLSX_GUARD_TEST = 'scripts/_lib/eslint-xlsx-guard.test.mjs';
const PRIVATE_HOOK_TEST = 'scripts/_lib/private-content.hook.test.mjs';
/** The guard: the describe block at the end of this file. */
const GUARD_TEST = 'scripts/_lib/gate-plan.test.mjs';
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

// The chain's two scripts-run segments: the marker that opens the scripts
// tests' zone in the summary, and the scripts Vitest run itself (the app
// run's `vitest run --coverage` has no `--config`).
const MARKER_STEP = 'node scripts/review-gate.mjs stage scripts-vitest';
const SCRIPTS_RUN = 'vitest run --config vitest.scripts.config.ts';

/** A plan from changed paths, as `npm run review` would build it. */
function planFor(paths, { full = false, ci = false } = {}) {
  return buildPlan({ paths, full, ci });
}

describe('AREAS and SEALED_AREAS', () => {
  it('lists the areas in match order, frozen', () => {
    expect(AREAS).toEqual([
      'global',
      'guarded',
      'app',
      'scripts',
      'docs',
      'python',
      'none',
    ]);
    expect(Object.isFrozen(AREAS)).toBe(true);
  });

  it('seals only the areas that run checks, frozen', () => {
    expect(SEALED_AREAS).toEqual(['global', 'guarded', 'app', 'scripts']);
    expect(Object.isFrozen(SEALED_AREAS)).toBe(true);
  });

  it('keeps a pattern list for every area and no other', () => {
    expect(Object.keys(AREA_PATTERNS)).toEqual([...AREAS]);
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
    ['scripts/check-deps-sync.mjs', 'global'],
    ['scripts/sync-deps.mjs', 'global'],
    ['scripts/gate-select.mjs', 'global'],
    ['.githooks/pre-commit', 'global'],
    ['scripts/_lib/gate-runner.mjs', 'global'],
    ['scripts/_lib/review-gate.test.mjs', 'global'],
    ['scripts/_lib/review-summary.mjs', 'global'],
    ['scripts/_lib/gate-plan.mjs', 'global'],
    ['scripts/_lib/gate-select.mjs', 'global'],
    ['scripts/_lib/coverage-floor.test.mjs', 'global'],
    ['scripts/_lib/build-output.mjs', 'global'],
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
    // guarded: files outside the JS tree that a JS test reads
    ['nightly/src/constants.py', 'guarded'],
    ['nightly/src/main.py', 'guarded'],
    ['nightly/Dockerfile', 'guarded'],
    ['ml/src/options_features/calendar.py', 'guarded'],
    ['ml/src/setups_backtest/econ_calendar.csv', 'guarded'],
    ['ml/src/utils/__init__.py', 'guarded'],
    [PIN_ANALYSIS_PY, 'guarded'],
    ['uw-stream/src/futures_front_month.py', 'guarded'],
    ['ml/tests/fixtures/takeit_parity_fixture.json', 'guarded'],
    ['ml/data/takeit/model.json', 'guarded'],
    ['ml/src/takeit/export_model.py', 'guarded'],
    ['ml/requirements.txt', 'guarded'],
    ['sidecar/src/takeit_bundles.py', 'guarded'],
    ['sidecar/requirements.txt', 'guarded'],
    [`${TAKEIT_FIXTURES}/xgb-3.4.1_classifier.json`, 'guarded'],
    ['docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md', 'guarded'],
    ['.github/workflows/ci.yml', 'guarded'],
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
    // unknown: matches no area, so the full plan
    ['LICENSE', 'unknown'],
    ['.vscode/mcp.json', 'unknown'],
    ['.claude/settings.json', 'unknown'],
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

/**
 * A relative import in source: `from './x'`, `import './x'`, `import('./x')`,
 * `require('./x')`.
 */
const RELATIVE_IMPORT =
  /\b(?:from|import|require)[\s(]+['"](\.{1,2}\/[^'"]+)['"]/g;

/**
 * An import the transform drops: `import type ... from './x'`, and the
 * `export type ... from` form. The span between the keywords can run over
 * lines.
 */
const TYPE_ONLY_IMPORT =
  /\b(?:import|export)\s+type\b[^;'"]*?\bfrom\s+['"][^'"]*['"]/g;

/** A file the walk reads for imports of its own. */
const SOURCE_FILE = /\.(?:mjs|cjs|js|mts|cts|ts|tsx|jsx)$/;

/** What a compiled extension can stand for in source, when the compiled file is not there. */
const SOURCE_OF = {
  '.js': ['.ts', '.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
  '.jsx': ['.tsx'],
};

/** The suffixes an import with no extension may take, in the order tried. */
const IMPORT_SUFFIXES = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.json',
];

/** `source` without its comment lines: a line that starts `*`, `//` or `/*`. */
function withoutCommentLines(source) {
  return source
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line))
    .join('\n');
}

/** Whether a repo-relative path is a file under `root`. */
function isFileIn(root, file) {
  try {
    return statSync(path.join(root, file)).isFile();
  } catch {
    return false;
  }
}

/**
 * The file a relative import of `importer` names, as Vite finds it: the path
 * as written; the source file a compiled extension stands for (`.js` is
 * `.ts` or `.tsx`) when the compiled file isn't there; the path with each
 * suffix added; a folder's index file. Undefined when none is a file.
 *
 * @param {string} root
 * @param {string} importer Repo-relative.
 * @param {string} specifier Starts with `./` or `../`.
 * @returns {string | undefined}
 */
function resolveImport(root, importer, specifier) {
  const base = path.posix.join(path.posix.dirname(importer), specifier);
  const extension = path.posix.extname(base);
  const stem = base.slice(0, base.length - extension.length);
  return [
    base,
    ...(SOURCE_OF[extension] ?? []).map((suffix) => `${stem}${suffix}`),
    ...IMPORT_SUFFIXES.map((suffix) => `${base}${suffix}`),
    ...IMPORT_SUFFIXES.map((suffix) => `${base}/index${suffix}`),
  ].find((candidate) => isFileIn(root, candidate));
}

/**
 * The files reached from `entries` (repo-relative, forward slashes) by
 * relative imports, followed through every source file they import. Lines that
 * are only a comment are skipped, and an import is read wherever it ends, so a
 * multi-line `import {\n a,\n} from './x.mjs'` counts. An import is resolved
 * the way Vite does (`resolveImport`), and one that is type-only (`import
 * type`) is not an edge. A data file (`.json`) is reached and not read.
 *
 * An edge's `target` is the file the import resolved to. An import that
 * resolves to no file is an edge to the path as written and is also in
 * `missing`.
 *
 * @param {string} root
 * @param {string[]} entries
 * @returns {{ reached: string[], edges: Array<{ importer: string, target: string }>, missing: string[] }}
 */
function walkImports(root, entries) {
  const seen = new Set();
  const edges = [];
  const missing = [];
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!SOURCE_FILE.test(file)) continue;
    const code = withoutCommentLines(
      readFileSync(path.join(root, file), 'utf8'),
    ).replaceAll(TYPE_ONLY_IMPORT, '');
    for (const [, specifier] of code.matchAll(RELATIVE_IMPORT)) {
      const resolved = resolveImport(root, file, specifier);
      const target =
        resolved ?? path.posix.join(path.posix.dirname(file), specifier);
      edges.push({ importer: file, target });
      if (resolved === undefined) missing.push(target);
      else queue.push(target);
    }
  }
  return { reached: [...seen].sort(), edges, missing };
}

/**
 * The chain of imports from `entry` to `file`, by the first import of each
 * file that `edges` (in the order `walkImports` found them) lists: the entry,
 * each file between, then `file`. Just `[file]` when no edge leads to it.
 *
 * @param {Array<{ importer: string, target: string }>} edges
 * @param {string} entry
 * @param {string} file
 * @returns {string[]}
 */
function importChain(edges, entry, file) {
  const via = new Map();
  for (const { importer, target } of edges) {
    if (!via.has(target)) via.set(target, importer);
  }
  const chain = [file];
  while (chain[0] !== entry && chain.length <= edges.length) {
    const importer = via.get(chain[0]);
    if (importer === undefined) break;
    chain.unshift(importer);
  }
  return chain;
}

/** The scratch trees `treeOf` made, removed after each test. */
const scratch = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true });
});

/** A scratch tree: `files` maps repo-relative paths to their text. */
function treeOf(files) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gate-plan-walk-'));
  scratch.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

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
        'scripts/_lib/coverage-floor.mjs',
        'scripts/_lib/deps-sync.mjs',
        'scripts/_lib/gate-lock.mjs',
        'scripts/_lib/gate-runner.mjs',
        'scripts/_lib/git-run.mjs',
        'scripts/_lib/npm-sweep.mjs',
        'scripts/_lib/review-gate.mjs',
        'scripts/_lib/review-summary.mjs',
        'scripts/_lib/sync-spawn.mjs',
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

  describe('walkImports', () => {
    it('follows imports through every file it reaches', () => {
      const root = treeOf({
        'scripts/entry.mjs': "import { a } from './_lib/mid.mjs';\n",
        'scripts/_lib/mid.mjs': "export * from './deep.mjs';\n",
        'scripts/_lib/deep.mjs': 'export const deep = 1;\n',
        'scripts/_lib/unreached.mjs': 'export const unreached = 1;\n',
      });
      expect(walkImports(root, ['scripts/entry.mjs'])).toEqual({
        reached: [
          'scripts/_lib/deep.mjs',
          'scripts/_lib/mid.mjs',
          'scripts/entry.mjs',
        ],
        edges: [
          { importer: 'scripts/entry.mjs', target: 'scripts/_lib/mid.mjs' },
          { importer: 'scripts/_lib/mid.mjs', target: 'scripts/_lib/deep.mjs' },
        ],
        missing: [],
      });
    });

    it('reads multi-line, side-effect and dynamic imports, and a parent folder', () => {
      const root = treeOf({
        'scripts/_lib/entry.mjs': [
          'import {',
          '  one,',
          '  two,',
          "} from './multi.mjs';",
          "import './side.mjs';",
          "const dyn = await import('./dyn.mjs');",
          "import { up } from '../top.mjs';",
        ].join('\n'),
        'scripts/_lib/multi.mjs': '',
        'scripts/_lib/side.mjs': '',
        'scripts/_lib/dyn.mjs': '',
        'scripts/top.mjs': '',
      });
      expect(
        walkImports(root, ['scripts/_lib/entry.mjs']).edges.map(
          ({ target }) => target,
        ),
      ).toEqual([
        'scripts/_lib/multi.mjs',
        'scripts/_lib/side.mjs',
        'scripts/_lib/dyn.mjs',
        'scripts/top.mjs',
      ]);
    });

    it('skips comment lines and names an import that resolves to no file', () => {
      const root = treeOf({
        'scripts/entry.mjs': [
          "// import { ghost } from './ghost.mjs';",
          '/**',
          " * import { ghost } from './ghost-doc.mjs';",
          ' */',
          "import { gone } from './absent.mjs';",
        ].join('\n'),
      });
      const { edges, missing } = walkImports(root, ['scripts/entry.mjs']);
      expect(edges.map(({ target }) => target)).toEqual(['scripts/absent.mjs']);
      expect(missing).toEqual(['scripts/absent.mjs']);
    });

    it('does not read a file twice when two files import it', () => {
      const root = treeOf({
        'scripts/entry.mjs': "import './a.mjs';\nimport './b.mjs';\n",
        'scripts/a.mjs': "import './b.mjs';\n",
        'scripts/b.mjs': "import './a.mjs';\n",
      });
      expect(walkImports(root, ['scripts/entry.mjs']).reached).toEqual([
        'scripts/a.mjs',
        'scripts/b.mjs',
        'scripts/entry.mjs',
      ]);
    });

    // What Vite does for the import graph the gate selects tests from.
    describe('resolves an import as Vite does', () => {
      /** The targets `entry.mjs` of a scratch tree imports, in order. */
      function targetsOf(files) {
        const root = treeOf({ 'scripts/entry.mjs': '', ...files });
        return walkImports(root, ['scripts/entry.mjs']);
      }

      it('maps a .js import to the .ts file when no .js file is there', () => {
        const { edges, missing } = targetsOf({
          'scripts/entry.mjs': "import { a } from '../api/_lib/one.js';\n",
          'api/_lib/one.ts': 'export const a = 1;\n',
        });
        expect(edges).toEqual([
          { importer: 'scripts/entry.mjs', target: 'api/_lib/one.ts' },
        ]);
        expect(missing).toEqual([]);
      });

      it('keeps the .js file when it is there, and tries .tsx after .ts', () => {
        const { edges } = targetsOf({
          'scripts/entry.mjs':
            "import '../api/both.js';\nimport '../src/view.js';\n",
          'api/both.js': '',
          'api/both.ts': '',
          'src/view.tsx': '',
        });
        expect(edges.map(({ target }) => target)).toEqual([
          'api/both.js',
          'src/view.tsx',
        ]);
      });

      it('finds a file with no extension, and a folder by its index file', () => {
        const { edges, missing } = targetsOf({
          'scripts/entry.mjs':
            "import '../api/plain';\nimport '../api/folder';\nimport '../src/data';\n",
          'api/plain.ts': '',
          'api/folder/index.ts': '',
          'src/data.json': '{}',
        });
        expect(edges.map(({ target }) => target)).toEqual([
          'api/plain.ts',
          'api/folder/index.ts',
          'src/data.json',
        ]);
        expect(missing).toEqual([]);
      });

      it('reads a require, and counts a data file it reaches without reading it', () => {
        const { reached } = targetsOf({
          'scripts/entry.mjs': "const x = require('../src/data.json');\n",
          'src/data.json': 'import "../nowhere.mjs"',
        });
        expect(reached).toEqual(['scripts/entry.mjs', 'src/data.json']);
      });

      it('skips an import the transform drops: import type and export type', () => {
        const { edges } = targetsOf({
          'scripts/entry.mjs': [
            "import type { A } from '../api/types-only.ts';",
            'import type {',
            '  B,',
            "} from '../api/multi-line.ts';",
            "export type { C } from '../api/re-export.ts';",
            "import { real } from '../api/real.ts';",
          ].join('\n'),
          'api/types-only.ts': '',
          'api/multi-line.ts': '',
          'api/re-export.ts': '',
          'api/real.ts': '',
        });
        expect(edges.map(({ target }) => target)).toEqual(['api/real.ts']);
      });

      it('names an import that no candidate file matches', () => {
        const { edges, missing } = targetsOf({
          'scripts/entry.mjs': "import '../api/ghost.js';\n",
        });
        expect(edges.map(({ target }) => target)).toEqual(['api/ghost.js']);
        expect(missing).toEqual(['api/ghost.js']);
      });
    });
  });
});

describe('importChain', () => {
  const edges = [
    { importer: 'scripts/s.mjs', target: 'scripts/_lib/m.mjs' },
    { importer: 'scripts/s.mjs', target: 'api/short.ts' },
    { importer: 'scripts/_lib/m.mjs', target: 'api/deep.ts' },
    { importer: 'api/deep.ts', target: 'api/deeper.ts' },
    // a second way in, found later, and an import back to the start
    { importer: 'api/short.ts', target: 'api/deeper.ts' },
    { importer: 'api/deeper.ts', target: 'scripts/s.mjs' },
  ];

  it.each([
    [
      'a file the entry imports',
      'api/short.ts',
      ['scripts/s.mjs', 'api/short.ts'],
    ],
    [
      'a file two imports away, by the first way found',
      'api/deeper.ts',
      ['scripts/s.mjs', 'scripts/_lib/m.mjs', 'api/deep.ts', 'api/deeper.ts'],
    ],
    [
      'the entry itself, which an import cycle also reaches',
      'scripts/s.mjs',
      ['scripts/s.mjs'],
    ],
  ])('names %s', (_what, file, chain) => {
    expect(importChain(edges, 'scripts/s.mjs', file)).toEqual(chain);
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
      ['ml/tests/fixtures/takeit_parity_fixture.json'],
      ['api/__tests__/takeit-score.parity.test.ts'],
    ],
    [
      ['ml/data/takeit/model.json'],
      ['api/__tests__/takeit-score.parity.test.ts'],
    ],
    [['ml/src/takeit/export_model.py'], [TAKEIT_SYNC_TEST]],
    [['ml/requirements.txt'], [TAKEIT_SYNC_TEST]],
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
    [['.githooks/pre-push'], [NIGHTLY_TEST, PRE_PUSH_TEST]],
    [
      ['docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md'],
      ['api/__tests__/cron-schedules.test.ts'],
    ],
    [['.github/workflows/ci.yml'], [CI_SPLIT_TEST, DEPLOY_GATE_TEST]],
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
    ['api/_lib/db-migrations.ts', [FLOW_BACKFILL_TEST, NO_SESSION_SET_TEST]],
    // the three backfill scripts that greek-nope-backfill.cli runs import it
    ['api/_lib/bulk-upsert.ts', [GREEK_NOPE_TEST]],
    ['api/x.ts', [NO_SESSION_SET_TEST, BOTID_SYNC_TEST]],
    ['api/x.ts', [API_SRC_SCOPE_TEST, API_GUARD_TEST]],
    ['api/cron/x.ts', [CRON_SCHEDULES_TEST]],
    ['api/__tests__/fixtures/new.json', FIXTURE_TESTS],
    ['src/components/X/Panel.tsx', ARIA_TESTS],
    ['src/utils/export/helpers.ts', [XLSX_GUARD_TEST]],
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
      ]),
    );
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

  it('adds no spawn-test-group row for a scripts/_lib/ change, whose area runs every scripts test', () => {
    expect(rulesFor(['scripts/_lib/x.mjs'])).toEqual([]);
    expect(rulesFor(['scripts/_lib/x.test.mjs'])).toEqual([]);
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

  it('copies TEST_INCLUDE into the guard rows, so a new test glob fails here', () => {
    const rows = RULES.filter(({ tests }) => tests.includes(GUARD_TEST)).map(
      ({ pattern }) => pattern,
    );
    expect(rows.sort()).toEqual([...TEST_INCLUDE].sort());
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

  it('plans scripts with the scripts/_lib/ test prefix', () => {
    expect(planFor(['scripts/a.mjs'])).toMatchObject({
      full: false,
      areas: ['scripts'],
      extraTests: ['scripts/_lib/'],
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

  it('plans a change to only ml/requirements.txt as guarded, not full, with the model-sync test', () => {
    expect(planFor(['ml/requirements.txt'])).toMatchObject({
      full: false,
      areas: ['guarded'],
      extraTests: [TAKEIT_SYNC_TEST],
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

  it('keeps the rest of .github/ out of any check', () => {
    expect(planFor(['.github/dependabot.yml'])).toMatchObject({
      full: false,
      areas: ['none'],
      extraTests: [],
    });
  });

  it('puts the rule tests before the scripts/_lib/ prefix', () => {
    expect(planFor(['.githooks/pre-push', 'scripts/a.mjs'])).toMatchObject({
      areas: ['scripts'],
      extraTests: [NIGHTLY_TEST, PRE_PUSH_TEST, 'scripts/_lib/'],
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
    expect(plan.extraTests.at(-1)).toBe('scripts/_lib/');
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
    // records which Vitest runs the extra tests belong to.
    expect(planFor(['package.json', CALENDAR_PY])).toMatchObject({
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
    // an app plan runs all nine, whatever its vitest field says: what each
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
        `${SCRIPTS_RUN} scripts/_lib/`,
        'node scripts/review-gate.mjs seal',
      ].join(' && '),
    );
    expect(chain).not.toContain('vite build');
    expect(chain).not.toContain('--coverage');
    expect(chain).not.toContain('npm run type-check &&');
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
    // the scripts segment's own flag reaches the partial chain
    expect(chainFor(scriptsPlan, { 'review:steps': steps })).toBe(
      [
        'node scripts/review-gate.mjs clear',
        'npm run type-check:scripts',
        'eslint . --max-warnings 0',
        'prettier --check "x/**"',
        MARKER_STEP,
        `${SCRIPTS_RUN} --reporter=dot scripts/_lib/`,
        'node scripts/review-gate.mjs seal',
      ].join(' && '),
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

  it('lists every test of a plan that mixes scripts and guarded files', () => {
    const plan = planFor(['scripts/a.mjs', 'nightly/src/constants.py']);
    const chain = chainFor(plan, PACKAGE_JSON.scripts);
    expect(chain).toContain(
      `${MARKER_STEP} && ${SCRIPTS_RUN} ${NIGHTLY_TEST} scripts/_lib/ && `,
    );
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
        `${SCRIPTS_RUN} scripts/_lib/`,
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

    it.each([
      ['a scripts plan', scriptsPlan],
      ['a guarded plan of scripts tests', guardedPlan],
    ])('throws for %s', (_label, plan) => {
      expect(() => chainFor(plan, { 'review:steps': NO_SCRIPTS_RUN })).toThrow(
        'review:steps has no scripts Vitest segment',
      );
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
      VITE_BUILD,
      BUILD_OUTPUT,
      `${GATE_SELECT} vitest`,
      MARKER_STEP,
    ];
    const appChain = () =>
      [...appHead(), `${GATE_SELECT} scripts-vitest`, SEAL].join(' && ');

    it('copies vite build, the build-output check and the type-check from a review:steps that has them as segments', () => {
      // The expected chain above names all three, so they must be whole segments.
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

    it('gives an app+scripts plan the same chain up to the marker, then the scripts segment with scripts/_lib/', () => {
      const chain = chainFor(
        planFor(['api/x.ts', 'scripts/a.mjs']),
        PACKAGE_JSON.scripts,
      );

      // The scripts tests the api/ rules name come first, as in a scripts
      // plan; scripts/_lib/ runs every scripts test anyway.
      const rulesOfApi = sorted([
        API_GUARD_TEST,
        API_SRC_SCOPE_TEST,
        BUILD_FILE_SET_TEST,
        COVERAGE_THRESHOLDS_TEST,
        IMPORT_CYCLES_TEST,
        SPAWN_GROUP_TEST,
      ]);
      expect(chain).toBe(
        [
          ...appHead(),
          `${SCRIPTS_RUN} ${rulesOfApi.join(' ')} scripts/_lib/`,
          SEAL,
        ].join(' && '),
      );
      expect(chain).toContain(`${GATE_SELECT} vitest`);
      expect(chain).not.toContain(`${GATE_SELECT} scripts-vitest`);
    });

    it('gives an app+scripts plan the scripts segment as review:steps has it, flags included', () => {
      const steps = [
        'node scripts/review-gate.mjs clear',
        'npm run type-check',
        'eslint . --max-warnings 0',
        'prettier --check "x/**"',
        VITE_BUILD,
        BUILD_OUTPUT,
        'vitest run --coverage',
        MARKER_STEP,
        `${SCRIPTS_RUN} --reporter=dot`,
        SEAL,
      ].join(' && ');

      expect(
        chainFor(planFor(['public/x.json', 'scripts/a.mjs']), {
          'review:steps': steps,
        }),
      ).toBe(
        [
          'node scripts/review-gate.mjs clear',
          'npm run type-check',
          'eslint . --max-warnings 0',
          'prettier --check "x/**"',
          VITE_BUILD,
          BUILD_OUTPUT,
          `${GATE_SELECT} vitest`,
          MARKER_STEP,
          `${SCRIPTS_RUN} --reporter=dot scripts/_lib/`,
          SEAL,
        ].join(' && '),
      );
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

    it('still refuses an app+scripts plan with no scripts tests: a bare vitest run is the whole suite', () => {
      const plan = {
        full: false,
        areas: ['app', 'scripts'],
        paths: ['api/x.ts', 'scripts/a.mjs'],
        extraTests: [FOMC_TEST],
        vitest: ['vitest', 'scripts-vitest'],
        reason: '',
      };
      expect(() => chainFor(plan, PACKAGE_JSON.scripts)).toThrow(
        'a vitest stage with no tests would run the whole suite',
      );
    });

    it.each([
      ['npm run type-check', 'npm run type-check'],
      ['eslint', 'eslint'],
      ['prettier', 'prettier'],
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

    it('needs no scripts segment in review:steps when the plan runs no scripts of its own', () => {
      const steps = REVIEW_STEPS.split(' && ')
        .filter((part) => !part.includes('--config vitest.scripts.config.ts'))
        .join(' && ');
      expect(steps).not.toBe(REVIEW_STEPS);
      expect(chainFor(planFor(['api/x.ts']), { 'review:steps': steps })).toBe(
        appChain(),
      );
      expect(() =>
        chainFor(planFor(['api/x.ts', 'scripts/a.mjs']), {
          'review:steps': steps,
        }),
      ).toThrow('review:steps has no scripts Vitest segment');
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
  // be dropped from the chain, and the plan sealed with that test never run.
  it.each([
    [
      'a scripts filter next to an app test, with only the app stage named',
      ['vitest'],
    ],
    [
      'an app test next to a scripts filter, with only the scripts stage named',
      ['scripts-vitest'],
    ],
  ])('refuses %s', (_what, vitest) => {
    const plan = {
      full: false,
      areas: ['guarded', 'scripts'],
      paths: ['scripts/a.mjs', 'ml/src/options_features/calendar.py'],
      extraTests: [FOMC_TEST, 'scripts/_lib/'],
      vitest,
    };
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
 * `scripts` area, which runs every scripts test. The `src/` or `api/` file the
 * script imports is not: no graph links it to the test, so a change to it
 * selects nothing (greek-nope-backfill.cli.test.mjs and `api/_lib/bulk-upsert.ts`
 * were the first such case). The block "the scripts a spawn test runs" below
 * catches it: every `src/` or `api/` file a spawned script reaches must be in
 * the test's own import closure or in a RULES row that names the test. What it
 * still can't see is a script whose name the test builds at run time (a join or
 * a template with a variable), since it reads names from quoted strings; a
 * spawn test that builds its script names needs its RULES rows by hand.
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

  it('names every reader in RULES, READS_ONLY_TEMP or READS_ONLY_COVERED', () => {
    const named = ruleTests();
    const unnamed = readers.filter(
      (file) =>
        !named.has(file) &&
        !READS_ONLY_TEMP.includes(file) &&
        !READS_ONLY_COVERED.includes(file),
    );
    expect(
      unnamed,
      'these test files read repo files and no list names them. A change to a ' +
        'file they read would not select them, and only CI would catch it. Add a ' +
        'RULES row for the path they read, or list them in READS_ONLY_TEMP (they ' +
        'read only temp dirs) or READS_ONLY_COVERED (they read only paths whose ' +
        'area already runs them; gate-runner.test.mjs is its one exception, a ' +
        'decision of the owner and no precedent), with a comment saying what ' +
        'they read',
    ).toEqual([]);
  });

  it('keeps the READS_ONLY lists to test files that are still readers, each in one place only', () => {
    const named = ruleTests();
    const stale = [...READS_ONLY_TEMP, ...READS_ONLY_COVERED].filter(
      (file) => !readers.includes(file),
    );
    expect(
      stale,
      'these are no test file, or no longer read repo files: remove them',
    ).toEqual([]);
    const both = [...READS_ONLY_TEMP, ...READS_ONLY_COVERED].filter((file) =>
      named.has(file),
    );
    expect(both, 'a RULES test needs no READS_ONLY entry').toEqual([]);
    const all = [...READS_ONLY_TEMP, ...READS_ONLY_COVERED];
    expect(new Set(all).size).toBe(all.length);
  });

  it('keeps the READS_ONLY lists read-only', () => {
    for (const list of [READS_ONLY_TEMP, READS_ONLY_COVERED]) {
      expect(Object.isFrozen(list)).toBe(true);
      expect(() => list.push('scripts/_lib/x.test.mjs')).toThrow(TypeError);
    }
  });
});

// ── The guard: the scripts a spawn test runs ────────────────────────────────
//
// A spawn test runs a repo script as a child process, and Vitest's graph stops
// at the spawn: the `src/` and `api/` files that script imports are not in the
// test's graph, so a change to one selects nothing. A change to the script
// itself is safe (the `scripts` area runs every scripts test). This guard finds
// the scripts each spawn test names, follows their static imports, and fails on
// a `src/` or `api/` file that is neither in the test's own import closure nor
// named by a RULES row for the test.
//
// Limits, each of which leaves a hole it can't see:
//   - A script name built at run time (`['run', 'x'].join('-') + '.mjs'`, or a
//     template with a variable in the name) is not a quoted string with a script
//     name in it, so the script is not found. Give that test its RULES rows by
//     hand.
//   - A shell hook is not read: a `.githooks/` file with no JS extension is not
//     a script here, and the `node scripts/x.mjs` line inside it is not
//     followed. The test that runs the hook usually names x.mjs too.
//   - A test file named in a string is not a script (`scriptFilesOf` leaves
//     it out). A spawn test that runs a nested Vitest over one is not followed
//     into that file's imports.
//   - It reads imports as text: a specifier built at run time, and an import
//     that esbuild drops without an `import type` (a value import used only as
//     a type), are not seen as the transform sees them.
//   - It finds a script by the end of its path, so a bare name (`'run.mjs'`)
//     matches every script of that name, and a name a test uses for a made-up
//     file can match a real one. That fails the guard with a RULES row to add,
//     never a pass.
// An import of a spawned script that resolves to no file fails the guard too,
// since the closure behind it is unknown. An unresolved import in the test's
// own closure doesn't: that only shrinks the closure, and a smaller closure can
// only add a failure (a test file holds fixture sources with imports of its
// own, which name no file).

/** A script a child can run, and one `walkImports` can read for imports. */
const SCRIPT_NAME = /\.(?:mjs|cjs|js|mts|ts|tsx)$/;
/** A test file by its name. */
const TEST_FILE = /\.(?:test|spec)\.\w+$/;
/** A quoted string: single, double or backtick, ending on its own line. */
const QUOTED_STRING = /'([^'\r\n]*)'|"([^"\r\n]*)"|`([^`\r\n]*)`/g;
/** Where a word ends inside a quoted string: a command line, a flag, a path list. */
const WORD_BREAK = /[\s:,()=;|&<>]+/;
/** A file of the app: under `src/` or `api/`. */
const APP_FILE = /^(?:src|api)\//;

/** Whether a repo-relative file exists in this checkout. */
function statExists(file) {
  try {
    return statSync(path.join(REPO_ROOT, file)).isFile();
  } catch {
    return false;
  }
}

/**
 * The script files of a tree: every file under scripts/ and .githooks/ with a
 * script extension, repo-relative, sorted. A test file is not one: a test that
 * names another test file passes it to a nested Vitest run or quotes it in a
 * message, and the fixture sources a test holds read as imports that name no
 * file.
 *
 * @param {string} root
 * @returns {string[]}
 */
function scriptFilesOf(root) {
  return ['scripts', '.githooks']
    .filter((dir) => existsSync(path.join(root, dir)))
    .flatMap((dir) => filesUnder(root, dir))
    .filter((file) => SCRIPT_NAME.test(file) && !TEST_FILE.test(file))
    .sort();
}

/**
 * The script files a test's source names in a quoted string: a word of the
 * string that ends in a script extension, and is, or ends with, the end of a
 * script's path (`'run.mjs'`, `'../run.mjs'`, `'scripts\\run.mjs'`,
 * `node scripts/run.mjs`, `${ROOT}/scripts/run.mjs`). Comment lines are
 * skipped. Sorted, each once.
 *
 * @param {string} source
 * @param {string[]} scriptFiles
 * @returns {string[]}
 */
function spawnedScriptsOf(source, scriptFiles) {
  const named = new Set();
  for (const match of withoutCommentLines(source).matchAll(QUOTED_STRING)) {
    const text = (match[1] ?? match[2] ?? match[3] ?? '').replaceAll(
      /\\+/g,
      '/',
    );
    for (const word of text.split(WORD_BREAK)) {
      if (!SCRIPT_NAME.test(word)) continue;
      const tail = word.replace(/^(?:\.{1,2}\/)+/, '');
      for (const file of scriptFiles) {
        if (
          file === tail ||
          file.endsWith(`/${tail}`) ||
          word.endsWith(`/${file}`)
        ) {
          named.add(file);
        }
      }
    }
  }
  return [...named].sort();
}

/**
 * For each spawn test, the `src/` and `api/` files that a script it names
 * reaches and its own import closure does not.
 *
 * `gaps` lists each as the test, the script, the file and the import chain
 * from the script to it. `unresolved` lists each import of a spawned script
 * that names no file, with the test and the script that led to it. Neither
 * looks at RULES: the caller decides what covers a gap.
 *
 * @param {string} root
 * @param {string[]} tests Repo-relative spawn test files.
 * @returns {{
 *   gaps: Array<{ test: string, script: string, file: string, chain: string[] }>,
 *   unresolved: Array<{ test: string, script: string, importer: string, target: string }>,
 * }}
 */
function spawnGapsOf(root, tests) {
  const scripts = scriptFilesOf(root);
  const gaps = [];
  const unresolved = [];
  for (const test of tests) {
    const own = new Set(walkImports(root, [test]).reached);
    const source = readFileSync(path.join(root, test), 'utf8');
    for (const script of spawnedScriptsOf(source, scripts)) {
      const { reached, edges, missing } = walkImports(root, [script]);
      for (const target of missing) {
        const importer = edges.find((edge) => edge.target === target)?.importer;
        unresolved.push({ test, script, importer, target });
      }
      for (const file of reached) {
        if (!APP_FILE.test(file) || own.has(file)) continue;
        gaps.push({
          test,
          script,
          file,
          chain: importChain(edges, script, file),
        });
      }
    }
  }
  return { gaps, unresolved };
}

/**
 * What a failing gap says, which is what the author has to act on.
 *
 * @param {{ test: string, script: string, file: string, chain: string[] }} gap
 * @returns {string}
 */
function describeGap({ test, script, file, chain }) {
  return (
    `${test} runs ${script}, which reaches ${file} (${chain.join(' -> ')}); ` +
    `a change to ${file} selects ${test} by no graph: add a RULES row for ` +
    `${file} that names ${test}`
  );
}

describe('spawnedScriptsOf', () => {
  const SCRIPTS = [
    '.githooks/hook-demo.mjs',
    'scripts/_lib/mid-demo.mjs',
    'scripts/run-demo.mjs',
    'scripts/run-demo.ts',
  ];

  it.each([
    ['a bare name', "const RUN = 'run-demo.mjs';", ['scripts/run-demo.mjs']],
    [
      'a path up from the test folder',
      "new URL('../run-demo.mjs', import.meta.url)",
      ['scripts/run-demo.mjs'],
    ],
    [
      'a path in the same folder',
      "import './mid-demo.mjs';",
      ['scripts/_lib/mid-demo.mjs'],
    ],
    [
      'a path from the repo root',
      "path.join(ROOT, 'scripts/run-demo.mjs')",
      ['scripts/run-demo.mjs'],
    ],
    [
      'a word in a command line',
      'const cmd = "node scripts/run-demo.mjs --flag";',
      ['scripts/run-demo.mjs'],
    ],
    [
      'a name after a flag and a colon',
      "'usage: node --import=x scripts/run-demo.mjs'",
      ['scripts/run-demo.mjs'],
    ],
    [
      'a Windows path, whose backslashes are doubled in source',
      "'scripts\\\\run-demo.mjs'",
      ['scripts/run-demo.mjs'],
    ],
    [
      'a template literal path with a variable before the folder',
      '`${base}/scripts/run-demo.mjs`',
      ['scripts/run-demo.mjs'],
    ],
    [
      'a hook script under .githooks',
      "path.join('.githooks', 'hook-demo.mjs')",
      ['.githooks/hook-demo.mjs'],
    ],
    [
      'a name with the other extension',
      "'run-demo.ts'",
      ['scripts/run-demo.ts'],
    ],
    [
      'two names in one string, and one name twice',
      "['run-demo.mjs mid-demo.mjs', 'run-demo.mjs']",
      ['scripts/_lib/mid-demo.mjs', 'scripts/run-demo.mjs'],
    ],
  ])('finds %s', (_what, source, expected) => {
    expect(spawnedScriptsOf(source, SCRIPTS)).toEqual(expected);
  });

  it.each([
    ['a name no script has', "'other-demo.mjs'"],
    ['a name that only ends like a script', "'xrun-demo.mjs'"],
    ['a script name in a comment line', "// 'run-demo.mjs' is the entry"],
    ['a script name in a block comment line', " * spawns 'run-demo.mjs'"],
    ['a bare extension', "'.mjs'"],
    ['a glob', "'*.test.mjs'"],
    ['a name that is not in a quoted string', 'spawn(run-demo.mjs)'],
    // the known limit: a name built at run time is not a quoted script name
    [
      'a name built at run time (a known limit, not a pass)',
      "const name = ['run', 'demo'].join('-') + '.mjs';",
    ],
    ['a name built from a template variable', '`${name}.mjs`'],
  ])('finds nothing in %s', (_what, source) => {
    expect(spawnedScriptsOf(source, SCRIPTS)).toEqual([]);
  });

  it('matches a bare name to every script of that name, and a longer path to one', () => {
    const twins = ['scripts/_lib/twin-demo.mjs', 'scripts/twin-demo.mjs'];
    expect(spawnedScriptsOf("'twin-demo.mjs'", twins)).toEqual(twins);
    expect(spawnedScriptsOf("'./twin-demo.mjs'", twins)).toEqual(twins);
    expect(spawnedScriptsOf("'scripts/twin-demo.mjs'", twins)).toEqual([
      'scripts/twin-demo.mjs',
    ]);
    expect(spawnedScriptsOf("'_lib/twin-demo.mjs'", twins)).toEqual([
      'scripts/_lib/twin-demo.mjs',
    ]);
  });
});

describe('scriptFilesOf', () => {
  it('lists the scripts under scripts/ and .githooks/, sorted, and leaves out tests and other files', () => {
    const root = treeOf({
      'scripts/z-demo.mjs': '',
      'scripts/_lib/a-demo.cjs': '',
      'scripts/_lib/typed-demo.ts': '',
      'scripts/_lib/a-demo.test.mjs': '',
      'scripts/_lib/b-demo.spec.ts': '',
      'scripts/notes-demo.md': '',
      'scripts/job-demo.py': '',
      '.githooks/hook-demo.mjs': '',
      '.githooks/pre-demo': '',
      'api/other-demo.mjs': '',
    });
    expect(scriptFilesOf(root)).toEqual([
      '.githooks/hook-demo.mjs',
      'scripts/_lib/a-demo.cjs',
      'scripts/_lib/typed-demo.ts',
      'scripts/z-demo.mjs',
    ]);
  });

  it('takes a tree with no .githooks folder', () => {
    expect(scriptFilesOf(treeOf({ 'scripts/only-demo.mjs': '' }))).toEqual([
      'scripts/only-demo.mjs',
    ]);
  });
});

describe('spawnGapsOf, on a made-up tree', () => {
  const TEST = 'scripts/_lib/demo.cli.test.mjs';
  const RUN = 'scripts/run-demo.mjs';
  const tree = () =>
    treeOf({
      // imports a helper that reaches covered.ts, names run-demo.mjs, builds
      // another script's name at run time, and names a file no script has
      [TEST]: [
        "import { shared } from './demo-helper.mjs';",
        "const RUN = 'run-demo.mjs';",
        "const LATER = ['run', 'later'].join('-') + '.mjs';",
        "const NONE = 'unrelated.mjs';",
      ].join('\n'),
      'scripts/_lib/demo-helper.mjs': "import '../../api/_lib/covered.ts';\n",
      [RUN]: [
        "import { a } from '../api/_lib/direct.js';",
        "import { c } from '../api/_lib/covered.js';",
        "import type { T } from '../api/_lib/types-only.ts';",
        "import { m } from './_lib/mid-demo.mjs';",
        "const lazy = await import('../src/lazy-demo.ts');",
        "import './gone-demo.mjs';",
      ].join('\n'),
      'scripts/_lib/mid-demo.mjs': "import '../../api/_lib/deep.ts';\n",
      'scripts/run-later.mjs': "import '../api/_lib/later-only.ts';\n",
      'api/_lib/direct.ts': 'export const a = 1;\n',
      'api/_lib/covered.ts': 'export const c = 1;\n',
      'api/_lib/types-only.ts': 'export type T = 1;\n',
      'api/_lib/deep.ts': "import { x } from './deeper.js';\n",
      'api/_lib/deeper.ts': 'export const x = 1;\n',
      'api/_lib/later-only.ts': 'export const l = 1;\n',
      'src/lazy-demo.ts': 'export const z = 1;\n',
    });

  it('lists each src/ or api/ file a spawned script reaches that the test does not import, with its chain', () => {
    const { gaps } = spawnGapsOf(tree(), [TEST]);
    expect(gaps).toEqual([
      {
        test: TEST,
        script: RUN,
        file: 'api/_lib/deep.ts',
        chain: [RUN, 'scripts/_lib/mid-demo.mjs', 'api/_lib/deep.ts'],
      },
      {
        test: TEST,
        script: RUN,
        file: 'api/_lib/deeper.ts',
        chain: [
          RUN,
          'scripts/_lib/mid-demo.mjs',
          'api/_lib/deep.ts',
          'api/_lib/deeper.ts',
        ],
      },
      {
        test: TEST,
        script: RUN,
        file: 'api/_lib/direct.ts',
        chain: [RUN, 'api/_lib/direct.ts'],
      },
      {
        test: TEST,
        script: RUN,
        file: 'src/lazy-demo.ts',
        chain: [RUN, 'src/lazy-demo.ts'],
      },
    ]);
  });

  it('leaves out a file the test reaches itself, a type-only import, and a script it can not see', () => {
    const files = spawnGapsOf(tree(), [TEST]).gaps.map(({ file }) => file);
    // reached through the test's own import of demo-helper.mjs
    expect(files).not.toContain('api/_lib/covered.ts');
    // an import the transform drops
    expect(files).not.toContain('api/_lib/types-only.ts');
    // THE KNOWN LIMIT: run-later.mjs is named by a name built at run time, so
    // the scan never meets it. If the scan learns to see such names, this
    // expectation changes on purpose.
    expect(files).not.toContain('api/_lib/later-only.ts');
  });

  it('names an import of a spawned script that resolves to no file, with the importer', () => {
    expect(spawnGapsOf(tree(), [TEST]).unresolved).toEqual([
      {
        test: TEST,
        script: RUN,
        importer: RUN,
        target: 'scripts/gone-demo.mjs',
      },
    ]);
  });

  it('does not fail on an unresolved import in the test itself', () => {
    const root = treeOf({
      [TEST]: "const SRC = \"import './fixture-only.mjs';\"; 'run-demo.mjs';",
      [RUN]: '',
    });
    expect(spawnGapsOf(root, [TEST])).toEqual({ gaps: [], unresolved: [] });
  });

  it('reports a script for each spawn test that names it', () => {
    const root = treeOf({
      'scripts/_lib/one.cli.test.mjs': "'run-demo.mjs'",
      'scripts/_lib/two.cli.test.mjs': "'run-demo.mjs'",
      [RUN]: "import '../api/_lib/shared.ts';",
      'api/_lib/shared.ts': '',
    });
    expect(
      spawnGapsOf(root, [
        'scripts/_lib/one.cli.test.mjs',
        'scripts/_lib/two.cli.test.mjs',
      ]).gaps.map(({ test, file }) => [test, file]),
    ).toEqual([
      ['scripts/_lib/one.cli.test.mjs', 'api/_lib/shared.ts'],
      ['scripts/_lib/two.cli.test.mjs', 'api/_lib/shared.ts'],
    ]);
  });

  it('finds nothing for a test that names no script, and takes a tree with no .githooks', () => {
    const root = treeOf({ [TEST]: "const NONE = 'unrelated.mjs';" });
    expect(spawnGapsOf(root, [TEST])).toEqual({ gaps: [], unresolved: [] });
  });

  it('puts a gap, its test, its script, the file and the chain in one line', () => {
    expect(
      describeGap({
        test: TEST,
        script: RUN,
        file: 'api/_lib/deep.ts',
        chain: [RUN, 'scripts/_lib/mid-demo.mjs', 'api/_lib/deep.ts'],
      }),
    ).toBe(
      `${TEST} runs ${RUN}, which reaches api/_lib/deep.ts ` +
        `(${RUN} -> scripts/_lib/mid-demo.mjs -> api/_lib/deep.ts); a change ` +
        `to api/_lib/deep.ts selects ${TEST} by no graph: add a RULES row ` +
        `for api/_lib/deep.ts that names ${TEST}`,
    );
  });
});

describe('the scripts a spawn test runs', () => {
  const spawnTests = [...SPAWN_TEST_FILES, ...SCRIPTS_SPAWN_TEST_FILES];
  let scan = { gaps: [], unresolved: [] };

  // About 40 spawn tests and the scripts they name: under a second idle, and
  // run here for the same reason as the walk above, so a loaded gate can't
  // stretch it past the testTimeout.
  beforeAll(() => {
    scan = spawnGapsOf(REPO_ROOT, spawnTests);
  }, 120_000);

  it('reads both configs spawn lists, every file there once', () => {
    expect(spawnTests.length).toBeGreaterThan(30);
    expect(new Set(spawnTests).size).toBe(spawnTests.length);
    expect(spawnTests.filter((file) => !statExists(file))).toEqual([]);
    expect(spawnTests).toContain(GREEK_NOPE_TEST);
    expect(spawnTests).toContain('api/__tests__/no-database-guard.test.ts');
  });

  it('finds the scripts a real spawn test runs, and a src/ or api/ file behind them', () => {
    const source = readFileSync(path.join(REPO_ROOT, GREEK_NOPE_TEST), 'utf8');
    expect(spawnedScriptsOf(source, scriptFilesOf(REPO_ROOT))).toEqual(
      expect.arrayContaining([
        'scripts/backfill-greek-flow-etf-0dte.mjs',
        'scripts/backfill-greek-flow-etf.mjs',
        'scripts/backfill-nope.mjs',
      ]),
    );
    // the reason for the RULES row below: the test imports none of these
    const bulk = scan.gaps.filter(
      ({ test, file }) =>
        test === GREEK_NOPE_TEST && file === 'api/_lib/bulk-upsert.ts',
    );
    expect(bulk.map(({ script }) => script)).toEqual([
      'scripts/backfill-greek-flow-etf-0dte.mjs',
      'scripts/backfill-greek-flow-etf.mjs',
      'scripts/backfill-nope.mjs',
    ]);
    expect(bulk[0].chain).toEqual([
      'scripts/backfill-greek-flow-etf-0dte.mjs',
      'scripts/_lib/greek-nope-backfill.mjs',
      'api/_lib/bulk-upsert.ts',
    ]);
  });

  it('follows every import of every script a spawn test runs', () => {
    expect(
      scan.unresolved,
      'an import of a spawned script names no file, so what it reaches is ' +
        'unknown: fix the import, or the scan if it reads the file wrong',
    ).toEqual([]);
  });

  it('covers every src/ or api/ file a spawned script reaches, by the test importing it or a RULES row', () => {
    const uncovered = scan.gaps.filter(
      ({ test, file }) => !rulesFor([file]).includes(test),
    );
    expect(
      uncovered.map(describeGap),
      'these tests run a script that reaches a src/ or api/ file the test ' +
        'does not import, and no RULES row names the test for it: a change ' +
        'to the file would pass the app tier unrun',
    ).toEqual([]);
  });
});
