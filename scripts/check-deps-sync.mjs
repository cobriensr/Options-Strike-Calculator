#!/usr/bin/env node
/**
 * Does node_modules match package-lock.json? The front door of `npm run
 * review`, `npm run lint` and the `npm run test*` scripts: their `pre*` scripts
 * in package.json run this before tsc, ESLint, Vite or Vitest load a package,
 * which a stale or half-deleted install would break first. Logic and rules:
 * scripts/_lib/deps-sync.mjs. Design:
 * docs/superpowers/specs/deps-sync-2026-12-02.md ("Phase 1b").
 *
 *   node scripts/check-deps-sync.mjs
 *
 * The checkout it checks is the one this file sits in, whatever the working
 * folder is. Exit codes: 1 when the install is out of step (the `deps-sync: `
 * lines on stdout say how), 0 otherwise.
 *
 * A warning (this worktree's lock is behind the shared install) does not stop
 * the run. Whether this prints it depends on the npm script that started it: it
 * does, as `deps-sync: warning: ` lines, unless the script is one of the three
 * `pretest*` scripts. Under `prelint` lint stops at ESLint, under `prereview`
 * the gate's own Vitest keeps quiet (see deps-sync-global-setup.mjs), and a
 * hand run or a pre-script added later has no Vitest run after it either, so
 * nothing else would tell a worktree behind the shared install that its type
 * errors may come from the newer packages. Under the `pretest*` scripts it is
 * silent: a Vitest run follows, and its globalSetup prints the warning.
 *
 * The lines go to stdout, not stderr: the gate is started from Windows
 * PowerShell 5.1, which turns the stderr of a native command into error
 * records, prefixes the first line with `<command> : ` (`npm : ` under npm) and
 * wraps every line at the console width onto continuation lines with no
 * `deps-sync: ` prefix, which the review summary
 * (scripts/_lib/review-summary.mjs) would drop. Stdout passes through
 * unwrapped.
 *
 * Node builtins and scripts/_lib/deps-sync.mjs only: it must run when
 * node_modules is half deleted.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDepsSync } from './_lib/deps-sync.mjs';

/**
 * The npm scripts under which this stays silent about the warning: the four
 * `pretest*` scripts, each followed by a Vitest run whose globalSetup prints
 * it. Every other start prints it from here, so a new pre-script is covered
 * without a change: `prelint` (no Vitest run follows), `prereview` (the gate's
 * own Vitest keeps quiet), and a hand run with no npm event.
 */
const VITEST_FOLLOWS = new Set([
  'pretest',
  'pretest:run',
  'pretest:coverage',
  'pretest:scripts',
]);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { level, lines } = checkDepsSync(root);

if (level === 'fail') {
  process.stdout.write(lines.map((line) => `deps-sync: ${line}\n`).join(''));
  // exitCode, not exit(): stdout is drained before the process ends.
  process.exitCode = 1;
} else if (
  level === 'warn' &&
  !VITEST_FOLLOWS.has(process.env.npm_lifecycle_event ?? '')
) {
  process.stdout.write(
    lines.map((line) => `deps-sync: warning: ${line}\n`).join(''),
  );
}
