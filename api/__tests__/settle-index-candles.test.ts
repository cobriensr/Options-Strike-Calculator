// @vitest-environment node

/**
 * settle-index-candles, the nightly fill and settle of index_candles_1m from
 * Schwab's own $SPX / $NDX minute bars (spec docs/superpowers/specs/
 * 2026-12-05-index-candles-schwab-design.md, section 4). The planning rules
 * are tested in index-candles-settle.test.ts; this file drives the handler:
 * the floor and the session window, the reads, the request, what is written
 * under which fence, the alerts, and how each failure surfaces. The database,
 * Schwab and the alerts are mocked at their modules; the real cronGuard,
 * withCronInstrumentation and bulkUpsert run, on a faked clock.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  cronHealthEvent,
  isCronHealthCall,
  mockRequest,
  mockResponse,
} from './helpers';

// Three tagged-template reads on mockSql (the floor, the stored rows, the ETF
// bars), then the real bulkUpsert, which calls `sql.query()` once per symbol
// and session: a session has at most 390 rows, under its 500-row chunk.
const mockQuery = vi.fn();
const mockSql = Object.assign(vi.fn(), {
  query: mockQuery,
  transaction: vi.fn(),
});

const { mockAlert } = vi.hoisted(() => ({ mockAlert: vi.fn() }));

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// cronGuard reports a failed secret check through this module; its own test
// covers what it reports.
vi.mock('../_lib/auth-failure.js', () => ({ reportSecretMismatch: vi.fn() }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
  metrics: {
    increment: vi.fn(),
    cronDeadlineBudget: vi.fn(),
    cronDeadlineMissing: vi.fn(),
  },
}));

vi.mock('../_lib/axiom.js', () => ({ reportCronRun: vi.fn() }));

// In production the wrappers write each run's state to Upstash (Phase 1c,
// docs/superpowers/specs/2026-12-12-cron-monitor-trim.md), and this file
// stubs production for the check-ins. A null streak tags an event open.
vi.mock('../_lib/cron-state.js', () => ({
  startCronRun: vi.fn(async (): Promise<void> => undefined),
  endCronRun: vi.fn(async (): Promise<number | null> => null),
  countCronFailure: vi.fn(async (): Promise<number | null> => null),
}));

vi.mock('../_lib/schwab-fetch.js', () => ({ schwabFetch: vi.fn() }));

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

import handler from '../cron/settle-index-candles.js';
import { _resetDsnCacheForTest } from '../_lib/cron-instrumentation.js';
import { Sentry } from '../_lib/sentry.js';
import { reportCronRun } from '../_lib/axiom.js';
import { schwabFetch } from '../_lib/schwab-fetch.js';
import { parsePriceHistory } from '../_lib/schwab-minute-bars.js';
import { sessionWindowIso } from '../_lib/closed-buckets.js';
import { regularMinutes } from '../_lib/index-bar-rules.js';

const actualMinuteBars = await vi.importActual<
  typeof import('../_lib/schwab-minute-bars.js')
>('../_lib/schwab-minute-bars.js');

// ── Fixtures ──────────────────────────────────────────────────

const JOB = 'settle-index-candles';
const MIN = 60_000;

/** The wrapper's one cron_health event for a failed run. */
function expectOneHealthEvent(
  message: string,
  kind: 'cron-exception' | 'cron-status-error',
) {
  expect(
    vi.mocked(Sentry.captureMessage).mock.calls.filter(isCronHealthCall),
  ).toEqual([[message, cronHealthEvent(JOB, kind)]]);
}

// Tuesday 2026-12-08 in EST: 21:10Z is 16:10 ET, after the close. The settle
// pass takes the 5 sessions before the run's ET date, the fill pass the date.
const RUN_AT = new Date('2026-12-08T21:10:00.000Z');
const TODAY = '2026-12-08';
const PRIOR = [
  '2026-12-01',
  '2026-12-02',
  '2026-12-03',
  '2026-12-04',
  '2026-12-07',
];
const SESSIONS = [...PRIOR, TODAY];
/** Older than every session above: nothing is cut. */
const FLOOR = '2026-11-30';

type IndexSym = '$SPX' | '$NDX';
type Stored = 'SPX' | 'NDX';
type Etf = 'SPY' | 'QQQ';

const SYM_OF = { SPX: '$SPX', NDX: '$NDX' } as const;
const ETF_OF = { SPX: 'SPY', NDX: 'QQQ' } as const;
const INDEX_BASE = { $SPX: 6000, $NDX: 21000 } as const;
const ETF_BASE = { SPY: 600, QQQ: 500 } as const;

/** Start (epoch ms) and ISO of regular minute `i` of `day` (0 = 09:30 ET). */
const at = (day: string, i: number): number =>
  Date.parse(sessionWindowIso(day).openIso) + i * MIN;
const iso = (day: string, i: number): string =>
  new Date(at(day, i)).toISOString();
const minuteCount = (day: string): number => regularMinutes(day).length;
const range = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, k) => from + k);

/** A DATE as Neon returns it: a JS Date at UTC midnight. */
const pgDate = (day: string): Date => new Date(`${day}T00:00:00.000Z`);

/** Schwab's bar for minute `i`: it moves every minute, so it is never flat. */
function indexBar(sym: IndexSym, i: number) {
  const b = INDEX_BASE[sym] + i;
  return { open: b, high: b + 1, low: b - 1, close: b + 0.5 };
}

