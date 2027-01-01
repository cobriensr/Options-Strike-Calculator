/**
 * Refill `futures_snapshots.volume_ratio` of the rows written before the
 * 2026-12-31 fix (spec:
 * docs/superpowers/specs/2026-12-31-futures-volume-ratio-refill-design.md).
 * What is worked out, written and checked is in
 * scripts/_lib/futures-volume-ratio-refill.ts.
 *
 * The order of a run, from the main checkout. From a worktree (the branch's code
 * before it has shipped), give --plan-out and --plan as absolute paths into the
 * main checkout: a relative one lands inside `.worktrees` and is refused.
 *
 *   npx tsx scripts/refill-futures-volume-ratio.ts --before <ISO instant> --plan-out docs/tmp/futures-volume-ratio-refill/plan.json
 *   npx tsx scripts/refill-futures-volume-ratio.ts --apply --plan docs/tmp/futures-volume-ratio-refill/plan.json
 *   npx tsx scripts/refill-futures-volume-ratio.ts --undo --plan docs/tmp/futures-volume-ratio-refill/plan.json   # puts the rows back
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file and nothing to the database. The plan is
 * also the undo file: it is never overwritten, and a path with a `.worktrees`
 * folder in it is refused. Every mode refuses 18:00-05:00 CT (Neon sleeps) and
 * 08:15-15:30 CT on a trading day. --allow-night, with any mode, lifts the
 * overnight refusal only: an owner-approved run, which wakes Neon on purpose.
 *
 * A "Redis not configured" log line at start is expected: the env file loads
 * after the imports, and this script never uses Redis.
 *
 * Exit codes: 0 done; 1 any error, and an apply or undo that leaves a planned
 * row without the value it writes. The code is set on `process.exitCode`, never
 * with `process.exit`, so a piped stdout is flushed before the process ends.
 */

import { config } from 'dotenv';
import { resolveEnvFile } from './_lib/anchor-backfill.js';
import {
  exitCodeOfWrite,
  formatDryRun,
  formatWrite,
  parseArgs,
  runApply,
  runDryRun,
  runUndo,
} from './_lib/futures-volume-ratio-refill.js';

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  config({ path: resolveEnvFile(null, '.'), quiet: true });
  if (args.mode === 'dry-run') {
    const planned = await runDryRun(args);
    console.log(`Database: ${planned.database}`);
    console.log(formatDryRun(planned));
    return 0;
  }
  const run = args.mode === 'apply' ? runApply : runUndo;
  const written = await run(args.planFile, args.allowNight);
  console.log(`Database: ${written.database}`);
  console.log(formatWrite(written));
  return exitCodeOfWrite(written);
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  },
);
