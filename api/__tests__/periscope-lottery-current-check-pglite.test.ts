// @vitest-environment node

/**
 * REAL-SQL tests for the rules that stop the Periscope lottery reading a bad or
 * stale GEX row. Spec: docs/superpowers/specs/
 * 2026-12-31-lottery-gex-current-check-design.md.
 *
 * The strike rule (fetchGexTarget): the strike's latest oi row, from any day,
 * gives no reading when its own ladder (same date and timestamp) holds fewer
 * than 10 non-zero oi rows, or when the row is zero. A bad row never hands
 * over to an older one.
 *
 * The feed check (checkGexReadingCurrent): the newest ladder with at least 10
 * non-zero oi rows on the fire's ET date, at or before the fire, is at most
 * 300 s old. Bad ladders after it don't matter.
 *
 * The wiring (all four detectors): a candidate fires only on a current slot and
 * on a row a good ladder wrote.
 *
 * pglite is real Postgres in WASM. Only the Neon driver is replaced, with a
 * Neon-shaped tagged template, and the logger, which would otherwise print a
 * line for each refusal. gex_target_features, periscope_snapshots,
 * index_candles_1m and index_price_at come from the real migrations; the other
 * three tables are minimal fixtures.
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

import { _resetDb } from '../_lib/db.js';
import {
  checkGexReadingCurrent,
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

const FIRE_AT = '2026-07-22T15:00:00.000Z'; // 11:00 EDT
const STRIKE = 7000;

let pg: PGlite;
const originalUrl = process.env.DATABASE_URL;

beforeAll(async () => {
  pg = await PGlite.create();
  holder.sql = neonOverPglite(pg);
  process.env.DATABASE_URL = 'postgres://pglite';
  _resetDb();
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

/** The time `offsetMin` minutes from `at`, as an ISO string. */
const iso = (at: string, offsetMin: number): string =>
  new Date(Date.parse(at) + offsetMin * MINUTE).toISOString();

const lookup = () => fetchGexTarget(STRIKE, new Date(FIRE_AT));

