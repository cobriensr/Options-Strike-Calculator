/**
 * One-off repair of the `strike_iv_snapshots` rows the cron wrote on an
 * early-close day (2026-11-27) with the time left to 16:00 ET instead of the
 * 13:00 ET close: the IV in them is too low (Phase 2 of
 * docs/superpowers/specs/2026-12-16-strike-iv-half-day-close.md).
 *
 * The logic is in scripts/_lib/strike-iv-half-day.ts (its header says how a
 * stored row's run start is recovered, which groups are corrected, which are
 * deleted and which are left alone); this file calls it and exits with its
 * code. It READS and WRITES the database DATABASE_URL points at: production, in
 * .env.local. Dry run first: it prints the counts per ticker and class, the
 * statement count, the anomalies and two sample rows per class to check by hand.
 *
 * RUN (from the repo root; DATABASE_URL in .env.local is PROD; refuses to run on
 * a weekday 08:15-15:30 CT, dry run included)
 *   node --import tsx --env-file=.env.local scripts/backfill-strike-iv-half-day.ts
 *   node --import tsx --env-file=.env.local scripts/backfill-strike-iv-half-day.ts --apply
 *
 * Args:  --apply  write the corrections and deletes; without it nothing is
 *          written
 *        --rollback-file PATH  where --apply appends the rows it is about to
 *          change, as JSON lines, before each statement (default: a stamped file
 *          under docs/tmp/, which git ignores)
 *
 * Exit codes: 0 done, 1 any failure (a failed statement stops the run and
 * nothing after it is reported as done), 2 a bad flag, before any SQL runs, 3
 * the market-hours guard refused the run or stopped it between statements. A
 * stopped or failed run is finished by running it again: rows already
 * corrected classify as already right and are skipped.
 */

import { runStrikeIvHalfDay } from './_lib/strike-iv-half-day.js';

runStrikeIvHalfDay(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
