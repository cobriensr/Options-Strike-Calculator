// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { metrics: { count: vi.fn() } },
}));

import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';
import {
  checkGexReadingCurrent,
  detectCallLottery,
  detectCallLotteryAllForDate,
  detectPutLottery,
  detectPutLotteryAllForDate,
  fetchEntryPx,
  fetchGexTarget,
  fetchLatestVix,
  fetchQqqNetPremBalance30m,
  todayExpiry,
} from '../_lib/periscope-lottery-finder.js';
import { PERISCOPE_LOTTERY_THRESHOLDS } from '../_lib/periscope-lottery-types.js';
import { extractFeatures } from '../../src/utils/gex-target/index.js';
import type { GexStrikeRow } from '../../src/utils/gex-target/index.js';

beforeEach(() => {
  mockSql.mockReset();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.info).mockClear();
  vi.mocked(Sentry.metrics.count).mockClear();
});

/**
 * A market_snapshots row as fetchLatestVix reads it: the VIX with the date
 * and entry_time label that give its slot. The slot (10:00 CT on 2026-01-02)
 * sits before every fire time in this file, so the reader keeps the row.
 */
const vixRow = (vix: string) => ({
  vix,
  snapshot_date: '2026-01-02',
  entry_time: '10:00 AM CT',
});

/** The timestamp of every mocked GEX row. */
const GEX_ROW_TS = '2026-05-18T18:42:00.000Z';

/**
 * A fetchGexTarget row as the driver hands it back: NUMERIC as text and
 * TIMESTAMPTZ as a Date. `nonZero` counts the non-zero oi rows of the row's
 * ladder.
 */
const gexHit = (gex: string, ratio: string | null, nonZero = 10) => ({
  gex_dollars: gex,
  call_ratio: ratio,
  timestamp: new Date(GEX_ROW_TS),
  ladder_nonzero: nonZero,
});

/**
 * The feed check's answer for a current slot: a good ladder 60 s before the
 * fire.
 */
const currentSlot = (fireTime: string | Date) => [
  { timestamp: new Date(new Date(fireTime).getTime() - 60_000) },
];

/**
 * Helper: enqueue mock SQL responses in the order that detectCallLottery /
 * detectPutLottery will call them.
 *
 * Sequence per fire:
 *   1) fetchCandidates() — returns SliceRow[] (called once per detect)
 *   2) For each candidate that passes hard filters:
 *      - checkGexReadingCurrent(): { timestamp }[], once per slot
 *      - fetchGexTarget(): GexTargetRow[], only for a current slot
 *      - For CALL only: fetchQqqNetPremBalance30m(): FlowRow[]
 *      - fetchEntryPx(): { price }[]
 *      - fetchLatestVix(): { vix }[]
 */

describe('PERISCOPE_LOTTERY_THRESHOLDS — constants are locked', () => {
  it('CALL filter thresholds match v3 strict spec', () => {
    const t = PERISCOPE_LOTTERY_THRESHOLDS.CALL;
    expect(t.DAY_TOP_PCT).toBe(0.01);
    expect(t.RANK_FLOOR).toBe(0.9);
    expect(t.SIGN_NEGATIVE).toBe(true);
    expect(t.STRIKE_DIST_MIN_PTS).toBe(15);
    expect(t.GEX_DOLLARS_MAX).toBe(1_000_000_000);
    expect(t.TRADE_OFFSET_PTS).toBe(50);
    expect(t.HOLD_MINUTES).toBe(120);
    expect(t.QQQ_BALANCE_BADGE_MIN_ABS).toBe(0.5);
  });

  it('PUT filter thresholds match v3 strict spec', () => {
    const t = PERISCOPE_LOTTERY_THRESHOLDS.PUT;
    expect(t.DAY_TOP_PCT).toBe(0.05);
    expect(t.STRIKE_DIST_MIN_PTS).toBe(10);
    expect(t.CALL_RATIO_MAX).toBe(1.5);
    expect(t.TRADE_OFFSET_PTS).toBe(50);
    expect(t.HOLD_MINUTES).toBe(180);
    expect(t.ENTRY_PX_MAX).toBe(1.0);
  });

  it('the feed-check age limit, shared by both filters, is 300 s', () => {
    expect(PERISCOPE_LOTTERY_THRESHOLDS.MAX_LADDER_AGE_SEC).toBe(300);
  });
});

describe('fetchGexTarget', () => {
  const rowTs = new Date(GEX_ROW_TS);
  const read = () => fetchGexTarget(7380, new Date('2026-05-18T18:43:12Z'));

  it('returns the parsed reading and its row timestamp', async () => {
    mockSql.mockResolvedValueOnce([gexHit('-863000000', '1.02')]);

    expect(await read()).toEqual({
      kind: 'row',
      gexDollars: -863000000,
      callRatio: 1.02,
      rowTs,
    });
  });

  it('returns none when no row exists', async () => {
    mockSql.mockResolvedValueOnce([]);

    expect(await read()).toEqual({ kind: 'none' });
  });

  // The query casts the count to int; these cases pin the boundary, 9 refused
  // and 10 read.
  it.each([
    [9, 'bad_ladder'],
    [10, 'row'],
  ])("gives %s non-zero oi rows in the row's ladder: %s", async (n, kind) => {
    mockSql.mockResolvedValueOnce([gexHit('500', '0.8', n)]);

    expect((await read()).kind).toBe(kind);
  });

  it.each([
    ['null', null],
    ['missing', undefined],
  ])(
    'returns bad_ladder when the ladder count is %s',
    async (_label, count) => {
      mockSql.mockResolvedValueOnce([
        { ...gexHit('500', '0.8'), ladder_nonzero: count },
      ]);

      expect(await read()).toEqual({ kind: 'bad_ladder', rowTs });
    },
  );

  it.each([
    ['a Date', new Date(GEX_ROW_TS)],
    ['an ISO string', GEX_ROW_TS],
  ])('reads the row timestamp from %s', async (_label, timestamp) => {
    mockSql.mockResolvedValueOnce([{ ...gexHit('500', '0.8'), timestamp }]);

    expect(await read()).toEqual(expect.objectContaining({ rowTs }));
  });

  it.each([
    ['0', '0'],
    ['0.00', '0'],
    ['-0', '0'],
    ['0', '0.6'],
    [0, 0],
  ])(
    'returns bad_ladder when the latest row has gex_dollars %j (call_ratio %j): a zero row is no reading',
    async (gex, ratio) => {
      // NUMERIC arrives as a string, so the zero test is numeric: '0.00' and
      // '-0' are zeros too. The key is gex_dollars alone, so a zero gex beside
      // a non-zero call_ratio is still a zero row.
      mockSql.mockResolvedValueOnce([
        { ...gexHit('0', '0'), gex_dollars: gex, call_ratio: ratio },
      ]);

      expect(await read()).toEqual({ kind: 'bad_ladder', rowTs });
    },
  );

  it('returns a row with a real gex and a zero call_ratio (no volume yet)', async () => {
    mockSql.mockResolvedValueOnce([gexHit('700', '0')]);

    expect(await read()).toEqual({
      kind: 'row',
      gexDollars: 700,
      callRatio: 0,
      rowTs,
    });
  });

  it('returns a row with a negative gex', async () => {
    mockSql.mockResolvedValueOnce([gexHit('-500', '0.8')]);

    expect(await read()).toEqual({
      kind: 'row',
      gexDollars: -500,
      callRatio: 0.8,
      rowTs,
    });
  });

  it('surfaces a rejected query to the caller', async () => {
    mockSql.mockRejectedValueOnce(new Error('connection lost'));
    await expect(fetchGexTarget(7380, new Date())).rejects.toThrow(
      'connection lost',
    );
  });
});

