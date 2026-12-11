// @vitest-environment node

/**
 * H5 of the index-candle history tools (etf-candle-refresh.ts): UW's final
 * one-minute bars over the SPY and QQQ bars stored before their minute closed,
 * and the final volume on the index rows. The statements run in pglite (real
 * Postgres in WASM) on etf_candles_1m, index_candles_1m and its revision log as
 * the real migrations (#94, #52, #54, #112-#114, #216) build them, so the
 * upsert, the fence-free volume write and the undo are real. The session time
 * zone is not New York's, so no read can lean on it.
 *
 * Mocked at the module boundary: `node:child_process` (so the main checkout's
 * folder is found without git), the Neon retry wrapper (a passthrough),
 * `./candles-backfill.mjs`'s `fetchUwCandles` (UW; the rest of the module is
 * real, so the bar mapping and the row cap are), the global `fetch` (a spy that
 * proves H5 calls no Schwab) and `node:fs/promises`, which is real except where
 * a test asks a write to go wrong or to run a hook. The files go to a temp
 * folder per test. No UW, Schwab or Neon call is real.
 *
 * The 2026-10-13 session is EDT (13:30Z-19:59Z, so 08:30-14:59 CT), the
 * 2026-11-05 one EST. Minute `i` of a full day reads as 08:30 CT plus `i`.
 * UW's final bar for minute `i` closes at `600.1 + i / 10`, volume `1000 + i`;
 * a partial bar is the same with a lower close and volume 400. The default
 * clock is a Saturday, where neither guard applies.
 */

import {
  existsSync,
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
  fetchUwCandles: vi.fn(),
  // A write to refuse, by path. Null: none.
  failWrite: null as RegExp | null,
  // Called with the path before every write: lets a test move the clock.
  onWrite: null as ((file: string) => void) | null,
}));

vi.mock('node:child_process', () => ({ spawnSync: mocks.spawnSync }));

vi.mock('../../api/_lib/db.js', () => ({
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('./candles-backfill.mjs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./candles-backfill.mjs')>()),
  fetchUwCandles: mocks.fetchUwCandles,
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
import { UW_CANDLE_LIMIT } from './candles-backfill.mjs';
import {
  etfOf,
  indexSymbolOf,
  upsertEtfBars,
  type EtfRow,
} from './etf-candle-rows.js';
import {
  partialDays,
  planEtfDay,
  runH5,
  runH5Days,
} from './etf-candle-refresh.js';
import { runUndo, undoHistory } from './index-candle-history.js';

type Sql = NeonQueryFunction<false, false>;

let pg: PGlite;
let sql: Sql;
let tmp: string;

beforeAll(async () => {
  pg = await PGlite.create();
  for (const id of [94, 52, 54, 112, 113, 114, 216]) {
    await applyMigration(pg, id);
  }
  await pg.query(`SET TimeZone = 'America/Los_Angeles'`);
  sql = neonOverPglite(pg) as unknown as Sql;
}, 60_000);

afterAll(async () => {
  await pg.close();
});

const SATURDAY = '2026-12-12T16:00:00Z';

beforeEach(async () => {
  await pg.query(
    'TRUNCATE etf_candles_1m, index_candles_1m, index_candles_1m_revisions RESTART IDENTITY',
  );
  await setFloor(FLOOR);
  tmp = mkdtempSync(path.join(tmpdir(), 'etf-candle-refresh-'));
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
  mocks.fetch.mockReset().mockRejectedValue(new Error('no real call'));
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.fetchUwCandles.mockReset().mockImplementation(uwAnswer);
  uw.clear();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await pg.query(
    'ALTER TABLE index_candles_1m DROP CONSTRAINT IF EXISTS reject_volume',
  );
  await pg.query(
    'ALTER TABLE etf_candles_1m DROP CONSTRAINT IF EXISTS reject_etf_close',
  );
  await pg.query('DROP TRIGGER IF EXISTS reject_etf_update ON etf_candles_1m');
  await pg.query('DROP TRIGGER IF EXISTS reject_etf_delete ON etf_candles_1m');
  rmSync(tmp, { recursive: true, force: true });
});

// ── Fixtures ───────────────────────────────────────────────

const MIN = 60_000;
const DAY = '2026-10-13'; // Tuesday, EDT
const DAY2 = '2026-10-14';
const EST_DAY = '2026-11-05'; // Thursday, EST
const HALF_DAY = '2026-11-27'; // the day after Thanksgiving: closes 13:00 ET
const FLOOR = '2026-12-09';
const API_KEY = 'uw-key-123';

const at = (iso: string): void => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
};

/** The session's open as ISO: 09:30 ET is 13:30Z until 11-01, then 14:30Z. */
const openZ = (day: string): string =>
  `${day}T${day < '2026-11-01' ? '13:30' : '14:30'}:00.000Z`;
const isoAt = (day: string, i: number): string =>
  new Date(Date.parse(openZ(day)) + i * MIN).toISOString();

/** UW's final prices for minute `i`. */
const finalOpen = (i: number): number => 600 + i / 10;
const finalClose = (i: number): number => Number((600.1 + i / 10).toFixed(2));
const text2 = (n: number): string => n.toFixed(2);

interface UwRow {
  start_time: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: number | null;
  [field: string]: unknown;
}

/** UW's final bar for minute `i` of a full day: prices as text, as UW sends them. */
function uwRow(day: string, i: number, over: Partial<UwRow> = {}): UwRow {
  const open = finalOpen(i);
  return {
    start_time: isoAt(day, i),
    end_time: isoAt(day, i + 1),
    open: text2(open),
    high: text2(open + 0.5),
    low: text2(open - 0.5),
    close: text2(finalClose(i)),
    volume: 1000 + i,
    market_time: 'r',
    ...over,
  };
}

/** A pre-market and a post-market UW bar of the day, which H5 leaves alone. */
const uwOutside = (day: string): UwRow[] => [
  {
    start_time: `${day}T12:00:00.000Z`,
    open: '590.00',
    high: '590.50',
    low: '589.50',
    close: '590.10',
    volume: 55,
    market_time: 'pr',
  },
  {
    start_time: `${day}T22:00:00.000Z`,
    open: '610.00',
    high: '610.50',
    low: '609.50',
    close: '610.10',
    volume: 66,
    market_time: 'po',
  },
];

/** UW's answer for a day: minutes `0..count-1` minus `without`, `over` swapped in, `extra` appended. */
function uwDay(
  day: string,
  {
    count = 390,
    without = [],
    over = {},
    extra = [],
  }: {
    count?: number;
    without?: readonly number[];
    over?: Record<number, Partial<UwRow>>;
    extra?: readonly UwRow[];
  } = {},
): UwRow[] {
  return [
    ...Array.from({ length: count }, (_, i) => i)
      .filter((i) => !without.includes(i))
      .map((i) => uwRow(day, i, over[i])),
    ...extra,
  ];
}

type Outcome =
  | { kind: 'ok'; rows: unknown[] }
  | { kind: 'empty' }
  | { kind: 'error'; status: string; detail: string };

/** What the UW mock answers for `ticker:day`; an Error is thrown. */
const uw = new Map<string, Outcome | Error>();
const setUw = (
  ticker: string,
  day: string,
  answer: Outcome | Error | UwRow[],
): void => {
  uw.set(
    `${ticker}:${day}`,
    Array.isArray(answer) ? { kind: 'ok', rows: answer } : answer,
  );
};
async function uwAnswer(
  _apiKey: string,
  ticker: string,
  day: string,
): Promise<Outcome> {
  const answer = uw.get(`${ticker}:${day}`);
  if (answer === undefined) {
    return { kind: 'error', status: 'http_404', detail: 'not seeded' };
  }
  if (answer instanceof Error) throw answer;
  return answer;
}

interface EtfSeedRow {
  ticker: string;
  ts: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
  insertedAt: string;
}

async function insertEtf(rows: readonly EtfSeedRow[]): Promise<void> {
  if (rows.length === 0) return;
  await pg.query(
    `INSERT INTO etf_candles_1m (ticker, timestamp, open, high, low, close, volume, inserted_at)
     SELECT * FROM unnest($1::text[], $2::timestamptz[], $3::numeric[], $4::numeric[],
                          $5::numeric[], $6::numeric[], $7::bigint[], $8::timestamptz[])`,
    [
      rows.map((r) => r.ticker),
      rows.map((r) => r.ts),
      rows.map((r) => r.open),
      rows.map((r) => r.high),
      rows.map((r) => r.low),
      rows.map((r) => r.close),
      rows.map((r) => r.volume),
      rows.map((r) => r.insertedAt),
    ],
  );
}

const plusSeconds = (iso: string, s: number): string =>
  new Date(Date.parse(iso) + s * 1000).toISOString();

/**
 * Store the ETF's bars for minutes `0..count-1` of `day`: UW's final values,
 * except minute `i` of `partial`, which is as a frozen forming bar left it
 * (close 0.2 low, volume 400, stored 20 s into its minute). A final bar was
 * stored 90 s after its minute began. `skip` leaves a minute with no row.
 * `outside` adds a pre- and a post-market bar that differ from UW's.
 */
async function seedEtf(
  day: string,
  {
    ticker = 'SPY',
    count = 390,
    partial = [],
    skip = [],
    outside = true,
  }: {
    ticker?: string;
    count?: number;
    partial?: readonly number[];
    skip?: readonly number[];
    outside?: boolean;
  } = {},
): Promise<void> {
  const rows: EtfSeedRow[] = [];
  for (let i = 0; i < count; i++) {
    if (skip.includes(i)) continue;
    const ts = isoAt(day, i);
    const isPartial = partial.includes(i);
    rows.push({
      ticker,
      ts,
      open: finalOpen(i),
      high: finalOpen(i) + 0.5,
      low: finalOpen(i) - 0.5,
      close: isPartial
        ? Number((finalClose(i) - 0.2).toFixed(2))
        : finalClose(i),
      volume: isPartial ? 400 : 1000 + i,
      insertedAt: plusSeconds(ts, isPartial ? 20 : 90),
    });
  }
  if (outside) {
    for (const [at2, close] of [
      [`${day}T12:00:00.000Z`, 589.9],
      [`${day}T22:00:00.000Z`, 609.9],
    ] as const) {
      rows.push({
        ticker,
        ts: at2,
        open: close - 0.1,
        high: close + 0.4,
        low: close - 0.6,
        close,
        volume: 20,
        insertedAt: plusSeconds(at2, 10),
      });
    }
  }
  await insertEtf(rows);
}

interface EtfState {
  id: number;
  ticker: string;
  ts: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string | null;
  insertedAt: string;
  /** Minutes after the day's open; NaN when it sits on another day. */
  i: number;
}

/** Every stored ETF bar of `ticker`, oldest first, exactly as stored (numbers as text). */
async function etfState(ticker = 'SPY', day = DAY): Promise<EtfState[]> {
  const { rows } = await pg.query<Omit<EtfState, 'i'>>(
    `SELECT id::int AS id, ticker,
            to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ts,
            open::text AS open, high::text AS high, low::text AS low,
            close::text AS close, volume::text AS volume,
            to_char(inserted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "insertedAt"
     FROM etf_candles_1m WHERE ticker = $1 ORDER BY timestamp`,
    [ticker],
  );
  return rows.map((r) => ({
    ...r,
    i: (Date.parse(r.ts) - Date.parse(openZ(day))) / MIN,
  }));
}

/** Store `count` index rows of `day`: close 5000 + i; volume 7 (1000 + i for the first ten); source by block. */
async function seedIndex(
  day: string,
  { symbol = 'SPX', count = 390 }: { symbol?: string; count?: number } = {},
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time,
        source, created_at)
     SELECT $1::text, $2::date, $3::timestamptz + g * interval '1 minute',
            5000 + g, 5001 + g, 4999 + g, 5000.5 + g,
            CASE WHEN g < 10 THEN 1000 + g ELSE 7 END, 'r',
            CASE WHEN g < 100 THEN NULL WHEN g < 200 THEN 'etf_fit'
                 WHEN g < 300 THEN 'etf_live' ELSE 'schwab' END,
            '2026-05-03T23:30:00Z'::timestamptz
     FROM generate_series(0, $4::int - 1) AS g`,
    [symbol, day, openZ(day), count],
  );
}

/** Index rows outside the regular session, and the other symbol, that H5 must not touch. */
async function seedBystanders(day: string): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time, source, created_at)
     VALUES ('SPX', $1::date, $2::timestamptz, 4000, 4001, 3999, 4000.5, 9, 'pr', NULL, now()),
            ('SPX', $1::date, $3::timestamptz, 4100, 4101, 4099, 4100.5, 9, 'po', 'etf_fit', now())`,
    [day, `${day}T12:00:00.000Z`, `${day}T22:00:00.000Z`],
  );
  await seedIndex(day, { symbol: 'NDX' });
  await pg.query(`UPDATE index_candles_1m SET volume = 3 WHERE symbol = 'NDX'`);
}

