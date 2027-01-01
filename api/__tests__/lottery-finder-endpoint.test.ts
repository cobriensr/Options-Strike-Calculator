// @vitest-environment node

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
import { expectedQasSql, squashSql } from './lottery-qas-sql';

// A Phase-3 suppression fragment marker. The real keptSuppressionSql returns
// a composable neon fragment; here we model it as a tagged object so the
// outer query's tagged-template can FLATTEN it into raw predicate text +
// (showAll, keptTickers) params — exactly mirroring how @neondatabase splices
// a nested `db`…`` fragment. This keeps every existing SQL-text and param
// assertion in this file valid against the helper-wired query without coupling
// the endpoint test to the helper's internals (those are pinned in
// api/__tests__/lottery-suppression.test.ts).
interface SuppressionFragment {
  __suppressionFragment: true;
  showAll: boolean;
  kept: string[];
}
const isSuppressionFragment = (v: unknown): v is SuppressionFragment =>
  typeof v === 'object' && v !== null && '__suppressionFragment' in v;

const { mockKeptSuppressionSql } = vi.hoisted(() => ({
  mockKeptSuppressionSql: vi.fn(
    (
      _db: unknown,
      alias: string,
      showAll: boolean | undefined,
      kept: string[],
    ) =>
      ({
        __suppressionFragment: true as const,
        // Carry the alias only for debugging; the canonical predicate text is
        // emitted by the flattener below so SQL-text assertions match.
        alias,
        showAll: showAll ?? false,
        kept,
      }) as unknown as SuppressionFragment,
  ),
}));

vi.mock('../_lib/lottery-suppression.js', () => ({
  keptSuppressionSql: mockKeptSuppressionSql,
  SYMBOL_ALIAS_WHITELIST: ['f', 'ranked', 'cd'] as const,
}));

// Raw mock query fn — receives the FLATTENED (strings, ...values) so that
// `mock.calls[N][0]` is the full template-strings array (with the suppression
// predicate text inlined) and the values include showAll + keptTickers.
const mockSql = vi.fn();

// Raw-SQL marker produced by `db.unsafe(...)` (mirrors the neon driver's
// UnsafeRawSql). The flattener inlines the marker's text directly into the
// strings array (no bound param) — exactly like neon splices raw SQL — so
// SQL-text assertions can match the qas expression text spliced by qasExprText.
interface RawSqlFragment {
  __rawSql: string;
}
const isRawSqlFragment = (v: unknown): v is RawSqlFragment =>
  typeof v === 'object' && v !== null && '__rawSql' in v;

// The `db` handle the handler uses. A tagged-template wrapper that flattens
// any SuppressionFragment + RawSqlFragment in the interpolated values into raw
// predicate / expression text (plus the suppression bound params) before
// delegating to mockSql. Non-fragment template calls pass straight through
// unchanged (so existing tests are unaffected).
function dbTag(strings: TemplateStringsArray, ...values: unknown[]) {
  if (!values.some(isSuppressionFragment) && !values.some(isRawSqlFragment)) {
    return mockSql(strings, ...values);
  }
  const outStrings: string[] = [strings[0]!];
  const outValues: unknown[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (isSuppressionFragment(v)) {
      // Splice the canonical predicate: text + (showAll, kept) params.
      // `<prefix>(${showAll}::boolean OR s.inversion_quintile IS NULL OR
      //  s.inversion_quintile > 2 OR <alias>.underlying_symbol =
      //  ANY(${kept}::text[]))<suffix>`
      outStrings[outStrings.length - 1] += '(';
      outValues.push(v.showAll);
      outStrings.push(
        '::boolean OR s.inversion_quintile IS NULL OR s.inversion_quintile > 2 OR underlying_symbol = ANY(',
      );
      outValues.push(v.kept);
      outStrings.push('::text[]))' + strings[i + 1]!);
    } else if (isRawSqlFragment(v)) {
      // Inline raw text into the surrounding strings (no bound param).
      outStrings[outStrings.length - 1] += v.__rawSql + strings[i + 1]!;
    } else {
      outValues.push(v);
      outStrings.push(strings[i + 1]!);
    }
  }
  return mockSql(outStrings as unknown as TemplateStringsArray, ...outValues);
}
// `db.unsafe(raw)` → raw-SQL marker (mirrors neon's UnsafeRawSql).
(dbTag as unknown as { unsafe: (raw: string) => RawSqlFragment }).unsafe = (
  raw: string,
) => ({ __rawSql: raw });

// A transient Neon blip, as `withDbRetry` throws it when it runs out of
// retries. `sendDbErrorResponse` tells it from a genuine error by class.
const { TransientDbError, mockIsRetryableDbError } = vi.hoisted(() => {
  class TransientDbError extends Error {
    constructor(cause?: unknown) {
      super('db attempt timeout');
      this.name = 'TransientDbError';
      this.cause = cause;
    }
  }
  return {
    TransientDbError,
    // Real classifier — matches `timeout`, `fetch failed`, etc. The
    // degradeOnTimeout tests below depend on this returning true for
    // the synthetic 'db attempt timeout' error. A vi.fn so one test can make
    // it accept a non-Error value; `vi.resetAllMocks` restores this body.
    mockIsRetryableDbError: vi.fn(
      (err: unknown): boolean =>
        err instanceof Error &&
        /timeout|fetch failed|connection|ECONNRESET|terminated|socket/i.test(
          err.message,
        ),
    ),
  };
});

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => dbTag),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
  isRetryableDbError: mockIsRetryableDbError,
  TransientDbError,
}));

