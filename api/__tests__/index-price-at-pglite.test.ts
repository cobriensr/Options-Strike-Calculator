// @vitest-environment node

/**
 * REAL-SQL truth table for the `index_price_at` function (migration #218): the
 * one definition of the closed-bar rule (spec
 * docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md, section 6
 * and decision 8).
 *
 * The price at time `t` is the close of the latest regular bar whose minute
 * has ended (`timestamp + 1 minute <= t`). Inside the session's first minute no
 * bar has closed, so the price is the 09:30 bar's open. A bar tagged `r` before
 * the open, a pre-market bar or a post-market bar is never a price.
 *
 * The function finds the day's 09:30 ET open with `AT TIME ZONE
 * 'America/New_York'`, so it must not move with the session time zone: every
 * case runs under UTC and Asia/Tokyo (where the session date is already the
 * next one at mid-session), on an EST day, a half day and an EDT day.
 *
 * A last case reads the function's declaration from pg_proc (LANGUAGE sql,
 * STABLE, not STRICT, not SECURITY DEFINER, no SET clause, one signature): the
 * properties that let Postgres inline it into its callers, which no result
 * above can see.
 *
 * pglite is real Postgres in WASM. index_candles_1m comes from the real
 * migrations (#52, #54, #112, #113, #114); #218 is the function under test.
 * Nothing else is mocked, so the test drives the SQL the callers will run.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration } from './pglite-migrations.js';

const EST = 5; // UTC offset in hours of an ET date outside daylight time
const EDT = 4;

const FULL_DAY = '2026-12-07'; // a Monday, EST: 09:30 ET = 14:30Z
const NEXT_DAY = '2026-12-08';
const HALF_DAY = '2026-11-27'; // the Friday after Thanksgiving, closes 13:00 ET
const EDT_DAY = '2026-07-22'; // a Wednesday, EDT: 09:30 ET = 13:30Z

/** The UTC instant of an ET wall time `HH:MM[:SS[.mmm]]` on `day`. */
function at(day: string, wall: string, utcOffsetHours: number): string {
  const full = wall.length === 5 ? `${wall}:00` : wall;
  const utcMs = Date.parse(`${day}T${full}Z`) + utcOffsetHours * 3_600_000;
  return new Date(utcMs).toISOString();
}

/** An ET wall time on the EST full day. */
const est = (wall: string) => at(FULL_DAY, wall, EST);

let pg: PGlite;

beforeAll(async () => {
  pg = await PGlite.create();
  // index_candles_1m: #52 creates spx_candles_1m, #54 adds a column the #112
  // compatibility view reads, #112 renames it and adds symbol and the
  // (symbol, date, timestamp) unique key, #113 and #114 finish it.
  for (const id of [52, 54, 112, 113, 114, 218]) await applyMigration(pg, id);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

/**
 * One regular session's bars: minute i opens at base + i and closes at
 * base + i + 0.5, so an open, a close and each neighbour are all different
 * numbers. Minute 0 is 09:30 ET on `day`.
 */
async function seedSession(
  symbol: string,
  day: string,
  utcOffsetHours: number,
  base: number,
  minutes: number,
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time)
     SELECT $1, $2::date, $3::timestamptz + i * interval '1 minute',
            $4::numeric + i, $4::numeric + i + 0.5,
            $4::numeric + i, $4::numeric + i + 0.5, 0, 'r'
     FROM generate_series(0, $5::int - 1) AS i`,
    [symbol, day, at(day, '09:30', utcOffsetHours), base, minutes],
  );
}

/** One bar with an explicit session tag. */
async function bar(
  symbol: string,
  day: string,
  timestamp: string,
  open: number,
  close: number,
  marketTime: 'pr' | 'r' | 'po',
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time)
     VALUES ($1, $2::date, $3::timestamptz, $4, $5, $4, $5, 0, $6)`,
    [symbol, day, timestamp, open, close, marketTime],
  );
}

/**
 * The function as the callers bind it: the day cast to date and the time cast
 * to timestamptz. Prices are returned as numbers, the time as an ISO string.
 */
async function priceAt(
  symbol: string,
  day: string,
  t: string,
): Promise<{ price: number; priceAt: string }[]> {
  const { rows } = await pg.query<{
    price: string | number;
    price_at: Date;
  }>(
    `SELECT price, price_at FROM index_price_at($1, $2::date, $3::timestamptz)`,
    [symbol, day, t],
  );
  return rows.map((r) => ({
    price: Number(r.price),
    priceAt: r.price_at.toISOString(),
  }));
}

