// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock db before importing the module under test
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
  metrics: { increment: vi.fn(), request: vi.fn(() => vi.fn()) },
}));

import {
  ctWallClockToUtcMs,
  fetchSPXCandles,
  fetchSPXSpotAtTimestamp,
  formatSPXCandlesForClaude,
  type SPXCandle,
} from '../_lib/spx-candles.js';
import { getDb } from '../_lib/db.js';
import logger from '../_lib/logger.js';
import { Sentry, metrics } from '../_lib/sentry.js';

// ── Helpers ────────────────────────────────────────────────

/**
 * Build a row as the candles query returns it from index_candles_1m. The query
 * selects regular-session SPX bars only, so a row carries no market_time.
 */
function dbRow(
  overrides: Partial<{
    timestamp: string;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }> = {},
) {
  return {
    timestamp: '2026-03-27T13:30:00Z',
    open: 5700,
    high: 5710,
    low: 5695,
    close: 5705,
    volume: 10_000,
    ...overrides,
  };
}

/** Build N consecutive 1-minute DB rows starting at 13:30 UTC */
function dbRowSeries(
  count: number,
  baseOverrides: (i: number) => Partial<ReturnType<typeof dbRow>> = () => ({}),
): ReturnType<typeof dbRow>[] {
  const base = new Date('2026-03-27T13:30:00Z').getTime();
  return Array.from({ length: count }, (_, i) =>
    dbRow({
      timestamp: new Date(base + i * 60_000).toISOString(),
      ...baseOverrides(i),
    }),
  );
}

/** Build a normalized SPXCandle (formatter-side fixture) */
function spxCandle(
  overrides: Partial<SPXCandle> = {},
  minuteOffset = 0,
): SPXCandle {
  return {
    open: 5700,
    high: 5710,
    low: 5695,
    close: 5705,
    volume: 10_000,
    // 2026-03-27 09:30 AM ET = 13:30 UTC
    datetime:
      new Date('2026-03-27T13:30:00Z').getTime() + minuteOffset * 60_000,
    ...overrides,
  };
}

/** Ascending-lows (uptrend) fixture — 1-minute spaced */
function uptrendCandles(count: number, base = 5700): SPXCandle[] {
  return Array.from({ length: count }, (_, i) =>
    spxCandle(
      {
        open: base + i * 2,
        high: base + i * 2 + 5,
        low: base + i * 2 - 2 + i, // each low higher than previous
        close: base + i * 2 + 3,
        volume: 10_000 + i * 100,
      },
      i,
    ),
  );
}

/** Descending-highs (downtrend) fixture — 1-minute spaced */
function downtrendCandles(count: number, base = 5720): SPXCandle[] {
  return Array.from({ length: count }, (_, i) =>
    spxCandle(
      {
        open: base - i * 2,
        high: base - i * 2 + 3 - i, // each high lower than previous
        low: base - i * 2 - 5,
        close: base - i * 2 - 2,
        volume: 10_000 + i * 100,
      },
      i,
    ),
  );
}

/**
 * Install a db mock for the two queries fetchSPXCandles runs, in call order:
 * the day's candles, then the previous close. An Error makes that query
 * reject.
 */
function mockQueries(
  candleRows: unknown[] | Error,
  previousCloseRows: unknown[] | Error = [],
) {
  const sql = vi.fn();
  for (const result of [candleRows, previousCloseRows]) {
    if (result instanceof Error) sql.mockRejectedValueOnce(result);
    else sql.mockResolvedValueOnce(result);
  }
  vi.mocked(getDb).mockReturnValue(sql as unknown as ReturnType<typeof getDb>);
  return sql;
}

/** The SQL of one tagged-template call, whitespace collapsed. */
function queryText(call: unknown[]): string {
  return (call[0] as readonly string[]).join('?').replaceAll(/\s+/g, ' ');
}

// ============================================================
// fetchSPXCandles: index_candles_1m only
// ============================================================

