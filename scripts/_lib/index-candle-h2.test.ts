// @vitest-environment node

/**
 * H2 of the index-candle history tools (index-candle-h2.ts): the days before
 * 2026-10-12 whose regular bars came from the old live cron get UW's final ETF
 * bars times one ratio fitted to the day's option-tape prices, `source =
 * 'etf_fit'`, written as `history-h2` under `HISTORY_FENCE`. `h2Days` lists the
 * days (a regular row no repair or refit manifest inserted, made outside the
 * summer backfill's minute); `runH2` fits, backs up, writes and commits one day
 * at a time. The statements run in pglite (real Postgres in WASM) on
 * index_candles_1m and its revision log as the real migrations (#52, #54,
 * #112-#114, #216) build them, so the fence, the log and the unique key are
 * real. The session time zone is not New York's, so no read can lean on it.
 *
 * Mocked at the module boundary: `node:child_process` (the main checkout's
 * folder is found without git: `spawnSync` answers with a temp folder's
 * `.git`), the Neon retry wrapper (a passthrough), `@upstash/redis` (a client
 * with nothing on it: its only user is the mocked Schwab history), UW's candle
 * fetch and Schwab's daily history (`./candles-backfill.mjs`, the other
 * exports real), and `node:fs/promises`, which is real except where a test asks
 * a write to go wrong or to run a hook (the only way to make a backup or a
 * commit fail, or to move the clock between two days). Files go to a temp
 * folder per test. No UW, Schwab, Redis or Neon call is real.
 *
 * The ETF's minute `i` of a day closes at `base + i * 0.01` (SPY 600, QQQ 500),
 * opens 0.05 under it and spans 0.10 each side; the price file holds
 * `close * ratio` (SPX 10, NDX 40), so the fit lands on the ratio. Schwab's
 * daily close is 0.01% over the fit, its daily high 0.5 over the highest fitted
 * high and its low 0.3 under the lowest fitted low (dh -0.5, dl +0.3). The
 * session of every test day is EDT (13:30Z-19:59Z, 08:30-14:59 CT). The
 * default clock is a Saturday, where neither guard applies.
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
  fetchUwCandles: vi.fn(),
  loadSchwabCloses: vi.fn(),
  // A write to refuse, by path. Null: none.
  failWrite: null as RegExp | null,
  // Called with the path before every write: lets a test see the order.
  onWrite: null as ((file: string) => void) | null,
  // Called with the ticker and day before UW answers: lets a test move the clock.
  onUw: null as ((ticker: string, date: string) => void) | null,
}));

vi.mock('node:child_process', () => ({ spawnSync: mocks.spawnSync }));

vi.mock('../../api/_lib/db.js', () => ({
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('@upstash/redis', () => ({ Redis: class {} }));

vi.mock('./candles-backfill.mjs', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./candles-backfill.mjs')>();
  return {
    ...actual,
    fetchUwCandles: mocks.fetchUwCandles,
    loadSchwabCloses: mocks.loadSchwabCloses,
  };
});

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

import {
  INDEX_DB_ATTEMPT_TIMEOUT_MS,
  LIVE_WRITER,
} from '../../api/_lib/index-candles-write.js';
import { H1_FIRST_DAY } from './index-candle-h1.js';
import { runUndo, undoHistory } from './index-candle-history.js';
import { h2Days, runH2, runH2Days } from './index-candle-h2.js';
import { SUMMER_BACKFILL_WINDOW } from './index-candle-refit.mjs';

type Sql = NeonQueryFunction<false, false>;
type Symbol2 = 'SPX' | 'NDX';

let pg: PGlite;
let sql: Sql;
let tmp: string;

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of [52, 54, 112, 113, 114, 216]) {
    await applyMigration(pg, id);
  }
  await pg.query(`SET TimeZone = 'America/Los_Angeles'`);
  sql = neonOverPglite(pg) as unknown as Sql;
}, 60_000);

afterAll(async () => {
  await pg.close();
});

const SATURDAY = '2026-12-12T16:00:00Z';
// Wednesday 2026-12-09, CST (UTC-6).
const WED_MARKET = '2026-12-09T15:00:00Z'; // 09:00 CT
const WED_SCHWAB_ONLY = '2026-12-09T22:00:00Z'; // 16:00 CT: after the market guard, inside Schwab's
const SETTINGS = [
  'UPSTASH_REDIS_REST_URL',
  'UPSTASH_REDIS_REST_TOKEN',
  'SCHWAB_CLIENT_ID',
  'SCHWAB_CLIENT_SECRET',
] as const;
const savedEnv: Partial<Record<(typeof SETTINGS)[number], string>> = {};

const MIN = 60_000;
/**
 * What the scale test allows `h2Days` over 137,330 manifest ids: half the
 * 10-second cap on one database attempt. It takes about 70 ms idle, and 1.5 s
 * was the slowest a busy machine made it (21 times slower than idle, 2026-12-25);
 * the id scan takes 18.7 s. The plan test pins that bug by its cause, so this
 * limit is only the backstop for slowness a plan cannot see, and it breaks at a
 * 70-fold slowdown, not a 14-fold one.
 */
const SCALE_LIMIT_MS = INDEX_DB_ATTEMPT_TIMEOUT_MS / 2;
const DAY = '2026-09-15'; // Tuesday, EDT
const DAY2 = '2026-09-16'; // Wednesday
const DAY3 = '2026-09-17'; // Thursday
const FLOOR = '2026-12-09';
const API_KEY = 'uw-key';

/** What the tests know about each symbol: its ETF, the fit's ratio and price source. */
const SYM = {
  SPX: { etf: 'SPY', schwab: '$SPX', base: 600, ratio: 10, source: 'tape' },
  NDX: { etf: 'QQQ', schwab: '$NDX', base: 500, ratio: 40, source: 'parity' },
} as const;

const at = (iso: string): void => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
};

beforeEach(async () => {
  await pg.query(
    'TRUNCATE index_candles_1m, index_candles_1m_revisions RESTART IDENTITY',
  );
  await setFloor(FLOOR);
  tmp = mkdtempSync(path.join(tmpdir(), 'index-candle-h2-'));
  mkdirSync(repairDir(), { recursive: true });
  // `git rev-parse --git-common-dir` from a worktree names the main checkout's
  // .git: here, the temp folder's.
  mocks.spawnSync.mockReset().mockReturnValue({
    status: 0,
    stdout: `${path.join(tmp, '.git')}\n`,
    stderr: '',
  });
  mocks.failWrite = null;
  mocks.onWrite = null;
  mocks.onUw = null;
  uwAnswers.clear();
  at(SATURDAY);
  for (const name of SETTINGS) savedEnv[name] = process.env[name];
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
  process.env.SCHWAB_CLIENT_ID = 'client-id';
  process.env.SCHWAB_CLIENT_SECRET = 'client-secret';
  mocks.fetchUwCandles
    .mockReset()
    .mockImplementation(async (_key: string, ticker: string, date: string) => {
      mocks.onUw?.(ticker, date);
      const answer = uwAnswers.get(`${ticker}|${date}`);
      if (answer === undefined) {
        throw new Error(`the test set no UW answer for ${ticker} ${date}`);
      }
      if (answer instanceof Error) throw answer;
      return answer;
    });
  mocks.loadSchwabCloses
    .mockReset()
    .mockResolvedValue(schwabHistories([DAY, DAY2, DAY3]));
});

