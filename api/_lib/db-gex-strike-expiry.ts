/**
 * Read helpers for the `ws_gex_strike_expiry` table populated by the
 * uw-stream daemon's `gex_strike_expiry:<TICKER>` WS handler.
 *
 * The panel use case is "give me the latest GEX per strike for this
 * ticker + expiry, optionally as of a specific minute for the
 * historical scrubber, with per-strike Δ% over the 1/5/10/15/30m
 * windows pre-computed." A 35-minute lookback CTE feeds `LAG()` window
 * functions, so a response carries Δ% with no client-side ring-buffer
 * warmup. No panel reads those fields today: `useGexStrikeExpiry` types
 * them, and neither the Strike Battle Map nor GEX Landscape renders them.
 * Then `DISTINCT ON (strike)` collapses to the latest row per strike. That
 * latest row comes from the whole ET session, not the 35 minutes, so a
 * quiet strike stays on the ladder with null Δ% (see
 * `getLatestGexPerStrikeWithDeltas`).
 *
 * Ingestion is daemon-owned (uw-stream UPSERTs every WS push); this
 * module is read-only.
 *
 * Both readers bind the requested ticker and expiry as is, with no remap.
 * - Ticker: UW stores the 0DTE SPX chain here as 'SPX', since the
 *   `gex_strike_expiry:SPX` and `:SPXW` channels both carry payload ticker
 *   'SPX' and uw-stream keeps it (the spec's production count for
 *   2026-12-11: 99,987 SPX rows, no SPXW). An SPXW relabel would find no
 *   rows, and SPX would fall through to the legacy `gex_strike_0dte` table
 *   at 10-minute cadence.
 * - Expiry: uw-stream admits only the same-day expiry, so NDX is read on the
 *   requested date, not its front monthly. The spec's 2026-12-11
 *   measurement found 466 NDX strikes that day, a Friday but not a third
 *   one. The spec's two follow-up checks have both passed. Phase 0c compared
 *   websocket rows with REST over three sessions, and the owner accepted the
 *   result on 2026-12-16. Phase 0f confirmed the stored labels on
 *   2026-12-14: NDX, SPX, SPY and QQQ, with NDXP read as NDX.
 * Spec: docs/superpowers/specs/2026-12-13-retire-ws-duplicated-crons-design.md
 */

import { getDb, withDbRetry } from './db.js';
import { parsedOrFallback } from './numeric-coercion.js';

/**
 * 30-second in-memory cache for `getTimestampsForDay`.
 *
 * The hook polls every 30 s and the timestamp list grows by ~1 entry
 * per minute, so re-running the SQL on every poll is wasted work —
 * worst-case staleness for a single 30-s window is invisible to the
 * scrubber UI. Fluid Compute reuses function instances across
 * concurrent requests, so a per-instance Map gets ~80–95% hit rate
 * during market hours. Per-process is fine: cross-instance drift
 * stays bounded to the TTL.
 *
 * The key holds `expiry` and `at` from the query string, so the key
 * space is unbounded and the instance outlives any one request (R1).
 * Each write sweeps expired entries, as the sibling response caches
 * do, and a hard cap evicts the oldest entries beyond
 * TIMESTAMPS_CACHE_MAX. Map iterates in insertion order, so the first
 * key is the oldest. The normal working set is ~4 live keys plus the
 * scrubber's `at` keys from the last 30 s; an entry is ~390 ISO
 * strings (~20 KB), so 256 entries caps the worst case near 5 MB
 * (cap agreed in docs/superpowers/specs/review-remediation-2026-10-26.md).
 */
const TIMESTAMPS_TTL_MS = 30_000;
const TIMESTAMPS_CACHE_MAX = 256;
interface TimestampsCacheEntry {
  data: string[];
  expiresAt: number;
}
const timestampsCache = new Map<string, TimestampsCacheEntry>();

function cacheTimestamps(key: string, entry: TimestampsCacheEntry): void {
  const now = Date.now();
  for (const [k, v] of timestampsCache) {
    if (v.expiresAt <= now) timestampsCache.delete(k);
  }
  timestampsCache.set(key, entry);
  for (const oldest of timestampsCache.keys()) {
    if (timestampsCache.size <= TIMESTAMPS_CACHE_MAX) break;
    timestampsCache.delete(oldest);
  }
}

/** Exported for tests so cache state doesn't leak across cases. */
export function _resetTimestampsCache(): void {
  timestampsCache.clear();
}

export const GEX_STRIKE_EXPIRY_TICKERS = ['SPY', 'QQQ', 'SPX', 'NDX'] as const;
export type GexStrikeExpiryTicker = (typeof GEX_STRIKE_EXPIRY_TICKERS)[number];

