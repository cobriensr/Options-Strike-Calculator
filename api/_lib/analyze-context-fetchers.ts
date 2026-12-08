/**
 * Fetchers for analyze-context — each function performs one data-source
 * fetch (DB or external API) and returns the formatted Claude block
 * (or a structured result when it has multiple outputs to thread back).
 *
 * Splitting the 1,500-line buildAnalysisContext into these focused
 * fetchers does three things:
 *   - Makes each data source independently replaceable (swap Schwab
 *     for IBKR, add a new calendar provider, etc.) without touching
 *     the orchestrator.
 *   - Keeps the orchestrator at ~400 LOC of wiring + template-literal
 *     assembly instead of a 1,500-line megafunction.
 *   - Isolates error-handling per source; one fetcher failing can't
 *     cascade into the others because the orchestrator wraps each call
 *     site separately.
 *
 * Every fetcher here catches its own errors and logs via `logger` +
 * Sentry `metrics.increment`, returning null on failure so the caller
 * can drop the section from the final prompt and record it in the
 * "unavailable" manifest.
 */

import type { DarkPoolCluster } from './darkpool.js';
import {
  clusterDarkPoolTrades,
  fetchDarkPoolBlocks,
  formatDarkPoolForClaude,
} from './darkpool.js';
import {
  formatAllExpiryStrikesForClaude,
  formatGreekFlowForClaude,
  formatNetGexHeatmapForClaude,
  formatStrikeExposuresForClaude,
  formatZeroGammaForClaude,
  getAllExpiryStrikeExposures,
  getNetGexHeatmap,
  getStrikeExposures,
} from './db-strike-helpers.js';
import { getMarketInternalsToday } from './db-flow.js';
import { getRecentNope, formatNopeForClaude } from './db-nope.js';
import { getOiChangeData, formatOiChangeForClaude } from './db-oi-change.js';
import {
  formatFlowDataForClaude,
  formatGreekExposureForClaude,
  formatSpotExposuresForClaude,
  getDb,
  getFlowData,
  getGreekExposure,
  getSpotExposures,
  withDbRetry,
} from './db.js';
import { fetchMaxPain, formatMaxPainForClaude } from './max-pain.js';
import { readFirstMinute, type FirstMinute } from './es-spx-basis.js';
import { fetchSPXCandles, formatSPXCandlesForClaude } from './spx-candles.js';
import { Sentry, metrics } from './sentry.js';
import { schwabFetch, uwFetch } from './api-helpers.js';
import {
  computeCrossAssetRegime,
  formatCrossAssetRegimeForClaude,
} from './cross-asset-regime.js';
import {
  computeVolumeProfile,
  formatVolumeProfileForClaude,
  priorTradeDate,
} from './volume-profile.js';
import {
  computeVixSpxDivergence,
  formatVixDivergenceForClaude,
} from './vix-divergence.js';
import { computeUwDeltas, formatUwDeltasForClaude } from './uw-deltas.js';
import { formatFuturesForClaude } from './futures-context.js';
import { formatIvTermStructureForClaude } from '../iv-term-structure.js';
import type { IvTermRow } from '../iv-term-structure.js';
import type { PreMarketData } from '../pre-market.js';
import { priorTradingDay } from '../../src/data/marketHours.js';
import { getETDateStr, getETTime } from '../../src/utils/timezone.js';
import { analyzeZeroGamma } from '../../src/utils/zero-gamma.js';
import logger from './logger.js';
import {
  RECENT_ROWS,
  formatEconomicCalendarForClaude,
  formatMarketInternalsForClaude,
  formatPrevSessionForClaude,
  formatPriorDayFlowForClaude,
  type EconomicEventRow,
  type OutcomesDay,
  type VolRealizedRow,
} from './analyze-context-formatters.js';
import { fetchConeLevels, type ConeLevels } from './cone-levels.js';
import { neonDateStr } from './db-date.js';
import { numOrNull } from './numeric-coercion.js';
import {
  ECON_CALENDAR_FETCH_DONE_ET_MINUTES,
  MAX_PLAUSIBLE_EVENT_GAP_DAYS,
} from './economic-event-features.js';

// ── Schwab chain types (for 14 DTE directional fetch) ─────────────────

interface SchwabContract {
  strikePrice: number;
  bid: number;
  ask: number;
  delta: number;
  volatility: number;
  totalVolume: number;
  openInterest: number;
  daysToExpiration: number;
  symbol: string;
}

interface SchwabChainData {
  underlying: { last: number };
  putExpDateMap: Record<string, Record<string, SchwabContract[]>>;
  callExpDateMap: Record<string, Record<string, SchwabContract[]>>;
}

// ── The stored straddle cone ──────────────────────────────────────────

/**
 * The cone stored for `analysisDate`, read as of `asOf`: null when there is no
 * row, or when the cone was computed after `asOf` (see cone-levels.ts). It
 * never rejects. A cone that cannot be read costs the cone, and not the
 * flow blocks or the pre-market context that are fetched beside it.
 */
async function readStoredCone(
  analysisDate: string,
  asOf: string | undefined,
): Promise<ConeLevels | null> {
  try {
    return await withDbRetry(
      () => fetchConeLevels(analysisDate, asOf),
      2,
      10_000,
    );
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch cone_levels');
    Sentry.captureException(error_);
    return null;
  }
}

