// @vitest-environment node

/**
 * H1 of the index-candle history tools (index-candle-h1.ts): a day's bars from
 * Schwab's saved file or one fetch, the plan through the settle planner with
 * `nullSource: 'replace'`, and the command that backs a day up, writes it under
 * `HISTORY_FENCE` as writer `history-h1` and commits it. The statements run in
 * pglite (real Postgres in WASM) on index_candles_1m, its revision log and
 * etf_candles_1m as the real migrations (#52, #54, #112-#114, #216, #94) build
 * them, so the fence, the log and the volume join are real. The session time
 * zone is not New York's, so no read can lean on it.
 *
 * Mocked at the module boundary: `node:child_process` (so the main checkout's
 * folder is found without git: `spawnSync` answers with a temp folder's
 * `.git`), the Neon retry wrapper (a passthrough), `@upstash/redis` (the token
 * record, so the real `getSchwabAccessToken` runs without a refresh), the
 * global `fetch` (Schwab), and `node:fs/promises`, which is real except where a
 * test asks a write to go wrong or to run a hook (the only way to make a backup
 * or a commit fail, or to move the clock between two days). The files go to a
 * temp folder per test. No Schwab, Redis or Neon call is real.
 *
 * Bars are synthetic: minute `i` of a full day closes at
 * `7000 + min(i, 390 - i) * 0.25`, so a day peaks at minute 195 (7048.75). The
 * 2026-11-05 session is EST (14:30Z-20:59Z, so 08:30-14:59 CT), and minute `i`
 * reads as 08:30 CT plus `i` minutes. The default clock is a Saturday, where
 * neither guard applies.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PGlite } from '@electric-sql/pglite';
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

import {
  applyMigration,
  neonOverPglite,
} from '../../api/__tests__/pglite-migrations';

const mocks = vi.hoisted(() => ({
  spawnSync: vi.fn(),
  fetch: vi.fn(),
  redisGet: vi.fn(),
  // A write to refuse, by path. Null: none.
  failWrite: null as RegExp | null,
  // Called with the path before every write: lets a test move the clock.
  onWrite: null as ((file: string) => void) | null,
}));

vi.mock('node:child_process', () => ({ spawnSync: mocks.spawnSync }));

vi.mock('../../api/_lib/db.js', () => ({
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('@upstash/redis', () => ({
  Redis: class {
    get(key: string): unknown {
      return mocks.redisGet(key);
    }
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    writeFile: (async (file: string, data: unknown, ...rest: unknown[]) => {
      mocks.onWrite?.(String(file));
      if (mocks.failWrite?.test(String(file))) {
        throw Object.assign(
          new Error('ENOSPC: no space left on device, write'),
          { code: 'ENOSPC' },
        );
      }
      await (actual.writeFile as (...args: unknown[]) => Promise<void>)(
        file,
        data,
        ...rest,
      );
    }) as typeof actual.writeFile,
  };
});

import type { NeonQueryFunction } from '@neondatabase/serverless';

import { LIVE_WRITER } from '../../api/_lib/index-candles-write.js';
import type { SettleCandle } from '../../api/_lib/schwab-minute-bars.js';
import {
  H1_FIRST_DAY,
  fetchSchwabDay,
  loadSchwabDay,
  planH1Day,
  runH1,
} from './index-candle-h1.js';
import { changedDays, runUndo } from './index-candle-history.js';

type Sql = NeonQueryFunction<false, false>;

let pg: PGlite;
let sql: Sql;
let tmp: string;

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of [52, 54, 112, 113, 114, 216, 94]) {
    await applyMigration(pg, id);
  }
  await pg.query(`SET TimeZone = 'America/Los_Angeles'`);
  sql = neonOverPglite(pg) as unknown as Sql;
}, 60_000);

afterAll(async () => {
  await pg.close();
});

const SATURDAY = '2026-12-12T16:00:00Z';
const SETTINGS = [
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'SCHWAB_CLIENT_ID',
  'SCHWAB_CLIENT_SECRET',
] as const;
const savedEnv: Partial<Record<(typeof SETTINGS)[number], string>> = {};

beforeEach(async () => {
  await pg.query(
    'TRUNCATE index_candles_1m, index_candles_1m_revisions, etf_candles_1m RESTART IDENTITY',
  );
  await setFloor(FLOOR);
  tmp = mkdtempSync(path.join(tmpdir(), 'index-candle-h1-'));
  // `git rev-parse --git-common-dir` from a worktree names the main checkout's
  // .git: here, the temp folder's.
  mocks.spawnSync.mockReset().mockReturnValue({
    status: 0,
    stdout: `${path.join(tmp, '.git')}\n`,
    stderr: '',
  });
  mocks.failWrite = null;
  mocks.onWrite = null;
  at(SATURDAY);
  for (const name of SETTINGS) savedEnv[name] = process.env[name];
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
  process.env.SCHWAB_CLIENT_ID = 'client-id';
  process.env.SCHWAB_CLIENT_SECRET = 'client-secret';
  // A token that is good for an hour: the real getSchwabAccessToken returns it
  // with no refresh.
  mocks.redisGet.mockReset().mockResolvedValue({
    accessToken: 'tok-123',
    refreshToken: 'refresh-456',
    expiresAt: Date.parse('2026-12-12T17:00:00Z'),
    refreshExpiresAt: Date.parse('2026-12-18T00:00:00Z'),
  });
  mocks.fetch.mockReset();
  vi.stubGlobal('fetch', mocks.fetch);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const name of SETTINGS) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await pg.query(
    'ALTER TABLE index_candles_1m DROP CONSTRAINT IF EXISTS reject_close',
  );
  rmSync(tmp, { recursive: true, force: true });
});

// ── Fixtures ───────────────────────────────────────────────

const MIN = 60_000;
const DAY = '2026-11-05'; // Thursday, EST
const DAY2 = '2026-11-06'; // Friday
const OCT_DAY = '2026-10-13'; // Tuesday, EDT: 13:30Z-19:59Z
const HALF_DAY = '2026-11-27'; // the day after Thanksgiving: closes 13:00 ET
const FLOOR = '2026-12-09';

const at = (iso: string): void => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
};

/** The session's open as ISO: 09:30 ET is 13:30Z until 11-01, then 14:30Z. */
const openZ = (day: string): string =>
  `${day}T${day < '2026-11-01' ? '13:30' : '14:30'}:00.000Z`;
const isoAt = (day: string, i: number): string =>
  new Date(Date.parse(openZ(day)) + i * MIN).toISOString();

/** Schwab's close at minute `i` of a full day. */
const schwabClose = (i: number): number => 7000 + Math.min(i, 390 - i) * 0.25;

interface FileCandle extends SettleCandle {
  volume: number;
}

/** Schwab's bar for minute `i`, as a saved file holds it (with its `volume: 0`). */
function fileBar(day: string, i: number, close = schwabClose(i)): FileCandle {
  return {
    open: close - 1,
    high: close + 2,
    low: close - 2,
    close,
    volume: 0,
    datetime: Date.parse(openZ(day)) + i * MIN,
  };
}

/** A flat bar (open = high = low = close) at minute `i`, as a frozen quote shows. */
function flatBar(day: string, i: number, price = 7010): FileCandle {
  return {
    open: price,
    high: price,
    low: price,
    close: price,
    volume: 0,
    datetime: Date.parse(openZ(day)) + i * MIN,
  };
}

/** A day's candles for minutes `0..count-1`, minus `without`, with `over` swapped in. */
function candles(
  day: string,
  {
    count = 390,
    without = [],
    over = {},
  }: {
    count?: number;
    without?: readonly number[];
    over?: Record<number, FileCandle>;
  } = {},
): FileCandle[] {
  return Array.from({ length: count }, (_, i) => i)
    .filter((i) => !without.includes(i))
    .map((i) => over[i] ?? fileBar(day, i));
}

const filesDir = (): string =>
  path.join(tmp, 'docs', 'tmp', 'spx-candle-repair', 'schwab-1m');
const historyDir = (): string =>
  path.join(tmp, 'docs', 'tmp', 'spx-candle-repair', 'history');
const fileOf = (symbol: string, day: string): string =>
  path.join(filesDir(), `${symbol}-${day}-schwab1m.json`);

/** Save a day's file as the capture left it (compact JSON). */
function saveFile(
  symbol: 'SPX' | 'NDX',
  day: string,
  list: readonly unknown[],
  over: Record<string, unknown> = {},
): void {
  mkdirSync(filesDir(), { recursive: true });
  writeFileSync(
    fileOf(symbol, day),
    JSON.stringify({
      symbol: `$${symbol}`,
      date: day,
      fetchedAt: '2026-11-28T07:53:04.592Z',
      source: 'schwab pricehistory minute 1',
      candles: list,
      ...over,
    }),
  );
}

/** The ETF's bars for `count` minutes of `day`: they move, and carry volume 1000 + i. */
async function seedEtf(
  day: string,
  count = 390,
  ticker = 'SPY',
): Promise<void> {
  await pg.query(
    `INSERT INTO etf_candles_1m (ticker, timestamp, open, high, low, close, volume)
     SELECT $1::text, $2::timestamptz + g * interval '1 minute',
            600 + g * 0.1, 601 + g * 0.1, 599 + g * 0.1, 600.5 + g * 0.1, 1000 + g
     FROM generate_series(0, $3::int - 1) AS g`,
    [ticker, openZ(day), count],
  );
}