describe('checkGexReadingCurrent', () => {
  const fire = new Date('2026-05-18T18:43:12Z');
  const ladderTs = new Date('2026-05-18T18:42:12Z');
  const check = () => checkGexReadingCurrent(fire);

  it.each([
    ['a Date', ladderTs],
    ['an ISO string', '2026-05-18T18:42:12Z'],
  ])('reads the ladder timestamp from %s', async (_label, timestamp) => {
    mockSql.mockResolvedValueOnce([{ timestamp }]);

    expect(await check()).toEqual({ current: true, ladderTs, ageSec: 60 });
  });

  it('gives no_good_ladder_today when no ladder comes back', async () => {
    mockSql.mockResolvedValueOnce([]);

    expect(await check()).toEqual({
      current: false,
      reason: 'no_good_ladder_today',
      ladderTs: null,
      ageSec: null,
    });
  });

  it('is not current on an unreadable ladder timestamp', async () => {
    mockSql.mockResolvedValueOnce([{ timestamp: 'not a time' }]);

    expect(await check()).toMatchObject({
      current: false,
      reason: 'good_ladder_too_old',
    });
  });

  it("binds the fire's ET date, the fire time and the good-ladder count", async () => {
    mockSql.mockResolvedValueOnce([]);

    await check();

    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(mockSql.mock.calls[0]?.slice(1)).toEqual(['2026-05-18', fire, 10]);
  });

  it('surfaces a rejected query to the caller', async () => {
    mockSql.mockRejectedValueOnce(new Error('connection lost'));

    await expect(check()).rejects.toThrow('connection lost');
  });
});

describe('fetchQqqNetPremBalance30m', () => {
  it('reads sum_call / sum_put aliases (regression for v4 badge bug)', async () => {
    // Spec: +1.0 means decisively call-heavy
    mockSql.mockResolvedValueOnce([{ sum_call: '1500000', sum_put: '500000' }]);
    const result = await fetchQqqNetPremBalance30m(new Date());
    // (1.5M - 0.5M) / (1.5M + 0.5M) = +0.5
    expect(result).toBeCloseTo(0.5, 4);
  });

  it('returns -1.0 for put-heavy tape', async () => {
    mockSql.mockResolvedValueOnce([{ sum_call: '100000', sum_put: '900000' }]);
    const result = await fetchQqqNetPremBalance30m(new Date());
    // (0.1M - 0.9M) / (0.1M + 0.9M) = -0.8
    expect(result).toBeCloseTo(-0.8, 4);
  });

  it('returns null when no flow', async () => {
    mockSql.mockResolvedValueOnce([{ sum_call: null, sum_put: null }]);
    const result = await fetchQqqNetPremBalance30m(new Date());
    expect(result).toBeNull();
  });

  it('returns null when totals sum to zero', async () => {
    mockSql.mockResolvedValueOnce([{ sum_call: '0', sum_put: '0' }]);
    const result = await fetchQqqNetPremBalance30m(new Date());
    expect(result).toBeNull();
  });

  it('returns null when the query returns no row at all', async () => {
    // An aggregate with no GROUP BY always returns a row, so this is the
    // defensive path for a driver that hands back an empty result.
    mockSql.mockResolvedValueOnce([]);
    const result = await fetchQqqNetPremBalance30m(new Date());
    expect(result).toBeNull();
  });
});

describe('todayExpiry', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is the America/Chicago date, not the UTC date', () => {
    // 04:30 UTC on Dec 5 is 22:30 CST on Dec 4.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T04:30:00Z'));
    expect(todayExpiry()).toBe('2026-12-04');
  });

  it('is the same day once Chicago has passed midnight', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T18:00:00Z'));
    expect(todayExpiry()).toBe('2026-12-05');
  });
});

describe('fetchEntryPx', () => {
  it('uses canceled=FALSE and price>0 filters', async () => {
    mockSql.mockResolvedValueOnce([{ price: '0.04' }]);
    const result = await fetchEntryPx(
      '2026-04-23',
      7155,
      'C',
      new Date('2026-04-23T19:50:00Z'),
    );
    expect(result).toBe(0.04);
    // Verify the SQL template was called with the expected filter shape
    const callArgs = mockSql.mock.calls[0]?.[0] as string[] | undefined;
    const sqlText = callArgs?.join('?') ?? '';
    expect(sqlText).toContain('canceled = FALSE');
    expect(sqlText).toContain('price > 0');
  });

  it('returns null when no trades in window', async () => {
    mockSql.mockResolvedValueOnce([]);
    const result = await fetchEntryPx('2026-05-18', 7430, 'C', new Date());
    expect(result).toBeNull();
  });
});