/**
 * The cone's two bounds: one the caller was given wins, and the stored one
 * fills a bound it was not given. Each bound is judged alone, and a stored
 * value that is not finite is no value.
 */
function coneBounds(
  upper: number | undefined,
  lower: number | undefined,
  stored: ConeLevels | null,
): { upper: number | undefined; lower: number | undefined } {
  const finite = (n: number | undefined): number | undefined =>
    n != null && Number.isFinite(n) ? n : undefined;
  return {
    upper: upper ?? finite(stored?.coneUpper),
    lower: lower ?? finite(stored?.coneLower),
  };
}

// ── Main flow + greeks fetch (the Promise.all block) ──────────────────

export interface MainDataResult {
  marketTideContext: string | null;
  marketTideOtmContext: string | null;
  spxFlowContext: string | null;
  spyFlowContext: string | null;
  qqqFlowContext: string | null;
  spyEtfTideContext: string | null;
  qqqEtfTideContext: string | null;
  zeroDteIndexContext: string | null;
  greekExposureContext: string | null;
  spotGexContext: string | null;
  strikeExposureContext: string | null;
  allExpiryStrikeContext: string | null;
  greekFlowContext: string | null;
  netGexHeatmapContext: string | null;
  zeroGammaContext: string | null;
  nopeContext: string | null;
  marketInternalsContext: string | null;
  latestTideNcp: number | null;
  latestTideNpp: number | null;
}

/**
 * Runs the 16-way Promise.all to fetch all DB-backed flow/greek/internal
 * data in parallel and formats each block. The straddle-cone half-width
 * (when known) is fed through to zero-gamma formatting so the distance
 * is normalized into cone fractions.
 *
 * The cone is only one the caller passed, and src/ never passes one, so the
 * fraction is null in production. The stored cone is deliberately not read
 * here: owner decision (2026-12-02), the fraction stays off until a study tests
 * the 0.5 and 1.0 cut-offs in analyze-prompts.ts, which have never fired and
 * would change sizing and stop advice. To turn it on, read the cone as
 * `fetchPreMarketContext` does (`readStoredCone`, as of `asOf`) and merge it
 * with `coneBounds`.
 */
