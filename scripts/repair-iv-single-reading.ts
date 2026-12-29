/**
 * Clear the false IV values of the days whose `iv_monitor` table holds one
 * reading (plan docs/superpowers/plans/2026-12-28-uw-iv-capture.md, Task 2).
 * Which dates, which columns and why is in scripts/_lib/iv-single-reading.ts.
 *
 *   npx tsx scripts/repair-iv-single-reading.ts                     # dry run: writes a plan file
 *   npx tsx scripts/repair-iv-single-reading.ts --apply --plan docs/tmp/iv-single-reading/dry-run-all-<time>.json
 *   npx tsx scripts/repair-iv-single-reading.ts --undo-file docs/tmp/iv-single-reading/backup-all-<time>.json --apply
 *
 * Do not apply before both feature readers use the live IV feed (plan Task 11):
 * until then a rebuild writes some of the values back.
 *
 * The dry run READS the database DATABASE_URL points at (production, in
 * .env.local) and writes a plan file under docs/tmp/iv-single-reading/. An apply
 * or an undo also WRITES it. The URL is read inside the process and is not
 * printed; the database is named, `host/name`, in a "Database:" line (see
 * scripts/_lib/db-host.ts). A "Redis not configured" log line at start is
 * expected: the env file loads after the imports.
 *
 * Options: see --help. Exit codes: 0 done (or nothing to change; a date listed
 * as partial is reported and is not an error), 1 any error (a bad argument, no
 * env file, a plan or backup that this script did not write or that names
 * another database, too many dates, a database error), a date the apply left
 * alone (it changed since the dry run) and a date the undo left alone. The code
 * is set on `process.exitCode`, never with `process.exit`, so a piped stdout is
 * flushed.
 */

import { config } from 'dotenv';
import { resolveEnvFile } from './_lib/anchor-backfill.js';
import {
  USAGE,
  applyPlan,
  dryRun,
  exitCodeOfApply,
  formatApply,
  formatDryRun,
  formatUndo,
  parseArgs,
  undoBackup,
} from './_lib/iv-single-reading.js';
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
  if (args.undoFile != null) {
    const undone = await undoBackup(args.undoFile, args.apply);
    console.log(`Database: ${undone.database}`);
    console.log(formatUndo(undone));
    return exitCodeOfUndo(undone);
  }
  if (args.planFile != null) {
    const applied = await applyPlan(args.planFile, args.apply);
    console.log(`Database: ${applied.database}`);
    console.log(formatApply(applied));
    return exitCodeOfApply(applied);
  }
  const found = await dryRun();
  console.log(`Database: ${found.database}`);
  console.log(formatDryRun(found));
  return 0;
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
