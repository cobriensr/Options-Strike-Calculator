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
 * lines on stderr say how), 0 otherwise. A warning, which concerns test runs
 * (the Vitest globalSetup prints it), is silent here.
 *
 * Node builtins and scripts/_lib/deps-sync.mjs only: it must run when
 * node_modules is half deleted.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDepsSync } from './_lib/deps-sync.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { level, lines } = checkDepsSync(root);

if (level === 'fail') {
  process.stderr.write(lines.map((line) => `deps-sync: ${line}\n`).join(''));
  // exitCode, not exit(): stderr is drained before the process ends.
  process.exitCode = 1;
}
