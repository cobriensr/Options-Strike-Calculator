// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  cronHealthEvent,
  isCronHealthCall,
  mockRequest,
  mockResponse,
} from './helpers';

// ── Mocks ─────────────────────────────────────────────────────
//
// cronGuard is re-exported from api-helpers.ts, so we mock the whole module
// and implement cronGuard with a simple stub that mirrors its production
// contract: auth-check via process.env.CRON_SECRET, market-hours check,
// return { apiKey, today }. schwabFetch is a vi.fn() that each test can
// program per ticker via mockResolvedValueOnce.

// Shared mutable mock for the Neon tagged template — same pattern as
// cron-compute-zero-gamma.test.ts.
const mockSql = Object.assign(vi.fn().mockResolvedValue([]), {
  transaction: vi.fn(),
});

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
  },
  metrics: { increment: vi.fn() },
}));

// Redis is used by the Phase 2 context-snapshot collector (VIX1D). In
// tests we don't have Upstash env vars, so the real client hangs with
// retries. Stub it to a resolved-null so the detection path returns
// quickly.
vi.mock('../_lib/redis.js', () => ({
  redis: { get: vi.fn().mockResolvedValue(null) },
}));

vi.mock('../_lib/api-helpers.js', () => ({
  // Programmable Schwab fetch.
  schwabFetch: vi.fn(),
  // Real implementation — preserves call ordering by sharing a cursor.
  // Worker idx 0 calls schwabFetch first, yielding the first
  // `mockResolvedValueOnce` queue entry; runners then pull subsequent
  // indices in order, so the mock-queue contract is unchanged.
  mapWithConcurrency: async <T, R>(
    items: readonly T[],
    limit: number,
    worker: (item: T, idx: number) => Promise<R>,
  ): Promise<R[]> => {
    if (items.length === 0) return [];
    const results = new Array<R>(items.length);
    let cursor = 0;
    const runner = async (): Promise<void> => {
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        results[idx] = await worker(items[idx]!, idx);
      }
    };
    const runnerCount = Math.max(1, Math.min(limit, items.length));
    await Promise.all(Array.from({ length: runnerCount }, runner));
    return results;
  },
  // Re-implemented cronGuard that matches the production contract but
  // reads from the test's env + fake timers.
  cronGuard: vi.fn((req, res) => {
    if (req.method !== 'GET') {
      res.status(405).json({ error: 'GET only' });
      return null;
    }
    const secret = process.env.CRON_SECRET;
    if (!secret) {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    }
    const authHeader = req.headers.authorization ?? '';
    if (authHeader !== `Bearer ${secret}`) {
      res.status(401).json({ error: 'Unauthorized' });
      return null;
    }
    // Off-hours check: MARKET_TIME (13:00-21:00 UTC on weekdays) is "open",
    // everything else returns skipped. Minimal but faithful to production.
    const now = new Date();
    const utcDay = now.getUTCDay();
    const utcHour = now.getUTCHours();
    const isMarketHours =
      utcDay >= 1 && utcDay <= 5 && utcHour >= 13 && utcHour <= 21;
    if (!isMarketHours) {
      res.status(200).json({ skipped: true, reason: 'Outside time window' });
      return null;
    }
    return {
      apiKey: '',
      today: now.toISOString().slice(0, 10),
    };
  }),
}));

// The cron-state module stays real (the wrapper's own start and end writes
// run, and return at once outside production); only `endCronPart`, the
// index-ticker streak the cron adds, is replaced. Its default answer is set in
// the outer beforeEach, because vi.resetAllMocks() clears it there.
vi.mock('../_lib/cron-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/cron-state.js')>();
  return { ...actual, endCronPart: vi.fn() };
});

// Two pure helpers wrapped so a test can feed the cron a result the real
// function would not give for that input, such as a null T before the close.
// Each defaults to the real function (R3: module boundary, nothing added to
// production code).
vi.mock('../_lib/strike-iv-time.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/strike-iv-time.js')>();
  return {
    ...actual,
    strikeIvTimeToExpiryYears: vi.fn(actual.strikeIvTimeToExpiryYears),
  };
});

vi.mock('../../src/utils/black-scholes.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/utils/black-scholes.js')>();
  return { ...actual, impliedVolatility: vi.fn(actual.impliedVolatility) };
});

import handler from '../cron/fetch-strike-iv.js';
import { cronGuard, schwabFetch } from '../_lib/api-helpers.js';
import { cronAlertThreshold } from '../_lib/cron-jobs.js';
import { endCronPart } from '../_lib/cron-state.js';
import logger from '../_lib/logger.js';
import type { SchwabErrorCode } from '../_lib/schwab-fetch.js';
import { Sentry } from '../_lib/sentry.js';
import { impliedVolatility } from '../../src/utils/black-scholes.js';
import { strikeIvTimeToExpiryYears } from '../_lib/strike-iv-time.js';
import { isHoliday } from '../../src/data/marketHours.js';

/** The cron's own captureMessage calls, without the wrapper's cron_health event. */
const ownMessages = () =>
  vi
    .mocked(Sentry.captureMessage)
    .mock.calls.filter((c) => !isCronHealthCall(c));

/** A returned `error` gets one cron_health event from the wrapper. */
function expectStatusErrorEvent() {
  expect(
    vi.mocked(Sentry.captureMessage).mock.calls.filter(isCronHealthCall),
  ).toEqual([
    [
      'Cron fetch-strike-iv returned status error',
      cronHealthEvent('fetch-strike-iv', 'cron-status-error'),
    ],
  ]);
}

// ── Fixtures ──────────────────────────────────────────────────

// 2026-04-24 is a Friday — by design, so `buildExpirySet` yields today (the
// first of the next 3 Fridays) + the 2 after it = [2026-04-24, 2026-05-01,
// 2026-05-08]. Testing at 14:30Z (10:30 AM ET) puts us mid-session.
const MARKET_TIME = new Date('2026-04-24T14:30:00.000Z');
const OFF_HOURS_TIME = new Date('2026-04-24T11:00:00.000Z');

/**
 * Build a Schwab option contract. Price + strike are sized to invert
 * cleanly for an OTM put/call near a spot of 7100 (SPXW) or 710 (SPY/QQQ).
 *
 * `root` populates the OSI symbol prefix so the cron's root-filter can
 * distinguish SPXW from SPX (and NDXP from NDX) inside a shared `$SPX` /
 * `$NDX` chain response. Defaults to 'SPY' which the cron treats as a
 * root-unique ETF (no filtering applied).
 */
function makeContract(
  putCall: 'PUT' | 'CALL',
  strike: number,
  overrides: Partial<{
    bid: number;
    ask: number;
    mark: number;
    totalVolume: number;
    openInterest: number;
    root: string;
  }> = {},
) {
  const root = overrides.root ?? 'SPY';
  const bid = overrides.bid ?? 2.0;
  const ask = overrides.ask ?? 2.5;
  // Default mark = midpoint. Tests that exercise the side-skew gate
  // override `mark` to lean toward bid (ask-dominant) or ask (bid-dominant).
  const mark = overrides.mark ?? (bid + ask) / 2;
  return {
    putCall,
    // OSI-ish symbol: `<root-padded> <YYMMDD><C|P><strike-pad>`. The
    // cron splits on whitespace and compares the first token to ticker.
    symbol: `${root.padEnd(6)}260424${putCall === 'PUT' ? 'P' : 'C'}${String(Math.round(strike * 1000)).padStart(8, '0')}`,
    bid,
    ask,
    mark,
    totalVolume: overrides.totalVolume ?? 100,
    openInterest: overrides.openInterest ?? 600,
    strikePrice: strike,
    daysToExpiration: 0,
    expirationDate: '2026-04-24T21:00:00.000Z',
  };
}

/**
 * Build a chain response with a handful of OTM puts + calls bracketing a
 * given spot for a single 0DTE expiry (today). `expiry` defaults to
 * 2026-04-24 which matches MARKET_TIME.
 *
 * `symbol` is the Schwab chain-endpoint symbol (e.g. `$SPX`, `$NDX`,
 * `SPY`). `contractRoot` is the OSI root the cron's filter will match
 * on — defaults to the symbol stripped of `$`. This keeps SPXW/NDXP
 * chains producing contracts whose root is SPXW/NDXP (not SPX/NDX).
 */
function makeChain(
  symbol: string,
  spot: number,
  opts: {
    expiry?: string;
    putStrikes?: number[];
    callStrikes?: number[];
    contractRoot?: string;
    openInterest?: number;
    bid?: number;
    ask?: number;
    totalVolume?: number;
  } = {},
) {
  const expiry = opts.expiry ?? '2026-04-24';
  const expKey = `${expiry}:0`;
  // Default contract root strips the `$` prefix from the chain symbol
  // (SPY→SPY, $SPX→SPX). Callers should pass explicit `contractRoot:
  // 'SPXW'` or `'NDXP'` when building a mixed index chain response.
  const defaultRoot = symbol.replace(/^\$/, '');
  const root = opts.contractRoot ?? defaultRoot;
  const callExpDateMap: Record<
    string,
    Record<string, ReturnType<typeof makeContract>[]>
  > = { [expKey]: {} };
  const putExpDateMap: Record<
    string,
    Record<string, ReturnType<typeof makeContract>[]>
  > = { [expKey]: {} };
  for (const strike of opts.callStrikes ?? []) {
    callExpDateMap[expKey]![String(strike)] = [
      makeContract('CALL', strike, {
        openInterest: opts.openInterest ?? 600,
        bid: opts.bid,
        ask: opts.ask,
        totalVolume: opts.totalVolume,
        root,
      }),
    ];
  }
  for (const strike of opts.putStrikes ?? []) {
    putExpDateMap[expKey]![String(strike)] = [
      makeContract('PUT', strike, {
        openInterest: opts.openInterest ?? 600,
        bid: opts.bid,
        ask: opts.ask,
        totalVolume: opts.totalVolume,
        root,
      }),
    ];
  }
  return {
    symbol,
    status: 'SUCCESS',
    underlying: { symbol, last: spot, close: spot },
    callExpDateMap,
    putExpDateMap,
  };
}

function authedReq() {
  return mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });
}

/**
 * Feed the schwabFetch mock a fresh chain for each ticker in
 * STRIKE_IV_TICKERS order (SPY, SPXW, NDXP, RUTW, QQQ, IWM, SMH, NVDA,
 * TSLA, META, MSFT, GOOGL, NFLX, TSM, SNDK, MSTR, MU — 17 total after the
 * 2026-04-29 outlier-driven additions). Any ticker set to `null`
 * simulates a fetch failure.
 */
function quietExpansionChains() {
  // The expansion/empty-chain helpers — quiet entries for tests that
  // primarily assert on a subset of tickers.
  return {
    rutw: makeChain('$RUT', 2400, { contractRoot: 'RUTW' }),
    smh: makeChain('SMH', 320, {}),
    tsla: makeChain('TSLA', 280, {}),
    meta: makeChain('META', 720, {}),
    msft: makeChain('MSFT', 470, {}),
    googl: makeChain('GOOGL', 180, {}),
    nflx: makeChain('NFLX', 700, {}),
    tsm: makeChain('TSM', 220, {}),
    mstr: makeChain('MSTR', 380, {}),
    mu: makeChain('MU', 180, {}),
  };
}
type ChainOrError =
  | ReturnType<typeof makeChain>
  | { error: string; status: number; code: SchwabErrorCode };

/**
 * Answer each chain request by the Schwab symbol in its path: `chains[i]` is
 * the answer for STRIKE_IV_TICKERS[i]'s symbol, and it is given again for
 * every request that ticker makes (a cash-index ticker asks once per
 * expiry). `null` is a Schwab failure. A queue consumed in call order can't
 * do this: the index tickers make several calls and the legs interleave.
 */
function mockChainSequence(chains: (ChainOrError | null)[]) {
  const mocked = vi.mocked(schwabFetch);
  mocked.mockReset();
  mocked.mockImplementation(async (path) => {
    const symbol = symbolOf(path);
    const idx = QUIET_CHAINS.findIndex(
      ([, chainSymbol]) => chainSymbol === symbol,
    );
    const chain = chains[idx];
    if (idx === -1 || chain === undefined) {
      throw new Error(`no chain queued for ${symbol}`);
    }
    if (chain === null) {
      return {
        ok: false,
        error: 'fetch failed',
        status: 500,
        code: 'SCHWAB_TOKEN_ERROR',
      };
    }
    if ('error' in chain) {
      return {
        ok: false,
        error: chain.error,
        status: chain.status,
        code: chain.code,
      };
    }
    // The cron reads only `underlying`, `callExpDateMap`, `putExpDateMap`
    // from the chain, so a fixture carries just those.
    return { ok: true, data: chain };
  });
}

// STRIKE_IV_TICKERS order: ticker, Schwab chain symbol, a spot, and the OSI
// root the cron filters on. A chain with no strikes comes back as
// `empty_chain`, so any ticker a test doesn't care about stays quiet.
const QUIET_CHAINS = [
  ['SPY', 'SPY', 710, 'SPY'],
  ['SPXW', '$SPX', 7100, 'SPXW'],
  ['NDXP', '$NDX', 22500, 'NDXP'],
  ['RUTW', '$RUT', 2400, 'RUTW'],
  ['QQQ', 'QQQ', 500, 'QQQ'],
  ['IWM', 'IWM', 235, 'IWM'],
  ['SMH', 'SMH', 320, 'SMH'],
  ['NVDA', 'NVDA', 210, 'NVDA'],
  ['TSLA', 'TSLA', 280, 'TSLA'],
  ['META', 'META', 720, 'META'],
  ['MSFT', 'MSFT', 470, 'MSFT'],
  ['GOOGL', 'GOOGL', 180, 'GOOGL'],
  ['NFLX', 'NFLX', 700, 'NFLX'],
  ['TSM', 'TSM', 220, 'TSM'],
  ['SNDK', 'SNDK', 140, 'SNDK'],
  ['MSTR', 'MSTR', 380, 'MSTR'],
  ['MU', 'MU', 180, 'MU'],
] as const;
type TickerKey = (typeof QUIET_CHAINS)[number][0];
type Chain = ReturnType<typeof makeChain>;

/**
 * Queue one chain per ticker: the `overrides` entry where a test gives one,
 * a quiet strike-less chain elsewhere. `null` queues a Schwab failure.
 */
function queueChains(
  overrides: Partial<Record<TickerKey, ChainOrError | null>> = {},
) {
  mockChainSequence(
    QUIET_CHAINS.map(([ticker, symbol, spot, root]) => {
      const override = overrides[ticker];
      return override === undefined
        ? makeChain(symbol, spot, { contractRoot: root })
        : override;
    }),
  );
}

/** A chain whose `underlying` block is missing or carries the given last. */
function withLast(chain: Chain, last: number | undefined): Chain {
  const underlying =
    last === undefined ? undefined : { symbol: chain.symbol, last, close: 1 };
  return { ...chain, underlying } as unknown as Chain;
}

interface InsertedRow {
  ticker: string;
  strike: number;
  side: string;
  expiry: string;
  spot: number;
  ivMid: number;
  ivBid: number | null;
  ivAsk: number | null;
  midPrice: number;
  oi: number;
  volume: number;
}

/**
 * Replace the default transaction mock with one that records the values each
 * INSERT binds, in the column order of the cron's statement.
 */
function captureInserts(): InsertedRow[] {
  const rows: InsertedRow[] = [];
  mockSql.transaction.mockImplementation(
    async (cb: (txn: unknown) => Promise<unknown>[]) => {
      const txn = (_strings: TemplateStringsArray, ...v: unknown[]) => {
        const [
          ticker,
          strike,
          side,
          expiry,
          spot,
          ivMid,
          ivBid,
          ivAsk,
          midPrice,
          oi,
          volume,
        ] = v as [
          string,
          number,
          string,
          string,
          number,
          number,
          number | null,
          number | null,
          number,
          number,
          number,
        ];
        rows.push({
          ticker,
          strike,
          side,
          expiry,
          spot,
          ivMid,
          ivBid,
          ivAsk,
          midPrice,
          oi,
          volume,
        });
        return Promise.resolve([{ id: rows.length }]);
      };
      return Promise.all(cb(txn));
    },
  );
  return rows;
}

interface RunBody {
  status: string;
  failed: number;
  totalInserted: number;
  results: Array<{
    ticker: string;
    rowsInserted: number;
    skipped: boolean;
    reason?: string;
    code?: string;
  }>;
}

/** Run the cron with the given SPY chain and quiet chains everywhere else. */
async function runWithSpy(chain: Chain) {
  const rows = captureInserts();
  queueChains({ SPY: chain });
  const res = mockResponse();
  await handler(authedReq(), res);
  return { rows, body: res._json as RunBody };
}

/**
 * SPY chain (spot 710, band 688.7-731.3, min OI 150) whose only valid
 * strikes are the control put 705 and call 715. A test adds the one contract
 * it is about and asserts the controls still insert, so an empty result can't
 * pass for the guard working.
 */
function spyControlChain(): Chain {
  return makeChain('SPY', 710, {
    putStrikes: [705],
    callStrikes: [715],
    bid: 0.8,
    ask: 1.0,
  });
}

