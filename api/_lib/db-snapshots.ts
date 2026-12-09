/**
 * Snapshot-related database operations.
 *
 * Handles saving and querying market_snapshots, plus VIX OHLC derivation
 * and dark pool snapshot persistence captured at analysis time.
 */

import { getDb, withDbRetry } from './db.js';
import type { DarkPoolCluster } from './darkpool.js';
import logger from './logger.js';
import { parseEntryTimeMinutes } from '../../src/utils/entry-time.js';

// ============================================================
// TYPES
// ============================================================

type Maybe<T> = T | null | undefined;

export interface SnapshotInput {
  date: string;
  entryTime: string;

  // Prices
  spx?: Maybe<number>;
  spy?: Maybe<number>;
  spxOpen?: Maybe<number>;
  spxHigh?: Maybe<number>;
  spxLow?: Maybe<number>;
  prevClose?: Maybe<number>;

  // Volatility
  vix?: Maybe<number>;
  vix1d?: Maybe<number>;
  vix9d?: Maybe<number>;
  vvix?: Maybe<number>;

  // Calculator
  sigma?: Maybe<number>;
  sigmaSource?: Maybe<string>;
  tYears?: Maybe<number>;
  hoursRemaining?: Maybe<number>;
  skewPct?: Maybe<number>;

  // Regime
  regimeZone?: Maybe<string>;
  clusterMult?: Maybe<number>;
  dowMultHL?: Maybe<number>;
  dowMultOC?: Maybe<number>;
  dowLabel?: Maybe<string>;

  // Delta guide
  icCeiling?: Maybe<number>;
  putSpreadCeiling?: Maybe<number>;
  callSpreadCeiling?: Maybe<number>;
  moderateDelta?: Maybe<number>;
  conservativeDelta?: Maybe<number>;

  // Range thresholds
  medianOcPct?: Maybe<number>;
  medianHlPct?: Maybe<number>;
  p90OcPct?: Maybe<number>;
  p90HlPct?: Maybe<number>;
  p90OcPts?: Maybe<number>;
  p90HlPts?: Maybe<number>;

  // Opening range
  openingRangeAvailable?: Maybe<boolean>;
  openingRangeHigh?: Maybe<number>;
  openingRangeLow?: Maybe<number>;
  openingRangePctConsumed?: Maybe<number>;
  openingRangeSignal?: Maybe<string>;

  // Term structure
  vixTermSignal?: Maybe<string>;
  vixTermShape?: Maybe<string>;

  // Directional vol clustering
  clusterPutMult?: Maybe<number>;
  clusterCallMult?: Maybe<number>;

  // Realized vs implied volatility
  rvIvRatio?: Maybe<number>;
  rvIvLabel?: Maybe<string>;
  rvAnnualized?: Maybe<number>;

  // IV acceleration
  ivAccelMult?: Maybe<number>;

  // Overnight
  overnightGap?: Maybe<number>;

  // Strikes
  strikes?: Maybe<Record<string, unknown>>;

  // Events
  isEarlyClose?: Maybe<boolean>;
  isEventDay?: Maybe<boolean>;
  eventNames?: Maybe<string[]>;

  isBacktest?: Maybe<boolean>;
}

// ============================================================
// MARKET SNAPSHOT
// ============================================================

/**
 * Save a market snapshot. Uses ON CONFLICT DO UPDATE so re-saves at the
 * same date+time overwrite with the latest calculator state, with one
 * exception: a backtest save (replayed from 5-minute candles) never
 * replaces a live row, the capture made on that day at that time. A live
 * save replaces either kind. A row whose flag is NULL counts as live.
 *
 * `options.keepLiveRow` makes a live save (isBacktest not true) behave like a
 * backtest save at a conflict: it replaces only a replay row, never a live
 * one, and a NULL-flag row is kept. A new slot is inserted as usual, with the
 * flag as sent. /api/snapshot sets it for a save it relabeled from a replay
 * flag, so an unchecked save from a stale client can't overwrite a live row
 * that came in checked. Without it the behavior is as above.
 *
 * Returns the snapshot ID (new or updated), or null when a backtest save, or
 * a `keepLiveRow` save, met a live row and left it: RETURNING yields no row
 * for a skipped conflict update. That is not a failure.
 */
