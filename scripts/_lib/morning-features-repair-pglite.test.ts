// @vitest-environment node

/**
 * REAL-SQL test for the morning-features repair
 * (scripts/repair-morning-features.ts -> ./morning-features-repair.ts).
 *
 * morning-features-repair.test.ts covers the pure plan. This runs every read
 * and write on pglite (Postgres in WASM). `training_features` is the real table
 * (migration #9) with `pcr_open` from #26 and the 23 columns of #214, so the
 * column types are the production ones. The source tables are stubs that carry
 * the real column types of the columns the readers use. One module boundary is
 * replaced: `getDb()` returns a neon-shaped client over pglite (tagged
 * template, `query` and `transaction`), whose `transaction` runs its queries in
 * one pglite transaction, so a rolled-back transaction is really rolled back.
 * No database or network is reached; the plan and backup files go to a temp
 * directory.
 *
 * The world (CT is UTC-6 in November; the 10:00 CT cut is 16:00Z):
 *
 *   2026-11-18 (D0)  stale pcr_open; no readings; 7 settlements before it
 *   2026-11-24 (D1)  stale pcr_open 1.2345 and a 20-digit charm_slope_10ct;
 *                    its only readings come after the cut
 *   2026-11-25 (D2)  everything: 40 readings by the cut (1 and 2 alternating)
 *                    and 5 after it; four strike snapshots (08:25 CT, 09:00 CT,
 *                    09:55 CT and 10:00 CT), of which 09:55 CT is the pick; SPY
 *                    prints at 08:31 and 09:31 CT, one at 10:30 CT (after the
 *                    cut) and a QQQ one; a full session of SPX and SPY candles
 *                    and a pre-market one, an NDX and a QQQ candle; snapshots
 *                    of another expiry and of NDX, which are decoys; vix 16.40
 *                    and spx_open 5995.00
 *   2026-11-27 (D3)  the Friday after Thanksgiving: 10 readings, no strikes,
 *                    prints or candles. Its previous trading day is 11-25. A
 *                    vol_realized row dated 11-26 (a holiday) is a decoy
 *
 * The settlements run 2026-11-09 to 11-25 (13 trading days); the expected vols
 * are computed from them by hand-written arithmetic (see D2_AFTER).
 */

import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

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

import { applyMigration } from '../../api/__tests__/pglite-migrations.js';

const holder = vi.hoisted(() => ({ sql: null as unknown }));
const { getDbSpy } = vi.hoisted(() => ({ getDbSpy: vi.fn() }));

vi.mock('../../api/_lib/db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/_lib/db.js')>()),
  getDb: () => {
    getDbSpy();
    return holder.sql;
  },
}));

import { databaseOf } from './db-host.js';
import {
  COLUMNS,
  WRITE_CHUNK,
  exitCodeOf,
  formatApplyReport,
  formatReport,
  formatUndoReport,
  parseArgs,
  readSources,
  runRepair,
  runUndo,
  type DaySources,
  type RepairPlan,
  type RunOptions,
  type Values,
} from './morning-features-repair.js';
import { exitCodeOfUndo } from './repair-files.js';

const DATABASE_URL = 'postgres://owner:pw-secret@ep-test.neon.tech/neondb';
const DATABASE = 'ep-test.neon.tech/neondb';
const OTHER_DATABASE = 'ep-other.neon.tech/neondb';

const D0 = '2026-11-18';
const D1 = '2026-11-24';
const D2 = '2026-11-25';
const D3 = '2026-11-27';
const ALL_DATES = [D0, D1, D2, D3];

/** A query a hook may run: inside the transaction when the statement is in one. */
type Query = (text: string, params?: unknown[]) => Promise<unknown>;
interface LazyQuery {
  text: string;
  params: unknown[];
}
interface Hook {
  match: RegExp;
  /** Runs just before the nth statement the pattern matches. */
  nth: number;
  seen: number;
  run: (query: Query) => Promise<void>;
}

let db: PGlite;
let dir: string;
const env = { ...process.env };
/** Rejects a statement by its SQL text and call number. */
let failWhen: ((text: string, n: number) => Error | null) | null = null;
let hooks: Hook[] = [];
const statements: string[] = [];
/** The date count of each UPDATE, from its dates array. */
const updateSizes: number[] = [];
/** How many queries each `transaction` call held. */
const transactionSizes: number[] = [];

/** Run `run` just before the nth statement whose text matches. */
function onStatement(
  match: RegExp,
  run: (query: Query) => Promise<void>,
  nth = 1,
): void {
  hooks.push({ match, nth, seen: 0, run });
}

beforeAll(async () => {
  db = await PGlite.create();
  await applyMigration(db, 9);
  await applyMigration(db, 26);
  // #214 bounds its lock wait with SET LOCAL, which needs a transaction.
  await db.exec('BEGIN');
  await applyMigration(db, 214);
  await db.exec('COMMIT');
  await db.exec(`
    CREATE TABLE outcomes (
      id SERIAL PRIMARY KEY, date DATE NOT NULL UNIQUE, settlement DECIMAL(10,2));
    CREATE TABLE vol_realized (
      id SERIAL PRIMARY KEY, date DATE NOT NULL UNIQUE, iv_rank DECIMAL(6,2));
    CREATE TABLE flow_ratio_monitor (
      id SERIAL PRIMARY KEY, date DATE NOT NULL, timestamp TIMESTAMPTZ NOT NULL,
      ratio DECIMAL(8,4), UNIQUE (date, timestamp));
    CREATE TABLE strike_exposures (
      id SERIAL PRIMARY KEY, date DATE NOT NULL, timestamp TIMESTAMPTZ NOT NULL,
      ticker TEXT NOT NULL DEFAULT 'SPX', expiry DATE, strike DECIMAL(10,2) NOT NULL,
      price DECIMAL(10,2), call_gamma_oi DECIMAL(20,4), put_gamma_oi DECIMAL(20,4),
      call_charm_oi DECIMAL(20,4), put_charm_oi DECIMAL(20,4));
    CREATE TABLE dark_pool_prints (
      id BIGSERIAL PRIMARY KEY, date DATE NOT NULL, symbol TEXT NOT NULL,
      executed_at TIMESTAMPTZ NOT NULL, price NUMERIC(12,4) NOT NULL,
      size INTEGER NOT NULL, premium NUMERIC(18,2) NOT NULL,
      ingested_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE index_candles_1m (
      id SERIAL PRIMARY KEY, date DATE NOT NULL, timestamp TIMESTAMPTZ NOT NULL,
      close NUMERIC NOT NULL, market_time TEXT NOT NULL,
      symbol TEXT NOT NULL DEFAULT 'SPX', UNIQUE (symbol, date, timestamp));
    CREATE TABLE etf_candles_1m (
      id BIGSERIAL PRIMARY KEY, ticker TEXT NOT NULL, timestamp TIMESTAMPTZ NOT NULL,
      close NUMERIC NOT NULL, UNIQUE (ticker, timestamp));
  `);

  const check = (text: string): void => {
    statements.push(text);
    const error = failWhen?.(text, statements.length) ?? null;
    if (error) throw error;
  };
  const trigger = async (text: string, query: Query): Promise<void> => {
    for (const hook of hooks) {
      if (!hook.match.test(text)) continue;
      hook.seen += 1;
      if (hook.seen === hook.nth) await hook.run(query);
    }
  };
  const run = async (text: string, params: unknown[]): Promise<unknown[]> => {
    check(text);
    await trigger(text, (t, p) => db.query(t, p));
    return (await db.query(text, params)).rows;
  };
  const txn = {
    query: (text: string, params: unknown[] = []): LazyQuery => ({
      text,
      params,
    }),
  };
  holder.sql = Object.assign(
    (strings: TemplateStringsArray, ...params: unknown[]) =>
      run(
        strings.reduce((acc, part, i) => `${acc}$${i}${part}`),
        params,
      ),
    {
      query: (text: string, params: unknown[] = []) => run(text, params),
      transaction: (
        queries: LazyQuery[] | ((t: typeof txn) => LazyQuery[]),
      ) => {
        const list = typeof queries === 'function' ? queries(txn) : queries;
        transactionSizes.push(list.length);
        return db.transaction(async (tx) => {
          const results: unknown[][] = [];
          for (const q of list) {
            check(q.text);
            if (/UPDATE training_features/.test(q.text)) {
              updateSizes.push((q.params[0] as unknown[]).length);
            }
            await trigger(q.text, (t, p) => tx.query(t, p));
            results.push((await tx.query(q.text, q.params)).rows);
          }
          return results;
        });
      },
    },
  );
}, 120_000);

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec(`
    TRUNCATE training_features, outcomes, vol_realized, flow_ratio_monitor,
      strike_exposures, dark_pool_prints, index_candles_1m, etf_candles_1m
      RESTART IDENTITY`);
  await db.exec('RESET TimeZone');
  dir = mkdtempSync(join(tmpdir(), 'morning-features-repair-pglite-'));
  process.env.DATABASE_URL = DATABASE_URL;
  failWhen = null;
  hooks = [];
  statements.length = 0;
  updateSizes.length = 0;
  transactionSizes.length = 0;
  getDbSpy.mockClear();
});

