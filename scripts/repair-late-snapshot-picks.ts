/**
 * Re-pick the dates of `training_features` whose 10:00 CT features were read
 * from a `market_snapshots` slot after 10:00 CT (spec:
 * docs/superpowers/specs/2026-11-26-ml-morning-features-design.md, phase 5; plan:
 * docs/superpowers/plans/2026-11-27-ml-morning-features.md, Task 14). Which
 * dates, what is blanked, how a date is rebuilt through the deployed cron, what
 * the backup holds and why a failure restores the date is in
 * scripts/_lib/late-snapshot-picks.ts. One date first, then every date:
 *
 *   npx tsx scripts/repair-late-snapshot-picks.ts --date 2026-09-14        # dry run, one date: writes a plan file
 *   npx tsx scripts/repair-late-snapshot-picks.ts --apply --plan docs/tmp/late-snapshot-picks/dry-run-2026-09-14-<time>.json
 *   npx tsx scripts/repair-late-snapshot-picks.ts                          # dry run, every date: writes a plan file
 *   npx tsx scripts/repair-late-snapshot-picks.ts --apply --all --plan docs/tmp/late-snapshot-picks/dry-run-all-<time>.json
 *   npx tsx scripts/repair-late-snapshot-picks.ts --undo-file docs/tmp/late-snapshot-picks/backup-<date>-<time>.json --apply
 *
 * A date the dry run lists "check by hand" is never written, unless the owner
 * names it with --by-hand, after checking it. One date first, then the list:
 *
 *   npx tsx scripts/repair-late-snapshot-picks.ts --by-hand 2026-03-10     # dry run, those dates only: writes a plan file
 *   npx tsx scripts/repair-late-snapshot-picks.ts --apply --plan docs/tmp/late-snapshot-picks/dry-run-by-hand-2026-03-10-<time>.json
 *   npx tsx scripts/repair-late-snapshot-picks.ts --by-hand 2026-01-05,2026-01-06,2026-11-18
 *   npx tsx scripts/repair-late-snapshot-picks.ts --apply --all --plan docs/tmp/late-snapshot-picks/dry-run-by-hand-2026-01-05-plus-2-<time>.json
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file under docs/tmp/late-snapshot-picks/ and
 * nothing to the database. An apply also WRITES it, and calls the deployed cron
 * at APP_URL with CRON_SECRET as the bearer, both from the same env file. The
 * three are read inside the process: none is printed, written to a file or put
 * on a command line. The database is named, `host/name`, in a "Database:" line
 * after the run: no name derived from DATABASE_URL is printed or written until
 * a query on it has succeeded, so a failed run names none (see
 * scripts/_lib/db-host.ts).
 *
 * An apply prints a line to stderr at every step, starting with the date it is
 * on, so a terminal that is stopped mid-run names the date. A stopped apply
 * leaves its backup with no record of the end; the next dry run or apply
 * refuses, naming the date and the file, until `--undo-file F --apply` or a
 * person has settled it (scripts/_lib/late-snapshot-picks.ts).
 *
 * A "Redis not configured" log line at start is expected: the env file loads
 * after the imports, and this script never uses Redis.
 *
 * Options: see --help. Exit codes: 0 done (or nothing to change; a date listed
 * "check by hand" is reported and is not an error), 1 any error (bad argument,
 * no env file, a missing APP_URL or CRON_SECRET on an apply, a plan that is not
 * F, a DB error, an earlier apply that did not finish), a date the apply left
 * alone (it changed since the dry run, or a read or the backup file failed
 * before the first write), a date whose rebuild failed (it is restored and the
 * run stops), and an undo that left a row changed since. The code is set on
 * `process.exitCode`, never with `process.exit`, so a piped stdout is flushed
 * before the process ends.
 */

import { config } from 'dotenv';
import { resolveEnvFile } from './_lib/anchor-backfill.js';
import {
  USAGE,
  exitCodeOf,
  exitCodeOfUndo,
  formatApplyReport,
  formatReport,
  formatUndoReport,
  parseArgs,
  runRepair,
  runUndo,
} from './_lib/late-snapshot-picks.js';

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
    byHand: args.byHand,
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
