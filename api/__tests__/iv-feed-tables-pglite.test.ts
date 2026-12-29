// @vitest-environment node

/**
 * REAL-SQL check of the keys and columns of ws_iv_term_structure and
 * ws_interpolated_iv (migration #219; spec
 * docs/superpowers/specs/2026-12-11-uw-iv-capture-and-gexbot-strike-reader.md,
 * "Storage"). db.test.ts mocks `sql`, so it can't see a wrong key (a key one
 * column short would let one horizon silently overwrite another), nor a wrong
 * type or a missing NOT NULL.
 *
 * pglite is real Postgres in WASM, and both tables come from #219's own
 * statements. Every value here is made up.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration, resetPublicSchema } from './pglite-migrations.js';

const TRADE_DATE = '2026-03-10';
const MINUTE = '2026-03-10T15:00:00Z';
const NEXT_MINUTE = '2026-03-10T15:01:00Z';
const EXPIRY = '2026-03-10';
const NEXT_EXPIRY = '2026-03-11';

/** The two tables, each with the column that ends its key. */
const TERM = { table: 'ws_iv_term_structure', part: 'expiry' } as const;
const INTERPOLATED = { table: 'ws_interpolated_iv', part: 'days' } as const;
type Feed = typeof TERM | typeof INTERPOLATED;

let pg: PGlite;

beforeAll(async () => {
  pg = await PGlite.create();
}, 60_000);

beforeEach(async () => {
  await resetPublicSchema(pg);
  await applyMigration(pg, 219);
});

afterAll(async () => {
  await pg.close();
});

/** Write one reading the way the writer will: a key's last value wins. */
async function upsert(
  feed: Feed,
  ticker: string,
  minute: string,
  part: string | number,
  volatility: number | null,
  move: number | null = 12.5,
): Promise<void> {
  await pg.query(
    `INSERT INTO ${feed.table}
       (ticker, trade_date, ${feed.part}, ts_minute, volatility,
        implied_move, implied_move_perc, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $4)
     ON CONFLICT (ticker, ts_minute, ${feed.part})
     DO UPDATE SET volatility = EXCLUDED.volatility`,
    [
      ticker,
      TRADE_DATE,
      part,
      minute,
      volatility,
      move,
      move === null ? null : 0.002,
    ],
  );
}

/** One `ticker minute part volatility` line per row, the minute in UTC. */
async function readings(feed: Feed): Promise<string[]> {
  const { rows } = await pg.query<{ line: string }>(
    `SELECT concat_ws(' ', ticker,
              to_char(ts_minute AT TIME ZONE 'UTC', 'HH24:MI'),
              ${feed.part}, volatility) AS line
       FROM ${feed.table}
      ORDER BY ticker, ts_minute, ${feed.part}`,
  );
  return rows.map((r) => r.line);
}

/** The primary key as Postgres holds it, column order included. */
async function primaryKey(feed: Feed): Promise<string | undefined> {
  const { rows } = await pg.query<{ def: string }>(
    `SELECT pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE conrelid = $1::regclass AND contype = 'p'`,
    [feed.table],
  );
  return rows[0]?.def;
}

/** The columns as information_schema lists them: `name type nullability`. */
async function columns(feed: Feed): Promise<string[]> {
  const { rows } = await pg.query<{ line: string }>(
    `SELECT concat_ws(' ', column_name, data_type,
              CASE is_nullable WHEN 'NO' THEN 'NOT NULL' ELSE 'NULL' END) AS line
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY ordinal_position`,
    [feed.table],
  );
  return rows.map((r) => r.line);
}

describe('migration #219: the live IV tables', () => {
  it('applies twice without error', async () => {
    await expect(applyMigration(pg, 219)).resolves.toBeUndefined();
  });

  it("holds the spec's columns, with their types and nullability", async () => {
    expect(await columns(TERM)).toEqual([
      'ticker text NOT NULL',
      'trade_date date NOT NULL',
      'expiry date NOT NULL',
      'ts_minute timestamp with time zone NOT NULL',
      'volatility double precision NOT NULL',
      'implied_move double precision NULL',
      'implied_move_perc double precision NULL',
      'received_at timestamp with time zone NOT NULL',
    ]);
    expect(await columns(INTERPOLATED)).toEqual([
      'ticker text NOT NULL',
      'trade_date date NOT NULL',
      'days smallint NOT NULL',
      'is_exact boolean NULL',
      'ts_minute timestamp with time zone NOT NULL',
      'volatility double precision NOT NULL',
      'implied_move double precision NULL',
      'implied_move_perc double precision NULL',
      'received_at timestamp with time zone NOT NULL',
    ]);
  });

  it('keeps every expiry of a minute, and one row per ticker, minute and expiry', async () => {
    await upsert(TERM, 'SPX', MINUTE, EXPIRY, 0.11);
    await upsert(TERM, 'SPX', MINUTE, NEXT_EXPIRY, 0.12);
    await upsert(TERM, 'SPXW', MINUTE, EXPIRY, 0.13);
    await upsert(TERM, 'SPXW', MINUTE, NEXT_EXPIRY, 0.14);
    await upsert(TERM, 'SPX', NEXT_MINUTE, EXPIRY, 0.15);
    // The first key again: its value is replaced and no row is added.
    await upsert(TERM, 'SPX', MINUTE, EXPIRY, 0.16);

    expect(await readings(TERM)).toEqual([
      'SPX 15:00 2026-03-10 0.16',
      'SPX 15:00 2026-03-11 0.12',
      'SPX 15:01 2026-03-10 0.15',
      'SPXW 15:00 2026-03-10 0.13',
      'SPXW 15:00 2026-03-11 0.14',
    ]);
    // The order matters too: one minute's curve and one day are prefix scans.
    expect(await primaryKey(TERM)).toBe(
      'PRIMARY KEY (ticker, ts_minute, expiry)',
    );
  });

  it('keeps every horizon of a minute, and one row per ticker, minute and horizon', async () => {
    await upsert(INTERPOLATED, 'SPX', MINUTE, 1, 0.21);
    await upsert(INTERPOLATED, 'SPX', MINUTE, 5, 0.22);
    await upsert(INTERPOLATED, 'SPXW', MINUTE, 1, 0.23);
    await upsert(INTERPOLATED, 'SPXW', MINUTE, 5, 0.24);
    await upsert(INTERPOLATED, 'SPX', NEXT_MINUTE, 1, 0.25);
    await upsert(INTERPOLATED, 'SPX', MINUTE, 1, 0.26);

    expect(await readings(INTERPOLATED)).toEqual([
      'SPX 15:00 1 0.26',
      'SPX 15:00 5 0.22',
      'SPX 15:01 1 0.25',
      'SPXW 15:00 1 0.23',
      'SPXW 15:00 5 0.24',
    ]);
    expect(await primaryKey(INTERPOLATED)).toBe(
      'PRIMARY KEY (ticker, ts_minute, days)',
    );
  });

  it('refuses a row without a volatility and takes one without the moves', async () => {
    for (const [feed, part] of [
      [TERM, EXPIRY],
      [INTERPOLATED, 1],
    ] as const) {
      await expect(upsert(feed, 'SPX', MINUTE, part, null)).rejects.toThrow(
        'null value in column "volatility"',
      );

      await upsert(feed, 'SPX', MINUTE, part, 0.31, null);
      const { rows } = await pg.query(
        `SELECT volatility, implied_move, implied_move_perc FROM ${feed.table}`,
      );
      expect(rows).toEqual([
        { volatility: 0.31, implied_move: null, implied_move_perc: null },
      ]);
    }
  });
});
