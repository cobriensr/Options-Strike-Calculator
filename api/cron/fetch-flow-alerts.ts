/**
 * GET /api/cron/fetch-flow-alerts
 *
 * Fetches UW options flow alerts for 0-1 DTE SPXW contracts across ALL
 * rule families UW fires (no `rule_name[]` filter). Scheduled every minute
 * during market hours. Upserts into flow_alerts.
 *
 * Rule families UW may emit for SPXW (Index + Large-Cap tier):
 *   - RepeatedHits / AscendingFill / DescendingFill — rapid-fire same-contract
 *     hits; core order-slicing signal (bulk of SPXW alerts)
 *   - FloorTradeLargeCap — single institutional floor print (high-signal)
 *   - SweepsFollowedByFloor — electronic sweep + floor finish (whale signal)
 *   - FloorTradeSmallCap / MidCap, OtmEarningsFloor, LowHistoricVolumeFloor —
 *     effectively never fire for SPXW but are harmless to accept; they'd be
 *     self-filtered by the ticker_symbol + issue_types filters upstream at UW
 *
 * Downstream consumers of flow_alerts (whale-positioning, top-strikes,
 * flow-scoring, analyze-context, ML pipeline) receive the wider rule set.
 * The `alert_rule` column preserves the rule name per-row if any consumer
 * needs to segment by it.
 *
 * Strategy:
 *   1. Read MAX(created_at) from flow_alerts to scope the request.
 *   2. Call UW with min_dte=0, max_dte=1, ticker_symbol=SPXW,
 *      issue_types[]=Index, limit=200.
 *   3. If the DB already has rows, pass `newer_than=<max(created_at)>`.
 *      Otherwise omit — first-run backfill.
 *   4. If the response has exactly 200 rows, paginate using `older_than`
 *      until we see <200 or hit a 1000-row safety cap.
 *   5. Compute 11 denormalized derived fields (CT time math, moneyness,
 *      premium ratios, etc.) and upsert. ON CONFLICT (option_chain,
 *      created_at) DO NOTHING dedupes across overlapping cron windows.
 *
 * Detail-only UW fields (uw_alert_id, rule_id, bid, ask, iv_start, iv_end,
 * start_time, end_time) are left NULL — this cron only hits the list endpoint.
 *
 * Environment: UW_API_KEY, CRON_SECRET
 */

import { cronJitter, uwFetch, withRetry } from '../_lib/api-helpers.js';
import { getDb, withDbRetry } from '../_lib/db.js';
import { computeDerived, type UwFlowAlert } from '../_lib/flow-alert-derive.js';
import { Sentry } from '../_lib/sentry.js';
import {
  withCronInstrumentation,
  type CronResult,
} from '../_lib/cron-instrumentation.js';

// Re-export so existing test imports from this module keep working.
export { computeDerived, type UwFlowAlert };

// ── Constants ────────────────────────────────────────────────

const PAGE_SIZE = 200;
const SAFETY_CAP = 1000;
const FLOW_ALERTS_PATH = '/option-trades/flow-alerts';

// ── UW fetch + pagination ────────────────────────────────────

function buildAlertsPath(params: Record<string, string | undefined>): string {
  const qs = new URLSearchParams();
  qs.append('ticker_symbol', 'SPXW');
  qs.append('issue_types[]', 'Index');
  // No rule_name[] filter — ingest every rule family UW fires for SPXW 0-1 DTE.
  // Downstream OTM Flow Alerts view filters by threshold, not by rule identity.
  qs.append('min_dte', '0');
  qs.append('max_dte', '1');
  qs.append('limit', String(PAGE_SIZE));
  if (params.newer_than) qs.append('newer_than', params.newer_than);
  if (params.older_than) qs.append('older_than', params.older_than);
  return `${FLOW_ALERTS_PATH}?${qs.toString()}`;
}

async function fetchAllNewAlerts(
  apiKey: string,
  newerThan: string | null,
): Promise<UwFlowAlert[]> {
  const collected: UwFlowAlert[] = [];
  let olderThan: string | undefined;

  while (collected.length < SAFETY_CAP) {
    const path = buildAlertsPath({
      newer_than: newerThan ?? undefined,
      older_than: olderThan,
    });
    const batch = await withRetry(() => uwFetch<UwFlowAlert>(apiKey, path));
    collected.push(...batch);

    if (batch.length < PAGE_SIZE) break;

    // Paginate backwards from the oldest row in this batch. Subtract 1ms so
    // a full batch sharing an identical `created_at` can't infinite-loop on
    // an inclusive `older_than` (UW uses microsecond precision, so collisions
    // are vanishingly rare but theoretically possible).
    const oldest = batch.reduce(
      (acc, row) => (row.created_at < acc ? row.created_at : acc),
      batch[0]!.created_at,
    );
    const oldestTs = new Date(oldest);
    oldestTs.setMilliseconds(oldestTs.getMilliseconds() - 1);
    olderThan = oldestTs.toISOString();
  }

  return collected.slice(0, SAFETY_CAP);
}

// ── Row validation ───────────────────────────────────────────

/**
 * Guard against a malformed UW row aborting the whole batch.
 *
 * The insert now runs as a single all-or-nothing `sql.transaction(...)`, so
 * one row that violates a NOT NULL constraint would roll back every other
 * row in the batch. UW rows are typed (`UwFlowAlert`) but not zod-validated
 * at runtime, so we filter out any row missing a value the `flow_alerts`
 * NOT NULL columns require before it can reach the insert.
 *
 * NOT NULL columns sourced directly from UW: alert_rule, ticker,
 * option_chain, strike, expiry, type, created_at, total_premium.
 * (The denormalized derived columns are all nullable.)
 */
