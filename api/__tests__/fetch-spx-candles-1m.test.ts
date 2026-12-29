// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  cronHealthEvent,
  isCronHealthCall,
  mockRequest,
  mockResponse,
} from './helpers';

// The handler issues ONE tagged-template SELECT (today's stored regular rows
// for both symbols) and writes through the real bulkUpsert, which calls
// `sql.query()` for one chunk. A symbol has at most 390 regular minutes, so a
// write never reaches bulkUpsert's 500-row transaction path.
const mockQuery = vi.fn();
const mockTransaction = vi.fn();
const mockSql = Object.assign(vi.fn(), {
  query: mockQuery,
  transaction: mockTransaction,
});

// withDbRetry runs its function once; a spy over that, so one test can read
// the retries and per-attempt timeout each read and write was given.
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: vi.fn(<T>(fn: () => Promise<T>): Promise<T> => fn()),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    setTag: vi.fn(),
  },
  metrics: {
    increment: vi.fn(),
    cronDeadlineBudget: vi.fn(),
    cronDeadlineMissing: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn(),
}));

// In production the wrappers write each run's state to Upstash (Phase 1c,
// docs/superpowers/specs/2026-12-12-cron-monitor-trim.md), and this file
// stubs production for the check-ins. A null streak tags an event open.
vi.mock('../_lib/cron-state.js', () => ({
  startCronRun: vi.fn(async (): Promise<void> => undefined),
  endCronRun: vi.fn(async (): Promise<number | null> => null),
  countCronFailure: vi.fn(async (): Promise<number | null> => null),
}));

const {
  mockUwFetch,
  mockSchwabFetch,
  mockCronGuard,
  mockWithRetry,
  mockCheckDataQuality,
  mockWait,
  mockAlert,
} = vi.hoisted(() => ({
  mockUwFetch: vi.fn(),
  mockSchwabFetch: vi.fn(),
  mockCronGuard: vi.fn(),
  mockWithRetry: vi.fn((fn: () => unknown) => fn()),
  mockCheckDataQuality: vi.fn(),
  mockWait: vi.fn(),
  mockAlert: vi.fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  uwFetch: mockUwFetch,
  schwabFetch: mockSchwabFetch,
  cronGuard: mockCronGuard,
  checkDataQuality: mockCheckDataQuality,
  withRetry: mockWithRetry,
}));

// The boundary wait resolves at once; withDeadline stays the real one (a spy
// over it), so every call's deadline is live and one test can make it miss.
vi.mock('../_lib/minute-boundary.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/minute-boundary.js')>();
  return {
    ...actual,
    waitForMinuteBoundary: mockWait,
    withDeadline: vi.fn(actual.withDeadline),
  };
});

vi.mock('../_lib/index-candle-alerts.js', () => ({
  alertOncePerSession: mockAlert,
}));

// parsePriceHistory stays the real one (a spy over it), so one test can make
// it throw something other than a SettleFailure.
vi.mock('../_lib/schwab-minute-bars.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/schwab-minute-bars.js')>();
  return { ...actual, parsePriceHistory: vi.fn(actual.parsePriceHistory) };
});

import handler from '../cron/fetch-spx-candles-1m.js';
import { withDbRetry } from '../_lib/db.js';
import { _resetDsnCacheForTest } from '../_lib/cron-instrumentation.js';
import logger from '../_lib/logger.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import { reportCronRun } from '../_lib/axiom.js';
import { DeadlineError, withDeadline } from '../_lib/minute-boundary.js';
import { parsePriceHistory } from '../_lib/schwab-minute-bars.js';
import { LIVE_WRITER } from '../_lib/index-candles-write.js';

const actualBoundary = await vi.importActual<
  typeof import('../_lib/minute-boundary.js')
>('../_lib/minute-boundary.js');
const actualMinuteBars = await vi.importActual<
  typeof import('../_lib/schwab-minute-bars.js')
>('../_lib/schwab-minute-bars.js');

// ── Fixtures ──────────────────────────────────────────────────

const JOB = 'fetch-spx-candles-1m';
const TODAY = '2026-03-24'; // a Tuesday, EDT: 09:30 ET is 13:30Z
const GUARD = { apiKey: 'uwkey', today: TODAY };
const MINUTE = 60_000;
const OPEN_MS = Date.parse('2026-03-24T13:30:00.000Z');
const CLOSE_MS = Date.parse('2026-03-24T20:00:00.000Z');
const SESSION_MINUTES = 390;

/** Regular minute `i` of TODAY (0 = 09:30 ET), as epoch ms and ISO. */
const at = (i: number): number => OPEN_MS + i * MINUTE;
const iso = (i: number): string => new Date(at(i)).toISOString();

// The run's clock after the boundary wait: 09:45:03 ET. Minutes 0-14 (09:30
// to 09:44) have closed; minute 15 is the one the clock is in.
const CLOCK = 15;
const NOW_MS = at(CLOCK) + 3_000;
const WAIT_MS = 14_000;

type IndexSym = '$SPX' | '$NDX';
type Etf = 'SPY' | 'QQQ';
type Stored = 'SPX' | 'NDX';

const ETF_OF = { $SPX: 'SPY', $NDX: 'QQQ' } as const;
const STORED_OF = { $SPX: 'SPX', $NDX: 'NDX' } as const;
// Each index bar is its ETF bar times this, so the reference ratio is exact.
const RATIO = { $SPX: 10, $NDX: 50 } as const;
const ETF_BASE = { SPY: 500, QQQ: 400 } as const;
const VOLUME_BASE = { SPY: 1000, QQQ: 2000 } as const;

/** The ETF's bar for minute `i` (every value a multiple of 0.25: exact). */
function etfBar(etf: Etf, i: number) {
  const base = ETF_BASE[etf] + i;
  return {
    open: base,
    high: base + 0.5,
    low: base - 0.5,
    close: base + 0.25,
    volume: VOLUME_BASE[etf] + i,
  };
}

/** Schwab's bar for minute `i`: the ETF bar times the symbol's ratio. */
function indexBar(symbol: IndexSym, i: number) {
  const e = etfBar(ETF_OF[symbol], i);
  const r = RATIO[symbol];
  return {
    open: e.open * r,
    high: e.high * r,
    low: e.low * r,
    close: e.close * r,
  };
}

/** A `schwabFetch` answer of /pricehistory: minutes `from`..`to`, oldest first. */
function pricehistory(
  symbol: IndexSym,
  from = 0,
  to = CLOCK,
  edit: (i: number) => object = () => ({}),
) {
  const candles = [];
  for (let i = from; i <= to; i++) {
    candles.push({
      ...indexBar(symbol, i),
      volume: 0,
      datetime: at(i),
      ...edit(i),
    });
  }
  return { ok: true as const, data: { symbol, empty: false, candles } };
}

const schwabFail = (code: string, status = 502) => ({
  ok: false as const,
  status,
  error: `[${code}] Schwab failure`,
  code,
});
const LOGGED_OUT = schwabFail('SCHWAB_TOKEN_EXPIRED', 401);

// /quotes prices: ratios that differ from the bars' (10 and 50), so a test
// can tell a quote-ratio fallback bar from a reference one.
const QUOTE = { $SPX: 5170, SPY: 516, $NDX: 20950, QQQ: 418 } as const;

/** A `schwabFetch` answer of /quotes, the index `tradeTime` as given. */
function quotes(tradeTime: unknown = NOW_MS - 2_000) {
  return {
    ok: true as const,
    data: {
      $SPX: { quote: { lastPrice: QUOTE.$SPX, tradeTime } },
      SPY: { quote: { lastPrice: QUOTE.SPY, tradeTime: NOW_MS } },
      $NDX: { quote: { lastPrice: QUOTE.$NDX, tradeTime } },
      QQQ: { quote: { lastPrice: QUOTE.QQQ, tradeTime: NOW_MS } },
    },
  };
}

/** UW's 1-minute candles for minutes `from`..`to`, newest first, as UW sends them. */
function uwCandles(etf: Etf, from = 0, to = CLOCK) {
  const out = [];
  for (let i = to; i >= from; i--) {
    const b = etfBar(etf, i);
    out.push({
      open: b.open.toFixed(2),
      high: b.high.toFixed(2),
      low: b.low.toFixed(2),
      close: b.close.toFixed(2),
      volume: b.volume,
      total_volume: 9_000_000,
      start_time: iso(i),
      end_time: iso(i + 1),
      market_time: i < 0 ? 'pr' : i >= SESSION_MINUTES ? 'po' : 'r',
    });
  }
  return out;
}

/**
 * Stored rows as Neon returns them: TIMESTAMPTZ as a Date, NUMERIC and BIGINT
 * as strings. Values equal the fixture bars, volume the ETF's.
 */
function storedRows(
  symbol: IndexSym,
  from: number,
  to: number,
  source: string | null = 'schwab',
) {
  const rows = [];
  for (let i = from; i <= to; i++) {
    const b = indexBar(symbol, i);
    rows.push({
      symbol: STORED_OF[symbol],
      timestamp: new Date(at(i)),
      open: b.open.toFixed(2),
      high: b.high.toFixed(2),
      low: b.low.toFixed(2),
      close: b.close.toFixed(2),
      volume: String(etfBar(ETF_OF[symbol], i).volume),
      source,
    });
  }
  return rows;
}

type SchwabAnswer =
  | { ok: true; data: unknown }
  | { ok: false; status: number; error: string; code: string };

/**
 * Route `schwabFetch` by path: /quotes, or /pricehistory by its `symbol`. A
 * key left out answers healthily: the day so far, the forming minute
 * included, and a fresh quote.
 */
function schwabReturns(
  by: Partial<Record<IndexSym | 'quotes', SchwabAnswer | Error>> = {},
) {
  mockSchwabFetch.mockImplementation((path: string) => {
    const key = path.startsWith('/quotes')
      ? 'quotes'
      : (new URLSearchParams(path.slice(path.indexOf('?') + 1)).get(
          'symbol',
        ) as IndexSym);
    const answer = by[key] ?? (key === 'quotes' ? quotes() : pricehistory(key));
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  });
}

/** Route `uwFetch` by ETF; a ticker left out gets the day so far. */
function uwReturns(by: Partial<Record<Etf, unknown[] | Error>> = {}) {
  mockUwFetch.mockImplementation((_key: string, path: string) => {
    const etf = /\/stock\/([A-Z]+)\//.exec(path)![1] as Etf;
    const answer = by[etf] ?? uwCandles(etf);
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  });
}

/** Queue the run's one stored-rows read. */
function storedReturns(rows: unknown[]) {
  mockSql.mockResolvedValueOnce(rows);
}

/**
 * One prior-session read's rows as Neon returns them, newest first: TIMESTAMPTZ
 * as a Date, NUMERIC as a string. `count` minutes ending at yesterday's last
 * regular minute, each an ETF close that steps by 0.25 and an index close of
 * that times `ratio`, so every pair has the ratio `ratio` exactly.
 */
function priorSessionRows(count: number, ratio: number) {
  const lastMs = at(SESSION_MINUTES - 1) - 24 * 60 * MINUTE;
  return Array.from({ length: count }, (_, k) => {
    const etfClose = 500 + k * 0.25;
    return {
      timestamp: new Date(lastMs - k * MINUTE),
      index_close: (etfClose * ratio).toFixed(2),
      etf_close: etfClose.toFixed(2),
    };
  });
}