/** Store `count` rows from minute `from` of `day`, all alike, as an earlier writer left them. */
async function seedStored(
  day: string,
  {
    from = 0,
    count,
    source,
    close = 5000,
    volume = 7,
    marketTime = 'r',
    symbol = 'SPX',
    startIso = openZ(day),
  }: {
    from?: number;
    count: number;
    source: string | null;
    close?: number;
    volume?: number;
    marketTime?: string;
    symbol?: string;
    startIso?: string;
  },
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time,
        source, created_at)
     SELECT $1::text, $2::date, $3::timestamptz + (g + $4::int) * interval '1 minute',
            $5::numeric, $5::numeric, $5::numeric, $5::numeric, $6::int,
            $7::text, $8::text, '2026-05-03T23:30:00Z'::timestamptz
     FROM generate_series(0, $9::int - 1) AS g`,
    [symbol, day, startIso, from, close, volume, marketTime, source, count],
  );
}

/** The scenario most tests share: a day of old rows of every source, and rows the run must not touch. */
async function seedMixedDay(day = DAY): Promise<void> {
  await seedStored(day, { from: 0, count: 100, source: null, close: 5000 });
  await seedStored(day, {
    from: 100,
    count: 100,
    source: 'etf_fit',
    close: 5100,
  });
  await seedStored(day, {
    from: 200,
    count: 100,
    source: 'etf_live',
    close: 5200,
  });
  // 300-379: no row at all. 380-389: already Schwab's, with other values.
  await seedStored(day, {
    from: 380,
    count: 10,
    source: 'schwab',
    close: 9000,
  });
  // Pre- and post-market rows, and the other symbol on the same day.
  await seedStored(day, {
    count: 1,
    source: null,
    close: 4000,
    marketTime: 'pr',
    startIso: `${day}T13:00:00.000Z`,
  });
  await seedStored(day, {
    count: 1,
    source: 'etf_fit',
    close: 4001,
    marketTime: 'po',
    startIso: `${day}T21:30:00.000Z`,
  });
  await seedStored(day, {
    count: 390,
    source: 'schwab',
    close: 9100,
    symbol: 'NDX',
  });
}

interface StoredRow {
  id: number;
  /** Minutes after the open of the day the row sits in. */
  i: number;
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string | null;
  market_time: string;
  created_at: string;
}

/** Every stored row of `symbol` on `day`, oldest first, with all it holds. */
async function stored(day = DAY, symbol = 'SPX'): Promise<StoredRow[]> {
  const { rows } = await pg.query<Omit<StoredRow, 'i'>>(
    `SELECT id,
            to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
            open::float8 AS open, high::float8 AS high, low::float8 AS low,
            close::float8 AS close, volume::float8 AS volume, source,
            market_time, created_at::text AS created_at
     FROM index_candles_1m
     WHERE symbol = $1 AND date = $2::date
     ORDER BY timestamp`,
    [symbol, day],
  );
  return rows.map((r) => ({
    ...r,
    i: (Date.parse(r.timestamp) - Date.parse(openZ(day))) / MIN,
  }));
}

const regularRows = (rows: StoredRow[]): StoredRow[] =>
  rows.filter((r) => r.market_time === 'r');

async function revisions(writer: string) {
  const { rows } = await pg.query<{
    timestamp: string;
    close: number;
    source: string | null;
    is_first: boolean;
  }>(
    `SELECT to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
            close::float8 AS close, source, is_first
     FROM index_candles_1m_revisions
     WHERE writer = $1
     ORDER BY id`,
    [writer],
  );
  return rows;
}

/** The live cron wrote from `date` on: the switch floor. */
async function setFloor(date: string): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m_revisions
       (symbol, date, timestamp, open, high, low, close, volume,
        market_time, source, writer, is_first)
     VALUES ('SPX', $1, $2, 1, 1, 1, 1, 1, 'r', 'schwab', $3, true)`,
    [date, `${date}T14:30:00.000Z`, LIVE_WRITER],
  );
}

const manifests = (): string[] =>
  existsSync(historyDir())
    ? readdirSync(historyDir()).filter((n) => n.endsWith('.manifest.json'))
    : [];

function readManifest(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(path.join(historyDir(), name), 'utf8'),
  ) as Record<string, unknown>;
}

/** Everything the run printed, one string. */
const text = (out: { lines: string[] }): string => out.lines.join('\n');

const ok = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

