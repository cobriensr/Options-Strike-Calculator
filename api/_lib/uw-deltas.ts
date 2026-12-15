/**
 * UW Deltas — compute-on-demand rate-of-change signals derived from
 * Unusual Whales data already ingested into Neon by existing crons and
 * the uw-stream daemon.
 *
 * Phase 5b (2026-04-19) turns four raw UW data streams into delta /
 * velocity / cumulative-net summaries for Claude's analyze context.
 * Pure compute layer — no cron, no external API call, no snapshot
 * table.
 *
 * ── Source tables (verified against migrations + cron handlers) ──
 *
 *   1. `dark_pool_prints` (migration id 116, uw-stream `off_lit_trades`
 *      handler), read through `getDarkPoolStrikeCountBuckets` in
 *      `dark-pool-query.ts`.
 *      Columns include: symbol, executed_at, price, size, premium
 *      Shape: one row per SPY/QQQ print. SPX levels are synthesized at
 *      read time from SPY prices × (SPX_close / SPY_close) per minute.
 *
 *      Ingest-time filtering already strips extended-hours and
 *      contingent-trade prints and anything outside 08:30–15:00 CT.
 *      Query-time we do NOT re-apply those filters.
 *
 *      "Velocity" is measured as "distinct SPX-equivalent levels that
 *      received prints in each 5-minute bucket" rather than a raw
 *      per-print count. The z-score compares the latest 5-min window
 *      to a rolling baseline of the same metric, so the proxy is
 *      internally consistent.
 *
 *   2. `spot_exposures` (migration id 7, `fetch-spot-gex.ts`)
 *      Columns: date, timestamp, ticker, price,
 *               gamma_oi, gamma_vol, gamma_dir,
 *               charm_oi, charm_vol, charm_dir,
 *               vanna_oi, vanna_vol, vanna_dir
 *      Shape: intraday time-series per (date, timestamp, ticker).
 *      `gamma_oi` is the OI-based aggregate gamma — the Rule-16
 *      regime variable — written every 5 minutes by the cron.
 *      UNIQUE(date, timestamp, ticker) so each snapshot persists.
 *
 *      This is the right source for GEX intraday delta (the
 *      `greek_exposure` table UPSERTs a single daily row and is
 *      therefore unsuitable).
 *
 *   3. `ws_flow_alerts` (migration id 108, uw-stream `flow-alerts` handler)
 *      Columns include: created_at, option_type ('C'|'P'),
 *                       total_premium, ticker, expiry, strike
 *      Shape: one row per UW flow alert, for every ticker and every
 *      expiry the websocket carries. The query does the filtering the
 *      retired REST `fetch-flow-alerts` cron's request used to do at
 *      ingest: the SPXW ticker label and expiry from the ET date through
 *      the ET date + 1 calendar day (see `computeWhaleFlowPositioning`).
 *      The earlier `flow_alerts` table (migration id 59) holds that cron's
 *      history and is no longer read.
 *
 *   4. `flow_data` (migration id 4, `fetch-etf-tide.ts`)
 *      Columns: date, timestamp, source, ncp, npp, net_volume
 *      Sources include: 'spy_etf_tide', 'qqq_etf_tide'
 *      Shape: 5-minute candles. Each row is cumulative NCP/NPP for
 *      the ticker's underlying holdings. NCP and NPP are both ask-side
 *      minus bid-side premium, so put buying (NPP rising) is bearish.
 *      Use `ncp - npp` as the "net premium flow" proxy for tide
 *      divergence; `ncp + npp` would read put buying as bullish.
 *
 * ── Signal definitions ──
 *
 *   1. Dark pool velocity
 *      - count_5m = distinct levels with prints in the last 5 min
 *      - baseline = 12 non-overlapping 5-min buckets over last 60 min
 *      - z = (count_5m - mean(baseline)) / stddev(baseline)
 *      - SURGE z > 2, DROUGHT z < -2, NORMAL otherwise.
 *      - null when baseline has fewer than MIN_BAR_COUNT_FOR_ZSCORE
 *        non-zero windows or stddev is zero.
 *
 *   2. GEX intraday delta
 *      - gex_open  = earliest gamma_oi with timestamp >= today's cash open
 *                    (09:30 ET = 08:30 CT; see `rthOpenIsoFor`)
 *      - gex_now   = latest gamma_oi for today
 *      - delta_pct = (now - open) / |open|
 *      - STRENGTHENING abs(pct) > 20% AND same sign as open
 *      - WEAKENING    abs(pct) > 20% AND opposite sign or halved
 *      - STABLE otherwise
 *      - null when either bound missing or |open| == 0.
 *
 *   3. Whale flow net positioning
 *      - sum premium since today's cash open where option_type='C' (calls)
 *      - sum premium since today's cash open where option_type='P' (puts)
 *      - net  = calls - puts
 *      - ratio = (calls - puts) / (calls + puts) ∈ [-1, +1]
 *      - AGGRESSIVE_CALL_BIAS ratio > 0.4 AND total > $5M
 *      - AGGRESSIVE_PUT_BIAS  ratio < -0.4 AND total > $5M
 *      - BALANCED otherwise
 *      - null when zero whale alerts since the 08:30 CT cash open.
 *
 *   4. ETF tide divergence (SPY + QQQ)
 *      - spy_delta = latest(ncp-npp) - earliest(ncp-npp) since the
 *                    08:30 CT cash open (a difference: puts bought are
 *                    bearish)
 *      - qqq_delta = same for QQQ
 *      - SPY_LEADING_BULL   spy > +$X AND qqq < -$X
 *      - QQQ_LEADING_BEAR   qqq < -$Y AND spy >= 0
 *      - ALIGNED_RISK_ON    both > +threshold
 *      - ALIGNED_RISK_OFF   both < -threshold
 *      - MIXED otherwise
 *      - null when either tide is missing or empty since the 08:30 CT
 *        cash open.
 *
 * All four compute helpers run in parallel via `Promise.allSettled` so
 * one stale source cannot suppress the others. Top-level null is
 * returned only when every individual signal is null — partial
 * coverage renders with "N/A" for the missing components.
 */

