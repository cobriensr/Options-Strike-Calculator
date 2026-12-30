// An app module that only scripts/deep-s.mjs imports, so no test's own imports
// reach it: a change to it selects the fixture's spawn test by the
// spawned-script walk alone. It sits under api/, outside the app config's
// coverage include (src/**/*.mjs).
export function spawned(n) {
  return n;
}
