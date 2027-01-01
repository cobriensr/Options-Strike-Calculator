// @vitest-environment node

/**
 * REAL-SQL tests for computeSnapshot on futures_bars.
 *
 * The closed-bar rule: a 1-minute bar is visible at `at` only once its minute
 * has closed (ts <= at - 60 s), so the bar of the minute `at` falls in is
 * ignored by the latest-bar query and by both volume queries, and the bar of
 * the previous minute is used. uw-stream writes a minute's bar only after that
 * minute closes, so this is the set the live cron has always seen.
 *
 * The volume ratio: today's volume from the 9:30 ET open through the newest bar
 * used, over the average volume of the same stretch (the same number of minutes
 * after each open) in the 20 full cash sessions before the trade date. It is
 * null when today has bars for under 90% of its cash-session minutes so far.
 *
 * The session runs in UTC like Neon. Every open is written out here (13:30Z
 * under EDT, 14:30Z under EST), so a wrong open in the code cannot also move
 * the bars.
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
import type { PGlite as PGliteType } from '@electric-sql/pglite';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration, neonOverPglite } from './pglite-migrations';

const holder = vi.hoisted(() => ({
  pg: null as PGliteType | null,
  /** Runs once, after the next query has answered. */
  afterNextQuery: null as (() => Promise<void>) | null,
}));