afterEach(async () => {
  vi.useRealTimers();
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

const repairDir = (): string =>
  path.join(tmp, 'docs', 'tmp', 'spx-candle-repair');
const historyDir = (): string => path.join(repairDir(), 'history');
const spotsDir = (): string => path.join(tmp, 'spots');

const openZ = (day: string): string => `${day}T13:30:00.000Z`;
const isoAt = (day: string, i: number): string =>
  new Date(Date.parse(openZ(day)) + i * MIN).toISOString();

/** The ETF's close at minute `i`. */
const etfClose = (symbol: Symbol2, i: number): number =>
  SYM[symbol].base + i * 0.01;

interface UwBar {
  start_time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  market_time: string;
}

/** UW's bar of minute `i` of a regular session. */
function uwBar(symbol: Symbol2, day: string, i: number): UwBar {
  const close = etfClose(symbol, i);
  return {
    start_time: isoAt(day, i),
    open: close - 0.05,
    high: close + 0.1,
    low: close - 0.1,
    close,
    volume: 1000 + i,
    market_time: 'r',
  };
}

/** A pre-market and a post-market bar: the answer has them, H2 does not write them. */
const extendedBars = (day: string): UwBar[] => [
  {
    start_time: `${day}T13:00:00.000Z`,
    open: 599,
    high: 599.5,
    low: 598.5,
    close: 599,
    volume: 5,
    market_time: 'pr',
  },
  {
    start_time: `${day}T20:30:00.000Z`,
    open: 604,
    high: 604.5,
    low: 603.5,
    close: 604,
    volume: 6,
    market_time: 'po',
  },
];

type UwAnswer =
  | { kind: 'ok'; rows: UwBar[] }
  | { kind: 'empty' }
  | { kind: 'error'; status: string; detail: string }
  | Error;

const uwAnswers = new Map<string, UwAnswer>();

/** UW's answer for the symbol's ETF on `day`: a full session, minus `without`, with `over` swapped in. */
function setUw(
  symbol: Symbol2,
  day: string,
  {
    without = [],
    over = {},
    extended = true,
    answer,
  }: {
    without?: readonly number[];
    over?: Record<number, Partial<UwBar>>;
    extended?: boolean;
    answer?: UwAnswer;
  } = {},
): void {
  const key = `${SYM[symbol].etf}|${day}`;
  if (answer !== undefined) {
    uwAnswers.set(key, answer);
    return;
  }
  const rows = Array.from({ length: 390 }, (_, i) => i)
    .filter((i) => !without.includes(i))
    .map((i) => ({ ...uwBar(symbol, day, i), ...over[i] }));
  uwAnswers.set(key, {
    kind: 'ok',
    rows: extended ? [...extendedBars(day), ...rows] : rows,
  });
}

/** The fit's highest high and lowest low of a day. */
const fittedHigh = (symbol: Symbol2): number =>
  (etfClose(symbol, 389) + 0.1) * SYM[symbol].ratio;
const fittedLow = (symbol: Symbol2): number =>
  (SYM[symbol].base - 0.1) * SYM[symbol].ratio;

interface HistoryEntry {
  closes: Map<string, number>;
  extremes: Map<string, { high: number; low: number }>;
}

/**
 * What `loadSchwabCloses` answers for `days`: the four symbols' daily closes
 * (the index 0.01% over the fit) and the index's daily range. `extremes` swaps
 * a day's range for another; `failure` fails the index's whole history.
 */
function schwabHistories(
  days: readonly string[],
  {
    extremes = {},
    failure,
  }: {
    extremes?: Record<string, { high: number; low: number }>;
    failure?: { kind: string; detail: string };
  } = {},
): Map<string, HistoryEntry | { failure: { kind: string; detail: string } }> {
  const out = new Map<
    string,
    HistoryEntry | { failure: { kind: string; detail: string } }
  >();
  for (const symbol of ['SPX', 'NDX'] as const) {
    const { etf, schwab, ratio } = SYM[symbol];
    const etfCloses = new Map<string, number>();
    const indexCloses = new Map<string, number>();
    const ranges = new Map<string, { high: number; low: number }>();
    for (const day of days) {
      etfCloses.set(day, etfClose(symbol, 389));
      indexCloses.set(day, etfClose(symbol, 389) * ratio * 1.0001);
      ranges.set(
        day,
        extremes[day] ?? {
          high: fittedHigh(symbol) + 0.5,
          low: fittedLow(symbol) - 0.3,
        },
      );
    }
    out.set(etf, { closes: etfCloses, extremes: new Map() });
    out.set(
      schwab,
      failure !== undefined && symbol === 'SPX'
        ? { failure }
        : { closes: indexCloses, extremes: ranges },
    );
  }
  return out;
}

/** The day's price file: a price for each of its first `count` regular minutes, the ETF close times the ratio. */
function saveSpots(
  symbol: Symbol2,
  day: string,
  {
    count = 390,
    source = SYM[symbol].source as string,
    over = {},
  }: { count?: number; source?: string; over?: Record<string, unknown> } = {},
): void {
  mkdirSync(spotsDir(), { recursive: true });
  const minutes: Record<string, number> = {};
  for (let i = 0; i < count; i++) {
    minutes[String(Date.parse(isoAt(day, i)) / MIN)] =
      etfClose(symbol, i) * SYM[symbol].ratio;
  }
  writeFileSync(
    path.join(spotsDir(), `${symbol}-${day}-spots.json`),
    JSON.stringify({ symbol, date: day, source, minutes, ...over }),
  );
}

/** Store `count` rows from minute `from` of `day`, all alike, as an earlier writer left them. */
async function seedStored(
  day: string,
  {
    from = 0,
    count,
    source = null,
    close = 5000,
    volume = 7,
    marketTime = 'r',
    symbol = 'SPX',
    startIso = openZ(day),
    createdAt = '2026-05-03T23:30:00Z',
  }: {
    from?: number;
    count: number;
    source?: string | null;
    close?: number;
    volume?: number;
    marketTime?: string;
    symbol?: string;
    startIso?: string;
    createdAt?: string;
  },
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time,
        source, created_at)
     SELECT $1::text, $2::date, $3::timestamptz + (g + $4::int) * interval '1 minute',
            $5::numeric, $5::numeric, $5::numeric, $5::numeric, $6::int,
            $7::text, $8::text, $9::timestamptz
     FROM generate_series(0, $10::int - 1) AS g`,
    [
      symbol,
      day,
      startIso,
      from,
      close,
      volume,
      marketTime,
      source,
      createdAt,
      count,
    ],
  );
}

/** A day the old live cron left: 390 regular rows, a pre-market and a post-market row. */
async function seedLive(
  day = DAY,
  symbol: Symbol2 = 'SPX',
  over: { count?: number; source?: string | null; close?: number } = {},
): Promise<void> {
  await seedStored(day, { count: 390, symbol, ...over });
  await seedStored(day, {
    count: 1,
    symbol,
    close: 4000,
    marketTime: 'pr',
    startIso: `${day}T13:00:00.000Z`,
  });
  await seedStored(day, {
    count: 1,
    symbol,
    close: 4001,
    marketTime: 'po',
    startIso: `${day}T20:30:00.000Z`,
  });
}

/** A day ready to run: its rows, its price file and UW's answer. */
async function seedScenario(
  day = DAY,
  symbol: Symbol2 = 'SPX',
  over: { source?: string | null } = {},
): Promise<void> {
  await seedLive(day, symbol, over);
  saveSpots(symbol, day);
  setUw(symbol, day);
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
  }>(
    `SELECT to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
            close::float8 AS close, source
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

/** The ids of `symbol`'s rows on `day`, oldest first. */
async function idsOf(day: string, symbol = 'SPX'): Promise<number[]> {
  const { rows } = await pg.query<{ id: number }>(
    `SELECT id FROM index_candles_1m
     WHERE symbol = $1 AND date = $2::date AND market_time = 'r'
     ORDER BY timestamp`,
    [symbol, day],
  );
  return rows.map((r) => r.id);
}

/** An old repair or refit manifest in the main checkout's folder (`kind` set for a refit). */
function writeOldManifest(
  name: string,
  fields: Record<string, unknown>,
): string {
  const file = path.join(repairDir(), `${name}.manifest.json`);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      symbol: 'SPX',
      date: DAY,
      backup: path.join(repairDir(), `${name}.jsonl`),
      backedUpIds: [],
      insertedIds: [],
      marker: '2026-11-25T00:00:00.000Z',
      committed: true,
      ...fields,
    }),
  );
  return file;
}

/** A history manifest of another step in the history folder (an h4 run, for the clip check). */
function writeHistoryManifest(
  name: string,
  fields: Record<string, unknown>,
): string {
  mkdirSync(historyDir(), { recursive: true });
  const file = path.join(historyDir(), `${name}.manifest.json`);
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      kind: 'h4',
      symbol: 'SPX',
      date: DAY,
      backup: path.join(historyDir(), `${name}.jsonl`),
      backedUpMinutes: [],
      insertedMinutes: [],
      marker: '2026-12-10T00:00:00.000Z',
      committed: true,
      ...fields,
    }),
  );
  return file;
}

