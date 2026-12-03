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
 * the run. Whether this prints it depends on the npm script that started it:
 * under `prelint` and `prereview` it does, as `deps-sync: warning: ` lines,
 * because lint stops at ESLint and the gate's own Vitest keeps quiet (see
 * deps-sync-global-setup.mjs), so nothing else would tell a worktree behind the
 * shared install that its type errors may come from the newer packages. Under
 * the `pretest*` scripts, and when started by hand, it is silent: a Vitest run
 * follows, and its globalSetup prints the warning.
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
 * The npm scripts under which this prints the warning: `prelint`, which is
 * followed by no Vitest run, and `prereview`, whose Vitest run the
 * globalSetup keeps quiet (it reads `review`). The `pretest*` scripts leave
 * it to their own Vitest run.
 */
const PRINTS_WARNING = new Set(['prelint', 'prereview']);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { level, lines } = checkDepsSync(root);

if (level === 'fail') {
  process.stdout.write(lines.map((line) => `deps-sync: ${line}\n`).join(''));
  // exitCode, not exit(): stdout is drained before the process ends.
  process.exitCode = 1;
} else if (
  level === 'warn' &&
  PRINTS_WARNING.has(process.env.npm_lifecycle_event ?? '')
) {
  process.stdout.write(
    lines.map((line) => `deps-sync: warning: ${line}\n`).join(''),
  );
}