export async function fetchMainData(
  analysisDate: string,
  asOf: string | undefined,
  straddleConeUpper: number | undefined,
  straddleConeLower: number | undefined,
): Promise<MainDataResult> {
  const empty: MainDataResult = {
    marketTideContext: null,
    marketTideOtmContext: null,
    spxFlowContext: null,
    spyFlowContext: null,
    qqqFlowContext: null,
    spyEtfTideContext: null,
    qqqEtfTideContext: null,
    zeroDteIndexContext: null,
    greekExposureContext: null,
    spotGexContext: null,
    strikeExposureContext: null,
    allExpiryStrikeContext: null,
    greekFlowContext: null,
    netGexHeatmapContext: null,
    zeroGammaContext: null,
    nopeContext: null,
    marketInternalsContext: null,
    latestTideNcp: null,
    latestTideNpp: null,
  };

  try {
    const [
      tideRows,
      tideOtmRows,
      spxRows,
      spyRows,
      qqqRows,
      spyEtfRows,
      qqqEtfRows,
      zeroDteIndexRows,
      greekFlowRows,
      greekRows,
      spotGexRows,
      strikeRows,
      allExpiryStrikeRows,
      netGexRows,
      nopeRows,
      marketInternalsRows,
    ] = await Promise.all([
      getFlowData(analysisDate, 'market_tide', asOf),
      getFlowData(analysisDate, 'market_tide_otm', asOf),
      getFlowData(analysisDate, 'spx_flow', asOf),
      getFlowData(analysisDate, 'spy_flow', asOf),
      getFlowData(analysisDate, 'qqq_flow', asOf),
      getFlowData(analysisDate, 'spy_etf_tide', asOf),
      getFlowData(analysisDate, 'qqq_etf_tide', asOf),
      getFlowData(analysisDate, 'zero_dte_index', asOf),
      getFlowData(analysisDate, 'zero_dte_greek_flow', asOf),
      getGreekExposure(analysisDate, 'SPX', asOf),
      getSpotExposures(analysisDate, 'SPX', asOf),
      getStrikeExposures(analysisDate, 'SPX', asOf),
      getAllExpiryStrikeExposures(analysisDate, 'SPX', asOf),
      getNetGexHeatmap(analysisDate, asOf),
      getRecentNope('SPY', 60, asOf),
      getMarketInternalsToday(analysisDate),
    ]);

    const result: MainDataResult = { ...empty };

    result.marketTideContext = formatFlowDataForClaude(
      tideRows,
      'Market Tide (All-In)',
    );
    if (tideRows.length > 0) {
      const latest = tideRows.at(-1)!;
      result.latestTideNcp = latest.ncp;
      result.latestTideNpp = latest.npp;
    }
    result.marketTideOtmContext = formatFlowDataForClaude(
      tideOtmRows,
      'Market Tide (OTM Only)',
    );
    result.spxFlowContext = formatFlowDataForClaude(spxRows, 'SPX Net Flow');
    result.spyFlowContext = formatFlowDataForClaude(spyRows, 'SPY Net Flow');
    result.qqqFlowContext = formatFlowDataForClaude(qqqRows, 'QQQ Net Flow');
    result.spyEtfTideContext = formatFlowDataForClaude(
      spyEtfRows,
      'SPY ETF Tide (Holdings Flow)',
    );
    result.qqqEtfTideContext = formatFlowDataForClaude(
      qqqEtfRows,
      'QQQ ETF Tide (Holdings Flow)',
    );
    result.zeroDteIndexContext = formatFlowDataForClaude(
      zeroDteIndexRows,
      '0DTE Index-Only Net Flow',
    );

    // Append 0DTE P/C premium ratio from latest NCP/NPP
    if (result.zeroDteIndexContext && zeroDteIndexRows.length > 0) {
      const latest = zeroDteIndexRows.at(-1)!;
      const absNcp = Math.abs(latest.ncp);
      const absNpp = Math.abs(latest.npp);
      if (absNcp > 0) {
        const pcRatio = Math.round((absNpp / absNcp) * 100) / 100;
        // One note on every ratio. The old text read a ratio above 1.5 as an
        // intraday bottom and one below 0.7 as an intraday top, and told the
        // model to raise PCS or CCS confidence; the 171-day re-check found no
        // reliable link to the rest of the day's direction
        // (docs/tmp/prompt-check-pcr-2026-11-27.md).
        const signal =
          "Tested on 171 days (2026-11-27), this ratio showed no reliable link to the rest of the day's direction; treat it as context, not a signal.";
        result.zeroDteIndexContext += `\n  0DTE Put/Call Premium Ratio: ${pcRatio.toFixed(2)} (|NPP|/|NCP|) — ${signal}`;
      }
    }

    result.greekExposureContext = formatGreekExposureForClaude(
      greekRows,
      analysisDate,
    );
    result.greekFlowContext = formatGreekFlowForClaude(greekFlowRows);
    result.spotGexContext = formatSpotExposuresForClaude(spotGexRows);
    result.strikeExposureContext = formatStrikeExposuresForClaude(strikeRows);
    result.netGexHeatmapContext = formatNetGexHeatmapForClaude(netGexRows);
    result.allExpiryStrikeContext = formatAllExpiryStrikesForClaude(
      allExpiryStrikeRows,
      strikeRows,
    );
    result.nopeContext = formatNopeForClaude(nopeRows);

    if (marketInternalsRows.length > 0) {
      result.marketInternalsContext =
        formatMarketInternalsForClaude(marketInternalsRows);
    }

    // Zero-gamma (GEX flip) analysis — ENH-SIGNAL-001. Uses the same
    // strikeRows already fetched; no extra DB round-trip.
    if (strikeRows.length > 0) {
      const spot = strikeRows[0]!.price;
      const coneHalfWidth =
        straddleConeUpper != null && straddleConeLower != null
          ? (straddleConeUpper - straddleConeLower) / 2
          : null;
      const zeroGamma = analyzeZeroGamma(
        strikeRows.map((r) => ({ strike: r.strike, netGamma: r.netGamma })),
        spot,
        coneHalfWidth,
      );
      result.zeroGammaContext = formatZeroGammaForClaude(zeroGamma, spot);
    }

    return result;
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch flow data for analysis');
    metrics.increment('analyze_context.parallel_fetch_error');
    Sentry.captureException(error_);
    return empty;
  }
}

// ── IV term structure ────────────────────────────────────────────────

export async function fetchIvTermContext(
  analysisDate: string,
  sigma: string | undefined,
): Promise<string | null> {
  const uwKey = process.env.UW_API_KEY;
  if (!uwKey) return null;

  try {
    const ivDate = analysisDate ?? getETDateStr(new Date());
    const rows = await uwFetch<IvTermRow>(
      uwKey,
      `/stock/SPX/interpolated-iv?date=${ivDate}`,
    );
    return formatIvTermStructureForClaude(rows, sigma);
  } catch (error_) {
    logger.warn({ err: error_ }, 'Failed to fetch IV term structure');
    metrics.increment('analyze_context.iv_term_fetch_error');
    Sentry.captureException(error_);
    return null;
  }
}

// ── Vol realized + IV rank ────────────────────────────────────────────

export async function fetchVolRealizedContext(
  analysisDate: string,
): Promise<VolRealizedRow | null> {
  try {
    const sql = getDb();
    const rvRows = await withDbRetry(
      () => sql`
        SELECT iv_30d, rv_30d, iv_rv_spread, iv_overpricing_pct, iv_rank
        FROM vol_realized
        WHERE date = ${analysisDate}
        LIMIT 1
      `,
      2,
      10_000,
    );
    if (rvRows.length === 0) return null;
    const rv = rvRows[0]! as Partial<VolRealizedRow>;
    return {
      iv_30d: rv.iv_30d ?? null,
      rv_30d: rv.rv_30d ?? null,
      iv_rv_spread: rv.iv_rv_spread ?? null,
      iv_overpricing_pct: rv.iv_overpricing_pct ?? null,
      iv_rank: rv.iv_rank ?? null,
    };
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch vol realized data');
    metrics.increment('analyze_context.vol_realized_db_error');
    Sentry.captureException(error_);
    return null;
  }
}

// ── Pre-market + overnight gap ────────────────────────────────────────