/** The SQL text and bound values of the `n`th tagged-template query (0 = stored rows). */
function sqlCall(n: number) {
  const [strings, ...values] = mockSql.mock.calls[n]!;
  return { text: (strings as readonly string[]).join('?'), values };
}

/** One logged row per row written: bulkUpsert counts them as inserted. */
const loggedRows = (params: unknown[]) =>
  Array.from({ length: Math.floor(params.length / 10) }, () => ({
    inserted: true,
  }));

const AUTHORIZED_REQ = () =>
  mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });

interface WriteCall {
  stmt: string;
  params: unknown[];
}

/** Every INSERT bulkUpsert issued, in order. */
function writeCalls(): WriteCall[] {
  return mockQuery.mock.calls.map(([stmt, params]) => ({
    stmt: stmt as string,
    params: params as unknown[],
  }));
}

/** The statements written for one symbol, in the order sent. */
function writesFor(symbol: Stored): WriteCall[] {
  return writeCalls().filter(({ params }) => params[0] === symbol);
}

/** Decode one statement's flat params back into row objects (the writer is last). */
function decodeRows({ stmt, params }: WriteCall) {
  const cols = /INSERT INTO index_candles_1m \(([^)]+)\)/
    .exec(stmt)![1]!
    .split(',')
    .map((c) => c.trim());
  const rows: Record<string, unknown>[] = [];
  const count = Math.floor(params.length / cols.length);
  for (let r = 0; r < count; r++) {
    rows.push(
      Object.fromEntries(cols.map((c, j) => [c, params[r * cols.length + j]])),
    );
  }
  return rows;
}

/** Every row written for one symbol, in the order sent. */
function rowsFor(symbol: Stored) {
  return writesFor(symbol).flatMap(decodeRows);
}

/** The `conflictWhere` fence a statement carries. */
function fenceOf(stmt: string): string | undefined {
  return /AND \((index_candles_1m\.source [^)]*)\)/.exec(stmt)?.[1];
}

/** The single Axiom event the run sent. */
function axiomEvent(): Record<string, unknown> {
  expect(reportCronRun).toHaveBeenCalledTimes(1);
  const [job, payload] = vi.mocked(reportCronRun).mock.calls[0]!;
  expect(job).toBe(JOB);
  return payload;
}

/** The stored-rows SELECT (the one tagged template on mockSql). */
function storedQuery() {
  const [strings, ...values] = mockSql.mock.calls[0]!;
  return { text: (strings as readonly string[]).join('?'), values };
}

type Body = Record<string, any>;

async function run() {
  const res = mockResponse();
  await handler(AUTHORIZED_REQ(), res);
  return { res, body: res._json as Body };
}

