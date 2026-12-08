// @vitest-environment node

/**
 * REAL-SQL test of `writeIndexRows`, the one write both index-candle crons
 * use, on index_candles_1m and index_candles_1m_revisions as the real
 * migrations #52, #54, #112, #113, #114, #123 and #216 build them, in pglite
 * (real Postgres in WASM). The cron tests mock the driver and see only the
 * statement text; here the statements run, so the fence and the revision log
 * decide what lands.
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

import { applyMigration } from './pglite-migrations';

vi.mock('../_lib/db.js', () => ({
  withDbRetry: vi.fn(<T>(fn: () => Promise<T>): Promise<T> => fn()),
}));

import { withDbRetry } from '../_lib/db.js';
import {
  DEMOTE_FENCE,
  FALLBACK_FENCE,
  INDEX_DB_ATTEMPT_TIMEOUT_MS,
  LIVE_WRITER,
  SCHWAB_FENCE,
  writeIndexRows,
} from '../_lib/index-candles-write.js';
import type { BarSource, IndexBarRow } from '../_lib/index-bar-rules.js';

let pg: PGlite;
// The two methods bulkUpsert uses on the neon handle, over pglite.
let sql: Parameters<typeof writeIndexRows>[0];

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of [52, 54, 112, 113, 114, 123, 216]) {
    await applyMigration(pg, id);
  }
  await pg.query(`SET TimeZone = 'UTC'`);
  sql = {
    query: (text: string, params: unknown[] = []) =>
      pg.query(text, params).then((r) => r.rows),
  } as never;
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  vi.mocked(withDbRetry).mockClear();
  await pg.query(
    'TRUNCATE index_candles_1m, index_candles_1m_revisions RESTART IDENTITY',
  );
});

const DAY = '2026-12-08';
/** Start of regular minute `i` of DAY (EST: 09:30 ET is 14:30Z). */
const ts = (i: number): string =>
  new Date(Date.parse(`${DAY}T14:30:00.000Z`) + i * 60_000).toISOString();

/** A Schwab row for minute `i`, closing at `close`. */
const row = (i: number, close: number): IndexBarRow => ({
  symbol: 'SPX',
  date: DAY,
  timestamp: ts(i),
  open: 6000,
  high: 6010,
  low: 5990,
  close,
  volume: 100,
  market_time: 'r',
  source: 'schwab',
});

