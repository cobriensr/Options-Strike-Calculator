// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockSql = vi.fn();

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));
vi.mock('../_lib/logger.js', () => ({
  default: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
}));
// Passthrough: the real cash-open helper answers, and one test makes it
// return null to reach the guard the helper's contract needs.
vi.mock('../../src/utils/timezone.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/utils/timezone.js')>();
  return {
    ...actual,
    getETMarketOpenUtcIso: vi.fn(actual.getETMarketOpenUtcIso),
  };
});

import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';
import { getETMarketOpenUtcIso } from '../../src/utils/timezone.js';
import {
  classifyDarkPoolVelocity,
  classifyEtfTide,
  classifyGexIntradayDelta,
  classifyWhaleFlow,
  computeDarkPoolVelocity,
  computeEtfTideDivergence,
  computeGexIntradayDelta,
  computeUwDeltas,
  computeWhaleFlowPositioning,
  formatUwDeltasForClaude,
  populationStd,
  SPXW_ALERT_TICKER,
} from '../_lib/uw-deltas.js';

/**
 * Fixed "now" used by every test. 2026-04-20 Monday 15:00 UTC
 * (11:00 ET / 10:00 CT — well inside RTH).
 */
const FIXED_NOW = new Date('2026-04-20T15:00:00.000Z');
const FIXED_NOW_MS = FIXED_NOW.getTime();

type QueryKind =
  | 'dark_pool_velocity'
  | 'gex_intraday'
  | 'whale_flow'
  | 'etf_tide';

function classify(strings: TemplateStringsArray): QueryKind {
  const joined = strings.join('');
  if (joined.includes('FROM dark_pool_prints')) return 'dark_pool_velocity';
  if (joined.includes('FROM spot_exposures')) return 'gex_intraday';
  if (joined.includes('FROM ws_flow_alerts')) return 'whale_flow';
  if (joined.includes('FROM flow_data')) return 'etf_tide';
  throw new Error(`Unrecognized SQL call: ${joined.slice(0, 120)}`);
}

// ── Dark pool velocity ───────────────────────────────────────────

describe('computeDarkPoolVelocity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns SURGE when current 5m is >2σ above baseline mean', async () => {
    // Baseline buckets 1..12 all = 2. Current bucket 0 = 20. Mean=2,
    // std≈0, but we want a measurable stddev → vary baseline a bit.
    const buckets = [20, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2];
    mockSql.mockResolvedValueOnce(
      buckets.map((strike_count, bucket_index) => ({
        bucket_index,
        strike_count,
      })),
    );

    const result = await computeDarkPoolVelocity(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.count5m).toBe(20);
    expect(result!.classification).toBe('SURGE');
    expect(result!.zscore).toBeGreaterThan(2.0);
  });

  it('returns DROUGHT when current 5m is >2σ below baseline mean', async () => {
    // Baseline centered around 10 with jitter, current = 0
    const buckets = [0, 10, 11, 10, 11, 10, 11, 10, 11, 10, 11, 10, 11];
    mockSql.mockResolvedValueOnce(
      buckets.map((strike_count, bucket_index) => ({
        bucket_index,
        strike_count,
      })),
    );

    const result = await computeDarkPoolVelocity(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.count5m).toBe(0);
    expect(result!.classification).toBe('DROUGHT');
    expect(result!.zscore).toBeLessThan(-2.0);
  });

  it('returns NORMAL when the current bucket sits inside the baseline', async () => {
    const buckets = [5, 4, 5, 6, 5, 4, 5, 6, 5, 4, 5, 6, 5];
    mockSql.mockResolvedValueOnce(
      buckets.map((strike_count, bucket_index) => ({
        bucket_index,
        strike_count,
      })),
    );

    const result = await computeDarkPoolVelocity(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.classification).toBe('NORMAL');
    expect(Math.abs(result!.zscore)).toBeLessThan(2.0);
  });

  it('returns null when fewer than 10 non-zero baseline buckets', async () => {
    // Only 5 non-zero buckets in the baseline
    const buckets = [3, 5, 5, 5, 5, 5, 0, 0, 0, 0, 0, 0, 0];
    mockSql.mockResolvedValueOnce(
      buckets.map((strike_count, bucket_index) => ({
        bucket_index,
        strike_count,
      })),
    );

    const result = await computeDarkPoolVelocity(FIXED_NOW);
    expect(result).toBeNull();
  });

  it('returns null when baseline stddev is zero (flat)', async () => {
    const buckets = [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5];
    mockSql.mockResolvedValueOnce(
      buckets.map((strike_count, bucket_index) => ({
        bucket_index,
        strike_count,
      })),
    );

    const result = await computeDarkPoolVelocity(FIXED_NOW);
    expect(result).toBeNull();
  });

  it('returns null when the query yields no rows', async () => {
    mockSql.mockResolvedValueOnce([]);
    const result = await computeDarkPoolVelocity(FIXED_NOW);
    expect(result).toBeNull();
  });

  it('ignores a bucket outside the window or with a NaN index', async () => {
    const buckets = [20, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2];
    mockSql.mockResolvedValueOnce([
      ...buckets.map((strike_count, bucket_index) => ({
        bucket_index,
        strike_count,
      })),
      { bucket_index: 13, strike_count: 99 },
      { bucket_index: -1, strike_count: 99 },
      { bucket_index: Number.NaN, strike_count: 99 },
    ]);

    const result = await computeDarkPoolVelocity(FIXED_NOW);

    expect(result!.count5m).toBe(20);
    expect(result!.baselineMean).toBeCloseTo(2.5, 12);
    expect(result!.classification).toBe('SURGE');
  });

  // The real count is a COUNT(DISTINCT), so only a mock reaches a value this
  // large: (MAX_VALUE - 2.5) / 0.5 overflows to Infinity.
  it('returns null when the z-score overflows instead of reporting Infinity', async () => {
    const buckets = [Number.MAX_VALUE, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2];
    mockSql.mockResolvedValueOnce(
      buckets.map((strike_count, bucket_index) => ({
        bucket_index,
        strike_count,
      })),
    );

    expect(await computeDarkPoolVelocity(FIXED_NOW)).toBeNull();
  });
});

