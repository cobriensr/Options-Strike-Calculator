// @vitest-environment node

/**
 * REAL-SQL tests for the Periscope lottery's GEX lookup (fetchGexTarget): the
 * latest oi row for the strike at or before the fire, from any day (the rules
 * were tuned on that lookup). When that latest row is a zero row, the lookup
 * gives bad_ladder and does not fall back to an older row. The lookup's count
 * of the row's ladder is tested in
 * periscope-lottery-current-check-pglite.test.ts.
 *
 * Why: gex_target_features keeps the top 10 strikes by |gex| per mode per
 * ladder. A ladder with fewer than 10 strikes of non-zero gamma fills the rest
 * of its top 10 with zero-gex ties, lowest strike first, which are written
 * with gex_dollars = 0 (and call_ratio = 0 where the strike had no volume
 * gamma either). A later fire at such a strike read that zero row. A zero
 * call_ratio passes the put gate through its `<= 0` branch, and a zero
 * gex_dollars passes the call gate by being under GEX_DOLLARS_MAX, so both
 * gates passed on a row that carried no reading.
 *
 * A zero row is no reading, so neither gate fires (owner decision,
 * 2026-12-28). The lookup never reads the strike's last non-zero row instead:
 * on history that would have re-fired 261 of the 341 deleted put fires, on
 * readings 2 to 30+ days old. The zero row stays the strike's latest row, on
 * later days too, until a later ladder ranks that strike in its top 10 again.
 * There is no same-session bound: a strike that was not in the day's top 10
 * reads an earlier day's row, as the thresholds were tuned.
 *
 * The gap the owner accepted on 2026-12-30 (an older row answering when a run
 * writes no feature rows, or none for this strike) is closed by the detectors'
 * feed check (checkGexReadingCurrent) and the strike rule, except for the
 * strikes of the deleted ladders: see case (d) in fetchGexTarget. The detector
 * cases below keep the feed current, so only the zero row can stop a fire.
 *
 * pglite is real Postgres in WASM. Only the Neon driver is replaced, with a
 * Neon-shaped tagged template, and the logger, which would otherwise print a
 * line for each refusal. gex_target_features, periscope_snapshots,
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

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { getETDateStr } from '../../src/utils/timezone.js';
import { _resetDb } from '../_lib/db.js';
import {
  detectCallLottery,
  detectCallLotteryAllForDate,
  detectPutLottery,
  detectPutLotteryAllForDate,
  fetchGexTarget,
} from '../_lib/periscope-lottery-finder.js';
import { seedLadder } from './helpers/gex-ladder-pglite.js';
import { applyMigration, neonOverPglite } from './pglite-migrations.js';

const MINUTE = 60_000;
const DAY_MS = 24 * 60 * MINUTE;

const DAY = '2026-07-22';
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
    TRUNCATE periscope_snapshots, index_candles_1m, gex_target_features,
             ws_option_trades, market_snapshots, net_flow_per_ticker_history;
  `);
});

interface GexSeed {
  /** When the ladder was captured. */
  at: string;
  /** A string seeds the NUMERIC with its scale kept: '0.00' stays '0.00'. */
  gex: number | string;
  callRatio?: number;
  strike?: number;
  mode?: 'oi' | 'vol' | 'dir';
}

/**
 * One gex_target_features row on its own, for a row the lookup must not read,
 * with the NOT NULL inputs it ignores filled in. The row's `date` is the ET
 * date of its timestamp, which the lookup's ladder count reads.
 */
async function gexRow({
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
    [getETDateStr(new Date(at)), at, mode, strike, gex, callRatio],
  );
}

/** The strike's oi row in a ladder of ten non-zero rows, so it can be read. */
const rowInGoodLadder = ({
  at,
  gex,
  callRatio = 0.8,
  strike = STRIKE,
}: Omit<GexSeed, 'mode'>): Promise<void> =>
  seedLadder(pg, { at, nonZero: 10, rows: [{ strike, gex, callRatio }] });

