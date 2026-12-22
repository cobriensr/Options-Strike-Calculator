// @vitest-environment node

/**
 * REAL-SQL test for migration #216: index_candles_1m.source and
 * index_candles_1m_revisions, the append-only log of every value a
 * regular-session index bar is written with (spec:
 * docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md, section 1).
 *
 * index_candles_1m comes from the REAL migrations #52, #54, #112, #113, #114
 * and #123, so the ALTER, its CHECK and the seed run against the production
 * shape. Rows are put in the table before #216 runs, which is what its seed
 * statement does on a database that holds data. #216 runs in one transaction,
 * as migrateDb() runs it. One PGlite serves the file; each test starts from a
 * reset public schema and rebuilds the table and its rows on it.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { MIGRATIONS } from '../_lib/db-migrations.js';
import {
  applyMigration,
  neonOverPglite,
  resetPublicSchema,
} from './pglite-migrations.js';

let pg: PGlite;

/** The text of each statement of #216, in order, without running it. */
function statementTexts(): string[] {
  const migration = MIGRATIONS.find((m) => m.id === 216);
  const statements = migration?.statements?.(
    neonOverPglite(pg) as unknown as Parameters<
      NonNullable<typeof migration.statements>
    >[0],
  ) as unknown as { text: string }[] | undefined;
  expect(statements, 'migration #216 has no statements').toBeDefined();
  return statements!.map((s) => s.text.replaceAll(/\s+/g, ' ').trim());
}

/** The statements of #216 and nothing else, in the transaction migrateDb opens. */
async function migrate216(): Promise<void> {
  await pg.exec('BEGIN');
  try {
    await applyMigration(pg, 216);
    await pg.exec('COMMIT');
  } catch (err) {
    await pg.exec('ROLLBACK');
    throw err;
  }
}

interface Bar {
  symbol: string;
  timestamp: string;
  marketTime: 'pr' | 'r' | 'po';
  createdAt: string;
  close?: string;
  /** The trading date column; 2026-12-01 unless a test needs another. */
  date?: string;
}

