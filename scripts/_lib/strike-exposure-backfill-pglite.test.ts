// @vitest-environment node

/**
 * REAL-SQL test of the write scripts/backfill-strike-exposure.ts makes: the
 * statement `storeRows` builds from STRIKE_EXPOSURE_TARGET, run in pglite
 * (Postgres in WASM) on strike_exposures built from the real migration #8. The
 * other tests see only the statement text; this one pins what the table does
 * with it: the stored values, the conflict key (a re-run adds nothing, a live
 * row is left as it is, another timestamp is a new row) and the 500-row
 * statements.
 *
 * The session runs in America/Chicago, not Neon's UTC, so a date or timestamp
 * that silently followed the session time zone would fail here.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { applyMigration } from '../../api/__tests__/pglite-migrations';
import type { StrikeAllRow as StrikeRow } from '../../api/_lib/strike-all-fetch.js';
import { storeRows, type QueryHandle } from './backfill-cli.mjs';
import {
  STRIKE_EXPOSURE_TARGET,
  toStrikeExposureRows,
  type StorePlan,
} from './strike-exposure-backfill.js';

let pg: PGlite;
let sql: QueryHandle;

beforeAll(async () => {
  pg = await PGlite.create();
  await applyMigration(pg, 8);
  await pg.exec(`SET TIME ZONE 'America/Chicago'`);
  // The one method the script's neon handle is used through.
  sql = { query: (text, values) => pg.query(text, values).then((r) => r.rows) };
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.exec('TRUNCATE strike_exposures RESTART IDENTITY');
});

const DATE = '2026-07-23';
const TIMESTAMP = '2026-07-23T20:15:00.000Z';

function strikeRow(strike: string): StrikeRow {
  return {
    strike,
    price: '6399',
    time: '2026-07-23T20:15:00Z',
    call_gamma_oi: '500000.1234',
    put_gamma_oi: '-300000',
    call_gamma_ask: '1',
    call_gamma_bid: '2',
    put_gamma_ask: '3',
    put_gamma_bid: '4',
    call_charm_oi: '5',
    put_charm_oi: '6',
    call_charm_ask: '7',
    call_charm_bid: '8',
    put_charm_ask: '9',
    put_charm_bid: '10',
    call_delta_oi: '11',
    put_delta_oi: '12',
    call_vanna_oi: '13',
    put_vanna_oi: '14',
  };
}

function plan(strikes: string[], timestamp = TIMESTAMP): StorePlan {
  return {
    action: 'store',
    rows: strikes.map(strikeRow),
    timestamp,
    price: 6400.5,
    strikeMin: 0,
    strikeMax: 0,
  };
}

const write = (p: StorePlan, expiry = DATE, ticker: 'SPX' = 'SPX') =>
  storeRows(
    sql,
    STRIKE_EXPOSURE_TARGET,
    toStrikeExposureRows(p, ticker, expiry, DATE),
    {
      dryRun: false,
    },
  );

const stored = async () =>
  (
    await pg.query<Record<string, string>>(
      `SELECT to_char(date, 'YYYY-MM-DD') AS date,
              to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS ts,
              ticker, to_char(expiry, 'YYYY-MM-DD') AS expiry,
              strike::text AS strike, price::text AS price,
              call_gamma_oi::text AS call_gamma_oi, put_vanna_oi::text AS put_vanna_oi
         FROM strike_exposures ORDER BY expiry, strike`,
    )
  ).rows;

describe('a strike_exposures backfill write', () => {
  it('stores the day, the 5-minute timestamp, the expiry, the strike, the helper spot as price and the greeks', async () => {
    const taken = await write(plan(['6395', '6400']), '2026-07-24');

    expect(taken).toBe(2);
    expect(await stored()).toEqual([
      {
        date: DATE,
        ts: '2026-07-23T20:15:00Z',
        ticker: 'SPX',
        expiry: '2026-07-24',
        strike: '6395.00',
        // The helper spot (6400.5), not the row's own 6399.
        price: '6400.50',
        call_gamma_oi: '500000.1234',
        put_vanna_oi: '14.0000',
      },
      expect.objectContaining({ strike: '6400.00' }),
    ]);
  });

  it('a re-run adds nothing: ON CONFLICT on the unique key does nothing', async () => {
    await write(plan(['6395', '6400']));

    const again = await write(plan(['6395', '6400']));

    expect(again).toBe(0);
    expect(await stored()).toHaveLength(2);
  });

  it('a row a live run already stored under the same key is left as it was', async () => {
    await pg.query(
      `INSERT INTO strike_exposures (date, timestamp, ticker, expiry, strike, price, call_gamma_oi)
       VALUES ($1, $2, 'SPX', $1, 6400, 1234, 42)`,
      [DATE, TIMESTAMP],
    );

    const taken = await write(plan(['6395', '6400']));

    expect(taken).toBe(1);
    const rows = await stored();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.strike === '6400.00')).toMatchObject({
      price: '1234.00',
      call_gamma_oi: '42.0000',
    });
  });

  it('another timestamp, expiry or ticker is another row', async () => {
    await write(plan(['6400']));

    const later = await write(plan(['6400'], '2026-07-23T20:20:00.000Z'));
    const nextExpiry = await write(plan(['6400']), '2026-07-24');

    expect([later, nextExpiry]).toEqual([1, 1]);
    expect(await stored()).toHaveLength(3);
  });

  it('writes a ladder over 500 rows as 500-row statements, all of it, once', async () => {
    const strikes = Array.from({ length: 1201 }, (_, i) => String(1000 + i));

    expect(await write(plan(strikes))).toBe(1201);
    expect(await write(plan(strikes))).toBe(0);

    const { rows } = await pg.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM strike_exposures',
    );
    expect(rows[0]!.n).toBe('1201');
  });
});