export interface PreMarketContext {
  preMarketRow: PreMarketData | null;
  /**
   * The 8:30 CT 1-min bar closes of SPX and ES, each null when its bar is
   * missing, not closed as of the entry time, or could not be read. Read only
   * when the day has a pre-market row: the overnight block they feed needs the
   * row, and a day without one prints no block.
   */
  firstMinute: FirstMinute;
  straddleConeUpper: number | undefined;
  straddleConeLower: number | undefined;
}

export async function fetchPreMarketContext(
  analysisDate: string,
  initialConeUpper: number | undefined,
  initialConeLower: number | undefined,
  asOf: string | undefined,
): Promise<PreMarketContext> {
  let preMarketRow: PreMarketData | null = null;
  let firstMinute: FirstMinute = { spx830: null, es830: null };

  const db = getDb();

  // The 0DTE ATM straddle cone is auto-computed by the `compute-cone` cron
  // at 9:32 ET and persisted to `cone_levels` (date PK). Read it here so
  // the analyze pipeline has cone bounds without any manual input. It is read
  // as of the entry time: at 08:15 CT the cone does not exist yet.
  const { upper: straddleConeUpper, lower: straddleConeLower } = coneBounds(
    initialConeUpper,
    initialConeLower,
    await readStoredCone(analysisDate, asOf),
  );

  try {
    const pmRows = await withDbRetry(
      () => db`
        SELECT pre_market_data FROM market_snapshots
        WHERE date = ${analysisDate} AND pre_market_data IS NOT NULL
        ORDER BY created_at DESC LIMIT 1
      `,
      2,
      10_000,
    );

    if (pmRows.length > 0 && pmRows[0]?.pre_market_data) {
      preMarketRow = pmRows[0].pre_market_data as PreMarketData;
    }
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch pre-market data');
    Sentry.captureException(error_);
  }

  // Its own try: a failed bar read costs the gap and position lines, and
  // leaves the pre-market row (the range lines) and the cone untouched. The
  // reader itself has no retry (es-spx-basis.ts); the call is wrapped here so a
  // hung request is cut off at 10 s per attempt, as the pre-market read above
  // is, since nothing else bounds it.
  if (preMarketRow != null) {
    try {
      firstMinute = await withDbRetry(
        () =>
          readFirstMinute(
            db,
            analysisDate,
            asOf == null ? undefined : new Date(asOf),
          ),
        2,
        10_000,
      );
    } catch (error_) {
      logger.error(
        { err: error_ },
        'Failed to read the 8:30 CT ES and SPX bars',
      );
      Sentry.captureException(error_);
    }
  }

  return {
    preMarketRow,
    firstMinute,
    straddleConeUpper,
    straddleConeLower,
  };
}

// ── SPX candles ───────────────────────────────────────────────────────

export interface SpxCandlesContext {
  spxCandlesContext: string | null;
}

export async function fetchSpxCandlesContext(
  context: Record<string, unknown>,
  analysisDate: string,
  straddleConeUpper: number | undefined,
  straddleConeLower: number | undefined,
): Promise<SpxCandlesContext> {
  if (context.isBacktest) {
    return { spxCandlesContext: null };
  }

  try {
    const uwKey = process.env.UW_API_KEY;
    const currentSpxC = context.spx as number | undefined;
    const currentSpyC = context.spy as number | undefined;
    const candleRatio =
      currentSpxC && currentSpyC && currentSpyC > 0
        ? currentSpxC / currentSpyC
        : 10;
    const candleResult = uwKey
      ? await fetchSPXCandles(uwKey, analysisDate, candleRatio)
      : { candles: [], previousClose: null };
    if (candleResult.candles.length > 0) {
      return {
        spxCandlesContext: formatSPXCandlesForClaude(
          candleResult.candles,
          candleResult.previousClose,
          straddleConeUpper,
          straddleConeLower,
        ),
      };
    }
    return { spxCandlesContext: null };
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch SPX candles');
    Sentry.captureException(error_);
    return { spxCandlesContext: null };
  }
}

// ── Dark pool ─────────────────────────────────────────────────────────

export interface DarkPoolContext {
  darkPoolContext: string | null;
  darkPoolClusters: DarkPoolCluster[] | null;
}

export async function fetchDarkPoolContext(
  context: Record<string, unknown>,
  analysisDate: string,
): Promise<DarkPoolContext> {
  try {
    const uwKey = process.env.UW_API_KEY;
    if (!uwKey) return { darkPoolContext: null, darkPoolClusters: null };

    const outcome = await fetchDarkPoolBlocks(uwKey, analysisDate);

    if (outcome.kind === 'error') {
      // Surface the API failure to Claude explicitly so the model can
      // distinguish "no institutional blocks today" from "the data
      // pipeline is broken."
      return {
        darkPoolContext: `Dark pool data unavailable: API error (${outcome.reason}). No institutional level context.`,
        darkPoolClusters: null,
      };
    }
    if (outcome.kind === 'empty') {
      return { darkPoolContext: null, darkPoolClusters: null };
    }

    const trades = outcome.data;
    const currentSpx = context.spx as number | undefined;
    const currentSpy = context.spy as number | undefined;
    const ratio =
      currentSpx && currentSpy && currentSpy > 0 ? currentSpx / currentSpy : 10;
    return {
      darkPoolClusters: clusterDarkPoolTrades(trades, ratio),
      darkPoolContext: formatDarkPoolForClaude(trades, currentSpx, ratio),
    };
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch dark pool data');
    Sentry.captureException(error_);
    return { darkPoolContext: null, darkPoolClusters: null };
  }
}

