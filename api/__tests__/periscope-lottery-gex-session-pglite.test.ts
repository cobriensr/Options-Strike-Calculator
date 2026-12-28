// @vitest-environment node

/**
 * REAL-SQL tests for the Periscope lottery's GEX lookup (fetchGexTarget). A
 * fire reads gex_target_features only from its own ET trading session and
 * never from a zero row.
 *
 * Why: the table keeps the top 10 strikes by |gex| per mode per ladder. On a
 * broken opening ladder (all or mostly zero gamma) the ties land on the lowest
 * strikes with gex_dollars = 0 and call_ratio = 0. The lookup took the newest
 * row for the strike at or before the fire, however old, so a later fire at
 * such a strike read that zero row (sometimes from an earlier day). A zero
 * call_ratio sits under the put gate's CALL_RATIO_MAX, and a zero gex_dollars
 * sits under the call gate's GEX_DOLLARS_MAX, so both gates passed.
 *
 * The lookup now requires date = the fire's ET date (taken from the
 * timestamptz, so it does not move with the session time zone, as in the spot
 * lookup of periscope-lottery-spot-session-pglite.test.ts) and
 * gex_dollars <> 0, so the latest non-zero row of that session answers and a
 * session with none gives no row, so no fire.
 *
 * pglite is real Postgres in WASM. Only the Neon driver is replaced, with a
 * Neon-shaped tagged template. gex_target_features, periscope_snapshots,
 * index_candles_1m and index_price_at come from the real migrations; the three
 * tables the other lookups read (ws_option_trades, market_snapshots,
 * net_flow_per_ticker_history) are minimal fixtures, since those lookups are
 * not under test.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const holder = vi.hoisted(() => ({ sql: null as unknown }));

vi.mock('@neondatabase/serverless', () => ({ neon: () => holder.sql }));

import { _resetDb } from '../_lib/db.js';
import {
  detectCallLottery,
  detectCallLotteryAllForDate,
  detectPutLottery,
  detectPutLotteryAllForDate,
  fetchGexTarget,
} from '../_lib/periscope-lottery-finder.js';
import { applyMigration, neonOverPglite } from './pglite-migrations.js';

const MINUTE = 60_000;

const DAY = '2026-07-22';
const PRIOR_DAY = '2026-07-21';
const FIRE_AT = '2026-07-22T15:00:00.000Z'; // 11:00 EDT
const STRIKE = 7000;

let pg: PGlite;
const originalUrl = process.env.DATABASE_URL;

beforeAll(async () => {
  pg = await PGlite.create();
  holder.sql = neonOverPglite(pg);
  process.env.DATABASE_URL = 'postgres://pglite';
  _resetDb();
  // #51 creates gex_target_features, #55 adds two columns and #58 drops the
  // scoring columns (the table as production has it). #52, #54, #112, #113
  // and #114 build index_candles_1m, #140 periscope_snapshots, #218
  // index_price_at (the spot lookup).
  for (const id of [51, 52, 54, 55, 58, 112, 113, 114, 140, 218]) {
    await applyMigration(pg, id);
  }
  await pg.exec(`
    CREATE TABLE ws_option_trades (
      ticker TEXT, expiry DATE, strike NUMERIC, option_type TEXT,
      executed_at TIMESTAMPTZ, canceled BOOLEAN, price NUMERIC
    );
    CREATE TABLE market_snapshots (
      date DATE, entry_time TEXT, created_at TIMESTAMPTZ, vix NUMERIC
    );
    CREATE TABLE net_flow_per_ticker_history (
      ticker TEXT, ts TIMESTAMPTZ, net_call_prem NUMERIC, net_put_prem NUMERIC
    );
  `);
}, 60_000);

afterAll(async () => {
  await pg.close();
  process.env.DATABASE_URL = originalUrl;
  _resetDb();
});

beforeEach(async () => {
  await pg.exec(`
    SET TimeZone = 'UTC';
    TRUNCATE periscope_snapshots, index_candles_1m, gex_target_features,
             ws_option_trades, market_snapshots, net_flow_per_ticker_history;
  `);
});

interface GexSeed {
  /** The row's trading date (the column the lookup bounds). */
  date: string;
  /** When the ladder was captured. */
  at: string;
  gex: number;
  callRatio?: number;
  strike?: number;
  mode?: 'oi' | 'vol' | 'dir';
}

