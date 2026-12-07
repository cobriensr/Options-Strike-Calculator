// @vitest-environment node

import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
} from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration, neonOverPglite } from './pglite-migrations';

// ── Mocks ─────────────────────────────────────────────────

const mockSql = vi.fn().mockResolvedValue([]);

vi.mock('@neondatabase/serverless', () => ({
  neon: vi.fn(() => mockSql),
}));

vi.mock('../_lib/max-pain.js', () => ({
  fetchMaxPain: vi.fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn(), captureMessage: vi.fn() },
}));

import {
  engineerPhase2Features,
  isWithinUWWindow,
  addEventFeatures,
  addPrevDayFeatures,
  addRealizedVolFeatures,
  addRealizedIvRatioFeatures,
  addTermSlopeFeatures,
  addVvixPercentileFeatures,
  addMaxPainFeatures,
  addDarkPoolFeatures,
  addPrevDayRealizedVolFeatures,
  addOiChangeFeatures,
  addOptionsVolumeFeatures,
  addVolSurfaceFeatures,
  darkPoolFeaturesFromLevels,
  optionsVolumeFeaturesFromRow,
  dpDayComplete,
  prevDayIvRank10ct,
  realizedVolFromSettlements,
  rvIvRatio,
  settlementsBefore,
} from '../_lib/build-features-phase2.js';
import { priorTradingDay } from '../../src/data/marketHours.js';
import { computeCompleteness } from '../_lib/build-features-upsert.js';
import { fetchMaxPain } from '../_lib/max-pain.js';
import { UwHttpError } from '../_lib/uw-fetch.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';
import { fitDecimal } from '../_lib/build-features-types.js';
import type { FeatureRow } from '../_lib/build-features-types.js';
import type { DarkPoolLevel } from '../_lib/dark-pool-query.js';

// ── Helpers ───────────────────────────────────────────────

/** Create a fresh features object with optional overrides. */
function makeFeatures(overrides: Partial<FeatureRow> = {}): FeatureRow {
  const row: FeatureRow = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) row[k] = v;
  }
  return row;
}

/**
 * `outcomes` rows newest first, as the settlements read returns them: the
 * first is dated `first` (a trading day) and each next one the trading day
 * before it. NUMERIC arrives as text. `asDate` gives the date as the Neon
 * driver does for a DATE column, a Date at UTC midnight, not a string.
 */
function settlementRows(
  prices: readonly number[],
  first: string,
  asDate = false,
): Array<{ date: string | Date; settlement: string }> {
  let date = first;
  return prices.map((price, i) => {
    if (i > 0) date = priorTradingDay(date);
    return {
      date: asDate ? new Date(`${date}T00:00:00.000Z`) : date,
      settlement: String(price),
    };
  });
}

/**
 * `count` prices, newest first, whose log returns `ln(p[i] / p[i + 1])` are
 * +0.01, -0.01, +0.01 ... from the newest pair back. The oldest is 100.
 *
 * Hand-computed realized vol (sample standard deviation of the returns, times
 * sqrt(252) times 100):
 * - the 5 newest returns (6 prices) are +,-,+,-,+: mean 0.002, squared
 *   deviations 3 * 6.4e-5 + 2 * 1.44e-4 = 4.8e-4, over 4 = 1.2e-4:
 *   sqrt(1.2e-4) * sqrt(252) * 100 = 17.3897;
 * - the 10 newest returns (11 prices) are five of each: mean 0, squared
 *   deviations 10 * 1e-4 = 1e-3, over 9: sqrt(1e-3 / 9) * sqrt(252) * 100 =
 *   16.7332.
 */
function alternatingPrices(count: number): number[] {
  const prices = new Array<number>(count);
  prices[count - 1] = 100;
  for (let i = count - 2; i >= 0; i--) {
    prices[i] = prices[i + 1]! * Math.exp(i % 2 === 0 ? 0.01 : -0.01);
  }
  return prices;
}

const ALTERNATING_RV5 = 17.3897;
const ALTERNATING_RV10 = 16.7332;

/** Type-safe mock cast for fetchMaxPain. */
const mockedFetchMaxPain = vi.mocked(fetchMaxPain);

