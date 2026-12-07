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
  it('parses a NUMERIC close that arrives as a string', async () => {
    mockSql.mockResolvedValueOnce([{ close: '7515.5' }]);
    expect(await fetchSpxSpot('2026-05-18')).toBe(7515.5);
  });

  it('accepts a close that is already a number', async () => {
    mockSql.mockResolvedValueOnce([{ close: 7515.5 }]);
    expect(await fetchSpxSpot('2026-05-18')).toBe(7515.5);
  });

  it('reads the latest close for the date when asOf is omitted', async () => {
    mockSql.mockResolvedValueOnce([{ close: '7515' }]);
    await fetchSpxSpot('2026-05-18');
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(sqlValues()).toEqual(['2026-05-18']);
    expect(sqlText()).toContain("symbol = 'SPX' AND date = ?");
    expect(sqlText()).not.toContain('timestamp <=');
    expect(sqlText()).toContain('ORDER BY timestamp DESC LIMIT 1');
  });

  it('bounds the read at asOf when it is given', async () => {
    mockSql.mockResolvedValueOnce([{ close: '7512.25' }]);
    const spot = await fetchSpxSpot('2026-05-18', '2026-05-18T18:43:59.999Z');
    expect(spot).toBe(7512.25);
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(sqlValues()).toEqual(['2026-05-18', '2026-05-18T18:43:59.999Z']);
    expect(sqlText()).toContain('timestamp <= ?');
    expect(sqlText()).toContain('ORDER BY timestamp DESC LIMIT 1');
  });

  it('returns null when the date has no candle', async () => {
    mockSql.mockResolvedValueOnce([]);
    expect(await fetchSpxSpot('2026-05-18')).toBeNull();
  });

  it.each([
    ['zero', '0'],
    ['negative', '-3'],
    ['non-numeric text', 'abc'],
    ['NaN', 'NaN'],
    ['Infinity', 'Infinity'],
  ])(
    'returns null for a %s close (never a bogus spot)',
    async (_name, close) => {
      mockSql.mockResolvedValueOnce([{ close }]);
      expect(await fetchSpxSpot('2026-05-18')).toBeNull();
    },
  );

  it('lets a database failure reject to the endpoint, which reports it', async () => {
    mockSql.mockRejectedValueOnce(new Error('connection lost'));
    await expect(fetchSpxSpot('2026-05-18')).rejects.toThrow('connection lost');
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
