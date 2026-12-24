// The fixture's scripts-like config, under the file name gate-select.mjs uses
// for the scripts stage. Like the app one it imports nothing and lists every
// test in its output, and like the real scripts config it has no coverage block.
export default {
  test: {
    globals: true,
    reporters: ['verbose'],
    include: ['scripts/**/*.fixture-test.mjs'],
  },
};