export async function saveSnapshot(
  input: SnapshotInput,
  options: { keepLiveRow?: boolean } = {},
): Promise<number | null> {
  const sql = getDb();
  const keepLiveRow = options.keepLiveRow === true;

  const vix1dVixRatio =
    input.vix1d && input.vix && input.vix > 0 ? input.vix1d / input.vix : null;
  const vixVix9dRatio =
    input.vix && input.vix9d && input.vix9d > 0
      ? input.vix / input.vix9d
      : null;

  const result = await withDbRetry(
    () => sql`
    INSERT INTO market_snapshots (
      date, entry_time,
      spx, spy, spx_open, spx_high, spx_low, prev_close,
      vix, vix1d, vix9d, vvix, vix1d_vix_ratio, vix_vix9d_ratio,
      sigma, sigma_source, t_years, hours_remaining, skew_pct,
      regime_zone, cluster_mult, dow_mult_hl, dow_mult_oc, dow_label,
      ic_ceiling, put_spread_ceiling, call_spread_ceiling, moderate_delta, conservative_delta,
      median_oc_pct, median_hl_pct, p90_oc_pct, p90_hl_pct, p90_oc_pts, p90_hl_pts,
      opening_range_available, opening_range_high, opening_range_low,
      opening_range_pct_consumed, opening_range_signal,
      vix_term_signal, vix_term_shape,
      cluster_put_mult, cluster_call_mult,
      rv_iv_ratio, rv_iv_label, rv_annualized,
      iv_accel_mult,
      overnight_gap,
      strikes,
      is_early_close, is_event_day, event_names,
      is_backtest
    ) VALUES (
      ${input.date}, ${input.entryTime},
      ${input.spx ?? null}, ${input.spy ?? null},
      ${input.spxOpen ?? null}, ${input.spxHigh ?? null},
      ${input.spxLow ?? null}, ${input.prevClose ?? null},
      ${input.vix ?? null}, ${input.vix1d ?? null},
      ${input.vix9d ?? null}, ${input.vvix ?? null},
      ${vix1dVixRatio}, ${vixVix9dRatio},
      ${input.sigma ?? null}, ${input.sigmaSource ?? null},
      ${input.tYears ?? null}, ${input.hoursRemaining ?? null},
      ${input.skewPct ?? null},
      ${input.regimeZone ?? null}, ${input.clusterMult ?? null},
      ${input.dowMultHL ?? null}, ${input.dowMultOC ?? null},
      ${input.dowLabel ?? null},
      ${input.icCeiling ?? null}, ${input.putSpreadCeiling ?? null},
      ${input.callSpreadCeiling ?? null}, ${input.moderateDelta ?? null},
      ${input.conservativeDelta ?? null},
      ${input.medianOcPct ?? null}, ${input.medianHlPct ?? null},
      ${input.p90OcPct ?? null}, ${input.p90HlPct ?? null},
      ${input.p90OcPts ?? null}, ${input.p90HlPts ?? null},
      ${input.openingRangeAvailable ?? null},
      ${input.openingRangeHigh ?? null}, ${input.openingRangeLow ?? null},
      ${input.openingRangePctConsumed ?? null}, ${input.openingRangeSignal ?? null},
      ${input.vixTermSignal ?? null}, ${input.vixTermShape ?? null},
      ${input.clusterPutMult ?? null}, ${input.clusterCallMult ?? null},
      ${input.rvIvRatio ?? null}, ${input.rvIvLabel ?? null},
      ${input.rvAnnualized ?? null},
      ${input.ivAccelMult ?? null},
      ${input.overnightGap ?? null},
      ${input.strikes ? JSON.stringify(input.strikes) : null},
      ${input.isEarlyClose ?? false}, ${input.isEventDay ?? false},
      ${input.eventNames ?? null},
      ${input.isBacktest ?? false}
    )
    ON CONFLICT (date, entry_time) DO UPDATE SET
      spx = EXCLUDED.spx,
      spy = EXCLUDED.spy,
      spx_open = EXCLUDED.spx_open,
      spx_high = EXCLUDED.spx_high,
      spx_low = EXCLUDED.spx_low,
      prev_close = EXCLUDED.prev_close,
      vix = EXCLUDED.vix,
      vix1d = EXCLUDED.vix1d,
      vix9d = EXCLUDED.vix9d,
      vvix = EXCLUDED.vvix,
      vix1d_vix_ratio = EXCLUDED.vix1d_vix_ratio,
      vix_vix9d_ratio = EXCLUDED.vix_vix9d_ratio,
      sigma = EXCLUDED.sigma,
      sigma_source = EXCLUDED.sigma_source,
      t_years = EXCLUDED.t_years,
      hours_remaining = EXCLUDED.hours_remaining,
      skew_pct = EXCLUDED.skew_pct,
      regime_zone = EXCLUDED.regime_zone,
      cluster_mult = EXCLUDED.cluster_mult,
      dow_mult_hl = EXCLUDED.dow_mult_hl,
      dow_mult_oc = EXCLUDED.dow_mult_oc,
      dow_label = EXCLUDED.dow_label,
      ic_ceiling = EXCLUDED.ic_ceiling,
      put_spread_ceiling = EXCLUDED.put_spread_ceiling,
      call_spread_ceiling = EXCLUDED.call_spread_ceiling,
      moderate_delta = EXCLUDED.moderate_delta,
      conservative_delta = EXCLUDED.conservative_delta,
      median_oc_pct = EXCLUDED.median_oc_pct,
      median_hl_pct = EXCLUDED.median_hl_pct,
      p90_oc_pct = EXCLUDED.p90_oc_pct,
      p90_hl_pct = EXCLUDED.p90_hl_pct,
      p90_oc_pts = EXCLUDED.p90_oc_pts,
      p90_hl_pts = EXCLUDED.p90_hl_pts,
      opening_range_available = EXCLUDED.opening_range_available,
      opening_range_high = EXCLUDED.opening_range_high,
      opening_range_low = EXCLUDED.opening_range_low,
      opening_range_pct_consumed = EXCLUDED.opening_range_pct_consumed,
      opening_range_signal = EXCLUDED.opening_range_signal,
      vix_term_signal = EXCLUDED.vix_term_signal,
      vix_term_shape = EXCLUDED.vix_term_shape,
      cluster_put_mult = EXCLUDED.cluster_put_mult,
      cluster_call_mult = EXCLUDED.cluster_call_mult,
      rv_iv_ratio = EXCLUDED.rv_iv_ratio,
      rv_iv_label = EXCLUDED.rv_iv_label,
      rv_annualized = EXCLUDED.rv_annualized,
      iv_accel_mult = EXCLUDED.iv_accel_mult,
      overnight_gap = EXCLUDED.overnight_gap,
      strikes = EXCLUDED.strikes,
      is_early_close = EXCLUDED.is_early_close,
      is_event_day = EXCLUDED.is_event_day,
      event_names = EXCLUDED.event_names,
      is_backtest = EXCLUDED.is_backtest
    WHERE market_snapshots.is_backtest = true
       OR (EXCLUDED.is_backtest = false AND NOT ${keepLiveRow}::boolean)
    RETURNING id
  `,
    2,
    10_000,
  );

  return result.length > 0 ? ((result[0]?.id as number) ?? null) : null;
}

