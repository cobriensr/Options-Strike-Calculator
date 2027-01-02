import { availableParallelism } from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';

/**
 * The Vitest config of the `scripts/_lib/` tests, loaded only through
 * `--config vitest.scripts.config.ts` (`npm run test:scripts`). Never name it
 * `vitest.config.ts`, which Vitest would load by default, before
 * `vite.config.ts`, for every bare `vitest` command.
 *
 * It stands alone: it does not import `vite.config.ts` and has no plugins, no
 * `define` and no coverage block. The app's plugins do nothing for these
 * tests, and the app's coverage is measured without them. Some of the tests do
 * import `src/` and `api/` code, so the rule is narrower: no scripts test may
 * import a module that reads one of `define`'s names (`__BUILD_SHA__` and
 * `import.meta.env.VITE_SENTRY_DSN`, which only `src/main.tsx` reads) or one
 * that needs the app's Vite plugins. This config has neither, so
 * `__BUILD_SHA__` would throw a ReferenceError there.
 *
 * Its `test` settings repeat the ones in `vite.config.ts` that a test file
 * feels (globals, both timeouts, the setup file, the deps-sync globalSetup,
 * the worker's `execArgv`), and scripts/_lib/spawn-test-group.test.mjs fails
 * when they drift apart.
 *
 * `vite.config.ts` collects none of these files: its `TEST_INCLUDE` holds
 * `src/` and `api/` only, and scripts/_lib/spawn-test-group.test.mjs fails when
 * a test file is in both configs.
 *
 * Spec: docs/superpowers/specs/2026-12-05-scripts-test-split-design.md.
 */

/** Every test file under scripts/_lib/, which this config collects. */
export const SCRIPTS_TEST_INCLUDE = ['scripts/_lib/**/*.{test,spec}.{ts,mjs}'];

/**
 * The scripts test files that start child processes (git, node, a nested
 * vitest): the `scripts-spawn` project below. Repo-relative, sorted. It
 * includes exactly these and `scripts-main` excludes exactly these, so a file
 * is in one project and never both or neither. A test that starts a child
 * process but is missing here fails scripts/_lib/spawn-test-group.test.mjs;
 * so does an entry whose file is gone. That test's header says what counts as
 * starting a child process, and when a file that mocks that module outright
 * stays in `scripts-main`.
 */
export const SCRIPTS_SPAWN_TEST_FILES = [
  'scripts/_lib/backfill-cli.test.mjs',
  'scripts/_lib/backfill-sidecar-startup.test.mjs',
  'scripts/_lib/backup-dir-from-git.test.mjs',
  'scripts/_lib/build-output.test.mjs',
  'scripts/_lib/candles-backfill.test.mjs',
  'scripts/_lib/coverage-floor.test.mjs',
  'scripts/_lib/deps-sync-entry.test.mjs',
  'scripts/_lib/deps-sync-global-setup.test.mjs',
  'scripts/_lib/deps-sync.test.mjs',
  'scripts/_lib/flow-data-backfill.test.mjs',
  'scripts/_lib/format-staged.test.mjs',
  'scripts/_lib/full-gate-gh.test.mjs',
  'scripts/_lib/full-gate-github.test.mjs',
  'scripts/_lib/full-gate-paths.test.mjs',
  'scripts/_lib/full-gate-push.test.mjs',
  'scripts/_lib/full-gate-record.test.mjs',
  'scripts/_lib/full-gate-snapshot.test.mjs',
  'scripts/_lib/gate-changes.git.test.mjs',
  'scripts/_lib/gate-lock.test.mjs',
  'scripts/_lib/gate-runner.test.mjs',
  'scripts/_lib/gate-select.cli.test.mjs',
  'scripts/_lib/gate-time-limits-reporter.spawn.test.mjs',
  'scripts/_lib/git-run.test.mjs',
  'scripts/_lib/greek-nope-backfill.cli.test.mjs',
  'scripts/_lib/ignored-adds.cleanup.test.mjs',
  'scripts/_lib/ignored-adds.test.mjs',
  'scripts/_lib/index-candle-history-cli.test.ts',
  'scripts/_lib/net-prem-ticks-backfill.test.mjs',
  'scripts/_lib/nightly-push-window.test.mjs',
  'scripts/_lib/pre-push.test.mjs',
  'scripts/_lib/private-content.hook.test.mjs',
  'scripts/_lib/prune-worktrees.ledger.test.mjs',
  'scripts/_lib/prune-worktrees.races.test.mjs',
  'scripts/_lib/prune-worktrees.test.mjs',
  'scripts/_lib/review-gate.cli.test.mjs',
  'scripts/_lib/review-gate.plan.cli.test.mjs',
  'scripts/_lib/review-gate.test.mjs',
  'scripts/_lib/review-summary.test.mjs',
  'scripts/_lib/scratch-git.test.mjs',
  'scripts/_lib/session-status.cli.test.mjs',
  'scripts/_lib/spawn-timeout.test.mjs',
  'scripts/_lib/spec-review-check.cli.test.mjs',
  'scripts/_lib/sync-deps.test.mjs',
  'scripts/_lib/tooling-syntax.test.mjs',
  'scripts/_lib/uw-stream-push-window.test.mjs',
  'scripts/_lib/vercel-build-file-set.test.mjs',
  'scripts/_lib/watch-deploy.cli.test.mjs',
];