/** What a run leaves behind: the history folder and the log. */
async function footprint(): Promise<{ history: string[]; revisions: number }> {
  const { rows } = await pg.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM index_candles_1m_revisions WHERE writer <> $1`,
    [LIVE_WRITER],
  );
  return {
    history: existsSync(historyDir()) ? readdirSync(historyDir()) : [],
    revisions: rows[0]?.n ?? 0,
  };
}

const RUN_DEFAULTS = {
  symbol: 'SPX',
  date: DAY as string | null,
  apply: true,
  apiKey: API_KEY,
} as const;

/** The options of a `runH2` call, the spots folder of this test included. */
const run = (
  over: Partial<{
    symbol: Symbol2;
    date: string | null;
    apply: boolean;
    emit: (lines: readonly string[]) => void;
  }> = {},
) => ({ ...RUN_DEFAULTS, spotsDir: spotsDir(), ...over });

type Driver = {
  query: (statement: string, params: unknown[]) => Promise<unknown>;
};

/**
 * `sql` with a hook before every tagged-template statement (a promise it
 * returns stands in for the statement) and before every `query`.
 */
function wrapped({
  template,
  query,
}: {
  template?: (text: string) => Promise<unknown> | undefined;
  query?: (statement: string) => Promise<void> | void;
}): Sql {
  const tag = (strings: TemplateStringsArray, ...params: unknown[]) =>
    template?.(strings.join('?')) ??
    (sql as unknown as (...a: unknown[]) => unknown)(strings, ...params);
  return Object.assign(tag, sql, {
    query: async (statement: string, params: unknown[]) => {
      await query?.(statement);
      return (sql as unknown as Driver).query(statement, params);
    },
  }) as unknown as Sql;
}

/**
 * `sql` that also keeps the text and the params of every tagged-template
 * statement sent through it, so a test can EXPLAIN what the code sent.
 */
function recording(): {
  db: Sql;
  sent: { text: string; params: unknown[] }[];
} {
  const sent: { text: string; params: unknown[] }[] = [];
  const tag = (strings: TemplateStringsArray, ...params: unknown[]) => {
    const query = (
      sql as unknown as (...a: unknown[]) => { text: string; params: unknown[] }
    )(strings, ...params);
    sent.push({ text: query.text, params: query.params });
    return query;
  };
  return { db: Object.assign(tag, sql) as unknown as Sql, sent };
}

// ── h2Days ─────────────────────────────────────────────────

describe('h2Days', () => {
  const ASK = () => ({
    symbol: 'SPX' as const,
    manifestDir: repairDir(),
    spotsDir: spotsDir(),
  });

  it('lists a day with live rows, counting them, with whether its price file is there', async () => {
    await seedLive(DAY);
    await seedLive(DAY2);
    saveSpots('SPX', DAY);

    expect(await h2Days(sql, ASK())).toEqual([
      { date: DAY, liveRows: 390, hasSpots: true },
      { date: DAY2, liveRows: 390, hasSpots: false },
    ]);
  });

  it('leaves out pre- and post-market rows, the other symbol, and days from 2026-10-12 on', async () => {
    await seedStored(DAY, {
      count: 1,
      marketTime: 'pr',
      startIso: `${DAY}T13:00:00.000Z`,
    });
    await seedLive(DAY2, 'NDX');
    await seedLive(H1_FIRST_DAY);
    await seedLive('2026-10-09');

    expect(await h2Days(sql, ASK())).toEqual([
      { date: '2026-10-09', liveRows: 390, hasSpots: false },
    ]);
  });

  it('skips a day fully refit: every regular row is one a manifest inserted', async () => {
    await seedLive(DAY);
    await seedLive(DAY2);
    writeOldManifest('repair-day', { insertedIds: await idsOf(DAY) });
    writeOldManifest('refit-day2', {
      kind: 'refit',
      date: DAY2,
      insertedIds: await idsOf(DAY2),
    });

    expect(await h2Days(sql, ASK())).toEqual([]);
  });

  it('lists a mixed day, counting only the rows no manifest inserted', async () => {
    await seedLive(DAY);
    const ids = await idsOf(DAY);
    // The manifest knows the first 300; the other 90 are a live cron's.
    writeOldManifest('refit-day', {
      kind: 'refit',
      insertedIds: ids.slice(0, 300),
    });

    expect(await h2Days(sql, ASK())).toEqual([
      { date: DAY, liveRows: 90, hasSpots: false },
    ]);
  });

  it('skips a summer-backfill day: its rows were all written in the backfill minute', async () => {
    await seedStored(DAY, {
      count: 390,
      createdAt: SUMMER_BACKFILL_WINDOW.from,
    });
    // One minute later is not the backfill's, and half-open: the end is outside.
    await seedStored(DAY2, {
      count: 390,
      createdAt: SUMMER_BACKFILL_WINDOW.to,
    });

    expect(await h2Days(sql, ASK())).toEqual([
      { date: DAY2, liveRows: 390, hasSpots: false },
    ]);
  });

  it('counts a mixed summer day by its rows outside the backfill minute', async () => {
    await seedStored(DAY, {
      count: 380,
      createdAt: '2026-11-06T22:19:30Z',
    });
    await seedStored(DAY, { from: 380, count: 10 });

    expect(await h2Days(sql, ASK())).toEqual([
      { date: DAY, liveRows: 10, hasSpots: false },
    ]);
  });

  it('does not count an uncommitted manifest, another symbol, or a lottery manifest as a run that inserted the rows', async () => {
    await seedLive(DAY);
    const ids = await idsOf(DAY);
    writeOldManifest('never-committed', { committed: false, insertedIds: ids });
    writeOldManifest('other-symbol', { symbol: 'NDX', insertedIds: ids });
    writeOldManifest('lottery', {
      kind: 'lottery-spots',
      symbol: undefined,
      insertedIds: ids,
    });

    expect(await h2Days(sql, ASK())).toEqual([
      { date: DAY, liveRows: 390, hasSpots: false },
    ]);
  });

  it('flags a day with no price file, and one whose price file cannot be used', async () => {
    await seedLive(DAY);
    await seedLive(DAY2);
    await seedLive(DAY3);
    saveSpots('SPX', DAY2, { source: 'nonsense' });
    saveSpots('SPX', DAY3, { over: { symbol: 'NDX' } });

    expect(await h2Days(sql, ASK())).toEqual([
      { date: DAY, liveRows: 390, hasSpots: false },
      { date: DAY2, liveRows: 390, hasSpots: false },
      { date: DAY3, liveRows: 390, hasSpots: false },
    ]);
  });

  it('says there is no price file when the folder does not exist', async () => {
    await seedLive(DAY);

    expect(
      await h2Days(sql, { ...ASK(), spotsDir: path.join(tmp, 'nowhere') }),
    ).toEqual([{ date: DAY, liveRows: 390, hasSpots: false }]);
  });

  it('is empty when nothing is live', async () => {
    expect(await h2Days(sql, ASK())).toEqual([]);
  });

  it('throws, naming the file, on a manifest it cannot read: a day it hides would be refit', async () => {
    await seedLive(DAY);
    writeFileSync(
      path.join(repairDir(), 'torn.manifest.json'),
      '{"version":1,',
    );

    await expect(h2Days(sql, ASK())).rejects.toThrow(
      /torn\.manifest\.json is not valid JSON/,
    );

    rmSync(path.join(repairDir(), 'torn.manifest.json'));
    writeFileSync(
      path.join(repairDir(), 'odd.manifest.json'),
      JSON.stringify({ version: 2 }),
    );
    await expect(h2Days(sql, ASK())).rejects.toThrow(
      /odd\.manifest\.json is not an index-candle repair manifest/,
    );
  });

  it('throws when the manifest folder cannot be read: with none read, every day would look live', async () => {
    await seedLive(DAY);

    await expect(
      h2Days(sql, { ...ASK(), manifestDir: path.join(tmp, 'nowhere') }),
    ).rejects.toThrow(/nowhere/);
  });

  it('flags a price file of the other symbol source: SPX needs tape, NDX needs parity', async () => {
    await seedLive(DAY, 'SPX');
    await seedLive(DAY2, 'SPX');
    await seedLive(DAY, 'NDX');
    await seedLive(DAY2, 'NDX');
    saveSpots('SPX', DAY); // tape, as SPX needs
    saveSpots('SPX', DAY2, { source: 'parity' });
    saveSpots('NDX', DAY); // parity, as NDX needs
    saveSpots('NDX', DAY2, { source: 'tape' });

    expect(await h2Days(sql, ASK())).toEqual([
      { date: DAY, liveRows: 390, hasSpots: true },
      { date: DAY2, liveRows: 390, hasSpots: false },
    ]);
    expect(await h2Days(sql, { ...ASK(), symbol: 'NDX' })).toEqual([
      { date: DAY, liveRows: 390, hasSpots: true },
      { date: DAY2, liveRows: 390, hasSpots: false },
    ]);
  });

  it("compares the manifest ids with an array of the id column's own type: a bigint[] against the int4 id is the scan that outran the 10-second cap", async () => {
    // Postgres hashes an `id = ANY(array)` test only when both sides share a
    // hash function. An int4 `id` against a bigint[] does not, so every stored
    // row is checked against every manifest id (137,330 of them, 18.7 seconds
    // at full size). EXPLAIN has no "hashed" marker, so the plan is read for
    // the array's type. 20 ids are enough to make the array eligible for
    // hashing (Postgres hashes from 9 elements) and keep the plan short: at
    // full size EXPLAIN prints every id.
    await seedLive(DAY);
    writeOldManifest('refit', {
      kind: 'refit',
      insertedIds: Array.from({ length: 20 }, (_, i) => 100_000_000 + i),
    });
    const { db, sent } = recording();

    const days = await h2Days(db, ASK());

    expect(days).toEqual([{ date: DAY, liveRows: 390, hasSpots: false }]);
    // The one statement h2Days sends: nothing captured would pass vacuously.
    expect(sent).toHaveLength(1);
    const { text, params } = sent[0] as { text: string; params: unknown[] };
    const { rows: typed } = await pg.query<{ type: string }>(
      `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
       WHERE attrelid = 'index_candles_1m'::regclass AND attname = 'id'`,
    );
    const idType = typed[0]?.type as string;
    const { rows: planned } = await pg.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (COSTS OFF) ${text}`,
      params,
    );
    const plan = planned.map((r) => r['QUERY PLAN']).join('\n');

    // Postgres prints the test as `id <> ALL ('{...}'::integer[])`.
    expect(plan).toMatch(/\bid <> ALL \('\{[\d,]+\}'::[a-z ]+\[\]\)/);
    // The array's type is the column's, read from the catalog so that a later
    // move of `id` to bigint turns neither check upside down. A bigint[] against
    // an integer id is the bug.
    const arrayTypes = [...plan.matchAll(/'::([a-z ]+)\[\]/g)].map((m) => m[1]);
    expect(arrayTypes).toEqual([idType]);
  });

  it('lists the days at the size of the real manifests: 137,330 inserted ids over 23,400 live rows, within the limit that backstops what a plan cannot show', async () => {
    // The committed manifests hold 137,330 NDX ids and 99,892 SPX ids. Almost
    // none of them is a row of this table. The test above pins the cause of the
    // one slowness a plan shows: an array of another integer type than `id`,
    // which Postgres cannot hash, so every stored row is checked against every
    // id (about 18 seconds here with `::bigint[]`, under 0.1 second with
    // `::int[]`). This one still covers what a plan cannot show: reading and
    // parsing the manifests, sending a 137,330-element parameter, and the
    // `readSpots` loop over the days.
    const DAYS = 60;
    await pg.query(
      `INSERT INTO index_candles_1m
           (symbol, date, timestamp, open, high, low, close, volume, market_time, created_at)
         SELECT 'SPX', '2026-01-05'::date + (g / 390),
                '2026-01-05T14:30:00Z'::timestamptz + g * interval '1 minute',
                5000, 5000, 5000, 5000, 7, 'r', '2026-05-03T23:30:00Z'
         FROM generate_series(0, $1::int - 1) AS g`,
      [DAYS * 390],
    );
    // The first day's rows are the manifest's (ids 1..390); the rest of the
    // 137,330 ids are ones no row has.
    const known = Array.from({ length: 390 }, (_, i) => i + 1);
    const others = Array.from(
      { length: 137_330 - 390 },
      (_, i) => 100_000_000 + i,
    );
    writeOldManifest('big-refit', {
      kind: 'refit',
      insertedIds: [...known, ...others],
    });

    const started = performance.now();
    const days = await h2Days(sql, ASK());
    const elapsedMs = performance.now() - started;

    expect(days).toHaveLength(DAYS - 1);
    expect(days.every((d) => d.liveRows === 390)).toBe(true);
    expect(days.map((d) => d.date)).not.toContain('2026-01-05');
    expect(elapsedMs).toBeLessThan(SCALE_LIMIT_MS);
  }, 300_000);
});

