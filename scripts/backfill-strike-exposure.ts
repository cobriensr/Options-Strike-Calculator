/**
 * Local backfill of `strike_exposures` for SPX, SPY and QQQ: per-strike Greek
 * exposure from Unusual Whales /stock/{ticker}/spot-exposures/expiry-strike
 * for past ET trading days (P3.5 of docs/superpowers/plans/2026-11-05-summer-
 * gap-phase3-retrofits.md; the summer 2026 gap is 2026-07-23 to 2026-09-04,
 * 32 trading days). It replaces the old backfill-strike-exposure.mjs.
 *
 *   npx tsx --env-file=.env.local scripts/backfill-strike-exposure.ts \
 *     --from 2026-07-23 --to 2026-09-04 --dry-run
 *
 * It writes the rows the live cron (api/cron/fetch-strike-exposure.ts) would
 * have written for each day: SPX's 0DTE and next-trading-day (1DTE) expiries,
 * SPY's and QQQ's primary expiry (NDX is gone), the spot from
 * fetchUwSpot(key, ticker, date), the request window and `limit` as live with
 * `date=` added, the stored `price` the helper spot, the `timestamp` the newest
 * row time floored to 5 minutes. scripts/_lib/strike-exposure-backfill.ts
 * holds the rules; this file keeps the flags, the environment and the
 * printing.
 *
 * UW's `date=` answers with the most recent snapshot of that session, so a
 * day is one snapshot per ladder, not the cron's 5-minute series. It never
 * writes a stray: a ladder or spot from another ET day than the date asked
 * for stores nothing, is counted, and is listed in the summary (not a failure;
 * exit code unchanged). Look at the "skipped ladders" lines: a day where every
 * ladder is listed there means UW is not serving that date.
 *
 * WARNING: .env.local points at the PRODUCTION Neon branch (and the production
 * Upstash Redis the UW limiter uses). Run --dry-run first: it needs UW_API_KEY
 * only, builds no database client and writes nothing. It refuses to start
 * 08:15-15:30 CT on a weekday (the live crons share the key's concurrency cap)
 * and stops taking days when that window opens mid-run.
 *
 * Writes: one INSERT of at most 500 rows per ladder, ON CONFLICT (date,
 * timestamp, ticker, strike, expiry) DO NOTHING, so a re-run adds only what is
 * missing and a day the cron half filled keeps its rows. UW requests are
 * throttled to 300 a minute and retried (withRetry) on a 429, a 5xx or a
 * network error; one that still fails fails that ticker-expiry, and the day.
 *
 * Flags:
 *   --from YYYY-MM-DD     first trading date (inclusive), required
 *   --to YYYY-MM-DD       last trading date (inclusive), required, before today (ET)
 *   --dry-run             fetch and plan, write nothing; needs no DATABASE_URL
 *   --limit N             only the first N trading days of the range
 *   --allow-market-hours  start even inside the 08:15-15:30 CT window
 * There is no lookback default and no positional DAYS any more.
 *
 * Exit codes: 0 every day done, 1 a day failed (or a key is missing),
 * 2 bad flags, 3 the market-hours guard refused or stopped the run.
 */

import { neon } from '@neondatabase/serverless';

import { ZERO_GAMMA_TICKERS } from '../api/_lib/zero-gamma-tickers.js';
import {
  EXIT_BAD_ARGS,
  EXIT_FAILED,
  EXIT_GUARD_STOP,
  UW_REQUESTS_PER_MINUTE,
  createRequestThrottle,
  marketHoursRefusal,
  planRangeDays,
  redact,
  runDays,
} from './_lib/backfill-cli.mjs';
import {
  TASK_CONCURRENCY,
  planTasks,
  processStrikeExposureDay,
  summarizeStrikeExposureRun,
  validateTickerPlan,
  type DayContext,
  type SkippedLadder,
} from './_lib/strike-exposure-backfill.js';

async function main(): Promise<number> {
  let plan;
  try {
    plan = planRangeDays(
      process.argv.slice(2),
      'the old 30-day lookback could not reach a gap',
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return EXIT_BAD_ARGS;
  }
  const { args, dates } = plan;

  const problem = validateTickerPlan(ZERO_GAMMA_TICKERS, TASK_CONCURRENCY);
  if (problem !== null) {
    console.error(problem);
    return EXIT_BAD_ARGS;
  }

  const refusal = marketHoursRefusal(args);
  if (refusal) {
    console.error(refusal);
    return EXIT_GUARD_STOP;
  }

  const uwKey = process.env.UW_API_KEY;
  const databaseUrl = process.env.DATABASE_URL;
  const secrets = { uwKey, databaseUrl };
  const say = (line = '') => console.log(redact(line, secrets));

  if (!uwKey) {
    console.error('Missing UW_API_KEY (run with --env-file=.env.local)');
    return EXIT_FAILED;
  }
  if (!args.dryRun && !databaseUrl) {
    console.error('Missing DATABASE_URL (or pass --dry-run to skip writes)');
    return EXIT_FAILED;
  }

  say(
    `Backfilling strike_exposures (${ZERO_GAMMA_TICKERS.join(', ')})` +
      (args.dryRun ? ' (DRY RUN: no writes)' : ''),
  );
  say(
    `  ${dates.length} trading days, ${dates[0]} -> ${dates.at(-1)}` +
      (args.limit == null ? '' : ` (--limit ${args.limit})`),
  );

  const skips: SkippedLadder[] = [];
  const ctx: DayContext = {
    apiKey: uwKey,
    // A dry run builds no client at all.
    sql: args.dryRun ? null : neon(databaseUrl!),
    dryRun: args.dryRun,
    waitForSlot: createRequestThrottle(UW_REQUESTS_PER_MINUTE),
    skips,
  };

  const run = await runDays(
    dates,
    { allowMarketHours: args.allowMarketHours, secrets },
    (date) => processStrikeExposureDay(date, ctx),
  );
  const report = summarizeStrikeExposureRun(
    run,
    skips,
    planTasks(dates[0]!).length,
    args.dryRun,
  );
  say();
  for (const line of report.lines) say(line);
  return report.exitCode;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    const secrets = {
      uwKey: process.env.UW_API_KEY,
      databaseUrl: process.env.DATABASE_URL,
    };
    console.error(
      redact(
        `backfill aborted: ${err instanceof Error ? err.message : String(err)}`,
        secrets,
      ),
    );
    process.exit(EXIT_FAILED);
  },
);
