/**
 * Rebuild the stored cone breach events, `cone_breach_events`, from the SPX
 * 1-minute bars with the rule the live check-cone-breach cron uses (spec:
 * docs/superpowers/specs/2026-11-28-cone-width-fix-design.md, Phase 3). Run it
 * right after scripts/repair-cone-levels.ts, and again once the SPX candle
 * history is re-mapped. What is planned, which dates are skipped and why, and why
 * a second apply writes nothing is in scripts/_lib/cone-breach-rebuild.ts.
 *
 * The inputs are the tables' own: `cone_levels` (the repaired bounds and
 * calc_time), `index_candles_1m` and the stored events. No file, no UW, no
 * Schwab. One date first, then every date:
 *
 *   npx tsx scripts/rebuild-cone-breaches.ts --date 2026-11-27                  # dry run, one date: writes a plan file
 *   npx tsx scripts/rebuild-cone-breaches.ts --apply --plan docs/tmp/cone-breach-rebuild/dry-run-2026-11-27-<time>.json
 *   npx tsx scripts/rebuild-cone-breaches.ts                                    # dry run, every date: writes a plan file
 *   npx tsx scripts/rebuild-cone-breaches.ts --plan docs/tmp/cone-breach-rebuild/dry-run-all-<time>.json
 *   npx tsx scripts/rebuild-cone-breaches.ts --apply --all --plan docs/tmp/cone-breach-rebuild/dry-run-all-<time>.json
 *   npx tsx scripts/rebuild-cone-breaches.ts --undo-file docs/tmp/cone-breach-rebuild/backup-<scope>-<time>.json --apply
 *
 * It refuses to WRITE on a weekday from 13:00 to 22:59 UTC, when the live cron
 * inserts into the same table: an apply and an undo --apply are refused then,
 * before the database is touched. A dry run is never refused. It never rebuilds
 * today or a later date.
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file under docs/tmp/cone-breach-rebuild/ and
 * nothing to the database. The database is named, `host/name`, in a "Database:"
 * line after the run: no name derived from DATABASE_URL is printed or written
 * until a query on it has succeeded, so a failed run names none (see
 * scripts/_lib/db-host.ts).
 *
 * `--apply --plan F` refuses at once if F was written for another database, or
 * if F covers more than one date and `--all` is not also given. It plans afresh
 * and refuses unless every date's stored and rebuilt events are F's. Then it
 * writes a backup file (an existing file is never overwritten) and every delete
 * and insert in one transaction, 500 rows to a statement, each stored event
 * deleted only where it still holds the values the read found. A second apply
 * writes nothing. `--undo-file F --apply` deletes the rebuilt events and puts the
 * stored ones back with their ids, and refuses a backup written for another
 * database.
 *
 * The plan and the backup go under --backup-dir (default
 * docs/tmp/cone-breach-rebuild/, relative to the working directory and ignored
 * by git). Pass a durable folder for a production run: the backup is what an
 * undo reads. Every report and error prints the files' absolute paths. Undo
 * this rebuild before scripts/repair-cone-levels.ts, if both were applied.
 *
 * A "Redis not configured" log line at start is expected: the env file loads
 * after the imports, and this script never uses Redis.
 *
 * Options: see --help. Exit codes: 0 done (or nothing to change), 1 any error
 * (bad argument, no env file, a plan that is not F, a DB error, an existing
 * backup file, a write in the live window), a date listed as an error (stored
 * data it could not read, or no regular-session bar after the calc; the others
 * are still done), a date not repaired yet (a stale-mark date is skipped
 * without one) and an apply or an undo that wrote fewer than it planned. The code is set on `process.exitCode`, never with
 * `process.exit`, so a piped stdout is flushed before the process ends.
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
  runRebuild,
  runUndo,
} from './_lib/cone-breach-rebuild.js';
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
  const result = await runRebuild({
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