// ── runH2Days ──────────────────────────────────────────────

describe('runH2Days', () => {
  it('prints each day with its live rows and its price file, then a summary', async () => {
    await seedLive(DAY);
    await seedLive(DAY2);
    saveSpots('SPX', DAY);

    const out = await runH2Days(sql, { symbol: 'SPX', spotsDir: spotsDir() });

    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      "SPX: 2 day(s) before 2026-10-12 hold live regular rows (not a repair's, a refit's or the summer backfill's):",
      '  2026-09-15  390 live row(s)  price file: yes',
      '  2026-09-16  390 live row(s)  price file: no usable one',
      'SPX h2-days: 2 day(s), 1 with a usable price file, 1 without',
    ]);
  });

  it('says so when no day is live', async () => {
    const out = await runH2Days(sql, { symbol: 'NDX', spotsDir: spotsDir() });

    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      'NDX: no day before 2026-10-12 holds a live regular row.',
    ]);
  });

  it('reads the database and files only: no UW, Schwab or clock guard', async () => {
    await seedLive(DAY);
    at(WED_MARKET);

    const out = await runH2Days(sql, { symbol: 'SPX', spotsDir: spotsDir() });

    expect(out.exitCode).toBe(0);
    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
    expect(mocks.loadSchwabCloses).not.toHaveBeenCalled();
  });
});

// ── runH2: a dry run ───────────────────────────────────────

describe('runH2 dry run', () => {
  it('says how many UW bars it left out, and why, when a zero-priced pre-market bar leaves the regular day whole', async () => {
    await seedScenario(DAY);
    const pre = extendedBars(DAY)[0] as UwBar;
    // Replace the pre-market bar with one priced 0: the day's 390 regular bars are untouched.
    setUw('SPX', DAY, {
      answer: {
        kind: 'ok',
        rows: [
          { ...pre, open: 0, high: 0, low: 0, close: 0 },
          ...Array.from({ length: 390 }, (_, i) => uwBar('SPX', DAY, i)),
        ],
      },
    });

    const out = await runH2(sql, run({ apply: false }));

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      '  left out 1 UW bar(s): on another ET day, a repeated minute, malformed, or a price of 0 or below',
    );
  });

  it('prints what it would write and writes nothing, calling UW once a day and Schwab once', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    const before = await stored();
    const left = await footprint();

    const out = await runH2(sql, run({ date: null, apply: false }));

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'SPX 2026-09-15: would write 390 row(s) (390 planned, 0 already as stored, 0 schwab row(s) kept)',
    );
    expect(text(out)).toContain(
      '  fit: ratio 10 (close ratio 10.001), tape prices, 390 of 390 minutes matched, dh -0.5 dl +0.3',
    );
    expect(text(out)).toContain(
      '  hand-check, close stored -> fitted: 08:30 CT (open) 5000 -> 6000; 14:59 CT (highest close) 5000 -> 6038.9',
    );
    expect(text(out)).toContain(
      'SPX h2 2026-09-15 to 2026-09-16: 2 day(s): 2 would write, 0 unchanged, 0 skipped, 0 failed',
    );
    expect(out.lines.at(-1)).toBe(
      'DRY RUN: nothing written. Re-run with --apply to write.',
    );
    expect(await stored()).toEqual(before);
    expect(await footprint()).toEqual(left);
    // Schwab's history once, for the whole range; UW's bars once a day.
    expect(mocks.loadSchwabCloses).toHaveBeenCalledTimes(1);
    expect(mocks.loadSchwabCloses.mock.calls[0]?.slice(1)).toEqual([
      { clientId: 'client-id', clientSecret: 'client-secret' },
      DAY,
      DAY2,
    ]);
    expect(mocks.fetchUwCandles).toHaveBeenCalledTimes(2);
    expect(mocks.fetchUwCandles.mock.calls[0]?.slice(0, 3)).toEqual([
      API_KEY,
      'SPY',
      DAY,
    ]);
    expect(typeof mocks.fetchUwCandles.mock.calls[0]?.[3]).toBe('function');
  });

  it('runs one day with --date, and counts a minute with no stored row as a row to write', async () => {
    await seedScenario(DAY);
    await pg.query(
      `DELETE FROM index_candles_1m WHERE timestamp = $1::timestamptz AND symbol = 'SPX'`,
      [isoAt(DAY, 5)],
    );
    await seedScenario(DAY2);

    const out = await runH2(sql, run({ apply: false }));

    expect(text(out)).toContain('would write 390 row(s)');
    expect(text(out)).toContain('SPX h2 2026-09-15 to 2026-09-15: 1 day(s)');
    expect(mocks.fetchUwCandles).toHaveBeenCalledTimes(1);
  });
});

// ── runH2 --apply: what it writes ──────────────────────────