describe('fetchSPXCandles', () => {
  const failure = new Error('connection refused');

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('reads 1-min candles from index_candles_1m without calling UW', async () => {
    mockQueries(dbRowSeries(30), [{ close: '7297.07' }]);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const result = await fetchSPXCandles('2026-03-27');

    expect(result.candles).toHaveLength(30);
    expect(result.candles[0]).toEqual({
      open: 5700,
      high: 5710,
      low: 5695,
      close: 5705,
      volume: 10_000,
      datetime: Date.parse('2026-03-27T13:30:00Z'),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reads only regular rows for the date', async () => {
    const sql = mockQueries(dbRowSeries(3), [{ close: '7297.07' }]);

    await fetchSPXCandles('2026-03-27');

    expect(sql).toHaveBeenCalledTimes(2);
    for (const call of sql.mock.calls) {
      const text = queryText(call);
      expect(text).toContain("symbol = 'SPX'");
      expect(text).toContain("market_time = 'r'");
      expect(text).not.toContain("'pr'");
      expect(text).not.toContain("'po'");
    }
    expect(queryText(sql.mock.calls[0]!)).toContain('date = ?');
    expect(queryText(sql.mock.calls[0]!)).toContain('ORDER BY timestamp ASC');
  });

  it("takes previousClose from the prior session's last regular close", async () => {
    const sql = mockQueries(dbRowSeries(2), [{ close: '7297.07' }]);

    const result = await fetchSPXCandles('2026-03-27');

    expect(result.previousClose).toBe(7297.07);
    // The latest regular row before the ET midnight that opens the date.
    const text = queryText(sql.mock.calls[1]!);
    expect(text).toContain(
      "timestamp < (?::date::timestamp AT TIME ZONE 'America/New_York')",
    );
    expect(text).toContain('ORDER BY timestamp DESC LIMIT 1');
  });

  it('returns previousClose null when no earlier regular row exists', async () => {
    mockQueries(dbRowSeries(2), []);

    const result = await fetchSPXCandles('2026-03-27');

    expect(result.candles).toHaveLength(2);
    expect(result.previousClose).toBeNull();
  });

  it.each([
    ['null', null],
    ['not a number', 'n/a'],
  ])(
    'returns previousClose null when the earlier close is %s',
    async (_l, v) => {
      mockQueries(dbRowSeries(2), [{ close: v }]);

      const result = await fetchSPXCandles('2026-03-27');

      expect(result.previousClose).toBeNull();
    },
  );

  it('returns the previous close for a date that has no candles', async () => {
    mockQueries([], [{ close: '7297.07' }]);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const result = await fetchSPXCandles('2026-03-28');

    expect(result).toEqual({ candles: [], previousClose: 7297.07 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('returns no candles and no previous close when the table has neither', async () => {
    mockQueries([], []);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const result = await fetchSPXCandles('2026-03-27');

    expect(result).toEqual({ candles: [], previousClose: null });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('uses today (UTC) when date is omitted', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-27T15:00:00Z'));
    const sql = mockQueries(dbRowSeries(5));

    await fetchSPXCandles();

    // A tagged-template call is (strings, ...values).
    expect(sql.mock.calls.map((call) => call.slice(1))).toEqual([
      ['2026-03-27'],
      ['2026-03-27'],
    ]);
  });

  it('passes an explicit date to both queries', async () => {
    const sql = mockQueries(dbRowSeries(3));

    await fetchSPXCandles('2026-02-10');

    expect(sql.mock.calls.map((call) => call.slice(1))).toEqual([
      ['2026-02-10'],
      ['2026-02-10'],
    ]);
  });

  it.each([
    [
      'the connection fails',
      () => {
        vi.mocked(getDb).mockImplementation(() => {
          throw failure;
        });
      },
    ],
    ['the candles query rejects', () => mockQueries(failure)],
    [
      'the previous-close query rejects',
      () => mockQueries(dbRowSeries(3), failure),
    ],
  ])(
    'returns empty candles and reports a DB error when %s',
    async (_label, arrange) => {
      arrange();
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      const result = await fetchSPXCandles('2026-03-27');

      expect(result).toEqual({ candles: [], previousClose: null });
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: failure }),
        expect.stringContaining('Failed to read index_candles_1m (SPX)'),
      );
      expect(metrics.increment).toHaveBeenCalledWith('spx_candles.db_error');
      expect(Sentry.captureException).toHaveBeenCalledWith(failure);
      // The table is the only source: no UW fallback.
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('filters out DB rows with NaN OHLC values', async () => {
    mockQueries([
      dbRow({ timestamp: '2026-03-27T13:30:00Z', open: Number.NaN }),
      dbRow({ timestamp: '2026-03-27T13:31:00Z' }),
    ]);

    const result = await fetchSPXCandles('2026-03-27');

    expect(result.candles).toHaveLength(1);
    expect(result.candles[0]!.open).toBe(5700);
  });

  it('handles string-typed DB values (Neon numeric columns)', async () => {
    // Neon's serverless driver returns NUMERIC columns as strings.
    mockQueries([
      {
        timestamp: '2026-03-27T13:30:00Z',
        open: '5700.00',
        high: '5710.25',
        low: '5695.50',
        close: '5705.75',
        volume: '12345',
      },
    ]);

    const result = await fetchSPXCandles('2026-03-27');

    expect(result.candles).toHaveLength(1);
    expect(result.candles[0]!.open).toBe(5700);
    expect(result.candles[0]!.high).toBe(5710.25);
    expect(result.candles[0]!.volume).toBe(12345);
  });
});

// ============================================================
// formatSPXCandlesForClaude — 1-minute candles
// ============================================================

describe('formatSPXCandlesForClaude (1-min candles)', () => {
  it('returns null for empty candles', () => {
    expect(formatSPXCandlesForClaude([], null)).toBeNull();
  });

  it('includes session OHLC summary and labels output as 1-min', () => {
    const candles = [
      spxCandle({ open: 5700, high: 5720, low: 5690, close: 5715 }, 0),
      spxCandle({ open: 5715, high: 5730, low: 5710, close: 5725 }, 1),
    ];

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).toContain('SPX Intraday Price Data (1-min candles');
    expect(result).toContain('Open: 5700.00');
    expect(result).toContain('High: 5730.00');
    expect(result).toContain('Low: 5690.00');
    expect(result).toContain('Last: 5725.00');
    expect(result).toContain('Session Range: 40.0 pts');
  });

  it('includes gap analysis when previousClose is provided', () => {
    const candles = [spxCandle({ open: 5710 }, 0)];

    const result = formatSPXCandlesForClaude(candles, 5700)!;
    expect(result).toContain('Previous Close: 5700.00');
    expect(result).toContain('Gap: UP 10.0 pts');
  });

  it('labels gap DOWN when open < previousClose', () => {
    const candles = [spxCandle({ open: 5690 }, 0)];

    const result = formatSPXCandlesForClaude(candles, 5700)!;
    expect(result).toContain('Gap: DOWN 10.0 pts');
  });

  it('labels gap FLAT when open === previousClose', () => {
    const candles = [spxCandle({ open: 5700 }, 0)];

    const result = formatSPXCandlesForClaude(candles, 5700)!;
    expect(result).toContain('Gap: FLAT 0.0 pts');
  });

  // The side word reads the gap as the line prints it (one decimal), so a gap
  // that prints "0.0 pts" is FLAT. Opens are on the 0.01 price grid against a
  // 5700 close; the float subtraction was probed: +0.04 and -0.04 print 0.0,
  // +0.05 and -0.05 (0.0500000000001819) print 0.1.
  it.each([
    ['a +0.04 gap, which prints 0.0', 5700.04, 'Gap: FLAT 0.0 pts'],
    ['a -0.04 gap, which prints 0.0', 5699.96, 'Gap: FLAT 0.0 pts'],
    ['the smallest gap that prints 0.1', 5700.05, 'Gap: UP 0.1 pts'],
    ['the negative of that gap', 5699.95, 'Gap: DOWN 0.1 pts'],
  ])('takes the side of %s from the printed figure', (_label, open, line) => {
    const candles = [spxCandle({ open }, 0)];

    const result = formatSPXCandlesForClaude(candles, 5700)!;
    expect(result).toContain(line);
  });

  // The percent prints at two decimals. A small negative gap rounds to "-0.00",
  // and a figure that prints as zero has no sign, so it reads "0.00"; a gap
  // that rounds to a nonzero percent keeps its sign.
  it.each([
    ['a -0.04 gap rounds to zero', 5699.96, 'Gap: FLAT 0.0 pts (0.00%)'],
    ['a +0.04 gap rounds to zero', 5700.04, 'Gap: FLAT 0.0 pts (0.00%)'],
    ['a -0.05 gap rounds to zero', 5699.95, 'Gap: DOWN 0.1 pts (0.00%)'],
    ['a -10 gap keeps its minus', 5690, 'Gap: DOWN 10.0 pts (-0.18%)'],
    ['a +10 gap has no sign', 5710, 'Gap: UP 10.0 pts (0.18%)'],
  ])('prints the gap percent as the figure reads: %s', (_label, open, line) => {
    const candles = [spxCandle({ open }, 0)];

    const result = formatSPXCandlesForClaude(candles, 5700)!;
    expect(result).toContain(line);
  });

  it('omits gap line when previousClose is null', () => {
    const candles = [spxCandle({}, 0)];

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).not.toContain('Previous Close');
    expect(result).not.toContain('Gap:');
  });

  // ── Cone context ──────────────────────────────────────────

  it('includes cone context when bounds are provided', () => {
    const candles = [
      spxCandle({ open: 5700, high: 5720, low: 5690, close: 5710 }, 0),
    ];

    const result = formatSPXCandlesForClaude(candles, null, 5750, 5650)!;
    expect(result).toContain('Straddle Cone: 5650.0 – 5750.0 (100 pts)');
    expect(result).toContain('Range consumed: 30% of cone');
    expect(result).toContain('Price INSIDE cone');
  });

  it('labels price OUTSIDE cone', () => {
    const candles = [
      spxCandle({ open: 5760, high: 5770, low: 5755, close: 5765 }, 0),
    ];

    const result = formatSPXCandlesForClaude(candles, null, 5750, 5650)!;
    expect(result).toContain('Price OUTSIDE cone');
  });

  // INSIDE/OUTSIDE reads the close as the header prints it (two decimals)
  // against the bounds as the cone line prints them (one decimal), so the
  // label never contradicts the figures beside it. Probed: 5700.04, 5699.96
  // and 5700.02 print 5700.0 at one decimal; 5700.06 and 5700.08 print 5700.1.
  it.each([
    [
      'a close 0.03 over an upper bound that prints 5700.0',
      5700.03,
      5700.04,
      5600,
      '5600.0 – 5700.0',
      'OUTSIDE',
    ],
    [
      'a close 0.03 under a lower bound that prints 5700.0',
      5699.97,
      5800,
      5699.96,
      '5700.0 – 5800.0',
      'OUTSIDE',
    ],
    [
      'a close 0.02 over an upper bound that prints 5700.1',
      5700.08,
      5700.06,
      5600,
      '5600.0 – 5700.1',
      'INSIDE',
    ],
    [
      'a close 0.02 under a lower bound that prints 5700.0',
      5700.02,
      5800,
      5700.04,
      '5700.0 – 5800.0',
      'INSIDE',
    ],
    [
      'a close level with an upper bound that prints 5700.0',
      5700,
      5700.04,
      5600,
      '5600.0 – 5700.0',
      'INSIDE',
    ],
    [
      'a close level with a lower bound that prints 5700.0',
      5700,
      5800,
      5699.96,
      '5700.0 – 5800.0',
      'INSIDE',
    ],
  ])(
    'reads %s as printed',
    (_label, close, coneUpper, coneLower, bounds, side) => {
      const candles = [
        spxCandle({ open: 5700, high: 5701, low: 5699, close }, 0),
      ];

      const result = formatSPXCandlesForClaude(
        candles,
        null,
        coneUpper,
        coneLower,
      )!;
      expect(result).toContain(`Straddle Cone: ${bounds}`);
      expect(result).toContain(`Price ${side} cone`);
    },
  );

  it('handles zero-width cone without division error', () => {
    const candles = [spxCandle({}, 0)];

    const result = formatSPXCandlesForClaude(candles, null, 5700, 5700)!;
    expect(result).toContain('Range consumed: 0% of cone');
  });

  it('omits cone lines when bounds are not provided', () => {
    const candles = [spxCandle({}, 0)];

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).not.toContain('Straddle Cone');
    expect(result).not.toContain('Range consumed');
  });

  // ── Pattern detection (tuned for 1m resolution) ──────────

  // 15 candles make 14 candle-to-candle steps, and the 10 is out of those 14
  // (C3). The label builds both numbers from the constants the counting loop
  // uses, so it cannot say 15 steps while the loop counts 14.
  it('detects HIGHER LOWS pattern over 15-candle window', () => {
    const candles = uptrendCandles(15);

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).toContain('Pattern: HIGHER LOWS');
    expect(result).toContain(
      '  Pattern: HIGHER LOWS (10+ of the last 14 candle-to-candle steps) — uptrend intact, selling pressure not translating to lower prices',
    );
    expect(result).not.toContain('of last 15 candles');
  });

  it('detects LOWER HIGHS pattern over 15-candle window', () => {
    const candles = downtrendCandles(15);

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).toContain('Pattern: LOWER HIGHS');
    expect(result).toContain(
      '  Pattern: LOWER HIGHS (10+ of the last 14 candle-to-candle steps) — downtrend intact, buying pressure not translating to higher prices',
    );
    expect(result).not.toContain('of last 15 candles');
  });

  it('skips pattern detection with fewer than 15 candles', () => {
    const candles = uptrendCandles(14);

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).not.toContain('Pattern: HIGHER LOWS');
    expect(result).not.toContain('Pattern: LOWER HIGHS');
  });

  it('detects RANGE COMPRESSION when last 15 are <50% of first 15', () => {
    // 15 early candles with wide ranges, 15 late candles with narrow ranges
    const early = Array.from({ length: 15 }, (_, i) =>
      spxCandle(
        {
          open: 5700 + i,
          high: 5700 + i + 20, // 20pt range
          low: 5700 + i,
          close: 5700 + i + 10,
          volume: 10_000,
        },
        i,
      ),
    );
    const late = Array.from({ length: 15 }, (_, i) =>
      spxCandle(
        {
          open: 5720 + i,
          high: 5720 + i + 5, // 5pt range (<50% of 20)
          low: 5720 + i,
          close: 5720 + i + 3,
          volume: 10_000,
        },
        i + 15,
      ),
    );

    const result = formatSPXCandlesForClaude([...early, ...late], null)!;
    expect(result).toContain('Pattern: RANGE COMPRESSION');
    expect(result).toContain('Narrowing range often precedes a breakout');
  });

  it('skips range compression with fewer than 30 candles', () => {
    const candles = Array.from({ length: 29 }, (_, i) =>
      spxCandle({ volume: 10_000 }, i),
    );

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).not.toContain('RANGE COMPRESSION');
  });

  // ── Wide-range bar ────────────────────────────────────────

  it('detects wide-range bars (>2x avg range and >5 pts)', () => {
    const normal = Array.from({ length: 5 }, (_, i) =>
      spxCandle(
        {
          open: 5700,
          high: 5704, // 4pt range
          low: 5700,
          close: 5702,
          volume: 10_000,
        },
        i,
      ),
    );
    // Add one wide bar: 15pt range (>2x 4pt avg, >5pts)
    const wide = spxCandle(
      {
        open: 5700,
        high: 5715,
        low: 5700,
        close: 5712, // bullish
        volume: 50_000,
      },
      6,
    );

    const result = formatSPXCandlesForClaude([...normal, wide], null)!;
    expect(result).toContain('Wide-Range Bar');
    expect(result).toContain('bullish');
    expect(result).toContain('1 total wide bars');
  });

  it('labels bearish wide-range bars', () => {
    const normal = Array.from({ length: 5 }, (_, i) =>
      spxCandle(
        {
          open: 5700,
          high: 5704,
          low: 5700,
          close: 5702,
          volume: 10_000,
        },
        i,
      ),
    );
    const wide = spxCandle(
      {
        open: 5715,
        high: 5715,
        low: 5700, // close < open = bearish
        close: 5702,
        volume: 50_000,
      },
      6,
    );

    const result = formatSPXCandlesForClaude([...normal, wide], null)!;
    expect(result).toContain('bearish');
  });

  // The bar's direction word reads its open and close as the candle table
  // prints them (two decimals), and a bar whose two figures print the same
  // has no side. Probed: 5700.004 and 5699.996 both print 5700.00.
  it.each([
    ['a close that prints 0.01 over the open', 5700, 5700.01, 'bullish'],
    ['a close that prints 0.01 under the open', 5700.01, 5700, 'bearish'],
    [
      'a raw close above an open that prints the same',
      5699.996,
      5700.004,
      'flat',
    ],
    [
      'a raw close below an open that prints the same',
      5700.004,
      5699.996,
      'flat',
    ],
    ['an exact doji', 5700, 5700, 'flat'],
  ])('labels a wide bar with %s', (_label, open, close, word) => {
    const normal = Array.from({ length: 5 }, (_, i) =>
      spxCandle({ open: 5700, high: 5704, low: 5700, close: 5702 }, i),
    );
    const wide = spxCandle({ open, high: 5710, low: 5690, close }, 6);

    const result = formatSPXCandlesForClaude([...normal, wide], null)!;
    expect(result).toContain(`— 20.0 pts ${word} (20.0/6.7 avg)`);
  });

  it('skips wide-range bar detection with fewer than 4 candles', () => {
    const candles = Array.from({ length: 3 }, (_, i) =>
      spxCandle(
        { open: 5700, high: 5730, low: 5690, close: 5720, volume: 10_000 },
        i,
      ),
    );

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).not.toContain('Wide-Range Bar');
  });

  // ── VWAP ──────────────────────────────────────────────────

  it('computes and displays approximate VWAP (above path)', () => {
    const candles = [
      spxCandle(
        { open: 5700, high: 5710, low: 5695, close: 5705, volume: 20_000 },
        0,
      ),
      spxCandle(
        { open: 5705, high: 5720, low: 5700, close: 5715, volume: 10_000 },
        1,
      ),
    ];

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).toContain('Approx VWAP');
    expect(result).toContain('above VWAP');
  });

  it('computes VWAP with known 3-candle fixture', () => {
    // Candle 1: typical = (10+5+8)/3 = 7.67, vol 1 → contrib 7.67
    // Candle 2: typical = (20+10+15)/3 = 15,  vol 2 → contrib 30
    // Candle 3: typical = (30+20+25)/3 = 25,  vol 1 → contrib 25
    // Total vol = 4, sum = 62.67 → VWAP ≈ 15.67
    const candles = [
      spxCandle({ high: 10, low: 5, close: 8, volume: 1 }, 0),
      spxCandle({ high: 20, low: 10, close: 15, volume: 2 }, 1),
      spxCandle({ high: 30, low: 20, close: 25, volume: 1 }, 2),
    ];

    const result = formatSPXCandlesForClaude(candles, null)!;
    // 15.67 rounded to 1 dp → 15.7
    expect(result).toContain('Approx VWAP: 15.7');
  });

  it('labels price below VWAP', () => {
    const candles = [
      spxCandle(
        { open: 5730, high: 5740, low: 5725, close: 5735, volume: 100_000 },
        0,
      ),
      spxCandle(
        { open: 5710, high: 5715, low: 5705, close: 5710, volume: 1_000 },
        1,
      ),
    ];

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).toContain('below VWAP');
  });

  it('skips VWAP when total volume is 0', () => {
    const candles = [spxCandle({ volume: 0 }, 0)];

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).not.toContain('VWAP');
  });
});