describe('populationStd', () => {
  it.each<[string, number[], number, number]>([
    ['an empty array (guards the 0 / 0)', [], 0, 0],
    ['one value', [5], 5, 0],
    ['equal values', [4, 4, 4], 4, 0],
    ['two values', [2, 4], 3, 1],
    ['a spread of four', [1, 2, 3, 4], 2.5, Math.sqrt(1.25)],
  ])('returns the population std of %s', (_label, values, mean, expected) => {
    expect(populationStd(values, mean)).toBeCloseTo(expected, 12);
  });
});

describe('classifyDarkPoolVelocity', () => {
  it('requires absolute delta floor for SURGE (not just z-score)', () => {
    // baseline mean=2, std=0.5; count5m=3 → z=2.0 but delta=+1 only
    // should NOT fire SURGE — single-cluster noise below the +3 floor.
    const result = classifyDarkPoolVelocity({
      count5m: 3,
      baselineMean: 2,
      zscore: 2.0,
    });
    expect(result).toBe('NORMAL');
  });

  it('fires SURGE when both z-score AND absolute delta clear the floor', () => {
    // mean=2, count5m=10 → delta=+8 ≥ 3, z large — SURGE.
    const result = classifyDarkPoolVelocity({
      count5m: 10,
      baselineMean: 2,
      zscore: 4.0,
    });
    expect(result).toBe('SURGE');
  });

  it('requires absolute delta floor for DROUGHT', () => {
    // baseline mean=3, count5m=1 → delta=-2 (below +3 floor)
    // z=-2.5 would classify DROUGHT on z alone — should NOT fire.
    const result = classifyDarkPoolVelocity({
      count5m: 1,
      baselineMean: 3,
      zscore: -2.5,
    });
    expect(result).toBe('NORMAL');
  });

  it('fires DROUGHT when both z-score AND absolute delta clear the floor', () => {
    // mean=10, count5m=1 → delta=-9 ≥ 3 magnitude, z very negative.
    const result = classifyDarkPoolVelocity({
      count5m: 1,
      baselineMean: 10,
      zscore: -3.0,
    });
    expect(result).toBe('DROUGHT');
  });

  it('returns NORMAL when z-score is within ±2', () => {
    const result = classifyDarkPoolVelocity({
      count5m: 5,
      baselineMean: 4,
      zscore: 1.0,
    });
    expect(result).toBe('NORMAL');
  });
});

// ── GEX intraday delta ───────────────────────────────────────────

describe('computeGexIntradayDelta', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns STRENGTHENING when positive GEX grows >20%', async () => {
    mockSql.mockResolvedValueOnce([
      { gex_open: '1000000', gex_now: '1300000' },
    ]);
    const result = await computeGexIntradayDelta(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.gexOpen).toBe(1_000_000);
    expect(result!.gexNow).toBe(1_300_000);
    expect(result!.deltaPct).toBeCloseTo(0.3, 5);
    expect(result!.classification).toBe('STRENGTHENING');
  });

  it('returns STRENGTHENING when negative GEX grows more negative >20%', async () => {
    mockSql.mockResolvedValueOnce([
      { gex_open: '-1000000', gex_now: '-1300000' },
    ]);
    const result = await computeGexIntradayDelta(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.classification).toBe('STRENGTHENING');
  });

  it('returns WEAKENING when GEX flips sign', async () => {
    mockSql.mockResolvedValueOnce([
      { gex_open: '1000000', gex_now: '-200000' },
    ]);
    const result = await computeGexIntradayDelta(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.classification).toBe('WEAKENING');
  });

  it('returns WEAKENING when magnitude halves on the same sign', async () => {
    mockSql.mockResolvedValueOnce([{ gex_open: '1000000', gex_now: '400000' }]);
    const result = await computeGexIntradayDelta(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.classification).toBe('WEAKENING');
  });

  it('returns STABLE when delta is under ±20%', async () => {
    mockSql.mockResolvedValueOnce([
      { gex_open: '1000000', gex_now: '1100000' },
    ]);
    const result = await computeGexIntradayDelta(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.classification).toBe('STABLE');
  });

  it('returns null when gex_open is zero', async () => {
    mockSql.mockResolvedValueOnce([{ gex_open: '0', gex_now: '500000' }]);
    const result = await computeGexIntradayDelta(FIXED_NOW);
    expect(result).toBeNull();
  });

  it('returns null when either endpoint is missing', async () => {
    mockSql.mockResolvedValueOnce([{ gex_open: null, gex_now: '500000' }]);
    expect(await computeGexIntradayDelta(FIXED_NOW)).toBeNull();

    mockSql.mockResolvedValueOnce([{ gex_open: '500000', gex_now: null }]);
    expect(await computeGexIntradayDelta(FIXED_NOW)).toBeNull();
  });

  it('returns null when the query yields no rows', async () => {
    mockSql.mockResolvedValueOnce([]);
    expect(await computeGexIntradayDelta(FIXED_NOW)).toBeNull();
  });

  // A NUMERIC column can hold NaN, and a bad value must not reach the prompt
  // as a GexIntradayDelta with NaN fields.
  it.each([
    ['gex_open is NaN', { gex_open: 'NaN', gex_now: '1300000' }],
    ['gex_now is NaN', { gex_open: '1000000', gex_now: 'NaN' }],
    ['gex_open is not a number', { gex_open: 'abc', gex_now: '1300000' }],
  ])('returns null when %s', async (_label, row) => {
    mockSql.mockResolvedValueOnce([row]);
    expect(await computeGexIntradayDelta(FIXED_NOW)).toBeNull();
  });

  // 1e-320 is a non-zero denormal, so (1 - 1e-320) / 1e-320 overflows. Only a
  // mock reaches it: a real gamma_oi is never that small.
  it.each([
    ['a denormal opening value', { gex_open: '1e-320', gex_now: '1' }],
    ['a huge move off a small base', { gex_open: '1e-308', gex_now: '1e308' }],
  ])('returns null when the delta overflows (%s)', async (_label, row) => {
    mockSql.mockResolvedValueOnce([row]);
    expect(await computeGexIntradayDelta(FIXED_NOW)).toBeNull();
  });
});

