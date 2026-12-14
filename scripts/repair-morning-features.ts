/**
 * Repair the morning-features columns of `training_features`: the 23 columns of
 * migration #214 (the `_10ct` values and the `prev_day_*` ones) that every date
 * built before the build learned to fill them holds empty, and `pcr_open`, which
 * the build now sets to the first reading by 10:00 CT (spec:
 * docs/superpowers/specs/2026-11-26-ml-morning-features-design.md, phase 2;
 * plan: docs/superpowers/plans/2026-11-27-ml-morning-features.md, Task 7). What
 * is planned, how it is compared, what a plan file pins and why a second apply
 * writes nothing is in scripts/_lib/morning-features-repair.ts.
 *
 * The tool never calls UW and reads no API key: every value comes from tables
 * already in the database, through the same builders the daily build calls. One
 * date first, then every date:
 *
 *   npx tsx scripts/repair-morning-features.ts --date 2026-11-25    # dry run, one date: writes a plan file
 *   npx tsx scripts/repair-morning-features.ts --apply --plan docs/tmp/morning-features-repair/dry-run-2026-11-25-<time>.json
 *   npx tsx scripts/repair-morning-features.ts                      # dry run, every date: writes a plan file
 *   npx tsx scripts/repair-morning-features.ts --plan docs/tmp/morning-features-repair/dry-run-all-<time>.json
 *   npx tsx scripts/repair-morning-features.ts --apply --all --plan docs/tmp/morning-features-repair/dry-run-all-<time>.json
 *   npx tsx scripts/repair-morning-features.ts --undo-file docs/tmp/morning-features-repair/backup-<scope>-<time>.json --apply
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file under docs/tmp/morning-features-repair/
 * and nothing to the database. The database is named, `host/name`, in a
 * "Database:" line after the run: no name derived from DATABASE_URL is printed
 * or written until a query on it has succeeded, so a failed run names none (see
 * scripts/_lib/db-host.ts).
 *
 * `--apply --plan F` refuses at once if F was written for another database, or
 * if F covers more than one date and `--all` is not also given. It plans afresh
 * over F's own scope (a scope flag with --plan is refused), and refuses unless
 * every date's stored values, new values and the inputs they stand on are F's.
 * Then it writes a backup file (an existing file is never overwritten) and the
 * dates, 500 to a statement, in one transaction, each only where it still holds
 * the values the read found. A second apply writes nothing. `--undo-file F
 * --apply` restores a backup, each date only where it still holds the repaired
 * values, and refuses a backup written for another database.
 *
 * A "Redis not configured" log line at start is expected: the env file loads
 * after the imports, and this script never uses Redis.
 *
 * Options: see --help. Exit codes: 0 done (or nothing to change), 1 any error
 * (bad argument, no env file, a plan that is not F, a DB error, an existing
 * backup file), a date skipped because its inputs could not be read as the build
 * reads them, and an apply or an undo that wrote fewer dates than it planned.
 * The code is set on `process.exitCode`, never with `process.exit`, so a piped
 * stdout is flushed before the process ends.
 */

import { config } from 'dotenv';
import { resolveEnvFile } from './_lib/anchor-backfill.js';
import {
  USAGE,
  exitCodeOf,
  formatApplyReport,
  formatReport,
  formatUndoReport,
  parseArgs,
  runRepair,
  runUndo,
} from './_lib/morning-features-repair.js';
import { exitCodeOfUndo } from './_lib/repair-files.js';

/** The arguments, or null after an error: its message, then the usage, on stderr. */
function readArgs(): ReturnType<typeof parseArgs> | null {
  try {
    return parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    console.error(USAGE);
    return null;
  }
}

async function main(): Promise<number> {
  const args = readArgs();
  if (args == null) return 1;
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  config({ path: resolveEnvFile(args.envFile, '.'), quiet: true });
  // The database is named by the run, after its queries have succeeded (an
  // undo names the one its backup recorded), not read off DATABASE_URL here:
  // a URL that cannot connect can parse so that part of the password lands in
  // its host.
  if (args.undoFile != null) {
    const undone = await runUndo({ file: args.undoFile, apply: args.apply });
    console.log(`Database: ${undone.database}`);
    console.log(formatUndoReport(undone));
    return exitCodeOfUndo(undone);
  }
  const result = await runRepair({
    date: args.date,
    since: args.since,
    until: args.until,
    apply: args.apply,
    planFile: args.planFile,
    all: args.all,
    backupDir: args.backupDir,
  });
  console.log(`Database: ${result.database}`);
  console.log(formatReport(result));
  if (result.applied != null) console.log(formatApplyReport(result.applied));
  return exitCodeOf(result);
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
