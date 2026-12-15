/**
 * GET /api/cron/fetch-net-flow
 *
 * Fetches net premium ticks from Unusual Whales API for SPX.
 * Designed to run every 5 minutes during market hours via Vercel Cron.
 *
 * SPY and QQQ are no longer fetched here: the uw-stream net-flow rollup
 * (uw-stream/src/rollups.py) writes 'spy_flow' and 'qqq_flow' from the
 * websocket's net_flow channel. The REST backfill stops refetching them on
 * and after the same date (WS_ROLLUP_CUTOVER in
 * scripts/_lib/flow-data-backfill.mjs).
 *
 * IMPORTANT: The UW net-prem-ticks API returns per-minute INCREMENTAL data.
 * This endpoint cumulates the ticks and samples at 5-minute intervals to
 * produce the same NCP/NPP values visible on the Net Flow charts.
 *
 * Stores in the same flow_data table as Market Tide with source name:
 *   'spx_flow'
 *
 * Total API calls per invocation: 1 (SPX)
 *
 * Environment: UW_API_KEY, CRON_SECRET (for Vercel cron auth)
 */

import { getDb } from '../_lib/db.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';
import {
  uwFetch,
  roundTo5Min,
  withRetry,
  checkDataQuality,
} from '../_lib/api-helpers.js';
import {
  withCronInstrumentation,
  deriveCronStatus,
  type CronResult,
} from '../_lib/cron-instrumentation.js';

const TICKERS: Array<{ ticker: string; source: string }> = [
  { ticker: 'SPX', source: 'spx_flow' },
];

// ── Types ───────────────────────────────────────────────────

interface NetPremTick {
  date: string;
  tape_time: string;
  net_call_premium: string;
  net_put_premium: string;
  net_call_volume: number;
  net_put_volume: number;
  net_delta: string;
  call_volume: number;
  put_volume: number;
}

interface CumulatedTick {
  date: string;
  timestamp: string;
  ncp: number;
  npp: number;
  netVolume: number;
}

// ── Fetch + cumulate + sample ───────────────────────────────

async function fetchNetFlow(
  apiKey: string,
  ticker: string,
): Promise<CumulatedTick[]> {
  const ticks = await uwFetch<NetPremTick>(
    apiKey,
    `/stock/${ticker}/net-prem-ticks`,
  );

  if (ticks.length === 0) return [];

  // Step 1: Cumulate the incremental ticks
  const cumulated: Array<{
    date: string;
    timestamp: string;
    ncp: number;
    npp: number;
    netCallVol: number;
    netPutVol: number;
  }> = [];

  let runningNcp = 0;
  let runningNpp = 0;
  let runningCallVol = 0;
  let runningPutVol = 0;

  for (const tick of ticks) {
    runningNcp += Number.parseFloat(tick.net_call_premium) || 0;
    runningNpp += Number.parseFloat(tick.net_put_premium) || 0;
    runningCallVol += tick.net_call_volume || 0;
    runningPutVol += tick.net_put_volume || 0;

    cumulated.push({
      date: tick.date,
      timestamp: tick.tape_time,
      ncp: runningNcp,
      npp: runningNpp,
      netCallVol: runningCallVol,
      netPutVol: runningPutVol,
    });
  }

  // Step 2: Sample at 5-minute intervals (take the last tick in each 5-min window)
  const sampled = new Map<string, CumulatedTick>();

  for (const tick of cumulated) {
    const rounded = roundTo5Min(new Date(tick.timestamp));
    const key = rounded.toISOString();

    // Keep the latest tick in each 5-min window (overwrites earlier ones)
    sampled.set(key, {
      date: tick.date,
      timestamp: key,
      ncp: tick.ncp,
      npp: tick.npp,
      netVolume: tick.netCallVol + tick.netPutVol,
    });
  }

  return Array.from(sampled.values()).sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
  );
}

// ── Store helper ────────────────────────────────────────────

