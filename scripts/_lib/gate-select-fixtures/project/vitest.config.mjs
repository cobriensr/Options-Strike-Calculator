// The fixture's app-like config, found by Vitest's default lookup. It imports
// nothing, so it runs from a copy in a temp dir. The coverage block has the
// shape of vite.config.ts's: include and exclude lists, global thresholds and
// one folder floor (a changed file can pass the per-file floors and still miss
// this folder's), and the lcovonly reporter, since Vitest's default reporters
// write no coverage/lcov.info. The verbose test reporter lists every test, so
// the output of a run names the test files that ran: the default one prints
// nothing for a file whose tests pass.
export default {
  test: {
    globals: true,
    reporters: ['verbose'],
    include: ['tests/**/*.fixture-test.mjs'],
    coverage: {
      provider: 'v8',
      reporter: ['lcovonly'],
      reportsDirectory: './coverage',
      thresholds: {
        statements: 90,
        branches: 80,
        functions: 90,
        lines: 90,
        'src/**': { branches: 90, lines: 90 },
      },
      include: ['src/**/*.mjs'],
      exclude: ['tests/**'],
    },
  },
};
