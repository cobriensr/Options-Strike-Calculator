// @vitest-environment node

/**
 * REAL-SQL test for the statements the nightly stored-values reader sends
 * (`nightly/src/stored_values_figures.py`).
 *
 * pytest cannot run them: no test in nightly may touch a database. Its last
 * test keeps `nightly/tests/fixtures/stored_values_sql.json` equal to the
 * statements the reader sends for made-up tables, and this file runs those
 * statements on PGlite (real Postgres in WASM) over made-up rows and checks
 * figures worked by hand. psycopg2's `%(name)s` becomes `$n` here.
 *
 * The session time zone is set to one with a half-hour offset, so a statement
 * that leans on it instead of naming its zone gives a wrong figure.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const FIXTURE = resolve(
  process.cwd(),
  'nightly/tests/fixtures/stored_values_sql.json',
);

interface Statement {
  sql: string;
  params: Record<string, string | number> | null;
}

const CASES = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<
  string,
  Statement[]
>;

/**
 * What psycopg2 sends: `%(name)s` as `$n` and `%%` as `%`. With no parameters
 * it sends the text as it is. A lone `%` is one psycopg2 would refuse.
 */
function bind({ sql, params }: Statement) {
  if (params === null) return { text: sql, values: [] };
  const names: string[] = [];
  const text = sql.replaceAll(
    /%%|%\((\w+)\)s|%/g,
    (match, name: string | undefined) => {
      if (match === '%%') return '%';
      if (name === undefined) throw new Error(`a lone % in: ${sql}`);
      const at = names.indexOf(name);
      return `$${at >= 0 ? at + 1 : names.push(name)}`;
    },
  );
  return { text, values: names.map((name) => params[name]) };
}

let pg: PGlite;

async function run(statement: Statement | undefined): Promise<unknown[][]> {
  if (!statement) throw new Error('the fixture has no such statement');
  const { text, values } = bind(statement);
  const result = await pg.query<unknown[]>(text, values, { rowMode: 'array' });
  return result.rows;
}

