// @vitest-environment node

/**
 * Catch-fallback + key-branch coverage for analyze-context-fetchers.ts.
 *
 * The 21 fetchers in that file all wrap their data source in try/catch and
 * return null on failure so the orchestrator can drop the section instead of
 * cascading. Those silent fallbacks are exactly the kind of code that breaks
 * unnoticed in production — when a UW endpoint changes shape or the DB
 * connection pool exhausts, Claude analyzes blind and the only signal is a
 * Sentry blip. These tests pin every fallback so a regression that turns a
 * silent fallback into a thrown error is caught at PR time.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Hoisted mocks ──────────────────────────────────────────
// All dependencies of analyze-context-fetchers.ts are stubbed; the file
// itself is the unit under test.

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => vi.fn()),
  getFlowData: vi.fn(),
  getGreekExposure: vi.fn(),
  getSpotExposures: vi.fn(),
  formatFlowDataForClaude: vi.fn(() => 'flow'),
  formatGreekExposureForClaude: vi.fn(() => 'greeks'),
  formatSpotExposuresForClaude: vi.fn(() => 'spot'),
  withDbRetry: vi.fn(<T>(fn: () => Promise<T>): Promise<T> => fn()),
}));

vi.mock('../_lib/db-strike-helpers.js', () => ({
  getStrikeExposures: vi.fn(),
  getAllExpiryStrikeExposures: vi.fn(),
  getNetGexHeatmap: vi.fn(),
  formatStrikeExposuresForClaude: vi.fn(() => 'strikes'),
  formatAllExpiryStrikesForClaude: vi.fn(() => 'all-expiry'),
  formatNetGexHeatmapForClaude: vi.fn(() => 'heatmap'),
  formatGreekFlowForClaude: vi.fn(() => 'greek-flow'),
  formatZeroGammaForClaude: vi.fn(() => 'zero-gamma-block'),
}));

vi.mock('../_lib/db-flow.js', () => ({
  getMarketInternalsToday: vi.fn(),
}));

vi.mock('../_lib/db-nope.js', () => ({
  getRecentNope: vi.fn(),
  formatNopeForClaude: vi.fn(() => 'nope'),
}));

vi.mock('../_lib/db-oi-change.js', () => ({
  getOiChangeData: vi.fn(),
  formatOiChangeForClaude: vi.fn(() => 'oi-change'),
}));

vi.mock('../_lib/darkpool.js', () => ({
  fetchDarkPoolBlocks: vi.fn(),
  clusterDarkPoolTrades: vi.fn(() => []),
  formatDarkPoolForClaude: vi.fn(() => 'dark-pool'),
}));

vi.mock('../_lib/max-pain.js', () => ({
  fetchMaxPain: vi.fn(),
  formatMaxPainForClaude: vi.fn(() => 'max-pain'),
}));

vi.mock('../_lib/spx-candles.js', () => ({
  fetchSPXCandles: vi.fn(),
  formatSPXCandlesForClaude: vi.fn(() => 'candles'),
}));

vi.mock('../_lib/es-spx-basis.js', () => ({
  readFirstMinute: vi.fn(),
}));

vi.mock('../_lib/futures-context.js', () => ({
  formatFuturesForClaude: vi.fn(),
}));

vi.mock('../_lib/cross-asset-regime.js', () => ({
  computeCrossAssetRegime: vi.fn(),
  formatCrossAssetRegimeForClaude: vi.fn(() => 'cross-asset'),
}));

vi.mock('../_lib/volume-profile.js', () => ({
  computeVolumeProfile: vi.fn(),
  formatVolumeProfileForClaude: vi.fn(() => 'volume-profile'),
  priorTradeDate: vi.fn((d: string) => d),
}));

vi.mock('../_lib/vix-divergence.js', () => ({
  computeVixSpxDivergence: vi.fn(),
  formatVixDivergenceForClaude: vi.fn(() => 'vix-divergence'),
}));

vi.mock('../_lib/uw-deltas.js', () => ({
  computeUwDeltas: vi.fn(),
  formatUwDeltasForClaude: vi.fn(() => 'uw-deltas'),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  uwFetch: vi.fn(),
  schwabFetch: vi.fn(),
}));

vi.mock('../_lib/archive-sidecar.js', () => ({
  fetchDaySummary: vi.fn(),
  fetchDayFeatures: vi.fn(),
}));

// RECENT_ROWS is a constant, not a formatter: take the real value so the query
// test below checks the fetcher against it rather than against a copy.
vi.mock('../_lib/analyze-context-formatters.js', async (importOriginal) => ({
  RECENT_ROWS: (
    await importOriginal<
      typeof import('../_lib/analyze-context-formatters.js')
    >()
  ).RECENT_ROWS,
  formatEconomicCalendarForClaude: vi.fn(() => 'econ'),
  formatMarketInternalsForClaude: vi.fn(() => 'internals'),
  formatPriorDayFlowForClaude: vi.fn(),
  formatPrevSessionForClaude: vi.fn(() => 'prev-session'),
  formatSimilarDaysForClaude: vi.fn(() => 'similar'),
}));

vi.mock('../iv-term-structure.js', () => ({
  formatIvTermStructureForClaude: vi.fn(() => 'iv-term'),
}));

vi.mock('../../src/utils/zero-gamma.js', () => ({
  analyzeZeroGamma: vi.fn(() => ({ zeroGammaStrike: 6605, distance: 5 })),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
  metrics: {
    request: vi.fn(() => vi.fn()),
    increment: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../_lib/day-features.js', () => ({
  findSimilarDaysByFeatures: vi.fn(),
}));

vi.mock('../_lib/day-embeddings.js', () => ({
  findSimilarDaysForSummary: vi.fn(),
}));

vi.mock('../_lib/analog-range-forecast.js', () => ({
  getRangeForecast: vi.fn(),
  formatRangeForecast: vi.fn(() => 'range-forecast'),
  vixBucketOf: vi.fn(() => 'mid'),
}));

import {
  fetchMainData,
  fetchIvTermContext,
  fetchVolRealizedContext,
  fetchPreMarketContext,
  fetchSpxCandlesContext,
  fetchDarkPoolContext,
  fetchMaxPainContext,
  fetchOiChangeContext,
  fetchFuturesContext,
  fetchPriorDayFlowContext,
  fetchPrevSessionContext,
  fetchEconomicCalendarContext,
  fetchDirectionalChainContext,
  fetchCrossAssetRegimeBlock,
  fetchVolumeProfileBlock,
  fetchVixDivergenceBlock,
  fetchUwDeltasBlock,
  fetchSimilarDaysContext,
  fetchRangeForecastContext,
} from '../_lib/analyze-context-fetchers.js';
import { getFlowData, getDb, withDbRetry } from '../_lib/db.js';
import {
  formatNetGexHeatmapForClaude,
  getNetGexHeatmap,
  getStrikeExposures,
} from '../_lib/db-strike-helpers.js';
import type { NetGexRow } from '../_lib/db-strike-helpers.js';
import { analyzeZeroGamma } from '../../src/utils/zero-gamma.js';
import {
  clusterDarkPoolTrades,
  fetchDarkPoolBlocks,
  formatDarkPoolForClaude,
} from '../_lib/darkpool.js';
import {
  formatOiChangeForClaude,
  getOiChangeData,
} from '../_lib/db-oi-change.js';
import { fetchMaxPain } from '../_lib/max-pain.js';
import {
  fetchSPXCandles,
  formatSPXCandlesForClaude,
} from '../_lib/spx-candles.js';
import { uwFetch, schwabFetch } from '../_lib/api-helpers.js';
import { formatFuturesForClaude } from '../_lib/futures-context.js';
import {
  RECENT_ROWS,
  formatMarketInternalsForClaude,
  formatPrevSessionForClaude,
  formatPriorDayFlowForClaude,
  formatSimilarDaysForClaude,
} from '../_lib/analyze-context-formatters.js';
import { computeCrossAssetRegime } from '../_lib/cross-asset-regime.js';
import { computeVolumeProfile } from '../_lib/volume-profile.js';
import { computeVixSpxDivergence } from '../_lib/vix-divergence.js';
import { computeUwDeltas } from '../_lib/uw-deltas.js';
import { fetchDaySummary, fetchDayFeatures } from '../_lib/archive-sidecar.js';
import { findSimilarDaysForSummary } from '../_lib/day-embeddings.js';
import { findSimilarDaysByFeatures } from '../_lib/day-features.js';
import { getRangeForecast } from '../_lib/analog-range-forecast.js';
import { formatIvTermStructureForClaude } from '../iv-term-structure.js';
import { readFirstMinute } from '../_lib/es-spx-basis.js';
import logger from '../_lib/logger.js';
import { Sentry, metrics } from '../_lib/sentry.js';

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  process.env = { ...ORIGINAL_ENV };
  delete process.env.UW_API_KEY;
  delete process.env.DAY_ANALOG_BACKEND;
  vi.clearAllMocks();
  // clearAllMocks keeps implementations, and many tests below point getDb at a
  // sql mock of their own with mockReturnValue. Without this a later test would
  // inherit the last one's database.
  vi.mocked(getDb).mockImplementation(() => vi.fn() as never);
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

// ── Catch-fallback tests — every fetcher returns null/empty on error ──

describe('analyze-context-fetchers — catch fallbacks', () => {
  it('fetchMainData returns the empty result when Promise.all rejects', async () => {
    vi.mocked(getFlowData).mockRejectedValue(new Error('DB down'));
    const result = await fetchMainData(
      '2026-04-29',
      undefined,
      undefined,
      undefined,
    );
    expect(result.marketTideContext).toBeNull();
    expect(result.greekExposureContext).toBeNull();
    expect(result.latestTideNcp).toBeNull();
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('fetchIvTermContext returns null when uwFetch throws', async () => {
    process.env.UW_API_KEY = 'k';
    vi.mocked(uwFetch).mockRejectedValueOnce(new Error('UW 503'));
    expect(await fetchIvTermContext('2026-04-29', '0.15')).toBeNull();
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('fetchIvTermContext reads the IV curve for the date it is given and returns the formatted block', async () => {
    process.env.UW_API_KEY = 'k';
    const rows = [{ days: 7, volatility: '0.14' }];
    vi.mocked(uwFetch).mockResolvedValueOnce(rows as never);

    expect(await fetchIvTermContext('2026-04-28', '0.15')).toBe('iv-term');

    expect(uwFetch).toHaveBeenCalledWith(
      'k',
      '/stock/SPX/interpolated-iv?date=2026-04-28',
    );
    expect(formatIvTermStructureForClaude).toHaveBeenCalledWith(rows, '0.15');
  });

  it('fetchIvTermContext falls back to today (ET) when the caller gives no date', async () => {
    process.env.UW_API_KEY = 'k';
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-04-29T15:00:00Z'));
      vi.mocked(uwFetch).mockResolvedValueOnce([] as never);

      // analysisDate is always set by buildAnalysisContext; the fallback
      // guards a caller that ever stops sending it.
      expect(await fetchIvTermContext(undefined as never, undefined)).toBe(
        'iv-term',
      );

      expect(uwFetch).toHaveBeenCalledWith(
        'k',
        '/stock/SPX/interpolated-iv?date=2026-04-29',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('fetchVolRealizedContext returns null on DB error', async () => {
    const sql = vi.fn().mockRejectedValueOnce(new Error('pool exhausted'));
    vi.mocked(getDb).mockReturnValue(sql as never);
    expect(await fetchVolRealizedContext('2026-04-29')).toBeNull();
  });

  it('fetchPreMarketContext returns defaults when cone_levels query throws', async () => {
    // First sql call is the cone_levels SELECT; reject it and resolve the
    // pre_market_data call empty so we exercise only the cone-side catch.
    const failure = new Error('cone_levels boom');
    const sql = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce([]);
    vi.mocked(getDb).mockReturnValue(sql as never);
    const result = await fetchPreMarketContext(
      '2026-04-29',
      6610,
      6600,
      undefined,
    );
    expect(result.preMarketRow).toBeNull();
    expect(result.firstMinute).toEqual({ spx830: null, es830: null });
    // Initial cone values pass through unchanged when cone_levels read fails
    expect(result.straddleConeUpper).toBe(6610);
    expect(result.straddleConeLower).toBe(6600);
    // The very error the read threw, not just some capture.
    expect(Sentry.captureException).toHaveBeenCalledWith(failure);
  });

  it('fetchPreMarketContext returns defaults when pre_market_data query throws', async () => {
    // Resolve cone_levels empty, reject pre_market_data so the pm-side
    // catch is the one exercised.
    const sql = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('pre_market_data boom'));
    vi.mocked(getDb).mockReturnValue(sql as never);
    const result = await fetchPreMarketContext(
      '2026-04-29',
      6610,
      6600,
      undefined,
    );
    expect(result.preMarketRow).toBeNull();
    // No pre-market row, so no block to read the 8:30 bars for.
    expect(readFirstMinute).not.toHaveBeenCalled();
    expect(result.firstMinute).toEqual({ spx830: null, es830: null });
    expect(result.straddleConeUpper).toBe(6610);
    expect(result.straddleConeLower).toBe(6600);
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('fetchSpxCandlesContext returns nulls and reports when fetchSPXCandles throws', async () => {
    const failure = new Error('db down');
    vi.mocked(fetchSPXCandles).mockRejectedValueOnce(failure);
    const result = await fetchSpxCandlesContext(
      { spx: 6605, spy: 660 },
      '2026-04-29',
      undefined,
      undefined,
    );
    expect(result.spxCandlesContext).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      { err: failure },
      'Failed to fetch SPX candles',
    );
    expect(Sentry.captureException).toHaveBeenCalledWith(failure);
  });

  it('fetchDarkPoolContext returns nulls on fetcher throw', async () => {
    process.env.UW_API_KEY = 'k';
    vi.mocked(fetchDarkPoolBlocks).mockRejectedValueOnce(new Error('UW down'));
    const result = await fetchDarkPoolContext({ spx: 6605 }, '2026-04-29');
    expect(result.darkPoolContext).toBeNull();
    expect(result.darkPoolClusters).toBeNull();
  });

  it('fetchMaxPainContext returns null on throw', async () => {
    process.env.UW_API_KEY = 'k';
    vi.mocked(fetchMaxPain).mockRejectedValueOnce(new Error('UW 500'));
    expect(await fetchMaxPainContext({ spx: 6605 }, '2026-04-29')).toBeNull();
  });

  it('fetchOiChangeContext returns null on DB throw', async () => {
    vi.mocked(getOiChangeData).mockRejectedValueOnce(new Error('DB'));
    expect(await fetchOiChangeContext({ spx: 6605 }, '2026-04-29')).toBeNull();
  });

  it('fetchFuturesContext returns null, logs, reports and counts on formatter throw', async () => {
    const failure = new Error('boom');
    vi.mocked(formatFuturesForClaude).mockRejectedValueOnce(failure);
    expect(await fetchFuturesContext('2026-04-29')).toBeNull();
    expect(logger.debug).toHaveBeenCalledWith(
      { err: failure },
      'Futures context fetch failed — skipping',
    );
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(Sentry.captureException).toHaveBeenCalledWith(failure);
    expect(metrics.increment).toHaveBeenCalledWith(
      'analyze_context.futures_error',
    );
  });

  it('fetchFuturesContext forwards the asOf cutoff to the formatter, and no SPX quote', async () => {
    const sql = vi.fn();
    vi.mocked(getDb).mockReturnValue(sql as never);
    vi.mocked(formatFuturesForClaude).mockResolvedValueOnce('futures');

    const result = await fetchFuturesContext(
      '2026-04-29',
      '2026-04-29T15:30:59.000Z',
    );

    expect(result).toBe('futures');
    // The basis is read from same-minute bars, so the click-time SPX is not
    // an argument: exactly the db handle, the date and the cutoff.
    expect(formatFuturesForClaude).toHaveBeenCalledTimes(1);
    expect(formatFuturesForClaude).toHaveBeenCalledWith(
      sql,
      '2026-04-29',
      '2026-04-29T15:30:59.000Z',
    );
  });

  it('fetchPriorDayFlowContext returns null on throw', async () => {
    vi.mocked(formatPriorDayFlowForClaude).mockRejectedValueOnce(
      new Error('DB'),
    );
    expect(await fetchPriorDayFlowContext('2026-04-29')).toBeNull();
  });

  it('fetchEconomicCalendarContext returns null on DB throw', async () => {
    const sql = vi.fn().mockRejectedValueOnce(new Error('DB'));
    vi.mocked(getDb).mockReturnValue(sql as never);
    expect(await fetchEconomicCalendarContext('2026-04-29')).toBeNull();
  });

  it('fetchDirectionalChainContext returns null, logs and reports on schwabFetch throw', async () => {
    const failure = new Error('Schwab down');
    vi.mocked(schwabFetch).mockRejectedValueOnce(failure);
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      100,
      50,
    );
    expect(result).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      { err: failure },
      'Failed to fetch 14 DTE chain for directional opportunity',
    );
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(Sentry.captureException).toHaveBeenCalledWith(failure);
    expect(metrics.increment).toHaveBeenCalledWith(
      'analyze_context.directional_chain_error',
    );
  });

  it('fetchCrossAssetRegimeBlock returns null on throw', async () => {
    vi.mocked(computeCrossAssetRegime).mockRejectedValueOnce(new Error('boom'));
    expect(await fetchCrossAssetRegimeBlock()).toBeNull();
  });

  it('fetchVolumeProfileBlock returns null on throw', async () => {
    vi.mocked(computeVolumeProfile).mockRejectedValueOnce(new Error('boom'));
    expect(await fetchVolumeProfileBlock('2026-04-29')).toBeNull();
  });

  it('fetchVixDivergenceBlock returns null on throw', async () => {
    vi.mocked(computeVixSpxDivergence).mockRejectedValueOnce(new Error('boom'));
    expect(await fetchVixDivergenceBlock()).toBeNull();
  });

  it('fetchUwDeltasBlock returns null on throw', async () => {
    vi.mocked(computeUwDeltas).mockRejectedValueOnce(new Error('boom'));
    expect(await fetchUwDeltasBlock()).toBeNull();
  });

  it('fetchSimilarDaysContext returns null on throw', async () => {
    vi.mocked(fetchDaySummary).mockRejectedValueOnce(new Error('boom'));
    expect(await fetchSimilarDaysContext('2026-04-29')).toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledOnce();
  });

  it('fetchRangeForecastContext returns null on throw', async () => {
    vi.mocked(fetchDaySummary).mockRejectedValueOnce(new Error('boom'));
    expect(await fetchRangeForecastContext('2026-04-29', 18)).toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledOnce();
  });
});

// ── Early-return / gate tests ─────────────────────────────────────────

describe('analyze-context-fetchers — early returns', () => {
  it('fetchIvTermContext returns null when UW_API_KEY is missing', async () => {
    expect(await fetchIvTermContext('2026-04-29', '0.15')).toBeNull();
    expect(uwFetch).not.toHaveBeenCalled();
  });

  it('fetchSpxCandlesContext returns nulls in backtest mode (no API call)', async () => {
    const result = await fetchSpxCandlesContext(
      { isBacktest: true },
      '2026-04-29',
      undefined,
      undefined,
    );
    expect(result.spxCandlesContext).toBeNull();
    expect(fetchSPXCandles).not.toHaveBeenCalled();
  });

  it('fetchSpxCandlesContext reads the candles with no UW_API_KEY', async () => {
    // beforeEach deletes UW_API_KEY. The bars come from index_candles_1m, so
    // the read is made anyway, for the date alone.
    const candles = [
      {
        open: 6600,
        high: 6610,
        low: 6595,
        close: 6605,
        volume: 1000,
        datetime: 1,
      },
    ];
    vi.mocked(fetchSPXCandles).mockResolvedValueOnce({
      candles,
      previousClose: 6590.5,
    });
    const result = await fetchSpxCandlesContext(
      { spx: 6605 },
      '2026-04-29',
      6700,
      6500,
    );
    expect(fetchSPXCandles).toHaveBeenCalledWith('2026-04-29');
    expect(formatSPXCandlesForClaude).toHaveBeenCalledWith(
      candles,
      6590.5,
      6700,
      6500,
    );
    expect(result.spxCandlesContext).toBe('candles');
  });

  it('fetchSpxCandlesContext returns nulls when the date has no candles', async () => {
    vi.mocked(fetchSPXCandles).mockResolvedValueOnce({
      candles: [],
      previousClose: 6590.5,
    });
    const result = await fetchSpxCandlesContext(
      { spx: 6605 },
      '2026-04-29',
      undefined,
      undefined,
    );
    expect(result.spxCandlesContext).toBeNull();
    expect(formatSPXCandlesForClaude).not.toHaveBeenCalled();
  });

  it('fetchDarkPoolContext returns nulls when UW_API_KEY is missing', async () => {
    const result = await fetchDarkPoolContext({}, '2026-04-29');
    expect(result.darkPoolContext).toBeNull();
    expect(fetchDarkPoolBlocks).not.toHaveBeenCalled();
  });

  it('fetchMaxPainContext returns null when UW_API_KEY is missing', async () => {
    expect(await fetchMaxPainContext({}, '2026-04-29')).toBeNull();
    expect(fetchMaxPain).not.toHaveBeenCalled();
  });

  it('fetchDirectionalChainContext returns null when mode is not midday', async () => {
    const result = await fetchDirectionalChainContext(
      'entry',
      { isBacktest: false },
      100,
      50,
    );
    expect(result).toBeNull();
    expect(schwabFetch).not.toHaveBeenCalled();
  });

  it('fetchDirectionalChainContext returns null when in backtest mode', async () => {
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: true },
      100,
      50,
    );
    expect(result).toBeNull();
  });

  it('fetchDirectionalChainContext returns null when NCP/NPP are absent', async () => {
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      null,
      null,
    );
    expect(result).toBeNull();
    expect(schwabFetch).not.toHaveBeenCalled();
  });

  it('fetchOiChangeContext returns null when no rows', async () => {
    vi.mocked(getOiChangeData).mockResolvedValueOnce([]);
    expect(await fetchOiChangeContext({}, '2026-04-29')).toBeNull();
  });
});

// ── Economic calendar: an empty read is "none" only where the table covers ──

describe('fetchEconomicCalendarContext — zero rows for the date', () => {
  const NONE = 'No scheduled economic events today.';
  const UNKNOWN =
    'Economic events for this date: UNKNOWN (the economic_events table does not cover this date; do not assume there are none; the Scheduled events line may still list events)';
  const NOT_STORED_YET =
    "Economic events for this date: UNKNOWN (today's calendar is fetched at about 9:30 ET and has not been stored yet; do not assume there are none; the Scheduled events line may still list events)";
  // Short it.each labels, mapped to the sentences above.
  const VERDICT = { none: NONE, UNKNOWN } as const;

  // 2026-11-13 03:00Z is 22:00 EST on 2026-11-12: the ET date and the UTC
  // date differ, so "today" below can only be right if it is read in ET. It
  // is also long after the 9:30 ET fetch window.
  const NIGHT = new Date('2026-11-13T03:00:00.000Z');
  const ET_TODAY = '2026-11-12';
  const UTC_TODAY = '2026-11-13';

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NIGHT);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** An sql mock: the date's own query returns no rows, then the coverage row. */
  function queueCoverage(
    coverage: Array<{ prev: string | null; next: string | null }>,
  ) {
    const sql = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(coverage);
    vi.mocked(getDb).mockReturnValue(sql as never);
    return sql;
  }

  it.each([
    // [label, verdict, date, prev, next]
    ['rows 10 days apart', 'none', '2026-08-12', '2026-08-07', '2026-08-17'],
    ['rows 11 days apart', 'UNKNOWN', '2026-08-12', '2026-08-07', '2026-08-18'],
    [
      '10 days across a month end',
      'none',
      '2026-07-31',
      '2026-07-28',
      '2026-08-07',
    ],
    // Daylight time ended 2026-11-01: the gap is calendar days, not 24 h.
    [
      '10 days across the DST change',
      'none',
      '2026-11-03',
      '2026-10-30',
      '2026-11-09',
    ],
    [
      '11 days across the DST change',
      'UNKNOWN',
      '2026-11-03',
      '2026-10-30',
      '2026-11-10',
    ],
    // The 2026-07-22..09-07 hole: weeks between the neighbouring rows.
    [
      'the weeks-long hole',
      'UNKNOWN',
      '2026-08-12',
      '2026-07-21',
      '2026-09-08',
    ],
    ['no later row', 'UNKNOWN', '2026-11-05', '2026-11-03', null],
    [
      'no earlier row (before the table)',
      'UNKNOWN',
      '2026-01-15',
      null,
      '2026-01-16',
    ],
    ['no row either side (empty table)', 'UNKNOWN', '2026-08-12', null, null],
  ] as const)(
    'a past date with %s is %s',
    async (_label, verdict, date, prev, next) => {
      queueCoverage([{ prev, next }]);
      expect(await fetchEconomicCalendarContext(date)).toBe(VERDICT[verdict]);
    },
  );

  it.each([
    // [days back to the latest earlier row, verdict]
    [3, 'none'],
    [10, 'none'],
    [11, 'UNKNOWN'],
  ] as const)(
    'today after the fetch window, with its latest earlier row %i days back, is %s',
    async (daysBack, verdict) => {
      const prev = new Date(Date.UTC(2026, 10, 12 - daysBack))
        .toISOString()
        .slice(0, 10);
      queueCoverage([{ prev, next: null }]);
      expect(await fetchEconomicCalendarContext(ET_TODAY)).toBe(
        VERDICT[verdict],
      );
    },
  );

  it('says UNKNOWN for today after the window when the table has no earlier row', async () => {
    queueCoverage([{ prev: null, next: null }]);
    expect(await fetchEconomicCalendarContext(ET_TODAY)).toBe(UNKNOWN);
  });

  it('judges today by its gap back alone, not by a row after it', async () => {
    queueCoverage([{ prev: '2026-11-01', next: '2026-11-20' }]);
    expect(await fetchEconomicCalendarContext(ET_TODAY)).toBe(UNKNOWN);
    queueCoverage([{ prev: '2026-11-10', next: null }]);
    expect(await fetchEconomicCalendarContext(ET_TODAY)).toBe(NONE);
  });

  it.each([
    ['08:00 ET', '2026-11-12T13:00:00.000Z'],
    ['9:30 ET, the last minute of the cron window', '2026-11-12T14:30:00.000Z'],
  ])(
    'today at %s says the calendar is not stored yet, without a coverage query',
    async (_label, at) => {
      vi.setSystemTime(new Date(at));
      const sql = vi.fn().mockResolvedValueOnce([]);
      vi.mocked(getDb).mockReturnValue(sql as never);
      expect(await fetchEconomicCalendarContext(ET_TODAY)).toBe(NOT_STORED_YET);
      expect(sql).toHaveBeenCalledTimes(1);
    },
  );

  it('answers from the table again at 9:31 ET, once the fetch window is over', async () => {
    vi.setSystemTime(new Date('2026-11-12T14:31:00.000Z'));
    queueCoverage([{ prev: '2026-11-09', next: null }]);
    expect(await fetchEconomicCalendarContext(ET_TODAY)).toBe(NONE);
  });

  it('says UNKNOWN for a later date without querying the coverage', async () => {
    // 2026-11-13 is today in UTC but tomorrow in ET: reading "today" in UTC
    // would let it through as today.
    // eslint-disable-next-line sonarjs/no-trivial-assertions -- guards the fixture: with equal dates this case could not tell a UTC reading from an ET one
    expect(UTC_TODAY).not.toBe(ET_TODAY);
    for (const date of [UTC_TODAY, '2026-11-16']) {
      const sql = vi.fn().mockResolvedValueOnce([]);
      vi.mocked(getDb).mockReturnValue(sql as never);
      expect(await fetchEconomicCalendarContext(date)).toBe(UNKNOWN);
      expect(sql).toHaveBeenCalledTimes(1);
    }
  });

  it('treats the ET date as today, not the UTC date', async () => {
    // UTC says 2026-11-13, so a UTC reading would make 2026-11-12 a past date
    // that needs a row after it. In ET it is today and does not.
    queueCoverage([{ prev: '2026-11-10', next: null }]);
    expect(await fetchEconomicCalendarContext(ET_TODAY)).toBe(NONE);
    queueCoverage([{ prev: '2026-11-10', next: null }]);
    expect(await fetchEconomicCalendarContext('2026-11-11')).toBe(UNKNOWN);
  });

  it('says UNKNOWN when the coverage row is all nulls', async () => {
    queueCoverage([{ prev: null, next: null }]);
    expect(await fetchEconomicCalendarContext('2026-08-12')).toBe(UNKNOWN);
  });

  it('says UNKNOWN when the coverage query returns no row at all', async () => {
    queueCoverage([]);
    expect(await fetchEconomicCalendarContext('2026-08-12')).toBe(UNKNOWN);
  });

  it('runs the coverage query for the analysis date, after the date query', async () => {
    const sql = queueCoverage([{ prev: '2026-08-10', next: '2026-08-14' }]);
    await fetchEconomicCalendarContext('2026-08-12');
    expect(sql).toHaveBeenCalledTimes(2);
    const [dateQuery, coverageQuery] = sql.mock.calls as Array<
      [TemplateStringsArray, ...unknown[]]
    >;
    expect(dateQuery?.slice(1)).toEqual(['2026-08-12']);
    expect(coverageQuery?.slice(1)).toEqual(['2026-08-12', '2026-08-12']);
  });

  it('returns null, reports to Sentry and counts the error when the coverage query rejects', async () => {
    const failure = new Error('coverage query failed');
    const sql = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(failure);
    vi.mocked(getDb).mockReturnValue(sql as never);
    expect(await fetchEconomicCalendarContext('2026-08-12')).toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(Sentry.captureException).toHaveBeenCalledWith(failure);
    expect(metrics.increment).toHaveBeenCalledWith(
      'analyze_context.economic_calendar_error',
    );
  });

  it('runs no coverage query when the date has rows', async () => {
    const sql = vi.fn().mockResolvedValueOnce([
      {
        event_name: 'CPI',
        event_time: '2026-08-12T12:30:00.000Z',
        event_type: 'CPI',
        forecast: null,
        previous: null,
        reported_period: null,
      },
    ]);
    vi.mocked(getDb).mockReturnValue(sql as never);
    expect(await fetchEconomicCalendarContext('2026-08-12')).toBe('econ');
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it('runs no coverage query when the date query itself rejects', async () => {
    const sql = vi.fn().mockRejectedValueOnce(new Error('DB'));
    vi.mocked(getDb).mockReturnValue(sql as never);
    expect(await fetchEconomicCalendarContext('2026-08-12')).toBeNull();
    expect(sql).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledOnce();
  });
});