/** A run's counts of what it left behind: the files and the log. */
async function footprint(): Promise<{
  history: string[];
  saved: string[];
  revisions: number;
}> {
  const { rows } = await pg.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM index_candles_1m_revisions WHERE writer <> $1`,
    [LIVE_WRITER],
  );
  return {
    history: existsSync(historyDir()) ? readdirSync(historyDir()) : [],
    saved: existsSync(filesDir()) ? readdirSync(filesDir()) : [],
    revisions: rows[0]?.n ?? 0,
  };
}

// ── loadSchwabDay ──────────────────────────────────────────

describe('loadSchwabDay', () => {
  it('reads a saved file: every candle in it, and null when there is none', async () => {
    saveFile('SPX', DAY, candles(DAY));

    const loaded = await loadSchwabDay('SPX', DAY, filesDir());

    expect(loaded).toHaveLength(390);
    expect(loaded?.[0]).toEqual({
      open: 6999,
      high: 7002,
      low: 6998,
      close: 7000,
      datetime: Date.parse('2026-11-05T14:30:00.000Z'),
    });
    expect(await loadSchwabDay('SPX', DAY2, filesDir())).toBeNull();
    expect(await loadSchwabDay('NDX', DAY, filesDir())).toBeNull();
  });

  it('refuses a file for another symbol or date', async () => {
    saveFile('SPX', DAY, candles(DAY), { symbol: '$NDX' });
    await expect(loadSchwabDay('SPX', DAY, filesDir())).rejects.toThrow(
      /SPX-2026-11-05-schwab1m\.json is for symbol "\$NDX", not \$SPX/,
    );

    saveFile('NDX', DAY2, candles(DAY2), { symbol: '$SPX' });
    await expect(loadSchwabDay('NDX', DAY2, filesDir())).rejects.toThrow(
      /is for symbol "\$SPX", not \$NDX/,
    );

    saveFile('SPX', DAY2, candles(DAY2), { date: DAY });
    await expect(loadSchwabDay('SPX', DAY2, filesDir())).rejects.toThrow(
      /SPX-2026-11-06-schwab1m\.json is for date "2026-11-05", not 2026-11-06/,
    );

    // A file with no symbol or date at all is refused too.
    mkdirSync(filesDir(), { recursive: true });
    writeFileSync(fileOf('SPX', '2026-11-09'), JSON.stringify({ candles: [] }));
    await expect(
      loadSchwabDay('SPX', '2026-11-09', filesDir()),
    ).rejects.toThrow(/is for symbol undefined/);
  });

  it.each([
    ['not JSON', '{"symbol":"$SPX","da', /is not valid JSON/],
    [
      'an empty candle list',
      JSON.stringify({ symbol: '$SPX', date: DAY, candles: [] }),
      /is unusable: Schwab pricehistory returned no candles/,
    ],
    [
      'a candle with a missing field',
      JSON.stringify({
        symbol: '$SPX',
        date: DAY,
        candles: [fileBar(DAY, 0), { open: 1, high: 2, close: 1 }],
      }),
      /is unusable: 1 malformed candle\(s\)/,
    ],
  ])('refuses a file with %s, naming it', async (_name, body, message) => {
    mkdirSync(filesDir(), { recursive: true });
    writeFileSync(fileOf('SPX', DAY), body);

    await expect(loadSchwabDay('SPX', DAY, filesDir())).rejects.toThrow(
      message,
    );
    await expect(loadSchwabDay('SPX', DAY, filesDir())).rejects.toThrow(
      /SPX-2026-11-05-schwab1m\.json/,
    );
  });
});

// ── fetchSchwabDay ─────────────────────────────────────────

describe('fetchSchwabDay', () => {
  it('fetches and saves a day with no file', async () => {
    const raw = candles(DAY).map((c) => ({ ...c, volume: 123 }));
    mocks.fetch.mockResolvedValue(ok({ candles: raw, empty: false }));
    at('2026-12-12T16:30:00Z');

    const got = await fetchSchwabDay('SPX', DAY);

    // One call, for one-minute bars of $SPX over the session plus an hour each
    // side, regular hours only, with the stored token.
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetch.mock.calls[0] as [string, RequestInit];
    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(
      'https://api.schwabapi.com/marketdata/v1/pricehistory',
    );
    expect(Object.fromEntries(parsed.searchParams)).toMatchObject({
      symbol: '$SPX',
      periodType: 'day',
      frequencyType: 'minute',
      frequency: '1',
      needExtendedHoursData: 'false',
      startDate: String(Date.parse('2026-11-05T13:30:00Z')),
      endDate: String(Date.parse('2026-11-05T22:00:00Z')),
    });
    expect(init.headers).toEqual({ Authorization: 'Bearer tok-123' });
    // A hung connection ends: the call carries a timeout signal.
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(mocks.redisGet).toHaveBeenCalledWith('schwab:tokens');

    // Saved in the saved files' format, with the answer as it came.
    expect(JSON.parse(readFileSync(fileOf('SPX', DAY), 'utf8'))).toEqual({
      symbol: '$SPX',
      date: DAY,
      fetchedAt: '2026-12-12T16:30:00.000Z',
      source: 'schwab pricehistory minute 1',
      candles: raw,
    });
    // And returned the way a loaded file is.
    expect(got).toHaveLength(390);
    expect(got[0]).toEqual({
      open: 6999,
      high: 7002,
      low: 6998,
      close: 7000,
      datetime: Date.parse('2026-11-05T14:30:00.000Z'),
    });
    expect(await loadSchwabDay('SPX', DAY, filesDir())).toEqual(got);
  });

  it('asks for $NDX when the symbol is NDX', async () => {
    mocks.fetch.mockResolvedValue(ok({ candles: candles(DAY) }));

    await fetchSchwabDay('NDX', DAY);

    const [url] = mocks.fetch.mock.calls[0] as [string];
    expect(new URL(url).searchParams.get('symbol')).toBe('$NDX');
    // Saved under the NDX name, for $NDX: a load of it passes the symbol check.
    expect(JSON.parse(readFileSync(fileOf('NDX', DAY), 'utf8'))).toMatchObject({
      symbol: '$NDX',
      date: DAY,
    });
    expect(await loadSchwabDay('NDX', DAY, filesDir())).toHaveLength(390);
  });

  it('never overwrites a file that appeared meanwhile', async () => {
    saveFile('SPX', DAY, candles(DAY), { fetchedAt: 'ORIGINAL' });
    const before = readFileSync(fileOf('SPX', DAY), 'utf8');
    mocks.fetch.mockResolvedValue(ok({ candles: candles(DAY) }));

    await expect(fetchSchwabDay('SPX', DAY)).rejects.toThrow(/EEXIST/);

    expect(readFileSync(fileOf('SPX', DAY), 'utf8')).toBe(before);
  });

  it.each([
    [
      'an error answer',
      () =>
        mocks.fetch.mockResolvedValue(new Response('nope', { status: 500 })),
      /Schwab pricehistory \$SPX 2026-11-05 HTTP 500: nope/,
    ],
    [
      'a failed request',
      () => mocks.fetch.mockRejectedValue(new Error('socket hang up')),
      /socket hang up/,
    ],
    [
      'an answer that is not JSON',
      () =>
        mocks.fetch.mockResolvedValue(new Response('<html>', { status: 200 })),
      /the answer is not JSON/,
    ],
    [
      'an empty candle list',
      () => mocks.fetch.mockResolvedValue(ok({ candles: [], empty: true })),
      /Schwab pricehistory \$SPX 2026-11-05: Schwab pricehistory returned no candles/,
    ],
    [
      'a body with no candle list',
      () => mocks.fetch.mockResolvedValue(ok({ error: 'x' })),
      /no candles list/,
    ],
    [
      // The loader refuses such a file, so saving it would leave a file the
      // next run refuses; and a dropped candle can read as a halt minute.
      'a candle with a missing field',
      () =>
        mocks.fetch.mockResolvedValue(
          ok({
            candles: [
              ...candles(DAY, { count: 5 }),
              { open: 1, high: 2, close: 1 },
            ],
          }),
        ),
      /Schwab pricehistory \$SPX 2026-11-05 is unusable: 1 malformed candle\(s\)/,
    ],
    [
      'a login that has lapsed',
      () =>
        mocks.redisGet.mockResolvedValue({
          accessToken: 'old',
          refreshToken: 'r',
          expiresAt: 1,
          refreshExpiresAt: 2,
        }),
      /refresh token expired/,
    ],
    [
      'no token record',
      () => mocks.redisGet.mockResolvedValue(null),
      /No Schwab tokens in Redis/,
    ],
    [
      'a missing setting',
      () => {
        delete process.env.SCHWAB_CLIENT_ID;
      },
      /Missing SCHWAB_CLIENT_ID/,
    ],
  ])('saves nothing and throws on %s', async (_name, arrange, message) => {
    arrange();

    await expect(fetchSchwabDay('SPX', DAY)).rejects.toThrow(message);

    expect(existsSync(fileOf('SPX', DAY))).toBe(false);
  });

  it('puts no token in an error text', async () => {
    mocks.fetch.mockResolvedValue(
      new Response(`bad token ${'A'.repeat(40)}`, { status: 401 }),
    );

    const err = await fetchSchwabDay('SPX', DAY).catch((e: Error) => e);

    expect((err as Error).message).toContain('[redacted]');
    expect((err as Error).message).not.toContain('A'.repeat(40));
    expect((err as Error).message).not.toContain('tok-123');
  });
});

// ── planH1Day ──────────────────────────────────────────────

describe('planH1Day', () => {
  it('drops the 16:00 ET bar of a 391-bar file', async () => {
    // 2026-10-13 is EDT: 09:30 ET is 13:30Z, and the 391st bar is 16:00 ET.
    const file = candles(OCT_DAY, { count: 391 });
    saveFile('SPX', OCT_DAY, file);
    await seedEtf(OCT_DAY);

    const bars = await loadSchwabDay('SPX', OCT_DAY, filesDir());
    const { plan } = await planH1Day(sql, {
      symbol: 'SPX',
      date: OCT_DAY,
      bars: bars ?? [],
    });

    expect(bars).toHaveLength(391);
    expect(plan.status).toBe('complete');
    expect(plan.rows).toHaveLength(390);
    expect(plan.rows[0]?.timestamp).toBe('2026-10-13T13:30:00.000Z');
    expect(plan.rows.at(-1)?.timestamp).toBe('2026-10-13T19:59:00.000Z');
    expect(plan.rows.map((r) => r.timestamp)).not.toContain(
      '2026-10-13T20:00:00.000Z',
    );
  });

  it('plans a half day (11-27) as 210 rows and writes no post-close bar', async () => {
    // The capture of 11-27 held 210 regular bars, then 22 post-close bars: 3
    // that moved, then 19 flat ones (the index quote stays put after 13:00 ET).
    const regular = candles(HALF_DAY, { count: 210 });
    const post = Array.from({ length: 22 }, (_, k) =>
      k < 3 ? fileBar(HALF_DAY, 210 + k) : flatBar(HALF_DAY, 210 + k),
    );
    saveFile('SPX', HALF_DAY, [...regular, ...post]);
    await seedEtf(HALF_DAY, 210);

    const bars = await loadSchwabDay('SPX', HALF_DAY, filesDir());
    const planned = await planH1Day(sql, {
      symbol: 'SPX',
      date: HALF_DAY,
      bars: bars ?? [],
    });

    expect(bars).toHaveLength(232);
    expect(planned.plan.status).toBe('complete');
    expect(planned.plan.rows).toHaveLength(210);
    // 13:00 ET is 18:00Z: no row at or after it.
    expect(
      planned.plan.rows.every((r) => r.timestamp < '2026-11-27T18:00:00.000Z'),
    ).toBe(true);
    expect(planned.plan.untrusted).toEqual([]);

    // And the run writes the same 210 and no more.
    const out = await runH1(sql, {
      symbol: 'SPX',
      from: HALF_DAY,
      to: HALF_DAY,
      apply: true,
    });
    expect(out.exitCode).toBe(0);
    const rows = await stored(HALF_DAY);
    expect(rows).toHaveLength(210);
    expect(rows.at(-1)?.timestamp).toBe('2026-11-27T17:59:00.000Z');
  });

  it('returns two hand-check rows: the open minute and the highest-close minute, with what was stored', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));

    const { handCheck } = await planH1Day(sql, {
      symbol: 'SPX',
      date: DAY,
      bars: (await loadSchwabDay('SPX', DAY, filesDir())) ?? [],
    });

    expect(handCheck).toEqual([
      {
        minuteEt: '09:30',
        minuteIso: '2026-11-05T14:30:00.000Z',
        stored: 5000,
        schwab: 7000,
      },
      {
        // Minute 195, the peak: 12:45 ET, which the command prints as 11:45 CT.
        minuteEt: '12:45',
        minuteIso: '2026-11-05T17:45:00.000Z',
        stored: 5100,
        schwab: 7048.75,
      },
    ]);
  });

  it('has stored null where no row was stored, and takes the earliest of equal highest closes', async () => {
    await seedEtf(DAY);
    const peak = schwabClose(195);
    saveFile(
      'SPX',
      DAY,
      candles(DAY, { over: { 100: fileBar(DAY, 100, peak) } }),
    );

    const { handCheck } = await planH1Day(sql, {
      symbol: 'SPX',
      date: DAY,
      bars: (await loadSchwabDay('SPX', DAY, filesDir())) ?? [],
    });

    expect(handCheck).toHaveLength(2);
    expect(handCheck[0]).toMatchObject({ stored: null, schwab: 7000 });
    // Minutes 100 and 195 close alike: the earlier one, 100 (10:10 CT).
    expect(handCheck[1]).toMatchObject({
      minuteIso: isoAt(DAY, 100),
      stored: null,
      schwab: peak,
    });
  });

  it('counts the planned rows that are already schwab, and has no hand-check for an incomplete day', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    const bars = candles(DAY);

    const full = await planH1Day(sql, { symbol: 'SPX', date: DAY, bars });
    expect(full.alreadySchwab).toBe(10);
    expect(full.plan.revisedSchwab).toHaveLength(10);

    const short = await planH1Day(sql, {
      symbol: 'SPX',
      date: DAY,
      bars: candles(DAY, { without: [100] }),
    });
    expect(short.plan.status).toBe('incomplete');
    expect(short.handCheck).toEqual([]);
    expect(short.alreadySchwab).toBe(0);
  });

  it('plans NULL-source rows as healed, the way an etf_live row is', async () => {
    await seedMixedDay();
    await seedEtf(DAY);

    const { plan } = await planH1Day(sql, {
      symbol: 'SPX',
      date: DAY,
      bars: candles(DAY),
    });

    // NULL (0-99), etf_live (200-299) and no row (300-379) heal; the etf_fit
    // rows (100-199) are replaced silently; 380-389 are schwab rows that differ.
    expect(plan.healed).toHaveLength(100 + 100 + 80);
    expect(plan.rows).toHaveLength(390);
  });

  it('plans NDX against QQQ, not SPY', async () => {
    await seedEtf(DAY, 390, 'QQQ');
    // SPY has bars at other volumes: a read of the wrong ticker would show.
    await pg.query(
      `INSERT INTO etf_candles_1m (ticker, timestamp, open, high, low, close, volume)
       SELECT 'SPY', $1::timestamptz + g * interval '1 minute', 1, 2, 0.5, 1.5, 55
       FROM generate_series(0, 389) AS g`,
      [openZ(DAY)],
    );
    saveFile('NDX', DAY, candles(DAY));

    const { plan } = await planH1Day(sql, {
      symbol: 'NDX',
      date: DAY,
      bars: (await loadSchwabDay('NDX', DAY, filesDir())) ?? [],
    });

    expect(plan.rows).toHaveLength(390);
    expect(plan.rows.every((r) => r.symbol === 'NDX')).toBe(true);
    expect(plan.rows.map((r) => r.volume)).toEqual(
      Array.from({ length: 390 }, (_, i) => 1000 + i),
    );
  });
});

// ── The command: what it writes ────────────────────────────

describe('runH1 --apply', () => {
  const RUN = { symbol: 'SPX', from: DAY, to: DAY, apply: true } as const;

  it('prints what was written, and the plan count as well when they differ, without failing the day', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    // Between the plan and the write another writer makes the first 5 minutes
    // `schwab`: the fence keeps them, so 375 of the 380 planned rows land.
    let raced = false;
    const racing = Object.assign(
      (strings: TemplateStringsArray, ...params: unknown[]) =>
        (sql as unknown as (...a: unknown[]) => unknown)(strings, ...params),
      sql,
      {
        query: async (statement: string, params: unknown[]) => {
          if (!raced && statement.includes('INSERT INTO index_candles_1m')) {
            raced = true;
            await pg.query(
              `UPDATE index_candles_1m SET source = 'schwab'
               WHERE symbol = 'SPX' AND market_time = 'r'
                 AND timestamp >= $1::timestamptz
                 AND timestamp < $1::timestamptz + interval '5 minutes'`,
              [openZ(DAY)],
            );
          }
          return (
            sql as unknown as {
              query: (s: string, p: unknown[]) => Promise<unknown>;
            }
          ).query(statement, params);
        },
      },
    ) as unknown as Sql;

    const out = await runH1(racing, RUN);

    expect(raced).toBe(true);
    expect(out.exitCode).toBe(0);
    expect(await revisions('history-h1')).toHaveLength(375);
    expect(text(out)).toContain(
      "SPX 2026-11-05 (saved file): wrote 375 row(s), the plan had 380 (390 planned, 10 already schwab, kept, 10 of those differ from Schwab's file)",
    );
    expect(text(out)).toContain(
      'SPX h1 2026-11-05 to 2026-11-05: 1 day(s): 1 written, 0 unchanged, 0 incomplete, 0 failed',
    );
    // The summary does not pass the day off as complete: it says how far short.
    expect(out.lines.slice(-2)).toEqual([
      'SPX h1 2026-11-05 to 2026-11-05: 1 day(s): 1 written, 0 unchanged, 0 incomplete, 0 failed',
      '  short of the plan: 5 of 380 planned row(s), in 1 day(s) (a row another writer made schwab after the day was read is kept as it is)',
    ]);
  });

  it('adds up the shortfall over the days that have one, and leaves a clean day out of it', async () => {
    await seedMixedDay();
    await seedStored(DAY2, { count: 390, source: null });
    await seedEtf(DAY);
    await seedEtf(DAY2);
    saveFile('SPX', DAY, candles(DAY));
    saveFile('SPX', DAY2, candles(DAY2));
    // Another writer makes minute 0 of the first day `schwab` as its write
    // runs: the fence keeps it, so 379 of that day's 380 rows land.
    let writes = 0;
    const racing = Object.assign(
      (strings: TemplateStringsArray, ...params: unknown[]) =>
        (sql as unknown as (...a: unknown[]) => unknown)(strings, ...params),
      sql,
      {
        query: async (statement: string, params: unknown[]) => {
          if (statement.includes('INSERT INTO index_candles_1m')) {
            if (writes++ === 0) {
              await pg.query(
                `UPDATE index_candles_1m SET source = 'schwab'
                 WHERE symbol = 'SPX' AND market_time = 'r' AND timestamp = $1::timestamptz`,
                [openZ(DAY)],
              );
            }
          }
          return (
            sql as unknown as {
              query: (s: string, p: unknown[]) => Promise<unknown>;
            }
          ).query(statement, params);
        },
      },
    ) as unknown as Sql;

    const out = await runH1(racing, { ...RUN, to: DAY2 });

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'SPX 2026-11-05 (saved file): wrote 379 row(s)',
    );
    expect(text(out)).toContain(
      'SPX 2026-11-06 (saved file): wrote 390 row(s) (',
    );
    expect(out.lines.slice(-2)).toEqual([
      'SPX h1 2026-11-05 to 2026-11-06: 2 day(s): 2 written, 0 unchanged, 0 incomplete, 0 failed',
      '  short of the plan: 1 of 770 planned row(s), in 1 day(s) (a row another writer made schwab after the day was read is kept as it is)',
    ]);
  });

  it('says nothing about a shortfall when every planned row landed, or on a dry run', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));

    const dry = await runH1(sql, { ...RUN, apply: false });
    const applied = await runH1(sql, RUN);

    expect(text(dry)).not.toContain('short of the plan');
    expect(text(applied)).not.toContain('short of the plan');
    expect(text(applied)).toContain('1 written');
  });

  it('replaces NULL rows with schwab rows, logged as history-h1', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    const before = await stored();

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(0);
    const rows = regularRows(await stored());
    expect(rows).toHaveLength(390);
    // 0-379 are Schwab's bars now.
    for (const row of rows.filter((r) => r.i < 380)) {
      expect(row).toMatchObject({
        source: 'schwab',
        open: schwabClose(row.i) - 1,
        high: schwabClose(row.i) + 2,
        low: schwabClose(row.i) - 2,
        close: schwabClose(row.i),
        market_time: 'r',
      });
    }
    // 380-389 were already schwab: the fence kept them.
    const kept = rows.filter((r) => r.i >= 380);
    expect(kept).toHaveLength(10);
    expect(kept.every((r) => r.close === 9000 && r.source === 'schwab')).toBe(
      true,
    );
    // A row that stayed keeps its id and creation time.
    const idsBefore = new Map(before.map((r) => [r.timestamp, r.id]));
    expect(
      rows
        .filter((r) => r.i < 300)
        .every((r) => idsBefore.get(r.timestamp) === r.id),
    ).toBe(true);

    // The log: the 380 written minutes, the 80 that had no row as first writes.
    const log = await revisions('history-h1');
    expect(log).toHaveLength(380);
    expect(log.filter((r) => r.is_first)).toHaveLength(80);
    expect(log.every((r) => r.source === 'schwab')).toBe(true);

    // The backup and the committed manifest.
    const [name] = manifests();
    expect(manifests()).toHaveLength(1);
    const manifest = readManifest(name as string);
    expect(manifest).toMatchObject({
      version: 1,
      kind: 'h1',
      symbol: 'SPX',
      date: DAY,
      committed: true,
    });
    expect(manifest.insertedMinutes as string[]).toHaveLength(80);
    expect(manifest.backedUpMinutes as string[]).toHaveLength(310);
    const backup = readFileSync(manifest.backup as string, 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as Record<string, string | null>);
    expect(backup).toHaveLength(310);
    expect(backup[0]).toMatchObject({
      timestamp: '2026-11-05T14:30:00.000Z',
      close: '5000',
      source: null,
    });
    expect(backup[100]).toMatchObject({ close: '5100', source: 'etf_fit' });

    // What it printed.
    expect(text(out)).toContain(
      "SPX 2026-11-05 (saved file): wrote 380 row(s) (390 planned, 10 already schwab, kept, 10 of those differ from Schwab's file)",
    );
    expect(text(out)).toContain(
      `manifest ${path.join(historyDir(), name as string)}`,
    );
    expect(text(out)).toContain(
      'SPX h1 2026-11-05 to 2026-11-05: 1 day(s): 1 written, 0 unchanged, 0 incomplete, 0 failed',
    );
    expect(text(out)).not.toContain('DRY RUN');
  });

  it('takes the ETF volume', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    // No ETF volume at minute 5 (a NULL) and 305: the stored 7, and 0 where no row.
    await pg.query(
      `UPDATE etf_candles_1m SET volume = NULL WHERE ticker = 'SPY' AND timestamp = ANY($1::timestamptz[])`,
      [[isoAt(DAY, 5), isoAt(DAY, 305)]],
    );
    saveFile('SPX', DAY, candles(DAY));

    await runH1(sql, RUN);

    const rows = regularRows(await stored());
    const volumeAt = (i: number): number | undefined =>
      rows.find((r) => r.i === i)?.volume;
    expect(volumeAt(0)).toBe(1000);
    expect(volumeAt(150)).toBe(1150);
    expect(volumeAt(379)).toBe(1379);
    expect(volumeAt(5)).toBe(7);
    expect(volumeAt(305)).toBe(0);
    // The file's own `volume: 0` reaches no row.
    expect(rows.filter((r) => r.i < 380 && r.volume === 0)).toHaveLength(1);
  });

  it('leaves pr and po rows, and the other symbol, alone', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    const outside = (rows: StoredRow[]) =>
      rows.filter((r) => r.market_time !== 'r');
    const preOutside = outside(await stored());
    const preNdx = await stored(DAY, 'NDX');
    expect(preOutside).toHaveLength(2);

    await runH1(sql, RUN);

    expect(outside(await stored())).toEqual(preOutside);
    expect(outside(await stored())).toMatchObject([
      { market_time: 'pr', source: null, close: 4000 },
      { market_time: 'po', source: 'etf_fit', close: 4001 },
    ]);
    expect(await stored(DAY, 'NDX')).toEqual(preNdx);
    // None of them is in the log either.
    const logged = (await revisions('history-h1')).map((r) => r.timestamp);
    expect(logged).not.toContain(`${DAY}T13:00:00.000Z`);
    expect(logged).not.toContain(`${DAY}T21:30:00.000Z`);
  });

  it('re-run writes nothing', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    await runH1(sql, RUN);
    const after = await stored();
    const left = await footprint();
    at('2026-12-12T17:00:00Z');

    const again = await runH1(sql, RUN);

    // The day is already Schwab's: no write, no backup, no manifest, no log row.
    expect(again.exitCode).toBe(0);
    expect(await stored()).toEqual(after);
    expect(await footprint()).toEqual(left);
    expect(text(again)).toContain(
      "SPX 2026-11-05 (saved file): nothing to write (390 planned, 390 already schwab, kept, 10 of those differ from Schwab's file)",
    );
    expect(text(again)).toContain('1 day(s): 0 written, 1 unchanged');
  });

  it('writes only the rows that are not yet schwab on a partial re-run', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    await runH1(sql, RUN);
    // Three minutes went back to a fitted bar (say, a restore of an old run).
    await pg.query(
      `UPDATE index_candles_1m SET source = 'etf_fit', close = 5555
       WHERE symbol = 'SPX' AND date = $1::date AND timestamp = ANY($2::timestamptz[])`,
      [DAY, [isoAt(DAY, 10), isoAt(DAY, 11), isoAt(DAY, 12)]],
    );
    const logged = (await revisions('history-h1')).length;
    at('2026-12-12T17:00:00Z');

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'wrote 3 row(s) (390 planned, 387 already schwab',
    );
    expect((await revisions('history-h1')).length).toBe(logged + 3);
    const rows = regularRows(await stored());
    expect(rows.find((r) => r.i === 11)).toMatchObject({
      source: 'schwab',
      close: schwabClose(11),
    });
    expect(manifests()).toHaveLength(2);
  });

  it('prints every clock time in CT, the hand-check rows too', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));

    const out = await runH1(sql, { ...RUN, apply: false });

    // 09:30 ET is 08:30 CT; the peak, 12:45 ET, is 11:45 CT.
    expect(text(out)).toContain(
      '  hand-check, close stored -> schwab: 08:30 CT (open) 5000 -> 7000; 11:45 CT (highest close) 5100 -> 7048.75',
    );
    // No ET or UTC clock time anywhere in it.
    expect(text(out)).not.toMatch(/\bET\b/);
    expect(text(out)).not.toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(text(out)).not.toMatch(/\bUTC\b/);
  });

  it('says "no row" in the hand-check where nothing was stored', async () => {
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));

    const out = await runH1(sql, { ...RUN, apply: false });

    expect(text(out)).toContain(
      '08:30 CT (open) no row -> 7000; 11:45 CT (highest close) no row -> 7048.75',
    );
  });
});

describe('runH1 as a dry run', () => {
  const DRY = { symbol: 'SPX', from: DAY, to: DAY, apply: false } as const;

  it('reports what it would write and writes, backs up and logs nothing', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    const before = await stored();
    const left = await footprint();

    const out = await runH1(sql, DRY);

    expect(out.exitCode).toBe(0);
    expect(await stored()).toEqual(before);
    expect(await footprint()).toEqual(left);
    expect(text(out)).toContain(
      "SPX 2026-11-05 (saved file): would write 380 row(s) (390 planned, 10 already schwab, kept, 10 of those differ from Schwab's file)",
    );
    expect(text(out)).toContain(
      'SPX h1 2026-11-05 to 2026-11-05: 1 day(s): 1 would write, 0 unchanged, 0 incomplete, 0 failed',
    );
    expect(text(out)).toContain(
      'DRY RUN: nothing written. Re-run with --apply to write.',
    );
  });

  it('fetches and saves a day with no file, then an apply run reuses the file and calls Schwab no more', async () => {
    await seedEtf(DAY);
    mocks.fetch.mockResolvedValue(ok({ candles: candles(DAY) }));

    const dry = await runH1(sql, DRY);

    expect(dry.exitCode).toBe(0);
    expect(text(dry)).toContain(
      'SPX 2026-11-05 (fetched from Schwab and saved): would write 390 row(s)',
    );
    expect(existsSync(fileOf('SPX', DAY))).toBe(true);
    expect(await stored()).toEqual([]);
    expect(manifests()).toEqual([]);

    const applied = await runH1(sql, { ...DRY, apply: true });

    expect(applied.exitCode).toBe(0);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(text(applied)).toContain(
      'SPX 2026-11-05 (saved file): wrote 390 row(s)',
    );
    expect(regularRows(await stored())).toHaveLength(390);
  });

  it('plans each trading day of a range, not the weekend or the holiday', async () => {
    for (const day of [DAY, DAY2, '2026-11-09']) {
      await seedEtf(day);
      saveFile('SPX', day, candles(day));
    }

    const out = await runH1(sql, {
      ...DRY,
      from: DAY,
      to: '2026-11-09', // Thursday to Monday: Saturday and Sunday in between
    });

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('SPX 2026-11-05 (saved file): would write 390');
    expect(text(out)).toContain('SPX 2026-11-06 (saved file): would write 390');
    expect(text(out)).toContain('SPX 2026-11-09 (saved file): would write 390');
    expect(text(out)).not.toContain('2026-11-07');
    expect(text(out)).toContain('3 day(s): 3 would write');
  });
});

// ── The command: a day that does not go through ─────────────

describe('runH1, a day that does not go through', () => {
  const RUN = { symbol: 'SPX', from: DAY, to: DAY, apply: true } as const;

  it('writes nothing for an incomplete day, and lists its missing, untrusted and halt minutes in CT', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    // No bar for minutes 100-102 and 200 (the ETF has them: missing), three
    // flat bars at minutes 50-52 while the ETF moves (untrusted), and neither
    // bar at minute 60 (a halt minute).
    await pg.query(
      `DELETE FROM etf_candles_1m WHERE ticker = 'SPY' AND timestamp = $1::timestamptz`,
      [isoAt(DAY, 60)],
    );
    saveFile(
      'SPX',
      DAY,
      candles(DAY, {
        without: [100, 101, 102, 200, 60],
        over: {
          50: flatBar(DAY, 50),
          51: flatBar(DAY, 51),
          52: flatBar(DAY, 52),
        },
      }),
    );
    const before = await stored();
    const left = await footprint();

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(await stored()).toEqual(before);
    expect(await footprint()).toEqual(left);
    expect(text(out)).toContain(
      'SPX 2026-11-05 (saved file): INCOMPLETE, nothing written: 4 minute(s) missing, 3 untrusted, 0 all-zero bar(s)',
    );
    expect(text(out)).toContain('  missing: 10:10-10:12 CT (3 min), 11:50 CT');
    expect(text(out)).toContain('  untrusted: 09:20-09:22 CT (3 min)');
    expect(text(out)).toContain('  halt minutes: 09:30 CT');
    expect(text(out)).toContain(
      '1 day(s): 0 written, 0 unchanged, 1 incomplete, 0 failed',
    );
  });

  it('names the saved file of an incomplete day and says deleting it makes the next run fetch the day again', async () => {
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY, { without: [100] }));

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('(saved file): INCOMPLETE, nothing written');
    expect(text(out)).toContain(
      `  Schwab's answer for this day is saved in ${fileOf('SPX', DAY)} and every run reads it. ` +
        'If Schwab sent too few bars, delete that file: the next run fetches the day again.',
    );
  });

  it('names the file a short answer was just saved to, and a re-run after deleting it fetches the day again', async () => {
    await seedEtf(DAY);
    mocks.fetch.mockResolvedValue(
      ok({ candles: candles(DAY, { without: [100] }) }),
    );

    const first = await runH1(sql, RUN);

    expect(first.exitCode).toBe(1);
    expect(text(first)).toContain(
      '(fetched from Schwab and saved): INCOMPLETE, nothing written',
    );
    expect(text(first)).toContain(`saved in ${fileOf('SPX', DAY)}`);
    expect(text(first)).toContain('delete that file');
    // The file is the short answer: a re-run reads it, and Schwab is not asked again.
    const again = await runH1(sql, RUN);
    expect(text(again)).toContain('(saved file): INCOMPLETE, nothing written');
    expect(mocks.fetch).toHaveBeenCalledTimes(1);

    // Deleting the file, as the line says, makes the next run fetch the day, now whole.
    rmSync(fileOf('SPX', DAY));
    mocks.fetch.mockResolvedValue(ok({ candles: candles(DAY) }));
    const fixed = await runH1(sql, { ...RUN, apply: false });
    expect(fixed.exitCode).toBe(0);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(text(fixed)).toContain(
      '(fetched from Schwab and saved): would write 390',
    );
    expect(text(fixed)).not.toContain('delete that file');
  });

  it('does not mention the file on a day that is complete', async () => {
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));

    const out = await runH1(sql, { ...RUN, apply: false });

    expect(out.exitCode).toBe(0);
    expect(text(out)).not.toContain('delete that file');
  });

  it('lists a day Schwab sent nothing for as one run, not 390 lines', async () => {
    await seedEtf(DAY);
    // Bars on another day only: this day has none in its session.
    saveFile('SPX', DAY, [fileBar(DAY2, 0)]);

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('390 minute(s) missing');
    expect(text(out)).toContain('  missing: 08:30-14:59 CT (390 min)');
    expect(manifests()).toEqual([]);
  });

  it('caps how many runs it lists', async () => {
    await seedEtf(DAY);
    // Every other minute from 100 to 140 missing: 21 separate runs.
    const gone = Array.from({ length: 21 }, (_, k) => 100 + k * 2);
    saveFile('SPX', DAY, candles(DAY, { without: gone }));

    const out = await runH1(sql, RUN);

    expect(text(out)).toContain('21 minute(s) missing');
    expect(text(out)).toMatch(/ and 13 more run\(s\)/);
  });

  it('fails the day and writes nothing when the Schwab fetch errors', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    mocks.fetch.mockResolvedValue(new Response('server down', { status: 500 }));
    const before = await stored();
    const left = await footprint();

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      'SPX 2026-11-05 (no saved file): FAILED, nothing written: Schwab pricehistory $SPX 2026-11-05 HTTP 500: server down',
    );
    expect(await stored()).toEqual(before);
    // No file saved, no backup, no manifest, no log row.
    expect(await footprint()).toEqual(left);
    expect(existsSync(fileOf('SPX', DAY))).toBe(false);
  });

  it('goes on to the next day after a day fails, and ends with exit 1', async () => {
    await seedEtf(DAY);
    await seedEtf(DAY2);
    mocks.fetch.mockRejectedValue(new Error('socket hang up'));
    saveFile('SPX', DAY2, candles(DAY2));

    const out = await runH1(sql, { ...RUN, from: DAY, to: DAY2 });

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPX 2026-11-05');
    expect(text(out)).toContain('socket hang up');
    expect(text(out)).toContain(
      'SPX 2026-11-06 (saved file): wrote 390 row(s)',
    );
    expect(await stored(DAY)).toEqual([]);
    expect(regularRows(await stored(DAY2))).toHaveLength(390);
    expect(text(out)).toContain(
      '2 day(s): 1 written, 0 unchanged, 0 incomplete, 1 failed',
    );
  });

  it('fails the day on a refused file and does not replace it with a fetch', async () => {
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY), { symbol: '$NDX' });
    const left = await footprint();

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPX 2026-11-05: FAILED, nothing written');
    expect(text(out)).toContain('is for symbol "$NDX", not $SPX');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(await footprint()).toEqual(left);
    expect(await stored()).toEqual([]);
  });

  it('fails the day when a read rejects, and writes nothing', async () => {
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    const failing = Object.assign(
      (strings: TemplateStringsArray, ...params: unknown[]) =>
        strings.join('').includes('FROM etf_candles_1m')
          ? Promise.reject(new Error('etf read refused'))
          : (sql as unknown as (...a: unknown[]) => unknown)(
              strings,
              ...params,
            ),
      sql,
    ) as unknown as Sql;
    const left = await footprint();

    const out = await runH1(failing, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED while planning: etf read refused');
    expect(await footprint()).toEqual(left);
    expect(await stored()).toEqual([]);
  });

  it('leaves the manifest uncommitted and the day failed when the write is rejected, naming the manifest and the undo', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    const before = await stored();
    // Postgres refuses the statement for the row closing at Schwab's 7025
    // (minute 100): none of its rows land.
    await pg.query(
      'ALTER TABLE index_candles_1m ADD CONSTRAINT reject_close CHECK (close <> 7025) NOT VALID',
    );

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(await stored()).toEqual(before);
    expect(await revisions('history-h1')).toEqual([]);
    const [name] = manifests();
    expect(manifests()).toHaveLength(1);
    expect(readManifest(name as string)).toMatchObject({
      kind: 'h1',
      committed: false,
    });
    const file = path.join(historyDir(), name as string);
    expect(text(out)).toContain('FAILED, the day may be partly written');
    expect(text(out)).toContain('reject_close');
    expect(text(out)).toContain(
      `manifest ${file} is not committed. Undo the day with: undo ${file} --apply`,
    );
    expect(text(out)).toContain(
      '1 day(s): 0 written, 0 unchanged, 0 incomplete, 1 failed',
    );
  });

  it('fails the day, writing nothing to the database, when the backup cannot be written', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    const before = await stored();
    mocks.failWrite = /\.jsonl$/;

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, nothing was written: ENOSPC');
    expect(await stored()).toEqual(before);
    expect(await revisions('history-h1')).toEqual([]);
    expect(manifests()).toEqual([]);
  });

  it('fails the day, naming the manifest, when the commit cannot be written after the rows landed', async () => {
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    mocks.failWrite = /\.manifest\.json\.tmp$/;

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(1);
    // The rows are in, and the manifest says the run never finished.
    expect(regularRows(await stored())).toHaveLength(390);
    const [name] = manifests();
    expect(readManifest(name as string).committed).toBe(false);
    expect(text(out)).toContain(
      'FAILED, the day may be partly written: ENOSPC',
    );
    expect(text(out)).toContain('is not committed. Undo the day with: undo');
  });
});

