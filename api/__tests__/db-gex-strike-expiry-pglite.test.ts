// @vitest-environment node

/**
 * REAL-SQL test for getLatestGexPerStrikeWithDeltas.
 *
 * endpoint-gex-strike-expiry.test.ts mocks the DB: it hands the handler rows
 * by hand, so it can say what the endpoint does with them but not which rows
 * the SQL picks. Which strike keeps a row, and which rows its Δ% may look
 * back at, is the SQL's behavior, so this file runs the reader's ACTUAL
 * statement against pglite (real Postgres in WASM, with tzdata, so
 * `AT TIME ZONE 'America/New_York'` resolves as on Neon). The tables are
 * built from the real migrations (#47 gex_strike_0dte, #111
 * ws_gex_strike_expiry), not copies.
 *
 * The rules under test:
 *   - A strike's latest row comes from the session: ET midnight of the anchor
 *     minute through the anchor, so a strike UW has not resent for hours
 *     stays on the ladder.
 *   - Δ% looks back only inside the window, `GREATEST(anchor - 35 minutes,
 *     ET midnight)` through the anchor (`window_from`). A strike whose latest
 *     row is older than that has all five deltas null.
 *   - `at` bounds both the latest row and the Δ window from above.
 *   - SPX falls back to the legacy gex_strike_0dte table when no strike has a
 *     WS row in the window (`window_from` through the anchor). While it falls
 *     back, the WS quiet strikes are left out. The other tickers have no
 *     fallback and keep their quiet strikes.
 *
 * OLD_35_MINUTE_SQL is the statement as it stood before the session window
 * (e633c4055), kept verbatim as the reference: for every strike it returned,
 * the new statement must return the same row and the same deltas, for anchors
 * at least 35 minutes after ET midnight. Before that the old window reached
 * back into the previous evening, which the new one does not.
 *
 * The ET midnight is checked under two session time zones: UTC (Neon's) and
 * one that is neither UTC nor New York. A bound written without
 * `AT TIME ZONE 'America/New_York'` lands on the session zone's midnight, so
 * the rows a minute either side of the hard-coded ET midnight (05:00Z in
 * December, 04:00Z in October) move.
 *
 * The expected values are computed here from the fixture's net gamma, not
 * read back from the SQL.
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

import { applyMigration, neonOverPglite } from './pglite-migrations';

const holder = vi.hoisted(() => ({
  pg: null as unknown as PGlite,
}));

// The reader takes its handle from getDb(); this one is pglite behind the
// Neon-shaped tagged template. withDbRetry is a passthrough: retry
// semantics are tested in db-retry.test.ts.
vi.mock('../_lib/db.js', () => ({
  getDb: () => neonOverPglite(holder.pg),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

import {
  getLatestGexPerStrikeWithDeltas,
  type GexStrikeExpiryTicker,
} from '../_lib/db-gex-strike-expiry.js';

/** UTC as on Neon, and a zone that is neither UTC nor New York. */
const SESSION_TIME_ZONES = ['UTC', 'America/Chicago'];

/** An EST Tuesday: ET midnight is 05:00Z, 09:30 ET is 14:30Z. */
const EXPIRY = '2026-12-15';
const MINUTE = 60_000;

/** `hh:mm` on EXPIRY, as a UTC ISO instant. */
const at = (hhmm: string): string => `${EXPIRY}T${hhmm}:00.000Z`;

/**
 * Stamps every fixture row with its minute offset from EXPIRY 00:00Z, as the
 * row's `price`, so an assertion can tell which row of a strike was returned.
 */
const tag = (iso: string): number =>
  (Date.parse(iso) - Date.parse(at('00:00'))) / MINUTE;

interface FixtureRow {
  strike: number;
  ts: string;
  /** call_gamma_oi; put_gamma_oi is 0, so this is the net gamma. */
  net: number;
}

/** One row a minute from `from` to `to` inclusive, net rising 10 a minute. */
function everyMinute(
  strike: number,
  from: string,
  to: string,
  net0: number,
): FixtureRow[] {
  const rows: FixtureRow[] = [];
  for (let ms = Date.parse(from); ms <= Date.parse(to); ms += MINUTE) {
    rows.push({
      strike,
      ts: new Date(ms).toISOString(),
      net: net0 + (10 * (ms - Date.parse(from))) / MINUTE,
    });
  }
  return rows;
}

/**
 * The websocket fixture for (SPY, EXPIRY). Anchor in live mode: 19:00Z, so
 * the Δ window is [18:25Z, 19:00Z] and the session is [05:00Z, 19:00Z].
 */