describe('fetchLatestVix', () => {
  it('parses NUMERIC vix to number', async () => {
    mockSql.mockResolvedValueOnce([vixRow('18.31')]);
    const result = await fetchLatestVix(new Date());
    expect(result).toBeCloseTo(18.31, 2);
  });

  it('returns null when no row', async () => {
    mockSql.mockResolvedValueOnce([]);
    const result = await fetchLatestVix(new Date());
    expect(result).toBeNull();
  });

  it('does not read a row whose label is not a clock time', async () => {
    mockSql.mockResolvedValueOnce([
      { vix: '25', snapshot_date: '2026-04-23', entry_time: 'pre-market' },
    ]);
    expect(await fetchLatestVix(new Date('2026-04-23T13:00:00Z'))).toBeNull();
    // "pre-market" is the one label that is expected to go: no warning.
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns about a label the parser does not know, and drops the row', async () => {
    // A format the app might start writing ("9:30 AM CST"): every live row
    // would be dropped and every fire would store vix NULL, so the drop must
    // be visible.
    mockSql.mockResolvedValueOnce([
      { vix: '25', snapshot_date: '2026-04-23', entry_time: '9:30 AM CST' },
    ]);
    expect(await fetchLatestVix(new Date('2026-04-23T13:00:00Z'))).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ count: 1, samples: ['9:30 AM CST'] }),
      'market_snapshots rows dropped: entry_time did not parse',
    );
  });

  it('surfaces a rejected query to the caller', async () => {
    mockSql.mockRejectedValueOnce(new Error('connection lost'));
    await expect(fetchLatestVix(new Date())).rejects.toThrow('connection lost');
  });
});

// The 5/18 7380 Wonce trigger
const WONCE_CANDIDATE = {
  captured_at: '2026-05-18T18:43:12Z',
  strike: 7380,
  greek_post: -7403.4,
  greek_prior: -2890.1,
  greek_delta: -4513.3,
  spot_at_event: 7362.14,
  lvl_rank: 0.95,
  chg_rank: 0.999,
};

// The 4/23 7105 charm trigger (57x outcome)
const APRIL23_CANDIDATE = {
  captured_at: '2026-04-23T15:00:00Z',
  strike: 7105,
  greek_post: -621000000,
  greek_prior: -623170000,
  greek_delta: 2170000,
  spot_at_event: 7142.45,
  lvl_rank: 0.98,
  chg_rank: 0.99,
};

