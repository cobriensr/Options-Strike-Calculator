// @vitest-environment node

/**
 * The pure part of the morning-features history repair
 * (scripts/_lib/morning-features-repair.ts): which values it plans for a date
 * from the inputs the readers give it, how they are rounded and compared as
 * decimal text, the comparison with a reviewed plan (pin included), the
 * arguments and the report. The SQL (readSources, the writes) is Task 7's.
 *
 * One fixture date, 2026-11-25 (CST, so 10:00 CT is 16:00Z), has hand-computed
 * values for every group:
 * - PCR: 20 readings of 0.9, 20 of 1.7, and one AT the cut of 2.5 (it counts),
 *   so open 0.9, max 2.5, min 0.9, range 1.6 and 6 spikes of 0.7 or more
 *   against the reading 5 earlier (readings 20 to 24, and the cut reading). A
 *   reading 1 ms after the cut holds 9.9 and must change nothing.
 * - Strike ladder: six strikes round a spot of 5000, whose one big gamma sits at
 *   5015 (a wall 15 above), whose asymmetry is 90 / 30 = 3 and whose charm runs
 *   from -4 below to +6 above (slope 10).
 * - Realized vol: 11 settlements of 5000 before the date, so both vols are 0,
 *   and one dated the date itself, 9999, which must not be read.
 * - Dark pool: levels 2,000,000 (4990), 1,000,000 (5010) and 500,000 (5000)
 *   against an open of 5000.
 * - IV rank: 37.456 on the previous trading day's row.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { engineerStrikeFeatures10ct } from '../../api/_lib/build-features-gex.js';
import { engineerMonitorFeatures } from '../../api/_lib/build-features-monitor.js';
import {
  addDarkPoolFeatures,
  addPrevDayRealizedVolFeatures,
  addVolSurfaceFeatures,
} from '../../api/_lib/build-features-phase2.js';
import {
  COLUMN_TYPES_10CT,
  type FeatureRow,
  type StrikeRow,
} from '../../api/_lib/build-features-types.js';
import {
  getDarkPoolLevels,
  type DarkPoolLevelsResult,
} from '../../api/_lib/dark-pool-query.js';
import { priorTradingDay } from '../../src/data/marketHours.js';
import {
  BACKUP_DIR,
  candlePinWindow,
  checkApplyScope,
  comparePlan,
  COLUMNS,
  coversManyDates,
  decimalText,
  exitCodeOf,
  formatReport,
  NEW_COLUMNS,
  parseArgs,
  planRepair,
  storedText,
  USAGE,
  type DatePlan,
  type DaySources,
  type Pin,
  type PlanRow,
  type RepairPlan,
  type RepairSources,
  type Scope,
  type Values,
} from './morning-features-repair.js';
import { scopeLabel } from './repair-files.js';

vi.mock('../../api/_lib/dark-pool-query.js', () => ({
  getDarkPoolLevels: vi.fn(),
}));

// ── Fixtures ────────────────────────────────────────────────────────────────

const D = '2026-11-25';
const PREVIOUS = '2026-11-24';

const NULLS: Values = Object.fromEntries(COLUMNS.map((c) => [c.name, null]));

/** The 11 trading days before D, newest first, and the older ones after them. */
const BEFORE_D = [
  '2026-11-24',
  '2026-11-23',
  '2026-11-20',
  '2026-11-19',
  '2026-11-18',
  '2026-11-17',
  '2026-11-16',
  '2026-11-13',
  '2026-11-12',
  '2026-11-11',
  '2026-11-10',
  '2026-11-09',
];

/** 40 readings from 15:20Z, a minute apart, then the cut and a ms after it. */
const RATIO_ROWS = [
  ...Array.from({ length: 40 }, (_, i) => ({
    timestamp: new Date(Date.UTC(2026, 10, 25, 15, 20 + i)).toISOString(),
    ratio: i < 20 ? '0.9' : '1.7',
  })),
  { timestamp: '2026-11-25T16:00:00.000Z', ratio: '2.5' },
  { timestamp: '2026-11-25T16:00:00.001Z', ratio: '9.9' },
];

function ladderRow(
  strike: number,
  callGamma: number,
  putGamma: number,
  callCharm: number,
  putCharm: number,
): StrikeRow {
  return {
    strike: String(strike),
    price: '5000',
    call_gamma_oi: String(callGamma),
    put_gamma_oi: String(putGamma),
    call_charm_oi: String(callCharm),
    put_charm_oi: String(putCharm),
  };
}

const LADDER: StrikeRow[] = [
  ladderRow(4990, 10, 0, -4, 0),
  ladderRow(4995, 10, 0, -4, 0),
  ladderRow(5000, 10, 0, 6, 0),
  ladderRow(5005, 10, 0, 6, 0),
  ladderRow(5010, 10, 0, 6, 0),
  ladderRow(5015, 70, 0, 6, 0),
];

/** Before the window, its first minute, the one the pick takes, and the cut. */
const STAMPS = [
  '2026-11-25T14:00:00.000Z',
  '2026-11-25T14:30:00.000Z',
  '2026-11-25T15:55:00.000Z',
  '2026-11-25T16:00:00.000Z',
];

/** The stamp `strikeSnapshotAt10ct` takes from `STAMPS`: the ladder's rows. */
const PICKED_STAMP = '2026-11-25T15:55:00.000Z';

function level(price: number, totalPremium: number) {
  return {
    level: price,
    totalPremium,
    tradeCount: 10,
    totalShares: 1000,
    latestTime: '2026-11-25T15:00:00.000Z',
    updatedAt: null,
  };
}

const LEVELS: DarkPoolLevelsResult = {
  levels: [
    level(4990, 2_000_000),
    level(5010, 1_000_000),
    level(5000, 500_000),
  ],
  lastUpdated: null,
};

const FLAT_SETTLEMENTS = [
  { date: D, settlement: 9999 },
  ...BEFORE_D.map((date) => ({ date, settlement: 5000 })),
];

const VOL_REALIZED = [
  { date: PREVIOUS, iv_rank: '37.456' },
  { date: '2026-11-23', iv_rank: '99' },
];

function day(over: Partial<DaySources> = {}): DaySources {
  return {
    stored: NULLS,
    featureCompleteness: 0.9,
    vix: '16.50',
    spxOpen: '5000.00',
    ratioRows: RATIO_ROWS,
    strikeStamps: STAMPS,
    strikeRowsStamp: PICKED_STAMP,
    strikeRows: LADDER,
    darkPoolLevels: LEVELS,
    darkPoolDayComplete: true,
    darkPoolPrints: 1200,
    darkPoolMaxExecutedAt: '2026-11-25T15:59:59.000Z',
    spxCandlesMd5: 'a'.repeat(32),
    spyCandlesMd5: 'b'.repeat(32),
    ...over,
  };
}

/**
 * `day()` for another date (a CST one): the same inputs with that date's own
 * stamps, so the picked snapshot is the one the rows were read for.
 */
function dayOn(date: string, over: Partial<DaySources> = {}): DaySources {
  return day({
    strikeStamps: STAMPS.map((stamp) => stamp.replace(D, date)),
    strikeRowsStamp: PICKED_STAMP.replace(D, date),
    ...over,
  });
}

function sourcesOf(
  days: Record<string, DaySources> = { [D]: day() },
  over: Partial<RepairSources> = {},
): RepairSources {
  return {
    settlements: FLAT_SETTLEMENTS,
    volRealized: VOL_REALIZED,
    days: new Map(Object.entries(days)),
    ...over,
  };
}

/** The plan of one date; throws when the date was skipped. */
function planOne(
  date = D,
  days: Record<string, DaySources> = { [date]: dayOn(date) },
  over: Partial<RepairSources> = {},
): DatePlan {
  const plan = planRepair([date], sourcesOf(days, over));
  const found = plan.dates.find((d) => d.date === date);
  if (found == null) {
    throw new Error(`${date} not planned: ${JSON.stringify(plan.skipped)}`);
  }
  return found;
}

