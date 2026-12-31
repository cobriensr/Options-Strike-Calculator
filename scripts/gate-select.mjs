#!/usr/bin/env node
/**
 * Run one Vitest stage of an `app`, `scripts` or branch plan over the tests the
 * plan's changed files reach, instead of over every test:
 *
 *   node scripts/gate-select.mjs vitest          the app run (`src/`, `api/`),
 *       with coverage on the changed files and the per-file floor
 *   node scripts/gate-select.mjs scripts-vitest  the scripts run
 *       (`scripts/_lib/`, vitest.scripts.config.ts), with no coverage
 *
 * It reads the plan `npm run review` recorded for this run (`readPlanRecord`):
 * its `paths` are the changed files and its `extraTests` the tests its rules
 * name, of which each stage takes its own (`testsForStage`). The selection, the
 * run and the floor are in scripts/_lib/gate-select.mjs.
 *
 * When the record says the chain runs in the small lane (`lane: 'app'`) and the
 * lane does not take the selection, it runs no test: it writes a request to
 * leave the lane beside the record (`writeLeaveRequest`), says so and exits 1.
 *
 * Exit codes: 0 ok, 1 a failed test, a failed floor, an unknown stage, no plan
 * on record or a request to leave the lane. Specs:
 * docs/superpowers/specs/2026-12-04-gate-tiers-design.md, Design 3, and
 * 2026-12-28-app-plans-small-lane-design.md, Design 5, in the same folder.
 */
import { runGateSelect, testsForStage } from './_lib/gate-select.mjs';
import { readPlanRecord, writeLeaveRequest } from './_lib/review-gate.mjs';

/** What each stage runs: the config file (null: Vitest's own lookup) and whether it has coverage. */
const STAGE_RUNS = {
  vitest: { config: null, coverage: true },
  'scripts-vitest': { config: 'vitest.scripts.config.ts', coverage: false },
};

/**
 * The working directory with an uppercase drive letter on Windows. A gate
 * started from `f:\` instead of `F:\` is the known cause of a coverage report
 * that lacks the changed files, so the run starts from the uppercase form.
 */
function rootDirectory() {
  const cwd = process.cwd();
  if (process.platform !== 'win32') return cwd;
  return cwd.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
}

/**
 * @param {string | undefined} stage
 * @returns {Promise<0 | 1>}
 */
async function main(stage) {
  if (stage === undefined || !Object.hasOwn(STAGE_RUNS, stage)) {
    console.error(
      `gate-select: unknown stage ${stage}; expected vitest or scripts-vitest`,
    );
    return 1;
  }
  const record = readPlanRecord();
  if (record === null) {
    console.error(
      'gate-select: no plan on record for this run; run npm run review',
    );
    return 1;
  }
  const root = rootDirectory();
  if (root !== process.cwd()) process.chdir(root);
  const { config, coverage } = STAGE_RUNS[stage];
  const result = await runGateSelect({
    root,
    config,
    coverage,
    changed: record.plan.paths,
    extraTests: testsForStage(record.plan.extraTests, stage),
    lane: record.lane,
    stage,
  });
  if (typeof result === 'number') return result;
  writeLeaveRequest(result.leave);
  console.log(`gate-select: leaving the small lane: ${result.leave.reason}`);
  return 1;
}

let code;
try {
  code = await main(process.argv[2]);
} catch (err) {
  // The first line is the reason review-summary shows; the stack, when there
  // is one, follows it for whoever reads the log.
  console.error(`gate-select: ${err instanceof Error ? err.message : err}`);
  if (err instanceof Error && err.stack) console.error(err.stack);
  code = 1;
}
process.exitCode = Math.max(code, Number(process.exitCode ?? 0));