/** A zero row as a mostly-zero ladder writes it: among nine non-zero oi rows. */
const zeroRowInBadLadder = ({
  at,
  callRatio = 0,
  strike = STRIKE,
}: Omit<GexSeed, 'mode' | 'gex'>): Promise<void> =>
  seedLadder(pg, { at, nonZero: 9, rows: [{ strike, gex: 0, callRatio }] });

/** The time `offsetMin` minutes from `at`, as an ISO string. */
const iso = (at: string, offsetMin: number): string =>
  new Date(Date.parse(at) + offsetMin * MINUTE).toISOString();

/** The same clock time `days` days before the fire. */
const daysBeforeFire = (days: number, offsetMin = 0): string =>
  new Date(
    Date.parse(FIRE_AT) - days * DAY_MS + offsetMin * MINUTE,
  ).toISOString();

/** What the lookup returned, without the row's timestamp. */
async function lookup(): Promise<
  | { kind: 'row'; gex: number; callRatio: number }
  | { kind: 'bad_ladder' }
  | { kind: 'none' }
> {
  const reading = await fetchGexTarget(STRIKE, new Date(FIRE_AT));
  return reading.kind === 'row'
    ? { kind: 'row', gex: reading.gexDollars, callRatio: reading.callRatio }
    : { kind: reading.kind };
}