/** What the fixture date plans, every column, hand-computed. */
const EXPECTED: Values = {
  pcr_max_10ct: '2.5000',
  pcr_min_10ct: '0.9000',
  pcr_range_10ct: '1.6000',
  pcr_spike_count_10ct: '6',
  charm_slope_10ct: '10.0000',
  gamma_wall_above_dist_10ct: '15.00',
  gamma_wall_below_dist_10ct: null,
  neg_gamma_nearest_dist_10ct: null,
  gamma_asymmetry_10ct: '3.0000',
  charm_max_pos_dist_10ct: '0.00',
  charm_max_neg_dist_10ct: '-10.00',
  charm_pattern_10ct: 'ccs_confirming',
  prev_day_realized_vol_5d: '0.000000',
  prev_day_realized_vol_10d: '0.000000',
  rv_iv_ratio_10ct: '0.0000',
  dp_total_premium_10ct: '3500000.00',
  dp_cluster_count_10ct: '3',
  dp_top_cluster_dist_10ct: '-10.00',
  dp_support_premium_10ct: '2500000.00',
  dp_resistance_premium_10ct: '1000000.00',
  dp_support_resistance_ratio_10ct: '2.5000',
  dp_concentration_10ct: '0.5714',
  prev_day_iv_rank: '37.46',
  pcr_open: '0.9000',
};

// ── The columns ─────────────────────────────────────────────────────────────

describe('COLUMNS', () => {
  it('are the 23 of COLUMN_TYPES_10CT in its order, with their types, then pcr_open', () => {
    expect(NEW_COLUMNS.map((c) => c.name)).toEqual(
      Object.keys(COLUMN_TYPES_10CT),
    );
    expect(NEW_COLUMNS).toHaveLength(23);
    for (const c of NEW_COLUMNS) expect(c.type).toBe(COLUMN_TYPES_10CT[c.name]);
    expect(COLUMNS.slice(0, 23)).toEqual(NEW_COLUMNS);
    expect(COLUMNS.at(-1)).toEqual({ name: 'pcr_open', type: [8, 4] });
    expect(COLUMNS).toHaveLength(24);
  });
});

// ── Decimal text ────────────────────────────────────────────────────────────