describe('engineerPhase2Features', () => {
  const DATE_STR = '2026-03-24';
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    process.env = { ...originalEnv };
    // dark-pool-query helper (Phase 4c-iii migration) calls getDb()
    // internally, which throws when DATABASE_URL is unset. The mocked
    // neon() returns mockSql regardless of the URL so the value here
    // is fake but non-empty.
    process.env.DATABASE_URL = 'postgresql://test/test';
    // Pin the clock so isWithinUWWindow's default `today` is near DATE_STR.
    // Without this, the real system clock decides whether UW API fetches
    // are skipped, and historical tests become flaky.
    vi.setSystemTime(new Date('2026-03-25T14:00:00.000Z'));
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  // ── Previous day features ─────────────────────────────────

  describe('previous day features', () => {
    it('sets all prev_day fields when outcomes exist', async () => {
      const features = makeFeatures({ vix: 18.5 });

      // Query 1: prevDayRows
      mockSql.mockResolvedValueOnce([
        {
          date: '2026-03-23',
          day_range_pts: 42,
          close_vs_open: 5.2,
          vix_close: '17.0',
          direction: 'UP',
          range_cat: 'NORMAL',
        },
      ]);
      // Query 2: settlements
      mockSql.mockResolvedValueOnce([]);
      // Query 3: vvixHistory (skipped because vvix is null)
      // Query 4: eventRows
      mockSql.mockResolvedValueOnce([]);
      // Query 5: nextEventRow
      mockSql.mockResolvedValueOnce([]);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.prev_day_range_pts).toBe(42);
      expect(features.prev_day_direction).toBe('UP');
      expect(features.prev_day_range_cat).toBe('NORMAL');
      expect(features.prev_day_vix_change).toBeCloseTo(1.5); // 18.5 - 17.0
    });

    it('handles empty outcomes (no previous days)', async () => {
      const features = makeFeatures({ vix: 18.5 });

      // Query 1: prevDayRows → empty
      mockSql.mockResolvedValueOnce([]);
      // Query 2: settlements
      mockSql.mockResolvedValueOnce([]);
      // Query 3: eventRows
      mockSql.mockResolvedValueOnce([]);
      // Query 4: nextEventRow
      mockSql.mockResolvedValueOnce([]);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.prev_day_range_pts).toBeUndefined();
      expect(features.prev_day_direction).toBeUndefined();
      expect(features.prev_day_range_cat).toBeUndefined();
      expect(features.prev_day_vix_change).toBeUndefined();
    });

    it('computes prev_day_vix_change correctly (current VIX - prev VIX close)', async () => {
      const features = makeFeatures({ vix: 22.3 });

      mockSql.mockResolvedValueOnce([
        {
          date: '2026-03-23',
          day_range_pts: 55,
          close_vs_open: -3.0,
          vix_close: '19.8',
          direction: 'DOWN',
          range_cat: 'NORMAL',
        },
      ]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.prev_day_vix_change).toBeCloseTo(2.5); // 22.3 - 19.8
    });

    it('does not set prev_day_vix_change when vix is null', async () => {
      const features = makeFeatures({ vix: null });

      mockSql.mockResolvedValueOnce([
        {
          date: '2026-03-23',
          day_range_pts: 55,
          close_vs_open: -3.0,
          vix_close: '19.8',
          direction: 'DOWN',
          range_cat: 'NORMAL',
        },
      ]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.prev_day_vix_change).toBeUndefined();
    });

    it('does not set prev_day_vix_change when prev vix_close is null', async () => {
      const features = makeFeatures({ vix: 18.5 });

      mockSql.mockResolvedValueOnce([
        {
          date: '2026-03-23',
          day_range_pts: 55,
          close_vs_open: -3.0,
          vix_close: null,
          direction: 'DOWN',
          range_cat: 'NORMAL',
        },
      ]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.prev_day_vix_change).toBeUndefined();
    });

    it.each([
      { pts: 15, expected: 'NARROW' },
      { pts: 29, expected: 'NARROW' },
      { pts: 30, expected: 'NORMAL' },
      { pts: 59, expected: 'NORMAL' },
      { pts: 60, expected: 'WIDE' },
      { pts: 99, expected: 'WIDE' },
      { pts: 100, expected: 'EXTREME' },
      { pts: 150, expected: 'EXTREME' },
    ])(
      'sets correct range_cat $expected for $pts pts',
      async ({ pts, expected }) => {
        const features = makeFeatures();

        mockSql.mockResolvedValueOnce([
          {
            date: '2026-03-23',
            day_range_pts: pts,
            close_vs_open: 1,
            vix_close: null,
            direction: 'UP',
            range_cat: expected,
          },
        ]);
        mockSql.mockResolvedValueOnce([]);
        mockSql.mockResolvedValueOnce([]);
        mockSql.mockResolvedValueOnce([]);

        await engineerPhase2Features(mockSql as never, DATE_STR, features);

        expect(features.prev_day_range_cat).toBe(expected);
      },
    );

    it('returns null from num() when day_range_pts is null', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([
        {
          date: '2026-03-23',
          day_range_pts: null,
          close_vs_open: 1,
          vix_close: null,
          direction: 'UP',
          range_cat: 'NORMAL',
        },
      ]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.prev_day_range_pts).toBeNull();
    });

    it('returns null from num() when day_range_pts is empty string', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([
        {
          date: '2026-03-23',
          day_range_pts: '',
          close_vs_open: 1,
          vix_close: null,
          direction: 'UP',
          range_cat: 'NORMAL',
        },
      ]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.prev_day_range_pts).toBeNull();
    });

    it('returns null from num() when day_range_pts is NaN-producing value', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([
        {
          date: '2026-03-23',
          day_range_pts: 'not-a-number',
          close_vs_open: 1,
          vix_close: null,
          direction: 'UP',
          range_cat: 'NORMAL',
        },
      ]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.prev_day_range_pts).toBeNull();
    });
  });

  // ── Realized volatility ───────────────────────────────────

  describe('realized volatility', () => {
    /**
     * Build mock settlement rows. Prices go newest to oldest, the newest
     * dated DATE_STR (the settlements read is `date <= D`).
     */
    function makeSettlements(prices: number[]) {
      return settlementRows(prices, DATE_STR);
    }

    it('computes realized_vol_5d from 6+ settlement prices', async () => {
      // 6 prices → 5 log returns
      const prices = [5800, 5790, 5810, 5780, 5800, 5770];

      const features = makeFeatures({ vix: 15 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce(makeSettlements(prices)); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.realized_vol_5d).toBeGreaterThan(0);
      expect(typeof features.realized_vol_5d).toBe('number');
      // Also should set rv_iv_ratio since vix is provided
      expect(features.rv_iv_ratio).toBeGreaterThan(0);
    });

    it('computes realized_vol_10d from 11 settlement prices', async () => {
      // 11 prices → 10 log returns
      const prices = [
        5800, 5790, 5810, 5780, 5800, 5770, 5820, 5795, 5805, 5785, 5810,
      ];

      const features = makeFeatures({ vix: 15 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce(makeSettlements(prices)); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.realized_vol_5d).toBeGreaterThan(0);
      expect(features.realized_vol_10d).toBeGreaterThan(0);
      expect(typeof features.realized_vol_10d).toBe('number');
    });

    it('computes rv_iv_ratio when both vol and VIX exist', async () => {
      const prices = [5800, 5790, 5810, 5780, 5800, 5770];
      const features = makeFeatures({ vix: 20 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce(makeSettlements(prices)); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.rv_iv_ratio).toBeCloseTo(
        (features.realized_vol_5d as number) / 20,
        4,
      );
    });

    it('skips 5d vol when fewer than 6 prices', async () => {
      // Only 5 prices → not enough for 5 log returns
      const prices = [5800, 5790, 5810, 5780, 5800];

      const features = makeFeatures({ vix: 15 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce(makeSettlements(prices)); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.realized_vol_5d).toBeUndefined();
      expect(features.rv_iv_ratio).toBeUndefined();
    });

    it('skips 10d vol when fewer than 11 prices', async () => {
      // 10 prices → only 9 log returns, not enough for 10d
      const prices = [
        5800, 5790, 5810, 5780, 5800, 5770, 5820, 5795, 5805, 5785,
      ];

      const features = makeFeatures({ vix: 15 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce(makeSettlements(prices)); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // 5d should still work (10 >= 6)
      expect(features.realized_vol_5d).toBeGreaterThan(0);
      // But 10d should not be set
      expect(features.realized_vol_10d).toBeUndefined();
    });

    it('does not set rv_iv_ratio when vix is 0', async () => {
      const prices = [5800, 5790, 5810, 5780, 5800, 5770];
      const features = makeFeatures({ vix: 0 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce(makeSettlements(prices)); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.realized_vol_5d).toBeGreaterThan(0);
      expect(features.rv_iv_ratio).toBeUndefined();
    });

    it('does not set rv_iv_ratio when vix is null', async () => {
      const prices = [5800, 5790, 5810, 5780, 5800, 5770];
      const features = makeFeatures({ vix: null });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce(makeSettlements(prices)); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.rv_iv_ratio).toBeUndefined();
    });

    it('vol calculation is annualized (sqrt(252) * 100)', async () => {
      // Use two identical constant-return prices so variance is deterministic
      // With all returns equal, variance = 0, vol = 0
      // Instead use prices that give known log returns
      const p0 = 100;
      const dailyReturn = 0.01; // 1% daily
      // 6 prices all giving same log return = 0.01
      const prices: number[] = [];
      for (let i = 0; i < 6; i++) {
        prices.push(p0 * Math.exp(-dailyReturn * i));
      }

      const features = makeFeatures({ vix: 20 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce(settlementRows(prices, DATE_STR)); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // All returns are identical (0.01), so variance ≈ 0, vol ≈ 0
      // Floating point imprecision means it's not exactly 0.
      expect(features.realized_vol_5d).toBeCloseTo(0, 5);
    });

    // The settlements are read twice: the day's own (`SELECT settlement`, the
    // end-of-day columns) and the previous day's (`SELECT date, settlement`, the
    // 10:00 CT columns). Answered by SQL text, as they are not in the queue's
    // order: the previous day's read runs last.
    function mockOutcomes(
      rows: unknown[],
      failures: { endOfDay?: Error; previousDay?: Error } = {},
    ) {
      mockSql.mockImplementation((strings: TemplateStringsArray) => {
        const text = strings.join(' ');
        if (text.includes('SELECT settlement FROM outcomes')) {
          return failures.endOfDay
            ? Promise.reject(failures.endOfDay)
            : Promise.resolve(rows);
        }
        if (text.includes('SELECT date, settlement FROM outcomes')) {
          return failures.previousDay
            ? Promise.reject(failures.previousDay)
            : Promise.resolve(rows);
        }
        return Promise.resolve([]);
      });
    }

    // D's settlement is a 5% outlier, then six alternating prices.
    const withOutlier = () => {
      const before = alternatingPrices(6);
      return settlementRows([before[0]! * 1.05, ...before], DATE_STR);
    };

    it("sets the previous-day vol and rv_iv_ratio_10ct from the settlements before the day's own", async () => {
      const features = makeFeatures({ vix: 20 });
      mockOutcomes(withOutlier());

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.prev_day_realized_vol_5d).toBeCloseTo(ALTERNATING_RV5, 3);
      // 17.389652 / 20 = 0.8694826, rounded to the 4 decimals of (6,4).
      expect(features.rv_iv_ratio_10ct).toBe(0.8695);
      // The end-of-day ratio keeps the day's own vol, the outlier included.
      expect(features.realized_vol_5d).toBeGreaterThan(30);
      expect(features.rv_iv_ratio).toBeCloseTo(
        (features.realized_vol_5d as number) / 20,
        6,
      );
      expect(features.rv_iv_ratio).not.toBeCloseTo(0.8695, 2);
    });

    it('lets a reject of the end-of-day settlements read through, so the date fails, as before', async () => {
      mockOutcomes([], { endOfDay: new Error('connection terminated') });

      await expect(
        engineerPhase2Features(
          mockSql as never,
          DATE_STR,
          makeFeatures({ vix: 20 }),
        ),
      ).rejects.toThrow('connection terminated');
    });

    it('reports morningReadOk false, and leaves only the three 10:00 CT keys unset, when the previous-day settlements read rejects', async () => {
      const features = makeFeatures({ vix: 20 });
      mockOutcomes(withOutlier(), {
        previousDay: new Error('connection terminated'),
      });

      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: true, morningReadOk: false });

      expect(features.prev_day_realized_vol_5d).toBeUndefined();
      expect(features.prev_day_realized_vol_10d).toBeUndefined();
      expect(features.rv_iv_ratio_10ct).toBeUndefined();
      // The day's own columns come from the other read, which worked.
      expect(features.realized_vol_5d).toBeGreaterThan(30);
      expect(features.rv_iv_ratio).toBeGreaterThan(1);
    });

    it('does not change feature_completeness when the previous-day settlements read rejects', async () => {
      // realized_vol_5d/10d and rv_iv_ratio count toward completeness (the
      // 10:00 CT keys do not), so a reject that took them down would move the
      // stored value across the 0.80 training gate.
      const rows = settlementRows(alternatingPrices(12), DATE_STR);
      const base = { vix: 20, spx_open: 5800, vvix: 95 };

      const worked = makeFeatures(base);
      mockOutcomes(rows);
      await engineerPhase2Features(mockSql as never, DATE_STR, worked);

      const failed = makeFeatures(base);
      mockOutcomes(rows, { previousDay: new Error('connection terminated') });
      await engineerPhase2Features(mockSql as never, DATE_STR, failed);

      // Both have the three end-of-day keys the read feeds.
      for (const features of [worked, failed]) {
        expect(features.realized_vol_5d).toEqual(expect.any(Number));
        expect(features.realized_vol_10d).toEqual(expect.any(Number));
        expect(features.rv_iv_ratio).toEqual(expect.any(Number));
      }
      expect(failed.prev_day_realized_vol_5d).toBeUndefined();
      expect(computeCompleteness(failed)).toBe(computeCompleteness(worked));
    });
  });

  // ── VIX term structure ────────────────────────────────────

  describe('VIX term structure', () => {
    it('computes vix_term_slope when vix, vix1d, vix9d all present', async () => {
      const features = makeFeatures({ vix: 20, vix1d: 18, vix9d: 22 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // slope = (vix9d - vix1d) / vix = (22 - 18) / 20 = 0.2
      expect(features.vix_term_slope).toBeCloseTo(0.2);
    });

    it('skips when vix is null', async () => {
      const features = makeFeatures({ vix: null, vix1d: 18, vix9d: 22 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.vix_term_slope).toBeUndefined();
    });

    it('skips when vix1d is null', async () => {
      const features = makeFeatures({ vix: 20, vix1d: null, vix9d: 22 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.vix_term_slope).toBeUndefined();
    });

    it('skips when vix9d is null', async () => {
      const features = makeFeatures({ vix: 20, vix1d: 18, vix9d: null });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.vix_term_slope).toBeUndefined();
    });

    it('skips when vix is 0', async () => {
      const features = makeFeatures({ vix: 0, vix1d: 18, vix9d: 22 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.vix_term_slope).toBeUndefined();
    });
  });

  // ── VVIX percentile ───────────────────────────────────────

  describe('VVIX percentile', () => {
    it('computes percentile from trailing values', async () => {
      const features = makeFeatures({ vvix: 100 });
      const vvixHistory = Array.from({ length: 20 }, (_, i) => ({
        vvix: String(80 + i * 2), // 80, 82, 84, ..., 118
      }));

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce(vvixHistory); // vvixHistory
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // vvix = 100. Values <= 100: 80,82,84,86,88,90,92,94,96,98,100 = 11 out of 20
      expect(features.vvix_percentile).toBeCloseTo(11 / 20);
    });

    it('skips when fewer than 10 trailing values', async () => {
      const features = makeFeatures({ vvix: 100 });
      const vvixHistory = Array.from({ length: 9 }, (_, i) => ({
        vvix: String(80 + i * 2),
      }));

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce(vvixHistory); // vvixHistory
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.vvix_percentile).toBeUndefined();
    });

    it('skips VVIX query entirely when vvix is null', async () => {
      const features = makeFeatures({ vvix: null });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      // No vvixHistory query because vvix is null
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows
      mockSql.mockResolvedValueOnce([]); // dpRows as of 10:00 CT
      mockSql.mockResolvedValueOnce([]); // oicRows
      mockSql.mockResolvedValueOnce([]); // tsRows
      mockSql.mockResolvedValueOnce([]); // ivMonRow
      mockSql.mockResolvedValueOnce([]); // rvRow
      mockSql.mockResolvedValueOnce([]); // previous day's vol_realized rows
      mockSql.mockResolvedValueOnce([]); // previous day's settlements

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.vvix_percentile).toBeUndefined();
      // 12 SQL calls: prevDay, settlements, eventRows, nextEvent, dpRows,
      // dpRows as of 10:00 CT, oicRows, tsRows, ivMonRow, rvRow, previous
      // vol_realized, previous settlements (no vvix query)
      expect(mockSql).toHaveBeenCalledTimes(12);
    });

    it('computes percentile = 1.0 when vvix is highest', async () => {
      const features = makeFeatures({ vvix: 200 });
      const vvixHistory = Array.from({ length: 15 }, (_, i) => ({
        vvix: String(80 + i),
      }));

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce(vvixHistory); // vvixHistory
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // All 15 values <= 200 → percentile = 1.0
      expect(features.vvix_percentile).toBeCloseTo(1.0);
    });
  });

  // ── Economic events ───────────────────────────────────────

  describe('economic events', () => {
    it('sets event_type to highest priority type present', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([
        {
          event_name: 'CPI Release',
          event_type: 'CPI',
          event_time: '08:30',
        },
        {
          event_name: 'PMI Report',
          event_type: 'PMI',
          event_time: '10:00',
        },
      ]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // CPI has higher priority than PMI
      expect(features.event_type).toBe('CPI');
      expect(features.event_count).toBe(2);
    });

    it('sets is_fomc=true when FOMC event exists', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([
        {
          event_name: 'FOMC Decision',
          event_type: 'FOMC',
          event_time: '14:00',
        },
      ]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.is_fomc).toBe(true);
      expect(features.event_type).toBe('FOMC');
      expect(features.event_count).toBe(1);
    });

    it('sets is_opex=true on 3rd Friday (day 15-21)', async () => {
      // 2026-03-20 is a Friday and day 20 → 3rd Friday
      const opexDate = '2026-03-20';
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, opexDate, features);

      expect(features.is_opex).toBe(true);
    });

    it('sets is_opex=false on non-3rd Friday', async () => {
      // 2026-03-27 is a Friday but day 27 → 4th Friday (outside 15-21)
      const nonOpexDate = '2026-03-27';
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, nonOpexDate, features);

      expect(features.is_opex).toBe(false);
    });

    it('sets is_opex=false on non-Friday', async () => {
      // 2026-03-24 is a Tuesday
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.is_opex).toBe(false);
    });

    it('sets days_to_next_event from the calendar-day gap the query returns', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([{ days_to_next: 3 }]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // 2026-03-24 to 2026-03-27 is 3 calendar days. The old JS arithmetic
      // turned the DATE into UTC midnight and subtracted noon ET, giving 2.
      expect(features.days_to_next_event).toBe(3);
    });

    it('handles no events (defaults)', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows (empty)
      mockSql.mockResolvedValueOnce([]); // nextEventRow (empty)

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.is_opex).toBe(false);
      expect(features.is_fomc).toBe(false);
      expect(features.event_count).toBe(0);
      expect(features.event_type).toBeUndefined();
      expect(features.days_to_next_event).toBeUndefined();
    });

    it('handles next event with null days_to_next', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([{ days_to_next: null }]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.days_to_next_event).toBeUndefined();
    });

    it('FOMC takes priority over CPI in event_type', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([
        { event_name: 'CPI', event_type: 'CPI', event_time: '08:30' },
        { event_name: 'FOMC', event_type: 'FOMC', event_time: '14:00' },
      ]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.event_type).toBe('FOMC');
      expect(features.is_fomc).toBe(true);
    });

    // The cases below call addEventFeatures directly with its two queries
    // queued (event rows, then the next-event gap). The rule itself is
    // tabulated under `summarizeDayEvents` in economic-event-features.test.ts; these pin how the SQL results
    // reach it.

    it('flags a scheduled decision day as FOMC even with no event rows', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await addEventFeatures(mockSql as never, '2026-07-29', features);

      expect(features.is_fomc).toBe(true);
      expect(features.event_type).toBe('FOMC');
      expect(features.event_count).toBe(0);
    });

    it('does not flag a non-decision day whose only rows are FED', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([
        { event_name: 'Fed Chair speaks', event_type: 'FED', event_time: null },
      ]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await addEventFeatures(mockSql as never, DATE_STR, features);

      expect(features.is_fomc).toBe(false);
      expect(features.event_type).toBe('FED');
      expect(features.event_count).toBe(1);
    });

    it('keeps a FOMC-typed row on a non-decision day as an unscheduled decision', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([
        { event_name: 'Emergency cut', event_type: 'FOMC', event_time: null },
      ]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await addEventFeatures(mockSql as never, DATE_STR, features);

      expect(features.is_fomc).toBe(true);
      expect(features.event_type).toBe('FOMC');
    });

    it.each([
      ['the next calendar day', '2026-03-24', 1],
      ['Friday to Monday', '2026-03-27', 3],
    ])(
      'passes the gap through for %s, with the date bound three times',
      async (_label, dateStr, gap) => {
        const features = makeFeatures();

        mockSql.mockResolvedValueOnce([]); // eventRows
        mockSql.mockResolvedValueOnce([{ days_to_next: gap }]); // nextEventRow

        await addEventFeatures(mockSql as never, dateStr, features);

        expect(features.days_to_next_event).toBe(gap);
        // The gap's `date > $1`, its `- $2::date` and the table-start
        // `> $3::date` each take the trade date.
        expect(mockSql.mock.calls[1]?.slice(1)).toEqual([
          dateStr,
          dateStr,
          dateStr,
        ]);
      },
    );

    // UW's calendar has weekly claims and several releases most days, so a
    // longer gap means missing rows (the 2026-07-22..09-07 hole), not a quiet
    // calendar.
    it.each([
      ['the largest plausible gap is kept', 10, 10],
      ['one day past it is unset', 11, undefined],
      ['a gap across the 2026 summer hole is unset', 47, undefined],
    ])('%s', async (_label, gap, expected) => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([{ days_to_next: gap }]); // nextEventRow

      await addEventFeatures(mockSql as never, DATE_STR, features);

      expect(features.days_to_next_event).toBe(expected);
    });

    // A day dated before the first economic_events row predates the table:
    // the gap to that row measures when the table began (the backfill NULLs
    // such rows, so a live rebuild must not write one back).
    it.each([
      ['before the first event row, even for a gap of 1', 1, true, undefined],
      ['on or after the first event row, the gap is kept', 1, false, 1],
      ['an empty table (NULL flag) is not before it', 3, null, 3],
    ])('%s', async (_label, gap, beforeTable, expected) => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([
        { days_to_next: gap, before_table: beforeTable },
      ]); // nextEventRow

      await addEventFeatures(mockSql as never, DATE_STR, features);

      expect(features.days_to_next_event).toBe(expected);
    });

    it('leaves days_to_next_event unset when the next-event query returns no row', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow

      await addEventFeatures(mockSql as never, DATE_STR, features);

      expect(features.days_to_next_event).toBeUndefined();
    });
  });

  // ── Max pain ──────────────────────────────────────────────

  describe('max pain', () => {
    // fetchMaxPain is mocked, but engineerPhase2Features goes on to
    // addOptionsVolumeFeatures, which calls the real uwFetch with the global
    // fetch. Left real, every test below that sets UW_API_KEY sent a request
    // to api.unusualwhales.com (answered 401, swallowed by the try/catch).
    // That call is the only fetch this block reaches, so one stub, answering an
    // empty options-volume list, covers it.
    beforeEach(() => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({ data: [] }),
      } as Response);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('sets max_pain_0dte and max_pain_dist from API response', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures({ spx_open: 5800 });

      mockedFetchMaxPain.mockResolvedValueOnce({
        kind: 'ok',
        data: [
          { expiry: '2026-03-24', max_pain: '5785.00' },
          { expiry: '2026-03-27', max_pain: '5790.00' },
        ],
      });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.max_pain_0dte).toBe(5785);
      expect(features.max_pain_dist).toBe(-15); // 5785 - 5800
      // The one request this run makes outside the mocks: options volume.
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/stock/SPX/options-volume'),
        expect.anything(),
      );
    });

    it('uses nearest monthly expiry (not exact date match)', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures({ spx_open: 5800 });

      // No exact date match, but a future expiry exists
      mockedFetchMaxPain.mockResolvedValueOnce({
        kind: 'ok',
        data: [
          { expiry: '2026-03-21', max_pain: '5700.00' }, // before dateStr → filtered out
          { expiry: '2026-03-28', max_pain: '5820.00' }, // nearest future
          { expiry: '2026-04-17', max_pain: '5850.00' },
        ],
      });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.max_pain_0dte).toBe(5820);
      expect(features.max_pain_dist).toBe(20); // 5820 - 5800
    });

    it('handles API failure gracefully (logs warning, does not throw)', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures({ spx_open: 5800 });

      mockedFetchMaxPain.mockRejectedValueOnce(new Error('API down'));

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows

      // Should not throw
      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });

      // Fallback preserved: feature stays a genuine NaN (undefined), not 0.
      expect(features.max_pain_0dte).toBeUndefined();
      // And the failure is now visible in Sentry.
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
        expect.any(Error),
      );
    });

    it('handles missing UW_API_KEY', async () => {
      delete process.env.UW_API_KEY;
      const features = makeFeatures({ spx_open: 5800 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.max_pain_0dte).toBeUndefined();
      expect(mockedFetchMaxPain).not.toHaveBeenCalled();
      // No key, so options volume makes no request either.
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    it('handles empty max pain response', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures({ spx_open: 5800 });

      mockedFetchMaxPain.mockResolvedValueOnce({ kind: 'empty' });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.max_pain_0dte).toBeUndefined();
    });

    it('skips max_pain_dist when spx_open is not present', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures(); // no spx_open

      mockedFetchMaxPain.mockResolvedValueOnce({
        kind: 'ok',
        data: [{ expiry: '2026-03-24', max_pain: '5785.00' }],
      });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.max_pain_0dte).toBe(5785);
      expect(features.max_pain_dist).toBeUndefined();
    });
  });

  // ── Dark pool ─────────────────────────────────────────────

  describe('dark pool', () => {
    function makeDpRow(overrides = {}) {
      return {
        level: 5800,
        total_premium: '500000',
        trade_count: 50,
        total_shares: 100000,
        ...overrides,
      };
    }

    it('extracts level metrics from the dark pool levels helper', async () => {
      const features = makeFeatures({ spx_open: 5795 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([
        makeDpRow({ level: 5800, total_premium: '500000' }),
        makeDpRow({ level: 5810, total_premium: '300000' }),
      ]); // dpRows

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.dp_total_premium).toBe(800000);
      expect(features.dp_cluster_count).toBe(2);
    });

    it('computes dp_top_cluster_dist from top level vs spx_open', async () => {
      const features = makeFeatures({ spx_open: 5800 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([
        makeDpRow({ level: 5810, total_premium: '500000' }),
        makeDpRow({ level: 5790, total_premium: '300000' }),
      ]); // dpRows

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // 5810 - 5800 = 10
      expect(features.dp_top_cluster_dist).toBe(10);
    });

    it('computes dp_support and dp_resistance relative to spx_open', async () => {
      const features = makeFeatures({ spx_open: 5805 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([
        makeDpRow({ level: 5810, total_premium: '500000' }), // above
        makeDpRow({ level: 5800, total_premium: '300000' }), // below
        makeDpRow({ level: 5790, total_premium: '200000' }), // below
      ]); // dpRows

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.dp_support_premium).toBe(500000); // 300K + 200K
      expect(features.dp_resistance_premium).toBe(500000); // 500K
      expect(features.dp_support_resistance_ratio).toBe(1.0);
    });

    it('computes dp_concentration as top level / total', async () => {
      const features = makeFeatures({ spx_open: 5800 });

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([
        makeDpRow({ level: 5800, total_premium: '750000' }),
        makeDpRow({ level: 5810, total_premium: '250000' }),
      ]); // dpRows

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // 750K / 1M = 0.75
      expect(features.dp_concentration).toBe(0.75);
    });

    it('skips position features when spx_open is null', async () => {
      const features = makeFeatures(); // no spx_open

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([
        makeDpRow({ level: 5810, total_premium: '500000' }),
      ]); // dpRows

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // Total and count should still work
      expect(features.dp_total_premium).toBe(500000);
      expect(features.dp_cluster_count).toBe(1);
      // Position-dependent features should be undefined
      expect(features.dp_top_cluster_dist).toBeUndefined();
      expect(features.dp_support_premium).toBeUndefined();
      expect(features.dp_resistance_premium).toBeUndefined();
      expect(features.dp_support_resistance_ratio).toBeUndefined();
    });

    it('handles no dark pool data', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows (empty)

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.dp_total_premium).toBeUndefined();
    });

    it('handles dark pool query failure gracefully', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockRejectedValueOnce(new Error('DB error')); // dpRows fails

      // Should not throw, and says the read failed.
      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: false, morningReadOk: true });

      // Fallback preserved: feature left undefined.
      expect(features.dp_total_premium).toBeUndefined();
      // Failure surfaced to Sentry.
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
        expect.any(Error),
      );
    });

    // The overwrite signal: dpReadOk is true when the read resolved, whatever
    // it returned. No prints is a data state (dpDayComplete reads it), not a
    // failed read.
    it('reports dpReadOk true when the read returns levels', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      for (let i = 0; i < 4; i++) mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([makeDpRow()]); // dpRows

      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });
      expect(features.dp_cluster_count).toBe(1);
    });

    it('reports dpReadOk true when the read returns no rows', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      for (let i = 0; i < 4; i++) mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]); // dpRows, empty

      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });
      expect(features.dp_cluster_count).toBeUndefined();
    });

    it('reports dpReadOk false when the read rejects, and still captures the error', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      const failure = new Error('connection lost');
      for (let i = 0; i < 4; i++) mockSql.mockResolvedValueOnce([]);
      mockSql.mockRejectedValueOnce(failure); // dpRows fails

      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: false, morningReadOk: true });
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(failure);
    });

    it('reports dpReadOk and morningReadOk false when only the read as of 10:00 CT rejects', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      const failure = new Error('connection lost');
      for (let i = 0; i < 4; i++) mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([makeDpRow()]); // dpRows
      mockSql.mockRejectedValueOnce(failure); // dpRows as of 10:00 CT fails

      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: false, morningReadOk: false });
      // The day's own values are there, the morning ones are not.
      expect(features.dp_cluster_count).toBe(1);
      expect(features.dp_cluster_count_10ct).toBeUndefined();
    });

    it('completeness is unchanged by the signal', async () => {
      // The signal comes back beside the features, never inside them: a key
      // in `features` would count in computeCompleteness. The three reads
      // below give dpReadOk true, true and false, and the same completeness
      // (the dp_* keys are nullable, so they do not count either way).
      const runWith = async (dpRead: unknown[] | Error) => {
        mockSql.mockReset();
        mockSql.mockResolvedValue([]);
        for (let i = 0; i < 4; i++) mockSql.mockResolvedValueOnce([]);
        if (dpRead instanceof Error) mockSql.mockRejectedValueOnce(dpRead);
        else mockSql.mockResolvedValueOnce(dpRead);
        const features = makeFeatures({ vix: 18.5, spx_open: 5800 });
        const result = await engineerPhase2Features(
          mockSql as never,
          DATE_STR,
          features,
        );
        return { features, result };
      };

      const withLevels = await runWith([makeDpRow()]);
      const empty = await runWith([]);
      const failed = await runWith(new Error('connection lost'));

      expect(withLevels.result.dpReadOk).toBe(true);
      expect(empty.result.dpReadOk).toBe(true);
      expect(failed.result.dpReadOk).toBe(false);
      for (const { features } of [withLevels, empty, failed]) {
        expect(features).not.toHaveProperty('dpReadOk');
      }
      expect(computeCompleteness(withLevels.features)).toBe(
        computeCompleteness(empty.features),
      );
      expect(computeCompleteness(failed.features)).toBe(
        computeCompleteness(empty.features),
      );
    });
  });

  // ── Options volume ────────────────────────────────────────

  describe('options volume', () => {
    const mockOVData = {
      call_volume: '150000',
      put_volume: '200000',
      call_open_interest: '500000',
      put_open_interest: '600000',
      call_premium: '1500000.50',
      put_premium: '2000000.75',
      bullish_premium: '800000',
      bearish_premium: '1200000',
      call_volume_ask_side: '80000',
      put_volume_bid_side: '90000',
      avg_30_day_call_volume: '120000',
      avg_30_day_put_volume: '180000',
    };

    /** Set up all preceding SQL mocks (prevDay, settlements, events, nextEvent, dpRows twice). */
    function prefillSqlMocks() {
      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows
      mockSql.mockResolvedValueOnce([]); // dpRows as of 10:00 CT
    }

    /**
     * The endpoint's reply for DATE_STR: a row without its own `date` is
     * stamped with it, so the parsing tests below, which do not care about
     * the date, stay as they were. Date selection has its own tests in
     * 'addOptionsVolumeFeatures (isolated)'.
     */
    function mockFetchOK(data: unknown) {
      const rows = Array.isArray(data) ? data : [data];
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: rows.map((row: Record<string, unknown>) => ({
            date: DATE_STR,
            ...row,
          })),
        }),
      } as Response);
    }

    function mockFetchFail() {
      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
        new Error('Network error'),
      );
    }

    function mockFetchNotOK() {
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: false,
        status: 500,
        headers: new Headers(),
        text: async () => 'upstream down',
        json: async () => ({}),
      } as Response);
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('parses all raw fields', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();
      mockFetchOK(mockOVData);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.opt_call_volume).toBe(150000);
      expect(features.opt_put_volume).toBe(200000);
      expect(features.opt_call_oi).toBe(500000);
      expect(features.opt_put_oi).toBe(600000);
      expect(features.opt_call_premium).toBeCloseTo(1500000.5);
      expect(features.opt_put_premium).toBeCloseTo(2000000.75);
      expect(features.opt_bullish_premium).toBe(800000);
      expect(features.opt_bearish_premium).toBe(1200000);
      expect(features.opt_call_vol_ask).toBe(80000);
      expect(features.opt_put_vol_bid).toBe(90000);
    });

    it('computes derived ratios: vol_pcr, oi_pcr, premium_ratio', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();
      mockFetchOK(mockOVData);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // vol_pcr = putVol / callVol = 200000 / 150000
      expect(features.opt_vol_pcr).toBeCloseTo(200000 / 150000);
      // oi_pcr = putOI / callOI = 600000 / 500000
      expect(features.opt_oi_pcr).toBeCloseTo(600000 / 500000);
      // premium_ratio = bullPrem / (bullPrem + bearPrem) = 800000 / 2000000
      expect(features.opt_premium_ratio).toBeCloseTo(800000 / 2000000);
    });

    it('computes vol_vs_avg30 ratios', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();
      mockFetchOK(mockOVData);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // call: 150000 / 120000 = 1.25
      expect(features.opt_call_vol_vs_avg30).toBeCloseTo(1.25);
      // put: 200000 / 180000 ≈ 1.111
      expect(features.opt_put_vol_vs_avg30).toBeCloseTo(200000 / 180000);
    });

    it('fills both groups through the orchestrator, from one request: the date’s row and its previous trading day’s', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();
      // DATE_STR is Tue 2026-03-24; Mon 03-23 is its previous trading day.
      mockFetchOK([
        mockOVData,
        {
          ...mockOVData,
          date: '2026-03-23',
          call_volume: '300000',
          put_volume: '150000',
        },
      ]);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.opt_call_volume).toBe(150000);
      expect(features.opt_put_volume).toBe(200000);
      expect(features.prev_day_opt_call_volume).toBe(300000);
      expect(features.prev_day_opt_put_volume).toBe(150000);
      expect(features.prev_day_opt_vol_pcr).toBeCloseTo(0.5);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    it('handles division by zero (callVol=0)', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();
      mockFetchOK({
        ...mockOVData,
        call_volume: '0',
        call_open_interest: '0',
        avg_30_day_call_volume: '0',
      });

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // callVol = 0 → opt_vol_pcr should not be set
      expect(features.opt_vol_pcr).toBeUndefined();
      // callOI = 0 → opt_oi_pcr should not be set
      expect(features.opt_oi_pcr).toBeUndefined();
      // avg30Call = 0 → opt_call_vol_vs_avg30 should not be set
      expect(features.opt_call_vol_vs_avg30).toBeUndefined();
      // The null-or-zero check: callVol=0 → opt_call_volume = null (falsy → null)
      expect(features.opt_call_volume).toBeNull();
    });

    it('handles division by zero (bullPrem + bearPrem = 0)', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();
      mockFetchOK({
        ...mockOVData,
        bullish_premium: '0',
        bearish_premium: '0',
      });

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.opt_premium_ratio).toBeUndefined();
    });

    it('handles API failure gracefully', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();
      mockFetchFail();

      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });

      // Fallback preserved: feature left undefined, in both groups.
      expect(features.opt_call_volume).toBeUndefined();
      expect(features.prev_day_opt_call_volume).toBeUndefined();
      // Failure surfaced to Sentry.
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
        expect.any(Error),
      );
    });

    it('handles non-OK API response', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();
      mockFetchNotOK();

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.opt_call_volume).toBeUndefined();
      expect(features.prev_day_opt_call_volume).toBeUndefined();
      // The UW HTTP error itself is captured (later helpers in the run may
      // capture their own errors, so pick this one out).
      const uwErrors = vi
        .mocked(Sentry.captureException)
        .mock.calls.map(([err]) => err)
        .filter((err) => err instanceof UwHttpError);
      expect(uwErrors).toHaveLength(1);
      expect(uwErrors[0]).toMatchObject({
        status: 500,
        message: 'UW API 500: upstream down',
      });
    });

    it('handles missing UW_API_KEY', async () => {
      delete process.env.UW_API_KEY;
      const features = makeFeatures();
      prefillSqlMocks();
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.opt_call_volume).toBeUndefined();
      expect(features.prev_day_opt_call_volume).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('handles empty data array from API', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: [] }),
      } as Response);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.opt_call_volume).toBeUndefined();
      expect(features.prev_day_opt_call_volume).toBeUndefined();
    });

    it('handles non-array data from API', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => ({ data: null }),
      } as Response);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.opt_call_volume).toBeUndefined();
      expect(features.prev_day_opt_call_volume).toBeUndefined();
    });

    it('treats missing fields as zero via fallback parsing', async () => {
      process.env.UW_API_KEY = 'test-key';
      const features = makeFeatures();
      prefillSqlMocks();
      // All fields missing → should parse as 0 → stored as null (falsy)
      mockFetchOK({});

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.opt_call_volume).toBeNull();
      expect(features.opt_put_volume).toBeNull();
    });
  });

  // ── OI change features ───────────────────────────────────

  describe('OI change features', () => {
    /**
     * Set up all preceding SQL mocks (prevDay, settlements, events,
     * nextEvent, dpRows twice) so the OI change section runs next.
     * No UW_API_KEY → skips max pain & options volume fetches.
     */
    function prefillForOic() {
      delete process.env.UW_API_KEY;
      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows
      mockSql.mockResolvedValueOnce([]); // dpRows as of 10:00 CT
    }

    /** Suffix SQL mocks for vol surface (tsRows, ivMonRow, rvRow). */
    function suffixVolSurface() {
      mockSql.mockResolvedValueOnce([]); // tsRows
      mockSql.mockResolvedValueOnce([]); // ivMonRow
      mockSql.mockResolvedValueOnce([]); // rvRow
    }

    it('computes net OI change and call/put splits', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      prefillForOic();

      mockSql.mockResolvedValueOnce([
        {
          option_symbol: 'SPX260324C05800',
          strike: 5800,
          is_call: true,
          oi_diff: 1000,
          prev_ask_volume: 500,
          prev_bid_volume: 200,
          prev_multi_leg_volume: 100,
          prev_total_premium: 150000,
        },
        {
          option_symbol: 'SPX260324P05750',
          strike: 5750,
          is_call: false,
          oi_diff: -600,
          prev_ask_volume: 300,
          prev_bid_volume: 400,
          prev_multi_leg_volume: 50,
          prev_total_premium: 80000,
        },
      ]); // oicRows

      suffixVolSurface();

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.oic_net_oi_change).toBe(400); // 1000 + (-600)
      expect(features.oic_call_oi_change).toBe(1000);
      expect(features.oic_put_oi_change).toBe(-600);
      expect(features.oic_oi_change_pcr).toBeCloseTo(-600 / 1000, 4);
      expect(features.oic_net_premium).toBe(230000); // 150000 + 80000
      expect(features.oic_call_premium).toBe(150000);
      expect(features.oic_put_premium).toBe(80000);
    });

    it('computes ask ratio and multi-leg percentage', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      prefillForOic();

      mockSql.mockResolvedValueOnce([
        {
          option_symbol: 'SPX260324C05800',
          strike: 5800,
          is_call: true,
          oi_diff: 500,
          prev_ask_volume: 600,
          prev_bid_volume: 400,
          prev_multi_leg_volume: 200,
          prev_total_premium: 100000,
        },
      ]); // oicRows

      suffixVolSurface();

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // totalVol = 600 + 400 = 1000, ask ratio = 600/1000 = 0.6
      expect(features.oic_ask_ratio).toBeCloseTo(0.6, 4);
      // allVol = 600 + 400 + 200 = 1200, multi-leg pct = 200/1200
      expect(features.oic_multi_leg_pct).toBeCloseTo(200 / 1200, 4);
    });

    it('computes top strike distance from spx_open', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      prefillForOic();

      mockSql.mockResolvedValueOnce([
        {
          option_symbol: 'SPX260324C05830',
          strike: 5830,
          is_call: true,
          oi_diff: 2000,
          prev_ask_volume: 100,
          prev_bid_volume: 100,
          prev_multi_leg_volume: 0,
          prev_total_premium: 50000,
        },
        {
          option_symbol: 'SPX260324P05770',
          strike: 5770,
          is_call: false,
          oi_diff: -500,
          prev_ask_volume: 100,
          prev_bid_volume: 100,
          prev_multi_leg_volume: 0,
          prev_total_premium: 30000,
        },
      ]); // oicRows

      suffixVolSurface();

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // Top strike by abs diff = 5830 (2000 > 500), dist = 5830 - 5800 = 30
      expect(features.oic_top_strike_dist).toBe(30);
    });

    it('computes concentration (top 5 / total abs OI change)', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      prefillForOic();

      // 6 rows: top 5 have abs diffs 600,500,400,300,200 = 2000; 6th = 100
      // Total = 2100; concentration = 2000/2100
      const oicRows = [600, 500, 400, 300, 200, 100].map((diff, i) => ({
        option_symbol: `SPX${5800 + i * 5}C`,
        strike: 5800 + i * 5,
        is_call: true,
        oi_diff: diff,
        prev_ask_volume: 100,
        prev_bid_volume: 100,
        prev_multi_leg_volume: 0,
        prev_total_premium: 10000,
      }));

      mockSql.mockResolvedValueOnce(oicRows); // oicRows
      suffixVolSurface();

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.oic_concentration).toBeCloseTo(2000 / 2100, 4);
    });

    it('sets null for ratios when call OI change is zero', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      prefillForOic();

      mockSql.mockResolvedValueOnce([
        {
          option_symbol: 'SPX260324P05750',
          strike: 5750,
          is_call: false,
          oi_diff: -600,
          prev_ask_volume: 0,
          prev_bid_volume: 0,
          prev_multi_leg_volume: 0,
          prev_total_premium: 0,
        },
      ]); // oicRows — only puts, callOiChange = 0

      suffixVolSurface();

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // callOiChange = 0 → pcr = null
      expect(features.oic_oi_change_pcr).toBeNull();
      // totalVol = 0 → ask ratio = null
      expect(features.oic_ask_ratio).toBeNull();
      // allVol = 0 → multi-leg pct = null
      expect(features.oic_multi_leg_pct).toBeNull();
    });

    it('handles empty OI change data (no oicRows)', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      prefillForOic();
      mockSql.mockResolvedValueOnce([]); // oicRows (empty)
      suffixVolSurface();

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.oic_net_oi_change).toBeUndefined();
      expect(features.oic_concentration).toBeUndefined();
    });

    it('handles OI change query failure gracefully', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      prefillForOic();
      mockSql.mockRejectedValueOnce(new Error('DB error')); // oicRows fails
      suffixVolSurface();

      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });

      // Fallback preserved: feature left undefined.
      expect(features.oic_net_oi_change).toBeUndefined();
      // Failure surfaced to Sentry.
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
        expect.any(Error),
      );
    });

    it('sets null for concentration when total abs diff is zero', async () => {
      const features = makeFeatures({ spx_open: 5800 });
      prefillForOic();

      mockSql.mockResolvedValueOnce([
        {
          option_symbol: 'SPX260324C05800',
          strike: 5800,
          is_call: true,
          oi_diff: 0,
          prev_ask_volume: 100,
          prev_bid_volume: 100,
          prev_multi_leg_volume: 0,
          prev_total_premium: 10000,
        },
      ]); // oicRows with zero diff

      suffixVolSurface();

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.oic_concentration).toBeNull();
    });
  });

  // ── Vol surface features ────────────────────────────────

  describe('vol surface features', () => {
    /**
     * Set up all preceding SQL mocks so we reach the vol surface section.
     * No UW_API_KEY → skips max pain & options volume.
     */
    function prefillForVolSurface() {
      delete process.env.UW_API_KEY;
      mockSql.mockResolvedValueOnce([]); // prevDayRows
      mockSql.mockResolvedValueOnce([]); // settlements
      mockSql.mockResolvedValueOnce([]); // eventRows
      mockSql.mockResolvedValueOnce([]); // nextEventRow
      mockSql.mockResolvedValueOnce([]); // dpRows
      mockSql.mockResolvedValueOnce([]); // dpRows as of 10:00 CT
      mockSql.mockResolvedValueOnce([]); // oicRows
    }

    it('computes iv_ts_spread and iv_ts_contango when contango', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      // tsRows: one point at 30 DTE with vol=25
      mockSql.mockResolvedValueOnce([{ days: 30, volatility: 25 }]); // tsRows

      // ivMonRow: 0DTE vol = 20 (lower than 30D → contango)
      mockSql.mockResolvedValueOnce([{ volatility: 20 }]); // ivMonRow

      // rvRow: empty
      mockSql.mockResolvedValueOnce([]); // rvRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // spread = 20 - 25 = -5
      expect(features.iv_ts_spread).toBeCloseTo(-5, 4);
      // contango = 0DTE < 30D → true
      expect(features.iv_ts_contango).toBe(true);
      // slope = (20 - 25) / 25 = -0.2
      expect(features.iv_ts_slope_0d_30d).toBeCloseTo(-0.2, 4);
    });

    it('computes iv_ts_contango=false when inverted (0DTE > 30D)', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockResolvedValueOnce([{ days: 30, volatility: 18 }]); // tsRows

      mockSql.mockResolvedValueOnce([{ volatility: 25 }]); // ivMonRow — 25 > 18 → inverted

      mockSql.mockResolvedValueOnce([]); // rvRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.iv_ts_spread).toBeCloseTo(7, 4); // 25 - 18
      expect(features.iv_ts_contango).toBe(false);
      expect(features.iv_ts_slope_0d_30d).toBeCloseTo(7 / 18, 4);
    });

    it('finds closest point to 30 DTE from multiple term structure rows', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockResolvedValueOnce([
        { days: 15, volatility: 22 },
        { days: 28, volatility: 20 }, // closest to 30
        { days: 60, volatility: 18 },
      ]); // tsRows

      mockSql.mockResolvedValueOnce([{ volatility: 24 }]); // ivMonRow — 0DTE vol

      mockSql.mockResolvedValueOnce([]); // rvRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // 30D point is the 28-DTE row (vol=20)
      // spread = 24 - 20 = 4
      expect(features.iv_ts_spread).toBeCloseTo(4, 4);
      expect(features.iv_ts_contango).toBe(false);
    });

    it('skips term structure features when no ivMonRow (zeroDteVol is null)', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockResolvedValueOnce([{ days: 30, volatility: 20 }]); // tsRows

      mockSql.mockResolvedValueOnce([]); // ivMonRow — empty → zeroDteVol = null

      mockSql.mockResolvedValueOnce([]); // rvRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.iv_ts_spread).toBeUndefined();
      expect(features.iv_ts_contango).toBeUndefined();
      expect(features.iv_ts_slope_0d_30d).toBeUndefined();
    });

    it('skips term structure features when tsRows is empty', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockResolvedValueOnce([]); // tsRows — empty

      mockSql.mockResolvedValueOnce([{ volatility: 24 }]); // ivMonRow

      mockSql.mockResolvedValueOnce([]); // rvRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.iv_ts_spread).toBeUndefined();
      expect(features.iv_ts_contango).toBeUndefined();
    });

    it('sets null for iv_ts_slope_0d_30d when thirtyD vol is 0', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockResolvedValueOnce([{ days: 30, volatility: 0 }]); // tsRows — vol=0

      mockSql.mockResolvedValueOnce([{ volatility: 20 }]); // ivMonRow

      mockSql.mockResolvedValueOnce([]); // rvRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // spread and contango should still be set
      expect(features.iv_ts_spread).toBeCloseTo(20, 4); // 20 - 0
      expect(features.iv_ts_contango).toBe(false);
      // slope should be null (thirtyD.vol = 0 → division guard)
      expect(features.iv_ts_slope_0d_30d).toBeNull();
    });

    it('populates realized vol fields from vol_realized table', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockResolvedValueOnce([]); // tsRows
      mockSql.mockResolvedValueOnce([]); // ivMonRow

      mockSql.mockResolvedValueOnce([
        {
          rv_30d: '15.2',
          iv_rv_spread: '4.8',
          iv_overpricing_pct: '31.5',
          iv_rank: '55.0',
        },
      ]); // rvRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.uw_rv_30d).toBeCloseTo(15.2);
      expect(features.uw_iv_rv_spread).toBeCloseTo(4.8);
      expect(features.uw_iv_overpricing_pct).toBeCloseTo(31.5);
      expect(features.iv_rank).toBeCloseTo(55.0);
    });

    it('handles null values in rvRow via num()', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockResolvedValueOnce([]); // tsRows
      mockSql.mockResolvedValueOnce([]); // ivMonRow

      mockSql.mockResolvedValueOnce([
        {
          rv_30d: null,
          iv_rv_spread: '',
          iv_overpricing_pct: 'not-a-number',
          iv_rank: '55.0',
        },
      ]); // rvRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.uw_rv_30d).toBeNull();
      expect(features.uw_iv_rv_spread).toBeNull();
      expect(features.uw_iv_overpricing_pct).toBeNull();
      expect(features.iv_rank).toBeCloseTo(55.0);
    });

    it('skips rv fields when rvRow is empty', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockResolvedValueOnce([]); // tsRows
      mockSql.mockResolvedValueOnce([]); // ivMonRow
      mockSql.mockResolvedValueOnce([]); // rvRow

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      expect(features.uw_rv_30d).toBeUndefined();
      expect(features.iv_rank).toBeUndefined();
    });

    it('handles vol surface query failure gracefully', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockRejectedValueOnce(new Error('DB error')); // tsRows fails

      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });

      // Fallback preserved: features left undefined.
      expect(features.iv_ts_spread).toBeUndefined();
      expect(features.uw_rv_30d).toBeUndefined();
      // Failure surfaced to Sentry.
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
        expect.any(Error),
      );
    });

    it('sets prev_day_iv_rank from the previous trading day vol_realized row', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockResolvedValueOnce([]); // tsRows
      mockSql.mockResolvedValueOnce([]); // ivMonRow
      mockSql.mockResolvedValueOnce([]); // rvRow
      mockSql.mockResolvedValueOnce([
        { date: priorTradingDay(DATE_STR), iv_rank: '62.50' },
      ]); // previous day's row

      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });

      expect(features.prev_day_iv_rank).toBe(62.5);
    });

    it('reports morningReadOk false, and leaves prev_day_iv_rank unset, when its read rejects', async () => {
      const features = makeFeatures();
      prefillForVolSurface();

      mockSql.mockResolvedValueOnce([]); // tsRows
      mockSql.mockResolvedValueOnce([]); // ivMonRow
      mockSql.mockResolvedValueOnce([]); // rvRow
      mockSql.mockRejectedValueOnce(new Error('connection terminated')); // previous day's row

      await expect(
        engineerPhase2Features(mockSql as never, DATE_STR, features),
      ).resolves.toEqual({ dpReadOk: true, morningReadOk: false });

      expect(features.prev_day_iv_rank).toBeUndefined();
    });
  });

  // ── Integration: full pipeline ────────────────────────────

  describe('integration', () => {
    it('processes all feature sections in order without errors', async () => {
      process.env.UW_API_KEY = 'test-key';

      const features = makeFeatures({
        vix: 18.5,
        vix1d: 17,
        vix9d: 20,
        vvix: 95,
        spx_open: 5800,
      });

      // Query 1: prevDayRows
      mockSql.mockResolvedValueOnce([
        {
          date: '2026-03-23',
          day_range_pts: 42,
          close_vs_open: 5.2,
          vix_close: '17.0',
          direction: 'UP',
          range_cat: 'NORMAL',
        },
      ]);

      // Query 2: settlements (11 prices for full vol)
      const settlements = settlementRows(
        Array.from({ length: 11 }, (_, i) => 5800 - i * 3 + (i % 3) * 5),
        DATE_STR,
      );
      mockSql.mockResolvedValueOnce(settlements);

      // Query 3: vvixHistory (20 values)
      const vvixHistory = Array.from({ length: 20 }, (_, i) => ({
        vvix: String(80 + i * 2),
      }));
      mockSql.mockResolvedValueOnce(vvixHistory);

      // Query 4: eventRows
      mockSql.mockResolvedValueOnce([
        { event_name: 'CPI Release', event_type: 'CPI', event_time: '08:30' },
      ]);

      // Query 5: nextEventRow
      mockSql.mockResolvedValueOnce([{ days_to_next: 3 }]);

      // Max pain
      mockedFetchMaxPain.mockResolvedValueOnce({
        kind: 'ok',
        data: [{ expiry: '2026-03-24', max_pain: '5785.00' }],
      });

      // Query 6: dpRows (dark_pool_prints via dark-pool-query)
      mockSql.mockResolvedValueOnce([
        {
          level: 5810,
          total_premium: '500000',
          trade_count: 100,
          total_shares: 50000,
        },
      ]);

      // Options volume fetch
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          data: [
            {
              date: DATE_STR,
              call_volume: '150000',
              put_volume: '200000',
              call_open_interest: '500000',
              put_open_interest: '600000',
              call_premium: '1500000',
              put_premium: '2000000',
              bullish_premium: '800000',
              bearish_premium: '1200000',
              call_volume_ask_side: '80000',
              put_volume_bid_side: '90000',
              avg_30_day_call_volume: '120000',
              avg_30_day_put_volume: '180000',
            },
          ],
        }),
      } as Response);

      await engineerPhase2Features(mockSql as never, DATE_STR, features);

      // Verify key features from each section
      expect(features.prev_day_range_pts).toBe(42);
      expect(features.realized_vol_5d).toBeGreaterThan(0);
      expect(features.realized_vol_10d).toBeGreaterThan(0);
      expect(features.rv_iv_ratio).toBeGreaterThan(0);
      expect(features.vix_term_slope).toBeCloseTo((20 - 17) / 18.5);
      expect(features.vvix_percentile).toBeDefined();
      expect(features.event_type).toBe('CPI');
      expect(features.event_count).toBe(1);
      expect(features.days_to_next_event).toBe(3);
      expect(features.max_pain_0dte).toBe(5785);
      expect(features.max_pain_dist).toBe(-15);
      expect(features.dp_total_premium).toBe(500000);
      expect(features.dp_cluster_count).toBe(1);
      expect(features.opt_call_volume).toBe(150000);
      expect(features.opt_vol_pcr).toBeCloseTo(200000 / 150000);
    });
  });
});