/** The ETF's bar for minute `i` (`etf_candles_1m`). */
function etfBar(etf: Etf, i: number) {
  const b = ETF_BASE[etf] + i;
  return {
    open: b,
    high: b + 0.5,
    low: b - 0.5,
    close: b + 0.25,
    volume: 1000 + i,
  };
}

interface Candle {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  datetime: number;
}

/** Each regular minute `i` of each of `days`, through `make` (null drops it). */
function perMinute<T>(
  days: readonly string[],
  make: (day: string, i: number) => T | null,
): T[] {
  return days.flatMap((day) =>
    range(0, minuteCount(day) - 1).flatMap((i) => {
      const value = make(day, i);
      return value === null ? [] : [value];
    }),
  );
}

/** Schwab's /pricehistory answer: every regular minute of `days`, edited. */
function pricehistory(
  sym: IndexSym,
  days: readonly string[] = SESSIONS,
  edit: (day: string, i: number, c: Candle) => Candle | null = (_d, _i, c) => c,
) {
  const candles = perMinute(days, (day, i) =>
    edit(day, i, { ...indexBar(sym, i), volume: 0, datetime: at(day, i) }),
  );
  return { ok: true as const, data: { symbol: sym, empty: false, candles } };
}

const schwabFail = (code: string, status = 502) => ({
  ok: false as const,
  status,
  error: `[${code}] Schwab failure`,
  code,
});
const LOGGED_OUT = schwabFail('SCHWAB_TOKEN_EXPIRED', 401);

type SchwabAnswer =
  | { ok: true; data: unknown }
  | { ok: false; status: number; error: string; code: string };

/** Route `schwabFetch` by the path's `symbol`; one left out answers `days`. */
function schwabReturns(
  by: Partial<Record<IndexSym, SchwabAnswer | Error>> = {},
  days: readonly string[] = SESSIONS,
) {
  vi.mocked(schwabFetch).mockImplementation(((path: string) => {
    const sym = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get(
      'symbol',
    ) as IndexSym;
    const answer = by[sym] ?? pricehistory(sym, days);
    return answer instanceof Error
      ? Promise.reject(answer)
      : Promise.resolve(answer);
  }) as never);
}

type StoredRow = {
  symbol: Stored;
  date: Date;
  timestamp: Date;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
  source: string | null;
};

/**
 * Stored regular rows of both symbols for `days`, as Neon returns them (DATE
 * and TIMESTAMPTZ as Dates, NUMERIC and BIGINT as strings): Schwab's bar with
 * the ETF's volume, `source = 'schwab'`, unless `edit` changes or drops one.
 */
function storedRows(
  days: readonly string[],
  edit: (
    symbol: Stored,
    day: string,
    i: number,
    row: StoredRow,
  ) => StoredRow | null = (_s, _d, _i, row) => row,
): StoredRow[] {
  return (['SPX', 'NDX'] as const).flatMap((symbol) =>
    perMinute(days, (day, i) => {
      const b = indexBar(SYM_OF[symbol], i);
      return edit(symbol, day, i, {
        symbol,
        date: pgDate(day),
        timestamp: new Date(at(day, i)),
        open: b.open.toFixed(2),
        high: b.high.toFixed(2),
        low: b.low.toFixed(2),
        close: b.close.toFixed(2),
        volume: String(etfBar(ETF_OF[symbol], i).volume),
        source: 'schwab',
      });
    }),
  );
}

type EtfRow = {
  ticker: Etf;
  timestamp: Date;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string | null;
};

/** `etf_candles_1m` rows of SPY and QQQ for `days`, as Neon returns them. */
function etfRows(
  days: readonly string[],
  edit: (ticker: Etf, day: string, i: number, row: EtfRow) => EtfRow | null = (
    _t,
    _d,
    _i,
    row,
  ) => row,
): EtfRow[] {
  return (['SPY', 'QQQ'] as const).flatMap((ticker) =>
    perMinute(days, (day, i) => {
      const b = etfBar(ticker, i);
      return edit(ticker, day, i, {
        ticker,
        timestamp: new Date(at(day, i)),
        open: b.open.toFixed(2),
        high: b.high.toFixed(2),
        low: b.low.toFixed(2),
        close: b.close.toFixed(2),
        volume: String(b.volume),
      });
    }),
  );
}

/** Queue the run's three reads, in order: the floor, the stored rows, the ETF bars. */
function queueReads({
  floor = FLOOR,
  stored = storedRows(SESSIONS),
  etf = etfRows(SESSIONS),
}: {
  floor?: string | null;
  stored?: unknown[];
  etf?: unknown[];
} = {}) {
  mockSql
    .mockResolvedValueOnce([{ floor: floor === null ? null : pgDate(floor) }])
    .mockResolvedValueOnce(stored)
    .mockResolvedValueOnce(etf);
}

/** One tagged-template read: its SQL text and bound values. */
function readCall(n: number) {
  const [strings, ...values] = mockSql.mock.calls[n]!;
  return { text: (strings as readonly string[]).join('?'), values };
}

/** One logged row per row written: bulkUpsert counts them as inserted. */
const loggedRows = (params: unknown[]) =>
  Array.from({ length: Math.floor(params.length / 10) }, () => ({
    inserted: true,
  }));

interface WriteCall {
  stmt: string;
  params: unknown[];
}

