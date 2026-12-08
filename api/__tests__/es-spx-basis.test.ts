// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  readCurrentBasis,
  readFirstMinute,
  readOpeningBasis,
} from '../_lib/es-spx-basis.js';
import logger from '../_lib/logger.js';

vi.mock('../_lib/logger.js', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// ── Fixtures ─────────────────────────────────────────────────

const MINUTE_MS = 60_000;

/** 2026-10-29 is in EDT, so 8:30 CT is 13:30 UTC. */
const OPEN_EDT = '2026-10-29T13:30:00.000Z';
/** 2026-11-05 is in EST, so 8:30 CT is 14:30 UTC. */
const OPEN_EST = '2026-11-05T14:30:00.000Z';

interface PairRow {
  ts: Date | string;
  spx_close: unknown;
  es_close: unknown;
}

/**
 * A paired minute as the join returns it: `ts` a Date (TIMESTAMPTZ) and both
 * closes float8 numbers. SPX closes at 6900, so the basis is the ES excess.
 */
function pair(startIso: string, basis: number): PairRow {
  return {
    ts: new Date(startIso),
    spx_close: 6900,
    es_close: 6900 + basis,
  };
}

/** The Nth minute after an ISO instant, as an ISO string. */
function minuteAfter(startIso: string, minutes: number): string {
  return new Date(Date.parse(startIso) + minutes * MINUTE_MS).toISOString();
}

// ── Mock sql (tagged template literal) ───────────────────────

let mockSql: ReturnType<typeof vi.fn>;

/** Tagged-template params of the Nth sql call (strings array stripped). */
function queryParams(callIndex = 0): unknown[] {
  return mockSql.mock.calls[callIndex]!.slice(1);
}

function queryText(callIndex = 0): string {
  const strings = mockSql.mock.calls[callIndex]![0] as readonly string[];
  return strings.join('$?');
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSql = vi.fn();
});

// ============================================================
// readCurrentBasis
// ============================================================

