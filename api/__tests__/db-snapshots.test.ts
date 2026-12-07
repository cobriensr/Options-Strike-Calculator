// @vitest-environment node

/**
 * Tests for getRecentVixSnapshots in db-snapshots.ts. Mocks the Neon SQL
 * tagged template through getDb and verifies the row-mapping, filtering,
 * sorting, and numeric-coercion behavior.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));
vi.mock('../_lib/logger.js', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import {
  getRecentVixSnapshots,
  getVixOhlcFromSnapshots,
  saveSnapshot,
} from '../_lib/db-snapshots.js';
import { getDb } from '../_lib/db.js';
import logger from '../_lib/logger.js';

interface RawRow {
  entry_time: string;
  vix: string;
  vix1d: string | null;
  vix9d: string | null;
  spx: string | null;
}

let lastTag: ReturnType<typeof vi.fn>;

function mockSqlReturning(rows: RawRow[]) {
  const tag = vi.fn().mockResolvedValueOnce(rows);
  lastTag = tag;
  vi.mocked(getDb).mockReturnValue(tag as unknown as ReturnType<typeof getDb>);
}

/** Reconstruct the raw SQL text the tagged template was invoked with. */
function capturedSql(): string {
  const strings = lastTag.mock.calls[0]?.[0] as
    | TemplateStringsArray
    | undefined;
  return strings ? strings.join('?') : '';
}

describe('saveSnapshot', () => {
  beforeEach(() => {
    vi.mocked(getDb).mockReset();
  });

  function mockInsertReturning(rows: unknown[]) {
    const tag = vi.fn().mockResolvedValueOnce(rows);
    vi.mocked(getDb).mockReturnValue(
      tag as unknown as ReturnType<typeof getDb>,
    );
  }

  const input = { date: '2026-04-14', entryTime: '9:35 AM' };

  it('returns the id of the saved row', async () => {
    mockInsertReturning([{ id: 17 }]);
    await expect(saveSnapshot(input)).resolves.toBe(17);
  });

  it('returns null when a backtest save met a live row and left it', async () => {
    mockInsertReturning([]);
    await expect(saveSnapshot(input)).resolves.toBeNull();
  });

  it('returns null when the returned row carries no id', async () => {
    // RETURNING id on a SERIAL key never yields this; the caller must still
    // read a null as "not saved" rather than undefined.
    mockInsertReturning([{}]);
    await expect(saveSnapshot(input)).resolves.toBeNull();
  });
});