type RawNumeric = string | number | null;

interface RawRow {
  ticker: string;
  expiry: string | Date;
  strike: string | number;
  ts_minute: string | Date;
  price: RawNumeric;
  call_gamma_oi: RawNumeric;
  put_gamma_oi: RawNumeric;
  call_charm_oi: RawNumeric;
  put_charm_oi: RawNumeric;
  call_vanna_oi: RawNumeric;
  put_vanna_oi: RawNumeric;
  call_gamma_vol: RawNumeric;
  put_gamma_vol: RawNumeric;
  call_charm_vol: RawNumeric;
  put_charm_vol: RawNumeric;
  call_vanna_vol: RawNumeric;
  put_vanna_vol: RawNumeric;
  call_gamma_ask_vol: RawNumeric;
  call_gamma_bid_vol: RawNumeric;
  put_gamma_ask_vol: RawNumeric;
  put_gamma_bid_vol: RawNumeric;
  call_charm_ask_vol: RawNumeric;
  call_charm_bid_vol: RawNumeric;
  put_charm_ask_vol: RawNumeric;
  put_charm_bid_vol: RawNumeric;
  call_vanna_ask_vol: RawNumeric;
  call_vanna_bid_vol: RawNumeric;
  put_vanna_ask_vol: RawNumeric;
  put_vanna_bid_vol: RawNumeric;
}

export interface GexStrikeExpiryRow {
  ticker: GexStrikeExpiryTicker;
  expiry: string;
  strike: number;
  ts_minute: string;
  price: number | null;
  call_gamma_oi: number | null;
  put_gamma_oi: number | null;
  call_charm_oi: number | null;
  put_charm_oi: number | null;
  call_vanna_oi: number | null;
  put_vanna_oi: number | null;
  call_gamma_vol: number | null;
  put_gamma_vol: number | null;
  call_charm_vol: number | null;
  put_charm_vol: number | null;
  call_vanna_vol: number | null;
  put_vanna_vol: number | null;
  call_gamma_ask_vol: number | null;
  call_gamma_bid_vol: number | null;
  put_gamma_ask_vol: number | null;
  put_gamma_bid_vol: number | null;
  call_charm_ask_vol: number | null;
  call_charm_bid_vol: number | null;
  put_charm_ask_vol: number | null;
  put_charm_bid_vol: number | null;
  call_vanna_ask_vol: number | null;
  call_vanna_bid_vol: number | null;
  put_vanna_ask_vol: number | null;
  put_vanna_bid_vol: number | null;
}

/**
 * Same row shape as `GexStrikeExpiryRow` plus per-strike Δ% (percent,
 * not ratio — e.g. `5` means +5%) over the 1m / 5m / 10m / 15m / 30m
 * lookback windows. Computed server-side via SQL `LAG()` windows, so a
 * consumer needs no client-side ring-buffer warmup. No panel reads these
 * fields today: `useGexStrikeExpiry` carries them, and neither the Strike
 * Battle Map nor GEX Landscape renders them.
 *
 * Each delta is `null` when there is no comparable prior row inside the
 * lookback window (e.g. early in the session, or after a producer gap).
 */
export interface GexStrikeExpiryRowWithDeltas extends GexStrikeExpiryRow {
  gamma_delta_1m: number | null;
  gamma_delta_5m: number | null;
  gamma_delta_10m: number | null;
  gamma_delta_15m: number | null;
  gamma_delta_30m: number | null;
}