const WS_SPY: FixtureRow[] = [
  // Dense: a row every minute from 17:30Z, net 1000 rising 10 a minute.
  ...everyMinute(600, at('17:30'), at('19:00'), 1000),
  // Gappy inside the window: three rows. LAG is positional, so only the
  // 1m delta (vs the 18:50 row) exists.
  { strike: 601, ts: at('18:30'), net: 2000 },
  { strike: 601, ts: at('18:50'), net: 2200 },
  { strike: 601, ts: at('19:00'), net: 2310 },
  // Quiet: one row, 50 minutes before the anchor.
  { strike: 602, ts: at('18:10'), net: 500 },
  // Quiet with older rows behind it: the latest is 2 hours old.
  { strike: 603, ts: at('14:00'), net: 300 },
  { strike: 603, ts: at('15:00'), net: 310 },
  { strike: 603, ts: at('17:00'), net: 320 },
  // Latest row (18:40) is inside the window, the earlier two are not.
  { strike: 604, ts: at('18:00'), net: 900 },
  { strike: 604, ts: at('18:20'), net: 950 },
  { strike: 604, ts: at('18:40'), net: 980 },
  // 23:30 ET on the previous day: not this session.
  { strike: 605, ts: at('04:30'), net: 111 },
  // Exactly ET midnight: the first minute of the session.
  { strike: 606, ts: at('05:00'), net: 222 },
  // One minute before ET midnight: not this session.
  { strike: 607, ts: at('04:59'), net: 333 },
  // Only row is after the 18:50 anchor of the `at` tests.
  { strike: 608, ts: at('18:55'), net: 444 },
  // An old row, then one after the 18:50 anchor: at 18:50 the old row is the
  // strike's latest, though the session's newest row is later.
  { strike: 611, ts: at('17:00'), net: 600 },
  { strike: 611, ts: at('18:55'), net: 650 },
];

/**
 * Rows the reader must never return for (SPY, EXPIRY): another ticker on the
 * same expiry, and the same ticker on another expiry. The last two share a
 * strike with a SPY fixture row and are newer than it, so a per-strike probe
 * that dropped its ticker or expiry filter would pick them up: SPY and QQQ
 * strikes overlap in the live table too.
 */
const WS_NOISE = [
  { ticker: 'QQQ', expiry: EXPIRY, strike: 609, ts: at('19:00'), net: 1 },
  { ticker: 'SPY', expiry: '2026-12-16', strike: 610, ts: at('19:00'), net: 2 },
  { ticker: 'QQQ', expiry: EXPIRY, strike: 602, ts: at('18:59'), net: 7 },
  { ticker: 'SPY', expiry: '2026-12-16', strike: 603, ts: at('18:59'), net: 8 },
];

/** The legacy table's SPX fixture for EXPIRY. Live anchor: 19:00Z. */
const REST_SPX: FixtureRow[] = [
  ...everyMinute(6000, at('18:25'), at('19:00'), 1000),
  // Quiet: 60 minutes before the anchor.
  { strike: 6005, ts: at('18:00'), net: 700 },
  // 23:30 ET on the previous day: not this session.
  { strike: 6010, ts: at('04:30'), net: 800 },
  // 23:50 ET on the previous day: not this session, though it falls inside
  // the 35 minutes before a 05:10Z anchor.
  { strike: 6020, ts: at('04:50'), net: 900 },
];

/**
 * Two more trading days for the ET-midnight boundary, as hard-coded UTC
 * instants independent of the SQL: ET midnight is 04:00Z in EDT and 05:00Z
 * in EST.
 */
const MIDNIGHT_DAYS = [
  { label: 'EDT', date: '2026-10-23', midnight: '04:00' },
  { label: 'EST', date: '2026-12-04', midnight: '05:00' },
];

/** Δ% (percent, as the endpoint sends it) of `now` against `prior`. */
const pct = (now: number, prior: number): number => (now / prior - 1) * 100;

const NULL_DELTAS = [null, null, null, null, null];

/** The fields these tests read of a returned row. */
type Row = {
  strike: number;
  ts_minute: string;
  price: number | null;
  call_gamma_oi: number | null;
  call_gamma_ask_vol: number | null;
  gamma_delta_1m: number | null;
  gamma_delta_5m: number | null;
  gamma_delta_10m: number | null;
  gamma_delta_15m: number | null;
  gamma_delta_30m: number | null;
};