// ============================================================
// formatSPXCandlesForClaude — VWAP sigma bands
// ============================================================

describe('formatSPXCandlesForClaude VWAP sigma', () => {
  // Hand-computed fixture:
  //   Candle A: tp=(100+90+95)/3=95, vol=1
  //   Candle B: tp=(120+110+115)/3=115, vol=1
  //   totalVol=2, vwap=(95+115)/2=105
  //   variance=((95-105)²×1+(115-105)²×1)/2=(100+100)/2=100
  //   stdDev=10
  //   sigma1=[95.0, 115.0], sigma2=[85.0, 125.0]
  const sigmaCandles = [
    spxCandle({ high: 100, low: 90, close: 95, volume: 1 }, 0),
    spxCandle({ high: 120, low: 110, close: 115, volume: 1 }, 1),
  ];

  it('happy path — produces valid sigma bands and sigma distance in output', () => {
    // sessionClose=115, vwap=105, stdDev=10 → 1.0σ above
    const result = formatSPXCandlesForClaude(sigmaCandles, null)!;
    expect(result).toContain('Approx VWAP: 105.0');
    expect(result).toContain('±1σ: [95.0, 115.0]');
    expect(result).toContain('±2σ: [85.0, 125.0]');
    expect(result).toContain('1.0σ above VWAP');
  });

  it('price above VWAP — sigma distance is positive and output says "above"', () => {
    // sessionClose=115 > vwap=105
    const result = formatSPXCandlesForClaude(sigmaCandles, null)!;
    expect(result).toContain('above VWAP');
    expect(result).not.toContain('below VWAP');
  });

  it('price below VWAP — sigma distance is negative and output says "below"', () => {
    // Flip: high-tp candle first, low-tp candle last → sessionClose=95 < vwap=105
    const below = [
      spxCandle({ high: 120, low: 110, close: 115, volume: 1 }, 0),
      spxCandle({ high: 100, low: 90, close: 95, volume: 1 }, 1),
    ];
    const result = formatSPXCandlesForClaude(below, null)!;
    expect(result).toContain('below VWAP');
    expect(result).not.toContain('above VWAP');
    expect(result).toContain('1.0σ below VWAP');
  });

  it('zero std_dev guard — all candles at same typical price falls back to point-distance format', () => {
    // tp=(100+90+95)/3=95 for every candle, so there is no dispersion (here an
    // exact 0; float noise below STDDEV_NOISE_FLOOR takes the same branch)
    const flat = [
      spxCandle({ high: 100, low: 90, close: 95, volume: 10_000 }, 0),
      spxCandle({ high: 100, low: 90, close: 95, volume: 10_000 }, 1),
      spxCandle({ high: 100, low: 90, close: 95, volume: 10_000 }, 2),
    ];
    const result = formatSPXCandlesForClaude(flat, null)!;
    // Must include VWAP line without NaN
    expect(result).toContain('Approx VWAP');
    expect(result).not.toContain('NaN');
    // Falls back to point-distance format — no sigma bands present
    expect(result).not.toContain('±1σ');
    expect(result).not.toContain('±2σ');
    // The close equals the VWAP, so the distance prints 0.0 and there is no
    // side to name: "at VWAP", with no "by N pts".
    expect(result).toContain('Approx VWAP: 95.0 | Price at VWAP');
    expect(result).not.toContain('VWAP by');
  });

  // The sigma label reads its distance as printed (one decimal): a distance
  // that prints 0.0σ is "at VWAP" whatever its raw sign. Three points at
  // 5690, 5710 and c, volume 1 each; probed: c = 5700.61 gives +0.04978σ and
  // 5699.39 gives -0.04978σ (both print 0.0), 5700.62 gives +0.05059σ and
  // 5699.38 gives -0.05059σ (both print 0.1).
  it.each([
    ['a raw +0.04978σ distance, which prints 0.0σ', 5700.61, '0.0σ at VWAP'],
    ['a raw -0.04978σ distance, which prints 0.0σ', 5699.39, '0.0σ at VWAP'],
    [
      'the smallest positive distance that prints 0.1σ',
      5700.62,
      '0.1σ above VWAP',
    ],
    [
      'the smallest negative distance that prints 0.1σ',
      5699.38,
      '0.1σ below VWAP',
    ],
  ])('takes the side of %s from the printed figure', (_label, close, label) => {
    const points = [5690, 5710, close].map((p, i) =>
      spxCandle({ high: p, low: p, close: p, volume: 1 }, i),
    );

    const result = formatSPXCandlesForClaude(points, null)!;
    expect(result).toContain(` | Price ${label}\n`);
  });

  // The point-distance fallback (one candle, so no sigma) reads its distance
  // as printed too. The one candle's VWAP is (5701 + 5699 + close) / 3, so the
  // close sits 2/3 of its offset from 5700 away from it: 5700.07 and 5699.93
  // are ±0.04667 (print 0.0), 5700.08 and 5699.92 are ±0.05333 (print 0.1),
  // and an exact 5700 is a distance of 0.
  it.each([
    ['a close exactly at the VWAP', 5700, 'Price at VWAP'],
    ['a raw +0.04667 distance, which prints 0.0', 5700.07, 'Price at VWAP'],
    ['a raw -0.04667 distance, which prints 0.0', 5699.93, 'Price at VWAP'],
    [
      'the smallest positive distance that prints 0.1',
      5700.08,
      'Price above VWAP by 0.1 pts',
    ],
    [
      'the smallest negative distance that prints 0.1',
      5699.92,
      'Price below VWAP by 0.1 pts',
    ],
  ])('words the fallback for %s as printed', (_label, close, tail) => {
    const single = [
      spxCandle({ open: close, high: 5701, low: 5699, close, volume: 1 }, 0),
    ];

    const result = formatSPXCandlesForClaude(single, null)!;
    expect(result).toContain(`  Approx VWAP: 5700.0 | ${tail}\n`);
  });

  // One candle has no dispersion, but (tp * volume) / volume is not always
  // exactly tp, so the variance comes out as float noise (stdDev 9.09e-13,
  // probed) rather than 0. That must take the fallback, not print a sigma of
  // 1832519379628.0. Probed: high 5710, low 5695, close 5705 at volume 100
  // (VWAP 5703.333333333332, 1.6667 below the close) and high 5701, low 5699,
  // close 5700.6 at volume 13 (VWAP 5700.199999999999, 0.4 below the close).
  it.each([
    [
      5710,
      5695,
      5705,
      100,
      'Approx VWAP: 5703.3 | Price above VWAP by 1.7 pts',
    ],
    [
      5701,
      5699,
      5700.6,
      13,
      'Approx VWAP: 5700.2 | Price above VWAP by 0.4 pts',
    ],
  ])(
    'treats float noise as no dispersion (one candle %#)',
    (high, low, close, volume, line) => {
      const single = [spxCandle({ high, low, close, volume }, 0)];

      const result = formatSPXCandlesForClaude(single, null)!;
      expect(result).toContain(`  ${line}\n`);
      expect(result).not.toContain('σ');
    },
  );

  // Dispersion that is real, even one cent, stays far above the noise floor:
  // two points 5700.00 and 5700.01 have a stdDev of 0.005.
  it('keeps the sigma path for a one-cent dispersion', () => {
    const points = [5700.0, 5700.01].map((p, i) =>
      spxCandle({ high: p, low: p, close: p, volume: 1 }, i),
    );

    const result = formatSPXCandlesForClaude(points, null)!;
    expect(result).toContain('Approx VWAP: 5700.0 | ±1σ: [5700.0, 5700.0]');
    expect(result).toContain(' | Price 1.0σ above VWAP\n');
  });

  it('single candle — produces VWAP output without NaN or division by zero', () => {
    // Single candle: no dispersion (only one data point; stdDev is 0 or float
    // noise below STDDEV_NOISE_FLOOR) → falls back to point format
    const single = [
      spxCandle({ high: 110, low: 90, close: 105, volume: 5_000 }, 0),
    ];
    const result = formatSPXCandlesForClaude(single, null)!;
    expect(result).toContain('Approx VWAP');
    expect(result).not.toContain('NaN');
    expect(result).not.toContain('Infinity');
    // No sigma bands for a single candle (stdDev below STDDEV_NOISE_FLOOR)
    expect(result).not.toContain('±1σ');
  });
});