describe('detectCallLottery — v3 strict filter cascade', () => {
  it('fires on 5/18 7380 (Wonce trigger reproduction)', async () => {
    // 1. fetchCandidates returns the Wonce slice
    mockSql.mockResolvedValueOnce([WONCE_CANDIDATE]);
    // 2. checkGexReadingCurrent — the slot is current
    mockSql.mockResolvedValueOnce(currentSlot(WONCE_CANDIDATE.captured_at));
    // 3. fetchGexTarget — gex_dollars below 1e9 threshold
    mockSql.mockResolvedValueOnce([gexHit('-974008661', '-3.58')]);
    // 4. fetchQqqNetPremBalance30m
    mockSql.mockResolvedValueOnce([{ sum_call: '800000', sum_put: '200000' }]);
    // 5. fetchEntryPx
    mockSql.mockResolvedValueOnce([{ price: '0.10' }]);
    // 6. fetchLatestVix
    mockSql.mockResolvedValueOnce([vixRow('18.31')]);

    const fires = await detectCallLottery('2026-05-18');
    expect(fires).toHaveLength(1);
    const fire = fires[0]!;
    expect(fire.fireType).toBe('call_lottery');
    expect(fire.eventStrike).toBe(7380);
    expect(fire.tradeStrike).toBe(7430); // 7380 + 50
    expect(fire.greekPost).toBeCloseTo(-7403.4, 1);
    expect(fire.gexDollars).toBeCloseTo(-974008661, 0);
    expect(fire.entryPx).toBe(0.1);
    expect(fire.v3StrictPass).toBe(true);
    expect(fire.v4Badge).toBe(true); // |0.6| >= 0.5
  });

  it('rejects when strike <= spot (below-spot or ATM)', async () => {
    mockSql.mockResolvedValueOnce([
      { ...WONCE_CANDIDATE, strike: 7300, spot_at_event: 7362.14 },
    ]);
    const fires = await detectCallLottery('2026-05-18');
    expect(fires).toHaveLength(0);
  });

  it('rejects when greek_post >= 0 (not deep_neg)', async () => {
    mockSql.mockResolvedValueOnce([{ ...WONCE_CANDIDATE, greek_post: 100 }]);
    const fires = await detectCallLottery('2026-05-18');
    expect(fires).toHaveLength(0);
  });

  it('rejects when lvl_rank < 0.90 OR chg_rank < 0.90', async () => {
    mockSql.mockResolvedValueOnce([{ ...WONCE_CANDIDATE, lvl_rank: 0.85 }]);
    const fires = await detectCallLottery('2026-05-18');
    expect(fires).toHaveLength(0);
  });

  it('rejects when strike_dist < 15 pts (near-ATM)', async () => {
    mockSql.mockResolvedValueOnce([
      { ...WONCE_CANDIDATE, strike: 7370, spot_at_event: 7362.14 },
    ]);
    const fires = await detectCallLottery('2026-05-18');
    expect(fires).toHaveLength(0);
  });

  it('rejects when gex_dollars >= 1e9 (mature wall)', async () => {
    mockSql.mockResolvedValueOnce([WONCE_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(WONCE_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('2500000000', '1.0')]);
    const fires = await detectCallLottery('2026-05-18');
    expect(fires).toHaveLength(0);
  });

  it('skips empty candidate set', async () => {
    mockSql.mockResolvedValueOnce([]);
    const fires = await detectCallLottery('2026-05-18');
    expect(fires).toHaveLength(0);
  });

  it('rejects when the strike has no GEX row, before any later query runs', async () => {
    mockSql.mockResolvedValueOnce([WONCE_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(WONCE_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([]); // fetchGexTarget → no row

    const fires = await detectCallLottery('2026-05-18');

    expect(fires).toEqual([]);
    // Candidates, feed check and GEX only: the QQQ flow, entry price and VIX
    // never run.
    expect(mockSql).toHaveBeenCalledTimes(3);
  });

  it('rejects a row a bad ladder wrote, before any later query runs', async () => {
    mockSql.mockResolvedValueOnce([WONCE_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(WONCE_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('-974008661', '-3.58', 9)]);

    const fires = await detectCallLottery('2026-05-18');

    expect(fires).toEqual([]);
    expect(mockSql).toHaveBeenCalledTimes(3);
  });

  it('keeps a Date captured_at as the fire time (Neon returns TIMESTAMPTZ as a Date)', async () => {
    const capturedAt = new Date('2026-05-18T18:43:12Z');
    mockSql.mockResolvedValueOnce([
      { ...WONCE_CANDIDATE, captured_at: capturedAt },
    ]);
    mockSql.mockResolvedValueOnce(currentSlot(capturedAt));
    mockSql.mockResolvedValueOnce([gexHit('-974008661', '-3.58')]);
    mockSql.mockResolvedValueOnce([{ sum_call: '800000', sum_put: '200000' }]);
    mockSql.mockResolvedValueOnce([{ price: '0.10' }]);
    mockSql.mockResolvedValueOnce([vixRow('18.31')]);

    const fires = await detectCallLottery('2026-05-18');

    expect(fires).toHaveLength(1);
    // The value, not the identity: a copy of the Date is just as good.
    expect(fires[0]!.fireTime.getTime()).toBe(capturedAt.getTime());
    expect(fires[0]!.callRatio).toBeCloseTo(-3.58, 2);
  });
});

describe('detectPutLottery — v3 strict filter cascade', () => {
  it('fires on 4/23 7105 charm (57x reproduction)', async () => {
    mockSql.mockResolvedValueOnce([APRIL23_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(APRIL23_CANDIDATE.captured_at));
    // gex_target for 7105 — the call_ratio must pass the gate: from -1 to 0,
    // or above 1/1.5 and at most 1
    mockSql.mockResolvedValueOnce([gexHit('500000000', '0.8')]);
    // Entry price (cheap)
    mockSql.mockResolvedValueOnce([{ price: '0.42' }]);
    // VIX
    mockSql.mockResolvedValueOnce([vixRow('20.5')]);

    const fires = await detectPutLottery('2026-04-23');
    expect(fires).toHaveLength(1);
    const fire = fires[0]!;
    expect(fire.fireType).toBe('put_lottery');
    expect(fire.eventStrike).toBe(7105);
    expect(fire.tradeStrike).toBe(7055); // 7105 - 50
    expect(fire.callRatio).toBeCloseTo(0.8, 2);
    expect(fire.entryPx).toBe(0.42);
    expect(fire.qqqNetPremBalance30m).toBeNull(); // not used for L
    expect(fire.v3StrictPass).toBe(true);
    expect(fire.v4Badge).toBe(true); // entry 0.42 <= 1.0
  });

  it('accepts post_neg OR post_pos charm (no sign filter)', async () => {
    // post_pos variant
    mockSql.mockResolvedValueOnce([
      { ...APRIL23_CANDIDATE, greek_post: 423000 },
    ]);
    mockSql.mockResolvedValueOnce(currentSlot(APRIL23_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('100000000', '-0.5')]);
    mockSql.mockResolvedValueOnce([{ price: '0.50' }]);
    mockSql.mockResolvedValueOnce([vixRow('20.5')]);

    const fires = await detectPutLottery('2026-04-23');
    expect(fires).toHaveLength(1);
  });

  it('rejects when calls outweigh puts by 3 to 1 (call-dominated wing)', async () => {
    mockSql.mockResolvedValueOnce([APRIL23_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(APRIL23_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('500000000', '0.5')]);
    const fires = await detectPutLottery('2026-04-23');
    expect(fires).toHaveLength(0);
  });

  /**
   * One detectPutLottery run whose GEX row holds `callRatio`, with every other
   * filter passing: does it fire?
   */
  async function firesWith(callRatio: string | null): Promise<boolean> {
    mockSql.mockReset();
    mockSql.mockResolvedValueOnce([APRIL23_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(APRIL23_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('500000000', callRatio)]);
    mockSql.mockResolvedValueOnce([{ price: '0.42' }]);
    mockSql.mockResolvedValueOnce([vixRow('20.5')]);
    return (await detectPutLottery('2026-04-23')).length === 1;
  }

  // call_ratio is the call share of gamma volume, -1..+1. A value larger than
  // 1 in size is a row on the old scale: no reading.
  it.each([
    ['-199', false], // old scale
    ['-4', false], // old scale
    ['-1.5', false], // old scale
    ['-1.0001', false], // just past the largest size a new value has
    ['-1', true], // puts only
    ['-0.5', true],
    ['0', true], // balanced, or no flow
    ['0.6', false], // calls outweigh puts 4 to 1
    [String(2 / 3), false], // exactly 5 to 1: the tuned cutoff
    ['0.7', true], // more than 5 to 1
    ['1', true], // calls only
    ['1.0001', false], // just past the largest size a new value has
    ['1.5', false], // old scale: the tuned rule refused an old 1.5
    ['4', false], // old scale
    ['199', false], // old scale
    [null, false],
    ['NaN', false],
  ])('call_ratio %s: fires is %s', async (callRatio, expected) => {
    expect(await firesWith(callRatio)).toBe(expected);
  });

  it('lets through exactly the strikes the tuned rule did on the old ratio', async () => {
    // Whole numbers, with several pairs exactly on the cutoff (calls 5x puts).
    const calls = [0, 1, 50, 99, 100, 101, 300, 499, 500, 501, 600, 1000];
    const puts = [0, -1, -20, -60, -99, -100, -101, -120, -200, -600, -1000];
    const disagreements: string[] = [];
    for (const call of calls) {
      for (const put of puts) {
        // The old formula on the signs UW sends, and the old gate on it.
        const total = call + put;
        const oldRatio = total === 0 ? 0 : (call - put) / total;
        const oldGatePasses = oldRatio < 1.5;
        // A stored row the conversion turns into 1 / old, and a row the
        // production formula writes from the same volumes.
        const converted = Math.abs(oldRatio) > 1 ? 1 / oldRatio : oldRatio;
        const row = { strike: 7105, callGammaVol: call, putGammaVol: put };
        const written = extractFeatures(
          [
            {
              timestamp: '2026-04-23T15:00:00Z',
              price: 7142,
              strikes: [row as GexStrikeRow],
            },
          ],
          'oi',
          7105,
        ).callRatio;
        for (const newRatio of [converted, written]) {
          if ((await firesWith(String(newRatio))) !== oldGatePasses) {
            disagreements.push(
              `calls ${call}, puts ${put}: old ${oldRatio}, new ${newRatio}`,
            );
          }
        }
      }
    }
    expect(disagreements).toEqual([]);
  });

  it('rejects when the strike has no GEX row, before the entry price is fetched', async () => {
    mockSql.mockResolvedValueOnce([APRIL23_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(APRIL23_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([]); // fetchGexTarget → no row

    const fires = await detectPutLottery('2026-04-23');

    expect(fires).toEqual([]);
    // Candidates, feed check and GEX only: fetchEntryPx and fetchLatestVix
    // never run.
    expect(mockSql).toHaveBeenCalledTimes(3);
  });

  it('rejects a row a bad ladder wrote, before the entry price is fetched', async () => {
    mockSql.mockResolvedValueOnce([APRIL23_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(APRIL23_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('500000000', '0.8', 9)]);

    const fires = await detectPutLottery('2026-04-23');

    expect(fires).toEqual([]);
    expect(mockSql).toHaveBeenCalledTimes(3);
  });

  it('rejects when strike >= spot (above-spot for puts)', async () => {
    mockSql.mockResolvedValueOnce([
      { ...APRIL23_CANDIDATE, strike: 7200, spot_at_event: 7142.45 },
    ]);
    const fires = await detectPutLottery('2026-04-23');
    expect(fires).toHaveLength(0);
  });

  it('rejects when strike_dist < 10 pts', async () => {
    mockSql.mockResolvedValueOnce([
      { ...APRIL23_CANDIDATE, strike: 7138, spot_at_event: 7142.45 },
    ]);
    const fires = await detectPutLottery('2026-04-23');
    expect(fires).toHaveLength(0);
  });

  it('rejects when entry_px > ENTRY_PX_MAX ($1.00 hard filter)', async () => {
    mockSql.mockResolvedValueOnce([APRIL23_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(APRIL23_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('500000000', '0.8')]);
    mockSql.mockResolvedValueOnce([{ price: '2.50' }]); // > $1 → hard reject

    const fires = await detectPutLottery('2026-04-23');
    expect(fires).toHaveLength(0);
  });

  it('rejects when entry_px is null (no trade within 5min of fire)', async () => {
    mockSql.mockResolvedValueOnce([APRIL23_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(APRIL23_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('500000000', '0.8')]);
    mockSql.mockResolvedValueOnce([]); // fetchEntryPx → no row

    const fires = await detectPutLottery('2026-04-23');
    expect(fires).toHaveLength(0);
  });
});

describe('detectCallLotteryAllForDate — historical backfill variant', () => {
  it('emits one fire per qualifying slot — not just the latest', async () => {
    // Two slot pairs in the same expiry, both qualifying. The
    // all-day variant should fire on BOTH, while the live variant
    // would only see the latest.
    const slot1 = {
      captured_at: '2026-05-18T16:00:00Z',
      strike: 7400,
      greek_post: -5000,
      greek_prior: -2000,
      greek_delta: -3000,
      spot_at_event: 7380,
      lvl_rank: 0.92,
      chg_rank: 0.98,
    };
    const slot2 = {
      captured_at: '2026-05-18T18:43:12Z',
      strike: 7380,
      greek_post: -7403.4,
      greek_prior: -2890.1,
      greek_delta: -4513.3,
      spot_at_event: 7362.14,
      lvl_rank: 0.95,
      chg_rank: 0.999,
    };
    // fetchAllCandidatesForExpiry returns both rows
    mockSql.mockResolvedValueOnce([slot1, slot2]);
    // Per-slot calls (feed check, gex, qqq, entry, vix) — slot1 first
    mockSql.mockResolvedValueOnce(currentSlot(slot1.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('-500000000', '0.5')]);
    mockSql.mockResolvedValueOnce([{ sum_call: '600000', sum_put: '400000' }]);
    mockSql.mockResolvedValueOnce([{ price: '0.15' }]);
    mockSql.mockResolvedValueOnce([vixRow('17.5')]);
    // slot2
    mockSql.mockResolvedValueOnce(currentSlot(slot2.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('-974008661', '-3.58')]);
    mockSql.mockResolvedValueOnce([{ sum_call: '800000', sum_put: '200000' }]);
    mockSql.mockResolvedValueOnce([{ price: '0.10' }]);
    mockSql.mockResolvedValueOnce([vixRow('18.31')]);

    const fires = await detectCallLotteryAllForDate('2026-05-18');
    expect(fires).toHaveLength(2);
    expect(fires[0]!.eventStrike).toBe(7400);
    expect(fires[1]!.eventStrike).toBe(7380);
    // Both rows go through the same v3 strict filter
    expect(fires[0]!.v3StrictPass).toBe(true);
    expect(fires[1]!.v3StrictPass).toBe(true);
  });

  it('still applies the v3 strict filter on each historical candidate', async () => {
    // One qualifying candidate + one disqualifying (lvl_rank too low)
    const ok = {
      captured_at: '2026-04-23T17:00:00Z',
      strike: 7170,
      greek_post: -6000,
      greek_prior: -2500,
      greek_delta: -3500,
      spot_at_event: 7140,
      lvl_rank: 0.93,
      chg_rank: 0.97,
    };
    const rejected = {
      captured_at: '2026-04-23T17:10:00Z',
      strike: 7180,
      greek_post: -6200,
      greek_prior: -2600,
      greek_delta: -3600,
      spot_at_event: 7140,
      lvl_rank: 0.55, // < 0.9 RANK_FLOOR
      chg_rank: 0.97,
    };
    mockSql.mockResolvedValueOnce([ok, rejected]);
    // Only the ok row should reach augmentation
    mockSql.mockResolvedValueOnce(currentSlot(ok.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('-500000000', '0.7')]);
    mockSql.mockResolvedValueOnce([{ sum_call: '600000', sum_put: '400000' }]);
    mockSql.mockResolvedValueOnce([{ price: '0.20' }]);
    mockSql.mockResolvedValueOnce([vixRow('20.1')]);

    const fires = await detectCallLotteryAllForDate('2026-04-23');
    expect(fires).toHaveLength(1);
    expect(fires[0]!.eventStrike).toBe(7170);
  });
});

describe('detectPutLotteryAllForDate — historical backfill variant', () => {
  it('emits fires across multiple slots for a single expiry', async () => {
    const slot1 = {
      captured_at: '2026-04-23T15:00:00Z',
      strike: 7100,
      greek_post: 5000,
      greek_prior: 1000,
      greek_delta: 4000,
      spot_at_event: 7140,
      lvl_rank: 0.6,
      chg_rank: 0.99,
    };
    const slot2 = {
      captured_at: '2026-04-23T18:00:00Z',
      strike: 7050,
      greek_post: -3500,
      greek_prior: 200,
      greek_delta: -3700,
      spot_at_event: 7080,
      lvl_rank: 0.7,
      chg_rank: 0.95,
    };
    mockSql.mockResolvedValueOnce([slot1, slot2]);
    // slot1 augmentation
    mockSql.mockResolvedValueOnce(currentSlot(slot1.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('300000000', '-0.6')]);
    mockSql.mockResolvedValueOnce([{ price: '0.42' }]);
    mockSql.mockResolvedValueOnce([vixRow('20.5')]);
    // slot2 augmentation
    mockSql.mockResolvedValueOnce(currentSlot(slot2.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('200000000', '0.8')]);
    mockSql.mockResolvedValueOnce([{ price: '0.60' }]);
    mockSql.mockResolvedValueOnce([vixRow('21.0')]);

    const fires = await detectPutLotteryAllForDate('2026-04-23');
    expect(fires).toHaveLength(2);
    expect(fires.map((f) => f.eventStrike).sort()).toEqual([7050, 7100]);
    // Both should be v3StrictPass + put_lottery
    expect(fires.every((f) => f.fireType === 'put_lottery')).toBe(true);
  });

  it('rejects per-slot rows that fail the call_ratio gate', async () => {
    const ok = {
      captured_at: '2026-04-22T16:00:00Z',
      strike: 7090,
      greek_post: 4000,
      greek_prior: 500,
      greek_delta: 3500,
      spot_at_event: 7115,
      lvl_rank: 0.5,
      chg_rank: 0.96,
    };
    const tooCallHeavy = {
      captured_at: '2026-04-22T16:10:00Z',
      strike: 7080,
      greek_post: 3800,
      greek_prior: 400,
      greek_delta: 3400,
      spot_at_event: 7115,
      lvl_rank: 0.5,
      chg_rank: 0.96,
    };
    mockSql.mockResolvedValueOnce([ok, tooCallHeavy]);
    // ok row passes
    mockSql.mockResolvedValueOnce(currentSlot(ok.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('300000000', '0.8')]);
    mockSql.mockResolvedValueOnce([{ price: '0.30' }]);
    mockSql.mockResolvedValueOnce([vixRow('20.0')]);
    // tooCallHeavy row's calls outweigh its puts, but not by more than 5 to 1
    // → filtered before entry_px / vix lookups
    mockSql.mockResolvedValueOnce(currentSlot(tooCallHeavy.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('300000000', String(1 / 1.9))]);

    const fires = await detectPutLotteryAllForDate('2026-04-22');
    expect(fires).toHaveLength(1);
    expect(fires[0]!.eventStrike).toBe(7090);
  });
});

describe('the GEX step — feed check, then the strike rule', () => {
  const DETECTORS = {
    call_lottery: {
      candidate: WONCE_CANDIDATE,
      live: detectCallLottery,
      backfill: detectCallLotteryAllForDate,
    },
    put_lottery: {
      candidate: APRIL23_CANDIDATE,
      live: detectPutLottery,
      backfill: detectPutLotteryAllForDate,
    },
  };
  type FireType = keyof typeof DETECTORS;
  type Reason =
    'no_good_ladder_today' | 'good_ladder_too_old' | 'strike_row_bad_ladder';
  const FIRE_TYPES: FireType[] = ['call_lottery', 'put_lottery'];
  const REFUSALS: [Reason, FireType][] = FIRE_TYPES.flatMap((fireType) =>
    (
      [
        'no_good_ladder_today',
        'good_ladder_too_old',
        'strike_row_bad_ladder',
      ] as const
    ).map((reason): [Reason, FireType] => [reason, fireType]),
  );

  /** The mocked queries whose SQL text holds `marker`. */
  const queriesWith = (marker: string) =>
    mockSql.mock.calls.filter(([strings]) =>
      (strings as string[]).join('?').includes(marker),
    );
  const feedChecks = () => queriesWith('HAVING');
  const strikeLookups = () => queriesWith('ladder_nonzero');

  /** A good ladder 301 s before the fire: one second too old. */
  const staleLadder = (fireTime: string) => [
    { timestamp: new Date(new Date(fireTime).getTime() - 301_000) },
  ];

  /** Queues one candidate whose GEX step refuses it for `reason`. */
  function queueRefusal(fireType: FireType, reason: Reason): void {
    const { candidate } = DETECTORS[fireType];
    mockSql.mockResolvedValueOnce([candidate]);
    if (reason === 'no_good_ladder_today') {
      mockSql.mockResolvedValueOnce([]);
    } else if (reason === 'good_ladder_too_old') {
      mockSql.mockResolvedValueOnce(staleLadder(candidate.captured_at));
    } else {
      mockSql.mockResolvedValueOnce(currentSlot(candidate.captured_at));
      mockSql.mockResolvedValueOnce([gexHit('500000000', '0.8', 9)]);
    }
  }

  /** Queues the reads a put candidate makes after its GEX step, to a fire. */
  function queuePutFire(): void {
    mockSql.mockResolvedValueOnce([gexHit('500000000', '0.8')]);
    mockSql.mockResolvedValueOnce([{ price: '0.42' }]);
    mockSql.mockResolvedValueOnce([vixRow('20.5')]);
  }

  /** The put candidate at a second strike, in the same slot. */
  const putAt = (strike: number) => ({
    ...APRIL23_CANDIDATE,
    strike,
    captured_at: new Date(APRIL23_CANDIDATE.captured_at),
  });

  it('runs the feed check once per slot, not per candidate, with Date captured_at', async () => {
    // Two Date instances of one instant, as Neon returns them row by row.
    const first = putAt(7105);
    const second = putAt(7100);
    expect(first.captured_at).not.toBe(second.captured_at);
    mockSql.mockResolvedValueOnce([first, second]);
    mockSql.mockResolvedValueOnce(currentSlot(first.captured_at));
    queuePutFire();
    queuePutFire();

    const fires = await detectPutLotteryAllForDate('2026-04-23');

    expect(feedChecks()).toHaveLength(1);
    expect(fires.map((f) => f.eventStrike)).toEqual([7105, 7100]);
  });

  it.each([
    ['call_lottery', { ...WONCE_CANDIDATE, strike: 7300 }],
    ['put_lottery', { ...APRIL23_CANDIDATE, strike: 7200 }],
  ] as const)(
    'a %s candidate dropped by a cheaper filter costs no feed check',
    async (fireType, candidate) => {
      mockSql.mockResolvedValueOnce([candidate]);

      expect(await DETECTORS[fireType].live('2026-05-18')).toEqual([]);

      expect(mockSql).toHaveBeenCalledTimes(1);
    },
  );

  it.each(FIRE_TYPES)(
    'a %s slot that is not current drops its candidates before the strike lookup',
    async (fireType) => {
      queueRefusal(fireType, 'no_good_ladder_today');

      expect(await DETECTORS[fireType].live('2026-05-18')).toEqual([]);

      expect(strikeLookups()).toHaveLength(0);
      expect(mockSql).toHaveBeenCalledTimes(2);
    },
  );

  it('a strike refused by the strike rule does not poison its slot', async () => {
    mockSql.mockResolvedValueOnce([putAt(7105), putAt(7100)]);
    mockSql.mockResolvedValueOnce(currentSlot(APRIL23_CANDIDATE.captured_at));
    mockSql.mockResolvedValueOnce([gexHit('500000000', '0.8', 9)]);
    queuePutFire();

    const fires = await detectPutLottery('2026-04-23');

    expect(fires.map((f) => f.eventStrike)).toEqual([7100]);
    expect(feedChecks()).toHaveLength(1);
    expect(strikeLookups()).toHaveLength(2);
  });

  it('keeps no slot result from one detector call to the next', async () => {
    queueRefusal('put_lottery', 'no_good_ladder_today');
    expect(await detectPutLottery('2026-04-23')).toEqual([]);

    mockSql.mockResolvedValueOnce([APRIL23_CANDIDATE]);
    mockSql.mockResolvedValueOnce(currentSlot(APRIL23_CANDIDATE.captured_at));
    queuePutFire();

    expect(await detectPutLottery('2026-04-23')).toHaveLength(1);
    expect(feedChecks()).toHaveLength(2);
  });

  it.each(FIRE_TYPES)(
    'a failed feed-check read throws from the %s detector',
    async (fireType) => {
      mockSql.mockResolvedValueOnce([DETECTORS[fireType].candidate]);
      mockSql.mockRejectedValueOnce(new Error('connection lost'));

      await expect(DETECTORS[fireType].live('2026-05-18')).rejects.toThrow(
        'connection lost',
      );

      expect(feedChecks()).toHaveLength(1);
      expect(strikeLookups()).toHaveLength(0);
    },
  );

  it.each(FIRE_TYPES)(
    'a failed strike-rule read throws from the %s detector',
    async (fireType) => {
      const { candidate } = DETECTORS[fireType];
      mockSql.mockResolvedValueOnce([candidate]);
      mockSql.mockResolvedValueOnce(currentSlot(candidate.captured_at));
      mockSql.mockRejectedValueOnce(new Error('connection lost'));

      await expect(DETECTORS[fireType].live('2026-05-18')).rejects.toThrow(
        'connection lost',
      );

      expect(strikeLookups()).toHaveLength(1);
    },
  );

  it.each(REFUSALS)(
    'a live %s refusal (%s) counts periscope_lottery.gex_not_current',
    async (reason, fireType) => {
      queueRefusal(fireType, reason);

      expect(await DETECTORS[fireType].live('2026-05-18')).toEqual([]);

      expect(Sentry.metrics.count).toHaveBeenCalledTimes(1);
      expect(Sentry.metrics.count).toHaveBeenCalledWith(
        'periscope_lottery.gex_not_current',
        1,
        { attributes: { reason, fire_type: fireType } },
      );
    },
  );

  it.each(REFUSALS)(
    'an AllForDate refusal logs its reason but counts nothing (%s, %s)',
    async (reason, fireType) => {
      queueRefusal(fireType, reason);

      expect(await DETECTORS[fireType].backfill('2026-05-18')).toEqual([]);

      expect(logger.info).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ fireType, reason }),
        expect.any(String),
      );
      expect(Sentry.metrics.count).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['no_good_ladder_today', null, null],
    ['good_ladder_too_old', '2026-04-23T14:54:59.000Z', 301],
  ] as const)(
    'logs a %s slot with the newest good ladder and its age',
    async (reason, ladderTs, ageSec) => {
      queueRefusal('put_lottery', reason);

      await detectPutLottery('2026-04-23');

      expect(logger.info).toHaveBeenCalledWith(
        {
          fireType: 'put_lottery',
          fireTime: '2026-04-23T15:00:00.000Z',
          reason,
          ladderTs,
          ageSec,
        },
        'periscope lottery slot refused: GEX reading not current',
      );
    },
  );

  it("logs a strike refusal with the strike and the row's timestamp", async () => {
    queueRefusal('put_lottery', 'strike_row_bad_ladder');

    await detectPutLottery('2026-04-23');

    expect(logger.info).toHaveBeenCalledWith(
      {
        fireType: 'put_lottery',
        fireTime: '2026-04-23T15:00:00.000Z',
        reason: 'strike_row_bad_ladder',
        strike: 7105,
        rowTs: GEX_ROW_TS,
      },
      'periscope lottery candidate refused: strike row from a bad ladder',
    );
  });

  it('a refused slot with three candidates logs once and counts once in one detector call', async () => {
    mockSql.mockResolvedValueOnce([putAt(7105), putAt(7100), putAt(7095)]);
    mockSql.mockResolvedValueOnce([]); // feed check

    expect(await detectPutLottery('2026-04-23')).toEqual([]);

    expect(mockSql).toHaveBeenCalledTimes(2);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(Sentry.metrics.count).toHaveBeenCalledTimes(1);
  });

  it.each(FIRE_TYPES)(
    'a live %s refusal on an unreadable ladder time is a clean no-fire',
    async (fireType) => {
      const { candidate, live } = DETECTORS[fireType];
      mockSql.mockResolvedValueOnce([candidate]);
      mockSql.mockResolvedValueOnce([{ timestamp: 'not a time' }]);

      await expect(live('2026-05-18')).resolves.toEqual([]);

      expect(logger.info).toHaveBeenCalledWith(
        {
          fireType,
          fireTime: new Date(candidate.captured_at).toISOString(),
          reason: 'good_ladder_too_old',
          ladderTs: null,
          ageSec: Number.NaN,
        },
        'periscope lottery slot refused: GEX reading not current',
      );
      expect(Sentry.metrics.count).toHaveBeenCalledWith(
        'periscope_lottery.gex_not_current',
        1,
        { attributes: { reason: 'good_ladder_too_old', fire_type: fireType } },
      );
    },
  );

  it.each(FIRE_TYPES)(
    'a live %s strike refusal on an unreadable row time is a clean no-fire',
    async (fireType) => {
      const { candidate, live } = DETECTORS[fireType];
      mockSql.mockResolvedValueOnce([candidate]);
      mockSql.mockResolvedValueOnce(currentSlot(candidate.captured_at));
      mockSql.mockResolvedValueOnce([
        { ...gexHit('500000000', '0.8', 9), timestamp: 'not a time' },
      ]);

      await expect(live('2026-05-18')).resolves.toEqual([]);

      expect(logger.info).toHaveBeenCalledWith(
        {
          fireType,
          fireTime: new Date(candidate.captured_at).toISOString(),
          reason: 'strike_row_bad_ladder',
          strike: candidate.strike,
          rowTs: null,
        },
        'periscope lottery candidate refused: strike row from a bad ladder',
      );
      expect(Sentry.metrics.count).toHaveBeenCalledWith(
        'periscope_lottery.gex_not_current',
        1,
        {
          attributes: {
            reason: 'strike_row_bad_ladder',
            fire_type: fireType,
          },
        },
      );
    },
  );
});

describe('SPX spot lookup — priced by index_price_at on the event ET session date', () => {
  // Text pin only: each variant's SQL carries the call and its date bound. The
  // behavior (the last closed bar, the opening print in the first minute, no
  // spot on a day with no such bar, so no fire) is proven on real SQL in
  // periscope-lottery-spot-session-pglite.test.ts.
  const variants = [
    ['live call', detectCallLottery],
    ['live put', detectPutLottery],
    ['backfill call', detectCallLotteryAllForDate],
    ['backfill put', detectPutLotteryAllForDate],
  ] as const;

  it.each(variants)(
    "%s prices the spot with index_price_at on the event's own ET date",
    async (_name, detect) => {
      mockSql.mockResolvedValueOnce([]);
      await detect('2026-05-18');
      const sqlText = (mockSql.mock.calls[0]![0] as string[])
        .join('?')
        .replace(/\s+/g, ' ');
      expect(sqlText).toContain(
        '(SELECT price FROM index_price_at(' +
          "'SPX', (c.captured_at AT TIME ZONE 'America/New_York')::date, " +
          'c.captured_at)) AS spot_at_event',
      );
      // The old inline bar lookup is gone, not merely joined by the new call.
      expect(sqlText).not.toContain('index_candles_1m');
    },
  );
});

describe('backfill variants — GEXBot-era rows are opt-in', () => {
  const CUTOVER = '2026-05-26T17:20:00Z';
  // mockSql is a tagged template: calls are (strings, ...values).
  const interpolated = (): unknown[] => mockSql.mock.calls[0]!.slice(1);

  it.each([
    ['call', detectCallLotteryAllForDate],
    ['put', detectPutLotteryAllForDate],
  ] as const)(
    '%s default bounds the snapshot read at the GEXBot cutover',
    async (_side, detect) => {
      mockSql.mockResolvedValueOnce([]);
      await detect('2026-05-26');
      expect(interpolated()).toContain(CUTOVER);
      const sqlText = (mockSql.mock.calls[0]![0] as string[]).join('?');
      expect(sqlText).toContain('captured_at <');
    },
  );

  it.each([
    ['call', detectCallLotteryAllForDate],
    ['put', detectPutLotteryAllForDate],
  ] as const)(
    '%s includeGexbot lifts the bound (null cutoff)',
    async (_side, detect) => {
      mockSql.mockResolvedValueOnce([]);
      await detect('2026-05-26', { includeGexbot: true });
      expect(interpolated()).not.toContain(CUTOVER);
      expect(interpolated()).toContain(null);
    },
  );
});