// ── isWithinUWWindow helper ────────────────────────────────

describe('isWithinUWWindow', () => {
  // Pin a synthetic "today" so tests are deterministic regardless of
  // when the suite runs.
  const TODAY = new Date('2026-04-07T12:00:00.000Z');

  it('returns true when dateStr is today', () => {
    expect(isWithinUWWindow('2026-04-07', TODAY)).toBe(true);
  });

  it('returns true for a future date (UW returns empty, not 403)', () => {
    expect(isWithinUWWindow('2026-05-01', TODAY)).toBe(true);
  });

  it('returns true when dateStr is roughly 25 trading days ago', () => {
    // ~25 trading days ≈ 35 calendar days → 2026-04-07 minus 35 days ≈
    // 2026-03-03. Well inside the 44-calendar-day approximation.
    expect(isWithinUWWindow('2026-03-03', TODAY)).toBe(true);
  });

  it('returns false when dateStr is roughly 40 trading days ago', () => {
    // ~40 trading days ≈ 56 calendar days → 2026-02-10. Outside the
    // 44-day window, so UW would 403 and we should skip.
    expect(isWithinUWWindow('2026-02-10', TODAY)).toBe(false);
  });

  it('returns true at the exact 30-trading-day calendar boundary', () => {
    // 44 calendar days before 2026-04-07 = 2026-02-22. The helper uses
    // ceil(30 * 7/5) + 2 = 44 calendar days, inclusive. Any date
    // on-or-after 2026-02-22 should be within the window.
    expect(isWithinUWWindow('2026-02-22', TODAY)).toBe(true);
    // One calendar day outside the boundary should be excluded.
    expect(isWithinUWWindow('2026-02-21', TODAY)).toBe(false);
  });

  it('returns false for an invalid date string', () => {
    expect(isWithinUWWindow('not-a-date', TODAY)).toBe(false);
  });

  it('respects a custom `days` parameter', () => {
    // 10 trading days ≈ ceil(14) + 2 = 16 calendar days.
    // 2026-04-07 - 16 = 2026-03-22 (boundary, inclusive).
    expect(isWithinUWWindow('2026-03-22', TODAY, 10)).toBe(true);
    expect(isWithinUWWindow('2026-03-21', TODAY, 10)).toBe(false);
  });
});

