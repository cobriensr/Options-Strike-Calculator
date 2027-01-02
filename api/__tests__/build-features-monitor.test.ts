// @vitest-environment node

// Only the two clock readers are replaced with the crude UTC-4 versions below.
// The rest is the real module: the 10:00 CT cut comes from the real
// ctWallClockToUtcIso, so the DST dates in these tests are checked against it.
vi.mock('../../src/utils/timezone.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/utils/timezone.js')>()),
  getETTime: vi.fn((date: Date) => {
    const hours = date.getUTCHours() - 4;
    return {
      hour: hours < 0 ? hours + 24 : hours,
      minute: date.getUTCMinutes(),
    };
  }),
  getETDateStr: vi.fn((date: Date) => {
    return date.toISOString().split('T')[0];
  }),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Only captureException is spied on; the rest of the Sentry surface stays real.
const mockCaptureException = vi.hoisted(() => vi.fn());
vi.mock('../_lib/sentry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/sentry.js')>();
  return {
    ...actual,
    Sentry: { ...actual.Sentry, captureException: mockCaptureException },
  };
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  coversSession,
  engineerMonitorFeatures,
  MIN_PCR_ROWS_10CT,
  pcrFeaturesAt10ct,
  type RatioRow as MonitorRatioRow,
} from '../_lib/build-features-monitor.js';
import type { FeatureRow } from '../_lib/build-features-types.js';
import logger from '../_lib/logger.js';

// ── Types ───────────────────────────────────────────────────

interface IvRow {
  timestamp: string;
  volatility: string | null;
  spx_price: string;
}

interface RatioRow {
  timestamp: string;
  ratio: string | null;
}

// ── Helpers ─────────────────────────────────────────────────

const DATE_STR = '2026-04-02';

/**
 * Create an IV monitor row at a given ET minute of `date`.
 * Converts ET minutes-after-midnight to a UTC timestamp
 * (ET + 4h = UTC for the crude mock above).
 */
function makeIvRow(
  minutesET: number,
  volatility: number,
  spxPrice = 6600,
  date = DATE_STR,
): IvRow {
  const hours = Math.floor(minutesET / 60);
  const mins = minutesET % 60;
  const utcH = String(hours + 4).padStart(2, '0');
  const utcM = String(mins).padStart(2, '0');
  const ts = `${date}T${utcH}:${utcM}:00Z`;
  return {
    timestamp: ts,
    volatility: String(volatility),
    spx_price: String(spxPrice),
  };
}

/**
 * One IV reading a minute from `from` to `to`, both ends included, all alike.
 * 570 to 959 is a full session.
 */
function minutes(
  from: number,
  to: number,
  volatility = 0.2,
  spxPrice = 6600,
  date = DATE_STR,
): IvRow[] {
  return Array.from({ length: to - from + 1 }, (_, i) =>
    makeIvRow(from + i, volatility, spxPrice, date),
  );
}

/**
 * `base` with each of `rows` in place of the reading at its time, or added to
 * it, in time order as the query returns them.
 */
function withReadings(base: IvRow[], rows: IvRow[]): IvRow[] {
  const byTime = new Map([...base, ...rows].map((r) => [r.timestamp, r]));
  return [...byTime.values()].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp),
  );
}

/** Create a flow_ratio_monitor row at a given ET minute. */
function makeRatioRow(minutesET: number, ratio: number): RatioRow {
  const hours = Math.floor(minutesET / 60);
  const mins = minutesET % 60;
  const utcH = String(hours + 4).padStart(2, '0');
  const utcM = String(mins).padStart(2, '0');
  const ts = `2026-04-02T${utcH}:${utcM}:00Z`;
  return { timestamp: ts, ratio: String(ratio) };
}

// ── 10:00 CT helpers ────────────────────────────────────────

const MINUTE = 60_000;

/**
 * 10:00 CT as the instant it is: 15:00Z on a CDT date, 16:00Z on a CST date.
 * Each date is a trading day, and 2026-03-06 is two days before the spring
 * change.
 */
const CUTS = [
  { label: 'CDT', date: '2026-06-15', cutIso: '2026-06-15T15:00:00.000Z' },
  { label: 'CST', date: '2026-03-06', cutIso: '2026-03-06T16:00:00.000Z' },
] as const;

/** A flow_ratio_monitor row at an exact instant, as the driver returns it. */
function ratioAt(ms: number, ratio: number | null): RatioRow {
  return {
    timestamp: new Date(ms).toISOString(),
    ratio: ratio == null ? null : String(ratio),
  };
}

/**
 * 40 readings, one every 2 minutes, the last exactly AT the cut. Reading i
 * (0 to 38) is 0.80 + 0.01 * i, so 0.80 to 1.18; the one at the cut is 1.40,
 * the highest, so a cut that drops the reading AT 10:00:00 changes the max.
 * `overrides` replaces the ratio at a reading index.
 *
 * With no override there is no spike (0.7 from the reading 5 back): the last
 * is 1.40 - 1.14 = 0.26 from its one, every other 0.05.
 */