async function putBar(bar: Bar): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time,
        created_at)
     VALUES ($1, $6, $2, 6000.25, 6001.5, 5999.75, $3, 1234, $4, $5)`,
    [
      bar.symbol,
      bar.timestamp,
      bar.close ?? '6000.5',
      bar.marketTime,
      bar.createdAt,
      bar.date ?? '2026-12-01',
    ],
  );
}

// The same minute for SPX and NDX: the log's key carries the symbol.
const SPX_REGULAR: Bar = {
  symbol: 'SPX',
  timestamp: '2026-12-01T15:30:00Z',
  marketTime: 'r',
  createdAt: '2026-12-01T15:31:07Z',
};
const NDX_REGULAR: Bar = {
  symbol: 'NDX',
  timestamp: '2026-12-01T15:30:00Z',
  marketTime: 'r',
  createdAt: '2026-12-01T15:32:41Z',
  close: '21000.75',
};
const PRE_MARKET: Bar = {
  symbol: 'SPX',
  timestamp: '2026-12-01T13:00:00Z',
  marketTime: 'pr',
  createdAt: '2026-12-01T13:01:00Z',
};
const POST_MARKET: Bar = {
  symbol: 'SPX',
  timestamp: '2026-12-01T22:00:00Z',
  marketTime: 'po',
  createdAt: '2026-12-01T22:01:00Z',
};

beforeAll(async () => {
  pg = await PGlite.create();
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await resetPublicSchema(pg);
  await applyMigration(pg, 52);
  await applyMigration(pg, 54);
  await applyMigration(pg, 112);
  await applyMigration(pg, 113);
  await applyMigration(pg, 114);
  await applyMigration(pg, 123);
  // A session setting: the schema reset leaves it as it was, set it anyway.
  await pg.query(`SET TimeZone = 'UTC'`);
  // Two regular-session rows, one pre-market row and one post-market row, all
  // written before the migration exists.
  await putBar(SPX_REGULAR);
  await putBar(NDX_REGULAR);
  await putBar(PRE_MARKET);
  await putBar(POST_MARKET);
}, 60_000);

interface RevisionRow {
  symbol: string;
  date: string;
  ts: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  market_time: string;
  source: string | null;
  seen_at: string;
  writer: string;
  is_first: boolean;
}

async function revisions(): Promise<RevisionRow[]> {
  const { rows } = await pg.query<RevisionRow>(
    `SELECT symbol, to_char(date, 'YYYY-MM-DD') AS date,
            to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') AS ts,
            open::text, high::text, low::text, close::text, volume::text,
            market_time, source, seen_at::text, writer, is_first
       FROM index_candles_1m_revisions ORDER BY symbol, timestamp, id`,
  );
  return rows;
}

describe('migration #216: statement order', () => {
  it('bounds the lock wait first and takes the ALTER lock last', () => {
    const texts = statementTexts();

    expect(texts).toHaveLength(5);
    expect(texts[0]).toBe("SET LOCAL lock_timeout = '5s'");
    expect(texts[1]).toMatch(/^CREATE TABLE IF NOT EXISTS/);
    expect(texts[2]).toMatch(/^CREATE INDEX IF NOT EXISTS/);
    expect(texts[3]).toMatch(/^INSERT INTO index_candles_1m_revisions/);
    // The ALTER takes an exclusive lock and checks every row, so it is last:
    // the seed above reads index_candles_1m before the column exists.
    expect(texts[4]).toMatch(/^ALTER TABLE index_candles_1m ADD COLUMN/);
  });
});

describe('migration #216: index_candles_1m.source', () => {
  it('adds a nullable source column that rejects unknown values', async () => {
    await migrate216();

    const insert = (source: string | null, minute: number) =>
      pg.query(
        `INSERT INTO index_candles_1m
           (symbol, date, timestamp, open, high, low, close, volume,
            market_time, source)
         VALUES ('SPX', '2026-12-02', $1, 1, 1, 1, 1, 1, 'r', $2)`,
        [`2026-12-02T15:${String(minute).padStart(2, '0')}:00Z`, source],
      );

    await expect(insert('schwab', 30)).resolves.toBeDefined();
    await expect(insert(null, 31)).resolves.toBeDefined();
    await expect(insert('etf_live', 32)).resolves.toBeDefined();
    await expect(insert('etf_fit', 33)).resolves.toBeDefined();
    await expect(insert('bogus', 34)).rejects.toThrow(/check constraint/);

    const { rows } = await pg.query<{ source: string | null }>(
      `SELECT source FROM index_candles_1m
        WHERE date = '2026-12-02' ORDER BY timestamp`,
    );
    expect(rows.map((r) => r.source)).toEqual([
      'schwab',
      null,
      'etf_live',
      'etf_fit',
    ]);
  });

  it('is a nullable text column, NULL on every row written before it', async () => {
    await migrate216();

    const { rows: columns } = await pg.query<{
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = 'index_candles_1m' AND column_name = 'source'`,
    );
    expect(columns).toEqual([
      { data_type: 'text', is_nullable: 'YES', column_default: null },
    ]);

    const { rows } = await pg.query<{ source: string | null }>(
      'SELECT source FROM index_candles_1m',
    );
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.source === null)).toBe(true);
  });
});

