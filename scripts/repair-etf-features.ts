/**
 * Refill the eight raw ETF tide columns of `training_features` (`spy_etf_ncp_t1`,
 * `spy_etf_npp_t1`, `spy_etf_ncp_t2`, `spy_etf_npp_t2` and the four `qqq_etf_*`
 * twins) from the repaired `flow_data` rows (plan:
 * docs/superpowers/plans/2026-12-16-etf-tide-history-repair.md, Phase D). The
 * build's upsert COALESCEs, so running it again cannot clear a stale value: this
 * tool writes the exact values, NULL included. What is read, written, backed up
 * and undone is in scripts/_lib/etf-feature-repair.ts.
 *
 * The tool never calls UW. The order of a run, after Phases A to C:
 *
 *   npx tsx scripts/repair-etf-features.ts --until 2026-12-16 --plan-out docs/tmp/etf-tide-repair/features-plan.json
 *   npx tsx scripts/repair-etf-features.ts --apply --plan docs/tmp/etf-tide-repair/features-plan.json --backup-out docs/tmp/etf-tide-repair/features-backup.json
 *   npx tsx scripts/repair-flow-sign.ts --include-drift ...    # the derived columns, from the same repaired flow_data rows
 *
 * To roll back, only if needed:
 *
 *   npx tsx scripts/repair-etf-features.ts --undo-file docs/tmp/etf-tide-repair/features-backup.json --apply   # puts the eight columns back as they were
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file and nothing to the database. The database
 * is named, `host/name`, in a "Database:" line after the run: no name derived
 * from DATABASE_URL is printed or written until a query on it has succeeded, so
 * a failed run names none (see scripts/_lib/db-host.ts).
 *
 * It refuses 08:15-15:30 CT on a weekday (the crons run) and 18:00-05:00 CT
 * (Neon sleeps, and a query wakes it) unless `--allow-night` is given. That flag
 * is for an owner-approved overnight run, which wakes Neon on purpose; the owner
 * approved one on 2026-12-16.
 *
 * A "Redis not configured" log line at start is expected: the env file loads
 * after the imports, and this script never uses Redis.
 *
 * Options: see --help. Exit codes: 0 done, 1 any error (bad argument, no env
 * file, a plan or backup for another database, a fresh dry run that is not the
 * plan, an existing output file, a run in a guarded window, a DB error) and an
 * undo that left a row alone. The code is set on `process.exitCode`, never with
 * `process.exit`, so a piped stdout is flushed before the process ends.
 */

import { config } from 'dotenv';
import { resolveEnvFile } from './_lib/anchor-backfill.js';
import {
  USAGE,
  formatApply,
  formatDryRun,
  formatUndo,
  modeOf,
  parseArgs,
  runApply,
  runDryRun,
  runUndo,
} from './_lib/etf-feature-repair.js';
import { exitCodeOfUndo } from './_lib/repair-files.js';

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  config({ path: resolveEnvFile(args.envFile, '.'), quiet: true });
  // The database is named by the run, after its queries have succeeded (an
  // undo names the one its backup recorded), not read off DATABASE_URL here:
  // a URL that cannot connect can parse so that part of the password lands in
  // its host.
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
        allowNight,
      });
      console.log(`Database: ${applied.database}`);
      console.log(formatApply(applied));
      return 0;
    }
    case 'dry-run': {
      const planned = await runDryRun({
        from: args.from,
        until: args.until ?? '',
        planOut: args.planOut ?? '',
        allowNight,
      });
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