interface IndexState {
  id: number;
  i: number;
  ts: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string | null;
  market_time: string;
  created_at: string;
}

async function indexRows(day = DAY, symbol = 'SPX'): Promise<IndexState[]> {
  const { rows } = await pg.query<Omit<IndexState, 'i'>>(
    `SELECT id::int AS id,
            to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ts,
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
    i: (Date.parse(r.ts) - Date.parse(openZ(day))) / MIN,
  }));
}

const regular = (rows: IndexState[]): IndexState[] =>
  rows.filter((r) => r.market_time === 'r');

async function revisions(writer: string) {
  const { rows } = await pg.query<{
    timestamp: string;
    volume: number;
    source: string | null;
    is_first: boolean;
  }>(
    `SELECT to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
            volume::float8 AS volume, source, is_first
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

const historyDir = (): string =>
  path.join(tmp, 'docs', 'tmp', 'spx-candle-repair', 'history');
const manifests = (): string[] =>
  existsSync(historyDir())
    ? readdirSync(historyDir()).filter((n) => n.endsWith('.manifest.json'))
    : [];
const historyFiles = (): string[] =>
  existsSync(historyDir()) ? readdirSync(historyDir()) : [];
const manifestPath = (name: string): string => path.join(historyDir(), name);

function readManifest(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(manifestPath(name), 'utf8')) as Record<
    string,
    unknown
  >;
}

function readJsonl(file: string): Record<string, string | null>[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, string | null>);
}

/** Everything the run printed, one string. */
const text = (out: { lines: string[] }): string => out.lines.join('\n');

const RUN = {
  ticker: 'SPY',
  from: DAY,
  to: DAY,
  apply: true,
  apiKey: API_KEY,
} as const;

/** The scenario most tests share: three partial bars, a stored index day with every source, UW's final day. */
async function seedScenario(
  day = DAY,
  { skip = [] as readonly number[] } = {},
): Promise<void> {
  await seedEtf(day, { partial: [10, 11, 200], skip });
  await seedIndex(day);
  await seedBystanders(day);
  setUw('SPY', day, uwDay(day, { extra: uwOutside(day) }));
}