describe('runH2 --apply', () => {
  it('writes etf_fit rows logged as history-h2: the final ETF bars times the fitted ratio, the ETF volume', async () => {
    await seedScenario(DAY);

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(0);
    const rows = regularRows(await stored());
    expect(rows).toHaveLength(390);
    for (const row of rows) {
      const close = etfClose('SPX', row.i);
      expect(row.source).toBe('etf_fit');
      expect(row.open).toBeCloseTo((close - 0.05) * 10, 6);
      expect(row.high).toBeCloseTo((close + 0.1) * 10, 6);
      expect(row.low).toBeCloseTo((close - 0.1) * 10, 6);
      expect(row.close).toBeCloseTo(close * 10, 6);
      expect(row.volume).toBe(1000 + row.i);
    }
    const log = await revisions('history-h2');
    expect(log).toHaveLength(390);
    expect(log.every((r) => r.source === 'etf_fit')).toBe(true);
    expect(await revisions('history-h1')).toEqual([]);
    expect(text(out)).toContain(
      'SPX 2026-09-15: wrote 390 row(s) (390 planned',
    );
    expect(text(out)).toContain(
      'SPX h2 2026-09-15 to 2026-09-15: 1 day(s): 1 written, 0 unchanged, 0 skipped, 0 failed',
    );
    expect(text(out)).not.toContain('DRY RUN');
  });

  it("keeps each stored row's id and creation time: it updates, it does not replace", async () => {
    await seedScenario(DAY);
    const before = regularRows(await stored());

    await runH2(sql, run());

    const after = regularRows(await stored());
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(after.map((r) => r.created_at)).toEqual(
      before.map((r) => r.created_at),
    );
  });

  it('writes a manifest of kind h2 with the ratio, the close ratio and the price source, committed after the rows', async () => {
    await seedScenario(DAY);

    const out = await runH2(sql, run());

    expect(manifests()).toHaveLength(1);
    const name = manifests()[0] as string;
    expect(readManifest(name)).toMatchObject({
      version: 1,
      kind: 'h2',
      symbol: 'SPX',
      date: DAY,
      committed: true,
      priceSource: 'tape',
    });
    const manifest = readManifest(name);
    expect(manifest.ratio).toBeCloseTo(10, 9);
    expect(manifest.closeRatio).toBeCloseTo(10.001, 6);
    expect(manifest.insertedMinutes).toEqual([]);
    expect(manifest.backedUpMinutes).toHaveLength(390);
    expect(text(out)).toContain(`  manifest ${path.join(historyDir(), name)}`);
    // The backup file is next to it, one JSON line per backed-up row.
    const backup = readdirSync(historyDir()).find((n) => n.endsWith('.jsonl'));
    expect(
      readFileSync(path.join(historyDir(), backup as string), 'utf8')
        .trim()
        .split('\n'),
    ).toHaveLength(390);
  });

  it('backs up, then writes the manifest uncommitted, and only then writes the rows', async () => {
    await seedScenario(DAY);
    const seen: { files: string[]; manifest: unknown; rowsBefore: number }[] =
      [];
    const watching = wrapped({
      query: async (statement) => {
        if (!statement.includes('INSERT INTO index_candles_1m')) return;
        const names = existsSync(historyDir()) ? readdirSync(historyDir()) : [];
        const manifestName = names.find((n) => n.endsWith('.manifest.json'));
        seen.push({
          files: names.sort(),
          manifest:
            manifestName === undefined ? null : readManifest(manifestName),
          rowsBefore: (await stored()).filter((r) => r.source === 'etf_fit')
            .length,
        });
      },
    });

    await runH2(watching, run());

    expect(seen).toHaveLength(1);
    expect(seen[0]?.files.map((n) => n.replace(/^.*\./, ''))).toEqual([
      'jsonl',
      'json',
    ]);
    expect(seen[0]?.manifest).toMatchObject({ kind: 'h2', committed: false });
    expect(seen[0]?.rowsBefore).toBe(0);
    expect(readManifest(manifests()[0] as string).committed).toBe(true);
  });

  it("leaves pr and po rows alone, however UW's answer has them", async () => {
    await seedScenario(DAY);
    const extended = (await stored()).filter((r) => r.market_time !== 'r');
    expect(extended).toHaveLength(2);

    await runH2(sql, run());

    expect((await stored()).filter((r) => r.market_time !== 'r')).toEqual(
      extended,
    );
    expect((await revisions('history-h2')).map((r) => r.close)).not.toContain(
      4000,
    );
  });

  it('writes nothing on a re-run: no backup, no manifest, no log row, and says the day is unchanged', async () => {
    await seedScenario(DAY);
    await runH2(sql, run());
    const left = await footprint();
    const before = await stored();

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'SPX 2026-09-15: nothing to write (390 planned, 390 already as stored, 0 schwab row(s) kept)',
    );
    expect(text(out)).toContain(
      '1 day(s): 0 written, 1 unchanged, 0 skipped, 0 failed',
    );
    expect(await footprint()).toEqual(left);
    expect(await stored()).toEqual(before);
  });

  it('writes only the rows that differ when part of a day is already as the fit makes it', async () => {
    await seedScenario(DAY);
    await runH2(sql, run());
    // Someone changes 5 rows: the next run puts those back and no others.
    await pg.query(
      `UPDATE index_candles_1m SET close = close + 1
       WHERE symbol = 'SPX' AND market_time = 'r' AND timestamp < $1::timestamptz + interval '5 minutes'`,
      [openZ(DAY)],
    );
    const logged = (await revisions('history-h2')).length;
    // A backup is named by the minute it is made in: the second run is later.
    at('2026-12-12T16:05:00Z');

    const out = await runH2(sql, run());

    expect(text(out)).toContain(
      'wrote 5 row(s) (390 planned, 385 already as stored',
    );
    expect((await revisions('history-h2')).length).toBe(logged + 5);
    expect(manifests()).toHaveLength(2);
  });

  it('compares a row as the column stores it: the same value is unchanged however it was written', async () => {
    await seedScenario(DAY);
    await runH2(sql, run());
    // The same numbers, stored with trailing zeros: NUMERIC compares them equal.
    await pg.query(
      `UPDATE index_candles_1m SET close = close::numeric(40,20)
       WHERE symbol = 'SPX' AND market_time = 'r'`,
    );
    const left = await footprint();

    const out = await runH2(sql, run());

    expect(text(out)).toContain('nothing to write');
    expect(await footprint()).toEqual(left);
  });

  it('never overwrites a schwab row: it keeps them, writes the rest, and counts them', async () => {
    await seedStored(DAY, { count: 380 });
    await seedStored(DAY, {
      from: 380,
      count: 10,
      source: 'schwab',
      close: 9000,
    });
    saveSpots('SPX', DAY);
    setUw('SPX', DAY);

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(0);
    const rows = regularRows(await stored());
    const schwab = rows.filter((r) => r.source === 'schwab');
    expect(schwab).toHaveLength(10);
    expect(schwab.every((r) => r.close === 9000)).toBe(true);
    expect(rows.filter((r) => r.source === 'etf_fit')).toHaveLength(380);
    expect(await revisions('history-h2')).toHaveLength(380);
    expect(text(out)).toContain(
      'wrote 380 row(s) (390 planned, 0 already as stored, 10 schwab row(s) kept)',
    );
  });

  it('treats a day whose every stored row is schwab as unchanged: no backup, no manifest', async () => {
    await seedLive(DAY, 'SPX', { source: 'schwab', close: 9000 });
    saveSpots('SPX', DAY);
    setUw('SPX', DAY);

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'SPX 2026-09-15: nothing to write (390 planned, 0 already as stored, 390 schwab row(s) kept)',
    );
    expect(manifests()).toEqual([]);
    expect(await revisions('history-h2')).toEqual([]);
  });

  it('prints what was written, and the plan count as well when they differ, without failing the day', async () => {
    await seedScenario(DAY);
    // Between the plan and the write another writer makes the first 5 minutes
    // `schwab`: the fence keeps them, so 385 of the 390 planned rows land.
    let raced = false;
    const racing = wrapped({
      query: async (statement) => {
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
      },
    });

    const out = await runH2(racing, run());

    expect(raced).toBe(true);
    expect(out.exitCode).toBe(0);
    expect(await revisions('history-h2')).toHaveLength(385);
    expect(text(out)).toContain(
      'SPX 2026-09-15: wrote 385 row(s), the plan had 390 (390 planned',
    );
    expect(text(out)).toContain('1 written, 0 unchanged, 0 skipped, 0 failed');
    // The summary does not pass the day off as complete: it says how far short.
    expect(out.lines.slice(-2)).toEqual([
      'SPX h2 2026-09-15 to 2026-09-15: 1 day(s): 1 written, 0 unchanged, 0 skipped, 0 failed',
      '  short of the plan: 5 of 390 planned row(s), in 1 day(s) (a row another writer made schwab after the day was read is kept as it is)',
    ]);
  });

  it('adds up the shortfall over the days that have one, and leaves a clean day out of it', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    // Another writer makes minute 0 of the first day `schwab` as its write runs.
    let writes = 0;
    const racing = wrapped({
      query: async (statement) => {
        if (statement.includes('INSERT INTO index_candles_1m')) {
          const day = [DAY, DAY2][writes++];
          if (day === DAY) {
            await pg.query(
              `UPDATE index_candles_1m SET source = 'schwab'
               WHERE symbol = 'SPX' AND market_time = 'r' AND timestamp = $1::timestamptz`,
              [openZ(DAY)],
            );
          }
        }
      },
    });

    const out = await runH2(racing, run({ date: null }));

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'SPX 2026-09-15: wrote 389 row(s), the plan had 390',
    );
    expect(text(out)).toContain('SPX 2026-09-16: wrote 390 row(s) (');
    expect(out.lines.slice(-2)).toEqual([
      'SPX h2 2026-09-15 to 2026-09-16: 2 day(s): 2 written, 0 unchanged, 0 skipped, 0 failed',
      '  short of the plan: 1 of 780 planned row(s), in 1 day(s) (a row another writer made schwab after the day was read is kept as it is)',
    ]);
  });

  it('says nothing about a shortfall when every planned row landed, or on a dry run', async () => {
    await seedScenario(DAY);

    const dry = await runH2(sql, run({ apply: false }));
    const applied = await runH2(sql, run());

    expect(text(dry)).not.toContain('short of the plan');
    expect(text(applied)).not.toContain('short of the plan');
  });

  it('lists a stored regular row at a minute the new rows do not cover, and leaves it', async () => {
    await seedScenario(DAY);
    // Regular rows at 09:05 and 09:06 ET, before the open, and at 16:00 ET,
    // after the session's last minute.
    await seedStored(DAY, {
      count: 2,
      close: 4243,
      startIso: `${DAY}T13:05:00.000Z`,
    });
    await seedStored(DAY, {
      count: 1,
      close: 4242,
      startIso: `${DAY}T20:00:00.000Z`,
    });

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      '  3 stored regular row(s) the fit does not cover, left alone: 08:05-08:06 CT (2 min), 15:00 CT',
    );
    const left = (await stored()).filter(
      (r) => r.close === 4242 || r.close === 4243,
    );
    expect(left).toHaveLength(3);
    expect(left.every((r) => r.source === null)).toBe(true);
    // The 390 session rows are written all the same.
    expect(await revisions('history-h2')).toHaveLength(390);
  });

  it('fits NDX with the parity price source and QQQ bars', async () => {
    await seedScenario(DAY, 'NDX');

    const out = await runH2(sql, run({ symbol: 'NDX' }));

    expect(out.exitCode).toBe(0);
    expect(mocks.fetchUwCandles.mock.calls[0]?.slice(1, 3)).toEqual([
      'QQQ',
      DAY,
    ]);
    const rows = regularRows(await stored(DAY, 'NDX'));
    expect(rows).toHaveLength(390);
    expect(rows[0]?.close).toBeCloseTo(etfClose('NDX', 0) * 40, 6);
    expect(text(out)).toContain('parity prices');
    expect(readManifest(manifests()[0] as string)).toMatchObject({
      symbol: 'NDX',
      priceSource: 'parity',
    });
    // The other symbol's rows are not read or written.
    expect(await stored(DAY, 'SPX')).toEqual([]);
  });

  it('can be undone: the undo puts the stored rows back and deletes the minutes the run inserted', async () => {
    await seedScenario(DAY);
    await pg.query(
      `DELETE FROM index_candles_1m WHERE timestamp = $1::timestamptz AND symbol = 'SPX'`,
      [isoAt(DAY, 7)],
    );
    const before = await stored();
    await runH2(sql, run());
    expect(regularRows(await stored())).toHaveLength(390);
    const file = path.join(historyDir(), manifests()[0] as string);

    const report = await undoHistory(sql, file, { apply: true });

    expect(report.kind).toBe('h2');
    expect(report.removed).toBe(1);
    expect(report.restored).toBe(389);
    const after = await stored();
    expect(after.map((r) => [r.timestamp, r.close, r.source])).toEqual(
      before.map((r) => [r.timestamp, r.close, r.source]),
    );
  });
});

// ── runH2: days it skips ───────────────────────────────────