/** One gex_target_features row, with the NOT NULL inputs the lookup ignores filled in. */
async function gexRow({
  date,
  at,
  gex,
  callRatio = 0.8,
  strike = STRIKE,
  mode = 'oi',
}: GexSeed): Promise<void> {
  await pg.query(
    `INSERT INTO gex_target_features
       (date, timestamp, mode, math_version, strike, gex_dollars, call_ratio,
        dist_from_spot, spot_price, minutes_after_noon_ct)
     VALUES ($1, $2, $3, 'v1', $4, $5, $6, 0, 7050, 0)`,
    [date, at, mode, strike, gex, callRatio],
  );
}

/** What the lookup returned, as numbers (the driver hands NUMERIC back as text). */
async function lookup(
  strike = STRIKE,
  at = FIRE_AT,
): Promise<{ gex: number; callRatio: number } | null> {
  const row = await fetchGexTarget(strike, new Date(at));
  return row
    ? { gex: Number(row.gex_dollars), callRatio: Number(row.call_ratio) }
    : null;
}

describe('fetchGexTarget — the fire’s own session, never a zero row', () => {
  it('returns the latest non-zero oi row of the session at or before the fire', async () => {
    await gexRow({ date: DAY, at: '2026-07-22T14:00:00.000Z', gex: 100 });
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:30:00.000Z',
      gex: 200,
      callRatio: 0.7,
    });
    // A row stamped exactly at the fire counts; one after it does not.
    await gexRow({
      date: DAY,
      at: FIRE_AT,
      gex: 300,
      callRatio: 0.6,
    });
    await gexRow({ date: DAY, at: '2026-07-22T15:01:00.000Z', gex: 900 });

    expect(await lookup()).toEqual({ gex: 300, callRatio: 0.6 });
  });

  it('lets the latest non-zero row win over older ones', async () => {
    await gexRow({ date: DAY, at: '2026-07-22T14:50:00.000Z', gex: 500 });
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:20:00.000Z',
      gex: 100,
      callRatio: 0.2,
    });
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:40:00.000Z',
      gex: -250,
      callRatio: 0.4,
    });

    // 14:50 is the newest; rows inserted out of time order do not matter.
    expect(await lookup()).toEqual({ gex: 500, callRatio: 0.8 });
  });

  it('skips a zero row stamped after a non-zero row of the same session', async () => {
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:30:00.000Z',
      gex: -400,
      callRatio: 0.9,
    });
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:55:00.000Z',
      gex: 0,
      callRatio: 0,
    });

    expect(await lookup()).toEqual({ gex: -400, callRatio: 0.9 });
  });

  it('returns null when the session holds only zero rows', async () => {
    await gexRow({
      date: DAY,
      at: '2026-07-22T13:35:00.000Z',
      gex: 0,
      callRatio: 0,
    });
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:55:00.000Z',
      gex: 0,
      callRatio: 0,
    });

    expect(await lookup()).toBeNull();
  });

  it('does not read a row of an earlier session', async () => {
    // The strike has a healthy row from yesterday's close and nothing today.
    await gexRow({
      date: PRIOR_DAY,
      at: '2026-07-21T19:55:00.000Z',
      gex: 600,
      callRatio: 0.5,
    });

    expect(await lookup()).toBeNull();
  });

  it('does not fall back to an earlier session when today holds only a zero row', async () => {
    // The incident shape: a zero row today, a real one before it.
    await gexRow({ date: PRIOR_DAY, at: '2026-07-21T19:55:00.000Z', gex: 600 });
    await gexRow({
      date: DAY,
      at: '2026-07-22T13:35:00.000Z',
      gex: 0,
      callRatio: 0,
    });

    expect(await lookup()).toBeNull();
  });

  it('prefers a same-session row over a later-stamped row of another date', async () => {
    await gexRow({ date: DAY, at: '2026-07-22T14:00:00.000Z', gex: 100 });
    // Stamped inside the session's hours but filed under the next date.
    await gexRow({
      date: '2026-07-23',
      at: '2026-07-22T14:30:00.000Z',
      gex: 700,
    });

    expect(await lookup()).toEqual({ gex: 100, callRatio: 0.8 });
  });

  it('ignores vol and dir rows', async () => {
    await gexRow({ date: DAY, at: '2026-07-22T14:00:00.000Z', gex: 100 });
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:50:00.000Z',
      gex: 800,
      mode: 'vol',
    });
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:55:00.000Z',
      gex: 900,
      mode: 'dir',
    });

    expect(await lookup()).toEqual({ gex: 100, callRatio: 0.8 });
  });

  it('returns null when the session has only vol and dir rows', async () => {
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:50:00.000Z',
      gex: 800,
      mode: 'vol',
    });
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:55:00.000Z',
      gex: 900,
      mode: 'dir',
    });

    expect(await lookup()).toBeNull();
  });

  it('ignores other strikes', async () => {
    await gexRow({
      date: DAY,
      at: '2026-07-22T14:00:00.000Z',
      gex: 100,
      strike: 7005,
    });

    expect(await lookup()).toBeNull();
  });

  it.each([
    // After 8 pm ET the UTC date has already rolled; ET has not.
    [
      'UTC',
      '2026-07-22',
      '2026-07-23T00:40:00.000Z',
      '2026-07-22T23:30:00.000Z',
      '2026-07-23T00:30:00.000Z',
      '2026-07-23',
    ],
    [
      'UTC',
      '2026-11-20',
      '2026-11-21T01:40:00.000Z',
      '2026-11-21T00:30:00.000Z',
      '2026-11-21T01:00:00.000Z',
      '2026-11-21',
    ],
    // At 11:00 ET Tokyo is already on the next date.
    [
      'Asia/Tokyo',
      '2026-07-22',
      '2026-07-22T15:00:00.000Z',
      '2026-07-22T14:55:00.000Z',
      '2026-07-22T14:58:00.000Z',
      '2026-07-23',
    ],
    [
      'Asia/Tokyo',
      '2026-11-20',
      '2026-11-20T16:00:00.000Z',
      '2026-11-20T15:55:00.000Z',
      '2026-11-20T15:58:00.000Z',
      '2026-11-21',
    ],
  ])(
    "takes the fire's ET date, not the %s session's (%s)",
    async (zone, etDate, fireAt, rowAt, laterRowAt, sessionDate) => {
      await pg.exec(`SET TimeZone = '${zone}'`);
      await gexRow({ date: etDate, at: rowAt, gex: 100, callRatio: 0.3 });
      // Stamped later and filed under the other calendar date: a bound on the
      // UTC or Tokyo date would pick it.
      await gexRow({ date: sessionDate, at: laterRowAt, gex: 700 });

      expect(await lookup(STRIKE, fireAt)).toEqual({
        gex: 100,
        callRatio: 0.3,
      });
    },
  );
});

