// @vitest-environment node

/**
 * REAL-SQL test for the per-ticker WS GEX rollup.
 *
 * rollup-ws-gex-strike-expiry.test.ts mocks `db.query` and only matches SQL
 * text. This file runs the rollup's ACTUAL statements against pglite (real
 * Postgres in WASM, with tzdata, so `AT TIME ZONE 'America/New_York'`
 * resolves as on Neon). Both tables are created by the real migration
 * entries (#8 strike_exposures, #111 ws_gex_strike_expiry), not copies.
 *
 * The reference is the statement the rollup ran before 2026-10-25: one
 * INSERT...SELECT filtered on the non-sargable
 * `(ts_minute AT TIME ZONE 'America/New_York')::date = $1`. It is kept here
 * verbatim as OLD_ROLLUP_SQL. For each date, the old statement and the new
 * per-ticker statements must write exactly the same rows.
 *
 * The expected ET-day bounds are hard-coded UTC instants, independent of
 * the SQL under test:
 *   - 2026-10-23 (EDT weekday):   [04:00Z, next day 04:00Z)
 *   - 2026-12-04 (EST weekday):   [05:00Z, next day 05:00Z)
 *   - 2026-11-01 (DST ends 02:00, a 25 h day): starts 00:00 EDT = 04:00Z,
 *     ends 00:00 EST on 11-02 = 05:00Z.
 *   - 2027-03-14 (DST starts 02:00, a 23 h day): starts 00:00 EST = 05:00Z,
 *     ends 00:00 EDT on 03-15 = 04:00Z.
 * The two DST days also carry "trap" rows that a fixed-offset bound would
 * misplace (see TRAPS).
 *
 * Every day runs under two session time zones: UTC (Neon's) and a zone
 * that is neither UTC nor New York. A bound written as
 * `$1::date AT TIME ZONE 'America/New_York'` resolves through
 * date → timestamptz (the preferred cast) in the SESSION zone, so it is
 * only ET midnight when the session happens to be New York; the ET bounds
 * must go through `::timestamp` to be session-independent.
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { PGlite } from '@electric-sql/pglite';

// The rollup takes its db handle as an argument; nothing here may reach
// getDb() (whose DATABASE_URL would be a real database). withDbRetry is
// the real one, wrapping the pglite handle.
vi.mock('../_lib/db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/db.js')>();
  return {
    getDb: () => {
      throw new Error('getDb() must not be called in the pglite rollup test');
    },
    withDbRetry: actual.withDbRetry,
  };
});

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
}));

import { applyMigration } from './pglite-migrations';
import { rollupWsGexToStrikeExposures } from '../_lib/rollup-ws-gex-strike-expiry.js';
import { Sentry } from '../_lib/sentry.js';

/** The pre-2026-10-25 single statement, verbatim (the reference). */
const OLD_ROLLUP_SQL = `
  INSERT INTO strike_exposures (
    date, timestamp, ticker, expiry, strike, price,
    call_gamma_oi, put_gamma_oi,
    call_gamma_ask, call_gamma_bid, put_gamma_ask, put_gamma_bid,
    call_charm_oi, put_charm_oi,
    call_charm_ask, call_charm_bid, put_charm_ask, put_charm_bid,
    call_delta_oi, put_delta_oi,
    call_vanna_oi, put_vanna_oi
  )
  SELECT
    (ts_minute AT TIME ZONE 'America/New_York')::date AS date,
    ts_minute AS timestamp,
    CASE WHEN ticker = 'SPX' THEN 'SPXW' ELSE ticker END AS ticker,
    expiry,
    strike,
    price,
    call_gamma_oi,
    put_gamma_oi,
    call_gamma_ask_vol  AS call_gamma_ask,
    call_gamma_bid_vol  AS call_gamma_bid,
    put_gamma_ask_vol   AS put_gamma_ask,
    put_gamma_bid_vol   AS put_gamma_bid,
    call_charm_oi,
    put_charm_oi,
    call_charm_ask_vol  AS call_charm_ask,
    call_charm_bid_vol  AS call_charm_bid,
    put_charm_ask_vol   AS put_charm_ask,
    put_charm_bid_vol   AS put_charm_bid,
    NULL::numeric AS call_delta_oi,
    NULL::numeric AS put_delta_oi,
    call_vanna_oi,
    put_vanna_oi
  FROM ws_gex_strike_expiry
  WHERE expiry = $1::date
    AND (ts_minute AT TIME ZONE 'America/New_York')::date = $1::date
  ON CONFLICT (date, timestamp, ticker, strike, expiry) DO NOTHING
  RETURNING id
`;