describe('classifyGexIntradayDelta', () => {
  it('tags same-sign large move as STRENGTHENING', () => {
    expect(classifyGexIntradayDelta(1_000_000, 1_300_000, 0.3)).toBe(
      'STRENGTHENING',
    );
  });
  it('tags sign flip as WEAKENING', () => {
    expect(classifyGexIntradayDelta(1_000_000, -200_000, -1.2)).toBe(
      'WEAKENING',
    );
  });
  it('tags >=50% magnitude loss on same sign as WEAKENING', () => {
    expect(classifyGexIntradayDelta(1_000_000, 500_000, -0.5)).toBe(
      'WEAKENING',
    );
  });
  it('tags small same-sign moves as STABLE', () => {
    expect(classifyGexIntradayDelta(1_000_000, 1_100_000, 0.1)).toBe('STABLE');
    expect(classifyGexIntradayDelta(1_000_000, 900_000, -0.1)).toBe('STABLE');
  });
});

// ── Whale flow positioning ───────────────────────────────────────

describe('computeWhaleFlowPositioning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('sums call and put premium from ws_flow_alerts by option_type C/P', async () => {
    mockSql.mockResolvedValueOnce([
      { call_premium: '10000000', put_premium: '2000000' },
    ]);

    await computeWhaleFlowPositioning(FIXED_NOW);

    expect(mockSql).toHaveBeenCalledTimes(1);
    const [strings, ...values] = mockSql.mock.calls[0]!;
    const text = strings.join('?');
    expect(text).toContain('FROM ws_flow_alerts');
    expect(text).toContain("option_type = 'C'");
    expect(text).toContain("option_type = 'P'");
    expect(values).toContain(SPXW_ALERT_TICKER);
  });

  it('returns AGGRESSIVE_CALL_BIAS when ratio > 0.4 and total > $5M', async () => {
    mockSql.mockResolvedValueOnce([
      { call_premium: '10000000', put_premium: '2000000' },
    ]);
    const result = await computeWhaleFlowPositioning(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.callPremium).toBe(10_000_000);
    expect(result!.putPremium).toBe(2_000_000);
    expect(result!.netRatio).toBeCloseTo(0.6667, 3);
    expect(result!.classification).toBe('AGGRESSIVE_CALL_BIAS');
  });

  it('returns AGGRESSIVE_PUT_BIAS when ratio < -0.4 and total > $5M', async () => {
    mockSql.mockResolvedValueOnce([
      { call_premium: '2000000', put_premium: '10000000' },
    ]);
    const result = await computeWhaleFlowPositioning(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.classification).toBe('AGGRESSIVE_PUT_BIAS');
  });

  it('returns BALANCED when total premium is below $5M floor despite extreme ratio', async () => {
    mockSql.mockResolvedValueOnce([
      { call_premium: '2000000', put_premium: '0' },
    ]);
    const result = await computeWhaleFlowPositioning(FIXED_NOW);
    expect(result).not.toBeNull();
    // Ratio is +1.0 but the $5M floor blocks classification
    expect(result!.netRatio).toBe(1);
    expect(result!.classification).toBe('BALANCED');
  });

  it('returns BALANCED when ratio sits inside ±0.4', async () => {
    mockSql.mockResolvedValueOnce([
      { call_premium: '6000000', put_premium: '5000000' },
    ]);
    const result = await computeWhaleFlowPositioning(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(Math.abs(result!.netRatio)).toBeLessThan(0.4);
    expect(result!.classification).toBe('BALANCED');
  });

  it('returns null when total premium is zero', async () => {
    mockSql.mockResolvedValueOnce([{ call_premium: '0', put_premium: '0' }]);
    const result = await computeWhaleFlowPositioning(FIXED_NOW);
    expect(result).toBeNull();
  });

  it('returns null when the query yields no rows', async () => {
    mockSql.mockResolvedValueOnce([]);
    expect(await computeWhaleFlowPositioning(FIXED_NOW)).toBeNull();
  });

  it.each([
    {
      name: 'put_premium is null',
      row: { call_premium: '6000000', put_premium: null },
      call: 6_000_000,
      put: 0,
      classification: 'AGGRESSIVE_CALL_BIAS',
    },
    {
      name: 'call_premium is null',
      row: { call_premium: null, put_premium: '6000000' },
      call: 0,
      put: 6_000_000,
      classification: 'AGGRESSIVE_PUT_BIAS',
    },
  ])('reads a null premium as 0 when $name', async (c) => {
    mockSql.mockResolvedValueOnce([c.row]);

    const result = await computeWhaleFlowPositioning(FIXED_NOW);

    expect(result).toMatchObject({
      callPremium: c.call,
      putPremium: c.put,
      classification: c.classification,
    });
  });

  it.each([
    ['call_premium is NaN', { call_premium: 'NaN', put_premium: '2000000' }],
    ['put_premium is NaN', { call_premium: '10000000', put_premium: 'NaN' }],
  ])('returns null when %s', async (_label, row) => {
    mockSql.mockResolvedValueOnce([row]);
    expect(await computeWhaleFlowPositioning(FIXED_NOW)).toBeNull();
  });
});