describe('runH2, the days it skips', () => {
  it('flags a day with no price file, names the file, and leaves its rows', async () => {
    await seedLive(DAY);
    setUw('SPX', DAY);
    const before = await stored();
    const left = await footprint();

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      'SPX 2026-09-15: SKIPPED, rows left as they are: no price file SPX-2026-09-15-spots.json',
    );
    expect(text(out)).toContain('0 written, 0 unchanged, 1 skipped, 0 failed');
    expect(await stored()).toEqual(before);
    expect(await footprint()).toEqual(left);
    // UW is not asked for a day with no price file.
    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
  });

  it('skips a day that fails a gate and keeps its rows', async () => {
    await seedLive(DAY);
    setUw('SPX', DAY);
    saveSpots('SPX', DAY, { count: 100 });
    const before = await stored();
    const left = await footprint();

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toMatch(
      /SPX 2026-09-15: SKIPPED, rows left as they are: matched minutes 100 is under the 387 an SPX day needs/,
    );
    expect(await stored()).toEqual(before);
    expect(await footprint()).toEqual(left);
  });

  it('requires parity for NDX: a tape file is refused', async () => {
    await seedLive(DAY, 'NDX');
    setUw('NDX', DAY);
    saveSpots('NDX', DAY, { source: 'tape' });
    const before = await stored(DAY, 'NDX');

    const out = await runH2(sql, run({ symbol: 'NDX' }));

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      'price file source tape is not parity, which NDX needs',
    );
    expect(await stored(DAY, 'NDX')).toEqual(before);
    expect(manifests()).toEqual([]);
  });

  it('skips a day whose level check fails, naming the misses', async () => {
    await seedScenario(DAY);
    mocks.loadSchwabCloses.mockResolvedValue(
      schwabHistories([DAY], {
        extremes: {
          [DAY]: { high: fittedHigh('SPX') - 5, low: fittedLow('SPX') - 5 },
        },
      }),
    );
    const before = await stored();

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toMatch(
      /SKIPPED, rows left as they are: SPX regular range misses Schwab's daily range on one side: dh \+5, dl \+5/,
    );
    expect(await stored()).toEqual(before);
  });

  it('skips a day with a regular bar missing, naming the count', async () => {
    await seedLive(DAY);
    saveSpots('SPX', DAY);
    setUw('SPX', DAY, { without: [10] });
    const before = await stored();

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      '389 regular bars, expected 390 for 2026-09-15',
    );
    expect(await stored()).toEqual(before);
  });

  it('skips a day with a bar UW sent no volume for, and says it was dropped: the day is not written with a hole', async () => {
    await seedLive(DAY);
    saveSpots('SPX', DAY);
    setUw('SPX', DAY, { over: { 10: { volume: null } } });
    const before = await stored();

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      '389 regular bars, expected 390 for 2026-09-15 (1 bar left out: on another ET day, a repeated minute, malformed, or a price of 0 or below)',
    );
    expect(await stored()).toEqual(before);
  });

  it.each([
    ['a zero price', { open: 0, high: 0, low: 0, close: 0 }],
    ['one zero price', { low: 0 }],
    ['a negative price', { close: -600.1 }],
  ])(
    'does not map a bar UW prices with %s onto the index: the day is skipped, with the bar named as left out',
    async (_label, price) => {
      await seedLive(DAY);
      saveSpots('SPX', DAY);
      setUw('SPX', DAY, { over: { 10: price } });
      const before = await stored();

      const out = await runH2(sql, run());

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain(
        '389 regular bars, expected 390 for 2026-09-15 (1 bar left out:',
      );
      expect(await stored()).toEqual(before);
      expect(manifests()).toEqual([]);
    },
  );

  it.each([
    [
      'a UW error',
      {
        kind: 'error',
        status: 'http_503',
        detail: 'upstream down',
      } as UwAnswer,
      /UW SPY bars for 2026-09-15: .*upstream down/,
    ],
    [
      'an empty answer',
      { kind: 'empty' } as UwAnswer,
      /UW has no SPY bars for 2026-09-15/,
    ],
    [
      'an answer at the row cap',
      {
        kind: 'ok',
        rows: Array.from({ length: 2500 }, (_, i) =>
          uwBar('SPX', DAY, i % 390),
        ),
      } as UwAnswer,
      /UW returned 2500 SPY bars for 2026-09-15, its 2500-row cap/,
    ],
  ])(
    'skips the day and writes nothing when UW gives %s',
    async (_name, answer, reason) => {
      await seedLive(DAY);
      saveSpots('SPX', DAY);
      setUw('SPX', DAY, { answer });
      const before = await stored();
      const left = await footprint();

      const out = await runH2(sql, run());

      expect(out.exitCode).toBe(1);
      expect(text(out)).toMatch(reason);
      expect(text(out)).toContain('SKIPPED, rows left as they are');
      expect(await stored()).toEqual(before);
      expect(await footprint()).toEqual(left);
    },
  );

  it('fails the day, writing nothing, when the UW fetch throws', async () => {
    await seedLive(DAY);
    saveSpots('SPX', DAY);
    setUw('SPX', DAY, { answer: new Error('socket hang up') });
    const before = await stored();

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      'SPX 2026-09-15: FAILED, nothing was written: socket hang up',
    );
    expect(text(out)).toContain('0 written, 0 unchanged, 0 skipped, 1 failed');
    expect(await stored()).toEqual(before);
    expect(manifests()).toEqual([]);
  });

  it('goes on to the next day after one is skipped, and ends with exit 1', async () => {
    await seedScenario(DAY2);
    await seedLive(DAY);
    setUw('SPX', DAY, { answer: { kind: 'empty' } });
    saveSpots('SPX', DAY);

    const out = await runH2(sql, run({ date: null }));

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPX 2026-09-15: SKIPPED');
    expect(text(out)).toContain('SPX 2026-09-16: wrote 390 row(s)');
    expect(
      regularRows(await stored(DAY2)).every((r) => r.source === 'etf_fit'),
    ).toBe(true);
    expect(regularRows(await stored(DAY)).every((r) => r.source === null)).toBe(
      true,
    );
    expect(text(out)).toContain('1 written, 0 unchanged, 1 skipped, 0 failed');
  });

  it('skips a day Schwab has no daily close for, and every day when its history failed', async () => {
    await seedScenario(DAY);
    mocks.loadSchwabCloses.mockResolvedValue(schwabHistories([DAY2]));

    const gone = await runH2(sql, run());

    expect(gone.exitCode).toBe(1);
    expect(text(gone)).toContain(
      'no ratio for SPX on 2026-09-15: Schwab has no $SPX daily close for 2026-09-15',
    );

    mocks.loadSchwabCloses.mockResolvedValue(
      schwabHistories([DAY], {
        failure: { kind: 'other', detail: 'HTTP 500' },
      }),
    );
    const failed = await runH2(sql, run());

    expect(failed.exitCode).toBe(1);
    expect(text(failed)).toContain(
      'Schwab $SPX daily history failed: HTTP 500',
    );
    expect(regularRows(await stored()).every((r) => r.source === null)).toBe(
      true,
    );
  });

  it('stops with exit 1 and calls neither UW nor Schwab when the Schwab settings are missing', async () => {
    await seedScenario(DAY);
    delete process.env.SCHWAB_CLIENT_SECRET;

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      'Missing SCHWAB_CLIENT_ID / SCHWAB_CLIENT_SECRET',
    );
    expect(mocks.loadSchwabCloses).not.toHaveBeenCalled();
    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
    expect((await stored()).every((r) => r.source === null)).toBe(true);
  });
});

// ── runH2: a day h4 clipped ────────────────────────────────

describe('runH2, a clipped day', () => {
  const clipped = (over: Record<string, unknown>): string =>
    writeHistoryManifest('SPX-2026-09-15-h4-20261209T000000000Z', over);

  it('refuses a clipped day: a committed h4 manifest of the symbol and day, naming every standing h4 run', async () => {
    await seedScenario(DAY);
    const file = clipped({});
    const other = writeHistoryManifest(
      'SPX-2026-09-15-h4-20261209T000002000Z',
      {
        committed: false,
      },
    );
    const before = await stored();

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      `SPX 2026-09-15: SKIPPED, rows left as they are: an h4 run clipped this day (${file}, ${other}); a fit over it would undo the clip`,
    );
    expect(await stored()).toEqual(before);
    // The check comes before UW is asked.
    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
  });

  it('refuses a day with an h4 manifest that never committed: it may have clipped', async () => {
    await seedScenario(DAY);
    const file = clipped({ committed: false });

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      `an h4 run on this day never committed and may have clipped rows (${file})`,
    );
    expect((await stored()).every((r) => r.source === null)).toBe(true);
  });

  it('does not refuse a day whose h4 run was undone, committed or not', async () => {
    await seedScenario(DAY);
    clipped({ undone: true });
    writeHistoryManifest('SPX-2026-09-15-h4-20261209T000001000Z', {
      committed: false,
      undone: true,
    });

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(0);
    expect(
      regularRows(await stored()).every((r) => r.source === 'etf_fit'),
    ).toBe(true);
  });

  it('does not refuse a day for an h4 run of another day or symbol, or for another step', async () => {
    await seedScenario(DAY);
    writeHistoryManifest('a', { date: DAY2 });
    writeHistoryManifest('b', { symbol: 'NDX' });
    writeHistoryManifest('c', { kind: 'h1' });

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('wrote 390 row(s)');
  });

  it('stops with exit 1 naming the file when a history manifest cannot be read', async () => {
    await seedScenario(DAY);
    mkdirSync(historyDir(), { recursive: true });
    writeFileSync(
      path.join(historyDir(), 'torn.manifest.json'),
      '{"version":1,',
    );

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toMatch(
      /FAILED, nothing was written: .*torn\.manifest\.json is not valid JSON/,
    );
    expect((await stored()).every((r) => r.source === null)).toBe(true);
  });
});

// ── runH2: failures while writing ──────────────────────────