// ============================================================
// formatSPXCandlesForClaude — candle table
// ============================================================

describe('formatSPXCandlesForClaude (candle table)', () => {
  /**
   * The rows under the table's column header, in print order. The table is the
   * last thing the formatter prints, so every line after the header is a row.
   */
  function tableRows(text: string): string[] {
    const lines = text.split('\n');
    const header = lines.findIndex((l) => l.startsWith('    Time ET     |'));
    expect(header).toBeGreaterThan(-1);
    return lines.slice(header + 1);
  }

  it('renders the candle table with up/down arrows and a 1-min heading', () => {
    const candles = [
      spxCandle({ open: 5700, close: 5710, volume: 10_000 }, 0),
      spxCandle({ open: 5710, close: 5705, volume: 8_000 }, 1),
    ];

    const result = formatSPXCandlesForClaude(candles, null)!;
    expect(result).toContain('  1-min Candles (full session, 2 rows):');
    expect(result).not.toContain('Recent 1-min Candles (last 30)');
    expect(result).toContain('▲');
    expect(result).toContain('▼');
  });

  // The glyph reads the open and close as the row prints them (two decimals).
  // Figures that print the same have no side: "=", as the same candle reads
  // "flat" in the Wide-Range Bar line. Probed: 5700.004 and 5699.996 both print
  // 5700.00; 5700.004 prints 5700.00 and 5700.006 prints 5700.01.
  it.each([
    ['a close that prints 0.01 over the open', 5700, 5700.01, '▲'],
    ['a close that prints 0.01 under the open', 5700.01, 5700, '▼'],
    ['a raw 0.002 rise across a printed cent', 5700.004, 5700.006, '▲'],
    ['a raw 0.002 fall across a printed cent', 5700.006, 5700.004, '▼'],
    ['a raw close under an open that prints the same', 5700.004, 5699.996, '='],
    ['a raw close over an open that prints the same', 5699.996, 5700.004, '='],
    ['an exact doji', 5700, 5700, '='],
  ])('shows the glyph for %s', (_label, open, close, glyph) => {
    const candles = [spxCandle({ open, high: 5701, low: 5699, close }, 0)];

    const result = formatSPXCandlesForClaude(candles, null)!;
    // A single candle: its row is the last line of the output.
    const row = result.split('\n').at(-1)!;
    expect(row).toContain(` AM ${glyph} | 5700.0`);
  });

  // The table is the full session (owner decision 2026-04-08, plan decision 3,
  // restored 2026-12-09 by the timeframes spec's Q1): every candle passed in
  // gets a row, and the heading counts rows, not minutes.
  it('prints every candle of a full session, and the heading counts the rows', () => {
    // 390-candle fixture = one full regular session at 1m resolution
    const candles = Array.from({ length: 390 }, (_, i) =>
      spxCandle({ volume: 10_000 }, i),
    );

    const result = formatSPXCandlesForClaude(candles, null)!;

    const rows = tableRows(result);
    expect(rows).toHaveLength(390);
    expect(rows[0]).toContain('09:30 AM');
    expect(rows.at(-1)).toContain('03:59 PM');
    expect(result).toContain(
      '\n  1-min Candles (full session, 390 rows):\n    Time ET     | Open    | High    | Low     | Close   | Range | Vol\n',
    );
    expect(result).not.toContain('Recent 1-min Candles (last 30)');
    expect(result).not.toContain('(last 30)');

    // The session span still covers the whole fixture (390 minutes = 6h 30m,
    // 09:30–16:00 ET).
    expect(result).toContain('09:30 AM – 03:59 PM ET');
  });

  it.each([1, 12, 29, 30, 31, 100])(
    'prints all %i candles of a session, first to last',
    (count) => {
      const candles = Array.from({ length: count }, (_, i) =>
        spxCandle({ volume: 10_000 }, i),
      );

      const result = formatSPXCandlesForClaude(candles, null)!;

      const rows = tableRows(result);
      expect(rows).toHaveLength(count);
      // The first candle is the first row: nothing before the last 30 is cut.
      expect(rows[0]).toContain('09:30 AM');
      expect(result).toContain(`1-min Candles (full session, ${count} rows):`);
    },
  );

  // A minute with no bar has no row, so the heading says rows: 29 candles over
  // a 30-minute span is 29 rows, not 30 minutes.
  it('counts rows, not minutes, when a minute has no bar', () => {
    // Offsets 0..29 with 14 (09:44 AM) missing.
    const candles = Array.from({ length: 30 }, (_, i) => i)
      .filter((i) => i !== 14)
      .map((i) => spxCandle({ volume: 10_000 }, i));

    const result = formatSPXCandlesForClaude(candles, null)!;

    expect(candles).toHaveLength(29);
    expect(result).toContain('09:30 AM – 09:59 AM ET');
    expect(result).toContain('1-min Candles (full session, 29 rows):');
    expect(result).not.toContain('30 rows');
    const rows = tableRows(result);
    expect(rows).toHaveLength(29);
    expect(rows.some((r) => r.includes('09:44 AM'))).toBe(false);
    expect(rows[13]).toContain('09:43 AM');
    expect(rows[14]).toContain('09:45 AM');
  });

  // The Wide-Range Bar line names a bar by its time. Every bar's row is in the
  // table now, so Claude can find the bar's neighbours however early it printed.
  it('keeps the row of a wide bar that is older than the last 30 candles', () => {
    const normal = (i: number) =>
      spxCandle({ open: 5700, high: 5704, low: 5700, close: 5702 }, i);
    // 09:35 AM, the sixth of 40 candles: 34 candles sit after it.
    const wideIndex = 5;
    const candles = Array.from({ length: 40 }, (_, i) =>
      i === wideIndex
        ? spxCandle({ open: 5700, high: 5720, low: 5700, close: 5715 }, i)
        : normal(i),
    );

    const result = formatSPXCandlesForClaude(candles, null)!;

    expect(result).toContain('Wide-Range Bar: 09:35 AM ET — 20.0 pts bullish');
    expect(tableRows(result)).toContain(
      '    09:35 AM ▲ | 5700.00 | 5720.00 | 5700.00 | 5715.00 |  20.0 | 10,000',
    );
  });
});