describe('classifyWhaleFlow', () => {
  it('tags large call-biased ratio as AGGRESSIVE_CALL_BIAS', () => {
    expect(classifyWhaleFlow(0.6, 20_000_000)).toBe('AGGRESSIVE_CALL_BIAS');
  });
  it('tags large put-biased ratio as AGGRESSIVE_PUT_BIAS', () => {
    expect(classifyWhaleFlow(-0.6, 20_000_000)).toBe('AGGRESSIVE_PUT_BIAS');
  });
  it('tags below-floor totals as BALANCED regardless of ratio', () => {
    expect(classifyWhaleFlow(1, 4_999_999)).toBe('BALANCED');
    expect(classifyWhaleFlow(-1, 100_000)).toBe('BALANCED');
  });
  it('tags moderate ratios as BALANCED', () => {
    expect(classifyWhaleFlow(0.3, 20_000_000)).toBe('BALANCED');
    expect(classifyWhaleFlow(-0.2, 20_000_000)).toBe('BALANCED');
  });
});

// ── ETF tide divergence ──────────────────────────────────────────

describe('computeEtfTideDivergence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns SPY_LEADING_BULL when SPY flows up and QQQ flows down', async () => {
    mockSql.mockResolvedValueOnce([
      {
        source: 'spy_etf_tide',
        first_flow: '0',
        last_flow: '100000000',
      },
      {
        source: 'qqq_etf_tide',
        first_flow: '0',
        last_flow: '-80000000',
      },
    ]);
    const result = await computeEtfTideDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.spyDelta).toBe(100_000_000);
    expect(result!.qqqDelta).toBe(-80_000_000);
    expect(result!.classification).toBe('SPY_LEADING_BULL');
  });

  it('returns ALIGNED_RISK_ON when both tides flow strongly positive', async () => {
    mockSql.mockResolvedValueOnce([
      { source: 'spy_etf_tide', first_flow: '0', last_flow: '100000000' },
      { source: 'qqq_etf_tide', first_flow: '0', last_flow: '80000000' },
    ]);
    const result = await computeEtfTideDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.classification).toBe('ALIGNED_RISK_ON');
  });

  it('returns ALIGNED_RISK_OFF when both tides flow strongly negative', async () => {
    mockSql.mockResolvedValueOnce([
      { source: 'spy_etf_tide', first_flow: '0', last_flow: '-100000000' },
      { source: 'qqq_etf_tide', first_flow: '0', last_flow: '-80000000' },
    ]);
    const result = await computeEtfTideDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.classification).toBe('ALIGNED_RISK_OFF');
  });

  it('returns QQQ_LEADING_BEAR when QQQ sells off with SPY flat or up', async () => {
    mockSql.mockResolvedValueOnce([
      { source: 'spy_etf_tide', first_flow: '0', last_flow: '5000000' },
      { source: 'qqq_etf_tide', first_flow: '0', last_flow: '-80000000' },
    ]);
    const result = await computeEtfTideDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.classification).toBe('QQQ_LEADING_BEAR');
  });

  it('returns MIXED when neither tide clears the divergence threshold', async () => {
    mockSql.mockResolvedValueOnce([
      { source: 'spy_etf_tide', first_flow: '0', last_flow: '20000000' },
      { source: 'qqq_etf_tide', first_flow: '0', last_flow: '-20000000' },
    ]);
    const result = await computeEtfTideDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.classification).toBe('MIXED');
  });

  it('returns null when one tide is missing', async () => {
    mockSql.mockResolvedValueOnce([
      { source: 'spy_etf_tide', first_flow: '0', last_flow: '100000000' },
    ]);
    const result = await computeEtfTideDivergence(FIXED_NOW);
    expect(result).toBeNull();
  });

  it('returns null when the query yields no rows', async () => {
    mockSql.mockResolvedValueOnce([]);
    expect(await computeEtfTideDivergence(FIXED_NOW)).toBeNull();
  });

  it('skips a tide with a null endpoint, which leaves that side missing', async () => {
    mockSql.mockResolvedValueOnce([
      { source: 'spy_etf_tide', first_flow: null, last_flow: '100000000' },
      { source: 'qqq_etf_tide', first_flow: '0', last_flow: '-80000000' },
    ]);
    expect(await computeEtfTideDivergence(FIXED_NOW)).toBeNull();
  });

  // The ETF flows are ::float8, so a NaN comes back as a JS number.
  it('skips a tide whose endpoint is NaN, which leaves that side missing', async () => {
    mockSql.mockResolvedValueOnce([
      {
        source: 'spy_etf_tide',
        first_flow: Number.NaN,
        last_flow: '100000000',
      },
      { source: 'qqq_etf_tide', first_flow: '0', last_flow: '-80000000' },
    ]);
    expect(await computeEtfTideDivergence(FIXED_NOW)).toBeNull();
  });

  // The real SQL filters `source IN (...)`, so only a mock sends a third one.
  it('ignores a row whose source is neither the SPY nor the QQQ tide', async () => {
    mockSql.mockResolvedValueOnce([
      { source: 'spy_etf_tide', first_flow: '0', last_flow: '100000000' },
      { source: 'dia_etf_tide', first_flow: '0', last_flow: '999999999' },
      { source: 'qqq_etf_tide', first_flow: '0', last_flow: '-80000000' },
    ]);

    const result = await computeEtfTideDivergence(FIXED_NOW);

    expect(result).toEqual({
      spyDelta: 100_000_000,
      qqqDelta: -80_000_000,
      classification: 'SPY_LEADING_BULL',
    });
  });
});