describe('fetchGexTarget — the latest oi row answers from any day, a zero latest row is no reading', () => {
  it('gives none when the strike has no row at all', async () => {
    expect(await lookup()).toEqual({ kind: 'none' });
  });

  it('returns the latest oi row at or before the fire', async () => {
    await rowInGoodLadder({ at: iso(FIRE_AT, -60), gex: 100 });
    await rowInGoodLadder({ at: iso(FIRE_AT, -30), gex: 200, callRatio: 0.7 });
    // A row stamped exactly at the fire counts; one after it does not.
    await rowInGoodLadder({ at: FIRE_AT, gex: 300, callRatio: 0.6 });
    await rowInGoodLadder({ at: iso(FIRE_AT, 1), gex: 900 });

    expect(await lookup()).toEqual({ kind: 'row', gex: 300, callRatio: 0.6 });
  });

  it('lets the latest row win over older ones, whatever the insert order', async () => {
    await rowInGoodLadder({ at: iso(FIRE_AT, -10), gex: 500 });
    await rowInGoodLadder({ at: iso(FIRE_AT, -40), gex: 100, callRatio: 0.2 });
    await rowInGoodLadder({ at: iso(FIRE_AT, -20), gex: -250, callRatio: 0.4 });

    expect(await lookup()).toEqual({ kind: 'row', gex: 500, callRatio: 0.8 });
  });

  it('returns a row whose call_ratio is zero but whose gex is not (no volume yet)', async () => {
    // computeCallRatio gives 0 when neither side has gamma volume, as early in
    // a session, or when the two are equal in size: a real OI reading with a
    // zero ratio. The zero key is gex_dollars alone.
    await rowInGoodLadder({ at: iso(FIRE_AT, -30), gex: 700, callRatio: 0 });

    expect(await lookup()).toEqual({ kind: 'row', gex: 700, callRatio: 0 });
  });

  it('returns a negative gex row', async () => {
    await rowInGoodLadder({ at: iso(FIRE_AT, -30), gex: -500 });

    expect(await lookup()).toEqual({ kind: 'row', gex: -500, callRatio: 0.8 });
  });

  it.each([
    // The strike was not in that day's top 10, so its latest row is old.
    [1, 'yesterday'],
    [45, 'six weeks ago'],
  ])(
    'returns a non-zero row from %i days earlier (%s) when today has none',
    async (days) => {
      await rowInGoodLadder({
        at: daysBeforeFire(days),
        gex: 600,
        callRatio: 0.5,
      });

      expect(await lookup()).toEqual({ kind: 'row', gex: 600, callRatio: 0.5 });
    },
  );

  it('gives bad_ladder when the latest row is zero with a zero call_ratio', async () => {
    await zeroRowInBadLadder({ at: iso(FIRE_AT, -5) });

    expect(await lookup()).toEqual({ kind: 'bad_ladder' });
  });

  it('gives bad_ladder when the latest row has a zero gex but a non-zero call_ratio', async () => {
    // The zero key is gex_dollars alone. The ladder is good, so only the zero
    // check can refuse the row.
    await rowInGoodLadder({ at: iso(FIRE_AT, -5), gex: 0, callRatio: 0.6 });

    expect(await lookup()).toEqual({ kind: 'bad_ladder' });
  });

  it('gives bad_ladder when the latest row is a zero stored with a scale', async () => {
    // NUMERIC keeps '0.00' as typed, and the driver hands it back as the text
    // '0.00': the zero test must be numeric, not a string match on '0'. The
    // ladder is good, so only the zero check can refuse the row.
    await rowInGoodLadder({ at: iso(FIRE_AT, -5), gex: '0.00', callRatio: 0 });
    const stored = await pg.query<{ gex: string }>(
      'SELECT gex_dollars::text AS gex FROM gex_target_features WHERE strike = $1',
      [STRIKE],
    );
    expect(stored.rows[0]!.gex).toBe('0.00');

    expect(await lookup()).toEqual({ kind: 'bad_ladder' });
  });

  it('gives bad_ladder, not the earlier row, when a zero row follows a non-zero row on the fire day', async () => {
    await rowInGoodLadder({ at: iso(FIRE_AT, -30), gex: 700 });
    await zeroRowInBadLadder({ at: iso(FIRE_AT, -5) });

    expect(await lookup()).toEqual({ kind: 'bad_ladder' });
  });

  it.each([
    ['a positive gex', 600],
    ['a negative gex', -800],
  ])(
    'gives bad_ladder, not an earlier day row with %s, when the latest row is zero',
    async (_label, gex) => {
      // Zero today, a real reading on prior days: the ladder is broken now, and
      // a reading from another day is not today's.
      await rowInGoodLadder({ at: daysBeforeFire(1), gex, callRatio: 0.5 });
      await rowInGoodLadder({
        at: daysBeforeFire(30),
        gex: 400,
        callRatio: 0.2,
      });
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -5) });

      expect(await lookup()).toEqual({ kind: 'bad_ladder' });
    },
  );

  it('gives bad_ladder when a zero row follows a non-zero row on the same earlier day', async () => {
    await rowInGoodLadder({
      at: daysBeforeFire(3),
      gex: 600,
      callRatio: 0.5,
    });
    await zeroRowInBadLadder({ at: daysBeforeFire(3, 60) });

    expect(await lookup()).toEqual({ kind: 'bad_ladder' });
  });

  it('gives bad_ladder when the strike has only zero rows, on one day or several', async () => {
    await zeroRowInBadLadder({ at: daysBeforeFire(2) });
    await zeroRowInBadLadder({ at: daysBeforeFire(1) });
    await zeroRowInBadLadder({ at: iso(FIRE_AT, -5) });

    expect(await lookup()).toEqual({ kind: 'bad_ladder' });
  });

  it('returns the later non-zero row once the ladder recovers after a zero row', async () => {
    await zeroRowInBadLadder({ at: iso(FIRE_AT, -30) });
    await rowInGoodLadder({ at: iso(FIRE_AT, -5), gex: 700 });

    expect(await lookup()).toEqual({ kind: 'row', gex: 700, callRatio: 0.8 });
  });

  it('returns the later non-zero row when the zero row was a prior day', async () => {
    await zeroRowInBadLadder({ at: daysBeforeFire(1) });
    await rowInGoodLadder({ at: iso(FIRE_AT, -5), gex: 700 });

    expect(await lookup()).toEqual({ kind: 'row', gex: 700, callRatio: 0.8 });
  });

  it('ignores vol and dir rows, zero or not', async () => {
    await rowInGoodLadder({ at: iso(FIRE_AT, -60), gex: 100 });
    await gexRow({ at: iso(FIRE_AT, -10), gex: 800, mode: 'vol' });
    await gexRow({ at: iso(FIRE_AT, -5), gex: 900, mode: 'dir' });
    expect(await lookup()).toEqual({ kind: 'row', gex: 100, callRatio: 0.8 });

    // A zero vol or dir row is not the oi ladder's zero row.
    await gexRow({ at: iso(FIRE_AT, -4), gex: 0, callRatio: 0, mode: 'vol' });
    await gexRow({ at: iso(FIRE_AT, -3), gex: 0, callRatio: 0, mode: 'dir' });
    expect(await lookup()).toEqual({ kind: 'row', gex: 100, callRatio: 0.8 });
  });

  it('gives none when the strike has only vol and dir rows', async () => {
    await gexRow({ at: iso(FIRE_AT, -10), gex: 800, mode: 'vol' });
    await gexRow({ at: iso(FIRE_AT, -5), gex: 900, mode: 'dir' });

    expect(await lookup()).toEqual({ kind: 'none' });
  });

  it('ignores other strikes', async () => {
    await gexRow({ at: iso(FIRE_AT, -60), gex: 100, strike: 7005 });

    expect(await lookup()).toEqual({ kind: 'none' });
  });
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