/** Store minute `i` as an earlier writer left it. */
async function seed(
  i: number,
  close: number,
  source: BarSource | null,
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time, source)
     VALUES ('SPX', $1, $2, 6000, 6010, 5990, $3, 100, 'r', $4)`,
    [DAY, ts(i), close, source],
  );
}

async function stored(i: number) {
  const { rows } = await pg.query<{ close: number; source: string | null }>(
    `SELECT close::float8 AS close, source FROM index_candles_1m
     WHERE symbol = 'SPX' AND timestamp = $1`,
    [ts(i)],
  );
  return rows[0];
}

async function revisions() {
  const { rows } = await pg.query<{
    timestamp: Date;
    close: number;
    source: string | null;
    writer: string;
    is_first: boolean;
  }>(
    `SELECT timestamp, close::float8 AS close, source, writer, is_first
     FROM index_candles_1m_revisions ORDER BY id`,
  );
  return rows.map((r) => ({ ...r, timestamp: r.timestamp.toISOString() }));
}

describe('the fences the two crons share', () => {
  // The crons pass these to the statement as SQL text, so a changed string
  // is a changed write rule: they are pinned whole, and the tests below run
  // each one over real rows.
  it('are the three SQL booleans over index_candles_1m the crons write under', () => {
    expect(SCHWAB_FENCE).toBe('index_candles_1m.source IS NOT NULL');
    expect(FALLBACK_FENCE).toBe("index_candles_1m.source = 'etf_live'");
    expect(DEMOTE_FENCE).toBe("index_candles_1m.source = 'schwab'");
  });
});

describe('writeIndexRows over real SQL', () => {
  it('inserts new rows and logs each one as first, under the writer', async () => {
    const out = await writeIndexRows(sql, [row(0, 6001), row(1, 6002)], {
      fence: SCHWAB_FENCE,
      writer: 'settle-index-candles',
    });

    expect(out).toEqual({ rows: 2, inserted: 2, updated: 0, unchanged: 0 });
    expect(await stored(1)).toEqual({ close: 6002, source: 'schwab' });
    expect(await revisions()).toEqual([
      {
        timestamp: ts(0),
        close: 6001,
        source: 'schwab',
        writer: 'settle-index-candles',
        is_first: true,
      },
      {
        timestamp: ts(1),
        close: 6002,
        source: 'schwab',
        writer: 'settle-index-candles',
        is_first: true,
      },
    ]);
  });

  it('rewrites and logs only a row whose values changed', async () => {
    await seed(0, 6001, 'schwab');
    await seed(1, 6002, 'schwab');

    const out = await writeIndexRows(sql, [row(0, 6001), row(1, 6009)], {
      fence: SCHWAB_FENCE,
      writer: LIVE_WRITER,
    });

    expect(out).toEqual({ rows: 2, inserted: 0, updated: 1, unchanged: 1 });
    expect(await stored(1)).toEqual({ close: 6009, source: 'schwab' });
    expect(await revisions()).toEqual([
      {
        timestamp: ts(1),
        close: 6009,
        source: 'schwab',
        writer: LIVE_WRITER,
        is_first: false,
      },
    ]);
  });

  it('the IS NOT NULL fence leaves a NULL-source row untouched and unlogged', async () => {
    await seed(0, 5000, null); // written before migration #216
    await seed(1, 5000, 'etf_live');

    const out = await writeIndexRows(sql, [row(0, 6001), row(1, 6002)], {
      fence: SCHWAB_FENCE,
      writer: 'settle-index-candles',
    });

    expect(out).toMatchObject({ inserted: 0, updated: 1, unchanged: 1 });
    expect(await stored(0)).toEqual({ close: 5000, source: null });
    expect(await stored(1)).toEqual({ close: 6002, source: 'schwab' });
    expect((await revisions()).map((r) => r.timestamp)).toEqual([ts(1)]);
  });

  it("the = 'etf_live' fence leaves a schwab row untouched and replaces a fallback bar", async () => {
    await seed(0, 5000, 'schwab');
    await seed(1, 5000, 'etf_live');

    const out = await writeIndexRows(sql, [row(0, 6001), row(1, 6002)], {
      fence: FALLBACK_FENCE,
      writer: 'settle-index-candles',
    });

    expect(out).toMatchObject({ inserted: 0, updated: 1, unchanged: 1 });
    expect(await stored(0)).toEqual({ close: 5000, source: 'schwab' });
    expect(await stored(1)).toEqual({ close: 6002, source: 'schwab' });
    expect(await revisions()).toEqual([
      {
        timestamp: ts(1),
        close: 6002,
        source: 'schwab',
        writer: 'settle-index-candles',
        is_first: false,
      },
    ]);
  });

  it("the = 'schwab' fence replaces a schwab row and leaves a fallback and a NULL-source row", async () => {
    await seed(0, 5000, 'schwab');
    await seed(1, 5000, 'etf_live');
    await seed(2, 5000, null);
    const demoted = (i: number, close: number): IndexBarRow => ({
      ...row(i, close),
      source: 'etf_live',
    });

    const out = await writeIndexRows(
      sql,
      [demoted(0, 6001), demoted(1, 6002), demoted(2, 6003)],
      { fence: DEMOTE_FENCE, writer: LIVE_WRITER },
    );

    expect(out).toMatchObject({ inserted: 0, updated: 1, unchanged: 2 });
    expect(await stored(0)).toEqual({ close: 6001, source: 'etf_live' });
    expect(await stored(1)).toEqual({ close: 5000, source: 'etf_live' });
    expect(await stored(2)).toEqual({ close: 5000, source: null });
    expect((await revisions()).map((r) => r.timestamp)).toEqual([ts(0)]);
  });

  // R4: a rejection is the caller's to handle, so it must come out unchanged
  // and leave nothing half written. A fence that names no column is a
  // statement Postgres refuses.
  it('rejects with the query error and writes and logs nothing when the statement fails', async () => {
    await seed(0, 5000, 'schwab');

    await expect(
      writeIndexRows(sql, [row(0, 6001), row(1, 6002)], {
        fence: 'index_candles_1m.no_such_column IS NOT NULL',
        writer: LIVE_WRITER,
      }),
    ).rejects.toThrow(/no_such_column/);

    expect(await stored(0)).toEqual({ close: 5000, source: 'schwab' });
    expect(await stored(1)).toBeUndefined();
    expect(await revisions()).toEqual([]);
  });

  it('retries through withDbRetry with the index-candle attempt budget', async () => {
    await writeIndexRows(sql, [row(0, 6001)], {
      fence: SCHWAB_FENCE,
      writer: 'settle-index-candles',
    });

    expect(withDbRetry).toHaveBeenCalledTimes(1);
    expect(vi.mocked(withDbRetry).mock.calls[0]!.slice(1)).toEqual([
      2,
      INDEX_DB_ATTEMPT_TIMEOUT_MS,
    ]);
  });

  it('makes no query for no rows', async () => {
    const out = await writeIndexRows(sql, [], {
      fence: SCHWAB_FENCE,
      writer: 'settle-index-candles',
    });

    expect(out).toEqual({ rows: 0, inserted: 0, updated: 0, unchanged: 0 });
    expect(await revisions()).toEqual([]);
  });
});