/** UTC as on Neon, and a zone that is neither UTC nor New York. */
const SESSION_TIME_ZONES = ['UTC', 'America/Chicago'];

const TICKERS = ['AAPL', 'SPY', 'SPX'] as const;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

interface DayCase {
  label: string;
  date: string;
  /** ET 00:00 of `date`, as a UTC instant. */
  start: string;
  /** ET 00:00 of the next day, as a UTC instant. */
  end: string;
}

const DAYS: DayCase[] = [
  {
    label: 'an EDT weekday',
    date: '2026-10-23',
    start: '2026-10-23T04:00:00.000Z',
    end: '2026-10-24T04:00:00.000Z',
  },
  {
    label: 'an EST weekday',
    date: '2026-12-04',
    start: '2026-12-04T05:00:00.000Z',
    end: '2026-12-05T05:00:00.000Z',
  },
  {
    label: 'the day DST ends (starts EDT, ends EST)',
    date: '2026-11-01',
    start: '2026-11-01T04:00:00.000Z',
    end: '2026-11-02T05:00:00.000Z',
  },
  {
    label: 'the day DST starts (starts EST, ends EDT)',
    date: '2027-03-14',
    start: '2027-03-14T05:00:00.000Z',
    end: '2027-03-15T04:00:00.000Z',
  },
];

/**
 * Rows a fixed-offset bound would misplace, with their true membership.
 * 2026-11-01: a naive EST start (05:00Z) would drop 04:30Z (00:30 EDT), a
 * naive EDT end (11-02 04:00Z) would drop 11-02 04:30Z (23:30 EST, 11-01).
 * 2027-03-14: a naive EDT start (04:00Z) would keep 04:30Z (23:30 EST,
 * 03-13), a naive EST end (03-15 05:00Z) would keep 03-15 04:30Z (00:30
 * EDT, 03-15).
 */
const TRAPS: Record<string, { at: string; included: boolean }[]> = {
  '2026-11-01': [
    { at: '2026-11-01T04:30:00.000Z', included: true },
    { at: '2026-11-02T04:30:00.000Z', included: true },
  ],
  '2027-03-14': [
    { at: '2027-03-14T04:30:00.000Z', included: false },
    { at: '2027-03-15T04:30:00.000Z', included: false },
  ],
};

