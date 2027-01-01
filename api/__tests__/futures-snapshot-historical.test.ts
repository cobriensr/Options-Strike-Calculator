// @vitest-environment node

/**
 * Tests for GET /api/futures/snapshot with the `?at=<ISO>` query
 * param (historical derivation path). The default path (no `at`) is
 * covered in futures-snapshot.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockRequest, mockResponse } from './helpers';

const mockSql = vi.fn().mockResolvedValue([]);

// sendDbErrorResponse reads TransientDbError off this module to tell a blip
// from a genuine error, so the real class stays.
vi.mock('../_lib/db.js', async (importOriginal) => ({
  TransientDbError: (await importOriginal<typeof import('../_lib/db.js')>())
    .TransientDbError,
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    withIsolationScope: vi.fn(
      (
        fn: (scope: {
          setTransactionName: () => void;
          setTag: () => void;
        }) => unknown,
      ) => fn({ setTransactionName: vi.fn(), setTag: vi.fn() }),
    ),
  },
  metrics: { request: vi.fn(() => vi.fn()) },
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerOrGuestEndpoint: vi.fn().mockResolvedValue(false),
}));

// Pass-through (real impl) is fine for the historical tests — the
// picked timestamp is what drives tradeDate, not the current time.
vi.mock('../../src/utils/timezone.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../src/utils/timezone.js')
  >('../../src/utils/timezone.js');
  return actual;
});

vi.mock('../_lib/vix-term-structure.js', () => ({
  fetchVixTermStructure: vi.fn(),
}));

import handler from '../futures/snapshot.js';
import { guardOwnerOrGuestEndpoint } from '../_lib/api-helpers.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';
import { fetchVixTermStructure } from '../_lib/vix-term-structure.js';

// Historical bar timestamp fixture (1 min before picked `at`)
const PICKED_AT = '2026-04-17T19:30:00.000Z';
const BAR_TS = '2026-04-17T19:29:00.000Z';

// ── SQL dispatcher ──────────────────────────────────────────

interface SymbolData {
  latestClose: string;
  latestTs: string;
  hourAgoClose: string | null;
  hourAgoTs: string;
  dayOpenClose: string | null;
  dayOpenTs: string;
  avgVol: string | null;
  todayVol: string | null;
}

function makeSymbolData(overrides: Partial<SymbolData> = {}): SymbolData {
  return {
    latestClose: '5700',
    latestTs: BAR_TS,
    hourAgoClose: '5690',
    // 1 min before PICKED_AT - 60m
    hourAgoTs: '2026-04-17T18:29:00.000Z',
    dayOpenClose: '5680',
    // 9:30 ET on 2026-04-17 (EDT)
    dayOpenTs: '2026-04-17T13:30:00.000Z',
    avgVol: '50000',
    todayVol: '60000',
    ...overrides,
  };
}

/** A market_snapshots row as the basis read selects it. */
interface SpxRow {
  spx: string;
  entry_time: string;
  created_at: string;
}

/**
 * The slots of 2026-04-17 are CDT (UTC-5). `createdAt` defaults to the
 * evening of the trade date: a replay saved after the session, which the
 * basis must still read as history of its slot.
 */
function makeSpxRow(
  spx: number,
  entryTime: string,
  createdAt = '2026-04-17T23:00:00.000Z',
): SpxRow {
  return { spx: String(spx), entry_time: entryTime, created_at: createdAt };
}

/** The rows the existing tests pair with: a slot equal to PICKED_AT (2:30 PM CT). */
const SPX_5700_AT_PICK: SpxRow[] = [makeSpxRow(5700, '2:30 PM CT')];

/**
 * ES bars for a pick other than PICKED_AT: the latest closed bar is one
 * minute before `atIso`, the hour-ago bar an hour and a minute before it.
 */
function esBarsBefore(atIso: string, latestClose = '5710'): SymbolData {
  const atMs = new Date(atIso).getTime();
  return makeSymbolData({
    latestClose,
    latestTs: new Date(atMs - 60_000).toISOString(),
    hourAgoTs: new Date(atMs - 61 * 60_000).toISOString(),
  });
}

