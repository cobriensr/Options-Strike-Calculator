// @vitest-environment node

/**
 * REAL-SQL test of bulkUpsert's `conflictWhere` fence, on index_candles_1m as
 * the real migrations #52, #54, #112, #113, #114, #123 and #216 build it, in
 * pglite (real Postgres in WASM). bulk-upsert.test.ts mocks the driver and sees
 * only the statement text; this file runs the statements.
 *
 * The fence is a constant SQL boolean over the target table. A conflicting row
 * is rewritten only when it meets it; a fenced-out row is neither rewritten nor
 * logged, and counts as `unchanged`. The writers it is for: a fallback that
 * must never overwrite a Schwab bar, and a live writer that must never touch a
 * history row (source NULL).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration } from './pglite-migrations';
import { bulkUpsert } from '../_lib/bulk-upsert.js';

let pg: PGlite;
// The two methods bulkUpsert uses on the neon handle, over pglite.
let sql: Parameters<typeof bulkUpsert>[0]['sql'];

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of [52, 54, 112, 113, 114, 123, 216]) {
    await applyMigration(pg, id);
  }
  await pg.query(`SET TimeZone = 'UTC'`);
  const lazy = (text: string, params: unknown[]) => ({ text, params });
  sql = {
    query: (text: string, params: unknown[] = []) =>
      pg.query(text, params).then((r) => r.rows),
    // The callback form: `txn.query` builds the statement, the transaction runs
    // them in order and resolves to one row array per statement.
    transaction: (build: (txn: { query: typeof lazy }) => unknown[]) =>
      pg.transaction(async (tx) => {
        const results: unknown[] = [];
        for (const q of build({ query: lazy }) as ReturnType<typeof lazy>[]) {
          results.push((await tx.query(q.text, q.params)).rows);
        }
        return results;
      }),
  } as never;
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.query(
    'TRUNCATE index_candles_1m, index_candles_1m_revisions RESTART IDENTITY',
  );
});

const COLUMNS = [
  'symbol',
  'date',
  'timestamp',
  'open',
  'high',
  'low',
  'close',
  'volume',
  'market_time',
  'source',
] as const;

interface CandleRow extends Record<string, unknown> {
  symbol: string;
  date: string;
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  market_time: string;
  source: string | null;
}

/** The four minutes the cases write, 15:30 to 15:33 UTC. */
const MINUTES = ['15:30', '15:31', '15:32', '15:33'] as const;

const bar = (
  hhmm: string,
  close: number,
  source: string | null,
): CandleRow => ({
  symbol: 'SPX',
  date: '2026-12-01',
  timestamp: `2026-12-01T${hhmm}:00Z`,
  open: close - 1,
  high: close + 1,
  low: close - 2,
  close,
  volume: 100,
  market_time: 'r',
  source,
});

/** What the stored rows hold: every close differs from NEW_CLOSE. */
const STORED_CLOSE = 6000;
/** What the writer sends for all four minutes. */
const NEW_CLOSE = 6010;