// ============================================================
// VIX OHLC FROM SNAPSHOTS
// ============================================================

// entry_time is the label the app writes ("9:30 AM CT", "3:00 PM ET"). Both
// readers below sort on parseEntryTimeMinutes (CT minutes) and drop a row it
// can't read, as do the VIX readers in vix-divergence.ts and
// periscope-lottery-finder.ts (through slotMsOf). The "pre-market" row is
// meant to go; any other label that doesn't parse is a format the parser
// doesn't know, so it is warned about.

/**
 * Warn once about the labels a reader dropped for not parsing, with the
 * date(s) and up to 5 distinct samples. The "pre-market" row is expected, so
 * it doesn't count.
 */
export function warnUnparseableEntryTimes(
  date: string,
  labels: readonly string[],
): void {
  const unreadable = labels.filter(
    (label) =>
      label !== 'pre-market' && Number.isNaN(parseEntryTimeMinutes(label)),
  );
  if (unreadable.length === 0) return;
  logger.warn(
    {
      date,
      count: unreadable.length,
      samples: [...new Set(unreadable)].slice(0, 5),
    },
    'market_snapshots rows dropped: entry_time did not parse',
  );
}

// ============================================================
// RECENT VIX SNAPSHOTS (intraday trajectory)
// ============================================================

export interface VixTrajectoryRow {
  entryTime: string;
  vix: number;
  vix1d: number | null;
  vix9d: number | null;
  spx: number | null;
}

/**
 * Fetch today's intraday VIX snapshots in chronological order.
 * Used by the VIX ratio trajectory indicator to compute rolling
 * deltas browser-side. Only includes rows where `vix` is non-null
 * and at least one of `vix1d` / `vix9d` is populated — otherwise
 * the row has no ratio to display.
 *
 * `limit` caps the return size at the most-recent N rows. Default
 * 120 covers a full 10-hour session at 5-minute cadence with room
 * for the session's typical oversampling near the open and close.
 */