// Each "rejects" and "does not fire" case below has a good ladder two minutes
// before the fire and the zero row one minute before it. The feed is current,
// so only the zero row can stop the fire. Each also has a real, passing row for
// the strike under it (in that ladder, or on the prior day in the prior-day
// case), so a lookup that stepped back to the older row would fire.
describe.each([
  ['live detectPutLottery', () => detectPutLottery(DAY)],
  [
    'backfill detectPutLotteryAllForDate',
    () => detectPutLotteryAllForDate(DAY, { includeGexbot: true }),
  ],
] as const)(
  '%s — a zero latest row means no reading, so no fire',
  (_n, detect) => {
    it('fires on a non-zero row (control)', async () => {
      await seedPutEvent();
      await rowInGoodLadder({ at: iso(FIRE_AT, -1), gex: 500_000_000 });

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.gexDollars).toBe(500_000_000);
      expect(fires[0]!.callRatio).toBe(0.8);
    });

    it('fires on a real gex with a zero call_ratio (a zero ratio is a reading)', async () => {
      await seedPutEvent();
      await rowInGoodLadder({
        at: iso(FIRE_AT, -1),
        gex: 500_000_000,
        callRatio: 0,
      });

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.gexDollars).toBe(500_000_000);
      expect(fires[0]!.callRatio).toBe(0);
    });

    it('rejects a zero latest row with a zero call_ratio', async () => {
      await seedPutEvent();
      await rowInGoodLadder({ at: iso(FIRE_AT, -2), gex: 500_000_000 });
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -1) });

      expect(await detect()).toEqual([]);
    });

    it('rejects a zero gex row whose call_ratio alone would pass the put gate', async () => {
      // 0.8 is above 1 / CALL_RATIO_MAX, so the put gate passes it: only the
      // zero gex stops this fire.
      await seedPutEvent();
      await rowInGoodLadder({ at: iso(FIRE_AT, -2), gex: 500_000_000 });
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -1), callRatio: 0.8 });

      expect(await detect()).toEqual([]);
    });

    it("rejects a zero latest row that follows an earlier day's zero row", async () => {
      await seedPutEvent();
      await zeroRowInBadLadder({ at: daysBeforeFire(1) });
      await rowInGoodLadder({ at: iso(FIRE_AT, -2), gex: 500_000_000 });
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -1) });

      expect(await detect()).toEqual([]);
    });

    it('does not fire on an earlier non-zero row of the same day when the latest row is zero', async () => {
      await seedPutEvent();
      await rowInGoodLadder({
        at: iso(FIRE_AT, -2),
        gex: 400_000_000,
        callRatio: 0.9,
      });
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -1) });

      expect(await detect()).toEqual([]);
    });

    it("does not fire on a prior day's non-zero row when the latest row is zero", async () => {
      // Today's good ladder does not hold the strike, so its only real row is
      // yesterday's.
      await seedPutEvent();
      await rowInGoodLadder({ at: daysBeforeFire(1), gex: 500_000_000 });
      await seedLadder(pg, { at: iso(FIRE_AT, -2), nonZero: 10 });
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -1) });

      expect(await detect()).toEqual([]);
    });

    it('fires on the later non-zero row once the ladder recovers after a zero row', async () => {
      await seedPutEvent();
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -20) });
      await rowInGoodLadder({
        at: iso(FIRE_AT, -1),
        gex: 400_000_000,
        callRatio: 0.9,
      });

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
  '%s — a zero latest row means no reading, so no fire',
  (_n, detect) => {
    const STRIKE_CALL = 7100;

    it('fires on a non-zero row (control)', async () => {
      await seedCallEvent();
      await rowInGoodLadder({
        at: iso(FIRE_AT, -1),
        gex: -500_000_000,
        strike: STRIKE_CALL,
      });

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.eventStrike).toBe(STRIKE_CALL);
      expect(fires[0]!.gexDollars).toBe(-500_000_000);
    });

    it('fires on a real gex with a zero call_ratio (a zero ratio is a reading)', async () => {
      await seedCallEvent();
      await rowInGoodLadder({
        at: iso(FIRE_AT, -1),
        gex: -500_000_000,
        callRatio: 0,
        strike: STRIKE_CALL,
      });

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.gexDollars).toBe(-500_000_000);
      expect(fires[0]!.callRatio).toBe(0);
    });

    it('rejects a zero latest row with a zero call_ratio', async () => {
      await seedCallEvent();
      await rowInGoodLadder({
        at: iso(FIRE_AT, -2),
        gex: -500_000_000,
        strike: STRIKE_CALL,
      });
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -1), strike: STRIKE_CALL });

      expect(await detect()).toEqual([]);
    });

    it("rejects a zero latest row that follows an earlier day's zero row", async () => {
      await seedCallEvent();
      await zeroRowInBadLadder({ at: daysBeforeFire(1), strike: STRIKE_CALL });
      await rowInGoodLadder({
        at: iso(FIRE_AT, -2),
        gex: -500_000_000,
        strike: STRIKE_CALL,
      });
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -1), strike: STRIKE_CALL });

      expect(await detect()).toEqual([]);
    });

    it('does not fire on an earlier non-zero row of the same day when the latest row is zero', async () => {
      await seedCallEvent();
      await rowInGoodLadder({
        at: iso(FIRE_AT, -2),
        gex: -300_000_000,
        strike: STRIKE_CALL,
      });
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -1), strike: STRIKE_CALL });

      expect(await detect()).toEqual([]);
    });

    it("does not fire on a prior day's non-zero row when the latest row is zero", async () => {
      await seedCallEvent();
      await rowInGoodLadder({
        at: daysBeforeFire(1),
        gex: -300_000_000,
        strike: STRIKE_CALL,
      });
      // Today's good ladder does not hold the strike.
      await seedLadder(pg, { at: iso(FIRE_AT, -2), nonZero: 10 });
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -1), strike: STRIKE_CALL });

      expect(await detect()).toEqual([]);
    });

    it('fires on the later non-zero row once the ladder recovers after a zero row', async () => {
      await seedCallEvent();
      await zeroRowInBadLadder({ at: iso(FIRE_AT, -20), strike: STRIKE_CALL });
      await rowInGoodLadder({
        at: iso(FIRE_AT, -1),
        gex: -300_000_000,
        strike: STRIKE_CALL,
      });

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.gexDollars).toBe(-300_000_000);
    });
  },
);