// ── Max pain ──────────────────────────────────────────────────────────

export async function fetchMaxPainContext(
  context: Record<string, unknown>,
  analysisDate: string,
): Promise<string | null> {
  try {
    const uwKey = process.env.UW_API_KEY;
    if (!uwKey) return null;

    const outcome = await fetchMaxPain(uwKey, analysisDate);

    if (outcome.kind === 'error') {
      return `Max pain data unavailable: API error (${outcome.reason}). No settlement attractor context.`;
    }
    if (outcome.kind === 'empty') return null;

    const currentSpx = context.spx as number | undefined;
    return formatMaxPainForClaude(outcome.data, analysisDate, currentSpx);
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch max pain data');
    Sentry.captureException(error_);
    return null;
  }
}

// ── OI change ─────────────────────────────────────────────────────────

export async function fetchOiChangeContext(
  context: Record<string, unknown>,
  analysisDate: string,
): Promise<string | null> {
  try {
    const oiChangeRows = await getOiChangeData(analysisDate);
    if (oiChangeRows.length === 0) return null;
    const currentSpx = context.spx as number | undefined;
    return formatOiChangeForClaude(oiChangeRows, currentSpx ?? undefined);
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch OI change data');
    Sentry.captureException(error_);
    return null;
  }
}

// ── Futures ───────────────────────────────────────────────────────────

export async function fetchFuturesContext(
  analysisDate: string,
  asOf?: string,
): Promise<string | null> {
  try {
    const sql = getDb();
    return await formatFuturesForClaude(sql, analysisDate, asOf);
  } catch (error_) {
    logger.debug({ err: error_ }, 'Futures context fetch failed — skipping');
    metrics.increment('analyze_context.futures_error');
    Sentry.captureException(error_);
    return null;
  }
}

// ── Prior-day flow ────────────────────────────────────────────────────

export async function fetchPriorDayFlowContext(
  analysisDate: string,
): Promise<string | null> {
  try {
    const sql = getDb();
    return await formatPriorDayFlowForClaude(sql, analysisDate);
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch prior-day flow data');
    metrics.increment('analyze_context.prior_flow_error');
    Sentry.captureException(error_);
    return null;
  }
}

// ── Previous session + VIX-implied move (outcomes) ────────────────────

/** An `outcomes` row as the Neon driver returns it: DATE a Date, NUMERIC a string. */
interface OutcomesDbRow {
  date: string | Date;
  settlement: unknown;
  day_high: unknown;
  day_low: unknown;
  day_range_pts: unknown;
  vix_close: unknown;
}

/**
 * The previous trading day's range and VIX change, today's VIX-implied move,
 * and how often recent sessions reached 1.0x, 1.25x and 1.5x their own implied
 * move, from the `outcomes` rows before `analysisDate`.
 *
 * One bounded as-of read: the newest `RECENT_ROWS` rows strictly before
 * `analysisDate` (the formatter's window of 20 sessions needs 21 consecutive
 * rows; the rest is slack for gaps and half days), so a back-dated analysis
 * can't see its own day. P1 and P2 are
 * exact-date lookups in those rows, with no fallback to an older row: a gap in
 * `outcomes` must not show an older day as "yesterday". With no P1 row nothing
 * about today is knowable, so it returns null and the section lands in the
 * "Data Sources Unavailable" list.
 */
export async function fetchPrevSessionContext(
  analysisDate: string,
): Promise<string | null> {
  try {
    // Inside the try: priorTradingDay throws on anything but YYYY-MM-DD, and
    // context.selectedDate isn't pattern-checked.
    const p1Date = priorTradingDay(analysisDate);
    const p2Date = priorTradingDay(p1Date);
    const sql = getDb();
    const rows = (await withDbRetry(
      () => sql`
        SELECT date, settlement, day_high, day_low, day_range_pts, vix_close
        FROM outcomes
        WHERE date < ${analysisDate}
        ORDER BY date DESC
        LIMIT ${RECENT_ROWS}
      `,
      2,
      10_000,
    )) as OutcomesDbRow[];

    const byDate = new Map<string, OutcomesDay>();
    for (const row of rows) {
      byDate.set(neonDateStr(row.date), {
        settlement: numOrNull(row.settlement),
        day_high: numOrNull(row.day_high),
        day_low: numOrNull(row.day_low),
        day_range_pts: numOrNull(row.day_range_pts),
        vix_close: numOrNull(row.vix_close),
      });
    }

    const p1 = byDate.get(p1Date);
    if (p1 === undefined) return null;
    return formatPrevSessionForClaude({
      analysisDate,
      p1Date,
      p2Date,
      p1,
      p2: byDate.get(p2Date) ?? null,
      recent: byDate,
    });
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch previous session data');
    metrics.increment('analyze_context.prev_session_error');
    Sentry.captureException(error_);
    return null;
  }
}

// ── Economic calendar ─────────────────────────────────────────────────

const ECON_NONE = 'No scheduled economic events today.';

// Both UNKNOWN sentences end by pointing at the prompt's "Scheduled events"
// line (the client's own event list), which can name events the table lacks.
const ECON_UNKNOWN =
  'Economic events for this date: UNKNOWN (the economic_events table does not cover this date; do not assume there are none; the Scheduled events line may still list events)';
