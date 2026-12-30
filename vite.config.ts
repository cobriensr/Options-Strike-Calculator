import { availableParallelism } from 'node:os';
import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { visualizer } from 'rollup-plugin-visualizer';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import { vercelToolbar } from '@vercel/toolbar/plugins/vite';

const analyze = process.env.ANALYZE === 'true';

/**
 * Every test file this config collects: `src/` and `api/`. The scripts/_lib/
 * tests run under vitest.scripts.config.ts (`npm run test:scripts`), so
 * `npx vitest run scripts/_lib/<file>` finds no test file here and fails; run
 * one with `npm run test:scripts -- <file>`. This config never sets
 * `passWithNoTests`, so that failure stays loud
 * (scripts/_lib/spawn-test-group.test.mjs).
 */
export const TEST_INCLUDE = [
  'src/**/*.{test,spec}.{ts,tsx}',
  'api/**/*.{test,spec}.{ts,tsx}',
];

/**
 * The test files that start child processes (git, node, a nested vitest), the
 * `spawn` project below. Repo-relative, sorted. The `spawn` project includes
 * exactly these and the `main` project excludes exactly these, so a file is in
 * one project and never both or neither. A test that starts a child process
 * but is missing here fails scripts/_lib/spawn-test-group.test.mjs; so does an
 * entry whose file is gone. A file that replaces `node:child_process` outright,
 * with a `vi.mock` factory that takes no parameter, belongs in `main`: the mock
 * covers the imports of the files it imports, so they start nothing. Two things
 * still put it here. A use of the module past the mock, in it or in a file it
 * reaches (a `require`, `getBuiltinModule`, `vi.importActual`). And a file it
 * loads with `import()`, `require()` or `vi.importActual()` that names or
 * reaches the module, since the factory may be loading it and then it gets the
 * real module. A factory that wraps the real module does start children.
 *
 * The scripts/_lib/ tests that spawn are listed in
 * vitest.scripts.config.ts (SCRIPTS_SPAWN_TEST_FILES), for its own projects.
 */
export const SPAWN_TEST_FILES = [
  'api/__tests__/no-database-guard.test.ts',
  'api/__tests__/vercel-ignore-command.test.ts',
];