vi.mock('../_lib/db.js', () => ({
  getDb: () => {
    if (!holder.pg) throw new Error('pglite not started');
    const sql = neonOverPglite(holder.pg);
    return async (strings: TemplateStringsArray, ...params: unknown[]) => {
      const rows = await sql(strings, ...params);
      const land = holder.afterNextQuery;
      holder.afterNextQuery = null;
      await land?.();
      return rows;
    };
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { computeSnapshot, type SnapshotRow } from '../_lib/futures-derive.js';

let pg: PGliteType;

beforeAll(async () => {
  pg = await PGlite.create();
  holder.pg = pg;
  await pg.query(`SET TIME ZONE 'UTC'`);
  // futures_bars from the real migrations: #42 creates it (and copies es_bars,
  // which #12 creates), #193 adds the order-flow columns, #204 the contract
  // column.
  for (const id of [12, 42, 193, 204]) await applyMigration(pg, id);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

async function bar(
  ts: string,
  close: number,
  volume: number,
  symbol = 'ES',
): Promise<void> {
  await pg.query(
    `INSERT INTO futures_bars (symbol, ts, open, high, low, close, volume)
     VALUES ($1, $2, $3, $3, $3, $3, $4)`,
    [symbol, ts, close, volume],
  );
}

/** One day's bars as [minutes after the 9:30 ET open, volume] pairs. */
type Profile = ReadonlyArray<readonly [number, number]>;

/** The bars of `profile` around one cash open, all closing at 7000. */
async function session(
  openIso: string,
  profile: Profile,
  { symbol = 'ES', scale = 1 } = {},
): Promise<void> {
  await pg.query(
    `INSERT INTO futures_bars (symbol, ts, open, high, low, close, volume)
     SELECT $1, $2::timestamptz + make_interval(mins => p.m),
            7000, 7000, 7000, 7000, p.v
     FROM unnest($3::int[], $4::int[]) AS p(m, v)`,
    [
      symbol,
      openIso,
      profile.map(([minute]) => minute),
      profile.map(([, volume]) => volume * scale),
    ],
  );
}

/**
 * A bar of no volume in each minute from `from` to `to`: the minutes are whole,
 * and no sum changes.
 */
const filler = (from: number, to: number): Profile =>
  Array.from({ length: to - from + 1 }, (_, i) => [from + i, 0] as const);

async function snapshot(tradeDate: string, at: string): Promise<SnapshotRow> {
  const result = await computeSnapshot('ES', tradeDate, new Date(at));
  expect(result.kind).toBe('fresh');
  if (result.kind !== 'fresh') throw new Error('unreachable');
  return result.snapshot;
}

// ── Closed bars only ────────────────────────────────────────

/**
 * The 10 full cash sessions before Tuesday 2026-04-14, all EDT. 04-03 is Good
 * Friday.
 */
const SESSIONS_BEFORE_APR_14 = [
  '2026-04-13',
  '2026-04-10',
  '2026-04-09',
  '2026-04-08',
  '2026-04-07',
  '2026-04-06',
  '2026-04-02',
  '2026-04-01',
  '2026-03-31',
  '2026-03-30',
];

describe('computeSnapshot on real SQL (pglite): closed bars only', () => {
  beforeEach(async () => {
    await pg.query('TRUNCATE futures_bars RESTART IDENTITY');
    for (const date of SESSIONS_BEFORE_APR_14) {
      await session(`${date}T13:30:00Z`, [
        [0, 50],
        [1, 50],
        ...filler(2, 59),
        [60, 50],
        [61, 50],
      ]);
    }
    await session('2026-04-14T13:30:00Z', filler(2, 59));
    await bar('2026-04-14T13:30:00Z', 7000, 100); // day-open bar
    await bar('2026-04-14T13:31:00Z', 7000, 100); // hour-ago reference
    await bar('2026-04-14T14:30:00Z', 7005, 100); // last closed bar at 14:31:30
    await bar('2026-04-14T14:31:00Z', 7099, 5000); // the minute `at` is inside
    await bar('2026-04-14T14:32:00Z', 7200, 7000);
  });

  const snapshotAt = (at: string) => snapshot('2026-04-14', at);

  it('ignores the bar of the minute `at` is inside, in every query', async () => {
    const snap = await snapshotAt('2026-04-14T14:31:30.000Z');

    // Latest bar: 14:30 (7005), not 14:31 (7099).
    expect(snap.price).toBe(7005);
    expect(snap.latestTs).toBe('2026-04-14T14:30:00.000Z');
    // Hour-ago bar is the 13:31 bar; the day-open bar is 13:30.
    expect(snap.change1hPct).toBeCloseTo((5 / 7000) * 100, 10);
    expect(snap.changeDayPct).toBeCloseTo((5 / 7000) * 100, 10);
    // Today's volume 100 + 100 + 100 (not the 5000 of the open minute), over
    // 3 bars of 50 a session: minutes 0, 1 and 60, not 61.
    expect(snap.volumeRatio).toBeCloseTo(300 / 150, 10);
  });

  it("uses the previous minute's bar from the first instant of the next minute", async () => {
    // at = 14:32:00.000: the 14:31 bar closed exactly now; 14:32 is open.
    const snap = await snapshotAt('2026-04-14T14:32:00.000Z');

    expect(snap.price).toBe(7099);
    expect(snap.latestTs).toBe('2026-04-14T14:31:00.000Z');
    // Today's volume 100 + 100 + 100 + 5000, over 4 bars of 50 a session.
    expect(snap.volumeRatio).toBeCloseTo(5300 / 200, 10);
  });

  it('still ignores the open minute 59.999 s into it', async () => {
    const snap = await snapshotAt('2026-04-14T14:31:59.999Z');

    expect(snap.price).toBe(7005);
  });

  it('ignores a day-open bar until its minute has closed, then uses it', async () => {
    await bar('2026-04-14T13:29:00Z', 6999, 50); // the last closed bar at 13:30:30
    // at = 9:30:30 ET: the 13:30 bar is still printing, so there is no day change.
    const early = await snapshotAt('2026-04-14T13:30:30.000Z');
    expect(early.changeDayPct).toBeNull();

    // at = 9:31:30 ET: the 13:30 bar closed at 13:31:00. The latest closed bar
    // is the 13:30 bar itself (7000), so the change is 0 against an open of 7000.
    const later = await snapshotAt('2026-04-14T13:31:30.000Z');
    expect(later.changeDayPct).toBe(0);
  });

  it('measures the freshness gate from `at`: 15 minutes is fresh, 16 is stale', async () => {
    await pg.query('TRUNCATE futures_bars RESTART IDENTITY');
    await bar('2026-04-14T14:30:00Z', 7005, 100);

    // At 14:45:00 the 14:30 bar is exactly 15 minutes old.
    expect(
      (
        await computeSnapshot(
          'ES',
          '2026-04-14',
          new Date('2026-04-14T14:45:00Z'),
        )
      ).kind,
    ).toBe('fresh');
    expect(
      await computeSnapshot(
        'ES',
        '2026-04-14',
        new Date('2026-04-14T14:46:00Z'),
      ),
    ).toEqual({
      kind: 'stale',
      latestTs: '2026-04-14T14:30:00.000Z',
      ageMinutes: 16,
    });
  });

  it('reports a bar that is the only one in the open minute as missing, not as the price', async () => {
    await pg.query('TRUNCATE futures_bars RESTART IDENTITY');
    await bar('2026-04-14T14:31:00Z', 7099, 5000);

    const result = await computeSnapshot(
      'ES',
      '2026-04-14',
      new Date('2026-04-14T14:31:30.000Z'),
    );

    expect(result).toEqual({ kind: 'missing' });
  });
});

// ── Volume ratio: the same stretch of past sessions ─────────

/**
 * The 20 full cash sessions before Thursday 2026-12-03, nearest first, all
 * EST. 11-26 (Thanksgiving) and 11-27 (early close) are not among them, so the
 * 20th is 11-03.
 */
const SESSIONS_BEFORE_DEC_3 = [
  '2026-12-02',
  '2026-12-01',
  '2026-11-30',
  '2026-11-25',
  '2026-11-24',
  '2026-11-23',
  '2026-11-20',
  '2026-11-19',
  '2026-11-18',
  '2026-11-17',
  '2026-11-16',
  '2026-11-13',
  '2026-11-12',
  '2026-11-11',
  '2026-11-10',
  '2026-11-09',
  '2026-11-06',
  '2026-11-05',
  '2026-11-04',
  '2026-11-03',
];

const estOpen = (date: string): string => `${date}T14:30:00Z`;

/**
 * A made-up day: thin from 18:00 ET the evening before (a bar every 5 minutes),
 * then a bar a minute from the open to 16:00 ET, busy in the first half hour,
 * quiet through the middle, busy into the close.
 */
const DAY: Profile = [
  ...Array.from({ length: 930 / 5 }, (_, i) => [-930 + i * 5, 40] as const),
  ...Array.from({ length: 391 }, (_, minute) => {
    let volume = 300;
    if (minute < 30) volume = 900;
    else if (minute >= 330) volume = 700;
    return [minute, volume] as const;
  }),
];

/** DAY's bars from the open through `minute`, without the overnight ones. */
const cashThrough = (minute: number): Profile =>
  DAY.filter(([m]) => m >= 0 && m <= minute);

/** DAY's bars through `minute`. */
const through = (minute: number): Profile => DAY.filter(([m]) => m <= minute);

/** A bar of volume 40 in each minute from `from` to `to`, after the close. */
const evening = (from: number, to: number): Profile =>
  Array.from({ length: to - from + 1 }, (_, i) => [from + i, 40] as const);

/** Bars before the open only: nothing in any stretch. */
const OVERNIGHT_ONLY: Profile = [[-601, 1000]];

async function seed(
  dates: readonly string[],
  profile: Profile = DAY,
): Promise<void> {
  for (const date of dates) await session(estOpen(date), profile);
}

describe('computeSnapshot on real SQL (pglite): volume ratio', () => {
  beforeEach(async () => {
    await pg.query('TRUNCATE futures_bars RESTART IDENTITY');
  });

  const ratioAt = async (at: string, tradeDate = '2026-12-03') =>
    (await snapshot(tradeDate, at)).volumeRatio;

  // CT is UTC-6 in December.
  it.each([
    ['09:30', '2026-12-03T15:30:00Z'],
    ['12:00', '2026-12-03T18:00:00Z'],
    ['15:00', '2026-12-03T21:00:00Z'],
  ])('reads 1.0 on an ordinary day at %s CT', async (_ct, at) => {
    await seed(['2026-12-03', ...SESSIONS_BEFORE_DEC_3]);

    expect(await ratioAt(at)).toBeCloseTo(1, 10);
  });

  it('reads 2.0 on a day with double the volume', async () => {
    await seed(SESSIONS_BEFORE_DEC_3);
    await session(estOpen('2026-12-03'), DAY, { scale: 2 });

    expect(await ratioAt('2026-12-03T18:00:00Z')).toBeCloseTo(2, 10);
  });

  it('takes no notice of overnight and Sunday bars', async () => {
    await seed(['2026-12-03', ...SESSIONS_BEFORE_DEC_3]);
    // Heavy prints before today's open and before past opens, and on Sunday
    // evenings (18:01 ET, just after the reopen).
    for (const date of ['2026-12-03', '2026-12-02', '2026-11-16']) {
      await session(estOpen(date), [[-601, 1_000_000]]);
    }
    await bar('2026-11-15T23:01:00Z', 7000, 1_000_000);
    await bar('2026-11-29T23:01:00Z', 7000, 1_000_000);

    expect(await ratioAt('2026-12-03T18:00:00Z')).toBeCloseTo(1, 10);
  });

  it('leaves out a holiday and an early close, and reaches further back for its 20', async () => {
    await seed(['2026-12-03', ...SESSIONS_BEFORE_DEC_3.slice(0, 19)]);
    // The 20th session back counts: twice the volume lifts the average from
    // 20 parts in 20 to 21.
    await session(estOpen('2026-11-03'), DAY, { scale: 2 });
    // None of these three may count: Thanksgiving, the early close after it,
    // and the 21st session back.
    for (const date of ['2026-11-26', '2026-11-27', '2026-11-02']) {
      await session(estOpen(date), DAY, { scale: 100 });
    }

    expect(await ratioAt('2026-12-03T18:00:00Z')).toBeCloseTo(20 / 21, 10);
  });

  it('includes the open and the last minute of the stretch on both sides, and neither neighbour', async () => {
    await seed(SESSIONS_BEFORE_DEC_3, [
      [-1, 500],
      [0, 10],
      ...filler(1, 59),
      [60, 10],
      [61, 1000],
    ]);
    await seed(
      ['2026-12-03'],
      [[-1, 500], [0, 10], ...filler(1, 59), [60, 30], [61, 1000]],
    );

    // 09:31:00 CT: the last closed bar is minute 60 after the open.
    expect(await ratioAt('2026-12-03T15:31:00Z')).toBeCloseTo(40 / 20, 10);
  });

  it('lines each session up with its own 9:30 ET open across a clock change', async () => {
    // The 20 sessions before Tuesday 2026-11-10: six in EST, then fourteen in
    // EDT (the clocks went back on 11-01).
    for (const date of [
      '2026-11-10',
      '2026-11-09',
      '2026-11-06',
      '2026-11-05',
      '2026-11-04',
      '2026-11-03',
      '2026-11-02',
    ]) {
      await session(estOpen(date), DAY);
    }
    for (const date of [
      '2026-10-30',
      '2026-10-29',
      '2026-10-28',
      '2026-10-27',
      '2026-10-26',
      '2026-10-23',
      '2026-10-22',
      '2026-10-21',
      '2026-10-20',
      '2026-10-19',
      '2026-10-16',
      '2026-10-15',
      '2026-10-14',
      '2026-10-13',
    ]) {
      await session(`${date}T13:30:00Z`, DAY);
    }

    expect(await ratioAt('2026-11-10T15:30:00Z', '2026-11-10')).toBeCloseTo(
      1,
      10,
    );
  });

  it('gives no ratio from 9 sessions with a bar in the stretch, and one from 10', async () => {
    await seed(['2026-12-03', ...SESSIONS_BEFORE_DEC_3.slice(0, 9)]);
    // The other eleven traded overnight only, so they do not count.
    await seed(SESSIONS_BEFORE_DEC_3.slice(9), OVERNIGHT_ONLY);

    expect(await ratioAt('2026-12-03T18:00:00Z')).toBeNull();

    await seed([SESSIONS_BEFORE_DEC_3[9]!]);

    expect(await ratioAt('2026-12-03T18:00:00Z')).toBeCloseTo(1, 10);
  });

  it('leaves a session with no bar in the stretch out of the average, not in as zero', async () => {
    await seed(['2026-12-03', ...SESSIONS_BEFORE_DEC_3.slice(1)]);
    await seed([SESSIONS_BEFORE_DEC_3[0]!], OVERNIGHT_ONLY);

    expect(await ratioAt('2026-12-03T18:00:00Z')).toBeCloseTo(1, 10);
  });

  it("does not count another symbol's bars", async () => {
    await seed(['2026-12-03', ...SESSIONS_BEFORE_DEC_3]);
    for (const date of ['2026-12-03', ...SESSIONS_BEFORE_DEC_3]) {
      await session(estOpen(date), DAY, { symbol: 'NQ', scale: 100 });
    }

    expect(await ratioAt('2026-12-03T18:00:00Z')).toBeCloseTo(1, 10);
  });

  // No cash session, so no open to count from. Globex trades on both.
  it.each([
    [
      'a Sunday evening',
      '2026-11-29',
      '2026-11-29T23:29:00Z',
      '2026-11-30T00:29:00Z',
      '2026-11-30T00:30:00Z',
    ],
    [
      'Thanksgiving morning',
      '2026-11-26',
      '2026-11-26T14:59:00Z',
      '2026-11-26T15:59:00Z',
      '2026-11-26T16:00:00Z',
    ],
  ])(
    'gives no ratio on %s, and keeps the price and the 1h change',
    async (_day, tradeDate, hourAgoTs, latestTs, at) => {
      // 17 of these are before either day: enough for a ratio otherwise.
      await seed(SESSIONS_BEFORE_DEC_3);
      await bar(hourAgoTs, 7000, 100);
      await bar(latestTs, 7010, 100);

      const snap = await snapshot(tradeDate, at);

      expect(snap.volumeRatio).toBeNull();
      expect(snap.price).toBe(7010);
      expect(snap.change1hPct).toBeCloseTo((10 / 7000) * 100, 10);
    },
  );

  it("gives no ratio before today's open", async () => {
    await seed(['2026-12-03', ...SESSIONS_BEFORE_DEC_3]);

    // 08:00 CT, half an hour before the open.
    expect(await ratioAt('2026-12-03T14:00:00Z')).toBeNull();
  });

  // ── A late feed: both sides end at the newest bar used ──

  it('reads 1.0 with the feed stalled after the 9:31 ET bar', async () => {
    await seed(SESSIONS_BEFORE_DEC_3);
    await seed(['2026-12-03'], through(1));

    // 08:45 CT: the newest bar is 14 minutes old, still fresh.
    expect(await ratioAt('2026-12-03T14:45:00Z')).toBeCloseTo(1, 10);
  });

  it('reads 1.0 a second after the minute, before that minute has landed', async () => {
    await seed(SESSIONS_BEFORE_DEC_3);
    await seed(['2026-12-03'], through(208));

    // The bar of 17:59Z has closed and is not there yet.
    expect(await ratioAt('2026-12-03T18:00:01Z')).toBeCloseTo(1, 10);
  });

  it('does not count a bar that lands after the latest one was read', async () => {
    await seed(SESSIONS_BEFORE_DEC_3);
    await seed(['2026-12-03'], through(208));
    holder.afterNextQuery = () => bar('2026-12-03T17:59:00Z', 7000, 1_000_000);

    const snap = await snapshot('2026-12-03', '2026-12-03T18:00:00Z');

    expect(snap.latestTs).toBe('2026-12-03T17:58:00.000Z');
    expect(snap.volumeRatio).toBeCloseTo(1, 10);
  });

  // ── A hole in today's bars ──

  it('gives no ratio after a hole from the open, and keeps price and 1h change', async () => {
    await seed(SESSIONS_BEFORE_DEC_3);
    // The feed is down from 9:30 to 12:00 ET (minute 150).
    await seed(
      ['2026-12-03'],
      DAY.filter(([m]) => m < 0 || (m >= 150 && m <= 214 && m !== 155)),
    );
    await bar('2026-12-03T17:05:00Z', 7010, 300); // 12:05 ET
    await bar('2026-12-03T18:05:00Z', 7010, 300); // 13:05 ET

    // 12:06 ET: 6 of 156 minutes. The hour before is inside the hole.
    const back = await snapshot('2026-12-03', '2026-12-03T17:06:00Z');
    expect(back.volumeRatio).toBeNull();
    expect(back.price).toBe(7010);
    expect(back.change1hPct).toBeNull();
    expect(back.changeDayPct).toBeNull();

    // 13:06 ET: 66 of 216 minutes, and the hour before has bars again.
    const later = await snapshot('2026-12-03', '2026-12-03T18:06:00Z');
    expect(later.volumeRatio).toBeNull();
    expect(later.price).toBe(7010);
    expect(later.change1hPct).toBeCloseTo((10 / 7000) * 100, 10);
  });

  it('gives a ratio with bars for 90% of the minutes, and none with one bar fewer', async () => {
    await seed(SESSIONS_BEFORE_DEC_3);
    // 100 minutes so far (the newest bar is minute 99), 10 of them missing.
    await seed(
      ['2026-12-03'],
      cashThrough(99).filter(([m]) => m === 0 || m > 10),
    );

    // Today: 20 bars of 900 and 70 of 300, over 30 of 900 and 70 of 300.
    expect(await ratioAt('2026-12-03T16:10:00Z')).toBeCloseTo(
      39_000 / 48_000,
      10,
    );

    await pg.query(
      `DELETE FROM futures_bars WHERE ts = '2026-12-03T14:41:00Z'`,
    );

    expect(await ratioAt('2026-12-03T16:10:00Z')).toBeNull();

    // The newest bar's own minute is one of the minutes: 90 bars of 101.
    await bar('2026-12-03T16:10:00Z', 7000, 300);

    expect(await ratioAt('2026-12-03T16:11:00Z')).toBeNull();
  });

  it('asks only cash-session minutes of an evening run', async () => {
    await seed(SESSIONS_BEFORE_DEC_3, cashThrough(389));
    // The whole cash session, then 18:00 to 18:59 ET.
    await seed(['2026-12-03'], [...cashThrough(389), ...evening(510, 569)]);

    // 18:00 CT: 2,400 contracts on top of the cash session's 159,000.
    expect(await ratioAt('2026-12-04T00:00:00Z')).toBeCloseTo(
      161_400 / 159_000,
      10,
    );
  });

  it('asks only the minutes to 13:00 ET of an early close', async () => {
    const earlier = SESSIONS_BEFORE_DEC_3.filter((date) => date < '2026-11-27');
    await seed(earlier, cashThrough(389));
    // 11-27 closes early. Bars run on to 13:44 ET, as a root that trades past
    // the cash close would have them.
    await seed(['2026-11-27'], cashThrough(254));

    expect(await ratioAt('2026-11-27T18:45:00Z', '2026-11-27')).toBeCloseTo(
      1,
      10,
    );
  });

  it('keeps a hole in the cash session a hole after the evening bars arrive', async () => {
    await seed(SESSIONS_BEFORE_DEC_3, cashThrough(389));
    // 9:30 to 11:59 ET, then nothing until 18:00: 150 of 390 cash minutes,
    // and 450 bars in all.
    await seed(['2026-12-03'], [...cashThrough(149), ...evening(510, 809)]);

    expect(await ratioAt('2026-12-04T04:00:00Z')).toBeNull();
  });

  // The gap repair fills a past session by the next morning, so no check there.
  it('still counts a past session with a hole', async () => {
    await seed(SESSIONS_BEFORE_DEC_3.slice(1));
    await seed([SESSIONS_BEFORE_DEC_3[0]!], cashThrough(29));
    await seed(['2026-12-03'], through(209));

    // 12:00 CT: 19 sessions of 81,000 and one of 27,000.
    expect(await ratioAt('2026-12-03T18:00:00Z')).toBeCloseTo(
      81_000 / ((19 * 81_000 + 27_000) / 20),
      10,
    );
  });
});