describe('getRecentVixSnapshots', () => {
  beforeEach(() => {
    vi.mocked(getDb).mockReset();
  });

  it('keeps vix1d and reads a missing vix9d as null (only one of the two is set)', async () => {
    mockSqlReturning([
      {
        entry_time: '9:35 AM',
        vix: '16.2',
        vix1d: '12.1',
        vix9d: null,
        spx: null,
      },
    ]);
    const [row] = await getRecentVixSnapshots('2026-04-14');
    expect(row?.vix1d).toBe(12.1);
    expect(row?.vix9d).toBeNull();
  });

  it('parses string columns into numbers and preserves nulls', async () => {
    mockSqlReturning([
      {
        entry_time: '9:35 AM',
        vix: '17.20',
        vix1d: '11.03',
        vix9d: '15.40',
        spx: '6970.50',
      },
    ]);
    const out = await getRecentVixSnapshots('2026-04-14');
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({
      entryTime: '9:35 AM',
      vix: 17.2,
      vix1d: 11.03,
      vix9d: 15.4,
      spx: 6970.5,
    });
  });

  it('keeps nulls for vix1d / vix9d / spx when the column is null', async () => {
    mockSqlReturning([
      {
        entry_time: '10:00 AM',
        vix: '17.5',
        vix1d: null,
        vix9d: '15.0',
        spx: null,
      },
    ]);
    const [row] = await getRecentVixSnapshots('2026-04-14');
    expect(row?.vix1d).toBeNull();
    expect(row?.vix9d).toBe(15);
    expect(row?.spx).toBeNull();
  });

  it('drops rows with NaN vix or non-positive vix', async () => {
    mockSqlReturning([
      {
        entry_time: '9:30 AM',
        vix: 'not-a-number',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
      { entry_time: '9:31 AM', vix: '0', vix1d: null, vix9d: '15', spx: null },
      {
        entry_time: '9:32 AM',
        vix: '17.2',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
    ]);
    const out = await getRecentVixSnapshots('2026-04-14');
    expect(out).toHaveLength(1);
    expect(out[0]?.entryTime).toBe('9:32 AM');
  });

  it('sorts rows ascending by parsed entry_time minutes', async () => {
    mockSqlReturning([
      { entry_time: '2:30 PM', vix: '17', vix1d: null, vix9d: '15', spx: null },
      { entry_time: '9:30 AM', vix: '17', vix1d: null, vix9d: '15', spx: null },
      {
        entry_time: '12:00 PM',
        vix: '17',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
    ]);
    const out = await getRecentVixSnapshots('2026-04-14');
    expect(out.map((r) => r.entryTime)).toEqual([
      '9:30 AM',
      '12:00 PM',
      '2:30 PM',
    ]);
  });

  it('keeps rows labelled the way the app writes them: "H:MM AM CT"', async () => {
    // src/App.tsx saves `${hour}:${minute} ${AM|PM} ${CT|ET}`. Every prod
    // row carries the zone, so a parser that stops at AM/PM drops them all.
    mockSqlReturning([
      {
        entry_time: '2:30 PM CT',
        vix: '17.5',
        vix1d: '11.0',
        vix9d: '16.0',
        spx: '6900',
      },
      {
        entry_time: '9:35 AM CT',
        vix: '17.2',
        vix1d: '11.1',
        vix9d: '16.1',
        spx: '6890',
      },
    ]);
    const out = await getRecentVixSnapshots('2026-04-14');
    expect(out.map((r) => r.entryTime)).toEqual(['9:35 AM CT', '2:30 PM CT']);
  });

  it('keeps rows labelled in ET', async () => {
    mockSqlReturning([
      {
        entry_time: '3:00 PM ET',
        vix: '17',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
    ]);
    const out = await getRecentVixSnapshots('2026-04-14');
    expect(out).toHaveLength(1);
    expect(out[0]?.entryTime).toBe('3:00 PM ET');
  });

  it('orders mixed CT and ET labels by the moment they name', async () => {
    // 10:30 AM ET is 9:30 AM CT, ahead of 9:45 AM CT; 3:00 PM ET is 2:00 PM
    // CT, after 1:00 PM CT. Sorted as bare clock times, 9:45 AM CT would
    // come first.
    mockSqlReturning([
      {
        entry_time: '3:00 PM ET',
        vix: '16',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
      {
        entry_time: '9:45 AM CT',
        vix: '18',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
      {
        entry_time: '1:00 PM CT',
        vix: '19',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
      {
        entry_time: '10:30 AM ET',
        vix: '17',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
    ]);
    const out = await getRecentVixSnapshots('2026-04-14');
    expect(out.map((r) => r.entryTime)).toEqual([
      '10:30 AM ET',
      '9:45 AM CT',
      '1:00 PM CT',
      '3:00 PM ET',
    ]);
  });

  it('drops the pre-market row, whose label is not a clock time', async () => {
    mockSqlReturning([
      {
        entry_time: 'pre-market',
        vix: '17',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
      {
        entry_time: '9:35 AM CT',
        vix: '17.2',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
    ]);
    const out = await getRecentVixSnapshots('2026-04-14');
    expect(out.map((r) => r.entryTime)).toEqual(['9:35 AM CT']);
  });

  it('drops rows with unparseable entry_time', async () => {
    mockSqlReturning([
      { entry_time: 'lunch', vix: '17', vix1d: null, vix9d: '15', spx: null },
      {
        entry_time: '11:00 AM',
        vix: '17',
        vix1d: null,
        vix9d: '15',
        spx: null,
      },
    ]);
    const out = await getRecentVixSnapshots('2026-04-14');
    expect(out).toHaveLength(1);
    expect(out[0]?.entryTime).toBe('11:00 AM');
  });

  it('coerces NaN vix1d / vix9d / spx to null', async () => {
    mockSqlReturning([
      {
        entry_time: '9:30 AM',
        vix: '17.0',
        vix1d: 'oops',
        vix9d: 'nope',
        spx: 'not-a-num',
      },
    ]);
    const [row] = await getRecentVixSnapshots('2026-04-14');
    expect(row?.vix1d).toBeNull();
    expect(row?.vix9d).toBeNull();
    expect(row?.spx).toBeNull();
  });

  it('returns an empty array when the query produces no rows', async () => {
    mockSqlReturning([]);
    const out = await getRecentVixSnapshots('2026-04-14');
    expect(out).toEqual([]);
  });

  it('orders by created_at DESC, not lexicographically by entry_time (M1)', async () => {
    // Regression guard: entry_time is a TEXT clock string, so an
    // `ORDER BY entry_time ASC LIMIT` sort mis-slices heavy days
    // ('10:00 AM' < '9:35 AM' lexicographically). The query must order
    // by the chronological created_at column instead.
    mockSqlReturning([]);
    await getRecentVixSnapshots('2026-04-14');
    const sql = capturedSql();
    expect(sql).toMatch(/ORDER BY\s+created_at DESC/i);
    expect(sql).not.toMatch(/ORDER BY\s+entry_time/i);
  });

  it('keeps the most-recent rows in ascending display order on heavy days (M1)', async () => {
    // The DB returns the most-recent N by created_at DESC. Here the
    // driver hands back '10:00 AM' and '9:35 AM' (DESC by insertion).
    // Both must survive and be re-sorted ascending by clock time —
    // the lexicographic bug would have kept the wrong subset / order.
    mockSqlReturning([
      {
        entry_time: '10:00 AM',
        vix: '17.5',
        vix1d: '11.0',
        vix9d: '16.0',
        spx: '6900',
      },
      {
        entry_time: '9:35 AM',
        vix: '17.2',
        vix1d: '11.1',
        vix9d: '16.1',
        spx: '6890',
      },
    ]);
    const out = await getRecentVixSnapshots('2026-04-14');
    expect(out.map((r) => r.entryTime)).toEqual(['9:35 AM', '10:00 AM']);
  });
});

// A label the readers can't parse drops its row from the VIX series. The
// 'pre-market' row is meant to, so it is silent; any other label means the app
// wrote a format the parser doesn't know, so each call warns once.
describe.each([
  [
    'getRecentVixSnapshots',
    async (date: string) => {
      await getRecentVixSnapshots(date);
    },
    (entry_time: string): RawRow => ({
      entry_time,
      vix: '17',
      vix1d: null,
      vix9d: '15',
      spx: null,
    }),
  ],
  [
    'getVixOhlcFromSnapshots',
    async (date: string) => {
      await getVixOhlcFromSnapshots(date);
    },
    (entry_time: string) => ({ entry_time, vix: '17' }) as unknown as RawRow,
  ],
])('%s: unparseable entry_time labels', (_name, read, row) => {
  beforeEach(() => {
    vi.mocked(getDb).mockReset();
    vi.mocked(logger.warn).mockClear();
  });

  it('warns once with the date and the unreadable labels', async () => {
    mockSqlReturning([
      row('lunch'),
      row('9:35 AM CT'),
      row('25:00 PM CT'),
      row('lunch'),
    ]);
    await read('2026-04-14');

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        date: '2026-04-14',
        count: 3,
        samples: ['lunch', '25:00 PM CT'],
      }),
      expect.any(String),
    );
  });

  it('stays silent for the pre-market row and for rows that all parse', async () => {
    mockSqlReturning([row('pre-market'), row('9:35 AM CT'), row('3:00 PM ET')]);
    await read('2026-04-14');

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('leaves the pre-market row out of the count and samples of a warning', async () => {
    mockSqlReturning([row('pre-market'), row('lunch')]);
    await read('2026-04-14');

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ count: 1, samples: ['lunch'] }),
      expect.any(String),
    );
  });

  it('samples at most 5 distinct labels, in one warning', async () => {
    mockSqlReturning(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'a'].map((label) => row(label)),
    );
    await read('2026-04-14');

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        count: 8,
        samples: ['a', 'b', 'c', 'd', 'e'],
      }),
      expect.any(String),
    );
  });

  it('warns even when no row is left to return', async () => {
    mockSqlReturning([row('lunch')]);
    await read('2026-04-14');

    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