function morningRows(
  cutMs: number,
  overrides: Record<number, number | null> = {},
): RatioRow[] {
  return Array.from({ length: 40 }, (_, i) => {
    const ratio = i === 39 ? 1.4 : Math.round((0.8 + 0.01 * i) * 100) / 100;
    return ratioAt(
      cutMs - (39 - i) * 2 * MINUTE,
      i in overrides ? overrides[i]! : ratio,
    );
  });
}

/**
 * `count` readings a minute apart that end a minute before the cut. Reading i
 * is 1 + 0.01 * (i mod 10), so the first is 1.00 and, from 10 readings on, the
 * highest is 1.09. No two 5 apart differ by 0.7.
 */
function flatRows(cutMs: number, count: number): RatioRow[] {
  return Array.from({ length: count }, (_, i) =>
    ratioAt(
      cutMs - (count - i) * MINUTE,
      Math.round((1 + 0.01 * (i % 10)) * 100) / 100,
    ),
  );
}

/**
 * The first query answers `iv`, the second `ratios`. An Error in either place
 * makes that query reject with it.
 */
function mockMonitorSql(
  iv: IvRow[] | Error,
  ratios: MonitorRatioRow[] | Error,
) {
  const mockSql = vi.fn();
  for (const answer of [iv, ratios]) {
    if (answer instanceof Error) mockSql.mockRejectedValueOnce(answer);
    else mockSql.mockResolvedValueOnce(answer);
  }
  return mockSql;
}

const PCR_10CT_KEYS = [
  'pcr_max_10ct',
  'pcr_min_10ct',
  'pcr_range_10ct',
  'pcr_spike_count_10ct',
] as const;

describe('coversSession', () => {
  /** An early close (13:00 ET), in daylight time, as the mock above assumes. */
  const HALF_DAY = '2025-07-03';

  /** 116 minutes with a reading, at both ends of the day. */
  const sparse = [...minutes(570, 680), ...minutes(955, 959)];

  it.each([
    ['a full day', minutes(570, 959), true],
    ['one reading', minutes(571, 571), false],
    ['a feed that dies at 10:05 ET', minutes(570, 605), false],
    ['a feed that dies at 14:40 ET', minutes(570, 880), false],
    ['a feed that starts at 11:00 ET', minutes(660, 959), false],
    [
      'both ends but few between',
      [...minutes(570, 580), ...minutes(950, 959)],
      false,
    ],
    // Each of the three limits, on both of its sides.
    ['a first reading 30 minutes after the open', minutes(600, 959), true],
    ['a first reading 31 minutes after the open', minutes(601, 959), false],
    ['a last reading 5 minutes before the close', minutes(570, 955), true],
    ['a last reading 6 minutes before the close', minutes(570, 954), false],
    [
      'readings in 195 of the 390 minutes',
      [...minutes(570, 763), ...minutes(955, 955)],
      true,
    ],
    [
      'readings in 194 of the 390 minutes',
      [...minutes(570, 762), ...minutes(955, 955)],
      false,
    ],
    // Only the session's own minutes count.
    [
      'a pre-open reading before a feed that starts at 11:00 ET',
      [...minutes(560, 560), ...minutes(660, 959)],
      false,
    ],
    [
      'post-close readings after a feed that dies at 14:40 ET',
      [...minutes(570, 880), ...minutes(960, 965)],
      false,
    ],
    [
      'two readings a minute, in under half of the minutes',
      [
        ...sparse,
        ...sparse.map((r) => ({
          ...r,
          timestamp: r.timestamp.replace(':00Z', ':30Z'),
        })),
      ],
      false,
    ],
    [
      'timestamps as the Date objects the driver returns',
      minutes(570, 959).map((r) => ({ timestamp: new Date(r.timestamp) })),
      true,
    ],
  ])('%s', (_name, rows, expected) => {
    expect(coversSession(rows, DATE_STR)).toBe(expected);
  });

  it('covers an early-close day with readings to 12:59 ET', () => {
    const rows = minutes(570, 779, 0.2, 6600, HALF_DAY);

    expect(coversSession(rows, HALF_DAY)).toBe(true);
  });

  it.each([
    ['a holiday', '2026-04-03'],
    ['a Saturday', '2026-04-04'],
  ])('is false on %s, which has no session', (_name, date) => {
    expect(coversSession(minutes(570, 959, 0.2, 6600, date), date)).toBe(false);
  });

  it('counts no reading of another date', () => {
    // A full day of 2026-04-02 asked about the Monday after it.
    expect(coversSession(minutes(570, 959), '2026-04-06')).toBe(false);
  });
});