function shift(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

interface SourceRow {
  ticker: string;
  expiry: string;
  ts: string;
}

/** Source rows for one day, and the timestamps that must be copied. */
function dayRows(day: DayCase): { rows: SourceRow[]; included: string[] } {
  const included = [
    day.start,
    shift(day.start, MINUTE),
    shift(day.start, 14 * HOUR),
    shift(day.end, -MINUTE),
    ...(TRAPS[day.date] ?? []).filter((t) => t.included).map((t) => t.at),
  ];
  const excludedSameExpiry = [
    shift(day.start, -MINUTE),
    day.end,
    ...(TRAPS[day.date] ?? []).filter((t) => !t.included).map((t) => t.at),
  ];
  const midday = shift(day.start, 14 * HOUR);
  const rows: SourceRow[] = [];
  for (const ticker of TICKERS) {
    for (const ts of [...included, ...excludedSameExpiry]) {
      rows.push({ ticker, expiry: day.date, ts });
    }
    // Same ET day, other expiries: never copied (0DTE only).
    rows.push({ ticker, expiry: addDays(day.date, 1), ts: midday });
    rows.push({ ticker, expiry: addDays(day.date, -1), ts: midday });
  }
  return { rows, included: [...included].sort() };
}

let pg: PGlite;

/** Neon-shaped handle the rollup takes: `.query(text, params)` → rows. */
const db = {
  query: async (text: string, params: unknown[] = []) =>
    (await pg.query(text, params)).rows,
} as unknown as Parameters<typeof rollupWsGexToStrikeExposures>[0];

async function seedSource(rows: SourceRow[]): Promise<void> {
  // Every value column gets a distinct offset from the row's ordinal, so a
  // swapped column (ask vs bid, gamma vs charm) changes the copied row.
  await pg.query(
    `INSERT INTO ws_gex_strike_expiry (
       ticker, expiry, strike, ts_minute, price,
       call_gamma_oi, put_gamma_oi,
       call_gamma_ask_vol, call_gamma_bid_vol, put_gamma_ask_vol, put_gamma_bid_vol,
       call_charm_oi, put_charm_oi,
       call_charm_ask_vol, call_charm_bid_vol, put_charm_ask_vol, put_charm_bid_vol,
       call_vanna_oi, put_vanna_oi
     )
     SELECT t.ticker, t.expiry, 100 + t.n, t.ts, 5000 + t.n,
            t.n + 0.01, -(t.n + 0.02),
            t.n + 0.03, t.n + 0.04, t.n + 0.05, t.n + 0.06,
            t.n + 0.07, -(t.n + 0.08),
            t.n + 0.09, t.n + 0.10, t.n + 0.11, t.n + 0.12,
            t.n + 0.13, -(t.n + 0.14)
       FROM unnest($1::text[], $2::date[], $3::timestamptz[])
              WITH ORDINALITY AS t(ticker, expiry, ts, n)`,
    [
      rows.map((r) => r.ticker),
      rows.map((r) => r.expiry),
      rows.map((r) => r.ts),
    ],
  );
}

interface TargetRow {
  date: string;
  timestamp: string;
  ticker: string;
  rest: string;
}

/** Every copied row, every column except id/created_at, in a stable order. */
async function targetRows(): Promise<TargetRow[]> {
  const res = await pg.query<{
    date: string;
    timestamp: Date;
    ticker: string;
    rest: string;
  }>(
    `SELECT date::text AS date, timestamp, ticker,
            concat_ws('|', expiry::text, strike::text, price::text,
              call_gamma_oi::text, put_gamma_oi::text,
              call_gamma_ask::text, call_gamma_bid::text,
              put_gamma_ask::text, put_gamma_bid::text,
              call_charm_oi::text, put_charm_oi::text,
              call_charm_ask::text, call_charm_bid::text,
              put_charm_ask::text, put_charm_bid::text,
              coalesce(call_delta_oi::text, 'null'),
              coalesce(put_delta_oi::text, 'null'),
              call_vanna_oi::text, put_vanna_oi::text) AS rest
       FROM strike_exposures
      ORDER BY ticker, timestamp, strike`,
  );
  return res.rows.map((r) => ({
    date: r.date,
    timestamp: r.timestamp.toISOString(),
    ticker: r.ticker,
    rest: r.rest,
  }));
}

async function clearTarget(): Promise<void> {
  await pg.query('TRUNCATE strike_exposures RESTART IDENTITY');
}

/** A deadline the rollup cannot hit: every ticker starts. */
function farDeadline(): number {
  return Date.now() + 10 * MINUTE;
}

const expectedByDay = new Map<string, string[]>();

beforeAll(async () => {
  pg = await PGlite.create();
  await applyMigration(pg, 8);
  await applyMigration(pg, 111);
  for (const day of DAYS) {
    const { rows, included } = dayRows(day);
    await seedSource(rows);
    expectedByDay.set(day.date, included);
  }
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  vi.mocked(Sentry.captureException).mockClear();
  vi.mocked(Sentry.captureMessage).mockClear();
  await clearTarget();
});

describe.each(SESSION_TIME_ZONES)(
  'rollup-ws-gex-strike-expiry against Postgres (pglite), session TimeZone %s',
  (timeZone) => {
    beforeEach(async () => {
      await pg.query(`SET TimeZone = '${timeZone}'`);
    });

    it.each(DAYS)(
      'copies exactly the rows the old single statement copied — $label',
      async (day) => {
        const included = expectedByDay.get(day.date)!;

        const oldReturned = (await pg.query(OLD_ROLLUP_SQL, [day.date])).rows;
        const oldRows = await targetRows();
        await clearTarget();

        const result = await rollupWsGexToStrikeExposures(
          db,
          day.date,
          farDeadline(),
        );
        const newRows = await targetRows();

        // Same rows, column for column, as the reference statement.
        expect(newRows).toEqual(oldRows);

        // And those rows are the hard-coded ET day, independent of either SQL.
        expect(newRows).toHaveLength(included.length * TICKERS.length);
        expect(oldReturned).toHaveLength(newRows.length);
        for (const ticker of ['AAPL', 'SPXW', 'SPY']) {
          expect(
            newRows
              .filter((r) => r.ticker === ticker)
              .map((r) => r.timestamp)
              .sort(),
          ).toEqual(included);
        }
        expect(new Set(newRows.map((r) => r.date))).toEqual(
          new Set([day.date]),
        );

        // SPX lands as SPXW; nothing is stored under SPX.
        expect(newRows.some((r) => r.ticker === 'SPX')).toBe(false);

        // SPX first, then the rest; the server-side counts match the rows.
        expect(result.copied.map((c) => c.ticker)).toEqual([
          'SPX',
          'AAPL',
          'SPY',
        ]);
        for (const c of result.copied) expect(c.inserted).toBe(included.length);
        expect(result.inserted).toBe(newRows.length);
        // One strike per minute with non-zero gamma OI: the zero-ladder guard
        // (10+ strikes, all zero) never applies to this fixture.
        for (const c of result.copied) expect(c.zeroLadderRowsSkipped).toBe(0);
        expect(result.zeroLadderRowsSkipped).toBe(0);
        expect(result.failed).toEqual([]);
        expect(result.deferred).toEqual([]);
        expect(Sentry.captureException).not.toHaveBeenCalled();

        // Idempotent: a re-run inserts nothing and changes nothing.
        const again = await rollupWsGexToStrikeExposures(
          db,
          day.date,
          farDeadline(),
        );
        expect(again.inserted).toBe(0);
        expect(again.copied.map((c) => c.inserted)).toEqual([0, 0, 0]);
        expect(await targetRows()).toEqual(newRows);
      },
    );
  },
);

describe('rollup-ws-gex-strike-expiry against Postgres (pglite)', () => {
  it('copies nothing for a date the source does not hold', async () => {
    const result = await rollupWsGexToStrikeExposures(
      db,
      '2026-10-26',
      farDeadline(),
    );
    expect(result).toMatchObject({
      tickers: [],
      copied: [],
      inserted: 0,
      failed: [],
      deferred: [],
    });
    expect(await targetRows()).toEqual([]);
  });
});

/**
 * Zero-ladder guard (owner decision 2026-12-28). UW sometimes pushes a whole
 * ladder of zero gamma OI before open interest loads. The rollup skips every
 * row of a (ticker, ts_minute) group that has 10 or more rows to copy AND
 * whose rows all have call_gamma_oi and put_gamma_oi equal to zero or NULL.
 * A smaller group stays: a single-strike frame whose strike has no open
 * interest is a real zero. The statements run for real here.
 */
describe('rollup-ws-gex-strike-expiry zero-ladder guard against Postgres (pglite)', () => {
  // An EDT weekday; every minute below falls inside its ET day.
  const GUARD_DATE = '2026-10-28';
  const GUARD_MIN = Date.parse('2026-10-28T14:30:00.000Z');

  /** `offset` minutes after 10:30 ET on GUARD_DATE, as a UTC instant. */
  function minuteAt(offset: number): string {
    return new Date(GUARD_MIN + offset * MINUTE).toISOString();
  }

  /** [call_gamma_oi, put_gamma_oi] for one strike; null is SQL NULL. */
  type GammaPair = [number | null, number | null];

  function zeroLadder(strikes: number): GammaPair[] {
    return Array.from({ length: strikes }, () => [0, 0]);
  }

  /** A ladder of `strikes` rows whose strike number `at` carries `pair`. */
  function ladderWith(strikes: number, at: number, pair: GammaPair) {
    const ladder = zeroLadder(strikes);
    ladder[at] = pair;
    return ladder;
  }

  /**
   * One minute of one ticker: a row per entry, strikes 5005, 5010, ... Every
   * column other than the two gamma OI columns is NON-zero, so a guard that
   * looked at charm, vanna or the volume columns would copy the zero ladders
   * below instead of skipping them.
   */
  async function seedMinute(
    ticker: string,
    ts: string,
    ladder: GammaPair[],
    expiry = GUARD_DATE,
  ): Promise<void> {
    await pg.query(
      `INSERT INTO ws_gex_strike_expiry (
         ticker, expiry, strike, ts_minute, price,
         call_gamma_oi, put_gamma_oi,
         call_gamma_ask_vol, call_gamma_bid_vol, put_gamma_ask_vol, put_gamma_bid_vol,
         call_charm_oi, put_charm_oi, call_vanna_oi, put_vanna_oi
       )
       SELECT $1, $2::date, 5000 + 5 * t.n, $3::timestamptz, 5000,
              t.call::numeric, t.put::numeric,
              3.5, 3.5, 3.5, 3.5,
              1.5, -1.5, 2.5, -2.5
         FROM unnest($4::text[], $5::text[]) WITH ORDINALITY AS t(call, put, n)`,
      [
        ticker,
        expiry,
        ts,
        ladder.map(([call]) => (call == null ? null : String(call))),
        ladder.map(([, put]) => (put == null ? null : String(put))),
      ],
    );
  }

  /** What landed in strike_exposures: rows per (stored ticker, minute). */
  async function storedMinutes(): Promise<
    { ticker: string; timestamp: string; rows: number }[]
  > {
    const res = await pg.query<{
      ticker: string;
      timestamp: Date;
      rows: number;
    }>(
      `SELECT ticker, timestamp, count(*)::int AS rows
         FROM strike_exposures
        GROUP BY ticker, timestamp
        ORDER BY ticker, timestamp`,
    );
    return res.rows.map((r) => ({
      ticker: r.ticker,
      timestamp: r.timestamp.toISOString(),
      rows: r.rows,
    }));
  }

  function rollup() {
    return rollupWsGexToStrikeExposures(db, GUARD_DATE, farDeadline());
  }

  async function clearGuardSource(): Promise<void> {
    await pg.query(
      'DELETE FROM ws_gex_strike_expiry WHERE expiry IN ($1::date, $2::date)',
      [GUARD_DATE, addDays(GUARD_DATE, 1)],
    );
  }

  beforeEach(clearGuardSource);
  afterEach(clearGuardSource);

  it('skips a 10-strike minute whose gamma OI is all zero, and counts the skipped rows', async () => {
    await seedMinute('TLT', minuteAt(0), zeroLadder(10));

    const result = await rollup();

    expect(await storedMinutes()).toEqual([]);
    expect(result.copied).toEqual([
      { ticker: 'TLT', inserted: 0, zeroLadderRowsSkipped: 10 },
    ]);
    expect(result).toMatchObject({
      inserted: 0,
      zeroLadderRowsSkipped: 10,
      failed: [],
      deferred: [],
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it.each([
    [9, false],
    [10, true],
    [11, true],
    [200, true],
  ])('a %i-strike all-zero minute is skipped: %s', async (strikes, skipped) => {
    await seedMinute('TLT', minuteAt(0), zeroLadder(strikes));

    const result = await rollup();

    expect(result.copied).toEqual([
      {
        ticker: 'TLT',
        inserted: skipped ? 0 : strikes,
        zeroLadderRowsSkipped: skipped ? strikes : 0,
      },
    ]);
    expect(await storedMinutes()).toEqual(
      skipped ? [] : [{ ticker: 'TLT', timestamp: minuteAt(0), rows: strikes }],
    );
  });

  it('copies a 9-strike all-zero minute: a strike with no open interest is a real zero', async () => {
    await seedMinute('TLT', minuteAt(0), zeroLadder(9));

    const result = await rollup();

    expect(await storedMinutes()).toEqual([
      { ticker: 'TLT', timestamp: minuteAt(0), rows: 9 },
    ]);
    expect(result.copied).toEqual([
      { ticker: 'TLT', inserted: 9, zeroLadderRowsSkipped: 0 },
    ]);
    expect(result.zeroLadderRowsSkipped).toBe(0);
  });

  it.each([
    ['call gamma OI', [5, 0]],
    ['put gamma OI', [0, -3]],
    ['a negative call gamma OI', [-1, 0]],
    ['a tiny call gamma OI', [0.0001, 0]],
  ] as [string, GammaPair][])(
    'copies the whole 10-strike minute when one strike has non-zero %s',
    async (_label, pair) => {
      await seedMinute('TLT', minuteAt(0), ladderWith(10, 4, pair));

      const result = await rollup();

      // All 10 rows land, the nine zero strikes with the one that is not.
      expect(await storedMinutes()).toEqual([
        { ticker: 'TLT', timestamp: minuteAt(0), rows: 10 },
      ]);
      expect(result.copied).toEqual([
        { ticker: 'TLT', inserted: 10, zeroLadderRowsSkipped: 0 },
      ]);
    },
  );

  it.each([
    [
      'every call and put gamma OI NULL',
      zeroLadder(10).map(() => [null, null]),
    ],
    [
      'NULL and zero mixed across the ladder',
      zeroLadder(10).map((_, i) => (i % 2 === 0 ? [null, 0] : [0, null])),
    ],
  ] as [string, GammaPair[]][])(
    'counts NULL gamma OI as zero: %s',
    async (_label, ladder) => {
      await seedMinute('TLT', minuteAt(0), ladder);

      const result = await rollup();

      expect(await storedMinutes()).toEqual([]);
      expect(result.copied).toEqual([
        { ticker: 'TLT', inserted: 0, zeroLadderRowsSkipped: 10 },
      ]);
    },
  );

  it('does not read a NULL beside a non-zero value as zero', async () => {
    // Nine strikes with NULL on both sides and one with call NULL and put 7:
    // that strike is not zero, so the minute is real data.
    const ladder: GammaPair[] = Array.from({ length: 10 }, () => [null, null]);
    ladder[3] = [null, 7];
    await seedMinute('TLT', minuteAt(0), ladder);

    const result = await rollup();

    expect(result.copied).toEqual([
      { ticker: 'TLT', inserted: 10, zeroLadderRowsSkipped: 0 },
    ]);
  });

  it('decides per (ticker, minute): one ticker is skipped, the other copied at the same minute', async () => {
    await seedMinute('TLT', minuteAt(0), zeroLadder(10));
    await seedMinute('NDX', minuteAt(0), ladderWith(10, 2, [12, 0]));

    const result = await rollup();

    expect(await storedMinutes()).toEqual([
      { ticker: 'NDX', timestamp: minuteAt(0), rows: 10 },
    ]);
    // NDX before TLT: alphabetical after SPX.
    expect(result.copied).toEqual([
      { ticker: 'NDX', inserted: 10, zeroLadderRowsSkipped: 0 },
      { ticker: 'TLT', inserted: 0, zeroLadderRowsSkipped: 10 },
    ]);
    expect(result).toMatchObject({ inserted: 10, zeroLadderRowsSkipped: 10 });
  });

  it('does not pool two tickers into one group: 6 zero strikes each is under 10 for each', async () => {
    await seedMinute('TLT', minuteAt(0), zeroLadder(6));
    await seedMinute('NDX', minuteAt(0), zeroLadder(6));

    const result = await rollup();

    expect(await storedMinutes()).toEqual([
      { ticker: 'NDX', timestamp: minuteAt(0), rows: 6 },
      { ticker: 'TLT', timestamp: minuteAt(0), rows: 6 },
    ]);
    expect(result.zeroLadderRowsSkipped).toBe(0);
  });

  it('counts only the rows it would copy: another expiry at the same minute is not part of the 10', async () => {
    // 6 rows of the rolled-up expiry plus 6 of the next day's expiry, all
    // zero. 12 rows share the minute, but only 6 are candidates for the
    // archive (0DTE only), so the group is under 10.
    await seedMinute('TLT', minuteAt(0), zeroLadder(6));
    await seedMinute('TLT', minuteAt(0), zeroLadder(6), addDays(GUARD_DATE, 1));

    const result = await rollup();

    expect(await storedMinutes()).toEqual([
      { ticker: 'TLT', timestamp: minuteAt(0), rows: 6 },
    ]);
    expect(result.copied).toEqual([
      { ticker: 'TLT', inserted: 6, zeroLadderRowsSkipped: 0 },
    ]);
  });

  it('on a mixed day skips only the zero minute and copies the rest, with the right counts', async () => {
    // SPX lands as SPXW. Minute 0: a zero ladder before OI loads (skipped).
    // Minutes 1 and 2: normal ladders. Minute 3: a 3-strike frame, all zero
    // (kept, under 10 rows).
    await seedMinute('SPX', minuteAt(0), zeroLadder(10));
    await seedMinute('SPX', minuteAt(1), ladderWith(10, 0, [4, -4]));
    await seedMinute('SPX', minuteAt(2), ladderWith(12, 7, [0, -9]));
    await seedMinute('SPX', minuteAt(3), zeroLadder(3));

    const result = await rollup();

    expect(await storedMinutes()).toEqual([
      { ticker: 'SPXW', timestamp: minuteAt(1), rows: 10 },
      { ticker: 'SPXW', timestamp: minuteAt(2), rows: 12 },
      { ticker: 'SPXW', timestamp: minuteAt(3), rows: 3 },
    ]);
    expect(result.copied).toEqual([
      { ticker: 'SPX', inserted: 25, zeroLadderRowsSkipped: 10 },
    ]);
    expect(result).toMatchObject({
      inserted: 25,
      zeroLadderRowsSkipped: 10,
      failed: [],
    });

    // A re-run copies nothing new and reports the same skipped source rows.
    const again = await rollup();
    expect(again.copied).toEqual([
      { ticker: 'SPX', inserted: 0, zeroLadderRowsSkipped: 10 },
    ]);
    expect(await storedMinutes()).toHaveLength(3);
  });

  it('keeps a restated minute whole once any strike has OI: the skip is decided on the stored rows', async () => {
    // Minute 0 first lands as a zero ladder, then UW restates one strike with
    // OI (the source row is overwritten, last write wins). The rollup runs
    // after the day, so it sees the restated minute and copies all of it.
    await seedMinute('TLT', minuteAt(0), zeroLadder(10));
    await pg.query(
      `UPDATE ws_gex_strike_expiry SET call_gamma_oi = 8
        WHERE ticker = 'TLT' AND expiry = $1::date AND strike = 5005`,
      [GUARD_DATE],
    );

    const result = await rollup();

    expect(result.copied).toEqual([
      { ticker: 'TLT', inserted: 10, zeroLadderRowsSkipped: 0 },
    ]);
  });
});