// ── Per-phase isolation tests ─────────────────────────────────
//
// Each helper extracted from the legacy 490-LOC `engineerPhase2Features`
// is independently testable via these focused unit tests. The
// orchestrator's tests above exercise the full sequenced behaviour;
// these tests pin individual helpers' contracts so a future
// refactor that breaks one helper fails its own test rather than only
// surfacing through orchestrator-level mock-sequence drift.

describe('addPrevDayFeatures (isolated)', () => {
  const DATE_STR = '2026-03-24';
  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('populates prev_day_* and prev_day_vix_change from outcomes + features.vix', async () => {
    const features: FeatureRow = { vix: 18.5 };
    mockSql.mockResolvedValueOnce([
      {
        date: '2026-03-23',
        day_range_pts: 55,
        close_vs_open: -3.1,
        vix_close: '17.0',
        direction: 'DOWN',
        range_cat: 'NORMAL',
      },
    ]);

    await addPrevDayFeatures(mockSql as never, DATE_STR, features);

    expect(features.prev_day_range_pts).toBe(55);
    expect(features.prev_day_direction).toBe('DOWN');
    expect(features.prev_day_range_cat).toBe('NORMAL');
    expect(features.prev_day_vix_change).toBeCloseTo(1.5, 6);
  });

  it('leaves features unchanged when outcomes table is empty', async () => {
    const features: FeatureRow = { vix: 18.5 };
    mockSql.mockResolvedValueOnce([]);

    await addPrevDayFeatures(mockSql as never, DATE_STR, features);

    expect(features.prev_day_range_pts).toBeUndefined();
    expect(features.prev_day_vix_change).toBeUndefined();
  });
});

describe('addRealizedVolFeatures (isolated)', () => {
  const DATE_STR = '2026-03-24';
  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('computes realized_vol_5d (annualized) when 6+ settlements available', async () => {
    // Six prices => five log returns. Mostly flat → small RV.
    mockSql.mockResolvedValueOnce(
      settlementRows([5800, 5810, 5805, 5815, 5800, 5820], DATE_STR),
    );

    const features: FeatureRow = {};
    await addRealizedVolFeatures(mockSql as never, DATE_STR, features);

    // Sanity: should be a positive finite number (annualized %).
    expect(features.realized_vol_5d).toBeGreaterThan(0);
    expect(Number.isFinite(features.realized_vol_5d as number)).toBe(true);
    expect(features.realized_vol_10d).toBeUndefined();
  });

  it('also computes realized_vol_10d when 11+ settlements available', async () => {
    const prices = Array.from({ length: 11 }, (_, i) => 5800 + i * 2);
    mockSql.mockResolvedValueOnce(settlementRows(prices, DATE_STR));

    const features: FeatureRow = {};
    await addRealizedVolFeatures(mockSql as never, DATE_STR, features);

    expect(features.realized_vol_5d).toBeGreaterThan(0);
    expect(features.realized_vol_10d).toBeGreaterThan(0);
  });

  it('skips both metrics with fewer than 6 settlements', async () => {
    mockSql.mockResolvedValueOnce(settlementRows([5800, 5810, 5820], DATE_STR));

    const features: FeatureRow = {};
    await addRealizedVolFeatures(mockSql as never, DATE_STR, features);

    expect(features.realized_vol_5d).toBeUndefined();
    expect(features.realized_vol_10d).toBeUndefined();
  });

  it('asks for the 11 newest settlements dated D or earlier, as it always has', async () => {
    await addRealizedVolFeatures(mockSql as never, DATE_STR, {});

    const call = mockSql.mock.calls[0]!;
    const text = (call[0] as TemplateStringsArray).join(' ');
    expect(text).toMatch(/SELECT\s+settlement\s+FROM\s+outcomes/);
    expect(text).toContain('date <=');
    expect(text).toContain('LIMIT 11');
    expect(call[1]).toBe(DATE_STR);
  });

  it('lets a reject of its read through, so the date fails, as it did before the 10:00 CT features', async () => {
    // Not a morning read: the day's own columns count toward completeness, and
    // a date written without them would move its stored feature_completeness.
    const failure = new Error('connection terminated');
    mockSql.mockRejectedValueOnce(failure);

    const features: FeatureRow = {};
    await expect(
      addRealizedVolFeatures(mockSql as never, DATE_STR, features),
    ).rejects.toBe(failure);
    expect(features).toEqual({});
    expect(vi.mocked(Sentry.captureException)).not.toHaveBeenCalled();
  });
});

describe('addRealizedIvRatioFeatures (isolated, pure)', () => {
  it('computes rv_iv_ratio = realized_vol_5d / vix when both present', () => {
    const features: FeatureRow = { vix: 20, realized_vol_5d: 30 };
    addRealizedIvRatioFeatures(features);
    expect(features.rv_iv_ratio).toBe(1.5);
  });

  it('leaves rv_iv_ratio undefined when realized_vol_5d missing', () => {
    const features: FeatureRow = { vix: 20 };
    addRealizedIvRatioFeatures(features);
    expect(features.rv_iv_ratio).toBeUndefined();
  });

  it('leaves rv_iv_ratio undefined when vix is 0', () => {
    const features: FeatureRow = { vix: 0, realized_vol_5d: 30 };
    addRealizedIvRatioFeatures(features);
    expect(features.rv_iv_ratio).toBeUndefined();
  });

  it('does not touch rv_iv_ratio_10ct, which the previous-day read sets', () => {
    const features: FeatureRow = {
      vix: 20,
      realized_vol_5d: 30,
      prev_day_realized_vol_5d: 12,
    };
    addRealizedIvRatioFeatures(features);
    expect(features.rv_iv_ratio_10ct).toBeUndefined();
  });
});

describe('rvIvRatio (pure)', () => {
  it.each([
    [30, 20, 1.5],
    [0, 20, 0],
    [null, 20, null],
    [30, null, null],
    [30, 0, null],
    [30, -5, null],
    [undefined, 20, null],
  ])('rvIvRatio(%s, %s) = %s', (rv, vix, expected) => {
    expect(rvIvRatio(rv, vix)).toBe(expected);
  });
});

describe('realizedVolFromSettlements (pure)', () => {
  it('is the annualized vol of the 5 newest log returns, from 6 prices', () => {
    const { rv5, rv10 } = realizedVolFromSettlements(alternatingPrices(6));
    expect(rv5).toBeCloseTo(ALTERNATING_RV5, 3);
    expect(rv10).toBeNull();
  });

  it('adds the 10-day value from 11 prices, and the 5-day one stays on the 6 newest', () => {
    const { rv5, rv10 } = realizedVolFromSettlements(alternatingPrices(11));
    expect(rv5).toBeCloseTo(ALTERNATING_RV5, 3);
    expect(rv10).toBeCloseTo(ALTERNATING_RV10, 3);
  });

  it('reads no price past the 11th', () => {
    const eleven = alternatingPrices(11);
    expect(realizedVolFromSettlements([...eleven, 1])).toEqual(
      realizedVolFromSettlements(eleven),
    );
  });

  it.each([[0], [1], [5]])('is null for both with %s prices', (count) => {
    expect(realizedVolFromSettlements(alternatingPrices(count))).toEqual({
      rv5: null,
      rv10: null,
    });
  });

  it('has a 5-day value but no 10-day one at 10 prices', () => {
    const { rv5, rv10 } = realizedVolFromSettlements(alternatingPrices(10));
    expect(rv5).toBeCloseTo(ALTERNATING_RV5, 3);
    expect(rv10).toBeNull();
  });
});

describe('settlementsBefore (pure)', () => {
  const ROWS = [
    { date: '2026-03-24', settlement: 5900 },
    { date: '2026-03-23', settlement: 5800 },
    { date: '2026-03-20', settlement: 5700 },
  ];

  it('leaves out a row dated exactly D, and keeps the one dated D-1', () => {
    expect(settlementsBefore(ROWS, '2026-03-24')).toEqual([5800, 5700]);
  });

  it('keeps every row when D is after them all, newest first', () => {
    expect(settlementsBefore(ROWS, '2026-03-25')).toEqual([5900, 5800, 5700]);
  });

  it('gives nothing when every row is D or later', () => {
    expect(settlementsBefore(ROWS, '2026-03-20')).toEqual([]);
  });

  it('puts the newest first whatever order the rows come in', () => {
    const shuffled = [ROWS[2]!, ROWS[0]!, ROWS[1]!];
    expect(settlementsBefore(shuffled, '2026-03-25')).toEqual([
      5900, 5800, 5700,
    ]);
  });

  it('reads a Date at UTC midnight, as Neon returns a DATE, as that calendar date', () => {
    const asDates = ROWS.map((r) => ({
      ...r,
      date: new Date(`${r.date}T00:00:00.000Z`),
    }));
    expect(settlementsBefore(asDates, '2026-03-24')).toEqual([5800, 5700]);
  });
});

describe('addPrevDayRealizedVolFeatures (isolated)', () => {
  const DATE_STR = '2026-03-24';

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  /** The day's own settlement: 5% above the day before, an outlier. */
  function withOutlierDay(before: number[]): number[] {
    return [before[0]! * 1.05, ...before];
  }

  it("prev_day_realized_vol_5d excludes the day's own settlement", async () => {
    const before = alternatingPrices(6);
    mockSql.mockResolvedValueOnce(
      settlementRows(withOutlierDay(before), DATE_STR),
    );

    const features: FeatureRow = {};
    await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features);

    // The value from D-1 back, as the pure function and the hand sum give it.
    expect(features.prev_day_realized_vol_5d).toBe(
      fitDecimal(realizedVolFromSettlements(before).rv5, 10, 6),
    );
    expect(features.prev_day_realized_vol_5d).toBeCloseTo(ALTERNATING_RV5, 3);
  });

  it("prev_day_realized_vol_10d is set when D's settlement exists", async () => {
    const before = alternatingPrices(11);
    const rows = settlementRows(withOutlierDay(before), DATE_STR);
    expect(rows).toHaveLength(12);
    mockSql.mockResolvedValueOnce(rows);

    const features: FeatureRow = {};
    await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features);

    expect(features.prev_day_realized_vol_10d).not.toBeNull();
    expect(features.prev_day_realized_vol_10d).toBe(
      fitDecimal(realizedVolFromSettlements(before).rv10, 10, 6),
    );
    expect(features.prev_day_realized_vol_10d).toBeCloseTo(ALTERNATING_RV10, 3);
  });

  it('uses the 11 newest rows before D when D has no settlement yet', async () => {
    // 12 rows, all before D, the oldest an outlier: only the 11 newest count.
    const eleven = alternatingPrices(11);
    mockSql.mockResolvedValueOnce(
      settlementRows([...eleven, 1], priorTradingDay(DATE_STR)),
    );

    const features: FeatureRow = {};
    await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features);

    expect(features.prev_day_realized_vol_5d).toBeCloseTo(ALTERNATING_RV5, 3);
    expect(features.prev_day_realized_vol_10d).toBeCloseTo(ALTERNATING_RV10, 3);
  });

  it('sets both to null, and leaves rv_iv_ratio_10ct unset, with fewer than 6 prices before D', async () => {
    mockSql.mockResolvedValueOnce(
      settlementRows([5900, 5810, 5820, 5830], DATE_STR),
    );

    const features: FeatureRow = { vix: 20 };
    await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features);

    expect(features.prev_day_realized_vol_5d).toBeNull();
    expect(features.prev_day_realized_vol_10d).toBeNull();
    expect(features.rv_iv_ratio_10ct).toBeUndefined();
  });

  it('reads the dates as a Date at UTC midnight, as Neon returns a DATE', async () => {
    const before = alternatingPrices(6);
    mockSql.mockResolvedValueOnce(
      settlementRows(withOutlierDay(before), DATE_STR, true),
    );

    const features: FeatureRow = {};
    await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features);

    // A Date compared with the string 'D' would keep D's own row, or drop
    // every one: the value must still be the one from D-1 back.
    expect(features.prev_day_realized_vol_5d).toBeCloseTo(ALTERNATING_RV5, 3);
  });

  it('asks for the 12 newest settlements dated D or earlier, with their dates', async () => {
    await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, {});

    const call = mockSql.mock.calls[0]!;
    const text = (call[0] as TemplateStringsArray).join(' ');
    expect(text).toMatch(/SELECT\s+date,\s*settlement/);
    expect(text).toContain('date <=');
    expect(text).toContain('ORDER BY date DESC');
    expect(text).toContain('LIMIT 12');
    expect(call[1]).toBe(DATE_STR);
  });

  it('reports morningReadOk true when the read works', async () => {
    mockSql.mockResolvedValueOnce(
      settlementRows(alternatingPrices(6), DATE_STR),
    );

    await expect(
      addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, {}),
    ).resolves.toEqual({ morningReadOk: true });
  });

  it('reports morningReadOk false, leaves only its three keys unset, and names the group in Sentry, when the read rejects', async () => {
    const failure = new Error('connection terminated');
    mockSql.mockRejectedValueOnce(failure);

    // The day's own values, set by the end-of-day read before this one.
    const features: FeatureRow = {
      vix: 20,
      realized_vol_5d: 30,
      realized_vol_10d: 25,
      rv_iv_ratio: 1.5,
    };
    await expect(
      addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features),
    ).resolves.toEqual({ morningReadOk: false });

    expect(features.prev_day_realized_vol_5d).toBeUndefined();
    expect(features.prev_day_realized_vol_10d).toBeUndefined();
    expect(features.rv_iv_ratio_10ct).toBeUndefined();
    // The end-of-day columns are not its to take down.
    expect(features).toEqual({
      vix: 20,
      realized_vol_5d: 30,
      realized_vol_10d: 25,
      rv_iv_ratio: 1.5,
    });
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(failure, {
      tags: { feature_group: 'realized_vol' },
      fingerprint: ['build-features-10ct-read', 'realized_vol'],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure, date: DATE_STR }),
      expect.stringContaining('previous-day settlements read failed'),
    );
  });

  describe('rv_iv_ratio_10ct', () => {
    // Six alternating prices before D: a previous-day 5-day vol of 17.389652
    // (fitted to (10,6)).
    const readsAlternating = () =>
      mockSql.mockResolvedValueOnce(
        settlementRows(alternatingPrices(6), priorTradingDay(DATE_STR)),
      );

    it("is the previous day's realized vol over the snapshot VIX, not the day's own", async () => {
      readsAlternating();
      // The day's own 5-day vol and ratio are other numbers: only the
      // previous day's vol, 17.389652 / 20 = 0.8694826, gives 0.8695.
      const features: FeatureRow = {
        vix: 20,
        realized_vol_5d: 30,
        rv_iv_ratio: 1.5,
      };

      await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features);

      expect(features.rv_iv_ratio_10ct).toBe(0.8695);
      expect(features.rv_iv_ratio).toBe(1.5);
    });

    it('rounds to the 4 decimals of its (6,4) column', async () => {
      readsAlternating();
      const features: FeatureRow = { vix: 3 };

      await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features);

      // 17.389652 / 3 = 5.7965507
      expect(features.rv_iv_ratio_10ct).toBe(5.7966);
    });

    it.each([
      ['vix is 0', { vix: 0 }],
      ['vix is null', { vix: null }],
      ['vix is unset', {}],
    ])('is left unset when %s', async (_label, row) => {
      readsAlternating();
      const features: FeatureRow = { ...row };

      await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features);

      expect(features.prev_day_realized_vol_5d).toBeCloseTo(ALTERNATING_RV5, 3);
      expect(features.rv_iv_ratio_10ct).toBeUndefined();
    });

    it('is null, and logged once, when the ratio does not fit (6,4)', async () => {
      readsAlternating();
      // 17.389652 / 0.1 = 173.9: past 99.9999.
      const features: FeatureRow = { vix: 0.1 };

      await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features);

      expect(features.rv_iv_ratio_10ct).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          date: DATE_STR,
          column: 'rv_iv_ratio_10ct',
        }),
        'feature value does not fit its column',
      );
    });
  });

  it('is null, and logged, when the value does not fit (10,6)', async () => {
    // Prices swinging 1e4-fold a day: a vol of about 16,000 (percent).
    const wild = [1e6, 100, 1e6, 100, 1e6, 100];
    mockSql.mockResolvedValueOnce(settlementRows([5800, ...wild], DATE_STR));

    const features: FeatureRow = {};
    await addPrevDayRealizedVolFeatures(mockSql as never, DATE_STR, features);

    expect(features.prev_day_realized_vol_5d).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        date: DATE_STR,
        column: 'prev_day_realized_vol_5d',
      }),
      'feature value does not fit its column',
    );
  });
});

