/**
 * VIX/SPX intraday divergence detector.
 *
 * Computes 5-minute returns for VIX and SPX and flags the informed-
 * positioning signal: VIX rises > 3% while SPX is essentially flat
 * (|return| < 0.1%). When this fires, institutional flow is bidding
 * protection before price moves — the "canary" pattern.
 *
 * Data sources:
 *   - VIX minute-bar granularity is NOT stored in the DB. The closest
 *     proxy is `market_snapshots.vix`, which is written whenever the
 *     calculator runs. When the user is actively snapshotting through
 *     the session this often produces usable paired reads; otherwise
 *     the helper returns null and the section is dropped.
 *   - SPX minute bars live in `index_candles_1m (SPX)` (1-min cadence), which
 *     gives a reliable 5-min return anchor.
 *
 * Partial data is preserved: the helper returns null only when BOTH
 * the VIX and the SPX 5-min returns are missing. When only one side
 * is available the other side's return is `null` and the formatter
 * renders "N/A" — Claude still gets the single-sided information.
 */

import { getDb } from './db.js';
import { warnUnparseableEntryTimes } from './db-snapshots.js';
import { fmtPct } from './format-helpers.js';
import { slotMsOf } from './quote-freshness.js';
import { getETDateStr } from '../../src/utils/timezone.js';

// ── Configuration ─────────────────────────────────────────────

const RETURN_LOOKBACK_MS = 5 * 60 * 1000;

/**
 * Max staleness for the "now" bar. Wider window for VIX because
 * market_snapshots is event-driven (written when the calculator
 * runs) and may not be minute-fresh.
 *
 * SPX is 3 min, not 2: fetch-spx-candles-1m stores Schwab's bar for a
 * minute only after it closes (never the minute the clock is in), about
 * 3-6 s into the next minute, and a run later when Schwab's answer holds no
 * later bar yet. So at M:05 the newest row can still be M−2, and M−2:00 is
 * just over 2 min old. It stores regular-session bars only: before 09:31 ET
 * the day has no SPX row.
 */
const SPX_STALENESS_MS = 3 * 60 * 1000; // 3 min — closed 1-min bars
const VIX_STALENESS_MS = 10 * 60 * 1000; // 10 min — event-driven source

/** Divergence trigger thresholds. */
const VIX_MOVE_THRESHOLD = 0.03; // |VIX 5-min ret| > 3%
const SPX_MOVE_THRESHOLD = 0.001; // |SPX 5-min ret| < 0.1%

// ── Types ─────────────────────────────────────────────────────

export interface VixSpxDivergence {
  triggered: boolean;
  /** VIX 5-min return (fraction, not percent). Null when source is missing a pair. */
  vixRet5m: number | null;
  /** SPX 5-min return (fraction, not percent). Null when source is missing a pair. */
  spxRet5m: number | null;
  computedAt: string;
}

// ── Internal helpers ──────────────────────────────────────────

/**
 * The ET calendar date(s) a window [earliest, at] touches: one, or two
 * when it straddles ET midnight.
 */
function etDatesOf(earliest: Date, at: Date): string[] {
  const atDate = getETDateStr(at);
  const earliestDate = getETDateStr(earliest);
  return atDate === earliestDate ? [atDate] : [earliestDate, atDate];
}

async function getSpxCloseAt(at: Date): Promise<number | null> {
  const sql = getDb();
  const atIso = at.toISOString();
  const earliest = new Date(at.getTime() - SPX_STALENESS_MS);
  const earliestIso = earliest.toISOString();
  // Include both potential ET calendar dates so the composite index
  // (date, timestamp) on index_candles_1m (SPX) is usable. Covers the case
  // where the staleness window straddles an ET-midnight boundary.
  const dates = etDatesOf(earliest, at);
  const rows = await sql`
    SELECT close FROM index_candles_1m
    WHERE symbol = 'SPX'
      AND date = ANY(${dates})
      AND timestamp <= ${atIso}
      AND timestamp >= ${earliestIso}
    ORDER BY timestamp DESC
    LIMIT 1
  `;
  if (rows.length === 0) return null;
  const v = Number.parseFloat(String(rows[0]!.close));
  return Number.isFinite(v) ? v : null;
}