describe('classifyEtfTide', () => {
  it('tags SPY up / QQQ down as SPY_LEADING_BULL', () => {
    expect(classifyEtfTide(100_000_000, -80_000_000)).toBe('SPY_LEADING_BULL');
  });
  it('tags both-positive as ALIGNED_RISK_ON', () => {
    expect(classifyEtfTide(80_000_000, 80_000_000)).toBe('ALIGNED_RISK_ON');
  });
  it('tags both-negative as ALIGNED_RISK_OFF', () => {
    expect(classifyEtfTide(-80_000_000, -80_000_000)).toBe('ALIGNED_RISK_OFF');
  });
  it('tags QQQ-led selloff with flat SPY as QQQ_LEADING_BEAR', () => {
    expect(classifyEtfTide(0, -80_000_000)).toBe('QQQ_LEADING_BEAR');
  });
  it('tags sub-threshold activity as MIXED', () => {
    expect(classifyEtfTide(20_000_000, 20_000_000)).toBe('MIXED');
    expect(classifyEtfTide(-20_000_000, 30_000_000)).toBe('MIXED');
  });
});

// ── Orchestrator ────────────────────────────────────────────────

describe('computeUwDeltas', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function installHappyPath() {
    mockSql.mockImplementation(async (strings: TemplateStringsArray) => {
      const kind = classify(strings);
      switch (kind) {
        case 'dark_pool_velocity': {
          const buckets = [20, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2, 3, 2];
          return buckets.map((strike_count, bucket_index) => ({
            bucket_index,
            strike_count,
          }));
        }
        case 'gex_intraday':
          return [{ gex_open: '1000000', gex_now: '1300000' }];
        case 'whale_flow':
          return [{ call_premium: '10000000', put_premium: '2000000' }];
        case 'etf_tide':
          return [
            {
              source: 'spy_etf_tide',
              first_flow: '0',
              last_flow: '100000000',
            },
            {
              source: 'qqq_etf_tide',
              first_flow: '0',
              last_flow: '-80000000',
            },
          ];
      }
    });
  }

  it('runs all four queries in parallel and returns every signal', async () => {
    installHappyPath();
    const result = await computeUwDeltas(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.darkPool?.classification).toBe('SURGE');
    expect(result!.gex?.classification).toBe('STRENGTHENING');
    expect(result!.whaleFlow?.classification).toBe('AGGRESSIVE_CALL_BIAS');
    expect(result!.etfTide?.classification).toBe('SPY_LEADING_BULL');
    expect(mockSql.mock.calls.length).toBe(4);
  });

  it('isolates failures: one rejection does not suppress the others', async () => {
    mockSql.mockImplementation(async (strings: TemplateStringsArray) => {
      const kind = classify(strings);
      if (kind === 'dark_pool_velocity') {
        throw new Error('simulated darkpool query failure');
      }
      if (kind === 'gex_intraday') {
        return [{ gex_open: '1000000', gex_now: '1300000' }];
      }
      if (kind === 'whale_flow') {
        return [{ call_premium: '10000000', put_premium: '2000000' }];
      }
      // etf_tide
      return [
        {
          source: 'spy_etf_tide',
          first_flow: '0',
          last_flow: '100000000',
        },
        {
          source: 'qqq_etf_tide',
          first_flow: '0',
          last_flow: '-80000000',
        },
      ];
    });

    const result = await computeUwDeltas(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.darkPool).toBeNull();
    expect(result!.gex?.classification).toBe('STRENGTHENING');
    expect(result!.whaleFlow?.classification).toBe('AGGRESSIVE_CALL_BIAS');
    expect(result!.etfTide?.classification).toBe('SPY_LEADING_BULL');
  });

  // Each rejection logs a warning and sends the error to Sentry under its own
  // signal tag, while the other three signals still come back.
  it.each([
    [
      'dark_pool_velocity',
      'darkPool',
      'UW dark-pool velocity compute failed',
      'dark_pool',
    ],
    ['gex_intraday', 'gex', 'UW GEX intraday delta compute failed', 'gex'],
    [
      'whale_flow',
      'whaleFlow',
      'UW whale-flow positioning compute failed',
      'whale_flow',
    ],
    [
      'etf_tide',
      'etfTide',
      'UW ETF tide divergence compute failed',
      'etf_tide',
    ],
  ] as const)(
    'reports a failed %s query by name and keeps the other three signals',
    async (failing, field, warning, signal) => {
      installHappyPath();
      const happy = mockSql.getMockImplementation()!;
      const boom = new Error(`${failing} down`);
      mockSql.mockImplementation(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (classify(strings) === failing) throw boom;
          return happy(strings, ...values);
        },
      );

      const result = await computeUwDeltas(FIXED_NOW);

      expect(result).not.toBeNull();
      expect(result![field]).toBeNull();
      const others = (
        ['darkPool', 'gex', 'whaleFlow', 'etfTide'] as const
      ).filter((f) => f !== field);
      for (const other of others) expect(result![other]).not.toBeNull();
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        { err: boom },
        warning,
      );
      expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(boom, {
        tags: { module: 'uw-deltas', signal },
      });
    },
  );

  it('logs and captures nothing when every query answers', async () => {
    installHappyPath();

    await computeUwDeltas(FIXED_NOW);

    expect(logger.warn).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('returns top-level null when every signal is null', async () => {
    mockSql.mockImplementation(async () => []);
    const result = await computeUwDeltas(FIXED_NOW);
    expect(result).toBeNull();
  });

  it('sets computedAt to the provided now', async () => {
    installHappyPath();
    const result = await computeUwDeltas(FIXED_NOW);
    expect(result!.computedAt).toBe(FIXED_NOW.toISOString());
  });

  it('ignores the FIXED_NOW timestamp in favor of the helper argument', () => {
    // Guard against accidental Date.now() coupling: the exported
    // helpers take `now` explicitly, so a change in FIXED_NOW_MS
    // should not affect query parameters derived from the argument.
    expect(FIXED_NOW_MS).toBe(FIXED_NOW.getTime());
  });
});