describe('readCurrentBasis', () => {
  // 10:14:20 CT on 2026-10-29 (EDT, so CDT is UTC-5) = 15:14:20 UTC.
  const AS_OF = new Date('2026-10-29T15:14:20.000Z');
  const BAR_START = '2026-10-29T15:09:00.000Z'; // 10:09 CT

  function fiveBars(bases: number[]): PairRow[] {
    return bases.map((b, i) => pair(minuteAfter(BAR_START, i), b));
  }

  it('queries bars that started in (asOf - 6 min, asOf - 1 min]', async () => {
    mockSql.mockResolvedValueOnce([]);

    await readCurrentBasis(mockSql as never, AS_OF);

    expect(mockSql).toHaveBeenCalledTimes(1);
    // 10:08:20 CT exclusive, 10:13:20 CT inclusive.
    expect(queryParams()).toEqual([
      '2026-10-29T15:08:20.000Z',
      '2026-10-29T15:13:20.000Z',
    ]);
    const text = queryText();
    expect(text).toMatch(/"timestamp"\s*>\s*\$\?::timestamptz/);
    expect(text).toMatch(/"timestamp"\s*<=\s*\$\?::timestamptz/);
  });

  it('pairs SPX regular-session bars with ES bars at the same start', async () => {
    mockSql.mockResolvedValueOnce([]);

    await readCurrentBasis(mockSql as never, AS_OF);

    const text = queryText();
    expect(text).toMatch(/FROM\s+index_candles_1m/);
    expect(text).toMatch(/FROM[\s\S]*JOIN\s+futures_bars/);
    expect(text).toMatch(/symbol\s*=\s*'SPX'/);
    expect(text).toMatch(/market_time\s*=\s*'r'/);
    expect(text).toMatch(/symbol\s*=\s*'ES'/);
    expect(text).toMatch(/ts\s*=\s*\w+\."timestamp"/);
    expect(text).toMatch(/close::float8/);
  });

  it('returns the middle basis of five pairs', async () => {
    mockSql.mockResolvedValueOnce(fiveBars([10.4, 10.1, 9.8, 10.3, 10.0]));

    const result = await readCurrentBasis(mockSql as never, AS_OF);

    // Sorted: 9.8, 10.0, 10.1, 10.3, 10.4.
    expect(result?.basis).toBeCloseTo(10.1, 9);
  });

  it('returns the mean of the middle two of four pairs', async () => {
    mockSql.mockResolvedValueOnce(fiveBars([10.0, 10.2, 10.4, 12.0]));

    const result = await readCurrentBasis(mockSql as never, AS_OF);

    // Sorted: 10.0, 10.2, 10.4, 12.0 -> (10.2 + 10.4) / 2.
    expect(result?.basis).toBeCloseTo(10.3, 9);
  });

  it('leaves the median on the other bars when one bar is 30 pts off', async () => {
    mockSql.mockResolvedValueOnce(fiveBars([10.0, 10.2, 40.2, 10.4, 10.6]));

    const result = await readCurrentBasis(mockSql as never, AS_OF);

    // Sorted: 10.0, 10.2, 10.4, 10.6, 40.2.
    expect(result?.basis).toBeCloseTo(10.4, 9);
  });

  it('returns null with two pairs and a value with three', async () => {
    mockSql.mockResolvedValueOnce(fiveBars([10.0, 10.2]));
    expect(await readCurrentBasis(mockSql as never, AS_OF)).toBeNull();

    mockSql.mockResolvedValueOnce(fiveBars([10.0, 10.2, 10.4]));
    const three = await readCurrentBasis(mockSql as never, AS_OF);
    expect(three?.basis).toBeCloseTo(10.2, 9);
  });

  it('returns null when no bar pairs', async () => {
    mockSql.mockResolvedValueOnce([]);

    expect(await readCurrentBasis(mockSql as never, AS_OF)).toBeNull();
  });

  it("reports the newest paired bar's start as newestTs", async () => {
    // Rows out of order on purpose: newestTs does not depend on row order.
    const rows = fiveBars([10.0, 10.1, 10.2, 10.3, 10.4]);
    mockSql.mockResolvedValueOnce([rows[2]!, rows[4]!, rows[0]!, rows[3]!]);

    const result = await readCurrentBasis(mockSql as never, AS_OF);

    expect(result?.newestTs).toEqual(new Date('2026-10-29T15:13:00.000Z'));
  });

  it('accepts ts as an ISO string as well as a Date', async () => {
    mockSql.mockResolvedValueOnce([
      { ...pair(BAR_START, 10.0), ts: BAR_START },
      pair(minuteAfter(BAR_START, 1), 10.2),
      pair(minuteAfter(BAR_START, 2), 10.4),
    ]);

    const result = await readCurrentBasis(mockSql as never, AS_OF);

    expect(result?.basis).toBeCloseTo(10.2, 9);
    expect(result?.newestTs).toEqual(new Date('2026-10-29T15:11:00.000Z'));
  });

  it('drops a row whose close is not a finite number and warns', async () => {
    const rows = fiveBars([10.0, 10.2, 10.4, 10.6, 10.8]);
    mockSql.mockResolvedValueOnce([
      rows[0]!,
      { ...rows[1]!, es_close: null },
      rows[2]!,
      { ...rows[3]!, spx_close: Number.NaN },
      { ...rows[4]!, es_close: Number.POSITIVE_INFINITY },
    ]);

    const result = await readCurrentBasis(mockSql as never, AS_OF);

    // Two pairs survive: below the three-pair floor.
    expect(result).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ dropped: 3 }),
      'es-spx-basis rows failed schema validation — dropping',
    );
  });

  // A close at or below zero is a bad print, not a price. Left in, it puts a
  // basis of thousands of points into the median and into newestTs.
  it.each([
    ['es_close', 0],
    ['es_close', -5],
    ['spx_close', 0],
    ['spx_close', -6900],
  ] as const)(
    'drops a pair with %s = %s, counts it in the warn and keeps the median of the rest',
    async (field, value) => {
      mockSql.mockResolvedValueOnce([
        ...fiveBars([10.0, 10.2, 10.4]),
        { ...pair(minuteAfter(BAR_START, 3), 5), [field]: value },
      ]);

      const result = await readCurrentBasis(mockSql as never, AS_OF);

      // Median of the three good pairs; the bad 10:12 bar gives no newestTs.
      expect(result?.basis).toBeCloseTo(10.2, 9);
      expect(result?.newestTs).toEqual(new Date('2026-10-29T15:11:00.000Z'));
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ dropped: 1 }),
        'es-spx-basis rows failed schema validation — dropping',
      );
    },
  );

  it('still reads a value when a dropped row leaves three pairs', async () => {
    const rows = fiveBars([10.0, 10.2, 10.4, 10.6]);
    mockSql.mockResolvedValueOnce([
      ...rows,
      { ...pair(minuteAfter(BAR_START, 4), 99), spx_close: 'n/a' },
    ]);

    const result = await readCurrentBasis(mockSql as never, AS_OF);

    // The bad bar is gone, so newestTs is the 10:12 bar, not the 10:13.
    expect(result?.basis).toBeCloseTo(10.3, 9);
    expect(result?.newestTs).toEqual(new Date('2026-10-29T15:12:00.000Z'));
  });

  it('does not warn when every row parses', async () => {
    mockSql.mockResolvedValueOnce(fiveBars([10.0, 10.1, 10.2, 10.3, 10.4]));

    await readCurrentBasis(mockSql as never, AS_OF);

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('rejects when the query rejects', async () => {
    const err = new Error('connection terminated');
    mockSql.mockRejectedValueOnce(err);

    await expect(readCurrentBasis(mockSql as never, AS_OF)).rejects.toBe(err);
  });
});