const { mockCaptureMessage } = vi.hoisted(() => ({
  mockCaptureMessage: vi.fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    captureMessage: mockCaptureMessage,
    setTag: vi.fn(),
  },
  metrics: {
    request: vi.fn(() => vi.fn()),
    increment: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { mockGuard } = vi.hoisted(() => ({ mockGuard: vi.fn() }));

vi.mock('../_lib/api-helpers.js', () => ({
  guardOwnerOrGuestEndpoint: mockGuard,
  setCacheHeaders: vi.fn(),
}));

const { mockReadLastGood, mockWriteLastGood } = vi.hoisted(() => ({
  mockReadLastGood: vi.fn(),
  mockWriteLastGood: vi.fn(),
}));

vi.mock('../_lib/last-good-cache.js', () => ({
  readLastGood: mockReadLastGood,
  writeLastGood: mockWriteLastGood,
}));

const { mockReadKeptTickers, mockAddKeptTickers } = vi.hoisted(() => ({
  mockReadKeptTickers: vi.fn(),
  mockAddKeptTickers: vi.fn(),
}));

vi.mock('../_lib/kept-tickers.js', () => ({
  readKeptTickers: mockReadKeptTickers,
  addKeptTickers: mockAddKeptTickers,
}));

// The loader reads the weights store through `getDb`, which the db mock above
// routes into `mockSql`: unmocked, it would eat the responses each test queues
// for the feed's own queries. The default, set in beforeEach, is the frozen
// seed as the active version with no fallback.
const { mockLoadLotteryWeights } = vi.hoisted(() => ({
  mockLoadLotteryWeights: vi.fn(),
}));

vi.mock('../_lib/lottery-weights-loader.js', () => ({
  loadLotteryWeights: mockLoadLotteryWeights,
}));

import handler, { degradeOnTimeout, qasExprText } from '../lottery-finder.js';
import { Sentry, metrics } from '../_lib/sentry.js';
import { SEED_LOTTERY_WEIGHTS_VERSION } from '../_lib/lottery-weights-seed.js';
import {
  loadedWeights,
  loadedWithFeedCutoffs,
} from './loaded-lottery-weights.js';

// The seed in the active slot: the loader's answer until a test overrides it.
const SEED_LOADED = loadedWeights();

// A promoted version whose cutoffs differ from the seed's 13 / 10.
const VERSION_16_12 = loadedWithFeedCutoffs('v-16-12', {
  tier1_min_score: 16,
  tier2_min_score: 12,
});

const ROW = {
  id: 42,
  date: '2026-05-01',
  trigger_time_ct: '2026-05-01T19:00:00Z',
  entry_time_ct: '2026-05-01T19:01:00Z',
  option_chain_id: 'SNDK260501C01175000',
  underlying_symbol: 'SNDK',
  option_type: 'C',
  strike: '1175',
  expiry: '2026-05-01',
  dte: 0,
  trigger_vol_to_oi_window: '0.06',
  trigger_vol_to_oi_cum: '0.12',
  trigger_iv: '0.4',
  trigger_delta: '0.2',
  trigger_ask_pct: '0.7',
  trigger_window_size: '250',
  trigger_window_prints: 8,
  entry_price: '0.55',
  open_interest: 1000,
  spot_at_first: '1170',
  alert_seq: 2,
  minutes_since_prev_fire: '320',
  flow_quad: 'call_ask',
  tod: 'PM',
  mode: 'A_intraday_0DTE',
  reload_tagged: true,
  cheap_call_pm_tagged: true,
  burst_ratio_vs_prev: '2.5',
  entry_drop_pct_vs_prev: '-40',
  mkt_tide_ncp: '12.5',
  mkt_tide_npp: '8.2',
  mkt_tide_diff: '4.3',
  mkt_tide_otm_diff: null,
  spx_flow_diff: null,
  spy_etf_diff: null,
  qqq_etf_diff: null,
  zero_dte_diff: null,
  spx_spot_gamma_oi: null,
  spx_spot_gamma_vol: null,
  spx_spot_charm_oi: null,
  spx_spot_vanna_oi: null,
  gex_strike_call_minus_put: null,
  gex_strike_call_ask_minus_bid: null,
  gex_strike_put_ask_minus_bid: null,
  gex_strike_actual_strike: null,
  realized_trail30_10_pct: null,
  realized_hard30m_pct: null,
  realized_tier50_holdeod_pct: null,
  realized_eod_pct: null,
  peak_ceiling_pct: null,
  minutes_to_peak: null,
  inserted_at: '2026-05-01T19:01:05Z',
  enriched_at: null,
  // Score column (migration #126) — SNDK 0DTE call at $0.55 PM is
  // ticker(10) + mode(5) + price(3, ≤$1.00) + tod(0, PM) + opt(2) = 20
  // → Tier 1 (≥18). Ticker stats reflect a "reliable" SNDK row.
  score: 20,
  direction_gated: false,
  // Round-trip score deduct (migration #154 / Phase 2C). Null until the
  // evaluate-round-trip cron has run for the alert; deduct defaults to 0.
  round_trip_net_pct: null,
  round_trip_score_deduct: 0,
  ticker_n_fires: 8147,
  ticker_high_peak_rate: 67.4,
  ticker_ci_lower: 66.4,
  ticker_ci_upper: 68.4,
  ticker_ci_width: 2.0,
  ticker_tier: 'reliable',
  // Phase 3 inversion-quality fields (refit columns on
  // lottery_ticker_stats, populated by Phase 2A's nightly job).
  // Default ROW gets quintile 5 (top performer, +5 bonus) so the
  // baseline `score: 20` keeps qualityAdjustedScore at 25 → tier1
  // under the V2 cutoffs.
  ticker_inversion_blend: '0.42',
  ticker_inversion_quintile: 5,
  ticker_inversion_n_21d: 18,
  ticker_inversion_n_90d: 64,
  // realized_flow_inversion_pct (4th exit policy) — null when not yet
  // enriched, mirroring the other realized_* columns above.
  realized_flow_inversion_pct: null,
  // fire_count comes from the chain-day dedup CTE's window function. It
  // does not touch the score: the fire-count score adjustment was retired
  // on 2026-11-15 (see "the score does not depend on fire count" below).
  fire_count: 5,
  first_fire_time_ct: '2026-05-01T18:55:00Z',
  // Chain-level peak TAKE-IT + its timestamp (spec
  // lottery-no-vanish-2026-05-29.md). The chain is gated on
  // chain_max_takeit so a chain that ever cleared the floor never
  // disappears intraday. Here the latest rep fire's takeit_prob is null
  // but the chain peaked at 0.78 at 18:58 — the row stays visible.
  chain_max_takeit: '0.78',
  peak_takeit_at: '2026-05-01T18:58:00Z',
  // Ticker net flow snapshot at trigger_time_ct (LATERAL on
  // ws_net_flow_per_ticker + history). Used by Flow Match / Flow
  // Inverted badges. Null is the cold-start default.
  fire_time_cum_ncp: '4250.50',
  fire_time_cum_npp: '-1800.75',
};

describe('lottery-finder endpoint', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockGuard.mockResolvedValue(false); // proceed past auth gate
    mockSql.mockResolvedValue([]);
    // Default: empty kept-set (KV up but nothing shown yet) → pure live
    // suppression, exactly as before the monotonic-keep change.
    mockReadKeptTickers.mockResolvedValue([]);
    mockAddKeptTickers.mockResolvedValue(undefined);
    mockLoadLotteryWeights.mockResolvedValue(SEED_LOADED);
  });

  it('returns transformed fires with default date (ET-today) and asOf=null', async () => {
    // Two SQL calls: rows query then COUNT(*) total query.
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      date: string;
      asOf: string | null;
      filters: Record<string, unknown>;
      count: number;
      total: number;
      limit: number;
      fires: Array<Record<string, unknown>>;
    };
    expect(body.count).toBe(1);
    expect(body.total).toBe(1);
    expect(body.limit).toBe(50); // page size default
    expect(body.asOf).toBeNull();
    expect(body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(body.fires[0]).toMatchObject({
      id: 42,
      underlyingSymbol: 'SNDK',
      strike: 1175,
      score: 20,
      scoreTier: 'tier1',
      forecastHighPeakPct: '30-50%',
      // SNDK tier1 has a per-ticker override at 340 (vs tier1 default of 219).
      avgHoldMinutes: 340,
      // Neutral 4-7 bucket per the 2026-05-17 burst-count adjustment.
      fireCount: 5,
      tickerStats: {
        nFires: 8147,
        highPeakRate: 67.4,
        ciLower: 66.4,
        ciUpper: 68.4,
        ciWidth: 2.0,
        tier: 'reliable',
      },
      tags: {
        flowQuad: 'call_ask',
        tod: 'PM',
        mode: 'A_intraday_0DTE',
        reload: true,
        cheapCallPm: true,
        burstRatioVsPrev: 2.5,
        entryDropPctVsPrev: -40,
      },
      entry: {
        price: 0.55,
        openInterest: 1000,
        alertSeq: 2,
      },
    });
    // Ticker net flow snapshot at fire time — LATERAL on
    // ws_net_flow_per_ticker + history. Verified separately because the
    // shape lives under .macro alongside the SPY-wide mktTide fields.
    expect(body.fires[0]!.macro).toMatchObject({
      tickerCumNcpAtFire: 4250.5,
      tickerCumNppAtFire: -1800.75,
    });
  });

  it('surfaces chain peak TAKE-IT (chain_max_takeit / peak_takeit_at) so a chain stays visible on its peak, not its latest fire', async () => {
    // Regression guard for the "alerts disappear intraday" bug
    // (spec lottery-no-vanish-2026-05-29.md). The rep ROW's own
    // takeit_prob is null, but the chain peaked at 0.78 — the mapper
    // must emit that peak so the UI can keep the chain visible + badge it.
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      fires: Array<Record<string, unknown>>;
    };
    expect(body.fires[0]).toMatchObject({
      peakTakeitProb: 0.78,
      peakTakeitAt: '2026-05-01T18:58:00Z',
    });
  });

  it('gates chains on chain_max_takeit (monotonic), never the latest rep fire', async () => {
    // The whole bug was the TAKE-IT floor being applied to the LATEST
    // fire (rn=1). Once a chain re-fired below 0.70 it vanished even
    // though earlier fires cleared the floor. The fix gates on the
    // chain-level MAX, which only grows → a chain that ever qualified
    // can never disappear. Assert the generated SQL reflects that and
    // never reverts to per-representative gating.
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);
    const req = mockRequest({ method: 'GET', query: { minTakeitProb: '0.7' } });
    const res = mockResponse();
    await handler(req, res);

    const allSql = mockSql.mock.calls
      .map((c) => (Array.isArray(c[0]) ? (c[0] as string[]).join('?') : ''))
      .join('\n');
    // Both the rows query and the COUNT(*) total query must gate on the
    // chain-level peak, not the rep row's scalar.
    expect(allSql).toContain('f.chain_max_takeit >=');
    expect(allSql).toContain('chain_max_takeit >=');
    // The old, non-monotonic gates must be gone.
    expect(allSql).not.toContain('f.takeit_prob >=');
    expect(allSql).not.toContain('OR takeit_prob >=');
  });

  // ============================================================
  // MONOTONIC-VISIBILITY INVARIANT (lottery-no-vanish-2026-05-29)
  // ============================================================
  //
  // The vanish bug: each chain collapses to one representative row = the
  // LATEST fire (rn=1), and the TAKE-IT floor was tested on THAT row's
  // takeit_prob. Since the representative changes every re-fire, a chain
  // blinked in/out as its newest fire crossed the floor. The fix gates on
  // chain_max_takeit (MAX over the chain), which only grows → a chain
  // that ever cleared the floor can never disappear.
  //
  // The mock can't enforce a WHERE, so this locks the invariant at the
  // SQL-shape level for EVERY sort branch independently — each is its own
  // query that could regress on its own. If any branch ever reverts to
  // per-representative gating, this fails.
  describe('monotonic visibility invariant', () => {
    it.each(['chronological', 'score', 'peak'] as const)(
      'sort=%s gates the rows query on chain-max TAKE-IT, never the latest fire',
      async (sort) => {
        mockSql
          .mockResolvedValueOnce([ROW])
          .mockResolvedValueOnce([{ total: 1, suppressed: 0 }]);

        const req = mockRequest({
          method: 'GET',
          query: { sort, minTakeitProb: '0.7' },
        });
        const res = mockResponse();
        await handler(req, res);

        // calls[0] is the rows query for the selected sort branch.
        const rowsSql = (
          mockSql.mock.calls[0]![0] as TemplateStringsArray
        ).join('?');
        // The chain-level MAX window must be present and the gate must
        // reference it — not the representative row's scalar.
        expect(rowsSql).toContain('MAX(f.takeit_prob) OVER');
        expect(rowsSql).toContain('f.chain_max_takeit >=');
        expect(rowsSql).not.toContain('f.takeit_prob >=');
      },
    );

    it('the COUNT(*) total query also gates on chain-max (so total matches reachable rows)', async () => {
      mockSql
        .mockResolvedValueOnce([ROW])
        .mockResolvedValueOnce([{ total: 1, suppressed: 0 }]);

      const req = mockRequest({
        method: 'GET',
        query: { minTakeitProb: '0.7' },
      });
      const res = mockResponse();
      await handler(req, res);

      // calls[1] is the COUNT(*) total query.
      const countSql = (mockSql.mock.calls[1]![0] as TemplateStringsArray).join(
        '?',
      );
      expect(countSql).toContain('MAX(takeit_prob) OVER');
      expect(countSql).toContain('chain_max_takeit >=');
      expect(countSql).not.toContain('OR takeit_prob >=');
    });
  });

  it('falls through to null tickerCumNcp/Npp at fire when LATERAL has no rows', async () => {
    // Older fires + tickers not yet in the WS subscription list will
    // produce nulls from the LATERAL aggregate. Mapper must coerce
    // cleanly to null (not NaN).
    const ROW_NO_FLOW = {
      ...ROW,
      fire_time_cum_ncp: null,
      fire_time_cum_npp: null,
    };
    mockSql
      .mockResolvedValueOnce([ROW_NO_FLOW])
      .mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      fires: Array<{ macro: Record<string, unknown> }>;
    };
    expect(body.fires[0]!.macro).toMatchObject({
      tickerCumNcpAtFire: null,
      tickerCumNppAtFire: null,
    });
  });

  it('exposes chain-day fire_count + first_fire_time_ct as fireCount + firstFireTimeCt', async () => {
    // Real-world: TSLA 392.5C fires 315 times across the session; the
    // chain-day CTE (PARTITION BY ticker × strike × type × expiry)
    // collapses to one rep row. fire_count = 315 is the burst size,
    // first_fire_time_ct = 09:35 the burst start, trigger_time_ct =
    // 15:30 the latest fire (also the rep's macro/score basis).
    const ROW_COLLAPSED = {
      ...ROW,
      fire_count: 315,
      first_fire_time_ct: '2026-05-01T14:35:00Z',
      trigger_time_ct: '2026-05-01T20:30:00Z',
    };
    mockSql
      .mockResolvedValueOnce([ROW_COLLAPSED])
      .mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      fires: Array<{
        fireCount: number;
        firstFireTimeCt: string;
        triggerTimeCt: string;
      }>;
    };
    expect(body.fires[0]!.fireCount).toBe(315);
    expect(body.fires[0]!.firstFireTimeCt).toBe('2026-05-01T14:35:00Z');
    expect(body.fires[0]!.triggerTimeCt).toBe('2026-05-01T20:30:00Z');
  });

  it('reports tickerStats=null when ticker_n_fires is missing (no JOIN match)', async () => {
    const ROW_NO_STATS = {
      ...ROW,
      ticker_n_fires: null,
      ticker_high_peak_rate: null,
      ticker_ci_lower: null,
      ticker_ci_upper: null,
      ticker_ci_width: null,
      ticker_tier: null,
    };
    mockSql
      .mockResolvedValueOnce([ROW_NO_STATS])
      .mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { fires: Array<{ tickerStats: unknown }> };
    expect(body.fires[0]!.tickerStats).toBeNull();
  });

  it('honors sort=score and echoes it in filters', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', sort: 'score' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.sort).toBe('score');
  });

  it('honors sort=peak and echoes it in filters', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', sort: 'peak' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.sort).toBe('peak');
  });

  it('honors minScore=18 — High Conviction filter binds the floor on both queries', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', minScore: '18' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.minScore).toBe(18);
    // Both the rows query and the COUNT query must include the 18
    // threshold so the page total stays accurate when the filter is
    // on. Each tagged-template call is `(strings, ...values)`, so the
    // 18 lives among the bound values.
    const rowsCall = mockSql.mock.calls[0] as unknown[];
    const countCall = mockSql.mock.calls[1] as unknown[];
    expect(rowsCall.slice(1)).toContain(18);
    expect(countCall.slice(1)).toContain(18);
  });

  // ============================================================
  // FIX C — minScore gates on the DISPLAYED qas, not raw `score`
  // ============================================================
  //
  // The badge's tier comes from qualityAdjustedScore = GREATEST(0, score)
  // + inversion bonus (no round-trip deduct, no gamma, no fire count). The
  // minScore filter must gate on THAT qas value, not the raw `score` column,
  // so the conviction chip hides exactly the rows whose badge is below the
  // floor. The qas is computed IN SQL (identical expression in rows + count
  // queries) so pagination/total stay coherent.
  it('FIX C: minScore gates on the qas SQL expression (GREATEST(0, score) + inversion CASE), not raw f.score', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', minScore: '13' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const rowsSql = (mockSql.mock.calls[0]![0] as TemplateStringsArray).join(
      '?',
    );
    const countSql = (mockSql.mock.calls[1]![0] as TemplateStringsArray).join(
      '?',
    );
    // The qas expression text is spliced (via db.unsafe) into BOTH queries.
    // Rows query uses the `f.`-prefixed columns; count query uses `ranked.`.
    // expectedQasSql is the one expression the chip strip and the detector's
    // tier monitor are held to as well (lottery-qas-sql.ts).
    expect(squashSql(rowsSql)).toContain(expectedQasSql('f.'));
    expect(squashSql(countSql)).toContain(expectedQasSql('ranked.'));
    expect(rowsSql).toContain(
      'CASE s.inversion_quintile WHEN 1 THEN -5 WHEN 2 THEN -2 WHEN 3 THEN 0 WHEN 4 THEN 3 WHEN 5 THEN 5 ELSE 0 END',
    );
    // The retired fire-count term is gone from both queries: neither selects
    // nor adds the column.
    expect(rowsSql).not.toContain('fire_count_score_adjustment');
    expect(countSql).not.toContain('fire_count_score_adjustment');
    // The round-trip deduct is left out of the tier, so the count query no
    // longer carries the column at all (the rows query keeps it for the pill,
    // so only the count query is asserted here).
    expect(countSql).not.toContain('round_trip_score_deduct');
    // The OLD raw-score predicate must be GONE from both queries.
    expect(rowsSql).not.toContain('f.score >= ?');
    expect(countSql).not.toContain('OR score >= ?');
    // The floor value still binds on both so pagination stays accurate.
    expect((mockSql.mock.calls[0] as unknown[]).slice(1)).toContain(13);
    expect((mockSql.mock.calls[1] as unknown[]).slice(1)).toContain(13);
  });

  it('FIX C: a row that passes raw-score but whose qas is below the floor is excluded (qas < score for Q1)', async () => {
    // Q1 ticker: bonus = -5. ROW raw score = 20 → qas = 20 - 5 = 15. With
    // minScore=18 the row PASSES on raw score (20 >= 18) but FAILS on qas
    // (15 < 18). The SQL (not the mock) does the dropping; here we prove the
    // tier the handler derives reflects the qas, and that the displayed qas
    // is what a minScore=18 gate would compare against. tierFromQas with the
    // seed's cutoffs gives tier1 at qas>=13, so qas=15 is still tier1 — but the POINT is the
    // qas (15) is what the floor compares to, NOT raw 20.
    const ROW_Q1 = { ...ROW, score: 20, ticker_inversion_quintile: 1 };
    mockSql
      .mockResolvedValueOnce([ROW_Q1])
      .mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as {
      fires: Array<{
        score: number;
        qualityAdjustedScore: number;
        inversionQuintile: number | null;
      }>;
    };
    // Displayed qas = score(20) + Q1 bonus(-5) = 15 — the value the minScore
    // gate now compares against (vs the raw 20 it used pre-Fix-C).
    expect(body.fires[0]).toMatchObject({
      score: 20,
      qualityAdjustedScore: 15,
      inversionQuintile: 1,
    });
  });

  it('FIX C: a row below raw-score but whose qas clears the floor would be admitted (qas > score for Q5)', async () => {
    // Q5 ticker: bonus = +5. score = 9 → qas = 9 + 5 = 14. Pre-Fix-C a
    // minScore=12 gate on raw score (9 < 12) would have DROPPED this row;
    // post-Fix-C the gate sees qas = 14 >= 12 and ADMITS it. We assert the
    // emitted qas the gate compares against.
    const ROW_Q5_LOW_RAW = { ...ROW, score: 9, ticker_inversion_quintile: 5 };
    mockSql
      .mockResolvedValueOnce([ROW_Q5_LOW_RAW])
      .mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as {
      fires: Array<{ score: number; qualityAdjustedScore: number }>;
    };
    expect(body.fires[0]).toMatchObject({
      score: 9,
      qualityAdjustedScore: 14,
    });
  });

  // ============================================================
  // minTier — the feed's floor and tiers follow the ACTIVE weights version
  // ============================================================
  //
  // The cutoffs belong to a weights version (`feed_cutoffs`), so `minTier`
  // names a tier and the endpoint binds that tier's cutoff from the active
  // version, and the row tiers come from the same cutoffs. The loader is
  // mocked at its module boundary (see the top of the file).
  describe('minTier and the active version feed cutoffs', () => {
    // Inversion quintile 3 carries a zero bonus, so qas equals the score.
    const rowAt = (id: number, score: number) => ({
      ...ROW,
      id,
      score,
      ticker_inversion_quintile: 3,
    });
    // The values bound into one query call (the tagged template's `...values`).
    const bound = (call: number): unknown[] =>
      (mockSql.mock.calls[call] as unknown[]).slice(1);
    const timesBound = (call: number, value: number): number =>
      bound(call).filter((v) => v === value).length;

    it.each([
      ['tier1', 16, 13],
      ['tier2', 12, 10],
    ] as const)(
      "minTier=%s gates on the active version's cutoff (%i), not the seed's (%i)",
      async (minTier, cutoff, seedCutoff) => {
        mockLoadLotteryWeights.mockResolvedValue(VERSION_16_12);
        mockSql
          .mockResolvedValueOnce([ROW])
          .mockResolvedValueOnce([{ total: 1 }]);

        const res = mockResponse();
        await handler(
          mockRequest({
            method: 'GET',
            query: { date: '2026-05-01', minTier },
          }),
          res,
        );

        expect(res._status).toBe(200);
        // Rows query (call 0) and count query (call 1): the cutoff binds
        // twice each, the IS NULL probe and the comparison.
        for (const call of [0, 1]) {
          expect(timesBound(call, cutoff)).toBe(2);
          expect(bound(call)).not.toContain(seedCutoff);
        }
        // It gates on the qas expression, as minScore does (Fix C).
        expect((mockSql.mock.calls[0]![0] as string[]).join('?')).toContain(
          'GREATEST(0, COALESCE(f.score, 0)',
        );
        // The request is echoed, as minScore is.
        const body = res._json as { filters: Record<string, unknown> };
        expect(body.filters.minTier).toBe(minTier);
        expect(body.filters.minScore).toBeUndefined();
      },
    );

    it('minScore still gates on the number it was given, whatever the active cutoffs are', async () => {
      mockLoadLotteryWeights.mockResolvedValue(VERSION_16_12);
      mockSql
        .mockResolvedValueOnce([ROW])
        .mockResolvedValueOnce([{ total: 1 }]);

      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: { date: '2026-05-01', minScore: '14' },
        }),
        res,
      );

      expect(res._status).toBe(200);
      for (const call of [0, 1]) {
        expect(timesBound(call, 14)).toBe(2);
        expect(bound(call)).not.toContain(16);
        expect(bound(call)).not.toContain(12);
      }
      const body = res._json as { filters: Record<string, unknown> };
      expect(body.filters.minScore).toBe(14);
      expect(body.filters.minTier).toBeUndefined();
    });

    it('sets no floor when neither minTier nor minScore is sent', async () => {
      mockLoadLotteryWeights.mockResolvedValue(VERSION_16_12);
      mockSql
        .mockResolvedValueOnce([ROW])
        .mockResolvedValueOnce([{ total: 1 }]);

      const res = mockResponse();
      await handler(
        mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
        res,
      );

      expect(res._status).toBe(200);
      for (const call of [0, 1]) {
        expect(bound(call)).not.toContain(16);
        expect(bound(call)).not.toContain(12);
      }
    });

    it('rejects minTier together with minScore as a 400 before any query runs', async () => {
      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: { date: '2026-05-01', minTier: 'tier1', minScore: '13' },
        }),
        res,
      );

      expect(res._status).toBe(400);
      expect(res._json).toEqual({
        error: 'invalid query',
        issues: [
          { path: 'minTier', message: 'minTier and minScore are exclusive' },
        ],
      });
      expect(mockSql).not.toHaveBeenCalled();
    });

    it('rejects an unknown minTier as a 400', async () => {
      const res = mockResponse();
      await handler(
        mockRequest({ method: 'GET', query: { minTier: 'tier3' } }),
        res,
      );

      expect(res._status).toBe(400);
      expect(mockSql).not.toHaveBeenCalled();
    });

    // qas 16 / 15 / 12 / 11 sit on and just under the 16/12 cutoffs; under the
    // seed's 13/10 the same four rows land one tier higher at 15 and at 11.
    it.each([
      [
        'the active 16/12 version',
        VERSION_16_12,
        ['tier1', 'tier2', 'tier2', 'tier3'],
      ],
      [
        'the seed 13/10 version',
        SEED_LOADED,
        ['tier1', 'tier1', 'tier2', 'tier2'],
      ],
    ] as const)(
      'tiers the feed rows and the pinned reignited rows with %s',
      async (_label, loaded, expectedTiers) => {
        mockLoadLotteryWeights.mockResolvedValue(loaded);
        const rows = [rowAt(1, 16), rowAt(2, 15), rowAt(3, 12), rowAt(4, 11)];
        mockSql
          .mockResolvedValueOnce(rows) // rows
          .mockResolvedValueOnce([{ total: 4 }]) // total
          .mockResolvedValueOnce([]) // chainExtras
          .mockResolvedValueOnce([]) // clusterByMinute
          .mockResolvedValueOnce([]) // sbChains
          .mockResolvedValueOnce(rows); // reignitedRows

        const res = mockResponse();
        await handler(
          mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
          res,
        );

        expect(res._status).toBe(200);
        const body = res._json as {
          fires: Array<{ scoreTier: string }>;
          reignitedFires: Array<{ scoreTier: string }>;
        };
        expect(body.fires.map((f) => f.scoreTier)).toEqual(expectedTiers);
        expect(body.reignitedFires.map((f) => f.scoreTier)).toEqual(
          expectedTiers,
        );
      },
    );

    it('keeps a direction-gated row at tier3 whatever its qas clears', async () => {
      mockLoadLotteryWeights.mockResolvedValue(VERSION_16_12);
      mockSql
        .mockResolvedValueOnce([{ ...rowAt(1, 30), direction_gated: true }])
        .mockResolvedValueOnce([{ total: 1 }]);

      const res = mockResponse();
      await handler(
        mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
        res,
      );

      const body = res._json as { fires: Array<{ scoreTier: string }> };
      expect(body.fires[0]!.scoreTier).toBe('tier3');
    });

    it.each([
      [
        'the active version',
        VERSION_16_12,
        { version: 'v-16-12', tier1MinScore: 16, tier2MinScore: 12 },
      ],
      [
        'the seed',
        SEED_LOADED,
        {
          version: SEED_LOTTERY_WEIGHTS_VERSION,
          tier1MinScore: 13,
          tier2MinScore: 10,
        },
      ],
    ] as const)(
      'returns tierCutoffs naming %s, loaded once',
      async (_label, loaded, expected) => {
        mockLoadLotteryWeights.mockResolvedValue(loaded);
        mockSql
          .mockResolvedValueOnce([ROW])
          .mockResolvedValueOnce([{ total: 1 }]);

        const res = mockResponse();
        await handler(
          mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
          res,
        );

        expect(res._status).toBe(200);
        expect((res._json as { tierCutoffs: unknown }).tierCutoffs).toEqual(
          expected,
        );
        expect(mockLoadLotteryWeights).toHaveBeenCalledTimes(1);
      },
    );

    it('still serves the feed on the seed cutoffs when the loader fell back, and adds no alert of its own', async () => {
      // The loader sends its own Sentry error when it falls back (D9), so the
      // endpoint answers from what it was handed and stays quiet.
      mockLoadLotteryWeights.mockResolvedValue(
        loadedWeights({
          fallback: {
            reason: 'active version v-bad fails validation',
            kind: 'error',
          },
        }),
      );
      mockSql
        .mockResolvedValueOnce([rowAt(1, 13)])
        .mockResolvedValueOnce([{ total: 1 }]);

      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          query: { date: '2026-05-01', minTier: 'tier1' },
        }),
        res,
      );

      expect(res._status).toBe(200);
      const body = res._json as {
        tierCutoffs: unknown;
        fires: Array<{ scoreTier: string }>;
      };
      expect(body.tierCutoffs).toEqual({
        version: SEED_LOTTERY_WEIGHTS_VERSION,
        tier1MinScore: 13,
        tier2MinScore: 10,
      });
      expect(body.fires.map((f) => f.scoreTier)).toEqual(['tier1']);
      // minTier=tier1 bound the seed's 13, twice per query.
      for (const call of [0, 1]) {
        expect(timesBound(call, 13)).toBe(2);
      }
      expect(mockCaptureMessage).not.toHaveBeenCalled();
    });

    // The last-good caches hold what each degradable query returned. None of
    // those payloads depends on the qas floor or the tier cutoffs: chainExtras
    // is the per-chain fire history and cadence rank, cluster is distinct-
    // ticker counts, sbChains is Silent Boom chain ids, and reignited is raw
    // rows (tiered after the read, from the cutoffs the request loaded) from a
    // query that leaves minScore out on purpose. So minTier stays out of every
    // key; one in would split a cache four ways for no change in its content.
    it('leaves minTier out of every last-good cache key', async () => {
      mockLoadLotteryWeights.mockResolvedValue(VERSION_16_12);
      mockSql
        .mockResolvedValueOnce([ROW])
        .mockResolvedValueOnce([{ total: 1 }]);

      await handler(
        mockRequest({
          method: 'GET',
          query: { date: '2026-05-01', minTier: 'tier2' },
        }),
        mockResponse(),
      );

      const keys = mockWriteLastGood.mock.calls
        .map((c) => c[0] as string)
        .sort();
      expect(keys).toEqual([
        'lf:lg:chainExtras:v2:2026-05-01',
        'lf:lg:cluster:2026-05-01',
        'lf:lg:reignited:v2:2026-05-01::::::',
        'lf:lg:sbChains:2026-05-01',
      ]);
    });
  });

  it('honors minPremium=100000 — $-floor gates rows + COUNT queries + echoes in filters', async () => {
    // Mirrors the SilentBoom minPremium chip: server-side filter on
    // entry_price * trigger_window_size * 100 (lottery's analog of
    // SB's entry_price * spike_volume * 100). Must bind on BOTH the
    // rows query AND the COUNT query so pagination stays accurate
    // when the filter is on, and the SQL template must reference the
    // correct columns.
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', minPremium: '100000' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.minPremium).toBe(100000);

    // Rows + COUNT both bind the floor.
    const rowsCall = mockSql.mock.calls[0] as unknown[];
    const countCall = mockSql.mock.calls[1] as unknown[];
    expect(rowsCall.slice(1)).toContain(100000);
    expect(countCall.slice(1)).toContain(100000);

    // SQL text references the correct columns (entry_price *
    // trigger_window_size * 100), not the SilentBoom spike_volume
    // shape. Both queries should have the filter inline.
    const rowsSql = (mockSql.mock.calls[0]![0] as TemplateStringsArray).join(
      ' ',
    );
    const countSql = (mockSql.mock.calls[1]![0] as TemplateStringsArray).join(
      ' ',
    );
    expect(rowsSql).toContain('entry_price * f.trigger_window_size * 100');
    expect(countSql).toContain('entry_price * trigger_window_size * 100');
  });

  it('honors minFireCount=8 — burst floor gates rows + COUNT queries + echoes in filters', async () => {
    // Server-side push of the Burst chip. Previously the floor was
    // applied client-side AFTER the page slice arrived, which left
    // pagination inflated and empty pages when most chains had
    // fire_count < floor. Server-side filter must bind on BOTH the
    // rows query (outer WHERE f.rn = 1 AND f.fire_count >= floor) AND
    // the COUNT query (outer WHERE fc >= floor on a ranked CTE) so
    // pagination reflects the post-filter total. The count's shape
    // mirrors the rows shape so a chain qualifying for the displayed
    // feed always shows in the count.
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', minFireCount: '8' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.minFireCount).toBe(8);

    // Rows + COUNT both bind the floor.
    const rowsCall = mockSql.mock.calls[0] as unknown[];
    const countCall = mockSql.mock.calls[1] as unknown[];
    expect(rowsCall.slice(1)).toContain(8);
    expect(countCall.slice(1)).toContain(8);

    // Rows SQL filters fire_count via the outer WHERE (post-CTE).
    // Count SQL uses the ranked-CTE pattern with WHERE rn = 1 + fc
    // filter, mirroring the rows path so a chain in the feed is the
    // same chain counted toward total.
    const rowsSql = (mockSql.mock.calls[0]![0] as TemplateStringsArray).join(
      ' ',
    );
    const countSql = (mockSql.mock.calls[1]![0] as TemplateStringsArray).join(
      ' ',
    );
    expect(rowsSql).toContain('f.fire_count >=');
    expect(countSql).toContain('WITH ranked');
    // Fix A restructure: the count query now reps via an `eligible` CTE
    // (WHERE ranked.rn = 1) and gates the burst floor inside the
    // passes_user_filters expression.
    expect(countSql).toContain('WHERE ranked.rn = 1');
    expect(countSql).toContain('ranked.fc >=');
  });

  it('omits minFireCount from filters echo when not provided', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.minFireCount).toBeNull();
  });

  it('rejects minFireCount below 1 with 400 (Zod min(1))', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', minFireCount: '0' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('honors maxFireCount=12 — burst cap gates rows + COUNT queries + echoes in filters', async () => {
    // Inverse of minFireCount: hides high-fire-count "spam" chains
    // (fire_count <= cap). Server-side so pagination + the COUNT query
    // reflect the post-filter total. Cap must bind on BOTH the rows
    // query (outer WHERE f.fire_count <= cap) AND the COUNT query
    // (outer WHERE fc <= cap on the ranked CTE) so a chain in the feed
    // is the same chain counted toward total.
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', maxFireCount: '12' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.maxFireCount).toBe(12);

    // Rows + COUNT both bind the cap.
    const rowsCall = mockSql.mock.calls[0] as unknown[];
    const countCall = mockSql.mock.calls[1] as unknown[];
    expect(rowsCall.slice(1)).toContain(12);
    expect(countCall.slice(1)).toContain(12);

    const rowsSql = (mockSql.mock.calls[0]![0] as TemplateStringsArray).join(
      ' ',
    );
    const countSql = (mockSql.mock.calls[1]![0] as TemplateStringsArray).join(
      ' ',
    );
    expect(rowsSql).toContain('f.fire_count <=');
    expect(countSql).toContain('fc <=');
  });

  it('omits maxFireCount from filters echo when not provided', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.maxFireCount).toBeNull();
  });

  it('rejects maxFireCount above 1000 with 400 (Zod max(1000))', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', maxFireCount: '1001' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('omits minPremium from filters echo when not provided', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { filters: Record<string, unknown> };
    // Filters echo defaults to null when the query omitted the param.
    expect(body.filters.minPremium).toBeNull();
  });

  it('rejects negative minPremium with 400 (Zod min(0))', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', minPremium: '-1' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('rejects non-numeric minPremium with 400 (Zod coerce.number)', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', minPremium: 'abc' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('does NOT apply quality floors to the reignited query — Hot Right Now is floor-blind', async () => {
    // Reversed by design (spec hot-right-now-floorblind-2026-05-29.md):
    // the "Hot Right Now" reignited payload is FLOOR-BLIND — it ignores
    // the quality floors (TAKE-IT / score / premium / Q1-Q2 quintile) so
    // it surfaces the day's most re-ignited chains by cadence even when
    // the model scored them below the floor (the case that hid SNDK
    // 1670C +1,650%). It still respects structural scoping
    // (ticker/type/mode/tod). This pins that the quality GATES are absent
    // from the reignited query while remaining on the main feed.
    mockSql
      .mockResolvedValueOnce([ROW]) // rows
      .mockResolvedValueOnce([{ total: 1, suppressed: 0 }]) // COUNT
      .mockResolvedValue([]); // chainExtras, mega-cluster, reignited, …

    const req = mockRequest({
      method: 'GET',
      query: {
        date: '2026-05-01',
        minPremium: '100000',
        minTakeitProb: '0.7',
        minScore: '12',
      },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);

    const reignitedCalls = mockSql.mock.calls.filter((call) => {
      const strings = call[0] as TemplateStringsArray | undefined;
      return strings ? strings.join(' ').includes('top_reignited') : false;
    });
    expect(reignitedCalls.length).toBeGreaterThan(0);
    for (const call of reignitedCalls) {
      const sql = (call[0] as TemplateStringsArray).join('?');
      // No quality GATES (columns may still be SELECTed for display).
      expect(sql).not.toContain('chain_max_takeit >=');
      expect(sql).not.toContain('inversion_quintile > 2');
      expect(sql).not.toContain('f.score >=');
      expect(sql).not.toContain('trigger_window_size * 100 >=');
      // And the quality-floor VALUES are not bound to this query.
      const values = (call as unknown[]).slice(1);
      expect(values).not.toContain(100000); // minPremium
      expect(values).not.toContain(0.7); // minTakeitProb
    }

    // Sanity: the MAIN rows query DOES still gate on chain-max (the
    // no-vanish guard must remain intact for the main feed).
    const mainSql = (mockSql.mock.calls[0]![0] as TemplateStringsArray).join(
      '?',
    );
    expect(mainSql).toContain('f.chain_max_takeit >=');
  });

  it('rows query reads cum_ncp/cum_npp from the snapshot column on the row', async () => {
    // Pin the post-LATERAL shape: migration #158 added cum_ncp_at_fire +
    // cum_npp_at_fire columns populated at detect time by
    // api/_lib/ticker-flow-snapshot.ts; the feed now reads them directly
    // and aliases them as fire_time_cum_ncp / fire_time_cum_npp. Spec:
    // docs/superpowers/specs/lottery-silentboom-feed-perf-2026-05-17.md.
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    const sqlText = (mockSql.mock.calls[0]![0] as TemplateStringsArray).join(
      ' ',
    );
    expect(sqlText).toContain('f.cum_ncp_at_fire AS fire_time_cum_ncp');
    expect(sqlText).toContain('f.cum_npp_at_fire AS fire_time_cum_npp');
    // No LATERAL — the per-row sub-aggregation was what made page loads ~30s.
    expect(sqlText).not.toContain('LEFT JOIN LATERAL');
    expect(sqlText).not.toContain('ws_net_flow_per_ticker');
    expect(sqlText).not.toContain('net_flow_per_ticker_history');
  });

  it('rejects sort outside the {chronological|score|peak} enum', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { sort: 'random' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  it('handles DATE column returned as a Date object (neon serverless default)', async () => {
    // Production regression: neon-serverless returns DATE columns as
    // Date objects, not strings. The endpoint was calling
    // `r.date.slice(0, 10)` which threw "r.date.slice is not a
    // function" on every prod request. toIso() at the boundary fixes
    // it; this test pins the behavior so a future "type says string,
    // why am I calling toIso?" cleanup doesn't regress.
    const ROW_WITH_DATE_OBJ = {
      ...ROW,
      date: new Date('2026-05-01T00:00:00.000Z'),
    };
    mockSql
      .mockResolvedValueOnce([ROW_WITH_DATE_OBJ])
      .mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { fires: Array<{ date: string }> };
    expect(body.fires[0]!.date).toBe('2026-05-01');
  });

  it('honors explicit date param + at scrubber cutoff', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-04-21', at: '2026-04-21T18:30:00.000Z' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { date: string; asOf: string | null };
    expect(body.date).toBe('2026-04-21');
    expect(body.asOf).toBe('2026-04-21T18:30:00.000Z');
  });

  it('rejects malformed date (not YYYY-MM-DD)', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { date: '04/21/2026' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(res._json).toMatchObject({ error: 'invalid query' });
  });

  it('rejects malformed at (not ISO datetime with offset)', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { at: '14:30 PM' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
  });

  it('coerces numeric DB strings to numbers and nullable fields to null', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { fires: Array<Record<string, unknown>> };
    const fire = body.fires[0]!;
    expect(typeof fire.strike).toBe('number');
    expect((fire as { trigger: { askPct: unknown } }).trigger.askPct).toBe(0.7);
    // Nullable column → null after coercion (not NaN, not undefined)
    expect(
      (fire as { macro: { spxFlowDiff: unknown } }).macro.spxFlowDiff,
    ).toBeNull();
    expect(
      (fire as { outcomes: { realizedHard30mPct: unknown } }).outcomes
        .realizedHard30mPct,
    ).toBeNull();
  });

  it('rejects malformed ticker query (not 1-8 uppercase letters)', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { ticker: 'sndk' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(res._json).toMatchObject({ error: 'invalid query' });
  });

  it('rejects malformed mode (not in enum)', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { mode: 'C_overnight' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(400);
    expect(res._json).toMatchObject({ error: 'invalid query' });
  });

  it('caps limit at 200', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { limit: '5000' },
    });
    const res = mockResponse();
    await handler(req, res);

    // Schema rejects > 200; the handler returns 400.
    expect(res._status).toBe(400);
  });

  it('paginates via offset + reports hasMore when more pages exist', async () => {
    // Page 2 (offset=50, limit=50) of a 1247-fire day.
    const ROWS = Array.from({ length: 50 }, (_, i) => ({ ...ROW, id: i + 51 }));
    mockSql
      .mockResolvedValueOnce(ROWS)
      .mockResolvedValueOnce([{ total: 1247 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', offset: '50', limit: '50' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      count: number;
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
    };
    expect(body.count).toBe(50);
    expect(body.total).toBe(1247);
    expect(body.limit).toBe(50);
    expect(body.offset).toBe(50);
    expect(body.hasMore).toBe(true); // 50 + 50 < 1247
  });

  it('hasMore=false on the last page', async () => {
    const ROWS = Array.from({ length: 47 }, (_, i) => ({
      ...ROW,
      id: i + 1200,
    }));
    mockSql
      .mockResolvedValueOnce(ROWS)
      .mockResolvedValueOnce([{ total: 1247 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', offset: '1200', limit: '50' },
    });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { hasMore: boolean };
    expect(body.hasMore).toBe(false); // 1200 + 47 == 1247
  });

  it('honors minute param as a 1-minute point-in-time bucket', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({
      method: 'GET',
      query: {
        date: '2026-05-01',
        minute: '2026-05-01T14:35:00.000Z',
      },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { minute: string | null };
    expect(body.minute).toBe('2026-05-01T14:35:00.000Z');
  });

  it('filters by optionType (calls only)', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', optionType: 'C' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.optionType).toBe('C');
  });

  it('filters by tod bucket', async () => {
    mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([{ total: 0 }]);

    const req = mockRequest({
      method: 'GET',
      query: { date: '2026-05-01', tod: 'PM' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as { filters: Record<string, unknown> };
    expect(body.filters.tod).toBe('PM');
  });

  it('rejects invalid optionType', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { optionType: 'X' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  it('rejects invalid tod', async () => {
    const req = mockRequest({
      method: 'GET',
      query: { tod: 'CLOSE' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(400);
  });

  it('reflects filter params back in the response envelope', async () => {
    mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([{ total: 0 }]);

    const req = mockRequest({
      method: 'GET',
      query: {
        ticker: 'SNDK',
        reload: 'true',
        cheapCallPm: 'true',
        mode: 'A_intraday_0DTE',
      },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      filters: Record<string, unknown>;
      count: number;
    };
    expect(body.filters).toMatchObject({
      ticker: 'SNDK',
      reload: true,
      cheapCallPm: true,
      mode: 'A_intraday_0DTE',
    });
    expect(body.count).toBe(0);
  });

  it('honors the guard short-circuit (returns immediately if guard returns true)', async () => {
    mockGuard.mockResolvedValueOnce(true); // guard already responded
    const req = mockRequest({ method: 'GET', query: {} });
    const res = mockResponse();
    await handler(req, res);

    expect(mockSql).not.toHaveBeenCalled();
  });

  it('keeps the tier shown at the fire when a -3 deduct lands (score 7, Q5 stays tier2)', async () => {
    // Seed cutoffs: tier1 ≥ 13, tier2 ≥ 10, else tier3. Default ROW fixture
    // has inversion_quintile=5 (+5 bonus). The deduct is left out of the tier
    // (docs/superpowers/specs/2026-11-17-freeze-tier-at-fire-design.md), so
    // score=7 → qas = 7 + 5 = 12 → tier2, the same tier the row showed before
    // the deduct landed. The deduct still passes through for the pill.
    mockSql
      .mockResolvedValueOnce([
        {
          ...ROW,
          score: 7,
          round_trip_net_pct: '-0.65',
          round_trip_score_deduct: -3,
        },
      ])
      .mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);
    const body = res._json as {
      fires: {
        score: number | null;
        rawScore: number | null;
        roundTripNetPct: number | null;
        roundTripScoreDeduct: number;
        scoreTier: string;
      }[];
    };
    expect(body.fires[0]).toMatchObject({
      score: 7,
      rawScore: 7,
      roundTripNetPct: -0.65,
      roundTripScoreDeduct: -3,
      qualityAdjustedScore: 12,
      scoreTier: 'tier2',
    });
  });

  it('keeps tier1 when a -3 deduct lands on a score of 8 (qas 13)', async () => {
    // Seed cutoffs: tier1 ≥ 13, tier2 ≥ 10. Default ROW Q5 (+5 bonus).
    // score=8 → qas = 8 + 5 = 13 = tier1 (at the cutoff). The -3 deduct
    // would have dropped it to qas 10 = tier2; it no longer enters the tier.
    mockSql
      .mockResolvedValueOnce([
        {
          ...ROW,
          score: 8,
          round_trip_net_pct: '-0.55',
          round_trip_score_deduct: -3,
        },
      ])
      .mockResolvedValueOnce([{ total: 1 }]);
    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);
    const body = res._json as {
      fires: {
        score: number | null;
        scoreTier: string;
        qualityAdjustedScore: number;
        inversionQuintile: number | null;
      }[];
    };
    expect(body.fires[0]).toMatchObject({
      score: 8,
      qualityAdjustedScore: 13,
      inversionQuintile: 5,
      scoreTier: 'tier1',
    });
  });

  it('passes through deduct=0 / round_trip_net_pct=null when cron has not evaluated yet', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);
    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);
    const body = res._json as {
      fires: {
        score: number | null;
        rawScore: number | null;
        roundTripScoreDeduct: number;
        roundTripNetPct: number | null;
      }[];
    };
    expect(body.fires[0]).toMatchObject({
      score: 20,
      rawScore: 20,
      roundTripScoreDeduct: 0,
      roundTripNetPct: null,
    });
  });

  it('floors a negative stored score at 0', async () => {
    // A stored score of -2 (no deduct) is floored to 0 on the displayed
    // `score`; `rawScore` keeps the stored value. qas = 0 + 5 (Q5) = 5 →
    // tier3 under the seed cutoffs (< 10). The floor is on the displayed
    // `score` field, not on `qualityAdjustedScore`.
    mockSql
      .mockResolvedValueOnce([
        {
          ...ROW,
          score: -2,
          round_trip_net_pct: null,
          round_trip_score_deduct: 0,
        },
      ])
      .mockResolvedValueOnce([{ total: 1 }]);
    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);
    const body = res._json as {
      fires: {
        score: number | null;
        rawScore: number | null;
        qualityAdjustedScore: number;
        scoreTier: string;
      }[];
    };
    expect(body.fires[0]).toMatchObject({
      score: 0,
      rawScore: -2,
      qualityAdjustedScore: 5,
      scoreTier: 'tier3',
    });
  });

  it('a NULL-score fire with a deduct keeps a null score and stays tier3', async () => {
    // A fire with no stored score has nothing to floor: `score` and `rawScore`
    // stay null. The qas treats it as 0 (0 + 5 for Q5 = 5), below the tier2
    // cutoff, so tier3. The deduct passes through for the pill but does not
    // enter the qas.
    mockSql
      .mockResolvedValueOnce([
        {
          ...ROW,
          score: null,
          round_trip_net_pct: '-0.70',
          round_trip_score_deduct: -3,
        },
      ])
      .mockResolvedValueOnce([{ total: 1 }]);
    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);
    const body = res._json as {
      fires: {
        score: number | null;
        rawScore: number | null;
        roundTripScoreDeduct: number;
        qualityAdjustedScore: number;
        scoreTier: string;
      }[];
    };
    expect(body.fires[0]).toMatchObject({
      score: null,
      rawScore: null,
      roundTripScoreDeduct: -3,
      qualityAdjustedScore: 5,
      scoreTier: 'tier3',
    });
  });

  it('binds MIN_ALERT_ENTRY_PRICE (0.10) into both rows + count SQL templates', async () => {
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    // The rows CTE + count subquery + chainExtras + mega-cluster
    // query + reignited-rows query all bind 0.1 as the entry-price
    // floor parameter. Neon's tagged-template invocation packs
    // interpolated values as call args after the strings array. The
    // mega-cluster query (added 2026-05-17) raised the count from
    // 3 → 4; the dedicated reignited-rows query (added with this fix
    // so the pinned section survives pagination) raised it to 5.
    const callsWithFloor = mockSql.mock.calls.filter((args) =>
      args.slice(1).some((v) => v === 0.1),
    );
    expect(callsWithFloor).toHaveLength(5);
  });

  // ============================================================
  // Phase 1 of lottery-reignition-ui-2026-05-17 — historicalFires
  // + reignited fields surfaced from the chainExtras parallel query.
  // ============================================================

  it('attaches historicalFires (past fires only) + reignited=true for a chain in the daily top-N', async () => {
    // Latest fire is the row rep; chainExtras returns the full chain
    // history including the latest. The handler slices off the last
    // element so historicalFires carries past fires only — the chart
    // already renders the latest as the purple marker.
    const ROW_MULTI = {
      ...ROW,
      fire_count: 4,
      first_fire_time_ct: '2026-05-01T14:00:00Z',
      trigger_time_ct: '2026-05-01T19:30:00Z',
    };
    const CHAIN_EXTRA = {
      underlying_symbol: 'SNDK',
      strike: '1175',
      option_type: 'C',
      expiry: '2026-05-01',
      fires_json: [
        {
          triggerTimeCt: '2026-05-01T14:00:00Z',
          entryPrice: '0.40',
          spotAtTrigger: '1170.25',
        },
        {
          triggerTimeCt: '2026-05-01T14:10:00Z',
          entryPrice: '0.42',
          spotAtTrigger: '1170.50',
        },
        {
          triggerTimeCt: '2026-05-01T19:00:00Z',
          entryPrice: '0.55',
          spotAtTrigger: '1171.10',
        },
        {
          triggerTimeCt: '2026-05-01T19:30:00Z',
          entryPrice: '0.55',
          spotAtTrigger: '1171.40',
        },
      ],
      reignited: true,
    };
    mockSql
      .mockResolvedValueOnce([ROW_MULTI])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([CHAIN_EXTRA]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      fires: Array<{
        reignited: boolean;
        historicalFires?: Array<{
          triggerTimeCt: string;
          entryPrice: number;
          spotAtTrigger: number | null;
        }>;
      }>;
    };
    expect(body.fires[0]!.reignited).toBe(true);
    // The fixture's fires carry no anchorLegKind (fires from before
    // migration #197), so each past fire reports null.
    expect(body.fires[0]!.historicalFires).toEqual([
      {
        triggerTimeCt: '2026-05-01T14:00:00Z',
        entryPrice: 0.4,
        spotAtTrigger: 1170.25,
        anchorLegKind: null,
      },
      {
        triggerTimeCt: '2026-05-01T14:10:00Z',
        entryPrice: 0.42,
        spotAtTrigger: 1170.5,
        anchorLegKind: null,
      },
      {
        triggerTimeCt: '2026-05-01T19:00:00Z',
        entryPrice: 0.55,
        spotAtTrigger: 1171.1,
        anchorLegKind: null,
      },
    ]);
  });

  it('omits historicalFires entirely for a single-fire chain + sets reignited=false', async () => {
    // Single-fire chain — chainExtras query filters on fire_count > 1,
    // so this chain has no entry in the result set. Handler should
    // emit `reignited: false` (the additive default) and skip the
    // `historicalFires` key entirely to keep the response compact.
    const ROW_SINGLE = { ...ROW, fire_count: 1 };
    mockSql
      .mockResolvedValueOnce([ROW_SINGLE])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([]); // empty chainExtras

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      fires: Array<{ reignited: boolean; historicalFires?: unknown }>;
    };
    expect(body.fires[0]!.reignited).toBe(false);
    expect(body.fires[0]!.historicalFires).toBeUndefined();
  });

  it('sets reignited=false for a multi-fire chain that did not make the daily top-N', async () => {
    // Chain has multiple fires + history populated, but its reignition
    // rank fell outside REIGNITION_TOP_N_PER_DAY — the SQL emits
    // reignited=false. Handler must preserve the flag verbatim.
    const ROW_MULTI = { ...ROW, fire_count: 3 };
    const CHAIN_EXTRA_NOT_TOP_N = {
      underlying_symbol: 'SNDK',
      strike: '1175',
      option_type: 'C',
      expiry: '2026-05-01',
      fires_json: [
        { triggerTimeCt: '2026-05-01T14:00:00Z', entryPrice: '0.40' },
        { triggerTimeCt: '2026-05-01T19:00:00Z', entryPrice: '0.55' },
      ],
      reignited: false,
    };
    mockSql
      .mockResolvedValueOnce([ROW_MULTI])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([CHAIN_EXTRA_NOT_TOP_N]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as {
      fires: Array<{
        reignited: boolean;
        historicalFires?: Array<unknown>;
      }>;
    };
    expect(body.fires[0]!.reignited).toBe(false);
    // Fixture omits spotAtTrigger on each fires_json item — verifies the
    // NULL-tolerant pass-through path for rows inserted before migration #176.
    expect(body.fires[0]!.historicalFires).toEqual([
      {
        triggerTimeCt: '2026-05-01T14:00:00Z',
        entryPrice: 0.4,
        spotAtTrigger: null,
        anchorLegKind: null,
      },
    ]);
  });

  // ============================================================
  // Spread-leg badge fields (spec 2026-10-28-classifier-replacement,
  // "Badge"): each fire's exchange leg kind, plus the row's count of
  // spread-leg fires (k of n) with the shape and legs of the most recent
  // one. k and n come from chainExtras, the same fire set as
  // historicalFires; a single-fire chain (which chainExtras skips) reads
  // its own row.
  // ============================================================

  describe('spread-leg fields', () => {
    const LEGS_726_727 = [
      {
        optionType: 'C',
        strike: 726,
        expiry: '2026-05-01',
        size: 40,
        price: 1.15,
        tradeCode: 'mlet',
      },
      {
        optionType: 'C',
        strike: 727,
        expiry: '2026-05-01',
        size: 40,
        price: 0.7,
        tradeCode: 'mlet',
      },
    ];

    /** A chainExtras row for the default ROW's chain (SNDK 1175C 5/1). */
    function chainExtra(
      kinds: Array<'single' | 'multi_leg' | 'stock_tied' | null>,
      extra: Record<string, unknown>,
    ) {
      return {
        underlying_symbol: 'SNDK',
        strike: '1175',
        option_type: 'C',
        expiry: '2026-05-01',
        fires_json: kinds.map((anchorLegKind, i) => ({
          triggerTimeCt: `2026-05-01T1${i}:00:00Z`,
          entryPrice: '0.50',
          spotAtTrigger: '1170',
          anchorLegKind,
        })),
        fire_count: kinds.length,
        reignited: false,
        ...extra,
      };
    }

    type SpreadBody = {
      fires: Array<{
        anchorLegKind: string | null;
        spreadLeg: {
          fires: number;
          totalFires: number;
          shape: string;
          legs: unknown[];
        } | null;
        historicalFires?: Array<{ anchorLegKind: string | null }>;
      }>;
      reignitedFires: Array<{
        anchorLegKind: string | null;
        spreadLeg: unknown;
      }>;
    };

    async function run(
      rows: unknown[],
      chainExtras: unknown[],
      reignitedRows: unknown[] = [],
    ): Promise<SpreadBody> {
      mockSql
        .mockResolvedValueOnce(rows) // rows
        .mockResolvedValueOnce([{ total: rows.length }]) // total
        .mockResolvedValueOnce(chainExtras) // chainExtras
        .mockResolvedValueOnce([]) // clusterByMinute
        .mockResolvedValueOnce([]) // sbChains
        .mockResolvedValueOnce(reignitedRows); // reignitedRows
      const res = mockResponse();
      await handler(
        mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
        res,
      );
      expect(res._status).toBe(200);
      return res._json as SpreadBody;
    }

    it('mixed chain: counts k = 2 of n = 5 and passes the most recent spread-leg shape and legs through', async () => {
      const row = {
        ...ROW,
        fire_count: 5,
        anchor_leg_kind: 'single',
        spread_shape: null,
        spread_legs: null,
      };
      const body = await run(
        [row],
        [
          chainExtra(['multi_leg', 'single', null, 'multi_leg', 'single'], {
            spread_leg_fires: 2,
            spread_shape: 'vertical',
            spread_legs: LEGS_726_727,
          }),
        ],
      );
      const fire = body.fires[0]!;
      expect(fire.spreadLeg).toEqual({
        fires: 2,
        totalFires: 5,
        shape: 'vertical',
        legs: LEGS_726_727,
      });
      // The row's own (latest) fire.
      expect(fire.anchorLegKind).toBe('single');
      // Past fires only: the latest (5th) is the row itself.
      expect(fire.historicalFires!.map((h) => h.anchorLegKind)).toEqual([
        'multi_leg',
        'single',
        null,
        'multi_leg',
      ]);
    });

    it('all-spread chain: k = n', async () => {
      const row = {
        ...ROW,
        fire_count: 3,
        anchor_leg_kind: 'multi_leg',
        spread_shape: 'vertical',
        spread_legs: LEGS_726_727,
      };
      const body = await run(
        [row],
        [
          chainExtra(['multi_leg', 'multi_leg', 'multi_leg'], {
            spread_leg_fires: 3,
            spread_shape: 'vertical',
            spread_legs: LEGS_726_727,
          }),
        ],
      );
      expect(body.fires[0]!.spreadLeg).toEqual({
        fires: 3,
        totalFires: 3,
        shape: 'vertical',
        legs: LEGS_726_727,
      });
      expect(body.fires[0]!.anchorLegKind).toBe('multi_leg');
    });

    it('chain with no spread-leg fires: spreadLeg null', async () => {
      const row = {
        ...ROW,
        fire_count: 3,
        anchor_leg_kind: 'stock_tied',
        spread_shape: null,
        spread_legs: null,
      };
      const body = await run(
        [row],
        [
          chainExtra(['single', null, 'stock_tied'], {
            spread_leg_fires: 0,
            spread_shape: null,
            spread_legs: null,
          }),
        ],
      );
      expect(body.fires[0]!.spreadLeg).toBeNull();
      expect(body.fires[0]!.anchorLegKind).toBe('stock_tied');
    });

    it('single-fire stock-tied row: no spread count, leg kind from its own columns', async () => {
      const row = {
        ...ROW,
        fire_count: 1,
        anchor_leg_kind: 'stock_tied',
        spread_shape: null,
        spread_legs: null,
      };
      const body = await run([row], []);
      expect(body.fires[0]!.spreadLeg).toBeNull();
      expect(body.fires[0]!.anchorLegKind).toBe('stock_tied');
      expect(body.fires[0]!.historicalFires).toBeUndefined();
    });

    it('single-fire spread-leg row: 1 of 1 from its own columns (chainExtras skips single-fire chains)', async () => {
      const row = {
        ...ROW,
        fire_count: 1,
        anchor_leg_kind: 'multi_leg',
        spread_shape: 'vertical',
        spread_legs: LEGS_726_727,
      };
      const body = await run([row], []);
      expect(body.fires[0]!.spreadLeg).toEqual({
        fires: 1,
        totalFires: 1,
        shape: 'vertical',
        legs: LEGS_726_727,
      });
    });

    it('all-NULL row (no anchor print, or a fire from before migration #197): nulls, no badge data', async () => {
      const row = {
        ...ROW,
        fire_count: 1,
        anchor_leg_kind: null,
        spread_shape: null,
        spread_legs: null,
      };
      const body = await run([row], []);
      expect(body.fires[0]!.spreadLeg).toBeNull();
      expect(body.fires[0]!.anchorLegKind).toBeNull();
    });

    it('row without the new columns at all still maps to nulls', async () => {
      // ROW predates the five columns; a missing key must not turn into a
      // NaN count or an undefined leg kind.
      const body = await run([{ ...ROW, fire_count: 1 }], []);
      expect(body.fires[0]!.spreadLeg).toBeNull();
      expect(body.fires[0]!.anchorLegKind).toBeNull();
    });

    it('multi-fire row whose chainExtras degraded: spreadLeg null rather than a guessed 1 of 1', async () => {
      // chainExtras fell back to [] (a retryable DB error with no
      // last-good). The row's own columns describe only its latest fire,
      // so k of n is unknown: no badge beats a wrong one.
      const row = {
        ...ROW,
        fire_count: 5,
        anchor_leg_kind: 'multi_leg',
        spread_shape: 'vertical',
        spread_legs: LEGS_726_727,
      };
      const body = await run([row], []);
      expect(body.fires[0]!.spreadLeg).toBeNull();
      expect(body.fires[0]!.anchorLegKind).toBe('multi_leg');
    });

    it('pinned reignitedFires carry the same fields', async () => {
      const reignited = {
        ...ROW,
        id: 999,
        fire_count: 3,
        anchor_leg_kind: 'multi_leg',
        spread_shape: 'vertical',
        spread_legs: LEGS_726_727,
      };
      const body = await run(
        [],
        [
          chainExtra(['single', 'multi_leg', 'multi_leg'], {
            spread_leg_fires: 2,
            spread_shape: 'vertical',
            spread_legs: LEGS_726_727,
          }),
        ],
        [reignited],
      );
      expect(body.reignitedFires[0]).toMatchObject({
        anchorLegKind: 'multi_leg',
        spreadLeg: {
          fires: 2,
          totalFires: 3,
          shape: 'vertical',
          legs: LEGS_726_727,
        },
      });
    });

    it('selects the leg columns in the rows and reignitedRows queries', async () => {
      await run([], []);
      const sqlText = (call: number) =>
        (mockSql.mock.calls[call]![0] as string[]).join('?');
      for (const call of [0, 5]) {
        expect(sqlText(call)).toContain('f.anchor_leg_kind');
        expect(sqlText(call)).toContain('f.spread_shape');
        expect(sqlText(call)).toContain('f.spread_legs');
      }
    });

    it('keys the chainExtras and reignitedRows last-good caches on the v2 row shape', async () => {
      // Both cached payloads gained columns. A pre-deploy entry has none
      // of them, so the keys moved to v2: an old entry is never served.
      await run([], []);
      const keys = mockWriteLastGood.mock.calls.map((c) => c[0] as string);
      expect(keys).toContain('lf:lg:chainExtras:v2:2026-05-01');
      expect(keys).toContain('lf:lg:reignited:v2:2026-05-01::::::');
      expect(keys).not.toContain('lf:lg:chainExtras:2026-05-01');
    });

    // The k count and "most recent spread-leg fire" pick happen in SQL, so
    // run the chainExtras text the handler sends against real Postgres
    // (pglite). Only the columns that query reads are created.
    describe('chainExtras SQL on Postgres (pglite)', () => {
      let pg: PGlite;

      beforeAll(async () => {
        pg = await PGlite.create();
        await pg.query(`
          CREATE TABLE lottery_finder_fires (
            id BIGSERIAL PRIMARY KEY,
            date DATE NOT NULL,
            underlying_symbol TEXT NOT NULL,
            strike NUMERIC NOT NULL,
            option_type TEXT NOT NULL,
            expiry DATE NOT NULL,
            trigger_time_ct TIMESTAMPTZ NOT NULL,
            entry_price NUMERIC NOT NULL,
            spot_at_trigger NUMERIC,
            anchor_leg_kind TEXT,
            spread_shape TEXT,
            spread_legs JSONB
          )
        `);
      });

      afterAll(async () => {
        await pg.close();
      });

      /** Insert one fire at 2026-05-01 <hhmm> UTC. */
      async function fire(
        symbol: string,
        strike: number,
        hhmm: string,
        kind: string | null,
        shape: string | null = null,
        legs: unknown = null,
      ): Promise<void> {
        await pg.query(
          `INSERT INTO lottery_finder_fires
             (date, underlying_symbol, strike, option_type, expiry,
              trigger_time_ct, entry_price, spot_at_trigger,
              anchor_leg_kind, spread_shape, spread_legs)
           VALUES ('2026-05-01', $1, $2, 'C', '2026-05-01',
                   $3, 0.5, 100, $4, $5, $6)`,
          [
            symbol,
            strike,
            `2026-05-01T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00Z`,
            kind,
            shape,
            legs == null ? null : JSON.stringify(legs),
          ],
        );
      }

      it('counts spread-leg fires and takes the shape and legs of the most recent one', async () => {
        const OLDER_LEGS = [{ ...LEGS_726_727[0], strike: 720 }];
        // SNDK 1175: five fires, two of them spread legs. The older
        // spread-leg fire has a different shape, so picking it would show.
        await fire('SNDK', 1175, '1400', 'multi_leg', 'unpaired', OLDER_LEGS);
        await fire('SNDK', 1175, '1410', 'single');
        await fire('SNDK', 1175, '1420', null);
        await fire('SNDK', 1175, '1430', 'multi_leg', 'vertical', LEGS_726_727);
        await fire('SNDK', 1175, '1440', 'single');
        // AAPL 200: three fires, none a spread leg.
        await fire('AAPL', 200, '1500', 'stock_tied');
        await fire('AAPL', 200, '1510', 'single');
        await fire('AAPL', 200, '1520', null);
        // TSLA 300: a single fire, which chainExtras leaves out.
        await fire('TSLA', 300, '1600', 'multi_leg', 'vertical', LEGS_726_727);

        mockSql.mockResolvedValueOnce([]).mockResolvedValueOnce([{ total: 0 }]);
        await handler(
          mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
          mockResponse(),
        );
        const [strings, ...values] = mockSql.mock.calls[2] as [
          string[],
          ...unknown[],
        ];
        const text = strings.reduce((acc, part, i) => `${acc}$${i}${part}`);
        const { rows } = await pg.query<{
          underlying_symbol: string;
          fire_count: number;
          spread_leg_fires: number;
          spread_shape: string | null;
          spread_legs: unknown;
          fires_json: Array<{ anchorLegKind: string | null }>;
        }>(text, values);

        const bySymbol = new Map(rows.map((r) => [r.underlying_symbol, r]));
        expect([...bySymbol.keys()].sort()).toEqual(['AAPL', 'SNDK']);

        const sndk = bySymbol.get('SNDK')!;
        expect(sndk.fire_count).toBe(5);
        expect(sndk.spread_leg_fires).toBe(2);
        expect(sndk.spread_shape).toBe('vertical');
        expect(sndk.spread_legs).toEqual(LEGS_726_727);
        expect(sndk.fires_json.map((f) => f.anchorLegKind)).toEqual([
          'multi_leg',
          'single',
          null,
          'multi_leg',
          'single',
        ]);

        const aapl = bySymbol.get('AAPL')!;
        expect(aapl.fire_count).toBe(3);
        expect(aapl.spread_leg_fires).toBe(0);
        expect(aapl.spread_shape).toBeNull();
        expect(aapl.spread_legs).toBeNull();
      });
    });
  });

  it('surfaces reignitedFires from the dedicated parallel query, independent of pagination', async () => {
    // Bug fix for the "Hot Right Now" section: the pinned reignited
    // rows must ride alongside the page slice — when a reignited chain
    // sorts into page 2, the box still has to render on page 1. Tests
    // the 6th parallel query (reignitedRows) by feeding a payload
    // through it while the main rows + chainExtras stay empty. Mock
    // order: rows, total, chainExtras, clusterByMinute, sbChains,
    // reignitedRows.
    const REIGNITED_ROW = {
      ...ROW,
      id: 999,
      underlying_symbol: 'SNDK',
      strike: '1410',
      trigger_time_ct: '2026-05-15T15:38:00Z',
      fire_count: 15,
    };
    mockSql
      .mockResolvedValueOnce([]) // rows (page slice, empty)
      .mockResolvedValueOnce([{ total: 0 }]) // total
      .mockResolvedValueOnce([]) // chainExtras
      .mockResolvedValueOnce([]) // clusterByMinute
      .mockResolvedValueOnce([]) // sbChains
      .mockResolvedValueOnce([REIGNITED_ROW]); // reignitedRows

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-15' } });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const body = res._json as {
      fires: unknown[];
      reignitedFires: Array<{
        id: number;
        underlyingSymbol: string;
        strike: number;
      }>;
    };
    expect(body.fires).toEqual([]);
    expect(body.reignitedFires).toHaveLength(1);
    expect(body.reignitedFires[0]).toMatchObject({
      id: 999,
      underlyingSymbol: 'SNDK',
      strike: 1410,
    });
  });

  it('defaults reignitedFires to [] when the parallel query returns no rows', async () => {
    // Empty reignited result must still serialise as [] in the
    // response, never undefined — the client hook coalesces but the
    // contract is explicit on the server.
    mockSql.mockResolvedValueOnce([ROW]).mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { reignitedFires: unknown[] };
    expect(body.reignitedFires).toEqual([]);
  });

  it('runs no economic_events lookup and sends no hoursToNextMacroEvent (MACRO badge removed 2026-11-14)', async () => {
    // The badge's lift was a weekday effect, and the econ cron stores only
    // today's events, so the per-request lookup (a query after the
    // Promise.all) is gone. The reignited fires come through the same
    // mapper as the page slice.
    mockSql
      .mockResolvedValueOnce([ROW]) // rows
      .mockResolvedValueOnce([{ total: 1 }]) // total
      .mockResolvedValueOnce([]) // chainExtras
      .mockResolvedValueOnce([]) // clusterByMinute
      .mockResolvedValueOnce([]) // sbChains
      .mockResolvedValueOnce([{ ...ROW, id: 999 }]); // reignitedRows
    // Any later query takes the default `[]`.

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
      res,
    );

    expect(res._status).toBe(200);
    const allSql = mockSql.mock.calls
      .map((c) => (Array.isArray(c[0]) ? (c[0] as string[]).join('?') : ''))
      .join('\n');
    expect(allSql).not.toContain('economic_events');
    const body = res._json as { fires: unknown[]; reignitedFires: unknown[] };
    expect(body.fires).toHaveLength(1);
    expect(body.reignitedFires).toHaveLength(1);
    // The whole payload, so a nested spot is covered too.
    expect(JSON.stringify(res._json)).not.toContain('hoursToNextMacroEvent');
  });

  it('selects no range_pos_at_trigger and sends no rangePosAtTrigger (NEW HIGH badge removed 2026-11-17)', async () => {
    // The badge was the field's only reader. The column stays in the table
    // for research, but neither the page query nor the pinned reignited
    // query selects it, and the mapper forwards it nowhere. Both mocked rows
    // carry the column anyway, so a mapper that still forwarded it would fail.
    mockSql
      .mockResolvedValueOnce([{ ...ROW, range_pos_at_trigger: '1' }]) // rows
      .mockResolvedValueOnce([{ total: 1 }]) // total
      .mockResolvedValueOnce([]) // chainExtras
      .mockResolvedValueOnce([]) // clusterByMinute
      .mockResolvedValueOnce([]) // sbChains
      .mockResolvedValueOnce([{ ...ROW, id: 999, range_pos_at_trigger: '1' }]); // reignitedRows
    // Any later query takes the default `[]`.

    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
      res,
    );

    expect(res._status).toBe(200);
    const body = res._json as { fires: unknown[]; reignitedFires: unknown[] };
    expect(body.fires).toHaveLength(1);
    expect(body.reignitedFires).toHaveLength(1);
    // The whole payload, so the pinned rows are covered too.
    expect(JSON.stringify(res._json)).not.toContain('rangePosAtTrigger');
    const rowQueries = mockSql.mock.calls.filter((c) =>
      (c[0] as TemplateStringsArray).join('?').includes('f.direction_gated'),
    );
    // At least the page query and the pinned reignited query. An unrelated
    // query that also names f.direction_gated would only add to the set.
    expect(rowQueries.length).toBeGreaterThanOrEqual(2);
    for (const call of rowQueries) {
      expect((call[0] as TemplateStringsArray).join('?')).not.toContain(
        'range_pos_at_trigger',
      );
    }
  });

  it('chainExtras SQL binds the REIGNITION threshold constants (3, 30, 2, 5)', async () => {
    // Pin the locked thresholds into the SQL contract. The handler
    // must pass REIGNITION_MIN_FIRES, REIGNITION_MIN_GAP_MIN,
    // REIGNITION_MIN_POST_GAP_FIRES, and REIGNITION_TOP_N_PER_DAY as
    // parameters into the chainExtras tagged template; changing any
    // of them requires re-tuning against the parquet archive per
    // feedback_tune_before_ship.
    mockSql
      .mockResolvedValueOnce([ROW])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const chainExtrasCall = mockSql.mock.calls[2] as unknown[];
    const boundValues = chainExtrasCall.slice(1);
    expect(boundValues).toContain(3); // REIGNITION_MIN_FIRES
    expect(boundValues).toContain(30); // REIGNITION_MIN_GAP_MIN
    expect(boundValues).toContain(2); // REIGNITION_MIN_POST_GAP_FIRES
    expect(boundValues).toContain(5); // REIGNITION_TOP_N_PER_DAY
  });

  // ============================================================
  // The score does not depend on fire count
  // ============================================================
  //
  // The fire-count score adjustment (-3 / -1 / 0 / +1 / +2 by chain fire count)
  // was retired on 2026-11-15: entering on a re-fire showed no edge over the
  // first fire, and the bucket stored on early fires was the chain-day's FINAL
  // count (spec 2026-11-15-retire-lottery-fire-count-adjustment.md). The
  // fixture below sits where the old ladder moved the tier: score 12 on a
  // quintile-3 ticker (bonus 0) is tier2 (cutoffs 13 / 10), and the ladder
  // took it to tier3 at 1 fire (12 - 3) and to tier1 at 16+ fires (12 + 2 =
  // 14).
  describe('the score does not depend on fire count', () => {
    const rowAtFireCount = (fireCount: number) => ({
      ...ROW,
      score: 12,
      ticker_inversion_quintile: 3,
      gamma_at_trigger: null,
      fire_count: fireCount,
    });

    async function feedFire(row: Record<string, unknown>) {
      mockSql
        .mockResolvedValueOnce([row])
        .mockResolvedValueOnce([{ total: 1 }]);
      const res = mockResponse();
      await handler(
        mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
        res,
      );
      return (res._json as { fires: Record<string, unknown>[] }).fires[0]!;
    }

    it.each([1, 2, 3, 4, 7, 8, 15, 16, 20, 21])(
      'a chain of %i fires scores its raw score: 12, qas 12, tier2',
      async (fireCount) => {
        const fire = await feedFire(rowAtFireCount(fireCount));
        expect(fire).toMatchObject({
          rawScore: 12,
          score: 12,
          qualityAdjustedScore: 12,
          scoreTier: 'tier2',
        });
        // The response no longer carries the adjustment at all.
        expect(fire).not.toHaveProperty('fireCountScoreAdjustment');
      },
    );

    it('the same row at fire count 1 and at fire count 20 gives the same score, qas and tier', async () => {
      const once = await feedFire(rowAtFireCount(1));
      const burst = await feedFire(rowAtFireCount(20));
      for (const key of [
        'rawScore',
        'score',
        'qualityAdjustedScore',
        'scoreTier',
      ]) {
        expect(burst[key]).toEqual(once[key]);
      }
      // fireCount itself is still reported: it is descriptive, not scored.
      expect(once.fireCount).toBe(1);
      expect(burst.fireCount).toBe(20);
    });

    it('ignores a stale fire_count_score_adjustment value on the row', async () => {
      // The SELECT no longer reads the column, so this cannot arrive from the
      // DB; the row carries it only to prove the mapper does not look.
      const fire = await feedFire({
        ...rowAtFireCount(1),
        fire_count_score_adjustment: -3,
      });
      expect(fire).toMatchObject({
        score: 12,
        qualityAdjustedScore: 12,
        scoreTier: 'tier2',
      });
    });

    it('ignores round_trip_score_deduct: a chain that round-tripped keeps its raw score', async () => {
      const fire = await feedFire({
        ...ROW,
        fire_count: 10,
        round_trip_score_deduct: -2,
      });
      // ROW's raw score is 20. The deduct is left out of the score and the
      // tier, and there is no +1 for the 8-15 fire-count bucket either.
      expect(fire).toMatchObject({
        rawScore: 20,
        roundTripScoreDeduct: -2,
        score: 20,
      });
    });
  });

  it('attaches megaCluster + megaClusterSize when this fire is in a ≥12-ticker minute', async () => {
    // The mega-cluster query (4th Promise.all element) returns rows
    // for any minute with >= MEGA_CLUSTER_MIN_DISTINCT_TICKERS distinct
    // tickers firing. When that minute matches the fire's
    // trigger_time_ct (truncated to minute), the handler attaches the
    // flag + size to the row.
    const ROW_AT_CLUSTER_MIN = {
      ...ROW,
      trigger_time_ct: '2026-05-01T19:00:00Z',
    };
    mockSql
      .mockResolvedValueOnce([ROW_AT_CLUSTER_MIN])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([]) // chainExtras empty
      .mockResolvedValueOnce([
        // 2026-05-01T19:00:00 = 14:00 CT
        { minute_bucket_ct: '2026-05-01T19:00:00Z', distinct_tickers: 18 },
      ]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as {
      fires: Array<{ megaCluster: boolean; megaClusterSize?: number }>;
    };
    expect(body.fires[0]!.megaCluster).toBe(true);
    expect(body.fires[0]!.megaClusterSize).toBe(18);
  });

  it('omits megaClusterSize + sets megaCluster=false when the fire-minute is below the cluster threshold', async () => {
    mockSql
      .mockResolvedValueOnce([ROW])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]); // no qualifying mega-cluster minutes

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as {
      fires: Array<{ megaCluster: boolean; megaClusterSize?: number }>;
    };
    expect(body.fires[0]!.megaCluster).toBe(false);
    expect(body.fires[0]!.megaClusterSize).toBeUndefined();
  });

  it('mega-cluster SQL binds MEGA_CLUSTER_MIN_DISTINCT_TICKERS (=12) as the HAVING threshold', async () => {
    mockSql
      .mockResolvedValueOnce([ROW])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    // 4th Promise.all entry is the mega-cluster query.
    const clusterCall = mockSql.mock.calls[3] as unknown[];
    const boundValues = clusterCall.slice(1);
    expect(boundValues).toContain(12);
  });

  it('attaches dualFlag=true when the chain appears in silent_boom_alerts for the date', async () => {
    // 5th Promise.all entry — Silent Boom chain-id Set for the date.
    mockSql
      .mockResolvedValueOnce([ROW])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ option_chain_id: ROW.option_chain_id }]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { fires: Array<{ dualFlag: boolean }> };
    expect(body.fires[0]!.dualFlag).toBe(true);
  });

  it('sets dualFlag=false when the chain is not in silent_boom_alerts', async () => {
    mockSql
      .mockResolvedValueOnce([ROW])
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        // A different chain — should NOT match
        { option_chain_id: 'AAPL260501C00200000' },
      ]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as { fires: Array<{ dualFlag: boolean }> };
    expect(body.fires[0]!.dualFlag).toBe(false);
  });

  it('Fix B: gamma is NO LONGER folded into score even when gamma_at_trigger >= 0.025 (chip still emits +1)', async () => {
    // Fix B (read-time gamma double-count removed): under V2 scoring gamma
    // is already credited via the V2 gamma-quintile weight baked into the
    // stored `score`. The feed used to ALSO add the V1-era flat +1 here,
    // double-counting. Now `score` does NOT include gammaAdj. The
    // `gammaScoreAdjustment` field is STILL emitted as +1 so the HIGH-Γ
    // display chip (gamma-sign indicator) keeps rendering.
    const ROW_HIGH_GAMMA = {
      ...ROW,
      underlying_symbol: 'TSLA',
      gamma_at_trigger: 0.05,
    };
    mockSql
      .mockResolvedValueOnce([ROW_HIGH_GAMMA])
      .mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as {
      fires: Array<{
        score: number | null;
        gammaAtTrigger?: number | null;
        gammaScoreAdjustment?: number;
      }>;
    };
    // rawScore=20 (gamma NOT added) = 20.
    expect(body.fires[0]!.gammaAtTrigger).toBe(0.05);
    // Chip indicator still surfaces +1 (drives the HIGH-Γ badge in LotteryRow).
    expect(body.fires[0]!.gammaScoreAdjustment).toBe(1);
    // Displayed score no longer includes the gamma bonus — dropped by 1 vs
    // the pre-Fix-B value (was 21).
    expect(body.fires[0]!.score).toBe(20);
  });

  it('does NOT emit a gamma chip indicator when ticker is SPY (signal reverses on SPY)', async () => {
    const ROW_SPY = {
      ...ROW,
      underlying_symbol: 'SPY',
      gamma_at_trigger: 0.1, // high gamma, but SPY excluded
    };
    mockSql
      .mockResolvedValueOnce([ROW_SPY])
      .mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as {
      fires: Array<{
        score: number | null;
        gammaAtTrigger?: number | null;
        gammaScoreAdjustment?: number;
      }>;
    };
    expect(body.fires[0]!.gammaAtTrigger).toBe(0.1);
    expect(body.fires[0]!.gammaScoreAdjustment).toBe(0);
    // score stays at rawScore = 20 (gamma never applied).
    expect(body.fires[0]!.score).toBe(20);
  });

  it('emits gammaAtTrigger=null + gammaScoreAdjustment=0 when DB column is NULL (older rows)', async () => {
    const ROW_NULL_GAMMA = {
      ...ROW,
      gamma_at_trigger: null,
    };
    mockSql
      .mockResolvedValueOnce([ROW_NULL_GAMMA])
      .mockResolvedValueOnce([{ total: 1 }]);

    const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
    const res = mockResponse();
    await handler(req, res);

    const body = res._json as {
      fires: Array<{
        gammaAtTrigger?: number | null;
        gammaScoreAdjustment?: number;
      }>;
    };
    expect(body.fires[0]!.gammaAtTrigger).toBeNull();
    expect(body.fires[0]!.gammaScoreAdjustment).toBe(0);
  });

  // ============================================================
  // Phase 3 — inversion-quality filter
  // ============================================================
  //
  // Default behaviour: suppress fires whose ticker is in inversion
  // quintile 1 or 2. `?showAll=true` bypasses the filter. NULL quintile
  // (cold-start tickers without 21-day inversion history) is never
  // filtered. `qualityAdjustedScore` = combined_score + bonus(quintile)
  // and `scoreTier` is derived from it under the V2 cutoffs
  // (Tier 1 >= 13, Tier 2 >= 10).
  describe('inversion-quality filter', () => {
    const rowWithQuintile = (
      id: number,
      ticker: string,
      quintile: number | null,
    ): typeof ROW => ({
      ...ROW,
      id,
      underlying_symbol: ticker,
      option_chain_id: `${ticker}260501C01175000`,
      ticker_inversion_quintile: quintile as never,
    });

    it('applies Q1/Q2 suppression in SQL by default (not post-SELECT JS) and surfaces suppressedCount', async () => {
      // Phase 2 (spec lottery-no-vanish-2026-05-29.md) moved the
      // inversion-quality suppression from a post-SELECT JS filter into
      // the SQL — on BOTH the row queries and the COUNT(*) totals — so
      // `total`/`hasMore` reflect the reachable set and the page counter
      // never implies missing fires. The mock can't enforce a WHERE, so
      // we assert (a) the generated SQL carries the quintile predicate,
      // (b) the handler no longer JS-filters rows (all mocked rows pass
      // through), and (c) suppressedCount comes straight from the count
      // query.
      const rows = [
        rowWithQuintile(1, 'AAA', 1),
        rowWithQuintile(2, 'BBB', 2),
        rowWithQuintile(3, 'CCC', 3),
        rowWithQuintile(4, 'DDD', null),
      ];
      mockSql
        .mockResolvedValueOnce(rows)
        .mockResolvedValueOnce([{ total: 2, suppressed: 2 }]);

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      const allSql = mockSql.mock.calls
        .map((c) => (Array.isArray(c[0]) ? (c[0] as string[]).join('?') : ''))
        .join('\n');
      // Quintile predicate present (row queries + count query).
      expect(allSql).toContain('inversion_quintile > 2');
      expect(allSql).toContain('inversion_quintile IS NULL');
      // No post-SELECT JS filter — every mocked row passes through; the
      // SQL (not the handler) drops Q1/Q2.
      const body = res._json as {
        count: number;
        total: number;
        suppressedCount: number;
        fires: Array<{ underlyingSymbol: string }>;
      };
      expect(body.fires.map((f) => f.underlyingSymbol).sort()).toEqual([
        'AAA',
        'BBB',
        'CCC',
        'DDD',
      ]);
      expect(body.total).toBe(2);
      expect(body.suppressedCount).toBe(2);
    });

    it('combined filters (minPremium AND minScore AND Q1 suppression): count/total/suppressedCount/hasMore stay coherent and all three clauses hit BOTH queries', async () => {
      // The reachable-set invariant under three simultaneously-active
      // filters: minPremium ($-floor), minScore (qas floor), and the
      // default Q1/Q2 inversion suppression. The count query and the rows
      // query MUST gate on the IDENTICAL predicate set so `total` (reachable
      // chains) agrees with the displayed page (`count` == fires.length) and
      // `suppressedCount` accounts for the quality-hidden remainder. The mock
      // can't enforce a WHERE, so we (a) stage the count query's authoritative
      // tuple, (b) stage a page that the SQL would have returned, and (c)
      // assert all three filter literals reached BOTH the rows and count SQL.
      //
      // Scenario: 3 chains pass the structural day filter; minPremium +
      // minScore admit 2 reachable + the count reports 1 quality-suppressed
      // (a Q1 ticker that otherwise matched). The returned page carries the 2
      // reachable rows.
      const reachableRows = [
        rowWithQuintile(1, 'AAA', 5), // Q5, high qas → reachable
        rowWithQuintile(2, 'BBB', 4), // Q4 → reachable
      ];
      mockSql
        .mockResolvedValueOnce(reachableRows) // rows (page)
        .mockResolvedValueOnce([
          { total: 2, suppressed: 1, ever_qualifying: ['AAA', 'BBB'] },
        ]); // count

      const req = mockRequest({
        method: 'GET',
        query: {
          date: '2026-05-01',
          minPremium: '100000',
          minScore: '13',
          // showAll omitted → Q1/Q2 suppression active.
        },
      });
      const res = mockResponse();
      await handler(req, res);

      expect(res._status).toBe(200);

      // ── Response-level coherence ──
      const body = res._json as {
        count: number;
        total: number;
        suppressedCount: number;
        limit: number;
        offset: number;
        hasMore: boolean;
        fires: Array<{ underlyingSymbol: string }>;
      };
      // total (reachable) == returned page length == count: the page IS the
      // reachable set (2 rows), nothing silently dropped/added.
      expect(body.total).toBe(2);
      expect(body.count).toBe(2);
      expect(body.fires).toHaveLength(2);
      expect(body.fires.map((f) => f.underlyingSymbol).sort()).toEqual([
        'AAA',
        'BBB',
      ]);
      // suppressedCount is the matched-but-quality-hidden remainder from the
      // SAME count query — coherent with total (2 reachable + 1 hidden).
      expect(body.suppressedCount).toBe(1);
      // offset(0) + page length(2) == total(2) → no further pages.
      expect(body.hasMore).toBe(false);

      // ── SQL-level coherence: all three filter clauses must reach BOTH the
      //    rows query (call 0) and the count query (call 1) so the displayed
      //    page and `total` can't diverge. ──
      const rowsSql = (mockSql.mock.calls[0]![0] as TemplateStringsArray).join(
        '?',
      );
      const countSql = (mockSql.mock.calls[1]![0] as TemplateStringsArray).join(
        '?',
      );
      for (const sql of [rowsSql, countSql]) {
        // minPremium $-floor (entry_price * window * 100 >= floor).
        expect(sql).toContain('* 100 >=');
        // minScore gates on the qas expression (NOT raw f.score) in both.
        expect(sql).toContain(
          'CASE s.inversion_quintile WHEN 1 THEN -5 WHEN 2 THEN -2 WHEN 3 THEN 0 WHEN 4 THEN 3 WHEN 5 THEN 5 ELSE 0 END',
        );
        // Q1/Q2 suppression predicate present in both.
        expect(sql).toContain('inversion_quintile > 2');
      }
      // minPremium $-floor value reached the params of both queries.
      const rowsParams = (mockSql.mock.calls[0] as unknown[]).slice(1);
      const countParams = (mockSql.mock.calls[1] as unknown[]).slice(1);
      expect(rowsParams).toContain(100000);
      expect(countParams).toContain(100000);
      // minScore floor value reached both.
      expect(rowsParams).toContain(13);
      expect(countParams).toContain(13);
    });

    it('?showAll=true passes the bypass boolean into the SQL', async () => {
      mockSql
        .mockResolvedValueOnce([rowWithQuintile(1, 'AAA', 1)])
        .mockResolvedValueOnce([{ total: 1, suppressed: 0 }]);

      const req = mockRequest({
        method: 'GET',
        query: { date: '2026-05-01', showAll: 'true' },
      });
      const res = mockResponse();
      await handler(req, res);

      // showAll=true is interpolated into the quintile predicate so it
      // short-circuits to TRUE (no suppression). Assert the boolean true
      // reached the SQL params.
      expect(
        mockSql.mock.calls.some((c) =>
          (c as unknown[]).slice(1).includes(true),
        ),
      ).toBe(true);
      const body = res._json as { suppressedCount: number };
      expect(body.suppressedCount).toBe(0);
    });

    it('NULL quintile is never filtered (cold-start protection)', async () => {
      mockSql
        .mockResolvedValueOnce([rowWithQuintile(99, 'NEWT', null)])
        .mockResolvedValueOnce([{ total: 1 }]);

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      const body = res._json as {
        count: number;
        fires: Array<{
          underlyingSymbol: string;
          inversionQuintile: number | null;
        }>;
      };
      expect(body.count).toBe(1);
      expect(body.fires[0]).toMatchObject({
        underlyingSymbol: 'NEWT',
        inversionQuintile: null,
      });
    });

    // ============================================================
    // MONOTONIC Q1/Q2 SUPPRESSION (fix/feed-never-vanish)
    // ============================================================
    //
    // `inversion_quintile` can FLIP mid-day when the detect cron re-runs,
    // so a ticker shown earlier (quintile > 2) could suddenly be suppressed
    // — its chains vanish from the FEED. The fix: a per-day Redis kept-set
    // accumulates every ever-shown ticker, and the suppression predicate
    // (rows + COUNT) also keeps any ticker in that set.

    it('keeps a ticker in the kept-set even after its quintile flips to Q1/Q2 (monotonic) — and the keep term is in BOTH row + count SQL', async () => {
      // FLIP scenario: AAA is now quintile 1 (would be suppressed by the
      // live gate) but it was shown earlier, so it's in the kept-set. The
      // monotonic keep must re-admit it. We assert the kept-tickers ANY()
      // term reached BOTH the row query AND the count query so rows and
      // suppressedCount stay coherent.
      mockReadKeptTickers.mockResolvedValueOnce(['AAA']);
      mockSql
        .mockResolvedValueOnce([rowWithQuintile(1, 'AAA', 1)]) // rows
        .mockResolvedValueOnce([{ total: 1, suppressed: 0 }]); // count

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      // kept-set was read for the request's target date.
      expect(mockReadKeptTickers).toHaveBeenCalledWith('2026-05-01');

      const rowsSql = (mockSql.mock.calls[0]![0] as TemplateStringsArray).join(
        '?',
      );
      const countSql = (mockSql.mock.calls[1]![0] as TemplateStringsArray).join(
        '?',
      );
      // NON-VACUOUS: the monotonic keep is exactly this ANY(...) term.
      // Remove it from the predicate and this assertion fails.
      expect(rowsSql).toContain('= ANY(');
      expect(rowsSql).toContain('::text[]');
      expect(countSql).toContain('= ANY(');
      expect(countSql).toContain('::text[]');

      // The kept-set array reached the SQL params of both queries.
      const rowsParams = (mockSql.mock.calls[0] as unknown[]).slice(1);
      const countParams = (mockSql.mock.calls[1] as unknown[]).slice(1);
      const containsKept = (params: unknown[]): boolean =>
        params.some(
          (p) => Array.isArray(p) && p.length === 1 && p[0] === 'AAA',
        );
      expect(containsKept(rowsParams)).toBe(true);
      expect(containsKept(countParams)).toBe(true);

      // A kept ticker is NOT counted as suppressed (it's re-admitted).
      const body = res._json as { suppressedCount: number };
      expect(body.suppressedCount).toBe(0);
    });

    it('a Q1/Q2 ticker NOT in the kept-set still passes only an empty keep array (live suppression preserved)', async () => {
      // Empty kept-set → the ANY('{}'::text[]) term matches nothing, so the
      // predicate reduces to today's exact live behavior. We can't enforce
      // a WHERE in the mock, but we assert the empty array is what reached
      // the SQL (so nothing is spuriously re-admitted).
      mockReadKeptTickers.mockResolvedValueOnce([]);
      mockSql
        .mockResolvedValueOnce([]) // rows (BBB suppressed by live gate)
        .mockResolvedValueOnce([{ total: 0, suppressed: 1 }]); // count

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      const rowsParams = (mockSql.mock.calls[0] as unknown[]).slice(1);
      const passedEmptyKept = rowsParams.some(
        (p) => Array.isArray(p) && p.length === 0,
      );
      expect(passedEmptyKept).toBe(true);

      const body = res._json as { suppressedCount: number; total: number };
      expect(body.total).toBe(0);
      expect(body.suppressedCount).toBe(1);
    });

    it('accumulates only the SET DIFFERENCE (newly-qualifying) into the kept-set, skipping already-persisted tickers (#1 write-amp fix)', async () => {
      // The accumulation source is the COUNT query's `ever_qualifying` column
      // — array_agg(DISTINCT underlying_symbol) FILTER (WHERE quintile > 2)
      // over the FULL ranked set (no LIMIT). CCC quintile 3 (>2) → qualifies;
      // AAA quintile 1 / NEWT NULL quintile are excluded by the SQL FILTER, so
      // ever_qualifying = ['AAA', 'CCC'] reflects only the live gate.
      //
      // (#1) Write-amplification fix: the handler now INSERTs only the set
      // DIFFERENCE of `ever_qualifying` vs. the kept-set it already read at
      // request start. AAA is ALREADY in the kept-set read (durable, never
      // pruned today) → (b) it must NOT be re-inserted. CCC is qualifying but
      // NOT yet persisted → (a) it IS passed to addKeptTickers. Steady state
      // (everything already persisted) → addKeptTickers is never called.
      mockReadKeptTickers.mockResolvedValueOnce(['AAA']);
      mockSql
        .mockResolvedValueOnce([
          rowWithQuintile(1, 'AAA', 1),
          rowWithQuintile(3, 'CCC', 3),
          rowWithQuintile(9, 'NEWT', null),
        ])
        .mockResolvedValueOnce([
          { total: 3, suppressed: 0, ever_qualifying: ['AAA', 'CCC'] },
        ]);

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      expect(mockAddKeptTickers).toHaveBeenCalledTimes(1);
      const [addDate, addTickers] = mockAddKeptTickers.mock.calls[0]!;
      expect(addDate).toBe('2026-05-01');
      // (a) CCC (newly-qualifying) IS inserted; (b) AAA (already in the
      // kept-set read) is NOT re-inserted — only the set difference is written.
      expect(addTickers).toEqual(['CCC']);
    });

    it('issues ZERO writes in steady state when every qualifying ticker is already in the kept-set (#1 write-amp fix)', async () => {
      // Mid-session steady state: the whole qualifying universe was persisted
      // earlier today, so the kept-set read already contains every ticker in
      // `ever_qualifying`. The set difference is empty → addKeptTickers must
      // not be called at all (no no-op ON CONFLICT churn on the Neon primary).
      mockReadKeptTickers.mockResolvedValueOnce(['AAA', 'CCC']);
      mockSql
        .mockResolvedValueOnce([
          rowWithQuintile(1, 'AAA', 3),
          rowWithQuintile(3, 'CCC', 3),
        ])
        .mockResolvedValueOnce([
          { total: 2, suppressed: 0, ever_qualifying: ['AAA', 'CCC'] },
        ]);

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      expect(mockAddKeptTickers).not.toHaveBeenCalled();
    });

    it('never-vanish: a ticker qualifying (quintile>2) but NOT on the returned page is still accumulated (page-independence)', async () => {
      // THE HEADLINE FIX (#1). The page (rows) shows only AAA — a Q1 ticker
      // re-admitted via the kept-set. ZZZ qualifies live (quintile > 2) but
      // sits past the LIMIT/OFFSET slice, so it is ABSENT from `rows`. The
      // OLD code derived the accumulation set from `rows`, so ZZZ would never
      // be recorded and would vanish on its next quintile flip. The NEW code
      // sources from the COUNT query's page-independent `ever_qualifying`, so
      // ZZZ IS passed to addKeptTickers despite never appearing on the page.
      mockReadKeptTickers.mockResolvedValueOnce(['AAA']);
      mockSql
        .mockResolvedValueOnce([rowWithQuintile(1, 'AAA', 1)]) // page slice
        .mockResolvedValueOnce([
          // page-independent COUNT over the FULL ranked set
          { total: 2, suppressed: 0, ever_qualifying: ['ZZZ'] },
        ]);

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      expect(mockAddKeptTickers).toHaveBeenCalledTimes(1);
      const [, addTickers] = mockAddKeptTickers.mock.calls[0]!;
      // ZZZ is accumulated even though it is NOT in the rendered `rows`.
      expect(addTickers).toEqual(['ZZZ']);
    });

    // ============================================================
    // FIX A — ever_qualifying kept-set is filter-INDEPENDENT
    // ============================================================
    //
    // The never-vanish kept-set must accumulate over the STRUCTURAL day set
    // (rn=1 + the system entry-price floor), NOT the active request's
    // burst/takeit/minScore filters. Otherwise a ticker that qualifies
    // (quintile > 2) but whose chains fall under those user filters is never
    // recorded → it can later flip Q1/Q2 and VANISH (the exact bug the
    // kept-set exists to prevent).
    //
    // The mock can't enforce SQL WHERE semantics, so we lock the invariant at
    // the SQL-shape level: the ever_qualifying array_agg must NOT inherit the
    // minFireCount / maxFireCount / minTakeitProb / qas-minScore predicates —
    // those live in `passes_user_filters`, which only the total/suppressed
    // COUNTs FILTER on. The array_agg FILTERs on inversion_quintile > 2 ONLY.
    it('FIX A: ever_qualifying array_agg is decoupled from burst/takeit/minScore (only quintile>2 filters it)', async () => {
      mockReadKeptTickers.mockResolvedValueOnce([]);
      mockSql
        .mockResolvedValueOnce([rowWithQuintile(1, 'AAA', 3)])
        .mockResolvedValueOnce([
          { total: 1, suppressed: 0, ever_qualifying: ['AAA'] },
        ]);

      const req = mockRequest({
        method: 'GET',
        // All three user filters ACTIVE — they must NOT scope the kept-set.
        query: {
          date: '2026-05-01',
          minFireCount: '8',
          minTakeitProb: '0.7',
          minScore: '12',
        },
      });
      const res = mockResponse();
      await handler(req, res);

      const countSql = (mockSql.mock.calls[1]![0] as TemplateStringsArray).join(
        '?',
      );
      // The user-filter gate is collected into a SEPARATE passes_user_filters
      // boolean that only total/suppressed consume.
      expect(countSql).toContain('passes_user_filters');
      expect(countSql).toContain(
        'COUNT(*) FILTER (WHERE passes_user_filters AND kept)',
      );
      expect(countSql).toContain(
        'COUNT(*) FILTER (WHERE passes_user_filters AND NOT kept)',
      );
      // ever_qualifying aggregates the FULL structural rep set, FILTERed ONLY
      // by quintile > 2 — never by the burst/takeit/minScore predicates.
      expect(countSql).toContain('array_agg(DISTINCT underlying_symbol)');
      expect(countSql).toContain('FILTER (WHERE inversion_quintile > 2)');
      // The array_agg FILTER must NOT carry the user-filter predicates.
      const aggSegment = countSql.slice(
        countSql.indexOf('array_agg(DISTINCT underlying_symbol)'),
      );
      expect(aggSegment).not.toContain('passes_user_filters');
      expect(aggSegment).not.toContain('ranked.fc >=');
      expect(aggSegment).not.toContain('chain_max_takeit >=');
    });

    it('?showAll=true → suppression bypassed, kept-set never read or written', async () => {
      mockSql
        .mockResolvedValueOnce([rowWithQuintile(1, 'AAA', 1)])
        .mockResolvedValueOnce([{ total: 1, suppressed: 0 }]);

      const req = mockRequest({
        method: 'GET',
        query: { date: '2026-05-01', showAll: 'true' },
      });
      const res = mockResponse();
      await handler(req, res);

      // showAll short-circuits the kept-set entirely (no read, no write).
      expect(mockReadKeptTickers).not.toHaveBeenCalled();
      expect(mockAddKeptTickers).not.toHaveBeenCalled();
    });

    it('KV-down (readKeptTickers returns []) → graceful: pure live suppression, no crash', async () => {
      // The helper swallows KV errors and returns [] — the handler treats
      // that identically to "nothing shown yet". No throw, 200, empty keep.
      mockReadKeptTickers.mockResolvedValueOnce([]);
      mockSql
        .mockResolvedValueOnce([rowWithQuintile(3, 'CCC', 3)])
        .mockResolvedValueOnce([{ total: 1, suppressed: 0 }]);

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      expect(res._status).toBe(200);
      const rowsParams = (mockSql.mock.calls[0] as unknown[]).slice(1);
      expect(rowsParams.some((p) => Array.isArray(p) && p.length === 0)).toBe(
        true,
      );
    });

    it('qualityAdjustedScore = score + inversionQualityBonus(quintile)', async () => {
      // score = 8, quintile = 4 (+3) → qas = 11 → tier2 (>= 10, < 13)
      const row = {
        ...ROW,
        score: 8,
        ticker_inversion_quintile: 4,
      };
      mockSql
        .mockResolvedValueOnce([row])
        .mockResolvedValueOnce([{ total: 1 }]);

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      const body = res._json as {
        fires: Array<{
          score: number;
          qualityAdjustedScore: number;
          inversionQuintile: number;
          scoreTier: string;
        }>;
      };
      expect(body.fires[0]).toMatchObject({
        score: 8,
        qualityAdjustedScore: 11,
        inversionQuintile: 4,
        scoreTier: 'tier2',
      });
    });

    it('scoreTier reflects V2 cutoffs: 13→tier1, 10→tier2, 9→tier3', async () => {
      // Use quintile 3 (bonus 0) so qas == score for direct cutoff verification.
      const t1 = { ...ROW, id: 101, score: 13, ticker_inversion_quintile: 3 };
      const t2 = { ...ROW, id: 102, score: 10, ticker_inversion_quintile: 3 };
      const t3 = { ...ROW, id: 103, score: 9, ticker_inversion_quintile: 3 };
      mockSql
        .mockResolvedValueOnce([t1, t2, t3])
        .mockResolvedValueOnce([{ total: 3 }]);

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      const body = res._json as {
        fires: Array<{ id: number; scoreTier: string }>;
      };
      const byId = new Map(body.fires.map((f) => [f.id, f.scoreTier]));
      expect(byId.get(101)).toBe('tier1');
      expect(byId.get(102)).toBe('tier2');
      expect(byId.get(103)).toBe('tier3');
    });

    it('exposes inversionBlend, inversionN21d, inversionN90d on the row', async () => {
      mockSql
        .mockResolvedValueOnce([ROW])
        .mockResolvedValueOnce([{ total: 1 }]);

      const req = mockRequest({ method: 'GET', query: { date: '2026-05-01' } });
      const res = mockResponse();
      await handler(req, res);

      const body = res._json as {
        fires: Array<{
          inversionBlend: number | null;
          inversionN21d: number | null;
          inversionN90d: number | null;
          inversionQuintile: number | null;
        }>;
      };
      expect(body.fires[0]).toMatchObject({
        inversionBlend: 0.42,
        inversionN21d: 18,
        inversionN90d: 64,
        inversionQuintile: 5,
      });
    });
  });

  // ============================================================
  // Suspicious-flow cluster detection (Task 2)
  // ============================================================

  it('stamps suspiciousCluster=true and clusterStrikeCount on rows whose ticker+side clusters', async () => {
    // META call row — option_type must be 'C' to match the cluster mock below.
    const ROW_META: typeof ROW = {
      ...ROW,
      id: 77,
      underlying_symbol: 'META',
      option_type: 'C',
      option_chain_id: 'META260527C00617500',
      strike: '617.5',
      spot_at_first: '613',
    };
    // Re-create the FULL mock sequence the handler expects, in order.
    // Slot order: rows, count, chainExtras, clusterByMinute, sbChains,
    // reignitedRows, clusterCandidates (7th = new slot).
    mockSql
      .mockResolvedValueOnce([ROW_META]) // rows (main page)
      .mockResolvedValueOnce([{ total: 1 }]) // count
      .mockResolvedValueOnce([]) // chainExtras
      .mockResolvedValueOnce([]) // clusterByMinute
      .mockResolvedValueOnce([]) // sbChains
      .mockResolvedValueOnce([]) // reignitedRows
      .mockResolvedValueOnce([
        // 3 cheap OTM ask-side META calls → triggers suspicious cluster
        {
          underlying_symbol: 'META',
          option_type: 'C',
          strike: '617.5',
          dte: 0,
          entry_price: '0.34',
          spot_at_first: '613',
          trigger_ask_pct: '0.74',
        },
        {
          underlying_symbol: 'META',
          option_type: 'C',
          strike: '615',
          dte: 0,
          entry_price: '0.91',
          spot_at_first: '613',
          trigger_ask_pct: '0.75',
        },
        {
          underlying_symbol: 'META',
          option_type: 'C',
          strike: '622.5',
          dte: 0,
          entry_price: '1.25',
          spot_at_first: '613',
          trigger_ask_pct: '0.71',
        },
      ]); // clusterCandidates
    const req = mockRequest({ method: 'GET', query: { date: '2026-05-27' } });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    const fire = (
      res._json as {
        fires: Array<{
          suspiciousCluster: boolean;
          clusterStrikeCount: number;
        }>;
      }
    ).fires[0];
    expect(fire!.suspiciousCluster).toBe(true);
    expect(fire!.clusterStrikeCount).toBe(3);
  });

  it('stamps suspiciousCluster=false and clusterStrikeCount=0 when no cluster for that ticker+side', async () => {
    // SNDK is not in the cluster candidates at all.
    mockSql
      .mockResolvedValueOnce([ROW]) // rows (main page)
      .mockResolvedValueOnce([{ total: 1 }]) // count
      .mockResolvedValueOnce([]) // chainExtras
      .mockResolvedValueOnce([]) // clusterByMinute
      .mockResolvedValueOnce([]) // sbChains
      .mockResolvedValueOnce([]) // reignitedRows
      .mockResolvedValueOnce([]); // clusterCandidates — empty
    const req = mockRequest({ method: 'GET', query: { date: '2026-05-27' } });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    const fire = (
      res._json as {
        fires: Array<{
          suspiciousCluster: boolean;
          clusterStrikeCount: number;
        }>;
      }
    ).fires[0];
    expect(fire!.suspiciousCluster).toBe(false);
    expect(fire!.clusterStrikeCount).toBe(0);
  });
});