describe.each(['UTC', 'Asia/Tokyo'])(
  'index_price_at under session TimeZone %s',
  (zone) => {
    beforeEach(async () => {
      await pg.exec(`
        SET TimeZone = 'UTC';
        TRUNCATE index_candles_1m;
        SET TimeZone = '${zone}';
      `);
      // An EST full day: 390 regular bars (09:30 to 15:59 ET; the 15:59 bar
      // closes at 16:00), a pre-market 09:29 bar and a post-market 16:00 bar.
      await seedSession('SPX', FULL_DAY, EST, 7000, 390);
      await bar('SPX', FULL_DAY, est('09:29'), 6999, 6999.5, 'pr');
      await bar('SPX', FULL_DAY, est('16:00'), 7400, 7400.5, 'po');
      // A half day: 210 regular bars (09:30 to 12:59 ET), a post-market 13:00.
      await seedSession('SPX', HALF_DAY, EST, 8000, 210);
      await bar(
        'SPX',
        HALF_DAY,
        at(HALF_DAY, '13:00', EST),
        8210,
        8210.5,
        'po',
      );
      // An EDT full day.
      await seedSession('SPX', EDT_DAY, EDT, 9000, 390);
    });

    it('takes the bar that closes exactly at t', async () => {
      // The 10:04 bar (minute 34) has just closed; the 10:05 bar is forming.
      expect(await priceAt('SPX', FULL_DAY, est('10:05:00.000'))).toEqual([
        { price: 7034.5, priceAt: est('10:05') },
      ]);
    });

    it.each(['10:05:00.001', '10:05:30', '10:05:59.999'])(
      'never takes the forming bar (t = %s ET)',
      async (wall) => {
        expect(await priceAt('SPX', FULL_DAY, est(wall))).toEqual([
          { price: 7034.5, priceAt: est('10:05') },
        ]);
      },
    );

    it('takes the next bar once the minute ends', async () => {
      expect(await priceAt('SPX', FULL_DAY, est('10:06:00'))).toEqual([
        { price: 7035.5, priceAt: est('10:06') },
      ]);
    });

    it.each(['09:30:00.000', '09:30:59.999'])(
      'gives the opening print at %s ET',
      async (wall) => {
        expect(await priceAt('SPX', FULL_DAY, est(wall))).toEqual([
          { price: 7000, priceAt: est('09:30') },
        ]);
      },
    );

    it('gives the 09:30 close at 09:31:00 ET', async () => {
      expect(await priceAt('SPX', FULL_DAY, est('09:31:00'))).toEqual([
        { price: 7000.5, priceAt: est('09:31') },
      ]);
    });

    it('gives no price in the first minute when the 09:30 bar is missing', async () => {
      await pg.query(
        `DELETE FROM index_candles_1m WHERE symbol = 'SPX' AND timestamp = $1`,
        [est('09:30')],
      );

      expect(await priceAt('SPX', FULL_DAY, est('09:30:30'))).toEqual([]);
    });

    it('gives no price in the second minute when the 09:30 bar is missing', async () => {
      // No bar has closed and the opening print belongs to the 09:30 bar only:
      // the 09:31 bar is still forming and its open is not a price.
      await pg.query(
        `DELETE FROM index_candles_1m WHERE symbol = 'SPX' AND timestamp = $1`,
        [est('09:30')],
      );

      expect(await priceAt('SPX', FULL_DAY, est('09:31:30'))).toEqual([]);
    });

    it.each(['09:29:30', '09:29:59.999'])(
      'gives no price before the open (t = %s ET, the pr 09:29 bar stored)',
      async (wall) => {
        expect(await priceAt('SPX', FULL_DAY, est(wall))).toEqual([]);
      },
    );

    it.each(['16:00:00', '16:30:00'])(
      'takes the last regular bar after the close (t = %s ET)',
      async (wall) => {
        // The 15:59 bar (minute 389), never the po 16:00 bar.
        expect(await priceAt('SPX', FULL_DAY, est(wall))).toEqual([
          { price: 7389.5, priceAt: est('16:00') },
        ]);
      },
    );

    it('takes the last regular bar of a half day after its close', async () => {
      // The 12:59 bar (minute 209), never the po 13:00 bar.
      expect(
        await priceAt('SPX', HALF_DAY, at(HALF_DAY, '13:30', EST)),
      ).toEqual([{ price: 8209.5, priceAt: at(HALF_DAY, '13:00', EST) }]);
    });

    it('stays inside the given day', async () => {
      // FULL_DAY has bars; NEXT_DAY has none, and its open has not come yet.
      expect(
        await priceAt('SPX', NEXT_DAY, at(NEXT_DAY, '09:29', EST)),
      ).toEqual([]);
    });

    it('ignores a bar whose date column names another day', async () => {
      await pg.query(
        `UPDATE index_candles_1m SET date = $1::date
          WHERE symbol = 'SPX' AND date = $2::date`,
        [NEXT_DAY, FULL_DAY],
      );

      expect(await priceAt('SPX', FULL_DAY, est('10:05:30'))).toEqual([]);
      expect(await priceAt('SPX', FULL_DAY, est('09:30:30'))).toEqual([]);
    });

    it('reads only the given symbol', async () => {
      // An NDX session on the same day, minute for minute, at other levels.
      await seedSession('NDX', FULL_DAY, EST, 21000, 390);

      expect(await priceAt('SPX', FULL_DAY, est('10:05:30'))).toEqual([
        { price: 7034.5, priceAt: est('10:05') },
      ]);
      expect(await priceAt('NDX', FULL_DAY, est('10:05:30'))).toEqual([
        { price: 21034.5, priceAt: est('10:05') },
      ]);
      expect(await priceAt('SPX', FULL_DAY, est('09:30:30'))).toEqual([
        { price: 7000, priceAt: est('09:30') },
      ]);
      expect(await priceAt('NDX', FULL_DAY, est('09:30:30'))).toEqual([
        { price: 21000, priceAt: est('09:30') },
      ]);
    });

    it('never takes a regular-tagged bar before the open', async () => {
      await pg.query(
        `UPDATE index_candles_1m SET market_time = 'r'
          WHERE symbol = 'SPX' AND timestamp = $1`,
        [est('09:29')],
      );

      // The r 09:29 bar is not a price: the opening print is the 09:30 open.
      expect(await priceAt('SPX', FULL_DAY, est('09:30:30'))).toEqual([
        { price: 7000, priceAt: est('09:30') },
      ]);
    });

    it('gives no opening print when the 09:30 bar is not regular-tagged', async () => {
      await pg.query(
        `UPDATE index_candles_1m SET market_time = 'pr'
          WHERE symbol = 'SPX' AND timestamp = $1`,
        [est('09:30')],
      );

      expect(await priceAt('SPX', FULL_DAY, est('09:30:30'))).toEqual([]);
    });

    it.each([
      ['09:30:30', 9000, '09:30'],
      ['10:05:30', 9034.5, '10:05'],
      ['16:30:00', 9389.5, '16:00'],
    ])(
      'finds the ET open on an EDT day (t = %s ET)',
      async (wall, price, priceAtWall) => {
        expect(await priceAt('SPX', EDT_DAY, at(EDT_DAY, wall, EDT))).toEqual([
          { price, priceAt: at(EDT_DAY, priceAtWall, EDT) },
        ]);
      },
    );
  },
);