import { getDb } from './db.js';
import { getDarkPoolStrikeCountBuckets } from './dark-pool-query.js';
import { fmtPct, formatDollarAbbrev, formatSigned } from './format-helpers.js';
import {
  getETDateStr,
  getETMarketOpenUtcIso,
} from '../../src/utils/timezone.js';
import logger from './logger.js';
import { Sentry } from './sentry.js';

// ── Configuration ─────────────────────────────────────────────

/** Dark pool velocity window + baseline. */
const DP_VELOCITY_WINDOW_MS = 5 * 60 * 1000;
const DP_VELOCITY_LOOKBACK_BUCKETS = 12; // 12 × 5m = 60m
const DP_VELOCITY_SURGE_Z = 2.0;
const DP_VELOCITY_DROUGHT_Z = -2.0;

/**
 * Minimum absolute (count5m - baselineMean) magnitude before SURGE or
 * DROUGHT fires, in addition to the z-score threshold. Prevents
 * low-denominator false positives: a baseline of mean=2 std=0.5 yields
 * z=2.0 at count=3, but that's +1 cluster — noise, not a surge.
 *
 * It also gated an ingest-side bias in the retired `dark_pool_levels`
 * table, whose per-cluster `latest_time` upserts under-counted the
 * baseline. `dark_pool_prints` keeps one row per print, so that bias is
 * gone; the floor stays for the low-denominator case above.
 */
const DP_VELOCITY_SURGE_MIN_ABSOLUTE_DELTA = 3;

/**
 * Minimum non-zero baseline buckets before z-score is meaningful.
 * Below this, stddev is dominated by the single active bucket and the
 * z-score blows up or collapses to ±Infinity.
 */
const MIN_BAR_COUNT_FOR_ZSCORE = 10;

/** GEX intraday delta classification thresholds. */
const GEX_INTRADAY_STRENGTHEN_PCT = 0.2; // 20% move in same direction

/**
 * The `ticker` the uw-stream `flow-alerts` handler stores on a row of the
 * SPXW chain (`payload.ticker`, else the OCC root). The SPX-root monthly and
 * quarterly chains are stored as `SPX` and stay out of the whale signal, as
 * the retired REST cron's `ticker_symbol=SPXW` request left them out.
 * Measured in production on 2026-12-14: 16,454 SPXW-chain rows (2026-12-01
 * to 12-14) and 776 `SPX` rows. A wrong label sums to 0 and the signal goes
 * null with no error, so `uw-deltas-whale-flow-pglite.test.ts` pins it
 * against real SQL.
 */