/** Every statement bulkUpsert issued, in order. */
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
  const count = Math.floor(params.length / cols.length);
  return Array.from({ length: count }, (_, r) =>
    Object.fromEntries(cols.map((c, j) => [c, params[r * cols.length + j]])),
  );
}

/** The session each of a symbol's statements wrote, in order. */
const writtenDays = (symbol: Stored): unknown[] =>
  writesFor(symbol).map((w) => decodeRows(w)[0]!.date);

/** The `conflictWhere` fence a statement carries. */
function fenceOf(stmt: string): string | undefined {
  return /AND \((index_candles_1m\.source [^)]*)\)/.exec(stmt)?.[1];
}

/** The `startDate` / `endDate` of each /pricehistory request, by symbol. */
function requests() {
  return vi.mocked(schwabFetch).mock.calls.map(([path]) => {
    const q = new URLSearchParams(path.slice(path.indexOf('?') + 1));
    return {
      symbol: q.get('symbol'),
      start: Number(q.get('startDate')),
      end: Number(q.get('endDate')),
    };
  });
}

type Body = Record<string, any>;

async function run(
  query: Record<string, string> = {},
  authorization = 'Bearer test-secret',
) {
  const res = mockResponse();
  await handler(
    mockRequest({ method: 'GET', headers: { authorization }, query } as never),
    res,
  );
  return { res, body: res._json as Body };
}

/** The alert calls, as their argument objects. */
const alerts = () =>
  mockAlert.mock.calls.map(
    ([a]) =>
      a as {
        cron: string;
        kind: string;
        symbol: string;
        date: string;
        message: string;
        extra: Record<string, unknown>;
      },
  );

