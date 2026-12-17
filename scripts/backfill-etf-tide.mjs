#!/usr/bin/env node

/**
 * Backfill of flow_data's ETF Tide (options flow on the holdings of an ETF,
 * not on the ETF itself): source spy_etf_tide and qqq_etf_tide, from Unusual
 * Whales /market/{SPY,QQQ}/etf-tide?date=, for a range of finished ET trading
 * days. Two UW requests a day.
 *
 * What it does, by the rule of the live api/cron/fetch-etf-tide.ts (closedBucketsOf
 * in api/_lib/closed-buckets.ts; spec P2.1,
 * docs/superpowers/specs/live-data-integrity-2026-11-06.md; owner decision D2,
 * 2026-12-16): UW sends one cumulative row a minute for the session. A 5-minute
 * bucket's value is its LAST minute's (09:34 for the 09:30-09:35 bucket), and
 * the row is stamped at the bucket END (09:35; the last regular bucket at
 * 16:00, the last half-day one at 13:00). A bucket whose last minute is absent
 * or unusable gets no row: an earlier minute is never put in its place. Only
 * rows from 09:30 ET up to the close (16:00 ET, 13:00 ET on an early-close day)
 * count. The rows are put in time order first. ON CONFLICT (date, timestamp,
 * source) DO NOTHING (the unique key of migration #4), logged to
 * flow_data_revisions, so a re-run only adds what is missing and a refill of
 * history lands on the same keys the live cron writes. The mapping also builds
 * `missingBuckets` (the END-label timestamps of the session buckets that got no
 * row); this script does not print it.
 *
 * DO NOT RUN IT for a day dated on or before 2026-11-06 until that day's old
 * ETF tide rows have been deleted by the repair in
 * docs/superpowers/plans/2026-12-16-etf-tide-history-repair.md (Phase C), and
 * never for a day on that plan's protected-day list. Those days hold rows
 * written before the P0.1 fix, under window-START labels (and, for the zero
 * grid, the previous session's rows); DO NOTHING keeps them, so only the 16:00
 * row would land beside them and the day would hold two conventions. Days from
 * 2026-11-09 on are safe: their rows already use the END label, so a run only
 * fills missing keys.
 *
 * Which days: --from and --to are required, inclusive, NYSE trading days from
 * src/data/marketHours.ts (holidays skipped). --to must be before today (ET):
 * the live cron fills today (and notes that UW answers ?date=<today> with
 * zeros). There is no lookback default, no positional N and no ticker list
 * any more (to fill one ticker, run both: the writes are DO NOTHING).
 *
 * UW: at most UW_REQUESTS_PER_MINUTE (300) requests a minute, one retry
 * after 1 s on a 5xx, a 429, a network error or a timeout, an explicit
 * User-Agent. A 4xx or malformed answer fails that day (exit 1); a day UW has
 * no rows for is listed as empty, not failed. A ticker with no rows on a day
 * that otherwise has rows is named in a "partly empty days" line at the end of
 * the summary: listed, not failed, exit code unchanged.
 *
 * Rows left out and counted ("dropped"): a row whose timestamp does not parse,
 * a row for another ET day, before 09:30 ET or at or after the close, or with a
 * premium or net volume that is not a number or does not fit its column (ncp
 * and npp DECIMAL(14,2), net_volume INTEGER). A ticker fails the day
 * (`malformed`) and writes nothing for that ticker (the day's other ticker
 * still writes) when UW sent rows and none gives a stored row, which has two
 * causes: UW answered another ET day (every row unusable for the day), or UW
 * sent session rows but no 5-minute bucket has its last minute present and
 * usable, so `dropped` may then be 0. It also fails when the ticker has ten or
 * more rows with every premium zero. A database error fails the day too:
 * nothing is only warned about.
 *
 * Refuses to start 08:15–15:30 CT on a weekday, and stops taking days
 * (exit 3) when that window opens mid-run: its calls skip the shared Redis
 * semaphore and compete with the production crons.
 *
 * Writes: ≤500 rows per INSERT. Runs against whatever DATABASE_URL points at
 * (.env.local = PRODUCTION).
 *
 * Usage (from the repo root; the key and URL are never printed):
 *   node --env-file=.env.local scripts/backfill-etf-tide.mjs \
 *     --from 2026-07-22 --to 2026-09-04 [flags]
 *
 * Flags:
 *   --from YYYY-MM-DD     first trading date (inclusive), required
 *   --to YYYY-MM-DD       last trading date (inclusive), required
 *   --dry-run             fetch and map, write nothing; needs no DATABASE_URL
 *   --limit N             only the first N trading days of the range
 *   --allow-market-hours  start even inside the 08:15–15:30 CT window
 *
 * Exit codes: 0 every day done, 1 a day failed (or a key is missing),
 * 2 bad flags, 3 the market-hours guard refused or stopped the run.
 *
 * Plan: docs/superpowers/plans/2026-11-05-summer-gap-phase3-retrofits.md
 * (P3.2).
 */

import { ETF_TIDE, runFlowScript } from './_lib/flow-data-backfill.mjs';

await runFlowScript(ETF_TIDE);