export const SPXW_ALERT_TICKER = 'SPXW';

/** Whale flow classification thresholds. */
const WHALE_NET_RATIO_AGGRESSIVE = 0.4;
const WHALE_PREMIUM_MIN_FLOOR = 5_000_000; // $5M total floor

/**
 * ETF tide divergence threshold ($). Placeholder per spec — revisit
 * after a week of live observation to calibrate against the 80th
 * percentile of historical absolute deltas.
 */
const ETF_TIDE_DELTA_THRESHOLD = 50_000_000;

// ── Types ─────────────────────────────────────────────────────

export type DarkPoolVelocityClassification = 'SURGE' | 'DROUGHT' | 'NORMAL';
export type GexIntradayClassification =
  | 'STRENGTHENING'
  | 'WEAKENING'
  | 'STABLE';
export type WhaleFlowClassification =
  | 'AGGRESSIVE_CALL_BIAS'
  | 'AGGRESSIVE_PUT_BIAS'
  | 'BALANCED';
export type EtfTideClassification =
  | 'SPY_LEADING_BULL'
  | 'QQQ_LEADING_BEAR'
  | 'ALIGNED_RISK_ON'
  | 'ALIGNED_RISK_OFF'
  | 'MIXED';

export interface DarkPoolVelocity {
  count5m: number;
  baselineMean: number;
  baselineStd: number;
  zscore: number;
  classification: DarkPoolVelocityClassification;
}

export interface GexIntradayDelta {
  gexOpen: number;
  gexNow: number;
  deltaPct: number;
  classification: GexIntradayClassification;
}

export interface WhaleFlowPositioning {
  callPremium: number;
  putPremium: number;
  netPremium: number;
  netRatio: number;
  classification: WhaleFlowClassification;
}

export interface EtfTideDivergence {
  spyDelta: number;
  qqqDelta: number;
  classification: EtfTideClassification;
}

export interface UwDeltas {
  darkPool: DarkPoolVelocity | null;
  gex: GexIntradayDelta | null;
  whaleFlow: WhaleFlowPositioning | null;
  etfTide: EtfTideDivergence | null;
  computedAt: string;
}

// ── Internal helpers ──────────────────────────────────────────

type Numeric = string | number | null;

/**
 * The cash open (09:30 ET = 08:30 CT) of the ET date containing `now`, as
 * an ISO-UTC string: 13:30 UTC in daylight time and 14:30 UTC in standard
 * time. The GEX, whale flow and ETF tide windows start here. The tables
 * they read hold rows from before the open (the first `spot_exposures` SPX
 * row of a day is about 05:37 CT), so a fixed 13:30 UTC started them an hour
 * early in standard time.
 */
function rthOpenIsoFor(now: Date): string {
  const etDateStr = getETDateStr(now);
  const openIso = getETMarketOpenUtcIso(etDateStr);
  // Null only for a malformed date, which getETDateStr does not return; the
  // guard states what a null would mean instead of binding a bad anchor.
  if (openIso === null) {
    throw new Error(`rthOpenIsoFor: malformed ET date "${etDateStr}"`);
  }
  return openIso;
}

/**
 * Population stddev — each per-bucket observation is treated as
 * a population sample of "bucket count at time K", not a sample from
 * a meta-distribution.
 *
 * Exported for its own table test only (coverage-gaps spec, 2026-12-06, "Fallbacks
 * stay": a pure private helper may be exported for one). The `n === 0` guard
 * is held up by the caller's non-zero-bucket gate, an invariant in another
 * function, so it stays and the test pins it.
 */
export function populationStd(values: number[], mean: number): number {
  const n = values.length;
  if (n === 0) return 0;
  let sumSq = 0;
  for (const v of values) {
    const d = v - mean;
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / n);
}

// ── 1. Dark pool velocity ─────────────────────────────────────

/**
 * Compute dark pool velocity via the shared dark-pool-query helper
 * which buckets dark-pool activity into 5-minute windows over the
 * last 60 minutes and counts distinct strike levels per bucket.
 * Bucket 0 is the current 5-min window; buckets 1..12 are the
 * baseline. The helper reads the uw-stream daemon's dark_pool_prints.
 */