describe('fetchGexTarget — the strike rule', () => {
  /** A good ladder 30 minutes back that holds the strike's real row. */
  const olderGoodRow = () =>
    seedLadder(pg, {
      at: iso(FIRE_AT, -30),
      nonZero: 10,
      rows: [{ strike: STRIKE, gex: -5e8 }],
    });

  it('gives bad_ladder when the latest row sits in a ladder with 9 non-zero oi rows, though an older good row lies under it', async () => {
    await olderGoodRow();
    await seedLadder(pg, {
      at: iso(FIRE_AT, -1),
      nonZero: 9,
      rows: [{ strike: STRIKE, gex: -6e8 }],
    });

    expect(await lookup()).toEqual({
      kind: 'bad_ladder',
      rowTs: new Date(iso(FIRE_AT, -1)),
    });
  });

  it('reads the same latest row when its ladder has 10 non-zero oi rows', async () => {
    await olderGoodRow();
    await seedLadder(pg, {
      at: iso(FIRE_AT, -1),
      nonZero: 10,
      rows: [{ strike: STRIKE, gex: -6e8 }],
    });

    expect(await lookup()).toEqual({
      kind: 'row',
      gexDollars: -6e8,
      callRatio: 0.8,
      rowTs: new Date(iso(FIRE_AT, -1)),
    });
  });

  it('does not count the zero rows that pad a mostly-zero ladder to ten', async () => {
    // pickUniverse fills its top 10 with zero-gex strikes, so the ladder as
    // stored has ten rows and only four of them carry gamma.
    await seedLadder(pg, {
      at: iso(FIRE_AT, -1),
      nonZero: 4,
      rows: [
        { strike: STRIKE, gex: -6e8 },
        ...[7005, 7010, 7015, 7020, 7025, 7030].map((strike) => ({
          strike,
          gex: 0,
          callRatio: 0,
        })),
      ],
    });

    expect(await lookup()).toEqual({
      kind: 'bad_ladder',
      rowTs: new Date(iso(FIRE_AT, -1)),
    });
  });

  it("counts only oi rows in the row's ladder", async () => {
    const at = iso(FIRE_AT, -1);
    await seedLadder(pg, {
      at,
      nonZero: 4,
      rows: [{ strike: STRIKE, gex: -6e8 }],
    });
    await seedLadder(pg, { at, nonZero: 10, mode: 'vol' });
    await seedLadder(pg, { at, nonZero: 10, mode: 'dir' });

    expect(await lookup()).toEqual({ kind: 'bad_ladder', rowTs: new Date(at) });
  });

  it('gives bad_ladder on a zero latest row, with an older good row under it', async () => {
    await olderGoodRow();
    await seedLadder(pg, {
      at: iso(FIRE_AT, -1),
      nonZero: 9,
      rows: [{ strike: STRIKE, gex: 0, callRatio: 0 }],
    });

    expect(await lookup()).toEqual({
      kind: 'bad_ladder',
      rowTs: new Date(iso(FIRE_AT, -1)),
    });
  });

  it('gives bad_ladder on a zero latest row even inside a ladder with 10 non-zero rows (the zero guard)', async () => {
    await seedLadder(pg, {
      at: iso(FIRE_AT, -1),
      nonZero: 10,
      rows: [{ strike: STRIKE, gex: 0 }],
    });

    expect(await lookup()).toEqual({
      kind: 'bad_ladder',
      rowTs: new Date(iso(FIRE_AT, -1)),
    });
  });

  it('reads a row from a good ladder 3 days old (the any-day lookup kept)', async () => {
    const at = new Date(Date.parse(FIRE_AT) - 3 * DAY_MS).toISOString();
    await seedLadder(pg, {
      at,
      nonZero: 10,
      rows: [{ strike: STRIKE, gex: 6e8, callRatio: 0.5 }],
    });

    expect(await lookup()).toEqual({
      kind: 'row',
      gexDollars: 6e8,
      callRatio: 0.5,
      rowTs: new Date(at),
    });
  });

  it("counts the ladder on the row's own ET date, not the UTC date", async () => {
    // 23:30 EDT on 07-21, already 07-22 in UTC, the fire's date.
    const at = '2026-07-22T03:30:00.000Z';
    await seedLadder(pg, {
      at,
      date: '2026-07-21',
      nonZero: 10,
      rows: [{ strike: STRIKE, gex: 6e8 }],
    });

    expect(await lookup()).toEqual({
      kind: 'row',
      gexDollars: 6e8,
      callRatio: 0.8,
      rowTs: new Date(at),
    });
  });

  it('gives none when the strike has no oi row', async () => {
    for (const mode of ['vol', 'dir'] as const) {
      await seedLadder(pg, {
        at: iso(FIRE_AT, -1),
        nonZero: 10,
        mode,
        rows: [{ strike: STRIKE, gex: 8e8 }],
      });
    }

    expect(await lookup()).toEqual({ kind: 'none' });
  });
});