const ECON_TODAY_NOT_STORED =
  "Economic events for this date: UNKNOWN (today's calendar is fetched at about 9:30 ET and has not been stored yet; do not assume there are none; the Scheduled events line may still list events)";

/** Whole calendar days from `from` to `to` (both YYYY-MM-DD), DST-proof. */
function calendarDaysBetween(from: string, to: string): number {
  return (
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
    86_400_000
  );
}

/**
 * Whether `economic_events` covers `analysisDate`, for a date that has no
 * rows, so whether an empty read means "no events" or "unknown". The table
 * has holes (2026-07-22 to 09-07 is empty) and begins on 2026-03-25, so an
 * empty read proves nothing without them.
 *
 * One limit decides it, the same one the feature builder uses
 * (MAX_PLAUSIBLE_EVENT_GAP_DAYS, economic-event-features.ts): a gap of more
 * than that many days between consecutive rows means rows are missing, not a
 * quiet calendar. The builder measures the gap from the date to the next row;
 * this measures from `prev` (the latest row before the date) to `next` (the
 * earliest after it) for a past date, and from `prev` to today for today. The
 * table covers the date when:
 * - the date is not after today in ET: the cron stores only today's events
 *   (`fetch-economic-calendar.ts`), so the table never holds a later date;
 * - there is a `prev`: with none, the date is before the table, or it is empty;
 * - for a past date, there is a `next` and `next - prev` is within the gap
 *   limit, so the date sits inside a stretch with rows, not in a hole;
 * - for today, the cron's fetch window has passed (before it, today's rows are
 *   not stored yet, even on a CPI day that prints at 8:30 ET) and
 *   `today - prev` is within the gap limit, so the cron has been alive.
 *
 * A failed query throws to the caller's catch, as the date's own query does.
 */
async function economicEventsCoverage(
  sql: ReturnType<typeof getDb>,
  analysisDate: string,
): Promise<'covered' | 'unknown' | 'today-not-stored'> {
  // One clock read, so the date and the minute agree across midnight.
  const now = new Date();
  const today = getETDateStr(now);
  if (analysisDate > today) return 'unknown';
  const isToday = analysisDate === today;
  if (isToday) {
    const { hour, minute } = getETTime(now);
    if (hour * 60 + minute <= ECON_CALENDAR_FETCH_DONE_ET_MINUTES) {
      return 'today-not-stored';
    }
  }

  // One round trip for both neighbours. Two scalar subqueries, not
  // `max(date) FILTER (...)`: a bare max()/min() over `date` is answered from
  // the date index in one step, which a FILTER clause turns into a full scan.
  const rows = await withDbRetry(
    () => sql`
      SELECT
        TO_CHAR(
          (SELECT max(date) FROM economic_events
            WHERE date < ${analysisDate}::date),
          'YYYY-MM-DD'
        ) AS prev,
        TO_CHAR(
          (SELECT min(date) FROM economic_events
            WHERE date > ${analysisDate}::date),
          'YYYY-MM-DD'
        ) AS next
    `,
    2,
    10_000,
  );
  const prev: unknown = rows[0]?.prev;
  const next: unknown = rows[0]?.next;
  if (typeof prev !== 'string') return 'unknown';
  if (isToday) {
    return calendarDaysBetween(prev, today) <= MAX_PLAUSIBLE_EVENT_GAP_DAYS
      ? 'covered'
      : 'unknown';
  }
  if (typeof next !== 'string') return 'unknown';
  return calendarDaysBetween(prev, next) <= MAX_PLAUSIBLE_EVENT_GAP_DAYS
    ? 'covered'
    : 'unknown';
}

export async function fetchEconomicCalendarContext(
  analysisDate: string,
): Promise<string | null> {
  try {
    const sql = getDb();
    const calRows = await withDbRetry(
      () => sql`
        SELECT event_name, event_time, event_type, forecast, previous,
               reported_period
        FROM economic_events
        WHERE date = ${analysisDate}
        ORDER BY event_time ASC
      `,
      2,
      10_000,
    );
    if (calRows.length === 0) {
      const coverage = await economicEventsCoverage(sql, analysisDate);
      if (coverage === 'covered') return ECON_NONE;
      return coverage === 'today-not-stored'
        ? ECON_TODAY_NOT_STORED
        : ECON_UNKNOWN;
    }
    return formatEconomicCalendarForClaude(calRows as EconomicEventRow[]);
  } catch (error_) {
    logger.error({ err: error_ }, 'Failed to fetch economic calendar from DB');
    metrics.increment('analyze_context.economic_calendar_error');
    Sentry.captureException(error_);
    return null;
  }
}

// ── 14 DTE directional chain ──────────────────────────────────────────