export async function computeDarkPoolVelocity(
  now: Date,
): Promise<DarkPoolVelocity | null> {
  const lookbackMs = DP_VELOCITY_WINDOW_MS * (DP_VELOCITY_LOOKBACK_BUCKETS + 1);
  const earliestIso = new Date(now.getTime() - lookbackMs).toISOString();
  const nowIso = now.toISOString();

  // Read via the shared dark-pool-query helper: dark_pool_prints
  // aggregated to a per-bucket distinct level count.
  const rows = await getDarkPoolStrikeCountBuckets({
    symbol: 'SPX',
    fromIso: earliestIso,
    nowIso,
    bucketMs: DP_VELOCITY_WINDOW_MS,
  });

  if (rows.length === 0) return null;

  // Initialize all buckets to 0 so empty buckets count as real zeros
  // in the baseline. Bucket 0 = current 5m; 1..DP_VELOCITY_LOOKBACK_BUCKETS
  // = baseline.
  const bucketCounts = new Array<number>(DP_VELOCITY_LOOKBACK_BUCKETS + 1).fill(
    0,
  );
  for (const r of rows) {
    // Helper already returns numeric bucketIndex / strikeCount; defensive
    // bounds check still required because the bucket index can exceed
    // DP_VELOCITY_LOOKBACK_BUCKETS at the far edge of the time window.
    if (
      Number.isFinite(r.bucketIndex) &&
      r.bucketIndex >= 0 &&
      r.bucketIndex <= DP_VELOCITY_LOOKBACK_BUCKETS &&
      Number.isFinite(r.strikeCount)
    ) {
      bucketCounts[r.bucketIndex] = r.strikeCount;
    }
  }

  const count5m = bucketCounts[0]!;
  const baseline = bucketCounts.slice(1); // buckets 1..N

  // Signal strength gate: need enough baseline coverage. "Non-zero"
  // is the interesting metric — a long run of dead buckets gives
  // stddev=0 and the z-score collapses regardless.
  const nonZeroBaselineCount = baseline.filter((c) => c > 0).length;
  if (nonZeroBaselineCount < MIN_BAR_COUNT_FOR_ZSCORE) return null;

  const baselineMean =
    baseline.reduce((acc, c) => acc + c, 0) / baseline.length;
  const baselineStd = populationStd(baseline, baselineMean);
  if (!Number.isFinite(baselineStd) || baselineStd === 0) return null;

  const zscore = (count5m - baselineMean) / baselineStd;
  if (!Number.isFinite(zscore)) return null;

  const classification = classifyDarkPoolVelocity({
    count5m,
    baselineMean,
    zscore,
  });

  return {
    count5m,
    baselineMean,
    baselineStd,
    zscore,
    classification,
  };
}

/**
 * Classify dark pool velocity. Requires BOTH the z-score threshold
 * AND an absolute-count-delta floor — a z=2.0 spike at +1 cluster
 * above a mean of 2 is noise, not institutional activity. The
 * absolute-delta floor also compensates for the known ingest-side
 * baseline under-count (see `DP_VELOCITY_SURGE_MIN_ABSOLUTE_DELTA`).
 *
 * Exported for direct unit-test coverage.
 */
export function classifyDarkPoolVelocity(input: {
  count5m: number;
  baselineMean: number;
  zscore: number;
}): DarkPoolVelocityClassification {
  const { count5m, baselineMean, zscore } = input;
  const absDelta = count5m - baselineMean;
  const floor = DP_VELOCITY_SURGE_MIN_ABSOLUTE_DELTA;

  if (zscore > DP_VELOCITY_SURGE_Z && absDelta >= floor) return 'SURGE';
  if (zscore < DP_VELOCITY_DROUGHT_Z && -absDelta >= floor) return 'DROUGHT';
  return 'NORMAL';
}

// ── 2. GEX intraday delta ─────────────────────────────────────

interface GexOpenNowRow {
  gex_open: Numeric;
  gex_now: Numeric;
}

/**
 * Compute GEX intraday delta from `spot_exposures.gamma_oi` — the
 * OI-based aggregate gamma used for Rule 16 regime classification.
 *
 * Single aggregate query using FILTER clauses: first in-session
 * value (earliest timestamp ≥ RTH open) and last in-session value
 * (latest timestamp today). Both read in one round trip.
 */
