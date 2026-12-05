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
} from './gate-plan.mjs';
import { STAGES } from './gate-stages.mjs';

const PACKAGE_JSON = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);
const REVIEW_STEPS = PACKAGE_JSON.scripts['review:steps'];

const ALL_STAGES = STAGES.map(({ id }) => id);

const NIGHTLY_TEST = 'scripts/_lib/nightly-push-window.test.mjs';
const DEPLOY_GATE_TEST = 'scripts/_lib/deploy-gate.test.mjs';
const CI_SPLIT_TEST = 'scripts/_lib/ci-split.test.mjs';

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
    ['vitest.scripts.config.ts', 'global'],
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
    ['uw-stream/src/futures_front_month.py', 'guarded'],
    ['ml/tests/fixtures/takeit_parity_fixture.json', 'guarded'],
    ['ml/data/takeit/model.json', 'guarded'],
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
    // scripts: JS under scripts/, everything under scripts/_lib/, git hooks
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
    ['sidecar/requirements.txt', 'python'],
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
    [['nightly/Dockerfile'], [NIGHTLY_TEST]],
    [['nightly/src/main.py'], [NIGHTLY_TEST]],
    [['nightly/src/constants.py'], [NIGHTLY_TEST]],
    [['.githooks/pre-push'], [NIGHTLY_TEST]],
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
      extraTests: [NIGHTLY_TEST, 'scripts/_lib/'],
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
      paths: [],
      reason: 'git could not list the changes',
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