// ── A run that never committed ─────────────────────────────

describe('runH1, a run killed before its commit', () => {
  const RUN = { symbol: 'SPX', from: DAY, to: DAY, apply: true } as const;

  /** A first run whose rows land and whose commit cannot be written: the manifest is left uncommitted. */
  async function strandTheDay(): Promise<string> {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    mocks.failWrite = /\.manifest\.json\.tmp$/;
    const first = await runH1(sql, RUN);
    mocks.failWrite = null;
    expect(first.exitCode).toBe(1);
    expect(manifests()).toHaveLength(1);
    expect(readManifest(manifests()[0] as string).committed).toBe(false);
    return path.join(historyDir(), manifests()[0] as string);
  }

  it.each([true, false])(
    'reports the day on a re-run as stranded, with the manifest and its undo, exit 1, and writes nothing else (apply %s)',
    async (apply) => {
      const file = await strandTheDay();
      const rows = await stored();
      const left = await footprint();

      const out = await runH1(sql, { ...RUN, apply });

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain(
        'SPX 2026-11-05 (saved file): nothing to write',
      );
      expect(text(out)).toContain(
        'SPX 2026-11-05 (saved file): STRANDED: a run of this day never committed and was not undone, so it may have written',
      );
      expect(text(out)).toContain(
        `manifest ${file} is not committed. Undo the day with: undo ${file} --apply`,
      );
      expect(text(out)).toContain(
        '1 day(s): ' +
          (apply ? '0 written' : '0 would write') +
          ', 0 unchanged, 0 incomplete, 0 failed, 1 stranded',
      );
      expect(await stored()).toEqual(rows);
      expect(await footprint()).toEqual(left);
    },
  );

  it('is clean again after the manifest is undone and the day run again, and a third run says nothing to write', async () => {
    const file = await strandTheDay();

    const undone = await runUndo(sql, file, { apply: true });
    expect(undone.exitCode).toBe(0);
    // A backup's file name carries the clock to the millisecond.
    at('2026-12-12T16:05:00Z');
    const again = await runH1(sql, RUN);

    expect(again.exitCode).toBe(0);
    expect(text(again)).toContain('(saved file): wrote ');
    expect(text(again)).not.toContain('STRANDED');
    const third = await runH1(sql, RUN);
    expect(third.exitCode).toBe(0);
    expect(text(third)).toContain('nothing to write');
    expect(text(third)).not.toContain('STRANDED');
    expect(manifests()).toHaveLength(2);
  });

  it('still reports the day when a later run of it was undone: that undo put back the day the stranded run left', async () => {
    const file = await strandTheDay();
    const [name] = manifests();
    writeFileSync(
      path.join(historyDir(), 'later.manifest.json'),
      JSON.stringify({
        ...readManifest(name as string),
        marker: '9999-01-01T00:00:00.000000Z',
        committed: true,
        undone: true,
      }),
    );

    const out = await runH1(sql, { ...RUN, apply: false });

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(`undo ${file} --apply`);
    expect(text(out)).not.toContain('later.manifest.json');
    expect(text(out)).toContain('0 failed, 1 stranded');
  });

  it('does not call the day stranded after a rejected write, a re-run that writes and commits, and a third run', async () => {
    await seedMixedDay();
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    await pg.query(
      'ALTER TABLE index_candles_1m ADD CONSTRAINT reject_close CHECK (close <> 7025) NOT VALID',
    );
    const first = await runH1(sql, RUN);
    expect(first.exitCode).toBe(1);
    expect(text(first)).toContain('FAILED, the day may be partly written');
    await pg.query('ALTER TABLE index_candles_1m DROP CONSTRAINT reject_close');

    at('2026-12-12T16:05:00Z'); // a backup's file name carries the clock
    const second = await runH1(sql, RUN);
    expect(second.exitCode).toBe(0);
    expect(text(second)).toContain('(saved file): wrote ');

    const third = await runH1(sql, RUN);
    // The first manifest never committed, but the second came after it.
    expect(third.exitCode).toBe(0);
    expect(text(third)).toContain('nothing to write');
    expect(text(third)).not.toContain('STRANDED');
    expect(text(third)).toContain(
      '1 day(s): 0 written, 1 unchanged, 0 incomplete, 0 failed',
    );
    expect(text(third)).not.toContain('stranded');
    expect(manifests()).toHaveLength(2);
  });

  it('ends with exit 1, not 3, when a guard stops the run after a stranded day: the stop does not hide it', async () => {
    const file = await strandTheDay();
    // Floor reads: before the run, before day 1, before day 2.
    let reads = 0;
    const moving = Object.assign(
      (strings: TemplateStringsArray, ...params: unknown[]) => {
        if (strings.join('').includes('MIN(date)') && ++reads >= 3) {
          return Promise.resolve([{ floor: DAY2 }]);
        }
        return (sql as unknown as (...a: unknown[]) => unknown)(
          strings,
          ...params,
        );
      },
      sql,
    ) as unknown as Sql;

    const out = await runH1(moving, { ...RUN, to: DAY2, apply: false });

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(`undo ${file} --apply`);
    expect(text(out)).toMatch(/Stopped before 2026-11-06: Refusing 2026-11-06/);
  });

  it('lists the stranded day in changed-days, with the note', async () => {
    const file = await strandTheDay();

    const { days, uncommitted } = await changedDays(historyDir(), ['h1']);

    expect(days).toEqual(new Map([['SPX', new Map([[DAY, ['h1']]])]]));
    expect(uncommitted).toEqual([
      { file, symbol: 'SPX', date: DAY, kind: 'h1' },
    ]);
  });

  it('fails the day, naming the file, when a manifest cannot be read to look for a stranded run', async () => {
    await seedEtf(DAY);
    saveFile('SPX', DAY, candles(DAY));
    expect((await runH1(sql, RUN)).exitCode).toBe(0);
    writeFileSync(
      path.join(historyDir(), 'torn.manifest.json'),
      '{"version":1,',
    );

    // Nothing is left to write, and a torn manifest could be the run that stranded.
    const out = await runH1(sql, { ...RUN, apply: false });

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, the manifests could not be read');
    expect(text(out)).toContain('torn.manifest.json is not valid JSON');
    expect(text(out)).toContain('0 incomplete, 1 failed');
  });
});