function toIso(value: string | Date): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function toExpiry(value: string | Date): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function toNullableNumber(value: RawNumeric): number | null {
  if (value == null) return null;
  const parsed = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function mapRow(r: RawRow): GexStrikeExpiryRow {
  return {
    ticker: r.ticker as GexStrikeExpiryTicker,
    expiry: toExpiry(r.expiry),
    strike: parsedOrFallback(r.strike, 0),
    ts_minute: toIso(r.ts_minute),
    price: toNullableNumber(r.price),
    call_gamma_oi: toNullableNumber(r.call_gamma_oi),
    put_gamma_oi: toNullableNumber(r.put_gamma_oi),
    call_charm_oi: toNullableNumber(r.call_charm_oi),
    put_charm_oi: toNullableNumber(r.put_charm_oi),
    call_vanna_oi: toNullableNumber(r.call_vanna_oi),
    put_vanna_oi: toNullableNumber(r.put_vanna_oi),
    call_gamma_vol: toNullableNumber(r.call_gamma_vol),
    put_gamma_vol: toNullableNumber(r.put_gamma_vol),
    call_charm_vol: toNullableNumber(r.call_charm_vol),
    put_charm_vol: toNullableNumber(r.put_charm_vol),
    call_vanna_vol: toNullableNumber(r.call_vanna_vol),
    put_vanna_vol: toNullableNumber(r.put_vanna_vol),
    call_gamma_ask_vol: toNullableNumber(r.call_gamma_ask_vol),
    call_gamma_bid_vol: toNullableNumber(r.call_gamma_bid_vol),
    put_gamma_ask_vol: toNullableNumber(r.put_gamma_ask_vol),
    put_gamma_bid_vol: toNullableNumber(r.put_gamma_bid_vol),
    call_charm_ask_vol: toNullableNumber(r.call_charm_ask_vol),
    call_charm_bid_vol: toNullableNumber(r.call_charm_bid_vol),
    put_charm_ask_vol: toNullableNumber(r.put_charm_ask_vol),
    put_charm_bid_vol: toNullableNumber(r.put_charm_bid_vol),
    call_vanna_ask_vol: toNullableNumber(r.call_vanna_ask_vol),
    call_vanna_bid_vol: toNullableNumber(r.call_vanna_bid_vol),
    put_vanna_ask_vol: toNullableNumber(r.put_vanna_ask_vol),
    put_vanna_bid_vol: toNullableNumber(r.put_vanna_bid_vol),
  };
}

interface FetchOpts {
  ticker: GexStrikeExpiryTicker;
  expiry: string;
  /** Optional ISO timestamp; if provided, returns latest row per
   *  strike where ts_minute ≤ at, within the ET session of `at`. If
   *  omitted, anchors at the newest minute stored for the expiry and
   *  returns latest per strike across that ET session. */
  at?: string | null;
}

interface RawRowWithDeltas extends RawRow {
  gamma_delta_1m: RawNumeric;
  gamma_delta_5m: RawNumeric;
  gamma_delta_10m: RawNumeric;
  gamma_delta_15m: RawNumeric;
  gamma_delta_30m: RawNumeric;
}

function mapRowWithDeltas(r: RawRowWithDeltas): GexStrikeExpiryRowWithDeltas {
  return {
    ...mapRow(r),
    // SQL returns Δ as a ratio (e.g. 0.05 for +5%). Multiply by 100 so
    // the wire format matches `computeDeltaMap` from
    // `src/components/GexLandscape/deltas.ts`, which has always returned
    // percent. Downstream consumers (BiasPanel trends, StrikeTable Δ%
    // column, the maxChanged*Strike confluence markers) all assume
    // percent.
    gamma_delta_1m: scalePercent(r.gamma_delta_1m),
    gamma_delta_5m: scalePercent(r.gamma_delta_5m),
    gamma_delta_10m: scalePercent(r.gamma_delta_10m),
    gamma_delta_15m: scalePercent(r.gamma_delta_15m),
    gamma_delta_30m: scalePercent(r.gamma_delta_30m),
  };
}

function scalePercent(value: RawNumeric): number | null {
  const ratio = toNullableNumber(value);
  return ratio == null ? null : ratio * 100;
}

/**
 * Latest GEX row per strike for a (ticker, expiry), augmented with
 * per-strike Δ% over the 1m / 5m / 10m / 15m / 30m windows. Computed
 * via SQL `LAG()`, so a consumer needs no client-side buffer warmup. No
 * panel reads the Δ% fields today (see `GexStrikeExpiryRowWithDeltas`).
 *
 * Two windows, both ending at the anchor `at_ts`: `at` when given, else the
 * newest minute stored (NOW() when nothing is stored).
 *   - Latest row: the session, ET midnight of `at_ts` through `at_ts`. A
 *     strike UW has not resent for hours keeps its last row, so a quiet
 *     strike stays on the ladder. Rows before ET midnight are another
 *     session and never count.
 *   - Δ%: only the 35 minutes before `at_ts`, and never before ET midnight.
 *     `LAG()` runs over the rows in that window, so no delta reaches back
 *     past it. A strike whose latest row is older than the window is
 *     returned with its values and all five deltas null: it has no row in
 *     the window, so its LAG partition holds that one row. For an anchor in
 *     the first 35 minutes after ET midnight the window starts at midnight,
 *     so the previous evening is neither a latest row nor a lag partner.
 * A dense strike (a row every minute) gets the same deltas as when the
 * latest row also came from the 35-minute window, except for an anchor in
 * those first 35 minutes, where the earlier form read back into the
 * previous evening.
 *
 * `at` (used by the historical scrubber) bounds both windows from above, so
 * scrubbing back returns rows and deltas as they were at that minute.
 *
 * Strict-LAG assumption: `LAG(_, N)` is positional, not range-based.
 * With per-minute density (the expected case once the WS daemon has
 * been running through a session), `LAG(_, 5)` returns the row that is
 * exactly 5 minutes prior. If the producer drops minutes, `LAG(_, N)`
 * returns the Nth-prior ROW, which may be slightly older than N
 * minutes — an acceptable approximation for now. Density gaps will be
 * measured by `docs/tmp/gex-ticker-probe/density_probe.mjs`; if they
 * are material, swap to a tolerant range form
 * (`RANGE BETWEEN INTERVAL 'N min 30s' PRECEDING ...`).
 *
 * SQL shape. This table has caused an incident (2026-05-13, see
 * `getTimestampsForDay`), and migration #148 exists for a slow plan on this
 * endpoint. A full session holds about 150K rows per (ticker, expiry), each
 * 30 numeric columns wide plus a JSONB `raw_payload` (NDX had 137,152 rows
 * over 419 strikes on 2026-12-14), so only about 3.6 rows fit a heap block,
 * and the panel polls every 30 s per ticker. So nothing session-wide scans
 * rows: each strike's latest row is one index probe.
 *   1. `strikes` is a recursive skip-scan: the smallest strike of
 *      (ticker, expiry), then repeatedly the smallest strike above the last
 *      one. Each step is one probe of the UNIQUE (ticker, expiry, strike,
 *      ts_minute) index of migration #111, about one per strike (412 to 419
 *      for NDX). Postgres 17 has no native btree skip scan, so
 *      `SELECT strike ... GROUP BY strike` cannot do this.
 *   2. `ws_latest` joins each strike to a `LATERAL (... ORDER BY ts_minute
 *      DESC LIMIT 1)` probe of the same index, bounded to the session, and
 *      returns that full-width row. It is a backward index probe, one per
 *      strike. A strike with no row in the session returns nothing and
 *      drops out here: `strikes` ignores time.
 *   3. Full-width rows are read for the 35-minute window (about 35 rows per
 *      strike, as before). The quiet strikes (latest minute before the
 *      window) reuse their `ws_latest` row: no second probe.
 *   4. `LAG()` and `DISTINCT ON (strike)` run over those window rows and
 *      quiet-strike rows, never over session rows.
 * The first form tried here was `ws_latest` as `SELECT strike,
 * MAX(ts_minute) ... GROUP BY strike` over the session, joined back to the
 * rows. Prod `EXPLAIN ANALYZE` (the full 2026-12-16 session) showed the
 * planner took a Bitmap Heap Scan on ws_gex_strike_expiry_ticker_expiry_ts_idx
 * for it, which reads every session row's heap page because of the
 * `raw_payload` width: NDX 127,328 rows over 35,084 heap blocks, 2.06 s cold;
 * SPY 43,816 rows over 19,310 blocks, 0.91 s cold and 26 ms warm; the
 * 35-minute query it replaced took 146 ms cold on SPY (about 1.3K buffers).
 * The skip-scan form, on NDX with the same 412 strikes (150 of them quiet),
 * took 3,599 buffer hits: 9.8 ms warm, 0.5 s cold.
 *
 * The SPX fallback to `gex_strike_0dte` widens the same way (`rest_latest`
 * over UNIQUE (date, timestamp, strike) from migration #47). It keeps the
 * narrow `GROUP BY` form: that key does not lead with strike, and the path
 * serves only SPX days before the websocket and websocket outages.
 *
 * `ws_count` counts the strikes whose latest websocket row is inside the
 * 35-minute window. While it is zero, SPX reads `gex_strike_0dte` only: an
 * outage of more than 35 minutes flips the ladder to the fresh legacy rows,
 * and the stale websocket strikes (the quiet ones too) stay off it. Once any
 * strike has a websocket row in the window, the websocket serves alone, with
 * its quiet strikes. The other tickers have no fallback, so their quiet
 * strikes always stay.
 */
export async function getLatestGexPerStrikeWithDeltas(
  opts: FetchOpts,
): Promise<GexStrikeExpiryRowWithDeltas[]> {
  const sql = getDb();
  const { ticker, expiry, at } = opts;
  // Legacy `gex_strike_0dte` (rest_series CTE below) keys by an 'SPX'
  // literal because it's an SPX-only table.
  const atParam = at ?? null;

  // Two windows end at `at_ts`. The session (`session_from` = ET midnight
  // of `at_ts`, through `at_ts`) picks each strike's latest row: in
  // `ws_latest`, a skip-scan over the strikes plus one index probe each (see
  // the docstring), and in `rest_latest`, which reads only
  // (strike, timestamp). The window (`window_from` through `at_ts`) is the
  // only place `LAG()` looks: the 35 minutes before `at_ts` cover the largest
  // delta (30m) plus a small buffer absorbed by minor producer jitter, and
  // `window_from` never reaches back past `session_from`, so an anchor just
  // after ET midnight does not pull in the previous evening.
  // `ws_series` / `rest_series` hold the full-width rows of that window,
  // plus the latest row of each strike whose latest minute is before
  // `window_from` (the quiet strikes).
  // A quiet strike has no row in the window, so it is alone in its LAG
  // partition and its deltas come out NULL. `LAG()` then operates over
  // per-strike partitions sorted ascending, and `DISTINCT ON (strike)`
  // collapses to the latest row per strike (with deltas attached).
  //
  // ET midnight goes through `AT TIME ZONE 'America/New_York'` twice (to
  // ET wall-clock, truncate to the day, back to an instant), so it does not
  // depend on the session time zone (UTC on Neon).
  //
  // `net_gamma::numeric` cast on the LAG ratio keeps division in the
  // numeric domain (Postgres integer division otherwise truncates).
  //
  // Legacy fallback: SPX/NDX subscriptions only landed on the WS
  // daemon recently, so for any pre-cutover trading day the WS table
  // is empty, and a websocket outage empties its 35-minute window the same
  // way. The legacy `gex_strike_0dte` table has been populated all along (the
  // `fetch-gex-0dte` cron still writes it), so we UNION ALL it under a gate:
  //   - `ws_count.n = 0`  → only fall through when no strike has a WS row in
  //     the 35-minute window. A websocket quiet for 35 minutes hands SPX to
  //     the fresher legacy rows, and its quiet strikes stay off the ladder
  //     while they do. Prevents double-counting once the WS daemon is live
  //     again.
  //   - `ticker = 'SPX'`  → the legacy table is SPX-only (no ticker
  //     column). Forcing this in the WHERE keeps SPY/QQQ/NDX queries
  //     from accidentally pulling SPX rows.
  // Column rename: legacy `call_gamma_ask` ↔ WS `call_gamma_ask_vol`
  // (same semantic — directional volume gamma — different column
  // name across schemas). Charm/vanna bid-ask vol fields don't exist
  // in the legacy table; we project them as `NULL::numeric` so the
  // UNION shape matches.
  //
  // Anchor for both windows: `effective_at`.
  //   - When `at` is provided (snapshot mode), use it directly.
  //   - When `at` is null (live mode), resolve to the latest
  //     `ts_minute` available across BOTH tables for this
  //     (ticker, expiry). Using NOW() breaks historical-date scrubbing
  //     because the requested expiry's data sits days behind NOW(), so
  //     a window ending at NOW() filters it all out.
  //   - Fall back to NOW() if both tables are empty (defensive — the
  //     downstream filters will return zero rows anyway).
  // Postgres `GREATEST` returns NULL only when ALL inputs are NULL;
  // it ignores NULLs alongside non-NULL values (verified on Neon
  // PG 17.8). The `CASE WHEN ${ticker}='SPX'` projects NULL for
  // non-SPX tickers, which `GREATEST` then ignores.
  const rows = (await withDbRetry(
    () => sql`
    WITH RECURSIVE effective_at AS (
      SELECT
        COALESCE(
          ${atParam}::timestamptz,
          GREATEST(
            (SELECT MAX(ts_minute) FROM ws_gex_strike_expiry
             WHERE ticker = ${ticker} AND expiry = ${expiry}::date),
            CASE WHEN ${ticker} = 'SPX' THEN
              (SELECT MAX(timestamp) FROM gex_strike_0dte
               WHERE date = ${expiry}::date)
            END
          ),
          NOW()
        ) AS at_ts
    ),
    bounds AS (
      SELECT
        at_ts,
        session_from,
        GREATEST(at_ts - INTERVAL '35 minutes', session_from) AS window_from
      FROM (
        SELECT
          at_ts,
          date_trunc('day', at_ts AT TIME ZONE 'America/New_York')
            AT TIME ZONE 'America/New_York' AS session_from
        FROM effective_at
      ) e
    ),
    -- Skip-scan over the strikes of (ticker, expiry): the smallest strike,
    -- then each next strike above the last, one unique-index probe a step.
    -- It ignores time, so a strike with no row in the session is dropped
    -- by the probe below, not here.
    strikes AS (
      SELECT (SELECT MIN(strike) FROM ws_gex_strike_expiry
              WHERE ticker = ${ticker}
                AND expiry = ${expiry}::date) AS strike
      UNION ALL
      SELECT (SELECT MIN(w.strike) FROM ws_gex_strike_expiry w
              WHERE w.ticker = ${ticker}
                AND w.expiry = ${expiry}::date
                AND w.strike > s.strike)
      FROM strikes s
      WHERE s.strike IS NOT NULL
    ),
    -- Each strike's latest session row, full width, one backward probe of
    -- the unique index per strike.
    ws_latest AS (
      SELECT r.*
      FROM strikes s
      CROSS JOIN LATERAL (
        SELECT *
        FROM ws_gex_strike_expiry w
        WHERE w.ticker = ${ticker}
          AND w.expiry = ${expiry}::date
          AND w.strike = s.strike
          AND w.ts_minute >= (SELECT session_from FROM bounds)
          AND w.ts_minute <= (SELECT at_ts FROM bounds)
        ORDER BY w.ts_minute DESC
        LIMIT 1
      ) r
      WHERE s.strike IS NOT NULL
    ),
    -- Strikes with a websocket row inside the 35-minute window. Zero means
    -- the websocket is quiet, which for SPX hands the ladder to the legacy
    -- table.
    ws_count AS (
      SELECT COUNT(*) AS n
      FROM ws_latest
      WHERE ts_minute >= (SELECT window_from FROM bounds)
    ),
    ws_series AS (
      -- The 35-minute window, full width: the rows LAG() looks at.
      SELECT
        -- The requested ticker, typed text so this column lines up with
        -- rest_series' 'SPX'::text in the UNION.
        ${ticker}::text AS ticker,
        expiry, strike, ts_minute, price,
        call_gamma_oi, put_gamma_oi,
        call_charm_oi, put_charm_oi,
        call_vanna_oi, put_vanna_oi,
        call_gamma_vol, put_gamma_vol,
        call_charm_vol, put_charm_vol,
        call_vanna_vol, put_vanna_vol,
        call_gamma_ask_vol, call_gamma_bid_vol,
        put_gamma_ask_vol, put_gamma_bid_vol,
        call_charm_ask_vol, call_charm_bid_vol,
        put_charm_ask_vol, put_charm_bid_vol,
        call_vanna_ask_vol, call_vanna_bid_vol,
        put_vanna_ask_vol, put_vanna_bid_vol,
        (COALESCE(call_gamma_oi, 0) + COALESCE(put_gamma_oi, 0)) AS net_gamma
      FROM ws_gex_strike_expiry
      WHERE ticker = ${ticker}
        AND expiry = ${expiry}::date
        AND ts_minute >= (SELECT window_from FROM bounds)
        AND ts_minute <= (SELECT at_ts FROM bounds)
      UNION ALL
      -- Quiet strikes: the latest row of each strike whose latest minute is
      -- before the window, already fetched in ws_latest. For SPX they are
      -- left out while the websocket is quiet (ws_count = 0): the legacy
      -- rows serve then, and a stale websocket strike must not sit next to
      -- them.
      SELECT
        ${ticker}::text AS ticker,
        l.expiry, l.strike, l.ts_minute, l.price,
        l.call_gamma_oi, l.put_gamma_oi,
        l.call_charm_oi, l.put_charm_oi,
        l.call_vanna_oi, l.put_vanna_oi,
        l.call_gamma_vol, l.put_gamma_vol,
        l.call_charm_vol, l.put_charm_vol,
        l.call_vanna_vol, l.put_vanna_vol,
        l.call_gamma_ask_vol, l.call_gamma_bid_vol,
        l.put_gamma_ask_vol, l.put_gamma_bid_vol,
        l.call_charm_ask_vol, l.call_charm_bid_vol,
        l.put_charm_ask_vol, l.put_charm_bid_vol,
        l.call_vanna_ask_vol, l.call_vanna_bid_vol,
        l.put_vanna_ask_vol, l.put_vanna_bid_vol,
        (COALESCE(l.call_gamma_oi, 0) + COALESCE(l.put_gamma_oi, 0)) AS net_gamma
      FROM ws_latest l
      WHERE l.ts_minute < (SELECT window_from FROM bounds)
        AND (${ticker} <> 'SPX' OR (SELECT n FROM ws_count) > 0)
    ),
    rest_latest AS (
      SELECT strike, MAX(timestamp) AS ts_minute
      FROM gex_strike_0dte
      WHERE ${ticker} = 'SPX'
        AND (SELECT n FROM ws_count) = 0
        AND date = ${expiry}::date
        AND timestamp >= (SELECT session_from FROM bounds)
        AND timestamp <= (SELECT at_ts FROM bounds)
      GROUP BY strike
    ),
    rest_series AS (
      SELECT
        'SPX'::text AS ticker,
        date AS expiry,
        strike, timestamp AS ts_minute, price,
        call_gamma_oi, put_gamma_oi,
        call_charm_oi, put_charm_oi,
        call_vanna_oi, put_vanna_oi,
        call_gamma_vol, put_gamma_vol,
        call_charm_vol, put_charm_vol,
        call_vanna_vol, put_vanna_vol,
        call_gamma_ask AS call_gamma_ask_vol,
        call_gamma_bid AS call_gamma_bid_vol,
        put_gamma_ask  AS put_gamma_ask_vol,
        put_gamma_bid  AS put_gamma_bid_vol,
        NULL::numeric AS call_charm_ask_vol,
        NULL::numeric AS call_charm_bid_vol,
        NULL::numeric AS put_charm_ask_vol,
        NULL::numeric AS put_charm_bid_vol,
        NULL::numeric AS call_vanna_ask_vol,
        NULL::numeric AS call_vanna_bid_vol,
        NULL::numeric AS put_vanna_ask_vol,
        NULL::numeric AS put_vanna_bid_vol,
        (COALESCE(call_gamma_oi, 0) + COALESCE(put_gamma_oi, 0)) AS net_gamma
      FROM gex_strike_0dte
      WHERE ${ticker} = 'SPX'
        AND (SELECT n FROM ws_count) = 0
        AND date = ${expiry}::date
        AND timestamp >= (SELECT window_from FROM bounds)
        AND timestamp <= (SELECT at_ts FROM bounds)
      UNION ALL
      SELECT
        'SPX'::text AS ticker,
        g.date AS expiry,
        g.strike, g.timestamp AS ts_minute, g.price,
        g.call_gamma_oi, g.put_gamma_oi,
        g.call_charm_oi, g.put_charm_oi,
        g.call_vanna_oi, g.put_vanna_oi,
        g.call_gamma_vol, g.put_gamma_vol,
        g.call_charm_vol, g.put_charm_vol,
        g.call_vanna_vol, g.put_vanna_vol,
        g.call_gamma_ask AS call_gamma_ask_vol,
        g.call_gamma_bid AS call_gamma_bid_vol,
        g.put_gamma_ask  AS put_gamma_ask_vol,
        g.put_gamma_bid  AS put_gamma_bid_vol,
        NULL::numeric AS call_charm_ask_vol,
        NULL::numeric AS call_charm_bid_vol,
        NULL::numeric AS put_charm_ask_vol,
        NULL::numeric AS put_charm_bid_vol,
        NULL::numeric AS call_vanna_ask_vol,
        NULL::numeric AS call_vanna_bid_vol,
        NULL::numeric AS put_vanna_ask_vol,
        NULL::numeric AS put_vanna_bid_vol,
        (COALESCE(g.call_gamma_oi, 0) + COALESCE(g.put_gamma_oi, 0)) AS net_gamma
      FROM rest_latest l
      CROSS JOIN LATERAL (
        SELECT *
        FROM gex_strike_0dte
        WHERE date = ${expiry}::date
          AND strike = l.strike
          AND timestamp = l.ts_minute
        LIMIT 1
      ) g
      WHERE l.ts_minute < (SELECT window_from FROM bounds)
    ),
    combined AS (
      SELECT * FROM ws_series
      UNION ALL
      SELECT * FROM rest_series
    ),
    deltas AS (
      SELECT
        ticker, expiry, strike, ts_minute, price,
        call_gamma_oi, put_gamma_oi,
        call_charm_oi, put_charm_oi,
        call_vanna_oi, put_vanna_oi,
        call_gamma_vol, put_gamma_vol,
        call_charm_vol, put_charm_vol,
        call_vanna_vol, put_vanna_vol,
        call_gamma_ask_vol, call_gamma_bid_vol,
        put_gamma_ask_vol, put_gamma_bid_vol,
        call_charm_ask_vol, call_charm_bid_vol,
        put_charm_ask_vol, put_charm_bid_vol,
        call_vanna_ask_vol, call_vanna_bid_vol,
        put_vanna_ask_vol, put_vanna_bid_vol,
        net_gamma,
        (net_gamma::numeric / NULLIF(ABS(LAG(net_gamma, 1)  OVER w), 0) - 1) AS gamma_delta_1m,
        (net_gamma::numeric / NULLIF(ABS(LAG(net_gamma, 5)  OVER w), 0) - 1) AS gamma_delta_5m,
        (net_gamma::numeric / NULLIF(ABS(LAG(net_gamma, 10) OVER w), 0) - 1) AS gamma_delta_10m,
        (net_gamma::numeric / NULLIF(ABS(LAG(net_gamma, 15) OVER w), 0) - 1) AS gamma_delta_15m,
        (net_gamma::numeric / NULLIF(ABS(LAG(net_gamma, 30) OVER w), 0) - 1) AS gamma_delta_30m
      FROM combined
      WINDOW w AS (PARTITION BY ticker, expiry, strike ORDER BY ts_minute)
    )
    SELECT DISTINCT ON (strike)
      ticker, expiry, strike, ts_minute, price,
      call_gamma_oi, put_gamma_oi,
      call_charm_oi, put_charm_oi,
      call_vanna_oi, put_vanna_oi,
      call_gamma_vol, put_gamma_vol,
      call_charm_vol, put_charm_vol,
      call_vanna_vol, put_vanna_vol,
      call_gamma_ask_vol, call_gamma_bid_vol,
      put_gamma_ask_vol, put_gamma_bid_vol,
      call_charm_ask_vol, call_charm_bid_vol,
      put_charm_ask_vol, put_charm_bid_vol,
      call_vanna_ask_vol, call_vanna_bid_vol,
      put_vanna_ask_vol, put_vanna_bid_vol,
      gamma_delta_1m, gamma_delta_5m, gamma_delta_10m,
      gamma_delta_15m, gamma_delta_30m
    FROM deltas
    ORDER BY strike, ts_minute DESC
  `,
  )) as RawRowWithDeltas[];
  return rows.map(mapRowWithDeltas);
}

/**
 * Distinct ts_minute values for (ticker, expiry), ascending. Used by the
 * /api/gex-strike-expiry endpoint to power the scrub control's prev/next
 * navigation — same role timestamps[] plays for /api/gex-per-strike.
 *
 * Mirrors the historical fallback in `getLatestGexPerStrikeWithDeltas`:
 * when WS has no rows for SPX on the requested expiry, fall through to
 * `gex_strike_0dte` (legacy SPX-only 0DTE table) so the scrubber works
 * on pre-cutover dates. The ws_count gate prevents double-listing once
 * the WS daemon has caught up.
 *
 * 24-hour anchor window: `ts_minute` for a given (ticker, expiry) row
 * is when UW emitted the data, not when the option expires. A multi-DTE
 * expiry like 2026-05-13 accumulates rows across every session leading
 * up to it — 9 days × 390 minutes = 3.5K distinct ts_minute values, all
 * of which the old query scanned (the 2026-05-13 incident: 561K-row
 * index-only scan, 131s wall-clock, 188 concurrent waiters jamming
 * Neon's file cache). The panel's scrubber only navigates within one
 * trading session at a time, so clamping ts_minute to ±24 hours around
 * the user's frame of reference (live: NOW(); snapshot: `at`) drops the
 * scan to ~390 rows without changing the consumer's UX.
 */
export async function getTimestampsForDay(
  ticker: GexStrikeExpiryTicker,
  expiry: string,
  at: string | null = null,
): Promise<string[]> {
  // Cache key includes `at` so live polling (anchor = NOW()) doesn't
  // serve a stale snapshot-window list, and vice versa.
  const cacheKey = `${ticker}:${expiry}:${at ?? 'live'}`;
  const now = Date.now();
  const cached = timestampsCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.data;

  const sql = getDb();
  const atParam = at ?? null;
  const rows = (await withDbRetry(
    () => sql`
    WITH anchor AS (
      SELECT COALESCE(${atParam}::timestamptz, NOW()) AS ts
    ),
    ws_ts AS (
      SELECT DISTINCT ts_minute
      FROM ws_gex_strike_expiry
      WHERE ticker = ${ticker}
        AND expiry = ${expiry}::date
        AND ts_minute > (SELECT ts FROM anchor) - INTERVAL '24 hours'
        AND ts_minute <= (SELECT ts FROM anchor)
    ),
    ws_count AS (
      SELECT COUNT(*) AS n FROM ws_ts
    ),
    rest_ts AS (
      SELECT DISTINCT timestamp AS ts_minute
      FROM gex_strike_0dte
      WHERE ${ticker} = 'SPX'
        AND (SELECT n FROM ws_count) = 0
        AND date = ${expiry}::date
        AND timestamp > (SELECT ts FROM anchor) - INTERVAL '24 hours'
        AND timestamp <= (SELECT ts FROM anchor)
    )
    SELECT ts_minute FROM ws_ts
    UNION
    SELECT ts_minute FROM rest_ts
    ORDER BY ts_minute ASC
  `,
  )) as Array<{ ts_minute: string | Date }>;
  const data = rows.map((r) => toIso(r.ts_minute));
  cacheTimestamps(cacheKey, { data, expiresAt: now + TIMESTAMPS_TTL_MS });
  return data;
}