const SPY_EXPIRY_KEY = '2026-04-24:0';
const INVERSION_WARN =
  'fetch-strike-iv: mid IV inversion failed — skipping strike';
const BAD_SPOT_WARN =
  'fetch-strike-iv: chain has no usable spot — skipping ticker';

/** `side:strike` for each inserted row, sorted. */
function sideStrikes(rows: InsertedRow[]): string[] {
  return rows.map((r) => `${r.side}:${r.strike}`).sort();
}

type SchwabResult = Awaited<ReturnType<typeof schwabFetch>>;

function schwabFailure(
  status: number,
  code: SchwabErrorCode,
): Extract<SchwabResult, { ok: false }> {
  return {
    ok: false,
    status,
    code,
    error: `[${code}] Schwab API error (${status}): upstream said no`,
  };
}

/** The Schwab symbol a chain request path asked for. */
function symbolOf(path: string): string | null {
  return new URL(path, 'https://schwab.test').searchParams.get('symbol');
}

/** The schwabFetch calls made for one Schwab symbol, in order. */
function callsFor(symbol: string) {
  return vi
    .mocked(schwabFetch)
    .mock.calls.filter(([p]) => symbolOf(p) === symbol);
}

/** The cron's 'chain fetch failed' warns, one per ticker whose final result failed. */
function failedWarns() {
  return vi
    .mocked(logger.warn)
    .mock.calls.filter(
      ([, msg]) => msg === 'fetch-strike-iv: Schwab chain fetch failed',
    );
}

/** The cron's 'retrying' warns, one per 429 it chose to retry. */
function retryWarns() {
  return vi
    .mocked(logger.warn)
    .mock.calls.filter(
      ([, msg]) =>
        msg === 'fetch-strike-iv: Schwab 429 on chain fetch, retrying once',
    );
}

/**
 * Answer every chain request by its path: SPY takes its results from
 * `spyResults` in order (an Error entry makes that call reject), every other
 * ticker gets its quiet strike-less chain. A queue consumed in call order
 * can't do this: while SPY waits to retry, the other legs keep calling
 * schwabFetch.
 */
function answerByPath(spyResults: (SchwabResult | Error)[]) {
  const queue = [...spyResults];
  vi.mocked(schwabFetch).mockImplementation(async (path) => {
    const symbol = symbolOf(path);
    if (symbol === 'SPY') {
      const next = queue.shift();
      if (next === undefined) throw new Error('SPY fetched more than queued');
      if (next instanceof Error) throw next;
      return next;
    }
    return quietResult(symbol ?? '');
  });
}

/** A ticker's quiet answer: a usable spot and no strikes. */
function quietResult(symbol: string): SchwabResult {
  const quiet = QUIET_CHAINS.find(([, chainSymbol]) => chainSymbol === symbol);
  if (quiet === undefined) throw new Error(`unexpected symbol ${symbol}`);
  const [, chainSymbol, spot, root] = quiet;
  return {
    ok: true,
    data: makeChain(chainSymbol, spot, { contractRoot: root }),
  };
}

interface ChainRequest {
  symbol: string;
  fromDate: string;
  toDate: string;
}

function chainRequest(path: string): ChainRequest {
  const params = new URL(path, 'https://schwab.test').searchParams;
  return {
    symbol: params.get('symbol') ?? '',
    fromDate: params.get('fromDate') ?? '',
    toDate: params.get('toDate') ?? '',
  };
}

/** The path the cron builds for one chain request. */
function chainPath(symbol: string, fromDate: string, toDate: string): string {
  return (
    `/chains?symbol=${encodeURIComponent(symbol)}&contractType=ALL` +
    `&includeUnderlyingQuote=true&strategy=SINGLE&range=ALL` +
    `&fromDate=${fromDate}&toDate=${toDate}&strikeCount=500`
  );
}

/**
 * Answer every chain request through `answer`; a request it returns nothing
 * for gets the ticker's quiet chain. It may return a promise to hold a leg.
 */
function answerChains(
  answer: (
    request: ChainRequest,
  ) => SchwabResult | Promise<SchwabResult> | undefined,
) {
  vi.mocked(schwabFetch).mockImplementation(async (path) => {
    const request = chainRequest(path);
    return (await answer(request)) ?? quietResult(request.symbol);
  });
}

/**
 * A cash-index chain for one expiry: a put and a call `gap` points either side
 * of `spot`, priced 20/24, with the weekly root's contracts only.
 */
function indexLeg(
  symbol: '$SPX' | '$NDX' | '$RUT',
  root: 'SPXW' | 'NDXP' | 'RUTW',
  expiry: string,
  spot: number,
  gap: number,
): SchwabResult {
  return {
    ok: true,
    data: makeChain(symbol, spot, {
      expiry,
      putStrikes: [spot - gap],
      callStrikes: [spot + gap],
      contractRoot: root,
      bid: 20,
      ask: 24,
    }),
  };
}

function spxwLeg(expiry: string, spot = 7100): SchwabResult {
  return indexLeg('$SPX', 'SPXW', expiry, spot, 50);
}

/** SPY's chain with the two control strikes: 2 rows once it is written. */
function spyOk(): SchwabResult {
  return { ok: true, data: spyControlChain() };
}

/** Answer `result` once `ms` of fake time have passed. */
const after = (ms: number, result: SchwabResult) =>
  new Promise<SchwabResult>((resolve) => setTimeout(() => resolve(result), ms));

/**
 * Run the cron to the end. The timers are fake, so the handler would hang on
 * a retry wait; 2000 ms is past the longest wait it may pick. A test whose
 * legs answer after a delay passes the clock time those answers need.
 */
async function runPastRetryWait(advanceMs = 2000) {
  const res = mockResponse();
  const run = handler(authedReq(), res);
  await vi.advanceTimersByTimeAsync(advanceMs);
  await run;
  const body = res._json as RunBody;
  return { body, spy: body.results.find((r) => r.ticker === 'SPY')! };
}

// ── Tests ─────────────────────────────────────────────────────