/**
 * Install a dispatcher on mockSql that routes queries by template
 * content. Mirrors the shape used in fetch-futures-snapshot.test.ts,
 * but tuned to the historical endpoint's extra queries (MIN(ts),
 * market_snapshots SPX lookup).
 */
function setupHistoricalDispatch(opts: {
  symbols: Record<string, SymbolData | null>;
  oldestTs: string | null;
  /** The market_snapshots rows of the picked trade date; none by default. */
  spxRows?: SpxRow[];
  /** The `at` the request will carry; PICKED_AT by default. */
  pickedAt?: string;
}) {
  const { symbols, oldestTs, spxRows = [], pickedAt = PICKED_AT } = opts;
  // Canonical ISO of the latest-bar bound (the last bar closed by the picked
  // `at`: ts <= at - 60 s) so we can compare regardless of the exact
  // sub-second formatting the endpoint happens to emit.
  const closedBoundIso = new Date(
    new Date(pickedAt).getTime() - 60_000,
  ).toISOString();
  const normalizeIso = (v: unknown): string | null => {
    if (typeof v !== 'string') return null;
    const parsed = new Date(v);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  };

  mockSql.mockImplementation(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join('??');

      if (query.includes('MIN(ts)') && query.includes('futures_bars')) {
        return Promise.resolve([{ oldest: oldestTs }]);
      }

      if (query.includes('FROM market_snapshots')) {
        return Promise.resolve(spxRows);
      }

      // computeSnapshot queries
      const symbol = values.find(
        (v) =>
          typeof v === 'string' &&
          ['ES', 'NQ', 'ZN', 'RTY', 'CL', 'GC', 'DX'].includes(v),
      ) as string | undefined;

      if (!symbol) return Promise.resolve([]);
      const data = symbols[symbol];
      if (!data) return Promise.resolve([]);

      if (query.includes('ORDER BY ts DESC LIMIT 1') && query.includes('<=')) {
        // Latest-bar query uses `at - 60 s` as the bound; 1H-ago query uses
        // `at - 60m`. Normalize both sides through `new Date(x).toISOString()`
        // so we're resilient to sub-second formatting drift.
        const isLatest = values.some((v) => normalizeIso(v) === closedBoundIso);
        if (isLatest) {
          return Promise.resolve([
            { close: data.latestClose, ts: data.latestTs },
          ]);
        }
        if (data.hourAgoClose) {
          return Promise.resolve([
            { close: data.hourAgoClose, ts: data.hourAgoTs },
          ]);
        }
        return Promise.resolve([]);
      }

      if (query.includes('ORDER BY ts ASC LIMIT 1')) {
        if (data.dayOpenClose) {
          return Promise.resolve([
            { close: data.dayOpenClose, ts: data.dayOpenTs },
          ]);
        }
        return Promise.resolve([]);
      }

      if (query.includes('AVG(s.vol) AS avg_vol')) {
        return Promise.resolve([
          { avg_vol: data.avgVol, sessions: data.avgVol == null ? 0 : 20 },
        ]);
      }

      if (query.includes('SUM(volume) AS today_vol')) {
        // A whole day's bar count: no run here is short of bars.
        return Promise.resolve([{ today_vol: data.todayVol, cash_bars: 390 }]);
      }

      return Promise.resolve([]);
    },
  );
}

/**
 * Wrap the dispatcher installed by `setupHistoricalDispatch` so every query
 * that binds one of `symbols` rejects with `error`; the MIN(ts) and SPX
 * lookups, which bind no symbol, still answer.
 */
function rejectQueriesFor(symbols: readonly string[], error: Error) {
  const dispatch = mockSql.getMockImplementation();
  if (!dispatch) throw new Error('call setupHistoricalDispatch first');
  mockSql.mockImplementation(
    (strings: TemplateStringsArray, ...values: unknown[]) =>
      values.some((v) => typeof v === 'string' && symbols.includes(v))
        ? Promise.reject(error)
        : dispatch(strings, ...values),
  );
}

const ALL_NULL_SYMBOLS: Record<string, SymbolData | null> = {
  ES: null,
  NQ: null,
  ZN: null,
  RTY: null,
  CL: null,
  GC: null,
};