export async function getRecentVixSnapshots(
  date: string,
  limit = 120,
): Promise<VixTrajectoryRow[]> {
  const sql = getDb();
  // ORDER BY created_at DESC (insertion time = chronological), NOT
  // entry_time. entry_time is a TEXT column ("9:35 AM CT", "3:00 PM CT")
  // whose lexicographic sort mis-orders the clock ('10:00 AM' < '9:35 AM'),
  // so an ASC entry_time + LIMIT would keep the WRONG subset on heavy
  // days. Keeping the most-recent N by created_at, then re-sorting
  // ascending by parsed minutes below, yields the correct window.
  const rows = await withDbRetry(
    () => sql`
    SELECT entry_time,
           vix::text        AS vix,
           vix1d::text      AS vix1d,
           vix9d::text      AS vix9d,
           spx::text        AS spx
    FROM market_snapshots
    WHERE date = ${date}
      AND vix IS NOT NULL
      AND (vix1d IS NOT NULL OR vix9d IS NOT NULL)
    ORDER BY created_at DESC
    LIMIT ${limit}
  `,
    2,
    10_000,
  );

  warnUnparseableEntryTimes(
    date,
    rows.map((r) => (r as { entry_time: string }).entry_time),
  );

  return rows
    .map((r) => {
      const row = r as {
        entry_time: string;
        vix: string;
        vix1d: string | null;
        vix9d: string | null;
        spx: string | null;
      };
      const t = parseEntryTimeMinutes(row.entry_time);
      const vix = Number(row.vix);
      if (Number.isNaN(t) || Number.isNaN(vix) || vix <= 0) return null;
      const vix1d = row.vix1d == null ? null : Number(row.vix1d);
      const vix9d = row.vix9d == null ? null : Number(row.vix9d);
      const spx = row.spx == null ? null : Number(row.spx);
      return {
        entryTime: row.entry_time,
        vix,
        vix1d: vix1d != null && !Number.isNaN(vix1d) ? vix1d : null,
        vix9d: vix9d != null && !Number.isNaN(vix9d) ? vix9d : null,
        spx: spx != null && !Number.isNaN(spx) ? spx : null,
        _sortKey: t,
      };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((a, b) => a._sortKey - b._sortKey)
    .map((r) => ({
      entryTime: r.entryTime,
      vix: r.vix,
      vix1d: r.vix1d,
      vix9d: r.vix9d,
      spx: r.spx,
    }));
}

/**
 * Derive VIX OHLC for a given date from recorded market_snapshots.
 * open  = VIX at the earliest snapshot
 * close = VIX at the latest snapshot
 * high  = MAX(vix) across all snapshots
 * low   = MIN(vix) across all snapshots
 * Returns null if no snapshots exist for the date.
 *
 * Only rows that are backtest, or were saved on their own ET date, count. A
 * replay of a past date is created later than its date and holds that date's
 * VIX, so plain own-date would drop the good rows. A live row saved under
 * another date (a tab left on that date) holds the quotes of the day it was
 * saved, so it is dropped. Rows saved before 2026-10-28 carry an inverted
 * is_backtest (true for a live save on its own date) and so still count.
 */
export async function getVixOhlcFromSnapshots(date: string): Promise<{
  open: number;
  high: number;
  low: number;
  close: number;
  count: number;
} | null> {
  const sql = getDb();
  const rows = await withDbRetry(
    () => sql`
    SELECT entry_time, vix::text AS vix
    FROM market_snapshots
    WHERE date = ${date} AND vix IS NOT NULL
      AND (is_backtest IS TRUE
           OR (created_at AT TIME ZONE 'America/New_York')::date = date)
  `,
    2,
    10_000,
  );

  if (rows.length === 0) return null;

  warnUnparseableEntryTimes(
    date,
    rows.map((r) => (r as { entry_time: string }).entry_time),
  );

  const sorted = rows
    .map((r) => ({
      t: parseEntryTimeMinutes((r as { entry_time: string }).entry_time),
      vix: Number((r as { vix: string }).vix),
    }))
    .filter((r) => !Number.isNaN(r.t) && !Number.isNaN(r.vix))
    .sort((a, b) => a.t - b.t);

  if (sorted.length === 0) return null;

  const viixes = sorted.map((r) => r.vix);
  return {
    open: sorted[0]!.vix,
    close: sorted.at(-1)!.vix,
    high: Math.max(...viixes),
    low: Math.min(...viixes),
    count: sorted.length,
  };
}

// ============================================================
// DARK POOL SNAPSHOT
// ============================================================

export interface DarkPoolSnapshotInput {
  date: string;
  timestamp: string;
  snapshotId: number | null;
  spxPrice: number | null;
  clusters: DarkPoolCluster[];
}

export async function saveDarkPoolSnapshot(
  input: DarkPoolSnapshotInput,
): Promise<number | null> {
  const sql = getDb();
  const rows = await withDbRetry(
    () => sql`
    INSERT INTO dark_pool_snapshots (
      date, timestamp, snapshot_id, spx_price, clusters
    ) VALUES (
      ${input.date},
      ${input.timestamp},
      ${input.snapshotId},
      ${input.spxPrice},
      ${JSON.stringify(input.clusters)}
    )
    ON CONFLICT (date, timestamp) DO UPDATE SET
      snapshot_id = EXCLUDED.snapshot_id,
      spx_price = EXCLUDED.spx_price,
      clusters = EXCLUDED.clusters
    RETURNING id
  `,
    2,
    10_000,
  );
  return rows.length > 0 ? (rows[0]!.id as number) : null;
}