describe("checkGexReadingCurrent — the newest good ladder on the fire's ET date, at most 300 s old", () => {
  const fire = new Date(FIRE_AT);
  const check = () => checkGexReadingCurrent(fire);
  /** The time `sec` seconds before the fire (negative: after it). */
  const secBefore = (sec: number): string =>
    new Date(fire.getTime() - sec * 1000).toISOString();
  /**
   * One oi ladder at `at` with `nonZero` non-zero rows: 10 makes it good. A
   * mostly-zero one is padded to ten rows with zeros, as pickUniverse pads it.
   */
  const ladder = (at: string, nonZero = 10) =>
    seedLadder(pg, {
      at,
      nonZero,
      rows: Array.from({ length: Math.max(0, 10 - nonZero) }, (_, i) => ({
        strike: 6000 + 5 * i,
        gex: 0,
      })),
    });
  const noGoodLadderToday = {
    current: false,
    reason: 'no_good_ladder_today',
    ladderTs: null,
    ageSec: null,
  };

  it('no_good_ladder_today when only the previous ET day has a good ladder', async () => {
    await ladder(new Date(fire.getTime() - DAY_MS).toISOString());

    expect(await check()).toEqual(noGoodLadderToday);
  });

  it.each([
    [300, true],
    [301, false],
  ])('a good ladder %i s old: current is %s', async (age, current) => {
    const at = secBefore(age);
    await ladder(at);
    const reading = { ladderTs: new Date(at), ageSec: age };

    expect(await check()).toEqual(
      current
        ? { current: true, ...reading }
        : { current: false, reason: 'good_ladder_too_old', ...reading },
    );
  });

  it('takes the newest of two good ladders', async () => {
    await ladder(secBefore(600));
    await ladder(secBefore(60));

    expect(await check()).toEqual({
      current: true,
      ladderTs: new Date(secBefore(60)),
      ageSec: 60,
    });
  });

  it('passes over a 9-row ladder 30 s before the fire for a good one 120 s before', async () => {
    await ladder(secBefore(120));
    await ladder(secBefore(30), 9);

    expect(await check()).toEqual({
      current: true,
      ladderTs: new Date(secBefore(120)),
      ageSec: 120,
    });
  });

  it('no_good_ladder_today when the day has only mostly-zero ladders', async () => {
    await ladder(secBefore(180), 4);
    await ladder(secBefore(120), 9);
    await ladder(secBefore(60), 1);

    expect(await check()).toEqual(noGoodLadderToday);
  });

  it.each([
    [9, false],
    [10, true],
  ])(
    '%i non-zero oi rows at one timestamp: good is %s',
    async (nonZero, good) => {
      const at = secBefore(60);
      await ladder(at, nonZero);

      expect(await check()).toEqual(
        good
          ? { current: true, ladderTs: new Date(at), ageSec: 60 }
          : noGoodLadderToday,
      );
    },
  );

  it('counts only oi rows', async () => {
    const at = secBefore(60);
    await seedLadder(pg, { at, nonZero: 4 });
    await seedLadder(pg, { at, nonZero: 10, mode: 'vol' });
    await seedLadder(pg, { at, nonZero: 10, mode: 'dir' });

    expect(await check()).toEqual(noGoodLadderToday);
  });

  it('ignores a good ladder after the fire', async () => {
    await ladder(secBefore(600));
    await ladder(secBefore(-4 * 3600)); // 15:00 EDT, the same ET date

    expect(await check()).toEqual({
      current: false,
      reason: 'good_ladder_too_old',
      ladderTs: new Date(secBefore(600)),
      ageSec: 600,
    });
  });

  it('is current at age 0 for a ladder stamped exactly at the fire', async () => {
    await ladder(FIRE_AT);

    expect(await check()).toEqual({
      current: true,
      ladderTs: fire,
      ageSec: 0,
    });
  });

  it('does not see a ladder stamped 1 ms after the fire', async () => {
    await ladder(new Date(fire.getTime() + 1).toISOString());

    expect(await check()).toEqual(noGoodLadderToday);
  });

  it('does not count a good ladder at 23:59 ET the day before', async () => {
    // The ladder is 3 minutes before a fire at 00:02 EDT on 07-22, so only its
    // date can refuse it.
    await seedLadder(pg, {
      at: '2026-07-22T03:59:00.000Z',
      date: '2026-07-21',
      nonZero: 10,
    });

    expect(
      await checkGexReadingCurrent(new Date('2026-07-22T04:02:00.000Z')),
    ).toEqual(noGoodLadderToday);
  });

  it("matches the fire's ET date, not its UTC date", async () => {
    // 20:30 EDT on 07-22, already 07-23 in UTC.
    await seedLadder(pg, {
      at: '2026-07-23T00:29:00.000Z',
      date: '2026-07-22',
      nonZero: 10,
    });

    expect(
      await checkGexReadingCurrent(new Date('2026-07-23T00:30:00.000Z')),
    ).toEqual({
      current: true,
      ladderTs: new Date('2026-07-23T00:29:00.000Z'),
      ageSec: 60,
    });
  });
});

// The wiring: the detectors run the feed check and the strike rule. Each slot
// that can fire has a closed SPX bar before it, a cheap trade just after it and
// (the strike row aside) everything the later filters need, so only the GEX
// rows decide the fire.

const DAY = '2026-07-22'; // FIRE_AT's ET date
const CALL_STRIKE = 7100;