afterEach(() => {
  process.env = { ...env };
  rmSync(dir, { recursive: true, force: true });
});

// ── The world ───────────────────────────────────────────────────────────────

const SETTLEMENTS: Record<string, string> = {
  '2026-11-09': '5900.00',
  '2026-11-10': '5910.00',
  '2026-11-11': '5895.00',
  '2026-11-12': '5920.00',
  '2026-11-13': '5935.00',
  '2026-11-16': '5925.00',
  '2026-11-17': '5950.00',
  '2026-11-18': '5940.00',
  '2026-11-19': '5960.00',
  '2026-11-20': '5955.00',
  '2026-11-23': '5970.00',
  '2026-11-24': '5985.00',
  '2026-11-25': '6010.00',
};

async function insertTf(
  date: string,
  values: Record<string, string | null>,
): Promise<void> {
  const names = Object.keys(values);
  const columns = ['date', ...names].join(', ');
  const marks = ['$1::date', ...names.map((_, i) => `$${i + 2}`)].join(', ');
  await db.query(
    `INSERT INTO training_features (${columns}) VALUES (${marks})`,
    [date, ...names.map((n) => values[n])],
  );
}

/** The count and the newest timestamp of the SPX/NDX candle table, as text. */
async function candleShape() {
  const { rows } = await db.query<{ n: string; newest: string }>(
    `SELECT count(*)::text AS n, max(timestamp)::text AS newest FROM index_candles_1m`,
  );
  return rows[0];
}

/** `count` readings a minute apart from `from`, alternating `base` and `base + 1`. */
async function insertReadings(
  date: string,
  from: string,
  count: number,
): Promise<void> {
  await db.query(
    `INSERT INTO flow_ratio_monitor (date, timestamp, ratio)
     SELECT $1::date, $2::timestamptz + i * interval '1 minute', 1 + i % 2
       FROM generate_series(0, $3::int - 1) AS i`,
    [date, from, count],
  );
}

/**
 * One strike snapshot of five strikes, one with a large gamma. The strikes go in
 * from the highest down, so a read that does not order them shows.
 */
async function insertLadder(
  date: string,
  stamp: string,
  spikeStrike: number,
  charmBase: number,
): Promise<void> {
  await db.query(
    `INSERT INTO strike_exposures
       (date, timestamp, ticker, expiry, strike, price,
        call_gamma_oi, put_gamma_oi, call_charm_oi, put_charm_oi)
     SELECT $1::date, $2::timestamptz, 'SPX', $1::date, s, 6000,
            CASE WHEN s = $3::int THEN 1000000 ELSE 0 END, 0,
            $4::int + (s - 5990) * 2, 0
       FROM unnest(ARRAY[6010, 6005, 6000, 5995, 5990]) AS s`,
    [date, stamp, spikeStrike, charmBase],
  );
}

/** A full cash session of SPX (6000) and SPY (600) bars, and one pre-market bar of each. */
async function insertCandles(date: string): Promise<void> {
  await db.query(
    `INSERT INTO index_candles_1m (date, timestamp, close, market_time, symbol)
     SELECT $1::date, ts, 6000, 'r', 'SPX'
       FROM generate_series($2::timestamptz, $3::timestamptz, interval '1 minute') AS ts`,
    [date, `${date}T14:30:00Z`, `${date}T20:59:00Z`],
  );
  await db.query(
    `INSERT INTO etf_candles_1m (ticker, timestamp, close)
     SELECT 'SPY', ts, 600
       FROM generate_series($1::timestamptz, $2::timestamptz, interval '1 minute') AS ts`,
    [`${date}T14:30:00Z`, `${date}T20:59:00Z`],
  );
  await db.query(
    `INSERT INTO index_candles_1m (date, timestamp, close, market_time, symbol)
     VALUES ($1::date, $2::timestamptz, 5999, 'pr', 'SPX')`,
    [date, `${date}T13:00:00Z`],
  );
  await db.query(
    `INSERT INTO etf_candles_1m (ticker, timestamp, close)
     VALUES ('SPY', $1::timestamptz, 599)`,
    [`${date}T13:00:00Z`],
  );
}

async function seedWorld(): Promise<void> {
  await db.query(
    `INSERT INTO outcomes (date, settlement)
     SELECT d::date, s::numeric FROM unnest($1::text[], $2::text[]) AS t(d, s)`,
    [Object.keys(SETTLEMENTS), Object.values(SETTLEMENTS)],
  );
  await db.query(
    `INSERT INTO vol_realized (date, iv_rank)
     VALUES ('2026-11-24', 37.25), ('2026-11-25', 41.25), ('2026-11-26', 99.00)`,
  );

  // Not in date order, so a read that does not order them shows.
  await insertTf(D3, {
    vix: '14.00',
    feature_completeness: '0.70',
  });
  await insertTf(D1, {
    vix: '15.00',
    spx_open: '5990.00',
    feature_completeness: '0.85',
    pcr_open: '1.2345',
    charm_slope_10ct: '1234567890123456.1235',
  });
  await insertTf(D2, {
    vix: '16.40',
    spx_open: '5995.00',
    feature_completeness: '0.85',
    pcr_open: '1.0000',
  });
  await insertTf(D0, {
    vix: '15.00',
    spx_open: '5990.00',
    feature_completeness: '0.90',
    pcr_open: '3.3333',
  });

  await insertReadings(D1, `${D1}T16:05:00Z`, 5);
  await insertReadings(D2, `${D2}T14:30:00Z`, 40);
  await insertReadings(D2, `${D2}T16:05:00Z`, 5);
  await insertReadings(D3, `${D3}T14:30:00Z`, 10);

  await insertLadder(D2, `${D2}T14:25:00Z`, 5990, 100);
  await insertLadder(D2, `${D2}T15:00:00Z`, 5990, 100);
  await insertLadder(D2, `${D2}T15:55:00Z`, 6010, 10);
  await insertLadder(D2, `${D2}T16:00:00Z`, 5990, 100);
  // Snapshots the build does not read: another expiry, another ticker. Either
  // would be the latest stamp before the cut.
  await db.query(
    `INSERT INTO strike_exposures (date, timestamp, ticker, expiry, strike, price)
     VALUES ('${D2}', '${D2}T15:58:00Z', 'SPX', '2026-11-28', 6000, 6000),
            ('${D2}', '${D2}T15:59:00Z', 'NDX', '${D2}', 21000, 21000),
            ('${D2}', '${D2}T15:55:00Z', 'SPX', '2026-11-28', 6000, 6000),
            ('${D2}', '${D2}T15:55:00Z', 'NDX', '${D2}', 21000, 21000)`,
  );

  await insertCandles(D2);
  // Candles of other symbols in the window, which no md5 may read.
  await db.query(
    `INSERT INTO index_candles_1m (date, timestamp, close, market_time, symbol)
     VALUES ('${D2}', '${D2}T15:21:00Z', 21000, 'r', 'NDX')`,
  );
  await db.query(
    `INSERT INTO etf_candles_1m (ticker, timestamp, close)
     VALUES ('QQQ', '${D2}T15:21:00Z', 500)`,
  );
  await db.query(
    `INSERT INTO dark_pool_prints (date, symbol, executed_at, price, size, premium)
     VALUES ('${D2}', 'SPY', '${D2}T14:31:30Z', 599.00, 100, 2000000.00),
            ('${D2}', 'SPY', '${D2}T15:31:10Z', 600.10, 200, 1000000.00),
            ('${D2}', 'SPY', '${D2}T16:30:00Z', 600.00, 300, 5000000.00),
            ('${D2}', 'QQQ', '${D2}T14:40:00Z', 500.00, 50, 9000000.00)`,
  );
}

/** What the plan writes to D2, by hand (see the header for the inputs). */
const D2_AFTER: Values = {
  // 40 readings by the cut, alternating 1 and 2; every 5th step is 1 apart.
  pcr_open: '1.0000',
  pcr_max_10ct: '2.0000',
  pcr_min_10ct: '1.0000',
  pcr_range_10ct: '1.0000',
  pcr_spike_count_10ct: '35',
  // The 09:55 CT ladder, spot 6000: gamma 1e6 at 6010 only; charm 10..50.
  charm_slope_10ct: '30.0000',
  gamma_wall_above_dist_10ct: '10.00',
  gamma_wall_below_dist_10ct: null,
  neg_gamma_nearest_dist_10ct: null,
  gamma_asymmetry_10ct: null,
  charm_max_pos_dist_10ct: '10.00',
  charm_max_neg_dist_10ct: '-10.00',
  charm_pattern_10ct: 'all_positive',
  // Settlements 11-09..11-24 (not 11-25's own), newest first.
  prev_day_realized_vol_5d: '3.600623',
  prev_day_realized_vol_10d: '4.196647',
  rv_iv_ratio_10ct: '0.2196',
  // Levels 5990 (2,000,000) and 6001 (1,000,000) by the cut, spx_open 5995.
  dp_total_premium_10ct: '3000000.00',
  dp_cluster_count_10ct: '2',
  dp_top_cluster_dist_10ct: '-5.00',
  dp_support_premium_10ct: '2000000.00',
  dp_resistance_premium_10ct: '1000000.00',
  dp_support_resistance_ratio_10ct: '2.0000',
  dp_concentration_10ct: '0.6667',
  // The previous trading day of 11-25 is 11-24.
  prev_day_iv_rank: '37.25',
};