export default defineConfig({
  plugins: [
    tailwindcss(),
    react(),
    vercelToolbar(),
    analyze &&
      visualizer({
        open: true,
        filename: 'dist/bundle-stats.html',
        gzipSize: true,
      }),
    sentryVitePlugin({
      org: process.env.SENTRY_ORG,
      project: process.env.SENTRY_PROJECT,
      authToken: process.env.SENTRY_AUTH_TOKEN,
      telemetry: process.env.NODE_ENV === 'production',
      // Without this handler, a slow or hung Sentry source-map upload
      // can keep the Node event loop alive after vite emits dist/ —
      // Vercel waits for the build process to exit and times out the
      // whole deployment at 45 min (see incident 2026-05-19). Treating
      // upload failures as a warning lets the build process exit
      // cleanly; missing source maps for one deploy is much cheaper
      // than a stuck deploy queue.
      errorHandler: (err) => {
        console.warn(
          '[sentry-vite-plugin] source map upload failed; continuing:',
          err.message,
        );
      },
    }),
    VitePWA({
      // Switched from `generateSW` to `injectManifest` in Phase 2A.1 so
      // the custom `src/sw.ts` can ship a `push` event handler for Web
      // Push alerts (FuturesGammaPlaybook). All previous Workbox runtime
      // caching behavior is preserved in `src/sw.ts` — see that file's
      // header comment for the 1:1 mapping of each former rule.
      //
      // `registerType: 'prompt'` (was 'autoUpdate') so a new deployment
      // does not auto-replace the running SW behind the user's back. The
      // app entry calls `registerSW({ onNeedRefresh })` to surface a
      // "Reload" banner; clicking it triggers `updateSW(true)` which
      // posts SKIP_WAITING to the new SW. See src/lib/sw-update.ts.
      registerType: 'prompt',
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      manifest: {
        name: '0DTE Strike Calculator',
        short_name: '0DTE Calc',
        description:
          'Black-Scholes delta-based strike calculator for 0DTE SPX/SPY options',
        theme_color: '#0f172a',
        background_color: '#0f172a',
        display: 'standalone',
        orientation: 'portrait',
        icons: [
          {
            src: '/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: '/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
          },
          {
            src: '/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
      },
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,png,woff2}'],
      },
    }),
  ],
  define: {
    // Expose SENTRY_DSN to client (Vercel sets SENTRY_DSN, Vite needs VITE_ prefix)
    'import.meta.env.VITE_SENTRY_DSN': JSON.stringify(
      process.env.SENTRY_DSN ?? '',
    ),
    // Build-SHA canary: lets us detect if Vercel's build cache served a
    // stale function bundle by comparing the live console/footer SHA to
    // the commit that was actually pushed. Vercel injects
    // VERCEL_GIT_COMMIT_SHA on every build; local dev falls back to 'local'.
    __BUILD_SHA__: JSON.stringify(
      (process.env.VERCEL_GIT_COMMIT_SHA ?? 'local').slice(0, 7),
    ),
  },
  build: {
    sourcemap: 'hidden',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('lightweight-charts')) return 'charts';
          // Exact package names only: a bare `node_modules/react` prefix
          // also caught react-markdown, which dragged it and its
          // unified/micromark deps (~120 KB) into this preloaded chunk.
          // scripts/check-build-output.mjs fails the review if it returns.
          if (/node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id))
            return 'vendor';
          if (id.includes('@sentry')) return 'sentry';
          if (id.includes('xlsx')) return 'export';
          if (id.includes('src/data/vixRangeStats')) return 'vix-data';
        },
      },
    },
  },
  server: {
    port: process.env.PORT ? Number.parseInt(process.env.PORT) : 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: process.env.VITE_API_TARGET ?? 'http://localhost:3000',
        changeOrigin: true,
        secure: false,
        // Every /api request is proxied, so nothing under api/ may be
        // imported by browser code: Vite dev would serve it as a module
        // at /api/... (e.g. a JSON import as /api/...json?import), the
        // proxy would forward it to the backend, and the e2e specs'
        // page.route('**/api/**') would intercept it, leaving the app
        // blank. Shared data files live in src/ instead (see
        // src/data/flow-regime-baseline.json).
      },
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    testTimeout: 15_000,
    // Vitest's hook default is 10 s. The PGlite suites build a database in
    // beforeAll or per test in beforeEach (the futures suites also rebuild a
    // fixture world), and a loaded machine stretches that. Measured
    // 2026-11-13, one full `vitest run --coverage` with other sessions holding
    // the CPU at 65-100%: 2373 hooks in the 62 PGlite files, p99 2.2 s,
    // slowest 8.4 s (the futures recompute suite's beforeEach, since retired),
    // then 5.4 s (wave2-backfill beforeAll). The same day a review failed with
    // "Hook timed out in 10000ms" in a futures thin-roots suite, whose beforeAll
    // already passes 120 s, so a hook with no timeout of its own was the one
    // that ran over. 60 s is about 7x the slowest measured hook and equals
    // the shortest explicit PGlite beforeAll timeout. An explicit timeout
    // argument or vi.setConfig still wins over it (scratch-git.fixtures.mjs
    // sets 600 s).
    hookTimeout: 60_000,
    // Every test worker starts with V8's wasm code GC off. Node 24's V8 (13.6)
    // can free one WebAssembly wrapper twice when wasm code GC overlaps with
    // tier-up (nodejs/node#66366, open). A worker that boots many PGlite
    // instances then aborts inside V8 ("Check failed: jit_page_->allocations_
    // .erase(addr) == 1", in ThreadIsolation::UnregisterWasmAllocation) and
    // Vitest reports "Worker exited unexpectedly". CI's App Tests shard 1
    // died that way in runs 50379589400, 50875021146 and 50899311749 (the
    // last two never reported futures-bars-pglite.test.ts), and a red shard
    // holds the Deploy Gate. The Scripts Tests job died the same way (runs
    // 50157659480 and 50387553867). The issue's table: --no-wasm-code-gc gave
    // 0 CHECK failures and 0 SIGSEGVs in 20 jobs, against 11 CHECK failures
    // and 5 SIGSEGVs in 40 jobs without it. The cost, measured 2026-12-21 on
    // that file alone while it still booted one PGlite per test: the worker's
    // private memory peaked at 1205 MB with the flag and 1175 MB without it,
    // and both runs passed 53 of 53. Remove the flag, and the
    // tests that pin it (api/__tests__/vitest-wasm-code-gc.test.ts and
    // scripts/_lib/vitest-scripts-wasm-code-gc.test.mjs), when the Node major
    // we run ships V8's fix (9b8ca54d5a), for example Node 26 or a 24.x
    // backport. vitest.shard.config.ts spreads this block, so CI's shards get
    // the flag too. vitest.scripts.config.ts stands alone and repeats the
    // line; spawn-test-group.test.mjs fails when the two differ, so remove
    // the flag from both together and drop 'execArgv' from that test's list.
    execArgv: ['--no-wasm-code-gc'],
    setupFiles: ['./src/__tests__/setup.ts'],
    // Stops every Vitest run, `npx vitest run <file>` included, when
    // node_modules is out of step with package-lock.json (the `deps-sync:`
    // lines say what to do; docs/superpowers/specs/deps-sync-2026-12-02.md).
    // A bare path, with no leading dot-slash, on purpose: Vitest resolves it
    // against the root, and the two guard tests that read the dot-slash
    // literals in this file would misread it. vercel-build-file-set.test.mjs
    // takes a dot-slash literal for a path Vercel strips (scripts/ is one),
    // and spawn-test-group.test.mjs follows each one and demands that a file
    // reaching node:child_process (deps-sync.mjs runs git) be listed in
    // SCRIPTS_SPAWN_TEST_FILES (vitest.scripts.config.ts), the list that
    // holds the scripts/_lib/ tests.
    globalSetup: ['scripts/_lib/deps-sync-global-setup.mjs'],
    // The commit gate's channel to its own chain, not a setting: `npm run
    // review` puts Vitest's own pick and the reporter that records time-limit
    // failures in this variable (chainReporters in review-gate.mjs). Unset or
    // empty, as outside a gate, the list is empty and Vitest makes its own
    // pick. Empty and not `undefined`: Vitest 4.1 spreads this block over its
    // defaults, and an `undefined` there stops every run at start-up. No path
    // and no import here: `vite build` bundles what this file imports.
    reporters: process.env.REVIEW_GATE_VITEST_REPORTERS
      ? JSON.parse(process.env.REVIEW_GATE_VITEST_REPORTERS)
      : [],
    // No `include` here, on purpose: a project that extends this config gets
    // its own `include` concatenated onto the root one (vite's mergeConfig
    // joins arrays), so a root list would put every test file in `spawn` too.
    // The root then has vitest's default include, which vitest appends to
    // coverage.exclude as before (scripts/_lib/coverage-thresholds.test.mjs
    // mirrors that).
    //
    // Two projects, run one after the other (sequence.groupOrder), so that the
    // tests that start child processes never share the CPU with the full-width
    // run. Both extend this config: same environment, setup file, timeouts and
    // coverage. Why (docs/superpowers/specs/gate-spawn-test-group-2026-11-19.md,
    // measured 2026-11-19 on the 16-core workstation): a process start
    // collapses once runnable threads outnumber cores (git rev-parse: 60 ms at
    // 8 busy cores, 674 ms at 16, 22.9 s at 48), and the gate's 15 workers
    // alone made git spawns average 855 ms (50 ms alone). The git fixture
    // suites make 400-650 spawns each, so they blew their hook limits, and a
    // `node -e` child of spawn-timeout.test.mjs had written nothing when its
    // 10 s limit killed it.
    //
    // The group orders are 1 and 2, not 0 and 1: a project at order 0 whose
    // maxWorkers is 1 (VITEST_MAX_WORKERS=1, --no-file-parallelism, or a
    // 2-CPU machine) is moved into vitest's `sequential` group, which runs
    // after every other group.
    projects: [
      {
        extends: true,
        test: {
          name: 'spawn',
          include: SPAWN_TEST_FILES,
          sequence: { groupOrder: 1 },
          // The width: 6, or fewer where the machine has fewer cores (vitest's
          // own default is cores - 1, at least 1: a 4-vCPU CI runner gets 3).
          // 6 was measured 2026-11-19 with the group alone on the 16-core
          // workstation (the group then held 21 files and 1046 tests; a git
          // spawn is about 50 ms on an idle machine). The rule: the fastest
          // width whose mean git spawn stays under 150 ms, 3x idle.
          //   workers  wall       mean git spawn  slowest ledger beforeAll
          //   2        103-110 s  60-64 ms        7.1 s
          //   3        73-76 s    64-66 ms        7.0 s
          //   4        59-60 s    70-72 ms        8.0 s
          //   6        50 s       79 ms           9.5 s
          maxWorkers: Math.min(6, Math.max(1, availableParallelism() - 1)),
        },
      },
      {
        extends: true,
        test: {
          name: 'main',
          include: TEST_INCLUDE,
          exclude: [...configDefaults.exclude, ...SPAWN_TEST_FILES],
          sequence: { groupOrder: 2 },
        },
      },
    ],
    coverage: {
      provider: 'v8',
      // No HTML reports: 'lcov' and 'html' each write one page per source
      // file, thousands per run in every worktree, and nothing reads them.
      // scripts/check-coverage-floor.mjs only needs coverage/lcov.info.
      reporter: ['text', 'lcovonly', 'json'],
      reportsDirectory: './coverage',
      // Three layers of coverage floors; dropping below any one fails
      // `npm run review`:
      // - Global (the four numbers below): aggregate over every file, set
      //   a few points under current coverage (95.0% statements / 87.7%
      //   branches / 96.0% functions / 96.7% lines on 2026-10-26).
      // - Per folder (the glob keys): each is checked as an AGGREGATE over
      //   the files it matches (perFile is off) and does NOT inherit the
      //   global numbers, so only branches and lines are checked. Set to
      //   floor(aggregate) - 1 on 2026-10-26. The coverage-gaps work (spec
      //   docs/superpowers/specs/2026-12-05-coverage-gaps-design.md) raises
      //   a folder's floors by the whole points its aggregate gained over
      //   that spec's baseline (a gain under one point raises nothing);
      //   wave 1 raised src/components/** and api/cron/** on 2026-12-06
      //   (that spec, "Floors" under "As built"); wave 3 raised api/cron/**
      //   (branches 85 to 93, lines 95 to 96) and the endpoints key below
      //   (branches 87 to 96, lines 94 to 96) on 2026-12-08, by their
      //   whole-point gains over wave 3's baseline (lines / branches: cron
      //   98.66 / 90.97, endpoints 97.07 / 90.68). Globs are
      //   matched by picomatch against repo-relative paths. The endpoints
      //   key is api/*.ts plus every api/ subfolder except _lib, cron and
      //   __tests__; `api/!(_lib|cron|__tests__)/**` would be wrong, since
      //   picomatch's negation there is prefix-only and would also drop a
      //   future api/cron-foo/. A key that matches no files passes
      //   silently forever (an empty match's pct is 'Unknown', and
      //   'Unknown' < 84 is false). So the guard test
      //   scripts/_lib/coverage-thresholds.test.mjs fails when a key
      //   matches nothing, when an api/ file is not in exactly one api
      //   key, when the endpoints key misroutes, or when a floor is added
      //   or removed or the endpoints key is edited (it expects exactly 6
      //   keys, 3 under api/, one of them the endpoints key). Rename a
      //   folder, rename its key; add or remove a folder floor, update
      //   the 6/3 counts in that test.
      // - Per file: scripts/check-coverage-floor.mjs (floors in
      //   scripts/_lib/coverage-floor.mjs), run after vitest because
      //   `perFile` would turn every threshold here into a per-file one.
      // Raise any floor by hand after a test pass lands; never lower one
      // to make a run pass. Spec:
      // docs/superpowers/specs/coverage-floors-2026-10-26.md.
      thresholds: {
        statements: 90,
        branches: 80,
        functions: 90,
        lines: 90,
        'api/cron/**': { branches: 93, lines: 96 },
        'api/_lib/**': { branches: 95, lines: 98 },
        'api/!({_lib,cron,__tests__}/**)': { branches: 96, lines: 96 },
        'src/components/**': { branches: 87, lines: 94 },
        'src/hooks/**': { branches: 94, lines: 97 },
        'src/utils/**': { branches: 96, lines: 98 },
      },
      include: ['src/**/*.ts', 'src/**/*.tsx', 'api/**/*.ts'],
      exclude: [
        'src/__tests__/**',
        'api/__tests__/**',
        'api/**/*.{test,spec}.{ts,tsx}',
        'src/vite-env.d.ts',
        'src/types.ts',
        'src/types/**',
        'src/constants.ts',
        'src/themes.ts',
        'src/main.tsx',
        'src/App.tsx',
        // Pure type-only modules — no executable statements; v8 reports
        // 0/0 which renders as 0% in the coverage table.
        'src/components/SettlementCheck/types.ts',
        'src/components/DeltaRegimeGuide/types.ts',
        'src/components/ChartAnalysis/types.ts',
        'src/components/PositionMonitor/types.ts',
        'src/components/GexLandscape/types.ts',
        'src/utils/futures-gamma/types.ts',
        'src/utils/gex-target/types.ts',
        'api/_lib/uw-result.ts',
        'src/types/index.ts',
        // Barrel re-export only.
        'src/utils/calculator.ts',
        'src/utils/export/index.ts',
        'src/utils/gex-target/index.ts',
        'src/components/ui/index.tsx',
        'api/_lib/validation.ts',
        'api/_lib/api-helpers.ts', // re-exports auth-helpers, uw-fetch, cron-helpers, schwab-fetch, four guest-auth guards
        'api/_lib/csv-parser.ts', // re-exports csv-parser/parse + csv-parser/summary
        'src/components/OpeningFlowSignal/index.ts',
        'src/components/PeriscopeLottery/types.ts',
        'src/components/GammaNodeDetector/index.tsx',
      ],
    },
  },
});