describe('fetch-spx-candles-1m handler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW_MS));
    mockCronGuard.mockReturnValue(GUARD);
    mockWait.mockResolvedValue(WAIT_MS);
    vi.mocked(withDeadline).mockImplementation(actualBoundary.withDeadline);
    vi.mocked(parsePriceHistory).mockImplementation(
      actualMinuteBars.parsePriceHistory,
    );
    mockWithRetry.mockImplementation((fn: () => unknown) => fn());
    mockAlert.mockResolvedValue('sent');
    mockCheckDataQuality.mockResolvedValue(undefined);
    schwabReturns();
    uwReturns();
    // Default: nothing stored yet today.
    mockSql.mockResolvedValue([]);
    mockQuery.mockImplementation((_stmt: string, params: unknown[]) =>
      Promise.resolve(loggedRows(params)),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ── Guard (unchanged: cronGuard's defaults) ───────────────

  it('returns 401 without waiting or fetching when CRON_SECRET is missing', async () => {
    mockCronGuard.mockImplementation((_req, res) => {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    });
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', headers: {} }), res);

    expect(res._status).toBe(401);
    expect(mockWait).not.toHaveBeenCalled();
    expect(mockSchwabFetch).not.toHaveBeenCalled();
    expect(mockUwFetch).not.toHaveBeenCalled();
    expect(reportCronRun).not.toHaveBeenCalled();
  });

  it('uses cronGuard with its default gate (CRON_SECRET, market hours, UW key)', async () => {
    const req = AUTHORIZED_REQ();
    const res = mockResponse();
    await handler(req, res);

    // No options: the default isMarketHours() window (09:25 ET to close + 5).
    expect(mockCronGuard).toHaveBeenCalledTimes(1);
    expect(mockCronGuard.mock.calls[0]).toEqual([req, res]);
  });

  it('does nothing when cronGuard skips outside market hours', async () => {
    mockCronGuard.mockImplementation((_req, res) => {
      res.status(200).json({ skipped: true, reason: 'Outside time window' });
      return null;
    });
    const res = mockResponse();
    await handler(AUTHORIZED_REQ(), res);

    expect(res._json).toEqual({ skipped: true, reason: 'Outside time window' });
    expect(mockWait).not.toHaveBeenCalled();
    expect(mockSql).not.toHaveBeenCalled();
    expect(mockUwFetch).not.toHaveBeenCalled();
  });

  // ── Timing ────────────────────────────────────────────────

  it('waits for the minute boundary after cronGuard and before any fetch', async () => {
    const order: string[] = [];
    mockCronGuard.mockImplementation(() => {
      order.push('guard');
      return GUARD;
    });
    mockWait.mockImplementation(() => {
      order.push('wait');
      return Promise.resolve(WAIT_MS);
    });
    mockSql.mockImplementation(() => {
      order.push('db');
      return Promise.resolve([]);
    });
    const schwab = mockSchwabFetch.getMockImplementation()!;
    mockSchwabFetch.mockImplementation((path: string) => {
      order.push('schwab');
      return schwab(path);
    });
    const uw = mockUwFetch.getMockImplementation()!;
    mockUwFetch.mockImplementation((key: string, path: string) => {
      order.push('uw');
      return uw(key, path);
    });

    await run();

    expect(mockWait).toHaveBeenCalledTimes(1);
    expect(order.slice(0, 3)).toEqual(['guard', 'wait', 'db']);
    expect(order.filter((o) => o === 'schwab')).toHaveLength(2);
    expect(order.filter((o) => o === 'uw')).toHaveLength(2);
  });

  it('decides the minutes by the clock after the wait', async () => {
    // Vercel starts the run 48 s into 09:30; the wait carries it to 09:31:03,
    // when the 09:30 bar has closed.
    vi.setSystemTime(new Date('2026-03-24T13:30:48.000Z'));
    mockWait.mockImplementation(() => {
      vi.setSystemTime(new Date(at(1) + 3_000));
      return Promise.resolve(15_000);
    });
    schwabReturns({
      $SPX: pricehistory('$SPX', 0, 1),
      $NDX: pricehistory('$NDX', 0, 1),
    });
    uwReturns({ SPY: uwCandles('SPY', 0, 1), QQQ: uwCandles('QQQ', 0, 1) });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({ status: 'ok', waitMs: 15_000 });
    expect(rowsFor('SPX').map((r) => r.timestamp)).toEqual([iso(0)]);
    expect(rowsFor('NDX').map((r) => r.timestamp)).toEqual([iso(0)]);
  });

  it.each([
    ['09:25:03 ET', '2026-03-24T13:25:03.000Z'],
    ['09:30:59 ET', '2026-03-24T13:30:59.999Z'],
  ])(
    'returns ok before_open with no fetch before 09:31 ET (%s)',
    async (_label, clock) => {
      vi.setSystemTime(new Date(clock));

      const { res, body } = await run();

      expect(res._status).toBe(200);
      expect(body).toMatchObject({
        job: JOB,
        status: 'ok',
        reason: 'before_open',
        waitMs: WAIT_MS,
      });
      expect(mockSchwabFetch).not.toHaveBeenCalled();
      expect(mockUwFetch).not.toHaveBeenCalled();
      expect(mockSql).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
      expect(axiomEvent()).toMatchObject({
        status: 'ok',
        reason: 'before_open',
        waitMs: WAIT_MS,
      });
    },
  );

  it('runs at 09:31:00 ET, once the 09:30 bar has closed', async () => {
    vi.setSystemTime(new Date(at(1)));
    schwabReturns({
      $SPX: pricehistory('$SPX', 0, 1),
      $NDX: pricehistory('$NDX', 0, 1),
    });
    uwReturns({ SPY: uwCandles('SPY', 0, 1), QQQ: uwCandles('QQQ', 0, 1) });

    const { body } = await run();

    expect(body.reason).toBeUndefined();
    expect(mockSchwabFetch).toHaveBeenCalledTimes(2);
    expect(rowsFor('SPX').map((r) => r.timestamp)).toEqual([iso(0)]);
  });

  // ── Reads ─────────────────────────────────────────────────

  it("reads today's stored regular rows once, for both symbols", async () => {
    await run();

    expect(mockSql).toHaveBeenCalledTimes(1);
    const { text, values } = storedQuery();
    expect(text).toMatch(
      /SELECT symbol, timestamp, open, high, low, close, volume, source/,
    );
    expect(text).toMatch(/FROM index_candles_1m/);
    expect(text).toMatch(/market_time = 'r'/);
    expect(text).toMatch(/date = \?/);
    expect(values).toContain(TODAY);
    expect(values).toContainEqual(['SPX', 'NDX']);
  });

  it('fetches SPX before NDX, one UW request at a time, the whole day from Schwab', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const uw = mockUwFetch.getMockImplementation()!;
    mockUwFetch.mockImplementation(async (key: string, path: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight--;
      return uw(key, path);
    });

    await run();

    // Sequential so this cron never holds two UW concurrency slots.
    expect(maxInFlight).toBe(1);
    expect(mockUwFetch.mock.calls.map((c) => c[1])).toEqual([
      `/stock/SPY/ohlc/1m?date=${TODAY}&limit=500`,
      `/stock/QQQ/ohlc/1m?date=${TODAY}&limit=500`,
    ]);
    const paths = mockSchwabFetch.mock.calls.map(([p]) => p as string);
    expect(paths).toHaveLength(2);
    const [spx, ndx] = paths.map(
      (p) => new URLSearchParams(p.slice(p.indexOf('?') + 1)),
    );
    expect(paths[0]).toMatch(/^\/pricehistory\?/);
    expect(spx!.get('symbol')).toBe('$SPX');
    expect(ndx!.get('symbol')).toBe('$NDX');
    expect(spx!.get('frequencyType')).toBe('minute');
    expect(spx!.get('frequency')).toBe('1');
    expect(spx!.get('needExtendedHoursData')).toBe('false');
    // The session plus an hour each side (fetchWindow([today])).
    expect(spx!.get('startDate')).toBe(String(OPEN_MS - 3_600_000));
    expect(spx!.get('endDate')).toBe(String(CLOSE_MS + 3_600_000));
  });

  // ── Writes ────────────────────────────────────────────────

  it('writes Schwab bars as source schwab through the revision log', async () => {
    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      job: JOB,
      status: 'ok',
      failureCount: 0,
      totalStored: 30,
      spx: {
        symbol: 'SPX',
        schwabBars: 15,
        written: 15,
        fallbackWritten: 0,
        demoted: 0,
        empty: 0,
        stored: 15,
        schwabFailed: false,
        uwFailed: false,
      },
      ndx: { symbol: 'NDX', written: 15, stored: 15 },
    });
    // One statement per symbol, no transaction for a single chunk.
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(mockTransaction).not.toHaveBeenCalled();

    const [write] = writesFor('SPX');
    expect(write!.stmt).toMatch(
      /INSERT INTO index_candles_1m \(symbol, date, timestamp, open, high, low, close, volume, market_time, source\)/,
    );
    expect(write!.stmt).toMatch(
      /ON CONFLICT \(symbol, date, timestamp\) DO UPDATE SET open = EXCLUDED\.open, high = EXCLUDED\.high, low = EXCLUDED\.low, close = EXCLUDED\.close, volume = EXCLUDED\.volume, market_time = EXCLUDED\.market_time, source = EXCLUDED\.source/,
    );
    expect(write!.stmt).toContain('INSERT INTO index_candles_1m_revisions');
    expect(fenceOf(write!.stmt)).toBe('index_candles_1m.source IS NOT NULL');
    expect(write!.params.at(-1)).toBe(JOB);

    const rows = decodeRows(write!);
    expect(rows).toHaveLength(15);
    expect(rows[0]).toEqual({
      symbol: 'SPX',
      date: TODAY,
      timestamp: iso(0),
      open: 5000,
      high: 5005,
      low: 4995,
      close: 5002.5,
      volume: 1000,
      market_time: 'r',
      source: 'schwab',
    });
    expect(rows.every((r) => r.source === 'schwab')).toBe(true);
    expect(rows.every((r) => r.market_time === 'r')).toBe(true);
    expect(rowsFor('NDX')[14]).toMatchObject({
      timestamp: iso(14),
      close: (400 + 14 + 0.25) * 50,
      volume: 2014,
      source: 'schwab',
    });
  });

  it('writes its revisions as LIVE_WRITER, the name the settle finds its floor by', async () => {
    // The settle reads the first switched session from the revision log by
    // this writer: a renamed job would leave its floor NULL for good.
    await run();

    expect(writeCalls().length).toBeGreaterThan(0);
    for (const w of writeCalls()) expect(w.params.at(-1)).toBe(LIVE_WRITER);
    expect(vi.mocked(reportCronRun).mock.calls[0]![0]).toBe(LIVE_WRITER);
  });

  it('never writes the Schwab bar of the minute the clock is in', async () => {
    // Schwab's answer holds the forming 09:45 bar; only 09:30-09:44 count.
    await run();

    const spx = rowsFor('SPX').map((r) => r.timestamp);
    expect(spx).not.toContain(iso(CLOCK));
    expect(spx.at(-1)).toBe(iso(CLOCK - 1));
  });

  it("holds back Schwab's newest bar until a later bar exists, without failing the symbol", async () => {
    // Schwab has not opened 09:45 yet, so 09:44 may still be forming on its
    // clock. Everything before it is stored already: nothing to write, and
    // the held-back minute is not "stored nothing it could have".
    storedReturns([
      ...storedRows('$SPX', 0, CLOCK - 2),
      ...storedRows('$NDX', 0, CLOCK - 2),
    ]);
    schwabReturns({
      $SPX: pricehistory('$SPX', 0, CLOCK - 1),
      $NDX: pricehistory('$NDX', 0, CLOCK - 1),
    });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'ok',
      failureCount: 0,
      spx: { written: 0, empty: 0, failed: false, lagS: null },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('writes no pre- or post-market rows', async () => {
    // After the close: Schwab's answer and UW's carry bars outside the
    // session; only the 390 regular minutes are written.
    vi.setSystemTime(new Date(CLOSE_MS + 3 * MINUTE + 3_000));
    schwabReturns({
      $SPX: pricehistory('$SPX', -60, SESSION_MINUTES + 5),
      $NDX: pricehistory('$NDX', -60, SESSION_MINUTES + 5),
    });
    uwReturns({
      SPY: uwCandles('SPY', -60, SESSION_MINUTES + 3),
      QQQ: uwCandles('QQQ', -60, SESSION_MINUTES + 3),
    });

    const { body } = await run();

    for (const symbol of ['SPX', 'NDX'] as const) {
      const rows = rowsFor(symbol);
      expect(rows).toHaveLength(SESSION_MINUTES);
      expect(rows[0]!.timestamp).toBe(iso(0));
      expect(rows.at(-1)!.timestamp).toBe(iso(SESSION_MINUTES - 1));
      expect(rows.every((r) => r.market_time === 'r')).toBe(true);
    }
    expect(body).toMatchObject({ status: 'ok', spx: { written: 390 } });
  });

  it('on the switch day writes only the minutes after the pre-switch rows', async () => {
    // 09:30-09:39 were written before migration #216 (source NULL): never
    // rewritten, never a reference. Schwab is healthy, so 09:40-09:44 are
    // Schwab's rows and no minute needs a fallback or a quote.
    storedReturns([
      ...storedRows('$SPX', 0, 9, null),
      ...storedRows('$NDX', 0, 9, null),
    ]);

    const { res, body } = await run();

    expect(res._status).toBe(200);
    for (const symbol of ['SPX', 'NDX'] as const) {
      expect(rowsFor(symbol).map((r) => [r.timestamp, r.source])).toEqual(
        [10, 11, 12, 13, 14].map((i) => [iso(i), 'schwab']),
      );
    }
    expect(body).toMatchObject({
      status: 'ok',
      failureCount: 0,
      spx: { written: 5, empty: 0, ratio: null, failed: false },
      ndx: { written: 5, empty: 0, ratio: null, failed: false },
    });
    expect(mockSchwabFetch).not.toHaveBeenCalledWith(
      expect.stringMatching(/^\/quotes/),
    );
  });

  it('returns ok after the close when every minute is stored', async () => {
    vi.setSystemTime(new Date(CLOSE_MS + 4 * MINUTE + 3_000));
    storedReturns([
      ...storedRows('$SPX', 0, SESSION_MINUTES - 1),
      ...storedRows('$NDX', 0, SESSION_MINUTES - 1),
    ]);
    schwabReturns({
      $SPX: pricehistory('$SPX', 0, SESSION_MINUTES - 1),
      $NDX: pricehistory('$NDX', 0, SESSION_MINUTES - 1),
    });
    uwReturns({
      SPY: uwCandles('SPY', 0, SESSION_MINUTES + 3),
      QQQ: uwCandles('QQQ', 0, SESSION_MINUTES + 3),
    });

    const { res, body } = await run();

    // Stored NUMERIC and BIGINT strings read as equal numbers: no rewrite.
    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'ok',
      failureCount: 0,
      totalStored: 0,
      spx: { written: 0, empty: 0, revised: 0 },
      ndx: { written: 0, empty: 0, revised: 0 },
    });
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('fences fallback rows to etf_live and demotions to schwab', async () => {
    // SPX: 09:30-09:40 stored as schwab. Schwab now answers 09:40-09:42 flat
    // at one price while SPY moved: untrusted. 09:40 is demoted, 09:41 and
    // 09:42 get fallback bars, 09:43 and 09:44 Schwab's own.
    storedReturns(storedRows('$SPX', 0, 10));
    schwabReturns({
      $SPX: pricehistory('$SPX', 0, CLOCK, (i) =>
        i >= 10 && i <= 12
          ? { open: 7000, high: 7000, low: 7000, close: 7000 }
          : {},
      ),
    });

    const { body } = await run();

    const [schwabWrite, fallbackWrite, demoteWrite] = writesFor('SPX');
    expect(writesFor('SPX')).toHaveLength(3);
    expect(fenceOf(schwabWrite!.stmt)).toBe(
      'index_candles_1m.source IS NOT NULL',
    );
    expect(decodeRows(schwabWrite!).map((r) => r.timestamp)).toEqual([
      iso(13),
      iso(14),
    ]);
    expect(fenceOf(fallbackWrite!.stmt)).toBe(
      "index_candles_1m.source = 'etf_live'",
    );
    // The reference ratio is 10 (stored close over SPY close, 09:30-09:39).
    expect(decodeRows(fallbackWrite!)).toEqual([
      expect.objectContaining({
        timestamp: iso(11),
        close: etfBar('SPY', 11).close * 10,
        volume: etfBar('SPY', 11).volume,
        source: 'etf_live',
      }),
      expect.objectContaining({ timestamp: iso(12), source: 'etf_live' }),
    ]);
    expect(fenceOf(demoteWrite!.stmt)).toBe(
      "index_candles_1m.source = 'schwab'",
    );
    expect(decodeRows(demoteWrite!)).toEqual([
      expect.objectContaining({
        timestamp: iso(10),
        open: etfBar('SPY', 10).open * 10,
        source: 'etf_live',
      }),
    ]);
    for (const w of [schwabWrite, fallbackWrite, demoteWrite]) {
      expect(w!.params.at(-1)).toBe(JOB);
      expect(w!.stmt).toContain('INSERT INTO index_candles_1m_revisions');
    }
    expect(body).toMatchObject({
      status: 'ok',
      spx: {
        written: 2,
        fallbackWritten: 2,
        demoted: 1,
        ratio: 'reference',
        stored: 5,
      },
    });
    expect(mockSchwabFetch).not.toHaveBeenCalledWith(
      expect.stringMatching(/^\/quotes/),
    );
  });

  // ── The fallback ratio ────────────────────────────────────

  it('calls /quotes only when there is no reference', async () => {
    // SPX's Schwab call fails; 09:30-09:39 are stored Schwab rows, so the
    // reference exists and no quote is asked for.
    storedReturns(storedRows('$SPX', 0, 9));
    schwabReturns({ $SPX: schwabFail('SCHWAB_API_502') });

    const { body } = await run();

    expect(mockSchwabFetch).not.toHaveBeenCalledWith(
      expect.stringMatching(/^\/quotes/),
    );
    expect(body).toMatchObject({
      spx: { ratio: 'reference', fallbackWritten: 5 },
    });
  });

  it('calls /quotes once, shared by both symbols, when there is no reference', async () => {
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      $NDX: schwabFail('SCHWAB_API_502'),
    });

    const { body } = await run();

    const quoteCalls = mockSchwabFetch.mock.calls.filter(([p]) =>
      (p as string).startsWith('/quotes'),
    );
    expect(quoteCalls).toEqual([
      ['/quotes?symbols=%24SPX%2CSPY%2C%24NDX%2CQQQ&fields=quote'],
    ]);
    // Every closed minute gets the ETF bar times the quote's ratio.
    const spx = rowsFor('SPX');
    expect(spx).toHaveLength(15);
    expect(spx[0]!.close).toBeCloseTo(
      (etfBar('SPY', 0).close * QUOTE.$SPX) / QUOTE.SPY,
      9,
    );
    expect(rowsFor('NDX')[0]!.close).toBeCloseTo(
      (etfBar('QQQ', 0).close * QUOTE.$NDX) / QUOTE.QQQ,
      9,
    );
    expect(body).toMatchObject({
      status: 'partial',
      spx: { ratio: 'quote', fallbackWritten: 15, schwabFailed: true },
      ndx: { ratio: 'quote', fallbackWritten: 15, schwabFailed: true },
    });
  });

  it('does not call /quotes when no minute needs a fallback', async () => {
    await run();

    expect(mockSchwabFetch).not.toHaveBeenCalledWith(
      expect.stringMatching(/^\/quotes/),
    );
  });

  /** A fresh /quotes answer whose $SPX quote has no tradeTime at all. */
  function quotesWithoutTradeTime() {
    const answer = quotes();
    answer.data.$SPX = { quote: { lastPrice: QUOTE.$SPX } } as never;
    return answer;
  }

  it.each([
    ['31 s old', quotes(NOW_MS - 31_000)],
    ['31 s ahead', quotes(NOW_MS + 31_000)],
    ['missing', quotesWithoutTradeTime()],
    ['not a number', quotes(String(NOW_MS))],
  ])('reads tradeTime and skips a stale quote (%s)', async (_label, answer) => {
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      quotes: answer,
    });

    const { res, body } = await run();

    expect(mockSchwabFetch).toHaveBeenCalledWith(
      expect.stringMatching(/^\/quotes/),
    );
    expect(rowsFor('SPX')).toEqual([]);
    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 1,
      spx: { ratio: null, empty: 15, failed: true },
      ndx: { written: 15 },
    });
  });

  it.each([
    ['no $SPX entry', { SPY: { quote: { lastPrice: 516 } } }],
    [
      'no SPY entry',
      { $SPX: { quote: { lastPrice: 5170, tradeTime: NOW_MS } } },
    ],
    ['no quote block', { $SPX: {}, SPY: {} }],
  ])('takes no ratio from a quote with %s', async (_label, data) => {
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      quotes: { ok: true, data },
    });

    const { body } = await run();

    expect(rowsFor('SPX')).toEqual([]);
    expect(body).toMatchObject({ spx: { ratio: null, empty: 15 } });
  });

  it('takes no ratio when /quotes fails, and files no exception', async () => {
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      quotes: schwabFail('SCHWAB_API_503', 503),
    });

    const { body } = await run();

    expect(body).toMatchObject({ spx: { ratio: null, empty: 15 } });
    expect(logger.warn).toHaveBeenCalledWith(
      { status: 503, code: 'SCHWAB_API_503' },
      'fetch-spx-candles-1m: Schwab quote fetch failed',
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('a /quotes call that misses its deadline gives no ratio', async () => {
    schwabReturns({ $SPX: schwabFail('SCHWAB_API_502') });
    vi.mocked(withDeadline).mockImplementation((work, ms, label) =>
      label === 'schwab quotes'
        ? Promise.reject(new DeadlineError(label, ms))
        : actualBoundary.withDeadline(work, ms, label),
    );

    const { body } = await run();

    expect(body).toMatchObject({ spx: { ratio: null, empty: 15 } });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('a /quotes call that throws is captured and treated as no quote', async () => {
    // A throw is a bug (schwabFetch answers expected failures with ok:false):
    // captured, then handled like a failed /quotes call. The minutes that
    // needed its ratio stay empty; the run still decides and reports them.
    const bug = new Error('schwabFetch crashed on /quotes');
    schwabReturns({ $SPX: schwabFail('SCHWAB_API_502'), quotes: bug });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 1,
      spx: { ratio: null, empty: 15, failed: true },
      ndx: { failed: false, written: 15 },
    });
    expect(body.spx.error).toBeUndefined();
    expect(rowsFor('SPX')).toEqual([]);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(bug, {
      tags: { cron: JOB, symbol: 'SPX' },
    });
  });

  it('a /quotes call that throws is made and captured once when both symbols need it', async () => {
    const bug = new Error('schwabFetch crashed on /quotes');
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      $NDX: schwabFail('SCHWAB_API_502'),
      quotes: bug,
    });

    const { res, body } = await run();

    const quoteCalls = mockSchwabFetch.mock.calls.filter(([p]) =>
      (p as string).startsWith('/quotes'),
    );
    expect(quoteCalls).toHaveLength(1);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(bug, {
      tags: { cron: JOB, symbol: 'SPX' },
    });
    // No quote and no reference: neither symbol could store a minute.
    expect(res._status).toBe(500);
    expect(body).toMatchObject({
      status: 'error',
      spx: { empty: 15, failed: true },
      ndx: { empty: 15, failed: true },
    });
  });

  // ── The prior-session ratio (the third and last fallback ratio) ──

  /** The fixed text of the one warning a failed prior-session read raises. */
  const PRIOR_READ_FAILED =
    'fetch-spx-candles-1m: prior-session ratio read failed';

  /** The log line when the read worked but its pairs give no ratio. */
  const TOO_FEW_PAIRS =
    'fetch-spx-candles-1m: too few prior-session pairs for a ratio';

  it('seeds the fallback ratio from the prior session when Schwab and /quotes both fail at the open', async () => {
    // 12-09's outage: Schwab answered 403 to every call, /quotes included, at
    // the open, so no stored Schwab minute, no quote and no reference exist.
    const down = schwabFail('SCHWAB_API_403', 403);
    schwabReturns({ $SPX: down, $NDX: down, quotes: down });
    storedReturns([]);
    mockSql
      .mockResolvedValueOnce(priorSessionRows(30, 11))
      .mockResolvedValueOnce(priorSessionRows(30, 55));

    const { res, body } = await run();

    // The closed ETF bars times the prior session's median ratio, per symbol.
    const spx = rowsFor('SPX');
    expect(spx).toHaveLength(15);
    spx.forEach((row, i) => {
      expect(row).toMatchObject({ timestamp: iso(i), source: 'etf_live' });
      expect(row.close).toBeCloseTo(etfBar('SPY', i).close * 11, 9);
    });
    const ndx = rowsFor('NDX');
    expect(ndx).toHaveLength(15);
    expect(ndx[0]!.close).toBeCloseTo(etfBar('QQQ', 0).close * 55, 9);
    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      spx: { ratio: 'prior_session', fallbackWritten: 15, schwabFailed: true },
      ndx: { ratio: 'prior_session', fallbackWritten: 15, schwabFailed: true },
    });
    expect(axiomEvent()).toMatchObject({
      status: 'partial',
      spx: { ratio: 'prior_session' },
      ndx: { ratio: 'prior_session' },
    });

    // One read per symbol, after the stored-rows read: the symbol's pairs from
    // the sessions before today, joined to its ETF's bars by bar start.
    expect(mockSql).toHaveBeenCalledTimes(3);
    const spxRead = sqlCall(1);
    expect(spxRead.text).toMatch(/FROM index_candles_1m i/);
    expect(spxRead.text).toMatch(/JOIN etf_candles_1m e/);
    expect(spxRead.text).toMatch(/e\.ticker = \?/);
    expect(spxRead.text).toMatch(/e\.timestamp = i\.timestamp/);
    expect(spxRead.text).toMatch(/i\.symbol = \?/);
    expect(spxRead.text).toMatch(/i\.date < \?/);
    expect(spxRead.text).toMatch(/i\.date >= \?::date - 14/);
    expect(spxRead.text).toMatch(/i\.source = 'schwab'/);
    expect(spxRead.text).toMatch(/i\.market_time = 'r'/);
    expect(spxRead.text).toMatch(/ORDER BY i\.timestamp DESC/);
    expect(spxRead.text).toMatch(/LIMIT \?/);
    expect(spxRead.values).toEqual(['SPY', 'SPX', TODAY, TODAY, 30]);
    expect(sqlCall(2).values).toEqual(['QQQ', 'NDX', TODAY, TODAY, 30]);
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      TOO_FEW_PAIRS,
    );
  });

  it('gives each prior-session read one retry and a 5 s attempt, not the 33 s of a write', async () => {
    // A timed-out attempt is abandoned, not cancelled, and the read comes at
    // the one moment the run must still write: 2 attempts of 5 s plus 1 s of
    // backoff at most. The stored-rows read and every write keep 2 retries of
    // 10 s.
    const down = schwabFail('SCHWAB_API_403', 403);
    schwabReturns({ $SPX: down, $NDX: down, quotes: down });
    storedReturns([]);
    mockSql
      .mockResolvedValueOnce(priorSessionRows(30, 11))
      .mockResolvedValueOnce(priorSessionRows(30, 55));

    await run();

    const budgets = vi
      .mocked(withDbRetry)
      .mock.calls.map(([, retries, timeoutMs]) => [retries, timeoutMs]);
    // One stored-rows read, two prior-session reads, three writes a symbol.
    expect(budgets).toHaveLength(9);
    expect(budgets.filter(([r, ms]) => r === 1 && ms === 5_000)).toHaveLength(
      2,
    );
    expect(budgets.filter(([r, ms]) => r === 2 && ms === 10_000)).toHaveLength(
      7,
    );
  });

  it('falls through to the prior session when the quote is stale', async () => {
    // /quotes answers, but the index traded 31 s ago: no quote ratio.
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      quotes: quotes(NOW_MS - 31_000),
    });
    storedReturns([]);
    mockSql.mockResolvedValueOnce(priorSessionRows(30, 11));

    const { body } = await run();

    expect(rowsFor('SPX')[0]!.close).toBeCloseTo(
      etfBar('SPY', 0).close * 11,
      9,
    );
    expect(body).toMatchObject({
      spx: { ratio: 'prior_session', fallbackWritten: 15 },
    });
  });

  it('prefers the quote ratio over the prior session', async () => {
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      $NDX: schwabFail('SCHWAB_API_502'),
    });

    const { body } = await run();

    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({
      spx: { ratio: 'quote', fallbackWritten: 15 },
      ndx: { ratio: 'quote', fallbackWritten: 15 },
    });
  });

  it('prefers the reference over the prior session', async () => {
    // SPX's Schwab call fails with 5 stored trusted Schwab minutes today: the
    // reference exists, so neither /quotes nor the prior session is asked.
    storedReturns(storedRows('$SPX', 0, 4));
    schwabReturns({ $SPX: schwabFail('SCHWAB_API_502') });

    const { body } = await run();

    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(mockSchwabFetch).not.toHaveBeenCalledWith(
      expect.stringMatching(/^\/quotes/),
    );
    expect(body).toMatchObject({
      spx: { ratio: 'reference', fallbackWritten: 10 },
    });
  });

  it('writes no fallback when the prior session has fewer than 5 pairs', async () => {
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      quotes: schwabFail('SCHWAB_API_503', 503),
    });
    storedReturns([]);
    mockSql.mockResolvedValueOnce(priorSessionRows(4, 11));

    const { res, body } = await run();

    expect(mockSql).toHaveBeenCalledTimes(2);
    expect(rowsFor('SPX')).toEqual([]);
    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      spx: { ratio: null, fallbackWritten: 0, empty: 15, failed: true },
      ndx: { written: 15 },
    });
    // Not silent: a log line with the symbol and the pairs the read gave. Not
    // a Sentry event: the read itself worked.
    expect(logger.warn).toHaveBeenCalledWith(
      { symbol: 'SPX', pairs: 4, min: 5 },
      TOO_FEW_PAIRS,
    );
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('drops prior-session pairs with a bad price and counts the rest', async () => {
    // 6 rows, 2 with an unusable close: 4 usable pairs, under the minimum.
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      quotes: schwabFail('SCHWAB_API_503', 503),
    });
    storedReturns([]);
    const rows = priorSessionRows(6, 11);
    rows[1]!.index_close = '0.00';
    rows[3]!.etf_close = 'NaN';
    mockSql.mockResolvedValueOnce(rows);

    const { body } = await run();

    expect(rowsFor('SPX')).toEqual([]);
    expect(body).toMatchObject({ spx: { ratio: null, empty: 15 } });
    // The log counts the pairs the read returned, bad ones included.
    expect(logger.warn).toHaveBeenCalledWith(
      { symbol: 'SPX', pairs: 6, min: 5 },
      TOO_FEW_PAIRS,
    );
  });

  // ── The prior-session ratio never demotes a stored Schwab row ──

  /** Schwab's SPX answer with minutes 0-2 flat at one price: untrusted while SPY moves. */
  function frozenOpen(omitMinute?: number) {
    const answer = pricehistory('$SPX', 0, CLOCK, (i) =>
      i <= 2 ? { open: 7000, high: 7000, low: 7000, close: 7000 } : {},
    );
    if (omitMinute !== undefined) {
      answer.data.candles = answer.data.candles.filter(
        (c) => c.datetime !== at(omitMinute),
      );
    }
    return answer;
  }

  it('reads no prior session when only a stored untrusted Schwab row needs a fallback, and keeps the row', async () => {
    // Minutes 0-2 are stored Schwab rows that Schwab's answer now shows frozen
    // (untrusted): a demotion is all the run could do. Every other minute has
    // a trusted Schwab bar. No reference (the stored rows are untrusted) and
    // /quotes is down: yesterday's ratio is not worth a read, and it would not
    // replace a Schwab row anyway.
    storedReturns(storedRows('$SPX', 0, 2));
    schwabReturns({
      $SPX: frozenOpen(),
      quotes: schwabFail('SCHWAB_API_503', 503),
    });

    const { body } = await run();

    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(mockSchwabFetch).toHaveBeenCalledWith(
      expect.stringMatching(/^\/quotes/),
    );
    expect(body).toMatchObject({
      spx: {
        ratio: null,
        demoted: 0,
        untrustedKept: 3,
        fallbackWritten: 0,
        written: 12,
      },
    });
    expect(rowsFor('SPX').map((r) => r.source)).toEqual(
      Array(12).fill('schwab'),
    );
  });

  it('fills a missing minute from the prior session and keeps the stored untrusted rows', async () => {
    // As above, plus minute 3 with no Schwab bar and no stored row: it needs a
    // fallback, so the prior session is read. The run decides with that ratio
    // and keeps the three stored rows, filling only the missing minute.
    storedReturns(storedRows('$SPX', 0, 2));
    mockSql.mockResolvedValueOnce(priorSessionRows(30, 11));
    schwabReturns({
      $SPX: frozenOpen(3),
      quotes: schwabFail('SCHWAB_API_503', 503),
    });

    const { body } = await run();

    expect(mockSql).toHaveBeenCalledTimes(2);
    const spx = rowsFor('SPX');
    const fallback = spx.filter((r) => r.source === 'etf_live');
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toMatchObject({ timestamp: iso(3) });
    expect(fallback[0]!.close).toBeCloseTo(etfBar('SPY', 3).close * 11, 9);
    // Nothing is written over minutes 0-2: no demotion.
    expect(spx.map((r) => r.timestamp)).not.toContain(iso(0));
    expect(spx.map((r) => r.timestamp)).not.toContain(iso(1));
    expect(spx.map((r) => r.timestamp)).not.toContain(iso(2));
    expect(body).toMatchObject({
      spx: {
        ratio: 'prior_session',
        demoted: 0,
        untrustedKept: 3,
        fallbackWritten: 1,
        written: 11,
      },
    });
  });

  it('still demotes a stored untrusted Schwab row at the quote ratio', async () => {
    // The same frozen open with a fresh /quotes answer: the quote ratio is the
    // live index, so the demotion stands, as before the prior-session ratio.
    storedReturns(storedRows('$SPX', 0, 2));
    schwabReturns({ $SPX: frozenOpen() });

    const { body } = await run();

    expect(mockSql).toHaveBeenCalledTimes(1);
    const demoted = rowsFor('SPX').filter((r) => r.source === 'etf_live');
    expect(demoted.map((r) => r.timestamp)).toEqual([iso(0), iso(1), iso(2)]);
    expect(demoted[0]!.close).toBeCloseTo(
      (etfBar('SPY', 0).close * QUOTE.$SPX) / QUOTE.SPY,
      9,
    );
    expect(body).toMatchObject({
      spx: { ratio: 'quote', demoted: 3, untrustedKept: 0 },
    });
  });

  it('keeps the run going when the prior-session read fails', async () => {
    // SPX: Schwab and /quotes down, and its prior-session read rejects. NDX is
    // healthy. The run still stores NDX's Schwab bars and reports SPX as it
    // is: no fallback rows, a failed symbol, a partial run. No exception: a
    // warning of one fixed text, so an outage is one Sentry issue.
    const outage = new Error('connection lost');
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      quotes: schwabFail('SCHWAB_API_503', 503),
    });
    storedReturns([]);
    mockSql.mockRejectedValueOnce(outage);

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 1,
      spx: { ratio: null, fallbackWritten: 0, empty: 15, failed: true },
      ndx: { written: 15, failed: false },
    });
    expect(body.spx.error).toBeUndefined();
    expect(rowsFor('SPX')).toEqual([]);
    expect(rowsFor('NDX')).toHaveLength(15);
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(PRIOR_READ_FAILED, {
      level: 'warning',
      extra: { symbol: 'SPX', detail: 'Error: connection lost' },
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      { err: outage, symbol: 'SPX' },
      PRIOR_READ_FAILED,
    );
    expect(metrics.increment).toHaveBeenCalledWith(
      'fetch_spx_candles_1m.prior_session_read_failed',
    );
    expect(axiomEvent()).toMatchObject({ status: 'partial' });
  });

  it('reports error, not success, when both prior-session reads fail with nothing else stored', async () => {
    const down = schwabFail('SCHWAB_API_403', 403);
    schwabReturns({ $SPX: down, $NDX: down, quotes: down });
    storedReturns([]);
    mockSql
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockRejectedValueOnce(new Error('statement timeout'));

    const { res, body } = await run();

    // Neither symbol stored a minute: the monitor goes red (500), as for any
    // total outage, and each symbol's read failure raised the same warning.
    expect(res._status).toBe(500);
    expect(body).toMatchObject({
      status: 'error',
      spx: { ratio: null, empty: 15, failed: true },
      ndx: { ratio: null, empty: 15, failed: true },
    });
    expect(rowsFor('SPX')).toEqual([]);
    expect(rowsFor('NDX')).toEqual([]);
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(2);
    expect(Sentry.captureMessage).toHaveBeenNthCalledWith(
      1,
      PRIOR_READ_FAILED,
      {
        level: 'warning',
        extra: { symbol: 'SPX', detail: 'Error: connection lost' },
      },
    );
    expect(Sentry.captureMessage).toHaveBeenNthCalledWith(
      2,
      PRIOR_READ_FAILED,
      {
        level: 'warning',
        extra: { symbol: 'NDX', detail: 'Error: statement timeout' },
      },
    );
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(axiomEvent()).toMatchObject({ status: 'error' });
  });

  it('issues no prior-session read when no minute needs a fallback', async () => {
    // Nothing stored today and Schwab healthy: every minute has a trusted
    // Schwab bar, so there is no reference, no /quotes call and no read.
    await run();

    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(mockSql.mock.calls.flat().join('|')).not.toContain('etf_candles_1m');
  });

  // ── Schwab failures ───────────────────────────────────────

  it('falls back with no Sentry exception when Schwab fails outside a lapse', async () => {
    storedReturns(storedRows('$SPX', 0, 9));
    schwabReturns({ $SPX: schwabFail('SCHWAB_API_502') });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 0,
      spx: {
        schwabFailed: true,
        reason: 'schwab_error',
        schwabBars: 0,
        written: 0,
        fallbackWritten: 5,
        lagS: null,
        failed: false,
      },
      ndx: { schwabFailed: false, written: 15 },
    });
    expect(rowsFor('SPX').map((r) => [r.timestamp, r.source])).toEqual(
      [10, 11, 12, 13, 14].map((i) => [iso(i), 'etf_live']),
    );
    expect(rowsFor('SPX')[0]!.close).toBe(etfBar('SPY', 10).close * 10);
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalledWith(
      'fetch_spx_candles_1m.schwab_failed_spx',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'SPX', reason: 'schwab_error' }),
      'fetch-spx-candles-1m: Schwab bars unavailable',
    );
  });

  it.each([
    ['no candles list', { ok: true as const, data: {} }],
    [
      'an empty answer',
      { ok: true as const, data: { candles: [], empty: true } },
    ],
    [
      'no usable candle',
      { ok: true as const, data: { candles: [{ open: 'x' }] } },
    ],
  ])(
    'treats a malformed Schwab answer as a failed call (%s)',
    async (_label, answer) => {
      storedReturns(storedRows('$SPX', 0, 9));
      schwabReturns({ $SPX: answer });

      const { body } = await run();

      expect(body).toMatchObject({
        status: 'partial',
        spx: { schwabFailed: true, reason: 'schwab_error', fallbackWritten: 5 },
      });
      expect(Sentry.captureException).not.toHaveBeenCalled();
    },
  );

  it('captures a parse that throws something other than a SettleFailure, then falls back', async () => {
    // A SettleFailure is Schwab's bad answer (no capture); any other throw
    // from the parse is our bug: captured, and still a failed Schwab call.
    storedReturns(storedRows('$SPX', 0, 9));
    const bug = new TypeError('parse bug');
    vi.mocked(parsePriceHistory).mockImplementationOnce(() => {
      throw bug;
    });

    const { body } = await run();

    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 0,
      spx: {
        schwabFailed: true,
        reason: 'schwab_error',
        fallbackWritten: 5,
        failed: false,
      },
      ndx: { schwabFailed: false, written: 15 },
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(bug, {
      tags: { cron: JOB, symbol: 'SPX' },
    });
  });

  it('treats a missed deadline as a failed call', async () => {
    storedReturns(storedRows('$SPX', 0, 9));
    vi.mocked(withDeadline).mockImplementation((work, ms, label) =>
      label.includes('$SPX')
        ? Promise.reject(new DeadlineError(label, ms))
        : actualBoundary.withDeadline(work, ms, label),
    );

    const { body } = await run();

    // The call was made, then abandoned at its deadline (10 s at most).
    expect(vi.mocked(withDeadline)).toHaveBeenCalledWith(
      expect.any(Promise),
      10_000,
      'schwab $SPX pricehistory',
    );
    expect(body).toMatchObject({
      status: 'partial',
      spx: { schwabFailed: true, reason: 'schwab_error', fallbackWritten: 5 },
      ndx: { schwabFailed: false },
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('makes no upstream call once the 30 s budget is spent', async () => {
    // SPY's answer takes 31 s of the clock: NDX's calls are never made.
    const uw = mockUwFetch.getMockImplementation()!;
    mockUwFetch.mockImplementation((key: string, path: string) => {
      vi.setSystemTime(new Date(NOW_MS + 31_000));
      return uw(key, path);
    });

    const { body } = await run();

    expect(mockSchwabFetch).toHaveBeenCalledTimes(1);
    expect(mockUwFetch).toHaveBeenCalledTimes(1);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 1,
      spx: { written: 15, failed: false },
      ndx: { schwabFailed: true, uwFailed: true, failed: true },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      { label: 'schwab $NDX pricehistory' },
      'fetch-spx-candles-1m: upstream budget spent; call not made',
    );
  });

  it('gives a later call only what is left of the budget', async () => {
    // 25 s gone after SPY's answer: NDX's Schwab call gets the last 5 s.
    const uw = mockUwFetch.getMockImplementation()!;
    mockUwFetch.mockImplementation((key: string, path: string) => {
      vi.setSystemTime(new Date(NOW_MS + 25_000));
      return uw(key, path);
    });

    await run();

    expect(vi.mocked(withDeadline)).toHaveBeenCalledWith(
      expect.any(Promise),
      5_000,
      'schwab $NDX pricehistory',
    );
  });

  describe('Schwab login lapsed (SCHWAB_TOKEN_EXPIRED)', () => {
    beforeEach(() => {
      // Every Schwab call fails the same way during a lapse, /quotes too.
      schwabReturns({ $SPX: LOGGED_OUT, $NDX: LOGGED_OUT, quotes: LOGGED_OUT });
    });

    it('reports error 500 with reason schwab_logged_out and files no exception', async () => {
      const { res, body } = await run();

      // 500 turns the Sentry cron monitor red (one incident after the
      // monitor's failure threshold), without an exception event.
      expect(res._status).toBe(500);
      expect(body).toMatchObject({
        job: JOB,
        status: 'error',
        reason: 'schwab_logged_out',
        spx: { schwabFailed: true, reason: 'schwab_logged_out' },
        ndx: { schwabFailed: true, reason: 'schwab_logged_out' },
      });
      expect(axiomEvent()).toMatchObject({
        status: 'error',
        reason: 'schwab_logged_out',
      });
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('does not alert a fallback streak during a lapse', async () => {
      // The reference lets the run write 09:40-09:44 as fallback bars, so
      // the last 5 stored minutes are all etf_live; schwab.ts reports the
      // lapse itself, so no streak alert.
      storedReturns([...storedRows('$SPX', 0, 9), ...storedRows('$NDX', 0, 9)]);

      const { res, body } = await run();

      expect(res._status).toBe(500);
      expect(body).toMatchObject({
        status: 'error',
        reason: 'schwab_logged_out',
        spx: { fallbackWritten: 5, streakAllFallback: true },
        ndx: { fallbackWritten: 5, streakAllFallback: true },
      });
      expect(mockAlert).not.toHaveBeenCalled();
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });
  });

  it('reports error 500 when both symbols store nothing', async () => {
    // Schwab fails, nothing is stored yet (no reference) and /quotes fails:
    // no minute can be written for either symbol.
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      $NDX: schwabFail('SCHWAB_API_502'),
      quotes: schwabFail('SCHWAB_API_502'),
    });

    const { res, body } = await run();

    expect(res._status).toBe(500);
    expect(body).toMatchObject({
      status: 'error',
      failureCount: 2,
      totalStored: 0,
      spx: { failed: true, empty: 15 },
      ndx: { failed: true, empty: 15 },
    });
    expect(body.reason).toBeUndefined();
    expect(axiomEvent()).toMatchObject({ status: 'error', totalStored: 0 });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('reports partial when a closed minute stays empty', async () => {
    // Neither Schwab nor UW has 09:37: no bar to store and none to fall back
    // on. Every other minute is written, so the symbol did not fail.
    const answer = pricehistory('$SPX');
    answer.data.candles = answer.data.candles.filter(
      (c) => c.datetime !== at(7),
    );
    schwabReturns({ $SPX: answer });
    uwReturns({
      SPY: uwCandles('SPY').filter((c) => c.start_time !== iso(7)),
    });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 0,
      spx: {
        empty: 1,
        written: 14,
        failed: false,
        schwabFailed: false,
        uwFailed: false,
      },
    });
    expect(rowsFor('SPX').map((r) => r.timestamp)).not.toContain(iso(7));
    expect(mockSchwabFetch).not.toHaveBeenCalledWith(
      expect.stringMatching(/^\/quotes/),
    );
  });

  it("does not fail a symbol whose only missing minute waits on UW's forming bucket", async () => {
    // Schwab is down for both symbols and 09:30-09:43 are stored. 09:44 has
    // no Schwab bar, and its ETF bar is still UW's newest (forming), so no
    // fallback can be made yet: empty, but not a minute the run could have
    // stored. Before the fix both symbols failed and the run answered 500.
    storedReturns([...storedRows('$SPX', 0, 13), ...storedRows('$NDX', 0, 13)]);
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      $NDX: schwabFail('SCHWAB_API_502'),
    });
    uwReturns({
      SPY: uwCandles('SPY', 0, CLOCK - 1),
      QQQ: uwCandles('QQQ', 0, CLOCK - 1),
    });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 0,
      spx: { empty: 1, written: 0, fallbackWritten: 0, failed: false },
      ndx: { empty: 1, written: 0, fallbackWritten: 0, failed: false },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('still fails both symbols in a total outage: Schwab and UW down, 500', async () => {
    // Same stored rows, but UW fails too: there is no forming bucket to wait
    // on, so the missing 09:44 is one the run could have stored.
    storedReturns([...storedRows('$SPX', 0, 13), ...storedRows('$NDX', 0, 13)]);
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_502'),
      $NDX: schwabFail('SCHWAB_API_502'),
    });
    uwReturns({
      SPY: new Error('UW API 503: SPY'),
      QQQ: new Error('UW API 503: QQQ'),
    });

    const { res, body } = await run();

    expect(res._status).toBe(500);
    expect(body).toMatchObject({
      status: 'error',
      failureCount: 2,
      spx: { empty: 1, uwFailed: true, failed: true },
      ndx: { empty: 1, uwFailed: true, failed: true },
    });
  });

  // UW's newest bucket excuses a missing minute only while UW is current: the
  // bucket is then the minute still forming (the test above: newest bucket one
  // minute behind the run's). A newest bucket 2+ minutes behind the run's
  // minute is a stale answer, not a forming one: the minutes after it could
  // have been stored, so a Schwab outage must still fail the symbol.
  it.each([2, 3, 10])(
    "a UW answer %i minutes behind the run's minute gives no forming bound: a Schwab outage still fails",
    async (behind) => {
      // Schwab is down for both symbols and 09:30-09:43 are stored. UW answers
      // for 09:30 up to `behind` minutes before the run's minute (09:45), and
      // the missing 09:44 has neither a Schwab bar nor an ETF bar.
      storedReturns([
        ...storedRows('$SPX', 0, 13),
        ...storedRows('$NDX', 0, 13),
      ]);
      schwabReturns({
        $SPX: schwabFail('SCHWAB_API_502'),
        $NDX: schwabFail('SCHWAB_API_502'),
      });
      uwReturns({
        SPY: uwCandles('SPY', 0, CLOCK - behind),
        QQQ: uwCandles('QQQ', 0, CLOCK - behind),
      });

      const { res, body } = await run();

      expect(res._status).toBe(500);
      expect(body).toMatchObject({
        status: 'error',
        failureCount: 2,
        spx: { empty: 1, uwFailed: false, failed: true },
        ndx: { empty: 1, uwFailed: false, failed: true },
      });
      expect(mockQuery).not.toHaveBeenCalled();
    },
  );

  it('a UW answer with no usable start gives no forming bound: a Schwab outage still fails', async () => {
    // UW answers, but no candle has a parseable start: nothing is closed and
    // there is no forming bucket to wait on, so the missing 09:44 counts.
    storedReturns(storedRows('$SPX', 0, 13));
    schwabReturns({ $SPX: schwabFail('SCHWAB_API_502') });
    uwReturns({
      SPY: [{ ...uwCandles('SPY', 14, 14)[0]!, start_time: 'not-a-time' }],
    });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 1,
      spx: { uwFailed: false, malformed: 1, empty: 1, failed: true },
      ndx: { failed: false, written: 15 },
    });
  });

  // ── UW failures ───────────────────────────────────────────

  it('reports partial when the UW call fails and still writes Schwab bars with volume 0', async () => {
    uwReturns({ SPY: new Error('UW API 500: SPY') });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 0,
      spx: { uwFailed: true, written: 15, etfNotClosed: 15 },
      ndx: { uwFailed: false, etfNotClosed: 0 },
    });
    expect(rowsFor('SPX').every((r) => r.volume === 0)).toBe(true);
    expect(rowsFor('SPX')[0]!.close).toBe(5002.5);
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalledWith(
      'fetch_spx_candles_1m.uw_failed',
    );
    // A warning (it emails nobody), once per failed call.
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'fetch-spx-candles-1m: UW ETF bars unavailable',
      {
        level: 'warning',
        extra: { symbol: 'SPX', etf: 'SPY', detail: 'Error: UW API 500: SPY' },
      },
    );
  });

  it('treats an empty UW payload as a failed UW call', async () => {
    uwReturns({ QQQ: [] });

    const { body } = await run();

    expect(body).toMatchObject({
      status: 'partial',
      ndx: { uwFailed: true, written: 15 },
    });
    expect(metrics.increment).toHaveBeenCalledWith(
      'fetch_spx_candles_1m.empty_payload',
    );
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'fetch-spx-candles-1m: UW ETF bars unavailable',
      {
        level: 'warning',
        extra: {
          symbol: 'NDX',
          etf: 'QQQ',
          detail: 'UW returned no 1m QQQ candles',
        },
      },
    );
  });

  it('only counts closed ETF bars: UW’s newest bar waits even when the clock says it closed', async () => {
    // UW has not opened 09:45 yet, so its 09:44 bar is still forming: the
    // 09:44 Schwab row is written with volume 0 and counted etfNotClosed.
    uwReturns({ SPY: uwCandles('SPY', 0, CLOCK - 1) });

    const { body } = await run();

    const spx = rowsFor('SPX');
    expect(spx.at(-1)).toMatchObject({ timestamp: iso(14), volume: 0 });
    expect(spx.at(-2)).toMatchObject({
      timestamp: iso(13),
      volume: etfBar('SPY', 13).volume,
    });
    expect(body).toMatchObject({ spx: { etfNotClosed: 1, uwFailed: false } });
  });

  it('drops malformed UW candles, counts them and raises one Sentry warning per symbol', async () => {
    const candles = uwCandles('SPY');
    const bad = (i: number, edit: object) => ({
      ...candles.find((c) => c.start_time === iso(i))!,
      ...edit,
    });
    uwReturns({
      SPY: [
        ...candles.filter(
          (c) => ![iso(9), iso(10), iso(11), iso(12)].includes(c.start_time),
        ),
        { ...candles[0]!, start_time: 'not-a-time' },
        bad(9, { open: 'n/a' }),
        bad(10, { close: null }),
        bad(11, { volume: 12.5 }),
        bad(12, { volume: null }),
        // A repeat of a minute: the first one wins, not counted as malformed.
        bad(5, { volume: 1 }),
        // A pre-market candle is not a regular bar: skipped, not counted.
        { ...uwCandles('SPY', -5, -5)[0]!, open: 'n/a' },
      ],
    });
    // Already alerted this session: the log and the metric still fire.
    mockAlert.mockResolvedValue('suppressed');

    const { body } = await run();

    const fields = { startTime: 1, price: 2, volume: 2 };
    expect(body).toMatchObject({
      status: 'ok',
      spx: { malformed: 5, malformedFields: fields, etfNotClosed: 4 },
      ndx: {
        malformed: 0,
        malformedFields: { startTime: 0, price: 0, volume: 0 },
      },
    });
    expect(axiomEvent()).toMatchObject({ spx: { malformedFields: fields } });
    expect(rowsFor('SPX')[5]!.volume).toBe(etfBar('SPY', 5).volume);
    expect(mockAlert).toHaveBeenCalledExactlyOnceWith({
      cron: JOB,
      kind: 'malformed_uw_candle',
      symbol: 'SPX',
      date: TODAY,
      message: 'fetch-spx-candles-1m: malformed UW candles dropped',
      extra: { symbol: 'SPX', etf: 'SPY', malformed: 5, ...fields },
    });
    // The helper sends it: no second, per-run capture from the cron.
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      { symbol: 'SPX', malformed: 5 },
      'fetch-spx-candles-1m: dropped malformed candles',
    );
    expect(metrics.increment).toHaveBeenCalledWith(
      'fetch_spx_candles_1m.malformed',
    );
  });

  /** The ETF's day so far with an unusable open at 09:33. */
  const withBadOpen = (etf: Etf) =>
    uwCandles(etf).map((c) =>
      c.start_time === iso(3) ? { ...c, open: 'n/a' } : c,
    );

  it('raises the malformed alert for each symbol in the same session', async () => {
    uwReturns({ SPY: withBadOpen('SPY'), QQQ: withBadOpen('QQQ') });

    await run();

    expect(mockAlert).toHaveBeenCalledTimes(2);
    for (const [symbol, etf] of [
      ['SPX', 'SPY'],
      ['NDX', 'QQQ'],
    ]) {
      expect(mockAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'malformed_uw_candle',
          symbol,
          date: TODAY,
          extra: expect.objectContaining({ etf, malformed: 1, price: 1 }),
        }),
      );
    }
  });

  it('a malformed alert that throws is reported but fails neither the symbol nor the run', async () => {
    uwReturns({ SPY: withBadOpen('SPY'), QQQ: withBadOpen('QQQ') });
    const alertErr = new Error('boom');
    mockAlert.mockRejectedValueOnce(alertErr); // SPX's, the first raised

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'ok',
      failureCount: 0,
      spx: { failed: false },
      ndx: { failed: false, stored: 15 },
    });
    expect(mockAlert).toHaveBeenCalledTimes(2);
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(alertErr, {
      tags: { cron: JOB, symbol: 'SPX', step: 'monitoring' },
    });
  });

  it('drops a UW candle with a zero or negative price or volume', async () => {
    const candles = uwCandles('SPY');
    uwReturns({
      SPY: candles.map((c) =>
        c.start_time === iso(3)
          ? { ...c, low: '0' }
          : c.start_time === iso(4)
            ? { ...c, volume: -1 }
            : c,
      ),
    });

    const { body } = await run();

    expect(body).toMatchObject({
      spx: {
        malformed: 2,
        malformedFields: { startTime: 0, price: 1, volume: 1 },
      },
    });
  });

  it('counts a candle with both a bad price and a bad volume once, as price', async () => {
    uwReturns({
      SPY: uwCandles('SPY').map((c) =>
        c.start_time === iso(3) ? { ...c, open: 'n/a', volume: -1 } : c,
      ),
    });

    const { body } = await run();

    expect(body).toMatchObject({
      spx: {
        malformed: 1,
        malformedFields: { startTime: 0, price: 1, volume: 0 },
      },
    });
  });

  // ── Alerts ────────────────────────────────────────────────

  it('alerts once when a bar is revised outside the window', async () => {
    // 09:32 is outside the 10-minute window (09:35 on): listed and alerted,
    // not written. 09:42 is inside: rewritten and counted revised.
    const stored = storedRows('$SPX', 0, 14);
    stored[2]!.close = '4999.00';
    stored[12]!.close = '4999.00';
    storedReturns(stored);

    const { body } = await run();

    expect(rowsFor('SPX').map((r) => r.timestamp)).toEqual([iso(12)]);
    expect(body).toMatchObject({
      status: 'ok',
      spx: { written: 1, revised: 1, revisedOutsideWindow: 1 },
    });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert).toHaveBeenCalledWith({
      cron: JOB,
      kind: 'revised_outside_window',
      symbol: 'SPX',
      date: TODAY,
      message: expect.stringContaining(TODAY),
      extra: { minutes: [iso(2)] },
    });
  });

  it('alerts a fallback streak when Schwab fails outside a lapse', async () => {
    // 09:40-09:44 are stored etf_live and Schwab is still failing: the last
    // 5 stored minutes are all fallback bars.
    storedReturns([
      ...storedRows('$SPX', 0, 9),
      ...storedRows('$SPX', 10, 14, 'etf_live'),
    ]);
    schwabReturns({ $SPX: schwabFail('SCHWAB_API_502') });

    const { body } = await run();

    expect(body).toMatchObject({
      status: 'partial',
      spx: { streakAllFallback: true, failed: false },
    });
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert).toHaveBeenCalledWith({
      cron: JOB,
      kind: 'fallback_streak',
      symbol: 'SPX',
      date: TODAY,
      message: expect.stringContaining(TODAY),
      extra: { schwabFailed: true, schwabBars: 0 },
    });
  });

  it('an alert that throws is reported but does not fail the symbol', async () => {
    const stored = storedRows('$SPX', 0, 14);
    stored[2]!.close = '4999.00';
    storedReturns(stored);
    const alertErr = new Error('Sentry transport down');
    mockAlert.mockRejectedValue(alertErr);

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({ status: 'ok', spx: { failed: false } });
    expect(Sentry.captureException).toHaveBeenCalledWith(alertErr, {
      tags: { cron: JOB, symbol: 'SPX', step: 'monitoring' },
    });
  });

  // ── Data quality (all-zero volume) ────────────────────────

  it("checks the day's volume once per symbol when the day holds more than 10 rows", async () => {
    // 09:30-09:34 stored with volume 0 (outside the rewrite window, so kept)
    // plus 09:35-09:44 written: 15 rows, 10 with volume.
    const stored = storedRows('$SPX', 0, 4).map((r) => ({ ...r, volume: '0' }));
    storedReturns(stored);

    await run();

    expect(mockCheckDataQuality).toHaveBeenCalledTimes(2);
    expect(mockCheckDataQuality).toHaveBeenCalledWith({
      job: JOB,
      table: 'index_candles_1m',
      date: TODAY,
      sourceFilter: 'Schwab SPX bars, volume from SPY',
      total: 15,
      nonzero: 10,
    });
    expect(mockCheckDataQuality).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceFilter: 'Schwab NDX bars, volume from QQQ',
        total: 15,
        nonzero: 15,
      }),
    );
  });

  it('skips the volume check when the day holds 10 rows or fewer', async () => {
    vi.setSystemTime(new Date(at(10) + 3_000));

    await run();

    expect(rowsFor('SPX')).toHaveLength(10);
    expect(mockCheckDataQuality).not.toHaveBeenCalled();
  });

  it('a failed volume check is reported but does not fail the symbol', async () => {
    const qcErr = new Error('quality check failed');
    mockCheckDataQuality.mockRejectedValueOnce(qcErr);

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'ok',
      failureCount: 0,
      spx: { failed: false, stored: 15 },
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(qcErr, {
      tags: { cron: JOB, symbol: 'SPX', step: 'monitoring' },
    });
  });

  // ── Report ────────────────────────────────────────────────

  it('reports waitMs and lagS in the Axiom payload', async () => {
    await run();

    const event = axiomEvent();
    // No new top-level Axiom keys: reportCronRun puts waitMs (not an
    // existing column) and the spx / ndx objects in `meta`.
    expect(Object.keys(event).sort()).toEqual([
      'durationMs',
      'ndx',
      'spx',
      'status',
      'totalStored',
      'waitMs',
    ]);
    // The newest written bar (09:44) closed at 09:45:00 and was written at
    // 09:45:03.
    expect(event).toMatchObject({
      status: 'ok',
      waitMs: WAIT_MS,
      totalStored: 30,
      spx: { lagS: 3, uwFailed: false, schwabFailed: false, written: 15 },
      ndx: { lagS: 3 },
    });
  });

  // lagS says how late a bar was stored. A refresh of a minute that already
  // has a row is not a late bar: reporting its close as the lag would read as
  // a minutes-long delay on a healthy run.
  it("reports lagS null when the run only refreshes an older minute's volume", async () => {
    // Every closed minute is stored; 09:42's volume is stale (0), and UW now
    // has the minute's real volume. The run rewrites 09:42 and stores no new
    // minute.
    const spx = storedRows('$SPX', 0, 14);
    spx[12]!.volume = '0';
    storedReturns([...spx, ...storedRows('$NDX', 0, 14)]);

    const { body } = await run();

    expect(rowsFor('SPX').map((r) => r.timestamp)).toEqual([iso(12)]);
    expect(body).toMatchObject({
      status: 'ok',
      spx: { written: 1, revised: 0, stored: 1, lagS: null },
      ndx: { written: 0, lagS: null },
    });
    expect(axiomEvent()).toMatchObject({ spx: { lagS: null } });
  });

  it('measures lagS from the newest minute that had no row before the run', async () => {
    // 09:35 is missing (stored now, from a late Schwab bar) and 09:42's volume
    // is stale (refreshed). Only 09:35 is a newly stored minute, so the lag is
    // from its close (09:36:00) to the write (09:45:03): 543 s.
    const spx = storedRows('$SPX', 0, 14).filter(
      (r) => r.timestamp.getTime() !== at(5),
    );
    spx.find((r) => r.timestamp.getTime() === at(12))!.volume = '0';
    storedReturns(spx);

    const { body } = await run();

    expect(rowsFor('SPX').map((r) => r.timestamp)).toEqual([iso(5), iso(12)]);
    expect(body).toMatchObject({ spx: { written: 2, lagS: 543 } });
  });

  it('rounds waitMs to whole milliseconds', async () => {
    mockWait.mockResolvedValue(14_123.456);

    const { body } = await run();

    expect(body.waitMs).toBe(14_123);
  });

  // ── Failure modes (R4) ────────────────────────────────────

  it("one symbol's write rejects: partial, one Sentry event tagged with the symbol, the other stored", async () => {
    const spxWriteErr = new Error('DB insert failed: SPX');
    mockQuery.mockImplementation((_stmt: string, params: unknown[]) =>
      params[0] === 'SPX'
        ? Promise.reject(spxWriteErr)
        : Promise.resolve(loggedRows(params)),
    );

    const { res, body } = await run();

    // Partial keeps HTTP 200, so the Sentry cron monitor stays green.
    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 1,
      totalStored: 15,
      spx: { failed: true, stored: 0, error: String(spxWriteErr) },
      ndx: { failed: false, stored: 15 },
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(spxWriteErr, {
      tags: { cron: JOB, symbol: 'SPX' },
    });
    expect(metrics.increment).toHaveBeenCalledWith(
      'fetch_spx_candles_1m.store_error',
    );
    expect(axiomEvent()).toMatchObject({ status: 'partial', totalStored: 15 });
  });

  it('a rejected write stops that symbol’s later writes and is captured once', async () => {
    // SPX has Schwab, fallback and demotion rows; the first write rejects.
    storedReturns(storedRows('$SPX', 0, 10));
    schwabReturns({
      $SPX: pricehistory('$SPX', 0, CLOCK, (i) =>
        i >= 10 && i <= 12
          ? { open: 7000, high: 7000, low: 7000, close: 7000 }
          : {},
      ),
    });
    const writeErr = new Error('Neon outage');
    mockQuery.mockImplementation((_stmt: string, params: unknown[]) =>
      params[0] === 'SPX'
        ? Promise.reject(writeErr)
        : Promise.resolve(loggedRows(params)),
    );

    await run();

    expect(writesFor('SPX')).toHaveLength(1);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('a later write rejecting keeps the rows the earlier write stored in the count', async () => {
    // SPX has Schwab rows (09:43-09:44), fallback rows and a demotion; the
    // Schwab write lands, then the fallback write rejects.
    storedReturns(storedRows('$SPX', 0, 10));
    schwabReturns({
      $SPX: pricehistory('$SPX', 0, CLOCK, (i) =>
        i >= 10 && i <= 12
          ? { open: 7000, high: 7000, low: 7000, close: 7000 }
          : {},
      ),
    });
    const writeErr = new Error('Neon outage mid-run');
    mockQuery.mockImplementation((stmt: string, params: unknown[]) =>
      params[0] === 'SPX' &&
      fenceOf(stmt) === "index_candles_1m.source = 'etf_live'"
        ? Promise.reject(writeErr)
        : Promise.resolve(loggedRows(params)),
    );

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(writesFor('SPX')).toHaveLength(2);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 1,
      totalStored: 17,
      spx: { stored: 2, lagS: 3, failed: true, error: String(writeErr) },
      ndx: { stored: 15 },
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(writeErr, {
      tags: { cron: JOB, symbol: 'SPX' },
    });
  });

  it('both writes reject: 500, status error', async () => {
    const writeErr = {
      SPX: new Error('Neon outage: SPX'),
      NDX: new Error('Neon outage: NDX'),
    };
    mockQuery.mockImplementation((_stmt: string, params: unknown[]) =>
      Promise.reject(writeErr[params[0] as Stored]),
    );

    const { res, body } = await run();

    // 500 is what turns the Sentry cron monitor red (withCronCheckin keys
    // the check-in on statusCode >= 400).
    expect(res._status).toBe(500);
    expect(body).toMatchObject({
      status: 'error',
      failureCount: 2,
      totalStored: 0,
    });
    expect(axiomEvent()).toMatchObject({ status: 'error', totalStored: 0 });
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
    expect(Sentry.captureException).toHaveBeenCalledWith(writeErr.SPX, {
      tags: { cron: JOB, symbol: 'SPX' },
    });
    expect(Sentry.captureException).toHaveBeenCalledWith(writeErr.NDX, {
      tags: { cron: JOB, symbol: 'NDX' },
    });
  });

  it('stored-rows read rejects: 500, Sentry, nothing written', async () => {
    const neonDown = new Error('Neon: connection terminated');
    mockSql.mockRejectedValueOnce(neonDown);

    const { res } = await run();

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal error' });
    expect(axiomEvent()).toEqual({
      status: 'error',
      error: 'Neon: connection terminated',
      durationMs: expect.any(Number),
    });
    expect(Sentry.captureException).toHaveBeenCalledWith(neonDown);
    expect(logger.error).toHaveBeenCalledWith(
      { err: neonDown },
      'fetch-spx-candles-1m error',
    );
    expect(mockSchwabFetch).not.toHaveBeenCalled();
    expect(mockUwFetch).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  // The top-level catch reports `err.message` for an Error and `String(err)`
  // for anything else a read may reject with.
  it('stored-rows read rejects with a non-Error value: 500, the value reported as text', async () => {
    mockSql.mockRejectedValueOnce('Neon: connection terminated');

    const { res } = await run();

    expect(res._status).toBe(500);
    expect(res._json).toEqual({ error: 'Internal error' });
    expect(axiomEvent()).toEqual({
      status: 'error',
      error: 'Neon: connection terminated',
      durationMs: expect.any(Number),
    });
    expect(Sentry.captureException).toHaveBeenCalledWith(
      'Neon: connection terminated',
    );
    expect(logger.error).toHaveBeenCalledWith(
      { err: 'Neon: connection terminated' },
      'fetch-spx-candles-1m error',
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('a Schwab fetch that throws is captured once and falls back like a failed call', async () => {
    // schwabFetch returns ok:false for every expected failure, so a reject is
    // a bug inside the helper: captured, tagged with the symbol. It is still
    // a failed Schwab call, and the fallback is for exactly that (spec 2.4):
    // 09:40-09:44 get fallback bars from the reference.
    const unexpected = new Error('schwabFetch crashed');
    storedReturns(storedRows('$SPX', 0, 9));
    schwabReturns({ $SPX: unexpected });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'partial',
      failureCount: 0,
      spx: {
        schwabFailed: true,
        reason: 'schwab_error',
        ratio: 'reference',
        fallbackWritten: 5,
        failed: false,
      },
      ndx: { schwabFailed: false, written: 15 },
    });
    expect(body.spx.error).toBeUndefined();
    expect(rowsFor('SPX').map((r) => [r.timestamp, r.source])).toEqual(
      [10, 11, 12, 13, 14].map((i) => [iso(i), 'etf_live']),
    );
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(unexpected, {
      tags: { cron: JOB, symbol: 'SPX' },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      {
        err: unexpected,
        symbol: 'SPX',
        label: 'schwab $SPX pricehistory',
      },
      'fetch-spx-candles-1m: Schwab call threw',
    );
    expect(mockSchwabFetch).not.toHaveBeenCalledWith(
      expect.stringMatching(/^\/quotes/),
    );
  });

  it('every Schwab call throwing with no reference: 500, each throw captured once', async () => {
    // Both /pricehistory calls and the one shared /quotes call throw; with
    // nothing stored there is no reference, so no minute can be written.
    const unexpected = new Error('schwabFetch crashed');
    mockSchwabFetch.mockRejectedValue(unexpected);

    const { res, body } = await run();

    expect(res._status).toBe(500);
    expect(body).toMatchObject({
      status: 'error',
      failureCount: 2,
      spx: { schwabFailed: true, reason: 'schwab_error', empty: 15 },
      ndx: { schwabFailed: true, reason: 'schwab_error', empty: 15 },
    });
    expect(body.reason).toBeUndefined();
    expect(mockSchwabFetch).toHaveBeenCalledTimes(3);
    expect(Sentry.captureException).toHaveBeenCalledTimes(3);
    expect(Sentry.captureException).toHaveBeenCalledWith(unexpected, {
      tags: { cron: JOB, symbol: 'SPX' },
    });
    expect(Sentry.captureException).toHaveBeenCalledWith(unexpected, {
      tags: { cron: JOB, symbol: 'NDX' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  // ── Sentry cron monitor (withCronCheckin, slug unchanged) ─

  describe('Sentry cron check-ins', () => {
    const originalDsn = process.env.SENTRY_DSN;
    const originalSecret = process.env.CRON_SECRET;
    const fetchMock = vi.fn();

    beforeEach(() => {
      process.env.SENTRY_DSN = 'https://pubkey@o1.ingest.us.sentry.io/42';
      process.env.CRON_SECRET = 'test-secret';
      // Check-ins go out only in production.
      vi.stubEnv('VERCEL_ENV', 'production');
      _resetDsnCacheForTest();
      fetchMock.mockResolvedValue(new Response(null, { status: 202 }));
      vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      if (originalDsn === undefined) delete process.env.SENTRY_DSN;
      else process.env.SENTRY_DSN = originalDsn;
      if (originalSecret === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = originalSecret;
      _resetDsnCacheForTest();
    });

    /** The check-in POSTs, in order: [url, body]. */
    async function checkIns(count: number) {
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(count));
      return fetchMock.mock.calls.map(([url, init]) => ({
        url: url as string,
        body: JSON.parse((init as { body: string }).body) as {
          monitor_slug: string;
          status: string;
        },
      }));
    }

    /** The cron_health events withCronCheckin filed for this run. */
    const healthEvents = () =>
      vi.mocked(Sentry.captureMessage).mock.calls.filter(isCronHealthCall);

    /** withCronCheckin files one cron_health event for the 500. */
    function expectStatusErrorEvent() {
      expect(healthEvents()).toEqual([
        [
          `Cron ${JOB} responded 500`,
          cronHealthEvent(JOB, 'cron-status-error'),
        ],
      ]);
    }

    it('checks in under the fetch-spx-candles-1m slug and stays ok on a partial run', async () => {
      uwReturns({ QQQ: new Error('UW API 500: QQQ') });

      await handler(AUTHORIZED_REQ(), mockResponse());

      const calls = await checkIns(2);
      expect(calls.map((c) => c.body.monitor_slug)).toEqual([JOB, JOB]);
      expect(calls[0]!.url).toContain(`/cron/${JOB}/`);
      expect(calls.map((c) => c.body.status)).toEqual(['in_progress', 'ok']);
      // A 200 partial run files no cron_health event.
      expect(healthEvents()).toEqual([]);
    });

    it('sends an error check-in when both symbols store nothing', async () => {
      schwabReturns({
        $SPX: schwabFail('SCHWAB_API_502'),
        $NDX: schwabFail('SCHWAB_API_502'),
        quotes: schwabFail('SCHWAB_API_502'),
      });

      await handler(AUTHORIZED_REQ(), mockResponse());

      const calls = await checkIns(2);
      expect(calls.map((c) => c.body.status)).toEqual(['in_progress', 'error']);
      expectStatusErrorEvent();
    });

    it('sends an error check-in when the Schwab fetch throws', async () => {
      mockSchwabFetch.mockRejectedValue(new Error('Redis: ECONNRESET'));

      await handler(AUTHORIZED_REQ(), mockResponse());

      // Nothing stored, so no reference: no minute can be written. Each
      // throw is captured: two /pricehistory calls and the shared /quotes.
      const calls = await checkIns(2);
      expect(calls.map((c) => c.body.status)).toEqual(['in_progress', 'error']);
      expect(Sentry.captureException).toHaveBeenCalledTimes(3);
      expectStatusErrorEvent();
    });

    it('sends an error check-in on a Schwab lapse, with no exception filed', async () => {
      schwabReturns({ $SPX: LOGGED_OUT, $NDX: LOGGED_OUT });

      await handler(AUTHORIZED_REQ(), mockResponse());

      // The monitor goes red (it opens one incident after its failure
      // threshold) while Sentry gets no per-minute exception events.
      const calls = await checkIns(2);
      expect(calls.map((c) => c.body.status)).toEqual(['in_progress', 'error']);
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expectStatusErrorEvent();
    });
  });
});
