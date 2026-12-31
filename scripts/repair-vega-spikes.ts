/**
 * Rebuild `vega_spike_events` from 2026-04-29 to the last session before the
 * finished-minutes rule went live, under that rule (spec:
 * docs/superpowers/specs/2026-12-30-vega-spike-finished-minutes.md, Phase 2).
 * What is judged, written, backed up and checked is in
 * scripts/_lib/vega-spike-repair.ts.
 *
 * The order of a run:
 *
 *   npx tsx scripts/repair-vega-spikes.ts --plan-out docs/tmp/vega-spike-repair/plan.json
 *   npx tsx scripts/repair-vega-spikes.ts --apply --plan docs/tmp/vega-spike-repair/plan.json --backup-out docs/tmp/vega-spike-repair/backup.json
 *   npx tsx scripts/repair-vega-spikes.ts --check
 *   npx tsx scripts/repair-vega-spikes.ts --undo-file docs/tmp/vega-spike-repair/backup.json --apply   # puts the range back
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file and nothing to the database. The database
 * is named, `host/name`, in a "Database:" line after the run: no name derived
 * from DATABASE_URL is printed or written until a query on it has succeeded.
 *
 * It refuses 08:15-15:30 CT on a weekday (the crons run) and 18:00-05:00 CT
 * (Neon sleeps, and a query wakes it).
 *
 * A "Redis not configured" log line at start is expected: the env file loads
 * after the imports, and this script never uses Redis.
 *
 * Options: see --help. Exit codes: 0 done; 1 any error (bad argument, no env
 * file, a plan or backup for another database, changed rows, an existing
 * output file, a run in a guarded window, a DB error), a row whose forward
 * returns failed, and a check that found any failure. The code is set on
 * `process.exitCode`, never with `process.exit`, so a piped stdout is flushed
 * before the process ends.
 */

import { config } from 'dotenv';
import { resolveEnvFile } from './_lib/anchor-backfill.js';
import {
  USAGE,
  exitCodeOfApply,
  exitCodeOfCheck,
  formatApply,
  formatCheck,
  formatDryRun,
  formatUndo,
  modeOf,
  parseArgs,
  runApply,
  runCheck,
  runDryRun,
  runUndo,
} from './_lib/vega-spike-repair.js';

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  config({ path: resolveEnvFile(args.envFile, '.'), quiet: true });
  switch (modeOf(args)) {
    case 'undo': {
      const undone = await runUndo({
        file: args.undoFile ?? '',
        apply: args.apply,
      });
      console.log(`Database: ${undone.database}`);
      console.log(formatUndo(undone));
      return 0;
    }
    case 'apply': {
      const applied = await runApply({
        planFile: args.planFile ?? '',
        backupOut: args.backupOut ?? '',
      });
      console.log(`Database: ${applied.database}`);
      console.log(formatApply(applied));
      return exitCodeOfApply(applied);
    }
    case 'check': {
      const checked = await runCheck();
      console.log(`Database: ${checked.database}`);
      console.log(formatCheck(checked));
      return exitCodeOfCheck(checked);
    }
    case 'dry-run': {
      const planned = await runDryRun({ planOut: args.planOut ?? '' });
      console.log(`Database: ${planned.database}`);
      console.log(formatDryRun(planned));
      return 0;
    }
  }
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