// The session zone does not touch pg_proc, so this runs once, outside the
// zone cases. The results of the function are the same with or without these
// properties, so no case above can see them go.
describe('index_price_at declaration', () => {
  it('stays inlinable: LANGUAGE sql, STABLE, not STRICT, not SECURITY DEFINER, no SET clause, one signature', async () => {
    // Postgres inlines a SQL set-returning function into its caller only when
    // it is not STRICT, not VOLATILE, not SECURITY DEFINER and carries no SET
    // clause (proconfig). The callers' `(SELECT price FROM index_price_at(...))`
    // and `LEFT JOIN LATERAL (... FROM index_price_at(...))` rely on that to
    // push their parameters into the (symbol, date, timestamp) index scan. A
    // later CREATE OR REPLACE that adds STRICT, SECURITY DEFINER or a
    // `SET search_path`, or drops STABLE, would give identical rows and run one
    // opaque call per row. A second overload would also show up here as a
    // second row.
    const { rows } = await pg.query<{
      provolatile: string;
      proisstrict: boolean;
      prosecdef: boolean;
      proconfig: string[] | null;
      lanname: string;
      identity_args: string;
    }>(
      `SELECT p.provolatile, p.proisstrict, p.prosecdef, p.proconfig,
              l.lanname,
              pg_get_function_identity_arguments(p.oid) AS identity_args
         FROM pg_proc p
         JOIN pg_language l ON l.oid = p.prolang
        WHERE p.proname = 'index_price_at'`,
    );

    expect(rows).toEqual([
      {
        provolatile: 's',
        proisstrict: false,
        prosecdef: false,
        proconfig: null,
        lanname: 'sql',
        identity_args:
          'p_symbol text, p_day date, p_t timestamp with time zone',
      },
    ]);
  });
});