export async function computeGexIntradayDelta(
  now: Date,
): Promise<GexIntradayDelta | null> {
  const sql = getDb();
  const etDate = getETDateStr(now);
  const rthOpenIso = rthOpenIsoFor(now);

  // Use a CTE that orders rows by timestamp and picks first/last.
  // Postgres does not expose FIRST_VALUE/LAST_VALUE directly as
  // aggregates, so a min/max CTE is cleaner than two window calls.
  const rows = (await sql`
    WITH today_rows AS (
      SELECT timestamp, gamma_oi
      FROM spot_exposures
      WHERE date = ${etDate}
        AND ticker = 'SPX'
        AND timestamp >= ${rthOpenIso}
    )
    SELECT
      (SELECT gamma_oi FROM today_rows
         ORDER BY timestamp ASC LIMIT 1) AS gex_open,
      (SELECT gamma_oi FROM today_rows
         ORDER BY timestamp DESC LIMIT 1) AS gex_now
  `) as GexOpenNowRow[];

  if (rows.length === 0) return null;
  const row = rows[0]!;
  const gexOpenRaw = row.gex_open;
  const gexNowRaw = row.gex_now;
  if (gexOpenRaw == null || gexNowRaw == null) return null;

  const gexOpen = Number.parseFloat(String(gexOpenRaw));
  const gexNow = Number.parseFloat(String(gexNowRaw));
  if (!Number.isFinite(gexOpen) || !Number.isFinite(gexNow)) return null;
  const absOpen = Math.abs(gexOpen);
  if (absOpen === 0) return null;

  const deltaPct = (gexNow - gexOpen) / absOpen;
  if (!Number.isFinite(deltaPct)) return null;

  const classification = classifyGexIntradayDelta(gexOpen, gexNow, deltaPct);

  return { gexOpen, gexNow, deltaPct, classification };
}

/**
 * Classify the GEX intraday delta.
 *
 * The decision tree runs in this order so WEAKENING rules win over
 * STRENGTHENING on an ambiguous same-sign drift:
 *
 *   1. Sign flip → WEAKENING (regime crossed zero — biggest regime
 *      signal there is).
 *   2. Same-sign, magnitude halved or worse → WEAKENING (large
 *      magnitude loss in the existing regime is deterioration, not
 *      intensification — an open=+$1B / now=+$200M reads as gamma
 *      decay, not "the long-gamma regime is strengthening by 80%").
 *   3. Same-sign, |Δ%| > 20% AND magnitude grew → STRENGTHENING.
 *      The growth requirement prevents a 40% same-sign decay from
 *      fooling the |Δ%| gate.
 *   4. Everything else → STABLE.
 *
 * Exported for direct unit-test coverage of the classification
 * boundary logic.
 */
export function classifyGexIntradayDelta(
  gexOpen: number,
  gexNow: number,
  deltaPct: number,
): GexIntradayClassification {
  const sameSign = Math.sign(gexOpen) === Math.sign(gexNow);
  if (!sameSign) return 'WEAKENING';

  const absNow = Math.abs(gexNow);
  const absOpen = Math.abs(gexOpen);
  const halvedOrWorse = absNow <= absOpen * 0.5;
  if (halvedOrWorse) return 'WEAKENING';

  const absPct = Math.abs(deltaPct);
  const magnitudeGrew = absNow > absOpen;
  if (absPct > GEX_INTRADAY_STRENGTHEN_PCT && magnitudeGrew) {
    return 'STRENGTHENING';
  }
  return 'STABLE';
}

// ── 3. Whale flow net positioning ─────────────────────────────

interface WhaleAggRow {
  call_premium: Numeric;
  put_premium: Numeric;
}

/**
 * Sum call + put flow-alert premium since the 08:30 CT cash open, from the
 * websocket's `ws_flow_alerts`. That table holds every ticker and every
 * expiry, so the query scopes it to what the retired REST cron's request
 * asked UW for (SPXW, 0 to 1 DTE):
 *
 *   - `ticker = SPXW_ALERT_TICKER`;
 *   - `expiry` from the ET date through the ET date + 1 calendar day, plain
 *     calendar arithmetic with no market calendar. On a Friday the upper
 *     bound is Saturday, so only Friday expiries count and a Monday expiry
 *     does not.
 *
 * `ws_flow_alerts_ticker_created_idx (ticker, created_at DESC)` serves the
 * ticker and the window.
 *
 * The window runs from the cash open (`rthOpenIsoFor`) to `now`: the
 * `created_at` upper bound tied to `now` keeps a backfill or replay from
 * peeking into the future, and `expiry >= <ET date>` keeps out contracts
 * that have already expired.
 */