const deltasOf = (r: Row): (number | null)[] => [
  r.gamma_delta_1m,
  r.gamma_delta_5m,
  r.gamma_delta_10m,
  r.gamma_delta_15m,
  r.gamma_delta_30m,
];

function expectDeltas(
  actual: (number | null)[],
  expected: (number | null)[],
): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, i) => {
    const want = expected[i];
    if (want == null) expect(value).toBeNull();
    else expect(value).toBeCloseTo(want, 9);
  });
}

async function latest(
  ticker: GexStrikeExpiryTicker,
  atParam: string | null = null,
  expiry: string = EXPIRY,
): Promise<Row[]> {
  return getLatestGexPerStrikeWithDeltas({ ticker, expiry, at: atParam });
}

const strikesOf = (rows: Row[]): number[] => rows.map((r) => r.strike);

function rowOf(rows: Row[], strike: number): Row {
  const row = rows.find((r) => r.strike === strike);
  if (row == null) throw new Error(`no row for strike ${strike}`);
  return row;
}

/**
 * The statement before the session window (e633c4055), verbatim. Run through
 * the same Neon-shaped tag as the reader.
 */
async function runOld35MinuteSql(
  ticker: string,
  expiry: string,
  atParam: string | null,
): Promise<Record<string, unknown>[]> {
  const sql = neonOverPglite(holder.pg);
  return (await sql`
    WITH effective_at AS (
      SELECT
        COALESCE(
          ${atParam}::timestamptz,
          GREATEST(
            (SELECT MAX(ts_minute) FROM ws_gex_strike_expiry
             WHERE ticker = ${ticker} AND expiry = ${expiry}::date),
            CASE WHEN ${ticker} = 'SPX' THEN
              (SELECT MAX(timestamp) FROM gex_strike_0dte
               WHERE date = ${expiry}::date)
            END
          ),
          NOW()
        ) AS at_ts
    ),
    ws_series AS (
      SELECT
        ${ticker}::text AS ticker,
        expiry, strike, ts_minute, price,
        call_gamma_oi, put_gamma_oi,
        call_charm_oi, put_charm_oi,
        call_vanna_oi, put_vanna_oi,
        call_gamma_vol, put_gamma_vol,
        call_charm_vol, put_charm_vol,
        call_vanna_vol, put_vanna_vol,
        call_gamma_ask_vol, call_gamma_bid_vol,
        put_gamma_ask_vol, put_gamma_bid_vol,
        call_charm_ask_vol, call_charm_bid_vol,
        put_charm_ask_vol, put_charm_bid_vol,
        call_vanna_ask_vol, call_vanna_bid_vol,
        put_vanna_ask_vol, put_vanna_bid_vol,
        (COALESCE(call_gamma_oi, 0) + COALESCE(put_gamma_oi, 0)) AS net_gamma
      FROM ws_gex_strike_expiry
      WHERE ticker = ${ticker}
        AND expiry = ${expiry}::date
        AND ts_minute >= (SELECT at_ts FROM effective_at) - INTERVAL '35 minutes'
        AND ts_minute <= (SELECT at_ts FROM effective_at)
    ),
    ws_count AS (
      SELECT COUNT(*) AS n FROM ws_series
    ),
    rest_series AS (
      SELECT
        'SPX'::text AS ticker,
        date AS expiry,
        strike, timestamp AS ts_minute, price,
        call_gamma_oi, put_gamma_oi,
        call_charm_oi, put_charm_oi,
        call_vanna_oi, put_vanna_oi,
        call_gamma_vol, put_gamma_vol,
        call_charm_vol, put_charm_vol,
        call_vanna_vol, put_vanna_vol,
        call_gamma_ask AS call_gamma_ask_vol,
        call_gamma_bid AS call_gamma_bid_vol,
        put_gamma_ask  AS put_gamma_ask_vol,
        put_gamma_bid  AS put_gamma_bid_vol,
        NULL::numeric AS call_charm_ask_vol,
        NULL::numeric AS call_charm_bid_vol,
        NULL::numeric AS put_charm_ask_vol,
        NULL::numeric AS put_charm_bid_vol,
        NULL::numeric AS call_vanna_ask_vol,
        NULL::numeric AS call_vanna_bid_vol,
        NULL::numeric AS put_vanna_ask_vol,
        NULL::numeric AS put_vanna_bid_vol,
        (COALESCE(call_gamma_oi, 0) + COALESCE(put_gamma_oi, 0)) AS net_gamma
      FROM gex_strike_0dte
      WHERE ${ticker} = 'SPX'
        AND (SELECT n FROM ws_count) = 0
        AND date = ${expiry}::date
        AND timestamp >= (SELECT at_ts FROM effective_at) - INTERVAL '35 minutes'
        AND timestamp <= (SELECT at_ts FROM effective_at)
    ),
    combined AS (
      SELECT * FROM ws_series
      UNION ALL
      SELECT * FROM rest_series
    ),
    deltas AS (
      SELECT
        ticker, expiry, strike, ts_minute, price,
        call_gamma_oi, put_gamma_oi,
        call_charm_oi, put_charm_oi,
        call_vanna_oi, put_vanna_oi,
        call_gamma_vol, put_gamma_vol,
        call_charm_vol, put_charm_vol,
        call_vanna_vol, put_vanna_vol,
        call_gamma_ask_vol, call_gamma_bid_vol,
        put_gamma_ask_vol, put_gamma_bid_vol,
        call_charm_ask_vol, call_charm_bid_vol,
        put_charm_ask_vol, put_charm_bid_vol,
        call_vanna_ask_vol, call_vanna_bid_vol,
        put_vanna_ask_vol, put_vanna_bid_vol,
        net_gamma,
        (net_gamma::numeric / NULLIF(ABS(LAG(net_gamma, 1)  OVER w), 0) - 1) AS gamma_delta_1m,
        (net_gamma::numeric / NULLIF(ABS(LAG(net_gamma, 5)  OVER w), 0) - 1) AS gamma_delta_5m,
        (net_gamma::numeric / NULLIF(ABS(LAG(net_gamma, 10) OVER w), 0) - 1) AS gamma_delta_10m,
        (net_gamma::numeric / NULLIF(ABS(LAG(net_gamma, 15) OVER w), 0) - 1) AS gamma_delta_15m,
        (net_gamma::numeric / NULLIF(ABS(LAG(net_gamma, 30) OVER w), 0) - 1) AS gamma_delta_30m
      FROM combined
      WINDOW w AS (PARTITION BY ticker, expiry, strike ORDER BY ts_minute)
    )
    SELECT DISTINCT ON (strike)
      ticker, expiry, strike, ts_minute, price,
      call_gamma_oi, put_gamma_oi,
      call_charm_oi, put_charm_oi,
      call_vanna_oi, put_vanna_oi,
      call_gamma_vol, put_gamma_vol,
      call_charm_vol, put_charm_vol,
      call_vanna_vol, put_vanna_vol,
      call_gamma_ask_vol, call_gamma_bid_vol,
      put_gamma_ask_vol, put_gamma_bid_vol,
      call_charm_ask_vol, call_charm_bid_vol,
      put_charm_ask_vol, put_charm_bid_vol,
      call_vanna_ask_vol, call_vanna_bid_vol,
      put_vanna_ask_vol, put_vanna_bid_vol,
      gamma_delta_1m, gamma_delta_5m, gamma_delta_10m,
      gamma_delta_15m, gamma_delta_30m
    FROM deltas
    ORDER BY strike, ts_minute DESC
  `) as Record<string, unknown>[];
}

