#!/usr/bin/env node
/**
 * Format the staged JS and TS files, the first step of .githooks/pre-commit:
 *
 *   node scripts/format-staged.mjs
 *
 * Runs formatStaged (scripts/_lib/format-staged.mjs) in the current folder,
 * which git sets to the root of the repository being committed. Prints
 * `format-staged: formatted <path>` to stdout for each file it changed, and
 * `format-staged: could not format <path>: <message>` to stderr for each file
 * that could not be formatted (Prettier could not parse it, or a git call for
 * it failed). A `git commit -- <paths>` is skipped, with a line to stderr (the
 * spec's "Which index").
 * Design: docs/superpowers/specs/2026-12-05-ci-test-split-design.md, "Format
 * on commit".
 *
 * Always exits 0. The step is a convenience that keeps CI's Prettier check
 * green, and CI is the backstop for what it misses, so no failure here, from
 * a file Prettier can't parse to a checkout with no `prettier` or a git that
 * errors, may stop a commit. Everything runs inside one try: the module is
 * loaded with import() there, so even a failure to load it prints one line
 * and passes.
 *
 * Top-level code with no main-module check: the hook tests run it through a
 * shim that imports this file.
 */
try {
  const { formatStaged } = await import('./_lib/format-staged.mjs');
  const { formatted, failed, skipped } = await formatStaged(process.cwd());
  for (const file of formatted) {
    console.log(`format-staged: formatted ${file}`);
  }
  for (const { path, message } of failed) {
    console.error(`format-staged: could not format ${path}: ${message}`);
  }
  if (skipped) {
    console.error(
      'format-staged: skipped for git commit -- <paths>; run npm run format',
    );
  }
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`format-staged: ${message.split(/\r?\n/, 1)[0]}`);
}