describe('prevDayIvRank10ct (pure)', () => {
  // Thanksgiving 2026-11-26 is closed, so 2026-11-27's previous trading day is
  // 2026-11-25, not the calendar day before it.
  const ROWS = [
    { date: '2026-11-26', iv_rank: '99.00' }, // the decoy: a holiday row
    { date: '2026-11-25', iv_rank: '41.50' },
    { date: '2026-11-24', iv_rank: '30.00' },
  ];

  it('reads the previous trading day across Thanksgiving, and ignores the 11-26 decoy', () => {
    expect(prevDayIvRank10ct(ROWS, '2026-11-27')).toBe(41.5);
  });

  it('reads the previous trading day across a weekend', () => {
    const rows = [
      { date: '2026-11-28', iv_rank: '12.00' }, // a Saturday row
      { date: '2026-11-27', iv_rank: '77.25' },
    ];
    expect(prevDayIvRank10ct(rows, '2026-11-30')).toBe(77.25);
  });

  it('finds the row by its own date, not by its position', () => {
    expect(prevDayIvRank10ct([...ROWS].reverse(), '2026-11-27')).toBe(41.5);
  });

  it('is null when the previous trading day has no row', () => {
    const rows = ROWS.filter((r) => r.date !== '2026-11-25');
    expect(prevDayIvRank10ct(rows, '2026-11-27')).toBeNull();
  });

  it('is null when that row has no iv_rank', () => {
    const rows = [{ date: '2026-11-25', iv_rank: null }];
    expect(prevDayIvRank10ct(rows, '2026-11-27')).toBeNull();
  });

  it('reads a Date at UTC midnight, as Neon returns a DATE, as that calendar date', () => {
    const asDates = ROWS.map((r) => ({
      ...r,
      date: new Date(`${r.date}T00:00:00.000Z`),
    }));
    expect(prevDayIvRank10ct(asDates, '2026-11-27')).toBe(41.5);
  });
});

describe('addVolSurfaceFeatures: prev_day_iv_rank (isolated)', () => {
  // The day after Thanksgiving.
  const DATE_STR = '2026-11-27';

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  /** The three reads the vol surface makes first, all empty, then the rows. */
  function queueRows(prevRows: unknown[] | Error) {
    mockSql.mockResolvedValueOnce([]); // tsRows
    mockSql.mockResolvedValueOnce([]); // ivMonRow
    mockSql.mockResolvedValueOnce([]); // rvRow
    if (prevRows instanceof Error) mockSql.mockRejectedValueOnce(prevRows);
    else mockSql.mockResolvedValueOnce(prevRows);
  }

  it('reads the 2026-11-25 row across Thanksgiving, and ignores a decoy dated 11-26', async () => {
    queueRows([
      { date: '2026-11-26', iv_rank: '99.00' },
      { date: '2026-11-25', iv_rank: '41.50' },
    ]);

    const features: FeatureRow = {};
    await addVolSurfaceFeatures(mockSql as never, DATE_STR, features);

    expect(features.prev_day_iv_rank).toBe(41.5);
  });

  it('rounds to the 2 decimals of its (6,2) column', async () => {
    queueRows([{ date: '2026-11-25', iv_rank: '41.567' }]);

    const features: FeatureRow = {};
    await addVolSurfaceFeatures(mockSql as never, DATE_STR, features);

    expect(features.prev_day_iv_rank).toBe(41.57);
  });

  it('is null when there is no row for the previous trading day', async () => {
    queueRows([{ date: '2026-11-24', iv_rank: '30.00' }]);

    const features: FeatureRow = {};
    await addVolSurfaceFeatures(mockSql as never, DATE_STR, features);

    expect(features.prev_day_iv_rank).toBeNull();
  });

  it('is null, and logged, when the rank does not fit (6,2)', async () => {
    queueRows([{ date: '2026-11-25', iv_rank: '12345.00' }]);

    const features: FeatureRow = {};
    await addVolSurfaceFeatures(mockSql as never, DATE_STR, features);

    expect(features.prev_day_iv_rank).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ date: DATE_STR, column: 'prev_day_iv_rank' }),
      'feature value does not fit its column',
    );
  });

  it('asks for the rows dated before D, newest first', async () => {
    queueRows([]);

    await addVolSurfaceFeatures(mockSql as never, DATE_STR, {});

    const call = mockSql.mock.calls[3]!;
    const text = (call[0] as TemplateStringsArray).join(' ');
    expect(text).toContain('FROM vol_realized');
    expect(text).toContain('date <');
    expect(text).toContain('ORDER BY date DESC');
    expect(call[1]).toBe(DATE_STR);
  });

  it('reports morningReadOk true when the read works', async () => {
    queueRows([{ date: '2026-11-25', iv_rank: '41.50' }]);

    await expect(
      addVolSurfaceFeatures(mockSql as never, DATE_STR, {}),
    ).resolves.toEqual({ morningReadOk: true });
  });

  it('reports morningReadOk false, leaves it unset, and names the group in Sentry, when the read rejects', async () => {
    const failure = new Error('connection terminated');
    queueRows(failure);

    const features: FeatureRow = {};
    await expect(
      addVolSurfaceFeatures(mockSql as never, DATE_STR, features),
    ).resolves.toEqual({ morningReadOk: false });

    expect(features.prev_day_iv_rank).toBeUndefined();
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(failure, {
      tags: { feature_group: 'vol_realized' },
      fingerprint: ['build-features-10ct-read', 'vol_realized'],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure, date: DATE_STR }),
      expect.stringContaining('prev_day_iv_rank'),
    );
  });

  it('still sets the end-of-day vol surface features when the previous-day read rejects', async () => {
    mockSql.mockResolvedValueOnce([]); // tsRows
    mockSql.mockResolvedValueOnce([]); // ivMonRow
    mockSql.mockResolvedValueOnce([
      {
        rv_30d: '15.2',
        iv_rv_spread: '4.8',
        iv_overpricing_pct: '31.5',
        iv_rank: '55.0',
      },
    ]); // rvRow
    mockSql.mockRejectedValueOnce(new Error('connection terminated'));

    const features: FeatureRow = {};
    await addVolSurfaceFeatures(mockSql as never, DATE_STR, features);

    expect(features.iv_rank).toBe(55);
    expect(features.prev_day_iv_rank).toBeUndefined();
  });

  it('keeps its own read going, with morningReadOk true, when the end-of-day vol surface reads fail', async () => {
    // The first read rejects and the existing catch-all takes it; the
    // previous-day read still runs, with the next queued answer.
    mockSql.mockRejectedValueOnce(new Error('tsRows failed'));
    mockSql.mockResolvedValueOnce([{ date: '2026-11-25', iv_rank: '41.50' }]);

    const features: FeatureRow = {};
    await expect(
      addVolSurfaceFeatures(mockSql as never, DATE_STR, features),
    ).resolves.toEqual({ morningReadOk: true });

    expect(features.prev_day_iv_rank).toBe(41.5);
    expect(features.iv_rank).toBeUndefined();
  });
});

describe('addTermSlopeFeatures (isolated, pure)', () => {
  it('computes (vix9d - vix1d) / vix when all three populated', () => {
    const features: FeatureRow = { vix: 20, vix1d: 18, vix9d: 22 };
    addTermSlopeFeatures(features);
    expect(features.vix_term_slope).toBeCloseTo(0.2, 6);
  });

  it('leaves vix_term_slope undefined if vix1d is null', () => {
    const features: FeatureRow = { vix: 20, vix9d: 22 };
    addTermSlopeFeatures(features);
    expect(features.vix_term_slope).toBeUndefined();
  });
});

describe('addVvixPercentileFeatures (isolated)', () => {
  const DATE_STR = '2026-03-24';
  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('returns immediately when features.vvix is null', async () => {
    const features: FeatureRow = {};
    await addVvixPercentileFeatures(mockSql as never, DATE_STR, features);
    expect(features.vvix_percentile).toBeUndefined();
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns before the query when features.vvix is not a number', async () => {
    // Without the typeof guard a string would be ranked as the lowest value.
    const features: FeatureRow = { vvix: '95' };
    await addVvixPercentileFeatures(mockSql as never, DATE_STR, features);
    expect(features.vvix_percentile).toBeUndefined();
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('skips computation if fewer than 10 history rows', async () => {
    mockSql.mockResolvedValueOnce(
      Array.from({ length: 5 }, () => ({ vvix: 90 })),
    );
    const features: FeatureRow = { vvix: 100 };
    await addVvixPercentileFeatures(mockSql as never, DATE_STR, features);
    expect(features.vvix_percentile).toBeUndefined();
  });

  it('computes percentile when 10+ history rows present', async () => {
    // 10 rows, all <= 100. Current vvix = 100 → 100% percentile.
    mockSql.mockResolvedValueOnce(
      Array.from({ length: 10 }, (_, i) => ({ vvix: 80 + i })),
    );
    const features: FeatureRow = { vvix: 100 };
    await addVvixPercentileFeatures(mockSql as never, DATE_STR, features);
    expect(features.vvix_percentile).toBe(1);
  });
});

describe('addMaxPainFeatures (isolated)', () => {
  const DATE_STR = '2026-03-24';
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    process.env = { ...originalEnv };
    vi.setSystemTime(new Date('2026-03-25T14:00:00.000Z'));
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  it('skips fetch when UW_API_KEY is missing', async () => {
    delete process.env.UW_API_KEY;
    const features: FeatureRow = { spx_open: 5800 };
    await addMaxPainFeatures(DATE_STR, features);
    expect(features.max_pain_0dte).toBeUndefined();
    expect(mockedFetchMaxPain).not.toHaveBeenCalled();
  });

  it('populates max_pain_0dte and max_pain_dist on success', async () => {
    process.env.UW_API_KEY = 'test-key';
    mockedFetchMaxPain.mockResolvedValueOnce({
      kind: 'ok',
      data: [{ expiry: DATE_STR, max_pain: '5805.5' }],
    });
    const features: FeatureRow = { spx_open: 5800 };
    await addMaxPainFeatures(DATE_STR, features);
    expect(features.max_pain_0dte).toBe(5805.5);
    expect(features.max_pain_dist).toBe(5.5);
  });

  it('leaves features untouched on UW error', async () => {
    process.env.UW_API_KEY = 'test-key';
    mockedFetchMaxPain.mockResolvedValueOnce({
      kind: 'error',
      reason: 'HTTP 500',
    });
    const features: FeatureRow = { spx_open: 5800 };
    await addMaxPainFeatures(DATE_STR, features);
    expect(features.max_pain_0dte).toBeUndefined();
    expect(features.max_pain_dist).toBeUndefined();
  });

  it('does not call UW for a date outside the 30-trading-day window, and logs the skip', async () => {
    process.env.UW_API_KEY = 'test-key';
    const features: FeatureRow = { spx_open: 5800 };
    await addMaxPainFeatures('2026-01-05', features);
    expect(mockedFetchMaxPain).not.toHaveBeenCalled();
    expect(features.max_pain_0dte).toBeUndefined();
    expect(logger.info).toHaveBeenCalledWith(
      { date: '2026-01-05' },
      'Max pain: skipping UW fetch (outside 30-trading-day rolling window)',
    );
  });

  it('sets nothing when no expiry falls on or after the date', async () => {
    process.env.UW_API_KEY = 'test-key';
    mockedFetchMaxPain.mockResolvedValueOnce({
      kind: 'ok',
      data: [{ expiry: '2026-03-01', max_pain: '5700' }],
    });
    const features: FeatureRow = { spx_open: 5800 };
    await addMaxPainFeatures(DATE_STR, features);
    expect(mockedFetchMaxPain).toHaveBeenCalledTimes(1);
    expect(features.max_pain_0dte).toBeUndefined();
    expect(features.max_pain_dist).toBeUndefined();
  });

  it('sets nothing, not NaN, when the max pain is not a number', async () => {
    process.env.UW_API_KEY = 'test-key';
    mockedFetchMaxPain.mockResolvedValueOnce({
      kind: 'ok',
      data: [{ expiry: DATE_STR, max_pain: 'n/a' }],
    });
    const features: FeatureRow = { spx_open: 5800 };
    await addMaxPainFeatures(DATE_STR, features);
    expect(features.max_pain_0dte).toBeUndefined();
    expect(features.max_pain_dist).toBeUndefined();
  });
});

describe('addOiChangeFeatures (isolated)', () => {
  const DATE_STR = '2026-03-24';
  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('reads a null strike as 0 and sets no top-strike distance, still setting the other oic features', async () => {
    mockSql.mockResolvedValueOnce([
      {
        option_symbol: 'SPX260324C05800',
        strike: null,
        is_call: true,
        oi_diff: '500',
        prev_ask_volume: 0,
        prev_bid_volume: 0,
        prev_multi_leg_volume: 0,
        prev_total_premium: 0,
      },
    ]);
    const features: FeatureRow = { spx_open: 5800 };
    await addOiChangeFeatures(mockSql as never, DATE_STR, features);
    // A strike of 0 would give a distance of -5800 were it not refused.
    expect(features.oic_top_strike_dist).toBeUndefined();
    expect(features.oic_net_oi_change).toBe(500);
    expect(features.oic_call_oi_change).toBe(500);
  });
});

describe('addDarkPoolFeatures (isolated)', () => {
  const DATE_STR = '2026-03-24';
  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    // The dark-pool read calls getDb(), which throws with no DATABASE_URL.
    // Set it here, not in another describe, so this one runs alone.
    vi.stubEnv('DATABASE_URL', 'postgresql://test/test');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('aggregates premium and computes support/resistance/concentration', async () => {
    mockSql.mockResolvedValueOnce([
      {
        level: 5800,
        total_premium: 1_000_000,
        trade_count: 5,
        total_shares: 1000,
      },
      {
        level: 5790,
        total_premium: 600_000,
        trade_count: 3,
        total_shares: 500,
      },
      {
        level: 5810,
        total_premium: 400_000,
        trade_count: 2,
        total_shares: 400,
      },
    ]);

    const features: FeatureRow = { spx_open: 5800 };
    await addDarkPoolFeatures(mockSql as never, DATE_STR, features);

    expect(features.dp_total_premium).toBe(2_000_000);
    expect(features.dp_cluster_count).toBe(3);
    // Support (<=5800): 1m + 600k = 1.6m. Resistance (>5800): 400k.
    expect(features.dp_support_premium).toBe(1_600_000);
    expect(features.dp_resistance_premium).toBe(400_000);
    expect(features.dp_top_cluster_dist).toBe(0);
    // Top level (1m) / total (2m) = 0.5
    expect(features.dp_concentration).toBe(0.5);
  });

  it('leaves features untouched when no rows returned', async () => {
    mockSql.mockResolvedValueOnce([]);
    const features: FeatureRow = { spx_open: 5800 };
    await addDarkPoolFeatures(mockSql as never, DATE_STR, features);
    expect(features.dp_total_premium).toBeUndefined();
  });
});

/** A level as getDarkPoolLevels returns it. */
function darkPoolLevel(price: number, totalPremium: number): DarkPoolLevel {
  return {
    level: price,
    totalPremium,
    tradeCount: 1,
    totalShares: 1,
    latestTime: '2026-03-24T15:00:00.000Z',
    updatedAt: null,
  };
}

describe('darkPoolFeaturesFromLevels (pure)', () => {
  const result = (levels: DarkPoolLevel[]) => ({ levels, lastUpdated: null });
  // Top level first, as the read orders them. Support (<= 5800): 1m + 600k.
  // Resistance (> 5800): 400k.
  const LEVELS = [
    darkPoolLevel(5800, 1_000_000),
    darkPoolLevel(5790, 600_000),
    darkPoolLevel(5810, 400_000),
  ];

  it('gives the seven values, a level at the open counting as support', () => {
    expect(darkPoolFeaturesFromLevels(result(LEVELS), 5800, '')).toEqual({
      dp_total_premium: 2_000_000,
      dp_cluster_count: 3,
      dp_top_cluster_dist: 0,
      dp_support_premium: 1_600_000,
      dp_resistance_premium: 400_000,
      dp_support_resistance_ratio: 4,
      dp_concentration: 0.5,
    });
  });

  it('gives the same values with _10ct on every name', () => {
    expect(darkPoolFeaturesFromLevels(result(LEVELS), 5800, '_10ct')).toEqual({
      dp_total_premium_10ct: 2_000_000,
      dp_cluster_count_10ct: 3,
      dp_top_cluster_dist_10ct: 0,
      dp_support_premium_10ct: 1_600_000,
      dp_resistance_premium_10ct: 400_000,
      dp_support_resistance_ratio_10ct: 4,
      dp_concentration_10ct: 0.5,
    });
  });

  it('measures the top level from the open', () => {
    const features = darkPoolFeaturesFromLevels(result(LEVELS), 5795, '');
    expect(features.dp_top_cluster_dist).toBe(5);
    // 5790 is at or below 5795; 5800 and 5810 are above it.
    expect(features.dp_support_premium).toBe(600_000);
    expect(features.dp_resistance_premium).toBe(1_400_000);
  });

  it('sets only the total, the count and the concentration without an open', () => {
    expect(darkPoolFeaturesFromLevels(result(LEVELS), null, '_10ct')).toEqual({
      dp_total_premium_10ct: 2_000_000,
      dp_cluster_count_10ct: 3,
      dp_concentration_10ct: 0.5,
    });
  });

  it('sets nothing for no levels', () => {
    expect(darkPoolFeaturesFromLevels(result([]), 5800, '_10ct')).toEqual({});
  });

  it('has a null ratio when nothing is above the open', () => {
    const features = darkPoolFeaturesFromLevels(
      result([darkPoolLevel(5800, 1_000_000)]),
      5805,
      '_10ct',
    );
    expect(features.dp_support_resistance_ratio_10ct).toBeNull();
    expect(features.dp_resistance_premium_10ct).toBe(0);
  });

  it('has a null concentration when the premium is 0', () => {
    const features = darkPoolFeaturesFromLevels(
      result([darkPoolLevel(5800, 0)]),
      5800,
      '_10ct',
    );
    expect(features.dp_concentration_10ct).toBeNull();
  });

  it('returns raw values: the ratio and the concentration are not rounded or fitted', () => {
    // The top level, the first, is the one with 2m of premium.
    const features = darkPoolFeaturesFromLevels(
      result([darkPoolLevel(5810, 2_000_000), darkPoolLevel(5800, 1_000_000)]),
      5800,
      '_10ct',
    );
    // 1m / 2m = 0.5, and the top level (2m) over the total (3m).
    expect(features.dp_support_resistance_ratio_10ct).toBe(0.5);
    expect(features.dp_concentration_10ct).toBe(2_000_000 / 3_000_000);
    // A ratio past (8,4) comes back as it is: the caller fits and logs it.
    const wide = darkPoolFeaturesFromLevels(
      result([
        darkPoolLevel(5800, 5_000_000_000),
        darkPoolLevel(5810, 100_000),
      ]),
      5800,
      '_10ct',
    );
    expect(wide.dp_support_resistance_ratio_10ct).toBe(50_000);
  });
});

describe('addDarkPoolFeatures: the levels as of 10:00 CT (isolated)', () => {
  const DATE_STR = '2026-03-24';

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    process.env.DATABASE_URL = 'postgresql://test/test';
  });

  /** A row of the levels query, as Neon returns it. */
  const row = (level: number, totalPremium: number) => ({
    level,
    total_premium: String(totalPremium),
    trade_count: 1,
    total_shares: 1,
  });

  // The day's levels, and the levels as of 10:00 CT: different values in every
  // field, so a value on the wrong key cannot match.
  const END_OF_DAY = [row(5800, 1_000_000), row(5810, 500_000)];
  const MORNING = [row(5795, 300_000), row(5805, 100_000)];

  it('reads the day, then the day as of 10:00 CT', async () => {
    mockSql.mockResolvedValueOnce(END_OF_DAY);
    mockSql.mockResolvedValueOnce(MORNING);

    await addDarkPoolFeatures(mockSql as never, DATE_STR, { spx_open: 5800 });

    expect(mockSql).toHaveBeenCalledTimes(2);
    const text = (call: unknown[]) =>
      (call[0] as TemplateStringsArray).join(' ');
    // The first read has no time bound: getDarkPoolLevels without asOfTimeCT.
    expect(text(mockSql.mock.calls[0]!)).not.toContain('executed_at <=');
    expect(mockSql.mock.calls[0]!.slice(1)).not.toContain(
      '2026-03-24 10:00:00',
    );
    // The second is cut at 10:00 CT: asOfTimeCT '10:00' binds '<date> 10:00:00'.
    expect(text(mockSql.mock.calls[1]!)).toContain('executed_at <=');
    expect(mockSql.mock.calls[1]!.slice(1)).toContain('2026-03-24 10:00:00');
  });

  it('feeds the end-of-day levels to the plain keys and the morning levels only to the _10ct keys', async () => {
    mockSql.mockResolvedValueOnce(END_OF_DAY);
    mockSql.mockResolvedValueOnce(MORNING);

    const features: FeatureRow = { spx_open: 5800 };
    await addDarkPoolFeatures(mockSql as never, DATE_STR, features);

    expect(features).toMatchObject({
      dp_total_premium: 1_500_000,
      dp_cluster_count: 2,
      dp_top_cluster_dist: 0,
      dp_support_premium: 1_000_000,
      dp_resistance_premium: 500_000,
      dp_support_resistance_ratio: 2,
      dp_concentration: 0.6667,
      // Top level 5795 (300k of 400k) against the open at 5800: 5 below it.
      dp_total_premium_10ct: 400_000,
      dp_cluster_count_10ct: 2,
      dp_top_cluster_dist_10ct: -5,
      dp_support_premium_10ct: 300_000,
      dp_resistance_premium_10ct: 100_000,
      dp_support_resistance_ratio_10ct: 3,
      dp_concentration_10ct: 0.75,
    });
  });

  it('keeps the end-of-day keys as they were: concentration to 4 decimals, the open unrounded', async () => {
    mockSql.mockResolvedValueOnce(END_OF_DAY);
    mockSql.mockResolvedValueOnce(MORNING);

    const features: FeatureRow = { spx_open: 5800.123 };
    await addDarkPoolFeatures(mockSql as never, DATE_STR, features);

    // 5800 - 5800.123 as the subtraction gives it (the old code did not fit it).
    expect(features.dp_top_cluster_dist).toBe(5800 - 5800.123);
    expect(features.dp_concentration).toBe(0.6667);
    // The _10ct distance is fitted to its (10,2) column: 5795 - 5800.123 =
    // -5.123, kept to 2 decimals.
    expect(features.dp_top_cluster_dist_10ct).toBe(-5.12);
  });

  it('is null for a ratio past (8,4), logs it, and still sets the other _10ct values', async () => {
    mockSql.mockResolvedValueOnce(END_OF_DAY);
    // Support 5e9 at or below the open, resistance 1e5 above it: 50,000.
    mockSql.mockResolvedValueOnce([
      row(5800, 5_000_000_000),
      row(5810, 100_000),
    ]);

    const features: FeatureRow = { spx_open: 5800 };
    await expect(
      addDarkPoolFeatures(mockSql as never, DATE_STR, features),
    ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });

    expect(features.dp_support_resistance_ratio_10ct).toBeNull();
    expect(features.dp_total_premium_10ct).toBe(5_000_100_000);
    expect(features.dp_support_premium_10ct).toBe(5_000_000_000);
    expect(features.dp_resistance_premium_10ct).toBe(100_000);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        date: DATE_STR,
        column: 'dp_support_resistance_ratio_10ct',
      }),
      'feature value does not fit its column',
    );
  });

  it('reports both flags true when both reads work', async () => {
    mockSql.mockResolvedValueOnce(END_OF_DAY);
    mockSql.mockResolvedValueOnce(MORNING);

    await expect(
      addDarkPoolFeatures(mockSql as never, DATE_STR, { spx_open: 5800 }),
    ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });
  });

  it('reports both flags true, and sets nothing, when both reads return no rows', async () => {
    const features: FeatureRow = { spx_open: 5800 };

    await expect(
      addDarkPoolFeatures(mockSql as never, DATE_STR, features),
    ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });

    expect(features).toEqual({ spx_open: 5800 });
  });

  it('morning read throws, end-of-day read succeeds: dpReadOk false, morningReadOk false, no _10ct key set', async () => {
    const failure = new Error('connection terminated');
    mockSql.mockResolvedValueOnce(END_OF_DAY);
    mockSql.mockRejectedValueOnce(failure);

    const features: FeatureRow = { spx_open: 5800 };
    await expect(
      addDarkPoolFeatures(mockSql as never, DATE_STR, features),
    ).resolves.toEqual({ dpReadOk: false, morningReadOk: false });

    // The end-of-day values are there: its read worked.
    expect(features.dp_total_premium).toBe(1_500_000);
    // None of the seven morning ones: unset, not null.
    for (const key of Object.keys(features)) {
      expect(key.endsWith('_10ct'), key).toBe(false);
    }
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(failure, {
      tags: { feature_group: 'dark_pool' },
      fingerprint: ['build-features-10ct-read', 'dark_pool'],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure, date: DATE_STR }),
      expect.stringContaining('dp_*_10ct'),
    );
  });

  it('end-of-day read throws, morning read succeeds: dpReadOk false, morningReadOk true, the _10ct keys set', async () => {
    const failure = new Error('connection terminated');
    mockSql.mockRejectedValueOnce(failure);
    mockSql.mockResolvedValueOnce(MORNING);

    const features: FeatureRow = { spx_open: 5800 };
    await expect(
      addDarkPoolFeatures(mockSql as never, DATE_STR, features),
    ).resolves.toEqual({ dpReadOk: false, morningReadOk: true });

    expect(features.dp_total_premium).toBeUndefined();
    expect(features.dp_total_premium_10ct).toBe(400_000);
    // The end-of-day read keeps its own, plain, report.
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(failure);
  });

  it('both reads throw: dpReadOk false, morningReadOk false, each reported', async () => {
    mockSql.mockRejectedValueOnce(new Error('first'));
    mockSql.mockRejectedValueOnce(new Error('second'));

    await expect(
      addDarkPoolFeatures(mockSql as never, DATE_STR, { spx_open: 5800 }),
    ).resolves.toEqual({ dpReadOk: false, morningReadOk: false });
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledTimes(2);
  });
});