const num = (v: unknown): number | null => (v == null ? null : Number(v));

/**
 * What the old and the new statement are compared on: the strike, its
 * minute, which row it is, and the five deltas in percent.
 */
interface Comparable {
  strike: number;
  ts_minute: string;
  price: number | null;
  call_gamma_oi: number | null;
  deltas: (number | null)[];
}

/** A raw row of the old statement: its deltas are ratios, as the SQL returns them. */
function fromOld(row: Record<string, unknown>): Comparable {
  const pctOf = (v: unknown): number | null => {
    const ratio = num(v);
    return ratio == null ? null : ratio * 100;
  };
  return {
    strike: Number(row.strike),
    ts_minute: new Date(row.ts_minute as string | Date).toISOString(),
    price: num(row.price),
    call_gamma_oi: num(row.call_gamma_oi),
    deltas: [
      pctOf(row.gamma_delta_1m),
      pctOf(row.gamma_delta_5m),
      pctOf(row.gamma_delta_10m),
      pctOf(row.gamma_delta_15m),
      pctOf(row.gamma_delta_30m),
    ],
  };
}

/** A row the reader returned: its deltas are already percent. */
function fromNew(row: Row): Comparable {
  return {
    strike: row.strike,
    ts_minute: row.ts_minute,
    price: row.price,
    call_gamma_oi: row.call_gamma_oi,
    deltas: deltasOf(row),
  };
}

