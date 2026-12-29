/**
 * The stages of `npm run review`, in chain order. They live in a module of
 * their own because gate-plan.mjs names the stages each plan runs and
 * review-summary.mjs reads a log's plan line back with gate-plan.mjs: if either
 * held the list, the two would import each other, and whichever loaded first
 * would find the list not yet defined.
 *
 * Nothing is imported here: the pre-commit hook loads this through gate-plan.mjs
 * in worktrees that have no node_modules.
 */

/** The stages of `npm run review`, in chain order. */
export const STAGES = Object.freeze([
  { id: 'type-check', label: 'type-check' },
  { id: 'eslint', label: 'eslint' },
  { id: 'prettier', label: 'prettier' },
  { id: 'tooling-syntax', label: 'tooling syntax' },
  { id: 'vite', label: 'vite build' },
  { id: 'build-output', label: 'build-output check' },
  { id: 'vitest', label: 'vitest' },
  { id: 'coverage-floor', label: 'coverage floor' },
  { id: 'scripts-vitest', label: 'scripts tests' },
  { id: 'seal', label: 'seal' },
]);

/**
 * The stages that run Vitest, in chain order: the app run (`src/` and `api/`,
 * with coverage) and the scripts run (`scripts/_lib/`, its own config). Each
 * prints its own `RUN` banner, failures and totals, so review-summary.mjs keeps
 * a result per id here.
 */
export const VITEST_STAGES = Object.freeze(['vitest', 'scripts-vitest']);
