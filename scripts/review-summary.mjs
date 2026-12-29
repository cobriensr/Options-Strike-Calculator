#!/usr/bin/env node
/**
 * Summarize an `npm run review` log, one line per stage. Logic lives in
 * scripts/_lib/review-summary.mjs.
 *
 *   node scripts/review-summary.mjs review.log
 *   npm run review 2>&1 | node scripts/review-summary.mjs
 *
 * Prints pass, fail, not reached or `skipped (not in this plan)` for
 * type-check, eslint, prettier, the tooling syntax check, vite build, the
 * build-output check, vitest, the coverage floor, the scripts tests and the
 * seal; a failed stage is followed by its first few error lines, and the seal
 * line ends the output when the log has one. The run's plan line
 * (`review-gate: plan scripts [scripts-vitest], ...`)
 * says which stages the plan ran: the others are skipped. A log with no plan
 * line reads as a full plan, and so does one whose line the parser refuses
 * (an unknown area, or brackets where the gate prints none). A `scripts` or
 * `guarded` line with no brackets is from a gate before the scripts tests had
 * their own run, and reads as that gate's plan: one app Vitest run, which
 * included them, so a failing test still fails `vitest` and the stages it never
 * ran read as skipped. A run with nothing to check shows nine skipped stages
 * and the seal, and a failure of `run` after that plan line is the seal's. An
 * `install check` line comes first when the gate stopped at the `prereview`
 * script (node_modules out of step with package-lock.json, or the check
 * crashed), with every `deps-sync:` line under it, uncut, or, for a crash, the
 * first error line of its stack. A `gate lock` line comes next when the log
 * has output from the gate's locks (the gate takes its worktree's pipe, then
 * the small lane or the main gate lock): a wait for the lane or the main lock,
 * or a failure of `run` before the chain. A refusal for a worktree another gate
 * holds is such a failure. It is gate-lock output, not a code failure: it
 * fails the `gate lock` line, and the run ends before any stage. A hold-cap
 * kill fails the stage the log was in. When the log shows no output from any
 * stage yet, the kill fails the plan's first stage instead.
 *
 * Exit codes: 0 every stage that ran passed (a skipped one is no failure),
 * 1 a stage failed or was not reached, 2 the input could not be read or holds
 * no review output.
 */
import { readFileSync } from 'node:fs';
import { decodeLog, summarizeReviewLog } from './_lib/review-summary.mjs';

const USAGE =
  'usage: node scripts/review-summary.mjs [logfile]  (or pipe the log in)';

/** @returns {Promise<Buffer>} everything on stdin */
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/**
 * @param {string[]} args
 * @returns {Promise<number>}
 */
async function main(args) {
  const [file, ...rest] = args;
  if (
    rest.length > 0 ||
    file?.startsWith('-') ||
    (!file && process.stdin.isTTY)
  ) {
    console.error(USAGE);
    return 2;
  }

  let text;
  try {
    text = decodeLog(file ? readFileSync(file) : await readStdin());
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`review-summary: cannot read ${file ?? 'stdin'}: ${reason}`);
    return 2;
  }

  const summary = summarizeReviewLog(text, { root: process.cwd() });
  if (!summary.recognised) {
    console.error(
      'review-summary: no `npm run review` output found in the input',
    );
    return 2;
  }
  console.log(summary.lines.join('\n'));
  return summary.ok ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