describe('runH2, failures while writing', () => {
  it('fails the day, writing nothing to the database, when the backup cannot be written', async () => {
    await seedScenario(DAY);
    const before = await stored();
    mocks.failWrite = /\.jsonl$/;

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, nothing was written: ENOSPC');
    expect(await stored()).toEqual(before);
    expect(await revisions('history-h2')).toEqual([]);
    expect(manifests()).toEqual([]);
  });

  it('fails the day, writing nothing to the database, when the manifest cannot be written', async () => {
    await seedScenario(DAY);
    const before = await stored();
    mocks.failWrite = /\.manifest\.json$/;

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, nothing was written: ENOSPC');
    expect(await stored()).toEqual(before);
    expect(await revisions('history-h2')).toEqual([]);
  });

  it('leaves the manifest uncommitted and the day failed when the write is rejected, naming the manifest and the undo', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    const before = await stored(DAY);
    // Postgres refuses the statement for the first day's row with the ETF's
    // volume 1100 (minute 100): none of that day's rows land. The second
    // day's are not refused.
    await pg.query(
      `ALTER TABLE index_candles_1m ADD CONSTRAINT reject_close
       CHECK (volume <> 1100 OR date <> DATE '2026-09-15') NOT VALID`,
    );

    const out = await runH2(sql, run({ date: null }));

    expect(out.exitCode).toBe(1);
    expect(await stored(DAY)).toEqual(before);
    expect(await revisions('history-h2')).toHaveLength(390);
    const failedManifest = manifests()
      .map((n) => ({ n, m: readManifest(n) }))
      .find(({ m }) => m.date === DAY);
    expect(failedManifest?.m).toMatchObject({ kind: 'h2', committed: false });
    const file = path.join(historyDir(), failedManifest?.n as string);
    expect(text(out)).toContain('FAILED, the day may be partly written');
    expect(text(out)).toContain('reject_close');
    expect(text(out)).toContain(
      `manifest ${file} is not committed. Undo the day with: undo ${file} --apply`,
    );
    // The run goes on: the second day is written and committed.
    expect(text(out)).toContain('SPX 2026-09-16: wrote 390 row(s)');
    expect(
      manifests()
        .map(readManifest)
        .find((m) => m.date === DAY2),
    ).toMatchObject({ committed: true });
    expect(text(out)).toContain('1 written, 0 unchanged, 0 skipped, 1 failed');
  });

  it('fails the day, naming the manifest, when the commit cannot be written after the rows landed', async () => {
    await seedScenario(DAY);
    mocks.failWrite = /\.manifest\.json\.tmp$/;

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    // The rows are in, and the manifest says the run never finished.
    expect(
      regularRows(await stored()).every((r) => r.source === 'etf_fit'),
    ).toBe(true);
    expect(readManifest(manifests()[0] as string).committed).toBe(false);
    expect(text(out)).toContain(
      'FAILED, the day may be partly written: ENOSPC',
    );
    expect(text(out)).toContain('is not committed. Undo the day with: undo');
  });

  it('fails the day when planning rejects, and writes nothing', async () => {
    await seedScenario(DAY);
    const before = await stored();
    const failing = wrapped({
      template: (statement) =>
        statement.includes('FULL OUTER JOIN')
          ? Promise.reject(new Error('read refused'))
          : undefined,
    });

    const out = await runH2(failing, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, nothing was written: read refused');
    expect(await stored()).toEqual(before);
    expect(manifests()).toEqual([]);
  });
});

// ── runH2: a run that never committed ──────────────────────

describe('runH2, a run killed before its commit', () => {
  /** A first run whose rows land and whose commit cannot be written. Returns its manifest's path. */
  async function strandTheDay(): Promise<string> {
    await seedScenario(DAY);
    mocks.failWrite = /\.manifest\.json\.tmp$/;
    const first = await runH2(sql, run());
    mocks.failWrite = null;
    expect(first.exitCode).toBe(1);
    expect(manifests()).toHaveLength(1);
    expect(readManifest(manifests()[0] as string).committed).toBe(false);
    return path.join(historyDir(), manifests()[0] as string);
  }

  it.each([true, false])(
    'reports the re-run of the day as stranded, with the manifest and its undo, exit 1, and writes nothing (apply %s)',
    async (apply) => {
      const file = await strandTheDay();
      const left = await footprint();
      const rows = await stored();
      at('2026-12-12T16:05:00Z');

      const out = await runH2(sql, run({ apply }));

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain('SPX 2026-09-15: nothing to write');
      expect(text(out)).toContain(
        'SPX 2026-09-15: STRANDED: a run of this day never committed and was not undone, so it may have written',
      );
      expect(text(out)).toContain(
        `manifest ${file} is not committed. Undo the day with: undo ${file} --apply`,
      );
      expect(text(out)).toContain(
        '1 day(s): ' +
          (apply ? '0 written' : '0 would write') +
          ', 0 unchanged, 0 skipped, 0 failed, 1 stranded',
      );
      expect(await footprint()).toEqual(left);
      expect(await stored()).toEqual(rows);
    },
  );

  it('is clean after the manifest is undone and the day run again, and a third run says nothing to write', async () => {
    const file = await strandTheDay();
    expect((await runUndo(sql, file, { apply: true })).exitCode).toBe(0);
    at('2026-12-12T16:05:00Z');

    const again = await runH2(sql, run());
    expect(again.exitCode).toBe(0);
    expect(text(again)).toContain('SPX 2026-09-15: wrote 390 row(s)');

    at('2026-12-12T16:10:00Z');
    const third = await runH2(sql, run());
    expect(third.exitCode).toBe(0);
    expect(text(third)).toContain('nothing to write');
    expect(text(third)).not.toContain('STRANDED');
    expect(manifests()).toHaveLength(2);
  });

  it('does not call the day stranded after a rejected write, a re-run that writes and commits, and a third run', async () => {
    await seedScenario(DAY);
    await pg.query(
      `ALTER TABLE index_candles_1m ADD CONSTRAINT reject_close
       CHECK (volume <> 1100 OR date <> DATE '2026-09-15') NOT VALID`,
    );
    expect((await runH2(sql, run())).exitCode).toBe(1);
    await pg.query('ALTER TABLE index_candles_1m DROP CONSTRAINT reject_close');

    at('2026-12-12T16:05:00Z');
    const second = await runH2(sql, run());
    expect(second.exitCode).toBe(0);
    expect(text(second)).toContain('SPX 2026-09-15: wrote 390 row(s)');

    at('2026-12-12T16:10:00Z');
    const third = await runH2(sql, run());
    expect(third.exitCode).toBe(0);
    expect(text(third)).toContain('nothing to write');
    expect(text(third)).not.toContain('STRANDED');
    expect(manifests()).toHaveLength(2);
  });

  it('ends with exit 1, not 3, when a guard stops the run after a stranded day: the stop does not hide it', async () => {
    const file = await strandTheDay();
    await seedScenario(DAY2);
    // Floor reads: before the run, before day 1, before day 2.
    let reads = 0;
    const moving = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)') && ++reads >= 3
          ? Promise.resolve([{ floor: DAY2 }])
          : undefined,
    });

    const out = await runH2(moving, run({ date: null, apply: false }));

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(`undo ${file} --apply`);
    expect(text(out)).toMatch(/Stopped before 2026-09-16: Refusing 2026-09-16/);
  });

  it('fails the day, naming the file, when a manifest cannot be read: the clip check reads the folder before the stranded one does', async () => {
    await seedScenario(DAY);
    expect((await runH2(sql, run())).exitCode).toBe(0);
    writeFileSync(
      path.join(historyDir(), 'torn.manifest.json'),
      '{"version":1,',
    );

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, nothing was written: manifest ');
    expect(text(out)).toContain('torn.manifest.json is not valid JSON');
    expect(text(out)).toContain('0 unchanged, 0 skipped, 1 failed');
  });
});

describe('runH2, printing as it goes', () => {
  it('hands every line of a finished run to emit once, in the order of the result', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    const emitted: string[] = [];

    const out = await runH2(
      sql,
      run({ date: null, emit: (batch) => emitted.push(...batch) }),
    );

    expect(out.exitCode).toBe(0);
    expect(emitted).toEqual(out.lines);
  });

  it('emits the nothing-to-do line of an --all run that finds no day', async () => {
    const emitted: string[] = [];

    const out = await runH2(
      sql,
      run({ date: null, emit: (batch) => emitted.push(...batch) }),
    );

    expect(out.exitCode).toBe(0);
    expect(emitted).toEqual(out.lines);
    expect(emitted).toHaveLength(1);
  });

  it('has printed day 1 when a guard stops the run before day 2, and leaves the stop to the result', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    const emitted: string[] = [];
    at('2026-12-09T12:30:00Z');
    mocks.onWrite = (file) => {
      if (file.endsWith('.manifest.json.tmp')) {
        vi.setSystemTime(new Date(WED_MARKET));
      }
    };

    const out = await runH2(
      sql,
      run({ date: null, emit: (batch) => emitted.push(...batch) }),
    );

    expect(out.exitCode).toBe(3);
    expect(emitted.join('\n')).toContain('SPX 2026-09-15: wrote 390 row(s)');
    expect(out.lines.slice(0, emitted.length)).toEqual(emitted);
    expect(emitted.join('\n')).not.toContain('Stopped before');
    expect(out.lines.slice(emitted.length).join('\n')).toContain(
      'Stopped before 2026-09-16',
    );
  });
});

// ── runH2: the guards ──────────────────────────────────────

