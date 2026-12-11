// @vitest-environment node

/**
 * H4 of the index-candle history tools (index-candle-clip.ts): the pre-switch
 * index bars that were mapped from ETF bars by a fitted ratio (`source =
 * 'etf_fit'`) have wicks that reach past the day's official high or low. H4
 * clips them to Schwab's daily range, written as `history-h4` under
 * `CLIP_FENCE`. `clipDay` is the pure rule; `h4Days` lists the days; `runH4`
 * reads each day, clips, backs up, writes and commits.
 *
 * The statements run in pglite (real Postgres in WASM) on index_candles_1m and
 * its revision log as the real migrations (#52, #54, #112-#114, #216) build
 * them, so the fence, the log and the unique key are real. The session time
 * zone is not New York's, so no read can lean on it.
 *
 * Mocked at the module boundary: `node:child_process` (the main checkout's
 * folder is found without git: `spawnSync` answers with a temp folder's
 * `.git`), the Neon retry wrapper (a passthrough), `@upstash/redis` (a client
 * with nothing on it: its only user is the mocked token read), the Schwab
 * token (`getSchwabAccessToken`) and Schwab's daily candles
 * (`fetchSchwabDailyCandles`), the rest of both modules real, and
 * `node:fs/promises`, real except where a test asks a write to go wrong (the
 * only way to make a backup or a commit fail). Files go to a temp folder per
 * test. No Schwab, Redis or Neon call is real.
 *
 * The default clock is a Saturday, where neither guard applies. The session of
 * every test day is EDT (13:30Z-19:59Z, 08:30-14:59 CT). A seeded day is 390
 * etf_fit bars: open 6020, high 6021, low 6019, close 6020.5, well inside
 * Schwab's mocked range 6000-6050, with the bars a test names changed.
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
  getSchwabAccessToken: vi.fn(),
  fetchSchwabDailyCandles: vi.fn(),
  // A write to refuse, by path. Null: none.
  failWrite: null as RegExp | null,
  // Called with the path before every write: lets a test see the order.
  onWrite: null as ((file: string) => void) | null,
  // Called with the symbol and the range before Schwab answers: lets a test move the clock.
  onSchwab: null as ((symbol: string) => void) | null,
}));

vi.mock('node:child_process', () => ({ spawnSync: mocks.spawnSync }));

vi.mock('../../api/_lib/db.js', () => ({
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('@upstash/redis', () => ({ Redis: class {} }));

vi.mock('./schwab-local.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./schwab-local.mjs')>();
  return { ...actual, getSchwabAccessToken: mocks.getSchwabAccessToken };
});

vi.mock('./candles-backfill.mjs', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./candles-backfill.mjs')>();
  return { ...actual, fetchSchwabDailyCandles: mocks.fetchSchwabDailyCandles };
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

import type { StoredBar } from '../../api/_lib/index-bar-rules.js';
import { LIVE_WRITER } from '../../api/_lib/index-candles-write.js';
import { clipDay, h4Days, runH4 } from './index-candle-clip.js';
import {
  changedDays,
  changedDaysLines,
  runUndo,
  undoHistory,
} from './index-candle-history.js';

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
const DAY = '2026-09-15'; // Tuesday, EDT
const DAY2 = '2026-09-16'; // Wednesday
const DAY3 = '2026-09-17'; // Thursday
const FLOOR = '2026-12-09';
const TOKEN = 'schwab-access-token-0123456789abcdef';
const CLIENT_SECRET = 'schwab-client-secret-value';

/** Schwab's daily range in every test unless it says otherwise. */
const RANGE = { high: 6050, low: 6000 };

interface Candle {
  close: number;
  high: number | null;
  low: number | null;
}

/** What `fetchSchwabDailyCandles` answers: the ET date to the day's candle. */
let candles: Map<string, Candle>;

const candle = (over: Partial<Candle> = {}): Candle => ({
  close: 6020,
  ...RANGE,
  ...over,
});

const at = (iso: string): void => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
};