describe('decimalText', () => {
  it.each([
    [0.9, 4, '0.9000'],
    [1234.5, 2, '1234.50'],
    [0.571_428_571, 4, '0.5714'],
    [2.675, 2, '2.68'],
    [-2.675, 2, '-2.68'],
    [0.000_05, 4, '0.0001'],
    [-0.000_04, 4, '0.0000'],
    [-0, 4, '0.0000'],
    [1_234_567_890_123_456, 4, '1234567890123456.0000'],
    [0.000_001, 6, '0.000001'],
    // a scale of 0 is a whole number, with no point
    [2.5, 0, '3'],
    [-2.5, 0, '-3'],
    [0.4, 0, '0'],
    [-0.4, 0, '0'],
    [12, 0, '12'],
  ])('writes %s at scale %i as %s', (value, scale, text) => {
    expect(decimalText(value, scale)).toBe(text);
  });

  it.each([1e21, 1e-7, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses %s, which is not plain digits',
    (value) => {
      expect(() => decimalText(value, 4)).toThrow(RangeError);
    },
  );
});

describe('storedText', () => {
  const rv: (typeof COLUMNS)[number] = {
    name: 'prev_day_realized_vol_5d',
    type: [10, 6],
  };
  const charm: (typeof COLUMNS)[number] = {
    name: 'charm_slope_10ct',
    type: [20, 4],
  };
  const count: (typeof COLUMNS)[number] = {
    name: 'pcr_spike_count_10ct',
    type: 'integer',
  };
  const pattern: (typeof COLUMNS)[number] = {
    name: 'charm_pattern_10ct',
    type: 'text',
  };

  it('keeps NULL', () => {
    expect(storedText(rv, null)).toBeNull();
    expect(storedText(count, null)).toBeNull();
    expect(storedText(pattern, null)).toBeNull();
  });

  it('writes a decimal at its column scale', () => {
    expect(storedText(rv, '12.34')).toBe('12.340000');
    expect(storedText(rv, ' 0.5 ')).toBe('0.500000');
    expect(storedText(rv, '-0.000000')).toBe('0.000000');
  });

  it('keeps a decimal with more places than its column holds as it is, so a wrong type declaration shows as a change', () => {
    // Rounding it would turn a stored 0.12345678 into "already right" against a
    // planned 0.123457 when the column is really wider than declared.
    expect(storedText(rv, '0.1234567')).toBe('0.1234567');
    expect(storedText(rv, '-0.0000001')).toBe('-0.0000001');
    expect(storedText(rv, ' 12.3456789 ')).toBe('12.3456789');
  });

  it('reads a decimal of scale 0 as a whole number', () => {
    const whole: (typeof COLUMNS)[number] = { name: 'x', type: [5, 0] };

    expect(storedText(whole, '12')).toBe('12');
    expect(storedText(whole, '-7')).toBe('-7');
    expect(storedText(whole, '12.5')).toBe('12.5');
  });

  it('keeps every digit of a decimal a double cannot hold', () => {
    expect(storedText(charm, '1234567890123456.0001')).toBe(
      '1234567890123456.0001',
    );
    expect(storedText(charm, '-1234567890123456.0001')).toBe(
      '-1234567890123456.0001',
    );
  });

  it('writes an integer as plain digits, and keeps text as it is', () => {
    expect(storedText(count, '+5')).toBe('5');
    expect(storedText(count, '007')).toBe('7');
    expect(storedText(pattern, ' mixed')).toBe(' mixed');
  });

  it('keeps what is not a plain number (NUMERIC can hold NaN and Infinity) so it equals no plan', () => {
    expect(storedText(rv, 'NaN')).toBe('NaN');
    expect(storedText(rv, 'Infinity')).toBe('Infinity');
    expect(storedText(count, '5.5')).toBe('5.5');
  });
});

// ── The candle pin window ───────────────────────────────────────────────────

describe('candlePinWindow', () => {
  it('runs from midnight CT of the date through the cut, in CST', () => {
    expect(candlePinWindow(D)).toEqual({
      from: '2026-11-25T06:00:00.000Z',
      to: '2026-11-25T16:00:00.000Z',
    });
  });

  it('follows daylight time', () => {
    expect(candlePinWindow('2026-07-15')).toEqual({
      from: '2026-07-15T05:00:00.000Z',
      to: '2026-07-15T15:00:00.000Z',
    });
  });

  it('refuses a date with no CT instant', () => {
    expect(() => candlePinWindow('2026-13-45')).toThrow(/2026-13-45/);
  });
});

// ── The plan ────────────────────────────────────────────────────────────────

describe('planRepair', () => {
  it('plans the hand-computed value of every column, rounded to its scale', () => {
    const plan = planOne();

    expect(plan.after).toEqual(EXPECTED);
    expect(plan.before).toEqual(NULLS);
    expect(plan.changed).toEqual(
      COLUMNS.filter((c) => EXPECTED[c.name] != null).map((c) => c.name),
    );
    expect(plan.outOfRange).toEqual([]);
  });

  it('plans 0 for a date that already holds the planned values', () => {
    const plan = planOne(D, { [D]: day({ stored: EXPECTED }) });

    expect(plan.changed).toEqual([]);
    expect(plan.after).toEqual(EXPECTED);
  });

  it('reads a stored value at the column scale, so 2500000 and 2500000.00 are the same', () => {
    const plan = planOne(D, {
      [D]: day({
        stored: {
          ...EXPECTED,
          dp_support_premium_10ct: '2500000',
          pcr_max_10ct: '2.5',
          prev_day_realized_vol_5d: '0',
        },
      }),
    });

    expect(plan.changed).toEqual([]);
  });

  it('plans a changed column, and only that one', () => {
    const plan = planOne(D, {
      [D]: day({ stored: { ...EXPECTED, pcr_min_10ct: '0.8999' } }),
    });

    expect(plan.changed).toEqual(['pcr_min_10ct']);
    expect(plan.before.pcr_min_10ct).toBe('0.8999');
    expect(plan.after.pcr_min_10ct).toBe('0.9000');
  });

  it('compares exactly: a stored digit past what a double holds is a change', () => {
    // 1234567890123456.0001 and 1234567890123456 are one double. The ladder
    // below plans a slope of exactly 1234567890123456 (avg above - avg below).
    const huge = [
      ladderRow(4995, 0, 0, 0, 0),
      ladderRow(5005, 0, 0, 1_234_567_890_123_456, 0),
    ];
    const exact = planOne(D, {
      [D]: day({
        strikeRows: huge,
        stored: { ...NULLS, charm_slope_10ct: '1234567890123456.0000' },
      }),
    });
    const off = planOne(D, {
      [D]: day({
        strikeRows: huge,
        stored: { ...NULLS, charm_slope_10ct: '1234567890123456.0001' },
      }),
    });

    expect(exact.after.charm_slope_10ct).toBe('1234567890123456.0000');
    expect(exact.changed).not.toContain('charm_slope_10ct');
    expect(off.changed).toContain('charm_slope_10ct');
    expect(off.before.charm_slope_10ct).toBe('1234567890123456.0001');
  });

  it('plans NULL for every column of a date with no data, and lists none as out of range', () => {
    const plan = planOne(
      D,
      {
        [D]: day({
          stored: EXPECTED,
          ratioRows: [],
          strikeStamps: [],
          strikeRowsStamp: null,
          strikeRows: [],
          darkPoolLevels: { levels: [], lastUpdated: null },
        }),
      },
      { settlements: [], volRealized: [] },
    );

    expect(plan.after).toEqual(NULLS);
    // the two columns the fixture leaves NULL hold NULL already
    expect(plan.changed).toEqual(
      COLUMNS.filter((c) => EXPECTED[c.name] != null).map((c) => c.name),
    );
    expect(plan.outOfRange).toEqual([]);
  });

  it('measures the dark-pool distances from the stored spx_open, and leaves the four out without one', () => {
    const plan = planOne(D, { [D]: day({ spxOpen: null }) });

    expect(plan.after.dp_total_premium_10ct).toBe('3500000.00');
    expect(plan.after.dp_concentration_10ct).toBe('0.5714');
    expect(plan.after.dp_top_cluster_dist_10ct).toBeNull();
    expect(plan.after.dp_support_premium_10ct).toBeNull();
    expect(plan.after.dp_resistance_premium_10ct).toBeNull();
    expect(plan.after.dp_support_resistance_ratio_10ct).toBeNull();
  });

  describe('out of range', () => {
    it('plans NULL for a dark-pool ratio its column cannot hold, and lists it', () => {
      const plan = planOne(D, {
        [D]: day({
          stored: { ...NULLS, dp_support_resistance_ratio_10ct: '1.0000' },
          darkPoolLevels: {
            levels: [level(4990, 5_000_000), level(5010, 1)],
            lastUpdated: null,
          },
        }),
      });

      expect(plan.after.dp_support_resistance_ratio_10ct).toBeNull();
      expect(plan.outOfRange).toEqual(['dp_support_resistance_ratio_10ct']);
      expect(plan.changed).toContain('dp_support_resistance_ratio_10ct');
      expect(plan.after.dp_concentration_10ct).toBe('1.0000');
    });

    it('plans NULL for a strike-ladder value its column cannot hold, and lists it', () => {
      // asymmetry = 10,000,000 / 0.5 = 20,000,000, past DECIMAL(10,4)
      const plan = planOne(D, {
        [D]: day({
          strikeRows: [
            ladderRow(4995, 0.5, 0, 0, 0),
            ladderRow(5005, 10_000_000, 0, 0, 0),
          ],
        }),
      });

      expect(plan.after.gamma_asymmetry_10ct).toBeNull();
      expect(plan.outOfRange).toEqual(['gamma_asymmetry_10ct']);
      expect(plan.after.charm_slope_10ct).toBe('0.0000');
    });

    it('lists a bounded pcr_open, a PCR max and range past DECIMAL(8,4), and an IV rank past DECIMAL(6,2)', () => {
      const ratio = (i: number, value: string) => ({
        timestamp: new Date(Date.UTC(2026, 10, 25, 15, i)).toISOString(),
        ratio: value,
      });
      // a first reading of 123456.5 and 30 of 1: max and range overflow, min does not
      const rows = [
        ratio(0, '123456.5'),
        ...Array.from({ length: 30 }, (_, i) => ratio(i + 1, '1')),
      ];
      const plan = planOne(
        D,
        { [D]: day({ ratioRows: rows }) },
        { volRealized: [{ date: PREVIOUS, iv_rank: '12345678' }] },
      );

      expect(plan.after.pcr_open).toBeNull();
      expect(plan.after.pcr_max_10ct).toBeNull();
      expect(plan.after.pcr_min_10ct).toBe('1.0000');
      expect(plan.after.prev_day_iv_rank).toBeNull();
      expect(plan.outOfRange).toEqual([
        'pcr_max_10ct',
        'pcr_range_10ct',
        'prev_day_iv_rank',
        'pcr_open',
      ]);
    });

    it('lists a realized vol past DECIMAL(10,6), and plans no ratio from it', () => {
      // ln(1e12 / 1) = 27.6 against 0 for every other return: annualized in
      // percent that is about 19600 over 5 days and 13900 over 10, past 9999.999999
      const settlements = [
        { date: PREVIOUS, settlement: 1_000_000_000_000 },
        ...BEFORE_D.slice(1).map((date) => ({ date, settlement: 1 })),
      ];

      const plan = planOne(D, { [D]: day() }, { settlements });

      expect(plan.after.prev_day_realized_vol_5d).toBeNull();
      expect(plan.after.prev_day_realized_vol_10d).toBeNull();
      expect(plan.after.rv_iv_ratio_10ct).toBeNull();
      expect(plan.outOfRange).toEqual([
        'prev_day_realized_vol_5d',
        'prev_day_realized_vol_10d',
      ]);
    });

    it('lists a ratio past DECIMAL(6,4) when the vol it divides fits', () => {
      // returns of 5, 0, 0, 0, 0 give a 5-day vol of about 3549.65, which fits
      // DECIMAL(10,6); over a vix of 1 the ratio is about 3549.65, past 99.9999
      const settlements = [
        { date: PREVIOUS, settlement: Math.E ** 5 },
        ...BEFORE_D.slice(1).map((date) => ({ date, settlement: 1 })),
      ];

      const plan = planOne(D, { [D]: day({ vix: '1.00' }) }, { settlements });

      expect(Number(plan.after.prev_day_realized_vol_5d)).toBeGreaterThan(3500);
      expect(Number(plan.after.prev_day_realized_vol_5d)).toBeLessThan(3600);
      expect(plan.after.rv_iv_ratio_10ct).toBeNull();
      expect(plan.outOfRange).toEqual(['rv_iv_ratio_10ct']);
    });
  });

  describe('pcr_open', () => {
    it('is the first reading by the cut, bounded: a first reading after it plans NULL over a stored unbounded value', () => {
      const plan = planOne(D, {
        [D]: day({
          stored: { ...NULLS, pcr_open: '0.9000' },
          ratioRows: [{ timestamp: '2026-11-25T16:00:00.001Z', ratio: '1.1' }],
        }),
      });

      expect(plan.after.pcr_open).toBeNull();
      expect(plan.changed).toContain('pcr_open');
    });

    it('is fitted to DECIMAL(8,4)', () => {
      const plan = planOne(D, {
        [D]: day({
          ratioRows: [
            { timestamp: '2026-11-25T14:00:00.000Z', ratio: '0.123456' },
          ],
        }),
      });

      expect(plan.after.pcr_open).toBe('0.1235');
      // one reading is under the 30 the other four need
      expect(plan.after.pcr_max_10ct).toBeNull();
    });
  });

  describe('the strike snapshot', () => {
    it('takes the latest stamp from 08:30 CT up to, not including, the cut', () => {
      expect(planOne().pin.strikeStamp).toBe('2026-11-25T15:55:00.000Z');
      expect(planOne().pin.strikeRows).toBe(6);
    });

    it('plans NULL with no stamp in the window', () => {
      const plan = planOne(D, {
        [D]: day({
          stored: EXPECTED,
          strikeStamps: [
            '2026-11-25T14:00:00.000Z',
            '2026-11-25T16:00:00.000Z',
          ],
          strikeRowsStamp: null,
          strikeRows: [],
        }),
      });

      expect(plan.pin.strikeStamp).toBeNull();
      expect(plan.pin.strikeRows).toBe(0);
      expect(plan.after.charm_slope_10ct).toBeNull();
      expect(plan.after.charm_pattern_10ct).toBeNull();
    });

    it('reads a stamp that arrives as a Date, and matches the rows to it by instant', () => {
      const plan = planOne(D, {
        [D]: day({
          strikeStamps: [new Date('2026-11-25T15:30:00.000Z')],
          strikeRowsStamp: '2026-11-25T15:30:00.000Z',
        }),
      });

      expect(plan.pin.strikeStamp).toBe('2026-11-25T15:30:00.000Z');
      expect(plan.after.charm_slope_10ct).toBe('10.0000');
    });
  });

  describe('realized vol', () => {
    it('reads the settlements before the date only, newest first, and never the date own', () => {
      // 9999 is dated D: read, the first return would be ln(9999/5000)
      expect(planOne().after.prev_day_realized_vol_5d).toBe('0.000000');
      expect(planOne().pin.settlements).toBe(Array(11).fill('5000').join(','));
    });

    it('plans the 5-day vol alone with 6 prices before the date, and no ratio without a vix above 0', () => {
      const six = BEFORE_D.slice(0, 6).map((date, i) => ({
        date,
        settlement: i % 2 === 0 ? 5100 : 5000,
      }));
      const plan = planOne(D, { [D]: day({ vix: '0' }) }, { settlements: six });

      expect(plan.after.prev_day_realized_vol_10d).toBeNull();
      expect(plan.after.rv_iv_ratio_10ct).toBeNull();
      // annualized sample sd of [ln(5100/5000), -ln(5100/5000), ...] x5
      const r = Math.log(5100 / 5000);
      const sd = r * Math.sqrt(1.2);
      expect(Number(plan.after.prev_day_realized_vol_5d)).toBeCloseTo(
        sd * Math.sqrt(252) * 100,
        6,
      );
    });

    it('divides the fitted 5-day vol by the stored vix', () => {
      const six = BEFORE_D.slice(0, 6).map((date, i) => ({
        date,
        settlement: i % 2 === 0 ? 5100 : 5000,
      }));
      const plan = planOne(
        D,
        { [D]: day({ vix: '20.00' }) },
        { settlements: six },
      );

      const rv = Number(plan.after.prev_day_realized_vol_5d);
      expect(Number(plan.after.rv_iv_ratio_10ct)).toBeCloseTo(rv / 20, 4);
    });

    it('takes the ratio over the vol as fitted to 6 places, not the raw one', () => {
      // Returns of +r, -r, +r, -r, +r with r = 2.86e-8 give a raw 5-day vol of
      // r * sqrt(1.2) * sqrt(252) * 100 = 0.0000497364, which fits to 0.000050.
      // Over a vix of 1, 0.000050 is a tie at 4 places and rounds up to 0.0001,
      // and the raw 0.0000497364 rounds down to 0.0000.
      const high = 5000 * Math.exp(2.86e-8);
      const prices = BEFORE_D.slice(0, 6).map((date, i) => ({
        date,
        settlement: i % 2 === 0 ? high : 5000,
      }));

      const plan = planOne(
        D,
        { [D]: day({ vix: '1.00' }) },
        { settlements: prices },
      );

      expect(plan.after.prev_day_realized_vol_5d).toBe('0.000050');
      expect(plan.after.rv_iv_ratio_10ct).toBe('0.0001');
    });

    it('accepts settlement dates as Dates, as the Neon driver returns a DATE', () => {
      const plan = planOne(
        D,
        { [D]: day() },
        {
          settlements: FLAT_SETTLEMENTS.map((r) => ({
            ...r,
            date: new Date(`${r.date}T00:00:00.000Z`),
          })),
          volRealized: VOL_REALIZED.map((r) => ({
            ...r,
            date: new Date(`${r.date}T00:00:00.000Z`),
          })),
        },
      );

      expect(plan.after.prev_day_realized_vol_5d).toBe('0.000000');
      expect(plan.after.prev_day_iv_rank).toBe('37.46');
      expect(plan.newestPriorSettlement).toBe(PREVIOUS);
    });
  });

  describe('the previous day IV rank', () => {
    it('is found by its own date: across Thanksgiving, 2026-11-27 reads 11-25, not 11-26', () => {
      const plan = planOne(
        '2026-11-27',
        { '2026-11-27': dayOn('2026-11-27') },
        {
          volRealized: [
            { date: '2026-11-26', iv_rank: '11' },
            { date: '2026-11-25', iv_rank: '22.5' },
          ],
        },
      );

      expect(plan.after.prev_day_iv_rank).toBe('22.50');
      expect(plan.pin.ivRank).toBe('22.5');
    });

    it('is NULL when the previous trading day has no row', () => {
      const plan = planOne(
        D,
        { [D]: day() },
        { volRealized: [{ date: '2026-11-23', iv_rank: '99' }] },
      );

      expect(plan.after.prev_day_iv_rank).toBeNull();
      expect(plan.pin.ivRank).toBeNull();
    });
  });

  describe('settlement anchoring', () => {
    it('records the date of the newest settlement before the date', () => {
      expect(planOne().newestPriorSettlement).toBe(PREVIOUS);
    });

    it('is not fooled by a settlement dated the date itself', () => {
      const plan = planOne(
        D,
        { [D]: day() },
        {
          settlements: [
            { date: D, settlement: 1 },
            { date: '2026-11-20', settlement: 1 },
          ],
        },
      );

      expect(plan.newestPriorSettlement).toBe('2026-11-20');
    });

    it('is null with no settlement before the date', () => {
      const plan = planOne(
        D,
        { [D]: day() },
        { settlements: [{ date: D, settlement: 1 }] },
      );

      expect(plan.newestPriorSettlement).toBeNull();
    });
  });

  describe('the pin', () => {
    it('records the inputs the values stand on', () => {
      expect(planOne().pin).toEqual({
        vix: '16.50',
        spxOpen: '5000.00',
        ratioRows: 42,
        ratioMaxTimestamp: '2026-11-25T16:00:00.001Z',
        strikeStamp: '2026-11-25T15:55:00.000Z',
        strikeRows: 6,
        darkPoolPrints: 1200,
        darkPoolMaxExecutedAt: '2026-11-25T15:59:59.000Z',
        spxCandlesMd5: 'a'.repeat(32),
        spyCandlesMd5: 'b'.repeat(32),
        settlements: Array(11).fill('5000').join(','),
        ivRank: '37.456',
      } satisfies Pin);
    });

    it('writes a max timestamp that arrives as a Date, or none for no readings', () => {
      const withDates = planOne(D, {
        [D]: day({
          ratioRows: [
            { timestamp: new Date('2026-11-25T15:00:00.000Z'), ratio: '1' },
            { timestamp: new Date('2026-11-25T15:30:00.000Z'), ratio: '1' },
          ],
          darkPoolMaxExecutedAt: new Date('2026-11-25T15:59:59.500Z'),
        }),
      });
      const none = planOne(D, { [D]: day({ ratioRows: [] }) });

      expect(withDates.pin.ratioMaxTimestamp).toBe('2026-11-25T15:30:00.000Z');
      expect(withDates.pin.darkPoolMaxExecutedAt).toBe(
        '2026-11-25T15:59:59.500Z',
      );
      expect(none.pin.ratioMaxTimestamp).toBeNull();
      expect(none.pin.ratioRows).toBe(0);
    });

    it('records no max for a reading whose timestamp does not parse', () => {
      const plan = planOne(D, {
        [D]: day({ ratioRows: [{ timestamp: 'not a time', ratio: '1' }] }),
      });

      expect(plan.pin.ratioRows).toBe(1);
      expect(plan.pin.ratioMaxTimestamp).toBeNull();
    });
  });

  describe('dark-pool completeness', () => {
    it('carries the check, and writes the dp columns on an incomplete day anyway', () => {
      const plan = planOne(D, { [D]: day({ darkPoolDayComplete: false }) });

      expect(plan.darkPoolDayComplete).toBe(false);
      expect(plan.after.dp_total_premium_10ct).toBe('3500000.00');
    });
  });

  describe('skipped dates', () => {
    it('skips a date whose picked strike snapshot has no rows, naming the stamp, and plans the rest', () => {
      const plan = planRepair(
        ['2026-11-24', D],
        sourcesOf({
          '2026-11-24': day({
            strikeStamps: ['2026-11-24T15:55:00.000Z'],
            strikeRowsStamp: '2026-11-24T15:55:00.000Z',
            strikeRows: [],
          }),
          [D]: day(),
        }),
      );

      expect(plan.dates.map((d) => d.date)).toEqual([D]);
      expect(plan.skipped).toHaveLength(1);
      expect(plan.skipped[0]?.date).toBe('2026-11-24');
      expect(plan.skipped[0]?.reason).toMatch(/2026-11-24T15:55:00\.000Z/);
      expect(plan.skipped[0]?.reason).toMatch(/no rows/);
    });

    describe('rows read for another stamp than the one picked', () => {
      const skippedFor = (over: Partial<DaySources>) =>
        planRepair([D], sourcesOf({ [D]: day(over) })).skipped;

      it('skips the date when the rows are of an earlier stamp, naming both', () => {
        const skipped = skippedFor({
          strikeRowsStamp: '2026-11-25T15:50:00.000Z',
        });

        expect(skipped).toHaveLength(1);
        expect(skipped[0]?.reason).toMatch(/2026-11-25T15:50:00\.000Z/);
        expect(skipped[0]?.reason).toMatch(/2026-11-25T15:55:00\.000Z/);
      });

      it('skips the date when the rows are of the cut stamp, which the pick excludes', () => {
        expect(
          skippedFor({ strikeRowsStamp: '2026-11-25T16:00:00.000Z' }),
        ).toHaveLength(1);
      });

      it('skips the date when a stamp is picked and no rows say which stamp they are of', () => {
        const skipped = skippedFor({ strikeRowsStamp: null });

        expect(skipped).toHaveLength(1);
        expect(skipped[0]?.reason).toMatch(/2026-11-25T15:55:00\.000Z/);
      });

      it('skips the date when rows were read and no stamp is picked from the stamps', () => {
        const skipped = skippedFor({
          strikeStamps: ['2026-11-25T14:00:00.000Z'],
        });

        expect(skipped).toHaveLength(1);
        expect(skipped[0]?.reason).toMatch(/2026-11-25T15:55:00\.000Z/);
        expect(skipped[0]?.reason).toMatch(/none/);
      });

      it('skips the date when the stamp the rows name is not a time', () => {
        expect(skippedFor({ strikeRowsStamp: 'not a time' })).toHaveLength(1);
      });

      it('plans the date when the rows are of the picked stamp, in either form', () => {
        expect(skippedFor({})).toEqual([]);
        expect(skippedFor({ strikeRowsStamp: new Date(PICKED_STAMP) })).toEqual(
          [],
        );
      });
    });

    it('skips a date whose sources were not read', () => {
      const plan = planRepair([D], sourcesOf({}));

      expect(plan.dates).toEqual([]);
      expect(plan.skipped).toEqual([
        { date: D, reason: expect.stringMatching(/not read/) },
      ]);
    });

    it('skips a date that has no 10:00 CT instant', () => {
      const plan = planRepair(
        ['2026-13-45'],
        sourcesOf({ '2026-13-45': day() }),
      );

      expect(plan.dates).toEqual([]);
      expect(plan.skipped[0]?.reason).toMatch(/10:00/);
    });

    it('keeps the dates in the order given', () => {
      const plan = planRepair(
        ['2026-11-25', '2026-11-24'],
        sourcesOf({ '2026-11-24': dayOn('2026-11-24'), '2026-11-25': day() }),
      );

      expect(plan.dates.map((d) => d.date)).toEqual([
        '2026-11-25',
        '2026-11-24',
      ]);
    });
  });
});

// ── The plan is what the build writes ───────────────────────────────────────

describe('planRepair against the build helpers, on the same inputs', () => {
  const sql = vi.fn();
  const asSql = () =>
    sql as unknown as Parameters<typeof addVolSurfaceFeatures>[0];

  beforeEach(() => {
    sql.mockReset();
    vi.mocked(getDarkPoolLevels).mockReset();
  });

  /** The planned text equals the build's fitted number, or both are empty. */
  function expectSame(after: Values, built: FeatureRow, columns: string[]) {
    expect(columns.length).toBeGreaterThan(0);
    for (const column of columns) {
      const value = built[column];
      if (value == null) {
        expect(after[column], column).toBeNull();
      } else if (typeof value === 'string') {
        expect(after[column], column).toBe(value);
      } else {
        expect(Number(after[column]), column).toBe(value);
      }
    }
  }

  /** A varied day, so the values are not round: ratios, ladder, prices, levels. */
  const ratios = Array.from({ length: 70 }, (_, i) => ({
    timestamp: new Date(Date.UTC(2026, 10, 25, 14, 50 + i)).toISOString(),
    ratio: String(0.8 + ((i * 37) % 23) / 20 + i / 997),
  }));
  const ladder: StrikeRow[] = Array.from({ length: 41 }, (_, i) => {
    const strike = 4900 + i * 5;
    const bump = i === 27 ? 400 : i === 12 ? -300 : 0;
    return ladderRow(
      strike,
      20 + ((i * 7) % 11) + bump,
      30 - ((i * 5) % 13),
      ((i * 13) % 17) - 8,
      ((i * 3) % 7) - 4 + 0.37,
    );
  });
  const prices = Array.from({ length: 12 }, (_, i) => ({
    date: BEFORE_D[i] ?? D,
    settlement: 5000 + ((i * 53) % 41) * 3.1 - i * 7.7,
  }));

  it('PCR: the same five values', async () => {
    sql.mockResolvedValueOnce([]).mockResolvedValueOnce(ratios);
    const built: FeatureRow = {};
    await engineerMonitorFeatures(asSql(), D, built);

    const plan = planOne(D, { [D]: day({ ratioRows: ratios }) });

    expectSame(plan.after, built, [
      'pcr_open',
      'pcr_max_10ct',
      'pcr_min_10ct',
      'pcr_range_10ct',
      'pcr_spike_count_10ct',
    ]);
    expect(built.pcr_max_10ct).not.toBeNull();
  });

  it('strike ladder: the same eight values', async () => {
    const stamps = [{ timestamp: '2026-11-25T15:50:00.000Z' }];
    sql.mockResolvedValueOnce(stamps).mockResolvedValueOnce(ladder);
    const built: FeatureRow = {};
    await engineerStrikeFeatures10ct(asSql(), D, built);

    const plan = planOne(D, {
      [D]: day({
        strikeStamps: stamps.map((s) => s.timestamp),
        strikeRowsStamp: '2026-11-25T15:50:00.000Z',
        strikeRows: ladder,
      }),
    });

    expectSame(plan.after, built, [
      'charm_slope_10ct',
      'gamma_wall_above_dist_10ct',
      'gamma_wall_below_dist_10ct',
      'neg_gamma_nearest_dist_10ct',
      'gamma_asymmetry_10ct',
      'charm_max_pos_dist_10ct',
      'charm_max_neg_dist_10ct',
      'charm_pattern_10ct',
    ]);
    expect(built.charm_pattern_10ct).not.toBeNull();
  });

  it('realized vol: the same two vols and ratio', async () => {
    sql.mockResolvedValueOnce(prices);
    const built: FeatureRow = { vix: 16.37 };
    await addPrevDayRealizedVolFeatures(asSql(), D, built);

    const plan = planOne(
      D,
      { [D]: day({ vix: '16.37' }) },
      { settlements: prices },
    );

    expectSame(plan.after, built, [
      'prev_day_realized_vol_5d',
      'prev_day_realized_vol_10d',
      'rv_iv_ratio_10ct',
    ]);
    expect(Number(plan.after.prev_day_realized_vol_5d)).toBeGreaterThan(0);
  });

  it('realized vol: the same ratio where the fitted and the raw vol round differently', async () => {
    const high = 5000 * Math.exp(2.86e-8);
    const tie = BEFORE_D.slice(0, 6).map((date, i) => ({
      date,
      settlement: i % 2 === 0 ? high : 5000,
    }));
    sql.mockResolvedValueOnce(tie);
    const built: FeatureRow = { vix: 1 };
    await addPrevDayRealizedVolFeatures(asSql(), D, built);

    const plan = planOne(
      D,
      { [D]: day({ vix: '1.00' }) },
      { settlements: tie },
    );

    expectSame(plan.after, built, [
      'prev_day_realized_vol_5d',
      'prev_day_realized_vol_10d',
      'rv_iv_ratio_10ct',
    ]);
    expect(built.rv_iv_ratio_10ct).toBe(0.0001);
  });

  it('dark pool: the same seven values', async () => {
    const varied: DarkPoolLevelsResult = {
      levels: [
        level(4987, 1_234_567.891),
        level(5012, 987_654.321),
        level(5000, 555_555.555),
        level(4975, 100_000.1),
      ],
      lastUpdated: null,
    };
    vi.mocked(getDarkPoolLevels).mockResolvedValue(varied);
    const built: FeatureRow = { spx_open: 5003.45 };
    await addDarkPoolFeatures(asSql(), D, built);

    const plan = planOne(D, {
      [D]: day({ spxOpen: '5003.45', darkPoolLevels: varied }),
    });

    expectSame(plan.after, built, [
      'dp_total_premium_10ct',
      'dp_cluster_count_10ct',
      'dp_top_cluster_dist_10ct',
      'dp_support_premium_10ct',
      'dp_resistance_premium_10ct',
      'dp_support_resistance_ratio_10ct',
      'dp_concentration_10ct',
    ]);
    expect(built.dp_support_resistance_ratio_10ct).not.toBeNull();
  });

  it('IV rank: the same value', async () => {
    const rows = [
      { date: new Date('2026-11-24T00:00:00.000Z'), iv_rank: '41.275' },
      { date: new Date('2026-11-23T00:00:00.000Z'), iv_rank: '13' },
    ];
    sql
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(rows);
    const built: FeatureRow = {};
    await addVolSurfaceFeatures(asSql(), D, built);

    const plan = planOne(D, { [D]: day() }, { volRealized: rows });

    expectSame(plan.after, built, ['prev_day_iv_rank']);
    expect(built.prev_day_iv_rank).toBe(41.28);
  });
});

// ── Comparing a fresh plan with the reviewed one ────────────────────────────

describe('comparePlan', () => {
  const rowOf = (plan: DatePlan): PlanRow => ({
    date: plan.date,
    before: plan.before,
    after: plan.after,
    pin: plan.pin,
  });
  const fileOf = (...plans: DatePlan[]) => ({ rows: plans.map(rowOf) });
  const fresh = (...dates: DatePlan[]): RepairPlan => ({
    dates,
    skipped: [],
  });

  it('accepts a fresh plan equal to the file', () => {
    const plan = planOne();

    expect(comparePlan(fileOf(plan), fresh(plan))).toEqual([]);
  });

  it.each([
    ['vix', '17.00'],
    ['spxOpen', '5001.00'],
    ['ratioRows', 43],
    ['ratioMaxTimestamp', '2026-11-25T16:00:00.002Z'],
    ['strikeStamp', '2026-11-25T15:50:00.000Z'],
    ['strikeRows', 7],
    ['darkPoolPrints', 1201],
    ['darkPoolMaxExecutedAt', '2026-11-25T16:00:00.000Z'],
    ['spxCandlesMd5', 'c'.repeat(32)],
    ['spyCandlesMd5', 'd'.repeat(32)],
    ['settlements', '5000,5001'],
    ['ivRank', '38'],
  ] as const)('refuses a changed pin: %s', (field, value) => {
    const reviewed = planOne();
    const now: DatePlan = {
      ...reviewed,
      pin: { ...reviewed.pin, [field]: value },
    };

    const problems = comparePlan(fileOf(reviewed), fresh(now));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(D);
    expect(problems[0]).toContain(field);
  });

  it('refuses a candle table whose close changed under the same count and max timestamp (its md5 moves)', () => {
    const reviewed = planOne();
    const now: DatePlan = {
      ...reviewed,
      pin: { ...reviewed.pin, spyCandlesMd5: '0'.repeat(32) },
    };

    expect(comparePlan(fileOf(reviewed), fresh(now))).toEqual([
      expect.stringMatching(/spyCandlesMd5/),
    ]);
  });

  it('names every changed pin field of a date', () => {
    const reviewed = planOne();
    const now: DatePlan = {
      ...reviewed,
      pin: { ...reviewed.pin, vix: '1.00', ivRank: null },
    };

    const problems = comparePlan(fileOf(reviewed), fresh(now));

    expect(problems).toHaveLength(2);
  });

  it('does not check the pin of a date that already holds the file new values', () => {
    const reviewed = planOne();
    const applied = planOne(D, { [D]: day({ stored: reviewed.after }) });
    const moved: DatePlan = {
      ...applied,
      pin: { ...applied.pin, vix: '1.00' },
    };

    expect(comparePlan(fileOf(reviewed), fresh(moved))).toEqual([]);
  });

  it('refuses new values that differ from the file', () => {
    const reviewed = planOne();
    const now = planOne(
      D,
      { [D]: day({ vix: '16.50' }) },
      {
        settlements: [],
      },
    );
    const changed: DatePlan = {
      ...now,
      after: { ...reviewed.after, pcr_max_10ct: '2.4999' },
      changed: reviewed.changed,
    };

    const problems = comparePlan(fileOf(reviewed), fresh(changed));

    expect(problems.some((p) => p.includes('new values differ'))).toBe(true);
    expect(problems.some((p) => p.includes('pcr_max_10ct'))).toBe(true);
  });

  it('refuses stored values that changed since the dry run', () => {
    const reviewed = planOne();
    const now = planOne(D, {
      [D]: day({ stored: { ...NULLS, pcr_min_10ct: '0.5000' } }),
    });

    const problems = comparePlan(fileOf(reviewed), fresh(now));

    expect(problems).toEqual([
      expect.stringMatching(/stored values changed since the dry run/),
    ]);
  });

  it('refuses a date planned now that the file does not list', () => {
    const reviewed = planOne(D);
    const other = planOne('2026-11-24');

    expect(comparePlan(fileOf(reviewed), fresh(reviewed, other))).toEqual([
      expect.stringMatching(/2026-11-24 is planned now and is not in the file/),
    ]);
  });

  it('refuses a listed date that is no longer read, and one that holds other values', () => {
    const reviewed = planOne();
    const unchanged: DatePlan = { ...reviewed, changed: [] };

    expect(comparePlan(fileOf(reviewed), fresh())).toEqual([
      expect.stringMatching(/no longer read/),
    ]);
    expect(comparePlan(fileOf(reviewed), fresh(unchanged))).toEqual([
      expect.stringMatching(/holds other values/),
    ]);
  });

  it('says a listed date was skipped now, with the reason', () => {
    const reviewed = planOne();
    const plan: RepairPlan = {
      dates: [],
      skipped: [{ date: D, reason: 'its sources were not read' }],
    };

    expect(comparePlan(fileOf(reviewed), plan)).toEqual([
      expect.stringMatching(/skipped now.*its sources were not read/),
    ]);
  });
});

// ── The report ──────────────────────────────────────────────────────────────

describe('formatReport', () => {
  const scope = { date: null, since: null, until: null };

  /** A date plan with the first `nonNull` of the new columns filled. */
  function datePlan(
    date: string,
    over: Partial<DatePlan> & { filled?: readonly string[] } = {},
  ): DatePlan {
    const { filled = [], ...rest } = over;
    const after: Values = { ...NULLS };
    for (const name of filled) after[name] = '1';
    return {
      date,
      before: NULLS,
      after,
      changed: filled.slice(),
      outOfRange: [],
      featureCompleteness: 0.9,
      darkPoolDayComplete: true,
      newestPriorSettlement: priorTradingDay(date),
      pin: planOne().pin,
      ...rest,
    };
  }

  /** 147 trainable dates, `column` filled on the first `n` of them. */
  function plan147(column: string, n: number): RepairPlan {
    const dates = Array.from({ length: 147 }, (_, i) => {
      const date = new Date(Date.UTC(2026, 0, 1 + i))
        .toISOString()
        .slice(0, 10);
      return datePlan(date, { filled: i < n ? [column] : [] });
    });
    return { dates, skipped: [] };
  }

  it('shows a column filled on 60 of 147 trainable dates as 41% and flags it under 50%', () => {
    const text = formatReport({
      plan: plan147('rv_iv_ratio_10ct', 60),
      scope,
      planFile: null,
    });

    const line = text
      .split('\n')
      .find((l) => l.includes('rv_iv_ratio_10ct') && l.includes('60/147'));
    expect(line).toBeDefined();
    expect(line).toContain('41%');
    expect(line).toMatch(/under 50%/i);
  });

  it('does not flag a column at or over 50%, and shows all 23 new columns but not pcr_open', () => {
    const text = formatReport({
      plan: plan147('rv_iv_ratio_10ct', 74),
      scope,
      planFile: null,
    });

    const line = text.split('\n').find((l) => l.includes('74/147'));
    expect(line).toContain('50%');
    expect(line).not.toMatch(/under 50%/i);
    for (const c of NEW_COLUMNS) expect(text).toContain(c.name);
    const share = text
      .split('\n')
      .filter((l) => l.includes('/147') && l.includes('pcr_open'));
    expect(share).toEqual([]);
  });

  it('counts only the trainable dates: feature_completeness of 0.80 or more', () => {
    const base = plan147('rv_iv_ratio_10ct', 147);
    const extra = [
      datePlan('2027-06-01', { featureCompleteness: 0.79, filled: [] }),
      datePlan('2027-06-02', { featureCompleteness: null, filled: [] }),
      datePlan('2027-06-03', { featureCompleteness: 0.8, filled: [] }),
    ];

    const text = formatReport({
      plan: { dates: [...base.dates, ...extra], skipped: [] },
      scope,
      planFile: null,
    });

    expect(text).toContain('rv_iv_ratio_10ct');
    expect(text).toMatch(/147\/148\s+99%/);
  });

  it('flags a column filled on under half the trainable dates and not on exactly half', () => {
    const four = (filledOn: number): RepairPlan => ({
      dates: Array.from({ length: 4 }, (_, i) =>
        datePlan(`2026-11-0${i + 2}`, {
          filled: i < filledOn ? ['prev_day_iv_rank'] : [],
        }),
      ),
      skipped: [],
    });
    const lineOf = (filledOn: number) =>
      formatReport({ plan: four(filledOn), scope, planFile: null })
        .split('\n')
        .find((l) => l.includes('prev_day_iv_rank') && l.includes('/4'));

    expect(lineOf(2)).toContain('50%');
    expect(lineOf(2)).not.toMatch(/under 50%/i);
    expect(lineOf(1)).toContain('25%');
    expect(lineOf(1)).toMatch(/under 50%/i);
  });

  it('says so, and flags nothing, when no date is trainable', () => {
    const text = formatReport({
      plan: {
        dates: [datePlan('2026-11-25', { featureCompleteness: 0.5 })],
        skipped: [],
      },
      scope,
      planFile: null,
    });

    expect(text).toContain('over the 0 trainable dates');
    expect(text).toContain('no trainable dates in this plan');
    expect(text).not.toMatch(/under 50%/i);
    expect(text).not.toContain('rv_iv_ratio_10ct ');
  });

  it('counts the pcr_open changes on their own, apart from the 23', () => {
    const dates = [
      datePlan('2026-11-24', { filled: ['pcr_open', 'pcr_max_10ct'] }),
      datePlan('2026-11-25', { filled: ['pcr_open'] }),
      datePlan('2026-11-26', { filled: ['prev_day_iv_rank'] }),
    ];

    const text = formatReport({
      plan: { dates, skipped: [] },
      scope,
      planFile: null,
    });

    expect(text).toMatch(/Planned: 3 dates to write \(2 new-column values\)/);
    expect(text).toMatch(/pcr_open changes.*: 2$/m);
  });

  it('lists the out-of-range values, the skipped dates and the incomplete dark-pool days', () => {
    const dates = [
      datePlan('2026-11-24', {
        outOfRange: ['gamma_asymmetry_10ct'],
        darkPoolDayComplete: false,
      }),
      datePlan('2026-11-25'),
    ];

    const text = formatReport({
      plan: {
        dates,
        skipped: [{ date: '2026-11-23', reason: 'no rows for the snapshot' }],
      },
      scope,
      planFile: '/p/plan.json',
    });

    expect(text).toMatch(/planned NULL.*2026-11-24 gamma_asymmetry_10ct/);
    expect(text).toMatch(/Skipped.*2026-11-23: no rows for the snapshot/s);
    expect(text).toMatch(/dark-pool day incomplete.*2026-11-24/is);
    expect(text).toContain('Plan file: /p/plan.json');
  });

  it('lists, under their own heading, the dates whose newest prior settlement is not the previous trading day', () => {
    const dates = [
      datePlan('2026-11-24'),
      datePlan('2026-11-25', { newestPriorSettlement: '2026-11-23' }),
      datePlan('2026-11-27', { newestPriorSettlement: null }),
    ];

    const text = formatReport({
      plan: { dates, skipped: [] },
      scope,
      planFile: null,
    });

    expect(text).toMatch(
      /newest prior settlement is not the previous trading day \(2\)/i,
    );
    expect(text).toContain(
      '2026-11-25 (newest 2026-11-23, expected 2026-11-24)',
    );
    expect(text).toContain('2026-11-27 (none, expected 2026-11-25)');
    expect(text).not.toContain('2026-11-24 (newest');
  });

  it('prints each changed value as stored then new, and the scope', () => {
    const dates = [
      datePlan('2026-11-25', {
        before: { ...NULLS, pcr_open: '0.9000' },
        after: NULLS,
        changed: ['pcr_open'],
      }),
    ];

    const text = formatReport({
      plan: { dates, skipped: [] },
      scope: { date: '2026-11-25', since: null, until: null },
      planFile: null,
    });

    expect(text).toContain('Scope: 2026-11-25');
    expect(text).toContain('pcr_open: 0.9000 -> NULL');
  });

  it('names at most 12 dates in a list, and counts the rest', () => {
    const dates = Array.from({ length: 15 }, (_, i) =>
      datePlan(`2026-10-${String(i + 1).padStart(2, '0')}`, {
        darkPoolDayComplete: false,
      }),
    );

    const text = formatReport({
      plan: { dates, skipped: [] },
      scope,
      planFile: null,
    });

    expect(text).toMatch(/incomplete.*\(15\).*and 3 more/is);
  });
});

describe('scopeLabel and coversManyDates', () => {
  it('names a date, a range or all', () => {
    expect(scopeLabel({ date: D, since: null, until: null })).toBe(D);
    expect(scopeLabel({ date: null, since: null, until: null })).toBe('all');
    expect(scopeLabel({ date: null, since: '2026-11-01', until: null })).toBe(
      '2026-11-01..last',
    );
    expect(scopeLabel({ date: null, since: null, until: '2026-11-30' })).toBe(
      'first..2026-11-30',
    );
  });

  it('covers one date for --date, or a --since and --until that name the same one', () => {
    expect(coversManyDates({ date: D, since: null, until: null })).toBe(false);
    expect(coversManyDates({ date: null, since: D, until: D })).toBe(false);
    expect(coversManyDates({ date: null, since: D, until: '2026-11-26' })).toBe(
      true,
    );
    expect(coversManyDates({ date: null, since: D, until: null })).toBe(true);
    expect(coversManyDates({ date: null, since: null, until: null })).toBe(
      true,
    );
  });
});

// ── Exit code ───────────────────────────────────────────────────────────────

describe('exitCodeOf', () => {
  const clean: RepairPlan = { dates: [planOne()], skipped: [] };
  const applied = (
    over: Partial<{
      planned: number;
      written: number;
      changedSinceRead: string[];
    }> = {},
  ) => ({
    backupFile: '/b.json',
    planned: 2,
    written: 2,
    changedSinceRead: [] as string[],
    ...over,
  });

  it('is 0 for a plan with nothing skipped, applied or not', () => {
    expect(exitCodeOf({ plan: clean, applied: null })).toBe(0);
    expect(exitCodeOf({ plan: clean, applied: applied() })).toBe(0);
  });

  it('is 1 on any skipped date, in a dry run too', () => {
    const skipped: RepairPlan = {
      dates: [],
      skipped: [{ date: D, reason: 'not read' }],
    };

    expect(exitCodeOf({ plan: skipped, applied: null })).toBe(1);
    expect(exitCodeOf({ plan: skipped, applied: applied() })).toBe(1);
  });

  it('is 1 when a guarded write matched fewer dates than planned', () => {
    expect(
      exitCodeOf({
        plan: clean,
        applied: applied({ written: 1, changedSinceRead: [D] }),
      }),
    ).toBe(1);
    expect(exitCodeOf({ plan: clean, applied: applied({ written: 1 }) })).toBe(
      1,
    );
  });
});

// ── Arguments ───────────────────────────────────────────────────────────────

describe('checkApplyScope', () => {
  const file = (scope: Scope) => ({ scope });
  const given = (all: boolean) => ({ all, planFile: 'dry-run.json' });
  const everyDate: Scope = { date: null, since: null, until: null };

  it('lets a plan that covers one date apply without --all', () => {
    expect(() =>
      checkApplyScope(
        file({ date: D, since: null, until: null }),
        given(false),
      ),
    ).not.toThrow();
    expect(() =>
      checkApplyScope(file({ date: null, since: D, until: D }), given(false)),
    ).not.toThrow();
  });

  it.each([
    [everyDate, 'all'],
    [{ date: null, since: '2026-11-01', until: D }, `2026-11-01..${D}`],
    [{ date: null, since: '2026-11-01', until: null }, '2026-11-01..last'],
    [{ date: null, since: null, until: D }, `first..${D}`],
  ])(
    'refuses a plan that covers more than one date (%j) without --all, naming the file and the reach',
    (scope, label) => {
      const refuse = () => checkApplyScope(file(scope), given(false));

      expect(refuse).toThrow(/dry-run\.json covers more than one date/);
      expect(refuse).toThrow(label);
      expect(refuse).toThrow(/Apply one date first/);
      expect(refuse).toThrow(/Nothing was written/);
    },
  );

  it('lets --all confirm a plan that covers more than one date', () => {
    expect(() => checkApplyScope(file(everyDate), given(true))).not.toThrow();
    expect(() =>
      checkApplyScope(
        file({ date: null, since: '2026-11-01', until: D }),
        given(true),
      ),
    ).not.toThrow();
  });

  it('is decided by the file scope, never by anything the command line says', () => {
    // parseArgs refuses a scope flag with --plan, so the file's is the only one
    expect(() =>
      checkApplyScope(file(everyDate), { all: false, planFile: 'p.json' }),
    ).toThrow(/--all/);
  });
});

describe('parseArgs', () => {
  const ok = (...argv: string[]) => parseArgs(argv);

  it('reads a dry run with no scope as every date, and the defaults', () => {
    expect(ok()).toEqual({
      date: null,
      since: null,
      until: null,
      all: false,
      apply: false,
      planFile: null,
      undoFile: null,
      backupDir: BACKUP_DIR,
      envFile: null,
      help: false,
    });
    expect(BACKUP_DIR).toBe('docs/tmp/morning-features-repair');
  });

  it('reads a date, a range, the plan, the backup directory and the env file', () => {
    expect(ok('--date', D).date).toBe(D);
    expect(ok('--since', '2026-11-01', '--until', D)).toMatchObject({
      since: '2026-11-01',
      until: D,
    });
    expect(
      ok('--plan', 'p.json', '--backup-dir', 'b', '--env-file', 'e'),
    ).toMatchObject({ planFile: 'p.json', backupDir: 'b', envFile: 'e' });
  });

  it('allows a dry run over all dates, with or without a range', () => {
    expect(() => ok('--since', '2026-11-01', '--until', D)).not.toThrow();
    expect(() => ok()).not.toThrow();
  });

  it('refuses --apply without --plan', () => {
    expect(() => ok('--apply', '--date', D)).toThrow(/--plan/);
  });

  it.each([
    [['--date', D]],
    [['--since', D]],
    [['--until', D]],
    [['--since', '2026-11-01', '--until', D]],
  ])('refuses %j with --plan, whose file names its own scope', (scope) => {
    expect(() => ok('--plan', 'p.json', ...scope)).toThrow(
      /names its own scope/,
    );
    expect(() => ok('--apply', '--plan', 'p.json', ...scope)).toThrow(
      /names its own scope/,
    );
  });

  it('applies a plan with no scope of its own: the file says how many dates it covers', () => {
    expect(ok('--apply', '--plan', 'p.json')).toMatchObject({
      apply: true,
      all: false,
      planFile: 'p.json',
      date: null,
      since: null,
      until: null,
    });
  });

  it('confirms a plan that covers more than one date with --all', () => {
    expect(ok('--apply', '--plan', 'p.json', '--all')).toMatchObject({
      apply: true,
      all: true,
    });
  });

  it('refuses --all except to confirm --apply --plan', () => {
    expect(() => ok('--all')).toThrow(/--all/);
    expect(() => ok('--all', '--plan', 'p.json')).toThrow(/--all/);
    expect(() => ok('--all', '--undo-file', 'b.json', '--apply')).toThrow(
      /--all/,
    );
  });

  it('checks a plan without --apply', () => {
    expect(ok('--plan', 'p.json')).toMatchObject({
      planFile: 'p.json',
      apply: false,
    });
  });

  it('restores a backup on its own', () => {
    expect(ok('--undo-file', 'b.json')).toMatchObject({ undoFile: 'b.json' });
    expect(ok('--undo-file', 'b.json', '--apply')).toMatchObject({
      apply: true,
    });
    for (const extra of [
      ['--plan', 'p.json'],
      ['--date', D],
      ['--since', D],
      ['--until', D],
    ]) {
      expect(() => ok('--undo-file', 'b.json', ...extra)).toThrow(
        /--undo-file/,
      );
    }
  });

  it('refuses --date with --since or --until, and a range that runs backwards', () => {
    expect(() => ok('--date', D, '--since', D)).toThrow(/--date/);
    expect(() => ok('--date', D, '--until', D)).toThrow(/--date/);
    expect(() => ok('--since', '2026-11-25', '--until', '2026-11-24')).toThrow(
      /after/,
    );
  });

  it.each([
    [['--date']],
    [['--date', '--apply']],
    [['--plan']],
    [['--undo-file', '--apply']],
    [['--backup-dir']],
    [['--env-file']],
  ])('refuses a flag with no value: %j', (argv) => {
    expect(() => parseArgs(argv)).toThrow(/needs a value/);
  });

  it.each(['2026-02-30', '2026-1-1', 'tomorrow', '2026-11-25T00:00'])(
    'refuses %s as a date',
    (value) => {
      expect(() => ok('--date', value)).toThrow(/real date/);
      expect(() => ok('--since', value)).toThrow(/real date/);
      expect(() => ok('--until', value)).toThrow(/real date/);
    },
  );

  it('refuses an unknown argument, and reads --help alone', () => {
    expect(() => ok('--nope')).toThrow(/unknown argument --nope/);
    expect(ok('--help').help).toBe(true);
    expect(ok('-h', '--apply').help).toBe(true);
  });

  it('describes every option in the usage text', () => {
    for (const flag of [
      '--date',
      '--since',
      '--until',
      '--all',
      '--apply',
      '--plan',
      '--undo-file',
      '--backup-dir',
      '--env-file',
      '--help',
    ]) {
      expect(USAGE).toContain(flag);
    }
    expect(USAGE).toContain(BACKUP_DIR);
  });
});
