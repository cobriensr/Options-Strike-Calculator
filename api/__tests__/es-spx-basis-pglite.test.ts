// @vitest-environment node

/**
 * REAL-SQL test for the ES-SPX basis readers.
 *
 * es-spx-basis.test.ts mocks `sql` and sees only the bound values. This file
 * runs the readers' ACTUAL join against pglite (real Postgres in WASM), on
 * `index_candles_1m` and `futures_bars` built from the real migrations, so
 * Postgres itself checks what the mocks cannot:
 *
 *   - the pairing: an SPX regular-session bar and the ES bar with the same
 *     start make a pair; a minute with only one side, an SPX bar of another
 *     market_time and a row of another index symbol are not pairs;
 *   - the half-open windows at the millisecond: a current reading takes bar
 *     starts in (asOf - 6 min, asOf - 1 min], so a bar whose `ts + 1 min`
 *     equals asOf counts, one starting 1 ms later does not, and the oldest
 *     edge (asOf - 6 min) is out while 1 ms after it is in; an opening
 *     reading takes [open, open + 5 min) and, with an asOf, starts no later
 *     than asOf - 1 min;
 *   - `close::float8`: the NUMERIC columns reach the schema as numbers, not
 *     the strings the driver hands back for NUMERIC;
 *   - the open instants of an EDT date (13:30Z) and an EST date (14:30Z);
 *   - the first-minute reading takes the CLOSE of the 8:30 bar on each side
 *     (a fixture whose open differs from its close shows it), and only the SPX
 *     regular-session row, not a pre-market row or another index at that
 *     instant; with an asOf, 8:30:59 sees neither bar and 8:31:00 sees both.
 *
 * The session runs in America/Los_Angeles, not Neon's UTC: nothing here may
 * depend on the session time zone.
 */

import { PGlite } from '@electric-sql/pglite';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { applyMigration, neonOverPglite } from './pglite-migrations';

vi.mock('../_lib/logger.js', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  readCurrentBasis,
  readFirstMinute,
  readOpeningBasis,
} from '../_lib/es-spx-basis.js';
import logger from '../_lib/logger.js';

const MINUTE_MS = 60_000;

/** 8:30 CT of an EDT date (2026-10-29) and of an EST date (2026-11-05). */
const SESSIONS = [
  { label: 'EDT', date: '2026-10-29', open: '2026-10-29T13:30:00.000Z' },
  { label: 'EST', date: '2026-11-05', open: '2026-11-05T14:30:00.000Z' },
] as const;

let pg: PGlite;
let sql: never;

beforeAll(async () => {
  pg = await PGlite.create();
  await pg.query(`SET TIME ZONE 'America/Los_Angeles'`);
  // index_candles_1m: #52 creates spx_candles_1m, #54 adds a column the #112
  // compatibility view reads, #112 renames it and adds `symbol`, #113 and
  // #114 finish it, #123 adds the (symbol, timestamp DESC) index the readers
  // seek on. futures_bars: #12 creates es_bars (which #42 copies from), #42
  // creates futures_bars, #193 adds the order-flow columns, #204 `contract`.
  for (const id of [52, 54, 112, 113, 114, 123, 12, 42, 193, 204]) {
    await applyMigration(pg, id);
  }
  sql = neonOverPglite(pg) as never;
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  await pg.query('TRUNCATE index_candles_1m, futures_bars RESTART IDENTITY');
});

// ── Fixtures ─────────────────────────────────────────────────

/** ISO instant `minutes` (and `ms`) after `iso`. */
function after(iso: string, minutes: number, ms = 0): string {
  return new Date(Date.parse(iso) + minutes * MINUTE_MS + ms).toISOString();
}