/**
 * The VIX at the latest snapshot slot in the staleness window up to `at`.
 *
 * Rows are ranked by their slot, the instant the `entry_time` label names on
 * the row's date (`slotMsOf`), not by `created_at`: a replay of an earlier
 * slot saved today is created now but carries that slot's VIX, so a read by
 * save time takes it for the current one. A row whose label doesn't parse
 * has no slot and is dropped. `created_at <= at` stays: a row
 * not yet saved at `at` could not have been read then. A tie on the slot
 * (two labels for one instant, such as "1:00 PM CT" and "2:00 PM ET") goes to
 * the newer save, which the query's order puts first.
 *
 * The slot, not `is_backtest`, is the key. The flag was inverted before
 * 2026-10-28, and on 2026-11-24 every live save of the session (78 rows) was
 * stored `true` (11-11: 4 rows, 11-16: 1), so a filter on it would leave no
 * VIX for the whole day.
 *
 * A label that doesn't parse and isn't "pre-market" is a format the parser
 * doesn't know: every live row would go, so it is warned about, not dropped
 * quietly.
 *
 * Reads the window's ET date(s) in full (rows saved by `at`), not just the
 * last 10 minutes of saves. UNIQUE(date, entry_time) caps a date at its
 * distinct labels, about 300, so the read is bounded by the schema. A
 * `created_at >= earliest` bound would hold for every row saved at or after
 * its slot and drop only a row labelled ahead of its save time, which the
 * slot rule still reads by its label, so no such bound is applied.
 */
async function getVixAt(at: Date): Promise<number | null> {
  const sql = getDb();
  const atIso = at.toISOString();
  const atMs = at.getTime();
  const earliestMs = atMs - VIX_STALENESS_MS;
  const dates = etDatesOf(new Date(earliestMs), at);
  const rows = (await sql`
    SELECT vix, TO_CHAR(date, 'YYYY-MM-DD') AS snapshot_date, entry_time
    FROM market_snapshots
    WHERE date = ANY(${dates})
      AND created_at <= ${atIso}
      AND vix IS NOT NULL
    ORDER BY created_at DESC
  `) as { vix: string; snapshot_date: string; entry_time: string }[];

  warnUnparseableEntryTimes(
    dates.join(','),
    rows.map((row) => row.entry_time),
  );

  let best: { slotMs: number; vix: string } | null = null;
  for (const row of rows) {
    const slotMs = slotMsOf(row.snapshot_date, row.entry_time);
    if (slotMs == null || slotMs < earliestMs || slotMs > atMs) continue;
    // Strictly later only: rows come newest save first, so a tie keeps the
    // newer one.
    if (best == null || slotMs > best.slotMs) best = { slotMs, vix: row.vix };
  }
  if (best == null) return null;
  const v = Number.parseFloat(String(best.vix));
  return Number.isFinite(v) ? v : null;
}

// ── Public API ────────────────────────────────────────────────

/**
 * Compute the VIX/SPX divergence flag as of `now`.
 *
 * Returns null only when BOTH VIX and SPX 5-min returns cannot be
 * computed. Partial data is preserved — if one side is missing, that
 * side's return is null in the result and the formatter renders
 * "N/A" for it. `triggered` only fires when both sides are available
 * because the divergence definition requires comparing the two.
 */
export async function computeVixSpxDivergence(
  now: Date,
): Promise<VixSpxDivergence | null> {
  const prior = new Date(now.getTime() - RETURN_LOOKBACK_MS);

  const [vixNow, vixPrior, spxNow, spxPrior] = await Promise.all([
    getVixAt(now),
    getVixAt(prior),
    getSpxCloseAt(now),
    getSpxCloseAt(prior),
  ]);

  const vixRet5m =
    vixNow != null && vixPrior != null && vixPrior !== 0
      ? vixNow / vixPrior - 1
      : null;
  const spxRet5m =
    spxNow != null && spxPrior != null && spxPrior !== 0
      ? spxNow / spxPrior - 1
      : null;

  // If BOTH series failed, return null so the orchestrator drops the
  // section entirely — there's nothing to say.
  if (vixRet5m == null && spxRet5m == null) return null;

  const triggered =
    vixRet5m != null &&
    spxRet5m != null &&
    Math.abs(vixRet5m) > VIX_MOVE_THRESHOLD &&
    Math.abs(spxRet5m) < SPX_MOVE_THRESHOLD;

  return {
    triggered,
    vixRet5m,
    spxRet5m,
    computedAt: now.toISOString(),
  };
}

// ── Formatter ─────────────────────────────────────────────────

const formatPct = (v: number | null): string =>
  fmtPct(v, { fromDecimal: true, digits: 2 });

/**
 * Format the divergence result for injection into the analyze prompt.
 * Returns null when the input is null.
 */
export function formatVixDivergenceForClaude(
  d: VixSpxDivergence | null,
): string | null {
  if (!d) return null;
  const line1 = `VIX 5-min return: ${formatPct(d.vixRet5m)}  |  SPX 5-min return: ${formatPct(d.spxRet5m)}`;
  const line2 = d.triggered
    ? 'DIVERGENCE TRIGGERED — VIX > 3% while SPX < 0.1%. Informed positioning ahead of price move.'
    : 'No divergence — VIX and SPX moves are consistent with each other.';
  return `${line1}\n  ${line2}`;
}