/** One SPX minute bar five minutes before `slot`, closed by it. */
async function spotBar(slot: string): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time)
     VALUES ('SPX', $1, $2, 7050, 7050, 7050, 7050, 0, 'r')`,
    [DAY, iso(slot, -5)],
  );
}

/** One option trade a minute after `slot`, inside its 5-minute entry window. */
async function trade(
  slot: string,
  strike: number,
  optionType: 'C' | 'P',
  price: number,
): Promise<void> {
  await pg.query(
    `INSERT INTO ws_option_trades
       (ticker, expiry, strike, option_type, executed_at, canceled, price)
     VALUES ('SPXW', $1, $2, $3, $4, FALSE, $5)`,
    [DAY, strike, optionType, iso(slot, 1), price],
  );
}

/** One Periscope panel's values at `strike`, one row per slot. */
async function periscope(
  panel: 'charm' | 'gamma',
  strike: number,
  values: [string, number][],
): Promise<void> {
  for (const [slot, value] of values) {
    await pg.query(
      `INSERT INTO periscope_snapshots (captured_at, expiry, panel, strike, value)
       VALUES ($1, $2, $3, $4, $5)`,
      [slot, DAY, panel, strike, value],
    );
  }
}

/** The spot and the cheap 6950 put a put candidate at `slot` needs. */
async function putInputs(slot: string): Promise<void> {
  await spotBar(slot);
  await trade(slot, 6950, 'P', 0.42);
}

/** One put candidate at `slot`: charm at 7000 moves 1000 -> 3000. */
async function seedPutEvent(slot = FIRE_AT): Promise<void> {
  await periscope('charm', STRIKE, [
    [iso(slot, -10), 1000],
    [slot, 3000],
  ]);
  await putInputs(slot);
}

/**
 * One call candidate at `slot`: gamma at 7100 moves -1000 -> -50000. The call
 * filter ranks candidates, so 201 positive-gamma fillers (refused by the sign
 * filter) fill the day's delta distribution.
 */
async function seedCallEvent(slot = FIRE_AT): Promise<void> {
  await pg.query(
    `INSERT INTO periscope_snapshots (captured_at, expiry, panel, strike, value)
     SELECT s.slot, $1::date, 'gamma', 6000 + i, 100 + i * s.mult
     FROM generate_series(0, 200) AS i
     CROSS JOIN (VALUES ($2::timestamptz, 1), ($3::timestamptz, 2)) AS s(slot, mult)`,
    [DAY, iso(slot, -10), slot],
  );
  await periscope('gamma', CALL_STRIKE, [
    [iso(slot, -10), -1000],
    [slot, -50000],
  ]);
  await spotBar(slot);
  await trade(slot, 7150, 'C', 0.1);
}

/** A good oi ladder at `at` holding `rows`. */
const goodLadder = (
  at: string,
  rows: { strike: number; gex: number; callRatio?: number }[] = [],
) => seedLadder(pg, { at, nonZero: 10, rows });

/** The strike's rows as the put and call gates both pass them. */
const putRow = { strike: STRIKE, gex: 5e8 };
const callRow = { strike: CALL_STRIKE, gex: -5e8 };

const PUT_DETECTORS = [
  ['live detectPutLottery', () => detectPutLottery(DAY)],
  [
    'backfill detectPutLotteryAllForDate',
    () => detectPutLotteryAllForDate(DAY, { includeGexbot: true }),
  ],
] as const;

const CALL_DETECTORS = [
  ['live detectCallLottery', () => detectCallLottery(DAY)],
  [
    'backfill detectCallLotteryAllForDate',
    () => detectCallLotteryAllForDate(DAY, { includeGexbot: true }),
  ],
] as const;

describe.each(PUT_DETECTORS)(
  '%s — the feed check and the strike rule',
  (_name, detect) => {
    it('fires as before on a current slot whose strike row is good', async () => {
      await seedPutEvent();
      await goodLadder(iso(FIRE_AT, -1), [putRow]);

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.eventStrike).toBe(STRIKE);
      expect(fires[0]!.gexDollars).toBe(5e8);
      expect(fires[0]!.callRatio).toBe(0.8);
    });

    it("gives no fire when the fire's ET date has no good ladder, though the previous day's row passes both gates", async () => {
      await seedPutEvent();
      await goodLadder(iso(FIRE_AT, -24 * 60), [putRow]);

      expect(await detect()).toEqual([]);
    });

    it.each([
      ['30 minutes', -30],
      ['3 days', -3 * 24 * 60],
    ])(
      'fires a current slot on a strike row older than G (the any-day lookup kept): %s earlier',
      async (_label, offsetMin) => {
        await seedPutEvent();
        await goodLadder(iso(FIRE_AT, offsetMin), [{ ...putRow, gex: 6e8 }]);
        await goodLadder(iso(FIRE_AT, -1)); // G, without the strike

        const fires = await detect();

        expect(fires).toHaveLength(1);
        expect(fires[0]!.gexDollars).toBe(6e8);
      },
    );
  },
);

describe.each(CALL_DETECTORS)(
  '%s — the feed check and the strike rule',
  (_name, detect) => {
    it('fires as before on a current slot whose strike row is good', async () => {
      await seedCallEvent();
      await goodLadder(iso(FIRE_AT, -1), [callRow]);

      const fires = await detect();

      expect(fires).toHaveLength(1);
      expect(fires[0]!.eventStrike).toBe(CALL_STRIKE);
      expect(fires[0]!.gexDollars).toBe(-5e8);
    });

    it("gives no fire when the fire's ET date has no good ladder, though the previous day's row passes both gates", async () => {
      await seedCallEvent();
      await goodLadder(iso(FIRE_AT, -24 * 60), [callRow]);

      expect(await detect()).toEqual([]);
    });
  },
);

describe('detectPutLotteryAllForDate — each slot has its own feed check', () => {
  const backfill = () =>
    detectPutLotteryAllForDate(DAY, { includeGexbot: true });

  /**
   * Two candidate slots, FIRE − 10 min and FIRE: charm at 7000 moves 1000 ->
   * 3000 -> 5000, equal deltas, so both pass the day's top-5% cut. Good ladders
   * with 7000's row sit 16 minutes and 1 minute before the fire, so the earlier
   * slot is 360 s past its newest good ladder.
   */
  async function seedTwoSlots(): Promise<void> {
    await periscope('charm', STRIKE, [
      [iso(FIRE_AT, -20), 1000],
      [iso(FIRE_AT, -10), 3000],
      [FIRE_AT, 5000],
    ]);
    await putInputs(iso(FIRE_AT, -10));
    await putInputs(FIRE_AT);
    await goodLadder(iso(FIRE_AT, -16), [putRow]);
    await goodLadder(iso(FIRE_AT, -1), [putRow]);
  }

  it('in one AllForDate call, fires only the current slot of two', async () => {
    await seedTwoSlots();

    const fires = await backfill();

    expect(fires.map((f) => f.fireTime.toISOString())).toEqual([FIRE_AT]);
  });

  it('fires both slots when a good ladder sits 60 s before the earlier one (control)', async () => {
    await seedTwoSlots();
    await goodLadder(iso(FIRE_AT, -11), [putRow]);

    const fires = await backfill();

    expect(fires.map((f) => f.fireTime.toISOString())).toEqual([
      iso(FIRE_AT, -10),
      FIRE_AT,
    ]);
  });

  /**
   * A slot at 10:40 ET whose newest good ladder is the 10:30 one, which holds
   * 7000's row, and good ladders at 14:59 ET, later that day.
   */
  const SLOT_1040 = '2026-07-22T14:40:00.000Z';
  async function seedEarlierSlot(): Promise<void> {
    await seedPutEvent(SLOT_1040);
    await goodLadder('2026-07-22T14:30:00.000Z', [putRow]);
    await goodLadder('2026-07-22T18:59:00.000Z', [putRow]);
    await goodLadder('2026-07-22T18:59:30.000Z', [putRow]);
  }

  it('does not let a good ladder later in the day make an earlier slot current', async () => {
    await seedEarlierSlot();

    expect(await backfill()).toEqual([]);
  });

  it('fires that 10:40 slot once a good ladder sits at 10:38 ET (control)', async () => {
    await seedEarlierSlot();
    await goodLadder('2026-07-22T14:38:00.000Z');

    const fires = await backfill();

    expect(fires.map((f) => f.fireTime.toISOString())).toEqual([SLOT_1040]);
  });
});