/** A flat bar (open = high = low = close) unless `open` says otherwise. */
async function spxBar(
  iso: string,
  close: number,
  marketTime = 'r',
  symbol = 'SPX',
  open = close,
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, "timestamp", open, high, low, close, volume, market_time)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8)`,
    [
      symbol,
      iso.slice(0, 10),
      iso,
      open,
      Math.max(open, close),
      Math.min(open, close),
      close,
      marketTime,
    ],
  );
}

async function esBar(iso: string, close: number, open = close): Promise<void> {
  await pg.query(
    `INSERT INTO futures_bars (symbol, ts, open, high, low, close, volume)
     VALUES ('ES', $1, $2, $3, $4, $5, 100)`,
    [iso, open, Math.max(open, close), Math.min(open, close), close],
  );
}

/** A pair: SPX 6900.1234 and ES `basis` above it, both bars starting at `iso`. */
async function pair(iso: string, basis: number): Promise<void> {
  await spxBar(iso, 6900.1234);
  await esBar(iso, 6900.1234 + basis);
}

// ============================================================
// readCurrentBasis
// ============================================================

describe('readCurrentBasis against Postgres', () => {
  it('runs in the Los Angeles session, not UTC', async () => {
    const { rows } = await pg.query<{ TimeZone: string }>('SHOW TIME ZONE');
    expect(rows[0]?.TimeZone).toBe('America/Los_Angeles');
  });

  it.each(SESSIONS)(
    'reads the five bars closed in the 5 minutes ending at asOf ($label date)',
    async ({ open }) => {
      // asOf 10:14:20 CT = open + 104 min 20 s.
      const asOf = new Date(Date.parse(open) + 104 * MINUTE_MS + 20_000);
      const first = after(open, 99); // 10:09 CT: the oldest bar in the window
      // 10:08 CT starts 20 s before the lower bound and 10:14 CT is still open.
      await pair(after(open, 98), 99);
      for (const [i, basis] of [10, 11, 12, 13, 14].entries()) {
        await pair(after(first, i), basis);
      }
      await pair(after(open, 104), 99);

      const result = await readCurrentBasis(sql, asOf);

      expect(result?.basis).toBeCloseTo(12, 6);
      expect(result?.newestTs).toEqual(new Date(after(open, 103)));
    },
  );

  it('counts a bar whose ts + 1 min equals asOf', async () => {
    const asOf = new Date('2026-10-29T15:14:00.000Z');
    await pair('2026-10-29T15:09:00.000Z', 20);
    await pair('2026-10-29T15:10:00.000Z', 25);
    // Starts at asOf - 1 min exactly: it closes at asOf, so it is the third pair.
    await pair('2026-10-29T15:13:00.000Z', 30);

    const result = await readCurrentBasis(sql, asOf);

    expect(result?.basis).toBeCloseTo(25, 6);
    expect(result?.newestTs).toEqual(new Date('2026-10-29T15:13:00.000Z'));
  });

  it('excludes a bar starting 1 ms after asOf - 1 min, which is still open at asOf', async () => {
    const asOf = new Date('2026-10-29T15:14:00.000Z');
    await pair('2026-10-29T15:09:00.000Z', 20);
    await pair('2026-10-29T15:10:00.000Z', 25);
    await pair('2026-10-29T15:12:00.000Z', 30);
    await pair('2026-10-29T15:13:00.001Z', 100);

    const result = await readCurrentBasis(sql, asOf);

    // Three pairs, and the 100 is not among them.
    expect(result?.basis).toBeCloseTo(25, 6);
    expect(result?.newestTs).toEqual(new Date('2026-10-29T15:12:00.000Z'));
  });

  it('excludes the bar at exactly asOf - 6 min and includes one 1 ms later', async () => {
    const asOf = new Date('2026-10-29T15:14:00.000Z');
    await pair('2026-10-29T15:08:00.000Z', 100); // asOf - 6 min: out
    await pair('2026-10-29T15:08:00.001Z', 20); // 1 ms inside: in
    await pair('2026-10-29T15:10:00.000Z', 25);
    await pair('2026-10-29T15:13:00.000Z', 30);

    const result = await readCurrentBasis(sql, asOf);

    expect(result?.basis).toBeCloseTo(25, 6);
  });

  it('is null when the oldest edge leaves two pairs', async () => {
    const asOf = new Date('2026-10-29T15:14:00.000Z');
    await pair('2026-10-29T15:08:00.000Z', 20); // asOf - 6 min: out
    await pair('2026-10-29T15:10:00.000Z', 25);
    await pair('2026-10-29T15:13:00.000Z', 30);

    expect(await readCurrentBasis(sql, asOf)).toBeNull();
  });

  it('drops a minute with only one side, and counts the rest', async () => {
    const asOf = new Date('2026-10-29T15:14:20.000Z');
    await pair('2026-10-29T15:09:00.000Z', 10);
    await pair('2026-10-29T15:10:00.000Z', 20);
    await spxBar('2026-10-29T15:11:00.000Z', 6900.1234); // SPX only
    await esBar('2026-10-29T15:12:00.000Z', 6999.9999); // ES only
    await pair('2026-10-29T15:13:00.000Z', 30);

    const result = await readCurrentBasis(sql, asOf);

    expect(result?.basis).toBeCloseTo(20, 6);
    expect(result?.newestTs).toEqual(new Date('2026-10-29T15:13:00.000Z'));
  });

  it('is null when the one-sided minutes leave fewer than three pairs', async () => {
    const asOf = new Date('2026-10-29T15:14:20.000Z');
    await pair('2026-10-29T15:09:00.000Z', 10);
    await spxBar('2026-10-29T15:10:00.000Z', 6900.1234);
    await esBar('2026-10-29T15:11:00.000Z', 6910.1234);
    await esBar('2026-10-29T15:12:00.000Z', 6910.1234);
    await pair('2026-10-29T15:13:00.000Z', 30);

    expect(await readCurrentBasis(sql, asOf)).toBeNull();
  });

  it('pairs only SPX regular-session bars: not another market_time, not another symbol', async () => {
    const asOf = new Date('2026-10-29T15:14:20.000Z');
    await pair('2026-10-29T15:09:00.000Z', 10);
    await pair('2026-10-29T15:10:00.000Z', 20);
    await pair('2026-10-29T15:13:00.000Z', 30);
    // A pre-market SPX bar and an NDX bar, each with an ES bar at its minute.
    await spxBar('2026-10-29T15:11:00.000Z', 6900.1234, 'pr');
    await esBar('2026-10-29T15:11:00.000Z', 7000.1234);
    await spxBar('2026-10-29T15:12:00.000Z', 6900.1234, 'r', 'NDX');
    await esBar('2026-10-29T15:12:00.000Z', 7000.1234);

    const result = await readCurrentBasis(sql, asOf);

    expect(result?.basis).toBeCloseTo(20, 6);
  });

  it('hands the NUMERIC closes to the schema as numbers, not strings', async () => {
    await pair('2026-10-29T15:09:00.000Z', 10.5);
    await pair('2026-10-29T15:10:00.000Z', 11.25);
    await pair('2026-10-29T15:11:00.000Z', 12.125);
    // The driver returns a NUMERIC as a string, which the schema would drop:
    // the reader reads a value only because of `close::float8`.
    const stored = await pg.query<{ close: unknown }>(
      'SELECT close FROM futures_bars LIMIT 1',
    );
    expect(typeof stored.rows[0]?.close).toBe('string');

    const result = await readCurrentBasis(
      sql,
      new Date('2026-10-29T15:14:20.000Z'),
    );

    expect(typeof result?.basis).toBe('number');
    expect(result?.basis).toBeCloseTo(11.25, 6);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

// ============================================================
// readOpeningBasis
// ============================================================

describe('readOpeningBasis against Postgres', () => {
  /** Bars at 8:29 (out), 8:30-8:34 (in) and 8:35, 8:36 (out) CT. */
  async function seedOpeningWindow(open: string): Promise<void> {
    await pair(after(open, -1), 99);
    for (const [i, basis] of [10, 11, 12, 13, 14].entries()) {
      await pair(after(open, i), basis);
    }
    await pair(after(open, 5), 99);
    await pair(after(open, 6), 99);
  }

  it.each(SESSIONS)(
    'reads the 8:30-8:34 CT bars with no asOf ($label date)',
    async ({ date, open }) => {
      await seedOpeningWindow(open);

      const result = await readOpeningBasis(sql, date);

      // The 8:30 bar is in, the 8:29 bar and the 8:35 bar (open + 5 min) are
      // out: five pairs, median 12.
      expect(result).toBeCloseTo(12, 6);
    },
  );

  it.each(SESSIONS)(
    'caps the window at asOf - 1 min, to the millisecond ($label date)',
    async ({ date, open }) => {
      await seedOpeningWindow(open);
      const asOfAt = (minutes: number, ms = 0): Date =>
        new Date(after(open, minutes, ms));

      // asOf 8:33:00 CT: the 8:32 bar closes exactly at asOf, so it counts:
      // pairs 10, 11, 12.
      expect(await readOpeningBasis(sql, date, asOfAt(3))).toBeCloseTo(11, 6);
      // 1 ms earlier and the 8:32 bar is still open: two pairs.
      expect(await readOpeningBasis(sql, date, asOfAt(3, -1))).toBeNull();
      // Mid-window, asOf 8:33:20 CT: still pairs 10, 11, 12.
      expect(await readOpeningBasis(sql, date, asOfAt(3, 20_000))).toBeCloseTo(
        11,
        6,
      );
      // asOf 8:34:00 CT adds the 8:33 bar: 10, 11, 12, 13.
      expect(await readOpeningBasis(sql, date, asOfAt(4))).toBeCloseTo(11.5, 6);
      // Past the window the cap removes nothing: all five.
      expect(await readOpeningBasis(sql, date, asOfAt(60))).toBeCloseTo(12, 6);
    },
  );

  it.each(SESSIONS)(
    'is null before the third bar has closed, and before the open ($label date)',
    async ({ date, open }) => {
      await seedOpeningWindow(open);

      expect(
        await readOpeningBasis(sql, date, new Date(after(open, 0))),
      ).toBeNull();
      expect(
        await readOpeningBasis(sql, date, new Date(after(open, -30))),
      ).toBeNull();
    },
  );

  it('drops a minute with only one side', async () => {
    const open = '2026-10-29T13:30:00.000Z';
    await pair(after(open, 0), 10);
    await spxBar(after(open, 1), 6900.1234); // SPX only
    await esBar(after(open, 2), 6999.9999); // ES only
    await pair(after(open, 3), 20);
    await pair(after(open, 4), 30);

    expect(await readOpeningBasis(sql, '2026-10-29')).toBeCloseTo(20, 6);
  });

  it('is null for a date with no bars, and with only two pairs', async () => {
    expect(await readOpeningBasis(sql, '2026-10-29')).toBeNull();

    const open = '2026-10-29T13:30:00.000Z';
    await pair(after(open, 0), 10);
    await pair(after(open, 1), 20);
    await spxBar(after(open, 2), 6900.1234);
    await esBar(after(open, 3), 6910.1234);

    expect(await readOpeningBasis(sql, '2026-10-29')).toBeNull();
  });

  it('does not read the other date’s bars', async () => {
    await seedOpeningWindow('2026-11-05T14:30:00.000Z');

    // The EDT date's window (13:30Z) holds nothing, even though the EST date
    // has a full window an hour later.
    expect(await readOpeningBasis(sql, '2026-10-29')).toBeNull();
  });
});

// ============================================================
// readFirstMinute
// ============================================================

describe('readFirstMinute against Postgres', () => {
  it.each(SESSIONS)(
    'reads the closes of the 8:30 CT bars ($label date)',
    async ({ date, open }) => {
      await spxBar(open, 6890.5);
      await esBar(open, 6924.75);

      expect(await readFirstMinute(sql, date)).toEqual({
        spx830: 6890.5,
        es830: 6924.75,
      });
    },
  );

  it('returns the close, not the open, when the two differ', async () => {
    const open = '2026-10-29T13:30:00.000Z';
    // The SPX bar opens on the index's first calculation, 33 pts under where
    // it closes; the ES bar opens 5 pts under its close.
    await spxBar(open, 6890.5, 'r', 'SPX', 6857.25);
    await esBar(open, 6924.75, 6919.75);

    const result = await readFirstMinute(sql, '2026-10-29');

    expect(result.spx830).toBeCloseTo(6890.5, 6);
    expect(result.es830).toBeCloseTo(6924.75, 6);
  });

  it('hands the NUMERIC closes to the schema as numbers, not strings', async () => {
    const open = '2026-10-29T13:30:00.000Z';
    await spxBar(open, 6890.1234);
    await esBar(open, 6924.75);
    const stored = await pg.query<{ close: unknown }>(
      'SELECT close FROM index_candles_1m LIMIT 1',
    );
    expect(typeof stored.rows[0]?.close).toBe('string');

    const result = await readFirstMinute(sql, '2026-10-29');

    // The driver returns a NUMERIC as a string, which the schema would drop:
    // the reader reads a value only because of `close::float8`.
    expect(typeof result.spx830).toBe('number');
    expect(typeof result.es830).toBe('number');
    expect(result.spx830).toBeCloseTo(6890.1234, 6);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('returns null for the side with no bar, and the close of the other', async () => {
    const open = '2026-10-29T13:30:00.000Z';
    await spxBar(open, 6890.5);
    expect(await readFirstMinute(sql, '2026-10-29')).toEqual({
      spx830: 6890.5,
      es830: null,
    });

    await pg.query('TRUNCATE index_candles_1m, futures_bars');
    await esBar(open, 6924.75);
    expect(await readFirstMinute(sql, '2026-10-29')).toEqual({
      spx830: null,
      es830: 6924.75,
    });

    await pg.query('TRUNCATE index_candles_1m, futures_bars');
    expect(await readFirstMinute(sql, '2026-10-29')).toEqual({
      spx830: null,
      es830: null,
    });
  });

  it('does not read the bars of the minutes beside the open', async () => {
    const open = '2026-10-29T13:30:00.000Z';
    for (const minutes of [-1, 1, 2]) {
      await spxBar(after(open, minutes), 7000.5);
      await esBar(after(open, minutes), 7034.75);
    }
    // 1 ms off the open is another bar too.
    await spxBar(after(open, 0, 1), 7000.5);
    await esBar(after(open, 0, -1), 7034.75);

    expect(await readFirstMinute(sql, '2026-10-29')).toEqual({
      spx830: null,
      es830: null,
    });
  });

  it('does not read the other date’s open', async () => {
    await spxBar('2026-11-05T14:30:00.000Z', 6890.5);
    await esBar('2026-11-05T14:30:00.000Z', 6924.75);

    // The EDT date's open (13:30Z) holds nothing, though the EST date has bars
    // an hour later.
    expect(await readFirstMinute(sql, '2026-10-29')).toEqual({
      spx830: null,
      es830: null,
    });
  });

  it('reads no SPX pre-market row and no other index at the open instant', async () => {
    const open = '2026-10-29T13:30:00.000Z';
    await spxBar(open, 7000.5, 'pr');
    await spxBar(open, 25000.5, 'r', 'NDX');
    await esBar(open, 6924.75);

    // Neither row is the SPX regular-session bar: no SPX print, the ES one stays.
    expect(await readFirstMinute(sql, '2026-10-29')).toEqual({
      spx830: null,
      es830: 6924.75,
    });
  });

  it('reads the SPX row, not the NDX row, when both are regular-session bars at the open', async () => {
    const open = '2026-10-29T13:30:00.000Z';
    await spxBar(open, 25000.5, 'r', 'NDX');
    await spxBar(open, 6890.5);
    await esBar(open, 6924.75);

    expect(await readFirstMinute(sql, '2026-10-29')).toEqual({
      spx830: 6890.5,
      es830: 6924.75,
    });
  });

  it('reads no futures bar of another symbol at the open instant', async () => {
    const open = '2026-10-29T13:30:00.000Z';
    await pg.query(
      `INSERT INTO futures_bars (symbol, ts, open, high, low, close, volume)
       VALUES ('NQ', $1, 25000, 25000, 25000, 25000, 100)`,
      [open],
    );

    expect((await readFirstMinute(sql, '2026-10-29')).es830).toBeNull();
  });

  it.each(SESSIONS)(
    'applies the closed-bar rule to the millisecond ($label date)',
    async ({ date, open }) => {
      await spxBar(open, 6890.5);
      await esBar(open, 6924.75);
      const none = { spx830: null, es830: null };
      const both = { spx830: 6890.5, es830: 6924.75 };

      // The 8:30 bar closes at 8:31:00 CT, so 8:30:59.999 sees neither.
      expect(
        await readFirstMinute(sql, date, new Date(after(open, 0))),
      ).toEqual(none);
      expect(
        await readFirstMinute(sql, date, new Date(after(open, 0, 59_000))),
      ).toEqual(none);
      expect(
        await readFirstMinute(sql, date, new Date(after(open, 0, 59_999))),
      ).toEqual(none);
      expect(
        await readFirstMinute(sql, date, new Date(after(open, 1))),
      ).toEqual(both);
      expect(
        await readFirstMinute(sql, date, new Date(after(open, 1, 1))),
      ).toEqual(both);
      expect(
        await readFirstMinute(sql, date, new Date(after(open, 60))),
      ).toEqual(both);
    },
  );
});
