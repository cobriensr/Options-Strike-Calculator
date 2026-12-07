// @vitest-environment node

/**
 * The column-fit helpers every new `_10ct` / `prev_day_` feature passes
 * through (`api/_lib/build-features-types.ts`): `fitDecimal`, `fitInteger`,
 * `setFitted` over the 23 columns of migration #214, and the two CT cut
 * instants.
 *
 * Postgres rounds a value to the column's scale first (half away from zero) and
 * then checks the range, and one value that does not fit fails the whole row's
 * upsert. These tests pin both halves, and that a value that does not fit
 * becomes null and is named in the log once per date and column.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Created once so a module imported again after `vi.resetModules()` reports to
// the same spy the tests assert on.
const { mockWarn } = vi.hoisted(() => ({ mockWarn: vi.fn() }));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: mockWarn, error: vi.fn() },
}));

import {
  CHECKPOINTS,
  COLUMN_TYPES_10CT,
  cutAt10ct,
  featureNum,
  findNearestCandle,
  findNearestSpot,
  fitDecimal,
  fitInteger,
  strikeWindowStart,
  type FeatureRow,
  type FlowRow,
  type SpotRow,
} from '../_lib/build-features-types.js';

/**
 * `setFitted` keeps the dates and columns it has logged in module state, so
 * each test of it imports a fresh copy of the module to start with that empty.
 */
async function freshModule(): Promise<
  typeof import('../_lib/build-features-types.js')