// ── Suite ───────────────────────────────────────────────────

describe('GET /api/futures/snapshot?at=<ISO>', () => {
  const originalEnv = process.env;
  // Pin "now" to a moment AFTER PICKED_AT so the `at must not be in
  // the future` refine doesn't reject the fixture. Future-date
  // rejection is verified explicitly in the malformed `at` table.
  const FAKE_NOW = new Date('2026-04-17T20:00:00.000Z');

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
    process.env = { ...originalEnv };
    vi.mocked(guardOwnerOrGuestEndpoint).mockResolvedValue(false);
    vi.setSystemTime(FAKE_NOW);
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.useRealTimers();
  });

  // ── Validation ────────────────────────────────────────────

  it.each([
    ['not-a-date', 'arbitrary garbage'],
    ['', 'empty string'],
    ['2026-04-17', 'date-only'],
    ['2026-04-17T19:30:00', 'no timezone suffix'],
    ['2099-01-01T00:00:00Z', 'future date'],
  ])('returns 400 when `at` is %j (%s)', async (value) => {
    const res = mockResponse();
    await handler(mockRequest({ method: 'GET', query: { at: value } }), res);

    expect(res._status).toBe(400);
    const json = res._json as {
      error: string;
      details: { formErrors: unknown; fieldErrors: { at?: unknown[] } };
    };
    expect(json.error).toBe('Invalid query');
    // Zod's flattened error: nothing at the form level, the reason under `at`.
    const { formErrors, fieldErrors } = json.details;
    expect(Array.isArray(formErrors)).toBe(true);
    expect(fieldErrors.at?.length).toBeGreaterThan(0);
    expect(fieldErrors.at?.every((m) => typeof m === 'string')).toBe(true);
  });

  it('returns 400 when `at` is an array (duplicate query param)', async () => {
    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        query: { at: ['2026-04-17T19:30:00Z', '2026-04-17T20:30:00Z'] },
      }),
      res,
    );

    expect(res._status).toBe(400);
  });

  // ── Historical happy path ─────────────────────────────────

  it('returns historical snapshots when `at` is valid', async () => {
    setupHistoricalDispatch({
      symbols: {
        ...ALL_NULL_SYMBOLS,
        ES: makeSymbolData({ latestClose: '5710' }),
        ZN: makeSymbolData({
          latestClose: '110.5',
          hourAgoClose: null,
          dayOpenClose: null,
          avgVol: null,
          todayVol: null,
        }),
        GC: makeSymbolData({
          latestClose: '2350',
          hourAgoClose: null,
          dayOpenClose: null,
          avgVol: null,
          todayVol: null,
        }),
      },
      oldestTs: '2026-03-15T13:30:00.000Z',
      spxRows: SPX_5700_AT_PICK,
    });

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { at: PICKED_AT } }),
      res,
    );

    expect(res._status).toBe(200);
    const json = res._json as {
      snapshots: {
        symbol: string;
        price: number;
        change1hPct: number | null;
        changeDayPct: number | null;
        volumeRatio: number | null;
      }[];
      vixTermStructure: unknown;
      esSpxBasis: number;
      updatedAt: string | null;
      oldestTs: string | null;
      requestedAt: string | null;
    };

    // 3 symbols had data
    expect(json.snapshots).toHaveLength(3);
    const es = json.snapshots.find((s) => s.symbol === 'ES');
    expect(es!.price).toBe(5710);
    // Reference bars are within their windows, so both changes compute:
    // (5710 - 5690) / 5690 and (5710 - 5680) / 5680, in %.
    expect(es!.change1hPct).toBeCloseTo(0.3515, 3);
    expect(es!.changeDayPct).toBeCloseTo(0.5282, 3);
    // Today 60000 over a 50000 baseline; ZN has no baseline session.
    expect(es!.volumeRatio).toBeCloseTo(1.2, 10);
    expect(
      json.snapshots.find((s) => s.symbol === 'ZN')!.volumeRatio,
    ).toBeNull();

    // VIX / VIX3M has no history: null for a historical pick, unfetched.
    expect(json.vixTermStructure).toBeNull();
    expect(fetchVixTermStructure).not.toHaveBeenCalled();

    // ES-SPX basis = 5710 - 5700
    expect(json.esSpxBasis).toBe(10);

    // updatedAt = latestTs from bars (not the picked `at`)
    expect(json.updatedAt).toBe(BAR_TS);

    expect(json.oldestTs).toBe('2026-03-15T13:30:00.000Z');
    expect(json.requestedAt).toBe(PICKED_AT);
  });

  // ── Stale bars are not a price for the picked moment ──────

  it('omits a symbol whose latest bar is more than 15 min before `at`', async () => {
    // e.g. a pick inside the weekend closure, or inside a feed outage:
    // the newest bar at-or-before `at` is hours old and must not be
    // presented as the price at `at`.
    setupHistoricalDispatch({
      symbols: {
        ...ALL_NULL_SYMBOLS,
        ES: makeSymbolData({ latestClose: '5710' }),
        NQ: makeSymbolData({
          latestClose: '20500',
          latestTs: '2026-04-17T17:29:00.000Z',
        }),
      },
      oldestTs: '2026-03-15T13:30:00.000Z',
      spxRows: SPX_5700_AT_PICK,
    });

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { at: PICKED_AT } }),
      res,
    );

    expect(res._status).toBe(200);
    const json = res._json as {
      snapshots: { symbol: string }[];
      updatedAt: string | null;
    };
    expect(json.snapshots.map((s) => s.symbol)).toEqual(['ES']);
    expect(json.updatedAt).toBe(BAR_TS);
  });

  // ── No bars before picked time ────────────────────────────

  it('returns empty snapshots when `at` precedes oldest bar', async () => {
    setupHistoricalDispatch({
      symbols: ALL_NULL_SYMBOLS,
      oldestTs: '2026-04-18T13:30:00.000Z',
      spxRows: [],
    });

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { at: PICKED_AT } }),
      res,
    );

    expect(res._status).toBe(200);
    const json = res._json as {
      snapshots: unknown[];
      vixTermStructure: unknown;
      esSpxBasis: number | null;
      updatedAt: string | null;
      oldestTs: string | null;
      requestedAt: string | null;
    };

    expect(json.snapshots).toEqual([]);
    expect(json.vixTermStructure).toBeNull();
    expect(json.esSpxBasis).toBeNull();
    expect(json.updatedAt).toBeNull();
    expect(json.oldestTs).toBe('2026-04-18T13:30:00.000Z');
    expect(json.requestedAt).toBe(PICKED_AT);

    // Every symbol answered "no bar": that is an empty pick, not a failure.
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // ── A failing symbol ──────────────────────────────────────

  it('drops one symbol whose query rejects, reports it, and still returns the others', async () => {
    setupHistoricalDispatch({
      symbols: {
        ...ALL_NULL_SYMBOLS,
        ES: makeSymbolData({ latestClose: '5710' }),
        NQ: makeSymbolData({ latestClose: '20500' }),
      },
      oldestTs: '2026-03-15T13:30:00.000Z',
      spxRows: SPX_5700_AT_PICK,
    });
    const nqError = new Error('nq query failed');
    rejectQueriesFor(['NQ'], nqError);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { at: PICKED_AT } }),
      res,
    );

    expect(res._status).toBe(200);
    const json = res._json as {
      snapshots: { symbol: string; price: number }[];
      esSpxBasis: number | null;
      requestedAt: string | null;
    };
    expect(json.snapshots).toEqual([
      expect.objectContaining({ symbol: 'ES', price: 5710 }),
    ]);
    expect(json.esSpxBasis).toBe(10);
    expect(json.requestedAt).toBe(PICKED_AT);

    // The one failure is logged and sent to Sentry by name ...
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { err: nqError },
      'historical computeSnapshot failed for one symbol',
    );
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(nqError);
    // ... but it is not the "all symbols failed" alert: ES survived.
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('answers 200 with no snapshots and an error alert when every symbol query rejects', async () => {
    setupHistoricalDispatch({
      symbols: {
        ...ALL_NULL_SYMBOLS,
        ES: makeSymbolData({ latestClose: '5710' }),
      },
      oldestTs: '2026-03-15T13:30:00.000Z',
      spxRows: SPX_5700_AT_PICK,
    });
    const dbError = new Error('futures_bars unavailable');
    rejectQueriesFor(['ES', 'NQ', 'ZN', 'RTY', 'CL', 'GC'], dbError);

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { at: PICKED_AT } }),
      res,
    );

    expect(res._status).toBe(200);
    expect(res._json).toEqual({
      snapshots: [],
      vixTermStructure: null,
      esSpxBasis: null,
      updatedAt: null,
      oldestTs: '2026-03-15T13:30:00.000Z',
      requestedAt: PICKED_AT,
    });
    expect(Sentry.captureException).toHaveBeenCalledTimes(6);
    expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
    expect(logger.warn).toHaveBeenCalledTimes(6);
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'futures snapshot: all symbols failed',
      { level: 'error' },
    );
  });

  // ── Basis null when no SPX row ────────────────────────────

  it('returns null esSpxBasis when no market_snapshots row exists', async () => {
    setupHistoricalDispatch({
      symbols: {
        ...ALL_NULL_SYMBOLS,
        ES: makeSymbolData({ latestClose: '5710' }),
      },
      oldestTs: '2026-03-15T13:30:00.000Z',
      spxRows: [], // no SPX row on the picked trade_date
    });

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { at: PICKED_AT } }),
      res,
    );

    expect(res._status).toBe(200);
    const json = res._json as {
      snapshots: { symbol: string }[];
      esSpxBasis: number | null;
    };
    expect(json.snapshots).toHaveLength(1);
    expect(json.esSpxBasis).toBeNull();
  });

  // ── SPX at the picked moment ──────────────────────────────

  // The basis pairs ES at the pick with the SPX of the latest snapshot slot at
  // or before it. ES closes at 5710 in every test here. The query has no ORDER
  // BY, so the rows are queued newest save first on purpose (an implementation
  // where the first row wins fails), and each is saved after the session, as a
  // replay would be.
  describe('SPX pairing for a picked moment', () => {
    // 2026-04-17 is CDT (UTC-5).
    const AT_0800_CT = '2026-04-17T13:00:00.000Z';
    const AT_1000_CT = '2026-04-17T15:00:00.000Z';
    const AT_1002_CT = '2026-04-17T15:02:00.000Z';

    async function pick(
      atIso: string,
      spxRows: SpxRow[],
    ): Promise<{ status: number; esSpxBasis: number | null }> {
      setupHistoricalDispatch({
        symbols: { ...ALL_NULL_SYMBOLS, ES: esBarsBefore(atIso) },
        oldestTs: '2026-03-15T13:30:00.000Z',
        spxRows,
        pickedAt: atIso,
      });
      const res = mockResponse();
      await handler(mockRequest({ method: 'GET', query: { at: atIso } }), res);
      return {
        status: res._status,
        esSpxBasis: (res._json as { esSpxBasis: number | null }).esSpxBasis,
      };
    }

    it('pairs a 10:00 AM CT pick with the 10:00 AM CT row, not the day close', async () => {
      const { status, esSpxBasis } = await pick(AT_1000_CT, [
        makeSpxRow(5730, '3:00 PM CT'),
        makeSpxRow(5700, '10:00 AM CT'),
        makeSpxRow(5690, '9:55 AM CT'),
      ]);

      expect(status).toBe(200);
      // 5710 - 5700; the old read gave 5710 - 5730.
      expect(esSpxBasis).toBe(10);

      // The read is bound to the picked trade date and has no save-time bound.
      const call = mockSql.mock.calls.find(([strings]) =>
        (strings as TemplateStringsArray)
          .join('??')
          .includes('FROM market_snapshots'),
      )!;
      const text = (call[0] as TemplateStringsArray).join('??');
      // The only guard against a null-SPX row shadowing an earlier valid one.
      expect(text).toContain('spx IS NOT NULL');
      expect(text).not.toMatch(/created_at\s*[<>]/);
      expect(call.slice(1)).toContain('2026-04-17');
    });

    it('pairs a 10:02 AM CT pick with the latest slot at or before it', async () => {
      const { esSpxBasis } = await pick(AT_1002_CT, [
        makeSpxRow(5730, '3:00 PM CT'),
        makeSpxRow(5705, '10:05 AM CT'),
        makeSpxRow(5700, '10:00 AM CT'),
        makeSpxRow(5690, '9:55 AM CT'),
      ]);

      expect(esSpxBasis).toBe(10);
    });

    it('returns a null basis, with no warning, for a pick before the first slot', async () => {
      const { status, esSpxBasis } = await pick(AT_0800_CT, [
        makeSpxRow(5700, '10:00 AM CT'),
        makeSpxRow(5690, '8:30 AM CT'),
        makeSpxRow(5600, 'pre-market'),
      ]);

      expect(status).toBe(200);
      expect(esSpxBasis).toBeNull();
      // "pre-market" is the one label that is meant to be dropped quietly.
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('takes the row saved last when two labels name one slot', async () => {
      const olderCt = makeSpxRow(
        5680,
        '10:00 AM CT',
        '2026-04-17T15:00:05.000Z',
      );
      const newerEt = makeSpxRow(
        5700,
        '11:00 AM ET',
        '2026-04-17T23:30:00.000Z',
      );

      expect((await pick(AT_1002_CT, [olderCt, newerEt])).esSpxBasis).toBe(10);
      expect((await pick(AT_1002_CT, [newerEt, olderCt])).esSpxBasis).toBe(10);
    });

    it('drops a row whose label does not parse, and warns about it by name', async () => {
      const { esSpxBasis } = await pick(AT_1000_CT, [
        makeSpxRow(5999, '9:30 AM CST'),
        makeSpxRow(5700, '9:00 AM CT'),
      ]);

      expect(esSpxBasis).toBe(10);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        { date: '2026-04-17', count: 1, samples: ['9:30 AM CST'] },
        'market_snapshots rows dropped: entry_time did not parse',
      );
    });

    it('answers 500 and reports the error when the SPX read rejects', async () => {
      setupHistoricalDispatch({
        symbols: { ...ALL_NULL_SYMBOLS, ES: makeSymbolData() },
        oldestTs: '2026-03-15T13:30:00.000Z',
        spxRows: SPX_5700_AT_PICK,
      });
      const dispatch = mockSql.getMockImplementation()!;
      const dbError = new Error('market_snapshots unavailable');
      mockSql.mockImplementation(
        (strings: TemplateStringsArray, ...values: unknown[]) =>
          strings.join('??').includes('FROM market_snapshots')
            ? Promise.reject(dbError)
            : dispatch(strings, ...values),
      );

      const res = mockResponse();
      await handler(
        mockRequest({ method: 'GET', query: { at: PICKED_AT } }),
        res,
      );

      expect(res._status).toBe(500);
      expect(res._json).toEqual({ error: 'Internal error' });
      expect(Sentry.captureException).toHaveBeenCalledWith(dbError);
    });
  });

  // ── oldestTs from MIN(ts) ─────────────────────────────────

  it('populates oldestTs from MIN(ts) on futures_bars', async () => {
    setupHistoricalDispatch({
      symbols: ALL_NULL_SYMBOLS,
      oldestTs: '2026-02-01T14:00:00.000Z',
      spxRows: [],
    });

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { at: PICKED_AT } }),
      res,
    );

    expect(res._status).toBe(200);
    const json = res._json as { oldestTs: string | null };
    expect(json.oldestTs).toBe('2026-02-01T14:00:00.000Z');
  });

  // ── Auth guards still fire on historical path ─────────────

  it('returns 403 for bots even with valid `at` (via guard)', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementationOnce(
      async (_req, res) => {
        res.status(403).json({ error: 'Access denied' });
        return true;
      },
    );
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { at: PICKED_AT } }),
      res,
    );
    expect(res._status).toBe(403);
  });

  it('returns 401 for non-owners even with valid `at` (via guard)', async () => {
    vi.mocked(guardOwnerOrGuestEndpoint).mockImplementationOnce(
      async (_req, res) => {
        res.status(401).json({ error: 'Not authenticated' });
        return true;
      },
    );
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { at: PICKED_AT } }),
      res,
    );
    expect(res._status).toBe(401);
  });
});
