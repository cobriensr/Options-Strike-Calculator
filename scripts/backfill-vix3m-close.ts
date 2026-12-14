/**
 * Fill `outcomes.vix3m_close` for the sessions before the live writer
 * (`fetch-outcomes`) stores it, from Cboe's public VIX3M_History.csv (spec:
 * docs/superpowers/specs/2026-11-28-vix3m-close-design.md, Phase 3). What is
 * planned, the gates, the cut-off and why a second apply writes nothing is in
 * scripts/_lib/vix3m-backfill.ts.
 *
 * The inputs are Cboe's two public files (VIX3M and VIX, for the alignment
 * check) and the table's own rows: no UW, no Schwab. Run it after Cboe posts
 * both of that day's files (VIX3M about 16:30 CT, VIX can be later; fetch-outcomes
 * has run at 15:25 CT) and before the Phase 2 writer ships, with --through the
 * newest outcomes date; earlier, it names the file that has not posted that date
 * yet and exits 1. One date first, hand-checked against Cboe's file, then every
 * date. Pass the same --backup-dir to every run of one backfill:
 *
 *   npx tsx scripts/backfill-vix3m-close.ts --through 2026-12-02 --date 2026-11-24   # dry run, one date: writes a plan file
 *   npx tsx scripts/backfill-vix3m-close.ts --apply --plan docs/tmp/vix3m-backfill/dry-run-2026-11-24-<time>.json
 *   npx tsx scripts/backfill-vix3m-close.ts --through 2026-12-02                     # dry run, every date: writes a plan file
 *   npx tsx scripts/backfill-vix3m-close.ts --apply --all --plan docs/tmp/vix3m-backfill/dry-run-through-2026-12-02-<time>.json
 *   npx tsx scripts/backfill-vix3m-close.ts --undo-file docs/tmp/vix3m-backfill/undo-<scope>-<time>.json --apply
 *   npx tsx scripts/backfill-vix3m-close.ts --verify-from 2026-12-03                 # read-only: the live closes against Cboe
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file under docs/tmp/vix3m-backfill/ and nothing
 * to the database. The database is named, `host/name`, in a "Database:" line
 * after the run: no name derived from DATABASE_URL is printed or written until a
 * query on it has succeeded, so a failed run names none (see
 * scripts/_lib/db-host.ts).
 *
 * `--apply --plan F` refuses at once if F was written for another database, or
 * if F covers every date and `--all` is not also given. It plans afresh and
 * refuses unless every date is F's, and refuses while any row on or before
 * --through holds a vix3m_close that no undo file of this tool in --backup-dir
 * records, whether or not it matches Cboe (a live write, so --through is too
 * late). A --through later than the newest outcomes date is refused too. Then it
 * writes an undo file (an existing file is never overwritten) and every write in
 * one transaction, 500 to a statement, each only where the row still holds a NULL
 * close and the VIX that was checked. `--undo-file F --apply` sets the written
 * dates back to NULL, each only where the row still holds the value written (it
 * matches on value, so it can also NULL an equal live write on a date it covers).
 * Each apply writes its own undo file, so a full undo needs the one-date file and
 * the --all file.
 *
 * The plan and the undo file go under --backup-dir (default
 * docs/tmp/vix3m-backfill/, relative to the working directory and ignored by
 * git). Pass a durable folder for a production run: the undo file is what an
 * undo reads. Every report and error prints the files' absolute paths.
 *
 * A "Redis not configured" log line at start is expected: the env file loads
 * after the imports, and this script never uses Redis.
 *
 * Options: see --help. Exit codes: 0 done (or nothing to change), 1 any error
 * (bad argument, no env file, a Cboe download that failed, a plan that is not F,
 * a DB error, an existing undo file), a plan that holds a close no undo file
 * records, a plan whose --through date Cboe has not posted, an apply or an undo
 * that wrote fewer than it planned, and a --verify-from with a mismatch or a NULL
 * close. The code is set on `process.exitCode`, never with
 * `process.exit`, so a piped stdout is flushed before the process ends.
 */

import { config } from 'dotenv';
import { resolveEnvFile } from './_lib/anchor-backfill.js';
import { exitCodeOfUndo } from './_lib/repair-files.js';
import {
  USAGE,
  exitCodeOf,
  exitCodeOfVerify,
  formatApplyReport,
  formatReport,
  formatUndoReport,
  formatVerifyReport,
  parseArgs,
  runBackfill,
  runUndo,
  runVerify,
} from './_lib/vix3m-backfill.js';

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  config({ path: resolveEnvFile(args.envFile, '.'), quiet: true });
  // The database is named by the run, after its queries have succeeded (an
  // undo names the one its file recorded), not read off DATABASE_URL here: a
  // URL that cannot connect can parse so that part of the password lands in
  // its host.
  if (args.undoFile !== null) {
    const undone = await runUndo({ file: args.undoFile, apply: args.apply });
    console.log(`Database: ${undone.database}`);
    console.log(formatUndoReport(undone));
    return exitCodeOfUndo(undone);
  }
  if (args.verifyFrom !== null) {
    const verified = await runVerify({ from: args.verifyFrom });
    console.log(`Database: ${verified.database}`);
    console.log(formatVerifyReport(verified));
    return exitCodeOfVerify(verified);
  }
  const result = await runBackfill({
    date: args.date,
    through: args.through,
    apply: args.apply,
    planFile: args.planFile,
    all: args.all,
    backupDir: args.backupDir,
  });
  console.log(`Database: ${result.database}`);
  console.log(formatReport(result));
  if (result.applied !== null) console.log(formatApplyReport(result.applied));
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
