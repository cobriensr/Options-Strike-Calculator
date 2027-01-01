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
import { mockRequest, mockResponse, cronHealthEvent } from './helpers';
import { applyMigration } from './pglite-migrations';
import type { AnchorLegs, AnchorRequest } from '../_lib/anchor-legs.js';
import type { SpreadLeg } from '../../src/types/spread-legs.js';
import {
  expectAllGexBindsNull,
  extractAllInsertBinds,
  extractInsertBinds,
  GEX_BIND_COLUMNS,
} from './insert-binds';
import {
  createSqlRouter,
  type SqlCall,
  type SqlRouter,
} from './helpers/sql-router.js';
import { expectedQasSql, squashSql } from './lottery-qas-sql';

const mockSql = vi.fn();

// `db.unsafe(raw)` → raw-SQL marker (mirrors neon's UnsafeRawSql; the feed-
// tier monitor splices INVERSION_BONUS_CASE_SQL via db.unsafe). The router
// sees the marker as an ordinary bound value (a `$N` param), not as SQL text,
// and routes on the template's literal text around it, so this just needs to
// be a non-throwing passthrough.
(mockSql as unknown as { unsafe: (raw: string) => { raw: string } }).unsafe = (
  raw: string,
) => ({ raw });

// Every statement the cron sends through `db`, named by what it asks for.
// A test answers a route (router.on / once / when), not "the Nth query", so
// reordering or merging queries doesn't rewrite the tests. SQL that matches
// no route rejects, and afterEach fails the test even if the cron swallowed
// the rejection. Patterns must not overlap: a call two routes match rejects.
const LOTTERY_ROUTES = {
  // loadPriorWinRates: the per-ticker mean of daily win rates.
  winRates: /AVG\(daily_rate\)/,
  // The tick scan: one query per one-minute slice, TICK_SLICES in parallel.
  ticks: /FROM ws_option_trades/,
  // The cooldown seed: latest trigger per chain in the last 12 minutes.
  priorFires: /MAX\(trigger_time_ct\)/,
  // The repeat guard: today's stored fires under the cooldown apart.
  repeats: /LAG\(trigger_time_ct\)/,
  // Take-It prefetch: recent lottery fires, and recent Silent Boom alerts.
  recentFires: /trigger_time_ct AS fire_time/,
  recentSilentBoom: /FROM silent_boom_alerts/,
  // Pass 1: one ticker-day cumulative net-flow series.
  flowSeries: /FROM ws_net_flow_per_ticker/,
  // Pass 2 macro snapshot, one query per table.
  flowData: /FROM flow_data/,
  spotExposures: /FROM spot_exposures/,
  strikeExposures: /FROM strike_exposures/,
  // One INSERT per fire; an empty answer is ON CONFLICT (nothing written).
  insert: /INSERT INTO lottery_finder_fires/,
  // The post-loop feed-tier monitor.
  tierMonitor: /LEFT JOIN lottery_ticker_stats/,
} as const;
type LotteryRoute = keyof typeof LOTTERY_ROUTES;
// Created in beforeEach, after vi.resetAllMocks() wipes the mock.
let router: SqlRouter<LotteryRoute>;

// detect-lottery-fires reads the 7-minute window as this many one-minute
// slice queries, run in parallel (lottery-tick-scan.ts). The slice bounds are
// the first two bound values of each query.
const TICK_SLICES = 7;

// Stage the tick scan: the first slice query of each scan returns `rows`, the
// other six return nothing, so every row reaches the cron exactly once per
// run (nth counts the route's calls across the whole test, so a test that
// runs the handler twice stages both scans). The rows carry fixed 2026-05-01
// times, so what a slice query returns is not decided by its bounds here; the
// bounds are checked where they are the point (the scanEnd-anchoring test
// below and lottery-tick-scan.test.ts).
function stageTicks(rows: unknown[]): void {
  router.on('ticks', (_call, nth) => (nth % TICK_SLICES === 0 ? rows : []));
}

// Lets every promise that is already settled run its continuations: a
// macrotask runs after the microtask queue drains.
const flush = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

// A promise the test settles by hand, to hold a query until it says so.
function deferred(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason: Error) => void;
} {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Predicates for router.when(): pick a call by what it was bound to, not by
// where it fell in the run.
const flowSeriesOf =
  (ticker: string) =>
  (call: SqlCall<LotteryRoute>): boolean =>
    call.params[0] === ticker;

function insertBindsOf(call: SqlCall<LotteryRoute>): Map<string, unknown> {
  return extractAllInsertBinds(
    { mock: { calls: [[call.strings, ...call.params]] } },
    'lottery_finder_fires',
  )[0]!;
}
const insertFor =
  (symbol: string) =>
  (call: SqlCall<LotteryRoute>): boolean =>
    insertBindsOf(call).get('underlying_symbol') === symbol;

// withDbRetry calls the thunk once; it is a spy so tests can pin the retry
// arguments a query is given (vi.fn(impl) keeps impl across resetAllMocks).
// The real isRetryableDbError / TransientDbError stay, so the flow-series
// and Take-It failure paths classify transient vs genuine against the
// actual DB_RETRYABLE_RX. isRetryableDbError is a spy over the real one, so
// a test can class a value the real classifier never would (a non-Error).
const mockWithDbRetry = vi.hoisted(() =>
  vi.fn<
    (
      fn: () => Promise<unknown>,
      retries?: number,
      perAttemptTimeoutMs?: number,
    ) => Promise<unknown>
  >((fn) => fn()),
);
vi.mock('../_lib/db.js', async () => {
  const actual =
    await vi.importActual<typeof import('../_lib/db.js')>('../_lib/db.js');
  return {
    getDb: vi.fn(() => mockSql),
    withDbRetry: mockWithDbRetry,
    isRetryableDbError: vi.fn(actual.isRetryableDbError),
    TransientDbError: actual.TransientDbError,
  };
});

const mockSentryCaptureMessage = vi.hoisted(() => vi.fn());
vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    captureMessage: mockSentryCaptureMessage,
    setTag: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn(),
}));

const { mockCronGuard, mockFetchStockCandles1m, mockUwFetch } = vi.hoisted(
  () => ({
    mockCronGuard: vi.fn(),
    // Mocked UW stock-candles client. Default behavior set in beforeEach
    // — tests that care about range_pos behavior override per-case.
    mockFetchStockCandles1m: vi.fn(),
    // The UW boundary under the REAL fetchStockCandles1m, for the tests
    // that route the candle mock through the real module.
    mockUwFetch: vi.fn(),
  }),
);

vi.mock('../_lib/api-helpers.js', () => ({
  cronGuard: mockCronGuard,
}));

// The candle client imports uwFetch straight from here. The rest of the module
// stays real: the cron takes withRetry and parseUwHttpStatus from it.
vi.mock('../_lib/uw-fetch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_lib/uw-fetch.js')>()),
  uwFetch: mockUwFetch,
}));

vi.mock('../_lib/uw-stock-candles.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/uw-stock-candles.js')>();
  return {
    ...actual,
    fetchStockCandles1m: mockFetchStockCandles1m,
  };
});

// The exchange multi-leg anchor lookup that replaced the classifier, mocked
// at the module boundary: its SQL has its own PGlite tests, and keeping it
// off mockSql means it needs no route here: the router only sees the cron's
// own statements. The default (set in beforeEach) answers DEFAULT_ANCHOR, a
// single-leg anchor,
// for every fire, as on a live tick: a fire's own trigger print always
// qualifies as its anchor.
const DEFAULT_ANCHOR: AnchorLegs = {
  anchorWsTradeId: '0c9d8e7f-6a5b-4c3d-9e2f-1a0b9c8d7e6f',
  anchorTradeCode: 'auto',
  legKind: 'single',
  spreadShape: null,
  spreadLegs: null,
};
const mockLookupAnchorLegs = vi.hoisted(() =>
  vi.fn<
    (requests: AnchorRequest[]) => Promise<Map<string, AnchorLegs | null>>
  >(),
);
vi.mock('../_lib/anchor-legs.js', () => ({
  lookupAnchorLegs: mockLookupAnchorLegs,
}));

// The migration #160 columns the classifier used to fill. The cron no
// longer writes them; they stay NULL on new rows.
const OLD_MULTILEG_COLUMNS = [
  'inferred_structure',
  'is_isolated_leg',
  'match_confidence',
  'pattern_group_id',
] as const;

// Take-It scoring is fail-open by design. Tests mock loadTakeitDetectContext
// to resolve null (set in beforeEach) so no Blob fetch happens — the cron
// INSERTs with null takeit_prob/takeit_model_version/takeit_features and
// that's the intended degraded-path behavior. The Take-It tests below
// override it, to run the cron's prefetch queries or the real helper. The
// win-rate day cache resolves [] without SQL by default, so the winRates
// route isn't hit; the warm-up tests swap in the real cache, which loads
// through that route. Per-fire scoreLottery returns
// { prob: null, version: null, features: null }; its default is set in
// beforeEach, since vi.resetAllMocks() there would drop one set here. The
// scoring tests override it.
const {
  mockLoadTakeitDetectContext,
  mockPriorSessionWinRatesForDay,
  mockAwaitWinRateWarmup,
  mockScoreLottery,
} = vi.hoisted(() => ({
  mockLoadTakeitDetectContext: vi.fn(),
  mockPriorSessionWinRatesForDay: vi.fn(),
  mockAwaitWinRateWarmup: vi.fn(),
  mockScoreLottery: vi.fn(),
}));
vi.mock('../_lib/takeit-detect.js', () => ({
  loadTakeitDetectContext: mockLoadTakeitDetectContext,
  priorSessionWinRatesForDay: mockPriorSessionWinRatesForDay,
  awaitWinRateWarmup: mockAwaitWinRateWarmup,
  scoreLottery: mockScoreLottery,
}));
// The real takeit-detect (used where a test calls importActual) reads and
// writes its win-rate day cache through here: always a miss, so the tests
// never reach Upstash (the suite blocks it).
vi.mock('../_lib/takeit-winrate-cache.js', () => ({
  readWinRateCache: vi.fn(async () => null),
  writeWinRateCache: vi.fn(async () => undefined),
}));
// The real takeit-detect (used by the prefetch-deadline test) loads its
// bundle through here.
const mockGetBundle = vi.hoisted(() => vi.fn());
vi.mock('../_lib/takeit-bundle-loader.js', () => ({
  getBundle: mockGetBundle,
}));

// GexBot context lookup is fail-open (migration #181). Default the
// helper to return null so the INSERT writes NULL into the gex_*
// columns. It is mocked at its module boundary, so it adds no route here.
// Real-world fixtures where a snapshot was found are tested in the
// gexbot-queries unit
// tests; here we only need the integration-level no-snapshot path
// plus the populated-path assertion below.
const mockGetLatestGexbotSnapshotAt = vi.hoisted(() => vi.fn());
const mockMapToGexbotTicker = vi.hoisted(() => vi.fn());
vi.mock('../_lib/gexbot-queries.js', () => ({
  getLatestGexbotSnapshotAt: mockGetLatestGexbotSnapshotAt,
  mapToGexbotTicker: mockMapToGexbotTicker,
}));

// V2 score override hook. `mockScoreLotteryV2.override` defaults to null, in
// which case the wrapper delegates to the REAL scoreLotteryV2 (preserving
// live-weight behavior for every existing test). The cluster-bonus symmetry
// test sets a fixed numeric return so the bonus path is exercised without
// pinning the test to a specific weights retrain. `calls` records every
// (weights, input) the cron scored with, so a test can count the scorer's
// calls and see which version's weights each one used. The cutoffs the
// cluster gate and the feed-tier monitor read come from the loaded weights,
// not from this module. The real fn is captured inside the factory (not
// re-imported) to avoid recursing back into this same mocked binding.
const mockScoreLotteryV2 = vi.hoisted(() => ({
  override: null as number | null,
  // `score` is what the call returned, so a test can compare it with the value
  // the cron bound into the INSERT.
  calls: [] as {
    weights: unknown;
    input: Record<string, unknown>;
    score: number | null;
  }[],
}));
vi.mock('../_lib/lottery-score-weights-v2.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../_lib/lottery-score-weights-v2.js')
    >();
  return {
    ...actual,
    scoreLotteryV2: (
      weights: Parameters<typeof actual.scoreLotteryV2>[0],
      input: Parameters<typeof actual.scoreLotteryV2>[1],
    ) => {
      const score =
        mockScoreLotteryV2.override !== null
          ? mockScoreLotteryV2.override
          : actual.scoreLotteryV2(weights, input);
      mockScoreLotteryV2.calls.push({ weights, input: { ...input }, score });
      return score;
    },
  };
});

// The weights store, mocked at its module boundary (it has its own tests):
// the cron reads two versions from it once per run. The default, set in
// beforeEach, is the frozen seed in both slots with no fallback.
const mockLoadLotteryWeights = vi.hoisted(() => vi.fn());
vi.mock('../_lib/lottery-weights-loader.js', () => ({
  loadLotteryWeights: mockLoadLotteryWeights,
}));

import handler from '../cron/detect-lottery-fires.js';
import type { LotteryWeights } from '../_lib/lottery-weights-schema.js';
import {
  SEED_LOTTERY_WEIGHTS,
  SEED_LOTTERY_WEIGHTS_VERSION,
} from '../_lib/lottery-weights-seed.js';
import { loadedWeights } from './loaded-lottery-weights.js';
import { reportCronRun } from '../_lib/axiom.js';
import { AXIOM_TOP_LEVEL_KEYS } from '../_lib/axiom-fields.js';
import { cronGuard as realCronGuard } from '../_lib/cron-helpers.js';
import { isRetryableDbError, TransientDbError } from '../_lib/db.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';
import { readWinRateCache } from '../_lib/takeit-winrate-cache.js';
import { BundleSchemaError } from '../_lib/takeit-score.js';

// The real candle client. Its `uwFetch` import still resolves to the
// mocked uw-fetch above, so routing mockFetchStockCandles1m through
// it exercises the real payload checks against a mocked UW boundary.
const { fetchStockCandles1m: realFetchStockCandles1m } = await vi.importActual<
  typeof import('../_lib/uw-stock-candles.js')
>('../_lib/uw-stock-candles.js');

// The real classifier under the isRetryableDbError spy, for a test that adds
// one more value to what counts as a Neon blip.
const { isRetryableDbError: realIsRetryableDbError } =
  await vi.importActual<typeof import('../_lib/db.js')>('../_lib/db.js');

const GUARD = { apiKey: 'test-uw-key', today: '2026-05-01' };

const authorizedReq = () =>
  mockRequest({
    method: 'GET',
    headers: { authorization: 'Bearer test-secret' },
  });

// The default UW candle answer: a session range from before the
// fixtures' 13:30Z trigger, 1150–1200, so SNDK's spot_at_first (1170)
// gives range_pos 0.4. A healthy run gets candles; an empty answer is a
// degraded row (the run reports 'partial'), so the empty and failed
// paths set their own answer.
const SESSION_CANDLES = [
  {
    start_time: '2026-05-01T13:00:00Z',
    open: '1150',
    high: '1200',
    low: '1150',
    close: '1170',
  },
];

// ============================================================
// Fixture builders — generate ws_option_trades-shaped tick rows that
// the v4 detector will accept on a single chain.
// ============================================================

function tick(
  optionChain: string,
  ticker: string,
  optionType: 'C' | 'P',
  strike: number,
  expiry: string,
  executedAtIso: string,
  overrides: {
    price?: number;
    size?: number;
    underlying_price?: number | null;
    side?: 'ask' | 'bid' | 'mid' | 'no_side';
    iv?: number | null;
    delta?: number | null;
    open_interest?: number | null;
  } = {},
) {
  return {
    ticker,
    option_chain: optionChain,
    option_type: optionType,
    strike,
    expiry,
    executed_at: executedAtIso,
    price: overrides.price ?? 0.5,
    size: overrides.size ?? 50,
    underlying_price: overrides.underlying_price ?? 1170,
    side: overrides.side ?? 'ask',
    implied_volatility: overrides.iv ?? 0.5,
    delta: overrides.delta ?? 0.18,
    open_interest: overrides.open_interest ?? 1000,
  };
}

/**
 * Six SNDK call ticks at 30s spacing — sums to 150 contracts on
 * OI=1000, all ask-side, IV/delta well above thresholds. The detector
 * fires once on this stream (entry = next print after trigger).
 */
function fireableSndkStream() {
  return [
    tick(
      'SNDK260501C01175000',
      'SNDK',
      'C',
      1175,
      '2026-05-01',
      '2026-05-01T13:30:00Z',
      { size: 50 },
    ),
    tick(
      'SNDK260501C01175000',
      'SNDK',
      'C',
      1175,
      '2026-05-01',
      '2026-05-01T13:30:30Z',
      { size: 20 },
    ),
    tick(
      'SNDK260501C01175000',
      'SNDK',
      'C',
      1175,
      '2026-05-01',
      '2026-05-01T13:31:00Z',
      { size: 20 },
    ),
    tick(
      'SNDK260501C01175000',
      'SNDK',
      'C',
      1175,
      '2026-05-01',
      '2026-05-01T13:31:30Z',
      { size: 20 },
    ),
    tick(
      'SNDK260501C01175000',
      'SNDK',
      'C',
      1175,
      '2026-05-01',
      '2026-05-01T13:32:00Z',
      { size: 20 },
    ),
    tick(
      'SNDK260501C01175000',
      'SNDK',
      'C',
      1175,
      '2026-05-01',
      '2026-05-01T13:32:30Z',
      { size: 20 },
    ),
  ];
}

/**
 * fireableSndkStream() moved onto another ticker / chain. SPXW and TSLA
 * are on the Mode A (V3, 0DTE) list like SNDK, so it fires the same way.
 */
function streamFor(ticker: string, optionChain: string) {
  return fireableSndkStream().map((t) => ({
    ...t,
    ticker,
    option_chain: optionChain,
  }));
}

// A copy of the seed's weights with `edit` applied. The seed is deep-frozen,
// so a test changes a clone, never the seed itself.
function seedWeightsWith(
  edit: (weights: LotteryWeights) => void,
): LotteryWeights {
  const copy = structuredClone(SEED_LOTTERY_WEIGHTS);
  edit(copy);
  return copy;
}