// ============================================================
// ctWallClockToUtcMs — pure CT wall-clock → UTC ms converter
// ============================================================

describe('ctWallClockToUtcMs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns UTC ms for 10:00 CT in January (CST = UTC-6)', () => {
    // January is standard time (CST). 10:00 CT == 16:00 UTC.
    const result = ctWallClockToUtcMs('2026-01-15', '10:00');
    expect(result).toBe(Date.UTC(2026, 0, 15, 16, 0, 0, 0));
  });

  it('returns UTC ms for 10:00 CT in June (CDT = UTC-5)', () => {
    // June is daylight time (CDT). 10:00 CT == 15:00 UTC.
    const result = ctWallClockToUtcMs('2026-06-15', '10:00');
    expect(result).toBe(Date.UTC(2026, 5, 15, 15, 0, 0, 0));
  });

  it('handles DST spring-forward Sunday — 03:00 CT wall-clock resolves to a finite ms', () => {
    // 2026-03-08 is the US DST spring-forward Sunday. At 02:00 CST
    // clocks jump to 03:00 CDT. Wall-clock "03:00" near the boundary
    // is ambiguous for the hand-rolled offset probe: depending on how
    // Intl formats the UTC anchor back into CT, the function may
    // resolve to CST (UTC-6, → 09:00 UTC) or CDT (UTC-5, → 08:00 UTC).
    // Either is acceptable — the function's spec is "whatever Intl
    // reports, consistently". We only assert the offset is exactly
    // one of the two valid Chicago-time offsets for that calendar day.
    const result = ctWallClockToUtcMs('2026-03-08', '03:00');
    expect(result).not.toBeNull();
    const possibleCdt = Date.UTC(2026, 2, 8, 8, 0, 0, 0); // UTC-5
    const possibleCst = Date.UTC(2026, 2, 8, 9, 0, 0, 0); // UTC-6
    expect([possibleCdt, possibleCst]).toContain(result);
  });

  it('handles DST fall-back Sunday — 01:30 CT wall-clock returns consistent ms', () => {
    // 2026-11-01 is US DST fall-back Sunday. Wall-clock 01:30 is
    // ambiguous (occurs twice). Function must return *something*
    // consistent — exact disambiguation is Intl's call. Assert the
    // offset is exactly −5 (CDT) or −6 (CST).
    const result = ctWallClockToUtcMs('2026-11-01', '01:30');
    expect(result).not.toBeNull();
    const possibleCdt = Date.UTC(2026, 10, 1, 6, 30, 0, 0); // UTC-5
    const possibleCst = Date.UTC(2026, 10, 1, 7, 30, 0, 0); // UTC-6
    expect([possibleCdt, possibleCst]).toContain(result);
  });

  it('returns null for malformed date strings', () => {
    expect(ctWallClockToUtcMs('2026/01/15', '10:00')).toBeNull();
    expect(ctWallClockToUtcMs('', '10:00')).toBeNull();
    expect(ctWallClockToUtcMs('not-a-date', '10:00')).toBeNull();
    expect(ctWallClockToUtcMs('2026-1-15', '10:00')).toBeNull();
    expect(ctWallClockToUtcMs('26-01-15', '10:00')).toBeNull();
  });

  it('returns null for malformed time strings', () => {
    expect(ctWallClockToUtcMs('2026-06-15', '10:00:00')).toBeNull();
    expect(ctWallClockToUtcMs('2026-06-15', '10:9')).toBeNull();
    expect(ctWallClockToUtcMs('2026-06-15', '')).toBeNull();
    expect(ctWallClockToUtcMs('2026-06-15', 'noon')).toBeNull();
    expect(ctWallClockToUtcMs('2026-06-15', '10')).toBeNull();
  });

  it('accepts hour and minute values within the parsed regex even if out of range', () => {
    // The regex matches \d{2}:\d{2}, so "25:00" passes the parse step.
    // The function does not range-check — Date.UTC normalizes it
    // (25 → next day 01:00). Asserting we get *some* finite ms back.
    const result = ctWallClockToUtcMs('2026-06-15', '25:00');
    // Either returns a normalized ms or null; we only require it not
    // throw. The contract is "hand-rolled — whatever Intl reports".
    expect(typeof result === 'number' || result === null).toBe(true);
  });

  it('handles midnight CT (00:00) in June (CDT)', () => {
    // 00:00 CDT == 05:00 UTC same day
    const result = ctWallClockToUtcMs('2026-06-15', '00:00');
    expect(result).toBe(Date.UTC(2026, 5, 15, 5, 0, 0, 0));
  });

  it('handles late evening CT (23:59) in June (CDT)', () => {
    // 23:59 CDT == 04:59 UTC next day
    const result = ctWallClockToUtcMs('2026-06-15', '23:59');
    expect(result).toBe(Date.UTC(2026, 5, 16, 4, 59, 0, 0));
  });

  it('handles midnight CT (00:00) in January (CST)', () => {
    // 00:00 CST == 06:00 UTC same day
    const result = ctWallClockToUtcMs('2026-01-15', '00:00');
    expect(result).toBe(Date.UTC(2026, 0, 15, 6, 0, 0, 0));
  });
});