describe('settle-index-candles', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.query = mockQuery;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(RUN_AT);
    process.env = { ...originalEnv };
    process.env.CRON_SECRET = 'test-secret';
    vi.mocked(parsePriceHistory).mockImplementation(
      actualMinuteBars.parsePriceHistory,
    );
    mockAlert.mockResolvedValue('sent');
    mockQuery.mockImplementation((_stmt: string, params: unknown[]) =>
      Promise.resolve(loggedRows(params)),
    );
    schwabReturns();
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  // ── Guard and gate ───────────────────────────────────────────

  it('returns 401 without the cron bearer and reads nothing', async () => {
    const { res } = await run({}, 'Bearer wrong');

    expect(res._status).toBe(401);
    expect(mockSql).not.toHaveBeenCalled();
    expect(schwabFetch).not.toHaveBeenCalled();
  });

  it('skips a market holiday without ?force=1', async () => {
    vi.setSystemTime(new Date('2026-11-26T21:10:00.000Z')); // Thanksgiving

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({ skipped: true });
    expect(mockSql).not.toHaveBeenCalled();
    expect(schwabFetch).not.toHaveBeenCalled();
  });

  // ── The floor and the sessions ───────────────────────────────

  it('does nothing before the first switched session', async () => {
    queueReads({ floor: null });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      job: JOB,
      status: 'success',
      reason: 'no_switched_session_yet',
      floor: null,
      sessions: [],
    });
    // Only the floor was read: the first session the switched live cron wrote.
    expect(mockSql).toHaveBeenCalledTimes(1);
    const floor = readCall(0);
    expect(floor.text).toContain('MIN(date)');
    expect(floor.text).toContain('FROM index_candles_1m_revisions');
    expect(floor.values).toEqual(['fetch-spx-candles-1m']);
    expect(schwabFetch).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('settles the 5 sessions before today and fills today', async () => {
    // Today: minutes 200-202 are fallback bars, minute 300 was never stored.
    queueReads({
      stored: storedRows(SESSIONS, (_s, day, i, row) => {
        if (day !== TODAY) return row;
        if (i === 300) return null;
        return i >= 200 && i <= 202
          ? { ...row, close: '9999.00', source: 'etf_live' }
          : row;
      }),
    });

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'success',
      floor: FLOOR,
      sessions: SESSIONS,
      today: TODAY,
    });
    expect(body.reason).toBeUndefined();

    // One /pricehistory request per symbol over every session in play: the
    // first open (09:30 EST = 14:30Z) less an hour to the last close (16:00
    // EST = 21:00Z) plus an hour.
    expect(requests()).toEqual([
      {
        symbol: '$SPX',
        start: Date.parse('2026-12-01T13:30:00.000Z'),
        end: Date.parse('2026-12-08T22:00:00.000Z'),
      },
      {
        symbol: '$NDX',
        start: Date.parse('2026-12-01T13:30:00.000Z'),
        end: Date.parse('2026-12-08T22:00:00.000Z'),
      },
    ]);

    for (const symbol of ['SPX', 'NDX'] as const) {
      // The fill pass first, then each prior session oldest first: one
      // statement per symbol and session.
      expect(writtenDays(symbol)).toEqual([TODAY, ...PRIOR]);
      const [fill, ...settles] = writesFor(symbol);
      expect(decodeRows(fill!).map((r) => r.timestamp)).toEqual([
        iso(TODAY, 200),
        iso(TODAY, 201),
        iso(TODAY, 202),
        iso(TODAY, 300),
      ]);
      for (const s of settles) expect(decodeRows(s)).toHaveLength(390);
    }

    // A filled row is Schwab's bar with the ETF's volume, all as numbers.
    expect(decodeRows(writesFor('SPX')[0]!)[0]).toEqual({
      symbol: 'SPX',
      date: TODAY,
      timestamp: iso(TODAY, 200),
      open: 6200,
      high: 6201,
      low: 6199,
      close: 6200.5,
      volume: 1200,
      market_time: 'r',
      source: 'schwab',
    });

    expect(body.spx).toMatchObject({
      symbol: 'SPX',
      filled: 4,
      unfilled: 0,
      settled: 5,
      incomplete: 0,
      haltMinutes: 0,
      revisedSchwab: 0,
      healed: 0,
      stored: 4 + 5 * 390,
    });
    expect(body.spx.failure).toBeUndefined();
    expect(body.spx.sessions).toHaveLength(5);
    expect(body.spx.sessions[0]).toEqual({
      date: '2026-12-01',
      status: 'settled',
      rows: 390,
      haltMinutes: [],
      missing: 0,
      untrusted: 0,
      zeroBars: 0,
      revisedSchwab: 0,
      healed: 0,
    });
    expect(body.ndx).toMatchObject({ filled: 4, settled: 5 });
    expect(body.rows).toBe(2 * (4 + 5 * 390));
    expect(mockAlert).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(reportCronRun).toHaveBeenCalledWith(
      JOB,
      expect.objectContaining({ status: 'success', floor: FLOOR }),
    );
  });

  it('reads the stored rows and the ETF bars of the sessions in play', async () => {
    queueReads();

    await run();

    expect(mockSql).toHaveBeenCalledTimes(3);
    const stored = readCall(1);
    expect(stored.text).toContain('FROM index_candles_1m');
    expect(stored.text).toContain("market_time = 'r'");
    expect(stored.values).toEqual([['SPX', 'NDX'], SESSIONS]);
    const etf = readCall(2);
    expect(etf.text).toContain('FROM etf_candles_1m');
    expect(etf.values).toEqual([
      ['SPY', 'QQQ'],
      '2026-12-01T13:30:00.000Z',
      '2026-12-08T22:00:00.000Z',
    ]);
  });

  it('never settles a session before the floor', async () => {
    const fromFloor = ['2026-12-03', '2026-12-04', '2026-12-07', TODAY];
    queueReads({
      floor: '2026-12-03',
      stored: storedRows(fromFloor),
      etf: etfRows(fromFloor),
    });
    schwabReturns({}, fromFloor);

    const { body } = await run();

    expect(body.status).toBe('success');
    expect(body.sessions).toEqual(fromFloor);
    // Today is fully stored as Schwab rows, so its fill pass writes nothing.
    expect(writtenDays('SPX')).toEqual([
      '2026-12-03',
      '2026-12-04',
      '2026-12-07',
    ]);
    expect(writtenDays('NDX')).toEqual([
      '2026-12-03',
      '2026-12-04',
      '2026-12-07',
    ]);
    // The reads and the request start at the floor's session too.
    expect(readCall(1).values[1]).toEqual(fromFloor);
    expect(readCall(2).values[1]).toBe('2026-12-03T13:30:00.000Z');
    expect(requests().map((r) => r.start)).toEqual([
      Date.parse('2026-12-03T13:30:00.000Z'),
      Date.parse('2026-12-03T13:30:00.000Z'),
    ]);
  });

  it('on the first switched evening, fills today and settles nothing', async () => {
    queueReads({
      floor: TODAY,
      stored: storedRows([TODAY], (_s, _d, i, row) =>
        i === 10 || i === 11 ? { ...row, source: 'etf_live' } : row,
      ),
      etf: etfRows([TODAY]),
    });
    schwabReturns({}, [TODAY]);

    const { body } = await run();

    expect(body).toMatchObject({ status: 'success', sessions: [TODAY] });
    expect(writtenDays('SPX')).toEqual([TODAY]);
    expect(decodeRows(writesFor('SPX')[0]!).map((r) => r.timestamp)).toEqual([
      iso(TODAY, 10),
      iso(TODAY, 11),
    ]);
    expect(body.spx).toMatchObject({ filled: 2, settled: 0, sessions: [] });
    expect(requests()[0]!.start).toBe(Date.parse('2026-12-08T13:30:00.000Z'));
  });

  it('does nothing when no session is on or after the floor', async () => {
    queueReads({ floor: '2026-12-09' });

    const { body } = await run();

    expect(body).toMatchObject({
      status: 'success',
      reason: 'no_session_since_floor',
      floor: '2026-12-09',
      sessions: [],
    });
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(schwabFetch).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each([
    {
      regime: 'January, EST',
      runAt: '2026-01-20T21:10:00.000Z', // 16:10 ET; Monday 01-19 is MLK Day
      today: '2026-01-20',
      prior: [
        '2026-01-12',
        '2026-01-13',
        '2026-01-14',
        '2026-01-15',
        '2026-01-16',
      ],
      openIso: '2026-01-20T14:30:00.000Z',
      start: '2026-01-12T13:30:00.000Z',
      end: '2026-01-20T22:00:00.000Z',
    },
    {
      regime: 'July, EDT',
      runAt: '2026-07-07T21:10:00.000Z', // 17:10 ET; Friday 07-03 is closed
      today: '2026-07-07',
      prior: [
        '2026-06-29',
        '2026-06-30',
        '2026-07-01',
        '2026-07-02',
        '2026-07-06',
      ],
      openIso: '2026-07-07T13:30:00.000Z',
      start: '2026-06-29T12:30:00.000Z',
      end: '2026-07-07T21:00:00.000Z',
    },
  ])(
    'settle sessions in EST and EDT: $regime',
    async ({ runAt, today, prior, openIso, start, end }) => {
      vi.setSystemTime(new Date(runAt));
      const days = [...prior, today];
      // Nothing stored for the run's own day yet: the fill pass takes it all.
      queueReads({
        floor: '2025-12-01',
        stored: storedRows(prior),
        etf: etfRows(days),
      });
      schwabReturns({}, days);

      const { body } = await run();

      expect(body).toMatchObject({ status: 'success', sessions: days, today });
      expect(writtenDays('SPX')).toEqual([today, ...prior]);
      const fill = decodeRows(writesFor('SPX')[0]!);
      expect(fill).toHaveLength(390);
      expect(fill[0]!.timestamp).toBe(openIso);
      expect(requests()[0]).toEqual({
        symbol: '$SPX',
        start: Date.parse(start),
        end: Date.parse(end),
      });
    },
  );

  it('a forced weekend run settles the 5 sessions before it and fills nothing', async () => {
    vi.setSystemTime(new Date('2026-12-12T21:10:00.000Z')); // Saturday
    const prior = [
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
    ];
    queueReads({ stored: storedRows(prior), etf: etfRows(prior) });
    schwabReturns({}, prior);

    const { body } = await run({ force: '1' });

    expect(body).toMatchObject({
      status: 'success',
      sessions: prior,
      today: null,
    });
    expect(writtenDays('SPX')).toEqual(prior);
    expect(body.spx).toMatchObject({ filled: 0, unfilled: 0, settled: 5 });
  });

  it('settles a half day in the window with its 210 rows', async () => {
    // Tuesday 2026-12-01: the window holds Black Friday 11-27 (close 13:00
    // ET) and skips Thanksgiving 11-26.
    vi.setSystemTime(new Date('2026-12-01T21:10:00.000Z'));
    const prior = [
      '2026-11-23',
      '2026-11-24',
      '2026-11-25',
      '2026-11-27',
      '2026-11-30',
    ];
    const days = [...prior, '2026-12-01'];
    queueReads({
      floor: '2025-12-01',
      stored: storedRows(days),
      etf: etfRows(days),
    });
    // Schwab also answers flat bars after the half day's close (11-27 held
    // 19 for SPX): out of the session, they neither add rows nor distrust it.
    const answer = pricehistory('$SPX', days);
    const close = Date.parse('2026-11-27T18:00:00.000Z'); // 13:00 ET
    for (let k = 0; k < 19; k++) {
      answer.data.candles.push({
        open: 6100,
        high: 6100,
        low: 6100,
        close: 6100,
        volume: 0,
        datetime: close + k * MIN,
      });
    }
    schwabReturns({ $SPX: answer }, days);

    const { body } = await run();

    expect(body).toMatchObject({ status: 'success', sessions: days });
    expect(writtenDays('SPX')).toEqual(prior);
    const halfDay = decodeRows(writesFor('SPX')[3]!);
    expect(halfDay[0]!.date).toBe('2026-11-27');
    expect(halfDay).toHaveLength(210);
    expect(halfDay.at(-1)!.timestamp).toBe('2026-11-27T17:59:00.000Z');
    expect(body.spx.sessions[3]).toMatchObject({
      date: '2026-11-27',
      status: 'settled',
      rows: 210,
    });
  });

  // ── What is written ──────────────────────────────────────────

  it('fences the fill pass to etf_live and the settle to non-NULL rows', async () => {
    queueReads({
      stored: storedRows(SESSIONS, (symbol, day, i, row) => {
        if (day === TODAY && i === 5) return { ...row, source: 'etf_live' };
        // A row written before migration #216: never planned, never written.
        if (symbol === 'SPX' && day === '2026-12-03' && i === 5) {
          return { ...row, close: '1.00', source: null };
        }
        return row;
      }),
    });

    await run();

    const [fill, ...settles] = writesFor('SPX');
    expect(fenceOf(fill!.stmt)).toBe("index_candles_1m.source = 'etf_live'");
    expect(settles).toHaveLength(5);
    for (const s of settles) {
      expect(fenceOf(s.stmt)).toBe('index_candles_1m.source IS NOT NULL');
    }
    for (const w of writeCalls()) {
      expect(w.stmt).toContain(
        'INSERT INTO index_candles_1m (symbol, date, timestamp, open, high, low, close, volume, market_time, source)',
      );
      expect(w.stmt).toContain(
        'ON CONFLICT (symbol, date, timestamp) DO UPDATE SET open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low, close = EXCLUDED.close, volume = EXCLUDED.volume, market_time = EXCLUDED.market_time, source = EXCLUDED.source',
      );
      expect(w.stmt).toContain('INSERT INTO index_candles_1m_revisions');
      expect(w.params.at(-1)).toBe('settle-index-candles');
    }
    // The NULL-source minute is left out of its session's write.
    const dec03 = decodeRows(settles[2]!);
    expect(dec03[0]!.date).toBe('2026-12-03');
    expect(dec03).toHaveLength(389);
    expect(dec03.map((r) => r.timestamp)).not.toContain(iso('2026-12-03', 5));
  });

  it('keeps a NULL ETF volume as no volume: the stored volume stays', async () => {
    queueReads({
      stored: storedRows(SESSIONS, (symbol, day, i, row) =>
        symbol === 'SPX' && day === '2026-12-01' && i === 7
          ? { ...row, volume: '4242' }
          : row,
      ),
      etf: etfRows(SESSIONS, (ticker, day, i, row) =>
        ticker === 'SPY' && day === '2026-12-01' && i === 7
          ? { ...row, volume: null }
          : row,
      ),
    });

    await run();

    const dec01 = decodeRows(writesFor('SPX')[0]!);
    expect(dec01[0]!.date).toBe('2026-12-01');
    expect(dec01[7]!.volume).toBe(4242);
    expect(dec01[8]!.volume).toBe(1008);
  });

  it('settles a session etf_candles_1m has no bars for on the stored volume', async () => {
    // No ETF bar at all on 12-04: every minute keeps its stored volume, and
    // with every Schwab bar present the session is still complete.
    queueReads({
      stored: storedRows(SESSIONS, (_s, day, _i, row) =>
        day === '2026-12-04' ? { ...row, volume: '7' } : row,
      ),
      etf: etfRows(SESSIONS.filter((day) => day !== '2026-12-04')),
    });

    const { body } = await run();

    const dec04 = decodeRows(writesFor('SPX')[3]!);
    expect(dec04[0]!.date).toBe('2026-12-04');
    expect(dec04).toHaveLength(390);
    expect(new Set(dec04.map((r) => r.volume))).toEqual(new Set([7]));
    expect(body.status).toBe('success');
  });

  // ── Incomplete sessions and alerts ───────────────────────────

  it('writes nothing for an incomplete session and alerts once', async () => {
    // Schwab has no bar for SPX 12-03 09:31-09:35 ET while the ETF does.
    schwabReturns({
      $SPX: pricehistory('$SPX', SESSIONS, (day, i, c) =>
        day === '2026-12-03' && i >= 100 && i <= 104 ? null : c,
      ),
    });
    queueReads();

    const { body } = await run();

    expect(writtenDays('SPX')).toEqual([
      '2026-12-01',
      '2026-12-02',
      '2026-12-04',
      '2026-12-07',
    ]);
    expect(writtenDays('NDX')).toEqual(PRIOR);
    expect(alerts()).toEqual([
      {
        cron: JOB,
        kind: 'settle_incomplete',
        symbol: 'SPX',
        date: '2026-12-03',
        message: expect.stringContaining('2026-12-03'),
        extra: {
          missing: range(100, 104).map((i) => iso('2026-12-03', i)),
          untrusted: [],
          zeroBars: 0,
        },
      },
    ]);
    expect(alerts()[0]!.message).toContain('5 minutes missing');
    expect(body.status).toBe('partial');
    expect(body.spx).toMatchObject({ settled: 4, incomplete: 1 });
    expect(body.spx.failure).toBeUndefined();
    expect(body.spx.sessions[2]).toMatchObject({
      date: '2026-12-03',
      status: 'incomplete',
      rows: 0,
      missing: 5,
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('a session Schwab returned no candles for is incomplete: nothing written, one alert', async () => {
    schwabReturns({
      $SPX: pricehistory('$SPX', SESSIONS, (day, _i, c) =>
        day === '2026-12-03' ? null : c,
      ),
    });
    queueReads();

    const { body } = await run();

    expect(writtenDays('SPX')).toEqual([
      '2026-12-01',
      '2026-12-02',
      '2026-12-04',
      '2026-12-07',
    ]);
    expect(writtenDays('NDX')).toEqual(PRIOR);
    const [alert, ...rest] = alerts();
    expect(rest).toEqual([]);
    expect(alert).toMatchObject({
      kind: 'settle_incomplete',
      symbol: 'SPX',
      date: '2026-12-03',
    });
    expect(alert!.message).toContain('390 minutes missing');
    expect(alert!.extra.missing).toHaveLength(390);
    expect(body.status).toBe('partial');
    expect(body.spx.sessions[2]).toMatchObject({
      date: '2026-12-03',
      status: 'incomplete',
      missing: 390,
      haltMinutes: [],
    });
  });

  it('alerts revised schwab bars and late-healed days', async () => {
    queueReads({
      stored: storedRows(SESSIONS, (symbol, day, i, row) => {
        if (symbol !== 'SPX') return row;
        // 12-02: three fallback bars no fill pass replaced.
        if (day === '2026-12-02' && i >= 10 && i <= 12) {
          return { ...row, source: 'etf_live' };
        }
        // 12-04: a stored Schwab bar Schwab has since revised.
        if (day === '2026-12-04' && i === 50) {
          return { ...row, close: '9999.00' };
        }
        return row;
      }),
    });

    const { body } = await run();

    expect(body.status).toBe('success');
    expect(alerts().map((a) => [a.kind, a.symbol, a.date])).toEqual([
      ['late_healed', 'SPX', '2026-12-02'],
      ['settle_revised', 'SPX', '2026-12-04'],
    ]);
    const [healed, revised] = alerts();
    expect(healed!.message).toContain('2026-12-02');
    expect(healed!.message).toContain('3 minutes');
    expect(healed!.extra).toEqual({
      minutes: range(10, 12).map((i) => iso('2026-12-02', i)),
    });
    expect(revised!.message).toContain('2026-12-04');
    expect(revised!.message).toContain('1 stored Schwab bar');
    expect(revised!.extra).toEqual({ minutes: [iso('2026-12-04', 50)] });
    expect(body.spx).toMatchObject({ revisedSchwab: 1, healed: 3 });
  });

  it('a throwing alert is captured as monitoring and does not fail the symbol', async () => {
    schwabReturns({
      $SPX: pricehistory('$SPX', SESSIONS, (day, i, c) =>
        day === '2026-12-03' && i === 100 ? null : c,
      ),
    });
    queueReads();
    mockAlert.mockRejectedValueOnce(new Error('alert store down'));

    const { body } = await run();

    expect(body.status).toBe('partial');
    expect(body.spx.failure).toBeUndefined();
    expect(body.spx.settled).toBe(4);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException).mock.calls[0]).toEqual([
      expect.objectContaining({ message: 'alert store down' }),
      { tags: { cron: JOB, stage: 'monitoring', symbol: 'SPX' } },
    ]);
  });

  it('an alert that throws does not stop the next one', async () => {
    // SPX 12-03 is incomplete (its alert goes first and throws); SPX 12-02
    // heals three fallback bars, whose alert must still go out.
    schwabReturns({
      $SPX: pricehistory('$SPX', SESSIONS, (day, i, c) =>
        day === '2026-12-03' && i === 100 ? null : c,
      ),
    });
    queueReads({
      stored: storedRows(SESSIONS, (symbol, day, i, row) =>
        symbol === 'SPX' && day === '2026-12-02' && i >= 10 && i <= 12
          ? { ...row, source: 'etf_live' }
          : row,
      ),
    });
    mockAlert.mockRejectedValueOnce(new Error('alert store down'));

    const { body } = await run();

    expect(alerts().map((a) => [a.kind, a.date])).toEqual([
      ['settle_incomplete', '2026-12-03'],
      ['late_healed', '2026-12-02'],
    ]);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException).mock.calls[0]![1]).toEqual({
      tags: { cron: JOB, stage: 'monitoring', symbol: 'SPX' },
    });
    expect(body.spx).toMatchObject({ settled: 4, healed: 3 });
    expect(body.spx.failure).toBeUndefined();
  });

  // ── Failures ─────────────────────────────────────────────────

  it('reports schwab_logged_out without an exception', async () => {
    schwabReturns({ $SPX: LOGGED_OUT, $NDX: LOGGED_OUT });
    queueReads();

    const { res, body } = await run();

    expect(res._status).toBe(200);
    expect(body).toMatchObject({
      status: 'error',
      reason: 'schwab_logged_out',
      message: expect.stringContaining('/api/auth/init'),
      failureCount: 2,
    });
    expect(body.spx).toMatchObject({
      failure: 'schwab_logged_out',
      settled: 0,
    });
    expect(body.ndx.failure).toBe('schwab_logged_out');
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expectOneHealthEvent(
      `Cron ${JOB} returned status error`,
      'cron-status-error',
    );
    expect(mockQuery).not.toHaveBeenCalled();
    expect(reportCronRun).toHaveBeenCalledWith(
      JOB,
      expect.objectContaining({
        status: 'error',
        reason: 'schwab_logged_out',
      }),
    );
  });

  it("reports partial when one symbol's Schwab call fails", async () => {
    schwabReturns({ $NDX: schwabFail('SCHWAB_API_502') });
    queueReads();

    const { body } = await run();

    expect(body.status).toBe('partial');
    expect(body.reason).toBeUndefined();
    expect(body.ndx).toMatchObject({ failure: 'schwab_error', settled: 0 });
    expect(body.ndx.error).toContain('SCHWAB_API_502');
    expect(writesFor('NDX')).toEqual([]);
    expect(writtenDays('SPX')).toEqual(PRIOR);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException).mock.calls[0]![1]).toEqual({
      tags: { cron: JOB, stage: 'schwab_error', symbol: 'NDX' },
    });
  });

  it('treats a malformed Schwab answer as that symbol failing, captured once', async () => {
    schwabReturns({ $NDX: { ok: true, data: { nope: true } } });
    queueReads();

    const { body } = await run();

    expect(body.status).toBe('partial');
    expect(body.ndx.failure).toBe('malformed_payload');
    expect(writesFor('NDX')).toEqual([]);
    expect(writtenDays('SPX')).toEqual(PRIOR);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException).mock.calls[0]![1]).toEqual({
      tags: { cron: JOB, stage: 'malformed_payload', symbol: 'NDX' },
    });
  });

  it('treats an empty Schwab answer as that symbol failing, captured once', async () => {
    schwabReturns({
      $SPX: { ok: true, data: { symbol: '$SPX', empty: true, candles: [] } },
    });
    queueReads();

    const { body } = await run();

    expect(body.status).toBe('partial');
    expect(body.spx.failure).toBe('empty_payload');
    expect(writesFor('SPX')).toEqual([]);
    expect(writtenDays('NDX')).toEqual(PRIOR);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException).mock.calls[0]![1]).toEqual({
      tags: { cron: JOB, stage: 'empty_payload', symbol: 'SPX' },
    });
  });

  it('a Schwab call that throws fails that symbol, captured once', async () => {
    schwabReturns({ $NDX: new Error('socket hang up') });
    queueReads();

    const { body } = await run();

    expect(body.status).toBe('partial');
    expect(body.ndx).toMatchObject({
      failure: 'schwab_error',
      error: 'socket hang up',
    });
    expect(writesFor('NDX')).toEqual([]);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException).mock.calls[0]![1]).toEqual({
      tags: { cron: JOB, stage: 'schwab_error', symbol: 'NDX' },
    });
  });

  it('reports a throw that is not an Error by its text', async () => {
    // The first call is SPX's; NDX answers as usual.
    vi.mocked(schwabFetch).mockRejectedValueOnce('socket closed');
    queueReads();

    const { body } = await run();

    expect(body.spx).toMatchObject({
      failure: 'schwab_error',
      error: 'socket closed',
    });
    expect(writtenDays('NDX')).toEqual(PRIOR);
  });

  it('a throw from its own parse fails that symbol as unexpected', async () => {
    vi.mocked(parsePriceHistory).mockImplementationOnce(() => {
      throw new TypeError('parse bug');
    });
    queueReads();

    const { body } = await run();

    expect(body.status).toBe('partial');
    expect(body.spx.failure).toBe('unexpected');
    expect(writesFor('SPX')).toEqual([]);
    expect(writtenDays('NDX')).toEqual(PRIOR);
    expect(vi.mocked(Sentry.captureException).mock.calls[0]![1]).toEqual({
      tags: { cron: JOB, stage: 'unexpected', symbol: 'SPX' },
    });
  });

  it('a rejected write fails that symbol and is captured, the other symbol still settles', async () => {
    // SPX 12-01 has a fallback bar its settle would heal, but the write fails.
    queueReads({
      stored: storedRows(SESSIONS, (symbol, day, i, row) =>
        symbol === 'SPX' && day === '2026-12-01' && i === 7
          ? { ...row, source: 'etf_live' }
          : row,
      ),
    });
    mockQuery.mockImplementation((_stmt: string, params: unknown[]) =>
      params[0] === 'SPX'
        ? Promise.reject(new Error('connection lost'))
        : Promise.resolve(loggedRows(params)),
    );

    const { body } = await run();

    expect(body.status).toBe('partial');
    expect(body.spx).toMatchObject({
      failure: 'db_write',
      error: 'connection lost',
      settled: 0,
      healed: 0,
      stored: 0,
    });
    // The first rejection stops the symbol's writes.
    expect(writesFor('SPX')).toHaveLength(1);
    expect(writtenDays('NDX')).toEqual(PRIOR);
    expect(body.ndx).toMatchObject({ settled: 5 });
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException).mock.calls[0]).toEqual([
      expect.objectContaining({ message: 'connection lost' }),
      { tags: { cron: JOB, stage: 'db_write', symbol: 'SPX' } },
    ]);
    // The healed minute never landed, so no late_healed alert.
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it('both symbols failing is an error', async () => {
    schwabReturns({
      $SPX: schwabFail('SCHWAB_API_503'),
      $NDX: schwabFail('SCHWAB_API_503'),
    });
    queueReads();

    const { body } = await run();

    expect(body).toMatchObject({ status: 'error', failureCount: 2 });
    expect(body.reason).toBeUndefined();
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
    expectOneHealthEvent(
      `Cron ${JOB} returned status error`,
      'cron-status-error',
    );
  });

  // ── Sentry cron check-ins ────────────────────────────────────

  describe('Sentry cron check-ins', () => {
    const fetchMock = vi.fn();

    beforeEach(() => {
      // The outer beforeEach copied process.env, so this DSN is dropped when
      // the outer afterEach restores it.
      process.env.SENTRY_DSN = 'https://pubkey@o1.ingest.us.sentry.io/42';
      // Check-ins go out only in production.
      vi.stubEnv('VERCEL_ENV', 'production');
      _resetDsnCacheForTest();
      fetchMock
        .mockReset()
        .mockResolvedValue(new Response(null, { status: 202 }));
      vi.stubGlobal('fetch', fetchMock);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      _resetDsnCacheForTest();
    });

    /** The check-in POSTs, in order. */
    async function checkIns(count: number) {
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(count));
      return fetchMock.mock.calls.map(([url, init]) => ({
        url: url as string,
        body: JSON.parse((init as { body: string }).body) as {
          check_in_id: string;
          monitor_slug: string;
          status: string;
          monitor_config?: Record<string, unknown>;
        },
      }));
    }

    it('checks in under its own slug, in_progress then ok, with the 10 21 * * 1-5 UTC schedule', async () => {
      queueReads();

      const { res } = await run();

      expect(res._status).toBe(200);
      const calls = await checkIns(2);
      expect(calls[0]!.url).toContain('/cron/settle-index-candles/');
      expect(calls.map((c) => c.body.status)).toEqual(['in_progress', 'ok']);
      expect(calls[0]!.body.monitor_config).toMatchObject({
        schedule: { type: 'crontab', value: '10 21 * * 1-5' },
        timezone: 'UTC',
        failure_issue_threshold: 1,
      });
    });

    it('a rejected read throws: error check-in, Sentry, nothing written', async () => {
      mockSql
        .mockResolvedValueOnce([{ floor: pgDate(FLOOR) }])
        .mockRejectedValueOnce(new Error('neon down'));

      const { res } = await run();

      expect(res._status).toBe(500);
      const calls = await checkIns(2);
      expect(calls.map((c) => c.body.status)).toEqual(['in_progress', 'error']);
      expect(Sentry.captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'neon down' }),
      );
      expectOneHealthEvent(`Cron ${JOB} threw Error`, 'cron-exception');
      expect(reportCronRun).toHaveBeenCalledWith(
        JOB,
        expect.objectContaining({ status: 'error', message: 'neon down' }),
      );
      expect(schwabFetch).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });
});
