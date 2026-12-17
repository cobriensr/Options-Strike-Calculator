// @vitest-environment node

/**
 * Tests for the nightly 0DTE gamma-regime self-scoring cron.
 *
 * The cron reads the day's source tables via the Task-5 helpers
 * (getGexStrikes / getPutIvSeries / getCandles30 — mocked here). It reads
 * getGexStrikes TWICE with a time anchor — the OPEN-minute profile (gate +
 * gex_open + flip) and the MIDDAY-minute profile (gex_mid + midday_deep_neg) —
 * because the 0DTE gamma profile migrates with spot through the day. It then
 * grades the day through the SAME pure evaluator the live endpoint uses
 * (evaluateRegime0dte, as-of the cash close — NOT mocked, so the real
 * gate/trigger math runs), reads the realized OHLC via the shared
 * `fetchDayOhlcFromPostgres` helper (mocked here), self-monitors the
 * GATE_DEEP_NEG cutoff for drift, and UPSERTs one row per trading day into
 * flow_regime_0dte_daily.
 *
 * The query helpers ARE mocked so each case can pin the source shapes without
 * DB fixtures; the getGexStrikes mock routes on its `anchor` arg so the open
 * and midday profiles are independently controllable. The only raw SQL the
 * cron now issues is the drift-guard trailing query and the UPSERT.
 * Assertions focus on:
 *   - CRON_SECRET auth guard (cronGuard returns null → no DB write).
 *   - Happy path: deep-neg OPEN + MIDDAY profiles → exactly one UPSERT into
 *     flow_regime_0dte_daily with gate='lean_down', midday_deep_neg=true, the
 *     derived columns, and the realized-outcome coercions, using
 *     ON CONFLICT (date) DO UPDATE.
 *   - Empty-data day (no candles / thin open profile): no UPSERT, clean exit.
 *   - Drift guard: warns (logger + Sentry) when GATE_DEEP_NEG diverges from the
 *     trailing 12th percentile of gex_open; silent when in line.
 *   - Failure modes: a rejected UPSERT, drift-guard SELECT or source read
 *     answers 500, reaches Sentry and Axiom as an error, and never reports
 *     success.
 *
 * Task 7 of docs/superpowers/plans/2026-06-07-regime-0dte-panel.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    setTag: vi.fn(),
    flush: vi.fn(() => Promise.resolve(true)),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn(),
}));

// The real withCronInstrumentation calls cronGuard from api-helpers.
// Mock just that so we control the auth/time gate; everything else in
// cron-instrumentation runs for real (Sentry check-in is a no-op when
// SENTRY_DSN is unset).
const mockCronGuard = vi.hoisted(() => vi.fn());
vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: mockCronGuard,
}));

const mockGetGexStrikes = vi.hoisted(() => vi.fn());
const mockGetPutIvSeries = vi.hoisted(() => vi.fn());
const mockGetCandles30 = vi.hoisted(() => vi.fn());
vi.mock('../_lib/regime-0dte-queries.js', () => ({
  getGexStrikes: mockGetGexStrikes,
  getPutIvSeries: mockGetPutIvSeries,
  getCandles30: mockGetCandles30,
}));

// The realized-outcome OHLC now comes from the shared day-OHLC helper, not an
// inline SQL scan. Mock it so the cron's SQL surface is just the drift-guard
// trailing query + the upsert.
const mockFetchDayOhlc = vi.hoisted(() => vi.fn());
vi.mock('../_lib/postgres-day-summary.js', () => ({
  fetchDayOhlcFromPostgres: mockFetchDayOhlc,
}));

import handler, {
  ctMinToHhmm,
  percentile,
  realizedOutcome,
} from '../cron/capture-regime-0dte.js';
import { mockRequest, mockResponse } from './helpers';
import { Sentry } from '../_lib/sentry.js';
import logger from '../_lib/logger.js';
import { reportCronRun } from '../_lib/axiom.js';
import { REGIME_0DTE } from '../_lib/regime-0dte.js';
import type { GexAnchor } from '../_lib/regime-0dte-queries.js';

const DATE = '2026-06-05';

// A crash-shaped deep-negative-gamma day. Strikes are live-units magnitude
// (~1e10 scale) so gexNear at the anchor spot crosses GATE_DEEP_NEG (-1.5e10).
// Candles march steadily down (5 red, 0 green by 11:00 CT) so mostly_red
// fires; IV jumps mid-session so iv_break fires.
//
// The OPEN profile is anchored at the open spot (~7530); the MIDDAY profile is
// anchored lower (~7475) as the day sold off and the 0DTE gamma profile
// migrated with spot. Both sum to ~-3e10 in-band → gate 'lean_down' +
// midday_deep_neg true — exercising the time-anchored reconstruction.
function deepNegOpenProfile() {
  return {
    strikes: [
      { strike: 7510, netGex: -6e9 },
      { strike: 7520, netGex: -6e9 },
      { strike: 7530, netGex: -6e9 },
      { strike: 7540, netGex: -6e9 },
      { strike: 7550, netGex: -6e9 },
    ],
    spot: 7530,
  };
}

function deepNegMiddayProfile() {
  return {
    strikes: [
      { strike: 7455, netGex: -6e9 },
      { strike: 7465, netGex: -6e9 },
      { strike: 7475, netGex: -6e9 },
      { strike: 7485, netGex: -6e9 },
      { strike: 7495, netGex: -6e9 },
    ],
    spot: 7475,
  };
}

/** Route the getGexStrikes mock by its time anchor (open vs midday). */
function deepNegByAnchor(_date: string, anchor: GexAnchor) {
  return anchor === 'midday' ? deepNegMiddayProfile() : deepNegOpenProfile();
}

