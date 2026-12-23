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
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AREAS,
  AREA_PATTERNS,
  NOTHING_TO_CHECK,
  RULES,
  SEALED_AREAS,
  buildPlan,
  chainFor,
  classifyPath,
  formatPlanLine,
  isNothingToCheck,
  matchesPath,
  parsePlanLine,
  rulesFor,
  shouldClearCaches,
  stagesFor,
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
    ['scripts/README.md', 'docs'],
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

/** A relative import in source: `from './x'`, `import './x'`, `import('./x')`. */
const RELATIVE_IMPORT = /\b(?:from|import)[\s(]+['"](\.{1,2}\/[^'"]+)['"]/g;

/** A file the walk reads for imports of its own. */
const SOURCE_FILE = /\.(?:mjs|cjs|js|mts|ts)$/;

/**
 * The files reached from `entries` (repo-relative, forward slashes) by
 * relative imports, followed through every file they import. Lines that are
 * only a comment are skipped, and an import is read wherever it ends, so a
 * multi-line `import {\n a,\n} from './x.mjs'` counts.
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
    const code = readFileSync(path.join(root, file), 'utf8')
      .split(/\r?\n/)
      .filter((line) => !/^\s*(?:\*|\/\/|\/\*)/.test(line))
      .join('\n');
    for (const [, specifier] of code.matchAll(RELATIVE_IMPORT)) {
      const target = path.posix.join(path.posix.dirname(file), specifier);
      edges.push({ importer: file, target });
      if (!existsSync(path.join(root, target))) missing.push(target);
      else if (SOURCE_FILE.test(target)) queue.push(target);
    }
  }
  return { reached: [...seen].sort(), edges, missing };
}

describe('the _lib modules the global gate scripts import', () => {
  const scratch = [];
  afterEach(() => {
    for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true });
  });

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
      // a glob pattern gets a concrete file in the folder it names
      const sample = pattern.replace('*', 'sample.json');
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
    [['api/x.ts', 'README.md'], []],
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
    ['an app path', ['api/x.ts'], {}],
    ['a global path', ['package.json'], {}],
    ['a global path among docs', ['README.md', 'package.json'], {}],
    ['an unknown path', ['LICENSE'], {}],
    ['git failing', null, {}],
    ['--full', [], { full: true }],
    ['CI', [], { ci: true }],
    ['--full with docs only', ['README.md'], { full: true }],
  ])('plans full for %s', (_label, paths, options) => {
    expect(planFor(paths, options).full).toBe(true);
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
    // full in Phase 2 only because of an app path: the cache keys cover it
    ['an app path', ['api/x.ts'], {}, false],
    ['an app path with scripts', ['api/x.ts', 'scripts/a.mjs'], {}, false],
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
      planFor(['api/x.ts']),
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

  it.each([
    ['a full plan', planFor(['package.json'])],
    ['a scripts plan', scriptsPlan],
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
    ['app+docs', ['app', 'docs']],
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
    // A plan runs a Vitest stage only for a scripts or guarded area, so
    // brackets on a label with neither are not from this gate.
    ['brackets on docs, which has no tests', 'docs [vitest]'],
    ['brackets on python, which has no tests', 'python [scripts-vitest]'],
    ['brackets on app, which has no tests', 'app [vitest]'],
    ['brackets on none, which has no tests', 'none [vitest+scripts-vitest]'],
    ['brackets on several untested areas', 'docs+python [vitest]'],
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
        'npm : review-gate: plan app+docs, 4 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
      ),
    ).toEqual({ full: false, areas: ['app', 'docs'], vitest: [] });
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
