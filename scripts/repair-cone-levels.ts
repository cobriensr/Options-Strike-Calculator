/**
 * Repair the stored 0DTE straddle cone, `cone_levels`: recompute every row as
 * the long-straddle breakevens, ATM strike +/- (call + put), from its own stored
 * premiums (spec: docs/superpowers/specs/2026-11-28-cone-width-fix-design.md,
 * Phase 2). Until 2026-12-02 compute-cone stored half that width. What is
 * planned, how it is rounded, which rows are stale and why a second apply writes
 * nothing is in scripts/_lib/cone-levels-repair.ts.
 *
 * The inputs are the table's own: no file, no UW, no Schwab. One date first,
 * then every date:
 *
 *   npx tsx scripts/repair-cone-levels.ts --date 2026-11-27                    # dry run, one date: writes a plan file
 *   npx tsx scripts/repair-cone-levels.ts --apply --plan docs/tmp/cone-levels-repair/dry-run-2026-11-27-<time>.json
 *   npx tsx scripts/repair-cone-levels.ts --stale=delete                       # dry run, every date: writes a plan file
 *   npx tsx scripts/repair-cone-levels.ts --plan docs/tmp/cone-levels-repair/dry-run-all-<time>.json
 *   npx tsx scripts/repair-cone-levels.ts --apply --all --plan docs/tmp/cone-levels-repair/dry-run-all-<time>.json
 *   npx tsx scripts/repair-cone-levels.ts --undo-file docs/tmp/cone-levels-repair/backup-<scope>-<time>.json --apply
 *
 * `--stale=skip` (the default) leaves a row whose put-call parity error is over
 * 10 pts and lists it. `--stale=delete` deletes that row and that date's
 * cone_breach_events, after a backup of both.
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file under docs/tmp/cone-levels-repair/ and
 * nothing to the database. The database is named, `host/name`, in a "Database:"
 * line after the run: no name derived from DATABASE_URL is printed or written
 * until a query on it has succeeded, so a failed run names none (see
 * scripts/_lib/db-host.ts).
 *
 * `--apply --plan F` refuses at once if F was written for another database, or
 * if F covers more than one date and `--all` is not also given. It plans afresh
 * and refuses unless every date's stored and new values are F's. Then it writes
 * a backup file (an existing file is never overwritten) and every write in one
 * transaction, 500 to a statement, each only where the row still holds the
 * values the read found. A second apply writes nothing. `--undo-file F --apply`
 * restores a backup and refuses one written for another database.
 *
 * The plan and the backup go under --backup-dir (default
 * docs/tmp/cone-levels-repair/, relative to the working directory and ignored
 * by git). Pass a durable folder for a production run: the backup is what an
 * undo reads. Every report and error prints the files' absolute paths. If
 * scripts/rebuild-cone-breaches.ts has also been applied, undo it first, then
 * this repair.
 *
 * A "Redis not configured" log line at start is expected: the env file loads
 * after the imports, and this script never uses Redis.
 *
 * Options: see --help. Exit codes: 0 done (or nothing to change), 1 any error
 * (bad argument, no env file, an input that is not a number, a value a column
 * cannot hold, a plan that is not F, a DB error, an existing backup file) and an
 * apply or an undo that wrote fewer than it planned. The code is set on
 * `process.exitCode`, never with `process.exit`, so a piped stdout is flushed
 * before the process ends.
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
} from './_lib/cone-levels-repair.js';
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
    stale: args.stale,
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