describe('degradeOnTimeout', () => {
  beforeEach(() => {
    mockCaptureMessage.mockReset();
    mockReadLastGood.mockReset();
    mockWriteLastGood.mockReset();
    mockWriteLastGood.mockResolvedValue(undefined);
  });

  it('returns fallback + emits Sentry warning when the inner query throws a retryable error', async () => {
    // Pin SENTRY-EMERALD-DESERT-7J behavior: when a nice-to-have query
    // (chainExtras / clusterByMinute / sbChains / reignitedRows) hits
    // a Neon timeout, the helper degrades to a typed empty result so
    // the load-bearing rows + COUNT path can still respond 200. The
    // fallback is emitted as a Sentry warning so we can see degradation
    // rate in production — explicit observability, not a silent
    // `.catch(() => [])`.
    const result = await degradeOnTimeout(
      async () => {
        throw new Error('db attempt timeout');
      },
      [] as { foo: number }[],
      'chainExtras',
      { retries: 0 }, // retries=0 so the test doesn't wait on real-time setTimeout
    );
    expect(result).toEqual([]);
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      expect.stringContaining('chainExtras'),
      expect.objectContaining({
        level: 'warning',
        extra: expect.objectContaining({ context: 'chainExtras' }),
      }),
    );
  });

  it('re-throws when the inner query fails with a non-retryable error', async () => {
    // SQL syntax error / type mismatch is a real bug, not a transient
    // Neon blip — must surface as 500, not get masked by the degradation
    // fallback.
    await expect(
      degradeOnTimeout(
        async () => {
          throw new Error('syntax error at or near "FORM"');
        },
        [] as { foo: number }[],
        'chainExtras',
        { retries: 0 },
      ),
    ).rejects.toThrow(/syntax error/);
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  // ── Last-good cache (fix/feed-never-vanish) ──────────────────────────

  it('overwrites the cache with the fresh result on success and returns it', async () => {
    const fresh = [{ id: 7 }];
    const result = await degradeOnTimeout(
      async () => fresh,
      [] as { id: number }[],
      'chainExtras',
      { retries: 0, timeout: 20_000, cacheKey: 'lf:lg:chainExtras:2026-05-01' },
    );
    expect(result).toBe(fresh);
    expect(mockWriteLastGood).toHaveBeenCalledWith(
      'lf:lg:chainExtras:2026-05-01',
      fresh,
      6 * 3600,
    );
    // SAFETY INVARIANT: last-good is NEVER read on the success path.
    expect(mockReadLastGood).not.toHaveBeenCalled();
  });

  it('ANTI-RESURRECTION: a legit-empty success overwrites cache with [] and never reads last-good', async () => {
    // The core invariant. A query that legitimately returns `[]` (rows
    // genuinely left) RESOLVES successfully — so it must overwrite the
    // cache with `[]` and the read path must be unreachable. If
    // readLastGood were consulted here, a removed row could be resurrected.
    const result = await degradeOnTimeout(
      async () => [] as { id: number }[],
      [{ id: 1 }] as { id: number }[], // distinct fallback to prove [] wins
      'reignitedRows',
      {
        retries: 0,
        timeout: 20_000,
        cacheKey: 'lf:lg:reignited:2026-05-01::::::',
      },
    );
    expect(result).toEqual([]);
    expect(mockWriteLastGood).toHaveBeenCalledWith(
      'lf:lg:reignited:2026-05-01::::::',
      [],
      6 * 3600,
    );
    expect(mockReadLastGood).not.toHaveBeenCalled();
  });

  it('serves the cached last-good value (not fallback) on a retryable timeout when present', async () => {
    const cached = [{ id: 99 }];
    mockReadLastGood.mockResolvedValueOnce(cached);
    const result = await degradeOnTimeout(
      async () => {
        throw new Error('db attempt timeout');
      },
      [] as { id: number }[],
      'chainExtras',
      { retries: 0, timeout: 20_000, cacheKey: 'lf:lg:chainExtras:2026-05-01' },
    );
    // last-good served, NOT the empty fallback.
    expect(result).toBe(cached);
    expect(mockReadLastGood).toHaveBeenCalledWith(
      'lf:lg:chainExtras:2026-05-01',
    );
    // Both the original 'degraded to fallback' warning AND the distinct
    // 'served last-good' message are emitted.
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      expect.stringContaining('degraded to fallback'),
      expect.anything(),
    );
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      expect.stringContaining('served last-good'),
      expect.objectContaining({
        level: 'warning',
        fingerprint: ['lottery-finder', 'served-last-good', 'chainExtras'],
        tags: expect.objectContaining({ degrade_mode: 'served-last-good' }),
      }),
    );
  });

  it('falls back to the typed empty result on a retryable timeout when NO last-good is cached', async () => {
    mockReadLastGood.mockResolvedValueOnce(null);
    const result = await degradeOnTimeout(
      async () => {
        throw new Error('db attempt timeout');
      },
      [] as { id: number }[],
      'sbChains',
      { retries: 0, timeout: 20_000, cacheKey: 'lf:lg:sbChains:2026-05-01' },
    );
    expect(result).toEqual([]);
    expect(mockReadLastGood).toHaveBeenCalledWith('lf:lg:sbChains:2026-05-01');
  });

  it('does not touch the cache on a non-retryable error (rethrows)', async () => {
    await expect(
      degradeOnTimeout(
        async () => {
          throw new Error('syntax error at or near "FORM"');
        },
        [] as { id: number }[],
        'chainExtras',
        {
          retries: 0,
          timeout: 20_000,
          cacheKey: 'lf:lg:chainExtras:2026-05-01',
        },
      ),
    ).rejects.toThrow(/syntax error/);
    expect(mockReadLastGood).not.toHaveBeenCalled();
    expect(mockWriteLastGood).not.toHaveBeenCalled();
  });

  it('does not crash when the KV write throws on success (fire-and-forget)', async () => {
    mockWriteLastGood.mockRejectedValueOnce(new Error('KV unavailable'));
    const fresh = [{ id: 3 }];
    // writeLastGood is called via `void` (fire-and-forget); a rejection
    // must not propagate into the request path.
    const result = await degradeOnTimeout(
      async () => fresh,
      [] as { id: number }[],
      'chainExtras',
      { retries: 0, timeout: 20_000, cacheKey: 'lf:lg:chainExtras:2026-05-01' },
    );
    expect(result).toBe(fresh);
  });

  it('falls back when the KV read throws on a retryable timeout (no crash)', async () => {
    // last-good-cache.readLastGood swallows its own errors and returns
    // null, but assert degradeOnTimeout stays resilient even if it threw.
    mockReadLastGood.mockResolvedValueOnce(null);
    const result = await degradeOnTimeout(
      async () => {
        throw new Error('connection terminated');
      },
      [] as { id: number }[],
      'clusterByMinute',
      { retries: 0, timeout: 20_000, cacheKey: 'lf:lg:cluster:2026-05-01' },
    );
    expect(result).toEqual([]);
  });

  it('returns the fresh result and writes nothing when no cache key is given', async () => {
    const fresh = [1];
    const result = await degradeOnTimeout(
      async () => fresh,
      [] as number[],
      'chainExtras',
      { retries: 0, timeout: 20_000 },
    );
    expect(result).toBe(fresh);
    expect(mockWriteLastGood).not.toHaveBeenCalled();
  });

  it('reports a retryable failure that is not an Error by its string form', async () => {
    // The real classifier is true only for an Error or a TransientDbError, so
    // this stubs it to accept a bare string: the warning's errMessage falls
    // back to String(err) rather than reading `.message` off a string.
    mockIsRetryableDbError.mockReturnValueOnce(true);
    const result = await degradeOnTimeout(
      async () => {
        throw 'socket closed';
      },
      [] as number[],
      'chainExtras',
      { retries: 0, timeout: 20_000 },
    );
    expect(result).toEqual([]);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'lottery-finder: chainExtras degraded to fallback',
      expect.objectContaining({
        extra: { context: 'chainExtras', errMessage: 'socket closed' },
      }),
    );
  });
});

