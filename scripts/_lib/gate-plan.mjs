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
 * the stage ids from gate-stages.mjs): never node_modules, so no picomatch.
 * Paths are matched with `path.posix.matchesGlob`, which skips dot segments
 * (`uw-stream/.gitignore` doesn't match `uw-stream/**`, and
 * `.claude/skills/x/SKILL.md` doesn't match `**\/*.md`), so `matchesPath`
 * handles the forms this file uses itself and leaves only the rest to it.
 *
 * Phase 2 of the plan: any `app` path still gives the full plan. Phase 3
 * gives `app` its own selected-tests chain.
 */
import path from 'node:path';
import { STAGES } from './gate-stages.mjs';

/** @typedef {'global' | 'guarded' | 'app' | 'scripts' | 'docs' | 'python' | 'none'} Area */
/**
 * @typedef {object} Plan
 * @property {boolean} full Every check runs, as before the tiers.
 * @property {string[]} areas Every area the changed paths are in, in AREAS
 *   order. A path that matches no area is not listed: it makes the plan full.
 * @property {string[]} extraTests Vitest file filters for the non-full chain:
 *   the tests the RULES name for the changed paths, then `scripts/_lib/` when
 *   `scripts` is in `areas`.
 * @property {string[]} paths The changed paths: normalized, unique, sorted.
 * @property {string} reason Why the plan is full when the changed paths
 *   aren't the cause: `--full`, `CI` or `git could not list the changes`.
 *   Empty otherwise.
 */

/**
 * The areas, in the order a path is matched against them: the first match
 * wins, and a path that matches none is `unknown`.
 */
export const AREAS = Object.freeze([
  'global',
  'guarded',
  'app',
  'scripts',
  'docs',
  'python',
  'none',
]);

/** The areas whose checks run in the gate, so the seal records them. */
export const SEALED_AREAS = Object.freeze([
  'global',
  'guarded',
  'app',
  'scripts',
]);

/**
 * The prefixes of the `scripts/_lib/` modules that make up the gate: the
 * spec's list, plus the modules the global gate scripts import that it left
 * out (`gate-lock`, `git-run`, `npm-sweep`, `sync-spawn`), the stage list
 * both gate-plan and review-summary import (`gate-stages`) and the test of
 * scripts/sync-deps.mjs (`sync-deps`). gate-plan.test.mjs reads those
 * scripts' imports and fails when one isn't global, so the list can't drift.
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
  'coverage-floor',
  'build-output',
  'deps-sync',
  'sync-deps',
  'sync-spawn',
  'git-run',
  'npm-sweep',
];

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
    'vitest.scripts.config.ts',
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
    'scripts/check-deps-sync.mjs',
    'scripts/sync-deps.mjs',
    'scripts/gate-select.mjs',
    '.githooks/pre-commit',
    ...GATE_LIB_PREFIXES.map((prefix) => `scripts/_lib/${prefix}*`),
  ]),
  // Files outside the JS tree that a JS test reads. Each has a RULES row.
  guarded: Object.freeze([
    'ml/src/options_features/calendar.py',
    'ml/src/setups_backtest/econ_calendar.csv',
    'ml/src/utils/__init__.py',
    'uw-stream/src/futures_front_month.py',
    'ml/tests/fixtures/takeit_parity_fixture.json',
    'ml/data/takeit/*',
    'nightly/Dockerfile',
    'nightly/src/main.py',
    'nightly/src/constants.py',
    'docs/superpowers/specs/cron-monitor-coverage-2026-10-29.md',
    '.github/workflows/ci.yml',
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
  ]),
  docs: Object.freeze(['docs/**', '*.md', 'pine/**']),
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

/**
 * The tests that read a file the JS tree doesn't import, so no graph finds
 * them (spec Facts, "Tests whose inputs are not imports"). The `guarded` area
 * runs these for the files it covers; Phase 3 adds the `app` rows.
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
      pattern: 'uw-stream/src/futures_front_month.py',
      tests: ['api/__tests__/futures-front-month-python-sql-pglite.test.ts'],
      why: 'futures-front-month-python-sql-pglite.test.ts runs the SQL it holds',
    },
    {
      pattern: 'ml/tests/fixtures/takeit_parity_fixture.json',
      tests: ['api/__tests__/takeit-score.parity.test.ts'],
      why: 'takeit-score.parity.test.ts scores its rows',
    },
    {
      pattern: 'ml/data/takeit/*',
      tests: ['api/__tests__/takeit-score.parity.test.ts'],
      why: 'takeit-score.parity.test.ts loads the bundle from this folder',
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
      pattern: '.githooks/pre-push',
      tests: ['scripts/_lib/nightly-push-window.test.mjs'],
      why: 'nightly-push-window.test.mjs checks the hook file and its mode',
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
  ].map((rule) =>
    Object.freeze({ ...rule, tests: Object.freeze([...rule.tests]) }),
  ),
);

/** What the `scripts` area adds to the vitest filters: every scripts/_lib test. */
const SCRIPTS_TESTS = 'scripts/_lib/';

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
function normalizePath(filePath) {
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
 * `unknown`, which gives the full plan.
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
 * The plan for a set of changed paths.
 *
 * It is full when git failed (`paths` is null), when `--full` or CI asks for
 * it, or when a changed path is `global`, `unknown` or (until Phase 3) `app`.
 *
 * @param {{ paths: string[] | null, full: boolean, ci: boolean }} input
 * @returns {Plan}
 */
export function buildPlan({ paths, full, ci }) {
  const kept =
    paths === null ? [] : [...new Set(paths.map(normalizePath))].sort(byText);
  const found = new Set(kept.map(classifyPath));
  const areas = AREAS.filter((area) => found.has(area));
  const extraTests = rulesFor(kept);
  if (areas.includes('scripts')) extraTests.push(SCRIPTS_TESTS);
  return {
    full:
      paths === null ||
      full ||
      ci ||
      found.has('unknown') ||
      areas.includes('global') ||
      areas.includes('app'),
    areas,
    extraTests,
    paths: kept,
    reason: reasonFor({ paths, full, ci }),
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

const SCRIPTS_STAGES = stageList([
  'type-check',
  'eslint',
  'prettier',
  'vitest',
  'seal',
]);
const GUARDED_STAGES = stageList(['vitest', 'seal']);
const SEAL_ONLY = stageList(['seal']);

/**
 * Whether the plan runs the gate's whole chain: a full plan, or an area that
 * needs it (`app` until Phase 3, `global` always).
 *
 * @param {{ full: boolean, areas: string[] }} plan
 * @returns {boolean}
 */
function runsEverything(plan) {
  return (
    plan.full || plan.areas.includes('app') || plan.areas.includes('global')
  );
}

/**
 * The stage ids the plan runs, from gate-stages.mjs's STAGES. A stage a plan
 * leaves out shows in the summary as skipped.
 *
 * @param {{ full: boolean, areas: string[] }} plan
 * @returns {string[]}
 */
export function stagesFor(plan) {
  if (runsEverything(plan)) return [...STAGE_IDS];
  if (plan.areas.includes('scripts')) return [...SCRIPTS_STAGES];
  if (plan.areas.includes('guarded')) return [...GUARDED_STAGES];
  return [...SEAL_ONLY];
}

/**
 * Whether only the seal runs: every changed path is in `docs`, `python` or
 * `none`, or nothing changed.
 *
 * @param {{ full: boolean, areas: string[] }} plan
 * @returns {boolean}
 */
export function isNothingToCheck(plan) {
  const stages = stagesFor(plan);
  return stages.length === 1 && stages[0] === 'seal';
}

/**
 * Whether the run deletes `.cache/` before its chain. The cache keys miss
 * some inputs (a Tailwind bump for Prettier, an import resolved on disk for
 * ESLint), and dependency and config changes are `global`, so a full plan
 * that `--full`, CI, a git failure, or a `global` or `unknown` path caused
 * starts cold. A plan that is full only because of an `app` path keeps its
 * caches.
 *
 * @param {Plan} plan
 * @returns {boolean}
 */
export function shouldClearCaches(plan) {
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
 * flags and all.
 *
 * @param {string} steps The `review:steps` script.
 * @param {'eslint' | 'prettier'} tool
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
 * The shell command that runs the plan's stages. A full plan gets the
 * `review:steps` script as it stands. Any other plan gets
 * `clear && [type-check:scripts && eslint && prettier &&] vitest run <tests>
 * && seal`, with the ESLint and Prettier segments copied from `review:steps`
 * so their cache flags stay in one place.
 *
 * It throws for a plan that has nothing to run, and for a vitest stage with
 * no tests: a bare `vitest run` would run every test file.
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
  const stages = stagesFor(plan);
  const chain = [CLEAR_STEP];
  if (stages.includes('type-check')) {
    const steps = reviewSteps(scripts);
    chain.push(
      'npm run type-check:scripts',
      segmentFor(steps, 'eslint'),
      segmentFor(steps, 'prettier'),
    );
  }
  if (stages.includes('vitest')) {
    if (plan.extraTests.length === 0) {
      throw new Error('a vitest stage with no tests would run the whole suite');
    }
    chain.push(`vitest run ${plan.extraTests.join(' ')}`);
  }
  chain.push(SEAL_STEP);
  return chain.join(' && ');
}

const FULL_HINT = '--full runs everything';

/** What `npm run review` prints when the plan leaves only the seal to run. */
export const NOTHING_TO_CHECK = `review-gate: nothing to check for this plan; ${FULL_HINT}`;

/**
 * The plan's name in the plan line: `full`, the areas joined by `+`, or
 * `nothing` when no path changed.
 *
 * @param {Plan} plan
 * @returns {string}
 */
function labelOf(plan) {
  if (plan.full) return 'full';
  return plan.areas.length > 0 ? plan.areas.join('+') : 'nothing';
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
  return `review-gate: plan ${labelOf(plan)}, ${detail}; ${FULL_HINT}`;
}

/** The start of a plan line, which PowerShell may prefix with `npm : `. */
const PLAN_LINE = /^(?:\S+ : )?review-gate: plan ([a-z+]+), /;

/**
 * What a plan line says: whether the plan was full and, if not, its areas.
 * A full plan's line names no areas, so they come back empty. Any other line
 * is null.
 *
 * @param {string} line
 * @returns {{ full: boolean, areas: string[] } | null}
 */
export function parsePlanLine(line) {
  const match = PLAN_LINE.exec(line);
  if (match === null) return null;
  const label = match[1];
  if (label === 'full') return { full: true, areas: [] };
  if (label === 'nothing') return { full: false, areas: [] };
  const areas = label.split('+');
  return areas.every((area) => AREAS.includes(area))
    ? { full: false, areas }
    : null;
}