/**
 * One SPX minute bar, a regular one, that has closed before the fire. The
 * lookup under test is GEX; the spot only has to exist.
 */
async function spotBar(date: string, at: string, close: number): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time)
     VALUES ('SPX', $1, $2, $3, $3, $3, $3, 0, 'r')`,
    [date, at, close],
  );
}

const iso = (at: string, offsetMin: number): string =>
  new Date(Date.parse(at) + offsetMin * MINUTE).toISOString();

/**
 * One put-lottery candidate at FIRE_AT: charm at strike 7000 moves 1000 ->
 * 3000, spot 7050, with a cheap 6950 put trading just after. Every later
 * filter passes, so the GEX row alone decides the fire.
 */
async function seedPutEvent(): Promise<void> {
  for (const [slot, value] of [
    [iso(FIRE_AT, -10), 1000],
    [FIRE_AT, 3000],
  ] as const) {
    await pg.query(
      `INSERT INTO periscope_snapshots (captured_at, expiry, panel, strike, value)
       VALUES ($1, $2, 'charm', 7000, $3)`,
      [slot, DAY, value],
    );
  }
  await pg.query(
    `INSERT INTO ws_option_trades
       (ticker, expiry, strike, option_type, executed_at, canceled, price)
     VALUES ('SPXW', $1, 6950, 'P', $2, FALSE, 0.42)`,
    [DAY, iso(FIRE_AT, 1)],
  );
  await spotBar(DAY, iso(FIRE_AT, -5), 7050);
}

/**
 * One call-lottery candidate at FIRE_AT: gamma at strike 7100 moves -1000 ->
 * -50000, spot 7050, with a cheap 7150 call trading just after. The call
 * filter ranks candidates, so 201 positive-gamma filler strikes (rejected by
 * the sign filter) fill the day's delta distribution; the target is the top
 * of both ranks.
 */
async function seedCallEvent(): Promise<void> {
  await pg.query(
    `INSERT INTO periscope_snapshots (captured_at, expiry, panel, strike, value)
     SELECT s.slot, $1::date, 'gamma', 6000 + i, 100 + i * s.mult
     FROM generate_series(0, 200) AS i
     CROSS JOIN (VALUES ($2::timestamptz, 1), ($3::timestamptz, 2)) AS s(slot, mult)`,
    [DAY, iso(FIRE_AT, -10), FIRE_AT],
  );
  for (const [slot, value] of [
    [iso(FIRE_AT, -10), -1000],
    [FIRE_AT, -50000],
  ] as const) {
    await pg.query(
      `INSERT INTO periscope_snapshots (captured_at, expiry, panel, strike, value)
       VALUES ($1, $2, 'gamma', 7100, $3)`,
      [slot, DAY, value],
    );
  }
  await pg.query(
    `INSERT INTO ws_option_trades
       (ticker, expiry, strike, option_type, executed_at, canceled, price)
     VALUES ('SPXW', $1, 7150, 'C', $2, FALSE, 0.1)`,
    [DAY, iso(FIRE_AT, 1)],
  );
  await spotBar(DAY, iso(FIRE_AT, -5), 7050);
}

describe.each([
  ['live detectPutLottery', () => detectPutLottery(DAY)],
  [
    'backfill detectPutLotteryAllForDate',
    () => detectPutLotteryAllForDate(DAY, { includeGexbot: true }),
  ],
] as const)(
  '%s — the put gate reads the fire’s own session only',
  (_n, detect) => {
    it('fires on a non-zero row of the session (control)', async () => {
      await seedPutEvent();
      await gexRow({
        date: DAY,
        at: iso(FIRE_AT, -1),
        gex: 500_000_000,
        callRatio: 0.8,
      });

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.gexDollars).toBe(500_000_000);
      expect(fires[0]!.callRatio).toBe(0.8);
    });

    it('rejects a strike whose only row is a zero row of the session', async () => {
      await seedPutEvent();
      await gexRow({ date: DAY, at: iso(FIRE_AT, -1), gex: 0, callRatio: 0 });

      expect(await detect()).toEqual([]);
    });

    it('rejects a strike whose only row is from the prior session', async () => {
      await seedPutEvent();
      await gexRow({
        date: PRIOR_DAY,
        at: '2026-07-21T19:55:00.000Z',
        gex: 500_000_000,
        callRatio: 0.8,
      });

      expect(await detect()).toEqual([]);
    });

    it('rejects a strike with a prior-session row and a zero row today', async () => {
      await seedPutEvent();
      await gexRow({
        date: PRIOR_DAY,
        at: '2026-07-21T19:55:00.000Z',
        gex: 500_000_000,
        callRatio: 0.8,
      });
      await gexRow({ date: DAY, at: iso(FIRE_AT, -1), gex: 0, callRatio: 0 });

      expect(await detect()).toEqual([]);
    });

    it('reads the non-zero row beneath a later zero row', async () => {
      await seedPutEvent();
      await gexRow({
        date: DAY,
        at: iso(FIRE_AT, -20),
        gex: 400_000_000,
        callRatio: 0.9,
      });
      await gexRow({ date: DAY, at: iso(FIRE_AT, -1), gex: 0, callRatio: 0 });

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.gexDollars).toBe(400_000_000);
      expect(fires[0]!.callRatio).toBe(0.9);
    });
  },
);

describe.each([
  ['live detectCallLottery', () => detectCallLottery(DAY)],
  [
    'backfill detectCallLotteryAllForDate',
    () => detectCallLotteryAllForDate(DAY, { includeGexbot: true }),
  ],
] as const)(
  '%s — the call gate reads the fire’s own session only',
  (_n, detect) => {
    const STRIKE_CALL = 7100;

    it('fires on a non-zero row of the session (control)', async () => {
      await seedCallEvent();
      await gexRow({
        date: DAY,
        at: iso(FIRE_AT, -1),
        gex: -500_000_000,
        strike: STRIKE_CALL,
      });

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.eventStrike).toBe(STRIKE_CALL);
      expect(fires[0]!.gexDollars).toBe(-500_000_000);
    });

    it('rejects a strike whose only row is a zero row of the session', async () => {
      await seedCallEvent();
      await gexRow({
        date: DAY,
        at: iso(FIRE_AT, -1),
        gex: 0,
        callRatio: 0,
        strike: STRIKE_CALL,
      });

      expect(await detect()).toEqual([]);
    });

    it('rejects a strike whose only row is from the prior session', async () => {
      await seedCallEvent();
      await gexRow({
        date: PRIOR_DAY,
        at: '2026-07-21T19:55:00.000Z',
        gex: -500_000_000,
        strike: STRIKE_CALL,
      });

      expect(await detect()).toEqual([]);
    });

    it('reads the non-zero row beneath a later zero row', async () => {
      await seedCallEvent();
      await gexRow({
        date: DAY,
        at: iso(FIRE_AT, -20),
        gex: -300_000_000,
        strike: STRIKE_CALL,
      });
      await gexRow({
        date: DAY,
        at: iso(FIRE_AT, -1),
        gex: 0,
        callRatio: 0,
        strike: STRIKE_CALL,
      });

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.gexDollars).toBe(-300_000_000);
    });
  },
);
