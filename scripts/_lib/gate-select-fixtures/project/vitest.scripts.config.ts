// The fixture's scripts-like config, under the file name gate-select.mjs uses
// for the scripts stage. Like the app one it imports nothing and lists every
// test in its output, and like the real scripts config it has no coverage block
// and two projects, named as the real ones: gate-select takes its spawn tests
// from the one called scripts-spawn. No root include, which a project that
// extends this config would join to its own.
export default {
  test: {
    globals: true,
    reporters: ['verbose'],
    projects: [
      {
        extends: true,
        test: {
          name: 'scripts-spawn',
          include: ['scripts/s.fixture-test.mjs'],
        },
      },
      {
        extends: true,
        test: {
          name: 'scripts-main',
          include: ['scripts/**/*.fixture-test.mjs'],
          exclude: ['scripts/s.fixture-test.mjs'],
        },
      },
    ],
  },
};