export async function computeWhaleFlowPositioning(
  now: Date,
): Promise<WhaleFlowPositioning | null> {
  const sql = getDb();
  const etDate = getETDateStr(now);
  const rthOpenIso = rthOpenIsoFor(now);
  const nowIso = now.toISOString();

  const rows = (await sql`
    SELECT
      COALESCE(SUM(total_premium) FILTER (WHERE option_type = 'C'), 0) AS call_premium,
      COALESCE(SUM(total_premium) FILTER (WHERE option_type = 'P'), 0) AS put_premium
    FROM ws_flow_alerts
    WHERE ticker = ${SPXW_ALERT_TICKER}
      AND created_at >= ${rthOpenIso}
      AND created_at <= ${nowIso}
      AND expiry >= ${etDate}
      AND expiry <= ${etDate}::date + 1
  `) as WhaleAggRow[];

  if (rows.length === 0) return null;
  const row = rows[0]!;
  const callPremium = Number.parseFloat(String(row.call_premium ?? 0));
  const putPremium = Number.parseFloat(String(row.put_premium ?? 0));
  if (!Number.isFinite(callPremium) || !Number.isFinite(putPremium)) {
    return null;
  }

  const total = callPremium + putPremium;
  if (total <= 0) return null;

  const netPremium = callPremium - putPremium;
  const netRatio = netPremium / total;
  const classification = classifyWhaleFlow(netRatio, total);

  return {
    callPremium,
    putPremium,
    netPremium,
    netRatio,
    classification,
  };
}

/**
 * Classify whale flow by ratio + total-premium floor. The floor guards
 * early-morning small samples where 3 whale prints at an extreme ratio
 * are not meaningfully directional.
 */
export function classifyWhaleFlow(
  netRatio: number,
  totalPremium: number,
): WhaleFlowClassification {
  if (totalPremium < WHALE_PREMIUM_MIN_FLOOR) return 'BALANCED';
  if (netRatio > WHALE_NET_RATIO_AGGRESSIVE) return 'AGGRESSIVE_CALL_BIAS';
  if (netRatio < -WHALE_NET_RATIO_AGGRESSIVE) return 'AGGRESSIVE_PUT_BIAS';
  return 'BALANCED';
}

// ── 4. ETF tide divergence ────────────────────────────────────

interface TideEndpointsRow {
  source: string;
  first_flow: Numeric;
  last_flow: Numeric;
}

/**
 * Compute SPY + QQQ ETF tide deltas in a single query. For each source,
 * "first_flow" is the earliest (ncp-npp) since the 08:30 CT cash open
 * and "last_flow" is the latest up to `now`. The delta measures how
 * institutional flow in the ETF's underlying holdings has shifted
 * across the session.
 *
 * The net flow is NCP minus NPP, not their sum. Both are ask-side minus
 * bid-side premium, so put buying raises NPP and is bearish: under the
 * sum, heavy put buying pushed the delta up and could classify as
 * ALIGNED_RISK_ON. The same reading is `compareNcpVsNpp` in
 * `tape-confirmation.ts` and the NCP-NPP gap in `db-flow.ts`.
 */