// ============================================================
// readOpeningBasis
// ============================================================

describe('readOpeningBasis', () => {
  function openingBars(open: string, bases: number[]): PairRow[] {
    return bases.map((b, i) => pair(minuteAfter(open, i), b));
  }

  it('queries bar starts in [8:30 CT, 8:35 CT) for a date in EDT', async () => {
    mockSql.mockResolvedValueOnce([]);

    await readOpeningBasis(mockSql as never, '2026-10-29');

    expect(mockSql).toHaveBeenCalledTimes(1);
    // 8:30 CT is 13:30 UTC in EDT; the upper bound is 8:35 CT, exclusive.
    // There is no asOf, so the closed-bar cap is the window's own end.
    expect(queryParams()).toEqual([
      OPEN_EDT,
      '2026-10-29T13:35:00.000Z',
      '2026-10-29T13:35:00.000Z',
    ]);
    const text = queryText();
    expect(text).toMatch(/"timestamp"\s*>=\s*\$\?::timestamptz/);
    expect(text).toMatch(/"timestamp"\s*<\s*\$\?::timestamptz/);
    expect(text).toMatch(/"timestamp"\s*<=\s*\$\?::timestamptz/);
  });

  it('queries 14:30 UTC as the open for a date in EST', async () => {
    mockSql.mockResolvedValueOnce([]);

    await readOpeningBasis(mockSql as never, '2026-11-05');

    expect(queryParams()).toEqual([
      OPEN_EST,
      '2026-11-05T14:35:00.000Z',
      '2026-11-05T14:35:00.000Z',
    ]);
  });

  it('caps the window at asOf - 1 min when asOf is given', async () => {
    mockSql.mockResolvedValueOnce([]);
    // 8:33:20 CT = 13:33:20 UTC: the bars that started by 8:32:20 are closed.
    const asOf = new Date('2026-10-29T13:33:20.000Z');

    await readOpeningBasis(mockSql as never, '2026-10-29', asOf);

    expect(queryParams()).toEqual([
      OPEN_EDT,
      '2026-10-29T13:35:00.000Z',
      '2026-10-29T13:32:20.000Z',
    ]);
  });

  it('pairs SPX regular-session bars with ES bars at the same start', async () => {
    mockSql.mockResolvedValueOnce([]);

    await readOpeningBasis(mockSql as never, '2026-10-29');

    const text = queryText();
    expect(text).toMatch(/FROM\s+index_candles_1m/);
    expect(text).toMatch(/JOIN\s+futures_bars/);
    expect(text).toMatch(/symbol\s*=\s*'SPX'/);
    expect(text).toMatch(/market_time\s*=\s*'r'/);
    expect(text).toMatch(/symbol\s*=\s*'ES'/);
    expect(text).toMatch(/close::float8/);
  });

  it('returns the middle basis of five pairs', async () => {
    mockSql.mockResolvedValueOnce(
      openingBars(OPEN_EDT, [10.9, 10.3, 10.1, 10.6, 10.2]),
    );

    const result = await readOpeningBasis(mockSql as never, '2026-10-29');

    // Sorted: 10.1, 10.2, 10.3, 10.6, 10.9.
    expect(result).toBeCloseTo(10.3, 9);
  });

  it('returns the mean of the middle two of four pairs', async () => {
    mockSql.mockResolvedValueOnce(
      openingBars(OPEN_EDT, [10.0, 10.2, 10.4, 12.0]),
    );

    const result = await readOpeningBasis(mockSql as never, '2026-10-29');

    expect(result).toBeCloseTo(10.3, 9);
  });

  it('leaves the median on the other bars when one bar is 30 pts off', async () => {
    mockSql.mockResolvedValueOnce(
      openingBars(OPEN_EDT, [10.0, 10.2, -19.8, 10.4, 10.6]),
    );

    const result = await readOpeningBasis(mockSql as never, '2026-10-29');

    // Sorted: -19.8, 10.0, 10.2, 10.4, 10.6.
    expect(result).toBeCloseTo(10.2, 9);
  });

  it('returns null with two pairs and a value with three', async () => {
    mockSql.mockResolvedValueOnce(openingBars(OPEN_EDT, [10.0, 10.2]));
    expect(await readOpeningBasis(mockSql as never, '2026-10-29')).toBeNull();

    mockSql.mockResolvedValueOnce(openingBars(OPEN_EDT, [10.0, 10.2, 10.4]));
    const three = await readOpeningBasis(mockSql as never, '2026-10-29');
    expect(three).toBeCloseTo(10.2, 9);
  });

  it('drops a row whose close is not a finite number, and returns null below three pairs', async () => {
    const rows = openingBars(OPEN_EDT, [10.0, 10.2, 10.4]);
    mockSql.mockResolvedValueOnce([
      rows[0]!,
      rows[1]!,
      { ...rows[2]!, spx_close: null },
    ]);

    const result = await readOpeningBasis(mockSql as never, '2026-10-29');

    expect(result).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ dropped: 1 }),
      'es-spx-basis rows failed schema validation — dropping',
    );
  });

  it.each([
    ['es_close', 0],
    ['es_close', -5],
    ['spx_close', 0],
    ['spx_close', -6900],
  ] as const)(
    'drops a pair with %s = %s, counts it in the warn and keeps the median of the rest',
    async (field, value) => {
      mockSql.mockResolvedValueOnce([
        ...openingBars(OPEN_EDT, [10.0, 10.2, 10.4]),
        { ...pair(minuteAfter(OPEN_EDT, 3), 5), [field]: value },
      ]);

      const result = await readOpeningBasis(mockSql as never, '2026-10-29');

      expect(result).toBeCloseTo(10.2, 9);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ dropped: 1 }),
        'es-spx-basis rows failed schema validation — dropping',
      );
    },
  );

  it('returns null for a bad date without querying', async () => {
    const result = await readOpeningBasis(mockSql as never, 'not-a-date');

    expect(result).toBeNull();
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects when the query rejects', async () => {
    const err = new Error('connection terminated');
    mockSql.mockRejectedValueOnce(err);

    await expect(readOpeningBasis(mockSql as never, '2026-10-29')).rejects.toBe(
      err,
    );
  });
});