describe('stagesFor', () => {
  it.each([
    ['full', { full: true, areas: [] }, ALL_STAGES],
    ['full with docs', { full: true, areas: ['docs'] }, ALL_STAGES],
    ['app', { full: false, areas: ['app'] }, ALL_STAGES],
    ['app and scripts', { full: false, areas: ['scripts', 'app'] }, ALL_STAGES],
    ['global', { full: false, areas: ['global'] }, ALL_STAGES],
    [
      'scripts',
      { full: false, areas: ['scripts'] },
      ['type-check', 'eslint', 'prettier', 'vitest', 'seal'],
    ],
    [
      'scripts and docs',
      { full: false, areas: ['scripts', 'docs'] },
      ['type-check', 'eslint', 'prettier', 'vitest', 'seal'],
    ],
    [
      'scripts and guarded',
      { full: false, areas: ['guarded', 'scripts'] },
      ['type-check', 'eslint', 'prettier', 'vitest', 'seal'],
    ],
    ['guarded', { full: false, areas: ['guarded'] }, ['vitest', 'seal']],
    [
      'guarded and python',
      { full: false, areas: ['guarded', 'python'] },
      ['vitest', 'seal'],
    ],
    ['docs', { full: false, areas: ['docs'] }, ['seal']],
    ['python', { full: false, areas: ['python'] }, ['seal']],
    ['none', { full: false, areas: ['none'] }, ['seal']],
    [
      'docs, python and none',
      { full: false, areas: ['docs', 'python', 'none'] },
      ['seal'],
    ],
    ['no areas', { full: false, areas: [] }, ['seal']],
  ])('%s runs %j', (_label, plan, stages) => {
    expect(stagesFor(plan)).toEqual(stages);
  });

  it('only names stage ids that gate-stages knows', () => {
    for (const areas of [['scripts'], ['guarded'], ['docs'], ['app']]) {
      for (const id of stagesFor({ full: false, areas })) {
        expect(ALL_STAGES).toContain(id);
      }
    }
  });

  it('keeps the stages in chain order', () => {
    const stages = stagesFor({ full: false, areas: ['scripts'] });
    expect(stages).toEqual(ALL_STAGES.filter((id) => stages.includes(id)));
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
        'vitest run scripts/_lib/',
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
      'node scripts/review-gate.mjs seal',
    ].join(' && ');
    expect(chainFor(scriptsPlan, { 'review:steps': steps })).toBe(
      [
        'node scripts/review-gate.mjs clear',
        'npm run type-check:scripts',
        'eslint . --max-warnings 0',
        'prettier --check "x/**"',
        'vitest run scripts/_lib/',
        'node scripts/review-gate.mjs seal',
      ].join(' && '),
    );
  });

  it('runs only the guarded tests for a guarded plan', () => {
    expect(chainFor(guardedPlan, PACKAGE_JSON.scripts)).toBe(
      `node scripts/review-gate.mjs clear && vitest run ${NIGHTLY_TEST} && node scripts/review-gate.mjs seal`,
    );
  });

  it('needs no ESLint or Prettier segment for a guarded plan', () => {
    expect(
      chainFor(guardedPlan, {
        'review:steps': 'node scripts/review-gate.mjs clear',
      }),
    ).toBe(
      `node scripts/review-gate.mjs clear && vitest run ${NIGHTLY_TEST} && node scripts/review-gate.mjs seal`,
    );
  });

  it('lists every test of a plan that mixes scripts and guarded files', () => {
    const plan = planFor(['scripts/a.mjs', 'nightly/src/constants.py']);
    const chain = chainFor(plan, PACKAGE_JSON.scripts);
    expect(chain).toContain(`vitest run ${NIGHTLY_TEST} scripts/_lib/ && `);
    expect(chain).toContain('npm run type-check:scripts');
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
    const guardedNoTests = { full: false, areas: ['guarded'], extraTests: [] };
    expect(() => chainFor(guardedNoTests, PACKAGE_JSON.scripts)).toThrow(
      'a vitest stage with no tests would run the whole suite',
    );
    const scriptsNoTests = { full: false, areas: ['scripts'], extraTests: [] };
    expect(() => chainFor(scriptsNoTests, PACKAGE_JSON.scripts)).toThrow(
      'a vitest stage with no tests would run the whole suite',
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

  it('prints areas, the file count and the merge-base', () => {
    const plan = planFor(['scripts/a.mjs', 'scripts/b.mjs', 'README.md']);
    expect(formatPlanLine(plan, { mergeBase: MERGE_BASE })).toBe(
      'review-gate: plan scripts+docs, 3 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
    );
  });

  it('cuts a full merge-base to nine characters', () => {
    const plan = planFor(['scripts/a.mjs']);
    expect(
      formatPlanLine(plan, {
        mergeBase: '66d0aaf68c1e2b34f5a6978d0e1f2a3b4c5d6e7f',
      }),
    ).toBe(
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

  it('parses the example line from the spec', () => {
    expect(
      parsePlanLine(
        'review-gate: plan scripts+docs, 3 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
      ),
    ).toEqual({ full: false, areas: ['scripts', 'docs'] });
  });

  it('parses a full plan line, which names no areas', () => {
    expect(
      parsePlanLine('review-gate: plan full, CI; --full runs everything'),
    ).toEqual({ full: true, areas: [] });
    expect(
      parsePlanLine(
        'review-gate: plan full, 2 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
      ),
    ).toEqual({ full: true, areas: [] });
  });

  it('parses a plan with no areas', () => {
    expect(
      parsePlanLine(
        'review-gate: plan nothing, 0 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
      ),
    ).toEqual({ full: false, areas: [] });
  });

  it('accepts the npm : prefix PowerShell puts on a stderr line', () => {
    expect(
      parsePlanLine(
        'npm : review-gate: plan app+docs, 4 changed files since origin/main (merge-base 66d0aaf68); --full runs everything',
      ),
    ).toEqual({ full: false, areas: ['app', 'docs'] });
    expect(
      parsePlanLine(
        'npm : review-gate: plan full, --full; --full runs everything',
      ),
    ).toEqual({ full: true, areas: [] });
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
      [['api/x.ts'], {}],
      [['package.json'], {}],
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
      });
    }
  });
});
