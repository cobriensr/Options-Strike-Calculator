// @vitest-environment node

/**
 * settle-index-candles end to end over REAL SQL: the handler, its three reads
 * (the floor's `MIN(date)`, the stored rows by `date`, the ETF bars by a
 * timestamptz range) and its fenced writes through `writeIndexRows` run
 * unchanged against pglite (real Postgres in WASM), on index_candles_1m,
 * index_candles_1m_revisions and etf_candles_1m as the real migrations build
 * them (#52, #54, #112-#114, #123, #216 and #94). Only Schwab, the alerts, the
 * logger, Sentry and Axiom are mocked, at their modules. The session time zone
 * is not New York's, so no read can lean on it. The mocked-database cron test
 * (settle-index-candles.test.ts) can only match SQL text; here the stored
 * rows decide what is read and what lands.
 *
 * Spec: docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md,
 * section 4.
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

import { mockRequest, mockResponse } from './helpers';
import { applyMigration, neonOverPglite } from './pglite-migrations';

const holder = vi.hoisted(() => ({ sql: null as unknown }));

vi.mock('../_lib/db.js', () => ({
  getDb: () => holder.sql,
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
  metrics: { increment: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({ reportCronRun: vi.fn() }));

vi.mock('../_lib/schwab-fetch.js', () => ({ schwabFetch: vi.fn() }));

vi.mock('../_lib/index-candle-alerts.js', () => ({
  alertOncePerSession: vi.fn(),
}));

import handler from '../cron/settle-index-candles.js';
import { Sentry } from '../_lib/sentry.js';
import { schwabFetch } from '../_lib/schwab-fetch.js';
import { alertOncePerSession } from '../_lib/index-candle-alerts.js';
import { LIVE_WRITER } from '../_lib/index-candles-write.js';

// Tuesday 2026-12-08 21:10Z, 16:10 ET (EST). The live cron first wrote 12-04,
// so the settle takes 12-04 and 12-07 and fills 12-08.
const RUN_AT = new Date('2026-12-08T21:10:00.000Z');
const FLOOR = '2026-12-04';
const DAYS = ['2026-12-04', '2026-12-07', '2026-12-08'];
const MIN = 60_000;

type Stored = 'SPX' | 'NDX';
const SCHWAB_OF = { SPX: '$SPX', NDX: '$NDX' } as const;
const BASE = { SPX: 6000, NDX: 21000, SPY: 600, QQQ: 500 } as const;

/** Start (epoch ms) and ISO of regular minute `i` of `day` (EST: 14:30Z). */
const at = (day: string, i: number): number =>
  Date.parse(`${day}T14:30:00.000Z`) + i * MIN;
const iso = (day: string, i: number): string =>
  new Date(at(day, i)).toISOString();
const MINUTES = Array.from({ length: 390 }, (_, i) => i);

/** Schwab's bar for minute `i`; it moves every minute. */
const indexBar = (symbol: Stored, i: number) => {
  const b = BASE[symbol] + i;
  return { open: b, high: b + 1, low: b - 1, close: b + 0.5 };
};

/** etf_candles_1m's bar for minute `i`. */
const etfBar = (ticker: 'SPY' | 'QQQ', i: number) => {
  const b = BASE[ticker] + i;
  return { open: b, high: b + 0.5, low: b - 0.5, close: b + 0.25 };
};

let pg: PGlite;

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of [52, 54, 112, 113, 114, 123, 216, 94]) {
    await applyMigration(pg, id);
  }
  await pg.query(`SET TimeZone = 'America/Los_Angeles'`);
  holder.sql = neonOverPglite(pg);
}, 60_000);

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await pg.query(
    'TRUNCATE index_candles_1m, index_candles_1m_revisions, etf_candles_1m RESTART IDENTITY',
  );
  vi.resetAllMocks();
  vi.mocked(alertOncePerSession).mockResolvedValue('sent');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(RUN_AT);
  process.env.CRON_SECRET = 'test-secret';
  vi.mocked(schwabFetch).mockImplementation(((path: string) => {
    const schwab = new URLSearchParams(path.split('?')[1]).get('symbol');
    const symbol = schwab === '$SPX' ? 'SPX' : 'NDX';
    return Promise.resolve({
      ok: true as const,
      data: {
        symbol: SCHWAB_OF[symbol],
        empty: false,
        candles: DAYS.flatMap((day) =>
          MINUTES.map((i) => ({
            ...indexBar(symbol, i),
            volume: 0,
            datetime: at(day, i),
          })),
        ),
      },
    });
  }) as never);
});