export async function fetchDirectionalChainContext(
  mode: string,
  context: Record<string, unknown>,
  latestTideNcp: number | null,
  latestTideNpp: number | null,
): Promise<string | null> {
  if (mode !== 'midday' || context.isBacktest) return null;

  try {
    const flowDirection: 'bullish' | 'bearish' | null =
      latestTideNcp != null && latestTideNpp != null
        ? latestTideNcp < latestTideNpp
          ? 'bearish'
          : 'bullish'
        : null;

    if (!flowDirection) return null;

    const contractType = flowDirection === 'bullish' ? 'CALL' : 'PUT';
    // Target 14 DTE: window of 12-16 days out
    const now = new Date();
    const from = new Date(now);
    from.setDate(from.getDate() + 12);
    const to = new Date(now);
    to.setDate(to.getDate() + 16);
    const fromStr = getETDateStr(from);
    const toStr = getETDateStr(to);

    const chainResult = await schwabFetch<SchwabChainData>(
      `/chains?symbol=$SPX&contractType=${contractType}` +
        `&includeUnderlyingQuote=true&strategy=SINGLE&range=NTM` +
        `&fromDate=${fromStr}&toDate=${toStr}&strikeCount=20`,
    );

    if (!chainResult.ok) {
      logger.warn(
        { status: chainResult.status },
        '14 DTE chain fetch failed — Schwab auth may be unavailable',
      );
      return null;
    }

    const expMap =
      flowDirection === 'bullish'
        ? chainResult.data.callExpDateMap
        : chainResult.data.putExpDateMap;

    let bestExpKey: string | null = null;
    let bestDteDiff = Infinity;
    for (const key of Object.keys(expMap)) {
      // A key reads "YYYY-MM-DD:<dte>". One with no readable DTE is skipped:
      // read as 0 DTE it could win as the "14 DTE" chain, and the heading
      // below is built from that same suffix (owner decision 2026-12-06).
      const dte = Number.parseInt(key.split(':')[1] ?? '', 10);
      if (Number.isNaN(dte)) {
        logger.warn(
          { key },
          'Schwab chain expiry key has no readable DTE: skipped',
        );
        continue;
      }
      const diff = Math.abs(dte - 14);
      if (diff < bestDteDiff) {
        bestDteDiff = diff;
        bestExpKey = key;
      }
    }

    if (!bestExpKey) return null;

    const strikes = expMap[bestExpKey]!;
    const contracts: SchwabContract[] = [];
    for (const strikeKey of Object.keys(strikes)) {
      const list = strikes[strikeKey]!;
      if (list.length > 0) contracts.push(list[0]!);
    }

    // Filter to |delta| between 0.40 and 0.65 (50Δ zone)
    const filtered = contracts.filter((c) => {
      const absDelta = Math.abs(c.delta);
      return absDelta >= 0.4 && absDelta <= 0.65;
    });

    if (filtered.length === 0) return null;

    filtered.sort((a, b) => a.strikePrice - b.strikePrice);
    const expDate = bestExpKey.split(':')[0];
    const dte = bestExpKey.split(':')[1];
    const side = flowDirection === 'bullish' ? 'Call' : 'Put';
    const tag = side[0];
    const fmtOI = (n: number) =>
      n >= 1000 ? (n / 1000).toFixed(1) + 'K' : String(n);
    const lines = filtered.map(
      (c) =>
        `  ${c.strikePrice}${tag}  Bid $${c.bid.toFixed(2)}  Ask $${c.ask.toFixed(2)}  Mid $${((c.bid + c.ask) / 2).toFixed(2)}  Δ ${c.delta.toFixed(2)}  IV ${c.volatility.toFixed(1)}%  OI ${fmtOI(c.openInterest)}  Vol ${fmtOI(c.totalVolume)}`,
    );
    return (
      `## ${dte} DTE SPX ${side} Chain (${expDate} expiry, 40-65Δ range)\n` +
      `Flow direction: ${flowDirection.toUpperCase()} (Market Tide NCP vs NPP). ` +
      `Showing ${side.toLowerCase()}s only.\n` +
      lines.join('\n')
    );
  } catch (error_) {
    logger.error(
      { err: error_ },
      'Failed to fetch 14 DTE chain for directional opportunity',
    );
    metrics.increment('analyze_context.directional_chain_error');
    Sentry.captureException(error_);
    return null;
  }
}

// ── Cross-asset regime ────────────────────────────────────────

export async function fetchCrossAssetRegimeBlock(): Promise<string | null> {
  try {
    const result = await computeCrossAssetRegime(new Date());
    return formatCrossAssetRegimeForClaude(result);
  } catch (err) {
    logger.error({ err }, 'cross-asset regime fetch failed');
    metrics.increment('analyze_context.cross_asset_regime_error');
    Sentry.captureException(err);
    return null;
  }
}

// ── Prior-day volume profile (ES) ─────────────────────────────

export async function fetchVolumeProfileBlock(
  analysisDate: string,
): Promise<string | null> {
  try {
    const prior = priorTradeDate(analysisDate);
    const result = await computeVolumeProfile('ES', prior);
    return formatVolumeProfileForClaude(result);
  } catch (err) {
    logger.error({ err }, 'volume profile fetch failed');
    metrics.increment('analyze_context.volume_profile_error');
    Sentry.captureException(err);
    return null;
  }
}

// ── VIX/SPX divergence ────────────────────────────────────────

export async function fetchVixDivergenceBlock(): Promise<string | null> {
  try {
    const result = await computeVixSpxDivergence(new Date());
    return formatVixDivergenceForClaude(result);
  } catch (err) {
    logger.error({ err }, 'VIX/SPX divergence fetch failed');
    metrics.increment('analyze_context.vix_divergence_error');
    Sentry.captureException(err);
    return null;
  }
}