beforeEach(async () => {
  await pg.query(
    'TRUNCATE index_candles_1m, index_candles_1m_revisions RESTART IDENTITY',
  );
  await setFloor(FLOOR);
  tmp = mkdtempSync(path.join(tmpdir(), 'index-candle-clip-'));
  // `git rev-parse --git-common-dir` from a worktree names the main checkout's
  // .git: here, the temp folder's.
  mocks.spawnSync.mockReset().mockReturnValue({
    status: 0,
    stdout: `${path.join(tmp, '.git')}\n`,
    stderr: '',
  });
  mocks.failWrite = null;
  mocks.onWrite = null;
  mocks.onSchwab = null;
  at(SATURDAY);
  for (const name of SETTINGS) savedEnv[name] = process.env[name];
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token-value';
  process.env.SCHWAB_CLIENT_ID = 'client-id';
  process.env.SCHWAB_CLIENT_SECRET = CLIENT_SECRET;
  candles = new Map([DAY, DAY2, DAY3].map((d) => [d, candle()]));
  mocks.getSchwabAccessToken.mockReset().mockResolvedValue(TOKEN);
  mocks.fetchSchwabDailyCandles
    .mockReset()
    .mockImplementation(async (_token: string, symbol: string) => {
      mocks.onSchwab?.(symbol);
      return candles;
    });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const name of SETTINGS) {
    const value = savedEnv[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await pg.query(
    'ALTER TABLE index_candles_1m DROP CONSTRAINT IF EXISTS reject_high',
  );
  rmSync(tmp, { recursive: true, force: true });
});

// ── Fixtures ───────────────────────────────────────────────

const repairDir = (): string =>
  path.join(tmp, 'docs', 'tmp', 'spx-candle-repair');
const historyDir = (): string => path.join(repairDir(), 'history');

const openZ = (day: string): string => `${day}T13:30:00.000Z`;
const isoAt = (day: string, i: number): string =>
  new Date(Date.parse(openZ(day)) + i * MIN).toISOString();

interface BarSpec {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string | null;
  market_time: string;
}

/** Minute `i` of a seeded day: a quiet etf_fit bar well inside the range. */
const quietBar = (i: number): BarSpec => ({
  open: 6020,
  high: 6021,
  low: 6019,
  close: 6020.5,
  volume: 1000 + i,
  source: 'etf_fit',
  market_time: 'r',
});

async function insertBars(
  symbol: string,
  day: string,
  bars: ReadonlyArray<BarSpec & { ts: string }>,
  createdAt = '2026-05-03T23:30:00Z',
): Promise<void> {
  await pg.query(
    `INSERT INTO index_candles_1m
       (symbol, date, timestamp, open, high, low, close, volume, market_time,
        source, created_at)
     SELECT $1::text, $2::date, b.ts::timestamptz, b.open, b.high, b.low,
            b.close, b.volume, b.market_time, b.source, $4::timestamptz
     FROM jsonb_to_recordset($3::jsonb) AS b(
       ts text, open numeric, high numeric, low numeric, close numeric,
       volume bigint, market_time text, source text)`,
    [symbol, day, JSON.stringify(bars), createdAt],
  );
}

/** Store a day of `count` regular bars, the bars of `over` (by minute) changed. */
async function seedDay(
  day = DAY,
  over: Record<number, Partial<BarSpec>> = {},
  {
    symbol = 'SPX',
    source = 'etf_fit',
    count = 390,
  }: { symbol?: string; source?: string | null; count?: number } = {},
): Promise<void> {
  await insertBars(
    symbol,
    day,
    Array.from({ length: count }, (_, i) => ({
      ts: isoAt(day, i),
      ...quietBar(i),
      source,
      ...over[i],
    })),
  );
}

/**
 * The day the main scenario runs on. Minutes 10 and 20 have a high wick past
 * 6050, 30 a low wick under 6000, 40 both; 50 is a body above the range (a
 * fault); 60, 70 and 80 are a schwab, an etf_live and a NULL-source bar with
 * wicks past the range, which H4 must not touch.
 */
const MIXED: Record<number, Partial<BarSpec>> = {
  10: { high: 6052.5 },
  20: { high: 6051 },
  30: { low: 5998 },
  40: { high: 6053, low: 5997 },
  50: { open: 6055, high: 6056, low: 6054, close: 6054.5 },
  60: { source: 'schwab', high: 6099 },
  70: { source: 'etf_live', high: 6099 },
  80: { source: null, low: 5900 },
};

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

/** The stored bar at minute `i` of `day`. */
async function bar(i: number, day = DAY, symbol = 'SPX'): Promise<StoredRow> {
  const found = (await stored(day, symbol)).find((r) => r.i === i);
  if (found === undefined) throw new Error(`no stored bar at minute ${i}`);
  return found;
}

async function revisions(writer: string) {
  const { rows } = await pg.query<{
    timestamp: string;
    high: number;
    low: number;
    source: string | null;
  }>(
    `SELECT to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS timestamp,
            high::float8 AS high, low::float8 AS low, source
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

const RUN_DEFAULTS = { symbol: 'SPX', date: DAY as string | null, apply: true };

/** The options of a `runH4` call. */
const run = (
  over: Partial<{
    symbol: Symbol2;
    date: string | null;
    apply: boolean;
    emit: (lines: readonly string[]) => void;
  }> = {},
) => ({ ...RUN_DEFAULTS, ...over }) as Parameters<typeof runH4>[1];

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

// ── clipDay ────────────────────────────────────────────────

describe('clipDay', () => {
  const T0 = Date.parse('2026-09-15T13:30:00.000Z');
  const DAY_RANGE = { high: 7000, low: 6900 };

  /** A stored etf_fit bar well inside DAY_RANGE, with `over` changed. */
  const row = (over: Partial<StoredBar> = {}): StoredBar => ({
    ts: T0,
    open: 6950,
    high: 6951,
    low: 6949,
    close: 6950.5,
    volume: 100,
    source: 'etf_fit',
    ...over,
  });

  it('clips a high wick above the day high', () => {
    const out = clipDay([row({ high: 7002.5 })], DAY_RANGE);

    expect(out.rows).toEqual([row({ high: 7000 })]);
    expect(out.clipped).toBe(1);
    expect(out.faults).toEqual([]);
  });

  it('clips a low wick below the day low', () => {
    const out = clipDay([row({ low: 6897.25 })], DAY_RANGE);

    expect(out.rows).toEqual([row({ low: 6900 })]);
    expect(out.clipped).toBe(1);
    expect(out.faults).toEqual([]);
  });

  it('counts a row once when both its wicks are clipped, and leaves a bar inside the range as it is', () => {
    const quiet = row({ ts: T0 + MIN });
    const out = clipDay([row({ high: 7003, low: 6895 }), quiet], DAY_RANGE);

    expect(out.rows).toEqual([row({ high: 7000, low: 6900 }), quiet]);
    expect(out.clipped).toBe(1);
  });

  it('reports a body above the day high as a fault and leaves it', () => {
    const above = row({ open: 7005, high: 7007, low: 7004, close: 7006 });

    const out = clipDay([above], DAY_RANGE);

    expect(out.rows).toEqual([above]);
    expect(out.clipped).toBe(0);
    expect(out.faults).toEqual([{ minute: T0, side: 'high' }]);
  });

  it('reports a body below the day low as a fault and leaves it, both wicks as they are', () => {
    const below = row({ open: 6893, high: 6895, low: 6880, close: 6894 });

    const out = clipDay([below], DAY_RANGE);

    expect(out.rows).toEqual([below]);
    expect(out.clipped).toBe(0);
    expect(out.faults).toEqual([{ minute: T0, side: 'low' }]);
  });

  it('reports both sides for a body that is above the range at one end and below it at the other', () => {
    const wide = row({ open: 7010, high: 7011, low: 6890, close: 6890 });

    const out = clipDay([wide], DAY_RANGE);

    expect(out.rows).toEqual([wide]);
    expect(out.faults).toEqual([
      { minute: T0, side: 'high' },
      { minute: T0, side: 'low' },
    ]);
  });

  // 0.01 pt is inside, whichever way the float arithmetic rounds it: for the
  // pair 7000 and 7000.01 the difference is 0.0100000000002 in doubles, and for
  // 1000.06 and 1000.07 the sum 1000.06 + 0.01 falls under 1000.07.
  it.each([
    [7000, 7000.01],
    [6999.97, 6999.98],
    [1000.06, 1000.07],
    [7000, 7000.008],
  ])(
    'treats a body within 0.01 pt as inside (day high %f, body at %f), so the bar is clipped, not a fault',
    (high, bodyAt) => {
      const out = clipDay(
        [
          row({
            open: bodyAt,
            close: high - 5,
            high: bodyAt + 3,
            low: high - 50,
          }),
        ],
        { high, low: high - 100 },
      );

      expect(out.faults).toEqual([]);
      expect(out.clipped).toBe(1);
      // The wick stops at the body, which is 0.01 over the day high.
      expect(out.rows[0]?.high).toBe(bodyAt);
    },
  );

  it.each([
    [6900, 6899.99],
    [6000.01, 6000],
    [1000.07, 1000.06],
    [6900, 6899.992],
  ])(
    'treats a body within 0.01 pt of the day low as inside (day low %f, body at %f), so the bar is clipped, not a fault',
    (low, bodyAt) => {
      const out = clipDay(
        [
          row({
            open: low + 5,
            close: bodyAt,
            high: low + 50,
            low: bodyAt - 3,
          }),
        ],
        { high: low + 100, low },
      );

      expect(out.faults).toEqual([]);
      expect(out.clipped).toBe(1);
      expect(out.rows[0]?.low).toBe(bodyAt);
    },
  );

  it('treats a body more than 0.01 pt outside as a fault', () => {
    const out = clipDay(
      [
        row({ ts: T0, open: 7000.02, high: 7003 }),
        row({ ts: T0 + MIN, open: 7000.0101, high: 7003 }),
        row({ ts: T0 + 2 * MIN, close: 6899.98, low: 6890 }),
      ],
      DAY_RANGE,
    );

    expect(out.clipped).toBe(0);
    expect(out.faults).toEqual([
      { minute: T0, side: 'high' },
      { minute: T0 + MIN, side: 'high' },
      { minute: T0 + 2 * MIN, side: 'low' },
    ]);
  });

  it('never clips a wick inside the body', () => {
    // The body reaches 7000.008 and 6999.90: the high wick stops at the open.
    const out = clipDay(
      [row({ open: 7000.008, high: 7001.5, low: 6990, close: 6999.9 })],
      { high: 7000, low: 6900 },
    );

    expect(out.rows[0]?.high).toBe(7000.008);
    expect(out.rows[0]?.low).toBe(6990);
    expect(out.faults).toEqual([]);
  });

  it('never clips a low wick inside the body', () => {
    const out = clipDay(
      [row({ open: 6899.992, high: 6910, low: 6890, close: 6901 })],
      { high: 7000, low: 6900 },
    );

    expect(out.rows[0]?.low).toBe(6899.992);
    expect(out.rows[0]?.high).toBe(6910);
  });

  it('does not count a wick that is exactly at the range as clipped', () => {
    const out = clipDay([row({ high: 7000, low: 6900 })], DAY_RANGE);

    expect(out.rows).toEqual([row({ high: 7000, low: 6900 })]);
    expect(out.clipped).toBe(0);
  });

  it('clips only etf_fit bars: a schwab, etf_live or NULL-source bar comes back as it was, with no fault', () => {
    const others = [
      row({ ts: T0, source: 'schwab', high: 7050, low: 6850 }),
      row({ ts: T0 + MIN, source: 'etf_live', open: 7050, close: 7051 }),
      row({ ts: T0 + 2 * MIN, source: null, high: 7050, low: 6850 }),
    ];

    const out = clipDay(others, DAY_RANGE);

    expect(out.rows).toEqual(others);
    expect(out.clipped).toBe(0);
    expect(out.faults).toEqual([]);
  });

  it('keeps the order and the length, mixes sources, and does not change the rows it is given', () => {
    const input = [
      row({ ts: T0, high: 7002 }),
      row({ ts: T0 + MIN, source: 'schwab', high: 7002 }),
      row({ ts: T0 + 2 * MIN, low: 6890 }),
    ];
    const copy = structuredClone(input);

    const out = clipDay(input, DAY_RANGE);

    expect(input).toEqual(copy);
    expect(out.rows.map((r) => r.ts)).toEqual([T0, T0 + MIN, T0 + 2 * MIN]);
    expect(out.rows.map((r) => [r.high, r.low])).toEqual([
      [7000, 6949],
      [7002, 6949],
      [6951, 6900],
    ]);
    expect(out.clipped).toBe(2);
  });

  it('leaves open, close, volume and source of a clipped bar as they were', () => {
    const out = clipDay([row({ high: 7002, volume: 42 })], DAY_RANGE);

    expect(out.rows[0]).toMatchObject({
      open: 6950,
      close: 6950.5,
      volume: 42,
      source: 'etf_fit',
      ts: T0,
    });
  });

  it('answers an empty day with nothing', () => {
    expect(clipDay([], DAY_RANGE)).toEqual({
      rows: [],
      clipped: 0,
      faults: [],
    });
  });

  it.each([
    ['a high that is not a number', { high: Number.NaN, low: 6900 }],
    ['a low that is infinite', { high: 7000, low: Number.NEGATIVE_INFINITY }],
    ['a low over the high', { high: 6900, low: 7000 }],
  ])(
    'throws, writing nothing, for %s: the range would turn every wick to NaN',
    (_name, range) => {
      expect(() => clipDay([row({ high: 7002 })], range)).toThrow(
        /day range .* is not usable/,
      );
    },
  );

  it.each(['open', 'high', 'low', 'close'] as const)(
    'throws, naming the minute, for an etf_fit bar whose %s is not a number',
    (field) => {
      expect(() => clipDay([row({ [field]: Number.NaN })], DAY_RANGE)).toThrow(
        /2026-09-15T13:30:00.000Z .* is not a number/,
      );
    },
  );
});

// ── h4Days ─────────────────────────────────────────────────

describe('h4Days', () => {
  it('lists the dates with an etf_fit regular row before the floor, oldest first', async () => {
    await seedDay(DAY2, {}, { count: 3 });
    await seedDay(DAY, {}, { count: 3 });

    expect(await h4Days(sql, { symbol: 'SPX', floor: FLOOR })).toEqual([
      DAY,
      DAY2,
    ]);
  });

  it('leaves out a day that holds no etf_fit regular row, the other symbol, and the floor and later', async () => {
    await seedDay(DAY, {}, { count: 3, source: 'schwab' });
    await seedDay(DAY2, {}, { count: 3, source: 'etf_live' });
    await seedDay(DAY3, {}, { count: 3, source: null });
    await seedDay('2026-09-18', {}, { count: 3, symbol: 'NDX' });
    await seedDay('2026-12-08', {}, { count: 3 });
    await seedDay(FLOOR, {}, { count: 3 });
    await seedDay('2026-12-10', {}, { count: 3 });
    await insertBars('SPX', '2026-09-21', [
      {
        ts: '2026-09-21T13:00:00.000Z',
        ...quietBar(0),
        market_time: 'pr',
      },
    ]);

    expect(await h4Days(sql, { symbol: 'SPX', floor: FLOOR })).toEqual([
      '2026-12-08',
    ]);
    expect(await h4Days(sql, { symbol: 'NDX', floor: FLOOR })).toEqual([
      '2026-09-18',
    ]);
  });

  it('lists a day once however many etf_fit rows it holds, and one of mixed sources', async () => {
    await seedDay(DAY, { 1: { source: 'schwab' } }, { count: 5 });

    expect(await h4Days(sql, { symbol: 'SPX', floor: FLOOR })).toEqual([DAY]);
  });
});

// ── runH4: a dry run ───────────────────────────────────────

describe('runH4 dry run', () => {
  it('prints, per day, the clips, the official range, the faults and two sample bars before and after in CT, and writes nothing', async () => {
    await seedDay(DAY, MIXED);
    const before = await stored();
    const left = await footprint();

    const out = await runH4(sql, run({ apply: false }));

    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      "SPX 2026-09-15: would clip 4 row(s) (3 high(s) and 2 low(s) clipped; Schwab's range 6000-6050; 1 fault(s))",
      '  sample 08:40 CT: high 6052.5 -> 6050, low 6019 -> 6019 (open 6020, close 6020.5)',
      '  sample 09:10 CT: high 6053 -> 6050, low 5997 -> 6000 (open 6020, close 6020.5)',
      '  fault 09:20 CT: body above the day high 6050 (open 6055, close 6054.5), bar left as it is',
      'SPX h4 2026-09-15 to 2026-09-15: 1 day(s): 1 would write, 0 unchanged, 0 skipped, 0 failed',
      '  rows that would be written: 4 (3 high(s) and 2 low(s) clipped); faults: 1',
      'DRY RUN: nothing written. Re-run with --apply to write.',
    ]);
    expect(await stored()).toEqual(before);
    expect(await footprint()).toEqual(left);
    expect(manifests()).toEqual([]);
  });

  it('picks the two bars clipped furthest as the samples, in time order, and prints no sample for a third', async () => {
    // Clip distances: minute 5 is 8, minute 15 is 3, minute 25 is 1, minute 35 is 5.
    await seedDay(DAY, {
      5: { high: 6058 },
      15: { low: 5997 },
      25: { high: 6051 },
      35: { low: 5995 },
    });

    const out = await runH4(sql, run({ apply: false }));

    const samples = out.lines.filter((l) => l.startsWith('  sample'));
    expect(samples).toEqual([
      '  sample 08:35 CT: high 6058 -> 6050, low 6019 -> 6019 (open 6020, close 6020.5)',
      '  sample 09:05 CT: high 6021 -> 6021, low 5995 -> 6000 (open 6020, close 6020.5)',
    ]);
  });

  it('gets the official range with one token and one Schwab call for the whole run, for the symbol asked for, and never prints the token', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);

    const out = await runH4(sql, run({ date: null, apply: false }));

    expect(out.exitCode).toBe(0);
    expect(mocks.getSchwabAccessToken).toHaveBeenCalledTimes(1);
    expect(mocks.getSchwabAccessToken.mock.calls[0]?.[1]).toEqual({
      clientId: 'client-id',
      clientSecret: CLIENT_SECRET,
    });
    expect(mocks.fetchSchwabDailyCandles).toHaveBeenCalledTimes(1);
    expect(mocks.fetchSchwabDailyCandles.mock.calls[0]).toEqual([
      TOKEN,
      '$SPX',
      DAY,
      DAY2,
    ]);
    expect(text(out)).toContain(
      'SPX h4 2026-09-15 to 2026-09-16: 2 day(s): 2 would write',
    );
    expect(text(out)).not.toContain(TOKEN);
    expect(text(out)).not.toContain(CLIENT_SECRET);
  });

  it('runs one day with --date, asking Schwab for that day alone', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);

    const out = await runH4(sql, run({ apply: false }));

    expect(text(out)).toContain('SPX h4 2026-09-15 to 2026-09-15: 1 day(s)');
    expect(text(out)).not.toContain('2026-09-16');
    expect(mocks.fetchSchwabDailyCandles.mock.calls[0]?.slice(2)).toEqual([
      DAY,
      DAY,
    ]);
  });

  it('prints a price to four places without trailing zeros', async () => {
    await seedDay(DAY, { 3: { high: 6050.123456 } });
    candles.set(DAY, candle({ high: 6050.1 }));

    const out = await runH4(sql, run({ apply: false }));

    expect(text(out)).toContain('high 6050.1235 -> 6050.1');
    expect(text(out)).toContain("Schwab's range 6000-6050.1");
  });
});

// ── runH4 --apply: what it writes ──────────────────────────

describe('runH4 --apply', () => {
  it('writes only changed etf_fit rows, logged as history-h4, each clipped to the range with open, close and volume as they were', async () => {
    await seedDay(DAY, MIXED);
    const before = await stored();

    const out = await runH4(sql, run());

    expect(out.exitCode).toBe(0);
    const after = await stored();
    for (const row of after) {
      const was = before.find((b) => b.i === row.i);
      const changed = [10, 20, 30, 40].includes(row.i);
      if (!changed) {
        expect(row).toEqual(was);
        continue;
      }
      expect(row.open).toBe(was?.open);
      expect(row.close).toBe(was?.close);
      expect(row.volume).toBe(was?.volume);
      expect(row.source).toBe('etf_fit');
      expect(row.id).toBe(was?.id);
      expect(row.created_at).toBe(was?.created_at);
    }
    expect((await bar(10)).high).toBe(6050);
    expect((await bar(20)).high).toBe(6050);
    expect((await bar(30)).low).toBe(6000);
    expect(await bar(40)).toMatchObject({ high: 6050, low: 6000 });
    const log = await revisions('history-h4');
    expect(log.map((r) => r.timestamp)).toEqual(
      [10, 20, 30, 40].map((i) => isoAt(DAY, i)),
    );
    expect(log.every((r) => r.source === 'etf_fit')).toBe(true);
    expect(await revisions('history-h1')).toEqual([]);
    expect(text(out)).toContain(
      "SPX 2026-09-15: wrote 4 row(s) (3 high(s) and 2 low(s) clipped; Schwab's range 6000-6050; 1 fault(s))",
    );
    expect(text(out)).toContain(
      'SPX h4 2026-09-15 to 2026-09-15: 1 day(s): 1 written, 0 unchanged, 0 skipped, 0 failed',
    );
    expect(text(out)).toContain('  rows written: 4; faults: 1');
    expect(text(out)).not.toContain('DRY RUN');
  });

  it('never touches a schwab row, an etf_live row, a NULL-source row or a pre- or post-market row, however far their wicks reach', async () => {
    await seedDay(DAY, MIXED);
    await insertBars('SPX', DAY, [
      {
        ts: `${DAY}T13:00:00.000Z`,
        ...quietBar(0),
        high: 6099,
        market_time: 'pr',
      },
      {
        ts: `${DAY}T20:30:00.000Z`,
        ...quietBar(0),
        low: 5900,
        market_time: 'po',
      },
    ]);
    const kept = (await stored()).filter(
      (r) => [60, 70, 80].includes(r.i) || r.market_time !== 'r',
    );
    expect(kept).toHaveLength(5);

    await runH4(sql, run());

    const after = await stored();
    expect(
      after.filter((r) => [60, 70, 80].includes(r.i) || r.market_time !== 'r'),
    ).toEqual(kept);
    expect((await bar(60)).high).toBe(6099);
    expect((await bar(70)).high).toBe(6099);
    expect((await bar(80)).low).toBe(5900);
    expect(
      (await revisions('history-h4')).map((r) => r.timestamp),
    ).not.toContain(isoAt(DAY, 60));
  });

  it('leaves a body outside the range whole, both wicks, and lists it as a fault', async () => {
    await seedDay(DAY, {
      50: { open: 6055, high: 6056, low: 5990, close: 6054.5 },
    });
    const before = await bar(50);

    const out = await runH4(sql, run());

    expect(await bar(50)).toEqual(before);
    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      "SPX 2026-09-15: nothing to clip (390 etf_fit row(s) checked; Schwab's range 6000-6050; 1 fault(s))",
    );
    expect(text(out)).toContain(
      '  fault 09:20 CT: body above the day high 6050 (open 6055, close 6054.5), bar left as it is',
    );
  });

  it('writes a manifest of kind h4 with the range and the counts, committed after the rows', async () => {
    await seedDay(DAY, MIXED);

    const out = await runH4(sql, run());

    expect(manifests()).toHaveLength(1);
    const name = manifests()[0] as string;
    expect(readManifest(name)).toMatchObject({
      version: 1,
      kind: 'h4',
      symbol: 'SPX',
      date: DAY,
      committed: true,
      dayHigh: 6050,
      dayLow: 6000,
      highsClipped: 3,
      lowsClipped: 2,
      faults: 1,
      insertedMinutes: [],
    });
    expect(readManifest(name).backedUpMinutes).toHaveLength(390);
    expect(text(out)).toContain(`  manifest ${path.join(historyDir(), name)}`);
    // The backup is next to it, one JSON line a backed-up row, source and all.
    const backup = readdirSync(historyDir()).find((n) => n.endsWith('.jsonl'));
    const lines = readFileSync(
      path.join(historyDir(), backup as string),
      'utf8',
    )
      .trim()
      .split('\n');
    expect(lines).toHaveLength(390);
    expect(JSON.parse(lines[10] as string)).toMatchObject({
      high: '6052.5',
      source: 'etf_fit',
    });
  });

  it('backs up, then writes the manifest uncommitted, and only then writes the rows', async () => {
    await seedDay(DAY, MIXED);
    const seen: { files: string[]; manifest: unknown; clipped: number }[] = [];
    const watching = wrapped({
      query: async (statement) => {
        if (!statement.includes('INSERT INTO index_candles_1m')) return;
        const names = existsSync(historyDir()) ? readdirSync(historyDir()) : [];
        const manifestName = names.find((n) => n.endsWith('.manifest.json'));
        seen.push({
          files: names.sort(),
          manifest:
            manifestName === undefined ? null : readManifest(manifestName),
          clipped: (await stored()).filter((r) => r.high === 6050).length,
        });
      },
    });

    await runH4(watching, run());

    expect(seen).toHaveLength(1);
    expect(seen[0]?.files.map((n) => n.replace(/^.*\./, ''))).toEqual([
      'jsonl',
      'json',
    ]);
    expect(seen[0]?.manifest).toMatchObject({ kind: 'h4', committed: false });
    expect(seen[0]?.clipped).toBe(0);
    expect(readManifest(manifests()[0] as string).committed).toBe(true);
  });

  it('writes nothing on a re-run: no backup, no manifest, no log row, and says there is nothing to clip', async () => {
    await seedDay(DAY, MIXED);
    await runH4(sql, run());
    const left = await footprint();
    const before = await stored();

    const out = await runH4(sql, run());

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      "SPX 2026-09-15: nothing to clip (387 etf_fit row(s) checked; Schwab's range 6000-6050; 1 fault(s))",
    );
    expect(text(out)).toContain(
      '1 day(s): 0 written, 1 unchanged, 0 skipped, 0 failed',
    );
    expect(await footprint()).toEqual(left);
    expect(await stored()).toEqual(before);
  });

  it('gives a day with nothing to clip no backup, no manifest and no log row, even in its first run', async () => {
    await seedDay(DAY);
    const left = await footprint();

    const out = await runH4(sql, run());

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain(
      "SPX 2026-09-15: nothing to clip (390 etf_fit row(s) checked; Schwab's range 6000-6050; 0 fault(s))",
    );
    expect(manifests()).toEqual([]);
    expect(await footprint()).toEqual(left);
  });

  // The fence keeps any row that is no longer `etf_fit`, whatever the other writer made it.
  it.each(['schwab', 'etf_live'])(
    'counts what the write says it wrote, and the plan as well when they differ, without failing the day (a row another writer made %s)',
    async (made) => {
      await seedDay(DAY, MIXED);
      // Between the read and the write another writer changes the source of
      // minutes 10 and 20: the fence keeps them, so 2 of the 4 planned rows land.
      let raced = false;
      const racing = wrapped({
        query: async (statement) => {
          if (!raced && statement.includes('INSERT INTO index_candles_1m')) {
            raced = true;
            await pg.query(
              `UPDATE index_candles_1m SET source = $2
               WHERE symbol = 'SPX' AND timestamp = ANY($1::timestamptz[])`,
              [[isoAt(DAY, 10), isoAt(DAY, 20)], made],
            );
          }
        },
      });

      const out = await runH4(racing, run());

      expect(raced).toBe(true);
      expect(out.exitCode).toBe(0);
      expect((await bar(10)).high).toBe(6052.5);
      expect((await bar(30)).low).toBe(6000);
      expect(await revisions('history-h4')).toHaveLength(2);
      expect(text(out)).toContain(
        'SPX 2026-09-15: wrote 2 row(s), the plan had 4',
      );
      expect(text(out)).toContain('  rows written: 2; faults: 1');
      expect(text(out)).toContain(
        '1 written, 0 unchanged, 0 skipped, 0 failed',
      );
      // The summary does not pass the day off as complete: it says how far
      // short, and why in h4's own words (the fence keeps any row that is no
      // longer etf_fit, not only a schwab one).
      expect(out.lines.slice(-3)).toEqual([
        'SPX h4 2026-09-15 to 2026-09-15: 1 day(s): 1 written, 0 unchanged, 0 skipped, 0 failed',
        '  rows written: 2; faults: 1',
        '  short of the plan: 2 of 4 planned row(s), in 1 day(s) (a row another writer changed after the day was read, so it is no longer etf_fit, is kept as it is)',
      ]);
    },
  );

  it('says nothing about a shortfall when every planned row landed, or on a dry run', async () => {
    await seedDay(DAY, MIXED);

    const dry = await runH4(sql, run({ apply: false }));
    const applied = await runH4(sql, run());

    expect(text(dry)).not.toContain('short of the plan');
    expect(text(applied)).not.toContain('short of the plan');
  });

  it('clips NDX rows against the $NDX range and leaves SPX alone', async () => {
    await seedDay(DAY, MIXED, { symbol: 'NDX' });
    await seedDay(DAY, MIXED, { symbol: 'SPX' });
    const spx = await stored(DAY, 'SPX');

    const out = await runH4(sql, run({ symbol: 'NDX' }));

    expect(out.exitCode).toBe(0);
    expect(mocks.fetchSchwabDailyCandles.mock.calls[0]?.[1]).toBe('$NDX');
    expect((await bar(10, DAY, 'NDX')).high).toBe(6050);
    expect(await stored(DAY, 'SPX')).toEqual(spx);
    expect(readManifest(manifests()[0] as string)).toMatchObject({
      symbol: 'NDX',
    });
  });

  it('lists the faults capped at five a day, with the rest counted, and totals them in the summary without changing the exit code', async () => {
    const faults: Record<number, Partial<BarSpec>> = {};
    for (let k = 1; k <= 7; k++) {
      faults[k * 10] = { open: 6060, close: 6061, high: 6062, low: 6059 };
    }
    await seedDay(DAY, faults);
    await seedDay(DAY2, { 5: { open: 5990, close: 5991, low: 5989 } });

    const out = await runH4(sql, run({ date: null, apply: false }));

    expect(out.exitCode).toBe(0);
    const listed = out.lines.filter((l) => l.startsWith('  fault'));
    expect(listed).toHaveLength(6);
    expect(listed[0]).toBe(
      '  fault 08:40 CT: body above the day high 6050 (open 6060, close 6061), bar left as it is',
    );
    expect(listed[4]).toContain('fault 09:20 CT');
    expect(text(out)).toContain('  and 2 more fault(s) on 2026-09-15');
    expect(listed.at(-1)).toBe(
      '  fault 08:35 CT: body below the day low 6000 (open 5990, close 5991), bar left as it is',
    );
    expect(text(out)).toContain(
      "SPX 2026-09-15: nothing to clip (390 etf_fit row(s) checked; Schwab's range 6000-6050; 7 fault(s))",
    );
    expect(text(out)).toContain('faults: 8');
  });

  it('can be undone: the undo puts the rows back, the changed-days list has the day, and the undo command takes the h4 manifest', async () => {
    await seedDay(DAY, MIXED);
    const before = await stored();
    await runH4(sql, run());
    expect((await bar(10)).high).toBe(6050);
    const file = path.join(historyDir(), manifests()[0] as string);

    // `changed-days` lists the committed h4 run.
    const listed = await changedDays(historyDir(), ['h1', 'h2', 'h4', 'h5']);
    expect(changedDaysLines(listed, 'SPX')).toEqual(['SPX 2026-09-15 h4']);

    // The undo command: a dry run says what it would do, the apply does it.
    const dry = await runUndo(sql, file, { apply: false });
    expect(dry.exitCode).toBe(0);
    expect(text(dry)).toContain('undo of a committed h4 run (DRY RUN');
    const done = await runUndo(sql, file, { apply: true });
    expect(done.exitCode).toBe(0);
    expect(text(done)).toContain('restored 4 changed rows, removed 0 inserted');

    const after = await stored();
    expect(after).toEqual(before);
    expect(readManifest(manifests()[0] as string).undone).toBe(true);
    expect((await revisions('history-undo')).map((r) => r.timestamp)).toEqual(
      [10, 20, 30, 40].map((i) => isoAt(DAY, i)),
    );
  });

  it('can be undone from a manifest that never committed, and the day shows as uncommitted in changed-days', async () => {
    await seedDay(DAY, MIXED);
    const before = await stored();
    mocks.failWrite = /\.manifest\.json\.tmp$/;
    await runH4(sql, run());
    mocks.failWrite = null;
    const file = path.join(historyDir(), manifests()[0] as string);
    expect((await bar(10)).high).toBe(6050);

    // Its day is on the list, since the run may have written: the note says it never finished.
    const listed = await changedDays(historyDir(), ['h4']);
    expect(listed.days).toEqual(new Map([['SPX', new Map([[DAY, ['h4']]])]]));
    expect(listed.uncommitted).toEqual([
      { file, symbol: 'SPX', date: DAY, kind: 'h4' },
    ]);
    const report = await undoHistory(sql, file, { apply: true });

    expect(report).toMatchObject({ kind: 'h4', restored: 4, removed: 0 });
    expect(await stored()).toEqual(before);
  });
});

// ── runH4: a run that never committed ──────────────────────

describe('runH4, a run killed before its commit', () => {
  /** A first run whose rows land and whose commit cannot be written. Returns its manifest's path. */
  async function strandTheDay(): Promise<string> {
    await seedDay(DAY, MIXED);
    mocks.failWrite = /\.manifest\.json\.tmp$/;
    const first = await runH4(sql, run());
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

      const out = await runH4(sql, run({ apply }));

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain('SPX 2026-09-15: nothing to clip');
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

  it('is clean after the manifest is undone and the day run again, and a third run says nothing to clip', async () => {
    const file = await strandTheDay();
    expect((await runUndo(sql, file, { apply: true })).exitCode).toBe(0);
    at('2026-12-12T16:05:00Z');

    const again = await runH4(sql, run());
    expect(again.exitCode).toBe(0);
    expect(text(again)).toContain('SPX 2026-09-15: wrote 4 row(s)');

    at('2026-12-12T16:10:00Z');
    const third = await runH4(sql, run());
    expect(third.exitCode).toBe(0);
    expect(text(third)).toContain('nothing to clip');
    expect(text(third)).not.toContain('STRANDED');
    expect(manifests()).toHaveLength(2);
  });

  it('does not call the day stranded after a rejected write, a re-run that writes and commits, and a third run', async () => {
    await seedDay(DAY, MIXED);
    await pg.query(
      `ALTER TABLE index_candles_1m ADD CONSTRAINT reject_high
       CHECK (high <> 6050 OR date <> DATE '2026-09-15') NOT VALID`,
    );
    expect((await runH4(sql, run())).exitCode).toBe(1);
    await pg.query('ALTER TABLE index_candles_1m DROP CONSTRAINT reject_high');

    at('2026-12-12T16:05:00Z');
    const second = await runH4(sql, run());
    expect(second.exitCode).toBe(0);
    expect(text(second)).toContain('SPX 2026-09-15: wrote 4 row(s)');

    at('2026-12-12T16:10:00Z');
    const third = await runH4(sql, run());
    expect(third.exitCode).toBe(0);
    expect(text(third)).toContain('nothing to clip');
    expect(text(third)).not.toContain('STRANDED');
    expect(manifests()).toHaveLength(2);
  });

  it('ends with exit 1, not 3, when a guard stops the run after a stranded day: the stop does not hide it', async () => {
    const file = await strandTheDay();
    await seedDay(DAY2, MIXED);
    // Floor reads: before the run, before day 1, before day 2.
    let reads = 0;
    const moving = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)') && ++reads >= 3
          ? Promise.resolve([{ floor: DAY2 }])
          : undefined,
    });

    const out = await runH4(moving, run({ date: null, apply: false }));

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(`undo ${file} --apply`);
    expect(text(out)).toMatch(/Stopped before 2026-09-16: Refusing 2026-09-16/);
  });

  it('does not call a day stranded for the run of another symbol on it', async () => {
    await seedDay(DAY, MIXED, { symbol: 'NDX' });
    await seedDay(DAY, MIXED, { symbol: 'SPX' });
    mocks.failWrite = /\.manifest\.json\.tmp$/;
    expect((await runH4(sql, run({ symbol: 'NDX' }))).exitCode).toBe(1);
    mocks.failWrite = null;
    at('2026-12-12T16:05:00Z');

    // SPX's day is clipped by its own run, which commits: only NDX stands.
    const spx = await runH4(sql, run({ symbol: 'SPX' }));
    expect(spx.exitCode).toBe(0);
    expect(text(spx)).not.toContain('STRANDED');
    at('2026-12-12T16:10:00Z');
    const ndx = await runH4(sql, run({ symbol: 'NDX' }));
    expect(ndx.exitCode).toBe(1);
    expect(text(ndx)).toContain('NDX 2026-09-15: STRANDED');
  });

  it('fails the day, naming the file, when a manifest cannot be read to look for a stranded run', async () => {
    await seedDay(DAY, MIXED);
    expect((await runH4(sql, run())).exitCode).toBe(0);
    writeFileSync(
      path.join(historyDir(), 'torn.manifest.json'),
      '{"version":1,',
    );

    const out = await runH4(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, the manifests could not be read');
    expect(text(out)).toContain('torn.manifest.json is not valid JSON');
    expect(text(out)).toContain('0 unchanged, 0 skipped, 1 failed');
  });
});

describe('runH4, printing as it goes', () => {
  it('hands every line of a finished run to emit once, in the order of the result', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);
    const emitted: string[] = [];

    const out = await runH4(
      sql,
      run({ date: null, emit: (batch) => emitted.push(...batch) }),
    );

    expect(out.exitCode).toBe(0);
    expect(emitted).toEqual(out.lines);
  });

  it('emits the nothing-to-do line of an --all run that finds no day', async () => {
    const emitted: string[] = [];

    const out = await runH4(
      sql,
      run({ date: null, emit: (batch) => emitted.push(...batch) }),
    );

    expect(out.exitCode).toBe(0);
    expect(emitted).toEqual(out.lines);
    expect(emitted).toHaveLength(1);
  });

  it('has printed day 1 when a guard stops the run before day 2, and leaves the stop to the result', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);
    const emitted: string[] = [];
    at('2026-12-09T12:30:00Z');
    mocks.onWrite = (file) => {
      if (file.endsWith('.manifest.json.tmp')) {
        vi.setSystemTime(new Date(WED_MARKET));
      }
    };

    const out = await runH4(
      sql,
      run({ date: null, emit: (batch) => emitted.push(...batch) }),
    );

    expect(out.exitCode).toBe(3);
    expect(emitted.join('\n')).toContain('SPX 2026-09-15: wrote 4 row(s)');
    expect(out.lines.slice(0, emitted.length)).toEqual(emitted);
    expect(emitted.join('\n')).not.toContain('Stopped before');
    expect(out.lines.slice(emitted.length).join('\n')).toContain(
      'Stopped before 2026-09-16',
    );
  });

  it('emits nothing when Schwab cannot be loaded: that failure is the result alone', async () => {
    await seedDay(DAY, MIXED);
    mocks.fetchSchwabDailyCandles.mockRejectedValueOnce(new Error('HTTP 503'));
    const emitted: string[] = [];

    const out = await runH4(
      sql,
      run({ emit: (batch) => emitted.push(...batch) }),
    );

    expect(out.exitCode).toBe(1);
    expect(emitted).toEqual([]);
    expect(text(out)).toContain("Cannot load Schwab's daily range");
  });
});

// ── runH4: days it skips, and Schwab ───────────────────────

describe('runH4, the days it skips and Schwab', () => {
  it.each([
    [
      'no candle for the day',
      (): void => {
        candles.delete(DAY);
      },
      'Schwab sent no $SPX daily candle for 2026-09-15',
    ],
    [
      'a candle with no usable high and low',
      (): void => {
        candles.set(DAY, candle({ high: null, low: null }));
      },
      "Schwab's $SPX daily candle for 2026-09-15 has no usable high and low",
    ],
    [
      'a candle with a high and no low',
      (): void => {
        candles.set(DAY, candle({ high: 6050, low: null }));
      },
      "Schwab's $SPX daily candle for 2026-09-15 has no usable high and low",
    ],
    [
      'a candle with a low and no high',
      (): void => {
        candles.set(DAY, candle({ high: null, low: 6000 }));
      },
      "Schwab's $SPX daily candle for 2026-09-15 has no usable high and low",
    ],
  ])(
    'skips a day with %s, by name, leaves its rows, and ends with exit 1',
    async (_name, arrange, reason) => {
      await seedDay(DAY, MIXED);
      arrange();
      const before = await stored();
      const left = await footprint();

      const out = await runH4(sql, run());

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain(
        `SPX 2026-09-15: SKIPPED, rows left as they are: ${reason}`,
      );
      expect(text(out)).toContain(
        '0 written, 0 unchanged, 1 skipped, 0 failed',
      );
      expect(await stored()).toEqual(before);
      expect(await footprint()).toEqual(left);
    },
  );

  it('goes on to the next day after one is skipped, and ends with exit 1', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);
    candles.delete(DAY);

    const out = await runH4(sql, run({ date: null }));

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPX 2026-09-15: SKIPPED');
    expect(text(out)).toContain('SPX 2026-09-16: wrote 4 row(s)');
    expect((await bar(10, DAY)).high).toBe(6052.5);
    expect((await bar(10, DAY2)).high).toBe(6050);
    expect(text(out)).toContain('1 written, 0 unchanged, 1 skipped, 0 failed');
  });

  it('is exit 1 with nothing written, and never prints the token, when the Schwab call fails', async () => {
    await seedDay(DAY, MIXED);
    mocks.fetchSchwabDailyCandles.mockRejectedValue(
      new Error('Schwab pricehistory $SPX HTTP 503: upstream down'),
    );
    const before = await stored();
    const left = await footprint();

    const out = await runH4(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      "Cannot load Schwab's daily range for $SPX 2026-09-15 to 2026-09-15: Schwab pricehistory $SPX HTTP 503: upstream down",
    );
    expect(text(out)).toContain('Nothing was written.');
    expect(text(out)).not.toContain(TOKEN);
    expect(await stored()).toEqual(before);
    expect(await footprint()).toEqual(left);
  });

  it('is exit 1 with nothing written when the token cannot be had', async () => {
    await seedDay(DAY, MIXED);
    mocks.getSchwabAccessToken.mockRejectedValue(
      new Error('Schwab refresh token expired. Run /api/auth/init'),
    );
    const before = await stored();

    const out = await runH4(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      "Cannot load Schwab's daily range for $SPX 2026-09-15 to 2026-09-15: Schwab refresh token expired",
    );
    expect(mocks.fetchSchwabDailyCandles).not.toHaveBeenCalled();
    expect(await stored()).toEqual(before);
    expect(manifests()).toEqual([]);
  });

  it('is exit 1 and calls Schwab not at all when the Schwab or Redis settings are missing', async () => {
    await seedDay(DAY, MIXED);
    delete process.env.SCHWAB_CLIENT_SECRET;

    const out = await runH4(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain(
      "Cannot load Schwab's daily range: Missing SCHWAB_CLIENT_ID / SCHWAB_CLIENT_SECRET",
    );
    expect(text(out)).toContain('Nothing was written.');
    expect(mocks.getSchwabAccessToken).not.toHaveBeenCalled();
    expect(mocks.fetchSchwabDailyCandles).not.toHaveBeenCalled();
    expect((await stored()).find((r) => r.i === 10)?.high).toBe(6052.5);
  });
});

// ── runH4: failures while writing ──────────────────────────

describe('runH4, failures while writing', () => {
  it('fails the day, writing nothing to the database, when the backup cannot be written', async () => {
    await seedDay(DAY, MIXED);
    const before = await stored();
    mocks.failWrite = /\.jsonl$/;

    const out = await runH4(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, nothing was written: ENOSPC');
    expect(await stored()).toEqual(before);
    expect(await revisions('history-h4')).toEqual([]);
    expect(manifests()).toEqual([]);
  });

  it('fails the day, writing nothing to the database, when the manifest cannot be written', async () => {
    await seedDay(DAY, MIXED);
    const before = await stored();
    mocks.failWrite = /\.manifest\.json$/;

    const out = await runH4(sql, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, nothing was written: ENOSPC');
    expect(await stored()).toEqual(before);
    expect(await revisions('history-h4')).toEqual([]);
  });

  it('leaves the manifest uncommitted and the day failed when the write is rejected, naming the manifest and the undo, and goes on to the next day', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);
    const before = await stored(DAY);
    // Postgres refuses the statement for the first day's rows: none of that
    // day's rows land. The second day's are not refused.
    await pg.query(
      `ALTER TABLE index_candles_1m ADD CONSTRAINT reject_high
       CHECK (high <> 6050 OR date <> DATE '2026-09-15') NOT VALID`,
    );

    const out = await runH4(sql, run({ date: null }));

    expect(out.exitCode).toBe(1);
    expect(await stored(DAY)).toEqual(before);
    expect(await revisions('history-h4')).toHaveLength(4);
    const failedManifest = manifests()
      .map((n) => ({ n, m: readManifest(n) }))
      .find(({ m }) => m.date === DAY);
    expect(failedManifest?.m).toMatchObject({ kind: 'h4', committed: false });
    const file = path.join(historyDir(), failedManifest?.n as string);
    expect(text(out)).toContain('FAILED, the day may be partly written');
    expect(text(out)).toContain('reject_high');
    expect(text(out)).toContain(
      `manifest ${file} is not committed. Undo the day with: undo ${file} --apply`,
    );
    expect(text(out)).toContain('SPX 2026-09-16: wrote 4 row(s)');
    expect(
      manifests()
        .map(readManifest)
        .find((m) => m.date === DAY2),
    ).toMatchObject({ committed: true });
    expect(text(out)).toContain('1 written, 0 unchanged, 0 skipped, 1 failed');
  });

  it('fails the day, naming the manifest, when the commit cannot be written after the rows landed', async () => {
    await seedDay(DAY, MIXED);
    mocks.failWrite = /\.manifest\.json\.tmp$/;

    const out = await runH4(sql, run());

    expect(out.exitCode).toBe(1);
    expect((await bar(10)).high).toBe(6050);
    expect(readManifest(manifests()[0] as string).committed).toBe(false);
    expect(text(out)).toContain(
      'FAILED, the day may be partly written: ENOSPC',
    );
    expect(text(out)).toContain('is not committed. Undo the day with: undo');
  });

  it('fails the day when reading its rows rejects, and writes nothing', async () => {
    await seedDay(DAY, MIXED);
    const before = await stored();
    const failing = wrapped({
      template: (statement) =>
        statement.includes("market_time = 'r'") &&
        statement.includes('FROM index_candles_1m') &&
        statement.includes('ORDER BY timestamp')
          ? Promise.reject(new Error('read refused'))
          : undefined,
    });

    const out = await runH4(failing, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('FAILED, nothing was written: read refused');
    expect(text(out)).toContain('0 written, 0 unchanged, 0 skipped, 1 failed');
    expect(await stored()).toEqual(before);
    expect(manifests()).toEqual([]);
  });

  it('fails the day, writing nothing, when a stored price is not a number', async () => {
    await seedDay(DAY, MIXED);
    const before = await stored();
    const garbled = wrapped({
      template: (statement) =>
        statement.includes("market_time = 'r'") &&
        statement.includes('ORDER BY timestamp') &&
        statement.includes('FROM index_candles_1m') &&
        statement.includes('float8')
          ? Promise.resolve([
              {
                timestamp: isoAt(DAY, 0),
                open: 'NaN',
                high: 6021,
                low: 6019,
                close: 6020,
                volume: 1,
                source: 'etf_fit',
              },
            ])
          : undefined,
    });

    const out = await runH4(garbled, run());

    expect(out.exitCode).toBe(1);
    expect(text(out)).toMatch(/FAILED, nothing was written: .*is not a number/);
    expect(await stored()).toEqual(before);
    expect(manifests()).toEqual([]);
  });
});

// ── runH4: the guards ──────────────────────────────────────

describe('runH4, the guards', () => {
  const noCalls = (): void => {
    expect(mocks.getSchwabAccessToken).not.toHaveBeenCalled();
    expect(mocks.fetchSchwabDailyCandles).not.toHaveBeenCalled();
  };

  it.each([
    ['--apply', true],
    ['a dry run', false],
  ])(
    'refuses to run 08:15-15:30 CT on a weekday, %s too, before it calls Schwab',
    async (_name, apply) => {
      await seedDay(DAY, MIXED);
      at(WED_MARKET);

      const out = await runH4(sql, run({ apply }));

      expect(out.exitCode).toBe(3);
      expect(text(out)).toMatch(/Refusing to run 08:15.15:30 CT on a weekday/);
      expect(text(out)).not.toMatch(/--allow/);
      noCalls();
      expect((await bar(10)).high).toBe(6052.5);
    },
  );

  it.each([
    ['--apply', true],
    ['a dry run', false],
  ])(
    'refuses to run in the Schwab-crons window, %s too: every run calls Schwab',
    async (_name, apply) => {
      await seedDay(DAY, MIXED);
      at(WED_SCHWAB_ONLY);

      const out = await runH4(sql, run({ apply }));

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
    'refuses in %s before it reads the database or runs git: --date, --all and a --date that holds no etf_fit row are all exit 3',
    async (_name, now, refusal) => {
      await seedDay(DAY, MIXED);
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

      for (const date of [DAY, DAY2, FLOOR, null]) {
        for (const apply of [true, false]) {
          const out = await runH4(watching, run({ date, apply }));

          expect(out.exitCode).toBe(3);
          expect(text(out)).toMatch(refusal);
        }
      }
      expect(statements).toEqual([]);
      expect(mocks.spawnSync).not.toHaveBeenCalled();
      noCalls();
    },
  );

  it('runs at 12:59 UTC on a weekday, a minute before the Schwab window opens, outside market hours', async () => {
    await seedDay(DAY, MIXED);
    at('2026-12-09T12:59:00Z'); // 06:59 CT

    const out = await runH4(sql, run({ apply: false }));

    expect(out.exitCode).toBe(0);
    expect(mocks.fetchSchwabDailyCandles).toHaveBeenCalledTimes(1);
  });

  it('refuses a --date on or after the switch floor, and every date when there is no floor, with exit 3 and no Schwab call', async () => {
    await seedDay(DAY, MIXED);
    await pg.query('TRUNCATE index_candles_1m_revisions');
    await setFloor(DAY);

    const late = await runH4(sql, run());

    expect(late.exitCode).toBe(3);
    expect(text(late)).toContain(
      `Refusing ${DAY}: on or after the switch floor ${DAY}`,
    );
    noCalls();

    await pg.query('TRUNCATE index_candles_1m_revisions');
    for (const date of [DAY, null]) {
      const none = await runH4(sql, run({ date }));

      expect(none.exitCode).toBe(3);
      expect(text(none)).toContain('there is no switch floor');
    }
    noCalls();
    expect((await bar(10)).high).toBe(6052.5);
  });

  it('refuses a --date after the floor with exit 3 even when it holds no etf_fit row, and a day earlier than the floor with none with exit 2 and the reason', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, {}, { source: 'schwab', count: 3 });

    const after = await runH4(sql, run({ date: '2026-12-10' }));
    expect(after.exitCode).toBe(3);

    const none = await runH4(sql, run({ date: DAY2 }));
    expect(none.exitCode).toBe(2);
    expect(text(none)).toBe(
      'SPX 2026-09-16 is not a day H4 changes: it holds no etf_fit regular row',
    );

    const empty = await runH4(sql, run({ date: DAY3 }));
    expect(empty.exitCode).toBe(2);
    noCalls();
  });

  it('checks the clock again before the first day: a run that reaches 08:15 CT while Schwab answers stops with every day listed as not run', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);
    at('2026-12-09T12:30:00Z'); // 06:30 CT, Wednesday: before both windows
    mocks.onSchwab = () => vi.setSystemTime(new Date(WED_MARKET));

    const out = await runH4(sql, run({ date: null }));

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('Stopped before 2026-09-15: ');
    expect(text(out)).toMatch(/Stopped before 2026-09-15: .*08:15.15:30 CT/);
    expect(text(out)).toContain('Not run: 2026-09-15, 2026-09-16');
    expect((await bar(10, DAY)).high).toBe(6052.5);
    expect((await bar(10, DAY2)).high).toBe(6052.5);
  });

  it('checks the clock between the days: the day done is kept, the rest listed', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);
    at('2026-12-09T12:30:00Z');
    // Move the clock into market hours once the first day's backup is written.
    mocks.onWrite = (file) => {
      if (file.endsWith('.manifest.json.tmp')) {
        vi.setSystemTime(new Date(WED_MARKET));
      }
    };

    const out = await runH4(sql, run({ date: null }));

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('SPX 2026-09-15: wrote 4 row(s)');
    expect(text(out)).toMatch(/Stopped before 2026-09-16: .*08:15.15:30 CT/);
    expect(text(out)).toContain('Not run: 2026-09-16');
    expect((await bar(10, DAY)).high).toBe(6050);
    expect((await bar(10, DAY2)).high).toBe(6052.5);
  });

  it('does not apply the Schwab window to a day: the run called Schwab once, up front', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);
    at('2026-12-09T12:50:00Z'); // 06:50 CT: before both windows
    mocks.onSchwab = () => vi.setSystemTime(new Date(WED_SCHWAB_ONLY));

    const out = await runH4(sql, run({ date: null }));

    expect(out.exitCode).toBe(0);
    expect(text(out)).toContain('SPX 2026-09-16: wrote 4 row(s)');
    expect(mocks.fetchSchwabDailyCandles).toHaveBeenCalledTimes(1);
  });

  it('reads the switch floor again before each day: a floor that appears mid-run stops it', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);
    // Floor reads: before the run, before day 1, before day 2.
    let reads = 0;
    const moving = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)') && ++reads >= 3
          ? Promise.resolve([{ floor: DAY2 }])
          : undefined,
    });

    const out = await runH4(moving, run({ date: null }));

    expect(out.exitCode).toBe(3);
    expect(text(out)).toContain('SPX 2026-09-15: wrote 4 row(s)');
    expect(text(out)).toMatch(/Stopped before 2026-09-16: Refusing 2026-09-16/);
    expect(text(out)).toContain('Not run: 2026-09-16');
    expect((await bar(10, DAY2)).high).toBe(6052.5);
  });

  it.each([
    [
      'failed',
      (): void => {
        mocks.failWrite = /\.jsonl$/;
      },
      'FAILED, nothing was written',
    ],
    [
      'skipped',
      (): void => {
        candles.delete(DAY);
      },
      'SKIPPED, rows left as they are',
    ],
  ])(
    'ends with exit 1, not 3, when a guard stops the run after a %s day: the stop does not hide it',
    async (_name, arrange, listed) => {
      await seedDay(DAY, MIXED);
      await seedDay(DAY2, MIXED);
      arrange();
      // Floor reads: before the run, before day 1, before day 2.
      let reads = 0;
      const moving = wrapped({
        template: (statement) =>
          statement.includes('MIN(date)') && ++reads >= 3
            ? Promise.resolve([{ floor: DAY2 }])
            : undefined,
      });

      const out = await runH4(moving, run({ date: null }));

      expect(out.exitCode).toBe(1);
      expect(text(out)).toContain(`SPX 2026-09-15: ${listed}`);
      expect(text(out)).toMatch(
        /Stopped before 2026-09-16: Refusing 2026-09-16/,
      );
      expect(text(out)).toContain('Not run: 2026-09-16');
    },
  );

  it('stops with exit 1 and the lines so far when the floor read before a day is rejected', async () => {
    await seedDay(DAY, MIXED);
    await seedDay(DAY2, MIXED);
    let reads = 0;
    const failing = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)') && ++reads >= 3
          ? Promise.reject(new Error('connection reset'))
          : undefined,
    });

    const out = await runH4(failing, run({ date: null }));

    expect(out.exitCode).toBe(1);
    expect(text(out)).toContain('SPX 2026-09-15: wrote 4 row(s)');
    expect(text(out)).toMatch(/ manifest .*\.manifest\.json/);
    expect(text(out)).toContain(
      'Stopped before 2026-09-16: could not read the switch floor: connection reset',
    );
    expect(text(out)).toContain('Not run: 2026-09-16');
    expect((await bar(10, DAY2)).high).toBe(6052.5);
  });

  it('rejects, with nothing done, when the floor cannot be read before the run starts', async () => {
    await seedDay(DAY, MIXED);
    const failing = wrapped({
      template: (statement) =>
        statement.includes('MIN(date)')
          ? Promise.reject(new Error('connection reset'))
          : undefined,
    });

    await expect(runH4(failing, run())).rejects.toThrow('connection reset');
    noCalls();
  });

  it('rejects before the database is read when --apply cannot find the backup folder through git', async () => {
    await seedDay(DAY, MIXED);
    mocks.spawnSync.mockReturnValue({
      status: 128,
      stdout: '',
      stderr: 'fatal: not a git repository',
    });
    const statements: string[] = [];
    const watching = wrapped({
      template: (statement) => {
        statements.push(statement);
        return undefined;
      },
    });

    await expect(runH4(watching, run())).rejects.toThrow();
    expect(statements).toEqual([]);
    noCalls();
  });

  it('needs no git for a dry run: it reads and prints only', async () => {
    await seedDay(DAY, MIXED);
    mocks.spawnSync.mockReturnValue({ status: 128, stdout: '', stderr: '' });

    const out = await runH4(sql, run({ apply: false }));

    expect(out.exitCode).toBe(0);
    expect(mocks.spawnSync).not.toHaveBeenCalled();
  });
});

// ── runH4: which days ──────────────────────────────────────

describe('runH4, which days', () => {
  it('runs --all over exactly the days h4Days lists, oldest first, and asks Schwab for the range once', async () => {
    await seedDay(DAY2, MIXED);
    await seedDay(DAY, MIXED);
    await seedDay(DAY3, MIXED, { source: 'schwab' });

    const out = await runH4(sql, run({ date: null }));

    expect(out.exitCode).toBe(0);
    expect(
      out.lines
        .filter((l) => /^SPX 2026-\d\d-\d\d: /.test(l))
        .map((l) => l.slice(0, 14)),
    ).toEqual(['SPX 2026-09-15', 'SPX 2026-09-16']);
    expect(mocks.fetchSchwabDailyCandles).toHaveBeenCalledTimes(1);
    expect(mocks.fetchSchwabDailyCandles.mock.calls[0]?.slice(2)).toEqual([
      DAY,
      DAY2,
    ]);
    expect(text(out)).toContain(
      'SPX h4 2026-09-15 to 2026-09-16: 2 day(s): 2 written',
    );
  });

  it('says there is nothing to do when --all finds no day, with exit 0 and no Schwab call', async () => {
    const out = await runH4(sql, run({ date: null }));

    expect(out.exitCode).toBe(0);
    expect(out.lines).toEqual([
      'SPX h4: no etf_fit regular row before the switch floor, nothing to do',
    ]);
    expect(mocks.getSchwabAccessToken).not.toHaveBeenCalled();
    expect(mocks.fetchSchwabDailyCandles).not.toHaveBeenCalled();
  });
});