function deepNegIv() {
  return [
    { ctMin: 520, iv: 0.2 },
    { ctMin: 580, iv: 0.21 },
    { ctMin: 650, iv: 0.27 },
  ];
}

function deepNegCandles() {
  return [
    { ctMin: 510, open: 7530, close: 7520 },
    { ctMin: 540, open: 7520, close: 7510 },
    { ctMin: 570, open: 7510, close: 7500 },
    { ctMin: 600, open: 7500, close: 7480 },
    { ctMin: 630, open: 7480, close: 7470 },
  ];
}

/**
 * A day-OHLC result as `fetchDayOhlcFromPostgres` returns it (numbers, not
 * Neon NUMERIC strings — the helper already coerces). open 7530 → close 7445.
 */
function ohlcResult(
  overrides: Partial<{
    open: number;
    close: number;
    high: number;
    low: number;
  }> = {},
) {
  const open = overrides.open ?? 7530;
  const high = overrides.high ?? 7535;
  const low = overrides.low ?? 7440;
  const close = overrides.close ?? 7445;
  return {
    open,
    high,
    low,
    close,
    range: high - low,
    up_excursion: high - open,
    down_excursion: open - low,
  };
}

beforeEach(() => {
  mockSql.mockReset();
  mockSql.mockResolvedValue([]);
  mockCronGuard.mockReset();
  mockCronGuard.mockReturnValue({ apiKey: '', today: DATE });
  mockGetGexStrikes.mockReset();
  mockGetPutIvSeries.mockReset();
  mockGetCandles30.mockReset();
  mockFetchDayOhlc.mockReset();
  vi.mocked(Sentry.captureMessage).mockClear();
  vi.mocked(Sentry.captureException).mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.info).mockClear();
  vi.mocked(logger.error).mockClear();
  vi.mocked(reportCronRun).mockClear();
});