describe('runH2, the guards', () => {
  const noCalls = (): void => {
    expect(mocks.loadSchwabCloses).not.toHaveBeenCalled();
    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
  };

  it.each([
    ['--apply', true],
    ['a dry run', false],
  ])(
    'refuses to run 08:15-15:30 CT on a weekday, %s too, before it calls UW or Schwab',
    async (_name, apply) => {
      await seedScenario(DAY);
      at(WED_MARKET);

      const out = await runH2(sql, run({ apply }));

      expect(out.exitCode).toBe(3);
      expect(text(out)).toMatch(/Refusing to run 08:15.15:30 CT on a weekday/);
      expect(text(out)).not.toMatch(/--allow/);
      noCalls();
      expect((await stored()).every((r) => r.source === null)).toBe(true);
    },
  );

  it.each([
    ['--apply', true],
    ['a dry run', false],
  ])(
    'refuses to run in the Schwab-crons window, %s too: every run calls Schwab',
    async (_name, apply) => {
      await seedScenario(DAY);
      at(WED_SCHWAB_ONLY);

      const out = await runH2(sql, run({ apply }));

      expect(out.exitCode).toBe(3);
      expect(text(out)).toMatch(/Schwab crons are active/);
      expect(text(out)).toContain(
        '7:00 AM–4:59 PM CT (8:00 AM–5:59 PM CT in daylight time)',
      );
      expect(text(out)).not.toMatch(/--allow/);
      noCalls();
    },
  );

  it.each([
    ['market hours', WED_MARKET, /Refusing to run 08:15.15:30 CT on a weekday/],
    ["the Schwab crons' window", WED_SCHWAB_ONLY, /Schwab crons are active/],
  ])(
    'refuses in %s before it reads the database, the manifest folder or git: an unlisted day, a torn manifest and --all are exit 3',
    async (_name, now, refusal) => {
      await seedLive(DAY);
      writeFileSync(
        path.join(repairDir(), 'torn.manifest.json'),
        '{"version":1,',
      );
      at(now);
      const statements: string[] = [];
      const watching = wrapped({
        template: (statement) => {
          statements.push(statement);
          return undefined;
        },
        query: (statement) => {
          statements.push(statement);
        },
      });

      // DAY is listed but for the torn manifest, H1_FIRST_DAY is not a day H2
      // covers (exit 2 in a quiet hour) and null is --all (a throw on the torn
      // manifest in a quiet hour): in the window all three are the refusal.
      for (const date of [DAY, H1_FIRST_DAY, null]) {
        const out = await runH2(watching, run({ date }));

        expect(out.exitCode).toBe(3);
        expect(text(out)).toMatch(refusal);
      }
      expect(statements).toEqual([]);
      expect(mocks.spawnSync).not.toHaveBeenCalled();
      noCalls();
    },
  );

  it('runs at 12:59 UTC on a weekday, a minute before the Schwab window opens, outside market hours', async () => {
    await seedScenario(DAY);
    at('2026-12-09T12:59:00Z'); // 06:59 CT

    const out = await runH2(sql, run({ apply: false }));

    expect(out.exitCode).toBe(0);
    expect(mocks.loadSchwabCloses).toHaveBeenCalledTimes(1);
  });

  it('refuses a day on or after the switch floor, and every day when there is no floor', async () => {
    await seedScenario(DAY);
    await pg.query('TRUNCATE index_candles_1m_revisions');
    await setFloor(DAY);

    const late = await runH2(sql, run());

    expect(late.exitCode).toBe(3);
    expect(text(late)).toContain(
      `Refusing ${DAY}: on or after the switch floor ${DAY}`,
    );
    noCalls();

    await pg.query('TRUNCATE index_candles_1m_revisions');
    const none = await runH2(sql, run());

    expect(none.exitCode).toBe(3);
    expect(text(none)).toContain('there is no switch floor');
    noCalls();
    expect((await stored()).every((r) => r.source === null)).toBe(true);
  });

  it('checks the clock again before each day: a run that reaches 08:15 CT stops, keeping the day done and listing the rest', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    at('2026-12-09T12:30:00Z'); // 06:30 CT, Wednesday: before both windows
    mocks.onUw = (_ticker, date) => {
      if (date === DAY) vi.setSystemTime(new Date(WED_MARKET));
    };

    const out = await runH2(sql, run({ date: null }));

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('SPX 2026-09-15: wrote 390 row(s)');
    expect(text(out)).toMatch(/Stopped before 2026-09-16: .*08:15.15:30 CT/);
    expect(text(out)).toContain('Not run: 2026-09-16');
    expect(
      regularRows(await stored(DAY)).every((r) => r.source === 'etf_fit'),
    ).toBe(true);
    expect(
      regularRows(await stored(DAY2)).every((r) => r.source === null),
    ).toBe(true);
    expect(mocks.fetchUwCandles).toHaveBeenCalledTimes(1);
  });

  it('does not apply the Schwab window to a day: the run called Schwab once, up front', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    at('2026-12-09T12:50:00Z'); // 06:50 CT: before both windows
    mocks.onUw = (_ticker, date) => {
      if (date === DAY) vi.setSystemTime(new Date(WED_SCHWAB_ONLY));
    };

    const out = await runH2(sql, run({ date: null }));

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('SPX 2026-09-16: wrote 390 row(s)');
    expect(mocks.loadSchwabCloses).toHaveBeenCalledTimes(1);
  });

  it('reads the switch floor again before each day: a floor that appears mid-run stops it', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    // Floor reads: before the run, before day 1, before day 2.
    let reads = 0;
    const moving = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)') && ++reads >= 3
          ? Promise.resolve([{ floor: DAY2 }])
          : undefined,
    });

    const out = await runH2(moving, run({ date: null }));

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('SPX 2026-09-15: wrote 390 row(s)');
    expect(text(out)).toMatch(/Stopped before 2026-09-16: Refusing 2026-09-16/);
    expect(text(out)).toContain('Not run: 2026-09-16');
    expect(
      regularRows(await stored(DAY2)).every((r) => r.source === null),
    ).toBe(true);
  });

  it.each([
    ['failed', new Error('socket hang up'), 'FAILED, nothing was written'],
    ['skipped', { kind: 'empty' } as const, 'SKIPPED, rows left as they are'],
  ])(
    'ends with exit 1, not 3, when a guard stops the run after a %s day: the stop does not hide it',
    async (_name, answer, listed) => {
      await seedLive(DAY);
      saveSpots('SPX', DAY);
      setUw('SPX', DAY, { answer });
      await seedScenario(DAY2);
      // Floor reads: before the run, before day 1, before day 2.
      let reads = 0;
      const moving = wrapped({
        template: (statement) =>
          statement.includes('MIN(date)') && ++reads >= 3
            ? Promise.resolve([{ floor: DAY2 }])
            : undefined,
      });

      const out = await runH2(moving, run({ date: null }));

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain(`SPX 2026-09-15: ${listed}`);
      expect(text(out)).toMatch(
        /Stopped before 2026-09-16: Refusing 2026-09-16/,
      );
      expect(text(out)).toContain('Not run: 2026-09-16');
    },
  );

  it('stops with exit 1 and the lines so far when the floor read before a day is rejected', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    let reads = 0;
    const failing = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)') && ++reads >= 3
          ? Promise.reject(new Error('connection reset'))
          : undefined,
    });

    const out = await runH2(failing, run({ date: null }));

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPX 2026-09-15: wrote 390 row(s)');
    expect(text(out)).toMatch(/ manifest .*\.manifest\.json/);
    expect(text(out)).toContain(
      'Stopped before 2026-09-16: could not read the switch floor: connection reset',
    );
    expect(text(out)).toContain('Not run: 2026-09-16');
    expect(
      regularRows(await stored(DAY2)).every((r) => r.source === null),
    ).toBe(true);
  });

  it('rejects, with nothing done, when the floor cannot be read before the run starts', async () => {
    await seedScenario(DAY);
    const failing = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)')
          ? Promise.reject(new Error('connection reset'))
          : undefined,
    });

    await expect(runH2(failing, run())).rejects.toThrow('connection reset');
    noCalls();
  });
});

// ── runH2: which days ──────────────────────────────────────

describe('runH2, which days', () => {
  it('refuses --date for a day from 2026-10-12 on, with exit 2 and the reason, before any UW or Schwab call', async () => {
    await seedLive(H1_FIRST_DAY);

    const out = await runH2(sql, run({ date: H1_FIRST_DAY }));

    expect(out.exitCode).toBe(2);
    expect(text(out)).toContain(
      'SPX 2026-10-12 is not a day H2 changes: H2 covers days before 2026-10-12',
    );
    expect(mocks.loadSchwabCloses).not.toHaveBeenCalled();
  });

  it('refuses --date for a day h2-days does not list, with exit 2 and the reason', async () => {
    await seedLive(DAY);
    writeOldManifest('refit', { kind: 'refit', insertedIds: await idsOf(DAY) });
    saveSpots('SPX', DAY);
    setUw('SPX', DAY);

    const out = await runH2(sql, run());

    expect(out.exitCode).toBe(2);
    expect(text(out)).toContain(
      'SPX 2026-09-15 is not a day H2 changes: it holds no live regular row',
    );
    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
    expect((await stored()).every((r) => r.source === null)).toBe(true);
  });

  it('runs --all over exactly the days h2-days lists, oldest first', async () => {
    await seedScenario(DAY2);
    await seedScenario(DAY);
    await seedLive(DAY3);
    writeOldManifest('refit-3', {
      kind: 'refit',
      date: DAY3,
      insertedIds: await idsOf(DAY3),
    });

    const out = await runH2(sql, run({ date: null }));

    expect(out.exitCode).toBe(0);
    expect(mocks.fetchUwCandles.mock.calls.map((c) => c[2])).toEqual([
      DAY,
      DAY2,
    ]);
    expect(text(out)).toContain(
      'SPX h2 2026-09-15 to 2026-09-16: 2 day(s): 2 written',
    );
  });

  it('says there is nothing to do when --all finds no day, with exit 0', async () => {
    const out = await runH2(sql, run({ date: null }));

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'SPX h2: no day before 2026-10-12 holds a live regular row, nothing to do',
    );
    expect(mocks.loadSchwabCloses).not.toHaveBeenCalled();
  });

  it('rejects when the repair manifest folder cannot be read', async () => {
    await seedScenario(DAY);
    writeFileSync(
      path.join(repairDir(), 'torn.manifest.json'),
      '{"version":1,',
    );

    await expect(runH2(sql, run())).rejects.toThrow(/torn\.manifest\.json/);
    expect(mocks.loadSchwabCloses).not.toHaveBeenCalled();
  });
});