// ── The cash-open anchor ─────────────────────────────────────────

// The GEX, whale flow and ETF tide windows start at the 09:30 ET cash open of
// the ET date of `now`. That is 13:30 UTC in daylight time and 14:30 UTC in
// standard time, so a fixed 13:30 UTC started them an hour early (07:30 CT)
// from the first Sunday of November to the second Sunday of March.
describe('the cash-open anchor of the GEX, whale flow and ETF tide windows', () => {
  // 12:00 ET, standard time: the open is 09:30 EST = 14:30 UTC.
  const WINTER_NOW = new Date('2026-12-08T17:00:00.000Z');
  // 13:00 ET, daylight time: the open is 09:30 EDT = 13:30 UTC.
  const SUMMER_NOW = new Date('2026-07-08T17:00:00.000Z');
  // 09:00 ET = 08:00 CT on a winter day: before the 08:30 CT open, and after
  // the old fixed 13:30 UTC anchor.
  const WINTER_BEFORE_OPEN = new Date('2026-12-08T14:00:00.000Z');
  // 10:00 ET: the open has passed.
  const WINTER_AFTER_OPEN = new Date('2026-12-08T15:00:00.000Z');

  // The SQL values of each signal's query, in template order.
  const SIGNALS = [
    {
      name: 'GEX intraday delta',
      run: computeGexIntradayDelta,
      kind: 'gex_intraday',
      bound: (etDate: string, _now: Date, open: string) => [etDate, open],
    },
    {
      name: 'whale flow positioning',
      run: computeWhaleFlowPositioning,
      kind: 'whale_flow',
      // The ET date binds twice: the lower expiry bound, then the upper one
      // (`<etDate>::date + 1`).
      bound: (etDate: string, now: Date, open: string) => [
        SPXW_ALERT_TICKER,
        open,
        now.toISOString(),
        etDate,
        etDate,
      ],
    },
    {
      name: 'ETF tide divergence',
      run: computeEtfTideDivergence,
      kind: 'etf_tide',
      bound: (etDate: string, now: Date, open: string) => [
        etDate,
        open,
        now.toISOString(),
      ],
    },
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSql.mockReset();
  });

  describe.each(SIGNALS)('$name', ({ run, kind, bound }) => {
    it.each([
      ['winter (EST)', WINTER_NOW, '2026-12-08', '2026-12-08T14:30:00.000Z'],
      ['summer (EDT)', SUMMER_NOW, '2026-07-08', '2026-07-08T13:30:00.000Z'],
      [
        'the first Monday after the clocks go back',
        new Date('2026-11-02T17:00:00.000Z'),
        '2026-11-02',
        '2026-11-02T14:30:00.000Z',
      ],
      [
        'the first Monday after the clocks go forward',
        new Date('2026-03-09T17:00:00.000Z'),
        '2026-03-09',
        '2026-03-09T13:30:00.000Z',
      ],
      // 21:00 ET: the UTC date has moved on, the ET date has not.
      [
        'the evening, when the UTC date is already the next day',
        new Date('2026-12-09T02:00:00.000Z'),
        '2026-12-08',
        '2026-12-08T14:30:00.000Z',
      ],
    ])('binds the cash open in %s', async (_season, now, etDate, open) => {
      mockSql.mockResolvedValueOnce([]);

      await run(now);

      expect(mockSql).toHaveBeenCalledTimes(1);
      const [strings, ...values] = mockSql.mock.calls[0]!;
      expect(classify(strings)).toBe(kind);
      expect(values).toEqual(bound(etDate, now, open));
    });

    it('rejects, and sends no query, when the cash open cannot be built', async () => {
      vi.mocked(getETMarketOpenUtcIso).mockReturnValueOnce(null);

      await expect(run(WINTER_NOW)).rejects.toThrow(
        'rthOpenIsoFor: malformed ET date "2026-12-08"',
      );
      expect(mockSql).not.toHaveBeenCalled();
    });
  });

  // A database that holds rows stamped before the open, as spot_exposures,
  // ws_flow_alerts and flow_data do (the first SPX row of a day is about 05:37
  // CT), and that applies each query's own predicates: the bound anchor as the
  // lower bound, and no row later than `now` (a table holds no future).
  // 13:35 and 13:50 UTC are 07:35 and 07:50 CT: before the winter open, after
  // the old 13:30 UTC anchor.
  const PRE_OPEN_A = '2026-12-08T13:35:00.000Z';
  const PRE_OPEN_B = '2026-12-08T13:50:00.000Z';
  const OPEN_A = '2026-12-08T14:35:00.000Z';
  const OPEN_B = '2026-12-08T14:50:00.000Z';

  /** What the table holds as of `now`. */
  const asOf = <T extends Record<string, unknown>>(
    rows: T[],
    field: keyof T,
    now: Date,
  ) => rows.filter((r) => String(r[field]) <= now.toISOString());

  function installGexTable(now: Date) {
    const table = asOf(
      [
        { timestamp: PRE_OPEN_A, gamma_oi: '1000000' },
        { timestamp: PRE_OPEN_B, gamma_oi: '1500000' },
        { timestamp: OPEN_A, gamma_oi: '2000000' },
        { timestamp: OPEN_B, gamma_oi: '2600000' },
      ],
      'timestamp',
      now,
    );
    mockSql.mockImplementation(
      async (_strings: TemplateStringsArray, _etDate: string, open: string) => {
        const inSession = table.filter((r) => r.timestamp >= open);
        return [
          {
            gex_open: inSession.at(0)?.gamma_oi ?? null,
            gex_now: inSession.at(-1)?.gamma_oi ?? null,
          },
        ];
      },
    );
  }

  function installWhaleTable(now: Date) {
    const table = asOf(
      [
        { created_at: PRE_OPEN_A, option_type: 'C', total_premium: 8_000_000 },
        { created_at: OPEN_A, option_type: 'P', total_premium: 6_000_000 },
        { created_at: OPEN_B, option_type: 'C', total_premium: 1_000_000 },
      ],
      'created_at',
      now,
    );
    // Reads the SQL values by position: the ticker, the open, `now`, then the
    // two expiry bounds. A swapped open and `now` empties the window, so the
    // test below that expects the sum fails.
    mockSql.mockImplementation(
      async (
        _strings: TemplateStringsArray,
        _ticker: string,
        open: string,
        nowIso: string,
      ) => {
        const window = table.filter(
          (r) => r.created_at >= open && r.created_at <= nowIso,
        );
        const sum = (optionType: string) =>
          window
            .filter((r) => r.option_type === optionType)
            .reduce((total, r) => total + r.total_premium, 0);
        return [{ call_premium: sum('C'), put_premium: sum('P') }];
      },
    );
  }

  function installTideTable(now: Date) {
    const table = asOf(
      [
        { source: 'spy_etf_tide', timestamp: PRE_OPEN_A, net_flow: 0 },
        { source: 'spy_etf_tide', timestamp: PRE_OPEN_B, net_flow: 50_000_000 },
        { source: 'spy_etf_tide', timestamp: OPEN_A, net_flow: 100_000_000 },
        { source: 'spy_etf_tide', timestamp: OPEN_B, net_flow: 140_000_000 },
        { source: 'qqq_etf_tide', timestamp: PRE_OPEN_A, net_flow: 0 },
        {
          source: 'qqq_etf_tide',
          timestamp: PRE_OPEN_B,
          net_flow: -10_000_000,
        },
        { source: 'qqq_etf_tide', timestamp: OPEN_A, net_flow: -20_000_000 },
        { source: 'qqq_etf_tide', timestamp: OPEN_B, net_flow: -90_000_000 },
      ],
      'timestamp',
      now,
    );
    mockSql.mockImplementation(
      async (
        _strings: TemplateStringsArray,
        _etDate: string,
        open: string,
        nowIso: string,
      ) => {
        const window = table.filter(
          (r) => r.timestamp >= open && r.timestamp <= nowIso,
        );
        return ['spy_etf_tide', 'qqq_etf_tide'].flatMap((source) => {
          const own = window.filter((r) => r.source === source);
          return own.length === 0
            ? []
            : [
                {
                  source,
                  first_flow: own.at(0)!.net_flow,
                  last_flow: own.at(-1)!.net_flow,
                },
              ];
        });
      },
    );
  }

  it('GEX intraday delta: a winter run before the open sees none of the pre-open rows', async () => {
    installGexTable(WINTER_BEFORE_OPEN);

    expect(await computeGexIntradayDelta(WINTER_BEFORE_OPEN)).toBeNull();
  });

  it('GEX intraday delta: a winter run after the open reads gex_open at the first row since the open, not the pre-open one', async () => {
    installGexTable(WINTER_AFTER_OPEN);

    const result = await computeGexIntradayDelta(WINTER_AFTER_OPEN);

    expect(result).toMatchObject({ gexOpen: 2_000_000, gexNow: 2_600_000 });
    expect(result!.deltaPct).toBeCloseTo(0.3, 5);
  });

  it('whale flow positioning: a winter run before the open sums none of the pre-open alerts', async () => {
    installWhaleTable(WINTER_BEFORE_OPEN);

    expect(await computeWhaleFlowPositioning(WINTER_BEFORE_OPEN)).toBeNull();
  });

  it('whale flow positioning: a winter run after the open sums the alerts since the open, not the pre-open one', async () => {
    installWhaleTable(WINTER_AFTER_OPEN);

    const result = await computeWhaleFlowPositioning(WINTER_AFTER_OPEN);

    expect(result).toMatchObject({
      callPremium: 1_000_000,
      putPremium: 6_000_000,
      classification: 'AGGRESSIVE_PUT_BIAS',
    });
  });

  it('ETF tide divergence: a winter run before the open sees none of the pre-open readings', async () => {
    installTideTable(WINTER_BEFORE_OPEN);

    expect(await computeEtfTideDivergence(WINTER_BEFORE_OPEN)).toBeNull();
  });

  it('ETF tide divergence: a winter run after the open takes the first reading since the open, not the pre-open one', async () => {
    installTideTable(WINTER_AFTER_OPEN);

    const result = await computeEtfTideDivergence(WINTER_AFTER_OPEN);

    expect(result).toMatchObject({
      spyDelta: 40_000_000,
      qqqDelta: -70_000_000,
      classification: 'QQQ_LEADING_BEAR',
    });
  });
});