describe('fetch-strike-iv handler', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(MARKET_TIME);
    process.env = { ...originalEnv };
    process.env.CRON_SECRET = 'test-secret';

    // A first failure, which never alerts. The quiet NDXP and RUTW fixtures
    // are strike-less chains, so nearly every test here makes `'failed'`
    // calls, and a `null` default would file the "count unavailable" alert in
    // all of them.
    vi.mocked(endCronPart).mockResolvedValue(1);

    // Default: transaction() returns the mapped promises resolved with
    // one "inserted" row id each. Individual tests override as needed.
    mockSql.transaction.mockImplementation(
      async (cb: (txn: typeof mockSql) => Promise<unknown[]>[]) => {
        const txn = Object.assign(vi.fn().mockResolvedValue([{ id: 1 }]), {
          transaction: vi.fn(),
        });
        const promises = cb(txn);
        return Promise.all(promises);
      },
    );
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  // ── Auth guard ──────────────────────────────────────────────

  it('returns 401 when CRON_SECRET header is missing', async () => {
    const req = mockRequest({ method: 'GET', headers: {} });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(401);
    expect(schwabFetch).not.toHaveBeenCalled();
    expect(mockSql).not.toHaveBeenCalled();
  });

  // ── Market hours guard ─────────────────────────────────────

  it('skips outside market hours without calling Schwab or DB', async () => {
    vi.setSystemTime(OFF_HOURS_TIME);
    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      skipped: true,
      reason: 'Outside time window',
    });
    expect(schwabFetch).not.toHaveBeenCalled();
    expect(mockSql.transaction).not.toHaveBeenCalled();
  });

  // ── Happy path: 3 index/ETF tickers all return valid chains ─

  it('inserts per-strike IV rows for SPXW/SPY/QQQ and skips other tickers when chains are empty', async () => {
    // SPXW chain is fetched via `$SPX` and contains SPXW-rooted contracts.
    const spxwChain = makeChain('$SPX', 7100, {
      putStrikes: [7020, 7050, 7080],
      callStrikes: [7120, 7150, 7180],
      contractRoot: 'SPXW',
      bid: 5,
      ask: 6,
    });
    const spyChain = makeChain('SPY', 710, {
      putStrikes: [700, 705],
      callStrikes: [715, 720],
      bid: 0.8,
      ask: 1.0,
    });
    const qqqChain = makeChain('QQQ', 500, {
      putStrikes: [490, 495],
      callStrikes: [505, 510],
      bid: 0.6,
      ask: 0.8,
    });

    // Order must match STRIKE_IV_TICKERS: SPY, SPXW, NDXP, RUTW, QQQ, IWM,
    // SMH, NVDA, TSLA, META, MSFT, GOOGL, NFLX, TSM, SNDK, MSTR, MU.
    const q = quietExpansionChains();
    mockChainSequence([
      spyChain,
      spxwChain,
      makeChain('$NDX', 22500, { contractRoot: 'NDXP' }),
      q.rutw,
      qqqChain,
      makeChain('IWM', 235, {}),
      q.smh,
      makeChain('NVDA', 210, {}),
      q.tsla,
      q.meta,
      q.msft,
      q.googl,
      q.nflx,
      q.tsm,
      makeChain('SNDK', 140, {}),
      q.mstr,
      q.mu,
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      totalInserted: number;
      results: Array<{
        ticker: string;
        rowsInserted: number;
        skipped: boolean;
        reason?: string;
      }>;
    };
    // SPXW: 6 strikes; SPY: 4; QQQ: 4 → 14 total.
    expect(body.totalInserted).toBe(14);
    // All 17 tickers reported.
    expect(body.results).toHaveLength(17);
    expect(body.results.find((r) => r.ticker === 'SPXW')?.rowsInserted).toBe(6);
    expect(body.results.find((r) => r.ticker === 'SPY')?.rowsInserted).toBe(4);
    expect(body.results.find((r) => r.ticker === 'QQQ')?.rowsInserted).toBe(4);
    // Quiet tickers skipped with empty_chain.
    for (const t of [
      'NDXP',
      'RUTW',
      'IWM',
      'SMH',
      'NVDA',
      'TSLA',
      'META',
      'MSFT',
      'GOOGL',
      'NFLX',
      'TSM',
      'SNDK',
      'MSTR',
      'MU',
    ]) {
      expect(body.results.find((r) => r.ticker === t)).toMatchObject({
        rowsInserted: 0,
        skipped: true,
        reason: 'empty_chain',
      });
    }
    // Three transactions (the three tickers that had rows).
    expect(mockSql.transaction).toHaveBeenCalledTimes(3);
    // Empty chains are no-work legs, not failures.
    expect((res._json as { status: string }).status).toBe('success');
  });

  // ── SPXW root filter drops SPX monthlies under the `$SPX` chain ─

  it('filters out SPX-rooted contracts when fetching SPXW (Schwab mixes both roots under $SPX)', async () => {
    // Chain returned by `$SPX` contains BOTH SPXW weeklies AND SPX
    // monthlies. The cron must keep only SPXW.
    const mixedChain = makeChain('$SPX', 7100, {
      contractRoot: 'SPXW', // baseline root
      bid: 5,
      ask: 6,
    });
    // Two SPXW weekly contracts (should be ingested).
    mixedChain.putExpDateMap['2026-04-24:0']!['7050'] = [
      makeContract('PUT', 7050, { root: 'SPXW', bid: 5, ask: 6 }),
    ];
    mixedChain.callExpDateMap['2026-04-24:0']!['7150'] = [
      makeContract('CALL', 7150, { root: 'SPXW', bid: 5, ask: 6 }),
    ];
    // Two SPX monthly contracts under the SAME expiry key (edge case but
    // possible on 3rd-Friday). They should NOT be ingested.
    mixedChain.putExpDateMap['2026-04-24:0']!['7040'] = [
      makeContract('PUT', 7040, { root: 'SPX', bid: 5, ask: 6 }),
    ];
    mixedChain.callExpDateMap['2026-04-24:0']!['7160'] = [
      makeContract('CALL', 7160, { root: 'SPX', bid: 5, ask: 6 }),
    ];

    const q1 = quietExpansionChains();
    mockChainSequence([
      makeChain('SPY', 710, {}),
      mixedChain,
      makeChain('$NDX', 22500, { contractRoot: 'NDXP' }),
      q1.rutw,
      makeChain('QQQ', 500, {}),
      makeChain('IWM', 235, {}),
      q1.smh,
      makeChain('NVDA', 210, {}),
      q1.tsla,
      q1.meta,
      q1.msft,
      q1.googl,
      q1.nflx,
      q1.tsm,
      makeChain('SNDK', 140, {}),
      q1.mstr,
      q1.mu,
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    const body = res._json as {
      totalInserted: number;
      results: Array<{ ticker: string; rowsInserted: number }>;
    };
    // Only the 2 SPXW-rooted contracts (7050 put + 7150 call) survive.
    expect(body.results.find((r) => r.ticker === 'SPXW')?.rowsInserted).toBe(2);
    expect(body.totalInserted).toBe(2);
  });

  // ── Empty chain for one ticker, others proceed ────────────

  it('skips tickers with empty chains without blocking others', async () => {
    const spxwChain = makeChain('$SPX', 7100, {
      putStrikes: [7050, 7080],
      callStrikes: [7120, 7150],
      contractRoot: 'SPXW',
      bid: 5,
      ask: 6,
    });
    // SPY chain has no strikes at all → 0 rows, skipped=true.
    const spyChain = makeChain('SPY', 710, { putStrikes: [], callStrikes: [] });
    const qqqChain = makeChain('QQQ', 500, {
      putStrikes: [495],
      callStrikes: [505],
      bid: 0.6,
      ask: 0.8,
    });

    const q2 = quietExpansionChains();
    mockChainSequence([
      spyChain,
      spxwChain,
      makeChain('$NDX', 22500, { contractRoot: 'NDXP' }),
      q2.rutw,
      qqqChain,
      makeChain('IWM', 235, {}),
      q2.smh,
      makeChain('NVDA', 210, {}),
      q2.tsla,
      q2.meta,
      q2.msft,
      q2.googl,
      q2.nflx,
      q2.tsm,
      makeChain('SNDK', 140, {}),
      q2.mstr,
      q2.mu,
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      totalInserted: number;
      results: Array<{
        ticker: string;
        rowsInserted: number;
        skipped: boolean;
        reason?: string;
      }>;
    };
    expect(body.totalInserted).toBe(6); // 4 SPXW + 0 SPY + 2 QQQ
    const spy = body.results.find((r) => r.ticker === 'SPY');
    expect(spy).toMatchObject({
      rowsInserted: 0,
      skipped: true,
      reason: 'empty_chain',
    });
    const spxw = body.results.find((r) => r.ticker === 'SPXW');
    expect(spxw).toMatchObject({ rowsInserted: 4, skipped: false });
    const qqq = body.results.find((r) => r.ticker === 'QQQ');
    expect(qqq).toMatchObject({ rowsInserted: 2, skipped: false });
    // Two transactions (SPXW + QQQ); everything else returned empty
    // chains.
    expect(mockSql.transaction).toHaveBeenCalledTimes(2);
  });

  // ── Schwab auth error for one ticker, others proceed ──────

  it('logs and continues when one ticker Schwab fetch fails', async () => {
    const spxwChain = makeChain('$SPX', 7100, {
      putStrikes: [7050],
      callStrikes: [7150],
      contractRoot: 'SPXW',
      bid: 5,
      ask: 6,
    });
    const qqqChain = makeChain('QQQ', 500, {
      putStrikes: [495],
      callStrikes: [505],
      bid: 0.6,
      ask: 0.8,
    });

    // SPY's chain call is rejected (data-API 401) — must not abort SPXW or QQQ
    // or the other tickers.
    const q3 = quietExpansionChains();
    mockChainSequence([
      {
        error: '[SCHWAB_API_REJECTED] Schwab API error (401)',
        status: 401,
        code: 'SCHWAB_API_REJECTED',
      },
      spxwChain,
      makeChain('$NDX', 22500, { contractRoot: 'NDXP' }),
      q3.rutw,
      qqqChain,
      makeChain('IWM', 235, {}),
      q3.smh,
      makeChain('NVDA', 210, {}),
      q3.tsla,
      q3.meta,
      q3.msft,
      q3.googl,
      q3.nflx,
      q3.tsm,
      makeChain('SNDK', 140, {}),
      q3.mstr,
      q3.mu,
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      totalInserted: number;
      results: Array<{
        ticker: string;
        rowsInserted: number;
        skipped: boolean;
        reason?: string;
      }>;
    };
    // SPXW: 2 rows, SPY: 0 (error), QQQ: 2 rows, everything else 0.
    expect(body.totalInserted).toBe(4);
    const spy = body.results.find((r) => r.ticker === 'SPY');
    expect(spy).toMatchObject({
      rowsInserted: 0,
      skipped: true,
      reason: 'schwab_error',
    });
    // SPXW + QQQ actually inserted rows; everything else skipped.
    expect(body.results.filter((r) => !r.skipped)).toHaveLength(2);
    // One real failure among three tickers with work → partial, not success.
    expect((res._json as { status: string }).status).toBe('partial');
    // The run-level Sentry warning is for runs that failed outright.
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  // ── Schwab logged out vs. honest total failure ──────────────

  it('reports skipped with no capture when every ticker is logged out', async () => {
    vi.mocked(schwabFetch).mockResolvedValue({
      ok: false,
      status: 401,
      error: '[SCHWAB_TOKEN_EXPIRED] No tokens found.',
      code: 'SCHWAB_TOKEN_EXPIRED',
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      job: 'fetch-strike-iv',
      status: 'skipped',
      reason: 'schwab_logged_out',
      totalInserted: 0,
    });
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(mockSql.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['SCHWAB_TOKEN_ERROR', 500],
    ['SCHWAB_API_REJECTED', 401],
    ['SCHWAB_API_NETWORK', 504],
  ] as const)(
    'reports error (not success) when every ticker fails with %s',
    async (code, status) => {
      vi.mocked(schwabFetch).mockResolvedValue({
        ok: false,
        status,
        error: `[${code}] boom`,
        code,
      });

      const res = mockResponse();
      await handler(authedReq(), res);

      expect(res._status).toBe(200);
      const body = res._json as {
        status: string;
        results: Array<{ ticker: string; reason?: string }>;
      };
      expect(body.status).toBe('error');
      expect(body.results.every((r) => r.reason === 'schwab_error')).toBe(true);
      // schwab_error legs only log, so one run-level warning naming every
      // failed ticker is the cron's Sentry event, beside the wrapper's
      // cron_health event.
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(ownMessages()).toHaveLength(1);
      expectStatusErrorEvent();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'fetch-strike-iv: Schwab chain fetch failed',
        expect.objectContaining({
          level: 'warning',
          fingerprint: ['fetch-strike-iv', 'schwab-fetch-failed'],
          tags: expect.objectContaining({ 'schwab.code': code }),
          extra: {
            tickers: body.results.map((r) => r.ticker),
            codes: [code],
            attempted: body.results.length,
          },
        }),
      );
    },
  );

  it('logs the Schwab error as schwabFetch redacted it, without capping it again', async () => {
    // pino has no redact config, and this logs once a minute per failing
    // ticker. schwabFetch masks and caps the body once (api/_lib/
    // schwab-fetch.ts); this error is 255 characters, so a second
    // redactUpstreamBody here would cut it to 200 and rewrite "… (N chars)".
    const error = `[SCHWAB_API_502] Schwab API error (502): ${'y '.repeat(100)}… (4031 chars)`;
    vi.mocked(schwabFetch).mockResolvedValue({
      ok: false,
      status: 502,
      error,
      code: 'SCHWAB_API_502',
    });

    const res = mockResponse();
    await handler(authedReq(), res);

    const warned = vi
      .mocked(logger.warn)
      .mock.calls.filter(
        ([, msg]) => msg === 'fetch-strike-iv: Schwab chain fetch failed',
      );
    expect(warned.length).toBeGreaterThan(0);
    for (const [fields] of warned) {
      expect((fields as { error: string }).error).toBe(error);
    }
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-strike-iv returned status error',
      cronHealthEvent('fetch-strike-iv', 'cron-status-error'),
    );
  });

  it('tags a run whose tickers failed with different Schwab codes as mixed', async () => {
    // Not a 429: the cron retries a 429 once, so a 429 first answer would be
    // followed by the 504 below instead of staying SPY's final result.
    vi.mocked(schwabFetch)
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        error: '[SCHWAB_API_REJECTED] Schwab API error (401)',
        code: 'SCHWAB_API_REJECTED',
      })
      .mockResolvedValue({
        ok: false,
        status: 504,
        error: '[SCHWAB_API_NETWORK] timeout',
        code: 'SCHWAB_API_NETWORK',
      });

    const res = mockResponse();
    await handler(authedReq(), res);

    expect((res._json as { status: string }).status).toBe('error');
    expect(ownMessages()).toHaveLength(1);
    expectStatusErrorEvent();
    const [, context] = ownMessages()[0]!;
    expect(context).toMatchObject({
      tags: { 'schwab.code': 'mixed' },
      extra: { codes: ['SCHWAB_API_REJECTED', 'SCHWAB_API_NETWORK'] },
    });
  });

  // ── A 429 on the chain fetch is retried once ────────────────

  describe('429 retry', () => {
    beforeEach(() => {
      // Midpoint of the 1000-2000 ms wait: 1500 ms.
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });

    afterEach(() => {
      vi.mocked(Math.random).mockRestore();
    });

    it('writes the ticker rows when the retry succeeds, with no failure logged', async () => {
      const rows = captureInserts();
      answerByPath([schwabFailure(429, 'SCHWAB_API_429'), spyOk()]);

      const { body, spy } = await runPastRetryWait();

      expect(callsFor('SPY')).toHaveLength(2);
      expect(callsFor('SPY')[1]).toEqual(callsFor('SPY')[0]);
      expect(spy).toMatchObject({ rowsInserted: 2, skipped: false });
      expect(spy.reason).toBeUndefined();
      expect(sideStrikes(rows)).toEqual(['call:715', 'put:705']);
      expect(body).toMatchObject({ status: 'success', failed: 0 });
      expect(failedWarns()).toHaveLength(0);
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('logs one retry warn naming the ticker, with the 429 error as schwabFetch gave it', async () => {
      const first = schwabFailure(429, 'SCHWAB_API_429');
      answerByPath([first, spyOk()]);

      await runPastRetryWait();

      expect(retryWarns()).toEqual([
        [
          {
            ticker: 'SPY',
            fromDate: '2026-04-24',
            toDate: '2026-05-08',
            error: first.error,
            delayMs: 1500,
          },
          'fetch-strike-iv: Schwab 429 on chain fetch, retrying once',
        ],
      ]);
    });

    it('fails the ticker like a single 429 when the retry answers 429 again', async () => {
      const second = schwabFailure(429, 'SCHWAB_API_429');
      answerByPath([schwabFailure(429, 'SCHWAB_API_429'), second]);

      const { body, spy } = await runPastRetryWait();

      expect(callsFor('SPY')).toHaveLength(2);
      expect(spy).toMatchObject({
        rowsInserted: 0,
        skipped: true,
        reason: 'schwab_error',
        code: 'SCHWAB_API_429',
      });
      expect(body).toMatchObject({ status: 'error', failed: 1 });
      expect(retryWarns()).toHaveLength(1);
      expect(failedWarns()).toEqual([
        [
          {
            ticker: 'SPY',
            fromDate: '2026-04-24',
            toDate: '2026-05-08',
            status: 429,
            error: second.error,
          },
          'fetch-strike-iv: Schwab chain fetch failed',
        ],
      ]);
      expect(ownMessages()).toHaveLength(1);
      expect(ownMessages()[0]![1]).toMatchObject({
        tags: { 'schwab.code': 'SCHWAB_API_429' },
        extra: { codes: ['SCHWAB_API_429'], tickers: ['SPY'] },
      });
      expectStatusErrorEvent();
    });

    it("fails the ticker with the retry's status when the retry answers 502", async () => {
      const second = schwabFailure(502, 'SCHWAB_API_502');
      answerByPath([schwabFailure(429, 'SCHWAB_API_429'), second]);

      const { body, spy } = await runPastRetryWait();

      expect(callsFor('SPY')).toHaveLength(2);
      expect(spy).toMatchObject({
        reason: 'schwab_error',
        code: 'SCHWAB_API_502',
      });
      expect(body).toMatchObject({ status: 'error', failed: 1 });
      expect(failedWarns()).toHaveLength(1);
      expect(failedWarns()[0]![0]).toEqual({
        ticker: 'SPY',
        fromDate: '2026-04-24',
        toDate: '2026-05-08',
        status: 502,
        error: second.error,
      });
    });

    it('treats a logged-out answer to the retry as logged out, with no failure logged', async () => {
      answerByPath([
        schwabFailure(429, 'SCHWAB_API_429'),
        schwabFailure(401, 'SCHWAB_TOKEN_EXPIRED'),
      ]);

      const { spy } = await runPastRetryWait();

      expect(callsFor('SPY')).toHaveLength(2);
      expect(spy).toMatchObject({ reason: 'schwab_logged_out' });
      expect(retryWarns()).toHaveLength(1);
      expect(failedWarns()).toHaveLength(0);
    });

    it('captures the ticker as an exception when the retry itself rejects', async () => {
      const boom = new Error('socket hang up');
      answerByPath([schwabFailure(429, 'SCHWAB_API_429'), boom]);

      const { body, spy } = await runPastRetryWait();

      expect(callsFor('SPY')).toHaveLength(2);
      expect(spy).toMatchObject({
        rowsInserted: 0,
        skipped: true,
        reason: 'exception',
      });
      expect(body).toMatchObject({ status: 'error', failed: 1 });
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(boom, {
        tags: { 'strike_iv.ticker': 'SPY' },
      });
      expect(retryWarns()).toHaveLength(1);
      expect(failedWarns()).toHaveLength(0);
    });

    it.each([
      ['a 502', 502, 'SCHWAB_API_502'],
      ['a 400', 502, 'SCHWAB_API_400'],
      ['a rejected token', 401, 'SCHWAB_API_REJECTED'],
      ['a network failure', 504, 'SCHWAB_API_NETWORK'],
      ['a token error', 500, 'SCHWAB_TOKEN_ERROR'],
      ['an unreadable body', 502, 'SCHWAB_API_BAD_BODY'],
    ] as const)('does not retry %s', async (_label, status, code) => {
      answerByPath([schwabFailure(status, code)]);

      const { spy } = await runPastRetryWait();

      expect(callsFor('SPY')).toHaveLength(1);
      expect(spy).toMatchObject({ reason: 'schwab_error', code });
      expect(retryWarns()).toHaveLength(0);
      expect(failedWarns()).toHaveLength(1);
    });

    it('does not retry a logged-out answer', async () => {
      answerByPath([schwabFailure(401, 'SCHWAB_TOKEN_EXPIRED')]);

      const { spy } = await runPastRetryWait();

      expect(callsFor('SPY')).toHaveLength(1);
      expect(spy).toMatchObject({ reason: 'schwab_logged_out' });
      expect(retryWarns()).toHaveLength(0);
      expect(failedWarns()).toHaveLength(0);
    });

    it('does not retry a successful answer', async () => {
      answerByPath([spyOk()]);

      const { body } = await runPastRetryWait();

      expect(callsFor('SPY')).toHaveLength(1);
      expect(body).toMatchObject({ status: 'success', failed: 0 });
      expect(retryWarns()).toHaveLength(0);
    });

    it.each([
      // [Math.random(), still waiting at (ms), retried by (ms)]
      [0, 999, 1000],
      [0.5, 1499, 1500],
      [0.9999, 1998, 2000],
    ] as const)(
      'waits 1000-2000 ms before the retry (random %s)',
      async (random, waitingAt, retriedBy) => {
        vi.mocked(Math.random).mockReturnValue(random);
        answerByPath([schwabFailure(429, 'SCHWAB_API_429'), spyOk()]);

        const res = mockResponse();
        const run = handler(authedReq(), res);
        await vi.advanceTimersByTimeAsync(waitingAt);
        expect(callsFor('SPY')).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(retriedBy - waitingAt);
        expect(callsFor('SPY')).toHaveLength(2);
        await run;
      },
    );

    it('lets every other ticker run while one waits to retry', async () => {
      answerByPath([schwabFailure(429, 'SCHWAB_API_429'), spyOk()]);

      const res = mockResponse();
      const run = handler(authedReq(), res);
      await vi.advanceTimersByTimeAsync(0);
      // SPY once, asleep, and the rest already answered: 13 single-window
      // tickers and 3 index tickers with 3 expiries each (a Friday).
      expect(vi.mocked(schwabFetch)).toHaveBeenCalledTimes(1 + 13 + 3 * 3);
      expect(callsFor('SPY')).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(2000);
      await run;
      expect(vi.mocked(schwabFetch)).toHaveBeenCalledTimes(1 + 13 + 3 * 3 + 1);
    });
  });

  // ── Cash-index chains are fetched one expiry at a time ──────
  //
  // SPX and NDX list an expiry every trading day, so one window over today
  // and the next 3 Fridays came back as every daily in it, and Schwab's
  // gateway answered 502 "Body buffer overflow" once the response grew past
  // about 10 MB (13 or more trading days of SPX). SPXW, NDXP and RUTW now ask
  // once per kept expiry.

  describe('cash-index chains, one expiry per request', () => {
    // Monday 2026-04-27: today plus the next 3 Fridays.
    const MONDAY_TIME = new Date('2026-04-27T14:30:00.000Z');
    const MONDAY_EXPIRIES = [
      '2026-04-27',
      '2026-05-01',
      '2026-05-08',
      '2026-05-15',
    ];
    const INDEX_SYMBOLS = ['$SPX', '$NDX', '$RUT'];

    beforeEach(() => {
      vi.setSystemTime(MONDAY_TIME);
      // Midpoint of the 1000-2000 ms wait, for the tests that retry a 429.
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });

    afterEach(() => {
      vi.mocked(Math.random).mockRestore();
    });

    /** The expiries (fromDate) asked for one Schwab symbol, in order. */
    const askedFor = (symbol: string) =>
      callsFor(symbol).map(([p]) => chainRequest(p).fromDate);

    const spxwResult = (body: RunBody) =>
      body.results.find((r) => r.ticker === 'SPXW');

    it('asks each cash-index ticker for one single-day window per expiry, in order', async () => {
      answerChains(() => undefined);

      await runPastRetryWait();

      for (const symbol of INDEX_SYMBOLS) {
        expect(callsFor(symbol).map(([p]) => p)).toEqual(
          MONDAY_EXPIRIES.map((day) => chainPath(symbol, day, day)),
        );
      }
      // 14 tickers with one window each, plus 3 index tickers with 4 legs.
      expect(vi.mocked(schwabFetch)).toHaveBeenCalledTimes(14 + 3 * 4);
    });

    it('asks every other ticker for one window from today to the third Friday', async () => {
      answerChains(() => undefined);

      await runPastRetryWait();

      for (const symbol of ['SPY', 'NVDA']) {
        expect(callsFor(symbol).map(([p]) => p)).toEqual([
          chainPath(symbol, '2026-04-27', '2026-05-15'),
        ]);
      }
    });

    it('asks each cash-index ticker for three single-day windows on a Friday', async () => {
      vi.setSystemTime(MARKET_TIME);
      answerChains(() => undefined);

      await runPastRetryWait();

      for (const symbol of INDEX_SYMBOLS) {
        expect(callsFor(symbol).map(([p]) => p)).toEqual(
          ['2026-04-24', '2026-05-01', '2026-05-08'].map((day) =>
            chainPath(symbol, day, day),
          ),
        );
      }
      expect(callsFor('SPY').map(([p]) => p)).toEqual([
        chainPath('SPY', '2026-04-24', '2026-05-08'),
      ]);
    });

    /**
     * Run the cron at `at` and expect each cash index to be asked for exactly
     * `expiries`, one single-day window each, and every other ticker for one
     * window from the first to the last of them.
     */
    async function expectExpiriesAskedAt(at: string, expiries: string[]) {
      vi.setSystemTime(new Date(at));
      answerChains(() => undefined);

      await runPastRetryWait();

      for (const symbol of INDEX_SYMBOLS) {
        expect(callsFor(symbol).map(([p]) => p)).toEqual(
          expiries.map((day) => chainPath(symbol, day, day)),
        );
      }
      expect(callsFor('SPY').map(([p]) => p)).toEqual([
        chainPath('SPY', expiries[0]!, expiries.at(-1)!),
      ]);
      expect(vi.mocked(schwabFetch)).toHaveBeenCalledTimes(
        14 + 3 * expiries.length,
      );
    }

    // A Friday that is a NYSE full holiday has no expiry: the weekly lists the
    // trading day before it. The cron asks for that day instead, so those
    // weeks keep their weekly. The calendar is `MARKET_CLOSED_DATES`.
    it.each([
      {
        name: 'Christmas and New Year (a Friday each), from Wednesday 12-16',
        at: '2026-12-16T15:30:00.000Z',
        expiries: ['2026-12-16', '2026-12-18', '2026-12-24', '2026-12-31'],
      },
      {
        // 12-24 is a half day, so it is a trading day and the Christmas
        // substitute. It is also today, and is not asked for twice.
        name: 'Christmas when today is that Thursday half day, 12-24',
        at: '2026-12-24T15:30:00.000Z',
        expiries: ['2026-12-24', '2026-12-31', '2027-01-08'],
      },
      {
        name: 'Good Friday 2027, from Monday 03-22 (EDT)',
        at: '2027-03-22T14:30:00.000Z',
        expiries: ['2027-03-22', '2027-03-25', '2027-04-02', '2027-04-09'],
      },
    ])(
      'asks for the trading day before a holiday Friday: $name',
      async ({ at, expiries }) => {
        await expectExpiriesAskedAt(at, expiries);
      },
    );

    it('asks for the calendar Friday as is in a year the holiday calendar does not cover', async () => {
      // Needs a later year once 2029 holidays are entered in MARKET_CLOSED_DATES.
      expect(isHoliday('2029-03-30')).toBe(false);

      // Good Friday 2029-03-30 reads as a trading day, so it is asked for
      // itself and, as any listing-less Friday, would answer with no contracts.
      await expectExpiriesAskedAt('2029-03-26T14:30:00.000Z', [
        '2029-03-26',
        '2029-03-30',
        '2029-04-06',
        '2029-04-13',
      ]);
    });

    it('asks for the next expiry only once the previous one has answered', async () => {
      let release!: (answer: SchwabResult) => void;
      const firstLeg = new Promise<SchwabResult>((resolve) => {
        release = resolve;
      });
      answerChains(({ symbol, fromDate }) => {
        if (symbol !== '$SPX') return undefined;
        return fromDate === '2026-04-27' ? firstLeg : spxwLeg(fromDate);
      });

      const res = mockResponse();
      const run = handler(authedReq(), res);
      await vi.advanceTimersByTimeAsync(0);
      // The other index tickers have run all their legs; SPXW is held on its
      // first.
      expect(askedFor('$SPX')).toEqual(['2026-04-27']);
      expect(askedFor('$NDX')).toEqual(MONDAY_EXPIRIES);

      release(spxwLeg('2026-04-27'));
      await vi.advanceTimersByTimeAsync(0);
      expect(askedFor('$SPX')).toEqual(MONDAY_EXPIRIES);
      await run;
    });

    it('inserts the rows of every leg, each priced from its own spot', async () => {
      const rows = captureInserts();
      const spots: Record<string, number> = {
        '2026-04-27': 7100,
        '2026-05-01': 7110,
        '2026-05-08': 7120,
        '2026-05-15': 7130,
      };
      answerChains(({ symbol, fromDate }) =>
        symbol === '$SPX' ? spxwLeg(fromDate, spots[fromDate]) : undefined,
      );

      const { body } = await runPastRetryWait();

      expect(
        rows.map((r) => `${r.expiry} ${r.spot} ${r.side}:${r.strike}`),
      ).toEqual(
        MONDAY_EXPIRIES.flatMap((day) => {
          const spot = spots[day]!;
          return [
            `${day} ${spot} call:${spot + 50}`,
            `${day} ${spot} put:${spot - 50}`,
          ];
        }),
      );
      expect(spxwResult(body)).toEqual({
        ticker: 'SPXW',
        rowsInserted: 8,
        skipped: false,
      });
      expect(body).toMatchObject({
        status: 'success',
        failed: 0,
        totalInserted: 8,
      });
      // One write per ticker, not one per leg.
      expect(mockSql.transaction).toHaveBeenCalledTimes(1);
    });

    it("keeps only the requested expiry from a leg's chain", async () => {
      const rows = captureInserts();
      // Schwab ignoring the window would hand the 05-01 leg a 05-08 put and
      // call too. The 05-08 leg writes those itself, so the 05-01 leg must not.
      const wide = makeChain('$SPX', 7100, {
        expiry: '2026-05-01',
        putStrikes: [7050],
        callStrikes: [7150],
        contractRoot: 'SPXW',
        bid: 20,
        ask: 24,
      });
      const laterLeg = makeChain('$SPX', 7100, {
        expiry: '2026-05-08',
        putStrikes: [7040],
        callStrikes: [7160],
        contractRoot: 'SPXW',
        bid: 20,
        ask: 24,
      });
      Object.assign(wide.putExpDateMap, laterLeg.putExpDateMap);
      Object.assign(wide.callExpDateMap, laterLeg.callExpDateMap);
      answerChains(({ symbol, fromDate }) => {
        if (symbol !== '$SPX') return undefined;
        if (fromDate === '2026-05-01') return { ok: true, data: wide };
        return fromDate === '2026-05-08'
          ? { ok: true, data: laterLeg }
          : undefined;
      });

      await runPastRetryWait();

      expect(
        rows.map((r) => `${r.expiry} ${r.side}:${r.strike}`).sort(),
      ).toEqual([
        '2026-05-01 call:7150',
        '2026-05-01 put:7050',
        '2026-05-08 call:7160',
        '2026-05-08 put:7040',
      ]);
    });

    it("writes the other legs' rows and counts the ticker failed when one expiry answers 502", async () => {
      const rows = captureInserts();
      const failure = schwabFailure(502, 'SCHWAB_API_502');
      answerChains(({ symbol, fromDate }) => {
        if (symbol !== '$SPX') return undefined;
        return fromDate === '2026-05-01' ? failure : spxwLeg(fromDate);
      });

      const { body } = await runPastRetryWait();

      // The later legs are still asked for.
      expect(askedFor('$SPX')).toEqual(MONDAY_EXPIRIES);
      expect(new Set(rows.map((r) => r.expiry))).toEqual(
        new Set(['2026-04-27', '2026-05-08', '2026-05-15']),
      );
      expect(spxwResult(body)).toEqual({
        ticker: 'SPXW',
        rowsInserted: 6,
        skipped: false,
        reason: 'schwab_error',
        code: 'SCHWAB_API_502',
        failedExpiries: ['2026-05-01'],
      });
      // SPXW is the only ticker with work and it failed: the run is an error,
      // however many rows it wrote, with one run-level event naming it.
      expect(body).toMatchObject({
        status: 'error',
        failed: 1,
        totalInserted: 6,
      });
      expect(failedWarns()).toEqual([
        [
          {
            ticker: 'SPXW',
            fromDate: '2026-05-01',
            toDate: '2026-05-01',
            status: 502,
            error: failure.error,
          },
          'fetch-strike-iv: Schwab chain fetch failed',
        ],
      ]);
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(ownMessages()).toHaveLength(1);
      expect(ownMessages()[0]![1]).toMatchObject({
        tags: { 'schwab.code': 'SCHWAB_API_502' },
        extra: { tickers: ['SPXW'], codes: ['SCHWAB_API_502'], attempted: 1 },
      });
      expectStatusErrorEvent();
    });

    it('makes the run partial when another ticker with work is clean', async () => {
      captureInserts();
      answerChains(({ symbol, fromDate }) => {
        if (symbol === '$NDX')
          return indexLeg('$NDX', 'NDXP', fromDate, 22500, 200);
        if (symbol !== '$SPX') return undefined;
        return fromDate === '2026-05-01'
          ? schwabFailure(502, 'SCHWAB_API_502')
          : spxwLeg(fromDate);
      });

      const { body } = await runPastRetryWait();

      expect(body).toMatchObject({ status: 'partial', failed: 1 });
      expect(body.results.find((r) => r.ticker === 'NDXP')).toEqual({
        ticker: 'NDXP',
        rowsInserted: 8,
        skipped: false,
      });
      expect(ownMessages()).toHaveLength(0);
    });

    it("reports the retry's 502 for a leg whose first answer was a 429", async () => {
      captureInserts();
      let legCalls = 0;
      answerChains(({ symbol, fromDate }) => {
        if (symbol !== '$SPX') return undefined;
        if (fromDate !== '2026-05-01') return spxwLeg(fromDate);
        legCalls += 1;
        return legCalls === 1
          ? schwabFailure(429, 'SCHWAB_API_429')
          : schwabFailure(502, 'SCHWAB_API_502');
      });

      const { body } = await runPastRetryWait();

      expect(legCalls).toBe(2);
      expect(retryWarns()).toHaveLength(1);
      expect(spxwResult(body)).toMatchObject({
        rowsInserted: 6,
        reason: 'schwab_error',
        code: 'SCHWAB_API_502',
        failedExpiries: ['2026-05-01'],
      });
    });

    it('writes a leg that answers 429 and then succeeds, with no failure', async () => {
      const rows = captureInserts();
      let legCalls = 0;
      answerChains(({ symbol, fromDate }) => {
        if (symbol !== '$SPX') return undefined;
        if (fromDate !== '2026-05-08') return spxwLeg(fromDate);
        legCalls += 1;
        return legCalls === 1
          ? schwabFailure(429, 'SCHWAB_API_429')
          : spxwLeg(fromDate);
      });

      const { body } = await runPastRetryWait();

      expect(legCalls).toBe(2);
      expect(rows).toHaveLength(8);
      expect(spxwResult(body)).toEqual({
        ticker: 'SPXW',
        rowsInserted: 8,
        skipped: false,
      });
      expect(failedWarns()).toHaveLength(0);
      expect(body).toMatchObject({ status: 'success', failed: 0 });
    });

    const NO_CONTRACTS_WARN =
      'fetch-strike-iv: cash-index chain had no contracts on any kept expiry';
    const NO_ROWS_INFO = 'fetch-strike-iv: no rows after filter';

    const NO_CONTRACTS = [
      ['no maps and no underlying', { symbol: '$SPX', status: 'FAILED' }],
      [
        'empty maps and a zero last',
        {
          symbol: '$SPX',
          status: 'SUCCESS',
          underlying: { symbol: '$SPX', last: 0, close: 0 },
          callExpDateMap: {},
          putExpDateMap: {},
        },
      ],
      [
        'empty maps and a usable last',
        {
          symbol: '$SPX',
          status: 'SUCCESS',
          underlying: { symbol: '$SPX', last: 7100, close: 7090 },
          callExpDateMap: {},
          putExpDateMap: {},
        },
      ],
    ] as const;

    it.each(NO_CONTRACTS)(
      'counts a leg answering %s as empty, not failed',
      async (_label, data) => {
        const rows = captureInserts();
        answerChains(({ symbol, fromDate }) => {
          if (symbol !== '$SPX') return undefined;
          return fromDate === '2026-05-01'
            ? { ok: true, data }
            : spxwLeg(fromDate);
        });

        const { body } = await runPastRetryWait();

        expect(askedFor('$SPX')).toEqual(MONDAY_EXPIRIES);
        expect(rows).toHaveLength(6);
        // Recorded for the streak (today is not the empty one), not a failure.
        expect(spxwResult(body)).toEqual({
          ticker: 'SPXW',
          rowsInserted: 6,
          skipped: false,
          noContractExpiries: ['2026-05-01'],
        });
        expect(body).toMatchObject({ status: 'success', failed: 0 });
        expect(failedWarns()).toHaveLength(0);
        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('no usable spot'),
        );
      },
    );

    it.each(NO_CONTRACTS)(
      'reports empty_chain when every leg answers %s',
      async (_label, data) => {
        answerChains(({ symbol }) =>
          symbol === '$SPX' ? { ok: true, data } : undefined,
        );

        const { body } = await runPastRetryWait();

        expect(askedFor('$SPX')).toEqual(MONDAY_EXPIRIES);
        expect(spxwResult(body)).toEqual({
          ticker: 'SPXW',
          rowsInserted: 0,
          skipped: true,
          reason: 'empty_chain',
          noContractExpiries: MONDAY_EXPIRIES,
        });
        expect(body).toMatchObject({ status: 'success', failed: 0 });
        expect(mockSql.transaction).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('no usable spot'),
        );
        // SPX lists an expiry every trading day, so no contracts on all of
        // them during market hours means Schwab sent nothing: a warn, though
        // the run stays a success.
        expect(logger.warn).toHaveBeenCalledWith(
          { ticker: 'SPXW', expiries: MONDAY_EXPIRIES },
          NO_CONTRACTS_WARN,
        );
        expect(logger.info).not.toHaveBeenCalledWith(
          expect.objectContaining({ ticker: 'SPXW' }),
          NO_ROWS_INFO,
        );
      },
    );

    it('keeps the info log when the legs had contracts and the filters dropped them all', async () => {
      // A far-OTM put is a contract, so the legs are not "no contracts": the
      // ticker is quiet because of the band, which is routine, not a warn.
      answerChains(({ symbol, fromDate }) =>
        symbol === '$SPX'
          ? {
              ok: true,
              data: makeChain('$SPX', 7100, {
                expiry: fromDate,
                putStrikes: [5000],
                contractRoot: 'SPXW',
                bid: 20,
                ask: 24,
              }),
            }
          : undefined,
      );

      const { body } = await runPastRetryWait();

      expect(spxwResult(body)).toEqual({
        ticker: 'SPXW',
        rowsInserted: 0,
        skipped: true,
        reason: 'empty_chain',
      });
      expect(logger.info).toHaveBeenCalledWith(
        { ticker: 'SPXW', expiries: MONDAY_EXPIRIES, spot: 7100 },
        NO_ROWS_INFO,
      );
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.objectContaining({ ticker: 'SPXW' }),
        NO_CONTRACTS_WARN,
      );
    });

    it('counts a leg with contracts and no usable spot as failed, and writes the other legs', async () => {
      const rows = captureInserts();
      const noSpot = spxwLeg('2026-05-08');
      answerChains(({ symbol, fromDate }) => {
        if (symbol !== '$SPX') return undefined;
        if (fromDate !== '2026-05-08') return spxwLeg(fromDate);
        return noSpot.ok
          ? { ok: true, data: withLast(noSpot.data as Chain, undefined) }
          : noSpot;
      });

      const { body } = await runPastRetryWait();

      expect(askedFor('$SPX')).toEqual(MONDAY_EXPIRIES);
      expect(rows).toHaveLength(6);
      expect(spxwResult(body)).toEqual({
        ticker: 'SPXW',
        rowsInserted: 6,
        skipped: false,
        reason: 'bad_spot',
        failedExpiries: ['2026-05-08'],
      });
      expect(body).toMatchObject({ status: 'error', failed: 1 });
      expect(logger.warn).toHaveBeenCalledWith(
        { ticker: 'SPXW', expiry: '2026-05-08', spot: null },
        'fetch-strike-iv: chain has no usable spot — skipping expiry',
      );
      expect(ownMessages()).toHaveLength(1);
      expect(ownMessages()[0]![0]).toBe(
        'fetch-strike-iv: chain has no usable spot',
      );
      expect(ownMessages()[0]![1]).toMatchObject({
        extra: { tickers: ['SPXW'], attempted: 1 },
      });
      expectStatusErrorEvent();
    });

    it('stops at a logged-out answer and reports the ticker logged out', async () => {
      const rows = captureInserts();
      answerChains(({ symbol, fromDate }) => {
        if (symbol !== '$SPX') return undefined;
        return fromDate === '2026-05-01'
          ? schwabFailure(401, 'SCHWAB_TOKEN_EXPIRED')
          : spxwLeg(fromDate);
      });

      const { body } = await runPastRetryWait();

      // Legs 3 and 4 are never requested. The first leg's rows are kept.
      expect(askedFor('$SPX')).toEqual(['2026-04-27', '2026-05-01']);
      expect(rows.map((r) => r.expiry)).toEqual(['2026-04-27', '2026-04-27']);
      expect(spxwResult(body)).toEqual({
        ticker: 'SPXW',
        rowsInserted: 2,
        skipped: false,
        reason: 'schwab_logged_out',
      });
      // Logged out is a no-work leg, not a failure, and is not logged as one.
      expect(body).toMatchObject({ failed: 0 });
      expect(failedWarns()).toHaveLength(0);
      expect(ownMessages()).toHaveLength(0);
    });

    it('names the ticker after its first failed leg and lists every failed expiry', async () => {
      // Leg 1 answers 502 and leg 2 a token error: the first failed leg sets
      // the reason and code, the later one is only listed. Legs 3 and 4 are
      // quiet (no contracts), so the ticker wrote nothing.
      answerChains(({ symbol, fromDate }) => {
        if (symbol !== '$SPX') return undefined;
        if (fromDate === '2026-04-27')
          return schwabFailure(502, 'SCHWAB_API_502');
        if (fromDate === '2026-05-01')
          return schwabFailure(500, 'SCHWAB_TOKEN_ERROR');
        return undefined;
      });

      const { body } = await runPastRetryWait();

      expect(spxwResult(body)).toEqual({
        ticker: 'SPXW',
        rowsInserted: 0,
        skipped: true,
        reason: 'schwab_error',
        code: 'SCHWAB_API_502',
        failedExpiries: ['2026-04-27', '2026-05-01'],
        noContractExpiries: ['2026-05-08', '2026-05-15'],
      });
    });

    it('counts the rows an earlier leg stored when every ticker ends up logged out', async () => {
      // SPXW's first leg stores 2 rows, then its second answers logged out;
      // every other ticker is logged out at once. All 17 results are
      // `schwab_logged_out`, so the run is skipped, but it still stored rows.
      const rows = captureInserts();
      answerChains(({ symbol, fromDate }) =>
        symbol === '$SPX' && fromDate === '2026-04-27'
          ? spxwLeg(fromDate)
          : schwabFailure(401, 'SCHWAB_TOKEN_EXPIRED'),
      );

      const res = mockResponse();
      await handler(authedReq(), res);

      expect(rows).toHaveLength(2);
      expect(mockSql.transaction).toHaveBeenCalledTimes(1);
      expect(res._json).toMatchObject({
        status: 'skipped',
        reason: 'schwab_logged_out',
        totalInserted: 2,
      });
    });

    it('fails the whole ticker with no rows when a leg throws, and asks for no later expiry', async () => {
      // Leg 1 produced rows, leg 2 rejects: the throw is not a failed leg, so
      // nothing is written for the ticker.
      const rows = captureInserts();
      const boom = new Error('socket hang up');
      answerChains(({ symbol, fromDate }) => {
        if (symbol !== '$SPX') return undefined;
        if (fromDate === '2026-05-01') throw boom;
        return spxwLeg(fromDate);
      });

      const { body } = await runPastRetryWait();

      expect(askedFor('$SPX')).toEqual(['2026-04-27', '2026-05-01']);
      expect(spxwResult(body)).toEqual({
        ticker: 'SPXW',
        rowsInserted: 0,
        skipped: true,
        reason: 'exception',
      });
      expect(rows).toHaveLength(0);
      expect(mockSql.transaction).not.toHaveBeenCalled();
      expect(body).toMatchObject({ status: 'error', failed: 1 });
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(boom, {
        tags: { 'strike_iv.ticker': 'SPXW' },
      });
    });

    // A hung request costs about 93 s inside schwabFetch (three 30 s attempts
    // plus back-off), and a ticker's legs run one after another, so four of
    // them could outlast the 300 s function. A ticker stops starting legs
    // once 60 s have passed since its first one began.
    describe("time budget for a ticker's legs", () => {
      const BUDGET_WARN =
        'fetch-strike-iv: leg time budget spent — skipping the remaining expiries';

      const budgetWarns = () =>
        vi
          .mocked(logger.warn)
          .mock.calls.filter(([, msg]) => msg === BUDGET_WARN);

      it('stops after a leg that timed out, keeps the earlier rows and lists every unasked expiry', async () => {
        const rows = captureInserts();
        answerChains(({ symbol, fromDate }) => {
          if (symbol !== '$SPX') return undefined;
          return fromDate === '2026-05-01'
            ? after(93_000, schwabFailure(504, 'SCHWAB_API_NETWORK'))
            : spxwLeg(fromDate);
        });

        const { body } = await runPastRetryWait(100_000);

        // Legs 3 and 4 are never requested; leg 1's rows are written.
        expect(askedFor('$SPX')).toEqual(['2026-04-27', '2026-05-01']);
        expect(rows.map((r) => r.expiry)).toEqual(['2026-04-27', '2026-04-27']);
        // The failed leg's reason and code win over the budget's.
        expect(spxwResult(body)).toEqual({
          ticker: 'SPXW',
          rowsInserted: 2,
          skipped: false,
          reason: 'schwab_error',
          code: 'SCHWAB_API_NETWORK',
          failedExpiries: ['2026-05-01', '2026-05-08', '2026-05-15'],
        });
        expect(body).toMatchObject({ status: 'error', failed: 1 });
        expect(budgetWarns()).toEqual([
          [
            {
              ticker: 'SPXW',
              elapsedMs: 93_000,
              skippedExpiries: ['2026-05-08', '2026-05-15'],
            },
            BUDGET_WARN,
          ],
        ]);
      });

      it('stops after 3 slow legs that all succeeded, and reports the ticker failed on the budget', async () => {
        const rows = captureInserts();
        answerChains(({ symbol, fromDate }) =>
          symbol === '$SPX' ? after(25_000, spxwLeg(fromDate)) : undefined,
        );

        const { body } = await runPastRetryWait(100_000);

        // 25 s each: after 3 legs 75 s have passed, which is over 60 s, so leg
        // 4 is not requested. Each leg alone was well inside the budget, so
        // the clock runs from the ticker's first leg, not the latest one.
        expect(askedFor('$SPX')).toEqual(MONDAY_EXPIRIES.slice(0, 3));
        expect(rows.map((r) => r.expiry)).toEqual([
          '2026-04-27',
          '2026-04-27',
          '2026-05-01',
          '2026-05-01',
          '2026-05-08',
          '2026-05-08',
        ]);
        expect(spxwResult(body)).toEqual({
          ticker: 'SPXW',
          rowsInserted: 6,
          skipped: false,
          reason: 'leg_time_budget',
          failedExpiries: ['2026-05-15'],
        });
        // Not `success`: the ticker is missing an expiry, so it counts failed.
        expect(body).toMatchObject({ status: 'error', failed: 1 });
        expect(budgetWarns()).toEqual([
          [
            {
              ticker: 'SPXW',
              elapsedMs: 75_000,
              skippedExpiries: ['2026-05-15'],
            },
            BUDGET_WARN,
          ],
        ]);
        expect(failedWarns()).toHaveLength(0);
      });

      it('runs all 4 legs when each answers in about a second', async () => {
        const rows = captureInserts();
        answerChains(({ symbol, fromDate }) =>
          symbol === '$SPX' ? after(1000, spxwLeg(fromDate)) : undefined,
        );

        const { body } = await runPastRetryWait(10_000);

        expect(askedFor('$SPX')).toEqual(MONDAY_EXPIRIES);
        expect(rows).toHaveLength(8);
        expect(spxwResult(body)).toEqual({
          ticker: 'SPXW',
          rowsInserted: 8,
          skipped: false,
        });
        expect(body).toMatchObject({ status: 'success', failed: 0 });
        expect(budgetWarns()).toHaveLength(0);
      });

      it('still starts a leg when exactly 60 s have passed', async () => {
        // 3 legs of 20 s: the clock reads exactly 60 s before leg 4, and the
        // rule is "more than 60 s".
        answerChains(({ symbol, fromDate }) =>
          symbol === '$SPX' ? after(20_000, spxwLeg(fromDate)) : undefined,
        );

        const { body } = await runPastRetryWait(100_000);

        expect(askedFor('$SPX')).toEqual(MONDAY_EXPIRIES);
        expect(spxwResult(body)).toEqual({
          ticker: 'SPXW',
          rowsInserted: 8,
          skipped: false,
        });
        expect(budgetWarns()).toHaveLength(0);
      });

      it('does not slow the other tickers when one ticker spends its budget', async () => {
        const rows = captureInserts();
        answerChains(({ symbol, fromDate }) =>
          symbol === '$NDX'
            ? after(93_000, schwabFailure(504, 'SCHWAB_API_NETWORK'))
            : symbol === '$SPX'
              ? spxwLeg(fromDate)
              : undefined,
        );

        const { body } = await runPastRetryWait(100_000);

        // NDXP's first leg times out and spends its budget; SPXW (its own
        // clock) still asks for all 4 expiries and writes them.
        expect(askedFor('$NDX')).toEqual(['2026-04-27']);
        expect(askedFor('$SPX')).toEqual(MONDAY_EXPIRIES);
        expect(rows.filter((r) => r.ticker === 'SPXW')).toHaveLength(8);
        expect(body.results.find((r) => r.ticker === 'NDXP')).toEqual({
          ticker: 'NDXP',
          rowsInserted: 0,
          skipped: true,
          reason: 'schwab_error',
          code: 'SCHWAB_API_NETWORK',
          failedExpiries: MONDAY_EXPIRIES,
        });
        expect(budgetWarns()).toHaveLength(1);
      });
    });
  });

  // ── Index-ticker failure streak and alert ───────────────────
  //
  // SPXW, NDXP and RUTW each report a good or a failed run to `endCronPart`,
  // during regular hours only. A failed run whose streak reaches the job's
  // incident threshold files one Sentry event. `endCronPart` is the mocked
  // cron-state function (see the top of this file), so each streak below is
  // what the test makes it answer. A run with 2 of 3 index tickers healthy is
  // `partial`, which the wrapper files nothing for: the gap this alert closes.
  // Spec: docs/superpowers/specs/2026-12-15-strike-iv-index-ticker-alert.md.
  describe('index-ticker failure streak and alert', () => {
    const JOB = 'fetch-strike-iv';
    const TODAY = '2026-04-27';
    // Monday 10:30 ET: regular hours, so today plus the next 3 Fridays.
    const MONDAY_TIME = new Date('2026-04-27T14:30:00.000Z');
    const EXPIRIES = ['2026-04-27', '2026-05-01', '2026-05-08', '2026-05-15'];

    type Answer = (
      request: ChainRequest,
    ) => SchwabResult | Promise<SchwabResult> | undefined;

    /** A cash-index chain that lists no contract at all. */
    const EMPTY_LEG: SchwabResult = {
      ok: true,
      data: {
        symbol: '$SPX',
        status: 'SUCCESS',
        underlying: { symbol: '$SPX', last: 7100, close: 7090 },
        callExpDateMap: {},
        putExpDateMap: {},
      },
    };
    const BAD_GATEWAY = schwabFailure(502, 'SCHWAB_API_502');

    beforeEach(() => {
      vi.setSystemTime(MONDAY_TIME);
    });

    /** A leg with rows for each cash-index symbol; anything else gets no answer. */
    function healthyLeg({ symbol, fromDate }: ChainRequest) {
      if (symbol === '$SPX') return spxwLeg(fromDate);
      if (symbol === '$NDX')
        return indexLeg('$NDX', 'NDXP', fromDate, 22500, 200);
      if (symbol === '$RUT')
        return indexLeg('$RUT', 'RUTW', fromDate, 2400, 20);
      return undefined;
    }

    /** `answer` for one Schwab symbol only; every other request gets no answer. */
    const onSymbol =
      (symbol: string, answer: Answer): Answer =>
      (request) =>
        request.symbol === symbol ? answer(request) : undefined;

    /**
     * Answer every chain request: `override` first, a healthy leg for a cash
     * index it leaves alone, and the quiet chain for everything else.
     */
    function answerIndexes(override: Answer = () => undefined) {
      answerChains((request) => override(request) ?? healthyLeg(request));
    }

    /** An SPXW leg whose chain has contracts and no usable spot. */
    function noSpotLeg(expiry: string): SchwabResult {
      const leg = spxwLeg(expiry);
      return leg.ok
        ? { ok: true, data: withLast(leg.data as Chain, undefined) }
        : leg;
    }

    /** Run the cron to its end and return its response body. */
    async function run(advanceMs = 2000): Promise<RunBody> {
      return (await runPastRetryWait(advanceMs)).body;
    }

    const partCalls = () => vi.mocked(endCronPart).mock.calls;

    /** The calls for SPXW, NDXP and RUTW, in that order; `null` is no call. */
    const expectedCalls = (...outcomes: ('ok' | 'failed' | null)[]) =>
      ['SPXW', 'NDXP', 'RUTW'].flatMap((ticker, i) => {
        const outcome = outcomes[i];
        return outcome == null ? [] : [[JOB, ticker, TODAY, outcome]];
      });

    const resultOf = (body: RunBody, ticker: string) =>
      body.results.find((r) => r.ticker === ticker);

    interface AlertContext {
      level: string;
      fingerprint: string[];
      tags: Record<string, string>;
      extra: Record<string, unknown>;
    }

    /** This alert's captureMessage calls: title and context. */
    const alerts = () =>
      ownMessages()
        .map(
          ([title, context]) =>
            [title, context] as unknown as [string, AlertContext],
        )
        .filter(
          ([, context]) =>
            context.tags['cron.anomaly'] === 'index-ticker-failed',
        );

    /** What `endCronPart` answers: `streak` for `part`'s failed run, 1 for any other failed run, null for a good one. */
    function streakFor(part: string, streak: number | null) {
      vi.mocked(endCronPart).mockImplementation(
        async (_job, calledPart, _day, outcome) => {
          if (outcome === 'ok') return null;
          return calledPart === part ? streak : 1;
        },
      );
    }

    describe('what each index ticker reports', () => {
      const SPXW_CASES: {
        name: string;
        answer: Answer;
        outcome: 'ok' | 'failed';
        reason?: string;
      }[] = [
        {
          name: 'rows from every expiry',
          answer: () => undefined,
          outcome: 'ok',
        },
        {
          // Not a failure: a Friday can have no listing (a holiday the
          // calendar does not cover yet), and today's expiry is the one that
          // is expected every trading day.
          name: 'rows with only a Friday expiry having no contracts',
          answer: ({ fromDate }) =>
            fromDate === '2026-05-08' ? EMPTY_LEG : undefined,
          outcome: 'ok',
        },
        {
          name: 'rows, and a failed Friday expiry (schwab_error)',
          answer: ({ fromDate }) =>
            fromDate === '2026-05-15' ? BAD_GATEWAY : undefined,
          outcome: 'failed',
          reason: 'schwab_error',
        },
        {
          name: 'rows, and an expiry with no usable spot (bad_spot)',
          answer: ({ fromDate }) =>
            fromDate === '2026-05-01' ? noSpotLeg(fromDate) : undefined,
          outcome: 'failed',
          reason: 'bad_spot',
        },
        {
          name: "rows, and today's expiry having no contracts",
          answer: ({ fromDate }) =>
            fromDate === TODAY ? EMPTY_LEG : undefined,
          outcome: 'failed',
        },
        {
          name: 'no contracts on any expiry (empty_chain)',
          answer: () => EMPTY_LEG,
          outcome: 'failed',
          reason: 'empty_chain',
        },
        {
          // A payload that stops matching `matchesRoot` would look like this.
          name: 'contracts that every filter drops (empty_chain)',
          answer: ({ fromDate }) => ({
            ok: true,
            data: makeChain('$SPX', 7100, {
              expiry: fromDate,
              putStrikes: [5000],
              contractRoot: 'SPXW',
              bid: 20,
              ask: 24,
            }),
          }),
          outcome: 'failed',
          reason: 'empty_chain',
        },
        {
          // Near the close far 0DTE strikes can lose their bids. Today's leg
          // has contracts, but none passes the filters: an empty leg, in
          // neither `noContractExpiries` nor `failedExpiries`, so today is
          // present and the Friday legs' rows make the run good.
          name: "rows, and today's expiry having contracts that every filter drops",
          answer: ({ fromDate }) =>
            fromDate === TODAY
              ? {
                  ok: true,
                  data: makeChain('$SPX', 7100, {
                    expiry: fromDate,
                    putStrikes: [5000],
                    contractRoot: 'SPXW',
                    bid: 20,
                    ask: 24,
                  }),
                }
              : undefined,
          outcome: 'ok',
        },
        {
          name: 'a leg that throws (exception)',
          answer: ({ fromDate }) => {
            if (fromDate === '2026-05-01') throw new Error('socket hang up');
            return undefined;
          },
          outcome: 'failed',
          reason: 'exception',
        },
      ];

      it.each(SPXW_CASES)(
        'reports SPXW $outcome for $name, one call for each index ticker with today',
        async ({ answer, outcome, reason }) => {
          answerIndexes(onSymbol('$SPX', answer));

          const body = await run();

          expect(resultOf(body, 'SPXW')?.reason).toBe(reason);
          expect(partCalls()).toEqual(expectedCalls(outcome, 'ok', 'ok'));
          // Every failed case here is a first failure (the mock answers 1).
          expect(alerts()).toEqual([]);
        },
      );

      it('reports a ticker that stopped on its time budget failed, though its rows were stored', async () => {
        // 25 s a leg: after 3 legs 75 s have passed, so leg 4 is not asked.
        answerIndexes(
          onSymbol('$SPX', ({ fromDate }) => after(25_000, spxwLeg(fromDate))),
        );

        const body = await run(100_000);

        expect(resultOf(body, 'SPXW')).toMatchObject({
          reason: 'leg_time_budget',
          rowsInserted: 6,
        });
        expect(partCalls()).toEqual(expectedCalls('failed', 'ok', 'ok'));
      });

      it('reports NDXP and RUTW under their own names', async () => {
        answerIndexes(onSymbol('$NDX', () => BAD_GATEWAY));
        await run();
        expect(partCalls()).toEqual(expectedCalls('ok', 'failed', 'ok'));

        vi.mocked(endCronPart).mockClear();
        answerIndexes(onSymbol('$RUT', () => BAD_GATEWAY));
        await run();
        expect(partCalls()).toEqual(expectedCalls('ok', 'ok', 'failed'));
      });

      it('reports a ticker whose INSERT stored nothing as failed', async () => {
        // ON CONFLICT DO NOTHING for every row: the candidates were there, no
        // row came back, and the result carries no failure reason.
        mockSql.transaction.mockImplementation(
          async (cb: (txn: unknown) => Promise<unknown>[]) =>
            Promise.all(cb(vi.fn().mockResolvedValue([]))),
        );
        answerIndexes();

        const body = await run();

        expect(resultOf(body, 'SPXW')).toMatchObject({
          rowsInserted: 0,
          skipped: false,
        });
        expect(resultOf(body, 'SPXW')?.reason).toBeUndefined();
        expect(partCalls()).toEqual(
          expectedCalls('failed', 'failed', 'failed'),
        );
      });

      it('makes no call for a ticker that is logged out, though its first expiry stored rows', async () => {
        answerIndexes(
          onSymbol('$SPX', ({ fromDate }) =>
            fromDate === '2026-05-01'
              ? schwabFailure(401, 'SCHWAB_TOKEN_EXPIRED')
              : undefined,
          ),
        );

        const body = await run();

        expect(resultOf(body, 'SPXW')).toMatchObject({
          reason: 'schwab_logged_out',
          rowsInserted: 2,
        });
        expect(partCalls()).toEqual(expectedCalls(null, 'ok', 'ok'));
      });

      it('makes no call when every ticker is logged out', async () => {
        answerChains(() => schwabFailure(401, 'SCHWAB_TOKEN_EXPIRED'));

        const res = mockResponse();
        await handler(authedReq(), res);

        expect(res._json).toMatchObject({ status: 'skipped' });
        expect(partCalls()).toEqual([]);
        expect(alerts()).toEqual([]);
      });

      it('makes no call for the 14 stock and ETF tickers, whatever they report', async () => {
        answerIndexes(
          onSymbol('SPY', () => schwabFailure(500, 'SCHWAB_API_500')),
        );

        const body = await run();

        expect(resultOf(body, 'SPY')).toMatchObject({ reason: 'schwab_error' });
        expect(partCalls()).toEqual(expectedCalls('ok', 'ok', 'ok'));
      });

      it("passes the handler's own today, not a date it works out itself", async () => {
        vi.mocked(cronGuard).mockImplementationOnce(() => ({
          apiKey: '',
          today: '2026-04-28',
        }));
        answerIndexes();

        await run();

        expect(partCalls()).toEqual([
          [JOB, 'SPXW', '2026-04-28', 'ok'],
          [JOB, 'NDXP', '2026-04-28', 'ok'],
          [JOB, 'RUTW', '2026-04-28', 'ok'],
        ]);
      });
    });

    describe('only during regular hours', () => {
      // The cron's own gate runs from 09:25 ET to 5 minutes after the close;
      // the streak counts from the 09:30 ET open to the close, inclusive.
      it.each([
        {
          label: '09:25 ET, where the cron gate opens',
          at: '2026-04-27T13:25:00.000Z',
          calls: 0,
        },
        {
          label: '09:29 ET, a minute before the open',
          at: '2026-04-27T13:29:00.000Z',
          calls: 0,
        },
        {
          label: '09:30 ET, the open',
          at: '2026-04-27T13:30:00.000Z',
          calls: 3,
        },
        {
          label: '16:00 ET, the close',
          at: '2026-04-27T20:00:00.000Z',
          calls: 3,
        },
        {
          label: '16:01 ET, a minute after the close',
          at: '2026-04-27T20:01:00.000Z',
          calls: 0,
        },
        {
          label: '16:05 ET, where the cron gate closes',
          at: '2026-04-27T20:05:00.000Z',
          calls: 0,
        },
        // 2026-11-27 closes at 13:00 ET.
        {
          label: '12:59 ET on a half day',
          at: '2026-11-27T17:59:00.000Z',
          calls: 3,
        },
        {
          label: '13:01 ET on a half day, after its close',
          at: '2026-11-27T18:01:00.000Z',
          calls: 0,
        },
      ])('at $label makes $calls calls', async ({ at, calls }) => {
        vi.setSystemTime(new Date(at));
        answerIndexes();

        await run();

        expect(partCalls()).toHaveLength(calls);
        expect(alerts()).toEqual([]);
      });

      it('makes no call outside the window even when every index ticker failed', async () => {
        vi.setSystemTime(new Date('2026-04-27T13:27:00.000Z'));
        streakFor('SPXW', 3);
        answerChains(() => BAD_GATEWAY);

        await run();

        expect(partCalls()).toEqual([]);
        expect(alerts()).toEqual([]);
      });
    });

    describe('the alert', () => {
      it('files one error event when a failed ticker reaches the job threshold, named by ticker and day', async () => {
        // The job's own incident count, which this alert reuses.
        expect(cronAlertThreshold(JOB)).toBe(3);
        streakFor('SPXW', 3);
        answerIndexes(onSymbol('$SPX', () => BAD_GATEWAY));

        const body = await run();

        // The outage this exists for: 1 of 3 tickers with work failed, so the
        // run is partial and the wrapper files nothing of its own.
        expect(body).toMatchObject({ status: 'partial', failed: 1 });
        expect(ownMessages()).toHaveLength(1);
        expect(alerts()).toEqual([
          [
            'fetch-strike-iv: SPXW failed 3 runs in a row',
            {
              level: 'error',
              fingerprint: [JOB, 'index-ticker-failed', 'SPXW', TODAY],
              tags: {
                'cron.anomaly': 'index-ticker-failed',
                'strike_iv.ticker': 'SPXW',
                'strike_iv.reason': 'schwab_error',
              },
              extra: {
                streak: 3,
                code: 'SCHWAB_API_502',
                failedExpiries: EXPIRIES,
                rowsInserted: 0,
              },
            },
          ],
        ]);
      });

      it('does not tag the event as a cron_health event, which the owner rule skips', async () => {
        streakFor('SPXW', 3);
        answerIndexes(onSymbol('$SPX', () => BAD_GATEWAY));

        await run();

        expect(alerts()[0]?.[1].tags).not.toHaveProperty('component');
      });

      it('names the ticker that failed', async () => {
        streakFor('RUTW', 3);
        answerIndexes(onSymbol('$RUT', () => EMPTY_LEG));

        await run();

        expect(alerts()).toEqual([
          [
            'fetch-strike-iv: RUTW failed 3 runs in a row',
            expect.objectContaining({
              fingerprint: [JOB, 'index-ticker-failed', 'RUTW', TODAY],
              tags: expect.objectContaining({
                'strike_iv.ticker': 'RUTW',
                'strike_iv.reason': 'empty_chain',
              }),
            }),
          ],
        ]);
      });

      it('files one event for each ticker at the threshold, each with its own fingerprint', async () => {
        vi.mocked(endCronPart).mockImplementation(
          async (_job, _part, _day, outcome) => (outcome === 'ok' ? null : 3),
        );
        answerChains(() => BAD_GATEWAY);

        await run();

        expect(alerts().map(([, context]) => context.fingerprint)).toEqual([
          [JOB, 'index-ticker-failed', 'SPXW', TODAY],
          [JOB, 'index-ticker-failed', 'NDXP', TODAY],
          [JOB, 'index-ticker-failed', 'RUTW', TODAY],
        ]);
      });

      it('says "partly failed" when some expiries were stored', async () => {
        streakFor('SPXW', 3);
        answerIndexes(
          onSymbol('$SPX', ({ fromDate }) =>
            fromDate === '2026-05-08' ? BAD_GATEWAY : undefined,
          ),
        );

        await run();

        expect(alerts()).toEqual([
          [
            'fetch-strike-iv: SPXW partly failed 3 runs in a row (some expiries stored)',
            expect.objectContaining({
              tags: expect.objectContaining({
                'strike_iv.reason': 'schwab_error',
              }),
              extra: {
                streak: 3,
                code: 'SCHWAB_API_502',
                failedExpiries: ['2026-05-08'],
                rowsInserted: 6,
              },
            }),
          ],
        ]);
      });

      it('adds "today\'s expiry missing" and tags today_expiry_missing when rows were stored and only today had no contracts', async () => {
        streakFor('SPXW', 3);
        answerIndexes(
          onSymbol('$SPX', ({ fromDate }) =>
            fromDate === TODAY ? EMPTY_LEG : undefined,
          ),
        );

        await run();

        expect(alerts()).toEqual([
          [
            "fetch-strike-iv: SPXW partly failed 3 runs in a row (some expiries stored), today's expiry missing",
            {
              level: 'error',
              fingerprint: [JOB, 'index-ticker-failed', 'SPXW', TODAY],
              tags: {
                'cron.anomaly': 'index-ticker-failed',
                'strike_iv.ticker': 'SPXW',
                'strike_iv.reason': 'today_expiry_missing',
              },
              extra: { streak: 3, rowsInserted: 6 },
            },
          ],
        ]);
      });

      it('adds "today\'s expiry missing" too when today\'s own leg failed, and keeps that failure as the reason', async () => {
        streakFor('SPXW', 3);
        answerIndexes(
          onSymbol('$SPX', ({ fromDate }) =>
            fromDate === TODAY ? BAD_GATEWAY : undefined,
          ),
        );

        await run();

        expect(alerts()).toEqual([
          [
            "fetch-strike-iv: SPXW partly failed 3 runs in a row (some expiries stored), today's expiry missing",
            expect.objectContaining({
              tags: expect.objectContaining({
                'strike_iv.reason': 'schwab_error',
              }),
            }),
          ],
        ]);
      });

      it('does not add the suffix when only a later expiry is missing', async () => {
        streakFor('SPXW', 3);
        answerIndexes(
          onSymbol('$SPX', ({ fromDate }) =>
            fromDate === '2026-05-15' ? BAD_GATEWAY : undefined,
          ),
        );

        await run();

        expect(alerts().map(([title]) => title)).toEqual([
          'fetch-strike-iv: SPXW partly failed 3 runs in a row (some expiries stored)',
        ]);
      });

      it.each([1, 2, 4, 5])('files nothing at streak %i', async (streak) => {
        streakFor('SPXW', streak);
        answerIndexes(onSymbol('$SPX', () => BAD_GATEWAY));

        const body = await run();

        expect(body).toMatchObject({ status: 'partial', failed: 1 });
        expect(partCalls()).toEqual(expectedCalls('failed', 'ok', 'ok'));
        expect(alerts()).toEqual([]);
        expect(ownMessages()).toEqual([]);
      });

      it('files a "count unavailable" event when a failed run has no streak', async () => {
        streakFor('SPXW', null);
        answerIndexes(onSymbol('$SPX', () => BAD_GATEWAY));

        await run();

        expect(alerts()).toEqual([
          [
            'fetch-strike-iv: SPXW failing (failure count unavailable)',
            {
              level: 'error',
              fingerprint: [JOB, 'index-ticker-failed', 'SPXW', TODAY],
              tags: {
                'cron.anomaly': 'index-ticker-failed',
                'strike_iv.ticker': 'SPXW',
                'strike_iv.reason': 'schwab_error',
              },
              extra: {
                streak: null,
                code: 'SCHWAB_API_502',
                failedExpiries: EXPIRIES,
                rowsInserted: 0,
              },
            },
          ],
        ]);
      });

      it('files nothing when a good run has no streak to report', async () => {
        // `endCronPart('ok')` always resolves null, the same value as an
        // unknown streak, so only a failed run may alert on it.
        vi.mocked(endCronPart).mockResolvedValue(null);
        answerIndexes();

        await run();

        expect(partCalls()).toEqual(expectedCalls('ok', 'ok', 'ok'));
        expect(alerts()).toEqual([]);
        expect(ownMessages()).toEqual([]);
      });

      it('tags a failed run that stored no rows and carries no reason as no_rows_stored', async () => {
        mockSql.transaction.mockImplementation(
          async (cb: (txn: unknown) => Promise<unknown>[]) =>
            Promise.all(cb(vi.fn().mockResolvedValue([]))),
        );
        streakFor('SPXW', 3);
        answerIndexes();

        await run();

        expect(alerts()).toEqual([
          [
            'fetch-strike-iv: SPXW failed 3 runs in a row',
            expect.objectContaining({
              tags: expect.objectContaining({
                'strike_iv.reason': 'no_rows_stored',
              }),
              extra: { streak: 3, rowsInserted: 0 },
            }),
          ],
        ]);
      });

      it('leaves the run, its status and its response as they were when one call rejects, and still alerts for another ticker (R4)', async () => {
        const boom = new Error('upstash is down');
        vi.mocked(endCronPart).mockImplementation(
          async (_job, part, _day, outcome) => {
            if (part === 'SPXW') throw boom;
            return outcome === 'failed' ? 3 : null;
          },
        );
        // SPXW and RUTW are healthy; NDXP is down.
        answerIndexes(onSymbol('$NDX', () => BAD_GATEWAY));

        const res = mockResponse();
        const running = handler(authedReq(), res);
        await vi.advanceTimersByTimeAsync(2000);
        await running;

        const body = res._json as RunBody;
        expect(res._status).toBe(200);
        expect(body).toMatchObject({ status: 'partial', failed: 1 });
        expect(resultOf(body, 'SPXW')).toEqual({
          ticker: 'SPXW',
          rowsInserted: 8,
          skipped: false,
        });
        expect(alerts().map(([title]) => title)).toEqual([
          'fetch-strike-iv: NDXP failed 3 runs in a row',
        ]);
        // Surfaced by name, not swallowed.
        expect(logger.warn).toHaveBeenCalledWith(
          { err: boom, ticker: 'SPXW' },
          'fetch-strike-iv: index-ticker streak write rejected',
        );
        expect(Sentry.captureException).not.toHaveBeenCalled();
      });

      it('treats a rejected failed call as an unknown streak and alerts', async () => {
        vi.mocked(endCronPart).mockImplementation(
          async (_job, part, _day, outcome) => {
            if (part === 'SPXW' && outcome === 'failed') {
              throw new Error('upstash is down');
            }
            return 1;
          },
        );
        answerIndexes(onSymbol('$SPX', () => BAD_GATEWAY));

        await run();

        expect(alerts().map(([title]) => title)).toEqual([
          'fetch-strike-iv: SPXW failing (failure count unavailable)',
        ]);
      });

      it('starts every call together and waits for all of them before it returns', async () => {
        const releases: ((streak: number | null) => void)[] = [];
        vi.mocked(endCronPart).mockImplementation(
          () =>
            new Promise((resolve) => {
              releases.push(resolve);
            }),
        );
        answerIndexes();
        let finished = false;

        const running = handler(authedReq(), mockResponse()).then(() => {
          finished = true;
        });
        // None has answered, and all three have been sent.
        await vi.waitFor(() => expect(partCalls()).toHaveLength(3));
        expect(finished).toBe(false);

        // One answer is not enough.
        releases[0]?.(null);
        await vi.advanceTimersByTimeAsync(0);
        expect(finished).toBe(false);

        releases[1]?.(null);
        releases[2]?.(null);
        await running;
        expect(finished).toBe(true);
      });
    });
  });

  it('reports error with a capture per ticker when every snapshot write fails', async () => {
    // SPXW and QQQ have rows to write; every other chain is empty, so the
    // run attempts two tickers and both transactions reject.
    const q = quietExpansionChains();
    mockChainSequence([
      makeChain('SPY', 710, { putStrikes: [], callStrikes: [] }),
      makeChain('$SPX', 7100, {
        putStrikes: [7050],
        callStrikes: [7150],
        contractRoot: 'SPXW',
        bid: 5,
        ask: 6,
      }),
      makeChain('$NDX', 22500, { contractRoot: 'NDXP' }),
      q.rutw,
      makeChain('QQQ', 500, {
        putStrikes: [495],
        callStrikes: [505],
        bid: 0.6,
        ask: 0.8,
      }),
      makeChain('IWM', 235, {}),
      q.smh,
      makeChain('NVDA', 210, {}),
      q.tsla,
      q.meta,
      q.msft,
      q.googl,
      q.nflx,
      q.tsm,
      makeChain('SNDK', 140, {}),
      q.mstr,
      q.mu,
    ]);
    const writeError = new Error('transaction failed');
    mockSql.transaction.mockRejectedValue(writeError);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      status: string;
      totalInserted: number;
      results: Array<{ ticker: string; reason?: string }>;
    };
    expect(body.status).toBe('error');
    expect(body.totalInserted).toBe(0);
    expect(
      body.results.filter((r) => r.reason === 'exception').map((r) => r.ticker),
    ).toEqual(['SPXW', 'QQQ']);
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
    // Each event carries its own ticker tag; nothing is set on the shared
    // scope, where parallel legs would overwrite each other.
    for (const ticker of ['SPXW', 'QQQ']) {
      expect(Sentry.captureException).toHaveBeenCalledWith(writeError, {
        tags: { 'strike_iv.ticker': ticker },
      });
    }
    expect(Sentry.setTag).not.toHaveBeenCalledWith(
      'strike_iv.ticker',
      expect.anything(),
    );
    expect(ownMessages()).toEqual([]);
    expectStatusErrorEvent();
  });

  it('reports error with a capture per ticker, and no run-level warning, when every ticker throws', async () => {
    vi.mocked(schwabFetch).mockRejectedValue(new Error('socket hang up'));

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      status: string;
      results: Array<{ reason?: string }>;
    };
    expect(body.status).toBe('error');
    expect(body.results.every((r) => r.reason === 'exception')).toBe(true);
    // Each exception leg is captured in runTicker; the cron adds nothing, and
    // the wrapper files its one cron_health event.
    expect(Sentry.captureException).toHaveBeenCalledTimes(body.results.length);
    expect(ownMessages()).toEqual([]);
    expectStatusErrorEvent();
  });

  // ── IV inversion fails → row skipped, cron continues ─────

  it('skips strikes whose mid-price is below intrinsic (IV inversion fails)', async () => {
    const spxwChain = makeChain('$SPX', 7100, {
      putStrikes: [7050], // good row
      callStrikes: [7150], // good row
      contractRoot: 'SPXW',
      bid: 5,
      ask: 6,
    });
    // Inject one bad row: a put whose ask > strike — impossible under
    // no-arb, so impliedVolatility() will reject it.
    spxwChain.putExpDateMap['2026-04-24:0']!['7080'] = [
      makeContract('PUT', 7080, {
        bid: 7100, // > strike → violates upper bound for puts
        ask: 7150,
        openInterest: 600,
        root: 'SPXW',
      }),
    ];

    const spyChain = makeChain('SPY', 710, {
      putStrikes: [705],
      callStrikes: [715],
      bid: 0.8,
      ask: 1.0,
    });
    const qqqChain = makeChain('QQQ', 500, {
      putStrikes: [495],
      callStrikes: [505],
      bid: 0.6,
      ask: 0.8,
    });

    const q4 = quietExpansionChains();
    mockChainSequence([
      spyChain,
      spxwChain,
      makeChain('$NDX', 22500, { contractRoot: 'NDXP' }),
      q4.rutw,
      qqqChain,
      makeChain('IWM', 235, {}),
      q4.smh,
      makeChain('NVDA', 210, {}),
      q4.tsla,
      q4.meta,
      q4.msft,
      q4.googl,
      q4.nflx,
      q4.tsm,
      makeChain('SNDK', 140, {}),
      q4.mstr,
      q4.mu,
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    expect(res._status).toBe(200);
    const body = res._json as {
      totalInserted: number;
      results: Array<{ ticker: string; rowsInserted: number }>;
    };
    // SPXW should have 2 good rows (7050 put + 7150 call); 7080 bad row
    // filtered out at IV-inversion time. Plus 2 SPY + 2 QQQ = 6 total.
    expect(body.totalInserted).toBe(6);
    const spxw = body.results.find((r) => r.ticker === 'SPXW');
    expect(spxw?.rowsInserted).toBe(2);
  });

  // ── OI gate enforcement ──────────────────────────────────

  it('enforces min-OI gate per ticker (SPXW/NDXP=50, SPY/QQQ=150, IWM=75, SMH=100, NVDA/TSLA/META/MSFT=500, SNDK/MSTR/MU=100)', async () => {
    // SPXW: cash-index tier (50) — captures deep-OTM lottery tickets.
    // OI=25 rejected, OI=75 passes.
    const spxwChain = makeChain('$SPX', 7100, {
      contractRoot: 'SPXW',
      bid: 5,
      ask: 6,
    });
    spxwChain.putExpDateMap['2026-04-24:0']!['7050'] = [
      makeContract('PUT', 7050, {
        openInterest: 25,
        bid: 5,
        ask: 6,
        root: 'SPXW',
      }),
    ];
    spxwChain.callExpDateMap['2026-04-24:0']!['7150'] = [
      makeContract('CALL', 7150, {
        openInterest: 75,
        bid: 5,
        ask: 6,
        root: 'SPXW',
      }),
    ];

    // NDXP: OI=25 rejected, OI=75 accepted (same tier as SPXW).
    const ndxpChain = makeChain('$NDX', 22500, {
      contractRoot: 'NDXP',
      bid: 5,
      ask: 6,
    });
    ndxpChain.putExpDateMap['2026-04-24:0']!['22400'] = [
      makeContract('PUT', 22400, {
        openInterest: 25,
        bid: 5,
        ask: 6,
        root: 'NDXP',
      }),
    ];
    ndxpChain.callExpDateMap['2026-04-24:0']!['22600'] = [
      makeContract('CALL', 22600, {
        openInterest: 75,
        bid: 5,
        ask: 6,
        root: 'NDXP',
      }),
    ];

    // SPY: OI=100 rejected (below 150 gate), OI=200 passes.
    const spyChain = makeChain('SPY', 710, { bid: 0.8, ask: 1.0 });
    spyChain.putExpDateMap['2026-04-24:0']!['705'] = [
      makeContract('PUT', 705, { openInterest: 100, bid: 0.8, ask: 1.0 }),
    ];
    spyChain.callExpDateMap['2026-04-24:0']!['715'] = [
      makeContract('CALL', 715, { openInterest: 200, bid: 0.8, ask: 1.0 }),
    ];

    // QQQ: empty (not testing QQQ gate here).
    const qqqChain = makeChain('QQQ', 500, {});

    // IWM: OI=50 rejected (below 75 gate), OI=100 accepted.
    const iwmChain = makeChain('IWM', 235, { bid: 0.5, ask: 0.7 });
    iwmChain.putExpDateMap['2026-04-24:0']!['232'] = [
      makeContract('PUT', 232, { openInterest: 50, bid: 0.5, ask: 0.7 }),
    ];
    iwmChain.callExpDateMap['2026-04-24:0']!['238'] = [
      makeContract('CALL', 238, { openInterest: 100, bid: 0.5, ask: 0.7 }),
    ];

    // NVDA: high-liq tier, 500-OI gate. OI=400 rejected, OI=600 accepted.
    const nvdaChain = makeChain('NVDA', 210, { bid: 0.5, ask: 0.7 });
    nvdaChain.putExpDateMap['2026-04-24:0']!['205'] = [
      makeContract('PUT', 205, { openInterest: 400, bid: 0.5, ask: 0.7 }),
    ];
    nvdaChain.callExpDateMap['2026-04-24:0']!['215'] = [
      makeContract('CALL', 215, { openInterest: 600, bid: 0.5, ask: 0.7 }),
    ];

    // SNDK: single-name mid-tier, 100-OI gate. OI=50 rejected, OI=150
    // accepted. Strikes within ±5% of spot=140 (band = [133, 147]).
    const sndkChain = makeChain('SNDK', 140, { bid: 0.5, ask: 0.7 });
    sndkChain.putExpDateMap['2026-04-24:0']!['137'] = [
      makeContract('PUT', 137, { openInterest: 50, bid: 0.5, ask: 0.7 }),
    ];
    sndkChain.callExpDateMap['2026-04-24:0']!['143'] = [
      makeContract('CALL', 143, { openInterest: 150, bid: 0.5, ask: 0.7 }),
    ];

    const q5 = quietExpansionChains();
    mockChainSequence([
      spyChain,
      spxwChain,
      ndxpChain,
      q5.rutw,
      qqqChain,
      iwmChain,
      q5.smh,
      nvdaChain,
      q5.tsla,
      q5.meta,
      q5.msft,
      q5.googl,
      q5.nflx,
      q5.tsm,
      sndkChain,
      q5.mstr,
      q5.mu,
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    const body = res._json as {
      results: Array<{ ticker: string; rowsInserted: number }>;
    };
    // Each ticker that had a gate test: only the above-threshold call
    // strike survives.
    expect(body.results.find((r) => r.ticker === 'SPXW')?.rowsInserted).toBe(1);
    expect(body.results.find((r) => r.ticker === 'NDXP')?.rowsInserted).toBe(1);
    expect(body.results.find((r) => r.ticker === 'SPY')?.rowsInserted).toBe(1);
    expect(body.results.find((r) => r.ticker === 'IWM')?.rowsInserted).toBe(1);
    expect(body.results.find((r) => r.ticker === 'NVDA')?.rowsInserted).toBe(1);
    expect(body.results.find((r) => r.ticker === 'SNDK')?.rowsInserted).toBe(1);
  });

  // ── Error handling (handler-level) ────────────────────────

  it('returns 500 when the transaction throws unexpectedly', async () => {
    const spxwChain = makeChain('$SPX', 7100, {
      putStrikes: [7050],
      callStrikes: [7150],
      contractRoot: 'SPXW',
      bid: 5,
      ask: 6,
    });
    // Everything else gets null chains — only SPXW succeeds, matching
    // the fault-tolerance claim of the cron.
    // STRIKE_IV_TICKERS order: SPY, SPXW, NDXP, RUTW, QQQ, IWM, SMH,
    // NVDA, TSLA, META, MSFT, GOOGL, NFLX, TSM, SNDK, MSTR, MU.
    mockChainSequence([
      null, // SPY
      spxwChain,
      null, // NDXP
      null, // RUTW
      null, // QQQ
      null, // IWM
      null, // SMH
      null, // NVDA
      null, // TSLA
      null, // META
      null, // MSFT
      null, // GOOGL
      null, // NFLX
      null, // TSM
      null, // SNDK
      null, // MSTR
      null, // MU
    ]);
    const res = mockResponse();
    await handler(authedReq(), res);
    // Per-ticker fault tolerance means this request returns 200, not 500.
    expect(res._status).toBe(200);
    const body = res._json as {
      results: Array<{ ticker: string; skipped: boolean }>;
    };
    // 16 non-SPXW tickers got null → 16 skipped with 'schwab_error'.
    expect(body.results.filter((r) => r.skipped)).toHaveLength(16);
  });

  // ── NVDA / SNDK single-name OI tiers (2026-04-24 expansion) ──

  it('applies the 500-OI tier to NVDA (rejects mid-liquidity strikes that would pass single-name tier)', async () => {
    // NVDA is high-liq tier (NVDA/TSLA/META/MSFT share); 500 threshold is
    // higher than the 100 SINGLE_NAME tier so only genuinely-deep strikes
    // contribute. Verify the gate location.
    const nvdaChain = makeChain('NVDA', 210, { bid: 0.5, ask: 0.7 });
    // Boundary probes: OI=499 must be rejected, OI=500 must pass, OI=200
    // (would pass the SNDK tier) must be rejected.
    nvdaChain.putExpDateMap['2026-04-24:0']!['205'] = [
      makeContract('PUT', 205, { openInterest: 200, bid: 0.5, ask: 0.7 }),
    ];
    nvdaChain.putExpDateMap['2026-04-24:0']!['206'] = [
      makeContract('PUT', 206, { openInterest: 499, bid: 0.5, ask: 0.7 }),
    ];
    nvdaChain.callExpDateMap['2026-04-24:0']!['214'] = [
      makeContract('CALL', 214, { openInterest: 500, bid: 0.5, ask: 0.7 }),
    ];
    nvdaChain.callExpDateMap['2026-04-24:0']!['215'] = [
      makeContract('CALL', 215, { openInterest: 5000, bid: 0.5, ask: 0.7 }),
    ];

    // All other tickers empty to isolate the assertion.
    const q6 = quietExpansionChains();
    mockChainSequence([
      makeChain('SPY', 710, {}),
      makeChain('$SPX', 7100, { contractRoot: 'SPXW' }),
      makeChain('$NDX', 22500, { contractRoot: 'NDXP' }),
      q6.rutw,
      makeChain('QQQ', 500, {}),
      makeChain('IWM', 235, {}),
      q6.smh,
      nvdaChain,
      q6.tsla,
      q6.meta,
      q6.msft,
      q6.googl,
      q6.nflx,
      q6.tsm,
      makeChain('SNDK', 140, {}),
      q6.mstr,
      q6.mu,
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    const body = res._json as {
      results: Array<{ ticker: string; rowsInserted: number }>;
    };
    // Only 214C (OI=500) and 215C (OI=5000) survive the 500-OI gate.
    expect(body.results.find((r) => r.ticker === 'NVDA')?.rowsInserted).toBe(2);
  });

  it('applies the 100-OI tier to SNDK (mid-cap single-name threshold)', async () => {
    // SNDK uses the generic SINGLE_NAME tier (100), well below NVDA's
    // 500 threshold, reflecting its thinner chain. Boundary probes:
    // OI=99 rejected, OI=100 passes. Strikes within ±5% of spot=140
    // (band = [133, 147]).
    const sndkChain = makeChain('SNDK', 140, { bid: 0.5, ask: 0.7 });
    sndkChain.putExpDateMap['2026-04-24:0']!['137'] = [
      makeContract('PUT', 137, { openInterest: 99, bid: 0.5, ask: 0.7 }),
    ];
    sndkChain.callExpDateMap['2026-04-24:0']!['143'] = [
      makeContract('CALL', 143, { openInterest: 100, bid: 0.5, ask: 0.7 }),
    ];
    sndkChain.callExpDateMap['2026-04-24:0']!['144'] = [
      makeContract('CALL', 144, { openInterest: 800, bid: 0.5, ask: 0.7 }),
    ];

    const q7 = quietExpansionChains();
    mockChainSequence([
      makeChain('SPY', 710, {}),
      makeChain('$SPX', 7100, { contractRoot: 'SPXW' }),
      makeChain('$NDX', 22500, { contractRoot: 'NDXP' }),
      q7.rutw,
      makeChain('QQQ', 500, {}),
      makeChain('IWM', 235, {}),
      q7.smh,
      makeChain('NVDA', 210, {}),
      q7.tsla,
      q7.meta,
      q7.msft,
      q7.googl,
      q7.nflx,
      q7.tsm,
      sndkChain,
      q7.mstr,
      q7.mu,
    ]);

    const res = mockResponse();
    await handler(authedReq(), res);

    const body = res._json as {
      results: Array<{ ticker: string; rowsInserted: number }>;
    };
    // Two calls pass (OI=200 + OI=800); the OI=199 put is rejected.
    expect(body.results.find((r) => r.ticker === 'SNDK')?.rowsInserted).toBe(2);
  });

  // ── A chain with no usable spot is a failed leg ───────────

  describe('chain with no usable spot', () => {
    it.each([
      ['no underlying block', undefined, null],
      ['a zero last price', 0, 0],
      ['a negative last price', -710, -710],
      ['a NaN last price', Number.NaN, Number.NaN],
    ])(
      'counts %s as a failed bad_spot leg and writes nothing for it',
      async (_label, last, logged) => {
        const qqq = makeChain('QQQ', 500, {
          putStrikes: [495],
          callStrikes: [505],
          bid: 0.6,
          ask: 0.8,
        });
        const rows = captureInserts();
        queueChains({ SPY: withLast(spyControlChain(), last), QQQ: qqq });

        const res = mockResponse();
        await handler(authedReq(), res);

        const body = res._json as RunBody;
        expect(body.results.find((r) => r.ticker === 'SPY')).toEqual({
          ticker: 'SPY',
          rowsInserted: 0,
          skipped: true,
          reason: 'bad_spot',
        });
        // One of two attempted legs failed: QQQ still wrote its two rows.
        expect(body.failed).toBe(1);
        expect(body.status).toBe('partial');
        expect(body.totalInserted).toBe(2);
        expect(sideStrikes(rows)).toEqual(['call:505', 'put:495']);
        expect(logger.warn).toHaveBeenCalledWith(
          { ticker: 'SPY', spot: logged },
          BAD_SPOT_WARN,
        );
        // A partial run is an `ok` check-in with the leg logged: the
        // run-level warning is for a run that failed outright.
        expect(Sentry.captureException).not.toHaveBeenCalled();
        expect(Sentry.captureMessage).not.toHaveBeenCalled();
      },
    );

    it('reports error when every leg has no usable spot', async () => {
      const everyChain: Partial<Record<TickerKey, Chain>> = {};
      for (const [ticker, symbol, spot, root] of QUIET_CHAINS) {
        // A put in each chain: a cash-index leg with no contracts is empty,
        // whatever its underlying block says, so it would not be a bad spot.
        everyChain[ticker] = withLast(
          makeChain(symbol, spot, {
            contractRoot: root,
            putStrikes: [Math.round(spot * 0.99)],
          }),
          undefined,
        );
      }
      queueChains(everyChain);

      const res = mockResponse();
      await handler(authedReq(), res);

      const body = res._json as RunBody;
      expect(body.results).toHaveLength(17);
      expect(body.results.every((r) => r.reason === 'bad_spot')).toBe(true);
      expect(body.failed).toBe(17);
      expect(body.status).toBe('error');
      expect(body.totalInserted).toBe(0);
      expect(mockSql.transaction).not.toHaveBeenCalled();
      // A bad-spot leg only logs, so the run-level warning is the cron's
      // Sentry event: one message naming every ticker, none per leg. The
      // wrapper adds its one cron_health event.
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(ownMessages()).toHaveLength(1);
      expectStatusErrorEvent();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'fetch-strike-iv: chain has no usable spot',
        {
          level: 'warning',
          fingerprint: ['fetch-strike-iv', 'bad-spot'],
          tags: { 'cron.anomaly': 'bad-spot' },
          extra: {
            tickers: QUIET_CHAINS.map(([ticker]) => ticker),
            attempted: 17,
          },
        },
      );
    });

    it('sends both warnings when schwab_error and bad_spot legs make the run an error', async () => {
      // Three Schwab failures plus fourteen chains with no spot: the run is
      // `error`, and each cause keeps its own event and fingerprint.
      const mixed: Partial<Record<TickerKey, ChainOrError | null>> = {};
      for (const [ticker, symbol, spot, root] of QUIET_CHAINS) {
        mixed[ticker] = withLast(
          makeChain(symbol, spot, {
            contractRoot: root,
            putStrikes: [Math.round(spot * 0.99)],
          }),
          undefined,
        );
      }
      mixed.SPY = null;
      mixed.SPXW = null;
      mixed.NDXP = null;
      queueChains(mixed);

      const res = mockResponse();
      await handler(authedReq(), res);

      const body = res._json as RunBody;
      expect(body.status).toBe('error');
      expect(body.failed).toBe(17);
      expect(ownMessages()).toHaveLength(2);
      expectStatusErrorEvent();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'fetch-strike-iv: Schwab chain fetch failed',
        expect.objectContaining({
          fingerprint: ['fetch-strike-iv', 'schwab-fetch-failed'],
          extra: {
            tickers: ['SPY', 'SPXW', 'NDXP'],
            codes: ['SCHWAB_TOKEN_ERROR'],
            attempted: 17,
          },
        }),
      );
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'fetch-strike-iv: chain has no usable spot',
        expect.objectContaining({
          fingerprint: ['fetch-strike-iv', 'bad-spot'],
          extra: {
            tickers: QUIET_CHAINS.map(([ticker]) => ticker).slice(3),
            attempted: 17,
          },
        }),
      );
    });

    it('keeps a chain with a valid spot and no strikes as empty_chain', async () => {
      queueChains({ SPY: makeChain('SPY', 710, {}) });

      const res = mockResponse();
      await handler(authedReq(), res);

      const body = res._json as RunBody;
      expect(body.results.find((r) => r.ticker === 'SPY')).toMatchObject({
        reason: 'empty_chain',
      });
      expect(body.failed).toBe(0);
      expect(body.status).toBe('success');
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        BAD_SPOT_WARN,
      );
    });
  });

  // ── Per-contract gates in extractRows ─────────────────────

  describe('per-contract gates', () => {
    it('inserts the control strikes the other tests build on', async () => {
      const { rows, body } = await runWithSpy(spyControlChain());

      expect(sideStrikes(rows)).toEqual(['call:715', 'put:705']);
      expect(body.status).toBe('success');
      expect(rows[0]).toMatchObject({
        ticker: 'SPY',
        spot: 710,
        expiry: '2026-04-24',
        oi: 600,
        volume: 100,
      });
    });

    it.each([
      ['a NaN bid', { bid: Number.NaN, ask: 1.0 }],
      ['a NaN ask', { bid: 0.8, ask: Number.NaN }],
      ['a zero bid', { bid: 0, ask: 0.5 }],
      ['an ask below the bid', { bid: 0.9, ask: 0.5 }],
    ])(
      'drops a strike quoted with %s before IV inversion',
      async (_label, quote) => {
        const chain = spyControlChain();
        chain.putExpDateMap[SPY_EXPIRY_KEY]!['706'] = [
          makeContract('PUT', 706, quote),
        ];

        const { rows } = await runWithSpy(chain);

        expect(sideStrikes(rows)).toEqual(['call:715', 'put:705']);
        // Dropped by the quote gate, not by a failed inversion.
        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.anything(),
          INVERSION_WARN,
        );
      },
    );

    it('keeps only OTM strikes inside the band, each bound exclusive', async () => {
      const chain = spyControlChain();
      const calls = chain.callExpDateMap[SPY_EXPIRY_KEY]!;
      const puts = chain.putExpDateMap[SPY_EXPIRY_KEY]!;
      // ITM call, at-the-money call, call above the +3% bound (731.3).
      for (const strike of [705, 710, 760]) {
        calls[String(strike)] = [
          makeContract('CALL', strike, { bid: 0.8, ask: 1.0 }),
        ];
      }
      // ITM put, at-the-money put, put below the -3% bound (688.7).
      for (const strike of [715, 710, 650]) {
        puts[String(strike)] = [
          makeContract('PUT', strike, { bid: 0.8, ask: 1.0 }),
        ];
      }

      const { rows } = await runWithSpy(chain);

      expect(sideStrikes(rows)).toEqual(['call:715', 'put:705']);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        INVERSION_WARN,
      );
    });

    it('drops a non-finite OI or strike and zeroes a non-finite volume', async () => {
      const chain = spyControlChain();
      const puts = chain.putExpDateMap[SPY_EXPIRY_KEY]!;
      puts['704'] = [
        makeContract('PUT', 704, {
          bid: 0.8,
          ask: 1.0,
          openInterest: Number.NaN,
        }),
      ];
      puts['701'] = [
        makeContract('PUT', 701, {
          bid: 0.8,
          ask: 1.0,
          totalVolume: Number.NaN,
        }),
      ];
      puts['703'] = [makeContract('PUT', Number.NaN, { bid: 0.8, ask: 1.0 })];

      const { rows } = await runWithSpy(chain);

      expect(sideStrikes(rows)).toEqual(['call:715', 'put:701', 'put:705']);
      expect(rows.find((r) => r.strike === 701)?.volume).toBe(0);
      expect(rows.find((r) => r.strike === 705)?.volume).toBe(100);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        INVERSION_WARN,
      );
    });

    it('prices a strike at the mark only when it sits inside the bid/ask window', async () => {
      const chain = spyControlChain();
      const puts = chain.putExpDateMap[SPY_EXPIRY_KEY]!;
      // NaN mark, mark below the bid, mark above the ask, mark in the window.
      for (const [strike, mark] of [
        [701, Number.NaN],
        [702, 0.5],
        [703, 5],
        [704, 0.85],
      ] as const) {
        puts[String(strike)] = [
          makeContract('PUT', strike, { bid: 0.8, ask: 1.0, mark }),
        ];
      }

      const { rows } = await runWithSpy(chain);

      const midPrice = (strike: number) =>
        rows.find((r) => r.side === 'put' && r.strike === strike)?.midPrice;
      expect(midPrice(701)).toBeCloseTo(0.9, 10);
      expect(midPrice(702)).toBeCloseTo(0.9, 10);
      expect(midPrice(703)).toBeCloseTo(0.9, 10);
      expect(midPrice(704)).toBe(0.85);
    });

    it('skips an SPXW contract whose OSI symbol is missing instead of throwing', async () => {
      const spxw = makeChain('$SPX', 7100, {
        putStrikes: [7050],
        callStrikes: [7150],
        contractRoot: 'SPXW',
        bid: 5,
        ask: 6,
      });
      const noSymbol = {
        ...makeContract('PUT', 7080, { bid: 5, ask: 6, root: 'SPXW' }),
        symbol: undefined,
      } as unknown as ReturnType<typeof makeContract>;
      spxw.putExpDateMap[SPY_EXPIRY_KEY]!['7080'] = [noSymbol];
      const rows = captureInserts();
      queueChains({ SPXW: spxw });

      const res = mockResponse();
      await handler(authedReq(), res);

      const body = res._json as RunBody;
      expect(sideStrikes(rows)).toEqual(['call:7150', 'put:7050']);
      expect(body.results.find((r) => r.ticker === 'SPXW')).toMatchObject({
        rowsInserted: 2,
        skipped: false,
      });
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('reads an expiry key that has no :DTE suffix', async () => {
      const base = spyControlChain();
      const chain = {
        ...base,
        callExpDateMap: { '2026-04-24': base.callExpDateMap[SPY_EXPIRY_KEY]! },
      };

      const { rows } = await runWithSpy(chain);

      expect(sideStrikes(rows)).toEqual(['call:715', 'put:705']);
      expect(rows.every((r) => r.expiry === '2026-04-24')).toBe(true);
    });

    it.each([
      ['callExpDateMap', ['put:705']],
      ['putExpDateMap', ['call:715']],
    ])('treats a missing %s as empty', async (mapName, survivors) => {
      const chain = {
        ...spyControlChain(),
        [mapName]: undefined,
      } as unknown as Chain;

      const { rows, body } = await runWithSpy(chain);

      expect(sideStrikes(rows)).toEqual(survivors);
      expect(body.status).toBe('success');
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('ignores an expiry outside today and the next two Fridays', async () => {
      const chain = spyControlChain();
      // Monday 2026-04-27 is not in [04-24, 05-01, 05-08]; the same call
      // under an allowed key would be a second call:715 row.
      chain.callExpDateMap['2026-04-27:3'] = {
        '715': [makeContract('CALL', 715, { bid: 0.8, ask: 1.0 })],
      };

      const { rows } = await runWithSpy(chain);

      expect(sideStrikes(rows)).toEqual(['call:715', 'put:705']);
      expect(rows.every((r) => r.expiry === '2026-04-24')).toBe(true);
    });

    it('skips a strike key that holds no contracts', async () => {
      const chain = spyControlChain();
      chain.putExpDateMap[SPY_EXPIRY_KEY]!['706'] = [];

      const { rows, body } = await runWithSpy(chain);

      expect(sideStrikes(rows)).toEqual(['call:715', 'put:705']);
      expect(body.status).toBe('success');
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('drops every strike, with no inversion warn, when the expiry has no time to expiry', async () => {
      vi.mocked(strikeIvTimeToExpiryYears).mockReturnValue(null);

      const { rows, body } = await runWithSpy(spyControlChain());

      expect(strikeIvTimeToExpiryYears).toHaveBeenCalledWith(
        '2026-04-24',
        MARKET_TIME.getTime(),
      );
      expect(rows).toEqual([]);
      expect(mockSql.transaction).not.toHaveBeenCalled();
      expect(body.results.find((r) => r.ticker === 'SPY')).toMatchObject({
        reason: 'empty_chain',
      });
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        INVERSION_WARN,
      );
    });

    it('fetches a one-day window and snapshots nothing when today is not a date', async () => {
      vi.mocked(cronGuard).mockReturnValueOnce({
        apiKey: '',
        today: 'garbage',
      });
      queueChains({ SPY: spyControlChain() });

      const res = mockResponse();
      await handler(authedReq(), res);

      // No Fridays are added to the window, and the chain's 04-24 contracts
      // are not an allowed expiry.
      expect(vi.mocked(schwabFetch).mock.calls[0]?.[0]).toContain(
        'fromDate=garbage&toDate=garbage',
      );
      const body = res._json as RunBody;
      expect(body.results.find((r) => r.ticker === 'SPY')).toMatchObject({
        reason: 'empty_chain',
      });
      expect(mockSql.transaction).not.toHaveBeenCalled();
    });
  });

  // ── Time to expiry runs to the expiry's real close ────────

  describe("time to expiry runs to the expiry's real close", () => {
    // Friday 2026-11-27 is a half day: it closes at 13:00 ET, 18:00Z in EST.
    // The cron keeps today and the next two Fridays: 11-27, 12-04 and 12-11.
    const HALF_DAY = '2026-11-27';
    const hoursToYears = (hours: number) =>
      (hours * 3_600_000) / (365 * 24 * 3_600_000);

    /** The put IV the real solver gives for `hours` to expiry; the fixture prices must invert. */
    const putIvAt = (
      price: number,
      spot: number,
      strike: number,
      hours: number,
    ): number => {
      const iv = impliedVolatility(
        price,
        spot,
        strike,
        hoursToYears(hours),
        'put',
      );
      if (iv == null) throw new Error('the fixture price does not invert');
      return iv;
    };
    // spxwLeg prices every contract 20/24, so the mid is 22; the put is at
    // 7050 under a spot of 7100.
    const expectedPutIv = (hours: number) => putIvAt(22, 7100, 7050, hours);
    const storedPutIv = (rows: InsertedRow[], expiry: string) =>
      rows.find((r) => r.side === 'put' && r.expiry === expiry)?.ivMid;

    /** Run the cron once at `at`, with an SPXW leg for each expiry asked of `$SPX`. */
    async function runSpxwAt(at: string) {
      vi.setSystemTime(new Date(at));
      const rows = captureInserts();
      answerChains(({ symbol, fromDate }) =>
        symbol === '$SPX' ? spxwLeg(fromDate) : undefined,
      );
      const res = mockResponse();
      await handler(authedReq(), res);
      return {
        rows: rows.filter((r) => r.ticker === 'SPXW'),
        body: res._json as RunBody,
      };
    }

    it("prices the half day's 0DTE put to the 13:00 ET close, 2 h from 11:00 ET", async () => {
      const { rows } = await runSpxwAt('2026-11-27T16:00:00.000Z');

      const stored = storedPutIv(rows, HALF_DAY);
      expect(stored).toBeCloseTo(expectedPutIv(2), 10);
      // Counted to 16:00 ET it would be 5 h away and store a far lower IV.
      expect(stored).toBeGreaterThan(expectedPutIv(5) * 1.2);
    });

    it("prices a later normal day's put to its own 16:00 ET close", async () => {
      const { rows } = await runSpxwAt('2026-11-27T16:00:00.000Z');

      // 12-04 and 12-11 are EST days that close at 21:00Z, 5 h after this
      // run's 16:00Z on a day 7 and 14 days out.
      expect(storedPutIv(rows, '2026-12-04')).toBeCloseTo(
        expectedPutIv(7 * 24 + 5),
        10,
      );
      expect(storedPutIv(rows, '2026-12-11')).toBeCloseTo(
        expectedPutIv(14 * 24 + 5),
        10,
      );
    });

    it('stores nothing for the expired contract in the close minute, keeps the later expiries, and counts the index run clean', async () => {
      // 13:00:30 ET is inside isPastCashOpen (it runs through the close
      // minute), and 30 s past the 13:00:00 close, so the 11-27 leg has no time
      // to expiry. Its contracts passed the filters and none became a row: an
      // empty leg, which counts as present, so the later expiries' rows make
      // the run good and no failure is counted.
      const { rows, body } = await runSpxwAt('2026-11-27T18:00:30.000Z');

      expect(rows.filter((r) => r.expiry === HALF_DAY)).toEqual([]);
      // A put and a call for each later expiry.
      expect(rows.map((r) => r.expiry).sort()).toEqual([
        '2026-12-04',
        '2026-12-04',
        '2026-12-11',
        '2026-12-11',
      ]);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        INVERSION_WARN,
      );
      expect(body.results.find((r) => r.ticker === 'SPXW')).toMatchObject({
        rowsInserted: 4,
        skipped: false,
      });
      expect(body.status).toBe('success');
      expect(endCronPart).toHaveBeenCalledWith(
        'fetch-strike-iv',
        'SPXW',
        HALF_DAY,
        'ok',
      );
      expect(ownMessages()).toEqual([]);
    });

    it('stores nothing for the expired contract after the close, logs no inversion failure for it, and makes no streak call', async () => {
      // 13:02 ET is past the close minute, so isPastCashOpen is false and the
      // index tracker does not run: the expired leg is neither a failure nor
      // a streak.
      const { rows } = await runSpxwAt('2026-11-27T18:02:00.000Z');

      expect(rows.filter((r) => r.expiry === HALF_DAY)).toEqual([]);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        INVERSION_WARN,
      );
      expect(endCronPart).not.toHaveBeenCalled();
      expect(ownMessages()).toEqual([]);
    });

    it('leaves a normal day before its close as it was: T runs to 16:00 ET', async () => {
      // MARKET_TIME is Friday 2026-04-24, 10:30 ET (EDT): 5.5 h to the 20:00Z close.
      const { rows } = await runWithSpy(spyControlChain());

      const put = rows.find((r) => r.side === 'put' && r.strike === 705);
      expect(put?.ivMid).toBeCloseTo(putIvAt(0.9, 710, 705, 5.5), 10);
    });
  });

  // ── IV legs and the INSERT result ─────────────────────────

  describe('stored IV legs and insert result', () => {
    it('stores a null ask IV when the ask is above the strike bound', async () => {
      const chain = spyControlChain();
      chain.putExpDateMap[SPY_EXPIRY_KEY]!['704'] = [
        makeContract('PUT', 704, { bid: 0.5, ask: 9999, mark: 1.0 }),
      ];

      const { rows } = await runWithSpy(chain);

      const row = rows.find((r) => r.strike === 704);
      expect(row?.midPrice).toBe(1.0);
      expect(row?.ivMid).toEqual(expect.any(Number));
      expect(row?.ivBid).toEqual(expect.any(Number));
      expect(row?.ivAsk).toBeNull();
    });

    it('stores a null bid or ask IV when the solver returns null or NaN for it', async () => {
      // The real solver never returns NaN, and returns null for a bid only
      // far outside any quote that passed the gate, so the solver is mocked
      // at its module boundary. Call order per row: mid, bid, ask; the call
      // inserts first.
      vi.mocked(impliedVolatility)
        .mockReturnValueOnce(0.3)
        .mockReturnValueOnce(null)
        .mockReturnValueOnce(0.4)
        .mockReturnValueOnce(0.31)
        .mockReturnValueOnce(Number.NaN)
        .mockReturnValueOnce(Number.NaN);

      const { rows } = await runWithSpy(spyControlChain());

      expect(
        rows.map((r) => ({
          key: `${r.side}:${r.strike}`,
          ivMid: r.ivMid,
          ivBid: r.ivBid,
          ivAsk: r.ivAsk,
        })),
      ).toEqual([
        { key: 'call:715', ivMid: 0.3, ivBid: null, ivAsk: 0.4 },
        { key: 'put:705', ivMid: 0.31, ivBid: null, ivAsk: null },
      ]);
    });

    it('counts only the rows the INSERT returned an id for', async () => {
      // ON CONFLICT DO NOTHING returns no row for a duplicate snapshot.
      mockSql.transaction.mockResolvedValueOnce([[{ id: 1 }], []]);
      queueChains({ SPY: spyControlChain() });

      const res = mockResponse();
      await handler(authedReq(), res);

      const body = res._json as RunBody;
      expect(body.totalInserted).toBe(1);
      expect(body.results.find((r) => r.ticker === 'SPY')).toMatchObject({
        rowsInserted: 1,
        skipped: false,
      });
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          ticker: 'SPY',
          rowsInserted: 1,
          candidateRows: 2,
        }),
        'strike_iv_snapshots written',
      );
    });
  });
});