describe('qasExprText', () => {
  it.each([
    ['f.', 'f.'],
    ['ranked.', 'ranked.'],
    ['', ''],
  ] as const)(
    'qualifies the score column with the alias %j',
    (alias, prefix) => {
      const text = qasExprText(alias);
      expect(
        text.startsWith(`(GREATEST(0, COALESCE(${prefix}score, 0)) + `),
      ).toBe(true);
      expect(text.endsWith(')')).toBe(true);
    },
  );

  it('refuses an alias that is not on the whitelist, since the text goes through db.unsafe', () => {
    expect(() => qasExprText('f; DROP TABLE x --' as never)).toThrow(
      'qasExprText: invalid fire alias "f; DROP TABLE x --"',
    );
  });
});

describe('lottery-finder module load', () => {
  afterEach(() => {
    vi.doUnmock('../_lib/constants.js');
    vi.resetModules();
  });

  it('refuses to load when the kept-rows retention is under a day', async () => {
    // The never-vanish diff-skip needs today's kept rows to survive the
    // prune, which holds only while the retention is at least 1 day.
    vi.resetModules();
    vi.doMock('../_lib/constants.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../_lib/constants.js')>()),
      KEPT_RETENTION_DAYS: 0,
    }));

    await expect(import('../lottery-finder.js')).rejects.toThrow(
      'KEPT_RETENTION_DAYS must be >= 1 (got 0)',
    );
  });
});