const at = (iso: string) => new Date(iso);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    SET TimeZone = 'Asia/Kolkata';

    CREATE TABLE made_up_night (
      id serial, symbol text, trade_date date, ts timestamptz,
      price numeric, noise numeric);
    INSERT INTO made_up_night (symbol, trade_date, ts, price, noise) VALUES
      -- Before the window opens at 18:00 CT: outside it.
      ('ES', '2026-12-28', '2026-12-28 17:30-06', -2, 1),
      -- A moment where every row is zero, before midnight.
      ('ES', '2026-12-29', '2026-12-28 23:30-06', 0, 1),
      ('ES', '2026-12-29', '2026-12-28 23:30-06', 0, 1),
      -- A moment where only some rows are zero, after midnight.
      ('ES', '2026-12-29', '2026-12-29 00:30-06', 0, 1),
      ('ES', '2026-12-29', '2026-12-29 00:30-06', 5, 1),
      -- A moment with no value at all.
      ('ES', '2026-12-29', '2026-12-29 01:00-06', 'NaN', 1),
      ('ES', '2026-12-29', '2026-12-29 01:00-06', 'Infinity', 1),
      ('ES', '2026-12-29', '2026-12-29 01:00-06', NULL, 1),
      -- A wrong day: the ET date of this time is the 29th.
      ('ES', '2026-12-28', '2026-12-29 10:00-06', 4, 1),
      ('NQ', '2026-12-29', '2026-12-29 10:00-06', 7, 1),
      -- Left out by the table's where.
      ('ZZ', '2026-12-29', '2026-12-29 10:00-06', 999, 1),
      -- Just past the session's end and just before its start.
      ('ES', '2026-12-29', '2026-12-29 16:00-06', 1000, 1),
      ('ES', '2026-12-28', '2026-12-28 16:59-06', 1000, 1);

    CREATE TABLE made_up_plain (
      id serial, date date, value numeric, flag boolean, zeros numeric);
    INSERT INTO made_up_plain (date, value, flag, zeros) VALUES
      ('2026-12-28', 1.5, true, 0),
      ('2026-12-28', NULL, false, 0),
      ('2026-12-28', 0, NULL, 0),
      ('2026-12-27', 9, true, 9);

    CREATE TABLE made_up_ticker (ticker text, ts timestamptz, value numeric);
    INSERT INTO made_up_ticker VALUES
      ('$TICK', '2026-12-28 15:00Z', -500),
      ('$TICK', '2026-12-28 15:01Z', 500),
      ('BRK.B', '2026-12-28 15:00Z', 412.5),
      -- The next ET day, and just before this one began.
      ('$TICK', '2026-12-29 05:00Z', 9),
      ('BRK.B', '2026-12-28 04:59Z', 9),
      -- Left out by the table's where: one sorts before every other ticker
      -- and one between them, so each of the walk's two lookups must apply it.
      ('!SKIP', '2026-12-28 15:00Z', 9),
      ('AAA', '2026-12-28 15:00Z', 9);

    CREATE TABLE made_up_trades (
      ticker text, executed_at timestamptz, delta numeric);
    INSERT INTO made_up_trades VALUES
      ('SPY', '2026-12-28 14:45:00Z', 0.5),
      ('SPY', '2026-12-28 14:45:59Z', -0.25),
      -- Just past the first window and just before it.
      ('SPY', '2026-12-28 14:46:00Z', 100),
      ('SPY', '2026-12-28 14:44:59Z', 100),
      ('SPY', '2026-12-28 16:30:30Z', 0.1),
      ('QQQ', '2026-12-28 20:50:00Z', 1);

    CREATE TABLE made_up_array (
      ticker text, snapshot_ts timestamptz, gamma real[]);
    INSERT INTO made_up_array VALUES
      ('SPX', '2026-12-28 15:00Z', '{1,0,0}'),
      ('SPX', '2026-12-28 15:10Z', '{0,0}'),
      ('SPX', '2026-12-28 15:20Z', '{NaN,NULL,Infinity}'),
      ('SPX', '2026-12-28 15:30Z', '{}'),
      ('QQQ', '2026-12-28 15:00Z', '{}'),
      ('QQQ', '2026-12-28 15:10Z', NULL),
      -- Full, empty and NULL arrays in one group.
      ('SPY', '2026-12-28 15:00Z', '{2,-3}'),
      ('SPY', '2026-12-28 15:10Z', '{}'),
      ('SPY', '2026-12-28 15:20Z', NULL);

    CREATE VIEW made_up_view AS SELECT 1 AS one;

    CREATE TABLE index_candles_1m (
      symbol text, date date, "timestamp" timestamptz, close numeric);
    CREATE TABLE etf_candles_1m (
      ticker text, "timestamp" timestamptz, close numeric);
    INSERT INTO index_candles_1m VALUES
      ('SPX', '2026-12-28', '2026-12-28 15:00Z', 6000),
      -- 6000.001 / 600 rounds to the same 4 decimals.
      ('SPX', '2026-12-28', '2026-12-28 15:01Z', 6000.001),
      ('SPX', '2026-12-28', '2026-12-28 15:02Z', 6010),
      -- No ETF bar, then an ETF close of zero.
      ('SPX', '2026-12-28', '2026-12-28 15:03Z', 6000),
      ('SPX', '2026-12-28', '2026-12-28 15:04Z', 6000),
      ('NDX', '2026-12-28', '2026-12-28 15:00Z', 21000),
      ('NDX', '2026-12-28', '2026-12-28 15:01Z', 21100),
      ('SPX', '2026-12-24', '2026-12-24 15:00Z', 6000);
    INSERT INTO etf_candles_1m VALUES
      ('SPY', '2026-12-28 15:00Z', 600),
      ('SPY', '2026-12-28 15:01Z', 600),
      ('SPY', '2026-12-28 15:02Z', 600),
      ('SPY', '2026-12-28 15:04Z', 0),
      ('QQQ', '2026-12-28 15:00Z', 500),
      ('QQQ', '2026-12-28 15:01Z', 500),
      ('SPY', '2026-12-24 15:00Z', 600);

    CREATE TABLE ws_option_trades (ticker text, executed_at timestamptz);
    CREATE TABLE lottery_finder_fires (underlying_symbol text, date date);
    CREATE TABLE silent_boom_alerts (underlying_symbol text, date date);
    INSERT INTO ws_option_trades VALUES
      ('SPY', '2026-12-28 14:45:30Z'),
      ('SPY', '2026-12-28 16:30:30Z'),
      ('QQQ', '2026-12-28 20:50:00Z'),
      -- Between the windows.
      ('OUT', '2026-12-28 15:00Z');
    INSERT INTO lottery_finder_fires VALUES
      ('SPY', '2026-12-28'), ('SPY', '2026-12-28'), ('OLD', '2026-12-24');
    INSERT INTO silent_boom_alerts VALUES
      ('QQQ', '2026-12-28'), ('OLD', '2026-12-24');
  `);
});

afterAll(async () => {
  await pg.close();
});

describe('a grouped feed with a window across midnight and a where', () => {
  it('gives each group its own rows, times, wrong days, outside rows and column figures', async () => {
    const [statement, ...more] = CASES.night ?? [];
    expect(more).toEqual([]);
    const rows = await run(statement);
    rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));

    // label, rows, moments, first, last, wrong, outside, then the columns:
    // symbol, trade_date, ts (count only) and price (count, zero, negative,
    // low, high, sum, sum of abs, moments all zero).
    expect(rows).toEqual([
      [
        'ES',
        9,
        5,
        at('2026-12-28T23:30:00Z'),
        at('2026-12-29T16:00:00Z'),
        1,
        1,
        9,
        9,
        9,
        6,
        3,
        1,
        -2,
        5,
        7,
        11,
        1,
      ],
      [
        'NQ',
        1,
        1,
        at('2026-12-29T16:00:00Z'),
        at('2026-12-29T16:00:00Z'),
        0,
        0,
        1,
        1,
        1,
        1,
        0,
        0,
        7,
        7,
        7,
        7,
        0,
      ],
    ]);
  });
});

describe('a table with no group and no ts', () => {
  it('reads one group with no moments, and a boolean as 0 or 1', async () => {
    const [statement] = CASES.plain ?? [];
    const rows = await run(statement);

    // date (count), value, flag and zeros, each number with its eight figures.
    expect(rows).toEqual([
      [
        '',
        3,
        0,
        null,
        null,
        0,
        0,
        3,
        2,
        1,
        0,
        0,
        1.5,
        1.5,
        1.5,
        0,
        2,
        1,
        0,
        0,
        1,
        1,
        1,
        0,
        3,
        3,
        0,
        0,
        0,
        0,
        0,
        0,
      ],
    ]);
  });
});

describe('a table read per ticker', () => {
  it('walks the index for every ticker, `$TICK` and `BRK.B` among them', async () => {
    const [walk] = CASES.ticker ?? [];

    const tickers = await run(walk);

    expect(tickers.map((row) => row[0]).sort()).toEqual(['$TICK', 'BRK.B']);
  });

  it('reads each ticker inside the ET day', async () => {
    const [, tick, brk] = CASES.ticker ?? [];

    expect(await run(tick)).toEqual([
      [
        '$TICK',
        2,
        2,
        at('2026-12-28T15:00:00Z'),
        at('2026-12-28T15:01:00Z'),
        0,
        0,
        2,
        2,
        2,
        0,
        1,
        -500,
        500,
        0,
        1000,
        0,
      ],
    ]);
    expect(await run(brk)).toEqual([
      [
        'BRK.B',
        1,
        1,
        at('2026-12-28T15:00:00Z'),
        at('2026-12-28T15:00:00Z'),
        0,
        0,
        1,
        1,
        1,
        0,
        0,
        412.5,
        412.5,
        412.5,
        412.5,
        0,
      ],
    ]);
  });
});

describe('a sampled table', () => {
  it('reads each one-minute window, its end excluded', async () => {
    const [first, second, third, fourth] = CASES.sampled ?? [];

    expect(await run(first)).toEqual([
      [
        'SPY',
        2,
        2,
        at('2026-12-28T14:45:00Z'),
        at('2026-12-28T14:45:59Z'),
        0,
        0,
        2,
        2,
        2,
        0,
        1,
        -0.25,
        0.5,
        0.25,
        0.75,
        0,
      ],
    ]);
    expect((await run(second)).map((row) => row.slice(0, 3))).toEqual([
      ['SPY', 1, 1],
    ]);
    expect(await run(third)).toEqual([]);
    expect((await run(fourth)).map((row) => row.slice(0, 3))).toEqual([
      ['QQQ', 1, 1],
    ]);
  });
});

describe('an array column', () => {
  it('reads the other columns by row', async () => {
    const [main] = CASES.array ?? [];
    const rows = await run(main);

    expect(
      rows.map((row) => [row[0], row[1], row[2], row[7], row[8]]).sort(),
    ).toEqual([
      ['QQQ', 2, 2, 2, 2],
      ['SPX', 4, 4, 4, 4],
      ['SPY', 3, 3, 3, 3],
    ]);
  });

  // label, items, moments, first, last, wrong, outside, then the items' count,
  // zero, negative, low, high, sum, sum of abs and moments all zero. An empty
  // or NULL array is one empty item.
  const itemsOfSpx = [
    'SPX',
    9,
    4,
    at('2026-12-28T15:00:00Z'),
    at('2026-12-28T15:30:00Z'),
    0,
    0,
    5,
    4,
    0,
    0,
    1,
    1,
    1,
    1,
  ];
  const itemsOfSpy = [
    'SPY',
    4,
    3,
    at('2026-12-28T15:00:00Z'),
    at('2026-12-28T15:20:00Z'),
    0,
    0,
    2,
    0,
    1,
    -3,
    2,
    -1,
    5,
    0,
  ];

  it('reads the array item by item: NaN, NULL and Infinity are empty', async () => {
    const [, array] = CASES.array ?? [];
    const rows = await run(array);
    rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));

    expect(rows).toEqual([
      // Only empty and NULL arrays: every item is empty.
      [
        'QQQ',
        2,
        2,
        at('2026-12-28T15:00:00Z'),
        at('2026-12-28T15:10:00Z'),
        0,
        0,
        0,
        0,
        0,
        null,
        null,
        null,
        null,
        0,
      ],
      itemsOfSpx,
      itemsOfSpy,
    ]);
  });

  it('parses with a where and a ticker condition, one ticker at a time', async () => {
    const [walk, , spx, , spy] = CASES.array_walked ?? [];

    expect((await run(walk)).map((row) => row[0])).toEqual(['SPX', 'SPY']);
    expect(await run(spx)).toEqual([itemsOfSpx]);
    expect(await run(spy)).toEqual([itemsOfSpy]);
  });
});

describe('the column list', () => {
  it('holds the public base tables and no view, with the types the kinds come from', async () => {
    const [statement] = CASES.columns ?? [];
    const rows = await run(statement);

    expect(rows.map((row) => row[0])).not.toContain('made_up_view');
    expect(rows.filter((row) => row[0] === 'made_up_array')).toEqual([
      ['made_up_array', 'ticker', 'text', 'text'],
      [
        'made_up_array',
        'snapshot_ts',
        'timestamp with time zone',
        'timestamptz',
      ],
      ['made_up_array', 'gamma', 'ARRAY', '_float4'],
    ]);
    expect(rows).toContainEqual(['made_up_plain', 'flag', 'boolean', 'bool']);
    expect(rows).toContainEqual([
      'made_up_plain',
      'value',
      'numeric',
      'numeric',
    ]);
  });
});

describe('the two named rules', () => {
  it('counts the shared minutes and the commonest ratio per index', async () => {
    const [statement] = CASES.etf_ratio ?? [];
    const rows = await run(statement);

    expect(rows.sort()).toEqual([
      ['NDX', 2, 1],
      ['SPX', 3, 2],
    ]);
  });

  it('lists the traded tickers of the windows and the fired ones of the day', async () => {
    const [statement] = CASES.pairs ?? [];
    const rows = await run(statement);

    expect(rows.map((row) => row.join(' ')).sort()).toEqual([
      'lottery SPY',
      'silent_boom QQQ',
      'traded QQQ',
      'traded SPY',
    ]);
  });
});