describe('migration #216: index_candles_1m_revisions', () => {
  it("has the writers' columns and the log columns, keyed by a BIGSERIAL id", async () => {
    await migrate216();

    const { rows } = await pg.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = 'index_candles_1m_revisions'
        ORDER BY ordinal_position`,
    );
    expect(
      rows.map((r) => [r.column_name, r.data_type, r.is_nullable]),
    ).toEqual([
      ['id', 'bigint', 'NO'],
      ['symbol', 'text', 'NO'],
      ['date', 'date', 'NO'],
      ['timestamp', 'timestamp with time zone', 'NO'],
      ['open', 'numeric', 'NO'],
      ['high', 'numeric', 'NO'],
      ['low', 'numeric', 'NO'],
      ['close', 'numeric', 'NO'],
      ['volume', 'bigint', 'NO'],
      ['market_time', 'text', 'NO'],
      ['source', 'text', 'YES'],
      ['seen_at', 'timestamp with time zone', 'NO'],
      ['writer', 'text', 'NO'],
      ['is_first', 'boolean', 'NO'],
    ]);
    // A writer that does not name seen_at stamps the time of its insert.
    expect(rows.find((r) => r.column_name === 'seen_at')?.column_default).toBe(
      'now()',
    );
    // The anchor columns of index_candles_1m are not logged: new writers
    // never write them.
    expect(rows.map((r) => r.column_name)).not.toContain('spx_schwab_price');
    expect(rows.map((r) => r.column_name)).not.toContain('ndx_schwab_price');
  });

  it('is indexed on (symbol, timestamp, seen_at) for the as-of query and keyed by its id', async () => {
    await migrate216();

    const { rows } = await pg.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes
        WHERE tablename = 'index_candles_1m_revisions' ORDER BY indexname`,
    );
    expect(rows.map((r) => r.indexdef.replaceAll(/\s+/g, ' '))).toEqual([
      expect.stringContaining(
        'idx_index_candles_1m_revisions_asof ON public.index_candles_1m_revisions USING btree (symbol, "timestamp", seen_at)',
      ),
      expect.stringContaining(
        'index_candles_1m_revisions_pkey ON public.index_candles_1m_revisions USING btree (id)',
      ),
    ]);
  });

  it('seeds the log from regular rows only', async () => {
    await migrate216();

    expect(await revisions()).toEqual([
      {
        symbol: 'NDX',
        date: '2026-12-01',
        ts: '2026-12-01T15:30',
        open: '6000.25',
        high: '6001.5',
        low: '5999.75',
        close: '21000.75',
        volume: '1234',
        market_time: 'r',
        source: null,
        seen_at: '2026-12-01 15:32:41+00',
        writer: 'seed',
        is_first: true,
      },
      {
        symbol: 'SPX',
        date: '2026-12-01',
        ts: '2026-12-01T15:30',
        open: '6000.25',
        high: '6001.5',
        low: '5999.75',
        close: '6000.5',
        volume: '1234',
        market_time: 'r',
        source: null,
        seen_at: '2026-12-01 15:31:07+00',
        writer: 'seed',
        is_first: true,
      },
    ]);
  });

  it('leaves the pre-market and post-market rows out of the log', async () => {
    await migrate216();

    const rows = await revisions();
    expect(rows.map((r) => r.market_time)).toEqual(['r', 'r']);
    expect(rows.map((r) => r.ts)).not.toContain('2026-12-01T13:00');
    expect(rows.map((r) => r.ts)).not.toContain('2026-12-01T22:00');
  });

  it('adds nothing when the migration runs again', async () => {
    await migrate216();
    const first = await revisions();

    await migrate216();

    expect(first).toHaveLength(2);
    expect(await revisions()).toEqual(first);
  });

  it('seeds only the bars that have no revision yet, keyed on symbol, date and timestamp', async () => {
    await migrate216();
    // A later bar, and a bar that already has a non-seed revision: SPX at
    // 15:35 is logged by the live cron, NDX at 15:35 is not.
    await putBar({
      symbol: 'SPX',
      timestamp: '2026-12-01T15:35:00Z',
      marketTime: 'r',
      createdAt: '2026-12-01T15:36:00Z',
    });
    await putBar({
      symbol: 'NDX',
      timestamp: '2026-12-01T15:35:00Z',
      marketTime: 'r',
      createdAt: '2026-12-01T15:36:30Z',
    });
    await pg.query(
      `INSERT INTO index_candles_1m_revisions
         (symbol, date, timestamp, open, high, low, close, volume,
          market_time, source, writer, is_first)
       VALUES ('SPX', '2026-12-01', '2026-12-01T15:35:00Z', 1, 1, 1, 1, 1,
               'r', 'schwab', 'fetch-spx-candles-1m', true)`,
    );

    await migrate216();

    const { rows } = await pg.query<{ symbol: string; writer: string }>(
      `SELECT symbol, writer FROM index_candles_1m_revisions
        WHERE timestamp = '2026-12-01T15:35:00Z' ORDER BY symbol, id`,
    );
    expect(rows).toEqual([
      { symbol: 'NDX', writer: 'seed' },
      { symbol: 'SPX', writer: 'fetch-spx-candles-1m' },
    ]);
  });

  it('keeps the same timestamp on two dates apart (the key is symbol, date, timestamp)', async () => {
    await migrate216();
    // The table's unique key is (symbol, date, timestamp), so a bar with the
    // seeded bar's symbol and timestamp but another date is its own bar.
    await putBar({
      ...SPX_REGULAR,
      date: '2026-12-02',
      createdAt: '2026-12-02T15:31:00Z',
    });

    await migrate216();

    const { rows } = await pg.query<{ date: string; seen_at: string }>(
      `SELECT to_char(date, 'YYYY-MM-DD') AS date, seen_at::text
         FROM index_candles_1m_revisions
        WHERE symbol = 'SPX' ORDER BY date`,
    );
    expect(rows).toEqual([
      { date: '2026-12-01', seen_at: '2026-12-01 15:31:07+00' },
      { date: '2026-12-02', seen_at: '2026-12-02 15:31:00+00' },
    ]);
  });

  it('seeds nothing, and does not fail, when the table holds no regular rows', async () => {
    await pg.query(`DELETE FROM index_candles_1m WHERE market_time = 'r'`);

    await migrate216();

    expect(await revisions()).toEqual([]);
  });
});