describe('lottery-finder endpoint: row shapes and failures', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockGuard.mockResolvedValue(false);
    mockSql.mockResolvedValue([]);
    mockReadKeptTickers.mockResolvedValue([]);
    mockAddKeptTickers.mockResolvedValue(undefined);
    mockLoadLotteryWeights.mockResolvedValue(SEED_LOADED);
  });

  // The handler's Promise.all order is a tested invariant: rows, count,
  // chainExtras, clusterByMinute, sbChains, reignitedRows, clusterCandidates.
  interface Slots {
    rows?: unknown[];
    total?: number;
    chainExtras?: unknown[];
    clusterByMinute?: unknown[];
    clusterCandidates?: unknown[];
  }

  // The payload is read loosely: these tests pick fields the shape types do
  // not name.
  interface FeedBody {
    total: number;
    count: number;
    hasMore: boolean;
    suppressedCount: number;
    fires: Array<Record<string, any>>;
  }

  async function getFeed(slots: Slots): Promise<FeedBody> {
    mockSql
      .mockResolvedValueOnce(slots.rows ?? [])
      .mockResolvedValueOnce([
        { total: slots.total ?? slots.rows?.length ?? 0 },
      ])
      .mockResolvedValueOnce(slots.chainExtras ?? [])
      .mockResolvedValueOnce(slots.clusterByMinute ?? [])
      .mockResolvedValueOnce([]) // sbChains
      .mockResolvedValueOnce([]) // reignitedRows
      .mockResolvedValueOnce(slots.clusterCandidates ?? []);
    const res = mockResponse();
    await handler(
      mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
      res,
    );
    expect(res._status).toBe(200);
    return res._json as FeedBody;
  }

  /** A chainExtras row for the default ROW's chain (SNDK 1175C 5/1). */
  function chainExtraRow(extra: Record<string, unknown>) {
    return {
      underlying_symbol: 'SNDK',
      strike: '1175',
      option_type: 'C',
      expiry: '2026-05-01',
      fires_json: [
        { triggerTimeCt: '2026-05-01T14:00:00Z', entryPrice: '0.40' },
        { triggerTimeCt: '2026-05-01T14:10:00Z', entryPrice: '0.42' },
        { triggerTimeCt: '2026-05-01T19:00:00Z', entryPrice: '0.55' },
      ],
      reignited: true,
      ...extra,
    };
  }

  describe('rows', () => {
    it('answers an empty feed with zero counts when every query comes back empty', async () => {
      // No queued responses: every slot resolves [], so the count query has no
      // row to read a total from.
      const res = mockResponse();
      await handler(
        mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
        res,
      );

      expect(res._status).toBe(200);
      const body = res._json as FeedBody;
      expect(body.total).toBe(0);
      expect(body.suppressedCount).toBe(0);
      expect(body.count).toBe(0);
      expect(body.fires).toEqual([]);
      expect(body.hasMore).toBe(false);
    });

    it('carries the optional columns a fire can have', async () => {
      const body = await getFeed({
        rows: [
          {
            ...ROW,
            takeit_prob: '0.62',
            takeit_top_features: { rsi: 0.1, gap: -0.2 },
            takeit_model_version: 'v3',
            spot_at_trigger: '1171.25',
            gex_captured_at: '2026-05-01T18:59:00Z',
            enriched_at: '2026-05-01T21:00:00Z',
          },
        ],
      });

      const fire = body.fires[0]!;
      expect(fire.takeitProb).toBe(0.62);
      expect(fire.takeitTopFeatures).toEqual({ rsi: 0.1, gap: -0.2 });
      expect(fire.takeitModelVersion).toBe('v3');
      expect(fire.entry.spotAtTrigger).toBe(1171.25);
      expect(fire.gex.capturedAt).toBe('2026-05-01T18:59:00Z');
      expect(fire.outcomes.enrichedAt).toBe('2026-05-01T21:00:00Z');
    });

    it('reads null score deduct, ticker stats, peak take-it and inversion columns as their defaults', async () => {
      const body = await getFeed({
        rows: [
          {
            ...ROW,
            round_trip_score_deduct: null,
            ticker_high_peak_rate: null,
            ticker_ci_lower: null,
            ticker_ci_upper: null,
            ticker_ci_width: null,
            ticker_tier: null,
            chain_max_takeit: null,
            peak_takeit_at: null,
            ticker_inversion_blend: null,
            ticker_inversion_n_21d: null,
            ticker_inversion_n_90d: null,
          },
        ],
      });

      const fire = body.fires[0]!;
      expect(fire.roundTripScoreDeduct).toBe(0);
      expect(fire.scoreTier).toBe('tier1');
      expect(fire.tickerStats).toEqual({
        nFires: 8147,
        highPeakRate: 0,
        ciLower: 0,
        ciUpper: 0,
        ciWidth: 0,
        tier: '',
      });
      expect(fire.peakTakeitProb).toBeNull();
      expect(fire.peakTakeitAt).toBeNull();
      expect(fire.inversionBlend).toBeNull();
      expect(fire.inversionN21d).toBeNull();
      expect(fire.inversionN90d).toBeNull();
    });

    it('reads a row with no fire count as a single fire', async () => {
      // `fire_count` is COUNT(*) OVER (...), never null; a row without one
      // must not turn into NaN or a multi-fire chain.
      const body = await getFeed({
        rows: [
          {
            ...ROW,
            fire_count: null as unknown as number,
            anchor_leg_kind: 'multi_leg',
            spread_shape: 'vertical',
            spread_legs: [
              {
                optionType: 'C',
                strike: 726,
                expiry: '2026-05-01',
                size: 40,
                price: 1.2,
                tradeCode: 'mlet',
              },
            ],
          },
        ],
      });

      const fire = body.fires[0]!;
      expect(fire.fireCount).toBe(1);
      // The single-fire path builds the badge from the row's own columns.
      expect(fire.spreadLeg).toMatchObject({ fires: 1, totalFires: 1 });
    });
  });

  describe('chain extras', () => {
    const ROW_MULTI = { ...ROW, fire_count: 3 };

    it('keeps reignited and omits historicalFires when the chain has no fires_json', async () => {
      const body = await getFeed({
        rows: [ROW_MULTI],
        chainExtras: [chainExtraRow({ fires_json: null })],
      });

      const fire = body.fires[0]!;
      expect(fire.reignited).toBe(true);
      expect('historicalFires' in fire).toBe(false);
    });

    it('matches a Date expiry on the row to its chain extras', async () => {
      // Neon returns a DATE column as a Date.
      const body = await getFeed({
        rows: [{ ...ROW_MULTI, expiry: new Date('2026-05-01T00:00:00Z') }],
        chainExtras: [chainExtraRow({})],
      });

      const fire = body.fires[0]!;
      expect(fire.expiry).toBe('2026-05-01');
      expect(fire.reignited).toBe(true);
      expect(fire.historicalFires).toHaveLength(2);
    });

    it('matches a Date expiry on the chain extras to its row', async () => {
      const body = await getFeed({
        rows: [ROW_MULTI],
        chainExtras: [
          chainExtraRow({ expiry: new Date('2026-05-01T00:00:00Z') }),
        ],
      });

      const fire = body.fires[0]!;
      expect(fire.reignited).toBe(true);
      expect(fire.historicalFires).toHaveLength(2);
    });

    it('writes a past fire whose time is not a string as an ISO string', async () => {
      // The SQL emits an ISO string; a number would still become one.
      const epoch = Date.parse('2026-05-01T14:00:00Z') as unknown as string;
      const body = await getFeed({
        rows: [ROW_MULTI],
        chainExtras: [
          chainExtraRow({
            fires_json: [
              { triggerTimeCt: epoch, entryPrice: '0.40' },
              { triggerTimeCt: '2026-05-01T19:00:00Z', entryPrice: '0.55' },
            ],
          }),
        ],
      });

      expect(body.fires[0]!.historicalFires).toEqual([
        {
          triggerTimeCt: '2026-05-01T14:00:00.000Z',
          entryPrice: 0.4,
          spotAtTrigger: null,
          anchorLegKind: null,
        },
      ]);
    });
  });

  describe('mega cluster', () => {
    it('reads a minute bucket the driver returns as a Date', async () => {
      // date_trunc over a timestamptz comes back as a Date.
      const body = await getFeed({
        rows: [ROW],
        clusterByMinute: [
          {
            minute_bucket_ct: new Date('2026-05-01T19:00:00Z'),
            distinct_tickers: 18,
          },
        ],
      });

      expect(body.fires[0]!.megaCluster).toBe(true);
      expect(body.fires[0]!.megaClusterSize).toBe(18);
    });
  });

  describe('suspicious cluster candidates with missing columns', () => {
    const ROW_META = {
      ...ROW,
      id: 77,
      underlying_symbol: 'META',
      option_chain_id: 'META260527C00617500',
      strike: '617.5',
      spot_at_first: '613',
    };
    const candidate = (strike: string, override: Record<string, unknown>) => ({
      underlying_symbol: 'META',
      option_type: 'C',
      strike,
      dte: 0,
      entry_price: '0.50',
      spot_at_first: '613',
      trigger_ask_pct: '0.75',
      ...override,
    });
    const GOOD = [candidate('617.5', {}), candidate('615', {})];
    const WITH_NULLS = [
      candidate('620', { entry_price: null }),
      candidate('625', { spot_at_first: null }),
      candidate('630', { trigger_ask_pct: null }),
    ];

    it('does not count a candidate with no entry price, spot or ask share toward the cluster', async () => {
      // Three real strikes plus three that would qualify but for one null
      // each: only the three real ones count.
      const body = await getFeed({
        rows: [ROW_META],
        clusterCandidates: [...GOOD, candidate('622.5', {}), ...WITH_NULLS],
      });

      expect(body.fires[0]!.suspiciousCluster).toBe(true);
      expect(body.fires[0]!.clusterStrikeCount).toBe(3);
    });

    it('reads those nulls as ineligible: two real strikes and three nulls make no cluster', async () => {
      const body = await getFeed({
        rows: [ROW_META],
        clusterCandidates: [...GOOD, ...WITH_NULLS],
      });

      expect(body.fires[0]!.suspiciousCluster).toBe(false);
      expect(body.fires[0]!.clusterStrikeCount).toBe(0);
    });
  });

  describe('when the rows query rejects', () => {
    it('answers 500, reports the error to Sentry and records a 500', async () => {
      const done = vi.fn();
      vi.mocked(metrics.request).mockReturnValue(done);
      const boom = new Error('relation "lottery_finder_fires" does not exist');
      mockSql.mockRejectedValueOnce(boom);

      const res = mockResponse();
      await handler(
        mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
        res,
      );

      expect(res._status).toBe(500);
      expect(res._json).toEqual({ error: 'Internal error' });
      expect(Sentry.captureException).toHaveBeenCalledWith(boom);
      expect(done).toHaveBeenCalledTimes(1);
      expect(done).toHaveBeenCalledWith({
        status: 500,
        error: 'lottery_finder_error',
      });
    });

    it('answers 503 with Retry-After, no Sentry capture, and records a 503, not a 500', async () => {
      const done = vi.fn();
      vi.mocked(metrics.request).mockReturnValue(done);
      mockSql.mockRejectedValueOnce(new TransientDbError());

      const res = mockResponse();
      await handler(
        mockRequest({ method: 'GET', query: { date: '2026-05-01' } }),
        res,
      );

      expect(res._status).toBe(503);
      expect(res._json).toEqual({
        error: 'temporarily unavailable',
        transient: true,
      });
      expect(res._headers['Retry-After']).toBe('5');
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(done).toHaveBeenCalledTimes(1);
      expect(done).toHaveBeenCalledWith({ status: 503 });
    });
  });
});
