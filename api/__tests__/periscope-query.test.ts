// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
}));

import {
  DATE_RE,
  TIME_RE,
  endOfMinute,
  fetchAvailableSlots,
  fetchSpxSpot,
} from '../_lib/periscope-query.js';

beforeEach(() => {
  mockSql.mockReset();
});

/** The SQL text of the n-th tagged-template call, whitespace collapsed. */
function sqlText(call = 0): string {
  return (mockSql.mock.calls[call]![0] as string[])
    .join('?')
    .replace(/\s+/g, ' ');
}

/** The interpolated values of the n-th tagged-template call. */
function sqlValues(call = 0): unknown[] {
  return mockSql.mock.calls[call]!.slice(1);
}

describe('DATE_RE / TIME_RE', () => {
  it.each(['2026-05-18', '1999-12-31'])('DATE_RE accepts %s', (v) => {
    expect(DATE_RE.test(v)).toBe(true);
  });

  it.each(['2026-5-18', '2026-05-18T10:00', '26-05-18', ' 2026-05-18', ''])(
    'DATE_RE rejects %j',
    (v) => {
      expect(DATE_RE.test(v)).toBe(false);
    },
  );

  it.each(['00:00', '09:30', '19:59', '23:59'])('TIME_RE accepts %s', (v) => {
    expect(TIME_RE.test(v)).toBe(true);
  });

  it.each(['24:00', '9:30', '12:60', '12:5', '12:30:15', ''])(
    'TIME_RE rejects %j',
    (v) => {
      expect(TIME_RE.test(v)).toBe(false);
    },
  );
});

describe('endOfMinute', () => {
  it('rounds a slot up to the last millisecond of its minute', () => {
    expect(endOfMinute('2026-05-18T18:43:12.345Z')).toBe(
      '2026-05-18T18:43:59.999Z',
    );
  });

  it('leaves an already-late minute in the same minute', () => {
    expect(endOfMinute('2026-05-18T18:43:59.999Z')).toBe(
      '2026-05-18T18:43:59.999Z',
    );
  });
});

describe('fetchSpxSpot', () => {
  const AS_OF = '2026-05-18T18:43:59.999Z';

  it('parses a NUMERIC price that arrives as a string', async () => {
    mockSql.mockResolvedValueOnce([{ close: '7515.5' }]);
    expect(await fetchSpxSpot('2026-05-18', AS_OF)).toBe(7515.5);
  });

  it('accepts a price that is already a number', async () => {
    mockSql.mockResolvedValueOnce([{ close: 7515.5 }]);
    expect(await fetchSpxSpot('2026-05-18', AS_OF)).toBe(7515.5);
  });

  it('reads the price at asOf through index_price_at, which owns the closed-bar rule', async () => {
    mockSql.mockResolvedValueOnce([{ close: '7512.25' }]);
    const spot = await fetchSpxSpot('2026-05-18', AS_OF);
    expect(spot).toBe(7512.25);
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(sqlValues()).toEqual(['2026-05-18', AS_OF]);
    expect(sqlText()).toContain(
      "FROM index_price_at('SPX', ?::date, ?::timestamptz)",
    );
    // The `close` alias keeps the row shape the endpoint tests queue.
    expect(sqlText()).toContain('SELECT price AS close');
    // The rule lives in the SQL function only: no second copy of it here.
    expect(sqlText()).not.toContain('index_candles_1m');
  });

  it('returns null when the lookup finds no price', async () => {
    mockSql.mockResolvedValueOnce([]);
    expect(await fetchSpxSpot('2026-05-18', AS_OF)).toBeNull();
  });

  it.each([
    ['zero', '0'],
    ['negative', '-3'],
  ])('returns null for a non-positive price (%s)', async (_name, close) => {
    mockSql.mockResolvedValueOnce([{ close }]);
    expect(await fetchSpxSpot('2026-05-18', AS_OF)).toBeNull();
  });

  it.each([
    ['non-numeric text', 'abc'],
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
  ])(
    'returns null for a %s price (never a bogus spot)',
    async (_name, close) => {
      mockSql.mockResolvedValueOnce([{ close }]);
      expect(await fetchSpxSpot('2026-05-18', AS_OF)).toBeNull();
    },
  );

  it('lets a database failure reject to the endpoint, which reports it', async () => {
    mockSql.mockRejectedValueOnce(new Error('connection lost'));
    await expect(fetchSpxSpot('2026-05-18', AS_OF)).rejects.toThrow(
      'connection lost',
    );
  });
});

describe('fetchAvailableSlots', () => {
  it('returns ISO strings oldest first, as the query ordered them', async () => {
    mockSql.mockResolvedValueOnce([
      { captured_at: '2026-05-18T14:00:12.000Z' },
      { captured_at: '2026-05-18T14:10:09.000Z' },
    ]);
    expect(await fetchAvailableSlots('2026-05-18')).toEqual([
      '2026-05-18T14:00:12.000Z',
      '2026-05-18T14:10:09.000Z',
    ]);
    expect(sqlValues()).toEqual(['2026-05-18']);
    expect(sqlText()).toContain("panel = 'gamma'");
    expect(sqlText()).toContain('ORDER BY captured_at ASC');
  });

  it('converts the Date objects the Neon driver returns for TIMESTAMPTZ', async () => {
    mockSql.mockResolvedValueOnce([
      { captured_at: new Date('2026-05-18T14:00:12.000Z') },
    ]);
    expect(await fetchAvailableSlots('2026-05-18')).toEqual([
      '2026-05-18T14:00:12.000Z',
    ]);
  });

  it('returns an empty list when the date has no slots', async () => {
    mockSql.mockResolvedValueOnce([]);
    expect(await fetchAvailableSlots('2026-05-18')).toEqual([]);
  });

  it('lets a database failure reject to the endpoint, which reports it', async () => {
    mockSql.mockRejectedValueOnce(new Error('connection lost'));
    await expect(fetchAvailableSlots('2026-05-18')).rejects.toThrow(
      'connection lost',
    );
  });
});