// ── Discriminated-outcome branches ────────────────────────────────────

describe('analyze-context-fetchers — outcome discrimination', () => {
  it('fetchDarkPoolContext surfaces "API error" string when fetcher returns kind:error', async () => {
    process.env.UW_API_KEY = 'k';
    vi.mocked(fetchDarkPoolBlocks).mockResolvedValueOnce({
      kind: 'error',
      reason: 'UW 502',
    } as never);
    const result = await fetchDarkPoolContext({}, '2026-04-29');
    expect(result.darkPoolContext).toContain('Dark pool data unavailable');
    expect(result.darkPoolContext).toContain('UW 502');
    expect(result.darkPoolClusters).toBeNull();
  });

  it('fetchDarkPoolContext returns nulls when fetcher returns kind:empty', async () => {
    process.env.UW_API_KEY = 'k';
    vi.mocked(fetchDarkPoolBlocks).mockResolvedValueOnce({
      kind: 'empty',
    } as never);
    const result = await fetchDarkPoolContext({}, '2026-04-29');
    expect(result.darkPoolContext).toBeNull();
  });

  it('fetchMaxPainContext surfaces "API error" when fetcher returns kind:error', async () => {
    process.env.UW_API_KEY = 'k';
    vi.mocked(fetchMaxPain).mockResolvedValueOnce({
      kind: 'error',
      reason: 'rate-limit',
    } as never);
    const result = await fetchMaxPainContext({}, '2026-04-29');
    expect(result).toContain('Max pain data unavailable');
    expect(result).toContain('rate-limit');
  });

  it('fetchMaxPainContext returns null on kind:empty', async () => {
    process.env.UW_API_KEY = 'k';
    vi.mocked(fetchMaxPain).mockResolvedValueOnce({
      kind: 'empty',
    } as never);
    expect(await fetchMaxPainContext({}, '2026-04-29')).toBeNull();
  });

  it('fetchDirectionalChainContext returns null and warns with the status when Schwab returns ok:false', async () => {
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: false,
      status: 401,
    } as never);
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      100,
      50,
    );
    expect(result).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      { status: 401 },
      '14 DTE chain fetch failed — Schwab auth may be unavailable',
    );
    // A Schwab refusal is a warning, not an exception to report.
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});