afterEach(() => {
  vi.useRealTimers();
});

interface StoredSeed {
  symbol: Stored;
  day: string;
  i: number;
  close: number;
  volume: number;
  source: string | null;
}

/** What the live cron stored: every minute of DAYS, edited by `edit`. */
async function seedStored(
  edit: (s: StoredSeed) => StoredSeed | null = (s) => s,
): Promise<void> {
  const rows = (['SPX', 'NDX'] as const).flatMap((symbol) =>
    DAYS.flatMap((day) =>
      MINUTES.flatMap((i) => {
        const row = edit({
          symbol,
          day,
          i,
          close: indexBar(symbol, i).close,
          volume: 1000 + i,
          source: 'schwab',
        });
        return row === null ? [] : [row];
      }),
    ),
  );
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time, source)
     SELECT s, d, t, o, h, l, c, v, 'r', src
     FROM unnest($1::text[], $2::date[], $3::timestamptz[], $4::numeric[],
                 $5::numeric[], $6::numeric[], $7::numeric[], $8::bigint[],
                 $9::text[]) AS u(s, d, t, o, h, l, c, v, src)`,
    [
      rows.map((r) => r.symbol),
      rows.map((r) => r.day),
      rows.map((r) => iso(r.day, r.i)),
      rows.map((r) => indexBar(r.symbol, r.i).open),
      rows.map((r) => indexBar(r.symbol, r.i).high),
      rows.map((r) => indexBar(r.symbol, r.i).low),
      rows.map((r) => r.close),
      rows.map((r) => r.volume),
      rows.map((r) => r.source),
    ],
  );
}

/** etf_candles_1m for DAYS; `volume` may change one bar's volume. */
async function seedEtf(
  volume: (ticker: string, day: string, i: number) => number = (_t, _d, i) =>
    1000 + i,
): Promise<void> {
  const rows = (['SPY', 'QQQ'] as const).flatMap((ticker) =>
    DAYS.flatMap((day) => MINUTES.map((i) => ({ ticker, day, i }))),
  );
  await pg.query(
    `INSERT INTO etf_candles_1m (ticker, timestamp, open, high, low, close, volume)
     SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::numeric[],
                          $4::numeric[], $5::numeric[], $6::numeric[], $7::bigint[])`,
    [
      rows.map((r) => r.ticker),
      rows.map((r) => iso(r.day, r.i)),
      rows.map((r) => etfBar(r.ticker, r.i).open),
      rows.map((r) => etfBar(r.ticker, r.i).high),
      rows.map((r) => etfBar(r.ticker, r.i).low),
      rows.map((r) => etfBar(r.ticker, r.i).close),
      rows.map((r) => volume(r.ticker, r.day, r.i)),
    ],
  );
}

/** One revision-log row dated `day`, as `writer` left it. */
async function seedRevision(day: string, writer: string): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m_revisions
       (symbol, date, timestamp, open, high, low, close, volume, market_time,
        source, writer, is_first)
     VALUES ('SPX', $1, $2, 1, 1, 1, 1, 0, 'r', 'schwab', $3, true)`,
    [day, `${day}T14:30:00.000Z`, writer],
  );
}

async function storedRow(symbol: Stored, day: string, i: number) {
  const { rows } = await pg.query<{
    close: number;
    volume: number;
    source: string | null;
  }>(
    `SELECT close::float8 AS close, volume::int AS volume, source
     FROM index_candles_1m WHERE symbol = $1 AND timestamp = $2`,
    [symbol, iso(day, i)],
  );
  return rows[0];
}

const run = async () => {
  const res = mockResponse();
  await handler(
    mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
      query: {},
    } as never),
    res,
  );
  return res._json as Record<string, any>;
};