async function seedWs(
  rows: (FixtureRow & { ticker?: string; expiry?: string })[],
  ticker = 'SPY',
  expiry = EXPIRY,
): Promise<void> {
  await holder.pg.query(
    `INSERT INTO ws_gex_strike_expiry (
       ticker, expiry, strike, ts_minute, price,
       call_gamma_oi, put_gamma_oi, call_gamma_ask_vol
     )
     SELECT t.ticker, t.expiry, t.strike, t.ts, t.price, t.net, 0, 7.25
       FROM unnest($1::text[], $2::date[], $3::numeric[],
                   $4::timestamptz[], $5::numeric[], $6::numeric[])
              AS t(ticker, expiry, strike, ts, price, net)`,
    [
      rows.map((r) => r.ticker ?? ticker),
      rows.map((r) => r.expiry ?? expiry),
      rows.map((r) => r.strike),
      rows.map((r) => r.ts),
      rows.map((r) => tag(r.ts)),
      rows.map((r) => r.net),
    ],
  );
}

async function seedRest(rows: FixtureRow[]): Promise<void> {
  await holder.pg.query(
    `INSERT INTO gex_strike_0dte (
       date, timestamp, strike, price,
       call_gamma_oi, put_gamma_oi, call_gamma_ask
     )
     SELECT $1::date, t.ts, t.strike, t.price, t.net, 0, 77.5
       FROM unnest($2::numeric[], $3::timestamptz[], $4::numeric[],
                   $5::numeric[])
              AS t(strike, ts, price, net)`,
    [
      EXPIRY,
      rows.map((r) => r.strike),
      rows.map((r) => r.ts),
      rows.map((r) => tag(r.ts)),
      rows.map((r) => r.net),
    ],
  );
}

beforeAll(async () => {
  holder.pg = await PGlite.create();
  await applyMigration(holder.pg, 47);
  await applyMigration(holder.pg, 111);
  await seedWs(WS_SPY);
  await seedWs(WS_NOISE);
  await seedRest(REST_SPX);
}, 60_000);

afterAll(async () => {
  await holder.pg.close();
});