> {
  vi.resetModules();
  return import('../_lib/build-features-types.js');
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ── fitDecimal ───────────────────────────────────────────────

type DecimalCase = readonly [
  value: number | null | undefined,
  precision: number,
  scale: number,
  expected: number | null,
];

const FIT_DECIMAL_CASES: readonly DecimalCase[] = [
  // Half away from zero on the shortest text of the value, as Postgres does on
  // the cast. A multiply-and-round gets two of these wrong: 0.00015 * 1e4 is
  // 1.4999999999999998, so it rounds down, and Math.round(-12345.5) is -12345,
  // so it rounds a negative tie toward zero.
  [1.23455, 6, 4, 1.2346],
  [-1.23455, 6, 4, -1.2346],
  [0.00015, 6, 4, 0.0002],
  [-0.00015, 6, 4, -0.0002],
  [1234.565, 10, 2, 1234.57],
  [-1234.565, 10, 2, -1234.57],
  [2.5, 4, 0, 3],
  [-2.5, 4, 0, -3],
  // The range check comes after the rounding: 99.99994 rounds to 99.9999 and
  // fits (6,4); 99.99995 rounds to 100.0000, which needs 7 digits.
  [99.99994, 6, 4, 99.9999],
  [99.99995, 6, 4, null],
  [-99.99995, 6, 4, null],
  [9999.9999, 8, 4, 9999.9999],
  [-9999.9999, 8, 4, -9999.9999],
  [9999.99996, 8, 4, null],
  [10000, 8, 4, null],
  [35853, 8, 4, null],
  [9999.5, 4, 0, null],
  // Round to zero without the sign: never -0.
  [-0.00001, 6, 4, 0],
  [-0.00005, 6, 4, -0.0001],
  [-0, 6, 4, 0],
  [0, 6, 4, 0],
  // Not a number, or nothing.
  [Number.NaN, 8, 4, null],
  [Number.POSITIVE_INFINITY, 8, 4, null],
  [Number.NEGATIVE_INFINITY, 8, 4, null],
  [null, 8, 4, null],
  [undefined, 8, 4, null],
  // Exponent form: String(1e21) is '1e+21' and String(5e-7) is '5e-7'. These
  // are expanded to plain digits first, or they would read as 0 and slip past
  // the range check.
  [1e21, 20, 4, null],
  [-1e22, 20, 4, null],
  [1e21, 30, 4, 1e21],
  [-1.5e21, 30, 4, -1.5e21],
  [5e-7, 10, 6, 0.000001],
  [-5e-7, 10, 6, -0.000001],
  [4e-7, 10, 6, 0],
  [-4e-7, 10, 6, 0],
  [1.5e-7, 10, 6, 0],
  [9.5e-7, 10, 6, 0.000001],
  [1.2345e-8, 10, 6, 0],
];

describe('fitDecimal', () => {
  it.each(FIT_DECIMAL_CASES)(
    'fitDecimal(%s, %i, %i) -> %s',
    (value, precision, scale, expected) => {
      const result = fitDecimal(value, precision, scale);

      expect(result).toBe(expected);
    },
  );

  it('never returns negative zero', () => {
    for (const value of [-0, -0.00001, -4e-7, -1e-300]) {
      const result = fitDecimal(value, 6, 4);

      expect(Object.is(result, -0), String(value)).toBe(false);
      expect(result, String(value)).toBe(0);
    }
  });

  it('returns the value a column of that scale stores, not a float that only prints like it', () => {
    // 0.1 + 0.2 is 0.30000000000000004, which a NUMERIC(10,4) stores as 0.3.
    expect(fitDecimal(0.1 + 0.2, 10, 4)).toBe(0.3);
    // 20 digits of units is past 2^53: the result is still parsed from the
    // digits, not computed from a number that has lost them.
    expect(fitDecimal(1234567890123456.8, 20, 4)).toBe(1234567890123456.8);
  });
});

// ── fitInteger ───────────────────────────────────────────────

describe('fitInteger', () => {
  it.each([
    [2147483647, 2147483647],
    [2147483648, null],
    [-2147483648, -2147483648],
    [-2147483649, null],
    // Rounds before the range check, half away from zero.
    [2147483647.4, 2147483647],
    [2147483647.5, null],
    [-2147483648.4, -2147483648],
    [-2147483648.5, null],
    [2.5, 3],
    [-2.5, -3],
    [2.4, 2],
    [0, 0],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    [Number.NEGATIVE_INFINITY, null],
    [null, null],
    [undefined, null],
  ] as const)('fitInteger(%s) -> %s', (value, expected) => {
    expect(fitInteger(value)).toBe(expected);
  });

  it('never returns negative zero', () => {
    for (const value of [-0, -0.4]) {
      const result = fitInteger(value);

      expect(Object.is(result, -0), String(value)).toBe(false);
      expect(result, String(value)).toBe(0);
    }
  });
});

// ── COLUMN_TYPES_10CT ────────────────────────────────────────

describe('COLUMN_TYPES_10CT', () => {
  it('lists the 23 columns of migration #214 with their types', () => {
    expect(COLUMN_TYPES_10CT).toEqual({
      pcr_max_10ct: [8, 4],
      pcr_min_10ct: [8, 4],
      pcr_range_10ct: [8, 4],
      pcr_spike_count_10ct: 'integer',
      charm_slope_10ct: [20, 4],
      gamma_wall_above_dist_10ct: [10, 2],
      gamma_wall_below_dist_10ct: [10, 2],
      neg_gamma_nearest_dist_10ct: [10, 2],
      gamma_asymmetry_10ct: [10, 4],
      charm_max_pos_dist_10ct: [10, 2],
      charm_max_neg_dist_10ct: [10, 2],
      charm_pattern_10ct: 'text',
      prev_day_realized_vol_5d: [10, 6],
      prev_day_realized_vol_10d: [10, 6],
      rv_iv_ratio_10ct: [6, 4],
      dp_total_premium_10ct: [14, 2],
      dp_cluster_count_10ct: 'integer',
      dp_top_cluster_dist_10ct: [10, 2],
      dp_support_premium_10ct: [14, 2],
      dp_resistance_premium_10ct: [14, 2],
      dp_support_resistance_ratio_10ct: [8, 4],
      dp_concentration_10ct: [8, 4],
      prev_day_iv_rank: [6, 2],
    });
    expect(Object.keys(COLUMN_TYPES_10CT)).toHaveLength(23);
  });
});

// ── setFitted ────────────────────────────────────────────────

describe('setFitted', () => {
  const DATE = '2026-03-24';

  it('sets a value that fits, rounded to its column, and touches no other key', async () => {
    const { setFitted } = await freshModule();
    const features: FeatureRow = { spx_open: 5800 };

    setFitted(features, 'pcr_max_10ct', 1.23455, DATE);
    setFitted(features, 'gamma_wall_above_dist_10ct', 12.345, DATE);
    setFitted(features, 'prev_day_iv_rank', 63.254, DATE);

    expect(features).toEqual({
      spx_open: 5800,
      pcr_max_10ct: 1.2346,
      gamma_wall_above_dist_10ct: 12.35,
      prev_day_iv_rank: 63.25,
    });
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('rounds an integer column half away from zero', async () => {
    const { setFitted } = await freshModule();
    const features: FeatureRow = {};

    setFitted(features, 'dp_cluster_count_10ct', 2.5, DATE);
    setFitted(features, 'pcr_spike_count_10ct', -2.5, DATE);

    expect(features).toEqual({
      dp_cluster_count_10ct: 3,
      pcr_spike_count_10ct: -3,
    });
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('passes a text value through unchanged', async () => {
    const { setFitted } = await freshModule();
    const features: FeatureRow = {};

    setFitted(features, 'charm_pattern_10ct', 'all_negative', DATE);

    expect(features.charm_pattern_10ct).toBe('all_negative');
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it.each([null, undefined])(
    'sets null, without a log, for a missing value (%s)',
    async (value) => {
      const { setFitted } = await freshModule();
      const features: FeatureRow = {};

      setFitted(features, 'pcr_max_10ct', value, DATE);
      setFitted(features, 'charm_pattern_10ct', value, DATE);
      setFitted(features, 'dp_cluster_count_10ct', value, DATE);

      expect(features).toEqual({
        pcr_max_10ct: null,
        charm_pattern_10ct: null,
        dp_cluster_count_10ct: null,
      });
      expect(mockWarn).not.toHaveBeenCalled();
    },
  );

  it('sets null for a value past its column and logs it once for the date and column', async () => {
    const { setFitted } = await freshModule();
    const features: FeatureRow = {};

    // 5e9 / 1e5: the overflow the spec names, into (8,4).
    setFitted(features, 'dp_support_resistance_ratio_10ct', 50_000, DATE);

    expect(features.dp_support_resistance_ratio_10ct).toBeNull();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    expect(mockWarn).toHaveBeenCalledWith(
      expect.objectContaining({
        date: DATE,
        column: 'dp_support_resistance_ratio_10ct',
        value: 50_000,
      }),
      'feature value does not fit its column',
    );

    // The same date and column again: still null, no second log.
    features.dp_support_resistance_ratio_10ct = 1;
    setFitted(features, 'dp_support_resistance_ratio_10ct', 60_000, DATE);

    expect(features.dp_support_resistance_ratio_10ct).toBeNull();
    expect(mockWarn).toHaveBeenCalledTimes(1);

    // Another date, and another column, each log once.
    setFitted(
      features,
      'dp_support_resistance_ratio_10ct',
      50_000,
      '2026-03-25',
    );
    setFitted(features, 'dp_concentration_10ct', 50_000, DATE);

    expect(mockWarn).toHaveBeenCalledTimes(3);
  });

  it('logs and sets null for a value that is not a number, a count past INTEGER, and a type mismatch', async () => {
    const { setFitted } = await freshModule();
    const features: FeatureRow = {};

    setFitted(features, 'pcr_min_10ct', Number.NaN, DATE);
    setFitted(features, 'pcr_range_10ct', Number.POSITIVE_INFINITY, DATE);
    setFitted(features, 'dp_cluster_count_10ct', 2_147_483_648, DATE);
    setFitted(features, 'rv_iv_ratio_10ct', 'high', DATE);
    setFitted(features, 'charm_pattern_10ct', 7, DATE);

    expect(features).toEqual({
      pcr_min_10ct: null,
      pcr_range_10ct: null,
      dp_cluster_count_10ct: null,
      rv_iv_ratio_10ct: null,
      charm_pattern_10ct: null,
    });
    expect(mockWarn.mock.calls.map(([fields]) => fields.column)).toEqual([
      'pcr_min_10ct',
      'pcr_range_10ct',
      'dp_cluster_count_10ct',
      'rv_iv_ratio_10ct',
      'charm_pattern_10ct',
    ]);
  });

  it('throws on a column outside the 23, and leaves the row alone', async () => {
    const { setFitted } = await freshModule();
    const features: FeatureRow = {};

    // pcr_open is an existing column: it fits with its own type, not here.
    expect(() => setFitted(features, 'pcr_open', 1, DATE)).toThrow(
      /unknown 10ct column.*pcr_open/,
    );
    // Names that an object lookup would answer from its prototype.
    for (const name of ['toString', 'constructor', '__proto__']) {
      expect(() => setFitted(features, name, 1, DATE), name).toThrow(
        /unknown 10ct column/,
      );
    }
    expect(features).toEqual({});
    expect(Object.keys(features)).toEqual([]);
  });

  it('keeps at most 1,000 dates and columns, and forgets them all when full', async () => {
    const { setFitted } = await freshModule();
    const features: FeatureRow = {};
    const column = 'dp_support_resistance_ratio_10ct';
    const day = (i: number): string =>
      new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10);

    for (let i = 0; i < 1000; i++) setFitted(features, column, 50_000, day(i));

    expect(mockWarn).toHaveBeenCalledTimes(1000);

    // The set is full of 1,000 days, all still remembered: no repeat.
    setFitted(features, column, 50_000, day(0));
    setFitted(features, column, 50_000, day(999));
    expect(mockWarn).toHaveBeenCalledTimes(1000);

    // The 1,001st day clears the set and is logged.
    setFitted(features, column, 50_000, day(1000));
    expect(mockWarn).toHaveBeenCalledTimes(1001);

    // The 1,001st day is remembered, and the first has been forgotten.
    setFitted(features, column, 50_000, day(1000));
    expect(mockWarn).toHaveBeenCalledTimes(1001);
    setFitted(features, column, 50_000, day(0));
    expect(mockWarn).toHaveBeenCalledTimes(1002);
  });
});

// ── cutAt10ct and strikeWindowStart ──────────────────────────

describe('cutAt10ct', () => {
  it.each([
    ['2026-03-06', '2026-03-06T16:00:00.000Z'], // CST, UTC-6
    ['2026-06-15', '2026-06-15T15:00:00.000Z'], // CDT, UTC-5
    ['2026-03-08', '2026-03-08T15:00:00.000Z'], // the day clocks go forward
    ['2026-11-01', '2026-11-01T16:00:00.000Z'], // the day clocks go back
  ])('cutAt10ct(%s) is %s', (date, expected) => {
    const cut = cutAt10ct(date);

    expect(cut).toBeInstanceOf(Date);
    expect(cut.toISOString()).toBe(expected);
  });

  it.each(['not-a-date', '2026-13-01', '', '2026-02-30'])(
    'throws on %j, naming the date, rather than return an invalid Date',
    (date) => {
      expect(() => cutAt10ct(date)).toThrow(
        new Error(`no 10:00 CT instant for ${date}`),
      );
    },
  );
});

describe('strikeWindowStart', () => {
  it.each([
    ['2026-03-06', '2026-03-06T14:30:00.000Z'], // 08:30 CST
    ['2026-06-15', '2026-06-15T13:30:00.000Z'], // 08:30 CDT
    ['2026-03-08', '2026-03-08T13:30:00.000Z'],
    ['2026-11-01', '2026-11-01T14:30:00.000Z'],
  ])('strikeWindowStart(%s) is %s', (date, expected) => {
    const start = strikeWindowStart(date);

    expect(start).toBeInstanceOf(Date);
    expect(start.toISOString()).toBe(expected);
  });

  it('throws on a date that is not one, naming the date', () => {
    expect(() => strikeWindowStart('not-a-date')).toThrow(
      new Error('no 08:30 CT instant for not-a-date'),
    );
  });
});

// ── CHECKPOINTS ──────────────────────────────────────────────

describe('CHECKPOINTS', () => {
  it('holds t1 to t4 in that order, as the indexed readers assume', () => {
    // build-features-gex.ts reads [0] and [3], build-features-monitor.ts [0]
    // and [1]: a tuple index replaces a lookup by label there, so a reorder
    // is caught here, and a removal by tsc.
    expect(CHECKPOINTS.map((c) => c.label)).toEqual(['t1', 't2', 't3', 't4']);
    expect(CHECKPOINTS.map((c) => c.minutes)).toEqual([600, 630, 660, 690]);
  });
});

// ── featureNum ───────────────────────────────────────────────

describe('featureNum', () => {
  it.each([
    [{ x: 5 }, 5],
    [{ x: 0 }, 0], // zero is a number, not missing
    [{ x: Number.NaN }, null],
    [{ x: Number.POSITIVE_INFINITY }, null],
    [{ x: '5' }, null],
    [{ x: true }, null],
    [{ x: null }, null],
    [{}, null],
  ] as const)('featureNum(%j, "x") is %j', (row, expected) => {
    expect(featureNum(row as FeatureRow, 'x')).toBe(expected);
  });
});

// ── findNearestCandle / findNearestSpot ──────────────────────

// 10:00 ET = 14:00Z on an EDT date, so 14:02Z is minute 602 and T1 (600) is
// within the 5-minute tolerance of it.
const OTHER_DAY_TS = '2026-04-14T14:00:00Z';
const SAME_DAY_TS = '2026-04-15T14:02:00Z';

describe('findNearestCandle', () => {
  const flow = (timestamp: string): FlowRow => ({
    timestamp,
    source: 'market_tide',
    ncp: '1',
    npp: '2',
  });

  it('skips a row from another ET date, even one exactly on the target minute', () => {
    const sameDay = flow(SAME_DAY_TS);
    const rows = [flow(OTHER_DAY_TS), sameDay];

    expect(findNearestCandle(rows, 600, '2026-04-15')).toBe(sameDay);
  });

  it('is null when the only row is from another ET date', () => {
    expect(
      findNearestCandle([flow(OTHER_DAY_TS)], 600, '2026-04-15'),
    ).toBeNull();
  });
});

describe('findNearestSpot', () => {
  const spot = (timestamp: string): SpotRow => ({
    timestamp,
    gamma_oi: '1',
    gamma_vol: '2',
    gamma_dir: '3',
    charm_oi: '4',
    price: '5800',
  });

  it('skips a row from another ET date, even one exactly on the target minute', () => {
    const sameDay = spot(SAME_DAY_TS);
    const rows = [spot(OTHER_DAY_TS), sameDay];

    expect(findNearestSpot(rows, 600, '2026-04-15')).toBe(sameDay);
  });

  it('is null when the only row is from another ET date', () => {
    expect(findNearestSpot([spot(OTHER_DAY_TS)], 600, '2026-04-15')).toBeNull();
  });
});