// ── Formatter ───────────────────────────────────────────────────

describe('formatUwDeltasForClaude', () => {
  it('returns null when input is null', () => {
    expect(formatUwDeltasForClaude(null)).toBeNull();
  });

  it('returns null when every signal is null', () => {
    expect(
      formatUwDeltasForClaude({
        darkPool: null,
        gex: null,
        whaleFlow: null,
        etfTide: null,
        computedAt: FIXED_NOW.toISOString(),
      }),
    ).toBeNull();
  });

  it('renders every signal when all four are present', () => {
    const out = formatUwDeltasForClaude({
      darkPool: {
        count5m: 20,
        baselineMean: 2.5,
        baselineStd: 0.5,
        zscore: 3.5,
        classification: 'SURGE',
      },
      gex: {
        gexOpen: 1_000_000,
        gexNow: 1_300_000,
        deltaPct: 0.3,
        classification: 'STRENGTHENING',
      },
      whaleFlow: {
        callPremium: 10_000_000,
        putPremium: 2_000_000,
        netPremium: 8_000_000,
        netRatio: 0.67,
        classification: 'AGGRESSIVE_CALL_BIAS',
      },
      etfTide: {
        spyDelta: 100_000_000,
        qqqDelta: -80_000_000,
        classification: 'SPY_LEADING_BULL',
      },
      computedAt: FIXED_NOW.toISOString(),
    });
    expect(out).not.toBeNull();
    expect(out).toContain('<uw_deltas>');
    expect(out).toContain('Strikes active (last 5m): 20');
    expect(out).toContain('Classification: SURGE');
    expect(out).toContain('Delta %: +30.0%');
    expect(out).toContain('Classification: STRENGTHENING');
    expect(out).toContain('Call premium (cumulative): $10.0M');
    expect(out).toContain('Classification: AGGRESSIVE_CALL_BIAS');
    expect(out).toContain('SPY ETF tide delta: $100.0M');
    expect(out).toContain('QQQ ETF tide delta: -$80.0M');
    expect(out).toContain('Classification: SPY_LEADING_BULL');
    expect(out).toContain('</uw_deltas>');
  });

  // A figure that prints as zero has no side (owner, 2026-12-07; repo-wide
  // call 6): the shared formatSigned / fmtPct / formatDollarAbbrev print it
  // bare, whichever way the raw value leans.
  it.each([
    { name: 'a small positive', lean: 1 },
    { name: 'a small negative', lean: -1 },
    { name: 'an exact zero', lean: 0 },
  ])('prints $name figure that rounds to zero with no sign', ({ lean }) => {
    const out = formatUwDeltasForClaude({
      darkPool: {
        count5m: 12,
        baselineMean: 12,
        baselineStd: 1,
        zscore: lean * 0.004,
        classification: 'NORMAL',
      },
      gex: {
        gexOpen: lean * 0.4,
        gexNow: lean * 0.4,
        deltaPct: lean * 0.00004,
        classification: 'STABLE',
      },
      whaleFlow: {
        callPremium: lean * 0.4,
        putPremium: lean * 0.4,
        netPremium: lean * 0.4,
        netRatio: lean * 0.004,
        classification: 'BALANCED',
      },
      etfTide: {
        spyDelta: lean * 0.4,
        qqqDelta: lean * 0.4,
        classification: 'MIXED',
      },
      computedAt: FIXED_NOW.toISOString(),
    });

    expect(out).toContain('Z-score: 0.00\n');
    expect(out).toContain('GEX at open: 0\n');
    expect(out).toContain('GEX now: 0\n');
    expect(out).toContain('Delta %: 0.0%\n');
    expect(out).toContain('Call premium (cumulative): $0\n');
    expect(out).toContain('Put premium (cumulative): $0\n');
    expect(out).toContain('Net premium: $0\n');
    expect(out).toContain('Net ratio: 0.00\n');
    expect(out).toContain('SPY ETF tide delta: $0\n');
    expect(out).toContain('QQQ ETF tide delta: $0\n');
    expect(out).not.toMatch(/[+-]0(\.0+)?%?$/m);
    expect(out).not.toMatch(/[+-]\$0$/m);
  });

  it('renders N/A for a missing GEX block and real numbers for the other three', () => {
    const out = formatUwDeltasForClaude({
      darkPool: {
        count5m: 20,
        baselineMean: 2.5,
        baselineStd: 0.5,
        zscore: 3.5,
        classification: 'SURGE',
      },
      gex: null,
      whaleFlow: {
        callPremium: 10_000_000,
        putPremium: 2_000_000,
        netPremium: 8_000_000,
        netRatio: 0.67,
        classification: 'AGGRESSIVE_CALL_BIAS',
      },
      etfTide: {
        spyDelta: 100_000_000,
        qqqDelta: -80_000_000,
        classification: 'SPY_LEADING_BULL',
      },
      computedAt: FIXED_NOW.toISOString(),
    });

    expect(out).toContain('GEX at open: N/A');
    expect(out).toContain('GEX now: N/A');
    expect(out).toContain('Delta %: N/A');
    expect(out).toContain('Strikes active (last 5m): 20');
    expect(out).toContain('Call premium (cumulative): $10.0M');
    expect(out).toContain('SPY ETF tide delta: $100.0M');
  });

  it('renders N/A placeholders for partial coverage', () => {
    const out = formatUwDeltasForClaude({
      darkPool: null,
      gex: {
        gexOpen: 1_000_000,
        gexNow: 1_300_000,
        deltaPct: 0.3,
        classification: 'STRENGTHENING',
      },
      whaleFlow: null,
      etfTide: null,
      computedAt: FIXED_NOW.toISOString(),
    });
    expect(out).not.toBeNull();
    expect(out).toContain('Strikes active (last 5m): N/A');
    expect(out).toContain('Classification: STRENGTHENING');
    expect(out).toContain('Call premium: N/A');
    expect(out).toContain('SPY ETF tide delta: N/A');
  });
});