// ── Missing spot inputs: the SPX/SPY ratio and the OI-change spot ─────

describe('analyze-context-fetchers — missing spot inputs', () => {
  const TRADES = [{ price: '6600' }];

  it.each([
    ['no spot at all', {}, undefined, 10],
    ['no SPY', { spx: 6605 }, 6605, 10],
    ['a SPY of 0, which must not divide', { spx: 6605, spy: 0 }, 6605, 10],
    ['a negative SPY, which is no price', { spx: 6605, spy: -5 }, 6605, 10],
    ['both spots', { spx: 6600, spy: 600 }, 6600, 11],
  ])(
    'fetchDarkPoolContext with %s clusters and formats at the expected ratio',
    async (_label, context, spxArg, ratio) => {
      process.env.UW_API_KEY = 'k';
      vi.mocked(fetchDarkPoolBlocks).mockResolvedValueOnce({
        kind: 'ok',
        data: TRADES,
      } as never);

      const result = await fetchDarkPoolContext(context, '2026-04-29');

      expect(clusterDarkPoolTrades).toHaveBeenCalledWith(TRADES, ratio);
      expect(formatDarkPoolForClaude).toHaveBeenCalledWith(
        TRADES,
        spxArg,
        ratio,
      );
      expect(result.darkPoolContext).toBe('dark-pool');
    },
  );

  it.each([
    ['no spot in the context', {}],
    ['a null spot', { spx: null }],
  ])(
    'fetchOiChangeContext with %s formats with no spot',
    async (_l, context) => {
      const rows = [{ strike: 6600 }];
      vi.mocked(getOiChangeData).mockResolvedValueOnce(rows as never);

      expect(await fetchOiChangeContext(context, '2026-04-29')).toBe(
        'oi-change',
      );

      expect(formatOiChangeForClaude).toHaveBeenCalledWith(rows, undefined);
    },
  );

  it('fetchOiChangeContext hands the spot it has to the formatter', async () => {
    const rows = [{ strike: 6600 }];
    vi.mocked(getOiChangeData).mockResolvedValueOnce(rows as never);

    await fetchOiChangeContext({ spx: 6605 }, '2026-04-29');

    expect(formatOiChangeForClaude).toHaveBeenCalledWith(rows, 6605);
  });
});

