/**
 * Replace the ETF tide rows stored before the live cron's label fix: delete
 * every `spy_etf_tide` / `qqq_etf_tide` row of `flow_data` dated on or before
 * 2026-11-06 (they hold window-START labels, and from 04-02 a zero grid), except
 * the protected days, so scripts/backfill-etf-tide.mjs can refill them under
 * window-END labels (plan: docs/superpowers/plans/2026-12-16-etf-tide-history-repair.md,
 * Phase C). What is deleted, kept, backed up and checked is in
 * scripts/_lib/etf-tide-repair.ts.
 *
 * The tool never calls UW. The order of a run:
 *
 *   npx tsx scripts/repair-etf-tide.ts --protected P.json --shortfalls S.json --plan-out docs/tmp/etf-tide-repair/plan.json
 *   npx tsx scripts/repair-etf-tide.ts --apply --plan docs/tmp/etf-tide-repair/plan.json --backup-out docs/tmp/etf-tide-repair/backup.json
 *   node --env-file=.env.local scripts/backfill-etf-tide.mjs --from D --to D   # once per run of days between protected days
 *   npx tsx scripts/repair-etf-tide.ts --check --plan docs/tmp/etf-tide-repair/plan.json --backup docs/tmp/etf-tide-repair/backup.json
 *   npx tsx scripts/repair-etf-tide.ts --undo-file docs/tmp/etf-tide-repair/backup.json --apply   # puts the table back as it was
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
 * file, a plan or backup for another database, a changed count, an existing
 * output file, a run in a guarded window, a DB error) and a check that found
 * any failure. The code is set on `process.exitCode`, never with
 * `process.exit`, so a piped stdout is flushed before the process ends.
 */

import { config } from 'dotenv';
import { resolveEnvFile } from './_lib/anchor-backfill.js';
import {
  USAGE,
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
} from './_lib/etf-tide-repair.js';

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
      return 0;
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
    case 'check': {
      const checked = await runCheck({
        planFile: args.planFile ?? '',
        backupFile: args.backupFile ?? '',
        allowNight,
      });
      console.log(`Database: ${checked.database}`);
      console.log(formatCheck(checked));
      return exitCodeOfCheck(checked);
    }
    case 'dry-run': {
      const planned = await runDryRun({
        protectedFile: args.protectedFile ?? '',
        shortfallsFile: args.shortfallsFile ?? '',
        planOut: args.planOut ?? '',
        until: args.until,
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