describe('optionsVolumeFeaturesFromRow', () => {
  /** A reply row as UW sends it: numbers as strings, a fractional avg. */
  const FULL_ROW = {
    date: '2026-03-24',
    call_volume: '200000',
    put_volume: '300000',
    call_open_interest: '4000000',
    put_open_interest: '5000000',
    call_premium: '1500000.5',
    put_premium: '2000000.25',
    bullish_premium: '800000',
    bearish_premium: '1200000',
    call_volume_ask_side: '80000',
    put_volume_bid_side: '90000',
    avg_30_day_call_volume: '250000.4333',
    avg_30_day_put_volume: '150000.8',
  };

  /** The 15 features of FULL_ROW, under `prefix`. */
  const fullRowFeatures = (prefix: string): FeatureRow => ({
    [`${prefix}call_volume`]: 200_000,
    [`${prefix}put_volume`]: 300_000,
    [`${prefix}call_oi`]: 4_000_000,
    [`${prefix}put_oi`]: 5_000_000,
    [`${prefix}call_premium`]: 1_500_000.5,
    [`${prefix}put_premium`]: 2_000_000.25,
    [`${prefix}bullish_premium`]: 800_000,
    [`${prefix}bearish_premium`]: 1_200_000,
    [`${prefix}call_vol_ask`]: 80_000,
    [`${prefix}put_vol_bid`]: 90_000,
    [`${prefix}vol_pcr`]: 1.5,
    [`${prefix}oi_pcr`]: 1.25,
    [`${prefix}premium_ratio`]: 0.4,
    // The avg_30 volumes are parsed as integers: 250000.4333 reads 250000.
    [`${prefix}call_vol_vs_avg30`]: 0.8,
    [`${prefix}put_vol_vs_avg30`]: 2,
  });

  const PREFIXES = ['opt_', 'prev_day_opt_'] as const;

  it.each(PREFIXES)('maps a full row to the 15 features under %s', (prefix) => {
    expect(optionsVolumeFeaturesFromRow(FULL_ROW, prefix)).toEqual(
      fullRowFeatures(prefix),
    );
  });

  it('gives the two prefixes the same 15 names after the prefix, and nothing else', () => {
    const suffixes = (prefix: (typeof PREFIXES)[number]) =>
      Object.keys(optionsVolumeFeaturesFromRow(FULL_ROW, prefix))
        .map((key) => {
          expect(key.startsWith(prefix)).toBe(true);
          return key.slice(prefix.length);
        })
        .sort();

    expect(suffixes('prev_day_opt_')).toEqual(suffixes('opt_'));
    expect(suffixes('opt_')).toHaveLength(15);
  });

  it.each(PREFIXES)(
    'makes a zero, a missing field and a non-number null under %s, and sets no ratio',
    (prefix) => {
      const features = optionsVolumeFeaturesFromRow(
        {
          date: '2026-03-24',
          call_volume: '0',
          put_volume: 0,
          call_open_interest: 'abc',
          put_open_interest: null,
          // call_premium, put_premium and the rest are missing
          bullish_premium: '0.0',
        },
        prefix,
      );

      expect(features).toEqual({
        [`${prefix}call_volume`]: null,
        [`${prefix}put_volume`]: null,
        [`${prefix}call_oi`]: null,
        [`${prefix}put_oi`]: null,
        [`${prefix}call_premium`]: null,
        [`${prefix}put_premium`]: null,
        [`${prefix}bullish_premium`]: null,
        [`${prefix}bearish_premium`]: null,
        [`${prefix}call_vol_ask`]: null,
        [`${prefix}put_vol_bid`]: null,
      });
    },
  );

  it.each([
    ['call volume', { call_volume: '0' }, ['vol_pcr']],
    ['call open interest', { call_open_interest: '0' }, ['oi_pcr']],
    [
      'bullish plus bearish premium',
      { bullish_premium: '0', bearish_premium: '0' },
      ['premium_ratio'],
    ],
    [
      'the 30-day average call volume',
      { avg_30_day_call_volume: '0' },
      ['call_vol_vs_avg30'],
    ],
    [
      'the 30-day average put volume',
      { avg_30_day_put_volume: '0' },
      ['put_vol_vs_avg30'],
    ],
  ])(
    'sets no ratio, not even a null, when its denominator, %s, is 0',
    (_label, override, absent) => {
      for (const prefix of PREFIXES) {
        const features = optionsVolumeFeaturesFromRow(
          { ...FULL_ROW, ...override },
          prefix,
        );
        for (const name of absent) {
          expect(`${prefix}${name}` in features).toBe(false);
        }
        // Every other ratio is still set.
        expect(Object.keys(features)).toHaveLength(15 - absent.length);
      }
    },
  );

  // A ratio is set only from two finite numbers. A field that does not parse
  // reads as NaN, and a NaN ratio is never a value: Postgres NUMERIC would
  // store it as 'NaN'.
  it.each([
    [
      'put volume, the numerator of vol_pcr and put_vol_vs_avg30, is not a number',
      { put_volume: 'abc' },
      ['vol_pcr', 'put_vol_vs_avg30'],
    ],
    [
      'put open interest, the numerator of oi_pcr, is not a number',
      { put_open_interest: 'n/a' },
      ['oi_pcr'],
    ],
    [
      'call volume, the numerator of call_vol_vs_avg30 and the denominator of vol_pcr, is not a number',
      { call_volume: 'abc' },
      ['vol_pcr', 'call_vol_vs_avg30'],
    ],
    [
      'call open interest, the denominator of oi_pcr, is not a number',
      { call_open_interest: 'abc' },
      ['oi_pcr'],
    ],
    [
      'the 30-day average call volume is not a number',
      { avg_30_day_call_volume: 'abc' },
      ['call_vol_vs_avg30'],
    ],
    [
      'the 30-day average put volume is not a number',
      { avg_30_day_put_volume: 'abc' },
      ['put_vol_vs_avg30'],
    ],
    [
      'bullish premium, the numerator of premium_ratio, is not a number',
      { bullish_premium: 'abc' },
      ['premium_ratio'],
    ],
    [
      'bearish premium, part of the denominator of premium_ratio, is not a number',
      { bearish_premium: 'abc' },
      ['premium_ratio'],
    ],
    [
      'bullish premium is infinite',
      { bullish_premium: 'Infinity' },
      ['premium_ratio'],
    ],
    [
      'bearish premium is infinite, so the ratio would be 0 of an infinite total',
      { bearish_premium: 'Infinity' },
      ['premium_ratio'],
    ],
  ])('sets no ratio, and no NaN, when %s', (_label, override, absent) => {
    for (const prefix of PREFIXES) {
      const features = optionsVolumeFeaturesFromRow(
        { ...FULL_ROW, ...override },
        prefix,
      );
      for (const name of absent) {
        expect(`${prefix}${name}` in features).toBe(false);
      }
      expect(
        Object.entries(features).filter(
          ([, value]) => typeof value === 'number' && Number.isNaN(value),
        ),
      ).toEqual([]);
      // Every other ratio is still set.
      expect(Object.keys(features)).toHaveLength(15 - absent.length);
    }
  });

  it('keeps a ratio whose numerator is 0, as 0 and not null', () => {
    // 0 bullish of 1.2M total premium: a real ratio of 0.
    const features = optionsVolumeFeaturesFromRow(
      { ...FULL_ROW, bullish_premium: '0' },
      'prev_day_opt_',
    );

    expect(features.prev_day_opt_premium_ratio).toBe(0);
    expect(features.prev_day_opt_bullish_premium).toBeNull();
  });

  it('reads integers by truncation, premiums as decimals, and plain numbers as they are', () => {
    const features = optionsVolumeFeaturesFromRow(
      {
        date: '2026-03-24',
        call_volume: 12345.9,
        put_volume: '678.9',
        call_open_interest: '1000.5',
        call_premium: '1234.56',
        put_premium: 99.5,
      },
      'opt_',
    );

    expect(features).toMatchObject({
      opt_call_volume: 12345,
      opt_put_volume: 678,
      opt_call_oi: 1000,
      opt_call_premium: 1234.56,
      opt_put_premium: 99.5,
    });
  });
});

