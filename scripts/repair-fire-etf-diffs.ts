/**
 * Re-derive `lottery_finder_fires.spy_etf_diff` and `qqq_etf_diff` for the fires
 * dated 2026-11-06 or earlier from the repaired ETF tide rows (plan:
 * docs/superpowers/plans/2026-12-17-fire-etf-diff-repair.md, Phase 1). A row
 * counts for a fire once its label is at least 120 s before the trigger, within
 * live's 30 minutes; a fallback fire keeps NULL; fires after 11-06 are never
 * written. What is read, written, backed up and undone is in
 * scripts/_lib/fire-etf-diff-repair.ts.
 *
 * The order of a run (plan, Phase 2). Every file goes, by absolute path, to the
 * MAIN checkout's docs/tmp/fire-etf-diff-repair-<date>/ (the run's date, e.g.
 * 2026-12-18), never to a worktree's docs/tmp/: docs/tmp/ is ignored, removing
 * a worktree deletes its ignored files, and the plan is the only backup of the
 * old values.
 *
 *   npx tsx scripts/repair-fire-etf-diffs.ts --all --plan-out F:/dev/strike-calculator/docs/tmp/fire-etf-diff-repair-<date>/plan.json
 *     # read the counts, the samples and the parity gate; hand-check two fires
 *     # a range (the samples are two a date range, kind and column)
 *   npx tsx scripts/repair-fire-etf-diffs.ts --apply --all --plan F:/dev/strike-calculator/docs/tmp/fire-etf-diff-repair-<date>/plan.json --backup-out F:/dev/strike-calculator/docs/tmp/fire-etf-diff-repair-<date>/backup.json
 *   npx tsx scripts/repair-fire-etf-diffs.ts --all --plan-out F:/dev/strike-calculator/docs/tmp/fire-etf-diff-repair-<date>/plan-after.json
 *     # expect 0 to write
 *
 * To resume an apply that stopped on a database error: run the same --apply
 * command again. The backup file it made is a copy of the plan, so it is taken
 * as is; the rows the stopped run committed count as already done.
 *
 * To roll back, only if needed (the plan or its copy, either one):
 *
 *   npx tsx scripts/repair-fire-etf-diffs.ts --undo-file F:/dev/strike-calculator/docs/tmp/fire-etf-diff-repair-<date>/backup.json --apply
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file and nothing to the database. The database
 * is named, `host/name`, in a "Database:" line after the run: no name derived
 * from DATABASE_URL is printed or written until a query on it has succeeded, so
 * a failed run names none (see scripts/_lib/db-host.ts).
 *
 * It refuses 08:15-15:30 CT on a weekday (the crons run) and 18:00-05:00 CT
 * (Neon sleeps, and a query wakes it) unless `--allow-night` is given.
 *
 * A "Redis not configured" log line at start is expected: the env file loads
 * after the imports, and this script never uses Redis.
 *
 * Options: see --help. Exit codes: 0 done; 1 for any error (a bad argument, no
 * env file, a plan or backup for another database, an existing output file, a
 * run in a guarded window, a DB error), a dry run whose parity gate did not
 * pass (it failed, or no live fire was there to check), an
 * apply that found a row changed by someone else, and an undo that left a row
 * holding a third value. The code is set on `process.exitCode`, never with
 * `process.exit`, so a piped stdout is flushed before the process ends.
 */

import { config } from 'dotenv';
import { resolveEnvFile } from './_lib/anchor-backfill.js';
import {
  USAGE,
  exitCodeOfApply,
  exitCodeOfDryRun,
  exitCodeOfUndo,
  formatApply,
  formatDryRun,
  formatUndo,
  modeOf,
  parseArgs,
  runApply,
  runDryRun,
  runUndo,
} from './_lib/fire-etf-diff-repair.js';

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  config({ path: resolveEnvFile(args.envFile, '.'), quiet: true });
  // The database is named by the run, after its queries have succeeded (an
  // undo names the one its file recorded), not read off DATABASE_URL here.
  const { allowNight } = args;
  switch (modeOf(args)) {
    case 'undo': {
      const undone = await runUndo({
        file: args.undoFile ?? '',
        apply: args.apply,
        allowNight,
      });
      console.log(`Database: ${undone.database}`);
      console.log(formatUndo(undone));
      return exitCodeOfUndo(undone);
    }
    case 'apply': {
      const applied = await runApply({
        planFile: args.planFile ?? '',
        backupOut: args.backupOut ?? '',
        all: args.all,
        allowNight,
      });
      console.log(`Database: ${applied.database}`);
      console.log(formatApply(applied));
      return exitCodeOfApply(applied);
    }
    case 'dry-run': {
      const planned = await runDryRun({
        since: args.since,
        until: args.until,
        planOut: args.planOut ?? '',
        allowNight,
      });
      console.log(`Database: ${planned.database}`);
      console.log(formatDryRun(planned));
      return exitCodeOfDryRun(planned);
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