// ============================================================
// readFirstMinute
// ============================================================

describe('readFirstMinute', () => {
  const WARN_MESSAGE = 'es-spx-basis rows failed schema validation — dropping';

  /** Queue the SPX lookup's rows, then the ES lookup's (the call order). */
  function queue(spxRows: unknown[], esRows: unknown[]): void {
    mockSql.mockResolvedValueOnce(spxRows).mockResolvedValueOnce(esRows);
  }

  it('reads the closes of the SPX and ES bars that start at 8:30 CT', async () => {
    queue([{ close: 6890.5 }], [{ close: 6924.75 }]);

    const result = await readFirstMinute(mockSql as never, '2026-10-29');

    expect(result).toEqual({ spx830: 6890.5, es830: 6924.75 });
  });

  it('looks up the SPX regular-session bar first and the ES bar second, at the open instant', async () => {
    queue([], []);

    await readFirstMinute(mockSql as never, '2026-10-29');

    expect(mockSql).toHaveBeenCalledTimes(2);
    // 8:30 CT is 13:30 UTC in EDT; each lookup binds the same instant.
    expect(queryParams(0)).toEqual([OPEN_EDT]);
    expect(queryParams(1)).toEqual([OPEN_EDT]);
    const spxText = queryText(0);
    expect(spxText).toMatch(/FROM\s+index_candles_1m/);
    expect(spxText).toMatch(/symbol\s*=\s*'SPX'/);
    expect(spxText).toMatch(/market_time\s*=\s*'r'/);
    expect(spxText).toMatch(/"timestamp"\s*=\s*\$\?::timestamptz/);
    const esText = queryText(1);
    expect(esText).toMatch(/FROM\s+futures_bars/);
    expect(esText).toMatch(/symbol\s*=\s*'ES'/);
    expect(esText).toMatch(/ts\s*=\s*\$\?::timestamptz/);
    // The close, not the open: the SPX bar's open is the index's first
    // calculation, which still carries prior closes for stocks not yet traded.
    expect(spxText).toMatch(/close::float8/);
    expect(esText).toMatch(/close::float8/);
    expect(spxText).not.toMatch(/\bopen\b/);
    expect(esText).not.toMatch(/\bopen\b/);
  });

  it('binds 14:30 UTC as the open for a date in EST', async () => {
    queue([], []);

    await readFirstMinute(mockSql as never, '2026-11-05');

    expect(queryParams(0)).toEqual([OPEN_EST]);
    expect(queryParams(1)).toEqual([OPEN_EST]);
  });

  it('returns null for a side that has no bar, and the close of the other', async () => {
    queue([{ close: 6890.5 }], []);
    expect(await readFirstMinute(mockSql as never, '2026-10-29')).toEqual({
      spx830: 6890.5,
      es830: null,
    });

    queue([], [{ close: 6924.75 }]);
    expect(await readFirstMinute(mockSql as never, '2026-10-29')).toEqual({
      spx830: null,
      es830: 6924.75,
    });

    queue([], []);
    expect(await readFirstMinute(mockSql as never, '2026-10-29')).toEqual({
      spx830: null,
      es830: null,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // A close that is not a finite number above zero is a bad print: the print
  // is null and the warn counts the row, as the pair readers do.
  it.each([
    ['null', null],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['zero', 0],
    ['a negative', -6890.5],
    ['text', 'n/a'],
  ])(
    'gives a null SPX print for a close that is %s, keeps the ES print and warns once',
    async (_label, close) => {
      queue([{ close }], [{ close: 6924.75 }]);

      const result = await readFirstMinute(mockSql as never, '2026-10-29');

      expect(result).toEqual({ spx830: null, es830: 6924.75 });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        { dropped: 1, rows: 1 },
        WARN_MESSAGE,
      );
    },
  );

  it.each([
    ['null', null],
    ['zero', 0],
    ['a negative', -6924.75],
  ])(
    'gives a null ES print for a close that is %s, keeps the SPX print and warns once',
    async (_label, close) => {
      queue([{ close: 6890.5 }], [{ close }]);

      const result = await readFirstMinute(mockSql as never, '2026-10-29');

      expect(result).toEqual({ spx830: 6890.5, es830: null });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        { dropped: 1, rows: 1 },
        WARN_MESSAGE,
      );
    },
  );

  it('warns for each side whose row fails the schema', async () => {
    queue([{ close: 0 }], [{ close: null }]);

    const result = await readFirstMinute(mockSql as never, '2026-10-29');

    expect(result).toEqual({ spx830: null, es830: null });
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });

  it('does not warn when both rows parse', async () => {
    queue([{ close: 6890.5 }], [{ close: 6924.75 }]);

    await readFirstMinute(mockSql as never, '2026-10-29');

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('returns both null for a bad date without querying', async () => {
    const result = await readFirstMinute(mockSql as never, 'not-a-date');

    expect(result).toEqual({ spx830: null, es830: null });
    expect(mockSql).not.toHaveBeenCalled();
  });

  // The bars start at 8:30:00 CT, so one comparison closes or opens both.
  it.each([
    ['8:30:00', 0],
    ['8:30:59.999', 59_999],
    ['8:29:00, before the open', -MINUTE_MS],
  ])(
    'sees neither bar with an asOf of %s, and does not query',
    async (_label, offsetMs) => {
      const asOf = new Date(Date.parse(OPEN_EDT) + offsetMs);

      const result = await readFirstMinute(
        mockSql as never,
        '2026-10-29',
        asOf,
      );

      expect(result).toEqual({ spx830: null, es830: null });
      expect(mockSql).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['8:31:00, the minute the bar closes', MINUTE_MS],
    ['8:31:59', MINUTE_MS + 59_000],
    ['later in the session', 90 * MINUTE_MS],
  ])('sees both bars with an asOf of %s', async (_label, offsetMs) => {
    queue([{ close: 6890.5 }], [{ close: 6924.75 }]);
    const asOf = new Date(Date.parse(OPEN_EDT) + offsetMs);

    const result = await readFirstMinute(mockSql as never, '2026-10-29', asOf);

    expect(result).toEqual({ spx830: 6890.5, es830: 6924.75 });
    expect(mockSql).toHaveBeenCalledTimes(2);
  });

  it('applies the closed-bar rule to the open of an EST date', async () => {
    const open = Date.parse(OPEN_EST);

    expect(
      await readFirstMinute(
        mockSql as never,
        '2026-11-05',
        new Date(open + 59_000),
      ),
    ).toEqual({ spx830: null, es830: null });
    expect(mockSql).not.toHaveBeenCalled();

    queue([{ close: 6890.5 }], [{ close: 6924.75 }]);
    expect(
      await readFirstMinute(
        mockSql as never,
        '2026-11-05',
        new Date(open + MINUTE_MS),
      ),
    ).toEqual({ spx830: 6890.5, es830: 6924.75 });
  });

  it('rejects when the SPX query rejects', async () => {
    const err = new Error('index_candles_1m unreachable');
    mockSql.mockRejectedValueOnce(err).mockResolvedValueOnce([]);

    await expect(readFirstMinute(mockSql as never, '2026-10-29')).rejects.toBe(
      err,
    );
  });

  it('rejects when the ES query rejects', async () => {
    const err = new Error('futures_bars unreachable');
    mockSql.mockResolvedValueOnce([]).mockRejectedValueOnce(err);

    await expect(readFirstMinute(mockSql as never, '2026-10-29')).rejects.toBe(
      err,
    );
  });
});