// ── fetchSimilarDaysContext / fetchRangeForecastContext text-path ─────

describe('analyze-context-fetchers — analog backends', () => {
  it('fetchSimilarDaysContext returns null when no summary is available', async () => {
    vi.mocked(fetchDaySummary).mockResolvedValueOnce(null as never);
    expect(await fetchSimilarDaysContext('2026-04-29')).toBeNull();
  });

  it('fetchSimilarDaysContext returns null when text-backend finds zero analogs', async () => {
    vi.mocked(fetchDaySummary).mockResolvedValueOnce('today summary' as never);
    vi.mocked(findSimilarDaysForSummary).mockResolvedValueOnce([]);
    expect(await fetchSimilarDaysContext('2026-04-29')).toBeNull();
  });

  it('fetchSimilarDaysContext returns formatted block on text-backend success', async () => {
    vi.mocked(fetchDaySummary).mockResolvedValueOnce('today summary' as never);
    vi.mocked(findSimilarDaysForSummary).mockResolvedValueOnce([
      {
        date: '2024-09-15',
        symbol: 'SPX',
        distance: 0.12,
        summary: 'analog day',
      },
    ] as never);
    expect(await fetchSimilarDaysContext('2026-04-29')).toBe('similar');
  });

  it('fetchRangeForecastContext returns null when no summary is available', async () => {
    vi.mocked(fetchDaySummary).mockResolvedValueOnce(null as never);
    expect(await fetchRangeForecastContext('2026-04-29')).toBeNull();
  });

  it('fetchRangeForecastContext returns formatted block on success', async () => {
    vi.mocked(fetchDaySummary).mockResolvedValueOnce('today summary' as never);
    vi.mocked(getRangeForecast).mockResolvedValueOnce({} as never);
    expect(await fetchRangeForecastContext('2026-04-29', 18)).toBe(
      'range-forecast',
    );
  });

  // ── Features-backend (DAY_ANALOG_BACKEND=features) ──────────────────

  it('features-backend returns null when no features are available', async () => {
    process.env.DAY_ANALOG_BACKEND = 'features';
    vi.mocked(fetchDaySummary).mockResolvedValueOnce('today summary' as never);
    vi.mocked(fetchDayFeatures).mockResolvedValueOnce(null as never);
    expect(await fetchSimilarDaysContext('2026-04-29')).toBeNull();
  });

  it('features-backend returns null when nearest-neighbor search yields no rows', async () => {
    process.env.DAY_ANALOG_BACKEND = 'features';
    vi.mocked(fetchDaySummary).mockResolvedValueOnce('today summary' as never);
    vi.mocked(fetchDayFeatures).mockResolvedValueOnce([0.1, 0.2, 0.3] as never);
    vi.mocked(findSimilarDaysByFeatures).mockResolvedValueOnce([]);
    expect(await fetchSimilarDaysContext('2026-04-29')).toBeNull();
  });

  it('features-backend formats neighbors with summaries from day_embeddings', async () => {
    process.env.DAY_ANALOG_BACKEND = 'features';
    vi.mocked(fetchDaySummary).mockResolvedValueOnce('today summary' as never);
    vi.mocked(fetchDayFeatures).mockResolvedValueOnce([0.1, 0.2, 0.3] as never);
    vi.mocked(findSimilarDaysByFeatures).mockResolvedValueOnce([
      { date: '2024-09-15', symbol: 'SPX', distance: 0.08 },
      { date: '2024-10-22', symbol: 'SPX', distance: 0.11 },
    ] as never);
    // The dynamic db.js import re-uses the same mocked getDb. The function
    // does `await sql\`SELECT date, summary FROM day_embeddings...\`` —
    // returning rows with date strings, mapped into the neighbor list.
    const sql = vi.fn().mockResolvedValueOnce([
      { date: '2024-09-15', summary: 'analog 1 summary' },
      { date: '2024-10-22', summary: 'analog 2 summary' },
    ]);
    vi.mocked(getDb).mockReturnValue(sql as never);
    expect(await fetchSimilarDaysContext('2026-04-29')).toBe('similar');
    expect(fetchDayFeatures).toHaveBeenCalledOnce();
    expect(formatSimilarDaysForClaude).toHaveBeenCalledWith('today summary', [
      {
        date: '2024-09-15',
        symbol: 'SPX',
        distance: 0.08,
        summary: 'analog 1 summary',
      },
      {
        date: '2024-10-22',
        symbol: 'SPX',
        distance: 0.11,
        summary: 'analog 2 summary',
      },
    ]);
  });

  it('features-backend matches a stored summary whose date comes back as a Date (the DATE column shape)', async () => {
    process.env.DAY_ANALOG_BACKEND = 'features';
    vi.mocked(fetchDaySummary).mockResolvedValueOnce('today summary' as never);
    vi.mocked(fetchDayFeatures).mockResolvedValueOnce([0.1] as never);
    vi.mocked(findSimilarDaysByFeatures).mockResolvedValueOnce([
      { date: '2024-09-15', symbol: 'SPX', distance: 0.08 },
    ] as never);
    const sql = vi
      .fn()
      .mockResolvedValueOnce([
        { date: new Date('2024-09-15T00:00:00Z'), summary: 'from a Date' },
      ]);
    vi.mocked(getDb).mockReturnValue(sql as never);

    expect(await fetchSimilarDaysContext('2026-04-29')).toBe('similar');

    expect(formatSimilarDaysForClaude).toHaveBeenCalledWith('today summary', [
      {
        date: '2024-09-15',
        symbol: 'SPX',
        distance: 0.08,
        summary: 'from a Date',
      },
    ]);
  });

  it('features-backend labels a neighbor with no stored summary by its date and symbol', async () => {
    process.env.DAY_ANALOG_BACKEND = 'features';
    vi.mocked(fetchDaySummary).mockResolvedValueOnce('today summary' as never);
    vi.mocked(fetchDayFeatures).mockResolvedValueOnce([0.1] as never);
    vi.mocked(findSimilarDaysByFeatures).mockResolvedValueOnce([
      { date: '2024-09-15', symbol: 'SPX', distance: 0.08 },
    ] as never);
    const sql = vi.fn().mockResolvedValueOnce([]);
    vi.mocked(getDb).mockReturnValue(sql as never);

    expect(await fetchSimilarDaysContext('2026-04-29')).toBe('similar');

    expect(formatSimilarDaysForClaude).toHaveBeenCalledWith('today summary', [
      {
        date: '2024-09-15',
        symbol: 'SPX',
        distance: 0.08,
        summary: '2024-09-15 SPX',
      },
    ]);
  });
});

// ── fetchMainData: 0DTE P/C premium ratio note ────────────────────────
//
// When the zero_dte_index flow data has |NCP| > 0, the fetcher appends a
// "Put/Call Premium Ratio" tail line to zeroDteIndexContext: the ratio, and
// one neutral note. It used to read a ratio above 1.5 as an intraday bottom and
// one below 0.7 as an intraday top, and told the model to raise PCS or CCS
// confidence. The 171-day re-check of 2026-11-27 found no reliable link
// between the ratio and the rest of the day's direction, so the note is the
// same on every ratio and gives no direction. Pin it at both old thresholds
// and between them, so no branch can bring a signal back.

const PC_RATIO_NOTE =
  "Tested on 171 days (2026-11-27), this ratio showed no reliable link to the rest of the day's direction; treat it as context, not a signal.";