export async function computeEtfTideDivergence(
  now: Date,
): Promise<EtfTideDivergence | null> {
  const sql = getDb();
  const etDate = getETDateStr(now);
  const nowIso = now.toISOString();
  // The window starts at the cash open, so first_flow is the first reading
  // since 08:30 CT. Whatever the table holds from before the open stays out;
  // otherwise first_flow would drift earlier and poison every classification
  // for the day.
  const rthOpenIso = rthOpenIsoFor(now);

  const rows = (await sql`
    WITH ranked AS (
      SELECT
        source,
        (COALESCE(ncp, 0) - COALESCE(npp, 0))::float8 AS net_flow,
        timestamp,
        ROW_NUMBER() OVER (PARTITION BY source ORDER BY timestamp ASC)  AS rn_asc,
        ROW_NUMBER() OVER (PARTITION BY source ORDER BY timestamp DESC) AS rn_desc
      FROM flow_data
      WHERE date = ${etDate}
        AND timestamp >= ${rthOpenIso}
        AND timestamp <= ${nowIso}
        AND source IN ('spy_etf_tide', 'qqq_etf_tide')
    )
    SELECT
      source,
      MAX(CASE WHEN rn_asc  = 1 THEN net_flow END) AS first_flow,
      MAX(CASE WHEN rn_desc = 1 THEN net_flow END) AS last_flow
    FROM ranked
    GROUP BY source
  `) as TideEndpointsRow[];

  if (rows.length === 0) return null;

  let spyDelta: number | null = null;
  let qqqDelta: number | null = null;
  for (const r of rows) {
    if (r.first_flow == null || r.last_flow == null) continue;
    const first = Number.parseFloat(String(r.first_flow));
    const last = Number.parseFloat(String(r.last_flow));
    if (!Number.isFinite(first) || !Number.isFinite(last)) continue;
    const delta = last - first;
    if (r.source === 'spy_etf_tide') spyDelta = delta;
    else if (r.source === 'qqq_etf_tide') qqqDelta = delta;
  }

  if (spyDelta == null || qqqDelta == null) return null;

  const classification = classifyEtfTide(spyDelta, qqqDelta);
  return { spyDelta, qqqDelta, classification };
}

/**
 * Classify SPY + QQQ tide deltas by divergence pattern. Leading-bull /
 * leading-bear rules require one side to clear the threshold on the
 * same sign AND the other side to sit on the opposite side (or flat in
 * the QQQ_LEADING_BEAR case — tech selling off while SPY holds is a
 * cleaner signal than requiring SPY to rip).
 *
 * Exported so tests can exercise the boundary logic without a DB mock.
 */
export function classifyEtfTide(
  spyDelta: number,
  qqqDelta: number,
): EtfTideClassification {
  const threshold = ETF_TIDE_DELTA_THRESHOLD;

  if (spyDelta > threshold && qqqDelta < -threshold) return 'SPY_LEADING_BULL';
  if (qqqDelta < -threshold && spyDelta >= 0) return 'QQQ_LEADING_BEAR';
  if (spyDelta > threshold && qqqDelta > threshold) return 'ALIGNED_RISK_ON';
  if (spyDelta < -threshold && qqqDelta < -threshold) return 'ALIGNED_RISK_OFF';
  return 'MIXED';
}

// ── Orchestrator ──────────────────────────────────────────────

/**
 * Compute all four UW deltas in parallel. Each helper is wrapped in
 * `Promise.allSettled` so one source being stale / empty / erroring
 * cannot suppress the others. Top-level null only when every signal
 * is null — partial coverage renders with "N/A" placeholders.
 */
export async function computeUwDeltas(now: Date): Promise<UwDeltas | null> {
  const [darkPoolRes, gexRes, whaleRes, etfRes] = await Promise.allSettled([
    computeDarkPoolVelocity(now),
    computeGexIntradayDelta(now),
    computeWhaleFlowPositioning(now),
    computeEtfTideDivergence(now),
  ]);

  if (darkPoolRes.status === 'rejected') {
    logger.warn(
      { err: darkPoolRes.reason },
      'UW dark-pool velocity compute failed',
    );
    Sentry.captureException(darkPoolRes.reason, {
      tags: { module: 'uw-deltas', signal: 'dark_pool' },
    });
  }
  if (gexRes.status === 'rejected') {
    logger.warn({ err: gexRes.reason }, 'UW GEX intraday delta compute failed');
    Sentry.captureException(gexRes.reason, {
      tags: { module: 'uw-deltas', signal: 'gex' },
    });
  }
  if (whaleRes.status === 'rejected') {
    logger.warn(
      { err: whaleRes.reason },
      'UW whale-flow positioning compute failed',
    );
    Sentry.captureException(whaleRes.reason, {
      tags: { module: 'uw-deltas', signal: 'whale_flow' },
    });
  }
  if (etfRes.status === 'rejected') {
    logger.warn(
      { err: etfRes.reason },
      'UW ETF tide divergence compute failed',
    );
    Sentry.captureException(etfRes.reason, {
      tags: { module: 'uw-deltas', signal: 'etf_tide' },
    });
  }

  const darkPool =
    darkPoolRes.status === 'fulfilled' ? darkPoolRes.value : null;
  const gex = gexRes.status === 'fulfilled' ? gexRes.value : null;
  const whaleFlow = whaleRes.status === 'fulfilled' ? whaleRes.value : null;
  const etfTide = etfRes.status === 'fulfilled' ? etfRes.value : null;

  if (darkPool == null && gex == null && whaleFlow == null && etfTide == null) {
    return null;
  }

  return {
    darkPool,
    gex,
    whaleFlow,
    etfTide,
    computedAt: now.toISOString(),
  };
}