function isInsertableAlert(a: UwFlowAlert): boolean {
  return (
    a.alert_rule != null &&
    a.ticker != null &&
    a.option_chain != null &&
    a.strike != null &&
    a.expiry != null &&
    a.type != null &&
    a.created_at != null &&
    a.total_premium != null
  );
}

// ── Handler ──────────────────────────────────────────────────

export default withCronInstrumentation(
  'fetch-flow-alerts',
  async (ctx): Promise<CronResult> => {
    const { apiKey, logger } = ctx;
    await cronJitter();

    const db = getDb();

    // 1. Scope to records newer than our last-seen timestamp.
    const rows = await withDbRetry(
      () => db`
        SELECT MAX(created_at) AS max_created_at FROM flow_alerts
      `,
      2,
      10_000,
    );
    const maxCreatedAt =
      (rows[0]?.max_created_at as string | Date | null | undefined) ?? null;
    const newerThan =
      maxCreatedAt instanceof Date
        ? maxCreatedAt.toISOString()
        : (maxCreatedAt ?? null);

    // 2. Fetch (with pagination + safety cap).
    const alerts = await fetchAllNewAlerts(apiKey, newerThan);

    if (alerts.length === 0) {
      return {
        status: 'success',
        metadata: {
          fetched: 0,
          inserted: 0,
        },
      };
    }

    // 3. Drop malformed rows before the all-or-nothing transaction so one
    //    NOT-NULL violation can't roll back the whole batch.
    const insertable = alerts.filter(isInsertableAlert);
    const dropped = alerts.length - insertable.length;
    if (dropped > 0) {
      logger.warn(
        { dropped, fetched: alerts.length },
        'fetch-flow-alerts dropped malformed rows (missing NOT NULL field)',
      );
    }

    if (insertable.length === 0) {
      // Every row malformed means UW changed its payload and ingestion has
      // stopped, so this is not a clean success. The fixed fingerprint groups
      // the ~480 runs a day that hit it into one Sentry issue.
      Sentry.captureMessage(
        'fetch-flow-alerts: every UW row dropped as malformed',
        {
          level: 'warning',
          fingerprint: ['fetch-flow-alerts-all-rows-malformed'],
          extra: { fetched: alerts.length, dropped },
        },
      );
      return {
        status: 'partial',
        message: 'every UW row was malformed',
        metadata: {
          fetched: alerts.length,
          inserted: 0,
          dropped,
        },
      };
    }

    // 4. Upsert all rows in a single transaction round-trip. Transaction-map
    //    is all-or-nothing; the pre-insert filter above guards against a bad
    //    row aborting the batch.
    let inserted = 0;
    let writeFailed = false;
    try {
      const results = await withDbRetry(
        () =>
          db.transaction((txn) =>
            insertable.map((a) => {
              const d = computeDerived(a);
              return txn`
                INSERT INTO flow_alerts (
                  alert_rule, ticker, issue_type, option_chain, strike, expiry, type,
                  created_at, price, underlying_price,
                  total_premium, total_ask_side_prem, total_bid_side_prem,
                  total_size, trade_count, expiry_count, volume, open_interest, volume_oi_ratio,
                  has_sweep, has_floor, has_multileg, has_singleleg, all_opening_trades,
                  ask_side_ratio, bid_side_ratio, net_premium,
                  dte_at_alert, distance_from_spot, distance_pct, moneyness, is_itm,
                  minute_of_day, session_elapsed_min, day_of_week,
                  raw_response
                ) VALUES (
                  ${a.alert_rule}, ${a.ticker}, ${a.issue_type}, ${a.option_chain}, ${a.strike}, ${a.expiry}, ${a.type},
                  ${a.created_at}, ${a.price}, ${a.underlying_price},
                  ${a.total_premium}, ${a.total_ask_side_prem}, ${a.total_bid_side_prem},
                  ${a.total_size}, ${a.trade_count}, ${a.expiry_count}, ${a.volume}, ${a.open_interest}, ${a.volume_oi_ratio},
                  ${a.has_sweep}, ${a.has_floor}, ${a.has_multileg}, ${a.has_singleleg}, ${a.all_opening_trades},
                  ${d.ask_side_ratio}, ${d.bid_side_ratio}, ${d.net_premium},
                  ${d.dte_at_alert}, ${d.distance_from_spot}, ${d.distance_pct}, ${d.moneyness}, ${d.is_itm},
                  ${d.minute_of_day}, ${d.session_elapsed_min}, ${d.day_of_week},
                  ${JSON.stringify(a)}::jsonb
                )
                ON CONFLICT (option_chain, created_at) DO NOTHING
                RETURNING id
              `;
            }),
          ),
        2,
        10_000,
      );
      for (const result of results) {
        if (result.length > 0) inserted++;
      }
    } catch (err) {
      Sentry.captureException(err);
      logger.warn(
        { err, fetched: alerts.length, insertable: insertable.length },
        'fetch-flow-alerts batch insert failed',
      );
      inserted = 0;
      writeFailed = true;
    }

    logger.info(
      { fetched: alerts.length, inserted, dropped },
      'fetch-flow-alerts completed',
    );

    // A failed write is an error (R4), never a success. The Sentry capture
    // above stays; the next tick re-reads MAX(created_at), so nothing is lost.
    return {
      status: writeFailed ? 'error' : 'success',
      ...(writeFailed && { message: 'batch insert failed' }),
      metadata: {
        fetched: alerts.length,
        inserted,
        dropped,
      },
    };
  },
);