/** The words of the old branches, none of which may come back. */
const OLD_SIGNAL_WORDS = [
  'Extreme put-side hedging',
  'Extreme call-side speculation',
  'potential intraday bottom',
  'potential intraday top',
  'Increases PCS confidence',
  'Increases CCS confidence',
  'PCS confidence',
  'CCS confidence',
  'Balanced',
  'no additional signal',
];

describe('analyze-context-fetchers — 0DTE P/C premium ratio note', () => {
  /**
   * Build a partial getFlowData mock where the 8th call (zero_dte_index)
   * resolves to the rows under test and every other call resolves to [].
   * getFlowData is called 9x inside the Promise.all (8 flow queries +
   * none for greek-flow which uses a different call). Order matches the
   * source: market_tide, market_tide_otm, spx_flow, spy_flow, qqq_flow,
   * spy_etf_tide, qqq_etf_tide, zero_dte_index, zero_dte_greek_flow.
   */
  function mockZeroDteRows(rows: Array<{ ncp: number; npp: number }>) {
    vi.mocked(getFlowData).mockImplementation(
      async (_d: string, kind: string) =>
        (kind === 'zero_dte_index' ? rows : []) as never,
    );
  }

  // Provide empty-array defaults for every other Promise.all leg so the
  // try-block doesn't throw on `undefined.length` and fall into the catch.
  beforeEach(async () => {
    const { getGreekExposure, getSpotExposures } =
      await import('../_lib/db.js');
    const {
      getStrikeExposures,
      getAllExpiryStrikeExposures,
      getNetGexHeatmap,
    } = await import('../_lib/db-strike-helpers.js');
    const { getRecentNope } = await import('../_lib/db-nope.js');
    const { getMarketInternalsToday } = await import('../_lib/db-flow.js');
    vi.mocked(getGreekExposure).mockResolvedValue([] as never);
    vi.mocked(getSpotExposures).mockResolvedValue([] as never);
    vi.mocked(getStrikeExposures).mockResolvedValue([] as never);
    vi.mocked(getAllExpiryStrikeExposures).mockResolvedValue([] as never);
    vi.mocked(getNetGexHeatmap).mockResolvedValue([] as never);
    vi.mocked(getRecentNope).mockResolvedValue([] as never);
    vi.mocked(getMarketInternalsToday).mockResolvedValue([] as never);
  });

  it('skips P/C ratio line when |NCP| is zero (guard fires)', async () => {
    mockZeroDteRows([{ ncp: 0, npp: 100 }]);
    const result = await fetchMainData(
      '2026-04-29',
      undefined,
      undefined,
      undefined,
    );
    expect(result.zeroDteIndexContext).toBe('flow');
    expect(result.zeroDteIndexContext).not.toContain('Put/Call Premium Ratio');
  });

  // The ratio |NPP| / |NCP| is rounded to 2 places. The rows are the old
  // thresholds' two sides and the middle: 0.5 and 0.69 were "call-side
  // speculation", 0.7 and 1.5 the strict boundaries, 1.51 and 2.0 "put-side
  // hedging", and 1.0 balanced.
  it.each([
    [100, 50, '0.50'],
    [100, 69, '0.69'],
    [10, 7, '0.70'],
    [100, 100, '1.00'],
    [10, 15, '1.50'],
    [100, 151, '1.51'],
    [50, 100, '2.00'],
  ])(
    'ends the ratio line with the one neutral note: NCP %s, NPP %s, ratio %s',
    async (ncp, npp, ratio) => {
      mockZeroDteRows([{ ncp, npp }]);

      const result = await fetchMainData(
        '2026-04-29',
        undefined,
        undefined,
        undefined,
      );

      expect(result.zeroDteIndexContext).toBe(
        `flow\n  0DTE Put/Call Premium Ratio: ${ratio} (|NPP|/|NCP|) — ${PC_RATIO_NOTE}`,
      );
      for (const word of OLD_SIGNAL_WORDS) {
        expect(result.zeroDteIndexContext, word).not.toContain(word);
      }
    },
  );

  it('keeps the sign out of the ratio: negative NCP and NPP give the same line', async () => {
    mockZeroDteRows([{ ncp: -50, npp: -100 }]);

    const result = await fetchMainData(
      '2026-04-29',
      undefined,
      undefined,
      undefined,
    );

    expect(result.zeroDteIndexContext).toBe(
      `flow\n  0DTE Put/Call Premium Ratio: 2.00 (|NPP|/|NCP|) — ${PC_RATIO_NOTE}`,
    );
  });

  it('skips P/C ratio block when zero_dte_index rows are empty', async () => {
    // formatFlowDataForClaude is mocked to always return 'flow' regardless
    // of input — so zeroDteIndexContext IS truthy. But rows.length === 0
    // means the guard `zeroDteIndexRows.length > 0` is false and the
    // signal is skipped.
    vi.mocked(getFlowData).mockResolvedValue([] as never);
    const result = await fetchMainData(
      '2026-04-29',
      undefined,
      undefined,
      undefined,
    );
    expect(result.zeroDteIndexContext).toBe('flow');
    expect(result.zeroDteIndexContext).not.toContain('Put/Call Premium Ratio');
  });

  it('uses .at(-1) — latest row drives the ratio when multiple exist', async () => {
    // The earlier row would give 1.00; the latest gives 2.00.
    mockZeroDteRows([
      { ncp: 100, npp: 100 }, // 1.00
      { ncp: 50, npp: 100 }, // 2.00
    ]);
    const result = await fetchMainData(
      '2026-04-29',
      undefined,
      undefined,
      undefined,
    );
    expect(result.zeroDteIndexContext).toContain(
      'Put/Call Premium Ratio: 2.00',
    );
    expect(result.zeroDteIndexContext).not.toContain('Ratio: 1.00');
    expect(result.zeroDteIndexContext).toContain(PC_RATIO_NOTE);
  });
});

// ── fetchDirectionalChainContext: 14DTE 50Δ strike picker (lines 685-715)
//
// The picker iterates Object.keys(expMap), parses DTE out of "YYYY-MM-DD:N"
// keys, picks the expiry closest to 14 DTE, then filters contracts to
// |delta| ∈ [0.4, 0.65] and sorts ascending by strikePrice. These tests
// drive the picker via the public fetchDirectionalChainContext entry —
// schwabFetch is mocked so we can hand in synthetic expiry maps and
// verify selection without crossing a real network boundary.