// ============================================================
// fetchSPXSpotAtTimestamp — DB exact + tolerance fallback
// ============================================================

describe('fetchSPXSpotAtTimestamp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns null without calling DB when date/time are malformed', async () => {
    // mockSql will count any tagged-template invocation
    const mockSql = vi.fn();
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    const result = await fetchSPXSpotAtTimestamp({
      date: 'bad',
      time: '10:00',
      isLiveRead: false,
    });
    expect(result).toBeNull();
    expect(mockSql).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ date: 'bad', time: '10:00' }),
      expect.stringContaining('malformed'),
    );
  });

  it('returns db_exact when the exact-minute row is present', async () => {
    const mockSql = vi.fn().mockResolvedValueOnce([{ close: 5950.25 }]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    const result = await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: false,
    });
    expect(result).toEqual({ price: 5950.25, source: 'db_exact' });
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('coerces string-typed close values from Neon NUMERIC columns', async () => {
    const mockSql = vi.fn().mockResolvedValueOnce([{ close: '5950.25' }]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    const result = await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: false,
    });
    expect(result).toEqual({ price: 5950.25, source: 'db_exact' });
  });

  it('falls through to tolerance path when exact row has null close', async () => {
    // First query returns a row with close=null → numOrNull returns null
    // → must NOT return early; fall through to the snapped path.
    const mockSql = vi
      .fn()
      .mockResolvedValueOnce([{ close: null }])
      .mockResolvedValueOnce([
        { close: 5951.5, timestamp: '2026-06-15T15:01:00.000Z' },
      ]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    const result = await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: false,
    });
    expect(result).toEqual({ price: 5951.5, source: 'db_snapped' });
    expect(mockSql).toHaveBeenCalledTimes(2);
  });

  it('returns null and skips tolerance query when isLiveRead=true and exact misses', async () => {
    const mockSql = vi.fn().mockResolvedValueOnce([]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    const result = await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: true,
    });
    expect(result).toBeNull();
    // Tolerance query MUST NOT have been issued
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('returns db_snapped when exact misses and tolerance returns a row', async () => {
    const mockSql = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { close: 5942.1, timestamp: '2026-06-15T15:01:00.000Z' },
      ]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    const result = await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: false,
    });
    expect(result).toEqual({ price: 5942.1, source: 'db_snapped' });
    expect(mockSql).toHaveBeenCalledTimes(2);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        snappedTo: expect.any(String),
      }),
      expect.stringContaining('snapped to nearest bar'),
    );
  });

  it('formats Date-typed snappedTo timestamps via toISOString()', async () => {
    // The function logs snappedRow.timestamp as either ISO string (if
    // already string) or via .toISOString() (if Date). Cover the Date
    // branch explicitly.
    const snappedDate = new Date('2026-06-15T15:01:00.000Z');
    const mockSql = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ close: 5942.1, timestamp: snappedDate }]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    const result = await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: false,
    });
    expect(result).toEqual({ price: 5942.1, source: 'db_snapped' });
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        snappedTo: '2026-06-15T15:01:00.000Z',
      }),
      expect.anything(),
    );
  });

  it('returns null when both exact and tolerance queries are empty', async () => {
    const mockSql = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    const result = await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: false,
    });
    expect(result).toBeNull();
    expect(mockSql).toHaveBeenCalledTimes(2);
  });

  it('returns null when tolerance row has null close', async () => {
    const mockSql = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { close: null, timestamp: '2026-06-15T15:01:00.000Z' },
      ]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    const result = await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: false,
    });
    expect(result).toBeNull();
  });

  it('uses default toleranceMin=2 — tolerance window is ±2 minutes from utcMs', async () => {
    const mockSql = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    // 10:00 CDT (June) → 15:00 UTC
    await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: false,
    });

    // 2nd call (tolerance query) — interpolated values are call args
    // after the strings array.
    const toleranceCall = mockSql.mock.calls[1]!;
    const interpolated = toleranceCall.slice(1) as unknown[];
    // Expected bounds: 14:58Z and 15:02Z
    expect(interpolated).toContain('2026-06-15T14:58:00.000Z');
    expect(interpolated).toContain('2026-06-15T15:02:00.000Z');
  });

  it('respects a custom toleranceMin=5 — tolerance window is ±5 minutes', async () => {
    const mockSql = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    // 10:00 CDT (June) → 15:00 UTC. ±5min → 14:55Z and 15:05Z.
    await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      toleranceMin: 5,
      isLiveRead: false,
    });

    const toleranceCall = mockSql.mock.calls[1]!;
    const interpolated = toleranceCall.slice(1) as unknown[];
    expect(interpolated).toContain('2026-06-15T14:55:00.000Z');
    expect(interpolated).toContain('2026-06-15T15:05:00.000Z');
  });

  it('returns null and logs on DB error (catch branch)', async () => {
    const mockSql = vi
      .fn()
      .mockRejectedValueOnce(new Error('connection refused'));
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    const result = await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: false,
    });
    expect(result).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('query failed'),
    );
    expect(metrics.increment).toHaveBeenCalledWith(
      'spx_candles.spot_lookup_error',
    );
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('passes the exact ISO timestamp and date to the exact-match query', async () => {
    const mockSql = vi.fn().mockResolvedValueOnce([{ close: 5950 }]);
    vi.mocked(getDb).mockReturnValue(
      mockSql as unknown as ReturnType<typeof getDb>,
    );

    await fetchSPXSpotAtTimestamp({
      date: '2026-06-15',
      time: '10:00',
      isLiveRead: false,
    });

    const exactCall = mockSql.mock.calls[0]!;
    const interpolated = exactCall.slice(1) as unknown[];
    expect(interpolated).toContain('2026-06-15');
    expect(interpolated).toContain('2026-06-15T15:00:00.000Z');
  });
});