describe('runH1, printing as it goes', () => {
  const RUN = { symbol: 'SPX', from: DAY, to: DAY2, apply: true } as const;

  async function seedTwoDays(): Promise<void> {
    for (const day of [DAY, DAY2]) {
      await seedEtf(day);
      saveFile('SPX', day, candles(day));
    }
  }

  it('hands every line of a finished run to emit once, in the order of the result', async () => {
    await seedTwoDays();
    const emitted: string[] = [];

    const out = await runH1(sql, {
      ...RUN,
      emit: (batch) => emitted.push(...batch),
    });

    expect(out.exitCode).toBe(0);
    expect(emitted).toEqual(out.lines);
    expect(
      emitted.filter((l) => l.includes('2026-11-05 (saved file)')),
    ).toHaveLength(1);
  });

  it('has already printed day 1 when day 2 starts, and leaves the stop to the result', async () => {
    await seedTwoDays();
    const emitted: string[] = [];
    // Floor reads: before the run, before day 1, before day 2. Day 2's is where
    // the live cron's first day appears, and where this test looks at what was printed.
    let reads = 0;
    let printedBeforeDay2: string[] = [];
    const moving = Object.assign(
      (strings: TemplateStringsArray, ...params: unknown[]) => {
        if (strings.join('').includes('MIN(date)') && ++reads === 3) {
          printedBeforeDay2 = [...emitted];
          return Promise.resolve([{ floor: '2026-11-06' }]);
        }
        return (sql as unknown as (...a: unknown[]) => unknown)(
          strings,
          ...params,
        );
      },
      sql,
    ) as unknown as Sql;

    const out = await runH1(moving, {
      ...RUN,
      emit: (batch) => emitted.push(...batch),
    });

    expect(out.exitCode).toBe(3);
    expect(printedBeforeDay2.join('\n')).toContain(
      'SPX 2026-11-05 (saved file): wrote 390 row(s)',
    );
    // Same text, same order, each line once: what was printed leads the result.
    expect(out.lines.slice(0, emitted.length)).toEqual(emitted);
    // The stop is the result's own, for the caller to put on stderr.
    expect(emitted.join('\n')).not.toContain('Stopped before');
    expect(out.lines.slice(emitted.length).join('\n')).toMatch(
      /Stopped before 2026-11-06: Refusing 2026-11-06[\s\S]*Not run: 2026-11-06/,
    );
  });

  it('prints nothing for a refusal before the first day', async () => {
    const emitted: string[] = [];

    const out = await runH1(sql, {
      ...RUN,
      from: '2026-12-08',
      to: '2026-12-09',
      emit: (batch) => emitted.push(...batch),
    });

    expect(out.exitCode).toBe(3);
    expect(emitted).toEqual([]);
    expect(text(out)).toContain('Refusing 2026-12-09');
  });
});

