/**
 * The forward returns of a vega spike: `enrichRow` reads the candles of one
 * vega_spike_events row and writes its four fwd_return columns. Used by
 * api/cron/enrich-vega-spike-returns.ts and by the history rebuild
 * (scripts/_lib/vega-spike-repair.ts).
 */

import { getDb, withDbRetry } from './db.js';
import { etWallClockToUtcIso, getETDateStr } from '../../src/utils/timezone.js';
import {
  getMarketCloseHourET,
  isTradingDay,
} from '../../src/data/marketHours.js';

// ── Types ───────────────────────────────────────────────────

export interface PendingRow {
  id: number;
  ticker: string;
  timestamp: string;
}

interface CandleRow {
  timestamp: string;
  close: string | number;
}

// ── Session close ───────────────────────────────────────────

/**
 * How long after the close fwd_return_eod waits before it is written.
 * fetch-etf-candles-1m writes a minute only once it has closed and UW has
 * opened the next bucket, so the last regular bar (15:59 ET) lands a
 * minute or two after 16:00. The enrich cron's last run of the day is at
 * close + 5 (the market-hours gate's after-close window), so 5 minutes
 * puts the write on that run; a missed run is caught up the next morning.
 */
const EOD_SETTLE_MS = 5 * 60_000;

/**
 * UTC ISO instant of the regular-session close on the ET trading date of
 * `at`: 16:00 ET, or 13:00 ET on a half-day, DST-correct. Null on a day
 * the market is closed.
 */
export function sessionCloseIso(at: Date): string | null {
  const etDate = getETDateStr(at);
  // getMarketCloseHourET knows holidays but not weekends.
  const closeHour = isTradingDay(etDate) ? getMarketCloseHourET(etDate) : null;
  return closeHour == null ? null : etWallClockToUtcIso(etDate, closeHour * 60);
}

/**
 * Spikes before this instant belong to sessions that have closed and
 * settled, so their EoD return can be written: ET midnight today while
 * today's session is open or settling, otherwise now (from today's close
 * + EOD_SETTLE_MS, or on a day with no session).
 */
export function eodSettledBeforeIso(now: Date): string {
  const closeIso = sessionCloseIso(now);
  if (
    closeIso == null ||
    now.getTime() >= Date.parse(closeIso) + EOD_SETTLE_MS
  ) {
    return now.toISOString();
  }
  return etWallClockToUtcIso(getETDateStr(now), 0) ?? now.toISOString();
}

// ── Pure helper: compute forward return from two closes ─────

/**
 * Returns (closeAt - closeAnchor) / closeAnchor as a decimal, or null
 * if either input is non-finite or anchor is zero.
 */
function forwardReturn(
  anchorClose: number,
  forwardClose: number | null,
): number | null {
  if (forwardClose == null) return null;
  if (!Number.isFinite(anchorClose) || !Number.isFinite(forwardClose)) {
    return null;
  }
  if (anchorClose === 0) return null;
  return (forwardClose - anchorClose) / anchorClose;
}

// ── Per-row enrichment ──────────────────────────────────────

/** True when the row was written, false when it was skipped for want of an
 *  anchor candle (the only reason a row is skipped). */
export async function enrichRow(row: PendingRow): Promise<boolean> {
  const sql = getDb();

  const anchor = new Date(row.timestamp);
  const anchorMs = anchor.getTime();
  const t5 = new Date(anchorMs + 5 * 60_000).toISOString();
  const t15 = new Date(anchorMs + 15 * 60_000).toISOString();
  const t30 = new Date(anchorMs + 30 * 60_000).toISOString();
  const anchorIso = anchor.toISOString();

  const candles = (await withDbRetry(
    () => sql`
      SELECT timestamp, close
      FROM etf_candles_1m
      WHERE ticker = ${row.ticker}
        AND timestamp IN (${anchorIso}, ${t5}, ${t15}, ${t30})
    `,
    2,
    10_000,
  )) as CandleRow[];

  // Index candles by their ISO timestamp for direct lookup.
  const byIso = new Map<string, number>();
  for (const c of candles) {
    const ts = new Date(c.timestamp).toISOString();
    const closeNum = Number.parseFloat(String(c.close));
    if (Number.isFinite(closeNum)) {
      byIso.set(ts, closeNum);
    }
  }

  const anchorClose = byIso.get(anchorIso);
  if (anchorClose == null) {
    // Anchor candle missing — skip this row, leave columns NULL.
    return false;
  }

  const close5 = byIso.get(t5) ?? null;
  const close15 = byIso.get(t15) ?? null;
  const close30 = byIso.get(t30) ?? null;

  // EoD lookup: the last regular-session bar of the spike's trading day,
  // i.e. the bar starting at 15:59 ET (12:59 on a half-day), whose close
  // is the closing price. The bound is the session close, not a time
  // ceiling, because etf_candles_1m holds post-market bars too:
  // fetch-etf-candles-1m's gate runs to close + 5, so 16:00–16:04 ET bars
  // exist (and pre-market bars from 04:00 ET). Same bar as
  // ml/src/vega_spike_eda.py's `< 20:00 UTC`, but DST- and half-day-correct.
  // Written only once the session has closed and settled: until then the
  // newest bar is not the close, and a value written mid-session would
  // never be revisited (that froze EoD at about t+30 before 2026-10-26).
  // Until then it stays NULL and the row is re-selected after the close.
  const closeIso = sessionCloseIso(anchor);
  const closeMs = closeIso == null ? null : Date.parse(closeIso);
  let eodClose: number | null = null;
  if (
    closeMs != null &&
    anchorMs < closeMs &&
    Date.now() >= closeMs + EOD_SETTLE_MS
  ) {
    const eodCandles = (await withDbRetry(
      () => sql`
        SELECT close
        FROM etf_candles_1m
        WHERE ticker = ${row.ticker}
          AND timestamp >= ${anchorIso}
          AND timestamp < ${closeIso}::timestamptz
        ORDER BY timestamp DESC
        LIMIT 1
      `,
      2,
      10_000,
    )) as Array<{ close: string | number }>;
    const eodCloseRaw = eodCandles[0]?.close;
    eodClose =
      eodCloseRaw != null ? Number.parseFloat(String(eodCloseRaw)) : null;
  }

  const r5 = forwardReturn(anchorClose, close5);
  const r15 = forwardReturn(anchorClose, close15);
  const r30 = forwardReturn(anchorClose, close30);
  const rEod = forwardReturn(anchorClose, eodClose);

  await withDbRetry(
    () => sql`
      UPDATE vega_spike_events
      SET fwd_return_5m = ${r5},
          fwd_return_15m = ${r15},
          fwd_return_30m = ${r30},
          fwd_return_eod = ${rEod}
      WHERE id = ${row.id}
    `,
    2,
    10_000,
  );

  return true;
}