describe('capture-regime-0dte cron', () => {
  it('returns the cronGuard failure response without writing when unauthenticated', async () => {
    // cronGuard returns null (auth/time gate failed); the wrapper sends
    // its own response and never invokes the handler body.
    mockCronGuard.mockReturnValue(null);

    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);

    expect(mockSql).not.toHaveBeenCalled();
    expect(mockGetGexStrikes).not.toHaveBeenCalled();
  });

  it('UPSERTs one lean_down row on a deep-neg crash-shaped day', async () => {
    mockGetGexStrikes.mockImplementation((d: string, a: GexAnchor) =>
      Promise.resolve(deepNegByAnchor(d, a)),
    );
    mockGetPutIvSeries.mockResolvedValue(deepNegIv());
    mockGetCandles30.mockResolvedValue(deepNegCandles());
    mockFetchDayOhlc.mockResolvedValue(ohlcResult());
    // SQL calls (in order): drift-guard trailing query, then the UPSERT.
    // The drift query returns no trailing rows → only today's value in the
    // sample → < 20 rows → drift check skips (no warn).
    mockSql.mockResolvedValueOnce([]); // drift-guard trailing gex_open
    mockSql.mockResolvedValueOnce([]); // the UPSERT

    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);

    // One drift-guard SELECT + one UPSERT = 2 SQL calls (OHLC is the helper).
    expect(mockSql).toHaveBeenCalledTimes(2);
    expect(res._json).toMatchObject({ status: 'success', rows: 1 });
    expect(mockFetchDayOhlc).toHaveBeenCalledWith(DATE);

    // The cron reads BOTH time-anchored profiles (open + midday), never the
    // default 'latest' EOD snapshot for the gate.
    const anchors = mockGetGexStrikes.mock.calls.map((c) => c[1]);
    expect(anchors).toContain('open');
    expect(anchors).toContain('midday');
    expect(anchors).not.toContain('latest');

    // UPSERT param order matches the INSERT VALUES clause:
    //   [date, gate, gex_open, gex_mid, flip_minus_open_pct,
    //    mostly_red, mostly_red_at, iv_break, iv_break_at, iv_break_mag_pct,
    //    midday_deep_neg, oc_ret_pct, range_pct, dir_eff, big_down, big_up]
    const upsertArgs = mockSql.mock.calls[1] ?? [];
    const params = upsertArgs.slice(1);
    expect(params[0]).toBe(DATE); // date
    expect(params[1]).toBe('lean_down'); // gate
    // gex_open / gex_mid are net-GEX sums near the open / midday spot.
    expect(typeof params[2]).toBe('number'); // gex_open
    expect(params[2]).toBeLessThan(0);
    expect(typeof params[3]).toBe('number'); // gex_mid
    // mostly_red fired on the all-red day.
    expect(params[5]).toBe(true); // mostly_red
    expect(params[6]).toBe('11:00'); // mostly_red_at (660 CT → HH:MM)
    // iv_break fired (0.27 > 0.21 * 1.02 within 10:00–12:30 CT).
    expect(params[7]).toBe(true); // iv_break
    expect(params[8]).toBe('10:50'); // iv_break_at (650 CT → HH:MM)
    expect(typeof params[9]).toBe('number'); // iv_break_mag_pct
    // midday_deep_neg: midday profile sums to ~-3e10 ≤ GATE_DEEP_NEG (-1.5e10).
    expect(params[10]).toBe(true); // midday_deep_neg

    // Realized outcome: open 7530 → close 7445 = −1.13% (big_down),
    // range (7535−7440)/7530 = 1.26%, dir_eff = 85/95 ≈ 0.895.
    expect(params[11]).toBeCloseTo(-1.1287, 3); // oc_ret_pct
    expect(params[12]).toBeCloseTo(1.2616, 3); // range_pct
    expect(params[13]).toBeCloseTo(0.8947, 3); // dir_eff
    expect(params[14]).toBe(true); // big_down (oc ≤ −1)
    expect(params[15]).toBe(false); // big_up (oc ≥ +1)

    // Idempotent upsert keyed on the DATE primary key.
    const sqlText = (upsertArgs[0] as string[]).join('');
    expect(sqlText).toContain('INSERT INTO flow_regime_0dte_daily');
    expect(sqlText).toContain('ON CONFLICT (date) DO UPDATE');
  });

  it('records no IV break on a half day, though the series breaks inside the full-day window', async () => {
    // 2026-11-27 closes at 12:00 CT, so the IV-break window ends 150 minutes
    // before it, ahead of the 10:00 CT start. The same series that fires the
    // break at 10:50 CT on DATE (above) fires nothing here; mostly_red, which
    // this change does not touch, still does.
    mockCronGuard.mockReturnValue({ apiKey: '', today: '2026-11-27' });
    mockGetGexStrikes.mockImplementation((d: string, a: GexAnchor) =>
      Promise.resolve(deepNegByAnchor(d, a)),
    );
    mockGetPutIvSeries.mockResolvedValue(deepNegIv());
    mockGetCandles30.mockResolvedValue(deepNegCandles());
    mockFetchDayOhlc.mockResolvedValue(ohlcResult());
    mockSql.mockResolvedValueOnce([]); // drift-guard trailing gex_open
    mockSql.mockResolvedValueOnce([]); // the UPSERT

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._json).toMatchObject({ status: 'success', rows: 1 });
    const params = (mockSql.mock.calls[1] ?? []).slice(1);
    expect(params[0]).toBe('2026-11-27'); // date
    expect(params[5]).toBe(true); // mostly_red, as on any day
    expect(params[7]).toBe(false); // iv_break
    expect(params[8]).toBeNull(); // iv_break_at
    expect(params[9]).toBeNull(); // iv_break_mag_pct
  });

  it('stores no midday reading on a half day, even when the fallback profile is deep negative', async () => {
    // 2026-11-27 closes at 12:00 CT, so no profile exists at or after 12:30 CT
    // and getGexStrikes(date, 'midday') returns the ~12:00 CT latest profile.
    // The mock hands back a deep-negative one: it must not become gex_mid, and
    // midday_deep_neg stays false (on DATE above, the same profile gives true).
    mockCronGuard.mockReturnValue({ apiKey: '', today: '2026-11-27' });
    mockGetGexStrikes.mockImplementation((d: string, a: GexAnchor) =>
      Promise.resolve(deepNegByAnchor(d, a)),
    );
    mockGetPutIvSeries.mockResolvedValue(deepNegIv());
    mockGetCandles30.mockResolvedValue(deepNegCandles());
    mockFetchDayOhlc.mockResolvedValue(ohlcResult());
    mockSql.mockResolvedValueOnce([]); // drift-guard trailing gex_open
    mockSql.mockResolvedValueOnce([]); // the UPSERT

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._json).toMatchObject({ status: 'success', rows: 1 });
    const params = (mockSql.mock.calls[1] ?? []).slice(1);
    expect(params[0]).toBe('2026-11-27'); // date
    expect(params[1]).toBe('lean_down'); // gate is open-anchored, unchanged
    expect(params[3]).toBeNull(); // gex_mid
    expect(params[10]).toBe(false); // midday_deep_neg
  });

  it('skips the upsert on an empty-data day (no candles, thin open profile)', async () => {
    // Both anchors resolve empty → open profile under MIN_STRIKES → guard fires.
    mockGetGexStrikes.mockResolvedValue({ strikes: [], spot: null });
    mockGetPutIvSeries.mockResolvedValue([]);
    mockGetCandles30.mockResolvedValue([]);

    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);

    // No SQL at all — the guard returns before the OHLC query / upsert.
    expect(mockSql).not.toHaveBeenCalled();
    expect(res._json).toMatchObject({ status: 'skipped' });
  });

  it('warns (logger + Sentry) when GATE_DEEP_NEG drifts vs the trailing 12th pct', async () => {
    mockGetGexStrikes.mockImplementation((d: string, a: GexAnchor) =>
      Promise.resolve(deepNegByAnchor(d, a)),
    );
    mockGetPutIvSeries.mockResolvedValue(deepNegIv());
    mockGetCandles30.mockResolvedValue(deepNegCandles());
    mockFetchDayOhlc.mockResolvedValue(ohlcResult());

    // Trailing window of 24 rows at a MUCH smaller magnitude (~-3e9) than the
    // -1.5e10 GATE_DEEP_NEG cutoff. With today's ~-3e10 added, the 12th pct
    // lands near -3e9 → GATE_DEEP_NEG is ~400% off it → drift warn fires.
    const trailing = Array.from({ length: 24 }, () => ({ gex_open: -3e9 }));
    mockSql.mockResolvedValueOnce(trailing); // drift-guard trailing query
    mockSql.mockResolvedValueOnce([]); // the UPSERT

    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({ status: 'success' });
    // logger.warn fired with the drift fingerprint and both values.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        gateDeepNeg: REGIME_0DTE.GATE_DEEP_NEG,
        empiricalP12: expect.any(Number),
      }),
      'regime-0dte.gate_deep_neg_drift',
    );
    // Sentry message carries the fingerprint string.
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      expect.stringContaining('regime-0dte.gate_deep_neg_drift'),
    );
  });

  it('warns with an infinite relative drift when the trailing 12th pct is exactly 0', async () => {
    mockGetGexStrikes.mockImplementation((d: string, a: GexAnchor) =>
      Promise.resolve(deepNegByAnchor(d, a)),
    );
    mockGetPutIvSeries.mockResolvedValue(deepNegIv());
    mockGetCandles30.mockResolvedValue(deepNegCandles());
    mockFetchDayOhlc.mockResolvedValue(ohlcResult());

    // NUMERIC arrives as text. 24 zero rows plus today's ~-3e10: the 12th
    // percentile sits between two zeros, so the cutoff has no scale to be
    // compared against.
    mockSql.mockResolvedValueOnce(
      Array.from({ length: 24 }, () => ({ gex_open: '0' })),
    );
    mockSql.mockResolvedValueOnce([]); // the UPSERT

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(res._json).toMatchObject({ status: 'success', rows: 1 });
    expect(logger.warn).toHaveBeenCalledWith(
      {
        gateDeepNeg: REGIME_0DTE.GATE_DEEP_NEG,
        empiricalP12: 0,
        relDrift: Infinity,
        sampleSize: 25,
      },
      'regime-0dte.gate_deep_neg_drift',
    );
    // The Sentry text names the drift arm and the trailing percentile; the
    // structured `relDrift: Infinity` above is what pins the zero case.
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    const [message] = vi.mocked(Sentry.captureMessage).mock.calls[0]!;
    expect(message).toContain('gate_deep_neg_drift');
    expect(message).toContain('trailing 12th-pct 0.000');
  });

  it('writes null realized-outcome columns, logs and reports null when the day has no SPX candles', async () => {
    mockGetGexStrikes.mockImplementation((d: string, a: GexAnchor) =>
      Promise.resolve(deepNegByAnchor(d, a)),
    );
    mockGetPutIvSeries.mockResolvedValue(deepNegIv());
    mockGetCandles30.mockResolvedValue(deepNegCandles());
    mockFetchDayOhlc.mockResolvedValue(null);
    mockSql.mockResolvedValueOnce([]); // drift-guard trailing gex_open
    mockSql.mockResolvedValueOnce([]); // the UPSERT

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(mockSql).toHaveBeenCalledTimes(2);
    // [..., midday_deep_neg, oc_ret_pct, range_pct, dir_eff, big_down, big_up]
    const params = (mockSql.mock.calls[1] ?? []).slice(1);
    expect(params.slice(11)).toEqual([null, null, null, null, null]);
    // The gate and the triggers are still written.
    expect(params[1]).toBe('lean_down');
    expect(params[5]).toBe(true);
    expect(params[10]).toBe(true);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ ocRetPct: null, bigDown: null }),
      'capture-regime-0dte completed',
    );
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 1,
      bigDown: null,
      ocRetPct: null,
    });
  });

  it('writes an unknown gate and runs no drift check when the open profile has no spot', async () => {
    mockGetGexStrikes.mockImplementation((d: string, a: GexAnchor) =>
      Promise.resolve(
        a === 'open'
          ? { ...deepNegOpenProfile(), spot: null }
          : deepNegByAnchor(d, a),
      ),
    );
    mockGetPutIvSeries.mockResolvedValue(deepNegIv());
    mockGetCandles30.mockResolvedValue(deepNegCandles());
    mockFetchDayOhlc.mockResolvedValue(ohlcResult());
    mockSql.mockResolvedValueOnce([]); // the UPSERT (no drift SELECT first)

    const res = mockResponse();
    await handler(mockRequest({ method: 'GET' }), res);

    expect(mockSql).toHaveBeenCalledTimes(1);
    const upsertArgs = mockSql.mock.calls[0] ?? [];
    expect((upsertArgs[0] as string[]).join('')).toContain(
      'INSERT INTO flow_regime_0dte_daily',
    );
    const params = upsertArgs.slice(1);
    expect(params[1]).toBe('unknown'); // gate
    expect(params[2]).toBeNull(); // gex_open
    expect(res._json).toMatchObject({ status: 'success', rows: 1 });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('does NOT warn when the trailing 12th pct is in line with GATE_DEEP_NEG', async () => {
    mockGetGexStrikes.mockImplementation((d: string, a: GexAnchor) =>
      Promise.resolve(deepNegByAnchor(d, a)),
    );
    mockGetPutIvSeries.mockResolvedValue(deepNegIv());
    mockGetCandles30.mockResolvedValue(deepNegCandles());
    mockFetchDayOhlc.mockResolvedValue(ohlcResult());

    // 24 trailing rows clustered around GATE_DEEP_NEG (-1.5e10) → 12th pct ≈
    // -1.5e10 → within ±50% → no warn.
    const trailing = Array.from({ length: 24 }, () => ({ gex_open: -1.5e10 }));
    mockSql.mockResolvedValueOnce(trailing); // drift-guard trailing query
    mockSql.mockResolvedValueOnce([]); // the UPSERT

    const req = mockRequest({ method: 'GET' });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({ status: 'success' });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  // withCronInstrumentation turns a throw from the handler into a 500
  // `{ job, error }` body, Sentry.captureException(err), logger.error and an
  // error-status Axiom run (reportThrownError, then the catch in
  // instrumentedCron). withDbRetry is a passthrough in this file, so each case
  // rejects the underlying call itself.
  describe('when a database call rejects', () => {
    const DB_DOWN = new Error('connection lost');

    it.each<{ label: string; arrange: () => void; sqlCalls: number }>([
      {
        label: 'the UPSERT',
        arrange: () => {
          mockSql.mockResolvedValueOnce([]); // drift-guard trailing gex_open
          mockSql.mockRejectedValueOnce(DB_DOWN); // the UPSERT
        },
        sqlCalls: 2,
      },
      {
        label: 'the drift-guard SELECT, so no UPSERT is attempted',
        arrange: () => {
          mockSql.mockRejectedValueOnce(DB_DOWN);
        },
        sqlCalls: 1,
      },
      {
        label: 'a source-table read, so no SQL runs at all',
        arrange: () => {
          mockGetPutIvSeries.mockRejectedValue(DB_DOWN);
        },
        sqlCalls: 0,
      },
    ])(
      'answers 500, captures the error and reports an error run when $label rejects',
      async ({ arrange, sqlCalls }) => {
        mockGetGexStrikes.mockImplementation((d: string, a: GexAnchor) =>
          Promise.resolve(deepNegByAnchor(d, a)),
        );
        mockGetPutIvSeries.mockResolvedValue(deepNegIv());
        mockGetCandles30.mockResolvedValue(deepNegCandles());
        mockFetchDayOhlc.mockResolvedValue(ohlcResult());
        arrange();

        const res = mockResponse();
        await handler(mockRequest({ method: 'GET' }), res);

        // Not a 200 with a success status: the wrapper answers the failure.
        expect(res._status).toBe(500);
        expect(res._json).toEqual({
          job: 'capture-regime-0dte',
          error: 'Internal error',
        });
        expect(mockSql).toHaveBeenCalledTimes(sqlCalls);
        // The error reaches Sentry and the logs by name, once.
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(DB_DOWN);
        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({ err: DB_DOWN }),
          'capture-regime-0dte error',
        );
        // Axiom gets an error run, never a success one.
        expect(reportCronRun).toHaveBeenCalledWith(
          'capture-regime-0dte',
          expect.objectContaining({
            status: 'error',
            message: 'connection lost',
          }),
        );
        expect(reportCronRun).not.toHaveBeenCalledWith(
          'capture-regime-0dte',
          expect.objectContaining({ status: 'success' }),
        );
        expect(logger.info).not.toHaveBeenCalledWith(
          expect.anything(),
          'capture-regime-0dte completed',
        );
      },
    );
  });
});

describe('ctMinToHhmm', () => {
  it.each<[number | null, string | null]>([
    [null, null],
    [0, '00:00'],
    [5, '00:05'],
    [65, '01:05'],
    [510, '08:30'],
    [660, '11:00'],
    [905, '15:05'],
  ])('%s gives %s', (ctMin, expected) => {
    expect(ctMinToHhmm(ctMin)).toBe(expected);
  });
});

describe('realizedOutcome', () => {
  it('is null when there is no day OHLC', () => {
    expect(realizedOutcome(null)).toBeNull();
  });

  it.each([
    ['zero', 0],
    ['negative', -5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])(
    'is null when the open is %s (it cannot normalise the day)',
    (_n, open) => {
      expect(realizedOutcome(ohlcResult({ open }))).toBeNull();
    },
  );

  it('reads a flat day as zero efficiency, not a divide-by-zero', () => {
    expect(
      realizedOutcome(
        ohlcResult({ open: 7500, high: 7500, low: 7500, close: 7500 }),
      ),
    ).toEqual({
      ocRetPct: 0,
      rangePct: 0,
      dirEff: 0,
      bigDown: false,
      bigUp: false,
    });
  });

  // Both edges are inclusive: the open is 100, so close 101 is exactly +1%.
  it.each<[label: string, close: number, bigUp: boolean, bigDown: boolean]>([
    ['a +1% close is big up', 101, true, false],
    ['a -1% close is big down', 99, false, true],
    ['a +0.99% close is neither', 100.99, false, false],
    ['a -0.99% close is neither', 99.01, false, false],
  ])('%s', (_label, close, bigUp, bigDown) => {
    const out = realizedOutcome(
      ohlcResult({ open: 100, close, high: 102, low: 98 }),
    );
    expect(out?.bigUp).toBe(bigUp);
    expect(out?.bigDown).toBe(bigDown);
  });

  it('derives return, range and efficiency from the open, as percentages', () => {
    // open 7530 → close 7445, range 7440-7535 (the fixture's defaults).
    const out = realizedOutcome(ohlcResult());
    expect(out?.ocRetPct).toBeCloseTo(-1.1288, 3);
    expect(out?.rangePct).toBeCloseTo(1.2616, 3);
    expect(out?.dirEff).toBeCloseTo(85 / 95, 10);
  });
});

describe('percentile', () => {
  it.each<[label: string, sample: number[], p: number, expected: number]>([
    ['a single sample is itself, at any p', [7], 0.12, 7],
    ['p 0 is the minimum', [1, 2, 3, 4], 0, 1],
    ['p 1 is the maximum', [1, 2, 3, 4], 1, 4],
    ['the median of an odd count is the middle value', [1, 2, 3], 0.5, 2],
    // idx = p * (n - 1) is whole: 0.12 * 25 = 3, so no interpolation.
    [
      'a whole index returns that sample',
      Array.from({ length: 26 }, (_, i) => i * 10),
      0.12,
      30,
    ],
    // idx = 0.5 * 3 = 1.5: halfway between 20 and 30.
    ['a half index interpolates linearly', [10, 20, 30, 40], 0.5, 25],
    // idx = 0.12 * 20 = 2.4: 40% of the way from 20 to 30.
    [
      'a fractional index interpolates by its fraction',
      Array.from({ length: 21 }, (_, i) => i * 10),
      0.12,
      24,
    ],
  ])('%s', (_label, sample, p, expected) => {
    expect(percentile(sample, p)).toBeCloseTo(expected, 10);
  });
});