describe('addOptionsVolumeFeatures (isolated)', () => {
  const DATE_STR = '2026-03-24';
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    process.env = { ...originalEnv };
    vi.setSystemTime(new Date('2026-03-25T14:00:00.000Z'));
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  /** The same-day group's keys a run set, whatever their values. */
  const sameDayKeys = (features: FeatureRow) =>
    Object.keys(features).filter((k) => k.startsWith('opt_'));

  /** The previous-day group's keys a run set, whatever their values. */
  const prevDayKeys = (features: FeatureRow) =>
    Object.keys(features).filter((k) => k.startsWith('prev_day_opt_'));

  /**
   * Both groups' keys. A run that must set nothing at all (UW down, a bad
   * reply, a date the guard skips) is checked with this one, so neither group
   * can slip through.
   */
  const optKeys = (features: FeatureRow) => [
    ...sameDayKeys(features),
    ...prevDayKeys(features),
  ];

  it('skips fetch when UW_API_KEY is missing', async () => {
    delete process.env.UW_API_KEY;
    const features: FeatureRow = {};
    await addOptionsVolumeFeatures(DATE_STR, features);
    expect(features.opt_call_volume).toBeUndefined();
    expect(optKeys(features)).toEqual([]);
  });

  /**
   * UW's options-volume endpoint takes no `date`: it returns the newest
   * trading days, newest first (a probe on 2026-11-25 gave 2026-11-25,
   * 2026-11-24, 2026-11-23, ... with `date` as a plain YYYY-MM-DD string).
   * The feature for a date is the reply's row for that date, or nothing.
   */
  describe('picks the reply row for the requested date', () => {
    /** A row with volumes that differ by day, so a wrong pick shows. */
    const dayRow = (date: unknown, callVolume: number) => ({
      date,
      call_volume: String(callVolume),
      put_volume: String(callVolume * 2),
      call_open_interest: '500000',
      put_open_interest: '600000',
      call_premium: '1500000',
      put_premium: '2000000',
      bullish_premium: '800000',
      bearish_premium: '1200000',
      call_volume_ask_side: '80000',
      put_volume_bid_side: '90000',
      avg_30_day_call_volume: '120000',
      avg_30_day_put_volume: '180000',
    });

    function replyWith(data: unknown) {
      return vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({ data }),
      } as Response);
    }

    /** The fingerprint kind of each message sent to Sentry, in order. */
    const reportedKinds = () =>
      vi
        .mocked(Sentry.captureMessage)
        .mock.calls.map(
          ([, hint]) => (hint as { fingerprint: string[] }).fingerprint[1],
        );

    const warnedAbout = (date: string) =>
      vi
        .mocked(logger.warn)
        .mock.calls.some(
          ([fields]) =>
            (fields as { date?: string } | undefined)?.date === date,
        );

    beforeEach(() => {
      process.env.UW_API_KEY = 'test-key';
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('takes the features from the row whose date is the requested one, out of a multi-day reply', async () => {
      replyWith([
        dayRow('2026-03-25', 111_000),
        dayRow('2026-03-24', 222_000),
        dayRow('2026-03-23', 333_000),
      ]);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(features.opt_call_volume).toBe(222_000);
      expect(features.opt_put_volume).toBe(444_000);
      expect(features.opt_vol_pcr).toBe(2);
      // The previous trading day, Mon 03-23, fills the other group.
      expect(features.prev_day_opt_call_volume).toBe(333_000);
      expect(features.prev_day_opt_put_volume).toBe(666_000);
      expect(features.prev_day_opt_vol_pcr).toBe(2);
      expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
    });

    it('takes the row by its date, not by its place in the reply', async () => {
      // The match is last, and the reply is in no date order.
      replyWith([
        dayRow('2026-03-23', 333_000),
        dayRow('2026-03-25', 111_000),
        dayRow('2026-03-24', 222_000),
      ]);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(features.opt_call_volume).toBe(222_000);
      expect(features.prev_day_opt_call_volume).toBe(333_000);
    });

    it('reads a date sent as a full ISO timestamp, the form UW’s docs show', async () => {
      replyWith([
        dayRow('2026-03-25T00:00:00.000Z', 111_000),
        dayRow('2026-03-24T00:00:00.000Z', 222_000),
        dayRow('2026-03-23T00:00:00.000Z', 333_000),
      ]);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(features.opt_call_volume).toBe(222_000);
      expect(features.prev_day_opt_call_volume).toBe(333_000);
    });

    // The pinned clock is 2026-03-25 14:00 UTC, 10:00 ET: the daily run's own
    // date is 2026-03-25, and DATE_STR (03-24) is a repair or a backfill.
    const LIVE_DATE = '2026-03-25';

    it('sets no opt_* feature, logs the requested and the returned dates, and warns Sentry when a repair date has no row in the reply', async () => {
      replyWith([dayRow('2026-03-25', 111_000), dayRow('2026-03-23', 333_000)]);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(sameDayKeys(features)).toEqual([]);
      // The previous trading day's row is there, so that group is set: the
      // two lookups are independent.
      expect(features.prev_day_opt_call_volume).toBe(333_000);
      expect(reportedKinds()).toEqual(['options-volume-no-row']);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        { date: DATE_STR, returnedDates: ['2026-03-25', '2026-03-23'] },
        expect.stringContaining('no row for the requested date'),
      );
      // A warning, in one issue for all repairs: the project's high-priority
      // rule skips warnings, so a `?date=` or backfill miss does not page.
      expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledWith(
        expect.stringContaining('no row for the requested date'),
        {
          level: 'warning',
          fingerprint: ['build-features', 'options-volume-no-row', 'repair'],
          tags: { 'build_features.feature': 'options_volume' },
          extra: {
            date: DATE_STR,
            returnedDates: ['2026-03-25', '2026-03-23'],
          },
        },
      );
      // A missing row is not an exception: nothing went wrong in the code.
      expect(vi.mocked(Sentry.captureException)).not.toHaveBeenCalled();
    });

    it('reports an error, in an issue of its own per date, when the daily run’s own date has no row: the day would otherwise stay empty unheard', async () => {
      replyWith([dayRow('2026-03-24', 222_000), dayRow('2026-03-23', 333_000)]);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(LIVE_DATE, features);

      expect(sameDayKeys(features)).toEqual([]);
      // 03-24 is the previous trading day of 03-25, and the reply has it.
      expect(features.prev_day_opt_call_volume).toBe(222_000);
      expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledWith(
        expect.stringContaining('no row for the requested date'),
        {
          level: 'error',
          fingerprint: ['build-features', 'options-volume-no-row', LIVE_DATE],
          tags: { 'build_features.feature': 'options_volume' },
          extra: {
            date: LIVE_DATE,
            returnedDates: ['2026-03-24', '2026-03-23'],
          },
        },
      );
    });

    it('takes the current date by the ET calendar, as the daily run does, not the UTC one', async () => {
      // 01:30 UTC on 03-26 is 21:30 ET on 03-25. The daily run's date is
      // still 03-25; 03-26 is a date in the future, not the run's own.
      vi.setSystemTime(new Date('2026-03-26T01:30:00.000Z'));
      replyWith([dayRow('2026-03-24', 222_000)]);

      await addOptionsVolumeFeatures('2026-03-25', {});
      await addOptionsVolumeFeatures('2026-03-26', {});

      // 03-25 misses only its own row: its previous trading day, 03-24, is in
      // the reply. 03-26 misses both its own and 03-25, which is one report.
      // So there are two reports in all, under the same fingerprint kind.
      expect(reportedKinds()).toEqual([
        'options-volume-no-row',
        'options-volume-no-row',
      ]);
      const levels = vi
        .mocked(Sentry.captureMessage)
        .mock.calls.map(([, hint]) => (hint as { level: string }).level);
      expect(levels).toEqual(['error', 'warning']);
    });

    it('reports a live date that gets an empty or malformed reply as one error, naming both dates it needed', async () => {
      replyWith('not a list');

      await addOptionsVolumeFeatures(LIVE_DATE, {});

      // One issue, not one per row: the reply has no usable row at all.
      expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledWith(
        expect.stringContaining(
          'no row for the requested date or its previous',
        ),
        {
          level: 'error',
          fingerprint: ['build-features', 'options-volume-no-row', LIVE_DATE],
          tags: { 'build_features.feature': 'options_volume' },
          extra: {
            date: LIVE_DATE,
            previousDate: '2026-03-24',
            returnedDates: [],
          },
        },
      );
    });

    it('never uses the newest row for an older date', async () => {
      // An older date asked while the reply holds only the newest days.
      replyWith([dayRow('2026-03-25', 111_000), dayRow('2026-03-24', 222_000)]);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures('2026-03-20', features);

      expect(optKeys(features)).toEqual([]);
      expect(warnedAbout('2026-03-20')).toBe(true);
    });

    it('sets nothing and warns on an empty reply', async () => {
      replyWith([]);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(optKeys(features)).toEqual([]);
      expect(warnedAbout(DATE_STR)).toBe(true);
      // A reply with no usable row is one report, for both rows, with both
      // dates in it. A repair date warns, and its issue is shared.
      expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        { date: DATE_STR, previousDate: '2026-03-23', returnedDates: [] },
        expect.stringContaining(
          'no row for the requested date or its previous',
        ),
      );
      expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledWith(
        expect.stringContaining(
          'no row for the requested date or its previous',
        ),
        {
          level: 'warning',
          fingerprint: ['build-features', 'options-volume-no-row', 'repair'],
          tags: { 'build_features.feature': 'options_volume' },
          extra: {
            date: DATE_STR,
            previousDate: '2026-03-23',
            returnedDates: [],
          },
        },
      );
    });

    it.each([
      ['a string', 'not a list'],
      ['an object', dayRow('2026-03-24', 222_000)],
      ['a number', 7],
    ])('sets nothing when data is %s, not an array', async (_label, data) => {
      replyWith(data);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(optKeys(features)).toEqual([]);
      expect(warnedAbout(DATE_STR)).toBe(true);
      expect(reportedKinds()).toEqual(['options-volume-no-row']);
    });

    it.each([
      ['null rows', [null, null]],
      ['rows that are not objects', [42, 'x', true, ['2026-03-24']]],
      ['a date that is not a string', [dayRow(20260324, 222_000)]],
      ['a date that is a Date-like object', [dayRow({}, 222_000)]],
      ['a row with no date', [dayRow(undefined, 222_000)]],
      ['a date with trailing text', [dayRow('2026-03-24x', 222_000)]],
      ['a date in another form', [dayRow('03/24/2026', 222_000)]],
      ['a date with trailing whitespace', [dayRow('2026-03-24 ', 222_000)]],
    ])('sets nothing from %s', async (_label, rows) => {
      replyWith(rows);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(optKeys(features)).toEqual([]);
      // None of these rows has a readable date: one report, not two.
      expect(reportedKinds()).toEqual(['options-volume-no-row']);
    });

    it('still reads the right rows when malformed rows sit among the good ones', async () => {
      replyWith([
        null,
        dayRow('2026-03-25', 111_000),
        'x',
        dayRow('2026-03-24', 222_000),
        { date: 20260324 },
        dayRow('2026-03-23', 333_000),
      ]);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(features.opt_call_volume).toBe(222_000);
      expect(features.prev_day_opt_call_volume).toBe(333_000);
    });

    describe('the previous trading day’s row', () => {
      // DATE_STR is Tue 2026-03-24, so its previous trading day is Mon 03-23.
      const PREV_DATE = '2026-03-23';

      it('fills the prev_day_opt_* group from that row and the opt_* group from the requested one, with one request', async () => {
        const fetchSpy = replyWith([
          dayRow('2026-03-24', 222_000),
          dayRow(PREV_DATE, 333_000),
        ]);
        const features: FeatureRow = {};

        await addOptionsVolumeFeatures(DATE_STR, features);

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        // Each group is the mapper's output for its own row.
        expect(features).toEqual({
          ...optionsVolumeFeaturesFromRow(
            dayRow('2026-03-24', 222_000),
            'opt_',
          ),
          ...optionsVolumeFeaturesFromRow(
            dayRow(PREV_DATE, 333_000),
            'prev_day_opt_',
          ),
        });
        expect(features.opt_call_volume).toBe(222_000);
        expect(features.prev_day_opt_call_volume).toBe(333_000);
        expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
      });

      it('takes it by its date, not by its place: a reply in no order, with other days around it', async () => {
        // Neither the second row nor the one after the requested date's is
        // the right one.
        replyWith([
          dayRow('2026-03-24', 222_000),
          dayRow('2026-03-20', 444_000),
          dayRow(PREV_DATE, 333_000),
          dayRow('2026-03-25', 111_000),
        ]);
        const features: FeatureRow = {};

        await addOptionsVolumeFeatures(DATE_STR, features);

        expect(features.opt_call_volume).toBe(222_000);
        expect(features.prev_day_opt_call_volume).toBe(333_000);
      });

      it('never takes another day’s row when the previous trading day’s is missing', async () => {
        // Fri 03-20 is in the reply, Mon 03-23 is not.
        replyWith([
          dayRow('2026-03-25', 111_000),
          dayRow('2026-03-24', 222_000),
          dayRow('2026-03-20', 444_000),
        ]);
        const features: FeatureRow = {};

        await addOptionsVolumeFeatures(DATE_STR, features);

        expect(prevDayKeys(features)).toEqual([]);
        // The same-day group is not disturbed by it.
        expect(features.opt_call_volume).toBe(222_000);
        expect(reportedKinds()).toEqual(['options-volume-no-prev-row']);
      });

      it('takes Friday’s row for a Monday: the previous trading day, not the previous calendar day', async () => {
        replyWith([
          dayRow('2026-03-23', 555_000),
          dayRow('2026-03-20', 444_000),
          dayRow('2026-03-19', 666_000),
        ]);
        const features: FeatureRow = {};

        await addOptionsVolumeFeatures('2026-03-23', features);

        expect(features.opt_call_volume).toBe(555_000);
        expect(features.prev_day_opt_call_volume).toBe(444_000);
        expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
      });

      it('skips a market holiday: the Tuesday after Memorial Day takes the Friday before it', async () => {
        // Mon 2026-05-25 is in MARKET_CLOSED_DATES, so the reply has no row
        // for it, and the previous trading day of Tue 05-26 is Fri 05-22.
        vi.setSystemTime(new Date('2026-05-26T21:45:00.000Z'));
        replyWith([
          dayRow('2026-05-26', 777_000),
          dayRow('2026-05-22', 888_000),
          dayRow('2026-05-21', 999_000),
        ]);
        const features: FeatureRow = {};

        await addOptionsVolumeFeatures('2026-05-26', features);

        expect(features.opt_call_volume).toBe(777_000);
        expect(features.prev_day_opt_call_volume).toBe(888_000);
        expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
      });

      it('reports a missing previous row as a warning for a repair date, in one issue for all repairs', async () => {
        const returnedDates = ['2026-03-24'];
        replyWith([dayRow('2026-03-24', 222_000)]);
        const features: FeatureRow = {};

        await addOptionsVolumeFeatures(DATE_STR, features);

        expect(prevDayKeys(features)).toEqual([]);
        expect(features.opt_call_volume).toBe(222_000);
        expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
          { date: DATE_STR, previousDate: PREV_DATE, returnedDates },
          expect.stringContaining('no row for the previous trading day'),
        );
        expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledWith(
          expect.stringContaining('no row for the previous trading day'),
          {
            level: 'warning',
            fingerprint: [
              'build-features',
              'options-volume-no-prev-row',
              'repair',
            ],
            tags: { 'build_features.feature': 'options_volume' },
            extra: { date: DATE_STR, previousDate: PREV_DATE, returnedDates },
          },
        );
        expect(vi.mocked(Sentry.captureException)).not.toHaveBeenCalled();
      });

      it('reports it as an error, in an issue of its own per date, for the daily run’s own date', async () => {
        // 03-25 is the pinned ET date; its previous trading day is 03-24.
        replyWith([dayRow('2026-03-25', 111_000)]);
        const features: FeatureRow = {};

        await addOptionsVolumeFeatures('2026-03-25', features);

        expect(features.opt_call_volume).toBe(111_000);
        expect(prevDayKeys(features)).toEqual([]);
        expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledWith(
          expect.stringContaining('no row for the previous trading day'),
          {
            level: 'error',
            fingerprint: [
              'build-features',
              'options-volume-no-prev-row',
              '2026-03-25',
            ],
            tags: { 'build_features.feature': 'options_volume' },
            extra: {
              date: '2026-03-25',
              previousDate: '2026-03-24',
              returnedDates: ['2026-03-25'],
            },
          },
        );
      });

      it('sends one report, naming both dates, when the reply has rows but neither of the two', async () => {
        // Only Wed 03-25: neither Tue 03-24 nor its previous trading day.
        replyWith([dayRow('2026-03-25', 111_000)]);
        const features: FeatureRow = {};

        await addOptionsVolumeFeatures(DATE_STR, features);

        expect(optKeys(features)).toEqual([]);
        expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledWith(
          expect.stringContaining(
            'no row for the requested date or its previous',
          ),
          {
            level: 'warning',
            fingerprint: ['build-features', 'options-volume-no-row', 'repair'],
            tags: { 'build_features.feature': 'options_volume' },
            extra: {
              date: DATE_STR,
              previousDate: PREV_DATE,
              returnedDates: ['2026-03-25'],
            },
          },
        );
      });

      it('sends that one report as an error, in an issue of its own, for the daily run’s own date', async () => {
        // Mon 03-23 is in the reply; the date, Wed 03-25, and its previous
        // trading day, Tue 03-24, are not.
        replyWith([dayRow('2026-03-23', 333_000)]);

        await addOptionsVolumeFeatures('2026-03-25', {});

        expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            level: 'error',
            fingerprint: [
              'build-features',
              'options-volume-no-row',
              '2026-03-25',
            ],
          }),
        );
      });

      it('sets the prev_day_opt_* group to nulls, with no ratio, from a previous row that is malformed, and leaves the other group alone', async () => {
        replyWith([
          dayRow('2026-03-24', 222_000),
          {
            date: PREV_DATE,
            call_volume: 'abc',
            put_volume: { nested: true },
            call_open_interest: '',
            call_premium: 'n/a',
          },
        ]);
        const features: FeatureRow = {};

        await addOptionsVolumeFeatures(DATE_STR, features);

        expect(features.opt_call_volume).toBe(222_000);
        expect(features.opt_vol_pcr).toBe(2);
        expect(
          Object.fromEntries(
            Object.entries(features).filter(([k]) =>
              k.startsWith('prev_day_opt_'),
            ),
          ),
        ).toEqual({
          prev_day_opt_call_volume: null,
          prev_day_opt_put_volume: null,
          prev_day_opt_call_oi: null,
          prev_day_opt_put_oi: null,
          prev_day_opt_call_premium: null,
          prev_day_opt_put_premium: null,
          prev_day_opt_bullish_premium: null,
          prev_day_opt_bearish_premium: null,
          prev_day_opt_call_vol_ask: null,
          prev_day_opt_put_vol_bid: null,
        });
        // A row with junk in it is not a missing row, nor an exception.
        expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
        expect(vi.mocked(Sentry.captureException)).not.toHaveBeenCalled();
      });
    });

    it('asks for a window of newest rows and sends no date parameter', async () => {
      const fetchSpy = replyWith([dayRow('2026-03-24', 222_000)]);

      await addOptionsVolumeFeatures(DATE_STR, {});

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const url = String(fetchSpy.mock.calls[0]?.[0]);
      expect(url).toContain('/stock/SPX/options-volume?limit=');
      expect(url).not.toContain('date=');
    });

    it('asks for enough rows to reach the oldest date the window guard lets through', async () => {
      const fetchSpy = replyWith([dayRow('2026-03-24', 222_000)]);
      await addOptionsVolumeFeatures(DATE_STR, {});
      const limit = Number(
        new URL(String(fetchSpy.mock.calls[0]?.[0])).searchParams.get('limit'),
      );

      // Walk back from the pinned clock's date to the oldest date the guard
      // accepts, using the guard itself.
      const today = new Date('2026-03-25T14:00:00.000Z');
      const dayStr = (back: number) =>
        new Date(today.getTime() - back * 86_400_000)
          .toISOString()
          .slice(0, 10);
      let oldest = 0;
      while (oldest < 400 && isWithinUWWindow(dayStr(oldest + 1), today)) {
        oldest += 1;
      }
      // Calendar dates from the oldest accepted one to today, and the
      // trading days among them: the rows the reply needs to include it.
      const calendarDates = oldest + 1;
      let weekdays = 0;
      for (let back = 0; back <= oldest; back += 1) {
        const day = new Date(`${dayStr(back)}T12:00:00Z`).getUTCDay();
        if (day !== 0 && day !== 6) weekdays += 1;
      }

      // The previous-day features also need the oldest accepted date's
      // previous trading day, a little further back (a weekend, a holiday).
      // The reply holds one row per trading day, so the weekdays from that
      // day to today are an upper bound on the rows it must reach.
      const prevOfOldest = priorTradingDay(dayStr(oldest));
      let backToPrev = oldest;
      while (backToPrev < 400 && dayStr(backToPrev) !== prevOfOldest) {
        backToPrev += 1;
      }
      let weekdaysToPrev = 0;
      for (let back = 0; back <= backToPrev; back += 1) {
        const day = new Date(`${dayStr(back)}T12:00:00Z`).getUTCDay();
        if (day !== 0 && day !== 6) weekdaysToPrev += 1;
      }

      // The two assertions that guard the count are these: `oldest` pins the
      // guard's width, and `limit >= calendarDates` (45) pins the row count.
      // Everything below them is looser, so it cannot fail first: it states
      // why 45 rows also reach the previous trading day, and pins the dates.
      expect(oldest).toBe(44);
      expect(limit).toBeGreaterThanOrEqual(calendarDates);
      expect(limit).toBeGreaterThanOrEqual(weekdays);
      // 2026-02-09 is the oldest date; Fri 02-06 is its previous trading day,
      // 47 days back, and 34 weekdays reach it.
      expect(dayStr(oldest)).toBe('2026-02-09');
      expect(prevOfOldest).toBe('2026-02-06');
      expect(backToPrev).toBe(47);
      expect(limit).toBeGreaterThanOrEqual(weekdaysToPrev);
      // And far under the endpoint's maximum of 500 rows.
      expect(limit).toBeLessThanOrEqual(100);
    });

    it('surfaces a failed request to Sentry as before, setting nothing', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('UW down'));
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(optKeys(features)).toEqual([]);
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
        expect.any(Error),
      );
    });

    it('captures the UW HTTP error, and sets nothing, on a non-2xx reply', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: false,
        status: 500,
        headers: new Headers(),
        text: async () => 'upstream down',
      } as Response);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(optKeys(features)).toEqual([]);
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledTimes(1);
      const captured = vi.mocked(Sentry.captureException).mock.calls[0]?.[0];
      expect(captured).toBeInstanceOf(UwHttpError);
      expect(captured).toMatchObject({
        status: 500,
        message: 'UW API 500: upstream down',
      });
      // A failed fetch is an exception, not a missing-row report.
      expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
    });

    it('captures the parse error, and sets nothing, when a 2xx reply is not JSON', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        headers: new Headers(),
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON at position 0');
        },
      } as unknown as Response);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures(DATE_STR, features);

      expect(optKeys(features)).toEqual([]);
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
        expect.any(SyntaxError),
      );
      expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
    });

    it('does not ask UW for a date outside the 30-trading-day window', async () => {
      const fetchSpy = replyWith([dayRow('2026-01-02', 222_000)]);
      const features: FeatureRow = {};

      await addOptionsVolumeFeatures('2026-01-02', features);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(optKeys(features)).toEqual([]);
      // A date the guard skips is not a missing row: nothing is reported.
      expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
    });
  });
});

// ── NUMERIC(8,4) overflow guard ─────────────────────────────
//
// dp_support_resistance_ratio and oic_oi_change_pcr are DECIMAL(8,4)
// columns: at most 4 integer digits, so |value| must stay below 10000 once
// rounded to 4 decimals. One out-of-range value fails the whole row's
// upsert (2026-03-26: ratio 35,853, Sentry SENTRY-EMERALD-DESERT-MB). Each
// case is a ratio `numerator / denominator` built from integers so the
// division is exact in the test and the production code sees the same
// number the table names.

describe('NUMERIC(8,4) ratio overflow guard', () => {
  const DATE_STR = '2026-03-24';
  const originalEnv = process.env;

  const RATIO_CASES: ReadonlyArray<{
    ratio: number;
    numerator: number;
    denominator: number;
    expected: number | null;
  }> = [
    { ratio: 35853, numerator: 35_853, denominator: 1, expected: null },
    { ratio: -35853, numerator: -35_853, denominator: 1, expected: null },
    // The first value that no longer fits.
    { ratio: 10000, numerator: 10_000, denominator: 1, expected: null },
    // Under 10000 before rounding, 10000 after: the column rounds first.
    {
      ratio: 9999.99996,
      numerator: 999_999_996,
      denominator: 100_000,
      expected: null,
    },
    // The largest value that fits.
    {
      ratio: 9999.9999,
      numerator: 999_999_990,
      denominator: 100_000,
      expected: 9999.9999,
    },
    // 2026-11-05: a legitimate dark-pool ratio of this size.
    { ratio: 1471, numerator: 1_471, denominator: 1, expected: 1471 },
    { ratio: 0.5, numerator: 1, denominator: 2, expected: 0.5 },
    // An exact 5th-decimal tie rounds half away from zero, as the column does.
    // The multiply-and-round this replaced gave 0.0001 and -1.2345 here.
    { ratio: 0.00015, numerator: 15, denominator: 100_000, expected: 0.0002 },
    {
      ratio: -1.23455,
      numerator: -123_455,
      denominator: 100_000,
      expected: -1.2346,
    },
    // Not numbers. Infinity over Infinity is NaN, which no comparison against
    // the limit rejects; the guard has to say it is not finite.
    {
      ratio: Number.NaN,
      numerator: Number.POSITIVE_INFINITY,
      denominator: Number.POSITIVE_INFINITY,
      expected: null,
    },
    {
      ratio: Number.POSITIVE_INFINITY,
      numerator: Number.POSITIVE_INFINITY,
      denominator: 1,
      expected: null,
    },
    {
      ratio: Number.NEGATIVE_INFINITY,
      numerator: Number.NEGATIVE_INFINITY,
      denominator: 1,
      expected: null,
    },
  ];

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    process.env = { ...originalEnv };
    // getDarkPoolLevels opens its own client through getDb().
    process.env.DATABASE_URL = 'postgresql://test/test';
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe('dp_support_resistance_ratio', () => {
    it.each(RATIO_CASES)(
      'ratio $ratio -> $expected',
      async ({ numerator, denominator, expected }) => {
        // Support = premium at or below spx_open, resistance = above it. The
        // negative case uses a negative support premium: the guard is
        // symmetric even though live premiums are positive.
        mockSql.mockResolvedValueOnce([
          {
            level: 5800,
            total_premium: numerator,
            trade_count: 1,
            total_shares: 1,
          },
          {
            level: 5810,
            total_premium: denominator,
            trade_count: 1,
            total_shares: 1,
          },
        ]);

        const features: FeatureRow = { spx_open: 5800 };
        await addDarkPoolFeatures(mockSql as never, DATE_STR, features);

        expect(features.dp_support_resistance_ratio).toBe(expected);
        expect(features.dp_support_premium).toBe(numerator);
        expect(features.dp_resistance_premium).toBe(denominator);
      },
    );
  });

  describe('oic_oi_change_pcr', () => {
    it.each(RATIO_CASES)(
      'ratio $ratio -> $expected',
      async ({ numerator, denominator, expected }) => {
        // pcr = put OI change / call OI change.
        mockSql.mockResolvedValueOnce([
          {
            option_symbol: 'SPX260324C05800',
            strike: 5800,
            is_call: true,
            oi_diff: denominator,
            prev_ask_volume: 0,
            prev_bid_volume: 0,
            prev_multi_leg_volume: 0,
            prev_total_premium: 0,
          },
          {
            option_symbol: 'SPX260324P05750',
            strike: 5750,
            is_call: false,
            oi_diff: numerator,
            prev_ask_volume: 0,
            prev_bid_volume: 0,
            prev_multi_leg_volume: 0,
            prev_total_premium: 0,
          },
        ]);

        const features: FeatureRow = { spx_open: 5800 };
        await addOiChangeFeatures(mockSql as never, DATE_STR, features);

        expect(features.oic_oi_change_pcr).toBe(expected);
        expect(features.oic_call_oi_change).toBe(denominator);
        expect(features.oic_put_oi_change).toBe(numerator);
      },
    );
  });
});