/** Stored: 15:30 schwab, 15:31 etf_live, 15:32 history (NULL); 15:33 missing. */
async function seedStoredRows(): Promise<void> {
  for (const [hhmm, source] of [
    ['15:30', 'schwab'],
    ['15:31', 'etf_live'],
    ['15:32', null],
  ] as const) {
    const row = bar(hhmm, STORED_CLOSE, source);
    await pg.query(
      `INSERT INTO index_candles_1m
         (symbol, date, timestamp, open, high, low, close, volume,
          market_time, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      COLUMNS.map((c) => row[c]),
    );
  }
}

/** Four schwab rows, one per minute, every close NEW_CLOSE. */
const schwabRows = (): CandleRow[] =>
  MINUTES.map((hhmm) => bar(hhmm, NEW_CLOSE, 'schwab'));

const upsert = (
  rows: CandleRow[],
  extra: { conflictWhere?: string; chunkSize?: number } = {},
) =>
  bulkUpsert<CandleRow>({
    sql,
    table: 'index_candles_1m',
    columns: COLUMNS,
    rows,
    conflictTarget: '(symbol, date, timestamp)',
    revisionLog: { table: 'index_candles_1m_revisions', writer: 'test' },
    ...extra,
  });

/** The table, one [minute, close, source] per row. */
const stored = async () =>
  (
    await pg.query<{ ts: string; close: string; source: string | null }>(
      `SELECT to_char(timestamp AT TIME ZONE 'UTC', 'HH24:MI') AS ts,
              close::text, source
         FROM index_candles_1m ORDER BY timestamp`,
    )
  ).rows.map((r) => [r.ts, Number(r.close), r.source]);

/** The log, one [minute, writer, is_first] per revision, in write order. */
const logged = async () =>
  (
    await pg.query<{ ts: string; writer: string; is_first: boolean }>(
      `SELECT to_char(timestamp AT TIME ZONE 'UTC', 'HH24:MI') AS ts,
              writer, is_first
         FROM index_candles_1m_revisions ORDER BY id`,
    )
  ).rows.map((r) => [r.ts, r.writer, r.is_first]);

describe("bulkUpsert's conflictWhere fence on index_candles_1m", () => {
  it('rewrites only the etf_live row, inserts the missing one, and leaves schwab and NULL rows alone', async () => {
    await seedStoredRows();

    const result = await upsert(schwabRows(), {
      conflictWhere: "index_candles_1m.source = 'etf_live'",
    });

    // Missing row inserted, etf_live row rewritten; the schwab row and the
    // history row were fenced out (their closes differ from the new ones, so
    // the change guard alone would have rewritten both).
    expect(result).toEqual({ rows: 4, inserted: 1, updated: 1, unchanged: 2 });
    expect(await stored()).toEqual([
      ['15:30', STORED_CLOSE, 'schwab'],
      ['15:31', NEW_CLOSE, 'schwab'],
      ['15:32', STORED_CLOSE, null],
      ['15:33', NEW_CLOSE, 'schwab'],
    ]);
    // Exactly two revisions: the fenced-out rows are not logged.
    expect(await logged()).toEqual([
      ['15:31', 'test', false],
      ['15:33', 'test', true],
    ]);
  });

  it('with a NOT NULL fence leaves only the history row alone', async () => {
    await seedStoredRows();

    const result = await upsert(schwabRows(), {
      conflictWhere: 'index_candles_1m.source IS NOT NULL',
    });

    expect(result).toEqual({ rows: 4, inserted: 1, updated: 2, unchanged: 1 });
    expect(await stored()).toEqual([
      ['15:30', NEW_CLOSE, 'schwab'],
      ['15:31', NEW_CLOSE, 'schwab'],
      ['15:32', STORED_CLOSE, null],
      ['15:33', NEW_CLOSE, 'schwab'],
    ]);
    expect(await logged()).toEqual([
      ['15:30', 'test', false],
      ['15:31', 'test', false],
      ['15:33', 'test', true],
    ]);
  });

  it('applies the fence in every chunk of a multi-chunk run and sums the counts', async () => {
    await seedStoredRows();

    const result = await upsert(schwabRows(), {
      conflictWhere: "index_candles_1m.source = 'etf_live'",
      chunkSize: 2,
    });

    expect(result).toEqual({ rows: 4, inserted: 1, updated: 1, unchanged: 2 });
    expect(await stored()).toEqual([
      ['15:30', STORED_CLOSE, 'schwab'],
      ['15:31', NEW_CLOSE, 'schwab'],
      ['15:32', STORED_CLOSE, null],
      ['15:33', NEW_CLOSE, 'schwab'],
    ]);
    expect(await logged()).toHaveLength(2);
  });

  it('still skips an unchanged row the fence lets through (the change guard stays)', async () => {
    // An etf_live row that already holds exactly what is sent: the fence
    // admits it, the guard does not rewrite it. `source` is an update column,
    // so the sent row must carry the stored source to be identical.
    const row = bar('15:31', NEW_CLOSE, 'etf_live');
    await pg.query(
      `INSERT INTO index_candles_1m
         (symbol, date, timestamp, open, high, low, close, volume,
          market_time, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      COLUMNS.map((c) => row[c]),
    );

    const result = await upsert([row], {
      conflictWhere: "index_candles_1m.source = 'etf_live'",
    });

    expect(result).toEqual({ rows: 1, inserted: 0, updated: 0, unchanged: 1 });
    expect(await logged()).toEqual([]);
  });

  it('fences a plain upsert too (no revision log)', async () => {
    await seedStoredRows();

    const result = await bulkUpsert<CandleRow>({
      sql,
      table: 'index_candles_1m',
      columns: COLUMNS,
      rows: schwabRows(),
      conflictTarget: '(symbol, date, timestamp)',
      conflictWhere: "index_candles_1m.source = 'etf_live'",
    });

    expect(result).toEqual({ rows: 4 });
    expect(await stored()).toEqual([
      ['15:30', STORED_CLOSE, 'schwab'],
      ['15:31', NEW_CLOSE, 'schwab'],
      ['15:32', STORED_CLOSE, null],
      ['15:33', NEW_CLOSE, 'schwab'],
    ]);
  });

  it('without a fence rewrites every stored row (the fence is what held the others back)', async () => {
    await seedStoredRows();

    const result = await upsert(schwabRows());

    expect(result).toEqual({ rows: 4, inserted: 1, updated: 3, unchanged: 0 });
    expect((await stored()).map((r) => r[1])).toEqual([
      NEW_CLOSE,
      NEW_CLOSE,
      NEW_CLOSE,
      NEW_CLOSE,
    ]);
  });

  it('throws on a fence that is not valid SQL and leaves the table as it was', async () => {
    await seedStoredRows();

    await expect(
      upsert(schwabRows(), { conflictWhere: 'index_candles_1m.nope = 1' }),
    ).rejects.toThrow(/nope/);

    expect(await stored()).toEqual([
      ['15:30', STORED_CLOSE, 'schwab'],
      ['15:31', STORED_CLOSE, 'etf_live'],
      ['15:32', STORED_CLOSE, null],
    ]);
    expect(await logged()).toEqual([]);
  });
});