// ── The guards ─────────────────────────────────────────────

describe('runH1, the guards', () => {
  const RUN = { symbol: 'SPX', from: DAY, to: DAY, apply: true } as const;
  // Wednesday 2026-12-09, CST (UTC-6).
  const WED_MARKET = '2026-12-09T15:00:00Z'; // 09:00 CT
  const WED_SCHWAB_ONLY = '2026-12-09T22:00:00Z'; // 16:00 CT: after the market guard, inside Schwab's

  async function seedDay(day = DAY): Promise<void> {
    await seedEtf(day);
    saveFile('SPX', day, candles(day));
  }

  it('refuses a date on or after the switch floor, and says nothing was written', async () => {
    await seedDay();
    const left = await footprint();

    const out = await runH1(sql, {
      ...RUN,
      from: '2026-12-08',
      to: '2026-12-09',
    });

    expect(out.exitCode).toBe(3);
    expect(text(out)).toMatch(
      /Refusing 2026-12-09: on or after the switch floor 2026-12-09/,
    );
    expect(await footprint()).toEqual(left);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('refuses the whole range when one date is on or after the floor, before any day runs', async () => {
    await seedDay();
    saveFile('SPX', DAY2, candles(DAY2));
    await seedEtf(DAY2);

    const out = await runH1(sql, {
      ...RUN,
      from: DAY,
      to: '2026-12-10',
    });

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('Refusing 2026-12-09, 2026-12-10');
    expect(await stored()).toEqual([]);
    expect(manifests()).toEqual([]);
  });

  it('refuses every date when there is no switch floor', async () => {
    await pg.query('TRUNCATE index_candles_1m_revisions');
    await seedDay();

    for (const apply of [true, false]) {
      const out = await runH1(sql, { ...RUN, apply });
      expect(out.exitCode).toBe(3);
      expect(text(out)).toMatch(/no switch floor/);
    }
    expect(await stored()).toEqual([]);
  });

  it('refuses a write 08:15-15:30 CT on a weekday, even for a day with a saved file', async () => {
    await seedDay();
    at(WED_MARKET);
    const left = await footprint();

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(3);
    // Refused before the run starts: the refusal alone, no day listed.
    expect(out.lines).toHaveLength(1);
    expect(text(out)).toMatch(/08:15.15:30 CT/);
    expect(text(out)).not.toMatch(/--allow/);
    expect(await stored()).toEqual([]);
    expect(await footprint()).toEqual(left);
  });

  it('does not refuse a dry run of a day with a saved file in market hours: it writes and calls nothing', async () => {
    await seedDay();
    at(WED_MARKET);

    const out = await runH1(sql, { ...RUN, apply: false });

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('would write 390 row(s)');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('reports a refused file as a failed day even in the Schwab window: it calls no Schwab either', async () => {
    await seedDay();
    saveFile('SPX', DAY, candles(DAY), { symbol: '$NDX' });
    at(WED_SCHWAB_ONLY);

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('is for symbol "$NDX", not $SPX');
    expect(text(out)).not.toContain('Schwab crons');
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('does not refuse a day with a saved file for the Schwab window: it calls no Schwab', async () => {
    await seedDay();
    at(WED_SCHWAB_ONLY);

    const out = await runH1(sql, RUN);

    expect(out.exitCode).toBe(0);
    expect(regularRows(await stored())).toHaveLength(390);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.redisGet).not.toHaveBeenCalled();
  });

  it.each([
    ['--apply', true],
    ['a dry run', false],
  ])(
    'refuses a day with no file in the Schwab window, %s too, and calls no Schwab',
    async (_name, apply) => {
      await seedEtf(DAY);
      mocks.fetch.mockResolvedValue(ok({ candles: candles(DAY) }));
      at(WED_SCHWAB_ONLY);

      const out = await runH1(sql, { ...RUN, apply });

      expect(out.exitCode).toBe(3);
      expect(text(out)).toMatch(/Schwab crons are active/);
      // The window in CT (13:00-22:59 UTC), no UTC clock time.
      expect(text(out)).toContain(
        '7:00 AM–4:59 PM CT (8:00 AM–5:59 PM CT in daylight time)',
      );
      expect(text(out)).not.toContain('UTC');
      expect(text(out)).not.toMatch(/--allow/);
      expect(text(out)).toContain('Stopped before 2026-11-05');
      expect(text(out)).toContain('Not run: 2026-11-05');
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(mocks.redisGet).not.toHaveBeenCalled();
      expect(existsSync(fileOf('SPX', DAY))).toBe(false);
      expect(await stored()).toEqual([]);
    },
  );

  it('fetches a day with no file outside the Schwab window, a dry run included', async () => {
    await seedEtf(DAY);
    mocks.fetch.mockResolvedValue(ok({ candles: candles(DAY) }));
    // Wednesday 12:59Z: one minute before the window opens.
    at('2026-12-09T12:59:00Z');

    const out = await runH1(sql, { ...RUN, apply: false });

    expect(out.exitCode).toBe(0);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('checks the clock again before each day: a run that crosses 08:15 CT stops, keeping the day done and listing the rest', async () => {
    await seedDay();
    await seedDay(DAY2);
    at('2026-12-09T13:59:00Z'); // 07:59 CT, Wednesday: before the market window
    // The first day's commit is its last write: the clock reaches 09:00 CT there.
    mocks.onWrite = (file) => {
      if (file.endsWith('.manifest.json.tmp')) {
        vi.setSystemTime(new Date(WED_MARKET));
      }
    };

    const out = await runH1(sql, { ...RUN, from: DAY, to: DAY2 });

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain(
      'SPX 2026-11-05 (saved file): wrote 390 row(s)',
    );
    expect(text(out)).toMatch(/Stopped before 2026-11-06: .*08:15.15:30 CT/);
    expect(text(out)).toContain('Not run: 2026-11-06');
    expect(regularRows(await stored(DAY))).toHaveLength(390);
    expect(await stored(DAY2)).toEqual([]);
    expect(manifests()).toHaveLength(1);
    expect(readManifest(manifests()[0] as string).committed).toBe(true);
  });

  it('reads the switch floor again before each day: a floor that appears mid-run stops it', async () => {
    await seedDay();
    await seedDay(DAY2);
    // The first two floor reads (before the run, before day 1) see the real
    // floor; from the third (before day 2) the live cron has written 11-06.
    let reads = 0;
    const moving = Object.assign(
      (strings: TemplateStringsArray, ...params: unknown[]) => {
        if (strings.join('').includes('MIN(date)') && ++reads >= 3) {
          return Promise.resolve([{ floor: '2026-11-06' }]);
        }
        return (sql as unknown as (...a: unknown[]) => unknown)(
          strings,
          ...params,
        );
      },
      sql,
    ) as unknown as Sql;

    const out = await runH1(moving, { ...RUN, from: DAY, to: DAY2 });

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain(
      'SPX 2026-11-05 (saved file): wrote 390 row(s)',
    );
    expect(text(out)).toMatch(/Stopped before 2026-11-06: Refusing 2026-11-06/);
    expect(await stored(DAY2)).toEqual([]);
  });

  it.each([
    [
      'failed',
      () => saveFile('SPX', DAY, candles(DAY), { symbol: '$NDX' }),
      'FAILED, nothing written',
    ],
    [
      'incomplete',
      () => saveFile('SPX', DAY, candles(DAY, { without: [5] })),
      'INCOMPLETE, nothing written',
    ],
  ])(
    'ends with exit 1, not 3, when a guard stops the run after a %s day: the stop does not hide it',
    async (_name, spoil, listed) => {
      await seedDay();
      await seedDay(DAY2);
      spoil();
      // Floor reads: before the run, before day 1, before day 2.
      let reads = 0;
      const moving = Object.assign(
        (strings: TemplateStringsArray, ...params: unknown[]) => {
          if (strings.join('').includes('MIN(date)') && ++reads >= 3) {
            return Promise.resolve([{ floor: '2026-11-06' }]);
          }
          return (sql as unknown as (...a: unknown[]) => unknown)(
            strings,
            ...params,
          );
        },
        sql,
      ) as unknown as Sql;

      const out = await runH1(moving, { ...RUN, from: DAY, to: DAY2 });

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain(listed);
      expect(text(out)).toMatch(
        /Stopped before 2026-11-06: Refusing 2026-11-06/,
      );
      expect(text(out)).toContain('Not run: 2026-11-06');
    },
  );

  it('stops with exit 1 and the lines so far when the floor read before a day is rejected', async () => {
    await seedDay();
    await seedDay(DAY2);
    // The first two floor reads (before the run, before day 1) answer; the
    // third (before day 2) is rejected, as a dropped Neon connection would.
    let reads = 0;
    const failing = Object.assign(
      (strings: TemplateStringsArray, ...params: unknown[]) => {
        if (strings.join('').includes('MIN(date)') && ++reads >= 3) {
          return Promise.reject(new Error('connection reset'));
        }
        return (sql as unknown as (...a: unknown[]) => unknown)(
          strings,
          ...params,
        );
      },
      sql,
    ) as unknown as Sql;

    const out = await runH1(failing, { ...RUN, from: DAY, to: DAY2 });

    // The day already written is reported, manifest path included, so the
    // operator can undo it; the run says why it stopped and what it did not do.
    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      'SPX 2026-11-05 (saved file): wrote 390 row(s)',
    );
    expect(text(out)).toMatch(/ manifest .*\.manifest\.json/);
    expect(text(out)).toContain(
      'Stopped before 2026-11-06: could not read the switch floor: connection reset',
    );
    expect(text(out)).toContain('Not run: 2026-11-06');
    expect(await stored(DAY2)).toEqual([]);
  });
});

// ── The dates ──────────────────────────────────────────────

describe('runH1, the dates', () => {
  const RUN = { symbol: 'SPX', apply: true } as const;

  it('starts on 2026-10-12', () => {
    expect(H1_FIRST_DAY).toBe('2026-10-12');
  });

  it('refuses a date before 2026-10-12 with exit 2, before any guard', async () => {
    at('2026-12-09T15:00:00Z'); // market hours: a guard would answer 3

    const out = await runH1(sql, {
      ...RUN,
      from: '2026-10-09',
      to: '2026-10-09',
    });

    expect(out.exitCode).toBe(2);
    expect(text(out)).toContain('H1 starts on 2026-10-12');
    expect(text(out)).toContain('2026-10-09 is earlier');
  });

  it('takes 2026-10-12 itself', async () => {
    await seedEtf('2026-10-12');
    saveFile('SPX', '2026-10-12', candles('2026-10-12', { count: 391 }));

    const out = await runH1(sql, {
      symbol: 'SPX',
      apply: false,
      from: '2026-10-12',
      to: '2026-10-12',
    });

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'SPX 2026-10-12 (saved file): would write 390 row(s)',
    );
  });

  it.each([
    ['a Saturday', '2026-11-07', '2026-11-07'],
    ['Thanksgiving', '2026-11-26', '2026-11-26'],
    ['a weekend', '2026-11-07', '2026-11-08'],
  ])(
    'refuses %s alone with exit 2: no trading day',
    async (_name, from, to) => {
      const out = await runH1(sql, { ...RUN, from, to });

      expect(out.exitCode).toBe(2);
      expect(text(out)).toBe(`no trading day from ${from} to ${to}.`);
    },
  );
});

// ── The statements run on the database, not only on text ────────

describe('runH1 on NDX', () => {
  it('writes NDX rows from QQQ volume and leaves SPX alone', async () => {
    await seedEtf(DAY, 390, 'QQQ');
    await seedStored(DAY, { count: 390, source: null, close: 5000 });
    await seedStored(DAY, {
      count: 390,
      source: null,
      close: 21000,
      symbol: 'NDX',
    });
    saveFile('NDX', DAY, candles(DAY));
    const spx = await stored(DAY, 'SPX');

    const out = await runH1(sql, {
      symbol: 'NDX',
      from: DAY,
      to: DAY,
      apply: true,
    });

    expect(out.exitCode).toBe(0);
    const ndx = regularRows(await stored(DAY, 'NDX'));
    expect(ndx.every((r) => r.source === 'schwab')).toBe(true);
    expect(ndx.map((r) => r.volume)).toEqual(
      Array.from({ length: 390 }, (_, i) => 1000 + i),
    );
    expect(await stored(DAY, 'SPX')).toEqual(spx);
    expect(manifests()).toHaveLength(1);
    expect(readManifest(manifests()[0] as string)).toMatchObject({
      symbol: 'NDX',
      kind: 'h1',
    });
  });
});