describe.each(SESSION_TIME_ZONES)(
  'getLatestGexPerStrikeWithDeltas against Postgres (pglite), session TimeZone %s',
  (timeZone) => {
    beforeEach(async () => {
      await holder.pg.query(`SET TimeZone = '${timeZone}'`);
    });

    afterEach(async () => {
      // The cases below add their own websocket rows: SPX ones, and the
      // ET-midnight days. A failing assertion must not leave them behind.
      await holder.pg.query(
        `DELETE FROM ws_gex_strike_expiry
          WHERE ticker = 'SPX' OR expiry = ANY($1::date[])`,
        [MIDNIGHT_DAYS.map((d) => d.date)],
      );
    });

    describe('the latest row comes from the session', () => {
      it('keeps a strike whose last row is 50 minutes old', async () => {
        const rows = await latest('SPY');

        const quiet = rowOf(rows, 602);
        expect(quiet.ts_minute).toBe(at('18:10'));
        expect(quiet.price).toBe(tag(at('18:10')));
        expect(quiet.call_gamma_oi).toBe(500);
      });

      it('takes the newest row of a strike whose older rows are also outside the window', async () => {
        const row = rowOf(await latest('SPY'), 603);

        expect(row.ts_minute).toBe(at('17:00'));
        expect(row.price).toBe(tag(at('17:00')));
        expect(row.call_gamma_oi).toBe(320);
      });

      it('returns every strike with a session row, once each, strike-ascending', async () => {
        const rows = await latest('SPY');

        expect(strikesOf(rows)).toEqual([
          600, 601, 602, 603, 604, 606, 608, 611,
        ]);
      });

      it('scopes the read to the requested ticker and expiry', async () => {
        const rows = await latest('SPY');

        expect(strikesOf(rows)).not.toContain(609);
        expect(strikesOf(rows)).not.toContain(610);
      });
    });

    describe('the Δ% window stays at 35 minutes', () => {
      it('leaves all five deltas null for a strike whose last row is older than the window, even when it has older rows to look back at', async () => {
        const rows = await latest('SPY');

        // 602: one row 50 minutes old. 603: three rows, newest 2 hours old.
        // 606: one row, 14 hours old.
        for (const strike of [602, 603, 606]) {
          expect(deltasOf(rowOf(rows, strike)), `strike ${strike}`).toEqual(
            NULL_DELTAS,
          );
        }
      });

      it('never lags a row inside the window against one outside it', async () => {
        // 604's latest row (18:40) is inside [18:25, 19:00]; its two
        // earlier rows (18:00, 18:20) are not, so there is nothing to lag.
        const row = rowOf(await latest('SPY'), 604);

        expect(row.ts_minute).toBe(at('18:40'));
        expect(deltasOf(row)).toEqual(NULL_DELTAS);
      });

      it('computes the deltas of a strike with a row every minute', async () => {
        const row = rowOf(await latest('SPY'), 600);

        // Net is 1000 at 17:30Z rising 10 a minute: 1900 at 19:00Z, and
        // 1890, 1850, 1800, 1750, 1600 at 1, 5, 10, 15 and 30 minutes back.
        expect(row.ts_minute).toBe(at('19:00'));
        expect(row.call_gamma_oi).toBe(1900);
        expectDeltas(deltasOf(row), [
          pct(1900, 1890),
          pct(1900, 1850),
          pct(1900, 1800),
          pct(1900, 1750),
          pct(1900, 1600),
        ]);
      });

      it('lags positionally within a gappy strike, as before', async () => {
        const row = rowOf(await latest('SPY'), 601);

        expect(row.ts_minute).toBe(at('19:00'));
        expectDeltas(deltasOf(row), [pct(2310, 2200), null, null, null, null]);
      });

      it('returns, for every strike the 35-minute form returned, the same row and the same deltas', async () => {
        for (const atParam of [null, at('18:50'), at('18:30')]) {
          const old = (await runOld35MinuteSql('SPY', EXPIRY, atParam)).map(
            fromOld,
          );
          const oldStrikes = new Set(old.map((r) => r.strike));
          expect(oldStrikes.size, `at ${atParam}`).toBeGreaterThan(1);

          const fresh = (await latest('SPY', atParam))
            .map(fromNew)
            .filter((r) => oldStrikes.has(r.strike));

          expect(fresh, `at ${atParam}`).toEqual(old);
        }
      });
    });

    describe('the session starts at ET midnight', () => {
      it('excludes rows from the previous ET day and keeps the row at ET midnight', async () => {
        const strikes = strikesOf(await latest('SPY'));

        // 605 is 04:30Z and 607 is 04:59Z (the previous ET evening); 606 is
        // 05:00Z, ET midnight itself.
        expect(strikes).not.toContain(605);
        expect(strikes).not.toContain(607);
        expect(strikes).toContain(606);
      });

      it.each(MIDNIGHT_DAYS)(
        'puts the boundary at ET midnight in $label',
        async ({ date, midnight }) => {
          const stamp = (hhmm: string) => `${date}T${hhmm}:00.000Z`;
          const before = new Date(Date.parse(stamp(midnight)) - MINUTE);
          await holder.pg.query(
            `INSERT INTO ws_gex_strike_expiry (ticker, expiry, strike, ts_minute)
             VALUES ('SPY', $1::date, 700, $2::timestamptz),
                    ('SPY', $1::date, 701, $3::timestamptz),
                    ('SPY', $1::date, 702, $4::timestamptz)`,
            [date, before.toISOString(), stamp(midnight), stamp('18:00')],
          );

          const rows = await latest('SPY', stamp('18:00'), date);

          // The minute before midnight is yesterday evening in ET.
          expect(strikesOf(rows)).toEqual([701, 702]);
        },
      );

      it.each(MIDNIGHT_DAYS)(
        'does not carry the previous evening into the Δ window of an anchor just after midnight in $label',
        async ({ date, midnight }) => {
          const stamp = (offsetMinutes: number) =>
            new Date(
              Date.parse(`${date}T${midnight}:00.000Z`) +
                offsetMinutes * MINUTE,
            ).toISOString();
          // 700 has only a row from yesterday evening, 701 only one from
          // today, 702 one of each. All fall in the 35 minutes before the
          // anchor (midnight + 10 minutes), so only the session bound keeps
          // yesterday's rows out.
          await holder.pg.query(
            `INSERT INTO ws_gex_strike_expiry
               (ticker, expiry, strike, ts_minute, call_gamma_oi)
             VALUES ('SPY', $1::date, 700, $2::timestamptz, 100),
                    ('SPY', $1::date, 701, $3::timestamptz, 200),
                    ('SPY', $1::date, 702, $2::timestamptz, 300),
                    ('SPY', $1::date, 702, $3::timestamptz, 330)`,
            [date, stamp(-10), stamp(5)],
          );

          const rows = await latest('SPY', stamp(10), date);

          expect(strikesOf(rows)).toEqual([701, 702]);
          expect(rowOf(rows, 702).ts_minute).toBe(stamp(5));
          // Nothing earlier in the session to lag against.
          expect(deltasOf(rowOf(rows, 702))).toEqual(NULL_DELTAS);
        },
      );

      it('leaves yesterday evening out of the legacy and websocket windows alike for SPX', async () => {
        // Anchor 05:10Z, 10 minutes after ET midnight. The websocket's only
        // SPX row (04:50Z) and the legacy table's 6020 (04:50Z) are both in
        // the 35 minutes before it, and both are yesterday's session.
        await seedWs([{ strike: 5900, ts: at('04:50'), net: 10 }], 'SPX');

        const rows = await latest('SPX', at('05:10'));

        expect(rows).toEqual([]);
      });
    });

    describe('`at` bounds the latest row and the Δ window from above', () => {
      it('ignores rows after `at`, for the latest row and for the deltas', async () => {
        const rows = await latest('SPY', at('18:50'));

        // 608's only row (18:55) is after the anchor.
        expect(strikesOf(rows)).toEqual([600, 601, 602, 603, 604, 606, 611]);

        // 611 has a row after the anchor, but its latest row at 18:50 is the
        // old one (17:00), and that row has nothing to lag against.
        const old = rowOf(rows, 611);
        expect(old.ts_minute).toBe(at('17:00'));
        expect(old.price).toBe(tag(at('17:00')));
        expect(deltasOf(old)).toEqual(NULL_DELTAS);

        // 600: 18:50 is 80 minutes after 17:30, net 1800; the window
        // [18:15, 18:50] holds 36 rows, so a 30-row lag is 18:20 (1500).
        const dense = rowOf(rows, 600);
        expect(dense.ts_minute).toBe(at('18:50'));
        expect(dense.call_gamma_oi).toBe(1800);
        expectDeltas(deltasOf(dense), [
          pct(1800, 1790),
          pct(1800, 1750),
          pct(1800, 1700),
          pct(1800, 1650),
          pct(1800, 1500),
        ]);

        // 601: 19:00 is ignored, so 18:50 (2200) lags 18:30 (2000).
        const gappy = rowOf(rows, 601);
        expect(gappy.ts_minute).toBe(at('18:50'));
        expectDeltas(deltasOf(gappy), [
          pct(2200, 2000),
          null,
          null,
          null,
          null,
        ]);

        // 604: the window now starts 18:15, so its 18:20 row is inside it.
        const straddler = rowOf(rows, 604);
        expect(straddler.ts_minute).toBe(at('18:40'));
        expectDeltas(deltasOf(straddler), [
          pct(980, 950),
          null,
          null,
          null,
          null,
        ]);
      });

      it('drops a strike whose only rows come after `at`, and lists it live', async () => {
        // The skip-scan enumerates strikes without looking at time, so 608
        // (one row, 18:55) reaches the per-strike probe at 18:50 and must
        // come back empty there rather than carry its later row.
        const snapshot = await latest('SPY', at('18:50'));
        expect(strikesOf(snapshot)).not.toContain(608);

        const live = rowOf(await latest('SPY'), 608);
        expect(live.ts_minute).toBe(at('18:55'));
        expect(live.call_gamma_oi).toBe(444);
      });

      it('keeps every strike of a ticker with no fallback when all of them are quiet', async () => {
        // At 20:00 the window starts 19:25, after the last SPY row (19:00).
        const rows = await latest('SPY', at('20:00'));

        expect(strikesOf(rows)).toEqual([
          600, 601, 602, 603, 604, 606, 608, 611,
        ]);
        for (const row of rows) expect(deltasOf(row)).toEqual(NULL_DELTAS);
        expect(rowOf(rows, 600).ts_minute).toBe(at('19:00'));
      });

      it('keeps a quiet strike on the ladder of an earlier minute', async () => {
        // At 18:50 the window starts 18:15, so 602 (18:10) is 40 minutes old.
        const quiet = rowOf(await latest('SPY', at('18:50')), 602);

        expect(quiet.ts_minute).toBe(at('18:10'));
        expect(deltasOf(quiet)).toEqual(NULL_DELTAS);
      });
    });

    describe('SPX falls back to gex_strike_0dte when WS has no row in the 35-minute window', () => {
      it('returns the legacy rows, session-wide, when WS has none', async () => {
        const rows = await latest('SPX');

        // 6010 (04:30Z) is the previous ET evening. 6005 is 60 minutes old.
        expect(strikesOf(rows)).toEqual([6000, 6005]);

        const dense = rowOf(rows, 6000);
        expect(dense.ts_minute).toBe(at('19:00'));
        expect(dense.call_gamma_oi).toBe(1350);
        expectDeltas(deltasOf(dense), [
          pct(1350, 1340),
          pct(1350, 1300),
          pct(1350, 1250),
          pct(1350, 1200),
          pct(1350, 1050),
        ]);

        const quiet = rowOf(rows, 6005);
        expect(quiet.ts_minute).toBe(at('18:00'));
        expect(quiet.price).toBe(tag(at('18:00')));
        expect(deltasOf(quiet)).toEqual(NULL_DELTAS);
      });

      it('projects the legacy ask column under its websocket name', async () => {
        const row = rowOf(await latest('SPX'), 6000);

        expect(row.call_gamma_ask_vol).toBe(77.5);
      });

      it('matches the 35-minute form for the strikes it returned', async () => {
        const old = (await runOld35MinuteSql('SPX', EXPIRY, null)).map(fromOld);
        const oldStrikes = new Set(old.map((r) => r.strike));
        expect(old.length).toBeGreaterThan(0);

        const fresh = (await latest('SPX'))
          .map(fromNew)
          .filter((r) => oldStrikes.has(r.strike));

        expect(fresh).toEqual(old);
      });

      it('falls back to the legacy rows when every websocket row is older than the window', async () => {
        // A websocket outage: the last SPX rows are 5 and 1 hours old, while
        // the legacy cron kept writing up to 19:00Z (window [18:25, 19:00]).
        await seedWs(
          [
            { strike: 5900, ts: at('14:00'), net: 10 },
            { strike: 5905, ts: at('18:00'), net: 20 },
          ],
          'SPX',
        );

        const rows = await latest('SPX');

        // The legacy ladder, whole: no stale websocket strike next to it.
        expect(strikesOf(rows)).toEqual([6000, 6005]);
        expect(rowOf(rows, 6000).ts_minute).toBe(at('19:00'));
        expect(rowOf(rows, 6000).call_gamma_oi).toBe(1350);
      });

      it('keeps the websocket, quiet strikes included, while one strike has a row in the window', async () => {
        await seedWs(
          [
            { strike: 5900, ts: at('14:00'), net: 10 },
            { strike: 5905, ts: at('18:55'), net: 20 },
          ],
          'SPX',
        );

        const rows = await latest('SPX');

        // 5900 is 5 hours old, but the websocket is live, so it stays on the
        // ladder with null deltas and the legacy rows stay out.
        expect(strikesOf(rows)).toEqual([5900, 5905]);
        expect(rowOf(rows, 5900).ts_minute).toBe(at('14:00'));
        expect(deltasOf(rowOf(rows, 5900))).toEqual(NULL_DELTAS);
        expect(rowOf(rows, 5905).ts_minute).toBe(at('18:55'));
      });

      it.each([
        { minute: '18:25', source: 'websocket', strikes: [5900] },
        { minute: '18:24', source: 'legacy', strikes: [6000, 6005] },
      ])(
        'serves the $source rows when the websocket row is at $minute, as the window starts 18:25',
        async ({ minute, strikes }) => {
          await seedWs([{ strike: 5900, ts: at(minute), net: 10 }], 'SPX');

          expect(strikesOf(await latest('SPX'))).toEqual(strikes);
        },
      );

      it('still falls back to the legacy rows at an `at` before the first websocket row', async () => {
        // The websocket's only SPX row is 18:55, after the anchor, so as of
        // 18:50 it has no session row and the legacy rows must serve.
        await seedWs([{ strike: 5900, ts: at('18:55'), net: 10 }], 'SPX');

        const rows = await latest('SPX', at('18:50'));

        expect(strikesOf(rows)).toEqual([6000, 6005]);
        expect(rowOf(rows, 6000).ts_minute).toBe(at('18:50'));
      });

      it('never reads the legacy table for another ticker', async () => {
        // The legacy rows sit inside this session, and NDX has no websocket
        // row: the SPX-only gate is all that keeps them out.
        const rows = await latest('NDX', at('19:00'));

        expect(rows).toEqual([]);
      });
    });
  },
);