async function storeAllCandles(
  candles: CumulatedTick[],
  source: string,
): Promise<{ stored: number; skipped: number }> {
  if (candles.length === 0) return { stored: 0, skipped: 0 };

  const sql = getDb();

  // One transaction = one Neon round-trip. Collapses the prior per-row
  // awaited INSERT loop (N round-trips) while preserving the exact
  // ON CONFLICT clause and per-row RETURNING-id stored/skipped accounting.
  //
  // A rejected write throws to the per-source catch in the handler, which
  // counts it as a failed leg and captures it with the cron/ticker/source
  // tags. Swallowing it here as "skipped" used to leave the run reporting
  // `success` while the flow_data rows were missing (R4).
  const results = await sql.transaction((txn) =>
    candles.map(
      (candle) => txn`
        INSERT INTO flow_data (date, timestamp, source, ncp, npp, net_volume)
        VALUES (
          ${candle.date},
          ${candle.timestamp},
          ${source},
          ${candle.ncp},
          ${candle.npp},
          ${candle.netVolume}
        )
        ON CONFLICT (date, timestamp, source) DO NOTHING
        RETURNING id
      `,
    ),
  );

  let stored = 0;
  for (const result of results) {
    if (result.length > 0) stored++;
  }
  return { stored, skipped: candles.length - stored };
}

// ── Handler ─────────────────────────────────────────────────

export default withCronInstrumentation(
  'fetch-net-flow',
  async (ctx): Promise<CronResult> => {
    const { apiKey, today } = ctx;

    const results: Record<
      string,
      { stored: number; skipped: number; candles: number }
    > = {};

    // Count per-source failures so the handler can demote its status when
    // a source fails. Without this the cron returned `success`
    // unconditionally — a full UW outage looked like a healthy zero-row run
    // and the Sentry monitor stayed green (BE-CRON-H4). With one source the
    // status is `success` or `error`; `partial` needs a second source.
    let failureCount = 0;

    // Fetch the tickers sequentially to respect UW concurrency limit
    for (const { ticker, source } of TICKERS) {
      try {
        const candles = await withRetry(() => fetchNetFlow(apiKey, ticker));
        const result = await storeAllCandles(candles, source);
        results[source] = { ...result, candles: candles.length };
      } catch (err) {
        failureCount += 1;
        logger.warn({ err, ticker, source }, 'Failed to fetch net flow');
        // Surface to Sentry — the prior version only logger.warned and
        // returned a zero-candle tuple, so a UW outage looked like a
        // successful run with flat flow lines. Net flow feeds Claude
        // analyze context; silent zeros = bad decisions.
        Sentry.captureException(err, {
          tags: { cron: 'fetch-net-flow', ticker, source },
        });
        results[source] = { stored: 0, skipped: 0, candles: 0 };
      }
    }

    // Data quality check: alert if all values are zero per source
    for (const { source } of TICKERS) {
      const rows = await getDb()`
        SELECT COUNT(*) AS total,
               COUNT(*) FILTER (WHERE ncp::numeric != 0 OR npp::numeric != 0) AS nonzero
        FROM flow_data
        WHERE date = ${today} AND source = ${source}
      `;
      const { total, nonzero } = rows[0]!;
      await checkDataQuality({
        job: 'fetch-net-flow',
        table: 'flow_data',
        date: today,
        sourceFilter: source,
        total: Number(total),
        nonzero: Number(nonzero),
      });
    }

    // Status demotion via the shared helper: all sources failed → 'error',
    // some failed → 'partial', none → 'success'. The source count is derived
    // from the TICKERS list, not a literal, so 'error' tracks the list size
    // (with one source, a failure is 'error' and 'partial' cannot occur).
    const status = deriveCronStatus(failureCount, TICKERS.length);
    // `allFailed` still drives the `stored` metadata flag below.
    const allFailed = status === 'error';

    ctx.logger.info(
      { results, failureCount, status },
      'fetch-net-flow completed',
    );

    return {
      status,
      metadata: {
        // `stored` reflects whether any source landed at all, not an
        // unconditional true (the old value masked total failures).
        stored: !allFailed,
        failureCount,
        results,
      },
    };
  },
);