describe('analyze-context-fetchers — 14DTE 50Δ chain picker', () => {
  // NCP=100, NPP=50 → NCP > NPP → flowDirection 'bullish' → uses callExpDateMap.
  function setupBullishFlow() {
    return { ncp: 100, npp: 50 };
  }

  function makeContract(
    strike: number,
    delta: number,
    overrides: Partial<SchwabContractShape> = {},
  ): SchwabContractShape {
    return {
      strikePrice: strike,
      bid: 5,
      ask: 6,
      delta,
      volatility: 20,
      totalVolume: 100,
      openInterest: 1000,
      daysToExpiration: 14,
      symbol: `SPXW_${strike}`,
      ...overrides,
    };
  }

  interface SchwabContractShape {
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

  it('returns null when expMap is empty', async () => {
    const { ncp, npp } = setupBullishFlow();
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: {
        underlying: { last: 6600 },
        callExpDateMap: {},
        putExpDateMap: {},
      },
    } as never);
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      ncp,
      npp,
    );
    expect(result).toBeNull();
  });

  it('picks single expiration when only one exists at exactly 14 DTE', async () => {
    const { ncp, npp } = setupBullishFlow();
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: {
        underlying: { last: 6600 },
        callExpDateMap: {
          '2026-05-13:14': {
            '6600.0': [makeContract(6600, 0.5)],
          },
        },
        putExpDateMap: {},
      },
    } as never);
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      ncp,
      npp,
    );
    expect(result).toContain('14 DTE SPX Call');
    expect(result).toContain('2026-05-13');
    expect(result).toContain('6600');
  });

  it('picks the expiration with smallest |dte - 14| when multiple exist', async () => {
    const { ncp, npp } = setupBullishFlow();
    // 10 DTE → diff 4; 18 DTE → diff 4 — first-seen wins (10 DTE).
    // 12 DTE → diff 2 should beat both 10 and 18.
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: {
        underlying: { last: 6600 },
        callExpDateMap: {
          '2026-05-09:10': {
            '6600.0': [makeContract(6600, 0.5)],
          },
          '2026-05-11:12': {
            '6605.0': [makeContract(6605, 0.5)],
          },
          '2026-05-17:18': {
            '6610.0': [makeContract(6610, 0.5)],
          },
        },
        putExpDateMap: {},
      },
    } as never);
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      ncp,
      npp,
    );
    expect(result).toContain('12 DTE');
    expect(result).toContain('2026-05-11');
    // The closer expiry's strike is in the output; the others are NOT.
    expect(result).toContain('6605');
    expect(result).not.toContain('6610C');
  });

  it('returns null when every contract is filtered out by delta range', async () => {
    const { ncp, npp } = setupBullishFlow();
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: {
        underlying: { last: 6600 },
        callExpDateMap: {
          '2026-05-13:14': {
            '6500.0': [makeContract(6500, 0.85)], // >0.65 — filtered
            '6700.0': [makeContract(6700, 0.2)], // <0.4 — filtered
          },
        },
        putExpDateMap: {},
      },
    } as never);
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      ncp,
      npp,
    );
    expect(result).toBeNull();
  });

  it('keeps only |delta| ∈ [0.4, 0.65] and sorts ascending by strikePrice', async () => {
    const { ncp, npp } = setupBullishFlow();
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: {
        underlying: { last: 6600 },
        callExpDateMap: {
          '2026-05-13:14': {
            '6500.0': [makeContract(6500, 0.85)], // dropped (>0.65)
            '6580.0': [makeContract(6580, 0.6)], // kept
            '6600.0': [makeContract(6600, 0.5)], // kept
            '6620.0': [makeContract(6620, 0.4)], // kept (boundary)
            '6700.0': [makeContract(6700, 0.2)], // dropped (<0.4)
          },
        },
        putExpDateMap: {},
      },
    } as never);
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      ncp,
      npp,
    );
    expect(result).not.toBeNull();
    const text = result!;
    // Kept strikes appear; dropped strikes do not.
    expect(text).toContain('6580C');
    expect(text).toContain('6600C');
    expect(text).toContain('6620C');
    expect(text).not.toContain('6500C');
    expect(text).not.toContain('6700C');
    // Ascending order: 6580 before 6600 before 6620
    const idx6580 = text.indexOf('6580C');
    const idx6600 = text.indexOf('6600C');
    const idx6620 = text.indexOf('6620C');
    expect(idx6580).toBeLessThan(idx6600);
    expect(idx6600).toBeLessThan(idx6620);
  });

  it('returns formatted block for a single eligible contract with correct DTE/expDate split', async () => {
    const { ncp, npp } = setupBullishFlow();
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: {
        underlying: { last: 6600 },
        callExpDateMap: {
          '2026-05-13:14': {
            '6600.0': [
              makeContract(6600, 0.5, {
                bid: 12.5,
                ask: 13.5,
                volatility: 22.4,
                openInterest: 1234,
                totalVolume: 5678,
              }),
            ],
          },
        },
        putExpDateMap: {},
      },
    } as never);
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      ncp,
      npp,
    );
    expect(result).not.toBeNull();
    expect(result).toContain(
      '## 14 DTE SPX Call Chain (2026-05-13 expiry, 40-65Δ range)',
    );
    expect(result).toContain(
      'Flow direction: BULLISH (Market Tide NCP vs NPP).',
    );
    expect(result).toContain('6600C');
    expect(result).toContain('Bid $12.50');
    expect(result).toContain('Ask $13.50');
    expect(result).toContain('Mid $13.00');
    expect(result).toContain('Δ 0.50');
    expect(result).toContain('IV 22.4%');
    // OI 1234 → "1.2K"; Vol 5678 → "5.7K"
    expect(result).toContain('OI 1.2K');
    expect(result).toContain('Vol 5.7K');
  });

  it('skips a strike whose contract list is empty and keeps the next one', async () => {
    const { ncp, npp } = setupBullishFlow();
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: {
        underlying: { last: 6600 },
        callExpDateMap: {
          '2026-05-13:14': {
            '7000.0': [],
            '7010.0': [makeContract(7010, 0.5)],
          },
        },
        putExpDateMap: {},
      },
    } as never);
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      ncp,
      npp,
    );
    expect(result).toContain('7010C');
    expect(result).not.toContain('7000C');
  });

  it('reads bearish flow (NCP below NPP) as a Put chain from putExpDateMap', async () => {
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      data: {
        underlying: { last: 6600 },
        callExpDateMap: {
          '2026-05-13:14': { '6600.0': [makeContract(6600, 0.5)] },
        },
        putExpDateMap: {
          '2026-05-13:14': { '6590.0': [makeContract(6590, -0.5)] },
        },
      },
    } as never);
    const result = await fetchDirectionalChainContext(
      'midday',
      { isBacktest: false },
      10,
      20,
    );
    expect(vi.mocked(schwabFetch).mock.calls[0]![0]).toContain(
      'contractType=PUT',
    );
    expect(result).toContain('## 14 DTE SPX Put Chain');
    expect(result).toContain('Flow direction: BEARISH');
    expect(result).toContain('Showing puts only.');
    expect(result).toContain('6590P');
    expect(result).not.toContain('6600C');
  });

  // Owner decision 2026-12-06 (G01-S1): a Schwab expiry key with no readable
  // ":<dte>" suffix used to read as 0 DTE, could win as the "14 DTE" chain and
  // printed "## undefined DTE SPX Call Chain" into the analyze prompt. Such a
  // key is skipped with a warning.
  describe.each([
    ['has no :dte suffix', '2026-12-18'],
    ['has an empty :dte suffix', '2026-12-18:'],
    ['has a non-numeric :dte suffix', '2026-12-18:soon'],
  ])('an expiry key that %s', (_label, badKey) => {
    it('is skipped, so it alone gives no chain', async () => {
      const { ncp, npp } = setupBullishFlow();
      vi.mocked(schwabFetch).mockResolvedValueOnce({
        ok: true,
        data: {
          underlying: { last: 6600 },
          callExpDateMap: {
            [badKey]: { '7010.0': [makeContract(7010, 0.5)] },
          },
          putExpDateMap: {},
        },
      } as never);
      const result = await fetchDirectionalChainContext(
        'midday',
        { isBacktest: false },
        ncp,
        npp,
      );
      expect(result).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        { key: badKey },
        'Schwab chain expiry key has no readable DTE: skipped',
      );
    });

    it('does not beat a readable key, and never prints "undefined"', async () => {
      const { ncp, npp } = setupBullishFlow();
      vi.mocked(schwabFetch).mockResolvedValueOnce({
        ok: true,
        data: {
          underlying: { last: 6600 },
          callExpDateMap: {
            [badKey]: { '7010.0': [makeContract(7010, 0.5)] },
            '2026-05-01:30': { '6600.0': [makeContract(6600, 0.5)] },
          },
          putExpDateMap: {},
        },
      } as never);
      const result = await fetchDirectionalChainContext(
        'midday',
        { isBacktest: false },
        ncp,
        npp,
      );
      expect(result).toContain('## 30 DTE SPX Call Chain (2026-05-01 expiry');
      expect(result).toContain('6600C');
      expect(result).not.toContain('7010C');
      expect(result).not.toContain('undefined');
    });
  });
});

// ── fetchMainData: market internals ───────────────────────────────────
//
// The internals table is filled after the close (api/cron/fetch-market-
// internals.ts, spec live-data-integrity-2026-11-06 P0.5), so an in-session
// analysis finds no row for today. The block must then be absent, not a
// reading of zero: the prompt answers "NOT PROVIDED" for a missing block, and
// "$ADD: 0" would read as a real, flat market.

describe('analyze-context-fetchers — market internals', () => {
  beforeEach(async () => {
    const { getGreekExposure, getSpotExposures } =
      await import('../_lib/db.js');
    const {
      getStrikeExposures,
      getAllExpiryStrikeExposures,
      getNetGexHeatmap,
    } = await import('../_lib/db-strike-helpers.js');
    const { getRecentNope } = await import('../_lib/db-nope.js');
    vi.mocked(getFlowData).mockResolvedValue([] as never);
    vi.mocked(getGreekExposure).mockResolvedValue([] as never);
    vi.mocked(getSpotExposures).mockResolvedValue([] as never);
    vi.mocked(getStrikeExposures).mockResolvedValue([] as never);
    vi.mocked(getAllExpiryStrikeExposures).mockResolvedValue([] as never);
    vi.mocked(getNetGexHeatmap).mockResolvedValue([] as never);
    vi.mocked(getRecentNope).mockResolvedValue([] as never);
  });

  it('has no internals block and does not call the formatter when no row is stored for the day', async () => {
    const { getMarketInternalsToday } = await import('../_lib/db-flow.js');
    vi.mocked(getMarketInternalsToday).mockResolvedValue([] as never);

    const result = await fetchMainData(
      '2026-11-06',
      undefined,
      undefined,
      undefined,
    );

    expect(getMarketInternalsToday).toHaveBeenCalledWith('2026-11-06');
    expect(result.marketInternalsContext).toBeNull();
    expect(formatMarketInternalsForClaude).not.toHaveBeenCalled();
  });

  it('formats the settled rows when they are there (a past date)', async () => {
    const { getMarketInternalsToday } = await import('../_lib/db-flow.js');
    const bars = [
      {
        ts: '2026-11-05T14:30:00.000Z',
        symbol: '$ADD' as const,
        open: 200,
        high: 300,
        low: 100,
        close: 250,
      },
    ];
    vi.mocked(getMarketInternalsToday).mockResolvedValue(bars as never);

    const result = await fetchMainData(
      '2026-11-05',
      undefined,
      undefined,
      undefined,
    );

    expect(formatMarketInternalsForClaude).toHaveBeenCalledWith(bars);
    expect(result.marketInternalsContext).toBe('internals');
  });
});

// ── fetchMainData: the Net GEX heatmap's snapshot time ────────────────
//
// The block's heading prints the time of the snapshot the rows came from, so a
// review or replay (asOf set) reads the entry time's snapshot as such. The
// heatmap formatter is mocked in this file, so one test takes the real one.

describe('analyze-context-fetchers — Net GEX heatmap snapshot time', () => {
  beforeEach(async () => {
    const { getGreekExposure, getSpotExposures } =
      await import('../_lib/db.js');
    const { getAllExpiryStrikeExposures } =
      await import('../_lib/db-strike-helpers.js');
    const { getRecentNope } = await import('../_lib/db-nope.js');
    const { getMarketInternalsToday } = await import('../_lib/db-flow.js');
    vi.mocked(getFlowData).mockResolvedValue([] as never);
    vi.mocked(getGreekExposure).mockResolvedValue([] as never);
    vi.mocked(getSpotExposures).mockResolvedValue([] as never);
    vi.mocked(getStrikeExposures).mockResolvedValue([] as never);
    vi.mocked(getAllExpiryStrikeExposures).mockResolvedValue([] as never);
    vi.mocked(getNetGexHeatmap).mockResolvedValue([] as never);
    vi.mocked(getRecentNope).mockResolvedValue([] as never);
    vi.mocked(getMarketInternalsToday).mockResolvedValue([] as never);
  });

  it('carries the snapshot time, in CT, in the heatmap context', async () => {
    const { formatNetGexHeatmapForClaude: realFormatter } =
      await vi.importActual<typeof import('../_lib/db-strike-formatters.js')>(
        '../_lib/db-strike-formatters.js',
      );
    const asOf = '2026-04-10T15:19:00.000Z';
    const row: NetGexRow = {
      strike: 6800,
      callGex: 5_000_000_000,
      putGex: -2_000_000_000,
      netGex: 3_000_000_000,
      absGex: 7_000_000_000,
      callGexFraction: 5 / 7,
      netDelta: 1_200_000,
      netCharm: 40_000,
      timestamp: '2026-04-10T15:15:00.000Z',
    };
    vi.mocked(getNetGexHeatmap).mockResolvedValueOnce([row]);
    vi.mocked(formatNetGexHeatmapForClaude).mockImplementationOnce(
      realFormatter,
    );

    const result = await fetchMainData(
      '2026-04-10',
      asOf,
      undefined,
      undefined,
    );

    expect(getNetGexHeatmap).toHaveBeenCalledWith('2026-04-10', asOf);
    expect(result.netGexHeatmapContext).toContain(
      'SPX 0DTE Net GEX Heatmap (live spot — latest intraday snapshot, 10:15 CT):',
    );
  });
});

// ── fetchPrevSessionContext: the previous session and the implied move ─
//
// One bounded as-of read: the newest 30 rows strictly before D, so a back-dated
// analysis can't see its own day. P1 and P2 are still exact-date lookups in
// those rows, with no fallback to an older row: a gap in `outcomes` (a lapsed
// Schwab login, say) must not show an older day as "yesterday". The formatter
// is mocked in this file, so these tests pin what the fetcher passes to it.