const D2_UNCHANGED = new Set([
  'pcr_open',
  'gamma_wall_below_dist_10ct',
  'neg_gamma_nearest_dist_10ct',
  'gamma_asymmetry_10ct',
]);

/** Every ordering of `items`. */
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

/** The stored table: date -> the 24 columns as text. */
async function table(): Promise<Record<string, Values>> {
  const casts = COLUMNS.map((c) => `${c.name}::text AS ${c.name}`).join(', ');
  const { rows } = await db.query<Record<string, string | null>>(
    `SELECT to_char(date, 'YYYY-MM-DD') AS date, ${casts}
       FROM training_features ORDER BY date`,
  );
  return Object.fromEntries(
    rows.map((r) => [
      r.date as string,
      Object.fromEntries(COLUMNS.map((c) => [c.name, r[c.name] ?? null])),
    ]),
  );
}

/** The two stored inputs of a date's values, as text. */
async function inputsOf(date: string) {
  const { rows } = await db.query<{ vix: string; spx_open: string }>(
    `SELECT vix::text AS vix, spx_open::text AS spx_open
       FROM training_features WHERE date = $1::date`,
    [date],
  );
  return rows[0];
}

/** The table with each planned date's new values. */
function overlay(
  stored: Record<string, Values>,
  plan: RepairPlan,
): Record<string, Values> {
  return {
    ...stored,
    ...Object.fromEntries(plan.dates.map((d) => [d.date, d.after])),
  };
}

function options(over: Partial<RunOptions> = {}): RunOptions {
  return {
    date: null,
    since: null,
    until: null,
    apply: false,
    planFile: null,
    all: false,
    backupDir: dir,
    ...over,
  };
}

/** A dry run: its plan file, and the result. */
async function dryRun(over: Partial<RunOptions> = {}) {
  const result = await runRepair(options(over));
  return { result, planFile: result.planFile as string };
}

const files = (prefix: string): string[] =>
  readdirSync(dir).filter((f) => f.startsWith(prefix));

const planOf = (result: { plan: RepairPlan }, date: string) => {
  const found = result.plan.dates.find((d) => d.date === date);
  if (found == null) throw new Error(`${date} is not in the plan`);
  return found;
};

// ── The schema ──────────────────────────────────────────────────────────────