describe('engineerMonitorFeatures', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // ── IV Features ─────────────────────────────────────────────

  describe('IV features', () => {
    it('leaves all iv_* undefined when iv_monitor returns no rows', async () => {
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]); // iv_monitor
      mockSql.mockResolvedValueOnce([]); // flow_ratio_monitor

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.iv_open).toBeUndefined();
      expect(features.iv_max).toBeUndefined();
      expect(features.iv_range).toBeUndefined();
      expect(features.iv_at_t2).toBeUndefined();
      expect(features.iv_crush_rate).toBeUndefined();
      expect(features.iv_spike_count).toBeUndefined();
    });

    it('sets iv_open to the first volatility reading', async () => {
      const ivRows = [
        makeIvRow(570, 0.229), // 9:30 AM
        makeIvRow(575, 0.235),
        makeIvRow(580, 0.24),
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]); // ratios

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.iv_open).toBeCloseTo(0.229, 4);
    });

    it('sets iv_max to the highest volatility', async () => {
      const ivRows = withReadings(minutes(570, 959), [
        makeIvRow(570, 0.18),
        makeIvRow(575, 0.25),
        makeIvRow(580, 0.22),
      ]);
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.iv_max).toBeCloseTo(0.25, 4);
    });

    it('sets iv_range to max - min volatility', async () => {
      const ivRows = withReadings(minutes(570, 959), [
        makeIvRow(570, 0.18),
        makeIvRow(575, 0.25),
        makeIvRow(580, 0.2),
      ]);
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      // max=0.25, min=0.18 → range=0.07
      expect(features.iv_range).toBeCloseTo(0.07, 4);
    });

    it('sets iv_at_t2 to nearest reading within 5 min of 10:30 AM', async () => {
      // T2 = 630 min ET = 10:30 AM
      const ivRows = [
        makeIvRow(570, 0.2),
        makeIvRow(628, 0.195), // 2 min before T2 — closest
        makeIvRow(660, 0.22),
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.iv_at_t2).toBeCloseTo(0.195, 4);
    });

    it('takes iv_at_t2 from no reading of another date', async () => {
      // 10:25 to 10:35 ET, the day before the one being built.
      const ivRows = minutes(625, 635, 0.2, 6600, '2026-04-01');
      const mockSql = mockMonitorSql(ivRows, []);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.iv_at_t2).toBeNull();
    });

    it('sets iv_at_t2 to null when no reading near T2', async () => {
      // All readings far from 630 min (more than 5 min away)
      const ivRows = [
        makeIvRow(570, 0.2), // 60 min away
        makeIvRow(700, 0.22), // 70 min away
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.iv_at_t2).toBeNull();
    });

    it('computes iv_crush_rate as last_iv - iv_at_2:30PM', async () => {
      // Crush start = 870 min ET = 2:30 PM
      // Last row represents final reading
      const ivRows = withReadings(minutes(570, 959), [
        makeIvRow(570, 0.25),
        makeIvRow(870, 0.22), // crush start
        makeIvRow(960, 0.15), // last reading (4:00 PM)
      ]);
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      // endVol - startVol = 0.15 - 0.22 = -0.07 (negative = crush)
      expect(features.iv_crush_rate).toBeCloseTo(-0.07, 4);
    });

    it('leaves iv_crush_rate unset when no reading near 2:30 PM', async () => {
      // A covered day with no reading from 2:25 PM to 2:35 PM.
      const ivRows = [...minutes(570, 864), ...minutes(876, 959)];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      // crushStart is null → feature not set (remains undefined)
      expect(features.iv_crush_rate).toBeUndefined();
      // The day itself is covered.
      expect(features.iv_spike_count).toBe(0);
    });

    it('counts iv spikes where vol jumped >= IV_JUMP_MIN and the stored price moved under 5', async () => {
      // Spike at index 5: vol[5] - vol[0] >= IV_JUMP_MIN (0.01)
      const ivRows = withReadings(minutes(570, 959), [
        makeIvRow(570, 0.2, 6600),
        makeIvRow(571, 0.2, 6600),
        makeIvRow(572, 0.2, 6600),
        makeIvRow(573, 0.2, 6601),
        makeIvRow(574, 0.2, 6601),
        makeIvRow(575, 0.24, 6602), // +0.04 vol, price +2 → spike
        makeIvRow(576, 0.25, 6602), // +0.05 from [1], +2 → spike
      ]);
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.iv_spike_count).toBe(2);
    });

    it('excludes vol jump when the stored price moved 5 or more', async () => {
      // Vol jumps but the stored price moved 5 or more → not a spike
      const ivRows = withReadings(minutes(570, 959), [
        makeIvRow(575, 0.24, 6606), // +0.04 vol, price +6 → excluded
      ]);
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.iv_spike_count).toBe(0);
    });

    it('leaves iv_spike_count unset on three readings, too few to cover a day', async () => {
      const ivRows = [
        makeIvRow(570, 0.2),
        makeIvRow(571, 0.25),
        makeIvRow(572, 0.3),
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.iv_spike_count).toBeUndefined();
    });

    /** Six rows: five flat at 0.2, then index 5 jumps to 0.24 (price +2). */
    function spikeRows(): IvRow[] {
      return [
        makeIvRow(570, 0.2, 6600),
        makeIvRow(571, 0.2, 6600),
        makeIvRow(572, 0.2, 6600),
        makeIvRow(573, 0.2, 6601),
        makeIvRow(574, 0.2, 6601),
        makeIvRow(575, 0.24, 6602),
      ];
    }

    async function ivFeatures(ivRows: IvRow[]): Promise<FeatureRow> {
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce([]);
      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);
      return features;
    }

    it('counts the jump as a spike when its reading is there', async () => {
      const ivRows = withReadings(minutes(570, 959), spikeRows());

      expect((await ivFeatures(ivRows)).iv_spike_count).toBe(1);
    });

    it.each([
      ['current', 5],
      ['previous', 0],
    ])(
      'skips a spike pair whose %s reading is null',
      async (_which, nullIndex) => {
        const jump = spikeRows();
        jump[nullIndex] = { ...jump[nullIndex]!, volatility: null };
        const ivRows = withReadings(minutes(570, 959), jump);

        expect((await ivFeatures(ivRows)).iv_spike_count).toBe(0);
      },
    );

    it('sets no iv_open, iv_max or iv_range when every reading is null', async () => {
      const features = await ivFeatures(
        minutes(570, 959).map((row) => ({ ...row, volatility: null })),
      );

      expect(features.iv_open).toBeUndefined();
      expect(features.iv_max).toBeUndefined();
      expect(features.iv_range).toBeUndefined();
      expect(features.iv_spike_count).toBeUndefined();
    });

    it('sets iv_crush_rate to null when the reading near 2:30 PM is null', async () => {
      const features = await ivFeatures(
        withReadings(minutes(570, 959), [
          { ...makeIvRow(870, 0.2), volatility: null },
          makeIvRow(960, 0.18),
        ]),
      );

      expect(features.iv_crush_rate).toBeNull();
    });

    it('leaves the four full-day IV features unset on a day it does not cover', async () => {
      const features = await ivFeatures(minutes(570, 605));

      expect(features.iv_open).toBeCloseTo(0.2, 4);
      expect(features.iv_max).toBeUndefined();
      expect(features.iv_range).toBeUndefined();
      expect(features.iv_spike_count).toBeUndefined();
      expect(features.iv_crush_rate).toBeUndefined();
    });

    it('leaves iv_crush_rate unset on an uncovered day with a reading at 2:30 PM', async () => {
      const features = await ivFeatures(minutes(865, 875));

      expect(features.iv_crush_rate).toBeUndefined();
    });
  });

  // ── Flow Ratio Features ───────────────────────────────────

  describe('flow ratio features', () => {
    it('leaves all pcr_* undefined when flow_ratio_monitor returns no rows', async () => {
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]); // iv_monitor
      mockSql.mockResolvedValueOnce([]); // flow_ratio_monitor

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.pcr_open).toBeUndefined();
      expect(features.pcr_max).toBeUndefined();
      expect(features.pcr_min).toBeUndefined();
      expect(features.pcr_range).toBeUndefined();
      expect(features.pcr_trend_t1_t2).toBeUndefined();
      expect(features.pcr_spike_count).toBeUndefined();
    });

    it('sets pcr_open to the first ratio reading', async () => {
      const ratioRows = [
        makeRatioRow(570, 0.85),
        makeRatioRow(575, 0.9),
        makeRatioRow(580, 0.88),
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]); // iv
      mockSql.mockResolvedValueOnce(ratioRows);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.pcr_open).toBeCloseTo(0.85, 4);
    });

    it('sets pcr_max and pcr_min correctly', async () => {
      const ratioRows = [
        makeRatioRow(570, 0.85),
        makeRatioRow(575, 1.2),
        makeRatioRow(580, 0.6),
        makeRatioRow(585, 0.95),
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce(ratioRows);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.pcr_max).toBeCloseTo(1.2, 4);
      expect(features.pcr_min).toBeCloseTo(0.6, 4);
    });

    it('sets pcr_range to max - min ratio', async () => {
      const ratioRows = [
        makeRatioRow(570, 0.85),
        makeRatioRow(575, 1.2),
        makeRatioRow(580, 0.6),
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce(ratioRows);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      // 1.20 - 0.60 = 0.60
      expect(features.pcr_range).toBeCloseTo(0.6, 4);
    });

    it('computes pcr_trend_t1_t2 as ratio_at_T2 - ratio_at_T1', async () => {
      // T1 = 600 min (10:00 AM), T2 = 630 min (10:30 AM)
      const ratioRows = [
        makeRatioRow(570, 0.8),
        makeRatioRow(599, 0.9), // near T1
        makeRatioRow(631, 1.1), // near T2
        makeRatioRow(660, 1.0),
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce(ratioRows);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      // ratio_T2 - ratio_T1 = 1.10 - 0.90 = 0.20
      expect(features.pcr_trend_t1_t2).toBeCloseTo(0.2, 4);
    });

    it('does not set pcr_trend_t1_t2 when no readings near T1 or T2', async () => {
      // All readings far from T1=600 and T2=630
      const ratioRows = [
        makeRatioRow(570, 0.8), // 30 min from T1
        makeRatioRow(700, 0.9), // 70 min from T2
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce(ratioRows);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      // findNearest returns null for both → if block not entered
      expect(features.pcr_trend_t1_t2).toBeUndefined();
    });

    it('sets no pcr_max, pcr_min or pcr_range when every ratio is null', async () => {
      const ratioRows = [
        { ...makeRatioRow(570, 0.8), ratio: null },
        { ...makeRatioRow(599, 0.9), ratio: null },
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce(ratioRows);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.pcr_max).toBeUndefined();
      expect(features.pcr_min).toBeUndefined();
      expect(features.pcr_range).toBeUndefined();
    });

    it('sets pcr_trend_t1_t2 to null when the reading near T2 has a null ratio', async () => {
      const ratioRows = [
        makeRatioRow(599, 0.9), // near T1
        { ...makeRatioRow(631, 1.1), ratio: null }, // near T2
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce(ratioRows);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      // Set, to null: not left undefined as when there is no reading at all.
      expect(features.pcr_trend_t1_t2).toBeNull();
    });

    it('counts pcr spikes where |ratio delta| >= 0.7 from 5-rows-ago', async () => {
      // Need >= 6 rows. Spike when |current - prev[i-5]| >= 0.7
      const ratioRows = [
        makeRatioRow(570, 0.8),
        makeRatioRow(571, 0.82),
        makeRatioRow(572, 0.81),
        makeRatioRow(573, 0.83),
        makeRatioRow(574, 0.8),
        makeRatioRow(575, 1.55), // |1.55 - 0.80| = 0.75 >= 0.7 → spike
        makeRatioRow(576, 1.6), // |1.60 - 0.82| = 0.78 >= 0.7 → spike
      ];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce(ratioRows);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.pcr_spike_count).toBe(2);
    });

    it('returns pcr_spike_count 0 when fewer than 6 rows', async () => {
      const ratioRows = [makeRatioRow(570, 0.8), makeRatioRow(575, 1.5)];
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce(ratioRows);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features.pcr_spike_count).toBe(0);
    });
  });

  // ── PCR as of 10:00 CT ────────────────────────────────────

  describe.each(CUTS)('PCR features as of 10:00 CT ($label)', (cut) => {
    const cutMs = Date.parse(cut.cutIso);

    it('uses only readings at or before 10:00 CT', async () => {
      // 40 readings up to and AT 10:00:00.000 (the last is the highest, 1.40),
      // then one 30 s later at 9.9.
      const ratios = [...morningRows(cutMs), ratioAt(cutMs + 30_000, 9.9)];
      const mockSql = mockMonitorSql([], ratios);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, cut.date, features);

      expect(features.pcr_max_10ct).toBe(1.4);
      expect(features.pcr_min_10ct).toBe(0.8);
      // 1.40 - 0.80, the float 0.5999999999999999, stored to 4 places.
      expect(features.pcr_range_10ct).toBe(0.6);
      expect(features.pcr_spike_count_10ct).toBe(0);
      // The end-of-day columns are not cut: they still see the 9.9.
      expect(features.pcr_max).toBe(9.9);
      expect(features.pcr_spike_count).toBe(1);
    });

    it('bounds pcr_open to the cut', async () => {
      // The day's first reading is at 10:01 CT, a minute after the cut.
      const ratios = [
        ratioAt(cutMs + MINUTE, 0.9),
        ratioAt(cutMs + 2 * MINUTE, 0.95),
      ];
      const mockSql = mockMonitorSql([], ratios);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, cut.date, features);

      expect(features.pcr_open).toBeNull();
      // Rows exist, none by the cut: set to null, not left unset.
      for (const key of PCR_10CT_KEYS) expect(features[key], key).toBeNull();
      // The end-of-day open is the first reading, as it was.
      expect(features.pcr_max).toBe(0.95);
      // No open by the cut is no value, not a value that does not fit.
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe('PCR features as of 10:00 CT', () => {
    const cutMs = Date.parse('2026-06-15T15:00:00.000Z');
    const DATE = '2026-06-15';

    it('is null with 29 readings and set with 30', async () => {
      const features29: FeatureRow = {};
      await engineerMonitorFeatures(
        mockMonitorSql([], flatRows(cutMs, 29)) as never,
        DATE,
        features29,
      );
      const features30: FeatureRow = {};
      await engineerMonitorFeatures(
        mockMonitorSql([], flatRows(cutMs, 30)) as never,
        DATE,
        features30,
      );

      expect(MIN_PCR_ROWS_10CT).toBe(30);
      for (const key of PCR_10CT_KEYS) {
        expect(features29[key], `${key} with 29`).toBeNull();
      }
      // 30 readings: 1.00 to 1.09, three runs of the same ten.
      expect(features30.pcr_max_10ct).toBe(1.09);
      expect(features30.pcr_min_10ct).toBe(1);
      expect(features30.pcr_range_10ct).toBe(0.09);
      expect(features30.pcr_spike_count_10ct).toBe(0);
      // The open is not held back by the count.
      expect(features29.pcr_open).toBe(1);
      expect(features30.pcr_open).toBe(1);
    });

    it('counts only the readings that have a ratio toward the 30', async () => {
      // 31 readings by the cut, two of them with no ratio: 29 that count.
      const ratios = flatRows(cutMs, 31);
      ratios[3] = ratioAt(Date.parse(ratios[3]!.timestamp), null);
      ratios[17] = ratioAt(Date.parse(ratios[17]!.timestamp), null);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(
        mockMonitorSql([], ratios) as never,
        DATE,
        features,
      );

      for (const key of PCR_10CT_KEYS) expect(features[key], key).toBeNull();
    });

    it('takes the first reading with a ratio as pcr_open', async () => {
      const ratios = [
        ratioAt(cutMs - 3 * MINUTE, null),
        ratioAt(cutMs - 2 * MINUTE, 0.9),
        ratioAt(cutMs - MINUTE, 0.7),
      ];

      const features: FeatureRow = {};
      await engineerMonitorFeatures(
        mockMonitorSql([], ratios) as never,
        DATE,
        features,
      );

      expect(features.pcr_open).toBe(0.9);
    });

    it('counts spikes only before the cut', async () => {
      // Two spikes before it: reading 30 (2.00) is 0.95 over reading 25, and
      // reading 35 (1.15) is 0.85 under reading 30. Four readings after the
      // cut, then a fifth at 10:05 of 3.00, 1.60 over the one at 10:00.
      const ratios = [
        ...morningRows(cutMs, { 30: 2 }),
        ratioAt(cutMs + MINUTE, 1.4),
        ratioAt(cutMs + 2 * MINUTE, 1.4),
        ratioAt(cutMs + 3 * MINUTE, 1.4),
        ratioAt(cutMs + 4 * MINUTE, 1.4),
        ratioAt(cutMs + 5 * MINUTE, 3),
      ];

      const features: FeatureRow = {};
      await engineerMonitorFeatures(
        mockMonitorSql([], ratios) as never,
        DATE,
        features,
      );

      expect(features.pcr_spike_count_10ct).toBe(2);
      // The end-of-day count has the 10:05 one too.
      expect(features.pcr_spike_count).toBe(3);
    });

    it('keeps null ratios in the spike window', async () => {
      // 32 readings by the cut, none 0.7 from the one 5 back, except: reading
      // 10 has no ratio and reading 15 is 1.80 (reading 20 is 1.00).
      //  - With every reading kept, reading 15 has no valid reading 5 back
      //    (10 is null) and is skipped, and reading 20 is 0.80 under reading
      //    15: one spike.
      //  - With the null dropped first, the windows shift by one from there:
      //    1.80 is then 0.71 over the reading 5 back (1.09), and the 1.00 five
      //    on is 0.80 under it: two spikes.
      const ratios = flatRows(cutMs, 32);
      ratios[10] = ratioAt(Date.parse(ratios[10]!.timestamp), null);
      ratios[15] = ratioAt(Date.parse(ratios[15]!.timestamp), 1.8);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(
        mockMonitorSql([], ratios) as never,
        DATE,
        features,
      );

      expect(features.pcr_spike_count_10ct).toBe(1);
    });

    it('orders the readings by time before it takes the open and the spikes', () => {
      const inOrder = morningRows(cutMs, { 30: 2 });
      const shuffled = [...inOrder].reverse();

      const sorted = pcrFeaturesAt10ct(inOrder, cutMs);

      expect(sorted.pcr_open).toBe(0.8);
      expect(sorted.pcr_spike_count_10ct).toBe(2);
      expect(pcrFeaturesAt10ct(shuffled, cutMs)).toEqual(sorted);
    });

    it('neither counts nor sorts in a reading whose timestamp does not parse', () => {
      // Three readings with a ratio of 9.9 and no usable time, ahead of the
      // good ones in the array. An unparseable time is NaN: no cut keeps it,
      // so it is not a reading by the cut, and it is not in the sort.
      const unparseable: MonitorRatioRow[] = [
        { timestamp: 'not a time', ratio: '9.9' },
        { timestamp: new Date('nope'), ratio: '9.9' },
        { timestamp: '', ratio: '9.9' },
      ];
      const good = flatRows(cutMs, 30);

      const withThem = pcrFeaturesAt10ct([...unparseable, ...good], cutMs);

      expect(withThem).toEqual(pcrFeaturesAt10ct(good, cutMs));
      // Not the 9.9, and the open is the first good reading.
      expect(withThem.pcr_max_10ct).toBe(1.09);
      expect(withThem.pcr_open).toBe(1);
      // Not counted toward the 30: 29 good readings and 3 of these stay null.
      expect(
        pcrFeaturesAt10ct([...unparseable, ...flatRows(cutMs, 29)], cutMs)
          .pcr_max_10ct,
      ).toBeNull();
    });

    it('reads timestamps as the Date objects the driver returns', async () => {
      // Neon returns timestamptz as a Date. One reading is 400 ms after the
      // cut: parsing the Date's text would drop the milliseconds and keep it.
      const ratios: MonitorRatioRow[] = [
        ...morningRows(cutMs),
        ratioAt(cutMs + 400, 9.9),
      ].map((row) => ({ ...row, timestamp: new Date(row.timestamp) }));

      const features: FeatureRow = {};
      await engineerMonitorFeatures(
        mockMonitorSql([], ratios) as never,
        DATE,
        features,
      );

      expect(features.pcr_max_10ct).toBe(1.4);
    });

    it('sets nothing it cannot fit, and still sets the rest', async () => {
      // A first ratio of 12,345 does not fit DECIMAL(8,4). It is also the max,
      // and the range is 12,344. The min and the count do fit.
      const date = '2026-06-16'; // its own date: each misfit logs once per date
      const cut = Date.parse('2026-06-16T15:00:00.000Z');
      const ratios = flatRows(cut, 30).map((row, i) =>
        i === 0 ? ratioAt(Date.parse(row.timestamp), 12_345) : row,
      );

      const features: FeatureRow = {};
      await engineerMonitorFeatures(
        mockMonitorSql([], ratios) as never,
        date,
        features,
      );

      expect(features.pcr_open).toBeNull();
      expect(features.pcr_max_10ct).toBeNull();
      expect(features.pcr_range_10ct).toBeNull();
      expect(features.pcr_min_10ct).toBe(1);
      // Reading 5 (1.05) against reading 0 (12,345): the one spike.
      expect(features.pcr_spike_count_10ct).toBe(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ date, column: 'pcr_max_10ct' }),
        'feature value does not fit its column',
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ date, column: 'pcr_range_10ct' }),
        'feature value does not fit its column',
      );
    });

    it('logs a pcr_open that does not fit, once, and sets it to null', async () => {
      // Three readings: too few for the _10ct values (null, nothing to log
      // for them), so the misfit is the open's alone.
      const date = '2026-06-17';
      const cut = Date.parse('2026-06-17T15:00:00.000Z');
      const ratios = [
        ratioAt(cut - 3 * MINUTE, 12_345),
        ratioAt(cut - 2 * MINUTE, 1),
        ratioAt(cut - MINUTE, 1.1),
      ];

      const features: FeatureRow = {};
      await engineerMonitorFeatures(
        mockMonitorSql([], ratios) as never,
        date,
        features,
      );

      expect(features.pcr_open).toBeNull();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        { date, column: 'pcr_open', value: 12_345 },
        'feature value does not fit its column',
      );
    });

    it('logs nothing for a pcr_open that fits', async () => {
      const features: FeatureRow = {};
      await engineerMonitorFeatures(
        mockMonitorSql([], flatRows(cutMs, 30)) as never,
        DATE,
        features,
      );

      expect(features.pcr_open).toBe(1);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('reports morningReadOk true when the read works, whatever it holds', async () => {
      const withRows = await engineerMonitorFeatures(
        mockMonitorSql([], flatRows(cutMs, 30)) as never,
        DATE,
        {},
      );
      const empty = await engineerMonitorFeatures(
        mockMonitorSql([], []) as never,
        DATE,
        {},
      );

      expect(withRows).toEqual({ morningReadOk: true });
      expect(empty).toEqual({ morningReadOk: true });
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    it('leaves the PCR group unset when its read rejects, and says so', async () => {
      const failure = new Error('flow_ratio_monitor read failed');
      const iv = withReadings(minutes(570, 959, 0.22, 6600, DATE), [
        makeIvRow(575, 0.26, 6600, DATE),
      ]);
      const mockSql = mockMonitorSql(iv, failure);

      const features: FeatureRow = {};
      const result = await engineerMonitorFeatures(
        mockSql as never,
        DATE,
        features,
      );

      // No pcr key at all: the end-of-day ones come from the same rows.
      expect(Object.keys(features).filter((k) => k.startsWith('pcr_'))).toEqual(
        [],
      );
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(
        failure,
        expect.objectContaining({
          fingerprint: ['build-features-10ct-read', 'pcr'],
          tags: { feature_group: 'pcr' },
        }),
      );
      // The function returns normally, with the flag false: no throw.
      expect(result).toEqual({ morningReadOk: false });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ date: DATE, err: failure }),
        expect.stringContaining('PCR'),
      );
      // The IV group of the same call is untouched.
      expect(features.iv_open).toBeCloseTo(0.22, 4);
      expect(features.iv_max).toBeCloseTo(0.26, 4);
    });

    it('leaves the iv group unset when its read rejects, still computes PCR, and says so', async () => {
      const failure = new Error('iv_monitor read failed');
      const mockSql = mockMonitorSql(failure, flatRows(cutMs, 30));

      const features: FeatureRow = {};
      const result = await engineerMonitorFeatures(
        mockSql as never,
        DATE,
        features,
      );

      expect(Object.keys(features).filter((k) => k.startsWith('iv_'))).toEqual(
        [],
      );
      // The put/call columns of the same call are computed.
      expect(mockSql).toHaveBeenCalledTimes(2);
      expect(features.pcr_open).toBe(1);
      expect(features.pcr_max_10ct).toBe(1.09);
      expect(features.pcr_max).toBe(1.09);
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(
        failure,
        expect.objectContaining({
          fingerprint: ['build-features-10ct-read', 'iv_monitor'],
          tags: { feature_group: 'iv_monitor' },
        }),
      );
      // The flag stays false although the read after it worked.
      expect(result).toEqual({ morningReadOk: false });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ date: DATE, err: failure }),
        expect.stringContaining('iv columns are left unset'),
      );
    });

    it('reports both groups, and sets nothing, when both reads reject', async () => {
      const ivFailure = new Error('iv_monitor read failed');
      const ratioFailure = new Error('flow_ratio_monitor read failed');

      const features: FeatureRow = {};
      const result = await engineerMonitorFeatures(
        mockMonitorSql(ivFailure, ratioFailure) as never,
        DATE,
        features,
      );

      expect(features).toEqual({});
      expect(result).toEqual({ morningReadOk: false });
      expect(mockCaptureException.mock.calls).toEqual([
        [
          ivFailure,
          expect.objectContaining({ tags: { feature_group: 'iv_monitor' } }),
        ],
        [
          ratioFailure,
          expect.objectContaining({ tags: { feature_group: 'pcr' } }),
        ],
      ]);
    });

    it('throws, and sets no PCR key, for a date with no 10:00 CT instant', async () => {
      // The cut is never quietly the epoch: the date fails loudly.
      const mockSql = mockMonitorSql([], flatRows(cutMs, 30));

      const features: FeatureRow = {};
      await expect(
        engineerMonitorFeatures(mockSql as never, 'not-a-date', features),
      ).rejects.toThrow('no 10:00 CT instant for not-a-date');
      expect(Object.keys(features).filter((k) => k.startsWith('pcr_'))).toEqual(
        [],
      );
    });
  });

  // ── Combined scenarios ────────────────────────────────────

  describe('combined scenarios', () => {
    it('leaves features unchanged when both tables are empty', async () => {
      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce([]);
      mockSql.mockResolvedValueOnce([]);

      const features: FeatureRow = { existing_field: 42 };
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      expect(features).toEqual({ existing_field: 42 });
    });

    it('computes all 12 features when both tables are populated', async () => {
      // Build realistic IV rows covering the full session:
      // open at 9:30 (570), T2 at 10:30 (630), crush start at 2:30 (870),
      // close at 4:00 (960). Flat at 0.22 and 6601 between the named readings.
      const ivRows = withReadings(minutes(570, 959, 0.22, 6601), [
        makeIvRow(570, 0.22, 6600), // open
        makeIvRow(590, 0.22, 6602),
        makeIvRow(595, 0.26, 6603), // +0.04 vol, price +1 → spike
        makeIvRow(630, 0.24, 6605), // T2 reading
        makeIvRow(870, 0.2, 6610), // crush start
        makeIvRow(960, 0.14, 6615), // last (close)
      ]);

      // Build ratio rows: T1=600, T2=630, with spike data
      const ratioRows = [
        makeRatioRow(570, 0.8), // open
        makeRatioRow(575, 0.82),
        makeRatioRow(580, 0.81),
        makeRatioRow(585, 0.83),
        makeRatioRow(590, 0.8),
        makeRatioRow(595, 1.55), // |1.55-0.80|=0.75 → spike
        makeRatioRow(600, 0.9), // near T1
        makeRatioRow(630, 1.05), // near T2
        makeRatioRow(660, 0.95),
      ];

      const mockSql = vi.fn();
      mockSql.mockResolvedValueOnce(ivRows);
      mockSql.mockResolvedValueOnce(ratioRows);

      const features: FeatureRow = {};
      await engineerMonitorFeatures(mockSql as never, DATE_STR, features);

      // IV features
      expect(features.iv_open).toBeCloseTo(0.22, 4);
      expect(features.iv_max).toBeCloseTo(0.26, 4);
      // min=0.14, max=0.26 → range=0.12
      expect(features.iv_range).toBeCloseTo(0.12, 4);
      expect(features.iv_at_t2).toBeCloseTo(0.24, 4);
      // crush: endVol(0.14) - startVol(0.20) = -0.06
      expect(features.iv_crush_rate).toBeCloseTo(-0.06, 4);
      // Spikes detected with IV_JUMP_MIN=0.01 (lowered 2026-04-07):
      //   595 against 590: vol 0.26-0.22=0.04 ≥ 0.01, price 6603-6602=1 < 5 ✓
      //   630 against 625: vol 0.24-0.22=0.02 ≥ 0.01, price 6605-6601=4 < 5 ✓
      // 875 climbs back 0.02 from the 870 dip, but the price moved 9.
      expect(features.iv_spike_count).toBe(2);

      // PCR features
      expect(features.pcr_open).toBeCloseTo(0.8, 4);
      expect(features.pcr_max).toBeCloseTo(1.55, 4);
      expect(features.pcr_min).toBeCloseTo(0.8, 4);
      expect(features.pcr_range).toBeCloseTo(0.75, 4);
      // trend: ratio_T2(1.05) - ratio_T1(0.90) = 0.15
      expect(features.pcr_trend_t1_t2).toBeCloseTo(0.15, 4);
      // spike at index 5: |1.55-0.80|=0.75≥0.7
      expect(features.pcr_spike_count).toBe(1);
    });
  });
});