// ── Formatter ─────────────────────────────────────────────────

function renderDarkPoolBlock(d: DarkPoolVelocity | null): string {
  if (d == null) {
    return [
      '  Dark pool velocity:',
      '    Strikes active (last 5m): N/A',
      '    Baseline mean: N/A',
      '    Z-score: N/A',
      '    Classification: N/A',
    ].join('\n');
  }
  return [
    '  Dark pool velocity:',
    `    Strikes active (last 5m): ${d.count5m}`,
    `    Baseline mean (12 × 5m): ${d.baselineMean.toFixed(2)}`,
    `    Z-score: ${formatSigned(d.zscore, { digits: 2 })}`,
    `    Classification: ${d.classification}`,
  ].join('\n');
}

function renderGexBlock(g: GexIntradayDelta | null): string {
  if (g == null) {
    return [
      '  GEX intraday delta:',
      '    GEX at open: N/A',
      '    GEX now: N/A',
      '    Delta %: N/A',
      '    Classification: N/A',
    ].join('\n');
  }
  return [
    '  GEX intraday delta:',
    `    GEX at open: ${formatSigned(g.gexOpen, { digits: 0 })}`,
    `    GEX now: ${formatSigned(g.gexNow, { digits: 0 })}`,
    `    Delta %: ${fmtPct(g.deltaPct, { fromDecimal: true, digits: 1 })}`,
    `    Classification: ${g.classification}`,
  ].join('\n');
}

function renderWhaleBlock(w: WhaleFlowPositioning | null): string {
  if (w == null) {
    return [
      '  Whale flow positioning:',
      '    Call premium: N/A',
      '    Put premium: N/A',
      '    Net premium: N/A',
      '    Net ratio: N/A',
      '    Classification: N/A',
    ].join('\n');
  }
  return [
    '  Whale flow positioning:',
    `    Call premium (cumulative): ${formatDollarAbbrev(w.callPremium)}`,
    `    Put premium (cumulative): ${formatDollarAbbrev(w.putPremium)}`,
    `    Net premium: ${formatDollarAbbrev(w.netPremium)}`,
    `    Net ratio: ${formatSigned(w.netRatio, { digits: 2 })}`,
    `    Classification: ${w.classification}`,
  ].join('\n');
}

function renderEtfBlock(e: EtfTideDivergence | null): string {
  if (e == null) {
    return [
      '  ETF tide divergence:',
      '    SPY ETF tide delta: N/A',
      '    QQQ ETF tide delta: N/A',
      '    Classification: N/A',
    ].join('\n');
  }
  return [
    '  ETF tide divergence:',
    `    SPY ETF tide delta: ${formatDollarAbbrev(e.spyDelta)}`,
    `    QQQ ETF tide delta: ${formatDollarAbbrev(e.qqqDelta)}`,
    `    Classification: ${e.classification}`,
  ].join('\n');
}

/**
 * Render the UW deltas block for injection into the analyze prompt.
 * Returns null when every signal is null so the orchestrator can drop
 * the section cleanly. Partial coverage always renders — missing
 * components show "N/A".
 *
 * Output is wrapped in a `<uw_deltas>` tag so the cached
 * `<uw_deltas_rules>` block in the system prompt can reference this
 * section by name.
 */
export function formatUwDeltasForClaude(d: UwDeltas | null): string | null {
  if (!d) return null;
  if (
    d.darkPool == null &&
    d.gex == null &&
    d.whaleFlow == null &&
    d.etfTide == null
  ) {
    return null;
  }
  return [
    '<uw_deltas>',
    renderDarkPoolBlock(d.darkPool),
    '',
    renderGexBlock(d.gex),
    '',
    renderWhaleBlock(d.whaleFlow),
    '',
    renderEtfBlock(d.etfTide),
    '</uw_deltas>',
  ].join('\n');
}