describe('settle-index-candles over real SQL', () => {
  it('reads the floor, the stored rows and the ETF bars, and writes only through its fences', async () => {
    // The floor is the earliest session the live cron wrote, not an earlier
    // row of another writer.
    await seedRevision('2026-11-20', 'seed');
    await seedRevision('2026-12-01', 'settle-index-candles');
    await seedRevision('2026-12-07', LIVE_WRITER);
    await seedRevision(FLOOR, LIVE_WRITER);
    await seedStored((s) => {
      if (s.symbol !== 'SPX') return s;
      // 12-04: a row written before migration #216 (source NULL).
      if (s.day === '2026-12-04' && s.i === 10) {
        return { ...s, close: 1, source: null };
      }
      // 12-07: a fallback bar the day's own fill pass never replaced.
      if (s.day === '2026-12-07' && s.i === 20) {
        return { ...s, close: 9999, source: 'etf_live' };
      }
      // 12-08: a fallback bar, a missing minute, and a Schwab bar.
      if (s.day === '2026-12-08' && s.i === 30) {
        return { ...s, close: 9999, source: 'etf_live' };
      }
      if (s.day === '2026-12-08' && s.i === 31) return null;
      if (s.day === '2026-12-08' && s.i === 50) return { ...s, close: 1234 };
      return s;
    });
    // 12-07: UW's final volume for one SPY minute differs from the stored.
    await seedEtf((ticker, day, i) =>
      ticker === 'SPY' && day === '2026-12-07' && i === 40 ? 5555 : 1000 + i,
    );

    const out = await run();

    expect(out).toMatchObject({
      status: 'success',
      floor: FLOOR,
      sessions: DAYS,
      today: '2026-12-08',
      rows: 4,
    });
    expect(out.spx).toMatchObject({
      filled: 2,
      unfilled: 0,
      settled: 2,
      healed: 1,
      revisedSchwab: 0,
      stored: 4,
    });
    expect(out.ndx).toMatchObject({ filled: 0, settled: 2, stored: 0 });

    // The NULL-source row and the 12-08 Schwab row are left as they were.
    expect(await storedRow('SPX', '2026-12-04', 10)).toEqual({
      close: 1,
      volume: 1010,
      source: null,
    });
    expect(await storedRow('SPX', '2026-12-08', 50)).toEqual({
      close: 1234,
      volume: 1050,
      source: 'schwab',
    });
    // Healed, re-volumed, filled and inserted rows carry Schwab's bar.
    expect(await storedRow('SPX', '2026-12-07', 20)).toEqual({
      close: 6020.5,
      volume: 1020,
      source: 'schwab',
    });
    expect(await storedRow('SPX', '2026-12-07', 40)).toEqual({
      close: 6040.5,
      volume: 5555,
      source: 'schwab',
    });
    expect(await storedRow('SPX', '2026-12-08', 30)).toEqual({
      close: 6030.5,
      volume: 1030,
      source: 'schwab',
    });
    expect(await storedRow('SPX', '2026-12-08', 31)).toEqual({
      close: 6031.5,
      volume: 1031,
      source: 'schwab',
    });

    // One revision per changed row, under the settle's writer.
    const { rows: logged } = await pg.query<{
      timestamp: Date;
      is_first: boolean;
    }>(
      `SELECT timestamp, is_first FROM index_candles_1m_revisions
       WHERE writer = 'settle-index-candles' AND symbol = 'SPX'
         AND date >= $1
       ORDER BY timestamp`,
      [FLOOR],
    );
    expect(logged.map((r) => [r.timestamp.toISOString(), r.is_first])).toEqual([
      [iso('2026-12-07', 20), false],
      [iso('2026-12-07', 40), false],
      [iso('2026-12-08', 30), false],
      [iso('2026-12-08', 31), true],
    ]);

    // The one late-healed session is SPX 12-07; nothing else alerts.
    expect(
      vi
        .mocked(alertOncePerSession)
        .mock.calls.map(([a]) => [a.kind, a.symbol, a.date]),
    ).toEqual([['late_healed', 'SPX', '2026-12-07']]);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('settles nothing and fetches nothing before the live cron wrote a session', async () => {
    await seedRevision('2026-11-20', 'seed');
    await seedStored();

    const out = await run();

    expect(out).toMatchObject({
      status: 'success',
      reason: 'no_switched_session_yet',
      floor: null,
    });
    expect(schwabFetch).not.toHaveBeenCalled();
    const { rows } = await pg.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM index_candles_1m_revisions
       WHERE writer = 'settle-index-candles'`,
    );
    expect(rows[0]!.n).toBe(0);
  });
});