// ── dpDayComplete against Postgres ──────────────────────────
//
// The mocked tests above can only hand dpDayComplete's answer on; what makes
// it true or false is its SQL: three conditions in one statement, over three
// tables built here from the real migrations. Every instant is written out in
// UTC, so a wrong ET offset (EDT against EST) or a wrong close (a half day)
// shows as a wrong count.

describe('dpDayComplete (real SQL, pglite)', () => {
  let pg: PGlite;

  // #52 creates spx_candles_1m, #54 adds the column #112's compat view reads,
  // and #112 renames it to index_candles_1m and adds `symbol`. #94 is
  // etf_candles_1m and #116 is dark_pool_prints.
  const MIGRATIONS = [52, 54, 112, 94, 116];

  beforeAll(async () => {
    pg = await PGlite.create();
    for (const id of MIGRATIONS) await applyMigration(pg, id);
  }, 60_000);

  afterAll(async () => {
    await pg.close();
  });

  beforeEach(async () => {
    await pg.query(
      'TRUNCATE index_candles_1m, etf_candles_1m, dark_pool_prints RESTART IDENTITY',
    );
  });

  /** A cash session: its date, its 09:30 ET open as a UTC instant, its bars. */
  interface Day {
    date: string;
    open: string;
    /** One-minute bars in the regular session: 390, or 210 on a half day. */
    bars: number;
  }

  // 09:30 EDT = 13:30Z; 09:30 EST = 14:30Z.
  const EDT_DAY: Day = {
    date: '2026-04-21',
    open: '2026-04-21T13:30:00Z',
    bars: 390,
  };
  const EST_DAY: Day = {
    date: '2026-01-15',
    open: '2026-01-15T14:30:00Z',
    bars: 390,
  };
  // The day after Thanksgiving closes at 13:00 ET = 18:00Z.
  const HALF_DAY: Day = {
    date: '2026-11-27',
    open: '2026-11-27T14:30:00Z',
    bars: 210,
  };

  /** `count` one-minute index bars from `startIso`, on `date`. */
  async function indexBars(
    symbol: string,
    date: string,
    startIso: string,
    count: number,
    marketTime = 'r',
  ): Promise<void> {
    await pg.query(
      `INSERT INTO index_candles_1m
         (symbol, date, timestamp, open, high, low, close, volume, market_time)
       SELECT $1, $2::date, $3::timestamptz + n * INTERVAL '1 minute',
              5000, 5000, 5000, 5000, 1, $5
       FROM generate_series(0, $4::int - 1) AS n`,
      [symbol, date, startIso, count, marketTime],
    );
  }

  /** `count` one-minute ETF bars from `startIso`. */
  async function etfBars(
    ticker: string,
    startIso: string,
    count: number,
  ): Promise<void> {
    await pg.query(
      `INSERT INTO etf_candles_1m
         (ticker, timestamp, open, high, low, close, volume)
       SELECT $1, $2::timestamptz + n * INTERVAL '1 minute',
              580, 580, 580, 580, 1
       FROM generate_series(0, $3::int - 1) AS n`,
      [ticker, startIso, count],
    );
  }

  /** A print dated `date`, by default at 15:00Z: inside every session below. */
  async function print(
    symbol: string,
    date: string,
    executedAt = `${date}T15:00:00Z`,
  ): Promise<void> {
    await pg.query(
      `INSERT INTO dark_pool_prints
         (date, symbol, executed_at, price, size, premium)
       VALUES ($1::date, $2, $3::timestamptz, 580, 100, 58000)`,
      [date, symbol, executedAt],
    );
  }

  /** A day with every condition met: a SPY print and its full bars. */
  async function seedComplete(day: Day): Promise<void> {
    await print('SPY', day.date);
    await indexBars('SPX', day.date, day.open, day.bars);
    await etfBars('SPY', day.open, day.bars);
  }

  const ask = (date: string) =>
    dpDayComplete(neonOverPglite(pg) as never, date);

  it('is true on a full day with prints', async () => {
    await seedComplete(EDT_DAY);

    await expect(ask(EDT_DAY.date)).resolves.toBe(true);
  });

  it('is true on a winter day, whose 09:30 ET open is 14:30Z', async () => {
    await seedComplete(EST_DAY);

    await expect(ask(EST_DAY.date)).resolves.toBe(true);
  });

  it('needs only the 210 bars of a half day', async () => {
    await seedComplete(HALF_DAY);

    await expect(ask(HALF_DAY.date)).resolves.toBe(true);
  });

  it('keeps dp when the date has no prints', async () => {
    // The 18 legacy dates have features and no dark_pool_prints rows.
    await indexBars('SPX', EDT_DAY.date, EDT_DAY.open, 390);
    await etfBars('SPY', EDT_DAY.open, 390);

    await expect(ask(EDT_DAY.date)).resolves.toBe(false);
  });

  it.each([
    ['only QQQ prints', 'QQQ', EDT_DAY.date],
    // Dated another day, though executed inside this day's session: the
    // levels query reads the `date` column.
    ['only prints dated another day', 'SPY', '2026-04-20'],
  ])('keeps dp when the date has %s', async (_label, symbol, printDate) => {
    await print(symbol, printDate, `${EDT_DAY.date}T15:00:00Z`);
    await indexBars('SPX', EDT_DAY.date, EDT_DAY.open, 390);
    await etfBars('SPY', EDT_DAY.open, 390);

    await expect(ask(EDT_DAY.date)).resolves.toBe(false);
  });

  // The levels query keeps a print only when both candle tables have a row for
  // its minute, and the bars are known complete only from the open to the
  // close. A day whose prints all fall outside that window has no level to
  // build, and an overwrite would store NULL for all seven columns.
  describe('counts only the SPY prints inside the regular session', () => {
    // Bars are full on every case; the prints are the only fault.
    it.each([
      ['a pre-market print', '2026-04-21T12:00:00Z'],
      ['a print one second before the open', '2026-04-21T13:29:59Z'],
      ['a print exactly at the 16:00 ET close', '2026-04-21T20:00:00Z'],
      ['an after-hours print', '2026-04-21T21:00:00Z'],
    ])('keeps dp when the only SPY print is %s', async (_label, executedAt) => {
      await print('SPY', EDT_DAY.date, executedAt);
      await indexBars('SPX', EDT_DAY.date, EDT_DAY.open, 390);
      await etfBars('SPY', EDT_DAY.open, 390);

      await expect(ask(EDT_DAY.date)).resolves.toBe(false);
    });

    it.each([
      ['exactly at the 09:30 ET open', '2026-04-21T13:30:00Z'],
      ['one second before the close', '2026-04-21T19:59:59Z'],
    ])('counts a print %s', async (_label, executedAt) => {
      await print('SPY', EDT_DAY.date, executedAt);
      await indexBars('SPX', EDT_DAY.date, EDT_DAY.open, 390);
      await etfBars('SPY', EDT_DAY.open, 390);

      await expect(ask(EDT_DAY.date)).resolves.toBe(true);
    });

    it('is true when one print is inside the session beside others outside it', async () => {
      await print('SPY', EDT_DAY.date, '2026-04-21T12:00:00Z');
      await print('SPY', EDT_DAY.date, '2026-04-21T15:00:00Z');
      await print('SPY', EDT_DAY.date, '2026-04-21T21:00:00Z');
      await indexBars('SPX', EDT_DAY.date, EDT_DAY.open, 390);
      await etfBars('SPY', EDT_DAY.open, 390);

      await expect(ask(EDT_DAY.date)).resolves.toBe(true);
    });

    it.each([
      ['exactly at the 13:00 ET close', '2026-11-27T18:00:00Z'],
      ['one second after it', '2026-11-27T18:00:01Z'],
    ])(
      'keeps dp on a half day when the only SPY print is %s',
      async (_label, executedAt) => {
        await print('SPY', HALF_DAY.date, executedAt);
        await indexBars('SPX', HALF_DAY.date, HALF_DAY.open, 210);
        await etfBars('SPY', HALF_DAY.open, 210);

        await expect(ask(HALF_DAY.date)).resolves.toBe(false);
      },
    );
  });

  describe('keeps dp when SPX bars or SPY ETF bars are short', () => {
    // Each case has a print and every bar of the session but the fault.
    const cases: Array<[string, (day: Day) => Promise<void>]> = [
      [
        'one SPX regular bar is missing',
        async (day) => {
          await indexBars('SPX', day.date, day.open, 389);
          await etfBars('SPY', day.open, 390);
        },
      ],
      [
        'the SPX bars outside the regular session do not count',
        async (day) => {
          await indexBars('SPX', day.date, day.open, 380);
          // 10 pre-market bars, 'pr', from 08:00 ET.
          await indexBars('SPX', day.date, '2026-04-21T12:00:00Z', 10, 'pr');
          await etfBars('SPY', day.open, 390);
        },
      ],
      [
        'the SPX bars of another date do not count',
        async (day) => {
          await indexBars('SPX', '2026-04-20', '2026-04-20T13:30:00Z', 390);
          await etfBars('SPY', day.open, 390);
        },
      ],
      [
        'the NDX bars are not SPX bars',
        async (day) => {
          await indexBars('NDX', day.date, day.open, 390);
          await etfBars('SPY', day.open, 390);
        },
      ],
      [
        'one SPY bar is missing',
        async (day) => {
          await indexBars('SPX', day.date, day.open, 390);
          await etfBars('SPY', day.open, 389);
        },
      ],
      [
        'the QQQ bars are not SPY bars',
        async (day) => {
          await indexBars('SPX', day.date, day.open, 390);
          await etfBars('QQQ', day.open, 390);
          await etfBars('SPY', day.open, 100);
        },
      ],
      [
        'a SPY bar before 09:30 ET does not count',
        async (day) => {
          await indexBars('SPX', day.date, day.open, 390);
          // 389 bars from 09:31 ET, and one at 09:29.
          await etfBars('SPY', '2026-04-21T13:31:00Z', 389);
          await etfBars('SPY', '2026-04-21T13:29:00Z', 1);
        },
      ],
      [
        'a SPY bar at the 16:00 ET close does not count',
        async (day) => {
          await indexBars('SPX', day.date, day.open, 390);
          // 389 bars, 09:30 to 15:58 ET, and the one that opens at 16:00.
          await etfBars('SPY', day.open, 389);
          await etfBars('SPY', '2026-04-21T20:00:00Z', 1);
        },
      ],
    ];

    it.each(cases)('%s', async (_label, seed) => {
      await print('SPY', EDT_DAY.date);
      await seed(EDT_DAY);

      await expect(ask(EDT_DAY.date)).resolves.toBe(false);
    });

    it('ends the SPY window at the 13:00 ET close of a half day', async () => {
      await print('SPY', HALF_DAY.date);
      await indexBars('SPX', HALF_DAY.date, HALF_DAY.open, 210);
      // 200 bars inside the session, then 10 after its 13:00 ET (18:00Z) close.
      await etfBars('SPY', HALF_DAY.open, 200);
      await etfBars('SPY', '2026-11-27T18:00:00Z', 10);

      await expect(ask(HALF_DAY.date)).resolves.toBe(false);
    });

    it('starts the SPY window at the 14:30Z open of a winter day', async () => {
      await print('SPY', EST_DAY.date);
      await indexBars('SPX', EST_DAY.date, EST_DAY.open, 390);
      // The same 390 minutes an hour early: 13:30Z, the summer open.
      await etfBars('SPY', '2026-01-15T13:30:00Z', 390);

      await expect(ask(EST_DAY.date)).resolves.toBe(false);
    });
  });

  it.each([
    ['a Saturday', '2026-04-18'],
    ['a market holiday (Good Friday)', '2026-04-03'],
  ])('is false on %s, without a query', async (_label, date) => {
    // A print is there, and a day with no cash session expects no bars, so
    // only the date can say no: it must not pass for complete.
    await print('SPY', date);
    const sql = vi.fn(neonOverPglite(pg));

    await expect(dpDayComplete(sql as never, date)).resolves.toBe(false);
    expect(sql).not.toHaveBeenCalled();
  });

  it('is false on a date that is not one, without a query', async () => {
    const sql = vi.fn(neonOverPglite(pg));

    await expect(dpDayComplete(sql as never, 'garbage')).resolves.toBe(false);
    expect(sql).not.toHaveBeenCalled();
  });

  it('asks the database once', async () => {
    await seedComplete(EDT_DAY);
    const sql = vi.fn(neonOverPglite(pg));

    await expect(dpDayComplete(sql as never, EDT_DAY.date)).resolves.toBe(true);
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it('is false when the query returns no row', async () => {
    // Not what Postgres does for this SELECT, which always answers one row;
    // a client that hands back nothing must not read as a complete day.
    const sql = vi.fn(() => Promise.resolve([]));

    await expect(dpDayComplete(sql as never, EDT_DAY.date)).resolves.toBe(
      false,
    );
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it('lets a database error through for the caller to count', async () => {
    const sql = vi.fn(() => Promise.reject(new Error('connection lost')));

    await expect(dpDayComplete(sql as never, EDT_DAY.date)).rejects.toThrow(
      'connection lost',
    );
  });
});

describe('addDarkPoolFeatures as of 10:00 CT (real SQL, pglite)', () => {
  let pg: PGlite;

  // #52 creates spx_candles_1m, #54 adds the column #112's compat view reads,
  // and #112 renames it to index_candles_1m and adds `symbol`. #94 is
  // etf_candles_1m and #116 is dark_pool_prints.
  const MIGRATIONS = [52, 54, 112, 94, 116];

  beforeAll(async () => {
    pg = await PGlite.create();
    for (const id of MIGRATIONS) await applyMigration(pg, id);
  }, 60_000);

  afterAll(async () => {
    await pg.close();
  });

  beforeEach(async () => {
    vi.resetAllMocks();
    process.env.DATABASE_URL = 'postgresql://test/test';
    // getDarkPoolLevels reads through getDb(), the mocked neon client: hand
    // it pglite, so its SQL, the time cut included, is the real thing.
    const client = neonOverPglite(pg);
    mockSql.mockImplementation(
      (strings: TemplateStringsArray, ...p: unknown[]) => client(strings, ...p),
    );
    await pg.query(
      'TRUNCATE index_candles_1m, etf_candles_1m, dark_pool_prints RESTART IDENTITY',
    );
  });

  /**
   * One minute of both candles, SPY at 580 and SPX at 5800: a print at 580
   * lands on level 5800, and one at 581 on level 5810.
   */
  async function candlesAt(date: string, minuteIso: string): Promise<void> {
    await pg.query(
      `INSERT INTO index_candles_1m
         (symbol, date, timestamp, open, high, low, close, volume, market_time)
       VALUES ('SPX', $1::date, $2::timestamptz, 5800, 5800, 5800, 5800, 1, 'r')`,
      [date, minuteIso],
    );
    await pg.query(
      `INSERT INTO etf_candles_1m
         (ticker, timestamp, open, high, low, close, volume)
       VALUES ('SPY', $1::timestamptz, 580, 580, 580, 580, 1)`,
      [minuteIso],
    );
  }

  async function print(
    date: string,
    executedAt: string,
    price: number,
    premium: number,
  ): Promise<void> {
    await pg.query(
      `INSERT INTO dark_pool_prints
         (date, symbol, executed_at, price, size, premium)
       VALUES ($1::date, 'SPY', $2::timestamptz, $3, 100, $4)`,
      [date, executedAt, price, premium],
    );
  }

  // 10:00 CT is 16:00Z on a CST date and 15:00Z on a CDT date. The 09:59 and
  // 10:00 CT minutes hold the candles the prints below join to.
  const DAYS = [
    {
      label: 'a CST date',
      date: '2026-03-06',
      before: '2026-03-06T15:59:59Z',
      cut: '2026-03-06T16:00:00Z',
      after: '2026-03-06T16:00:01Z',
      minutes: ['2026-03-06T15:59:00Z', '2026-03-06T16:00:00Z'],
    },
    {
      label: 'a CDT date',
      date: '2026-06-15',
      before: '2026-06-15T14:59:59Z',
      cut: '2026-06-15T15:00:00Z',
      after: '2026-06-15T15:00:01Z',
      minutes: ['2026-06-15T14:59:00Z', '2026-06-15T15:00:00Z'],
    },
  ];

  describe.each(DAYS)('on $label ($date)', (day) => {
    beforeEach(async () => {
      for (const minute of day.minutes) await candlesAt(day.date, minute);
    });

    it('counts only the print at 09:59:59 CT toward dp_total_premium_10ct', async () => {
      await print(day.date, day.before, 580, 1_000_000);
      await print(day.date, day.after, 581, 2_000_000);

      const features: FeatureRow = { spx_open: 5805 };
      await addDarkPoolFeatures(mockSql as never, day.date, features);

      expect(features.dp_total_premium_10ct).toBe(1_000_000);
      expect(features.dp_cluster_count_10ct).toBe(1);
      // The print at 5800 is below the open, the one the cut left out is not
      // in the levels at all.
      expect(features.dp_support_premium_10ct).toBe(1_000_000);
      expect(features.dp_resistance_premium_10ct).toBe(0);
      // The end-of-day read has both.
      expect(features.dp_total_premium).toBe(3_000_000);
      expect(features.dp_cluster_count).toBe(2);
    });

    it('counts a print exactly at 10:00:00 CT', async () => {
      await print(day.date, day.cut, 580, 700_000);
      await print(day.date, day.after, 581, 2_000_000);

      const features: FeatureRow = { spx_open: 5805 };
      await addDarkPoolFeatures(mockSql as never, day.date, features);

      expect(features.dp_total_premium_10ct).toBe(700_000);
    });

    it('sets no _10ct value when every print comes after 10:00 CT', async () => {
      await print(day.date, day.after, 581, 2_000_000);

      const features: FeatureRow = { spx_open: 5805 };
      await expect(
        addDarkPoolFeatures(mockSql as never, day.date, features),
      ).resolves.toEqual({ dpReadOk: true, morningReadOk: true });

      expect(features.dp_total_premium_10ct).toBeUndefined();
      expect(features.dp_total_premium).toBe(2_000_000);
    });
  });
});