describe('analyze-context-fetchers — previous session (outcomes)', () => {
  // The driver returns NUMERIC as a string, DATE as a Date, INTEGER as a number.
  const row1125 = {
    date: new Date('2026-11-25T00:00:00.000Z'),
    settlement: '7182.73',
    day_high: '7199.31',
    day_low: '6970.11',
    day_range_pts: 229,
    vix_close: '28.29',
  };
  const row1124 = {
    date: new Date('2026-11-24T00:00:00.000Z'),
    settlement: '7202.45',
    day_high: '7230.00',
    day_low: '7100.10',
    day_range_pts: 130,
    vix_close: '26.36',
  };
  const parsed1125 = {
    settlement: 7182.73,
    day_high: 7199.31,
    day_low: 6970.11,
    day_range_pts: 229,
    vix_close: 28.29,
  };
  const parsed1124 = {
    settlement: 7202.45,
    day_high: 7230,
    day_low: 7100.1,
    day_range_pts: 130,
    vix_close: 26.36,
  };

  /** A sql mock that answers its one query with `rows`. */
  const answerWith = (rows: unknown) => {
    const sql = vi.fn().mockResolvedValueOnce(rows);
    vi.mocked(getDb).mockReturnValue(sql as never);
    return sql;
  };

  it('reads RECENT_ROWS rows strictly before D, newest first, in one query', async () => {
    const sql = answerWith([row1125, row1124]);

    await fetchPrevSessionContext('2026-11-27');

    expect(sql).toHaveBeenCalledOnce();
    const [strings, ...params] = sql.mock.calls[0] as [string[], ...string[]];
    // Bound by D and by the row cap the formatter's window needs: P1 and P2
    // are found among the rows, not queried. The cap is a bound parameter, so
    // it cannot drift from the formatter's constant.
    expect(params).toEqual(['2026-11-27', RECENT_ROWS]);
    const text = strings.join('?');
    expect(text).toMatch(/FROM outcomes/);
    expect(text).toMatch(/WHERE date < \?/);
    expect(text).toMatch(/ORDER BY date DESC/);
    expect(text).toMatch(/LIMIT \?/);
    // Never a bound that could reach D itself or later.
    expect(text).not.toMatch(/date\s*(>=|<=|>)/);
  });

  it.each([
    ['P1 row first', [row1125, row1124]],
    ['P2 row first', [row1124, row1125]],
  ])(
    'matches rows to P1 and P2 by date, not by position: %s',
    async (_label, rows) => {
      answerWith(rows);

      const out = await fetchPrevSessionContext('2026-11-27');

      expect(out).toBe('prev-session');
      expect(formatPrevSessionForClaude).toHaveBeenCalledOnce();
      // 11-26 was closed, so D = 11-27 has P1 = 11-25 and P2 = 11-24.
      expect(formatPrevSessionForClaude).toHaveBeenCalledWith({
        analysisDate: '2026-11-27',
        p1Date: '2026-11-25',
        p2Date: '2026-11-24',
        p1: parsed1125,
        p2: parsed1124,
        recent: new Map([
          ['2026-11-25', parsed1125],
          ['2026-11-24', parsed1124],
        ]),
      });
    },
  );

  it('hands the formatter every row it read, keyed by date, not just P1 and P2', async () => {
    const older = {
      ...row1124,
      date: new Date('2026-11-21T00:00:00.000Z'),
      settlement: '7100.00',
    };
    answerWith([row1125, row1124, older]);

    await fetchPrevSessionContext('2026-11-27');

    const input = vi.mocked(formatPrevSessionForClaude).mock.calls[0]![0];
    expect([...input.recent.keys()]).toEqual([
      '2026-11-25',
      '2026-11-24',
      '2026-11-21',
    ]);
    expect(input.recent.get('2026-11-21')).toMatchObject({ settlement: 7100 });
    // P2 is still the exact day before P1, not the next row down the list.
    expect(input.p2).toEqual(parsed1124);
  });

  it('reads a DATE that arrives as a plain string as well as a Date', async () => {
    answerWith([
      { ...row1125, date: '2026-11-25' },
      { ...row1124, date: '2026-11-24T00:00:00.000Z' },
    ]);

    await fetchPrevSessionContext('2026-11-27');

    expect(formatPrevSessionForClaude).toHaveBeenCalledWith(
      expect.objectContaining({ p1: parsed1125, p2: parsed1124 }),
    );
  });

  it('passes a null P2 when only the P1 row exists', async () => {
    answerWith([row1125]);

    const out = await fetchPrevSessionContext('2026-11-27');

    expect(out).toBe('prev-session');
    expect(formatPrevSessionForClaude).toHaveBeenCalledWith(
      expect.objectContaining({ p1: parsed1125, p2: null }),
    );
  });

  it('passes a null P2, not an older day, when the row for the day before P1 is missing', async () => {
    // 11-24 has no row, but 11-21 does: P2 must not slide down to it.
    const older = { ...row1124, date: new Date('2026-11-21T00:00:00.000Z') };
    answerWith([row1125, older]);

    await fetchPrevSessionContext('2026-11-27');

    expect(formatPrevSessionForClaude).toHaveBeenCalledWith(
      expect.objectContaining({ p1: parsed1125, p2: null }),
    );
  });

  it.each([
    ['no rows at all', []],
    ['only the P2 row', [row1124]],
    [
      // A row for an older day is not "yesterday": no fallback.
      'only an older day',
      [{ ...row1124, date: new Date('2026-11-21T00:00:00.000Z') }],
    ],
  ])(
    'returns null and formats nothing when P1 has no row: %s',
    async (_l, rows) => {
      answerWith(rows);

      expect(await fetchPrevSessionContext('2026-11-27')).toBeNull();
      expect(formatPrevSessionForClaude).not.toHaveBeenCalled();
    },
  );

  it('turns NULL and unparseable columns into null, and keeps the row', async () => {
    answerWith([
      {
        ...row1125,
        settlement: null,
        day_high: 'n/a',
        day_range_pts: null,
        vix_close: '',
      },
    ]);

    await fetchPrevSessionContext('2026-11-27');

    expect(formatPrevSessionForClaude).toHaveBeenCalledWith(
      expect.objectContaining({
        p1: {
          settlement: null,
          day_high: null,
          day_low: 6970.11,
          day_range_pts: null,
          vix_close: null,
        },
      }),
    );
  });

  it('returns null and reports a DB reject by name', async () => {
    const failure = new Error('pool exhausted');
    const sql = vi.fn().mockRejectedValueOnce(failure);
    vi.mocked(getDb).mockReturnValue(sql as never);

    expect(await fetchPrevSessionContext('2026-11-27')).toBeNull();

    expect(Sentry.captureException).toHaveBeenCalledOnce();
    expect(Sentry.captureException).toHaveBeenCalledWith(failure);
    expect(metrics.increment).toHaveBeenCalledWith(
      'analyze_context.prev_session_error',
    );
    expect(formatPrevSessionForClaude).not.toHaveBeenCalled();
  });

  it.each(['', '2026-13-40', 'not-a-date', '2026-11-27T10:00:00'])(
    'returns null without throwing, and without a query, for the date %j',
    async (bad) => {
      const sql = answerWith([row1125, row1124]);

      await expect(fetchPrevSessionContext(bad)).resolves.toBeNull();

      // priorTradingDay throws on it; that is caught inside the fetcher.
      expect(sql).not.toHaveBeenCalled();
      expect(Sentry.captureException).toHaveBeenCalledOnce();
      expect(formatPrevSessionForClaude).not.toHaveBeenCalled();
    },
  );
});

// ── The stored cone: the pre-market read, and zero-gamma's fraction (off) ─
//
// compute-cone stores the day's cone at about 08:32 CT. fetchPreMarketContext
// reads it as of the entry time, so a backtest at 08:15 CT is not handed a cone
// that did not exist yet. The comparison `calc_time <= asOf` is SQL, and
// cone-levels-pglite.test.ts runs it; the pre-market tests pin what the
// fetcher hands the reader and what it does with the answer.
//
// fetchMainData does NOT read the stored cone. Zero-gamma's cone fraction stays
// null in production until a study tests the 0.5 and 1.0 cut-offs in
// analyze-prompts.ts (owner decision, 2026-12-02): those rules have never fired,
// and turning them on changes sizing and stop advice. Its half-width comes only
// from a cone the caller sends, which src/ never does.