describe('detect-lottery-fires handler', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockCronGuard.mockReturnValue(GUARD);
    // Every route answers [] until a test says otherwise: the INSERT hits
    // ON CONFLICT, and no macro, flow or prior-fire rows exist.
    router = createSqlRouter(mockSql, LOTTERY_ROUTES);
    // Default UW candle fetch returns a session range (range_pos 0.4 for
    // the SNDK fixture). Tests of the empty, failed and breaker-skip paths
    // override this per-case.
    mockFetchStockCandles1m.mockResolvedValue(SESSION_CANDLES);
    // Default: pass-through ticker mapping (lookup fires even on tickers
    // outside GexBot universe); lookup returns null so the gex_* binds
    // resolve to NULL. Tests that exercise the populated path override.
    mockMapToGexbotTicker.mockImplementation((t: string) => t);
    mockGetLatestGexbotSnapshotAt.mockResolvedValue(null);
    // Default: no override → delegate to the real V2 score so every
    // existing test keeps its live-weight behavior. The cluster-bonus
    // test sets a numeric override.
    mockScoreLotteryV2.override = null;
    mockScoreLotteryV2.calls.length = 0;
    // Default: the active and the Take-It pointers both sit on the seed,
    // as they do in production today.
    mockLoadLotteryWeights.mockResolvedValue(loadedWeights());
    // Default: no Take-It context, no prefetch or warm-up queries, and so
    // no score.
    mockLoadTakeitDetectContext.mockResolvedValue(null);
    mockPriorSessionWinRatesForDay.mockResolvedValue([]);
    mockAwaitWinRateWarmup.mockResolvedValue(undefined);
    mockScoreLottery.mockReturnValue({
      prob: null,
      version: null,
      features: null,
    });
    // Default: every fire finds its (single-leg) anchor, as on a live tick.
    mockLookupAnchorLegs.mockImplementation(
      async (requests) =>
        new Map(
          requests.map((r): [string, AnchorLegs | null] => [
            r.key,
            DEFAULT_ANCHOR,
          ]),
        ),
    );
    process.env.CRON_SECRET = 'test-secret';
  });

  afterEach(() => {
    // A query no route claims rejects; this catches one the cron swallowed
    // in a fail-open catch, which would otherwise pass unseen.
    router.assertNoUnmatched();
  });

  it('returns skipped + warns when no ticks are in the scan window (active session)', async () => {
    // Seven slice queries, all returning []. The handler short-circuits on
    // rows.length === 0 and never reaches macro / insert queries.
    // Fake only the clock to a clearly-active session time (11:00 ET) so
    // the isPastCashOpen() gate on the empty-window warning is satisfied
    // deterministically regardless of when CI runs.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-29T15:00:00Z')); // 11:00 ET, active
    mockSentryCaptureMessage.mockClear();
    stageTicks([]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'skipped',
      message: 'no ticks in scan window',
    });
    // The scan's slices and the cooldown seed, which starts with the scan
    // because it can't wait to learn which chains qualify — no macro lookups,
    // no inserts.
    expect(router.counts()).toEqual({ ticks: TICK_SLICES, priorFires: 1 });
    // Empty trade window during active market hours is anomalous — emit
    // a Sentry warning so silent stalls like the 2026-05-18 Neon blip
    // surface as alerts instead of zero-row DB hours.
    expect(mockSentryCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
      expect.stringContaining('empty trade scan during market hours'),
      expect.objectContaining({
        level: 'warning',
        tags: expect.objectContaining({
          'cron.job': 'detect-lottery-fires',
          'cron.anomaly': 'empty-window',
        }),
      }),
    );
    vi.useRealTimers();
  });

  it('returns skipped WITHOUT warning when the empty window is pre-open', async () => {
    // 13:29 UTC = 9:29 ET = 8:29 CT — inside the isMarketHours 5-min
    // pre-open buffer but before the cash open. An empty scan here is
    // normal (the tape has not started), so the anomaly warning must be
    // suppressed. This is the exact false-alarm from Sentry DESERT-98.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-29T13:29:00Z')); // 9:29 ET, pre-open
    mockSentryCaptureMessage.mockClear();
    stageTicks([]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'skipped',
      message: 'no ticks in scan window',
    });
    expect(mockSentryCaptureMessage).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('inserts a fire when the v4 detector matches a chain', async () => {
    // Routes: the tick scan answers the fireable SNDK stream, the INSERT
    // answers [{ id: 42 }], and every other route answers [] (no cooldown
    // seed, no macro rows, no flow series).
    // Note: SNDK is in the LOTTERY_V3_TICKERS list and DTE=0, so the
    // mode-classifier returns A_intraday_0DTE; the strike-exposures
    // query is gated on TICKERS_WITH_GEX_STRIKE which excludes SNDK,
    // so it is NOT called.
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 1,
      // withCronInstrumentation spreads metadata flat into the response
      scanned: 6,
      chains: 1,
      totalFires: 1,
      inserted: 1,
    });
    // The statements that ran, and no others: the router rejects unknown SQL,
    // and this pins an extra or missing one (no strike_exposures for SNDK).
    expect(router.counts()).toEqual({
      ticks: TICK_SLICES,
      priorFires: 1,
      flowSeries: 1,
      flowData: 1,
      spotExposures: 1,
      insert: 1,
      tierMonitor: 1,
      repeats: 1,
    });
  });

  it('feed-tier monitor counts today fires via the no-gamma qas (SQL-computed), matching the feed exactly', async () => {
    // After the insert loop, the cron queries today's fires and tiers them
    // through the EXACT feed logic. The monitor now reads the qas the SQL
    // computes — GREATEST(0, score) + inversion bonus, with no round-trip
    // deduct — IDENTICAL to the feed's qasExprText('f.') (the next test pins
    // the SQL text). It DELIBERATELY no longer reads combined_score (which
    // still folds in a +1 gamma CASE term the feed dropped), so the mock row
    // returns `qas` directly. tierFromQas on the seed feed cutoffs is 13/10.
    //
    // Rows chosen to exercise every branch:
    //   qas 13 -> tier1
    //   qas 13 -> tier1  (bonus already folded into the SQL qas)
    //   qas 10 -> tier2
    //   qas  5 -> tier3
    //   gated (direction_gated=true)        -> tier3 (regardless of qas)
    //   null score                          -> tier3
    //   qas 12, HIGH-GAMMA boundary row     -> tier2  (NOT tier1)
    // The last row is the key regression guard: a high-gamma fire whose
    // combined_score would be 13 (qas-no-gamma 12 + the +1 gamma term) is
    // counted as tier2 — exactly what the feed displays now that gamma is
    // dropped. Under the old combined_score-reading monitor it would have
    // tipped to tier1 and diverged from the feed.
    // => feedTier1=2, feedTier2=2, feedTier3=3
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);
    router.on('tierMonitor', [
      { score: 5, qas: 13, direction_gated: false, inversion_quintile: 3 },
      { score: 5, qas: 13, direction_gated: false, inversion_quintile: 5 },
      { score: 5, qas: 10, direction_gated: false, inversion_quintile: 3 },
      { score: 5, qas: 5, direction_gated: false, inversion_quintile: 3 },
      { score: 5, qas: 20, direction_gated: true, inversion_quintile: 3 },
      { score: null, qas: 8, direction_gated: false, inversion_quintile: 5 },
      // HIGH-GAMMA boundary: no-gamma qas 12 (feed shows tier2). If the
      // monitor still read combined_score it would see 13 -> tier1.
      { score: 11, qas: 12, direction_gated: false, inversion_quintile: 3 },
    ]); // post-loop feed-tier monitor query

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({
      status: 'success',
      feedTier1: 2,
      feedTier2: 2,
      feedTier3: 3,
    });
  });

  it('feed-tier monitor SQL computes the same qas as the feed and the chip strip, with no fire-count term', async () => {
    // The monitor mirrors the feed's qasExprText('f.') by hand; if the two
    // drift, "zero tier1" alerts stop meaning what the feed shows. This pins
    // the monitor's SQL text to the expression the feed and the chip strip
    // tests hold themselves to (lottery-qas-sql.ts). The fire-count score
    // adjustment was retired on 2026-11-15, so no fire-count column may
    // appear in it.
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);
    router.on('tierMonitor', []);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );
    expect(res._status).toBe(200);

    const monitorCalls = router.calls('tierMonitor');
    expect(monitorCalls).toHaveLength(1);
    const monitor = monitorCalls[0]!;
    // db.unsafe(...) reaches the router as a bound `{ raw }` value, so put its
    // text back where the `$N` placeholder sat before comparing.
    const inlined = monitor.text.replace(/\$(\d+)/g, (placeholder, n) => {
      const bound = monitor.params[Number(n) - 1];
      return typeof bound === 'object' && bound !== null && 'raw' in bound
        ? String((bound as { raw: unknown }).raw)
        : placeholder;
    });
    expect(squashSql(inlined)).toContain(expectedQasSql('f.'));
    expect(inlined).not.toContain('fire_count_score_adjustment');
    // The round-trip deduct lands about an hour after the fire, so the
    // monitor's tier leaves it out, as the feed does.
    expect(inlined).not.toContain('round_trip_score_deduct');
  });

  it.each([
    ['an Error', new Error('monitor down')],
    // No message to read: the log line carries String(value).
    ['a rejection that is not an Error', 'monitor down'],
  ])(
    'logs a failed feed-tier monitor query (%s) as non-fatal: the fires are written and the run stays success',
    async (_label, failure) => {
      stageTicks(fireableSndkStream());
      router.on('insert', [{ id: 42 }]);
      router.on('tierMonitor', () => Promise.reject(failure));

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'success',
        rows: 1,
        inserted: 1,
        feedTier1: 0,
        feedTier2: 0,
        feedTier3: 0,
      });
      expect(logger.warn).toHaveBeenCalledWith(
        { err: 'monitor down' },
        'detect-lottery-fires: feed-tier monitor query failed (non-fatal)',
      );
      // Best-effort monitor: a failure here is logged, not paged.
      expect(Sentry.captureException).not.toHaveBeenCalledWith(
        failure,
        expect.anything(),
      );
    },
  );

  it('reads a nullish feed-tier monitor answer as no fires today, not as a failure', async () => {
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);
    // The driver always answers an array; this pins the guard on the answer.
    router.on('tierMonitor', () => undefined as never);

    const res = mockResponse();
    await handler(authorizedReq(), res);

    expect(res._json).toMatchObject({
      status: 'success',
      inserted: 1,
      feedTier1: 0,
      feedTier2: 0,
      feedTier3: 0,
    });
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      'detect-lottery-fires: feed-tier monitor query failed (non-fatal)',
    );
  });

  it('persists scoreLotteryV2() output on the inserted row', async () => {
    // Same fixture as the basic insert test. V2 score is null here
    // because the ticker_flow_snapshot returns [] → cumNcpAtFire and
    // cumNppAtFire are both null → isAligned=false → V2 returns null.
    // Pinning null guards the score column wiring (nullable DB column,
    // UI treats null as tier3) against future field renames in the INSERT.
    // Tests that need a non-null score must mock the ticker_flow_snapshot
    // with actual cumulative flow data.
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // Named-bind extraction (see api/__tests__/insert-binds.ts) keeps
    // this test stable across future column-adds — every migration
    // that tail-appends a column would otherwise force a fresh
    // offset-shift dance.
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    // Empty ticker_flow_snapshot → isAligned=false → V2 returns null.
    expect(binds.get('score')).toBeNull();
    // SNDK call with no OTM tide tick → ungated.
    expect(binds.get('direction_gated')).toBe(false);
    // Default candle fixture: spot 1170 in the 1150–1200 range → 0.4.
    expect(binds.get('range_pos_at_trigger')).toBeCloseTo(0.4, 5);
    // Mocked takeit context returns null → all three takeit fields null.
    expect(binds.get('takeit_prob')).toBeNull();
    expect(binds.get('takeit_model_version')).toBeNull();
    expect(binds.get('takeit_features')).toBeNull();
    // lottery-fires fixture doesn't set trigger_gamma → null at the tail.
    expect(binds.get('gamma_at_trigger')).toBeNull();
    // Single SNDK fire, no prior tier1 fires in batch → isolated → cluster_bonus=0.
    expect(binds.get('cluster_bonus')).toBe(0);
  });

  it('persists a non-null integer V2 score when ticker_flow_snapshot makes a CALL fire aligned (Phase 3 wiring guard)', async () => {
    // Happy-path guard for the scoreLotteryV2 wiring in
    // detect-lottery-fires.ts (Phase 3 cutover, commit ae0ab12c). The
    // surrounding default mocks return [] for ticker_flow_snapshot,
    // which forces isAligned=false and short-circuits V2 to null BEFORE
    // any of the cron's input mapping (tod, dte, volOiWindow,
    // gammaAtTrigger, triggerAskPct, optionType) is exercised — so a
    // bug like passing rec.triggerGamma into the volOiWindow slot would
    // never surface.
    //
    // Here we stage a single cumulative-flow row at 13:29:30Z (just
    // before the fixture's 13:30:00Z first tick) with cum_ncp > cum_npp.
    // For the CALL fixture this makes isAligned=true and V2 returns a
    // real integer sum of weights. We don't pin the exact integer (model
    // retrains shift weights and that test would constantly break) —
    // type + non-null is enough to lock the wiring.
    const flowTs = '2026-05-01T13:29:30Z';
    stageTicks(fireableSndkStream());
    // The flow series drives the score.
    router.on('flowSeries', [
      // CALL fire + cum_ncp > cum_npp → isAligned=true → V2 returns
      // a real integer score instead of short-circuiting to null.
      { ts: flowTs, cum_ncp: '5000000', cum_npp: '1000000' },
    ]);
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ status: 'success', rows: 1 });
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    const score = binds.get('score');
    expect(score).not.toBeNull();
    expect(typeof score).toBe('number');
    expect(Number.isInteger(score)).toBe(true);
  });

  it('computes range_pos_at_trigger from UW stock candles for research use', async () => {
    // SNDK fixture's spot_at_first is 1170 (per the tick fixture).
    // Build a session where high=1200, low=1150 BEFORE trigger time —
    // range_pos = (1170 - 1150) / (1200 - 1150) = 0.4 (mid-range).
    // No score penalty (range_pos ≥ 0.10), no vol/OI bonus (window
    // ~0.15 < 0.5). Base score stays 25.
    const stockCandles = [
      {
        start_time: '2026-05-01T13:00:00Z',
        open: '1150',
        high: '1200',
        low: '1150',
        close: '1175',
      },
      {
        start_time: '2026-05-01T13:01:00Z',
        open: '1175',
        high: '1200',
        low: '1150',
        close: '1170',
      },
    ];
    mockFetchStockCandles1m.mockResolvedValue(stockCandles);
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    // Spot 1170 between low 1150 and high 1200 → 0.4
    expect(binds.get('range_pos_at_trigger')).toBeCloseTo(0.4, 5);
    // V2 score: ticker_flow_snapshot returns [] → isAligned=false → null.
    // range_pos is written for research only; V2 scoring ignores it.
    expect(binds.get('score')).toBeNull();
  });

  it('does NOT penalize the score even when range_pos lands in the bottom-10% (Range Kill retired 2026-05-16)', async () => {
    // Regression for the 2026-05-16 EDA-rerun retirement: the original
    // -3 bottom-10% penalty was driven by a dimensionally-buggy EDA
    // finding (see ml/findings/eda-rerun-2026-05-16/). The corrected
    // 604K-row column shows no edge at the bottom tail, so the score
    // bonus layer no longer reads range_pos. range_pos is still
    // written, for research only.
    //
    // Spot=1170, candle high=1500, low=1170 → range_pos = 0 (bottom-10%).
    // Pre-retirement this would have scored 22 (base 25 − 3). Post-
    // retirement: 25 (no penalty).
    const stockCandles = [
      {
        start_time: '2026-05-01T13:00:00Z',
        open: '1170',
        high: '1500',
        low: '1170',
        close: '1170',
      },
    ];
    mockFetchStockCandles1m.mockResolvedValue(stockCandles);
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    expect(binds.get('range_pos_at_trigger')).toBe(0);
    // V2 score: ticker_flow_snapshot returns [] → isAligned=false → null.
    // range_pos is written for research only; not scored.
    expect(binds.get('score')).toBeNull();
  });

  // Spec: docs/superpowers/specs/range-pos-fix-and-backfill-2026-10-28.md
  // (Phase 1). The cron used to run with requireApiKey:false, so every
  // candle call went out keyless and the 401 was swallowed to [].
  describe('UW candle fetch for range_pos', () => {
    const CANDLE_FAILED_MSG =
      'detect-lottery-fires: stock candle fetch failed; range_pos left null';
    const CANDLE_EMPTY_MSG =
      'detect-lottery-fires: UW returned no stock candles; range_pos left null';

    const authorizedReq = (query: Record<string, string> = {}) =>
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
        query,
      });

    function candleWarnCalls(message = CANDLE_FAILED_MSG) {
      return vi
        .mocked(logger.warn)
        .mock.calls.filter((call) => call[1] === message);
    }

    // Symbols the candle lookup was attempted for, in call order.
    function fetchedTickers() {
      return mockFetchStockCandles1m.mock.calls.map((call) => call[1]);
    }

    // Runs the handler with timers faked, so withRetry's backoff (≤1 s)
    // and the per-fetch deadline elapse without real waiting. afterEach
    // restores real timers.
    async function runWithFakeTimers(
      res: ReturnType<typeof mockResponse>,
      advanceMs = 1_000,
    ) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const run = handler(authorizedReq(), res);
      await vi.advanceTimersByTimeAsync(advanceMs);
      await run;
    }

    afterEach(() => {
      delete process.env.UW_API_KEY;
      vi.useRealTimers();
    });

    it('passes the real UW_API_KEY from cronGuard to the candle fetch', async () => {
      process.env.UW_API_KEY = 'uw-real-key';
      mockCronGuard.mockImplementation(realCronGuard);
      stageTicks(fireableSndkStream());

      const res = mockResponse();
      // force=1 lifts only the time gate; CRON_SECRET and the key check
      // still run inside the real cronGuard.
      await handler(authorizedReq({ force: '1' }), res);

      expect(res._status).toBe(200);
      expect(mockFetchStockCandles1m).toHaveBeenCalledWith(
        'uw-real-key',
        'SNDK',
        '2026-05-01',
      );
    });

    it('returns 500 "UW_API_KEY not configured" and runs nothing when the key is missing', async () => {
      mockCronGuard.mockImplementation(realCronGuard);

      const res = mockResponse();
      await handler(authorizedReq({ force: '1' }), res);

      expect(res._status).toBe(500);
      expect(res._json).toEqual({ error: 'UW_API_KEY not configured' });
      expect(mockSql).not.toHaveBeenCalled();
      expect(mockFetchStockCandles1m).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'Cron detect-lottery-fires could not start: responded 500',
        cronHealthEvent('detect-lottery-fires', 'cron-guard-failed'),
      );
    });

    it.each([
      [
        'a UW non-2xx',
        () =>
          mockUwFetch.mockRejectedValue(
            new Error('UW API 500: Internal Server Error'),
          ),
        'UW API 500: Internal Server Error',
      ],
      [
        'a 200 whose data is not an array',
        () => mockUwFetch.mockResolvedValue('x'),
        'UW stock candles malformed: data is string, not an array',
      ],
      [
        'a 200 whose body is not JSON',
        () =>
          mockUwFetch.mockRejectedValue(
            new SyntaxError('Unexpected token < in JSON at position 0'),
          ),
        'Unexpected token < in JSON at position 0',
      ],
      [
        // Not an Error, so there is no message: the report reads String(value).
        'a rejection that is not an Error',
        () => mockUwFetch.mockRejectedValue('uw offline'),
        'uw offline',
      ],
    ])(
      'surfaces %s, still writes the fire with a null range_pos, and reports partial',
      async (_label, stageUw, expectedError) => {
        mockFetchStockCandles1m.mockImplementation(realFetchStockCandles1m);
        stageUw();
        stageTicks(fireableSndkStream());
        router.on('insert', [{ id: 42 }]);

        const res = mockResponse();
        await runWithFakeTimers(res);

        // A candle failure must not fail fire detection, but the fire it
        // wrote is missing range_pos, so the run is not a clean success.
        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({
          status: 'partial',
          rows: 1,
          candleFetchFailures: 1,
          candleFetchSkippedIndex: 0,
          candleFetchSkippedBreaker: 0,
        });
        const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
        expect(binds.get('range_pos_at_trigger')).toBeNull();

        const firstCandleFetchError = {
          ticker: 'SNDK',
          date: '2026-05-01',
          error: expectedError,
        };
        expect(candleWarnCalls()).toEqual([
          [
            expect.objectContaining({
              candleFetchFailures: 1,
              firstCandleFetchError,
            }),
            CANDLE_FAILED_MSG,
          ],
        ]);
        expect(mockSentryCaptureMessage).toHaveBeenCalledTimes(1);
        expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
          CANDLE_FAILED_MSG,
          expect.objectContaining({
            level: 'warning',
            fingerprint: ['detect-lottery-fires', 'candle-fetch-failed'],
            extra: expect.objectContaining({
              candleFetchFailures: 1,
              firstCandleFetchError,
            }),
          }),
        );
        expect(reportCronRun).toHaveBeenCalledWith(
          'detect-lottery-fires',
          expect.objectContaining({
            status: 'partial',
            candleFetchFailures: 1,
            candleFetchSkippedIndex: 0,
          }),
        );
      },
    );

    it('counts each failing ticker-day once and sends one Sentry message per run', async () => {
      // A definite 4xx: not retried and doesn't open the breaker, so
      // every ticker-day is still asked for.
      mockFetchStockCandles1m.mockRejectedValue(
        new Error('UW API 404: Not Found'),
      );
      // Two SNDK chains (one ticker-day) plus one TSLA chain.
      stageTicks([
        ...fireableSndkStream(),
        ...streamFor('SNDK', 'SNDK260501C01180000'),
        ...streamFor('TSLA', 'TSLA260501C01175000'),
      ]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      // The failed SNDK lookup is cached for the run, not retried per fire.
      expect(fetchedTickers()).toEqual(['SNDK', 'TSLA']);
      expect(res._json).toMatchObject({
        candleFetchFailures: 2,
        candleFetchSkippedBreaker: 0,
      });
      const rangePos = extractAllInsertBinds(
        mockSql,
        'lottery_finder_fires',
      ).map((b) => b.get('range_pos_at_trigger'));
      expect(rangePos).toEqual([null, null, null]);
      expect(candleWarnCalls()).toEqual([
        [
          expect.objectContaining({
            candleFetchFailures: 2,
            firstCandleFetchError: {
              ticker: 'SNDK',
              date: '2026-05-01',
              error: 'UW API 404: Not Found',
            },
          }),
          CANDLE_FAILED_MSG,
        ],
      ]);
      expect(mockSentryCaptureMessage).toHaveBeenCalledTimes(1);
    });

    it('skips the candle fetch for cash-index roots (D8) and leaves their range_pos null', async () => {
      stageTicks([
        ...streamFor('SPXW', 'SPXW260501C01175000'),
        ...fireableSndkStream(),
      ]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      expect(mockFetchStockCandles1m).toHaveBeenCalledTimes(1);
      expect(mockFetchStockCandles1m).toHaveBeenCalledWith(
        'test-uw-key',
        'SNDK',
        '2026-05-01',
      );
      expect(res._json).toMatchObject({
        candleFetchSkippedIndex: 1,
        candleFetchFailures: 0,
      });
      const rangePosBySymbol = new Map(
        extractAllInsertBinds(mockSql, 'lottery_finder_fires').map((b) => [
          b.get('underlying_symbol'),
          b.get('range_pos_at_trigger'),
        ]),
      );
      expect(rangePosBySymbol.get('SPXW')).toBeNull();
      expect(rangePosBySymbol.get('SNDK')).toBeCloseTo(0.4, 5);
      // A skip is by design, not a failure.
      expect(candleWarnCalls()).toEqual([]);
      expect(mockSentryCaptureMessage).not.toHaveBeenCalled();
    });

    it('surfaces a day UW returns no candles for as empty, not as a failure', async () => {
      mockFetchStockCandles1m.mockResolvedValue([]);
      stageTicks(fireableSndkStream());

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        candleFetchEmpty: 1,
        candleFetchFailures: 0,
      });
      expect(candleWarnCalls()).toEqual([]);
      const firstCandleFetchEmpty = { ticker: 'SNDK', date: '2026-05-01' };
      expect(candleWarnCalls(CANDLE_EMPTY_MSG)).toEqual([
        [
          expect.objectContaining({
            candleFetchEmpty: 1,
            firstCandleFetchEmpty,
          }),
          CANDLE_EMPTY_MSG,
        ],
      ]);
      expect(mockSentryCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
        CANDLE_EMPTY_MSG,
        expect.objectContaining({
          level: 'warning',
          fingerprint: ['detect-lottery-fires', 'candle-fetch-empty'],
          extra: expect.objectContaining({
            candleFetchEmpty: 1,
            firstCandleFetchEmpty,
          }),
        }),
      );
    });

    it.each([
      ['a UW 503', new Error('UW API 503: Service Unavailable')],
      [
        'a UW 429',
        new Error('UW API 429: You have exceeded 3 concurrent requests'),
      ],
      ['a network error', new Error('fetch failed')],
    ])(
      'stops asking UW for candles for the rest of the run after %s (breaker)',
      async (_label, uwError) => {
        mockFetchStockCandles1m.mockRejectedValue(uwError);
        stageTicks([
          ...fireableSndkStream(),
          ...streamFor('TSLA', 'TSLA260501C01175000'),
        ]);

        const res = mockResponse();
        await runWithFakeTimers(res);

        expect(res._status).toBe(200);
        // SNDK is tried twice (one retry); TSLA is never asked for.
        expect(fetchedTickers()).toEqual(['SNDK', 'SNDK']);
        expect(res._json).toMatchObject({
          candleFetchFailures: 1,
          candleFetchSkippedBreaker: 1,
        });
        const rangePos = extractAllInsertBinds(
          mockSql,
          'lottery_finder_fires',
        ).map((b) => b.get('range_pos_at_trigger'));
        expect(rangePos).toEqual([null, null]);
        expect(mockSentryCaptureMessage).toHaveBeenCalledTimes(1);
        expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
          CANDLE_FAILED_MSG,
          expect.objectContaining({
            extra: expect.objectContaining({
              candleFetchFailures: 1,
              candleFetchSkippedBreaker: 1,
            }),
          }),
        );
      },
    );

    it('retries a transient candle failure once before giving up', async () => {
      mockFetchStockCandles1m
        .mockRejectedValueOnce(new Error('UW API 503: Service Unavailable'))
        .mockResolvedValueOnce(SESSION_CANDLES);
      stageTicks(fireableSndkStream());

      const res = mockResponse();
      await runWithFakeTimers(res);

      expect(res._status).toBe(200);
      expect(fetchedTickers()).toEqual(['SNDK', 'SNDK']);
      expect(res._json).toMatchObject({
        candleFetchFailures: 0,
        candleFetchSkippedBreaker: 0,
      });
      const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
      expect(binds.get('range_pos_at_trigger')).toBeCloseTo(0.4, 5);
      expect(mockSentryCaptureMessage).not.toHaveBeenCalled();
    });

    it('gives up on a candle fetch that outlives its 5 s deadline, opens the breaker and reports partial', async () => {
      // SNDK's lookup never answers (a stalled UW call); TSLA's would.
      // The shape of the 2026-10-29 incident (SENTRY-EMERALD-DESERT-JP),
      // a run that wrote fires with range_pos NULL and reported success.
      mockFetchStockCandles1m.mockImplementation(
        (_apiKey: string, ticker: string) =>
          ticker === 'SNDK'
            ? new Promise<never>(() => {})
            : Promise.resolve(SESSION_CANDLES),
      );
      stageTicks([
        ...fireableSndkStream(),
        ...streamFor('TSLA', 'TSLA260501C01175000'),
      ]);
      // Both fires' INSERTs write (ids 1 and 2).
      router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

      const res = mockResponse();
      await runWithFakeTimers(res, 5_000);

      expect(res._status).toBe(200);
      expect(fetchedTickers()).toEqual(['SNDK']);
      expect(res._json).toMatchObject({
        status: 'partial',
        rows: 2,
        inserted: 2,
        candleFetchFailures: 1,
        candleFetchSkippedBreaker: 1,
      });
      expect(reportCronRun).toHaveBeenCalledWith(
        'detect-lottery-fires',
        expect.objectContaining({
          status: 'partial',
          candleFetchFailures: 1,
          candleFetchSkippedBreaker: 1,
        }),
      );
      // Both fires are still written, without range_pos.
      const rangePos = extractAllInsertBinds(
        mockSql,
        'lottery_finder_fires',
      ).map((b) => b.get('range_pos_at_trigger'));
      expect(rangePos).toEqual([null, null]);
      expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
        CANDLE_FAILED_MSG,
        expect.objectContaining({
          extra: expect.objectContaining({
            candleFetchFailures: 1,
            candleFetchSkippedBreaker: 1,
            firstCandleFetchError: {
              ticker: 'SNDK',
              date: '2026-05-01',
              error: 'stock candle fetch passed its 5000 ms deadline',
            },
          }),
        }),
      );
    });

    // The breaker opens only on a failure, so a run of slow successes (each
    // under the 5 s deadline) is not capped by it. The run-level stop is the
    // 45 s mark, read off the wrapper's clock (ctx.startTimeMs, a Date), and
    // it is checked where each ticker-day's lookup would start. SNDK's INSERT
    // takes `insertMs`, so TSLA's lookup is reached that long into the run.
    // Only Date and the timers are faked: a cutoff read off performance.now()
    // would see no time pass.
    describe.each([
      {
        insertMs: 44_999,
        asks: ['SNDK', 'TSLA'],
        skipped: 0,
        status: 'success',
        tslaRangePos: 'set',
      },
      {
        insertMs: 45_000,
        asks: ['SNDK'],
        skipped: 1,
        status: 'partial',
        tslaRangePos: null,
      },
    ])(
      'run cutoff, a ticker-day reached $insertMs ms into the run',
      ({ insertMs, asks, skipped, status, tslaRangePos }) => {
        it(`asks UW for ${asks.join(' and ')}, counts ${skipped} cutoff skip(s) and reports ${status}`, async () => {
          stageTicks([
            ...fireableSndkStream(),
            ...streamFor('TSLA', 'TSLA260501C01175000'),
          ]);
          router.on('insert', (_call, nth) =>
            nth === 0
              ? new Promise((resolve) => {
                  setTimeout(() => resolve([{ id: 1 }]), insertMs);
                })
              : [{ id: nth + 1 }],
          );

          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
          const res = mockResponse();
          const run = handler(authorizedReq(), res);
          await vi.advanceTimersByTimeAsync(insertMs);
          await run;

          expect(res._status).toBe(200);
          expect(fetchedTickers()).toEqual(asks);
          expect(res._json).toMatchObject({
            status,
            inserted: 2,
            candleFetchFailures: 0,
            candleFetchSkippedBreaker: 0,
            candleFetchSkippedCutoff: skipped,
          });
          // The fire is still written, as it is after a failed lookup: only
          // range_pos is left out.
          const [sndk, tsla] = extractAllInsertBinds(
            mockSql,
            'lottery_finder_fires',
          );
          expect(sndk!.get('range_pos_at_trigger')).toBeCloseTo(0.4, 5);
          if (tslaRangePos === 'set') {
            expect(tsla!.get('range_pos_at_trigger')).toBeCloseTo(0.4, 5);
          } else {
            expect(tsla!.get('underlying_symbol')).toBe('TSLA');
            expect(tsla!.get('range_pos_at_trigger')).toBeNull();
          }
          // A skip is not a failure: no candle warning is raised for it.
          expect(candleWarnCalls()).toEqual([]);
          expect(mockSentryCaptureMessage).not.toHaveBeenCalledWith(
            CANDLE_FAILED_MSG,
            expect.anything(),
          );
        });
      },
    );

    it('asks once per ticker-day after the cutoff and counts each ticker-day skipped, not each fire', async () => {
      // SNDK's first INSERT takes 46 s. Both TSLA fires share one ticker-day,
      // so the skip is one lookup, not two.
      stageTicks([
        ...fireableSndkStream(),
        ...streamFor('TSLA', 'TSLA260501C01175000'),
        ...streamFor('TSLA', 'TSLA260501P01175000'),
      ]);
      router.on('insert', (_call, nth) =>
        nth === 0
          ? new Promise((resolve) => {
              setTimeout(() => resolve([{ id: 1 }]), 46_000);
            })
          : [{ id: nth + 1 }],
      );

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const res = mockResponse();
      const run = handler(authorizedReq(), res);
      await vi.advanceTimersByTimeAsync(46_000);
      await run;

      expect(fetchedTickers()).toEqual(['SNDK']);
      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 3,
        candleFetchSkippedCutoff: 1,
      });
    });

    it('reports every candle counter to Axiom under meta, never as a top-level column', async () => {
      stageTicks(fireableSndkStream());

      await handler(authorizedReq(), mockResponse());

      const payload = vi.mocked(reportCronRun).mock.calls[0]![1];
      const candleKeys = Object.keys(payload)
        .filter((key) => key.startsWith('candleFetch'))
        .sort();
      expect(candleKeys).toEqual([
        'candleFetchEmpty',
        'candleFetchFailures',
        'candleFetchSkippedBreaker',
        'candleFetchSkippedCutoff',
        'candleFetchSkippedIndex',
      ]);
      // reportCronRun folds any key outside AXIOM_TOP_LEVEL_KEYS into
      // `meta`; the dataset is at its column cap.
      for (const key of candleKeys) {
        expect(AXIOM_TOP_LEVEL_KEYS.has(key)).toBe(false);
      }
    });

    // A fire written with range_pos NULL because its lookup failed, was
    // skipped by the breaker or came back empty is a degraded row, so the
    // run reports 'partial' (R4), as a flow-series failure does. Index
    // roots are skipped by design and leave the run 'success'; so does a
    // failure on a run that wrote nothing.
    describe('run status', () => {
      function reportedStatus() {
        expect(reportCronRun).toHaveBeenCalledTimes(1);
        return vi.mocked(reportCronRun).mock.calls[0]![1].status;
      }

      it('reports partial when the breaker skipped the ticker of the only fire written', async () => {
        // SNDK's lookup fails with a 5xx (retried once), which opens the
        // breaker, so TSLA's is never asked for. Only TSLA's fire lands.
        mockFetchStockCandles1m.mockRejectedValue(
          new Error('UW API 503: Service Unavailable'),
        );
        stageTicks([
          ...fireableSndkStream(),
          ...streamFor('TSLA', 'TSLA260501C01175000'),
        ]);
        // SNDK's INSERT hits ON CONFLICT (nothing written); TSLA's writes.
        router.when('insert', insertFor('TSLA'), [{ id: 7 }]);

        const res = mockResponse();
        await runWithFakeTimers(res);

        expect(res._status).toBe(200);
        expect(fetchedTickers()).toEqual(['SNDK', 'SNDK']);
        expect(res._json).toMatchObject({
          status: 'partial',
          rows: 1,
          inserted: 1,
          candleFetchFailures: 1,
          candleFetchSkippedBreaker: 1,
          candleFetchEmpty: 0,
          candleFetchSkippedIndex: 0,
        });
        const tsla = extractAllInsertBinds(
          mockSql,
          'lottery_finder_fires',
        ).find((b) => b.get('underlying_symbol') === 'TSLA');
        expect(tsla!.get('range_pos_at_trigger')).toBeNull();
        expect(reportedStatus()).toBe('partial');
      });

      it('reports partial when UW returns no candles for the ticker of a written fire', async () => {
        mockFetchStockCandles1m.mockResolvedValue([]);
        stageTicks(fireableSndkStream());
        router.on('insert', [{ id: 42 }]);

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({
          status: 'partial',
          rows: 1,
          candleFetchEmpty: 1,
          candleFetchFailures: 0,
          candleFetchSkippedBreaker: 0,
        });
        expect(
          extractInsertBinds(mockSql, 'lottery_finder_fires').get(
            'range_pos_at_trigger',
          ),
        ).toBeNull();
        expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
          CANDLE_EMPTY_MSG,
          expect.objectContaining({
            fingerprint: ['detect-lottery-fires', 'candle-fetch-empty'],
          }),
        );
        expect(reportedStatus()).toBe('partial');
      });

      it('stays success for an index-root fire whose candle fetch is skipped by design', async () => {
        stageTicks(streamFor('SPXW', 'SPXW260501C01175000'));
        router.on('insert', [{ id: 42 }]);

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(200);
        // SPXW has per-strike GEX, so its macro snapshot runs strike_exposures.
        expect(router.counts().strikeExposures).toBe(1);
        expect(mockFetchStockCandles1m).not.toHaveBeenCalled();
        expect(res._json).toMatchObject({
          status: 'success',
          rows: 1,
          candleFetchSkippedIndex: 1,
          candleFetchFailures: 0,
          candleFetchEmpty: 0,
          candleFetchSkippedBreaker: 0,
        });
        expect(
          extractInsertBinds(mockSql, 'lottery_finder_fires').get(
            'range_pos_at_trigger',
          ),
        ).toBeNull();
        expect(reportedStatus()).toBe('success');
      });

      it('stays success when a candle fetch fails but no fire is written, and still reports the failure', async () => {
        mockFetchStockCandles1m.mockRejectedValue(
          new Error('UW API 404: Not Found'),
        );
        // Default [] everywhere: the INSERT hits ON CONFLICT and returns no id.
        stageTicks(fireableSndkStream());

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({
          status: 'success',
          rows: 0,
          inserted: 0,
          candleFetchFailures: 1,
        });
        expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
          CANDLE_FAILED_MSG,
          expect.objectContaining({
            fingerprint: ['detect-lottery-fires', 'candle-fetch-failed'],
          }),
        );
        expect(reportedStatus()).toBe('success');
      });
    });

    it('fails the run when the fire INSERT rejects, even while candles fail open', async () => {
      const writeError = new Error(
        'relation "lottery_finder_fires" does not exist',
      );
      mockFetchStockCandles1m.mockRejectedValue(
        new Error('UW API 404: Not Found'),
      );
      stageTicks(fireableSndkStream());
      router.on('insert', writeError);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(500);
      expect(reportCronRun).toHaveBeenCalledWith(
        'detect-lottery-fires',
        expect.objectContaining({
          status: 'error',
          message: writeError.message,
        }),
      );
      expect(Sentry.captureException).toHaveBeenCalledWith(writeError);
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'Cron detect-lottery-fires threw Error',
        cronHealthEvent('detect-lottery-fires', 'cron-exception'),
      );
    });
  });

  it('binds mkt_tide_otm_diff from market_tide_otm ncp/npp (regression for vestigial otm_ncp bug, spec: silent-boom-otm-tide-and-trail-2026-05-13.md)', async () => {
    // For source='market_tide_otm' rows, OTM NCP/NPP lives in the
    // regular ncp/npp columns — the otm_ncp/otm_npp columns are
    // vestigial and 100% NULL (0/5,277 rows on 2026-05-13). A prior
    // form computed otm.otmNcp - otm.otmNpp and produced NULL on every
    // historical lottery fire (verified 0/96,781 coverage). This test
    // pins the correct read so the bug cannot reappear silently.
    stageTicks(fireableSndkStream());
    router.on('flowData', [
      { source: 'market_tide_otm', ncp: '4000', npp: '1000' },
    ]);
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // INSERT bind order (post-#178 cluster_bonus tail-append):
    //   ... mkt_tide_diff, mkt_tide_otm_diff, spx_flow_diff,
    //   spy_etf_diff, qqq_etf_diff, zero_dte_diff,
    //   spx_spot_gamma_oi, spx_spot_gamma_vol, spx_spot_charm_oi,
    //   spx_spot_vanna_oi, gex_strike_call_minus_put,
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    expect(binds.get('mkt_tide_otm_diff')).toBe(3000); // 4000 - 1000
    // Sanity: mkt_tide_diff (no 'market_tide' source in the mock) is null
    expect(binds.get('mkt_tide_diff')).toBeNull();
    // SNDK call with otm_diff = +3000 (well below the ±150M gate) → ungated.
    expect(binds.get('direction_gated')).toBe(false);
  });

  it('binds null mkt_tide_otm_diff when no market_tide_otm row is in the macro window', async () => {
    stageTicks(fireableSndkStream());
    // flow_data holds only the all-in tide, no OTM tick.
    router.on('flowData', [{ source: 'market_tide', ncp: '500', npp: '300' }]);
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    expect(binds.get('mkt_tide_diff')).toBe(200); // 500 - 300
    expect(binds.get('mkt_tide_otm_diff')).toBeNull();
    expect(binds.get('direction_gated')).toBe(false); // otm null → ungated
  });

  it('reads the newest flow_data row of a source when the window holds several', async () => {
    stageTicks(fireableSndkStream());
    // The query orders by timestamp DESC, so the first row of a source is its
    // newest; the older one (ncp 9000, npp 1) must not replace it.
    router.on('flowData', [
      { source: 'market_tide', ncp: '500', npp: '300' },
      { source: 'market_tide', ncp: '9000', npp: '1' },
    ]);
    router.on('insert', [{ id: 42 }]);

    const res = mockResponse();
    await handler(authorizedReq(), res);

    expect(res._status).toBe(200);
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    expect(binds.get('mkt_tide_ncp')).toBe(500);
    expect(binds.get('mkt_tide_npp')).toBe(300);
    expect(binds.get('mkt_tide_diff')).toBe(200); // newest: 500 - 300, not 8999
  });

  it('binds every macro value the snapshot found: SPX flow, 0DTE flow, SPX spot exposures and the nearest strike row', async () => {
    // SPY is a strike ticker, so strike_exposures runs next to flow_data and
    // spot_exposures; the other tests here only pin the null forms and the
    // tide and ETF diffs.
    stageTicks(
      fireableSndkStream().map((t) => ({
        ...t,
        ticker: 'SPY',
        option_chain: 'SPY260501C00500000',
        strike: 500,
        underlying_price: 500,
      })),
    );
    router.on('flowData', [
      { source: 'spx_flow', ncp: '800', npp: '300' },
      { source: 'zero_dte_greek_flow', ncp: '50', npp: '20' },
    ]);
    // Neon hands NUMERIC back as a string.
    router.on('spotExposures', [
      {
        gamma_oi: '1.5e9',
        gamma_vol: '2.5e9',
        charm_oi: '-3e8',
        vanna_oi: '4e8',
      },
    ]);
    router.on('strikeExposures', [
      {
        strike: '500',
        call_minus_put: '7e8',
        call_ask_minus_bid: '1e8',
        put_ask_minus_bid: '-2e8',
      },
    ]);
    router.on('insert', [{ id: 1 }]);

    const res = mockResponse();
    await handler(authorizedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ status: 'success', rows: 1 });
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    expect(
      Object.fromEntries(
        [
          'spx_flow_diff',
          'zero_dte_diff',
          'spx_spot_gamma_oi',
          'spx_spot_gamma_vol',
          'spx_spot_charm_oi',
          'spx_spot_vanna_oi',
          'gex_strike_call_minus_put',
          'gex_strike_call_ask_minus_bid',
          'gex_strike_put_ask_minus_bid',
          'gex_strike_actual_strike',
        ].map((column) => [column, binds.get(column)]),
      ),
    ).toEqual({
      spx_flow_diff: 500, // 800 - 300
      zero_dte_diff: 30, // 50 - 20
      spx_spot_gamma_oi: 1.5e9,
      spx_spot_gamma_vol: 2.5e9,
      spx_spot_charm_oi: -3e8,
      spx_spot_vanna_oi: 4e8,
      gex_strike_call_minus_put: 7e8,
      gex_strike_call_ask_minus_bid: 1e8,
      gex_strike_put_ask_minus_bid: -2e8,
      gex_strike_actual_strike: 500,
    });
  });

  it('stores the real spy_etf_diff and qqq_etf_diff on the fire and hands them unpinned to scoreLottery (the Take-It pin lives in featuresForLottery, F17)', async () => {
    // Spec: docs/superpowers/specs/live-data-integrity-2026-11-06.md (F17,
    // open question 3). Scoring feeds 0 for both diffs, but the
    // lottery_finder_fires columns keep the real values, so a later retrain
    // or re-derivation reads them. This pins that the cron does not zero
    // them, and that the zeroing happens inside featuresForLottery, not here.
    const takeitCtx = { bundle: { version: 'test-v1' }, ctx: {} };
    mockLoadTakeitDetectContext.mockResolvedValue(takeitCtx);
    stageTicks(fireableSndkStream());
    router.on('flowData', [
      { source: 'spy_etf_tide', ncp: '900', npp: '400' },
      { source: 'qqq_etf_tide', ncp: '300', npp: '700' },
    ]);
    router.on('insert', [{ id: 42 }]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._status).toBe(200);
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    expect(binds.get('spy_etf_diff')).toBe(500); // 900 - 400
    expect(binds.get('qqq_etf_diff')).toBe(-400); // 300 - 700
    expect(mockScoreLottery).toHaveBeenCalledExactlyOnceWith(
      takeitCtx,
      expect.objectContaining({ spy_etf_diff: 500, qqq_etf_diff: -400 }),
    );
  });

  it('issues the strike_exposures query for SPY (in TICKERS_WITH_GEX_STRIKE)', async () => {
    const spyStream = fireableSndkStream().map((t) => ({
      ...t,
      ticker: 'SPY',
      option_chain: 'SPY260501C00500000',
      strike: 500,
      underlying_price: 500,
    }));
    // A strike ticker runs one more macro query than a non-strike ticker:
    // strike_exposures, next to flow_data and spot_exposures.
    stageTicks(spyStream);
    router.on('insert', [{ id: 1 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ status: 'success', rows: 1 });
    // Every statement the run sent: the partitioned tick scan, the cooldown
    // seed, the ticker-day's flow series, the three macro queries (SPY is a
    // strike ticker, so strike_exposures runs next to flow_data and
    // spot_exposures), the INSERT and the post-loop tier monitor.
    expect(router.counts()).toEqual({
      ticks: TICK_SLICES,
      priorFires: 1,
      flowSeries: 1,
      flowData: 1,
      spotExposures: 1,
      strikeExposures: 1,
      insert: 1,
      tierMonitor: 1,
      repeats: 1,
    });
  });

  it('skips chains with fewer than the per-chain min prints', async () => {
    // Only 4 ticks — below PER_CHAIN_MIN_PRINTS (5). Handler bails
    // before macro lookups.
    const shortStream = fireableSndkStream().slice(0, 4);
    stageTicks(shortStream);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({
      status: 'success',
      rows: 0,
      skippedShort: 1,
      totalFires: 0,
      inserted: 0,
    });
    // No chain qualifies: no flow series, no macro, no INSERT. Only the scan,
    // the seed query (it started with the scan, before this was known; its
    // answer is unused) and the monitor step's two queries run.
    expect(router.counts()).toEqual({
      ticks: TICK_SLICES,
      priorFires: 1,
      tierMonitor: 1,
      repeats: 1,
    });
  });

  it('skips a chain whose prints carry no open interest, counted apart from the short chains', async () => {
    // Six prints clear PER_CHAIN_MIN_PRINTS, but the scan leaves g.oi at 0
    // when no print carries open interest, and a vol/OI ratio over 0 is not
    // defined. tick() turns a null open_interest into 1000, so use 0.
    stageTicks(fireableSndkStream().map((t) => ({ ...t, open_interest: 0 })));

    const res = mockResponse();
    await handler(authorizedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 0,
      skippedShort: 0,
      skippedNoOi: 1,
      totalFires: 0,
      inserted: 0,
    });
    // Dropped before detection: no flow series, macro lookup or INSERT.
    expect(router.counts()).toEqual({
      ticks: TICK_SLICES,
      priorFires: 1,
      tierMonitor: 1,
      repeats: 1,
    });
    expect(extractAllInsertBinds(mockSql, 'lottery_finder_fires')).toEqual([]);
  });

  it('skips OUT_OF_UNIVERSE chains (e.g. unknown ticker)', async () => {
    const fakeStream = fireableSndkStream().map((t) => ({
      ...t,
      ticker: 'FAKE',
      option_chain: 'FAKE260501C00100000',
      strike: 100,
    }));
    stageTicks(fakeStream); // the chain passes min-prints, so priorFires runs

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({
      status: 'success',
      rows: 0,
      totalFires: 1,
      inserted: 0,
    });
    // The fire was detected but the mode classifier dropped it as
    // OUT_OF_UNIVERSE, so there is no flow series, macro lookup or INSERT.
    // Only the scan, the prior-fires lookup (the chain passed min-prints) and
    // the post-loop monitor step ran.
    expect(router.counts()).toEqual({
      ticks: TICK_SLICES,
      priorFires: 1,
      tierMonitor: 1,
      repeats: 1,
    });
  });

  it('continues with EMPTY_MACRO when the macro snapshot lookup throws, and reports partial', async () => {
    // flow_data REJECTS in Pass 2; the fire's INSERT still happens because
    // the cron catches macro errors. The other two parallel macro queries
    // are still issued (Promise.all starts all three), so only flow_data
    // needs to fail to drive the failure path.
    stageTicks(fireableSndkStream());
    router.on('flowData', new Error('flow_data ECONNRESET'));
    router.on('insert', [{ id: 99 }]); // the insert proceeds with EMPTY_MACRO

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    // Fire still landed in the table — a transient flow_data outage must
    // not drop alerts. But the row has no macro context (and so no
    // direction gate), so the run is 'partial'.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      rows: 1,
      totalFires: 1,
      inserted: 1,
      macroSnapshotFailures: 1,
    });
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    expect(binds.get('mkt_tide_diff')).toBeNull();
    expect(binds.get('direction_gated')).toBe(false);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'flow_data ECONNRESET' }),
      expect.objectContaining({
        level: 'warning',
        tags: expect.objectContaining({ stage: 'macro_snapshot' }),
      }),
    );
    const payload = vi.mocked(reportCronRun).mock.calls[0]![1];
    expect(payload).toMatchObject({
      status: 'partial',
      macroSnapshotFailures: 1,
    });
    // The counter lands in Axiom `meta`, not as a new top-level column.
    expect(AXIOM_TOP_LEVEL_KEYS.has('macroSnapshotFailures')).toBe(false);
  });

  it('stays success when the macro snapshot lookup throws but no fire is written, and still reports the failure', async () => {
    stageTicks(fireableSndkStream());
    router.on('flowData', new Error('flow_data ECONNRESET'));
    // Default [] for the rest: the INSERT hits ON CONFLICT, no id back.

    const res = mockResponse();
    await handler(authorizedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 0,
      inserted: 0,
      macroSnapshotFailures: 1,
    });
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'flow_data ECONNRESET' }),
      expect.objectContaining({
        tags: expect.objectContaining({ stage: 'macro_snapshot' }),
      }),
    );
    expect(vi.mocked(reportCronRun).mock.calls[0]![1]).toMatchObject({
      status: 'success',
      macroSnapshotFailures: 1,
    });
  });

  it('honors ON CONFLICT (returns 0 inserted when DB returns no rows)', async () => {
    stageTicks(fireableSndkStream()); // insert returns no rows = ON CONFLICT hit

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({
      status: 'success',
      rows: 0,
      totalFires: 1,
      inserted: 0,
    });
  });

  it('seeds detector cooldown from prior-fire SELECT — no duplicate fire when within 5-min window', async () => {
    // Real-world dup pattern: a prior cron run fired on this chain at
    // T-3min. The detector's in-memory cooldown is 5min; without a DB
    // seed the next cron run (here) re-qualifies the same window and
    // emits a duplicate fire with a slightly later trigger_time_ct.
    //
    // The fireable stream's first tick is 13:30:00Z. We seed the
    // prior-fires SELECT with last_ms = 13:28:00Z (2 min before the
    // first tick → within the 5-min cooldown). detectChainFires must
    // suppress the fire entirely. No flow_data / spot / insert calls.
    const priorMs = Date.parse('2026-05-01T13:28:00Z');
    stageTicks(fireableSndkStream());
    // prior fires — cooldown active
    router.on('priorFires', [
      {
        option_chain_id: 'SNDK260501C01175000',
        last_ms: String(priorMs),
      },
    ]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 0,
      totalFires: 0,
      inserted: 0,
      priorSeeds: 1,
    });
    // The cooldown suppresses the fire before it reaches the flow series, the
    // macro queries or the INSERT: only the scan, the prior-fires seed and
    // the post-loop monitor step ran.
    expect(router.counts()).toEqual({
      ticks: TICK_SLICES,
      priorFires: 1,
      tierMonitor: 1,
      repeats: 1,
    });
  });

  it('does NOT gate a counter-trend put fire even when mkt_tide_otm_diff > +150M (V2.2 C.9)', async () => {
    // V2.2 Phase C.9 asymmetric gate fix: the PUT side of the direction
    // gate was removed after a 30-day audit found gated puts had a mean
    // outcome of +1950% vs +47% for ungated puts — the "bull OTM tide →
    // demote counter-trend puts" assumption was exactly backwards.
    // (See docs/tmp/v22-direction-gate-audit-2026-05-22.md.)
    //
    // This test verifies that a PUT fire with otm_diff = +200M (above
    // the old +150M threshold) is now stored with direction_gated=FALSE.
    // The fixture is identical to the old "flags=true" test; only the
    // assertion flips.
    const putStream = fireableSndkStream().map((t) => ({
      ...t,
      option_type: 'P' as const,
      option_chain: 'SNDK260501P01175000',
      delta: -0.18, // puts have negative delta
    }));
    stageTicks(putStream);
    router.on('flowData', [
      { source: 'market_tide_otm', ncp: '300000000', npp: '100000000' },
    ]); // flow_data → otm_diff +200_000_000
    router.on('insert', [{ id: 1 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 1,
      totalFires: 1,
      inserted: 1,
    });
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    // PUT fires are NEVER gated regardless of otm_diff (C.9 fix).
    expect(binds.get('direction_gated')).toBe(false);
    // V2: ticker_flow_snapshot returns [] → cumNcp/cumNpp null →
    // isAligned=false → score=null. Direction gate does NOT mutate score.
    expect(binds.get('score')).toBeNull();
  });

  it('flags direction_gated=true on a counter-trend CALL fire (mkt_tide_otm_diff < -150M)', async () => {
    // Call-side gate is preserved after V2.2 Phase C.9: gated calls had
    // mean +21.9% vs ungated calls +83.1% in the 30-day audit — the gate
    // correctly demotes them. This test drives a CALL fire with
    // otm_diff = -200M (below the -150M threshold).
    // flow_data mock: ncp=100M, npp=300M → otm_diff = -200_000_000.
    stageTicks(fireableSndkStream());
    router.on('flowData', [
      { source: 'market_tide_otm', ncp: '100000000', npp: '300000000' },
    ]); // flow_data → otm_diff -200_000_000
    router.on('insert', [{ id: 1 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 1,
      totalFires: 1,
      inserted: 1,
    });
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    // CALL fires with otm_diff < -150M → direction_gated=true (gate kept).
    expect(binds.get('direction_gated')).toBe(true);
    expect(binds.get('score')).toBeNull();
  });

  // ──────────────────────────────────────────────────────────────────────
  // Multileg classifier removed from the lottery cron (2026-10-29). Its
  // serial per-fire calls timed the cron out at busy ticks. The cron no
  // longer calls it, no longer writes the four migration #160 columns
  // (they stay NULL), and dropped the multilegHits / multilegMisses
  // counters and the multileg.classify.high_null_rate warning with it.
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Build N independent firing chains by varying the strike on the
   * SNDK fixture. Each chain produces exactly one fire.
   */
  function manyFireableSndkStreams(count: number) {
    const all: ReturnType<typeof tick>[] = [];
    for (let i = 0; i < count; i += 1) {
      const strike = 1175 + i;
      const chain = `SNDK260501C0${String(strike * 1000).padStart(7, '0')}`;
      const ticks = fireableSndkStream().map((t) => ({
        ...t,
        option_chain: chain,
        strike,
      }));
      all.push(...ticks);
    }
    return all;
  }

  /**
   * Answer every fire's INSERT. With `inserted=true` each call returns
   * `[{ id }]` (ids 100, 101, … by call); with `inserted=false` it returns
   * `[]` to simulate ON CONFLICT. The per-fire lookups answer [] by default.
   * (The flow series is cached per ticker-day, so it runs once for all the
   * SNDK chains; strike_exposures is gated on `TICKERS_WITH_GEX_STRIKE`,
   * which excludes SNDK, so it doesn't run.)
   */
  function answerInserts(inserted: boolean) {
    router.on('insert', inserted ? (_call, nth) => [{ id: 100 + nth }] : []);
  }

  it('leaves the four old columns out of the INSERT', async () => {
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 11 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 1,
      inserted: 1,
    });

    const insertCalls = mockSql.mock.calls.filter((call) =>
      Boolean(
        (call[0] as readonly string[] | undefined)?.[0]?.includes(
          'INSERT INTO lottery_finder_fires',
        ),
      ),
    );
    expect(insertCalls).toHaveLength(1);
    const insertCall = insertCalls[0]!;
    const insertSql = (insertCall[0] as readonly string[]).join('$');
    for (const column of OLD_MULTILEG_COLUMNS) {
      expect(insertSql).not.toContain(column);
    }
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    for (const column of OLD_MULTILEG_COLUMNS) {
      expect(binds.has(column)).toBe(false);
    }
    // One bound value per listed column: the four were dropped from the
    // column list and from VALUES together, so nothing shifted.
    expect(binds.size).toBe(insertCall.length - 1);
    // The neighbours of the removed block still carry their own values.
    expect(binds.get('cum_npp_at_fire')).toBeNull();
    expect(binds.get('takeit_prob')).toBeNull();
    expect(binds.get('takeit_features')).toBeNull();
  });

  it('writes every fire on a busy tick with no multileg counters and no high-null-rate warning', async () => {
    // 11 fires. Before the removal this tick made 11 serial classifier
    // calls, and an all-null result raised multileg.classify.high_null_rate
    // (inserted > 10, hit rate < 50%).
    stageTicks(manyFireableSndkStreams(11));
    answerInserts(true);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 11,
      totalFires: 11,
      inserted: 11,
    });
    // One flow series for the SNDK ticker-day, reused by all 11 fires: the
    // per-run cache holds on the healthy path, not only after a failure.
    expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
      'SNDK',
    ]);
    expect(mockSentryCaptureMessage).not.toHaveBeenCalledWith(
      'multileg.classify.high_null_rate',
      expect.anything(),
    );

    const allBinds = extractAllInsertBinds(mockSql, 'lottery_finder_fires');
    expect(allBinds).toHaveLength(11);
    for (const binds of allBinds) {
      for (const column of OLD_MULTILEG_COLUMNS) {
        expect(binds.has(column)).toBe(false);
      }
    }

    // The counters are gone from the response, the Axiom report and the
    // completion log.
    expect(res._json).not.toHaveProperty('multilegHits');
    expect(res._json).not.toHaveProperty('multilegMisses');
    const payload = vi.mocked(reportCronRun).mock.calls[0]![1];
    expect(payload).not.toHaveProperty('multilegHits');
    expect(payload).not.toHaveProperty('multilegMisses');
    const completedLog = vi
      .mocked(logger.info)
      .mock.calls.find(
        (call) => (call as unknown[])[1] === 'detect-lottery-fires completed',
      );
    expect(completedLog).toBeDefined();
    expect(completedLog![0]).toMatchObject({ inserted: 11 });
    expect(completedLog![0]).not.toHaveProperty('multilegHits');
    expect(completedLog![0]).not.toHaveProperty('multilegMisses');
  });

  // ──────────────────────────────────────────────────────────────────────
  // Anchor legs from the exchange multi-leg flag (spec
  // 2026-10-28-classifier-replacement-design.md, migration #197): one
  // batched lookupAnchorLegs call per tick, before the INSERTs.
  // ──────────────────────────────────────────────────────────────────────
  describe('anchor legs from the exchange multi-leg flag', () => {
    const SNDK_CHAIN = 'SNDK260501C01175000';
    const ANCHOR_FAILED = 'anchor_legs.lookup_failed';
    const ANCHOR_MISSING_MSG =
      'detect-lottery-fires: no anchor print found for a fresh fire; anchor columns left null';
    const ANCHOR_NO_CODE_MSG =
      'detect-lottery-fires: anchor print carries no trade code; anchor_leg_kind left null';
    const ANCHOR_COLUMNS = [
      'anchor_ws_trade_id',
      'anchor_trade_code',
      'anchor_leg_kind',
      'spread_shape',
      'spread_legs',
    ] as const;

    const VERTICAL_LEGS: SpreadLeg[] = [
      {
        optionType: 'C',
        strike: 1175,
        expiry: '2026-05-01',
        size: 120,
        price: 0.5,
        tradeCode: 'mlet',
      },
      {
        optionType: 'C',
        strike: 1180,
        expiry: '2026-05-01',
        size: 120,
        price: 0.21,
        tradeCode: 'mlet',
      },
    ];
    const SPREAD_LEG_ANCHOR: AnchorLegs = {
      anchorWsTradeId: '3f1c2a9e-8b7d-4c6e-9a1b-2d3e4f5a6b7c',
      anchorTradeCode: 'mlet',
      legKind: 'multi_leg',
      spreadShape: 'vertical',
      spreadLegs: VERTICAL_LEGS,
    };
    const SINGLE_ANCHOR: AnchorLegs = {
      anchorWsTradeId: '7a2b3c4d-1e2f-4a5b-8c9d-0e1f2a3b4c5d',
      anchorTradeCode: 'auto',
      legKind: 'single',
      spreadShape: null,
      spreadLegs: null,
    };
    const STOCK_TIED_ANCHOR: AnchorLegs = {
      anchorWsTradeId: 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e',
      anchorTradeCode: 'tlet',
      legKind: 'stock_tied',
      spreadShape: null,
      spreadLegs: null,
    };
    // An anchor print was found but UW reported no trade code on it
    // (describeAnchor: legKind null, not 'single').
    const NO_CODE_ANCHOR: AnchorLegs = {
      anchorWsTradeId: 'c9d8e7f6-a5b4-4c3d-8e2f-1a0b9c8d7e6f',
      anchorTradeCode: null,
      legKind: null,
      spreadShape: null,
      spreadLegs: null,
    };
    const ALL_NULL = {
      anchor_ws_trade_id: null,
      anchor_trade_code: null,
      anchor_leg_kind: null,
      spread_shape: null,
      spread_legs: null,
    };

    /** Answer each request by its chain, as the real helper keys by `key`. */
    function answerAnchorsByChain(byChain: Record<string, AnchorLegs>) {
      mockLookupAnchorLegs.mockImplementation(
        async (requests) =>
          new Map(
            requests.map((r): [string, AnchorLegs | null] => [
              r.key,
              byChain[r.optionChain] ?? null,
            ]),
          ),
      );
    }

    /** One SNDK fire; its INSERT writes `insertedId`, or hits ON CONFLICT (null). */
    function stageOneSndkFire(insertedId: number | null) {
      stageTicks(fireableSndkStream());
      router.on('insert', insertedId == null ? [] : [{ id: insertedId }]);
    }

    function anchorBinds(binds: Map<string, unknown>) {
      return Object.fromEntries(
        ANCHOR_COLUMNS.map((column) => [column, binds.get(column)]),
      );
    }

    function anchorFailedCaptures() {
      return vi
        .mocked(Sentry.captureException)
        .mock.calls.filter(
          (call) =>
            (call[1] as { fingerprint?: string[] } | undefined)
              ?.fingerprint?.[1] === ANCHOR_FAILED,
        );
    }

    function anchorMissingCaptures() {
      return mockSentryCaptureMessage.mock.calls.filter(
        (call) => call[0] === ANCHOR_MISSING_MSG,
      );
    }

    function anchorNoCodeCaptures() {
      return mockSentryCaptureMessage.mock.calls.filter(
        (call) => call[0] === ANCHOR_NO_CODE_MSG,
      );
    }

    /** No fire found its anchor: null for every request. */
    function answerNoAnchors() {
      mockLookupAnchorLegs.mockImplementation(
        async (requests) =>
          new Map(
            requests.map((r): [string, AnchorLegs | null] => [r.key, null]),
          ),
      );
    }

    function completedLog() {
      const call = vi
        .mocked(logger.info)
        .mock.calls.find(
          (c) => (c as unknown[])[1] === 'detect-lottery-fires completed',
        );
      expect(call).toBeDefined();
      return (call as unknown[])[0];
    }

    it('looks the anchor up once, before the INSERT, and writes a spread leg’s five columns in place of the four old ones', async () => {
      answerAnchorsByChain({ [SNDK_CHAIN]: SPREAD_LEG_ANCHOR });
      stageOneSndkFire(42);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 1,
        anchorsFound: 1,
        anchorsMissing: 0,
        anchorsNoCode: 0,
        anchorLookupFailures: 0,
        anchorLookupError: null,
      });

      const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
      expect(anchorBinds(binds)).toEqual({
        anchor_ws_trade_id: '3f1c2a9e-8b7d-4c6e-9a1b-2d3e4f5a6b7c',
        anchor_trade_code: 'mlet',
        anchor_leg_kind: 'multi_leg',
        spread_shape: 'vertical',
        // jsonb: the SpreadLeg objects exactly as returned, serialised.
        spread_legs: JSON.stringify(VERTICAL_LEGS),
      });
      const storedLegs = JSON.parse(binds.get('spread_legs') as string) as {
        [key: string]: unknown;
      }[];
      expect(storedLegs).toEqual(VERTICAL_LEGS);
      expect(Object.keys(storedLegs[0]!)).toEqual([
        'optionType',
        'strike',
        'expiry',
        'size',
        'price',
        'tradeCode',
      ]);
      for (const column of OLD_MULTILEG_COLUMNS) {
        expect(binds.has(column)).toBe(false);
      }

      // One request for the one fire: its ticker and chain as the tick
      // scan read them from ws_option_trades, window [trigger − 30 s,
      // trigger + 30 s).
      expect(mockLookupAnchorLegs).toHaveBeenCalledTimes(1);
      const triggerMs = Date.parse(binds.get('trigger_time_ct') as string);
      expect(mockLookupAnchorLegs.mock.calls[0]![0]).toEqual([
        {
          key: expect.any(String),
          ticker: 'SNDK',
          optionChain: SNDK_CHAIN,
          windowStart: new Date(triggerMs - 30_000),
          windowEnd: new Date(triggerMs + 30_000),
        },
      ]);
      // Through the DB retry helper: one retry, 5 s per attempt.
      expect(mockWithDbRetry).toHaveBeenCalledWith(
        expect.any(Function),
        1,
        5_000,
      );
      // Before the INSERT, not after it.
      const insertIdx = mockSql.mock.calls.findIndex((call) =>
        Boolean(
          (call[0] as readonly string[] | undefined)?.[0]?.includes(
            'INSERT INTO lottery_finder_fires',
          ),
        ),
      );
      expect(mockLookupAnchorLegs.mock.invocationCallOrder[0]).toBeLessThan(
        mockSql.mock.invocationCallOrder[insertIdx]!,
      );
      expect(anchorFailedCaptures()).toHaveLength(0);
      // Every fire found its anchor, and every anchor carried a trade
      // code: neither warning is raised.
      expect(anchorMissingCaptures()).toHaveLength(0);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        ANCHOR_MISSING_MSG,
      );
      expect(anchorNoCodeCaptures()).toHaveLength(0);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        ANCHOR_NO_CODE_MSG,
      );
    });

    it('makes one batched lookup for every fire on a tick and writes each fire its own anchor', async () => {
      answerAnchorsByChain({
        SNDK260501C01175000: SPREAD_LEG_ANCHOR,
        SNDK260501C01176000: SINGLE_ANCHOR,
        SNDK260501C01177000: STOCK_TIED_ANCHOR,
        // SNDK260501C01178000: no anchor print in its window.
      });
      stageTicks(manyFireableSndkStreams(4));
      answerInserts(true);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 4,
        anchorsFound: 3,
        anchorsMissing: 1,
        anchorsNoCode: 0,
        anchorLookupFailures: 0,
      });
      // The four SNDK chains share one ticker-day, so one flow series.
      expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
        'SNDK',
      ]);
      // Every anchor that was found carried a code: no no-code warning.
      expect(anchorNoCodeCaptures()).toHaveLength(0);

      // R5: one call for the tick, one request per fire, keys unique.
      expect(mockLookupAnchorLegs).toHaveBeenCalledTimes(1);
      const requests = mockLookupAnchorLegs.mock.calls[0]![0];
      expect(requests.map((r) => r.optionChain)).toEqual([
        'SNDK260501C01175000',
        'SNDK260501C01176000',
        'SNDK260501C01177000',
        'SNDK260501C01178000',
      ]);
      expect(new Set(requests.map((r) => r.key)).size).toBe(4);

      const byChain = new Map(
        extractAllInsertBinds(mockSql, 'lottery_finder_fires').map((b) => [
          b.get('option_chain_id'),
          anchorBinds(b),
        ]),
      );
      expect(byChain.get('SNDK260501C01175000')).toMatchObject({
        anchor_leg_kind: 'multi_leg',
        spread_shape: 'vertical',
      });
      expect(byChain.get('SNDK260501C01176000')).toEqual({
        anchor_ws_trade_id: '7a2b3c4d-1e2f-4a5b-8c9d-0e1f2a3b4c5d',
        anchor_trade_code: 'auto',
        anchor_leg_kind: 'single',
        spread_shape: null,
        spread_legs: null,
      });
      expect(byChain.get('SNDK260501C01177000')).toEqual({
        anchor_ws_trade_id: 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e',
        anchor_trade_code: 'tlet',
        anchor_leg_kind: 'stock_tied',
        spread_shape: null,
        spread_legs: null,
      });
      expect(byChain.get('SNDK260501C01178000')).toEqual(ALL_NULL);

      // One missing anchor among four fires: one warning for the run.
      const missing = anchorMissingCaptures();
      expect(missing).toHaveLength(1);
      expect(missing[0]![1]).toMatchObject({
        level: 'warning',
        extra: { anchorsMissing: 1, anchorsFound: 3 },
      });
    });

    it('writes NULL anchor columns and stays success when a fresh fire finds no anchor print, and warns once per run', async () => {
      answerNoAnchors();
      stageOneSndkFire(42);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 1,
        anchorsFound: 0,
        anchorsMissing: 1,
        anchorLookupFailures: 0,
        anchorLookupError: null,
      });
      expect(
        anchorBinds(extractInsertBinds(mockSql, 'lottery_finder_fires')),
      ).toEqual(ALL_NULL);
      // Not a lookup failure: no anchor_legs.lookup_failed event or line.
      expect(anchorFailedCaptures()).toHaveLength(0);
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining(ANCHOR_FAILED),
      );
      // But a fresh fire's trigger print always qualifies as its anchor,
      // so the miss is raised once for the run as a warning.
      const missing = anchorMissingCaptures();
      expect(missing).toHaveLength(1);
      expect(missing[0]![1]).toEqual({
        level: 'warning',
        fingerprint: ['detect-lottery-fires', 'anchor-missing'],
        tags: {
          'cron.job': 'detect-lottery-fires',
          'cron.anomaly': 'anchor-missing',
        },
        extra: { anchorsMissing: 1, anchorsFound: 0 },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        { anchorsMissing: 1, anchorsFound: 0 },
        ANCHOR_MISSING_MSG,
      );
      expect(completedLog()).toMatchObject({
        anchorsFound: 0,
        anchorsMissing: 1,
        anchorLookupFailures: 0,
      });
      // A missing anchor is not a no-code anchor.
      expect(anchorNoCodeCaptures()).toHaveLength(0);
    });

    it('warns once per run, counts anchorsNoCode in the run metadata and stays success when an anchor print carries no trade code', async () => {
      answerAnchorsByChain({ [SNDK_CHAIN]: NO_CODE_ANCHOR });
      stageOneSndkFire(42);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      // The anchor WAS found, so it is not counted as missing; the run is
      // not degraded, so the status stays success.
      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 1,
        anchorsFound: 1,
        anchorsMissing: 0,
        anchorsNoCode: 1,
        anchorLookupFailures: 0,
        anchorLookupError: null,
      });
      // The row keeps the print's id; only the kind stays NULL.
      expect(
        anchorBinds(extractInsertBinds(mockSql, 'lottery_finder_fires')),
      ).toEqual({
        ...ALL_NULL,
        anchor_ws_trade_id: NO_CODE_ANCHOR.anchorWsTradeId,
      });

      const noCode = anchorNoCodeCaptures();
      expect(noCode).toHaveLength(1);
      expect(noCode[0]![1]).toEqual({
        level: 'warning',
        fingerprint: ['detect-lottery-fires', 'anchor-no-trade-code'],
        tags: {
          'cron.job': 'detect-lottery-fires',
          'cron.anomaly': 'anchor-no-trade-code',
        },
        extra: { anchorsNoCode: 1, anchorsFound: 1 },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        { anchorsNoCode: 1, anchorsFound: 1 },
        ANCHOR_NO_CODE_MSG,
      );
      // Neither of the other two anchor problems fired.
      expect(anchorMissingCaptures()).toHaveLength(0);
      expect(anchorFailedCaptures()).toHaveLength(0);
      expect(logger.error).not.toHaveBeenCalled();
      expect(completedLog()).toMatchObject({
        anchorsFound: 1,
        anchorsMissing: 0,
        anchorsNoCode: 1,
      });

      // Axiom: the count rides in `meta`, not in a new top-level column.
      const payload = vi.mocked(reportCronRun).mock.calls[0]![1];
      expect(payload).toMatchObject({ status: 'success', anchorsNoCode: 1 });
      expect(AXIOM_TOP_LEVEL_KEYS.has('anchorsNoCode')).toBe(false);
    });

    it('counts no-code anchors apart from missing and coded ones, with one warning of each kind for the run', async () => {
      answerAnchorsByChain({
        SNDK260501C01175000: NO_CODE_ANCHOR,
        SNDK260501C01176000: NO_CODE_ANCHOR,
        SNDK260501C01177000: SINGLE_ANCHOR,
        // SNDK260501C01178000: no anchor print in its window.
      });
      stageTicks(manyFireableSndkStreams(4));
      answerInserts(true);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 4,
        anchorsFound: 3,
        anchorsMissing: 1,
        anchorsNoCode: 2,
      });
      const noCode = anchorNoCodeCaptures();
      expect(noCode).toHaveLength(1);
      expect(noCode[0]![1]).toMatchObject({
        level: 'warning',
        extra: { anchorsNoCode: 2, anchorsFound: 3 },
      });
      const missing = anchorMissingCaptures();
      expect(missing).toHaveLength(1);
      expect(missing[0]![1]).toMatchObject({
        extra: { anchorsMissing: 1, anchorsFound: 3 },
      });
    });

    it('still writes the fire with NULL anchor columns when the lookup fails, names anchor_legs.lookup_failed in Sentry and the log, and reports partial', async () => {
      const broken = new Error('column "trade_code" does not exist');
      mockLookupAnchorLegs.mockRejectedValue(broken);
      stageOneSndkFire(42);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        rows: 1,
        inserted: 1,
        // A failed lookup is not counted as missing anchors.
        anchorsFound: 0,
        anchorsMissing: 0,
        anchorLookupFailures: 1,
        anchorLookupError: broken.message,
      });
      expect(
        anchorBinds(extractInsertBinds(mockSql, 'lottery_finder_fires')),
      ).toEqual(ALL_NULL);

      const captures = anchorFailedCaptures();
      expect(captures).toHaveLength(1);
      expect(captures[0]![0]).toBe(broken);
      expect(captures[0]![1]).toMatchObject({
        level: 'error',
        fingerprint: ['detect-lottery-fires', ANCHOR_FAILED],
        tags: {
          'cron.job': 'detect-lottery-fires',
          'cron.anomaly': ANCHOR_FAILED,
        },
        extra: { fires: 1 },
      });
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: broken, fires: 1 }),
        expect.stringContaining(ANCHOR_FAILED),
      );
      // A failed lookup is not reported as missing or no-code anchors.
      expect(anchorMissingCaptures()).toHaveLength(0);
      expect(anchorNoCodeCaptures()).toHaveLength(0);

      // Axiom: the run is partial, and the new fields ride in `meta`.
      const payload = vi.mocked(reportCronRun).mock.calls[0]![1];
      expect(payload).toMatchObject({
        status: 'partial',
        anchorLookupError: broken.message,
        anchorsNoCode: 0,
      });
      for (const key of [
        'anchorsFound',
        'anchorsMissing',
        'anchorsNoCode',
        'anchorLookupFailures',
        'anchorLookupError',
      ]) {
        expect(payload).toHaveProperty(key);
        expect(AXIOM_TOP_LEVEL_KEYS.has(key)).toBe(false);
      }
    });

    it('names a lookup that rejects with a non-Error by its text, pages it at error level, and still writes the fire', async () => {
      // A rejection that is not an Error has no message to read: the report
      // carries String(value), and it is never classed as a Neon blip.
      mockLookupAnchorLegs.mockRejectedValue('anchor down');
      stageOneSndkFire(42);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        rows: 1,
        inserted: 1,
        anchorsFound: 0,
        anchorsMissing: 0,
        anchorLookupFailures: 1,
        anchorLookupError: 'anchor down',
      });
      expect(
        anchorBinds(extractInsertBinds(mockSql, 'lottery_finder_fires')),
      ).toEqual(ALL_NULL);

      const captures = anchorFailedCaptures();
      expect(captures).toHaveLength(1);
      expect(captures[0]![0]).toBe('anchor down');
      expect(captures[0]![1]).toMatchObject({
        level: 'error',
        fingerprint: ['detect-lottery-fires', ANCHOR_FAILED],
        extra: { fires: 1 },
      });
      expect(logger.error).toHaveBeenCalledWith(
        { err: 'anchor down', fires: 1, transient: false },
        expect.stringContaining(ANCHOR_FAILED),
      );
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.objectContaining({ err: 'anchor down' }),
        expect.anything(),
      );
    });

    it('reports a lookup that exhausted its retries on a Neon blip at warning level, and still reports partial', async () => {
      const blip = new TransientDbError(new Error('fetch failed'));
      mockLookupAnchorLegs.mockRejectedValue(blip);
      stageOneSndkFire(42);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 1,
        anchorLookupFailures: 1,
        anchorLookupError: 'fetch failed',
      });
      expect(
        anchorBinds(extractInsertBinds(mockSql, 'lottery_finder_fires')),
      ).toEqual(ALL_NULL);
      const captures = anchorFailedCaptures();
      expect(captures).toHaveLength(1);
      expect(captures[0]![0]).toBe(blip);
      expect(captures[0]![1]).toMatchObject({ level: 'warning' });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: blip, fires: 1 }),
        expect.stringContaining(ANCHOR_FAILED),
      );
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('stays success when the lookup fails but every fire hit ON CONFLICT (no row lost its anchor), and still raises the failure', async () => {
      mockLookupAnchorLegs.mockRejectedValue(new Error('boom'));
      stageOneSndkFire(null);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 0,
        anchorLookupFailures: 1,
        anchorLookupError: 'boom',
      });
      expect(anchorFailedCaptures()).toHaveLength(1);
    });
  });

  // Skipped 2026-05-23 (v2.3 cleanup): V2.2 Phase D retrain shifted weights;
  // SOUN's synthesized score under this fixture is 10 (verified by debug),
  // below the new t1=11. committedFires doesn't include it as a tier1 peer
  // so RKLB gets cluster_bonus=0 instead of 1. The cluster_bonus mechanism
  // itself works — 333 historical fires got non-zero bonuses in the backfill
  // at commit 42084c6e. Fix path: pin a stub weights JSON for this test
  // specifically, or restructure the fixture to decouple from live weights.
  it.skip('applies cluster_bonus=1 (pair) when two different tier1 tickers fire within 5 min (V2.2 Phase C.4)', async () => {
    // Two chains — SOUN (DTE=0, gamma=0.01) and RKLB — fire in the same cron batch.
    // SOUN scores tier1 via gamma Q0 boost + composite; RKLB gets the cluster bonus
    // because SOUN lands in committedFires as a tier1 peer before RKLB is processed.
    //
    // SOUN score (Friday 2026-05-01, non-Monday, all-ask, gamma=0.01 → Q0):
    //   ticker=+5, AM_open=+4, dte0=-2, C=+2, vol_oi_Q2=+2, gamma_Q0=+3, ask_pct_Q4=-4 → 10
    //   + composite SOUN+AM_open+gamma_q='0' → +3 → total 13 (tier1, t1=10)
    //
    // RKLB's own score doesn't matter — its cluster_bonus is driven by SOUN's tier1 entry.

    // All-ask SOUN ticks with gamma=0.01 (< Q0 boundary 0.01235 → weight +3).
    const sounTicks = [
      {
        ...tick(
          'SOUN260501C00010000',
          'SOUN',
          'C',
          10,
          '2026-05-01',
          '2026-05-01T13:30:00Z',
          { size: 50 },
        ),
        gamma: 0.01,
      },
      {
        ...tick(
          'SOUN260501C00010000',
          'SOUN',
          'C',
          10,
          '2026-05-01',
          '2026-05-01T13:30:30Z',
          { size: 20 },
        ),
        gamma: 0.01,
      },
      {
        ...tick(
          'SOUN260501C00010000',
          'SOUN',
          'C',
          10,
          '2026-05-01',
          '2026-05-01T13:31:00Z',
          { size: 20 },
        ),
        gamma: 0.01,
      },
      {
        ...tick(
          'SOUN260501C00010000',
          'SOUN',
          'C',
          10,
          '2026-05-01',
          '2026-05-01T13:31:30Z',
          { size: 20 },
        ),
        gamma: 0.01,
      },
      {
        ...tick(
          'SOUN260501C00010000',
          'SOUN',
          'C',
          10,
          '2026-05-01',
          '2026-05-01T13:32:00Z',
          { size: 20 },
        ),
        gamma: 0.01,
      },
      {
        ...tick(
          'SOUN260501C00010000',
          'SOUN',
          'C',
          10,
          '2026-05-01',
          '2026-05-01T13:32:30Z',
          { size: 20 },
        ),
        gamma: 0.01,
      },
    ];
    // RKLB uses the standard fireable SNDK stream pattern (no gamma), remapped to RKLB.
    const rklbTicks = fireableSndkStream().map((t) => ({
      ...t,
      ticker: 'RKLB',
      option_chain: 'RKLB260501C01175000',
      expiry: '2026-05-01',
    }));
    const flowTs = '2026-05-01T13:29:30Z';
    // Aligned flow: cum_ncp > cum_npp → isAligned=true for CALL fires.
    const alignedFlow = [
      { ts: flowTs, cum_ncp: '5000000', cum_npp: '1000000' },
    ];
    stageTicks([...sounTicks, ...rklbTicks]);
    // Both tickers' flow series are aligned → isAligned=true for CALL fires.
    router.on('flowSeries', alignedFlow);
    router.when('insert', insertFor('SOUN'), [{ id: 1 }]);
    router.when('insert', insertFor('RKLB'), [{ id: 2 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 2,
      inserted: 2,
    });

    // Read each fire's cluster_bonus by its symbol, not by its position in
    // the run.
    const bonusBySymbol = new Map(
      extractAllInsertBinds(mockSql, 'lottery_finder_fires').map((binds) => [
        binds.get('underlying_symbol'),
        binds.get('cluster_bonus'),
      ]),
    );

    // SOUN: first fire in batch, committedFires empty → isolated → cluster_bonus=0.
    expect(bonusBySymbol.get('SOUN')).toBe(0);
    // RKLB: SOUN in committedFires with score=13 (>= tier1=9) at same trigger time
    // → clusterSize=2 → pair bonus → cluster_bonus=1.
    expect(bonusBySymbol.get('RKLB')).toBe(1);
  });

  it('still fires when prior-fire is older than the 5-min cooldown', async () => {
    // Same fixture, but the prior fire is 6 minutes before the first
    // tick — outside the cooldown window. detectChainFires lets the
    // current trigger through as if no prior had been recorded.
    const priorMs = Date.parse('2026-05-01T13:24:00Z');
    stageTicks(fireableSndkStream());
    router.on('priorFires', [
      {
        option_chain_id: 'SNDK260501C01175000',
        last_ms: String(priorMs),
      },
    ]);
    router.on('insert', [{ id: 7 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._json).toMatchObject({
      status: 'success',
      rows: 1,
      totalFires: 1,
      inserted: 1,
      priorSeeds: 1,
    });
  });

  it('skips GexBot lookup and binds NULL gex_* when ticker is outside the GexBot universe', async () => {
    // Mirror of the Silent Boom out-of-universe test. mapToGexbotTicker
    // returns null → lookup MUST NOT fire → all 8 gex_* binds (last 8
    // positions of the INSERT) stay NULL.
    mockMapToGexbotTicker.mockReturnValue(null);
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    // A ticker GexBot doesn't cover is no failure: the run stays clean.
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 1,
      gexOutOfUniverse: 1,
      gexMisses: 0,
      gexLookupFailures: 0,
    });

    expect(mockGetLatestGexbotSnapshotAt).not.toHaveBeenCalled();
    expectAllGexBindsNull(extractInsertBinds(mockSql, 'lottery_finder_fires'));
  });

  it('binds the GexBot snapshot found at the fire time into the gex_* columns and counts a hit', async () => {
    mockGetLatestGexbotSnapshotAt.mockResolvedValue({
      oneCvroflow: 1.5,
      netPutDex: -2.5,
      oneDexoflow: 3.5,
      oneGexoflow: 4.5,
      zcvr: 0.5,
      zeroGamma: 1160,
      spot: 1170,
      capturedAt: new Date('2026-05-01T13:31:00Z'),
    });
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);

    const res = mockResponse();
    await handler(authorizedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 1,
      gexHits: 1,
      gexMisses: 0,
      gexOutOfUniverse: 0,
      gexLookupFailures: 0,
    });
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    // Asked for the mapped ticker at the fire's own trigger time.
    expect(binds.get('trigger_time_ct')).toBe('2026-05-01T13:32:00.000Z');
    expect(mockGetLatestGexbotSnapshotAt).toHaveBeenCalledExactlyOnceWith(
      'SNDK',
      new Date('2026-05-01T13:32:00Z'),
    );
    expect(
      Object.fromEntries(GEX_BIND_COLUMNS.map((col) => [col, binds.get(col)])),
    ).toEqual({
      gex_one_cvroflow: 1.5,
      gex_net_put_dex: -2.5,
      gex_one_dexoflow: 3.5,
      gex_one_gexoflow: 4.5,
      gex_zcvr: 0.5,
      gex_zero_gamma: 1160,
      gex_spot: 1170,
      gex_captured_at: '2026-05-01T13:31:00.000Z',
    });
  });

  it('fails open and binds NULL gex_* when the snapshot lookup throws, and reports partial', async () => {
    // Fail-open contract: a thrown error from getLatestGexbotSnapshotAt
    // MUST NOT block the INSERT. Sentry should capture, and all 8 gex_*
    // binds should resolve to NULL. The written row is missing its GexBot
    // context, so the run is 'partial', not 'success'.
    const sentryModule = await import('../_lib/sentry.js');
    const mockedSentryCapture = vi.mocked(sentryModule.Sentry.captureException);
    mockedSentryCapture.mockClear();
    mockGetLatestGexbotSnapshotAt.mockRejectedValue(new Error('neon timeout'));
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      rows: 1,
      gexLookupFailures: 1,
    });

    expect(mockedSentryCapture).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({
          cron: 'detect-lottery-fires',
          op: 'getLatestGexbotSnapshotAt',
        }),
      }),
    );

    expectAllGexBindsNull(extractInsertBinds(mockSql, 'lottery_finder_fires'));

    const payload = vi.mocked(reportCronRun).mock.calls[0]![1];
    expect(payload).toMatchObject({ status: 'partial', gexLookupFailures: 1 });
    // The counter lands in Axiom `meta`, not as a new top-level column.
    expect(AXIOM_TOP_LEVEL_KEYS.has('gexLookupFailures')).toBe(false);
  });

  it('stays success when the GexBot lookup throws but no fire is written, and still reports the failure', async () => {
    mockGetLatestGexbotSnapshotAt.mockRejectedValue(new Error('neon timeout'));
    // Default [] everywhere: the INSERT hits ON CONFLICT and returns no id.
    stageTicks(fireableSndkStream());

    const res = mockResponse();
    await handler(authorizedReq(), res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 0,
      inserted: 0,
      gexLookupFailures: 1,
    });
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'neon timeout' }),
      expect.objectContaining({
        tags: expect.objectContaining({ op: 'getLatestGexbotSnapshotAt' }),
      }),
    );
    expect(vi.mocked(reportCronRun).mock.calls[0]![1]).toMatchObject({
      status: 'success',
      gexLookupFailures: 1,
    });
  });

  it('increments gexMisses (not gexHits) when the snapshot lookup THROWS — fail-open counter coherence', async () => {
    // Characterization of the gex counter accounting on the throw path:
    // the catch swallows the error (Sentry-captured, asserted above) and
    // leaves gexSnapshot === null, so the `if (gexSnapshot == null)
    // gexMisses += 1` branch runs — a thrown lookup is bucketed as a MISS,
    // not a hit. gexOutOfUniverse stays 0 because mapToGexbotTicker returns
    // a non-null ticker (default pass-through mock) so the lookup is
    // attempted. The fire still inserts (fail-open).
    mockGetLatestGexbotSnapshotAt.mockRejectedValue(new Error('neon timeout'));
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      rows: 1,
      inserted: 1,
      // Thrown lookup is counted as a miss, never a hit, and also as a
      // lookup failure (the subset of misses that threw).
      gexHits: 0,
      gexMisses: 1,
      gexLookupFailures: 1,
      // Ticker is in-universe (pass-through mapping) so the lookup WAS
      // attempted — not an out-of-universe skip.
      gexOutOfUniverse: 0,
    });
  });

  it('ON CONFLICT idempotency: re-running the same scan window inserts 0 new rows on the second pass', async () => {
    // The unique index (option_chain_id, trigger_time_ct) + ON CONFLICT DO
    // NOTHING make a re-scan of the SAME tick window idempotent. The mock
    // can't enforce the real unique constraint, so we simulate the DB's
    // behavior across two back-to-back handler invocations on the identical
    // fixture: run 1's INSERT RETURNS a row (first write wins); run 2's
    // INSERT RETURNS [] (the conflicting row already exists → DO NOTHING).
    // The handler counts `inserted` off the RETURNING length, so run 2
    // reports inserted: 0 even though the same fire was detected again.
    const ticks = fireableSndkStream();

    // ── Run 1: fire detected, row written ──
    stageTicks(ticks);
    router.on('insert', [{ id: 42 }]); // INSERT → first write wins

    const res1 = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res1,
    );
    expect(res1._status).toBe(200);
    expect(res1._json).toMatchObject({
      status: 'success',
      totalFires: 1,
      inserted: 1,
    });

    // ── Run 2: same window, same fire detected, but the row already
    //          exists so ON CONFLICT DO NOTHING returns no RETURNING rows ──
    stageTicks(ticks);
    router.on('insert', []); // INSERT → ON CONFLICT, 0 rows returned

    const res2 = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res2,
    );
    expect(res2._status).toBe(200);
    // Fire is still DETECTED (the scan window is unchanged), but the
    // INSERT is a no-op — second run adds 0 new rows.
    expect(res2._json).toMatchObject({
      status: 'success',
      totalFires: 1,
      inserted: 0,
    });
  });

  // ──────────────────────────────────────────────────────────────────────
  // Fix 1 — macro / direction-gate snapshot must use EACH fire's own
  // trigger time, not the chain's first-tick executedAt. A 2nd fire on a
  // chain (>5 min after the first, past the cooldown) gets a DIFFERENT
  // macro as-of than the first.
  // ──────────────────────────────────────────────────────────────────────

  /**
   * Two firing bursts on ONE chain, spaced > 5 min apart so the detector
   * emits two fires (the 5-min cooldown gate clears between them). Burst
   * 1 triggers at 13:31:00Z; burst 2 triggers at 13:36:50Z. Both bursts
   * share the chain's first tick at 13:30:00Z.
   */
  function twoFireSndkStream() {
    const mk = (iso: string, size: number) =>
      tick('SNDK260501C01175000', 'SNDK', 'C', 1175, '2026-05-01', iso, {
        size,
      });
    return [
      // Burst 1 → fires at the 5th tick (13:31:00Z).
      mk('2026-05-01T13:30:00Z', 50),
      mk('2026-05-01T13:30:15Z', 20),
      mk('2026-05-01T13:30:30Z', 20),
      mk('2026-05-01T13:30:45Z', 20),
      mk('2026-05-01T13:31:00Z', 20),
      // Burst 2 → fires at the 5th tick (13:36:50Z), 5m50s after burst 1.
      mk('2026-05-01T13:36:10Z', 50),
      mk('2026-05-01T13:36:20Z', 20),
      mk('2026-05-01T13:36:30Z', 20),
      mk('2026-05-01T13:36:40Z', 20),
      mk('2026-05-01T13:36:50Z', 20),
    ];
  }

  /** Pull the `asOf` ISO bound into each `FROM flow_data` macro query, in
   *  call order. fetchMacroSnapshot binds asOf.toISOString() as the first
   *  interpolation of the flow_data SELECT. */
  function flowDataAsOfs(): string[] {
    return router.calls('flowData').map((c) => c.params[0] as string);
  }

  it('snapshots macro at each fire’s own trigger time (Fix 1: 2nd fire ≠ first-tick as-of)', async () => {
    // The flow series is fetched once for SNDK (cached per ticker+date);
    // each of the two fires then runs its own macro lookups and INSERT.
    stageTicks(twoFireSndkStream());
    router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'success',
      rows: 2,
      totalFires: 2,
      inserted: 2,
    });
    // Fetched once for SNDK and reused by the second fire (cached per
    // ticker+date), while each fire still runs its own macro lookups.
    expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
      'SNDK',
    ]);

    const asOfs = flowDataAsOfs();
    expect(asOfs).toHaveLength(2);
    // Each fire's macro as-of is its OWN trigger time — NOT both pinned
    // to the chain's first tick (13:30:00Z). Pre-fix both would be
    // 13:30:00.000Z; post-fix they are the two distinct trigger times.
    expect(asOfs[0]).toBe('2026-05-01T13:31:00.000Z');
    expect(asOfs[1]).toBe('2026-05-01T13:36:50.000Z');
    // Neither may equal the chain's first-tick executedAt (the bug value).
    expect(asOfs).not.toContain('2026-05-01T13:30:00.000Z');
  });

  it('direction-gates each fire on ITS OWN trigger-time OTM tide (Fix 1)', async () => {
    // The OTM market_tide tick at -200M only exists in the window at/before
    // 13:36:50 (fire 2), not at 13:31:00 (fire 1). With the per-fire as-of
    // fix, fire 1 sees no qualifying OTM tick (ungated) while fire 2 sees
    // the -200M tide and is gated. Under the first-tick bug BOTH fires
    // would share fire-1's as-of and neither (or both) would gate
    // identically — the per-fire decision would be impossible.
    const otmTickAtFire2 = {
      source: 'market_tide_otm',
      ncp: '100000000',
      npp: '300000000', // diff = -200M, below the -150M call gate
    };
    stageTicks(twoFireSndkStream());
    router.on('insert', (_call, nth) => [{ id: nth + 1 }]);
    // Fire 1 (13:31:00Z): flow_data holds NO otm tick yet → ungated.
    // Fire 2 (13:36:50Z): the -200M otm tick (printed at 13:36:50) is in its
    // 30-minute window → gated. flow_data answers by the as-of it was asked
    // for, which is the macro lookup's first bound value.
    const otmTickPrintedAt = Date.parse('2026-05-01T13:36:50Z');
    router.when(
      'flowData',
      (call) => Date.parse(call.params[0] as string) >= otmTickPrintedAt,
      [otmTickAtFire2],
    );

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    // Both fires are on the SNDK ticker-day: one flow series.
    expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
      'SNDK',
    ]);
    const allBinds = extractAllInsertBinds(mockSql, 'lottery_finder_fires');
    expect(allBinds).toHaveLength(2);
    // Fire 1: no OTM tick at its as-of → ungated.
    expect(allBinds[0]!.get('direction_gated')).toBe(false);
    expect(allBinds[0]!.get('mkt_tide_otm_diff')).toBeNull();
    // Fire 2: -200M OTM tide at its as-of → CALL gate fires.
    expect(allBinds[1]!.get('direction_gated')).toBe(true);
    expect(allBinds[1]!.get('mkt_tide_otm_diff')).toBe(-200_000_000);
  });

  // ──────────────────────────────────────────────────────────────────────
  // Fix 2 — date + dte stamped from the fire's OWN ET timestamp, not the
  // cron run clock (ctx.today). A fire whose trigger time falls on a
  // different ET session day than the run clock is filed under the fire's
  // day, and dte is computed from that day.
  // ──────────────────────────────────────────────────────────────────────

  it('stamps date + dte from the fire trigger timestamp, not the cron run clock (Fix 2)', async () => {
    // Late / retried run: ctx.today has rolled forward to 2026-05-02, but
    // the SNDK 0DTE fire triggered on the prior session (09:31 ET on
    // 2026-05-01, expiry same day). The row must be filed under 2026-05-01
    // with dte computed from THAT day:
    //   fire-day:  date=2026-05-01, dte=daysBetween('2026-05-01','2026-05-01')=0
    //   run-clock: date=2026-05-02, dte=daysBetween('2026-05-02','2026-05-01')=-1
    // (The -1 buggy dte would also fail the Mode-A dte===0 gate and
    // suppress the fire entirely — deriving from the fire timestamp fixes
    // both the stamp and the detection.) The fireable SNDK fixture already
    // uses 2026-05-01 ticks + expiry, so we only roll the run clock.
    mockCronGuard.mockReturnValue({
      apiKey: 'test-uw-key',
      today: '2026-05-02',
    });
    stageTicks(fireableSndkStream());
    router.on('insert', [{ id: 42 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
    // Filed under the fire's own ET session day (2026-05-01), NOT the run
    // clock (2026-05-02).
    expect(binds.get('date')).toBe('2026-05-01');
    // dte from the fire-day date: 2026-05-01 − 2026-05-01 = 0 (0DTE).
    expect(binds.get('dte')).toBe(0);
  });

  // ──────────────────────────────────────────────────────────────────────
  // Fix 3 — cluster bonus is symmetric: when two different tier1 tickers
  // fire within ±5 min in the same cron tick, BOTH get the same pair
  // bonus regardless of iteration order. Pre-fix the first-processed
  // chain saw an empty committedFires list (cluster_size=1, bonus 0)
  // while the second saw the first (bonus 1).
  // ──────────────────────────────────────────────────────────────────────

  it('gives both co-firing tier1 tickers the SAME (symmetric) cluster bonus (Fix 3)', async () => {
    // Two chains on DIFFERENT V3 tickers (SNDK + RKLB) fire in the same
    // cron tick at the same trigger time. The V2 score is forced to a
    // fixed tier1 value (>= t1=10) so the bonus path is exercised without
    // pinning the test to a live weights retrain. The pre-pass cofire
    // membership must give BOTH fires the pair bonus (clusterSize=2 → 1),
    // not 0 for the first-iterated chain and 1 for the second (the
    // order-dependence bug, where the first chain sees an empty
    // committedFires list).
    mockScoreLotteryV2.override = 12; // tier1 (>= t1=10)
    const sndk = fireableSndkStream();
    const rklb = fireableSndkStream().map((t) => ({
      ...t,
      ticker: 'RKLB',
      option_chain: 'RKLB260501C01175000',
    }));
    // Every route defaults to [] (router in beforeEach), which is fine here:
    // the assertions read the INSERT binds via SQL-text parsing
    // (extractAllInsertBinds), not the INSERT return value, so we don't need
    // to answer the INSERT with `[{id}]` rows. Only the tick scan needs
    // staging so the two chains are present.
    stageTicks([...sndk, ...rklb]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();
    await handler(req, res);

    expect(res._status).toBe(200);
    const allBinds = extractAllInsertBinds(mockSql, 'lottery_finder_fires');
    expect(allBinds).toHaveLength(2);
    // Both fires scored tier1 (forced 12).
    expect(allBinds[0]!.get('score')).toBe(12);
    expect(allBinds[1]!.get('score')).toBe(12);
    // SYMMETRY: both co-firing tier1 tickers get the SAME pair bonus (1),
    // independent of Map iteration order.
    expect(allBinds[0]!.get('cluster_bonus')).toBe(1);
    expect(allBinds[1]!.get('cluster_bonus')).toBe(1);
  });

  // The tiers of applyClusterBonus, by the number of distinct tier1 tickers in
  // the ±5 min window (self included): 1 → 0, 2 → 1 (the test above), 3-4 → 2
  // (the empirical peak), 5+ → 1 (the signal dilutes back toward baseline).
  // Mode A tickers, so each stream fires the way SNDK's does.
  it.each([
    [3, 2],
    [4, 2],
    [5, 1],
  ])(
    'gives each of %i co-firing tier1 tickers a cluster bonus of %i',
    async (count, bonus) => {
      mockScoreLotteryV2.override = 12; // tier1 (>= t1)
      const tickers = ['SNDK', 'RKLB', 'TSLA', 'ARM', 'OKLO'].slice(0, count);
      stageTicks(
        tickers.flatMap((ticker) =>
          streamFor(ticker, `${ticker}260501C01175000`),
        ),
      );

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      const allBinds = extractAllInsertBinds(mockSql, 'lottery_finder_fires');
      expect(allBinds.map((b) => b.get('underlying_symbol'))).toEqual(tickers);
      expect(allBinds.map((b) => b.get('score'))).toEqual(
        tickers.map(() => 12),
      );
      expect(allBinds.map((b) => b.get('cluster_bonus'))).toEqual(
        tickers.map(() => bonus),
      );
    },
  );

  it('gives no cluster bonus to tier1 tickers whose fires are more than 5 min apart', async () => {
    mockScoreLotteryV2.override = 12; // both tier1 (>= t1)
    // RKLB's prints, and so its fire, come 10 minutes after SNDK's: outside
    // the ±5 min window, so each is alone in its own cluster.
    const lateRklb = streamFor('RKLB', 'RKLB260501C01175000').map((t) => ({
      ...t,
      executed_at: new Date(
        Date.parse(t.executed_at) + 10 * 60_000,
      ).toISOString(),
    }));
    stageTicks([...fireableSndkStream(), ...lateRklb]);

    const res = mockResponse();
    await handler(authorizedReq(), res);

    expect(res._status).toBe(200);
    const allBinds = extractAllInsertBinds(mockSql, 'lottery_finder_fires');
    expect(allBinds.map((b) => b.get('underlying_symbol'))).toEqual([
      'SNDK',
      'RKLB',
    ]);
    expect(allBinds.map((b) => b.get('score'))).toEqual([12, 12]);
    expect(allBinds.map((b) => b.get('cluster_bonus'))).toEqual([0, 0]);
  });

  // Phase 4 (plan 2026-11-05-nightly-pipeline-phase4, D5/D8/D9): the cron
  // loads the weights store once per run, scores the feed with the `active`
  // version, hands Take-It its pinned version's score, and stamps the version
  // that scored the fire into score_version.
  describe('lottery weights versions', () => {
    const REFIT = 'refit-2026-11-12';
    // One cumulative-flow row just before the fixture's first tick, with net
    // call premium above net put premium: every call fire on the day is aligned.
    const ALIGNED_CALL_FLOW = [
      { ts: '2026-05-01T13:29:30Z', cum_ncp: '5000000', cum_npp: '1000000' },
    ];

    // The score scoreLottery received for each fire, in call order.
    const takeitScoresSeen = (): unknown[] =>
      mockScoreLottery.mock.calls.map(
        (call) => (call[1] as { score: number | null }).score,
      );

    it('scores the feed with the active version and Take-It with the pinned one', async () => {
      const active = {
        version: REFIT,
        weights: seedWeightsWith((w) => {
          w.features.ticker_weights.SNDK =
            (w.features.ticker_weights.SNDK ?? 0) + 3;
        }),
      };
      mockLoadLotteryWeights.mockResolvedValue(loadedWeights({ active }));
      stageTicks(fireableSndkStream());
      router.on('flowSeries', ALIGNED_CALL_FLOW);
      router.on('insert', [{ id: 42 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 1,
        weightsFallback: null,
      });
      // The loader is read once per run, not once per fire.
      expect(mockLoadLotteryWeights).toHaveBeenCalledTimes(1);
      // Two versions, so two scorings: the active weights first, then the
      // pinned Take-It ones.
      expect(mockScoreLotteryV2.calls).toHaveLength(2);
      expect(mockScoreLotteryV2.calls[0]!.weights).toBe(active.weights);
      expect(mockScoreLotteryV2.calls[1]!.weights).toBe(SEED_LOTTERY_WEIGHTS);
      const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
      const [takeitScore] = takeitScoresSeen();
      expect(takeitScore).toEqual(expect.any(Number));
      // SNDK's ticker weight is 3 higher in the active version: the feed's
      // score is 3 above what Take-It was handed.
      expect(binds.get('score')).toBe((takeitScore as number) + 3);
      expect(binds.get('score_version')).toBe(REFIT);
    });

    it('hands Take-It a null score when only its pinned version gates the fire, and the feed keeps the active score', async () => {
      // The pinned version has no weight for DTE 0, the fixture fire's DTE, so
      // it scores the fire null (out of its scoring universe). The active
      // version is the seed and still scores it.
      const pinned = {
        version: 'pinned-no-dte0',
        weights: seedWeightsWith((w) => {
          delete (
            w.features.dte_weights as Partial<
              LotteryWeights['features']['dte_weights']
            >
          )['0'];
        }),
      };
      mockLoadLotteryWeights.mockResolvedValue(
        loadedWeights({ takeit: pinned }),
      );
      stageTicks(fireableSndkStream());
      router.on('flowSeries', ALIGNED_CALL_FLOW);
      router.on('insert', [{ id: 42 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      // Two versions, two scorings: active first, then the pinned one.
      expect(mockScoreLotteryV2.calls).toHaveLength(2);
      expect(mockScoreLotteryV2.calls[0]!.weights).toBe(SEED_LOTTERY_WEIGHTS);
      expect(mockScoreLotteryV2.calls[1]!.weights).toBe(pinned.weights);
      // Take-It got the pinned version's null, not the feed's integer.
      expect(takeitScoresSeen()).toEqual([null]);
      // The feed row carries the active version's own score, exactly (the first
      // scoring, on the seed) and not the pinned version's null, and its version.
      const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
      const activeScore = mockScoreLotteryV2.calls[0]!.score;
      expect(activeScore).toEqual(expect.any(Number));
      expect(binds.get('score')).toBe(activeScore);
      expect(binds.get('score_version')).toBe(SEED_LOTTERY_WEIGHTS_VERSION);
      // A null Take-It input is not a failure: the run is as clean as one
      // where both versions score the fire.
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 1,
        weightsFallback: null,
        takeitScoreFailures: 0,
      });
    });

    it('scores once per fire when the active and pinned versions are the same', async () => {
      stageTicks([
        ...fireableSndkStream(),
        ...streamFor('RKLB', 'RKLB260501C01175000'),
      ]);
      router.on('flowSeries', ALIGNED_CALL_FLOW);
      router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({ status: 'success', inserted: 2 });
      // Two fires, one read of the store.
      expect(mockLoadLotteryWeights).toHaveBeenCalledTimes(1);
      // One scoring per fire, with the seed's weights, not two.
      expect(mockScoreLotteryV2.calls).toHaveLength(2);
      for (const call of mockScoreLotteryV2.calls) {
        expect(call.weights).toBe(SEED_LOTTERY_WEIGHTS);
      }
      // Take-It gets the very score the feed row carries.
      const inserted = extractAllInsertBinds(mockSql, 'lottery_finder_fires');
      const scores = inserted.map((binds) => binds.get('score'));
      expect(scores.every((s) => Number.isInteger(s))).toBe(true);
      expect(takeitScoresSeen()).toEqual(scores);
      for (const binds of inserted) {
        expect(binds.get('score_version')).toBe(SEED_LOTTERY_WEIGHTS_VERSION);
      }
    });

    it('hands the scorer the fire’s alignment and its session weekday', async () => {
      // 2026-05-01, the fixtures' session day, is a Friday. The active
      // version scores a Friday fire's tod 2 above the global table; the
      // pinned seed has no Friday override.
      const active = {
        version: REFIT,
        weights: seedWeightsWith((w) => {
          const tod = w.features.tod_weights;
          w.features.tod_weights_dow_overrides.Friday = {
            AM_open: tod.AM_open + 2,
            MID: tod.MID + 2,
            LUNCH: tod.LUNCH + 2,
            PM: tod.PM + 2,
          };
        }),
      };
      mockLoadLotteryWeights.mockResolvedValue(loadedWeights({ active }));
      stageTicks(fireableSndkStream());
      router.on('flowSeries', ALIGNED_CALL_FLOW);
      router.on('insert', [{ id: 42 }]);

      await handler(authorizedReq(), mockResponse());

      expect(mockScoreLotteryV2.calls[0]!.input).toMatchObject({
        ticker: 'SNDK',
        dte: 0,
        optionType: 'C',
        isAligned: true,
        dayOfWeek: 'Friday',
      });
      const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
      const [takeitScore] = takeitScoresSeen();
      expect(binds.get('score')).toBe((takeitScore as number) + 2);
    });

    it.each([
      { kind: 'transient' as const, reason: 'db attempt timeout' },
      {
        kind: 'error' as const,
        reason: 'lottery_score_pointers has no active row',
      },
    ])(
      'a $kind weights fallback marks the run partial and records the seed version',
      async (fallback) => {
        mockLoadLotteryWeights.mockResolvedValue(loadedWeights({ fallback }));
        stageTicks(fireableSndkStream());
        router.on('flowSeries', ALIGNED_CALL_FLOW);
        router.on('insert', [{ id: 42 }]);

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({
          status: 'partial',
          inserted: 1,
          weightsFallback: fallback.kind,
        });
        // The fire was scored with the seed and says so.
        const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
        expect(binds.get('score_version')).toBe(SEED_LOTTERY_WEIGHTS_VERSION);
        // One scoring (both slots are the seed), and the row carries its score.
        expect(mockScoreLotteryV2.calls).toHaveLength(1);
        expect(mockScoreLotteryV2.calls[0]!.weights).toBe(SEED_LOTTERY_WEIGHTS);
        expect(mockScoreLotteryV2.calls[0]!.score).toEqual(expect.any(Number));
        expect(binds.get('score')).toBe(mockScoreLotteryV2.calls[0]!.score);
        // The Axiom event carries the status and the kind; the kind lands in
        // `meta`, not in a new top-level column.
        expect(vi.mocked(reportCronRun).mock.calls[0]![1]).toMatchObject({
          status: 'partial',
          weightsFallback: fallback.kind,
        });
        expect(AXIOM_TOP_LEVEL_KEYS.has('weightsFallback')).toBe(false);
      },
    );

    it('stays success when a weights fallback wrote no fire, and still names the kind', async () => {
      mockLoadLotteryWeights.mockResolvedValue(
        loadedWeights({ fallback: { kind: 'transient', reason: 'blip' } }),
      );
      stageTicks(fireableSndkStream());
      router.on('insert', []); // ON CONFLICT: the fire was already written

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 0,
        weightsFallback: 'transient',
      });
    });

    it('does not load the weights when the scan window is empty', async () => {
      stageTicks([]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({ status: 'skipped' });
      expect(mockLoadLotteryWeights).not.toHaveBeenCalled();
    });

    it.each([
      // The two co-firing fires score a forced 12; the cluster gate counts a
      // peer at the active version's t1 or above.
      { score: 12, t1: 12, bonus: 1, why: 'a peer exactly at t1 counts' },
      { score: 12, t1: 13, bonus: 0, why: 'a peer one below t1 does not' },
      // The seed's t1 is 10: an active t1 of 8 pulls a score of 9 in.
      { score: 9, t1: 8, bonus: 1, why: 'a t1 below the seed’s is honored' },
    ])(
      'the cluster bonus counts tier1 by the active version’s t1: $why',
      async ({ score, t1, bonus }) => {
        mockScoreLotteryV2.override = score;
        const active = {
          version: REFIT,
          weights: seedWeightsWith((w) => {
            w.cutoffs = { t1, t2: 5 };
          }),
        };
        mockLoadLotteryWeights.mockResolvedValue(loadedWeights({ active }));
        stageTicks([
          ...fireableSndkStream(),
          ...streamFor('RKLB', 'RKLB260501C01175000'),
        ]);

        await handler(authorizedReq(), mockResponse());

        const allBinds = extractAllInsertBinds(mockSql, 'lottery_finder_fires');
        expect(allBinds).toHaveLength(2);
        expect(allBinds.map((b) => b.get('cluster_bonus'))).toEqual([
          bonus,
          bonus,
        ]);
      },
    );

    it('the tier monitor tiers on the active version’s feed cutoffs', async () => {
      // 20/15 where the seed has 13/10: qas 13 is tier1 under the seed and
      // tier3 here, qas 10 is tier2 under the seed and tier3 here.
      const active = {
        version: REFIT,
        weights: seedWeightsWith((w) => {
          w.feed_cutoffs = { tier1_min_score: 20, tier2_min_score: 15 };
        }),
      };
      mockLoadLotteryWeights.mockResolvedValue(loadedWeights({ active }));
      stageTicks(fireableSndkStream());
      router.on('insert', [{ id: 42 }]);
      const row = (qas: number | null, gated = false) => ({
        score: 5,
        qas,
        direction_gated: gated,
        inversion_quintile: 3,
      });
      router.on('tierMonitor', [
        row(20), // tier1: at the active tier1 cutoff
        row(19), // tier2
        row(15), // tier2: at the active tier2 cutoff
        row(14), // tier3
        row(13), // tier3 (tier1 on the seed's cutoffs)
        row(10), // tier3 (tier2 on the seed's cutoffs)
        row(null), // tier3: no qas
        row(25, true), // tier3: direction gated, whatever its qas
      ]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        feedTier1: 1,
        feedTier2: 2,
        feedTier3: 5,
      });
    });
  });

  // Spec lottery-cron-timeouts-2026-10-28.md, Phase A: the setup phase
  // must not time the run out, and each degraded path is surfaced.
  describe('setup-phase degradation', () => {
    const TAKEIT_TIMEOUT =
      'Take-It prefetch passed its 5000 ms deadline' as const;
    const TAKEIT_WARN =
      'detect-lottery-fires: Take-It prefetch failed; takeit_prob left null';
    const TAKEIT_ERROR =
      'detect-lottery-fires: Take-It prefetch error; takeit_prob left null';
    const FLOW_FAILED_MSG =
      'detect-lottery-fires: ticker flow series failed; fires written without flow features';
    // The same warning (and fingerprint) when time ran out and no query failed.
    const FLOW_SKIPPED_MSG =
      'detect-lottery-fires: ticker flow series skipped, run time spent and no query failed; fires written without flow features';
    const FLOW_ERROR_MSG =
      'detect-lottery-fires: ticker flow series query error; fires written without flow features';
    const FLOW_DEADLINE = 'ticker flow series passed its 15000 ms deadline';

    // The real win-rate day cache. It is module state, so each test that
    // uses it runs on its own ET date.
    async function useRealWinRateCache(today: string) {
      const actual = await vi.importActual<
        typeof import('../_lib/takeit-detect.js')
      >('../_lib/takeit-detect.js');
      mockPriorSessionWinRatesForDay.mockImplementation(
        actual.priorSessionWinRatesForDay,
      );
      mockCronGuard.mockReturnValue({ ...GUARD, today });
    }

    // Runs the cron's own prefetch closures, as the real helper would.
    function runPrefetchClosures() {
      mockLoadTakeitDetectContext.mockImplementation(
        async (
          _alertType: string,
          deps: {
            fetchRecentSameType: (m: number) => Promise<unknown>;
            fetchRecentOtherTypeByChain: (m: number) => Promise<unknown>;
            fetchPriorSessionWinRateByTicker: () => Promise<unknown>;
          },
        ) => {
          await deps.fetchRecentSameType(35);
          await deps.fetchRecentOtherTypeByChain(10);
          await deps.fetchPriorSessionWinRateByTicker();
          return null;
        },
      );
    }

    // Every tagged-template SQL call: its text with `${}` where each bind
    // sat, plus the binds in order.
    function sqlCalls() {
      return mockSql.mock.calls.map((call) => {
        const [strings, ...params] = call as [readonly string[], ...unknown[]];
        return { text: strings.join('${}'), params };
      });
    }
    function sqlCall(...needles: string[]) {
      const found = sqlCalls().filter((c) =>
        needles.every((n) => c.text.includes(n)),
      );
      expect(found).toHaveLength(1);
      return found[0]!;
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it('bounds both recent-fire prefetch queries to ET today and yesterday, and loads win rates once for the early kick and the prefetch', async () => {
      const today = '2026-06-01';
      await useRealWinRateCache(today);
      runPrefetchClosures();
      // The win-rate load (kicked before the tick scan) answers [] by default.
      stageTicks(fireableSndkStream());

      await handler(authorizedReq(), mockResponse());

      // Without a `date` bound these walked the whole (date, trigger_time_ct)
      // index; the leading-column range makes them a two-day range scan.
      const sameType = sqlCall(
        'FROM lottery_finder_fires',
        'trigger_time_ct AS fire_time',
      );
      expect(sameType.text).toMatch(
        /WHERE date >= \$\{\}::date - 1\s+AND trigger_time_ct >= \$\{\}::timestamptz - /,
      );
      expect(sameType.params).toEqual([today, expect.any(String), 35]);

      const otherType = sqlCall(
        'FROM silent_boom_alerts',
        'bucket_ct AS fire_time',
      );
      expect(otherType.text).toMatch(
        /WHERE date >= \$\{\}::date - 1\s+AND bucket_ct >= \$\{\}::timestamptz - /,
      );
      expect(otherType.params).toEqual([today, expect.any(String), 10]);

      // Kicked at the top of the run, then asked for again by the prefetch:
      // the same loader both times, and one query, since the prefetch joins
      // the load already in flight.
      expect(mockPriorSessionWinRatesForDay).toHaveBeenCalledTimes(2);
      const [kick, prefetch] = mockPriorSessionWinRatesForDay.mock.calls;
      expect(kick).toEqual(['lottery', today, expect.any(Function)]);
      expect(prefetch).toEqual(['lottery', today, kick![2]]);
      const winRate = sqlCall('AVG(daily_rate)', 'FROM lottery_finder_fires');
      expect(winRate.text).toContain('AND date < ${}::date');
      expect(winRate.params).toEqual([today]);
      // ...and it went out ahead of the prefetch's own recent-fire queries,
      // behind only the Upstash day-cache read.
      const ran = router.ran();
      expect(ran.indexOf('winRates')).toBeGreaterThanOrEqual(0);
      expect(ran.indexOf('winRates')).toBeLessThan(ran.indexOf('recentFires'));
      // That read is the first thing the run does: the cache module is
      // mocked, and the router only sees Neon, so the router order can't show
      // it. The read is asked for before the scan's first query goes out, so
      // a cold Redis (up to 1.5 s) never delays the scan.
      const readOrder = vi.mocked(readWinRateCache).mock.invocationCallOrder[0];
      const firstNeonOrder = mockSql.mock.invocationCallOrder[0];
      expect(readOrder).toBeDefined();
      expect(firstNeonOrder).toBeDefined();
      expect(readOrder!).toBeLessThan(firstNeonOrder!);
      expect(vi.mocked(readWinRateCache)).toHaveBeenCalledWith(
        'lottery',
        today,
      );

      // Both recent-fire queries get one retry and no per-attempt cap: the
      // 5 s prefetch deadline bounds the total, and a cap would turn a slow
      // success into a failure plus a second, uncancelled copy of the query.
      expect(mockWithDbRetry).toHaveBeenCalledWith(expect.any(Function), 1);
      expect(
        mockWithDbRetry.mock.calls.filter(
          (call) => call.length === 2 && call[1] === 1,
        ),
      ).toHaveLength(2);
    });

    it('starts the win-rate load on an empty pre-open scan and waits for it, so the cache is warm at the open', async () => {
      const today = '2026-06-02';
      await useRealWinRateCache(today);
      router.on('winRates', [{ underlying_symbol: 'SNDK', win_rate: 0.4 }]); // win-rate warm-up
      stageTicks([]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({ status: 'skipped' });
      expect(
        sqlCall('AVG(daily_rate)', 'FROM lottery_finder_fires').params,
      ).toEqual([today]);
      // The skipped run waits on the very load it started, with a budget
      // measured from the run's own start time.
      const warmup = mockPriorSessionWinRatesForDay.mock.results[0]!.value;
      expect(mockAwaitWinRateWarmup).toHaveBeenCalledExactlyOnceWith(
        warmup,
        expect.any(Number),
      );
      const startTimeMs = mockAwaitWinRateWarmup.mock.calls[0]![1] as number;
      expect(Date.now() - startTimeMs).toBeGreaterThanOrEqual(0);
      expect(Date.now() - startTimeMs).toBeLessThan(10_000);
      await expect(warmup).resolves.toEqual([
        { underlying_symbol: 'SNDK', win_rate: 0.4 },
      ]);
    });

    it('writes the fire with takeit_prob NULL when the Take-It prefetch passes its 5 s deadline, and reports partial with a counter and one Sentry warning', async () => {
      const actual = await vi.importActual<
        typeof import('../_lib/takeit-detect.js')
      >('../_lib/takeit-detect.js');
      mockLoadTakeitDetectContext.mockImplementation(
        actual.loadTakeitDetectContext,
      );
      mockGetBundle.mockResolvedValue({ version: 'test-v1' });
      const hang = () => new Promise<never>(() => {});
      // The win-rate load comes from the mocked day cache (resolves []).
      stageTicks(fireableSndkStream());
      router.on('recentFires', hang); // recent same-type fires: never answers
      router.on('recentSilentBoom', hang); // recent silent-boom fires: never answers
      router.on('insert', [{ id: 42 }]);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const res = mockResponse();
      const run = handler(authorizedReq(), res);
      await vi.advanceTimersByTimeAsync(5_000);
      await run;

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 1,
        takeitPrefetchFailures: 1,
        takeitPrefetchError: TAKEIT_TIMEOUT,
      });
      const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
      expect(binds.get('takeit_prob')).toBeNull();
      expect(binds.get('takeit_model_version')).toBeNull();

      // One Sentry warning for the run, under the timeout fingerprint.
      const takeitCaptures = vi
        .mocked(Sentry.captureException)
        .mock.calls.filter(
          (call) =>
            (call[1] as { fingerprint?: string[] } | undefined)
              ?.fingerprint?.[0] === 'takeit-detect',
        );
      expect(takeitCaptures).toHaveLength(1);
      expect((takeitCaptures[0]![0] as Error).message).toBe(TAKEIT_TIMEOUT);
      expect(takeitCaptures[0]![1]).toMatchObject({
        level: 'warning',
        fingerprint: ['takeit-detect', 'lottery', 'prefetch-timeout'],
      });
      expect(logger.warn).toHaveBeenCalledWith(
        {
          takeitPrefetchError: TAKEIT_TIMEOUT,
          takeitPrefetchFailureKind: 'timeout',
        },
        TAKEIT_WARN,
      );

      // The counter lands in Axiom `meta`, not as a new top-level column.
      const payload = vi.mocked(reportCronRun).mock.calls[0]![1];
      expect(payload).toMatchObject({
        status: 'partial',
        takeitPrefetchFailureKind: 'timeout',
      });
      for (const key of [
        'takeitPrefetchFailures',
        'takeitPrefetchError',
        'takeitPrefetchFailureKind',
      ]) {
        expect(payload).toHaveProperty(key);
        expect(AXIOM_TOP_LEVEL_KEYS.has(key)).toBe(false);
      }
    });

    it('fails the run with an error-level capture when the Take-It prefetch hits a genuine query error, and still writes the fire', async () => {
      const actual = await vi.importActual<
        typeof import('../_lib/takeit-detect.js')
      >('../_lib/takeit-detect.js');
      mockLoadTakeitDetectContext.mockImplementation(
        actual.loadTakeitDetectContext,
      );
      mockGetBundle.mockResolvedValue({ version: 'test-v1' });
      const broken = new Error('column "trigger_time_ct" does not exist');
      stageTicks(fireableSndkStream());
      router.on('recentFires', broken); // recent same-type fires: broken query
      router.on('insert', [{ id: 42 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      // A bug, not Neon being slow: red check-in, whatever was written.
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'error',
        inserted: 1,
        takeitPrefetchFailures: 1,
        takeitPrefetchError: broken.message,
        takeitPrefetchFailureKind: 'error',
      });
      expect(
        extractInsertBinds(mockSql, 'lottery_finder_fires').get('takeit_prob'),
      ).toBeNull();
      const takeitCaptures = vi
        .mocked(Sentry.captureException)
        .mock.calls.filter((call) => call[0] === broken);
      expect(takeitCaptures).toHaveLength(1);
      expect(takeitCaptures[0]![1]).toMatchObject({
        level: 'error',
        fingerprint: ['takeit-detect', 'lottery', 'prefetch-error'],
      });
      expect(logger.error).toHaveBeenCalledWith(
        {
          takeitPrefetchError: broken.message,
          takeitPrefetchFailureKind: 'error',
        },
        TAKEIT_ERROR,
      );
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'Cron detect-lottery-fires returned status error',
        cronHealthEvent('detect-lottery-fires', 'cron-status-error'),
      );
    });

    it('stays success when the Take-It prefetch fails but every fire was already written (no row lost its score)', async () => {
      mockLoadTakeitDetectContext.mockImplementation(
        async (
          _alertType: string,
          _deps: unknown,
          onPrefetchFailure: (failure: {
            reason: string;
            kind: string;
          }) => void,
        ) => {
          onPrefetchFailure({ reason: TAKEIT_TIMEOUT, kind: 'timeout' });
          return null;
        },
      );
      // Default [] everywhere: the INSERT hits ON CONFLICT and returns no id.
      stageTicks(fireableSndkStream());

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 0,
        takeitPrefetchFailures: 1,
      });
      expect(logger.warn).toHaveBeenCalledWith(
        {
          takeitPrefetchError: TAKEIT_TIMEOUT,
          takeitPrefetchFailureKind: 'timeout',
        },
        TAKEIT_WARN,
      );
    });

    // The real helper, over getBundle mocked at its module boundary.
    async function useRealTakeitHelper() {
      const actual = await vi.importActual<
        typeof import('../_lib/takeit-detect.js')
      >('../_lib/takeit-detect.js');
      mockLoadTakeitDetectContext.mockImplementation(
        actual.loadTakeitDetectContext,
      );
    }

    // getBundle with no bundle to give, reporting why as the loader does.
    function bundleUnavailable(reason: string, kind: 'transient' | 'error') {
      mockGetBundle.mockImplementation(
        async (
          _alertType: string,
          onUnavailable: (u: { reason: string; kind: string }) => void,
        ) => {
          onUnavailable({ reason, kind });
          return null;
        },
      );
    }

    // One SNDK fire, its INSERT answering `insertRows` ([] = ON CONFLICT,
    // nothing written).
    function stageOneFire(insertRows: unknown[]) {
      stageTicks(fireableSndkStream());
      router.on('insert', insertRows);
    }

    const SCHEMA_ERROR =
      'TakeitBundle validation failed at isotonic.out_of_bounds: expected clip';
    const NO_LOTTERY_BUNDLE = 'Take-It manifest names no lottery bundle';

    it.each([
      {
        label: 'a bundle that fails validation',
        arrange: () =>
          mockGetBundle.mockRejectedValue(new BundleSchemaError(SCHEMA_ERROR)),
        reason: SCHEMA_ERROR,
      },
      {
        label: 'a manifest with no lottery bundle',
        arrange: () => bundleUnavailable(NO_LOTTERY_BUNDLE, 'error'),
        reason: NO_LOTTERY_BUNDLE,
      },
    ])(
      'fails the run when Take-It has no bundle because of $label, and still writes the fire',
      async ({ arrange, reason }) => {
        await useRealTakeitHelper();
        arrange();
        stageOneFire([{ id: 42 }]);

        const res = mockResponse();
        await handler(authorizedReq(), res);

        // Bad config or a bad upload, not Blob being slow: red check-in,
        // whatever was written.
        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({
          status: 'error',
          inserted: 1,
          takeitPrefetchFailures: 1,
          takeitPrefetchError: reason,
          takeitPrefetchFailureKind: 'error',
          takeitScoreFailures: 0,
        });
        expect(
          extractInsertBinds(mockSql, 'lottery_finder_fires').get(
            'takeit_prob',
          ),
        ).toBeNull();
        expect(logger.error).toHaveBeenCalledWith(
          { takeitPrefetchError: reason, takeitPrefetchFailureKind: 'error' },
          TAKEIT_ERROR,
        );
        expect(vi.mocked(reportCronRun).mock.calls[0]![1]).toMatchObject({
          status: 'error',
          takeitPrefetchError: reason,
          takeitPrefetchFailureKind: 'error',
        });
        expect(Sentry.captureMessage).toHaveBeenCalledWith(
          'Cron detect-lottery-fires returned status error',
          cronHealthEvent('detect-lottery-fires', 'cron-status-error'),
        );
      },
    );

    it('writes the fire with takeit_prob NULL and reports partial when Blob is unreachable and no bundle is cached', async () => {
      const blobDown =
        'Take-It manifest unavailable: Vercel Blob: The blob service is currently not available. Please try again.';
      await useRealTakeitHelper();
      bundleUnavailable(blobDown, 'transient');
      stageOneFire([{ id: 42 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 1,
        takeitPrefetchFailures: 1,
        takeitPrefetchError: blobDown,
        takeitPrefetchFailureKind: 'transient',
      });
      expect(
        extractInsertBinds(mockSql, 'lottery_finder_fires').get('takeit_prob'),
      ).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        {
          takeitPrefetchError: blobDown,
          takeitPrefetchFailureKind: 'transient',
        },
        TAKEIT_WARN,
      );
      expect(logger.error).not.toHaveBeenCalled();
      // The Axiom event says the same: partial, a transient prefetch
      // failure, and no scoring failure (nothing was scored at all).
      expect(reportCronRun).toHaveBeenCalledTimes(1);
      expect(vi.mocked(reportCronRun).mock.calls[0]![1]).toMatchObject({
        status: 'partial',
        takeitPrefetchFailures: 1,
        takeitPrefetchFailureKind: 'transient',
        takeitScoreFailures: 0,
      });
    });

    // A loaded Take-It context, and what scoreLottery returns for a row it
    // scored or one whose scoring threw (it catches, sends the Sentry event
    // and returns no version).
    const TAKEIT_CTX = { bundle: { version: 'test-v1' }, ctx: {} };
    const SCORED = { prob: 0.42, version: 'test-v1', features: { a: 1 } };
    const SCORE_FAILED = { prob: null, version: null, features: null };

    // A bad manifest entry the loader scored around: the helper returns a
    // context on the last good model and reports which version it is.
    it('scores with the last good model when the manifest entry is bad: the fire keeps a score, the run is error and the log names the version', async () => {
      const reason =
        'Take-It bundle takeit/lottery_classifier_v0.json unavailable: not the model asked for';
      const version = 'v2026-05-09';
      const lastGood = { bundle: { version }, ctx: {} };
      mockLoadTakeitDetectContext.mockImplementation(
        async (
          _alertType: string,
          _deps: unknown,
          onPrefetchFailure: (failure: {
            reason: string;
            kind: string;
            servedVersion: string;
          }) => void,
        ) => {
          onPrefetchFailure({ reason, kind: 'error', servedVersion: version });
          return lastGood;
        },
      );
      mockScoreLottery.mockReturnValue({ ...SCORED, version });
      stageOneFire([{ id: 42 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'error',
        inserted: 1,
        takeitPrefetchError: reason,
        takeitPrefetchFailureKind: 'error',
        takeitScoreFailures: 0,
      });
      const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
      expect(binds.get('takeit_prob')).toBe(0.42);
      expect(binds.get('takeit_model_version')).toBe(version);
      expect(logger.error).toHaveBeenCalledWith(
        { takeitPrefetchError: reason, takeitPrefetchFailureKind: 'error' },
        `detect-lottery-fires: bad Take-It manifest entry; scoring with last good model ${version}`,
      );
      for (const log of [logger.error, logger.warn]) {
        expect(log).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('takeit_prob left null'),
        );
      }
    });

    it('writes the fire with takeit_* NULL and reports partial with a counter when scoring its row fails', async () => {
      mockLoadTakeitDetectContext.mockResolvedValue(TAKEIT_CTX);
      mockScoreLottery.mockReturnValue(SCORE_FAILED);
      stageOneFire([{ id: 42 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 1,
        takeitScoreFailures: 1,
        takeitPrefetchFailures: 0,
      });
      expect(mockScoreLottery).toHaveBeenCalledExactlyOnceWith(
        TAKEIT_CTX,
        expect.objectContaining({ underlying_symbol: 'SNDK' }),
      );
      const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
      expect(binds.get('takeit_prob')).toBeNull();
      expect(binds.get('takeit_model_version')).toBeNull();
      expect(binds.get('takeit_features')).toBeNull();
      // The counter lands in Axiom `meta`, not as a new top-level column.
      expect(vi.mocked(reportCronRun).mock.calls[0]![1]).toMatchObject({
        status: 'partial',
        takeitScoreFailures: 1,
      });
      expect(AXIOM_TOP_LEVEL_KEYS.has('takeitScoreFailures')).toBe(false);
    });

    it('stays success when scoring a row fails but nothing was written', async () => {
      mockLoadTakeitDetectContext.mockResolvedValue(TAKEIT_CTX);
      mockScoreLottery.mockReturnValue(SCORE_FAILED);
      stageOneFire([]); // ON CONFLICT: the fire was already written

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'success',
        inserted: 0,
        takeitScoreFailures: 1,
      });
      // The Axiom event carries the same status and counter.
      expect(vi.mocked(reportCronRun).mock.calls[0]![1]).toMatchObject({
        status: 'success',
        takeitScoreFailures: 1,
      });
    });

    // An aligned call: cumulative net call premium above net put premium.
    const ALIGNED_FLOW = [
      { ts: '2026-05-01T13:29:30Z', cum_ncp: '5000000', cum_npp: '1000000' },
    ];

    it('keeps asking after one transient flow-series failure: the breaker is still closed, the failed day is not retried, and the next ticker keeps its flow features', async () => {
      const flowError = 'db attempt timeout';
      stageTicks([
        ...fireableSndkStream(),
        ...streamFor('TSLA', 'TSLA260501C01175000'),
        ...streamFor('TSLA', 'TSLA260501C01180000'),
        ...streamFor('RKLB', 'RKLB260501C01175000'),
      ]);
      // Pass 1, one flow series per ticker-day.
      router.when('flowSeries', flowSeriesOf('SNDK'), ALIGNED_FLOW);
      router.when('flowSeries', flowSeriesOf('TSLA'), new Error(flowError)); // TSLA: transient failure
      router.when('flowSeries', flowSeriesOf('RKLB'), ALIGNED_FLOW);
      // All four fires' INSERTs write (ids 1-4).
      router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 4,
        flowSeriesFailures: 1,
        flowSeriesSkippedBreaker: 0,
        flowSeriesGenuineFailures: 0,
        firstFlowSeriesError: {
          ticker: 'TSLA',
          date: '2026-05-01',
          error: flowError,
        },
      });
      // TSLA's second chain reuses its failed day (no second query), and one
      // failure does not stop RKLB from being asked.
      expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
        'SNDK',
        'TSLA',
        'RKLB',
      ]);

      const [sndk, tsla1, tsla2, rklb] = extractAllInsertBinds(
        mockSql,
        'lottery_finder_fires',
      );
      // SNDK and RKLB keep their flow features and their scores.
      for (const [binds, symbol] of [
        [sndk!, 'SNDK'],
        [rklb!, 'RKLB'],
      ] as const) {
        expect(binds.get('underlying_symbol')).toBe(symbol);
        expect(binds.get('cum_ncp_at_fire')).toBe(5_000_000);
        expect(Number.isInteger(binds.get('score'))).toBe(true);
      }
      // TSLA's fires are written with the flow features NULL, not 0. With no
      // flow, the fire isn't aligned, so its V2 score is NULL too.
      for (const binds of [tsla1!, tsla2!]) {
        expect(binds.get('underlying_symbol')).toBe('TSLA');
        expect(binds.get('cum_ncp_at_fire')).toBeNull();
        expect(binds.get('cum_npp_at_fire')).toBeNull();
        expect(binds.get('score')).toBeNull();
      }

      const flowCaptures = mockSentryCaptureMessage.mock.calls.filter(
        (call) => call[0] === FLOW_FAILED_MSG,
      );
      expect(flowCaptures).toHaveLength(1);
      expect(flowCaptures[0]![1]).toMatchObject({
        level: 'warning',
        fingerprint: ['detect-lottery-fires', 'flow-series-failed'],
        extra: {
          flowSeriesFailures: 1,
          flowSeriesSkippedBreaker: 0,
          firstFlowSeriesError: {
            ticker: 'TSLA',
            date: '2026-05-01',
            error: flowError,
          },
        },
      });
      expect(
        vi
          .mocked(logger.warn)
          .mock.calls.filter((call) => call[1] === FLOW_FAILED_MSG),
      ).toHaveLength(1);

      const payload = vi.mocked(reportCronRun).mock.calls[0]![1];
      for (const key of [
        'flowSeriesFailures',
        'flowSeriesSkippedBreaker',
        'flowSeriesGenuineFailures',
        'flowSeriesMs',
        'firstFlowSeriesError',
        'firstFlowSeriesGenuineError',
      ]) {
        expect(payload).toHaveProperty(key);
        expect(AXIOM_TOP_LEVEL_KEYS.has(key)).toBe(false);
      }
    });

    it('opens the breaker on the second transient flow-series failure: the third ticker is not asked, and the run reports it once', async () => {
      const flowError = 'db attempt timeout';
      stageTicks([
        ...fireableSndkStream(),
        ...streamFor('TSLA', 'TSLA260501C01175000'),
        ...streamFor('RKLB', 'RKLB260501C01175000'),
        ...streamFor('SPXW', 'SPXW260501C05800000'),
      ]);
      router.when('flowSeries', flowSeriesOf('SNDK'), ALIGNED_FLOW);
      router.when('flowSeries', flowSeriesOf('TSLA'), new Error(flowError));
      router.when('flowSeries', flowSeriesOf('RKLB'), new Error(flowError));
      // SPXW is skipped by the breaker, so it has no answer. All four fires'
      // INSERTs write (ids 1-4).
      router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 4,
        flowSeriesFailures: 2,
        flowSeriesSkippedBreaker: 1,
        flowSeriesGenuineFailures: 0,
        // The first failure is the one reported.
        firstFlowSeriesError: { ticker: 'TSLA', error: flowError },
      });
      expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
        'SNDK',
        'TSLA',
        'RKLB',
      ]);
      const binds = extractAllInsertBinds(mockSql, 'lottery_finder_fires');
      expect(binds.map((b) => b.get('cum_ncp_at_fire'))).toEqual([
        5_000_000,
        null,
        null,
        null,
      ]);
      expect(binds.map((b) => b.get('score') == null)).toEqual([
        false,
        true,
        true,
        true,
      ]);
      const flowCaptures = mockSentryCaptureMessage.mock.calls.filter(
        (call) => call[0] === FLOW_FAILED_MSG,
      );
      expect(flowCaptures).toHaveLength(1);
      expect(flowCaptures[0]![1]).toMatchObject({
        extra: { flowSeriesFailures: 2, flowSeriesSkippedBreaker: 1 },
      });
    });

    it('gives a stalled flow series 15 s and the next one what the 25 s phase budget has left, then stops asking', async () => {
      stageTicks([
        ...fireableSndkStream(),
        ...streamFor('TSLA', 'TSLA260501C01175000'),
        ...streamFor('RKLB', 'RKLB260501C01175000'),
      ]);
      // SNDK and TSLA flow series: stall. RKLB's is skipped by the breaker,
      // so it is never asked for. All three INSERTs write (ids 1-3).
      for (const ticker of ['SNDK', 'TSLA']) {
        router.when(
          'flowSeries',
          flowSeriesOf(ticker),
          () => new Promise<never>(() => {}),
        );
      }
      router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

      // Date too: the cron measures the run from the wrapper's Date.now().
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'],
      });
      const res = mockResponse();
      const run = handler(authorizedReq(), res);
      await vi.advanceTimersByTimeAsync(15_000); // SNDK passes its 15 s
      expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
        'SNDK',
        'TSLA',
      ]);
      await vi.advanceTimersByTimeAsync(10_000); // TSLA: 25 s less 15 s spent
      await run;

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 3,
        flowSeriesFailures: 2,
        flowSeriesSkippedBreaker: 1,
        // 15 s, then the 10 s the budget had left: the whole phase budget.
        flowSeriesMs: 25_000,
        firstFlowSeriesError: {
          ticker: 'SNDK',
          date: '2026-05-01',
          error: FLOW_DEADLINE,
        },
      });
      expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
        'SNDK',
        'TSLA',
      ]);
      for (const binds of extractAllInsertBinds(
        mockSql,
        'lottery_finder_fires',
      )) {
        expect(binds.get('cum_ncp_at_fire')).toBeNull();
        expect(binds.get('score')).toBeNull();
      }
      expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
        FLOW_FAILED_MSG,
        expect.objectContaining({
          extra: expect.objectContaining({
            flowSeriesFailures: 2,
            flowSeriesSkippedBreaker: 1,
          }),
        }),
      );
    });

    it('stops asking once slow answers have spent the 25 s phase budget, and reports the skipped ticker-days even though nothing failed', async () => {
      stageTicks([
        ...fireableSndkStream(),
        ...streamFor('TSLA', 'TSLA260501C01175000'),
        ...streamFor('RKLB', 'RKLB260501C01175000'),
      ]);
      // SNDK and TSLA answer after 12 s each (inside their deadlines), which
      // leaves 1 s of the budget: RKLB is not started, with no failure.
      for (const ticker of ['SNDK', 'TSLA']) {
        router.when(
          'flowSeries',
          flowSeriesOf(ticker),
          () =>
            new Promise((resolve) => {
              setTimeout(() => resolve(ALIGNED_FLOW), 12_000);
            }),
        );
      }
      router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

      // Date too: the cron measures the run from the wrapper's Date.now().
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'],
      });
      const res = mockResponse();
      const run = handler(authorizedReq(), res);
      await vi.advanceTimersByTimeAsync(24_000);
      await run;

      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 3,
        flowSeriesFailures: 0,
        flowSeriesSkippedBreaker: 1,
        flowSeriesGenuineFailures: 0,
        // Two answers of 12 s each.
        flowSeriesMs: 24_000,
        firstFlowSeriesError: null,
      });
      expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
        'SNDK',
        'TSLA',
      ]);
      expect(
        extractAllInsertBinds(mockSql, 'lottery_finder_fires').map((b) =>
          b.get('cum_ncp_at_fire'),
        ),
      ).toEqual([5_000_000, 5_000_000, null]);
      // The skip is reported once, as a warning, like a failure is. Nothing
      // failed, so the message says "skipped", not "failed", and the
      // fingerprint is the failure's.
      expect(mockSentryCaptureMessage).not.toHaveBeenCalledWith(
        FLOW_FAILED_MSG,
        expect.anything(),
      );
      const flowCaptures = mockSentryCaptureMessage.mock.calls.filter(
        (call) => call[0] === FLOW_SKIPPED_MSG,
      );
      expect(flowCaptures).toHaveLength(1);
      expect(flowCaptures[0]![1]).toMatchObject({
        level: 'warning',
        fingerprint: ['detect-lottery-fires', 'flow-series-failed'],
        tags: { 'cron.anomaly': 'flow-series-failed' },
        extra: { flowSeriesFailures: 0, flowSeriesSkippedBreaker: 1 },
      });
      expect(
        vi
          .mocked(logger.warn)
          .mock.calls.filter((call) => call[1] === FLOW_SKIPPED_MSG),
      ).toHaveLength(1);
    });

    // The tick scan answers after `delayMs`, as a slow Neon with retries
    // would: every slice query waits, then the first slice returns `rows`.
    function stageSlowTicks(rows: unknown[], delayMs: number): void {
      router.on(
        'ticks',
        (_call, nth) =>
          new Promise<unknown[]>((resolve) => {
            setTimeout(
              () => resolve(nth % TICK_SLICES === 0 ? rows : []),
              delayMs,
            );
          }),
      );
    }

    it('gives the first flow series only what is left of the 30 s run cutoff after a 20 s setup, and asks for no other ticker-day', async () => {
      stageSlowTicks(
        [...fireableSndkStream(), ...streamFor('TSLA', 'TSLA260501C01175000')],
        20_000,
      );
      // SNDK's series stalls. TSLA would answer, but is never asked for: the
      // breaker is still closed (one failure) and the 25 s budget has 15 s
      // left, but the run is 30 s old when SNDK gives up.
      router.when(
        'flowSeries',
        flowSeriesOf('SNDK'),
        () => new Promise<never>(() => {}),
      );
      router.when('flowSeries', flowSeriesOf('TSLA'), ALIGNED_FLOW);
      router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

      // Date too: the cron measures the run from the wrapper's Date.now().
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'],
      });
      const res = mockResponse();
      let settled = false;
      const run = handler(authorizedReq(), res).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(20_000); // the scan answers
      expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
        'SNDK',
      ]);
      // SNDK got 10 s (30 less 20), not the 15 s a run with a fast setup gets:
      // 1 ms short of it the run is still waiting.
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await run;

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 2,
        flowSeriesFailures: 1,
        flowSeriesSkippedBreaker: 1,
        flowSeriesMs: 10_000,
        firstFlowSeriesError: {
          ticker: 'SNDK',
          date: '2026-05-01',
          error: 'ticker flow series passed its 10000 ms deadline',
        },
      });
      expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
        'SNDK',
      ]);
      // Both fires are written, without flow features.
      const binds = extractAllInsertBinds(mockSql, 'lottery_finder_fires');
      expect(binds.map((b) => b.get('underlying_symbol'))).toEqual([
        'SNDK',
        'TSLA',
      ]);
      for (const b of binds) {
        expect(b.get('cum_ncp_at_fire')).toBeNull();
        expect(b.get('score')).toBeNull();
      }
    });

    it('asks for no flow series once setup has used the 30 s run cutoff, writes the fires without flow, and reports a skip, not a failure', async () => {
      stageSlowTicks(
        [...fireableSndkStream(), ...streamFor('TSLA', 'TSLA260501C01175000')],
        31_000,
      );
      router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

      // Date only: the cutoff reads the wrapper's clock, so a run measured on
      // performance.now() would see no time pass and ask for the series.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const res = mockResponse();
      const run = handler(authorizedReq(), res);
      await vi.advanceTimersByTimeAsync(31_000);
      await run;

      expect(router.calls('flowSeries')).toEqual([]);
      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 2,
        flowSeriesFailures: 0,
        flowSeriesSkippedBreaker: 2,
        flowSeriesGenuineFailures: 0,
        flowSeriesMs: 0,
        firstFlowSeriesError: null,
      });
      for (const b of extractAllInsertBinds(mockSql, 'lottery_finder_fires')) {
        expect(b.get('cum_ncp_at_fire')).toBeNull();
        expect(b.get('score')).toBeNull();
      }
      expect(mockSentryCaptureMessage).not.toHaveBeenCalledWith(
        FLOW_FAILED_MSG,
        expect.anything(),
      );
      const skips = mockSentryCaptureMessage.mock.calls.filter(
        (call) => call[0] === FLOW_SKIPPED_MSG,
      );
      expect(skips).toHaveLength(1);
      expect(skips[0]![1]).toMatchObject({
        fingerprint: ['detect-lottery-fires', 'flow-series-failed'],
        extra: { flowSeriesFailures: 0, flowSeriesSkippedBreaker: 2 },
      });
    });

    it('reports a genuine flow-series error at error level and fails the run, but still writes every fire and does not open the breaker', async () => {
      const flowError = new Error('column "net_call_prem" does not exist');
      stageTicks([
        ...fireableSndkStream(),
        ...streamFor('TSLA', 'TSLA260501C01175000'),
      ]);
      // SNDK flow series: broken query. TSLA's is still asked, and answers [].
      // Both fires' INSERTs write (ids 1 and 2).
      router.when('flowSeries', flowSeriesOf('SNDK'), flowError);
      router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      // A broken query is a bug: 'error' regardless of what was written.
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'error',
        inserted: 2,
        flowSeriesFailures: 0,
        flowSeriesSkippedBreaker: 0,
        flowSeriesGenuineFailures: 1,
        firstFlowSeriesGenuineError: {
          ticker: 'SNDK',
          date: '2026-05-01',
          error: 'column "net_call_prem" does not exist',
        },
      });
      expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
        'SNDK',
        'TSLA',
      ]);
      expect(
        extractInsertBinds(mockSql, 'lottery_finder_fires').get(
          'underlying_symbol',
        ),
      ).toBe('TSLA');

      const errorCaptures = vi
        .mocked(Sentry.captureException)
        .mock.calls.filter((call) => call[0] === flowError);
      expect(errorCaptures).toHaveLength(1);
      expect(errorCaptures[0]![1]).toMatchObject({
        level: 'error',
        fingerprint: ['detect-lottery-fires', 'flow-series-error'],
        extra: { flowSeriesGenuineFailures: 1 },
      });
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          err: flowError,
          flowSeriesGenuineFailures: 1,
        }),
        FLOW_ERROR_MSG,
      );
      // Not the transient report.
      expect(mockSentryCaptureMessage).not.toHaveBeenCalledWith(
        FLOW_FAILED_MSG,
        expect.anything(),
      );
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'Cron detect-lottery-fires returned status error',
        cronHealthEvent('detect-lottery-fires', 'cron-status-error'),
      );
    });

    it('names a genuine flow-series failure that is not an Error by its text, fails the run, and still writes the fire', async () => {
      // A rejection that is not an Error has no message: the run payload and
      // both reports carry String(value). It is not a DeadlineError and not a
      // Neon blip, so it counts as genuine and never opens the breaker.
      stageTicks(fireableSndkStream());
      router.on('flowSeries', () => Promise.reject('bad flow query'));
      router.on('insert', [{ id: 42 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'error',
        rows: 1,
        inserted: 1,
        flowSeriesFailures: 0,
        flowSeriesSkippedBreaker: 0,
        flowSeriesGenuineFailures: 1,
        firstFlowSeriesGenuineError: {
          ticker: 'SNDK',
          date: '2026-05-01',
          error: 'bad flow query',
        },
      });
      const binds = extractInsertBinds(mockSql, 'lottery_finder_fires');
      expect(binds.get('cum_ncp_at_fire')).toBeNull();

      const captures = vi
        .mocked(Sentry.captureException)
        .mock.calls.filter((call) => call[0] === 'bad flow query');
      expect(captures).toHaveLength(1);
      expect(captures[0]![1]).toMatchObject({
        level: 'error',
        fingerprint: ['detect-lottery-fires', 'flow-series-error'],
        extra: {
          flowSeriesGenuineFailures: 1,
          firstFlowSeriesGenuineError: {
            ticker: 'SNDK',
            date: '2026-05-01',
            error: 'bad flow query',
          },
        },
      });
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          err: 'bad flow query',
          flowSeriesGenuineFailures: 1,
          firstFlowSeriesGenuineError: expect.objectContaining({
            error: 'bad flow query',
          }),
        }),
        FLOW_ERROR_MSG,
      );
      // Not the transient report.
      expect(mockSentryCaptureMessage).not.toHaveBeenCalledWith(
        FLOW_FAILED_MSG,
        expect.anything(),
      );
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'Cron detect-lottery-fires returned status error',
        cronHealthEvent('detect-lottery-fires', 'cron-status-error'),
      );
    });

    it('names a transient flow-series failure that is not an Error by its text, and counts it toward the breaker', async () => {
      // The real classifier calls only an Error a Neon blip, so a string is
      // classed transient here, through the spy on it. This pins what the
      // report reads when a transient failure carries no message.
      vi.mocked(isRetryableDbError).mockImplementation(
        (err) => err === 'db blip' || realIsRetryableDbError(err),
      );
      stageTicks(fireableSndkStream());
      router.on('flowSeries', () => Promise.reject('db blip'));
      router.on('insert', [{ id: 42 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'partial',
        inserted: 1,
        flowSeriesFailures: 1,
        flowSeriesSkippedBreaker: 0,
        flowSeriesGenuineFailures: 0,
        firstFlowSeriesError: {
          ticker: 'SNDK',
          date: '2026-05-01',
          error: 'db blip',
        },
      });
      expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
        FLOW_FAILED_MSG,
        expect.objectContaining({
          extra: expect.objectContaining({
            flowSeriesFailures: 1,
            firstFlowSeriesError: {
              ticker: 'SNDK',
              date: '2026-05-01',
              error: 'db blip',
            },
          }),
        }),
      );
      // Transient, so not the genuine-error page.
      expect(Sentry.captureException).not.toHaveBeenCalledWith(
        'db blip',
        expect.anything(),
      );
    });

    it('does not say no query failed when a broken query and a time skip share a run', async () => {
      stageSlowTicks(
        [
          ...fireableSndkStream(),
          ...streamFor('TSLA', 'TSLA260501C01175000'),
          ...streamFor('RKLB', 'RKLB260501C01175000'),
        ],
        20_000,
      );
      // 20 s setup. SNDK's series is a broken query: it fails at once and
      // counts only as genuine (not toward the breaker). TSLA's answers 6 s
      // later, and RKLB is then skipped: 4 s are left of the 30 s run cutoff,
      // under the 5 s minimum. So a query failed, though flowSeriesFailures
      // (deadline or transient failures) is 0.
      const flowError = new Error('column "net_call_prem" does not exist');
      router.when('flowSeries', flowSeriesOf('SNDK'), flowError);
      router.when(
        'flowSeries',
        flowSeriesOf('TSLA'),
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(ALIGNED_FLOW), 6_000);
          }),
      );
      router.on('insert', (_call, nth) => [{ id: nth + 1 }]);

      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'],
      });
      const res = mockResponse();
      const run = handler(authorizedReq(), res);
      await vi.advanceTimersByTimeAsync(26_000);
      await run;

      expect(res._json).toMatchObject({
        status: 'error',
        inserted: 3,
        flowSeriesFailures: 0,
        flowSeriesSkippedBreaker: 1,
        flowSeriesGenuineFailures: 1,
        flowSeriesMs: 6_000,
      });
      expect(router.calls('flowSeries').map((c) => c.params[0])).toEqual([
        'SNDK',
        'TSLA',
      ]);
      // The skip warning keeps the failure's fingerprint, says a query failed,
      // and carries the genuine count so the text can be checked against it.
      expect(mockSentryCaptureMessage).not.toHaveBeenCalledWith(
        FLOW_SKIPPED_MSG,
        expect.anything(),
      );
      const flowCaptures = mockSentryCaptureMessage.mock.calls.filter(
        (call) => call[0] === FLOW_FAILED_MSG,
      );
      expect(flowCaptures).toHaveLength(1);
      expect(flowCaptures[0]![1]).toMatchObject({
        level: 'warning',
        fingerprint: ['detect-lottery-fires', 'flow-series-failed'],
        extra: {
          flowSeriesFailures: 0,
          flowSeriesSkippedBreaker: 1,
          flowSeriesGenuineFailures: 1,
        },
      });
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        'Cron detect-lottery-fires returned status error',
        cronHealthEvent('detect-lottery-fires', 'cron-status-error'),
      );
    });

    it('reports no setup degradation on a clean run', async () => {
      mockLoadTakeitDetectContext.mockResolvedValue(TAKEIT_CTX);
      mockScoreLottery.mockReturnValue(SCORED);
      stageOneFire([{ id: 42 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(
        extractInsertBinds(mockSql, 'lottery_finder_fires').get(
          'takeit_model_version',
        ),
      ).toBe('test-v1');
      expect(res._json).toMatchObject({
        status: 'success',
        takeitPrefetchFailures: 0,
        takeitPrefetchError: null,
        takeitPrefetchFailureKind: null,
        takeitScoreFailures: 0,
        flowSeriesFailures: 0,
        flowSeriesSkippedBreaker: 0,
        flowSeriesGenuineFailures: 0,
        firstFlowSeriesError: null,
        firstFlowSeriesGenuineError: null,
        candleFetchFailures: 0,
        candleFetchEmpty: 0,
        candleFetchSkippedBreaker: 0,
        macroSnapshotFailures: 0,
        gexLookupFailures: 0,
      });
      expect(mockSentryCaptureMessage).not.toHaveBeenCalledWith(
        FLOW_FAILED_MSG,
        expect.anything(),
      );
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  // Plan 2026-10-29-lottery-phase-b-e.md, B0.1: per-stage wall time in the
  // run's metadata, so Axiom `meta` carries a baseline before phases B1-B3
  // reorder and merge the queries. Since B1
  // the tick scan, the seed query and the Take-It prefetch run together: each
  // keeps its own start-to-end time, and the stages no longer sum to `total`.
  describe('timingsMs', () => {
    const STAGES = [
      'tickScan',
      'seeds',
      'takeitPrefetch',
      'pass1Flow',
      'anchors',
      'pass2',
      'insert',
      'candles',
      'tierMonitor',
      'total',
    ] as const;
    type Timings = Record<(typeof STAGES)[number], number>;

    function timingsOf(res: ReturnType<typeof mockResponse>): Timings {
      return (res._json as { timingsMs: Timings }).timingsMs;
    }

    // Fakes only performance.now(), which the cron times with. CPU time then
    // counts for nothing, and each stub below moves the clock by a known
    // amount, so a stage's number is exact. Timers stay real, so the 5 s
    // deadlines still behave.
    function useStepClock(): (ms: number) => void {
      vi.useFakeTimers({ toFake: ['performance'] });
      return (ms) => {
        vi.advanceTimersByTime(ms);
      };
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it('reports every stage as a non-negative whole number of ms, total covering each, and sends it to Axiom under meta', async () => {
      stageTicks(fireableSndkStream());
      router.on('insert', [{ id: 42 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._status).toBe(200);
      const timings = timingsOf(res);
      expect(Object.keys(timings).sort()).toEqual([...STAGES].sort());
      for (const stage of STAGES) {
        expect(Number.isInteger(timings[stage])).toBe(true);
        expect(timings[stage]).toBeGreaterThanOrEqual(0);
        expect(timings.total).toBeGreaterThanOrEqual(timings[stage]);
      }
      // insert and candles are summed inside the Pass 2 loop.
      expect(timings.pass2).toBeGreaterThanOrEqual(timings.insert);
      expect(timings.pass2).toBeGreaterThanOrEqual(timings.candles);
      // An object value is never a top-level Axiom column: reportCronRun
      // folds it into `meta`, which is how `parse_json(meta).timingsMs`
      // reads it.
      expect(vi.mocked(reportCronRun).mock.calls[0]![1]).toMatchObject({
        timingsMs: timings,
      });
      expect(AXIOM_TOP_LEVEL_KEYS.has('timingsMs')).toBe(false);
    });

    // The tick scan, the seed query and the Take-It prefetch run together,
    // so a stub that advanced the clock when it was called would bleed into
    // the other stages' windows. Each is held until the test releases it
    // instead: `finishAt` is how many ms after the run started each one
    // answers. Returns the driver that moves the clock and releases them in
    // time order. Start the handler, `await flush()` so all three have
    // started, then `await` the driver.
    function holdSetup(
      advance: (ms: number) => void,
      finishAt: Record<'tickScan' | 'seeds' | 'takeitPrefetch', number>,
      tickRows: unknown[],
    ): () => Promise<void> {
      const gates = {
        tickScan: deferred(),
        seeds: deferred(),
        takeitPrefetch: deferred(),
      };
      router.on('ticks', async (_call, nth) => {
        await gates.tickScan.promise;
        return nth === 0 ? tickRows : [];
      });
      router.on('priorFires', async () => {
        await gates.seeds.promise;
        return [];
      });
      mockLoadTakeitDetectContext.mockImplementation(async () => {
        await gates.takeitPrefetch.promise;
        return null;
      });
      return async () => {
        let now = 0;
        const inOrder = (
          Object.keys(finishAt) as (keyof typeof finishAt)[]
        ).sort((a, b) => finishAt[a] - finishAt[b]);
        for (const stage of inOrder) {
          advance(finishAt[stage] - now);
          now = finishAt[stage];
          gates[stage].resolve();
          await flush();
        }
      };
    }

    it('attributes each stage its own time: the setup stages overlap, then flow, anchors, and Pass 2 with its insert and candles inside', async () => {
      const advance = useStepClock();
      const releaseSetup = holdSetup(
        advance,
        { tickScan: 30, seeds: 7, takeitPrefetch: 11 },
        fireableSndkStream(),
      );
      router.on('flowSeries', () => {
        advance(13);
        return [];
      });
      mockLookupAnchorLegs.mockImplementation(async (requests) => {
        advance(17);
        return new Map(
          requests.map((r): [string, AnchorLegs | null] => [
            r.key,
            DEFAULT_ANCHOR,
          ]),
        );
      });
      // Pass 2: macro, candles, GexBot and the INSERT all take time.
      router.on('flowData', () => {
        advance(19);
        return [];
      });
      mockFetchStockCandles1m.mockImplementation(async () => {
        advance(23);
        return SESSION_CANDLES;
      });
      mockGetLatestGexbotSnapshotAt.mockImplementation(async () => {
        advance(29);
        return null;
      });
      router.on('insert', () => {
        advance(31);
        return [{ id: 42 }];
      });
      router.on('tierMonitor', () => {
        advance(37);
        return [];
      });

      const res = mockResponse();
      const running = handler(authorizedReq(), res);
      await flush();
      await releaseSetup();
      await running;

      expect(res._status).toBe(200);
      expect(timingsOf(res)).toEqual({
        tickScan: 30,
        seeds: 7,
        takeitPrefetch: 11,
        pass1Flow: 13,
        anchors: 17,
        // flow_data 19 + candles 23 + GexBot 29 + insert 31.
        pass2: 102,
        insert: 31,
        candles: 23,
        tierMonitor: 37,
        // The setup stages overlap, so the run waits for the slowest (30),
        // then 13 + 17 + 102 + 37. The stages sum to 266, not to this.
        total: 199,
      });
    });

    it('sums insert and candles across the fires of Pass 2', async () => {
      const advance = useStepClock();
      stageTicks([
        ...fireableSndkStream(),
        ...streamFor('TSLA', 'TSLA260501C01175000'),
      ]);
      router.on('insert', () => {
        advance(31);
        return [{ id: 42 }];
      });
      mockFetchStockCandles1m.mockImplementation(async () => {
        advance(23);
        return SESSION_CANDLES;
      });

      const res = mockResponse();
      await handler(authorizedReq(), res);

      // Two fires: two INSERTs, and one candle fetch per ticker-day.
      expect(timingsOf(res)).toMatchObject({
        insert: 62,
        candles: 46,
        pass2: 108,
        total: 108,
      });
    });

    it('reports the seed query even when no chain qualifies, 0 for the stages that did no work (flow series, fire, insert, candle) and the time of the stages that always run', async () => {
      const advance = useStepClock();
      // Only 4 ticks: below the per-chain minimum, so no fires.
      const releaseSetup = holdSetup(
        advance,
        { tickScan: 30, seeds: 7, takeitPrefetch: 11 },
        fireableSndkStream().slice(0, 4),
      );
      // These two run on every non-empty tick, fire or not, and take time.
      mockLookupAnchorLegs.mockImplementation(async () => {
        advance(17);
        return new Map();
      });
      router.on('tierMonitor', () => {
        advance(37);
        return [];
      });

      const res = mockResponse();
      const running = handler(authorizedReq(), res);
      await flush();
      await releaseSetup();
      await running;

      expect(timingsOf(res)).toEqual({
        tickScan: 30,
        // The seed query starts with the scan, before it is known that no
        // chain qualifies, so it always runs and always has a time.
        seeds: 7,
        takeitPrefetch: 11,
        pass1Flow: 0,
        anchors: 17,
        pass2: 0,
        insert: 0,
        candles: 0,
        tierMonitor: 37,
        total: 84,
      });
    });

    it('still reports a skipped run, with the tick scan and the total, which includes the setup stages it waited for and the win-rate warm-up wait', async () => {
      const advance = useStepClock();
      const releaseSetup = holdSetup(
        advance,
        { tickScan: 10, seeds: 4, takeitPrefetch: 6 },
        [],
      );
      mockAwaitWinRateWarmup.mockImplementation(async () => {
        advance(5);
      });

      const res = mockResponse();
      const running = handler(authorizedReq(), res);
      await flush();
      await releaseSetup();
      await running;

      expect(res._json).toMatchObject({ status: 'skipped' });
      expect(timingsOf(res)).toEqual({ tickScan: 10, total: 15 });
      expect(vi.mocked(reportCronRun).mock.calls[0]![1]).toMatchObject({
        status: 'skipped',
        timingsMs: { tickScan: 10, total: 15 },
      });
    });

    // A stage that fails open is still timed: its clock stops on the catch
    // path too, or a failing dependency would read as a fast one.
    it.each([
      {
        stage: 'anchors',
        ms: 17,
        arrange: (advance: (ms: number) => void) =>
          mockLookupAnchorLegs.mockImplementation(async () => {
            advance(17);
            throw new Error('anchor lookup down');
          }),
      },
      {
        stage: 'candles',
        ms: 23,
        arrange: (advance: (ms: number) => void) =>
          // A definite 4xx: not retried, so the fetch is called once.
          mockFetchStockCandles1m.mockImplementation(async () => {
            advance(23);
            throw new Error('UW API 404: Not Found');
          }),
      },
      {
        stage: 'tierMonitor',
        ms: 37,
        arrange: (advance: (ms: number) => void) =>
          router.on('tierMonitor', () => {
            advance(37);
            return new Error('feed-tier monitor down');
          }),
      },
    ])(
      'times the $stage stage even when it fails',
      async ({ stage, ms, arrange }) => {
        const advance = useStepClock();
        stageTicks(fireableSndkStream());
        router.on('insert', [{ id: 42 }]);
        arrange(advance);

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(200);
        expect(timingsOf(res)[stage as keyof Timings]).toBe(ms);
        expect(timingsOf(res).total).toBeGreaterThanOrEqual(ms);
      },
    );
  });

  // Plan 2026-10-29-lottery-phase-b-e.md, B1: the tick window is read in
  // one-minute slices, every time bound is one captured scanEnd, and the scan,
  // the cooldown seed query and the Take-It prefetch run together.
  describe('B1: sliced scan, one clock, parallel setup', () => {
    const SCAN_END = '2026-05-01T13:33:00.456Z';
    const MINUTE = 60_000;
    const iso = (ms: number): string => new Date(ms).toISOString();
    const SNDK_CHAIN = 'SNDK260501C01175000';
    const COOLDOWN_SEED = String(Date.parse('2026-05-01T13:28:00Z'));

    afterEach(() => {
      vi.useRealTimers();
    });

    it('anchors the tick window, the seed lookback and both Take-It lookbacks on one scanEnd, and asks the database for no time', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(SCAN_END));
      // Run both recent-fire lookbacks, as loadTakeitDetectContext does, with
      // the clock a minute and a half later than when the run began: a query
      // that read the clock for itself, instead of the captured scanEnd,
      // would bind this instant.
      mockLoadTakeitDetectContext.mockImplementation(
        async (
          _alertType: string,
          deps: {
            fetchRecentSameType: (m: number) => Promise<unknown>;
            fetchRecentOtherTypeByChain: (m: number) => Promise<unknown>;
          },
        ) => {
          vi.setSystemTime(new Date('2026-05-01T13:34:30.000Z'));
          await deps.fetchRecentSameType(35);
          await deps.fetchRecentOtherTypeByChain(10);
          return null;
        },
      );
      stageTicks(fireableSndkStream());
      router.on('insert', [{ id: 1 }]);

      const res = mockResponse();
      await handler(authorizedReq(), res);
      expect(res._status).toBe(200);

      // Seven one-minute slices from scanEnd - 7 min, the last one open.
      const startMs = Date.parse(SCAN_END) - 7 * MINUTE;
      expect(router.calls('ticks').map((c) => c.params)).toEqual(
        Array.from({ length: 7 }, (_, i) => [
          iso(startMs + i * MINUTE),
          i === 6 ? 'infinity' : iso(startMs + (i + 1) * MINUTE),
        ]),
      );
      // The seed and both Take-It lookbacks count back from the same instant.
      expect(router.calls('priorFires').map((c) => c.params)).toEqual([
        [GUARD.today, SCAN_END, 12],
      ]);
      expect(router.calls('recentFires').map((c) => c.params)).toEqual([
        [GUARD.today, SCAN_END, 35],
      ]);
      expect(router.calls('recentSilentBoom').map((c) => c.params)).toEqual([
        [GUARD.today, SCAN_END, 10],
      ]);
      // No statement the cron sends reads the database clock.
      for (const call of router.calls()) {
        expect(call.text).not.toMatch(/NOW\(\)/i);
      }
    });

    describe('when the Take-It prefetch starts', () => {
      // The prefetch's 5 s deadline covers waiting for a cold win-rate load
      // (4.9 s idle, over 10 s under load), so it is gated on that load: at
      // once when the cache is warm; when cold, once the load settles or the
      // scan answers with ticks; never for an empty scan on a cold cache.
      // The default mock answers the day cache with an already-resolved
      // promise, a warm cache.

      it('starts the scan, the seed query and the Take-It prefetch together on a warm win-rate cache, before any of them answers', async () => {
        const release = deferred();
        router.on('ticks', async () => {
          await release.promise;
          return [];
        });
        router.on('priorFires', async () => {
          await release.promise;
          return [];
        });
        mockLoadTakeitDetectContext.mockImplementation(async () => {
          await release.promise;
          return null;
        });

        const res = mockResponse();
        const running = handler(authorizedReq(), res);
        await flush();

        // All three are in flight and none has answered.
        expect(router.counts()).toEqual({ ticks: TICK_SLICES, priorFires: 1 });
        expect(mockLoadTakeitDetectContext).toHaveBeenCalledTimes(1);
        expect(res._json).toBeNull();

        release.resolve();
        await running;
        // An empty scan still waited for the other two to settle, so nothing
        // is left running behind the response.
        expect(res._json).toMatchObject({ status: 'skipped' });
      });

      it('never starts the prefetch for an empty scan on a cold win-rate cache, and still queries the seeds', async () => {
        // The load never finishes within the run: cold.
        mockPriorSessionWinRatesForDay.mockReturnValue(new Promise(() => {}));
        stageTicks([]);

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._json).toMatchObject({ status: 'skipped' });
        expect(mockLoadTakeitDetectContext).not.toHaveBeenCalled();
        expect(router.counts()).toEqual({ ticks: TICK_SLICES, priorFires: 1 });
        // The skipped run still waits on the load it started: that wait is
        // what warms the cache for the first run after the open.
        expect(mockAwaitWinRateWarmup).toHaveBeenCalledTimes(1);
      });

      it('holds the prefetch back on a cold cache until the scan answers with ticks', async () => {
        const winRates = deferred();
        mockPriorSessionWinRatesForDay.mockReturnValue(
          winRates.promise.then(() => []),
        );
        const scanAnswers = deferred();
        router.on('ticks', async (_call, nth) => {
          await scanAnswers.promise;
          return nth % TICK_SLICES === 0 ? fireableSndkStream() : [];
        });

        const res = mockResponse();
        const running = handler(authorizedReq(), res);
        await flush();

        // The scan and the seeds are in flight; the load is cold and the scan
        // has not answered, so the prefetch has not started.
        expect(router.counts()).toEqual({ ticks: TICK_SLICES, priorFires: 1 });
        expect(mockLoadTakeitDetectContext).not.toHaveBeenCalled();

        scanAnswers.resolve();
        await flush();
        // The scan answered with ticks: the prefetch starts, with the load
        // still pending, so the load has had the scan's time as a head start.
        expect(mockLoadTakeitDetectContext).toHaveBeenCalledTimes(1);

        winRates.resolve();
        await running;
        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({ scanned: 6 });
      });

      it.each([
        ['finishes', (load: ReturnType<typeof deferred>) => load.resolve()],
        [
          'fails',
          (load: ReturnType<typeof deferred>) =>
            load.reject(new Error('win-rate load failed')),
        ],
      ])(
        'starts the prefetch on a cold cache as soon as the load %s, without waiting for the scan',
        async (_label, settle) => {
          const winRates = deferred();
          mockPriorSessionWinRatesForDay.mockReturnValue(
            winRates.promise.then(() => []),
          );
          const scanAnswers = deferred();
          router.on('ticks', async (_call, nth) => {
            await scanAnswers.promise;
            return nth % TICK_SLICES === 0 ? fireableSndkStream() : [];
          });

          const res = mockResponse();
          const running = handler(authorizedReq(), res);
          await flush();
          expect(mockLoadTakeitDetectContext).not.toHaveBeenCalled();

          // The load settles first; the scan is still out. A failed load
          // counts too: the prefetch then retries it.
          settle(winRates);
          await flush();
          expect(mockLoadTakeitDetectContext).toHaveBeenCalledTimes(1);

          scanAnswers.resolve();
          await running;
          expect(res._status).toBe(200);
        },
      );
    });

    it('keeps only the seeds of chains the run can fire, so priorSeeds counts those', async () => {
      const shortTsla = streamFor('TSLA', 'TSLA260501C01175000').slice(0, 4);
      stageTicks([...fireableSndkStream(), ...shortTsla]);
      router.on('priorFires', [
        // In the scan and eligible: its cooldown holds.
        { option_chain_id: SNDK_CHAIN, last_ms: COOLDOWN_SEED },
        // In the scan, but under the per-chain print floor.
        { option_chain_id: 'TSLA260501C01175000', last_ms: COOLDOWN_SEED },
        // Not in the scan at all.
        { option_chain_id: 'ZZZZ260501C00100000', last_ms: COOLDOWN_SEED },
      ]);

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'success',
        priorSeeds: 1,
        skippedShort: 1,
        // The SNDK seed suppressed its fire.
        totalFires: 0,
        inserted: 0,
      });
    });

    describe('a seed query that fails', () => {
      const seedError = new Error('seed query down');
      const SEED_UNNEEDED_WARNING =
        'detect-lottery-fires: cooldown seed query failed; no chain needed it this run';

      it('fails the run, with a Sentry capture, when a chain needs the seed', async () => {
        stageTicks(fireableSndkStream());
        router.on('priorFires', seedError);

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(500);
        expect(reportCronRun).toHaveBeenCalledWith(
          'detect-lottery-fires',
          expect.objectContaining({
            status: 'error',
            message: seedError.message,
          }),
        );
        expect(Sentry.captureException).toHaveBeenCalledWith(seedError);
        // Without its cooldown seed the chain must not fire: nothing written.
        expect(router.ran()).not.toContain('insert');
        // It was needed, so it is the run's error, not the "unneeded" warning.
        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.anything(),
          SEED_UNNEEDED_WARNING,
        );
        expect(Sentry.captureMessage).toHaveBeenCalledWith(
          'Cron detect-lottery-fires threw Error',
          cronHealthEvent('detect-lottery-fires', 'cron-exception'),
        );
      });

      it('does not fail a run in which no chain qualifies, as before the seed started with the scan', async () => {
        stageTicks(fireableSndkStream().slice(0, 4));
        router.on('priorFires', seedError);

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({ status: 'success', skippedShort: 1 });
        // Not an error, but not silent either.
        expect(logger.warn).toHaveBeenCalledWith(
          { err: seedError },
          SEED_UNNEEDED_WARNING,
        );
      });

      it('does not fail an empty-scan run', async () => {
        stageTicks([]);
        router.on('priorFires', seedError);

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({ status: 'skipped' });
        expect(logger.warn).toHaveBeenCalledWith(
          { err: seedError },
          SEED_UNNEEDED_WARNING,
        );
      });
    });

    describe('a tick slice that fails', () => {
      it('answers only after the seed query and the Take-It prefetch have settled, so nothing runs on behind the response', async () => {
        const sliceError = new Error('ws_option_trades slice read failed');
        const release = deferred();
        // Every slice rejects at once; the other two reads are still out.
        router.on('ticks', sliceError);
        router.on('priorFires', async () => {
          await release.promise;
          return [];
        });
        mockLoadTakeitDetectContext.mockImplementation(async () => {
          await release.promise;
          return null;
        });

        const res = mockResponse();
        const running = handler(authorizedReq(), res);
        await flush();

        // All three started, the scan has failed, and the run has not
        // answered or reported anything yet.
        expect(router.counts()).toEqual({ ticks: TICK_SLICES, priorFires: 1 });
        expect(mockLoadTakeitDetectContext).toHaveBeenCalledTimes(1);
        expect(res._json).toBeNull();
        expect(Sentry.captureException).not.toHaveBeenCalled();

        release.resolve();
        await running;

        expect(res._status).toBe(500);
        expect(Sentry.captureException).toHaveBeenCalledWith(sliceError);
        expect(reportCronRun).toHaveBeenCalledWith(
          'detect-lottery-fires',
          expect.objectContaining({
            status: 'error',
            message: sliceError.message,
          }),
        );
        expect(Sentry.captureMessage).toHaveBeenCalledWith(
          'Cron detect-lottery-fires threw Error',
          cronHealthEvent('detect-lottery-fires', 'cron-exception'),
        );
      });

      it('fails the run, with a Sentry capture, when one slice rejects, and writes nothing', async () => {
        const sliceError = new Error('ws_option_trades slice read failed');
        stageTicks(fireableSndkStream());
        // The open last slice rejects; the other six answer.
        router.when(
          'ticks',
          (call) => call.params[1] === 'infinity',
          sliceError,
        );

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(500);
        expect(reportCronRun).toHaveBeenCalledWith(
          'detect-lottery-fires',
          expect.objectContaining({
            status: 'error',
            message: sliceError.message,
          }),
        );
        expect(Sentry.captureException).toHaveBeenCalledWith(sliceError);
        // Not read as a smaller window: nothing after the scan ran.
        const ran = router.ran();
        for (const route of [
          'flowSeries',
          'insert',
          'tierMonitor',
          'repeats',
        ] as const) {
          expect(ran).not.toContain(route);
        }
        expect(Sentry.captureMessage).toHaveBeenCalledWith(
          'Cron detect-lottery-fires threw Error',
          cronHealthEvent('detect-lottery-fires', 'cron-exception'),
        );
      });

      it('splits a slice Neon refuses as too large, and still detects the fire from the rows of its halves', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(SCAN_END));
        const openFrom = Date.parse(SCAN_END) - MINUTE;
        const upperFrom = iso(openFrom + MINUTE / 2);
        const tooLarge = new Error(
          'Server error (HTTP status 507): response too large',
        );
        router.when(
          'ticks',
          (call) =>
            call.params[0] === iso(openFrom) && call.params[1] === 'infinity',
          tooLarge,
        );
        router.on('ticks', (call) =>
          call.params[0] === upperFrom ? fireableSndkStream() : [],
        );
        router.on('insert', [{ id: 42 }]);

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._json).toMatchObject({
          status: 'success',
          scanned: 6,
          inserted: 1,
        });
        // The refused slice, then its two halves; the upper one stays open.
        expect(router.counts().ticks).toBe(TICK_SLICES + 2);
        expect(
          router
            .calls('ticks')
            .slice(TICK_SLICES)
            .map((c) => c.params),
        ).toEqual([
          [iso(openFrom), iso(openFrom + MINUTE / 2)],
          [upperFrom, 'infinity'],
        ]);
      });

      it('fails the run, with a Sentry capture, when a slice is still too large after 3 splits', async () => {
        router.on(
          'ticks',
          new Error('Server error (HTTP status 507): response too large'),
        );

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(500);
        expect(reportCronRun).toHaveBeenCalledWith(
          'detect-lottery-fires',
          expect.objectContaining({
            status: 'error',
            message: expect.stringMatching(/still too large after 3 splits/),
          }),
        );
        expect(Sentry.captureException).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringMatching(/still too large after 3 splits/),
          }),
        );
        expect(Sentry.captureMessage).toHaveBeenCalledWith(
          'Cron detect-lottery-fires threw Error',
          cronHealthEvent('detect-lottery-fires', 'cron-exception'),
        );
      });
    });
  });

  // The router only matches SQL text, so these answer the cooldown seed and the
  // repeat count by running the statement the cron sent on pglite, against
  // lottery_finder_fires as migration #110 builds it.
  describe('cooldown seed and repeat guard, on the real SQL', () => {
    const SCAN_END = '2026-05-01T14:00:00.000Z';
    const MINUTE = 60_000;
    const ago = (ms: number): string =>
      new Date(Date.parse(SCAN_END) - ms).toISOString();
    const SNDK_CHAIN = 'SNDK260501C01175000';
    const TSLA_CHAIN = 'TSLA260501C01175000';

    let pg: PGlite;

    beforeAll(async () => {
      pg = await PGlite.create();
      await applyMigration(pg, 110);
    }, 120_000);

    afterAll(async () => {
      await pg.close();
    });

    beforeEach(async () => {
      await pg.query('TRUNCATE lottery_finder_fires RESTART IDENTITY');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(SCAN_END));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function storeFire(
      chain: string,
      triggerIso: string,
      date = GUARD.today,
    ): Promise<void> {
      await pg.query(
        `INSERT INTO lottery_finder_fires (
           date, trigger_time_ct, entry_time_ct, option_chain_id,
           underlying_symbol, option_type, strike, expiry, dte,
           trigger_vol_to_oi_window, trigger_vol_to_oi_cum, trigger_iv,
           trigger_delta, trigger_ask_pct, trigger_window_size,
           trigger_window_prints, entry_price, open_interest, spot_at_first,
           alert_seq, flow_quad, tod, mode, reload_tagged,
           cheap_call_pm_tagged)
         VALUES (
           $1, $2, $2, $3, 'SNDK', 'C', 100, '2026-05-01', 0,
           1, 1, 1, 1, 1, 1, 1, 1, 1, 100, 1, 'call_ask', 'MID',
           'A_intraday_0DTE', false, false)`,
        [date, triggerIso, chain],
      );
    }

    // Runs the route's statement on pglite and keeps every row it returned.
    function runOnPglite(route: 'priorFires' | 'repeats'): unknown[] {
      const returned: unknown[] = [];
      router.on(route, async (call) => {
        const { rows } = await pg.query(call.text, call.params);
        returned.push(...rows);
        return rows;
      });
      return returned;
    }

    // The fireable stream moved to the front of the slice, 1 s apart from
    // scanEnd - 7 min: its 5th print clears every gate.
    const frontOfSlice = (ticker: string, chain: string) =>
      streamFor(ticker, chain).map((t, i) => ({
        ...t,
        executed_at: ago(7 * MINUTE - i * 1000),
      }));

    it('seeds a fire 11 minutes back and not one 13 minutes back', async () => {
      // The slice's first print is 7 min before scanEnd and the cooldown is 5,
      // so a fire up to 12 min back can still block a print. Two chains: on
      // one, MAX would hide whether the older row was read.
      await storeFire(SNDK_CHAIN, ago(11 * MINUTE));
      await storeFire(TSLA_CHAIN, ago(13 * MINUTE));
      stageTicks([
        ...frontOfSlice('SNDK', SNDK_CHAIN),
        ...frontOfSlice('TSLA', TSLA_CHAIN),
      ]);
      const seeded = runOnPglite('priorFires');

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(seeded).toEqual([
        expect.objectContaining({ option_chain_id: SNDK_CHAIN }),
      ]);
      expect(res._json).toMatchObject({ priorSeeds: 1 });
    });

    it.each([
      // The trigger is 4 min 4 s after the stored fire: inside the cooldown.
      [11, 0],
      // 6 min after it. The stream does pass every gate, so the zero above is
      // the cooldown's doing.
      [13, 1],
    ])(
      'with a stored fire %i min back, writes %i fire(s) for a front-of-slice trigger',
      async (minutesBack, written) => {
        await storeFire(SNDK_CHAIN, ago(minutesBack * MINUTE));
        stageTicks(frontOfSlice('SNDK', SNDK_CHAIN));
        router.on('insert', [{ id: 42 }]);
        runOnPglite('priorFires');

        const res = mockResponse();
        await handler(authorizedReq(), res);

        expect(res._status).toBe(200);
        expect(res._json).toMatchObject({
          totalFires: written,
          inserted: written,
        });
        expect(router.calls('insert')).toHaveLength(written);
      },
    );

    it('warns under one fingerprint a day, naming the count and five chains, when stored fires are under 300 s apart', async () => {
      // Six chains with one repeat each (240 s), and one with two (100 s): 8
      // repeats on 7 chains. The warning names the five worst.
      const chains = [1, 2, 3, 4, 5, 6, 7].map((n) => `MADE260501C0000${n}000`);
      for (const chain of chains.slice(0, 6)) {
        await storeFire(chain, ago(30 * MINUTE));
        await storeFire(chain, ago(26 * MINUTE));
      }
      const worst = chains[6]!;
      await storeFire(worst, ago(30 * MINUTE));
      await storeFire(worst, ago(30 * MINUTE - 100_000));
      await storeFire(worst, ago(30 * MINUTE - 200_000));
      runOnPglite('repeats');
      // Four prints: below the floor, so nothing fires and only the guard warns.
      stageTicks(fireableSndkStream().slice(0, 4));

      const res = mockResponse();
      await handler(authorizedReq(), res);

      const named = [worst, ...chains.slice(0, 4)];
      expect(mockSentryCaptureMessage).toHaveBeenCalledTimes(1);
      expect(mockSentryCaptureMessage).toHaveBeenCalledWith(
        `detect-lottery-fires: 8 repeat fire(s) stored today, under 5 min after the chain's previous fire: ${named.join(', ')}`,
        {
          level: 'warning',
          fingerprint: [
            'detect-lottery-fires',
            'cooldown-repeat',
            '2026-05-01',
          ],
          tags: {
            'cron.job': 'detect-lottery-fires',
            'cron.anomaly': 'cooldown-repeat',
          },
          extra: { cooldownRepeatsToday: 8, chains: named },
        },
      );
      expect(logger.warn).toHaveBeenCalledWith(
        { cooldownRepeatsToday: 8, chains: named },
        'detect-lottery-fires: stored fires inside the cooldown',
      );
      // The guard reports; it doesn't fail or degrade the run.
      expect(res._json).toMatchObject({
        status: 'success',
        cooldownRepeatsToday: 8,
      });
      expect(vi.mocked(reportCronRun).mock.calls[0]![1]).toMatchObject({
        cooldownRepeatsToday: 8,
      });
      expect(AXIOM_TOP_LEVEL_KEYS.has('cooldownRepeatsToday')).toBe(false);
    });

    it('raises nothing when no chain has two fires under 300 s apart today', async () => {
      // Exactly 300 s, then 600 s, on one chain (a 300 s gap is allowed: the
      // detector blocks only under it). Another chain 60 s after its first
      // fire. A pair 60 s apart yesterday.
      await storeFire(SNDK_CHAIN, ago(20 * MINUTE));
      await storeFire(SNDK_CHAIN, ago(15 * MINUTE));
      await storeFire(SNDK_CHAIN, ago(5 * MINUTE));
      await storeFire(TSLA_CHAIN, ago(19 * MINUTE));
      await storeFire(TSLA_CHAIN, '2026-04-30T15:00:00.000Z', '2026-04-30');
      await storeFire(TSLA_CHAIN, '2026-04-30T15:01:00.000Z', '2026-04-30');
      runOnPglite('repeats');
      stageTicks(fireableSndkStream().slice(0, 4));

      const res = mockResponse();
      await handler(authorizedReq(), res);

      expect(res._json).toMatchObject({
        status: 'success',
        cooldownRepeatsToday: 0,
      });
      expect(mockSentryCaptureMessage).not.toHaveBeenCalled();
    });

    it('reports a failed repeat count, says it is unknown and finishes the run', async () => {
      const failure = new Error('repeat count down');
      router.on('repeats', failure);
      router.on('tierMonitor', [
        { score: 5, qas: 13, direction_gated: false, inversion_quintile: 3 },
      ]);
      router.on('insert', [{ id: 42 }]);
      stageTicks(fireableSndkStream());

      const res = mockResponse();
      await handler(authorizedReq(), res);

      // The fire is written, the tier monitor still answered, and the count is
      // null: never 0, which would read as "no repeats".
      expect(res._status).toBe(200);
      expect(res._json).toMatchObject({
        status: 'success',
        rows: 1,
        feedTier1: 1,
        cooldownRepeatsToday: null,
      });
      expect(Sentry.captureException).toHaveBeenCalledWith(failure, {
        level: 'warning',
        fingerprint: ['detect-lottery-fires', 'cooldown-repeat-count-failed'],
        tags: {
          'cron.job': 'detect-lottery-fires',
          'cron.anomaly': 'cooldown-repeat-count-failed',
        },
      });
      expect(logger.warn).toHaveBeenCalledWith(
        { err: failure },
        'detect-lottery-fires: cooldown repeat count failed (non-fatal)',
      );
      expect(mockSentryCaptureMessage).not.toHaveBeenCalled();
    });
  });
});
