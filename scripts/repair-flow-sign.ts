/**
 * Repair the five flow columns the build stored under the old rule, which called
 * a premium source bullish on NCP alone: `training_features.flow_agreement_t1`,
 * `flow_agreement_t2`, `etf_tide_divergence_t1` and `etf_tide_divergence_t2`, and
 * `day_labels.flow_was_directional` with its `label_completeness` (spec:
 * docs/superpowers/specs/2026-12-14-flow-sign-readers.md, phase 2). What is
 * planned, which kind of change each date and column is, and why a second apply
 * writes nothing is in scripts/_lib/flow-sign-repair.ts.
 *
 * The only input is the database. The new values come from the build's own
 * functions, called on each date's stored flow_data rows. The tool never calls
 * UW and never reads UW_API_KEY. One date first, then every date:
 *
 *   npx tsx scripts/repair-flow-sign.ts --date 2026-12-01                      # dry run, one date: writes a plan file
 *   npx tsx scripts/repair-flow-sign.ts --apply --plan docs/tmp/flow-sign-repair/dry-run-2026-12-01-<time>.json
 *   npx tsx scripts/repair-flow-sign.ts --until 2026-12-11                     # dry run, every date: writes a plan file
 *   npx tsx scripts/repair-flow-sign.ts --apply --all --plan docs/tmp/flow-sign-repair/dry-run-first..2026-12-11-<time>.json
 *   npx tsx scripts/repair-flow-sign.ts --undo-file docs/tmp/flow-sign-repair/backup-<scope>-<time>.json --apply
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file under docs/tmp/flow-sign-repair/ and
 * nothing to the database. The database is named, `host/name`, in a "Database:"
 * line after the run: no name derived from DATABASE_URL is printed or written
 * until a query on it has succeeded, so a failed run names none (see
 * scripts/_lib/db-host.ts).
 *
 * `--apply --plan F` refuses at once if F was written for another database, or
 * if F covers more than one date and `--all` is not also given. It plans afresh
 * over F's scope (and with F's choice on drift), and refuses unless every row's
 * stored values, new values and pin are F's. Then it writes a backup file (an
 * existing file is never overwritten) and the rows, 500 to a statement, in one
 * transaction, each only where its table's guarded columns still hold the values
 * the read found. A second apply writes nothing. `--undo-file F --apply`
 * restores a backup, each row only where it still holds the repaired values, and
 * refuses a backup written for another database.
 *
 * Run it from 05:00 to 18:00 CT only: it refuses from 18:00 to 05:00 CT, when
 * Neon sleeps, unless `--allow-night` is given. That flag is for an
 * owner-approved overnight run, which wakes Neon on purpose.
 *
 * A "Redis not configured" log line at start is expected: the env file loads
 * after the imports, and this script never uses Redis.
 *
 * Options: see --help. Exit codes: 0 done (or nothing to change), 1 any error
 * (bad argument, no env file, a plan that is not F, a DB error, an existing
 * backup file, a run overnight) and an apply or an undo that wrote fewer rows
 * than it planned. The code is set on `process.exitCode`, never with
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
  runRepair,
  runUndo,
} from './_lib/flow-sign-repair.js';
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
    const undone = await runUndo({
      file: args.undoFile,
      apply: args.apply,
      allowNight: args.allowNight,
    });
    console.log(`Database: ${undone.database}`);
    console.log(formatUndoReport(undone));
    return exitCodeOfUndo(undone);
  }
  const result = await runRepair({
    date: args.date,
    since: args.since,
    until: args.until,
    includeDrift: args.includeDrift,
    apply: args.apply,
    planFile: args.planFile,
    all: args.all,
    backupDir: args.backupDir,
    allowNight: args.allowNight,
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