describe('analyze-context-fetchers — the stored cone', () => {
  /** 2026-11-27, K 7265, C 24.90, P 25.75: the full-width cone, 2 x 50.65. */
  const CONE_ROW = {
    cone_upper: '7315.65',
    cone_lower: '7214.35',
    cone_width: '101.30',
    asymmetry_pts: '0.85',
    spot_at_calc: '7264.40',
  };
  /** 08:32 CT on 2026-11-27, as an entry-time cutoff (its :59 second). */
  const ASOF = '2026-11-27T14:32:59.000Z';
  const STRIKES = [
    { strike: 7240, netGamma: 1, price: 7264.4 },
    { strike: 7280, netGamma: -1, price: 7264.4 },
  ];

  /** A sql mock that answers the cone_levels read with `rows`, then nothing. */
  function coneSql(rows: unknown[]) {
    const sql = vi.fn().mockResolvedValueOnce(rows).mockResolvedValue([]);
    vi.mocked(getDb).mockReturnValue(sql as never);
    return sql;
  }

  /** The values bound into call `i` of a sql mock, in placeholder order. */
  const boundValues = (sql: ReturnType<typeof vi.fn>, i = 0): unknown[] =>
    sql.mock.calls[i]!.slice(1);

  /** The third argument of the one `analyzeZeroGamma` call: the half-width. */
  const halfWidthGiven = (): unknown =>
    vi.mocked(analyzeZeroGamma).mock.calls[0]![2];

  describe('fetchMainData, zero-gamma cone fraction: off', () => {
    beforeEach(async () => {
      const { getGreekExposure, getSpotExposures } =
        await import('../_lib/db.js');
      const { getAllExpiryStrikeExposures, getNetGexHeatmap } =
        await import('../_lib/db-strike-helpers.js');
      const { getRecentNope } = await import('../_lib/db-nope.js');
      const { getMarketInternalsToday } = await import('../_lib/db-flow.js');
      vi.mocked(getFlowData).mockResolvedValue([] as never);
      vi.mocked(getGreekExposure).mockResolvedValue([] as never);
      vi.mocked(getSpotExposures).mockResolvedValue([] as never);
      vi.mocked(getStrikeExposures).mockResolvedValue(STRIKES as never);
      vi.mocked(getAllExpiryStrikeExposures).mockResolvedValue([] as never);
      vi.mocked(getNetGexHeatmap).mockResolvedValue([] as never);
      vi.mocked(getRecentNope).mockResolvedValue([] as never);
      vi.mocked(getMarketInternalsToday).mockResolvedValue([] as never);
    });

    it('makes no cone_levels read, though a cone is stored for the day', async () => {
      const sql = coneSql([CONE_ROW]);

      await fetchMainData('2026-11-27', ASOF, undefined, undefined);

      // It ran to the zero-gamma step (so this is not an early return), and no
      // query reached the database.
      expect(analyzeZeroGamma).toHaveBeenCalledOnce();
      expect(sql).not.toHaveBeenCalled();
    });

    it('gives zero-gamma no half-width when the caller sent no cone, and still builds its block', async () => {
      // A stored cone is there to be found, and is not found.
      coneSql([CONE_ROW]);

      const result = await fetchMainData(
        '2026-11-27',
        ASOF,
        undefined,
        undefined,
      );

      expect(analyzeZeroGamma).toHaveBeenCalledOnce();
      expect(vi.mocked(analyzeZeroGamma).mock.calls[0]![0]).toEqual([
        { strike: 7240, netGamma: 1 },
        { strike: 7280, netGamma: -1 },
      ]);
      expect(vi.mocked(analyzeZeroGamma).mock.calls[0]![1]).toBe(7264.4);
      expect(halfWidthGiven()).toBeNull();
      expect(result.zeroGammaContext).toBe('zero-gamma-block');
    });

    it('feeds zero-gamma half the width of a cone the caller sent', async () => {
      const sql = coneSql([CONE_ROW]);

      await fetchMainData('2026-11-27', ASOF, 7330, 7230);

      // The sent cone, (7330 - 7230) / 2, and not the stored 50.65.
      expect(halfWidthGiven()).toBe(50);
      expect(sql).not.toHaveBeenCalled();
    });

    it.each([
      ['an upper bound only', 7330, undefined],
      ['a lower bound only', undefined, 7230],
    ])(
      'takes %s for no cone, and gives zero-gamma no half-width',
      async (_label, upper, lower) => {
        coneSql([CONE_ROW]);

        await fetchMainData('2026-11-27', ASOF, upper, lower);

        expect(halfWidthGiven()).toBeNull();
      },
    );
  });

  describe('fetchPreMarketContext', () => {
    it('reads the stored cone as of the entry time, and passes its bounds on', async () => {
      const sql = coneSql([CONE_ROW]);

      const result = await fetchPreMarketContext(
        '2026-11-27',
        undefined,
        undefined,
        ASOF,
      );

      expect(result.straddleConeUpper).toBe(7315.65);
      expect(result.straddleConeLower).toBe(7214.35);
      const values = boundValues(sql);
      expect(values).toContain('2026-11-27');
      expect(values).toContain(ASOF);
    });

    it('binds no cutoff when there is no entry time', async () => {
      const sql = coneSql([CONE_ROW]);

      await fetchPreMarketContext(
        '2026-11-27',
        undefined,
        undefined,
        undefined,
      );

      expect(boundValues(sql)).toContain(null);
    });

    it('keeps a bound the client sent over the stored one', async () => {
      coneSql([CONE_ROW]);

      const result = await fetchPreMarketContext(
        '2026-11-27',
        6610,
        6600,
        ASOF,
      );

      expect(result.straddleConeUpper).toBe(6610);
      expect(result.straddleConeLower).toBe(6600);
    });

    it('fills only the bound the client did not send from the stored cone', async () => {
      coneSql([CONE_ROW]);

      const upperSent = await fetchPreMarketContext(
        '2026-11-27',
        6610,
        undefined,
        ASOF,
      );
      coneSql([CONE_ROW]);
      const lowerSent = await fetchPreMarketContext(
        '2026-11-27',
        undefined,
        6600,
        ASOF,
      );

      expect(upperSent.straddleConeUpper).toBe(6610);
      expect(upperSent.straddleConeLower).toBe(7214.35);
      expect(lowerSent.straddleConeUpper).toBe(7315.65);
      expect(lowerSent.straddleConeLower).toBe(6600);
    });

    it('takes no bound from a stored value that is not a number', async () => {
      // NUMERIC can hold NaN; the driver hands it over as the text 'NaN'.
      coneSql([{ ...CONE_ROW, cone_upper: 'NaN' }]);

      const result = await fetchPreMarketContext(
        '2026-11-27',
        undefined,
        undefined,
        ASOF,
      );

      expect(result.straddleConeUpper).toBeUndefined();
      // The other bound is judged alone, and is good.
      expect(result.straddleConeLower).toBe(7214.35);
    });

    it('has no cone when none is stored for the date as of then', async () => {
      // 08:15 CT: before the 08:32 calc. The SQL answers no row; the test is
      // that the cutoff was handed to the query, so it cannot pass if asOf is
      // dropped on the way.
      const asOf = '2026-11-27T14:15:59.000Z';
      const sql = coneSql([]);

      const result = await fetchPreMarketContext(
        '2026-11-27',
        undefined,
        undefined,
        asOf,
      );

      expect(boundValues(sql)).toContain(asOf);
      expect(result.straddleConeUpper).toBeUndefined();
      expect(result.straddleConeLower).toBeUndefined();
    });
  });

  describe('fetchPreMarketContext, the 8:30 CT bars', () => {
    const PM_ROW = {
      globexHigh: 5710,
      globexLow: 5690,
      globexClose: 5700,
      globexVwap: 5701,
      savedAt: '2026-11-27T13:00:00.000Z',
    };
    const FIRST_MINUTE = { spx830: 6605, es830: 6615.5 };
    const NO_BARS = { spx830: null, es830: null };

    /** No stored cone, then the day's pre_market_data row. */
    function pmSql(pmRows: unknown[] = [{ pre_market_data: PM_ROW }]) {
      const sql = vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(pmRows);
      vi.mocked(getDb).mockReturnValue(sql as never);
      return sql;
    }

    const passthrough = <T>(fn: () => Promise<T>): Promise<T> => fn();

    beforeEach(() => {
      // clearAllMocks keeps implementations, so each test starts from this.
      vi.mocked(readFirstMinute).mockReset();
      vi.mocked(readFirstMinute).mockResolvedValue(FIRST_MINUTE);
      vi.mocked(withDbRetry).mockImplementation(passthrough);
    });

    it('runs the 8:30 read through withDbRetry with 2 retries and a 10 s attempt bound', async () => {
      pmSql();
      // Which withDbRetry calls ran the 8:30 read, and with what bounds: the
      // pre-market read beside it is wrapped too, so the call is told apart by
      // what its function did.
      const wrapped: Array<{ retries: unknown; timeoutMs: unknown }> = [];
      vi.mocked(withDbRetry).mockImplementation((async (
        fn: () => Promise<unknown>,
        retries?: number,
        timeoutMs?: number,
      ) => {
        const before = vi.mocked(readFirstMinute).mock.calls.length;
        const result = await fn();
        if (vi.mocked(readFirstMinute).mock.calls.length > before) {
          wrapped.push({ retries, timeoutMs });
        }
        return result;
      }) as typeof withDbRetry);

      await fetchPreMarketContext(
        '2026-11-27',
        undefined,
        undefined,
        undefined,
      );

      expect(wrapped).toEqual([{ retries: 2, timeoutMs: 10_000 }]);
    });

    it('reads the 8:30 bars on the same database handle, for the date, and returns them with the row', async () => {
      const sql = pmSql();

      const result = await fetchPreMarketContext(
        '2026-11-27',
        undefined,
        undefined,
        undefined,
      );

      expect(readFirstMinute).toHaveBeenCalledOnce();
      expect(readFirstMinute).toHaveBeenCalledWith(
        sql,
        '2026-11-27',
        undefined,
      );
      expect(result.firstMinute).toEqual(FIRST_MINUTE);
      expect(result.preMarketRow).toEqual(PM_ROW);
    });

    it('hands the entry time to the 8:30 read as a Date, so a backtest sees no bar that had not closed', async () => {
      const sql = pmSql();

      await fetchPreMarketContext('2026-11-27', undefined, undefined, ASOF);

      expect(readFirstMinute).toHaveBeenCalledWith(
        sql,
        '2026-11-27',
        new Date(ASOF),
      );
    });

    it('takes the prints the 8:30 read answers, one missing included', async () => {
      pmSql();
      vi.mocked(readFirstMinute).mockResolvedValue({
        spx830: null,
        es830: 6615.5,
      });

      const result = await fetchPreMarketContext(
        '2026-11-27',
        undefined,
        undefined,
        undefined,
      );

      expect(result.firstMinute).toEqual({ spx830: null, es830: 6615.5 });
    });

    it.each([
      ['no row', []],
      ['a row with a null payload', [{ pre_market_data: null }]],
    ])(
      'makes no 8:30 read, and hands back no prints, with %s',
      async (_label, pmRows) => {
        pmSql(pmRows);

        const result = await fetchPreMarketContext(
          '2026-11-27',
          undefined,
          undefined,
          undefined,
        );

        expect(readFirstMinute).not.toHaveBeenCalled();
        expect(result.preMarketRow).toBeNull();
        expect(result.firstMinute).toEqual(NO_BARS);
      },
    );

    it('logs and captures a rejected 8:30 read, keeps the pre-market row, and hands back no prints', async () => {
      pmSql();
      const failure = new Error('futures_bars boom');
      vi.mocked(readFirstMinute).mockRejectedValue(failure);

      const result = await fetchPreMarketContext(
        '2026-11-27',
        6610,
        6600,
        undefined,
      );

      expect(logger.error).toHaveBeenCalledWith(
        { err: failure },
        'Failed to read the 8:30 CT ES and SPX bars',
      );
      expect(Sentry.captureException).toHaveBeenCalledWith(failure);
      expect(result.preMarketRow).toEqual(PM_ROW);
      expect(result.firstMinute).toEqual(NO_BARS);
      // The cone the client sent still comes through.
      expect(result.straddleConeUpper).toBe(6610);
      expect(result.straddleConeLower).toBe(6600);
    });

    it('does not report the pre-market read as failed when only the 8:30 read fails', async () => {
      pmSql();
      vi.mocked(readFirstMinute).mockRejectedValue(new Error('boom'));

      await fetchPreMarketContext(
        '2026-11-27',
        undefined,
        undefined,
        undefined,
      );

      expect(logger.error).toHaveBeenCalledOnce();
      expect(logger.error).not.toHaveBeenCalledWith(
        expect.anything(),
        'Failed to fetch pre-market data',
      );
      expect(Sentry.captureException).toHaveBeenCalledOnce();
    });
  });
});

// ── getDb mock isolation ───────────────────────────────────────────────
//
// Most tests here point getDb at a sql mock of their own with mockReturnValue,
// and vi.clearAllMocks keeps that. The file-level beforeEach puts the module
// default back; this ordered pair proves it does (the second test fails if the
// first one's mock leaks into it).

describe('analyze-context-fetchers — getDb mock isolation', () => {
  const marker = vi.fn();

  it('lets a test point getDb at its own sql mock', () => {
    vi.mocked(getDb).mockReturnValue(marker as never);

    expect(getDb()).toBe(marker);
  });

  it('gives the next test the module default again, not that mock', () => {
    expect(getDb()).not.toBe(marker);
  });
});