/** What the database and the folder hold, to show a run left nothing behind. */
async function footprint() {
  const { rows } = await pg.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM index_candles_1m_revisions WHERE writer <> $1`,
    [LIVE_WRITER],
  );
  return {
    etf: await etfState(),
    index: await indexRows(),
    history: historyFiles(),
    revisions: rows[0]?.n ?? 0,
  };
}

/**
 * `sql` with a hook on every statement as it runs: the tagged template when it
 * is awaited, `query` and `transaction` when called. The text is what the
 * driver is given.
 */
function spied(onRun: (statement: string) => void): Sql {
  const run = sql as unknown as {
    (
      strings: TemplateStringsArray,
      ...params: unknown[]
    ): {
      text: string;
      params: unknown[];
      then: PromiseLike<unknown[]>['then'];
    };
    query: (text: string, params?: unknown[]) => Promise<unknown[]>;
    transaction: (queries: { text: string }[]) => Promise<unknown[][]>;
  };
  const tag = (strings: TemplateStringsArray, ...params: unknown[]) => {
    const query = run(strings, ...params);
    return {
      text: query.text,
      params: query.params,
      then: ((a: never, b: never) => {
        onRun(query.text);
        return query.then(a, b);
      }) as PromiseLike<unknown[]>['then'],
    };
  };
  return Object.assign(tag, {
    query: (statement: string, params?: unknown[]) => {
      onRun(statement);
      return run.query(statement, params);
    },
    transaction: (queries: { text: string }[]) => {
      for (const q of queries) onRun(q.text);
      return run.transaction(queries);
    },
  }) as unknown as Sql;
}

// ── partialDays ────────────────────────────────────────────

describe('partialDays', () => {
  it('finds a day with a bar stored before its close, per ticker, counted by ET day', async () => {
    // DAY SPY: three partial bars among final ones.
    await seedEtf(DAY, { partial: [10, 11, 200], outside: false });
    // DAY QQQ: one. DAY2 SPY: none at all, so it is left out.
    await seedEtf(DAY, { ticker: 'QQQ', partial: [5], outside: false });
    await seedEtf(DAY2, { outside: false });
    // A post-market bar at 22:30 ET on DAY is stamped 02:30Z on the next UTC
    // date: it counts on DAY, the ET day it belongs to.
    await insertEtf([
      {
        ticker: 'SPY',
        ts: `${DAY2}T02:30:00.000Z`,
        open: 1,
        high: 1,
        low: 1,
        close: 1,
        volume: 1,
        insertedAt: `${DAY2}T02:30:05.000Z`,
      },
    ]);

    const days = await partialDays(sql);

    expect(days).toEqual([
      { ticker: 'QQQ', date: DAY, partial: 1 },
      { ticker: 'SPY', date: DAY, partial: 4 },
    ]);
  });

  it('counts a bar stored strictly before its minute ends, not one stored exactly at the end', async () => {
    const ts = isoAt(DAY, 0);
    await insertEtf([
      // Stored 59.999 s into its minute: partial.
      {
        ticker: 'SPY',
        ts,
        open: 1,
        high: 1,
        low: 1,
        close: 1,
        volume: 1,
        insertedAt: plusSeconds(ts, 59.999),
      },
      // Stored exactly 60 s after its start: final.
      {
        ticker: 'SPY',
        ts: isoAt(DAY, 1),
        open: 1,
        high: 1,
        low: 1,
        close: 1,
        volume: 1,
        insertedAt: plusSeconds(isoAt(DAY, 1), 60),
      },
    ]);

    expect(await partialDays(sql)).toEqual([
      { ticker: 'SPY', date: DAY, partial: 1 },
    ]);
  });

  it('is empty when no bar was stored early', async () => {
    await seedEtf(DAY, { outside: false });

    expect(await partialDays(sql)).toEqual([]);
  });

  it('prints the days per ticker with their counts and the range', async () => {
    await seedEtf(DAY, { partial: [10, 11, 200], outside: false });
    await seedEtf(DAY2, { partial: [3], outside: false });
    await seedEtf(DAY, { ticker: 'QQQ', partial: [5], outside: false });

    const out = await runH5Days(sql);

    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      'QQQ: 1 day(s) with a bar stored before its minute closed, 2026-10-13 to 2026-10-13, 1 bar(s)',
      '  2026-10-13: 1 bar(s)',
      'SPY: 2 day(s) with a bar stored before its minute closed, 2026-10-13 to 2026-10-14, 4 bar(s)',
      '  2026-10-13: 3 bar(s)',
      '  2026-10-14: 1 bar(s)',
    ]);
  });

  it('says so when no day has one', async () => {
    const out = await runH5Days(sql);

    expect(out).toEqual({
      exitCode: 0,
      lines: ['no ETF day has a bar stored before its minute closed'],
    });
  });

  it('rejects when the read fails, so the CLI ends with exit 1', async () => {
    await pg.query('ALTER TABLE etf_candles_1m RENAME TO etf_candles_1m_gone');
    try {
      await expect(partialDays(sql)).rejects.toThrow(/etf_candles_1m/);
    } finally {
      await pg.query(
        'ALTER TABLE etf_candles_1m_gone RENAME TO etf_candles_1m',
      );
    }
  });
});

// ── The ETF and its index symbol ───────────────────────────

describe('etfOf and indexSymbolOf', () => {
  it.each([
    ['SPX', 'SPY'],
    ['NDX', 'QQQ'],
  ] as const)('maps %s to %s and back', (symbol, ticker) => {
    expect(etfOf(symbol)).toBe(ticker);
    expect(indexSymbolOf(ticker)).toBe(symbol);
  });
});

// ── planEtfDay ─────────────────────────────────────────────

describe('planEtfDay', () => {
  const bar = (i: number, over: Partial<EtfRow> = {}): EtfRow => ({
    ticker: 'SPY',
    timestamp: isoAt(DAY, i),
    open: 600 + i,
    high: 601 + i,
    low: 599 + i,
    close: 600.5 + i,
    volume: 1000 + i,
    ...over,
  });

  it('plans only bars that differ', () => {
    const stored = [
      bar(0),
      bar(1, { close: 1 }), // close differs
      bar(2, { volume: 5 }), // volume differs
      bar(3, { high: 9999 }), // high differs
      bar(4, { open: 1 }), // open differs
      bar(5, { low: 1 }), // low differs
      bar(7), // stored, but UW has no bar for it: left alone
    ];
    const final = [bar(0), bar(1), bar(2), bar(3), bar(4), bar(5), bar(6)];

    const plan = planEtfDay({ stored, final });

    // Five differ, minute 6 is missing from the store; minute 0 is equal.
    expect(plan.upserts).toEqual([
      bar(1),
      bar(2),
      bar(3),
      bar(4),
      bar(5),
      bar(6),
    ]);
    expect(plan.unchanged).toBe(1);
  });

  it('plans nothing for a day that matches', () => {
    const rows = [bar(0), bar(1), bar(2)];

    expect(planEtfDay({ stored: rows, final: rows })).toEqual({
      upserts: [],
      unchanged: 3,
    });
  });

  it('plans every final bar when nothing is stored', () => {
    const final = [bar(0), bar(1)];

    expect(planEtfDay({ stored: [], final })).toEqual({
      upserts: final,
      unchanged: 0,
    });
  });

  it('matches a minute by its instant and a price by its value, not by their spelling, and plans oldest first', () => {
    // The same minute spelled another way, and 600.50 for 600.5, are the same
    // bar; the order of the inputs does not set the order of the plan.
    const stored = [
      bar(2, { timestamp: '2026-10-13T13:32:00+00:00', close: 602.5 }),
      bar(1, { close: 1 }),
    ];
    const final = [bar(2, { close: '602.50' }), bar(1), bar(0)];

    const plan = planEtfDay({ stored, final });

    expect(plan.upserts.map((r) => r.timestamp)).toEqual([
      isoAt(DAY, 0),
      isoAt(DAY, 1),
    ]);
    expect(plan.unchanged).toBe(1);
  });

  it('writes the prices the way UW sent them, text and all', () => {
    const plan = planEtfDay({
      stored: [],
      final: [bar(0, { open: '598.10', close: '598.1500' })],
    });

    expect(plan.upserts[0]).toMatchObject({
      open: '598.10',
      close: '598.1500',
    });
  });

  it.each([
    // [name, stored volume, final volume, ohlc differs, upsert volume or 'none']
    [
      'no volume from UW, the same prices: nothing to do',
      500,
      null,
      false,
      'none',
    ],
    [
      'no volume from UW, other prices: the stored volume stays',
      500,
      null,
      true,
      500,
    ],
    ['a stored NULL and a final number: filled', null, 700, false, 700],
    ['both NULL, the same prices: nothing to do', null, null, false, 'none'],
    ['equal volume, the same prices: nothing to do', 700, 700, false, 'none'],
  ] as const)(
    'volume: %s',
    (_name, storedVolume, finalVolume, ohlcDiffers, expected) => {
      const stored = [bar(0, { volume: storedVolume })];
      const final = [
        bar(0, { volume: finalVolume, close: ohlcDiffers ? 1 : 600.5 }),
      ];

      const plan = planEtfDay({ stored, final });

      if (expected === 'none') {
        expect(plan).toEqual({ upserts: [], unchanged: 1 });
      } else {
        expect(plan.upserts).toHaveLength(1);
        expect(plan.upserts[0]?.volume).toBe(expected);
      }
    },
  );

  it('plans a missing bar even when UW sent no volume for it, with a NULL volume', () => {
    const plan = planEtfDay({ stored: [], final: [bar(0, { volume: null })] });

    expect(plan.upserts).toEqual([bar(0, { volume: null })]);
  });
});

// ── upsertEtfBars ──────────────────────────────────────────

describe('upsertEtfBars', () => {
  const row = (i: number, over: Partial<EtfRow> = {}): EtfRow => ({
    ticker: 'SPY',
    timestamp: isoAt(DAY, i),
    open: 1,
    high: 2,
    low: 0.5,
    close: 1.5,
    volume: 10,
    ...over,
  });

  it('writes in batches of 500 and counts what the database says', async () => {
    // 1,200 minutes: three statements, one transaction. 200 exist already
    // (as other values), 1,000 are new.
    const rows = Array.from({ length: 1200 }, (_, i) => row(i));
    await insertEtf(
      rows.slice(0, 200).map((r) => ({
        ticker: 'SPY',
        ts: r.timestamp,
        open: 9,
        high: 9,
        low: 9,
        close: 9,
        volume: 9,
        insertedAt: r.timestamp,
      })),
    );
    const before = await etfState();

    const result = await upsertEtfBars(sql, rows);

    expect(result).toEqual({ inserted: 1000, updated: 200 });
    const after = await etfState();
    expect(after).toHaveLength(1200);
    // An updated bar keeps its id and its inserted_at.
    expect(after.slice(0, 200).map((r) => [r.id, r.insertedAt])).toEqual(
      before.map((r) => [r.id, r.insertedAt]),
    );
    expect(after[0]).toMatchObject({ open: '1', close: '1.5', volume: '10' });
  });

  it('leaves a bar that already holds the values alone: no rewrite, not counted', async () => {
    await upsertEtfBars(sql, [row(0)]);
    const before = await etfState();

    const again = await upsertEtfBars(sql, [row(0), row(1)]);

    expect(again).toEqual({ inserted: 1, updated: 0 });
    expect((await etfState()).slice(0, 1)).toEqual(before);
  });

  it('takes numeric text exactly and a NULL volume', async () => {
    await upsertEtfBars(sql, [
      row(0, {
        open: '598.123456789012345',
        volume: null,
      }),
    ]);

    expect((await etfState())[0]).toMatchObject({
      open: '598.123456789012345',
      volume: null,
    });
  });

  it('writes nothing for no rows', async () => {
    expect(await upsertEtfBars(sql, [])).toEqual({ inserted: 0, updated: 0 });
    expect(await etfState()).toEqual([]);
  });

  it('writes all of a multi-batch run or none of it', async () => {
    await pg.query(
      'ALTER TABLE etf_candles_1m ADD CONSTRAINT reject_etf_close CHECK (close <> 777)',
    );
    // The 700th row, in the second batch, is refused.
    const rows = Array.from({ length: 1200 }, (_, i) =>
      row(i, i === 700 ? { close: 777 } : {}),
    );

    await expect(upsertEtfBars(sql, rows)).rejects.toThrow(/reject_etf_close/);

    expect(await etfState()).toEqual([]);
  });
});

// ── runH5: the refresh ─────────────────────────────────────

describe('runH5', () => {
  it('overwrites a partial bar and leaves equal bars alone', async () => {
    await seedScenario();
    const before = await etfState();

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    const after = await etfState();
    expect(after).toHaveLength(before.length);
    for (const [k, was] of before.entries()) {
      const now = after[k] as EtfState;
      if ([10, 11, 200].includes(was.i)) {
        // UW's final bar, at the same row: same id, same inserted_at.
        expect(now).toMatchObject({
          id: was.id,
          insertedAt: was.insertedAt,
          open: text2(finalOpen(was.i)),
          close: text2(finalClose(was.i)),
          volume: String(1000 + was.i),
        });
        expect(now.close).not.toBe(was.close);
      } else {
        // Every other bar, the pre- and post-market ones too, as it was.
        expect(now).toEqual(was);
      }
    }
    expect(text(out)).toContain(
      'SPY 2026-10-13: wrote 3 ETF bar(s) (0 added, 3 replaced), 387 unchanged',
    );
    expect(text(out)).toContain(
      'SPY h5 2026-10-13 to 2026-10-13: 1 day(s): 1 written, 0 unchanged, 0 failed',
    );
  });

  it('leaves a bar UW has no final for as it was, and counts the minutes UW has no bar for', async () => {
    await seedScenario();
    // UW lacks minutes 10, 11 (both partial in the store) and 50.
    setUw(
      'SPY',
      DAY,
      uwDay(DAY, { without: [10, 11, 50], extra: uwOutside(DAY) }),
    );
    const before = await etfState();

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    const after = await etfState();
    // Only minute 200 was refreshed; 10 and 11 stay partial.
    expect(
      after.filter((r, k) => r.close !== before[k]?.close).map((r) => r.i),
    ).toEqual([200]);
    expect(text(out)).toContain('wrote 1 ETF bar(s)');
    expect(text(out)).toContain(
      '  UW had no bar for 3 of 390 session minute(s)',
    );
    // The index rows of minutes UW had no bar for keep their volume.
    const index = regular(await indexRows());
    expect(index.find((r) => r.i === 50)?.volume).toBe(7);
    expect(index.find((r) => r.i === 51)?.volume).toBe(1051);
  });

  it('plans a half day against its 210 minutes and ignores UW bars after the close', async () => {
    await seedEtf(HALF_DAY, { count: 210, partial: [3], outside: false });
    await seedIndex(HALF_DAY, { count: 210 });
    // UW's answer runs on past 13:00 ET: 180 more minutes that are not session.
    setUw('SPY', HALF_DAY, uwDay(HALF_DAY, { count: 390 }));

    const out = await runH5(sql, { ...RUN, from: HALF_DAY, to: HALF_DAY });

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('wrote 1 ETF bar(s)');
    expect(text(out)).not.toContain('UW had no bar for');
    // Nothing after the close was stored.
    expect(await etfState('SPY', HALF_DAY)).toHaveLength(210);
  });

  it('takes an EST day: the session window follows the clock change', async () => {
    await seedEtf(EST_DAY, { partial: [0, 389], outside: false });
    setUw('SPY', EST_DAY, uwDay(EST_DAY));

    const out = await runH5(sql, { ...RUN, from: EST_DAY, to: EST_DAY });

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('wrote 2 ETF bar(s)');
    const state = await etfState('SPY', EST_DAY);
    expect(state.find((r) => r.i === 0)?.volume).toBe('1000');
    expect(state.find((r) => r.i === 389)?.volume).toBe('1389');
  });

  it('inserts the minutes that have no stored bar and lists them in the manifest', async () => {
    await seedScenario(DAY, { skip: [300, 301] });
    const before = await etfState();

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    const after = await etfState();
    expect(after).toHaveLength(before.length + 2);
    expect(after.find((r) => r.i === 300)).toMatchObject({
      close: text2(finalClose(300)),
      volume: '1300',
    });
    expect(text(out)).toContain('wrote 5 ETF bar(s) (2 added, 3 replaced)');
    const [file] = manifests();
    expect(readManifest(file as string).etfInsertedMinutes).toEqual([
      isoAt(DAY, 300),
      isoAt(DAY, 301),
    ]);
  });

  it('keeps the stored volume where UW sends none: on the ETF bar, and on the index row, which keeps its own', async () => {
    await seedScenario();
    setUw(
      'SPY',
      DAY,
      uwDay(DAY, {
        over: { 10: { volume: null, close: '650.00' } },
        extra: uwOutside(DAY),
      }),
    );

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    const etf = (await etfState()).find((r) => r.i === 10);
    // The prices are UW's; the volume is the stored one UW cannot replace.
    expect(etf).toMatchObject({ close: '650.00', volume: '400' });
    // The index row is not given that partial 400: it keeps the 7 it had.
    const index = regular(await indexRows());
    expect(index.find((r) => r.i === 10)?.volume).toBe(7);
    expect(index.find((r) => r.i === 11)?.volume).toBe(1011);
    expect(text(out)).toContain('gave 379 SPX row(s) the final volume');
  });

  it('is a dry run unless --apply: it fetches, reads and prints, and writes nothing', async () => {
    await seedScenario();
    const left = await footprint();

    const out = await runH5(sql, { ...RUN, apply: false });

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'SPY 2026-10-13: would write 3 ETF bar(s) (0 added, 3 replaced), 387 unchanged; would give 380 SPX row(s) the final volume',
    );
    expect(text(out)).toContain(
      'DRY RUN: nothing written. Re-run with --apply to write.',
    );
    expect(text(out)).toContain(
      'SPY h5 2026-10-13 to 2026-10-13: 1 day(s): 1 would write, 0 unchanged, 0 failed',
    );
    expect(await footprint()).toEqual(left);
    expect(mocks.fetchUwCandles).toHaveBeenCalledTimes(1);
  });

  it('prints one hand-check bar in CT: the biggest change in the close, stored and final', async () => {
    await seedScenario();
    // Minute 200 is stored 5 points off; the others 0.2.
    await pg.query(
      `UPDATE etf_candles_1m SET close = close - 5 WHERE ticker = 'SPY' AND timestamp = $1`,
      [isoAt(DAY, 200)],
    );

    const out = await runH5(sql, { ...RUN, apply: false });

    // 200 minutes after 08:30 CT is 11:50 CT. The stored close is read as a
    // number, UW's as it sent it.
    expect(text(out)).toContain(
      `  hand-check, close stored -> final: 11:50 CT ${Number((finalClose(200) - 5.2).toFixed(2))} -> ${text2(finalClose(200))}, volume 400 -> 1200`,
    );
    expect(text(out)).not.toMatch(/UTC|\dZ\b/);
  });

  it('asks UW for the ticker and the day, with the key, and no Schwab', async () => {
    await seedScenario();

    await runH5(sql, RUN);

    expect(mocks.fetchUwCandles).toHaveBeenCalledWith(
      API_KEY,
      'SPY',
      DAY,
      expect.any(Function),
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('works a range oldest first, one UW call a day, and skips the days that are not trading days', async () => {
    const friday = '2026-10-16';
    const monday = '2026-10-19';
    await seedScenario(monday);
    await seedScenario(friday);

    const out = await runH5(sql, { ...RUN, from: friday, to: monday });

    expect(out.exitCode).toBe(0);
    expect(mocks.fetchUwCandles.mock.calls.map((c) => c[2])).toEqual([
      friday,
      monday,
    ]);
    expect(manifests()).toHaveLength(2);
    expect(text(out)).toContain(
      'SPY h5 2026-10-16 to 2026-10-19: 2 day(s): 2 written, 0 unchanged, 0 failed',
    );
  });
});

// ── runH5: the index volumes ───────────────────────────────

describe('runH5, the index rows', () => {
  it('gives the index rows the final ETF volume, keeping their source', async () => {
    await seedScenario();
    const before = await indexRows();

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    const after = await indexRows();
    expect(after).toHaveLength(before.length);
    for (const [k, was] of before.entries()) {
      const now = after[k] as IndexState;
      if (was.market_time === 'r') {
        // The volume is the final ETF volume; everything else is as stored,
        // the source (NULL, etf_fit, etf_live and schwab alike) included.
        expect(now).toEqual({ ...was, volume: 1000 + was.i });
      } else {
        expect(now).toEqual(was);
      }
    }
    // The other symbol's rows, on the same day, were not touched.
    expect((await indexRows(DAY, 'NDX')).every((r) => r.volume === 3)).toBe(
      true,
    );
    expect(text(out)).toContain('gave 380 SPX row(s) the final volume');
  });

  it('logs each rewritten volume as writer history-h5 with its own source, and none for a volume that already matched', async () => {
    await seedScenario();

    await runH5(sql, RUN);

    const logged = await revisions('history-h5');
    // 390 rows, the first ten already held the final volume: 380 are logged,
    // each as an update (is_first false) carrying the row's own source.
    expect(logged).toHaveLength(380);
    expect(logged.every((r) => !r.is_first)).toBe(true);
    const sources = new Set(logged.map((r) => r.source));
    expect(sources).toEqual(new Set([null, 'etf_fit', 'etf_live', 'schwab']));
    const first = logged[0];
    expect(first).toMatchObject({
      timestamp: isoAt(DAY, 10),
      volume: 1010,
      source: null,
    });
    // The live writer's floor row is the only other writer, and it did not move.
    expect(await revisions(LIVE_WRITER)).toHaveLength(1);
  });

  it('says the volume-only rewrites are not revisions', async () => {
    await seedScenario();

    const out = await runH5(sql, RUN);

    expect(text(out)).toMatch(/volume only, not a revision/);
  });

  it('touches no index row for a minute UW has no bar for, nor a day with no index rows', async () => {
    await seedEtf(DAY, { partial: [10], outside: false });
    // No index rows at all for DAY.
    setUw('SPY', DAY, uwDay(DAY));

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('wrote 1 ETF bar(s)');
    expect(text(out)).toContain('gave 0 SPX row(s) the final volume');
    expect(await indexRows()).toEqual([]);
    // The manifest backs up an empty index day, and still records the ETF side.
    const manifest = readManifest(manifests()[0] as string);
    expect(manifest).toMatchObject({
      kind: 'h5',
      backedUpMinutes: [],
      etfTicker: 'SPY',
    });
  });

  it('carries QQQ volume to NDX and leaves SPX alone', async () => {
    await seedEtf(DAY, { ticker: 'QQQ', partial: [10], outside: false });
    await seedIndex(DAY, { symbol: 'NDX' });
    await seedIndex(DAY, { symbol: 'SPX' });
    setUw('QQQ', DAY, uwDay(DAY));
    const spx = await indexRows(DAY, 'SPX');

    const out = await runH5(sql, { ...RUN, ticker: 'QQQ' });

    expect(out.exitCode).toBe(0);
    const ndx = regular(await indexRows(DAY, 'NDX'));
    expect(ndx.map((r) => r.volume)).toEqual(
      Array.from({ length: 390 }, (_, i) => 1000 + i),
    );
    expect(await indexRows(DAY, 'SPX')).toEqual(spx);
    expect(readManifest(manifests()[0] as string)).toMatchObject({
      symbol: 'NDX',
      etfTicker: 'QQQ',
      kind: 'h5',
    });
  });

  it('carries the volume of a bar that was already final too: only the index differs', async () => {
    // No partial bar: the ETF store already holds UW's final bars, but the
    // index rows still carry the old volume.
    await seedEtf(DAY, { outside: false });
    await seedIndex(DAY);
    setUw('SPY', DAY, uwDay(DAY));

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('wrote 0 ETF bar(s)');
    expect(text(out)).toContain('gave 380 SPX row(s) the final volume');
    expect(regular(await indexRows()).map((r) => r.volume)).toEqual(
      Array.from({ length: 390 }, (_, i) => 1000 + i),
    );
    // The manifest was written, with nothing to put back on the ETF side.
    const manifest = readManifest(manifests()[0] as string);
    expect(manifest.etfInsertedMinutes).toEqual([]);
    expect(readJsonl(manifest.etfBackup as string)).toEqual([]);
  });
});

// ── runH5: the order of a day ──────────────────────────────

describe('runH5, the order inside a day', () => {
  it('writes the manifest before the first ETF write, then the ETF, then the index, then commits', async () => {
    await seedScenario();
    const events: string[] = [];
    // What was on disk when each write began, recorded as it ran and asserted
    // after the run (an assertion thrown inside the driver would only fail the
    // day).
    const seen: {
      etf?: {
        files: string[];
        manifests: Record<string, unknown>[];
        etfBackupRows: number;
      };
      indexCommitted?: unknown;
    } = {};
    const spy = spied((statement) => {
      const isEtf = /INSERT INTO etf_candles_1m/.test(statement);
      const isIndex = /INSERT INTO index_candles_1m/.test(statement);
      if (isEtf && !events.includes('etf')) {
        events.push('etf');
        const docs = manifests().map(readManifest);
        seen.etf = {
          files: historyFiles(),
          manifests: docs,
          etfBackupRows: readJsonl(docs[0]?.etfBackup as string).length,
        };
      }
      if (isIndex && !events.includes('index')) {
        events.push('index');
        seen.indexCommitted = readManifest(manifests()[0] as string).committed;
      }
    });

    const out = await runH5(spy, RUN);

    expect(out.exitCode).toBe(0);
    expect(events).toEqual(['etf', 'index']);
    // At the first ETF write the ETF backup (3 rows), the index backup and the
    // manifest, uncommitted, were all on disk.
    expect(seen.etf?.files).toHaveLength(3);
    expect(seen.etf?.manifests).toHaveLength(1);
    expect(seen.etf?.manifests[0]).toMatchObject({
      kind: 'h5',
      symbol: 'SPX',
      date: DAY,
      etfTicker: 'SPY',
      committed: false,
    });
    expect(seen.etf?.etfBackupRows).toBe(3);
    // Still uncommitted when the index write began; committed at the end.
    expect(seen.indexCommitted).toBe(false);
    expect(readManifest(manifests()[0] as string).committed).toBe(true);
  });

  it('backs up the differing ETF rows exactly as stored, and the index day, before writing them', async () => {
    await seedScenario();
    const before = await etfState();

    await runH5(sql, RUN);

    const manifest = readManifest(manifests()[0] as string);
    const etfBackup = readJsonl(manifest.etfBackup as string);
    expect(etfBackup.map((r) => r.timestamp)).toEqual([
      isoAt(DAY, 10),
      isoAt(DAY, 11),
      isoAt(DAY, 200),
    ]);
    const was = before.find((r) => r.i === 10) as EtfState;
    expect(etfBackup[0]).toEqual({
      id: String(was.id),
      ticker: 'SPY',
      timestamp: was.ts,
      open: was.open,
      high: was.high,
      low: was.low,
      close: was.close,
      volume: '400',
      inserted_at: was.insertedAt,
    });
    // The index backup is the day's regular rows with their values and source.
    const indexBackup = readJsonl(manifest.backup as string);
    expect(indexBackup).toHaveLength(390);
    expect(indexBackup.map((r) => r.volume)).toEqual(
      [...Array(390).keys()].map((i) => (i < 10 ? String(1000 + i) : '7')),
    );
    expect(manifest).toMatchObject({
      version: 1,
      kind: 'h5',
      symbol: 'SPX',
      date: DAY,
      committed: true,
      etfTicker: 'SPY',
      etfInsertedMinutes: [],
    });
  });

  it('stops before any write when the ETF backup does not read back, and says nothing was written', async () => {
    await seedScenario();
    const left = await footprint();
    mocks.failWrite = /-h5-etf-/;

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPY 2026-10-13: FAILED, nothing was written');
    expect(text(out)).toContain('ENOSPC');
    expect(manifests()).toEqual([]);
    expect(await footprint()).toEqual({ ...left, history: [] });
  });

  it('stops before any write when the manifest cannot be written', async () => {
    await seedScenario();
    const left = await footprint();
    mocks.failWrite = /\.manifest\.json$/;

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, nothing was written');
    expect(manifests()).toEqual([]);
    const now = await footprint();
    expect(now.etf).toEqual(left.etf);
    expect(now.index).toEqual(left.index);
    expect(now.revisions).toBe(0);
  });

  it('fails the day and keeps the manifest uncommitted when the ETF write is rejected: nothing changed, the undo is safe', async () => {
    await seedScenario();
    const before = await etfState();
    const indexBefore = await indexRows();
    await pg.query(
      `CREATE OR REPLACE FUNCTION reject_etf_update() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'etf_update_blocked_for_test'; END $$`,
    );
    await pg.query(
      `CREATE TRIGGER reject_etf_update BEFORE UPDATE ON etf_candles_1m
         FOR EACH ROW EXECUTE FUNCTION reject_etf_update()`,
    );

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, the day may be partly written');
    expect(text(out)).toContain('etf_update_blocked_for_test');
    const [name] = manifests();
    expect(readManifest(name as string).committed).toBe(false);
    expect(text(out)).toContain(`undo ${manifestPath(name as string)} --apply`);
    // The statement was refused whole, and the index was never reached.
    expect(await etfState()).toEqual(before);
    expect(await indexRows()).toEqual(indexBefore);
    await pg.query('DROP TRIGGER reject_etf_update ON etf_candles_1m');
    const undone = await runUndo(sql, manifestPath(name as string), {
      apply: true,
    });
    expect(undone.exitCode).toBe(0);
    expect(await etfState()).toEqual(before);
    expect(await indexRows()).toEqual(indexBefore);
  });

  it('fails the day when the index write is rejected after the ETF write, and the undo puts both back', async () => {
    await seedScenario();
    const before = await etfState();
    const indexBefore = await indexRows();
    // Postgres refuses the index statement for the row whose final volume is 1100.
    await pg.query(
      'ALTER TABLE index_candles_1m ADD CONSTRAINT reject_volume CHECK (volume <> 1100) NOT VALID',
    );

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, the day may be partly written');
    expect(text(out)).toContain('reject_volume');
    const [name] = manifests();
    expect(readManifest(name as string).committed).toBe(false);
    // The ETF write landed, the index write did not.
    expect((await etfState()).find((r) => r.i === 10)?.volume).toBe('1010');
    expect(await indexRows()).toEqual(indexBefore);

    const undone = await runUndo(sql, manifestPath(name as string), {
      apply: true,
    });
    expect(undone.exitCode).toBe(0);
    expect(await etfState()).toEqual(before);
    expect(await indexRows()).toEqual(indexBefore);
  });

  it('fails the day, listing the manifest, when the commit cannot be written', async () => {
    await seedScenario();
    mocks.failWrite = /\.manifest\.json\.tmp$/;

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, the day may be partly written');
    expect(text(out)).toContain('is not committed');
    // The rows did land.
    expect((await etfState()).find((r) => r.i === 10)?.volume).toBe('1010');
    expect(readManifest(manifests()[0] as string).committed).toBe(false);
  });

  it('goes on to the next day after a failed one and ends with exit 1', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    // UW fails for the first day only.
    setUw('SPY', DAY, { kind: 'error', status: 'http_503', detail: 'down' });

    const out = await runH5(sql, { ...RUN, from: DAY, to: DAY2 });

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPY 2026-10-13: FAILED, nothing written');
    expect(text(out)).toContain('SPY 2026-10-14: wrote 3 ETF bar(s)');
    expect(text(out)).toContain(
      'SPY h5 2026-10-13 to 2026-10-14: 2 day(s): 1 written, 0 unchanged, 1 failed',
    );
    expect(manifests()).toHaveLength(1);
  });
});

// ── runH5: UW failures ─────────────────────────────────────

describe('runH5, UW answers that fail the day', () => {
  it.each([
    [
      'an error answer',
      {
        kind: 'error',
        status: 'http_403',
        detail: 'historic_data_access_missing',
      },
      /UW ohlc SPY 2026-10-13 failed \(http_403\): historic_data_access_missing/,
    ],
    [
      'a network error',
      { kind: 'error', status: 'network', detail: 'fetch failed' },
      /failed \(network\): fetch failed/,
    ],
    [
      'a malformed answer',
      {
        kind: 'error',
        status: 'malformed',
        detail: 'candle 3 has no start_time',
      },
      /failed \(malformed\): candle 3 has no start_time/,
    ],
    [
      'an empty answer',
      { kind: 'empty' },
      /UW sent no bars for SPY 2026-10-13/,
    ],
    [
      'an answer that reached the row cap',
      {
        kind: 'ok',
        rows: Array.from({ length: UW_CANDLE_LIMIT }, () => uwRow(DAY, 0)),
      },
      /2500 bars, its row cap: the day may be cut short/,
    ],
    [
      'an answer with no regular-session bar',
      { kind: 'ok', rows: uwOutside(DAY) },
      /no regular-session bar for SPY 2026-10-13/,
    ],
    [
      'a bar the mapper leaves out',
      { kind: 'ok', rows: [{ ...uwRow(DAY, 0), close: 'abc' }] },
      /no regular-session bar for SPY 2026-10-13 \(1 bar\(s\) left out: on another ET day, a repeated minute, malformed, or a price of 0 or below\)/,
    ],
    ['a thrown request', new Error('socket hang up'), /socket hang up/],
  ] as const)(
    'skips the day and writes nothing when UW gives %s',
    async (_name, answer, message) => {
      await seedScenario();
      setUw('SPY', DAY, answer as Outcome | Error);
      const left = await footprint();

      const out = await runH5(sql, RUN);

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain('SPY 2026-10-13: FAILED, nothing written: ');
      expect(text(out)).toMatch(message);
      expect(text(out)).toContain(
        'SPY h5 2026-10-13 to 2026-10-13: 1 day(s): 0 written, 0 unchanged, 1 failed',
      );
      expect(await footprint()).toEqual(left);
    },
  );

  it('does not fail a day because the stored bars are all already final', async () => {
    await seedEtf(DAY, { outside: false });
    setUw('SPY', DAY, uwDay(DAY));

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      'SPY 2026-10-13: nothing to write (390 ETF bar(s) already final',
    );
    expect(manifests()).toEqual([]);
  });

  it('leaves a stored bar alone when UW prices its final bar at 0 or below, and says the bar was left out', async () => {
    await seedScenario();
    const before = await etfState();
    setUw(
      'SPY',
      DAY,
      uwDay(DAY, {
        over: {
          // Minute 10 is stored as a partial bar: a 0 would overwrite it.
          10: { open: '0.00', high: '0.00', low: '0.00', close: '0.00' },
          // A negative price on minute 11, another partial bar.
          11: { close: '-600.20' },
        },
        extra: uwOutside(DAY),
      }),
    );

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    const after = await etfState();
    // Minutes 10 and 11 keep what was stored; the other partial bar (200) is final.
    for (const i of [10, 11]) {
      expect(after.find((r) => r.i === i)).toEqual(
        before.find((r) => r.i === i),
      );
    }
    expect(after.find((r) => r.i === 200)?.volume).toBe('1200');
    expect(text(out)).toContain(
      '  left out 2 UW bar(s): on another ET day, a repeated minute, malformed, or a price of 0 or below',
    );
    expect(text(out)).toContain('UW had no bar for 2 of 390 session minute(s)');
    expect(text(out)).toContain('wrote 1 ETF bar(s)');
  });

  it('says how many UW bars it left out and the reasons: another ET day, a repeated minute, malformed, a price of 0 or below', async () => {
    await seedScenario();
    setUw(
      'SPY',
      DAY,
      uwDay(DAY, {
        // Minute 10's bar is malformed, so the minute has none.
        over: { 10: { close: 'abc' } },
        extra: [
          ...uwOutside(DAY),
          // A second bar for minute 20.
          uwRow(DAY, 20),
          // A bar of the day before.
          { ...uwRow(DAY, 5), start_time: '2026-10-12T14:00:00.000Z' },
        ],
      }),
    );

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      '  left out 3 UW bar(s): on another ET day, a repeated minute, malformed, or a price of 0 or below',
    );
    expect(text(out)).not.toMatch(/could not read|unreadable/);
    expect(text(out)).toContain('UW had no bar for 1 of 390 session minute(s)');
  });
});

// ── runH5: done means a re-run plans nothing ───────────────

describe('runH5, a re-run', () => {
  it('plans 0 upserts, writes and logs nothing, and leaves the day listed as partial', async () => {
    await seedScenario();
    await runH5(sql, RUN);
    const left = await footprint();
    const listed = await partialDays(sql);

    const dry = await runH5(sql, { ...RUN, apply: false });
    const again = await runH5(sql, RUN);

    // The read-back: a dry run over the same day plans nothing.
    expect(dry.exitCode).toBe(0);
    expect(text(dry)).toContain(
      'SPY 2026-10-13: nothing to write (390 ETF bar(s) already final, SPX volumes already match)',
    );
    expect(text(dry)).toContain('1 unchanged');
    // An apply over it writes nothing: no new manifest, backup or revision.
    expect(again.exitCode).toBe(0);
    expect(text(again)).toContain('nothing to write');
    expect(await footprint()).toEqual(left);
    // H5 never changes inserted_at, so the day is still listed: its three
    // session bars plus the pre- and post-market bars the seed stored early,
    // which H5 does not touch.
    expect(listed).toEqual([{ ticker: 'SPY', date: DAY, partial: 5 }]);
    expect(await partialDays(sql)).toEqual(listed);
  });
});

// ── runH5: a run that never committed ──────────────────────

describe('runH5, a run killed before its commit', () => {
  /** A first run whose rows land and whose commit cannot be written. Returns its manifest's path. */
  async function strandTheDay(): Promise<string> {
    await seedScenario();
    mocks.failWrite = /\.manifest\.json\.tmp$/;
    const first = await runH5(sql, RUN);
    mocks.failWrite = null;
    expect(first.exitCode).toBe(1);
    expect(manifests()).toHaveLength(1);
    expect(readManifest(manifests()[0] as string).committed).toBe(false);
    return manifestPath(manifests()[0] as string);
  }

  it.each([true, false])(
    'reports the re-run of the day as stranded, with the manifest and its undo, exit 1, and writes nothing (apply %s)',
    async (apply) => {
      const file = await strandTheDay();
      const left = await footprint();
      at('2026-12-12T16:05:00Z');

      const out = await runH5(sql, { ...RUN, apply });

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain('SPY 2026-10-13: nothing to write');
      expect(text(out)).toContain(
        'SPY 2026-10-13: STRANDED: a run of this day never committed and was not undone, so it may have written',
      );
      expect(text(out)).toContain(
        `manifest ${file} is not committed. Undo the day with: undo ${file} --apply`,
      );
      expect(text(out)).toContain(
        'SPY h5 2026-10-13 to 2026-10-13: 1 day(s): ' +
          (apply ? '0 written' : '0 would write') +
          ', 0 unchanged, 0 failed, 1 stranded',
      );
      expect(await footprint()).toEqual(left);
    },
  );

  it('is clean after the manifest is undone and the day run again, and a third run says nothing to write', async () => {
    const file = await strandTheDay();
    expect((await runUndo(sql, file, { apply: true })).exitCode).toBe(0);
    at('2026-12-12T16:05:00Z');

    const again = await runH5(sql, RUN);
    expect(again.exitCode).toBe(0);
    expect(text(again)).toContain('wrote 3 ETF bar(s)');

    at('2026-12-12T16:10:00Z');
    const third = await runH5(sql, RUN);
    expect(third.exitCode).toBe(0);
    expect(text(third)).toContain('nothing to write');
    expect(text(third)).not.toContain('STRANDED');
    expect(manifests()).toHaveLength(2);
  });

  it('does not call the day stranded after a rejected write, a re-run that writes and commits, and a third run', async () => {
    await seedScenario();
    await pg.query(
      'ALTER TABLE index_candles_1m ADD CONSTRAINT reject_volume CHECK (volume <> 1100) NOT VALID',
    );
    expect((await runH5(sql, RUN)).exitCode).toBe(1);
    await pg.query(
      'ALTER TABLE index_candles_1m DROP CONSTRAINT reject_volume',
    );

    at('2026-12-12T16:05:00Z');
    const second = await runH5(sql, RUN);
    expect(second.exitCode).toBe(0);
    expect(text(second)).toContain('SPY 2026-10-13: wrote ');

    at('2026-12-12T16:10:00Z');
    const third = await runH5(sql, RUN);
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
    at('2026-12-12T16:05:00Z');

    const out = await runH5(moving, {
      ...RUN,
      from: DAY,
      to: DAY2,
      apply: false,
    });

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(`undo ${file} --apply`);
    expect(text(out)).toMatch(/Stopped before 2026-10-14: Refusing 2026-10-14/);
  });

  it('finds the run by the index symbol: a QQQ day is stranded under NDX', async () => {
    await seedEtf(DAY, { ticker: 'QQQ', partial: [10] });
    await seedIndex(DAY, { symbol: 'NDX' });
    setUw('QQQ', DAY, uwDay(DAY, { extra: uwOutside(DAY) }));
    const qqq = { ...RUN, ticker: 'QQQ' } as const;
    mocks.failWrite = /\.manifest\.json\.tmp$/;
    expect((await runH5(sql, qqq)).exitCode).toBe(1);
    mocks.failWrite = null;
    expect(readManifest(manifests()[0] as string).symbol).toBe('NDX');

    at('2026-12-12T16:05:00Z');
    const out = await runH5(sql, qqq);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('QQQ 2026-10-13: STRANDED');
    // Another symbol's day is not.
    await seedEtf(DAY2, { ticker: 'SPY' });
    setUw('SPY', DAY2, uwDay(DAY2, { extra: uwOutside(DAY2) }));
    const other = await runH5(sql, { ...RUN, from: DAY2, to: DAY2 });
    expect(text(other)).not.toContain('STRANDED');
  });

  it('fails the day, naming the file, when a manifest cannot be read to look for a stranded run', async () => {
    await seedScenario();
    expect((await runH5(sql, RUN)).exitCode).toBe(0);
    writeFileSync(
      path.join(historyDir(), 'torn.manifest.json'),
      '{"version":1,',
    );

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, the manifests could not be read');
    expect(text(out)).toContain('torn.manifest.json is not valid JSON');
    expect(text(out)).toContain('0 unchanged, 1 failed');
  });
});

describe('runH5, printing as it goes', () => {
  it('hands every line of a finished run to emit once, in the order of the result', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    const emitted: string[] = [];

    const out = await runH5(sql, {
      ...RUN,
      from: DAY,
      to: DAY2,
      emit: (batch) => emitted.push(...batch),
    });

    expect(out.exitCode).toBe(0);
    expect(emitted).toEqual(out.lines);
  });

  it('has printed day 1 when a guard stops the run before day 2, and leaves the stop to the result', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    const emitted: string[] = [];
    at('2026-12-09T13:59:00Z'); // 07:59 CT, Wednesday: before the market window
    // The first day's commit is its last write: the clock reaches 09:00 CT there.
    mocks.onWrite = (file) => {
      if (file.endsWith('.manifest.json.tmp')) {
        vi.setSystemTime(new Date('2026-12-09T15:00:00Z'));
      }
    };

    const out = await runH5(sql, {
      ...RUN,
      from: DAY,
      to: DAY2,
      emit: (batch) => emitted.push(...batch),
    });

    expect(out.exitCode).toBe(3);
    expect(emitted.join('\n')).toContain('SPY 2026-10-13: wrote 3 ETF bar(s)');
    expect(out.lines.slice(0, emitted.length)).toEqual(emitted);
    expect(emitted.join('\n')).not.toContain('Stopped before');
    expect(out.lines.slice(emitted.length).join('\n')).toContain(
      'Stopped before 2026-10-14',
    );
  });
});

// ── runH5: the guards ──────────────────────────────────────

describe('runH5, the guards', () => {
  // Wednesday 2026-12-09, CST (UTC-6).
  const WED_MARKET = '2026-12-09T15:00:00Z'; // 09:00 CT

  it('refuses a date on or after the switch floor, and says nothing was written', async () => {
    await seedScenario();
    const left = await footprint();

    const out = await runH5(sql, { ...RUN, from: '2026-12-08', to: FLOOR });

    expect(out.exitCode).toBe(3);
    expect(text(out)).toMatch(
      /Refusing 2026-12-09: on or after the switch floor 2026-12-09/,
    );
    expect(await footprint()).toEqual(left);
    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
  });

  it('refuses every date when there is no switch floor, a dry run too', async () => {
    await pg.query('TRUNCATE index_candles_1m_revisions');
    await seedScenario();

    for (const apply of [true, false]) {
      const out = await runH5(sql, { ...RUN, apply });
      expect(out.exitCode).toBe(3);
      expect(text(out)).toMatch(/no switch floor/);
    }
    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
  });

  it('refuses --apply 08:15-15:30 CT on a weekday, before the run, with no UW call and no flag to lift it', async () => {
    await seedScenario();
    at(WED_MARKET);
    const left = await footprint();

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(3);
    expect(out.lines).toHaveLength(1);
    expect(text(out)).toMatch(/08:15.15:30 CT/);
    expect(text(out)).not.toMatch(/--allow/);
    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
    expect(await footprint()).toEqual(left);
  });

  it('refuses a dry run 08:15-15:30 CT on a weekday too: it calls UW, which competes with the live crons for the key', async () => {
    await seedScenario();
    at(WED_MARKET);
    const left = await footprint();

    const out = await runH5(sql, { ...RUN, apply: false });

    expect(out.exitCode).toBe(3);
    expect(out.lines).toHaveLength(1);
    expect(text(out)).toMatch(/08:15.15:30 CT/);
    expect(text(out)).not.toMatch(/--allow/);
    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
    expect(await footprint()).toEqual(left);
  });

  it('runs a dry run at the weekend: no market window, no writes', async () => {
    await seedScenario();
    const left = await footprint();

    const out = await runH5(sql, { ...RUN, apply: false });

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('would write 3 ETF bar(s)');
    expect(await footprint()).toEqual(left);
  });

  it('does not refuse an apply for the Schwab window: H5 calls no Schwab', async () => {
    await seedScenario();
    at('2026-12-09T22:00:00Z'); // 16:00 CT: after the market guard, inside Schwab's

    const out = await runH5(sql, RUN);

    expect(out.exitCode).toBe(0);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('checks the clock again before each day: a run that crosses 08:15 CT stops, keeping the day done and listing the rest', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    at('2026-12-09T13:59:00Z'); // 07:59 CT, Wednesday: before the market window
    // The first day's commit is its last write: the clock reaches 09:00 CT there.
    mocks.onWrite = (file) => {
      if (file.endsWith('.manifest.json.tmp')) {
        vi.setSystemTime(new Date(WED_MARKET));
      }
    };

    const out = await runH5(sql, { ...RUN, from: DAY, to: DAY2 });

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('SPY 2026-10-13: wrote 3 ETF bar(s)');
    expect(text(out)).toMatch(/Stopped before 2026-10-14: .*08:15.15:30 CT/);
    expect(text(out)).toContain('Not run: 2026-10-14');
    expect(mocks.fetchUwCandles).toHaveBeenCalledTimes(1);
    expect(manifests()).toHaveLength(1);
    expect(readManifest(manifests()[0] as string).committed).toBe(true);
  });

  it('checks the clock again before each day of a dry run too: the UW calls stop when 08:15 CT arrives', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    at('2026-12-09T13:59:00Z'); // 07:59 CT, Wednesday: before the market window
    // UW answers the first day and the clock reaches 09:00 CT as it does.
    mocks.fetchUwCandles.mockImplementationOnce(
      async (apiKey: string, ticker: string, day: string) => {
        const answer = await uwAnswer(apiKey, ticker, day);
        vi.setSystemTime(new Date(WED_MARKET));
        return answer;
      },
    );

    const out = await runH5(sql, {
      ...RUN,
      apply: false,
      from: DAY,
      to: DAY2,
    });

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('SPY 2026-10-13: would write 3 ETF bar(s)');
    expect(text(out)).toMatch(/Stopped before 2026-10-14: .*08:15.15:30 CT/);
    expect(text(out)).toContain('Not run: 2026-10-14');
    expect(mocks.fetchUwCandles).toHaveBeenCalledTimes(1);
    expect(manifests()).toEqual([]);
  });

  it('reads the switch floor again before each day: a floor that appears mid-run stops it', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    // The first two floor reads (before the run, before day 1) see the real
    // floor; from the third (before day 2) the live cron has written 10-14.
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

    const out = await runH5(moving, { ...RUN, from: DAY, to: DAY2 });

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('SPY 2026-10-13: wrote 3 ETF bar(s)');
    expect(text(out)).toMatch(/Stopped before 2026-10-14: Refusing 2026-10-14/);
    expect(text(out)).toContain('Not run: 2026-10-14');
    expect(manifests()).toHaveLength(1);
  });

  it('ends with exit 1, not 3, when a guard stops the run after a day failed: the stop does not hide it', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
    mocks.fetchUwCandles.mockRejectedValueOnce(new Error('socket hang up'));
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

    const out = await runH5(moving, { ...RUN, from: DAY, to: DAY2 });

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      'SPY 2026-10-13: FAILED, nothing written: socket hang up',
    );
    expect(text(out)).toMatch(/Stopped before 2026-10-14: Refusing 2026-10-14/);
    expect(text(out)).toContain('Not run: 2026-10-14');
  });

  it('stops with exit 1 and the lines so far when the floor read before a day is rejected', async () => {
    await seedScenario(DAY);
    await seedScenario(DAY2);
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

    const out = await runH5(failing, { ...RUN, from: DAY, to: DAY2 });

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPY 2026-10-13: wrote 3 ETF bar(s)');
    expect(text(out)).toMatch(/ manifest .*\.manifest\.json/);
    expect(text(out)).toContain(
      'Stopped before 2026-10-14: could not read the switch floor: connection reset',
    );
    expect(text(out)).toContain('Not run: 2026-10-14');
    expect(mocks.fetchUwCandles).toHaveBeenCalledTimes(1);
  });

  it('rejects when the first floor read fails, before any day', async () => {
    await seedScenario();
    const failing = Object.assign(
      (strings: TemplateStringsArray, ...params: unknown[]) =>
        strings.join('').includes('MIN(date)')
          ? Promise.reject(new Error('connection reset'))
          : (sql as unknown as (...a: unknown[]) => unknown)(
              strings,
              ...params,
            ),
      sql,
    ) as unknown as Sql;

    await expect(runH5(failing, RUN)).rejects.toThrow('connection reset');

    expect(mocks.fetchUwCandles).not.toHaveBeenCalled();
    expect(manifests()).toEqual([]);
  });

  it.each([
    ['a Saturday', '2026-10-10', '2026-10-10'],
    ['a weekend', '2026-10-10', '2026-10-11'],
    ['Thanksgiving', '2026-11-26', '2026-11-26'],
  ])('refuses %s alone with exit 2: no trading day', async (_n, from, to) => {
    at('2026-12-09T15:00:00Z'); // market hours: a guard would answer 3

    const out = await runH5(sql, { ...RUN, from, to });

    expect(out.exitCode).toBe(2);
    expect(text(out)).toBe(`no trading day from ${from} to ${to}.`);
  });
});

// ── undo ───────────────────────────────────────────────────

describe('undo of an h5 run', () => {
  /** Seed, apply, and return what the day looked like before and the manifest's name. */
  async function applied() {
    await seedScenario(DAY, { skip: [300, 301] });
    const etf = await etfState();
    const index = await indexRows();
    const out = await runH5(sql, RUN);
    expect(out.exitCode).toBe(0);
    const [name] = manifests();
    return {
      etf,
      index,
      name: name as string,
      file: manifestPath(name as string),
    };
  }

  it('restores ETF bars and index volumes and deletes inserted ETF bars', async () => {
    const { etf, index, name, file } = await applied();
    const afterRun = await etfState();
    expect(afterRun).toHaveLength(etf.length + 2);

    const undone = await runUndo(sql, file, { apply: true });

    expect(undone.exitCode).toBe(0);
    // The ETF store is as it was, ids and inserted_at included, and the two
    // minutes the run inserted are gone.
    expect(await etfState()).toEqual(etf);
    // The index volumes are back, sources and everything else untouched.
    expect(await indexRows()).toEqual(index);
    expect(text(undone)).toContain(
      'restored 3 changed SPY bar(s), removed 2 inserted SPY bar(s)',
    );
    expect(text(undone)).toContain('restored 380 changed rows');
    expect(readManifest(name).undone).toBe(true);
    // The undo is in the log, as its own writer.
    expect(await revisions('history-undo')).toHaveLength(380);
  });

  it('is a dry run without --apply: it reports both sides and writes nothing', async () => {
    const { name, file } = await applied();
    const left = await footprint();

    const dry = await runUndo(sql, file, { apply: false });

    expect(dry.exitCode).toBe(0);
    expect(text(dry)).toContain(
      '  restore 3 backed-up SPY bar(s), delete 2 inserted SPY bar(s)',
    );
    expect(text(dry)).toContain(
      '  restore 390 backed-up rows, delete 0 inserted minutes',
    );
    expect(await footprint()).toEqual(left);
    expect(readManifest(name).undone).toBeUndefined();
  });

  it('refuses a second undo of the same run, as for any other kind', async () => {
    const { file } = await applied();
    await runUndo(sql, file, { apply: true });

    const again = await runUndo(sql, file, { apply: true });

    expect(again.exitCode).toBe(3);
    expect(text(again)).toMatch(/was already undone/);
  });

  it('refuses to undo H5 while a newer run of the day stands', async () => {
    const { file } = await applied();
    // A newer manifest of the same symbol and day, not undone.
    const h5 = readManifest(manifests()[0] as string);
    const newer = {
      ...h5,
      kind: 'h1',
      marker: '2999-01-01T00:00:00.000000Z',
    };
    writeFileSync(
      path.join(historyDir(), 'SPX-2026-10-13-h1-9999.manifest.json'),
      JSON.stringify(newer),
    );

    const out = await runUndo(sql, file, { apply: true });

    expect(out.exitCode).toBe(3);
    expect(text(out)).toMatch(
      /1 newer run\(s\) of SPX 2026-10-13 are not undone/,
    );
  });

  it('stops after the ETF steps when the index restore is rejected, says to run the undo again, and the rerun finishes', async () => {
    const { etf, index, name, file } = await applied();
    // Postgres refuses the restore of a row back to volume 7.
    await pg.query(
      'ALTER TABLE index_candles_1m ADD CONSTRAINT reject_volume CHECK (volume <> 7) NOT VALID',
    );

    const error = await runUndo(sql, file, { apply: true }).then(
      () => null,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(Error);
    const { message, cause } = error as Error;
    expect(message).toContain(file);
    expect(message).toMatch(/ETF bars are put back/i);
    expect(message).toMatch(/inserted ETF bars removed/i);
    expect(message).toMatch(/index rows are not yet restored/i);
    expect(message).toMatch(/run the undo again/i);
    expect((cause as Error).message).toMatch(/reject_volume/);
    // The ETF side is done, the index side is not, and the run is not marked.
    expect(await etfState()).toEqual(etf);
    expect(
      regular(await indexRows()).every((r) => r.volume === 1000 + r.i),
    ).toBe(true);
    expect(readManifest(name).undone).toBeUndefined();

    await pg.query(
      'ALTER TABLE index_candles_1m DROP CONSTRAINT reject_volume',
    );
    const report = await undoHistory(sql, file, { apply: true });

    // Nothing left to do on the ETF side; the index rows come back.
    expect(report.etf).toMatchObject({ restored: 0, removed: 0 });
    expect(report.restored).toBe(380);
    expect(await etfState()).toEqual(etf);
    expect(await indexRows()).toEqual(index);
    expect(readManifest(name).undone).toBe(true);
  });

  it('stops after the ETF restore when the delete of the inserted bars is rejected, says so, and the rerun finishes', async () => {
    const { etf, index, name, file } = await applied();
    await pg.query(
      `CREATE OR REPLACE FUNCTION reject_etf_delete() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'etf_delete_blocked_for_test'; END $$`,
    );
    await pg.query(
      `CREATE TRIGGER reject_etf_delete BEFORE DELETE ON etf_candles_1m
         FOR EACH ROW EXECUTE FUNCTION reject_etf_delete()`,
    );

    const error = await undoHistory(sql, file, { apply: true }).then(
      () => null,
      (err: unknown) => err,
    );

    const { message, cause } = error as Error;
    expect(message).toContain(file);
    expect(message).toMatch(/ETF bars are restored/i);
    expect(message).toMatch(/inserted ETF bars are not yet removed/i);
    expect(message).toMatch(/run the undo again/i);
    expect((cause as Error).message).toMatch(/etf_delete_blocked_for_test/);
    // The partial bars are back; the two inserted bars and the index volumes are not.
    const middle = await etfState();
    expect(middle.filter((r) => r.i !== 300 && r.i !== 301)).toEqual(etf);
    expect(middle).toHaveLength(etf.length + 2);
    expect(
      regular(await indexRows()).every((r) => r.volume === 1000 + r.i),
    ).toBe(true);
    expect(readManifest(name).undone).toBeUndefined();

    await pg.query('DROP TRIGGER reject_etf_delete ON etf_candles_1m');
    const report = await undoHistory(sql, file, { apply: true });

    expect(report.etf).toMatchObject({ restored: 0, removed: 2 });
    expect(await etfState()).toEqual(etf);
    expect(await indexRows()).toEqual(index);
    expect(readManifest(name).undone).toBe(true);
  });

  it('rejects, writing nothing, when the ETF restore is rejected', async () => {
    const { name, file } = await applied();
    const afterRun = await etfState();
    const indexAfterRun = await indexRows();
    await pg.query(
      `CREATE OR REPLACE FUNCTION reject_etf_update() RETURNS trigger
         LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'etf_update_blocked_for_test'; END $$`,
    );
    await pg.query(
      `CREATE TRIGGER reject_etf_update BEFORE UPDATE ON etf_candles_1m
         FOR EACH ROW EXECUTE FUNCTION reject_etf_update()`,
    );

    await expect(undoHistory(sql, file, { apply: true })).rejects.toThrow(
      /etf_update_blocked_for_test/,
    );

    expect(await etfState()).toEqual(afterRun);
    expect(await indexRows()).toEqual(indexAfterRun);
    expect(readManifest(name).undone).toBeUndefined();
  });

  it('leaves the manifest unmarked when marking fails, and a rerun marks it', async () => {
    const { name, file } = await applied();
    mocks.failWrite = /\.manifest\.json\.tmp$/;

    await expect(undoHistory(sql, file, { apply: true })).rejects.toThrow(
      /not marked undone/,
    );
    expect(readManifest(name).undone).toBeUndefined();

    mocks.failWrite = null;
    const report = await undoHistory(sql, file, { apply: true });
    expect(report.etf).toMatchObject({ restored: 0, removed: 0 });
    expect(readManifest(name).undone).toBe(true);
  });

  it('undoes a run that never committed: the day is put back the same', async () => {
    const { etf, index, name, file } = await applied();
    // Make the manifest read as a run that died before its commit.
    writeFileSync(
      file,
      `${JSON.stringify({ ...readManifest(name), committed: false })}\n`,
    );

    const undone = await runUndo(sql, file, { apply: true });

    expect(undone.exitCode).toBe(0);
    expect(text(undone)).toContain('undo of a not committed h5 run');
    expect(await etfState()).toEqual(etf);
    expect(await indexRows()).toEqual(index);
  });

  describe('refuses a manifest whose H5 fields do not hold up, before any write', () => {
    type Doc = Record<string, unknown>;
    const cases: [string, (doc: Doc, file: string) => Doc | void, RegExp][] = [
      [
        'an etfTicker that is not the symbol’s ETF',
        (doc) => ({ ...doc, etfTicker: 'QQQ' }),
        /etfTicker "QQQ" is not SPY, the ETF of SPX/,
      ],
      [
        'no etfTicker',
        (doc) =>
          Object.fromEntries(
            Object.entries(doc).filter(([key]) => key !== 'etfTicker'),
          ),
        /etfTicker undefined is not SPY/,
      ],
      [
        'no etfBackup',
        (doc) => ({ ...doc, etfBackup: '' }),
        /has no etfBackup/,
      ],
      [
        'an etfBackup file that is not there',
        (doc) => ({ ...doc, etfBackup: '/nowhere/etf.jsonl' }),
        /ENOENT/,
      ],
      [
        'an etfInsertedMinutes that is not a list of times',
        (doc) => ({ ...doc, etfInsertedMinutes: 'x' }),
        /has no etfInsertedMinutes list/,
      ],
      [
        'an inserted minute that is not a time',
        (doc) => ({ ...doc, etfInsertedMinutes: ['soon'] }),
        /etfInsertedMinutes "soon" is not a time/,
      ],
      [
        'an inserted minute on another day',
        (doc) => ({ ...doc, etfInsertedMinutes: [isoAt(DAY2, 5)] }),
        /etfInsertedMinutes .* is not on 2026-10-13/,
      ],
    ];

    it.each(cases)('%s', async (_name, change, message) => {
      const { name, file } = await applied();
      const afterRun = await etfState();
      const indexAfterRun = await indexRows();
      const doc = readManifest(name);
      writeFileSync(file, JSON.stringify(change(doc, file) ?? doc));

      for (const apply of [false, true]) {
        await expect(undoHistory(sql, file, { apply })).rejects.toThrow(
          message,
        );
      }
      expect(await etfState()).toEqual(afterRun);
      expect(await indexRows()).toEqual(indexAfterRun);
    });

    it.each([
      [
        'a row of another ticker',
        (rows: Record<string, string | null>[]) =>
          rows.map((r, k) => (k === 0 ? { ...r, ticker: 'QQQ' } : r)),
        /ticker "QQQ", not SPY/,
      ],
      [
        'a row on another day',
        (rows: Record<string, string | null>[]) =>
          rows.map((r, k) =>
            k === 0 ? { ...r, timestamp: isoAt(DAY2, 1) } : r,
          ),
        /is not on 2026-10-13/,
      ],
      [
        'a minute twice',
        (rows: Record<string, string | null>[]) => [
          ...rows,
          rows[0] as Record<string, string | null>,
        ],
        /twice/,
      ],
      [
        'a row that is also a minute the run inserted',
        (rows: Record<string, string | null>[]) =>
          rows.map((r, k) =>
            k === 0 ? { ...r, timestamp: isoAt(DAY, 300) } : r,
          ),
        /both backed up and inserted/,
      ],
      [
        'a line that is not a backup row',
        (rows: Record<string, string | null>[]) => [
          ...rows,
          { nope: 'x' } as unknown as Record<string, string | null>,
        ],
        /is malformed/,
      ],
    ])('an ETF backup holding %s', async (_name, change, message) => {
      const { name, file } = await applied();
      const afterRun = await etfState();
      const indexAfterRun = await indexRows();
      const etfBackup = readManifest(name).etfBackup as string;
      writeFileSync(
        etfBackup,
        `${change(readJsonl(etfBackup))
          .map((r) => JSON.stringify(r))
          .join('\n')}\n`,
      );

      for (const apply of [false, true]) {
        await expect(undoHistory(sql, file, { apply })).rejects.toThrow(
          message,
        );
      }
      expect(await etfState()).toEqual(afterRun);
      expect(await indexRows()).toEqual(indexAfterRun);
    });
  });
});
