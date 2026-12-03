/**
 * Vitest globalSetup: does the installed node_modules match this checkout's
 * package-lock.json? Catches the runs the npm pre-scripts do not (a direct
 * `npx vitest run <file>`), and prints the warning for a worktree that is
 * behind the shared install. Rules and messages: scripts/_lib/deps-sync.mjs.
 * Design: docs/superpowers/specs/deps-sync-2026-12-02.md ("Phase 1b").
 *
 * Registered in vite.config.ts as a bare path (`scripts/_lib/...`), which
 * Vitest resolves against the root. A `./scripts/...` literal there would be
 * read as a path Vercel strips by vercel-build-file-set.test.mjs, and followed
 * by spawn-test-group.test.mjs.
 *
 * A failed check prints its lines and ends the process before any test file
 * starts. Throwing instead would print "No test files found", each project's
 * include list, a 0% coverage table and the threshold errors under `vitest run
 * --coverage` (the gate's form), ahead of the message.
 *
 * Node builtins and ./deps-sync.mjs only.
 */
import { checkDepsSync } from './deps-sync.mjs';

/**
 * Vitest runs a root globalSetup once per project that has test files, then
 * once more for the root project, all in the main process: up to three times
 * for this repo's two projects. The first call sets this marker on
 * `globalThis` and the rest return at once. Not a process.env marker: a child
 * process would inherit it and skip its own check.
 */
const CHECKED = Symbol.for('deps-sync.checked');

/**
 * The Vitest run inside `npm run review` prints no warning: the `prereview`
 * script did, before the chain started (scripts/check-deps-sync.mjs), and a
 * second copy would land in the middle of the Vitest output. That run's
 * `npm_lifecycle_event` is `review`: gate-runner.mjs spawns the `review:steps`
 * chain from the `review` script, with the environment inherited, rather than
 * through `npm run review:steps`, whose event would be `review:steps`. A
 * failure is never skipped: only the warning is.
 *
 * Except under `npm --ignore-scripts run review`: no `prereview` ran, yet the
 * chain still sees `review`. npm (11.19.1) exports
 * `npm_config_ignore_scripts=true` into the chain then, so the warning is
 * printed after all.
 */
const GATE_EVENT = 'review';

/**
 * @param {string} prefix
 * @param {string[]} lines
 * @returns {Promise<void>} resolves once stderr has taken the text
 */
function printLines(prefix, lines) {
  const text = lines.map((line) => `${prefix}${line}\n`).join('');
  return new Promise((resolve) => process.stderr.write(text, () => resolve()));
}

/** @param {{ config: { root: string } }} project a Vitest TestProject */
export default async function setup(project) {
  if (globalThis[CHECKED]) return;
  globalThis[CHECKED] = true;

  const { level, lines } = checkDepsSync(project.config.root);
  if (level === 'warn') {
    const prereviewPrinted =
      process.env.npm_lifecycle_event === GATE_EVENT &&
      process.env.npm_config_ignore_scripts !== 'true';
    if (!prereviewPrinted) {
      await printLines('deps-sync: warning: ', lines);
    }
  } else if (level === 'fail') {
    // Flushed before the exit: a pipe may take the text asynchronously.
    await printLines('deps-sync: ', lines);
    process.exit(1);
  }
}