describe('the columns', () => {
  it('declares each of the 24 with the type its catalog column has, pcr_open as numeric(8,4)', async () => {
    const { rows } = await db.query<{ name: string; type: string }>(
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
         FROM pg_attribute a
        WHERE a.attrelid = 'training_features'::regclass
          AND a.attname = ANY($1::text[])`,
      [COLUMNS.map((c) => c.name)],
    );
    const catalog = Object.fromEntries(rows.map((r) => [r.name, r.type]));

    expect(catalog.pcr_open).toBe('numeric(8,4)');
    expect(Object.keys(catalog)).toHaveLength(24);
    for (const column of COLUMNS) {
      const expected =
        typeof column.type === 'string'
          ? column.type
          : `numeric(${column.type[0]},${column.type[1]})`;
      expect([column.name, catalog[column.name]]).toEqual([
        column.name,
        expected,
      ]);
    }
  });
});

// ── Reading the sources ─────────────────────────────────────────────────────

describe('readSources', () => {
  const scope = (date: string) => ({ date, since: null, until: null });

  it('reads one date as the build reads it, with the pin inputs', async () => {
    await seedWorld();

    const { dates, sources } = await readSources(
      holder.sql as never,
      scope(D2),
    );

    expect(dates).toEqual([D2]);
    const day = sources.days.get(D2);
    expect(day).toBeDefined();
    expect(day?.stored.pcr_open).toBe('1.0000');
    expect(day?.stored.pcr_max_10ct).toBeNull();
    expect(day).toMatchObject({
      vix: '16.40',
      spxOpen: '5995.00',
      featureCompleteness: 0.85,
      darkPoolDayComplete: true,
      darkPoolPrints: 3,
    });
    expect(day?.ratioRows).toHaveLength(45);
    expect(day?.strikeStamps.map((s) => new Date(s).toISOString())).toEqual([
      `${D2}T14:25:00.000Z`,
      `${D2}T15:00:00.000Z`,
      `${D2}T15:55:00.000Z`,
      `${D2}T16:00:00.000Z`,
    ]);
    expect(day?.darkPoolLevels.levels.map((l) => l.level)).toEqual([
      5990, 6001,
    ]);
    expect(new Date(day?.darkPoolMaxExecutedAt as Date).toISOString()).toBe(
      `${D2}T16:30:00.000Z`,
    );
    expect(day?.spxCandlesMd5).toMatch(/^[0-9a-f]{32}$/);
    expect(day?.spyCandlesMd5).toMatch(/^[0-9a-f]{32}$/);
    // Every settlement and every vol_realized row, each with its own date.
    expect(sources.settlements).toHaveLength(13);
    expect(sources.settlements[0]).toEqual({
      date: '2026-11-09',
      settlement: 5900,
    });
    expect(sources.volRealized.map((r) => r.date)).toEqual([
      '2026-11-24',
      '2026-11-25',
      '2026-11-26',
    ]);
  });

  it('takes the strike snapshot from 08:30 CT up to before 10:00 CT, and sets strikeRowsStamp from the pick', async () => {
    await seedWorld();

    const { sources } = await readSources(holder.sql as never, scope(D2));

    const day = sources.days.get(D2);
    expect(new Date(day?.strikeRowsStamp as Date).toISOString()).toBe(
      `${D2}T15:55:00.000Z`,
    );
    // The pick's ladder (gamma at 6010), not a decoy's (gamma at 5990).
    expect(day?.strikeRows.map((r) => r.strike)).toEqual([
      '5990.00',
      '5995.00',
      '6000.00',
      '6005.00',
      '6010.00',
    ]);
    expect(day?.strikeRows.map((r) => r.call_gamma_oi)).toEqual([
      '0.0000',
      '0.0000',
      '0.0000',
      '0.0000',
      '1000000.0000',
    ]);
  });

  it('gives a date with no snapshot a null stamp and no rows, and a date with no candles a null md5', async () => {
    await seedWorld();

    const { sources } = await readSources(holder.sql as never, scope(D3));

    const day = sources.days.get(D3);
    expect(day?.strikeRowsStamp).toBeNull();
    expect(day?.strikeRows).toEqual([]);
    expect(day?.strikeStamps).toEqual([]);
    expect(day?.spxCandlesMd5).toBeNull();
    expect(day?.spyCandlesMd5).toBeNull();
    expect(day?.darkPoolPrints).toBe(0);
    expect(day?.darkPoolMaxExecutedAt).toBeNull();
    expect(day?.darkPoolDayComplete).toBe(false);
    expect(day?.ratioRows).toHaveLength(10);
  });

  it('renders the candle md5 the same under any session TimeZone', async () => {
    await seedWorld();
    const utc = (
      await readSources(holder.sql as never, scope(D2))
    ).sources.days.get(D2);
    await db.exec(`SET TimeZone = 'America/Los_Angeles'`);

    const la = (
      await readSources(holder.sql as never, scope(D2))
    ).sources.days.get(D2);

    expect(utc?.spxCandlesMd5).toMatch(/^[0-9a-f]{32}$/);
    expect(la?.spxCandlesMd5).toBe(utc?.spxCandlesMd5);
    expect(la?.spyCandlesMd5).toBe(utc?.spyCandlesMd5);
  });

  it('moves the md5 when one close changes under the same count and newest timestamp', async () => {
    await seedWorld();
    const read = async () =>
      (await readSources(holder.sql as never, scope(D2))).sources.days.get(D2);
    const before = await read();
    const shapeBefore = await candleShape();

    await db.query(
      `UPDATE index_candles_1m SET close = 6001 WHERE timestamp = '${D2}T15:20:00Z'`,
    );
    await db.query(
      `UPDATE etf_candles_1m SET close = 601 WHERE timestamp = '${D2}T15:20:00Z'`,
    );
    const after = await read();

    expect(await candleShape()).toEqual(shapeBefore);
    expect(after?.spxCandlesMd5).not.toBe(before?.spxCandlesMd5);
    expect(after?.spyCandlesMd5).not.toBe(before?.spyCandlesMd5);
  });

  it.each([
    {
      table: 'SPX index_candles_1m',
      md5: (day?: DaySources) => day?.spxCandlesMd5,
      change: (stamp: string, close: number) =>
        db.query(
          `UPDATE index_candles_1m SET close = $2 WHERE symbol = 'SPX' AND timestamp = $1::timestamptz`,
          [stamp, close],
        ),
      insert: (stamp: string) =>
        db.query(
          `INSERT INTO index_candles_1m (date, timestamp, close, market_time, symbol)
           VALUES ('${D2}', $1::timestamptz, 5000, 'pr', 'SPX')`,
          [stamp],
        ),
    },
    {
      table: 'SPY etf_candles_1m',
      md5: (day?: DaySources) => day?.spyCandlesMd5,
      change: (stamp: string, close: number) =>
        db.query(
          `UPDATE etf_candles_1m SET close = $2 WHERE ticker = 'SPY' AND timestamp = $1::timestamptz`,
          [stamp, close],
        ),
      insert: (stamp: string) =>
        db.query(
          `INSERT INTO etf_candles_1m (ticker, timestamp, close)
           VALUES ('SPY', $1::timestamptz, 500)`,
          [stamp],
        ),
    },
  ])(
    'puts the cut (10:00 CT) and midnight CT inside the $table md5 window, and the minute after and before outside it',
    async ({ md5, change, insert }) => {
      await seedWorld();
      const read = async () =>
        md5(
          (await readSources(holder.sql as never, scope(D2))).sources.days.get(
            D2,
          ),
        );
      const base = await read();

      await change(`${D2}T16:01:00Z`, 5000); // 10:01 CT: after the cut
      expect(await read()).toBe(base);
      await insert(`${D2}T05:59:00Z`); // 23:59 CT the day before
      expect(await read()).toBe(base);

      await change(`${D2}T16:00:00Z`, 5001);
      const afterCut = await read(); // 10:00 CT: the cut, inclusive
      expect(afterCut).not.toBe(base);
      await insert(`${D2}T06:00:00Z`); // 00:00 CT: midnight, inclusive
      expect(await read()).not.toBe(afterCut);
    },
  );

  it('counts only SPY prints of the date in the pin, and only SPY ones feed the levels', async () => {
    await seedWorld();

    const { sources } = await readSources(holder.sql as never, scope(D2));

    // Three SPY prints, and one QQQ print the pin must not count.
    expect(sources.days.get(D2)?.darkPoolPrints).toBe(3);
    expect(sources.days.get(D2)?.darkPoolLevels.levels).toHaveLength(2);
  });

  it('counts the candles of one symbol only: an NDX or a QQQ candle in the window moves neither md5', async () => {
    await seedWorld();
    const read = async () =>
      (await readSources(holder.sql as never, scope(D2))).sources.days.get(D2);
    const before = await read();

    await db.query(
      `UPDATE index_candles_1m SET close = 21001 WHERE symbol = 'NDX'`,
    );
    await db.query(
      `UPDATE etf_candles_1m SET close = 501 WHERE ticker = 'QQQ'`,
    );
    const after = await read();

    expect(after?.spxCandlesMd5).toBe(before?.spxCandlesMd5);
    expect(after?.spyCandlesMd5).toBe(before?.spyCandlesMd5);
  });

  it('gives one md5 however the rows are stored and scanned: rows of one minute are joined in a fixed order', async () => {
    await seedWorld();
    const read = async () =>
      (await readSources(holder.sql as never, scope(D2))).sources.days.get(D2)
        ?.spxCandlesMd5;
    const base = await read();
    // The table is unique on (symbol, date, timestamp), so rows dated the day
    // before and the day after can share a minute with the real candle. A sort
    // on the timestamp alone leaves rows of one minute in an order that depends
    // on the order they reach it in, which differs with the order they were
    // stored in and with the scan that reads them.
    const at = `${D2}T15:20:00Z`;
    const rows: ReadonlyArray<readonly [string, number]> = [
      ['2026-11-24', 6001],
      [D2, 6000],
      ['2026-11-26', 6002],
    ];
    const scans = [
      // An ordered index scan, which meets the rows by date.
      'SET enable_seqscan = off; SET enable_bitmapscan = off',
      // A scan of the heap, which meets them as they were stored.
      'SET enable_indexscan = off; SET enable_indexonlyscan = off; SET enable_bitmapscan = off',
    ];
    const seen = new Set<string | null | undefined>();
    try {
      for (const order of permutations(rows)) {
        await db.query(
          `DELETE FROM index_candles_1m WHERE symbol = 'SPX' AND timestamp = '${at}'`,
        );
        for (const [date, close] of order) {
          await db.query(
            `INSERT INTO index_candles_1m (date, timestamp, close, market_time, symbol)
             VALUES ($1::date, '${at}', $2, 'r', 'SPX')`,
            [date, close],
          );
        }
        for (const scan of scans) {
          await db.exec('RESET ALL');
          await db.exec(scan);
          seen.add(await read());
        }
      }
    } finally {
      await db.exec('RESET ALL');
    }

    // The extra rows are inside the window, and nothing moves the one md5.
    expect(seen.size).toBe(1);
    expect(seen.has(base)).toBe(false);
  });

  it('reads the dates of a scope oldest first, and no other', async () => {
    await seedWorld();
    const all = await readSources(holder.sql as never, {
      date: null,
      since: null,
      until: null,
    });

    const range = await readSources(holder.sql as never, {
      date: null,
      since: D1,
      until: D2,
    });

    expect(all.dates).toEqual(ALL_DATES);
    expect([...all.sources.days.keys()]).toEqual(ALL_DATES);
    expect(range.dates).toEqual([D1, D2]);
  });

  it('reads the stored 20-digit value exactly, as text', async () => {
    await seedWorld();

    const { sources } = await readSources(holder.sql as never, scope(D1));

    expect(sources.days.get(D1)?.stored.charm_slope_10ct).toBe(
      '1234567890123456.1235',
    );
  });
});

// ── A dry run ───────────────────────────────────────────────────────────────

describe('a dry run', () => {
  it('plans the hand-computed values of D2, reads only, and writes only the plan file', async () => {
    await seedWorld();
    const before = await table();

    const { result, planFile } = await dryRun({ date: D2 });

    expect(await table()).toEqual(before);
    expect(result.apply).toBe(false);
    expect(result.database).toBe(DATABASE);
    expect(result.plan.skipped).toEqual([]);
    const d2 = planOf(result, D2);
    expect(d2.after).toEqual(D2_AFTER);
    expect(d2.changed).toEqual(
      COLUMNS.map((c) => c.name).filter((n) => !D2_UNCHANGED.has(n)),
    );
    expect(d2.darkPoolDayComplete).toBe(true);
    expect(d2.newestPriorSettlement).toBe('2026-11-24');
    expect(readdirSync(dir)).toEqual([planFile.split(/[\\/]/).at(-1)]);
    const saved = JSON.parse(readFileSync(planFile, 'utf8'));
    expect(saved.database).toBe(DATABASE);
    expect(saved.scope).toEqual({ date: D2, since: null, until: null });
    expect(saved.rows.map((r: { date: string }) => r.date)).toEqual([D2]);
    expect(saved.rows[0].pin).toMatchObject({
      vix: '16.40',
      spxOpen: '5995.00',
      ratioRows: 45,
      strikeStamp: `${D2}T15:55:00.000Z`,
      strikeRows: 5,
      darkPoolPrints: 3,
      darkPoolMaxExecutedAt: `${D2}T16:30:00.000Z`,
      ivRank: '37.25',
    });
    expect(saved.rows[0].pin.settlements.split(',')).toHaveLength(11);
    expect(
      statements.every((s) => /^\s*(SELECT|WITH)/.test(s)),
      'a dry run only reads',
    ).toBe(true);
    expect(exitCodeOf(result)).toBe(0);
  });

  it('takes the previous day across Thanksgiving: 11-27 reads the 11-25 iv_rank and settlements, not the 11-26 row', async () => {
    await seedWorld();

    const { result } = await dryRun({ date: D3 });

    const d3 = planOf(result, D3);
    expect(d3.after.prev_day_iv_rank).toBe('41.25');
    expect(d3.after.prev_day_realized_vol_5d).toBe('3.027995');
    expect(d3.after.prev_day_realized_vol_10d).toBe('3.830124');
    expect(d3.after.rv_iv_ratio_10ct).toBe('0.2163');
    expect(d3.newestPriorSettlement).toBe('2026-11-25');
    // 10 readings by the cut: pcr_open, and nothing else of the PCR group.
    expect(d3.after.pcr_open).toBe('1.0000');
    expect(d3.after.pcr_max_10ct).toBeNull();
    expect(d3.darkPoolDayComplete).toBe(false);
  });

  it('plans NULL for pcr_open over a stored value when the first reading is after the cut, and for a stored 20-digit value with no snapshot', async () => {
    await seedWorld();

    const { result } = await dryRun({ date: D1 });

    const d1 = planOf(result, D1);
    expect(d1.before.pcr_open).toBe('1.2345');
    expect(d1.after.pcr_open).toBeNull();
    expect(d1.before.charm_slope_10ct).toBe('1234567890123456.1235');
    expect(d1.after.charm_slope_10ct).toBeNull();
    expect(d1.after.prev_day_realized_vol_5d).toBe('4.157812');
    expect(d1.after.prev_day_realized_vol_10d).toBe('4.148398');
    expect(d1.after.rv_iv_ratio_10ct).toBe('0.2772');
    expect(d1.after.prev_day_iv_rank).toBeNull();
    expect(d1.changed).toEqual(
      COLUMNS.map((c) => c.name).filter((n) =>
        [
          'charm_slope_10ct',
          'prev_day_realized_vol_5d',
          'prev_day_realized_vol_10d',
          'rv_iv_ratio_10ct',
          'pcr_open',
        ].includes(n),
      ),
    );
  });

  it('reports the plan, naming the incomplete dark-pool days', async () => {
    await seedWorld();

    const { result } = await dryRun();

    const text = formatReport(result);
    expect(text).toContain('Dates read: 4 (4 planned, 0 skipped)');
    expect(text).toContain(
      'Dark-pool day incomplete, dp_*_10ct written anyway',
    );
    expect(text).toContain(`${D0}, ${D1}, ${D3}`);
    expect(text).toContain('    pcr_open: 1.2345 -> NULL');
    expect(text).toContain('    prev_day_iv_rank: NULL -> 37.25');
  });

  it('says so, and reads nothing else, when there is no training_features row in the range', async () => {
    await seedWorld();

    await expect(dryRun({ date: '2026-11-19' })).rejects.toThrow(
      /no training_features rows in that range/,
    );
    expect(files('dry-run')).toEqual([]);
  });

  it('skips a date whose picked snapshot has no rows, lists it, exits 1, and still writes the plan file', async () => {
    await seedWorld();
    await insertTf('2026-11-20', { vix: '15.00', spx_open: '5990.00' });
    // A stamp with microseconds: a Date keeps milliseconds, so reading the rows
    // for it finds none, as the build's read would.
    await db.query(
      `INSERT INTO strike_exposures (date, timestamp, ticker, expiry, strike, price)
       VALUES ('2026-11-20', '2026-11-20T15:56:00.0005Z', 'SPX', '2026-11-20', 6000, 6000)`,
    );

    const { result, planFile } = await dryRun({
      since: '2026-11-20',
      until: D2,
    });

    expect(result.plan.skipped.map((s) => s.date)).toEqual(['2026-11-20']);
    expect(result.plan.skipped[0]?.reason).toMatch(/has no rows/);
    expect(result.plan.dates.map((d) => d.date)).toEqual([D1, D2]);
    expect(exitCodeOf(result)).toBe(1);
    expect(formatReport(result)).toContain('Skipped dates (1), not planned:');
    expect(
      JSON.parse(readFileSync(planFile, 'utf8')).rows.map(
        (r: { date: string }) => r.date,
      ),
    ).toEqual([D1, D2]);
  });
});

// ── Applying ────────────────────────────────────────────────────────────────

describe('an apply', () => {
  it('goes dry run, apply, apply again, undo: each step exact', async () => {
    await seedWorld();
    const stored = await table();
    const { result: dry, planFile } = await dryRun();
    expect(await table()).toEqual(stored);

    const applied = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    expect(applied.applied).toMatchObject({
      planned: 4,
      written: 4,
      changedSinceRead: [],
    });
    expect(exitCodeOf(applied)).toBe(0);
    expect(await table()).toEqual(overlay(stored, dry.plan));
    expect((await table())[D2]).toEqual({ ...stored[D2], ...D2_AFTER });
    expect(updateSizes).toEqual([4]);
    expect(transactionSizes).toEqual([1]);
    const backups = files('backup-all');
    expect(backups).toHaveLength(1);
    const backup = JSON.parse(
      readFileSync(join(dir, backups[0] as string), 'utf8'),
    );
    expect(backup.database).toBe(DATABASE);
    expect(backup.rows.map((r: { date: string }) => r.date)).toEqual(ALL_DATES);
    expect(backup.rows[1].before).toEqual(stored[D1]);
    expect(formatApplyReport(applied.applied!)).toContain(
      'Wrote 4 of 4 planned dates.',
    );

    // The reviewed plan again: every date it lists already holds its values.
    const again = await runRepair(
      options({ apply: true, planFile, all: true }),
    );
    expect(again.applied).toEqual({
      backupFile: null,
      planned: 0,
      written: 0,
      changedSinceRead: [],
    });
    expect(exitCodeOf(again)).toBe(0);
    // A fresh dry run plans 0 as well.
    const fresh = await dryRun();
    expect(fresh.result.plan.dates.every((d) => d.changed.length === 0)).toBe(
      true,
    );
    expect(JSON.parse(readFileSync(fresh.planFile, 'utf8')).rows).toEqual([]);
    expect(files('backup-all')).toHaveLength(1);

    // The undo restores the stored table exactly, the 20-digit value included.
    const undone = await runUndo({
      file: applied.backupFile as string,
      apply: true,
    });
    expect(undone).toMatchObject({
      rows: 4,
      restored: 4,
      changedSince: [],
      database: DATABASE,
    });
    expect(exitCodeOfUndo(undone)).toBe(0);
    expect(await table()).toEqual(stored);
    expect(formatUndoReport(undone)).toBe('Restored 4 of 4 dates.');
  });

  it('writes one date without --all, only that date', async () => {
    await seedWorld();
    const stored = await table();
    const { planFile } = await dryRun({ date: D2 });

    const result = await runRepair(options({ apply: true, planFile }));

    expect(result.applied).toMatchObject({ planned: 1, written: 1 });
    expect(await table()).toEqual({
      ...stored,
      [D2]: { ...stored[D2], ...D2_AFTER },
    });
    expect(files('backup-2026-11-25')).toHaveLength(1);
  });

  it('applies the plan file’s scope, whatever scope the options carry', async () => {
    await seedWorld();
    const stored = await table();
    const { planFile } = await dryRun({ date: D2 });

    const result = await runRepair(
      options({ apply: true, planFile, date: D3, since: D0, until: D1 }),
    );

    expect(result.scope).toEqual({ date: D2, since: null, until: null });
    expect(result.plan.dates.map((d) => d.date)).toEqual([D2]);
    expect(await table()).toEqual({
      ...stored,
      [D2]: { ...stored[D2], ...D2_AFTER },
    });
  });

  it('refuses a plan of more than one date without --all, before it reads the database', async () => {
    await seedWorld();
    const { planFile } = await dryRun();
    getDbSpy.mockClear();
    const before = await table();

    await expect(runRepair(options({ apply: true, planFile }))).rejects.toThrow(
      /covers more than one date \(all\)\. Apply one date first.*Nothing was written/,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
    expect(await table()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('refuses a range of two dates without --all and takes one date named as a range', async () => {
    await seedWorld();
    const two = await dryRun({ since: D2, until: D3 });
    const one = await dryRun({ since: D2, until: D2 });

    await expect(
      runRepair(options({ apply: true, planFile: two.planFile })),
    ).rejects.toThrow(/covers more than one date \(2026-11-25\.\.2026-11-27\)/);
    const result = await runRepair(
      options({ apply: true, planFile: one.planFile }),
    );

    expect(result.applied).toMatchObject({ planned: 1, written: 1 });
  });

  it('refuses a scope flag together with --plan, and --apply without a plan', () => {
    expect(() =>
      parseArgs(['--plan', 'p.json', '--apply', '--date', D2]),
    ).toThrow(/--plan names its own scope/);
    expect(() => parseArgs(['--plan', 'p.json', '--since', D2])).toThrow(
      /--plan names its own scope/,
    );
    expect(() => parseArgs(['--apply'])).toThrow(
      /Refusing to apply without --plan/,
    );
    expect(() => parseArgs(['--apply', '--all'])).toThrow(
      /Refusing to apply without --plan/,
    );
  });

  it('only checks the plan without --apply, and writes nothing', async () => {
    await seedWorld();
    const { planFile } = await dryRun();
    const before = await table();

    const checked = await runRepair(options({ planFile }));

    expect(checked.apply).toBe(false);
    expect(checked.applied).toBeNull();
    expect(checked.planFile).toBe(planFile);
    expect(await table()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('writes in statements of 500 dates, all in one transaction', async () => {
    await seedMany(WRITE_CHUNK + 1);
    const { planFile } = await dryRun();

    const result = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.applied).toMatchObject({ planned: 501, written: 501 });
    expect(updateSizes).toEqual([500, 1]);
    expect(transactionSizes).toEqual([2]);
    const { rows } = await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM training_features WHERE pcr_open IS NOT NULL',
    );
    expect(rows[0]?.n).toBe(0);
  });
});

/** `count` consecutive calendar dates from 2025-03-03. */
function manyDates(count: number): string[] {
  return Array.from({ length: count }, (_, i) =>
    new Date(Date.UTC(2025, 2, 3 + i)).toISOString().slice(0, 10),
  );
}

/** `count` dates holding a stale pcr_open that a plan with no readings clears. */
async function seedMany(count: number): Promise<void> {
  await db.query(
    `INSERT INTO training_features (date, pcr_open)
     SELECT d::date, 1.0 FROM unnest($1::text[]) AS d`,
    [manyDates(count)],
  );
}

// ── The guards ──────────────────────────────────────────────────────────────

describe('what an apply refuses, and what it leaves alone', () => {
  it('refuses when a stored date has changed since the dry run, and writes nothing', async () => {
    await seedWorld();
    const { planFile } = await dryRun({ date: D2 });
    await db.query(
      `UPDATE training_features SET pcr_max_10ct = 9.9999 WHERE date = '${D2}'`,
    );
    const before = await table();

    await expect(runRepair(options({ apply: true, planFile }))).rejects.toThrow(
      /A fresh plan is not the plan in .*\n {2}2026-11-25: the stored values changed since the dry run \(pcr_max_10ct NULL then, 9\.9999 now\)/,
    );

    expect(await table()).toEqual(before);
    expect(files('backup')).toEqual([]);
  });

  it('writes no date that changes between the read and the write, and says so', async () => {
    await seedWorld();
    const stored = await table();
    const { result: dry, planFile } = await dryRun();
    onStatement(/UPDATE training_features/, async (query) => {
      await query(
        `UPDATE training_features SET pcr_max_10ct = 9.9999 WHERE date = '${D2}'`,
      );
    });

    const result = await runRepair(
      options({ apply: true, planFile, all: true }),
    );

    expect(result.applied).toMatchObject({
      planned: 4,
      written: 3,
      changedSinceRead: [D2],
    });
    expect(exitCodeOf(result)).toBe(1);
    expect(formatApplyReport(result.applied!)).toContain(
      `Changed since the read, not written (1): ${D2}`,
    );
    const after = await table();
    expect(after[D2]).toEqual({ ...stored[D2], pcr_max_10ct: '9.9999' });
    expect(after[D3]).toEqual(overlay(stored, dry.plan)[D3]);
  });

  // The guard is every one of the 24 columns, not the first few: a change to
  // any single one between the read and the write keeps the date unwritten.
  it.each(COLUMNS.map((c) => c.name))(
    'writes no date whose %s changes between the read and the write',
    async (name) => {
      const column = COLUMNS.find((c) => c.name === name);
      if (column == null) throw new Error(`no column ${name}`);
      const text = column.type === 'text';
      const literal = text ? `'changed'` : '2';
      const stored2 = text
        ? 'changed'
        : typeof column.type === 'string'
          ? '2'
          : (2).toFixed(column.type[1]);
      await seedWorld();
      const stored = await table();
      const { planFile } = await dryRun({ date: D2 });
      onStatement(/UPDATE training_features/, async (query) => {
        await query(
          `UPDATE training_features SET ${name} = ${literal} WHERE date = '${D2}'`,
        );
      });

      const result = await runRepair(options({ apply: true, planFile }));

      expect(result.applied).toMatchObject({
        planned: 1,
        written: 0,
        changedSinceRead: [D2],
      });
      expect(exitCodeOf(result)).toBe(1);
      // Nothing else of the date was written.
      expect((await table())[D2]).toEqual({ ...stored[D2], [name]: stored2 });
    },
  );

  // vix and spx_open are inputs of the values, read from the same row: a change
  // to either between the read and the write also keeps the date unwritten. The
  // write itself never touches them.
  it.each([
    ['vix', '17.00'],
    ['spx_open', '5996.00'],
  ])(
    'writes no date whose input %s changes between the read and the write, and says so',
    async (name, value) => {
      await seedWorld();
      const stored = await table();
      const { planFile } = await dryRun({ date: D2 });
      onStatement(/UPDATE training_features/, async (query) => {
        await query(
          `UPDATE training_features SET ${name} = ${value} WHERE date = '${D2}'`,
        );
      });

      const result = await runRepair(options({ apply: true, planFile }));

      expect(result.applied).toMatchObject({
        planned: 1,
        written: 0,
        changedSinceRead: [D2],
      });
      expect(exitCodeOf(result)).toBe(1);
      expect(formatApplyReport(result.applied!)).toContain(
        `Changed since the read, not written (1): ${D2}`,
      );
      expect((await table())[D2]).toEqual(stored[D2]);
      expect(await inputsOf(D2)).toMatchObject({ [name]: value });
    },
  );

  it('leaves vix and spx_open as they were when it writes a date', async () => {
    await seedWorld();
    const inputs = await inputsOf(D2);
    const { planFile } = await dryRun({ date: D2 });

    const result = await runRepair(options({ apply: true, planFile }));

    expect(result.applied).toMatchObject({ planned: 1, written: 1 });
    expect(await inputsOf(D2)).toEqual(inputs);
  });

  it('refuses a plan made over another database, naming only the one the file recorded', async () => {
    await seedWorld();
    const { planFile } = await dryRun({ date: D2 });
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    writeFileSync(
      planFile,
      JSON.stringify({ ...plan, database: OTHER_DATABASE }),
    );
    getDbSpy.mockClear();

    const attempt = runRepair(options({ apply: true, planFile }));

    await expect(attempt).rejects.toThrow(
      `was written for the database ${OTHER_DATABASE}, and DATABASE_URL names a different database`,
    );
    await expect(attempt).rejects.not.toThrow(/ep-test|pw-secret|owner/);
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses a plan that records no usable database, and a dry run when DATABASE_URL names none', async () => {
    await seedWorld();
    const { planFile } = await dryRun({ date: D2 });
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    writeFileSync(
      planFile,
      JSON.stringify({
        ...plan,
        database: '(DATABASE_URL missing or not a URL)',
      }),
    );
    getDbSpy.mockClear();

    await expect(runRepair(options({ apply: true, planFile }))).rejects.toThrow(
      /records no usable database name/,
    );

    delete process.env.DATABASE_URL;
    await expect(dryRun()).rejects.toThrow(
      'DATABASE_URL is missing or is not a usable database URL. Nothing was read or written.',
    );
    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses to apply without a plan, and a plan file that is not one', async () => {
    await expect(runRepair(options({ apply: true }))).rejects.toThrow(
      /Refusing to apply without --plan/,
    );
    const bogus = join(dir, 'bogus.json');
    writeFileSync(bogus, '{"rows":[]}');

    await expect(runRepair(options({ planFile: bogus }))).rejects.toThrow(
      /is not a dry-run plan this script wrote/,
    );
  });

  it('refuses a plan file whose pin is missing a field', async () => {
    await seedWorld();
    const { planFile } = await dryRun({ date: D2 });
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    delete plan.rows[0].pin.spyCandlesMd5;
    writeFileSync(planFile, JSON.stringify(plan));

    await expect(runRepair(options({ apply: true, planFile }))).rejects.toThrow(
      /is not a dry-run plan this script wrote/,
    );
  });

  it('refuses to write over an existing backup, before it writes to the database', async () => {
    await seedWorld();
    const { planFile } = await dryRun({ date: D2 });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
    try {
      writeFileSync(
        join(dir, 'backup-2026-11-25-2026-12-02T12-00-00.000Z.json'),
        'earlier run',
      );
      const before = await table();

      await expect(
        runRepair(options({ apply: true, planFile })),
      ).rejects.toThrow(
        /Refusing to overwrite .*backup-2026-11-25-.*Nothing was written to the database/,
      );

      expect(await table()).toEqual(before);
      expect(
        readFileSync(
          join(dir, 'backup-2026-11-25-2026-12-02T12-00-00.000Z.json'),
          'utf8',
        ),
      ).toBe('earlier run');
    } finally {
      vi.useRealTimers();
    }
  });
});

// A source changed after the dry run: each changed input is its own pin field,
// and the apply refuses before it writes. `only` marks a change that leaves the
// values as they were, so the pin alone refuses.
const SOURCE_CHANGES: Array<{
  label: string;
  change: string;
  pin: RegExp;
  only: boolean;
}> = [
  {
    label: 'a print after the cut, older than the newest',
    change: `INSERT INTO dark_pool_prints (date, symbol, executed_at, price, size, premium)
             VALUES ('${D2}', 'SPY', '${D2}T16:10:00Z', 600, 10, 1000)`,
    pin: /darkPoolPrints changed since the dry run \(was 3, now 4\)/,
    only: true,
  },
  {
    label: 'the newest print moved later',
    change: `UPDATE dark_pool_prints SET executed_at = '${D2}T17:30:00Z' WHERE size = 300`,
    pin: /darkPoolMaxExecutedAt changed since the dry run \(was 2026-11-25T16:30:00\.000Z, now 2026-11-25T17:30:00\.000Z\)/,
    only: true,
  },
  {
    label: 'one SPX candle close in the morning',
    change: `UPDATE index_candles_1m SET close = 6001 WHERE timestamp = '${D2}T15:20:00Z'`,
    pin: /spxCandlesMd5 changed since the dry run/,
    only: true,
  },
  {
    label: 'one SPY candle close in the morning',
    change: `UPDATE etf_candles_1m SET close = 601 WHERE timestamp = '${D2}T15:20:00Z'`,
    pin: /spyCandlesMd5 changed since the dry run/,
    only: true,
  },
  {
    label: 'the pre-market SPX candle (07:00 CT)',
    change: `UPDATE index_candles_1m SET close = 5998 WHERE timestamp = '${D2}T13:00:00Z'`,
    pin: /spxCandlesMd5 changed since the dry run/,
    only: true,
  },
  {
    label: 'a reading after the cut',
    change: `INSERT INTO flow_ratio_monitor (date, timestamp, ratio)
             VALUES ('${D2}', '${D2}T17:30:00Z', 1.5)`,
    pin: /ratioRows changed since the dry run \(was 45, now 46\)/,
    only: true,
  },
  {
    label: 'a reading after the cut: the newest timestamp moves',
    change: `INSERT INTO flow_ratio_monitor (date, timestamp, ratio)
             VALUES ('${D2}', '${D2}T17:30:00Z', 1.5)`,
    pin: /ratioMaxTimestamp changed since the dry run \(was 2026-11-25T16:09:00\.000Z, now 2026-11-25T17:30:00\.000Z\)/,
    only: true,
  },
  {
    label: 'a row added to the picked strike snapshot',
    change: `INSERT INTO strike_exposures (date, timestamp, ticker, expiry, strike, price, call_gamma_oi)
             VALUES ('${D2}', '${D2}T15:55:00Z', 'SPX', '${D2}', 6015, 6000, 0)`,
    pin: /strikeRows changed since the dry run \(was 5, now 6\)/,
    only: false,
  },
  {
    label: 'a later snapshot becomes the pick',
    change: `INSERT INTO strike_exposures (date, timestamp, ticker, expiry, strike, price, call_gamma_oi)
             VALUES ('${D2}', '${D2}T15:57:00Z', 'SPX', '${D2}', 6000, 6000, 0)`,
    pin: /strikeStamp changed since the dry run \(was 2026-11-25T15:55:00\.000Z, now 2026-11-25T15:57:00\.000Z\)/,
    only: false,
  },
  {
    label: 'the stored vix',
    change: `UPDATE training_features SET vix = 17.00 WHERE date = '${D2}'`,
    pin: /vix changed since the dry run \(was 16\.40, now 17\.00\)/,
    only: false,
  },
  {
    label: 'the stored spx_open',
    change: `UPDATE training_features SET spx_open = 5996.00 WHERE date = '${D2}'`,
    pin: /spxOpen changed since the dry run \(was 5995\.00, now 5996\.00\)/,
    only: false,
  },
  {
    label: 'a revised settlement',
    change: `UPDATE outcomes SET settlement = 5990.00 WHERE date = '2026-11-20'`,
    pin: /settlements changed since the dry run/,
    only: false,
  },
  {
    label: 'the previous day’s iv_rank',
    change: `UPDATE vol_realized SET iv_rank = 38 WHERE date = '2026-11-24'`,
    pin: /ivRank changed since the dry run \(was 37\.25, now 38\)/,
    only: false,
  },
];

describe('a source that changed after the dry run', () => {
  it.each(SOURCE_CHANGES)(
    'refuses before any write: $label',
    async ({ change, pin, only }) => {
      await seedWorld();
      const { planFile } = await dryRun({ date: D2 });
      await db.query(change);
      const before = await table();

      const attempt = runRepair(options({ apply: true, planFile }));

      await expect(attempt).rejects.toThrow(/A fresh plan is not the plan in/);
      await expect(attempt).rejects.toThrow(pin);
      if (only) {
        await expect(attempt).rejects.not.toThrow(
          /new values differ|stored values changed/,
        );
      }
      expect(await table()).toEqual(before);
      expect(files('backup')).toEqual([]);
      expect(updateSizes).toEqual([]);
    },
  );

  it('refuses for a candle close that changed under the same count and newest timestamp', async () => {
    await seedWorld();
    const { planFile } = await dryRun({ date: D2 });
    const shapeBefore = await candleShape();
    await db.query(
      `UPDATE index_candles_1m SET close = 6001 WHERE timestamp = '${D2}T15:20:00Z'`,
    );

    await expect(runRepair(options({ apply: true, planFile }))).rejects.toThrow(
      /spxCandlesMd5 changed since the dry run/,
    );

    expect(await candleShape()).toEqual(shapeBefore);
    expect(updateSizes).toEqual([]);
  });

  it('refuses a date the dry run skipped and the apply now reads (it is not in the file)', async () => {
    await seedWorld();
    await insertTf('2026-11-20', { vix: '15.00', spx_open: '5990.00' });
    await db.query(
      `INSERT INTO strike_exposures (date, timestamp, ticker, expiry, strike, price)
       VALUES ('2026-11-20', '2026-11-20T15:56:00.0005Z', 'SPX', '2026-11-20', 6000, 6000)`,
    );
    const { planFile } = await dryRun({ since: '2026-11-20', until: D2 });
    await db.query(
      `UPDATE strike_exposures SET timestamp = '2026-11-20T15:56:00Z' WHERE date = '2026-11-20'`,
    );

    await expect(
      runRepair(options({ apply: true, planFile, all: true })),
    ).rejects.toThrow(/2026-11-20 is planned now and is not in the file/);
  });

  it('refuses when the dark-pool inputs change while they are being read, writing nothing', async () => {
    await seedWorld();
    // The second pin read (after the levels) sees a candle that moved.
    onStatement(
      /string_agg/,
      async (query) => {
        await query(
          `UPDATE index_candles_1m SET close = 6001 WHERE timestamp = '${D2}T15:20:00Z'`,
        );
      },
      2,
    );
    const before = await table();

    await expect(dryRun({ date: D2 })).rejects.toThrow(
      /2026-11-25: its dark-pool inputs changed while they were read.*Nothing was written/,
    );

    expect(await table()).toEqual(before);
    expect(files('dry-run')).toEqual([]);
  });
});

// ── A failure ───────────────────────────────────────────────────────────────

describe('a database error', () => {
  it('rolls every chunk back when the second statement is rejected, and names the backup and the undo command', async () => {
    await seedMany(WRITE_CHUNK + 1);
    const { planFile } = await dryRun();
    let updates = 0;
    failWhen = (text) => {
      if (!/UPDATE training_features/.test(text)) return null;
      updates += 1;
      return updates === 2 ? new Error('connection reset by peer') : null;
    };

    const attempt = runRepair(options({ apply: true, planFile, all: true }));

    await expect(attempt).rejects.toThrow(
      /connection reset by peer\. The apply did not complete: the 501 planned dates are written in one transaction, so none of them was written by it\. Backup: .*backup-all-.*\.json\. .*--undo-file .*backup-all-/,
    );
    const { rows } = await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM training_features WHERE pcr_open IS NOT NULL',
    );
    expect(rows[0]?.n).toBe(501);
    expect(files('backup-all')).toHaveLength(1);
  });

  it.each([
    ['the stored read', /FROM training_features/],
    ['a ratio read', /FROM flow_ratio_monitor/],
    ['the strike stamps read', /SELECT DISTINCT date::text AS date, timestamp/],
    ['the candle md5 read', /string_agg/],
    ['the dark-pool levels read', /FROM dark_pool_prints p/],
    ['the day-complete read', /AS has_prints/],
    ['the settlements read', /FROM outcomes/],
    ['the vol_realized read', /FROM vol_realized/],
  ])(
    'reports a failed %s as it is, and writes nothing',
    async (_label, match) => {
      await seedWorld();
      const before = await table();
      failWhen = (text) =>
        match.test(text) ? new Error('permission denied for table x') : null;

      await expect(dryRun({ date: D2 })).rejects.toThrow(
        'permission denied for table x',
      );

      expect(await table()).toEqual(before);
      expect(files('dry-run')).toEqual([]);
    },
  );

  it('rolls every chunk of an undo back when the second statement is rejected', async () => {
    await seedMany(WRITE_CHUNK + 1);
    const { planFile } = await dryRun();
    const applied = await runRepair(
      options({ apply: true, planFile, all: true }),
    );
    const written = await table();
    let updates = 0;
    failWhen = (text) => {
      if (!/UPDATE training_features/.test(text)) return null;
      updates += 1;
      return updates === 2 ? new Error('connection reset by peer') : null;
    };

    await expect(
      runUndo({ file: applied.backupFile as string, apply: true }),
    ).rejects.toThrow(/The undo did not complete/);

    expect(await table()).toEqual(written);
  });

  it('says an undo did not complete, and restores nothing, when its write is rejected', async () => {
    await seedWorld();
    const { planFile } = await dryRun();
    const applied = await runRepair(
      options({ apply: true, planFile, all: true }),
    );
    const written = await table();
    failWhen = (text) =>
      /UPDATE training_features/.test(text)
        ? new Error('connection reset by peer')
        : null;

    await expect(
      runUndo({ file: applied.backupFile as string, apply: true }),
    ).rejects.toThrow(
      /connection reset by peer\. The undo did not complete: the dates are restored in one transaction, so none of them was restored by it\. Run the same command again\./,
    );

    expect(await table()).toEqual(written);
  });
});

// ── Undo ────────────────────────────────────────────────────────────────────

describe('an undo', () => {
  async function applied() {
    await seedWorld();
    const stored = await table();
    const { planFile } = await dryRun();
    const result = await runRepair(
      options({ apply: true, planFile, all: true }),
    );
    return { stored, result, backup: result.backupFile as string };
  }

  it('counts what the backup holds without --apply, and writes nothing', async () => {
    const { backup } = await applied();
    const written = await table();

    const counted = await runUndo({ file: backup, apply: false });

    expect(counted).toMatchObject({ apply: false, rows: 4, restored: 0 });
    expect(formatUndoReport(counted)).toMatch(/The backup holds 4 dates/);
    expect(await table()).toEqual(written);
  });

  it('restores nothing the second time', async () => {
    const { stored, backup } = await applied();
    await runUndo({ file: backup, apply: true });

    const twice = await runUndo({ file: backup, apply: true });

    expect(twice.restored).toBe(0);
    expect(twice.changedSince).toEqual(ALL_DATES);
    expect(exitCodeOfUndo(twice)).toBe(1);
    expect(await table()).toEqual(stored);
  });

  it('restores a date whose vix changed since the repair: the undo guards the 24 columns only', async () => {
    const { stored, backup } = await applied();
    await db.query(
      `UPDATE training_features SET vix = 17.00 WHERE date = '${D2}'`,
    );

    const undone = await runUndo({ file: backup, apply: true });

    expect(undone).toMatchObject({ restored: 4, changedSince: [] });
    expect(await table()).toEqual(stored);
    expect(await inputsOf(D2)).toMatchObject({ vix: '17.00' });
  });

  it('restores no date that changed since the repair', async () => {
    const { backup } = await applied();
    await db.query(
      `UPDATE training_features SET pcr_max_10ct = 9.9999 WHERE date = '${D2}'`,
    );

    const undone = await runUndo({ file: backup, apply: true });

    expect(undone).toMatchObject({ restored: 3, changedSince: [D2] });
    expect(exitCodeOfUndo(undone)).toBe(1);
    expect((await table())[D2]?.pcr_max_10ct).toBe('9.9999');
    expect((await table())[D1]?.pcr_open).toBe('1.2345');
  });

  it('refuses a backup written for another database, before it connects', async () => {
    const { backup } = await applied();
    const saved = JSON.parse(readFileSync(backup, 'utf8'));
    writeFileSync(
      backup,
      JSON.stringify({ ...saved, database: OTHER_DATABASE }),
    );
    getDbSpy.mockClear();

    await expect(runUndo({ file: backup, apply: true })).rejects.toThrow(
      `was written for the database ${OTHER_DATABASE}`,
    );

    expect(getDbSpy).not.toHaveBeenCalled();
  });

  it('refuses a file that is not a backup', async () => {
    const bogus = join(dir, 'bogus.json');
    writeFileSync(bogus, '{"rows":[]}');

    await expect(runUndo({ file: bogus, apply: true })).rejects.toThrow(
      /is not a backup this script wrote/,
    );
  });
});

// ── The paths it prints ─────────────────────────────────────────────────────

describe('the files it names', () => {
  // `--backup-dir plans` and `--plan plans/<file>`, run from `dir`: the files go
  // to <dir>/plans, and every report and error says where, not "plans/...".
  const where = { backupDir: 'plans' };
  const typedPlan = (file: string): string => join('plans', basename(file));

  it('names its plan and backup files by absolute path, a relative --backup-dir and --plan included', async () => {
    await seedWorld();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const { result, planFile } = await dryRun({ ...where, date: D2 });
      const typed = typedPlan(planFile);
      const checked = await runRepair(options({ ...where, planFile: typed }));
      const applied = await runRepair(
        options({ ...where, apply: true, planFile: typed }),
      );

      expect(isAbsolute(planFile)).toBe(true);
      expect(planFile).toBe(join(dir, 'plans', basename(planFile)));
      expect(readdirSync(join(dir, 'plans'))).toHaveLength(2);
      expect(formatReport(result)).toContain(`Plan file: ${planFile}`);
      // The check and the apply name the file they read by its absolute path,
      // not as it was typed.
      expect(checked.planFile).toBe(planFile);
      expect(formatReport(checked)).toContain(`Plan file: ${planFile}`);
      expect(applied.planFile).toBe(planFile);
      expect(formatReport(applied)).toContain(`Plan file: ${planFile}`);
      const backup = applied.backupFile ?? '';
      expect(isAbsolute(backup)).toBe(true);
      expect(dirname(backup)).toBe(join(dir, 'plans'));
      expect(formatApplyReport(applied.applied!)).toContain(
        `Backup: ${backup}`,
      );
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('names a file by absolute path in every refusal, however it was typed', async () => {
    await seedWorld();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const every = await dryRun(where);
      const one = await dryRun({ ...where, date: D2 });
      const typed = typedPlan(one.planFile);

      await expect(
        runRepair(
          options({
            ...where,
            apply: true,
            planFile: typedPlan(every.planFile),
          }),
        ),
      ).rejects.toThrow(`${every.planFile} covers more than one date (all)`);

      // A stored date moves, so the plan is stale.
      await db.query(
        `UPDATE training_features SET pcr_max_10ct = 9.9999 WHERE date = '${D2}'`,
      );
      await expect(
        runRepair(options({ ...where, apply: true, planFile: typed })),
      ).rejects.toThrow(
        `A fresh plan is not the plan in ${one.planFile}. Nothing was written.`,
      );

      const bogus = join(dir, 'bogus.json');
      writeFileSync(bogus, '{"rows":[]}');
      await expect(
        runRepair(options({ ...where, planFile: 'bogus.json' })),
      ).rejects.toThrow(`${bogus} is not a dry-run plan this script wrote`);
      await expect(
        runUndo({ file: 'bogus.json', apply: true }),
      ).rejects.toThrow(`${bogus} is not a backup this script wrote`);

      writeFileSync(
        one.planFile,
        JSON.stringify({
          ...JSON.parse(readFileSync(one.planFile, 'utf8')),
          database: OTHER_DATABASE,
        }),
      );
      await expect(
        runRepair(options({ ...where, apply: true, planFile: typed })),
      ).rejects.toThrow(
        `${one.planFile} was written for the database ${OTHER_DATABASE}`,
      );
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });

  it('names the backup and the undo file by absolute path when a write fails, and when an undo is refused', async () => {
    await seedWorld();
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      const { planFile } = await dryRun({ ...where, date: D2 });
      failWhen = (text) =>
        /UPDATE training_features/.test(text)
          ? new Error('connection reset by peer')
          : null;

      const failure = await runRepair(
        options({ ...where, apply: true, planFile }),
      ).catch((err: unknown) => err);

      const name = readdirSync(join(dir, 'plans')).find((f) =>
        f.startsWith('backup-'),
      );
      const backup = join(dir, 'plans', name ?? '');
      expect((failure as Error).message).toContain(`Backup: ${backup}.`);
      expect((failure as Error).message).toContain(
        `--undo-file "${backup}" --apply`,
      );
      failWhen = null;
      writeFileSync(
        backup,
        JSON.stringify({
          ...JSON.parse(readFileSync(backup, 'utf8')),
          database: OTHER_DATABASE,
        }),
      );
      await expect(
        runUndo({ file: join('plans', name ?? ''), apply: false }),
      ).rejects.toThrow(`${backup} was written for the database`);
    } finally {
      vi.mocked(process.cwd).mockRestore();
    }
  });
});

describe('the database name', () => {
  it('is the one DATABASE_URL names, without its credentials', async () => {
    await seedWorld();

    const { result } = await dryRun({ date: D2 });

    expect(result.database).toBe(databaseOf(DATABASE_URL));
    expect(result.database).not.toContain('pw-secret');
  });

  it('is named by no run whose read failed: its error is the driver’s, with nothing added', async () => {
    await seedWorld();
    failWhen = (text) =>
      /FROM training_features/.test(text)
        ? new Error('connection refused')
        : null;

    const failure = await dryRun().catch((err: unknown) => err);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('connection refused');
    expect(String(failure)).not.toMatch(/ep-test|neondb|pw-secret|owner/);
  });
});