// ── UW deltas (Phase 5b: DP velocity, GEX delta, whale, ETF) ──
//
// Pure compute-on-demand layer over existing UW data already in Neon.
// Four parallel signals with Promise.allSettled fault isolation inside
// computeUwDeltas itself — this wrapper only needs the usual catch-all
// to log + metric the rare case where the orchestrator throws (empty
// object literal, unexpected null, DB connection pool exhaustion).

export async function fetchUwDeltasBlock(): Promise<string | null> {
  try {
    const result = await computeUwDeltas(new Date());
    return formatUwDeltasForClaude(result);
  } catch (err) {
    logger.error({ err }, 'UW deltas fetch failed');
    metrics.increment('analyze_context.uw_deltas_error');
    Sentry.captureException(err);
    return null;
  }
}

// ── Historical analogs (day embeddings) ───────────────────────────────

/**
 * Retrieve a cohort of historical analog days for `analysisDate`.
 *
 * Backend is selected by `DAY_ANALOG_BACKEND`:
 *   'features' → engineered 60-dim path-shape vector (Phase C)
 *   anything else (or unset) → OpenAI text embedding (Phase B, default)
 *
 * Both paths return pre-formatted Claude block text. Absence of data
 * (backfill hasn't reached this date, sidecar down, etc.) returns null
 * so the orchestrator can log it to the unavailable manifest.
 */
export async function fetchSimilarDaysContext(
  analysisDate: string,
  k: number = 15,
): Promise<string | null> {
  const backend = process.env.DAY_ANALOG_BACKEND?.toLowerCase() ?? 'text';
  try {
    const { fetchDaySummary, fetchDayFeatures } =
      await import('./archive-sidecar.js');
    const { formatSimilarDaysForClaude } =
      await import('./analyze-context-formatters.js');

    const summary = await fetchDaySummary(analysisDate);
    if (!summary) return null;

    if (backend === 'features') {
      const { findSimilarDaysByFeatures } = await import('./day-features.js');
      const features = await fetchDayFeatures(analysisDate);
      if (!features) return null;
      const neighbors = await findSimilarDaysByFeatures(
        features,
        k,
        analysisDate,
      );
      if (neighbors.length === 0) return null;
      // Neighbor summaries come from day_embeddings (stored per
      // historical row) — no sidecar round-trip per neighbor.
      const { getDb, withDbRetry } = await import('./db.js');
      const sql = getDb();
      const dates = neighbors.map((n) => n.date);
      const rows = await withDbRetry(
        () => sql`
          SELECT date, summary FROM day_embeddings
          WHERE date = ANY(${dates})
        `,
        2,
        10_000,
      );
      const byDate = new Map(
        rows.map((r) => [
          r.date instanceof Date
            ? r.date.toISOString().slice(0, 10)
            : String(r.date).slice(0, 10),
          r.summary as string,
        ]),
      );
      const analogs = neighbors.map((n) => ({
        date: n.date,
        symbol: n.symbol,
        distance: n.distance,
        summary: byDate.get(n.date) ?? `${n.date} ${n.symbol}`,
      }));
      return formatSimilarDaysForClaude(summary, analogs);
    }

    // Default: text-embedding backend.
    const { findSimilarDaysForSummary } = await import('./day-embeddings.js');
    const analogs = await findSimilarDaysForSummary(summary, k, analysisDate);
    if (analogs.length === 0) return null;

    return formatSimilarDaysForClaude(summary, analogs);
  } catch (err) {
    logger.warn({ err, backend }, 'similar-days context fetch failed');
    metrics.increment('analyze_context.similar_days_error');
    Sentry.captureException(err);
    return null;
  }
}

/**
 * Cohort-conditional range + asymmetric excursion forecast for the
 * analyze prompt. Same analog retrieval as fetchSimilarDaysContext, but
 * the payload is the cohort's expected daily-range quantiles and
 * up/down excursion numbers — the inputs for 0DTE iron-condor strike
 * placement at ~30Δ / ~12Δ.
 *
 * Validated on 2024-2026 (n=563): text-cohort p90 hits 78% of actual
 * ranges, and cohort correctly reflects SPX's left-tail asymmetry
 * (down p80 > up p80 by ~13%). The global unconditional distribution
 * is dangerously miscalibrated for 2024+ — this fetcher's output is
 * the cohort-conditional replacement.
 */
export async function fetchRangeForecastContext(
  analysisDate: string,
  vixClose?: number | null,
): Promise<string | null> {
  try {
    const { fetchDaySummary } = await import('./archive-sidecar.js');
    const { getRangeForecast, formatRangeForecast, vixBucketOf } =
      await import('./analog-range-forecast.js');

    const summary = await fetchDaySummary(analysisDate);
    if (!summary) return null;

    // VIX bucket drives the Phase-4 regime-matched cohort. Null → the
    // forecast module skips the regime-matched query and returns the
    // unstratified cohort only. Cheap lookup; no external call.
    const vixBucket = vixBucketOf(vixClose);

    const forecast = await getRangeForecast(analysisDate, summary, vixBucket);
    return formatRangeForecast(forecast);
  } catch (err) {
    logger.warn({ err }, 'range-forecast context fetch failed');
    metrics.increment('analyze_context.range_forecast_error');
    Sentry.captureException(err);
    return null;
  }
}