export default defineConfig({
  test: {
    globals: true,
    // Node, not the app's jsdom: no scripts test needs the DOM, so none pays
    // its setup. Every scripts test also still starts with
    // `// @vitest-environment node`; nothing enforces that any more, since
    // scripts/_lib/test-environment-lines.test.mjs reads only the api/ tests.
    environment: 'node',
    testTimeout: 15_000,
    // The app config's hook limit, for the same reason: a loaded machine
    // stretches the git fixtures' beforeAll (scratch-git.fixtures.mjs sets its
    // own 600 s).
    hookTimeout: 60_000,
    // The app config's flag, because this config stands alone and would not
    // inherit it: Node 24's wasm code GC crash kills a worker that boots
    // PGlite instances, and about 40 scripts tests import PGlite. Why, the
    // numbers and when to remove it: see `execArgv` in vite.config.ts.
    // scripts/_lib/vitest-scripts-wasm-code-gc.test.mjs pins this line.
    execArgv: ['--no-wasm-code-gc'],
    setupFiles: ['./src/__tests__/setup.ts'],
    // Stops every run of this config, a hand-run `npx vitest run --config
    // vitest.scripts.config.ts <file>` included, when node_modules is out of
    // step with package-lock.json (docs/superpowers/specs/deps-sync-2026-12-02.md).
    // A bare path, with no leading dot-slash, as in vite.config.ts:
    // spawn-test-group.test.mjs imports this file and follows its dot-slash
    // literals, and one here would reach deps-sync.mjs, which runs git, and
    // make that test itself one that must be listed in SCRIPTS_SPAWN_TEST_FILES.
    globalSetup: ['scripts/_lib/deps-sync-global-setup.mjs'],
    // As in vite.config.ts: the commit gate's reporter list for its own chain,
    // else an empty list, which leaves the pick to Vitest (never `undefined`).
    reporters: process.env.REVIEW_GATE_VITEST_REPORTERS
      ? JSON.parse(process.env.REVIEW_GATE_VITEST_REPORTERS)
      : [],
    // No `include` here, on purpose: a project that extends this config gets
    // its own `include` concatenated onto the root one (vite's mergeConfig
    // joins arrays), so a root list would put every test file in
    // `scripts-spawn` too.
    //
    // Two projects, run one after the other (sequence.groupOrder), so the tests
    // that start child processes never share the CPU with the full-width run.
    // The orders are 1 and 2, not 0 and 1: a project at order 0 whose
    // maxWorkers is 1 (VITEST_MAX_WORKERS=1, --no-file-parallelism, or a
    // 2-CPU machine) is moved into vitest's `sequential` group, which runs after
    // every other group. Why a split at all, and the width: see the `spawn`
    // project in vite.config.ts (docs/superpowers/specs/gate-spawn-test-group-2026-11-19.md).
    projects: [
      {
        extends: true,
        test: {
          name: 'scripts-spawn',
          include: SCRIPTS_SPAWN_TEST_FILES,
          sequence: { groupOrder: 1 },
          // The app's `spawn` width: 6, or fewer where the machine has fewer
          // cores (vitest's own default is cores - 1, at least 1).
          maxWorkers: Math.min(6, Math.max(1, availableParallelism() - 1)),
        },
      },
      {
        extends: true,
        test: {
          name: 'scripts-main',
          include: SCRIPTS_TEST_INCLUDE,
          exclude: [...configDefaults.exclude, ...SCRIPTS_SPAWN_TEST_FILES],
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
});
