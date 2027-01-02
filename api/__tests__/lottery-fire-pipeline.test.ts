// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Spies over the real implementations: the retry budget is pinned on
// withDbRetry, and the failure paths classify transient vs genuine against the
// real DB_RETRYABLE_RX.
vi.mock('../_lib/db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/db.js')>();
  return {
    ...actual,
    withDbRetry: vi.fn((fn: () => Promise<unknown>) => fn()),
    isRetryableDbError: vi.fn(actual.isRetryableDbError),
  };
});

// The real scorer behind a spy, so a test can read which weights and which
// input each scoring got.
vi.mock('../_lib/lottery-score-weights-v2.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../_lib/lottery-score-weights-v2.js')
    >();
  return { ...actual, scoreLotteryV2: vi.fn(actual.scoreLotteryV2) };
});

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn(), captureMessage: vi.fn() },
  metrics: { increment: vi.fn() },
}));

// The real module builds its clients at import and warns with no KV env.
vi.mock('../_lib/redis.js', () => ({
  redis: {},
  limiterRedis: {},
  createRedis: () => ({}),
  safeRedis: vi.fn(),
  safeRedisVoid: vi.fn(),
}));

// The candle, anchor and GexBot reads are outside calls; computeRangePos and
// mapToGexbotTicker stay real.
vi.mock('../_lib/uw-stock-candles.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_lib/uw-stock-candles.js')>()),
  fetchStockCandles1m: vi.fn(),
}));
vi.mock('../_lib/anchor-legs.js', () => ({ lookupAnchorLegs: vi.fn() }));
vi.mock('../_lib/gexbot-queries.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../_lib/gexbot-queries.js')>()),
  getLatestGexbotSnapshotAt: vi.fn(),
}));

// The real scorer behind a spy: a null context answers all null on its own.
vi.mock('../_lib/takeit-detect.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/takeit-detect.js')>();
  return { ...actual, scoreLottery: vi.fn(actual.scoreLottery) };
});

import { lookupAnchorLegs, type AnchorLegs } from '../_lib/anchor-legs.js';
import { isRetryableDbError, withDbRetry } from '../_lib/db.js';
import {
  getLatestGexbotSnapshotAt,
  type FireTimeGexbotSnapshot,
} from '../_lib/gexbot-queries.js';
import {
  anchorKey,
  applyClusterBonus,
  buildCofireEntries,
  computeClusterSize,
  createLotteryRunCounters,
  fetchFireGexbot,
  fetchFireMacro,
  fetchFireRangePos,
  lookupFireAnchors,
  lotteryTakeitLookbacks,
  prepareFires,
  scoreFireRecord,
  scoreFireTakeit,
  type CommittedFireEntry,
  type LotteryFiresTable,
  type LotteryScoringContext,
  type PreparedFire,
} from '../_lib/lottery-fire-pipeline.js';
import type { LotteryFireRecord } from '../_lib/lottery-finder.js';
import {
  EMPTY_MACRO,
  type DbClient,
  type MacroSnapshot,
} from '../_lib/lottery-macro-snapshot.js';
import { scoreLotteryV2 } from '../_lib/lottery-score-weights-v2.js';
import type { ChainGroup } from '../_lib/lottery-tick-scan.js';
import type { LotteryWeights } from '../_lib/lottery-weights-schema.js';
import {
  SEED_LOTTERY_WEIGHTS,
  SEED_LOTTERY_WEIGHTS_VERSION,
} from '../_lib/lottery-weights-seed.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';
import {
  scoreLottery,
  type TakeitDetectContext,
} from '../_lib/takeit-detect.js';
import {
  fetchStockCandles1m,
  type UWStockCandle,
} from '../_lib/uw-stock-candles.js';

// 2026-05-01 is a Friday, in daylight time: ET midnight is 04:00Z.
const DATE = '2026-05-01';

const SEED = {
  version: SEED_LOTTERY_WEIGHTS_VERSION,
  weights: SEED_LOTTERY_WEIGHTS,
};

// The seed with one ticker weighted 3 higher: a second weights version whose
// score of the same fire differs by exactly 3.
function seedPlus3(ticker: string): LotteryWeights {
  const copy = structuredClone(SEED_LOTTERY_WEIGHTS) as LotteryWeights;
  copy.features.ticker_weights[ticker] =
    (copy.features.ticker_weights[ticker] ?? 0) + 3;
  return copy;
}

// Net call premium above net put premium from before the first print: every
// call fire of the session is aligned.
const ALIGNED_CALL_FLOW = [
  { ts: '2026-05-01T13:29:30Z', cum_ncp: '5000000', cum_npp: '1000000' },
];

const mockDb = vi.fn<DbClient>();

function makeContext(
  over: Partial<LotteryScoringContext> = {},
): LotteryScoringContext {
  return {
    db: mockDb,
    apiKey: 'test-uw-key',
    logger,
    source: 'test-source',
    deadlines: {
      flowSeriesMs: () => 15_000,
      candlesAllowed: () => true,
    },
    weights: { active: SEED, takeit: SEED },
    takeitCtx: null,
    tickerFlowCache: new Map(),
    candleCache: new Map(),
    counters: createLotteryRunCounters(),
    stageMs: { pass1Flow: 0, anchors: 0, pass2: 0, insert: 0, candles: 0 },
    ...over,
  };
}

function record(over: Partial<LotteryFireRecord> = {}): LotteryFireRecord {
  return {
    triggerTimeCt: new Date('2026-05-01T13:32:30Z'),
    entryTimeCt: new Date('2026-05-01T13:32:31Z'),
    entryPrice: 0.5,
    triggerVolToOiWindow: 0.15,
    triggerVolToOiCum: 0.15,
    triggerVolToOiDay: null,
    triggerIv: 0.5,
    triggerDelta: 0.18,
    triggerGamma: null,
    triggerAskPct: 1,
    triggerWindowPrints: 6,
    triggerWindowSize: 150,
    openInterest: 1000,
    spotAtFirst: 1170,
    spotAtTrigger: 1170,
    alertSeq: 1,
    minutesSincePrevFire: 0,
    date: DATE,
    underlyingSymbol: 'SNDK',
    optionChainId: 'SNDK260501C01175000',
    optionType: 'C',
    strike: 1175,
    expiry: DATE,
    dte: 0,
    mode: 'A_intraday_0DTE',
    flowQuad: 'call_ask',
    tod: 'AM_open',
    reloadTagged: false,
    cheapCallPmTagged: false,
    burstRatioVsPrev: null,
    entryDropPctVsPrev: null,
    ...over,
  };
}

// A chain whose prints, 30 s apart, clear every v4 gate: one fire, at the
// fifth print. 50 + 20 + 20 + 20 + 20 contracts on OI 1000, all ask side.
function chain(
  ticker: string,
  over: { oi?: number; prints?: number; startIso?: string } = {},
): ChainGroup {
  const optionChain = `${ticker}260501C01175000`;
  const startMs = Date.parse(over.startIso ?? '2026-05-01T13:30:00Z');
  const oi = over.oi ?? 1000;
  return {
    ticker,
    optionChain,
    optionType: 'C',
    strike: 1175,
    expiry: DATE,
    oi,
    ticks: Array.from({ length: over.prints ?? 6 }, (_, i) => ({
      executedAt: new Date(startMs + i * 30_000),
      optionChain,
      optionType: 'C' as const,
      strike: 1175,
      expiry: new Date(`${DATE}T00:00:00Z`),
      price: 0.5,
      size: i === 0 ? 50 : 20,
      underlyingPrice: 1170,
      side: 'ask' as const,
      impliedVolatility: 0.5,
      delta: 0.18,
      gamma: null,
      openInterest: oi,
    })),
  };
}

const groupsOf = (...groups: ChainGroup[]): Map<string, ChainGroup> =>
  new Map(groups.map((g) => [g.optionChain, g]));

// The nth statement sent to the db: its text with `${}` where each bind sat,
// and the binds in order.
function sqlOf(nth: number): { text: string; params: unknown[] } {
  const [strings, ...params] = mockDb.mock.calls[nth]!;
  return { text: strings.join('${}'), params };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.mockReset();
  mockDb.mockResolvedValue([]);
  vi.mocked(fetchStockCandles1m).mockReset().mockResolvedValue([]);
  vi.mocked(lookupAnchorLegs).mockReset().mockResolvedValue(new Map());
  vi.mocked(getLatestGexbotSnapshotAt).mockReset().mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createLotteryRunCounters', () => {
  it('starts every counter at zero, with no first case', () => {
    expect(createLotteryRunCounters()).toEqual({
      totalFires: 0,
      inserted: 0,
      skippedShort: 0,
      skippedNoOi: 0,
      gexHits: 0,
      gexMisses: 0,
      gexOutOfUniverse: 0,
      gexLookupFailures: 0,
      macroSnapshotFailures: 0,
      takeitScoreFailures: 0,
      flowSeriesFailures: 0,
      flowSeriesSkippedBreaker: 0,
      flowSeriesGenuineFailures: 0,
      flowSeriesSpentMs: 0,
      firstFlowSeriesError: null,
      firstFlowSeriesGenuineError: null,
      candleFetchFailures: 0,
      candleFetchEmpty: 0,
      candleFetchSkippedIndex: 0,
      candleFetchSkippedBreaker: 0,
      candleFetchSkippedCutoff: 0,
      candleBreakerOpen: false,
      firstCandleFetchError: null,
      firstCandleFetchEmpty: null,
      anchorsFound: 0,
      anchorsMissing: 0,
      anchorsNoCode: 0,
    });
  });
});

describe('scoreFireRecord', () => {
  it('a flow-series fetch error leaves the fire with null flow and counts flowSeriesFailures', async () => {
    mockDb.mockRejectedValue(new Error('fetch failed'));
    const ctx = makeContext();

    const prepared = await scoreFireRecord(ctx, record());

    expect(prepared).toMatchObject({
      cumNcpAtFire: null,
      cumNppAtFire: null,
      isAligned: false,
      score: null,
    });
    expect(ctx.counters.flowSeriesFailures).toBe(1);
    expect(ctx.counters.firstFlowSeriesError).toEqual({
      ticker: 'SNDK',
      date: DATE,
      error: 'fetch failed',
    });
    expect(ctx.counters.flowSeriesGenuineFailures).toBe(0);
    expect(ctx.counters.firstFlowSeriesGenuineError).toBeNull();
  });

  it('a flow-series query error counts flowSeriesGenuineFailures and keeps the error itself', async () => {
    const broken = new Error('column "net_call_prem" does not exist');
    mockDb.mockRejectedValue(broken);
    const ctx = makeContext();

    const prepared = await scoreFireRecord(ctx, record());

    expect(prepared.cumNcpAtFire).toBeNull();
    expect(ctx.counters.flowSeriesGenuineFailures).toBe(1);
    expect(ctx.counters.firstFlowSeriesGenuineError!.err).toBe(broken);
    expect(ctx.counters.firstFlowSeriesGenuineError).toMatchObject({
      ticker: 'SNDK',
      date: DATE,
    });
    expect(ctx.counters.flowSeriesFailures).toBe(0);
    expect(ctx.counters.firstFlowSeriesError).toBeNull();
  });

  it.each([
    {
      message: 'fetch failed',
      count: 'flowSeriesFailures',
      first: 'firstFlowSeriesError',
    },
    {
      message: 'syntax error at or near "FROM"',
      count: 'flowSeriesGenuineFailures',
      first: 'firstFlowSeriesGenuineError',
    },
  ] as const)(
    'keeps the first of two failed ticker-days in $first',
    async ({ message, count, first }) => {
      mockDb.mockRejectedValue(new Error(message));
      const ctx = makeContext();

      await scoreFireRecord(ctx, record());
      await scoreFireRecord(ctx, record({ underlyingSymbol: 'RKLB' }));

      expect(ctx.counters[count]).toBe(2);
      expect(ctx.counters[first]).toMatchObject({ ticker: 'SNDK' });
    },
  );

  it('keeps the text of a rejection that is no Error but is classed a Neon blip', async () => {
    vi.mocked(isRetryableDbError).mockReturnValueOnce(true);
    mockDb.mockRejectedValue('socket closed');
    const ctx = makeContext();

    await scoreFireRecord(ctx, record());

    expect(ctx.counters.firstFlowSeriesError?.error).toBe('socket closed');
  });

  it('a series past its deadline counts flowSeriesFailures, and the wait counts against the budget', async () => {
    vi.useFakeTimers();
    mockDb.mockReturnValue(new Promise(() => {}));
    const ctx = makeContext({
      deadlines: {
        flowSeriesMs: () => 5_000,
        candlesAllowed: () => true,
      },
    });

    const pending = scoreFireRecord(ctx, record());
    await vi.advanceTimersByTimeAsync(5_000);
    const prepared = await pending;

    expect(prepared.cumNcpAtFire).toBeNull();
    expect(ctx.counters.flowSeriesFailures).toBe(1);
    expect(ctx.counters.firstFlowSeriesError?.error).toBe(
      'ticker flow series passed its 5000 ms deadline',
    );
    expect(ctx.counters.flowSeriesSpentMs).toBe(5_000);
  });

  it('a null flowSeriesMs deadline skips the fetch and counts flowSeriesSkippedBreaker', async () => {
    const ctx = makeContext({
      deadlines: {
        flowSeriesMs: () => null,
        candlesAllowed: () => true,
      },
    });

    const prepared = await scoreFireRecord(ctx, record());

    expect(mockDb).not.toHaveBeenCalled();
    expect(ctx.counters.flowSeriesSkippedBreaker).toBe(1);
    expect(ctx.counters.flowSeriesFailures).toBe(0);
    expect(ctx.counters.flowSeriesSpentMs).toBe(0);
    expect(prepared).toMatchObject({ cumNcpAtFire: null, cumNppAtFire: null });
  });

  it.each([
    { outcome: 'answered', arrange: () => mockDb.mockResolvedValue([]) },
    {
      outcome: 'failed',
      arrange: () => mockDb.mockRejectedValue(new Error('fetch failed')),
    },
  ])(
    'asks once per ticker-day when the series $outcome',
    async ({ arrange }) => {
      arrange();
      const ctx = makeContext();

      await scoreFireRecord(ctx, record());
      await scoreFireRecord(ctx, record({ strike: 1180 }));

      expect(mockDb).toHaveBeenCalledTimes(1);
      expect([...ctx.tickerFlowCache.keys()]).toEqual([`SNDK_${DATE}`]);
    },
  );

  it('reads the flow at the fire’s own trigger and hands the scorer that fire', async () => {
    mockDb.mockResolvedValue([
      ...ALIGNED_CALL_FLOW,
      // After the trigger: puts ahead. It must not count.
      { ts: '2026-05-01T13:32:31Z', cum_ncp: '1000000', cum_npp: '9000000' },
    ]);
    const ctx = makeContext();
    const rec = record({ triggerGamma: 0.004 });

    const prepared = await scoreFireRecord(ctx, rec);

    expect(mockDb.mock.calls[0]![1]).toBe('SNDK');
    expect(prepared).toMatchObject({
      rec,
      isAligned: true,
      cumNcpAtFire: 5_000_000,
      cumNppAtFire: 1_000_000,
    });
    expect(scoreLotteryV2).toHaveBeenCalledWith(SEED_LOTTERY_WEIGHTS, {
      ticker: 'SNDK',
      tod: 'AM_open',
      dte: 0,
      volOiWindow: 0.15,
      gammaAtTrigger: 0.004,
      triggerAskPct: 1,
      optionType: 'C',
      isAligned: true,
      dayOfWeek: 'Friday',
    });
    expect(prepared.score).toEqual(expect.any(Number));
  });
});

// The Take-It model was trained on the V1 formula (computeLotteryScore), not on
// the feed's V2 score, which is null for a fire against the ticker's flow.
describe('the Take-It score input', () => {
  // Puts ahead of calls from before the first print: every call fire of the
  // session is against the flow, so the feed gives it no score.
  const PUTS_LEAD_FLOW = [
    { ts: '2026-05-01T13:29:30Z', cum_ncp: '1000000', cum_npp: '5000000' },
  ];

  // record() by the V1 formula: SNDK 10 + 0DTE 5 + $0.50 entry 5 + AM_open 3
  // + call 2.
  const RECORD_V1_SCORE = 25;

  // The `score` of the Take-It row scoreFireTakeit builds for this fire. With no
  // Take-It context the real scorer returns before it reads the row.
  function takeitScoreInput(fire: PreparedFire): number | null {
    vi.mocked(scoreLottery).mockClear();
    scoreFireTakeit(makeContext(), fire, EMPTY_MACRO);
    return vi.mocked(scoreLottery).mock.calls[0]![1].score;
  }

  it('a call fire with more put flow than call flow has no feed score, and Take-It still gets the V1 number', async () => {
    mockDb.mockResolvedValue(PUTS_LEAD_FLOW);

    const fire = await scoreFireRecord(makeContext(), record());

    expect(fire.isAligned).toBe(false);
    expect(fire.score).toBeNull();
    expect(takeitScoreInput(fire)).toBe(RECORD_V1_SCORE);
  });

  it('a fire with no flow value, because the series failed, gets the V1 number too', async () => {
    mockDb.mockRejectedValue(new Error('fetch failed'));

    const fire = await scoreFireRecord(makeContext(), record());

    expect(fire).toMatchObject({
      cumNcpAtFire: null,
      cumNppAtFire: null,
      score: null,
    });
    expect(takeitScoreInput(fire)).toBe(RECORD_V1_SCORE);
  });

  it('an aligned fire keeps its V2 feed score, and Take-It gets the V1 number', async () => {
    mockDb.mockResolvedValue(ALIGNED_CALL_FLOW);

    const fire = await scoreFireRecord(makeContext(), record());

    expect(fire.score).toEqual(expect.any(Number));
    expect(fire.score).toBe(vi.mocked(scoreLotteryV2).mock.results[0]!.value);
    expect(fire.score).not.toBe(RECORD_V1_SCORE);
    expect(takeitScoreInput(fire)).toBe(RECORD_V1_SCORE);
  });

  it('moving the active or the takeit weights changes nothing Take-It gets, and each fire is scored once', async () => {
    mockDb.mockResolvedValue(ALIGNED_CALL_FLOW);
    const heavier = { version: 'heavier', weights: seedPlus3('SNDK') };
    const feedScores: number[] = [];

    for (const weights of [
      { active: SEED, takeit: SEED },
      { active: heavier, takeit: SEED },
      { active: SEED, takeit: heavier },
    ]) {
      vi.mocked(scoreLotteryV2).mockClear();

      const fire = await scoreFireRecord(makeContext({ weights }), record());

      expect(takeitScoreInput(fire)).toBe(RECORD_V1_SCORE);
      expect(scoreLotteryV2).toHaveBeenCalledTimes(1);
      expect(vi.mocked(scoreLotteryV2).mock.calls[0]![0]).toBe(
        weights.active.weights,
      );
      feedScores.push(fire.score!);
    }

    // The weights did move: only the feed's score follows, and only `active`.
    const [seed, heavierActive, heavierTakeit] = feedScores;
    expect(heavierActive).toBe(seed! + 3);
    expect(heavierTakeit).toBe(seed);
  });

  it('hands the formula the fire’s own ticker, mode, entry price, time of day and type', async () => {
    const fire = await scoreFireRecord(
      makeContext(),
      record({
        underlyingSymbol: 'TSM',
        mode: 'B_multi_day_DTE1_3',
        entryPrice: 0.75,
        tod: 'MID',
        optionType: 'P',
      }),
    );

    // TSM 5 + DTE 1-3 mode 0 + $0.75 entry 3 + MID 2 + put 0.
    expect(takeitScoreInput(fire)).toBe(10);
  });

  it('reads the entry price off the record it is given, so a replaced entry is scored anew', async () => {
    mockDb.mockResolvedValue(ALIGNED_CALL_FLOW);
    const fire = await scoreFireRecord(
      makeContext(),
      record({ entryPrice: 0.48 }),
    );

    const before = takeitScoreInput(fire);
    fire.rec.entryPrice = 0.52;
    const after = takeitScoreInput(fire);

    // $0.48 earns 5 points and $0.52 earns 3.
    expect([before, after]).toEqual([25, 23]);
  });
});

describe('prepareFires', () => {
  it('prepares one scored fire for a chain that clears the gates', async () => {
    mockDb.mockResolvedValue(ALIGNED_CALL_FLOW);
    const ctx = makeContext();

    const prepared = await prepareFires(
      ctx,
      groupsOf(chain('SNDK')),
      new Map(),
    );

    expect(prepared).toHaveLength(1);
    expect(prepared[0]!.rec).toMatchObject({
      optionChainId: 'SNDK260501C01175000',
      underlyingSymbol: 'SNDK',
      triggerTimeCt: new Date('2026-05-01T13:32:00Z'),
      date: DATE,
      dte: 0,
      mode: 'A_intraday_0DTE',
    });
    expect(prepared[0]!.score).toEqual(expect.any(Number));
    expect(ctx.counters).toMatchObject({
      totalFires: 1,
      skippedShort: 0,
      skippedNoOi: 0,
    });
  });

  it('skips a chain under the print floor and one with no open interest, counting each', async () => {
    const ctx = makeContext();

    const prepared = await prepareFires(
      ctx,
      groupsOf(chain('SNDK', { prints: 4 }), chain('RKLB', { oi: 0 })),
      new Map(),
    );

    expect(prepared).toEqual([]);
    expect(ctx.counters).toMatchObject({
      skippedShort: 1,
      skippedNoOi: 1,
      totalFires: 0,
    });
    expect(mockDb).not.toHaveBeenCalled();
  });

  it('seeds the detector with the chain’s prior fire, so a trigger inside the cooldown does not fire', async () => {
    const ctx = makeContext();
    const group = chain('SNDK');

    const prepared = await prepareFires(
      ctx,
      groupsOf(group),
      new Map([[group.optionChain, Date.parse('2026-05-01T13:31:00Z')]]),
    );

    expect(prepared).toEqual([]);
    expect(ctx.counters.totalFires).toBe(0);
  });

  it('an OUT_OF_UNIVERSE fire counts in totalFires but gets no flow fetch, no score and no PreparedFire', async () => {
    const flowSeriesMs = vi.fn(() => 15_000);
    const ctx = makeContext({
      deadlines: { flowSeriesMs, candlesAllowed: () => true },
    });

    const prepared = await prepareFires(
      ctx,
      groupsOf(chain('ZZZZ')),
      new Map(),
    );

    expect(prepared).toEqual([]);
    expect(ctx.counters.totalFires).toBe(1);
    expect(flowSeriesMs).not.toHaveBeenCalled();
    expect(mockDb).not.toHaveBeenCalled();
    expect(scoreLotteryV2).not.toHaveBeenCalled();
  });

  it('stamps each fire’s date and dte from its own trigger, not the chain’s first print', async () => {
    // First print 23:58 ET on 04-30 (dte 1 against the 05-01 expiry); the
    // trigger, the fifth print, is at 00:00 ET on 05-01.
    const ctx = makeContext();

    const prepared = await prepareFires(
      ctx,
      groupsOf(chain('NVDA', { startIso: '2026-05-01T03:58:00Z' })),
      new Map(),
    );

    expect(prepared[0]!.rec).toMatchObject({ date: DATE, dte: 0 });
    expect([...ctx.tickerFlowCache.keys()]).toEqual([`NVDA_${DATE}`]);
  });
});

describe('lotteryTakeitLookbacks', () => {
  const TODAY = DATE;
  const AS_OF = '2026-05-01T14:00:00.000Z';

  const readBoth = async (table: LotteryFiresTable): Promise<void> => {
    const lookbacks = lotteryTakeitLookbacks(mockDb, TODAY, AS_OF, table);
    await lookbacks.fetchRecentSameType(35);
    await lookbacks.fetchRecentOtherTypeByChain(10);
  };

  it('both reads are bounded by asOfIso minus the lookback, not by the clock', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-15T12:00:00Z'));

    await readBoth('lottery_finder_fires');

    expect(sqlOf(0).text).toMatch(
      /WHERE date >= \$\{\}::date - 1\s+AND trigger_time_ct >= \$\{\}::timestamptz - \(\$\{\}::int \* INTERVAL '1 minute'\)/,
    );
    expect(sqlOf(0).params).toEqual([TODAY, AS_OF, 35]);
    expect(sqlOf(1).text).toMatch(
      /WHERE date >= \$\{\}::date - 1\s+AND bucket_ct >= \$\{\}::timestamptz - \(\$\{\}::int \* INTERVAL '1 minute'\)/,
    );
    expect(sqlOf(1).params).toEqual([TODAY, AS_OF, 10]);
    for (const nth of [0, 1]) {
      // A lower bound only, and no database clock.
      expect(sqlOf(nth).text).not.toMatch(/NOW\(\)|CURRENT_|<=/i);
    }
    // One retry each, no per-attempt cap: the prefetch deadline bounds it.
    expect(vi.mocked(withDbRetry).mock.calls).toEqual([
      [expect.any(Function), 1],
      [expect.any(Function), 1],
    ]);
  });

  it('hands the rows back as the database answered them', async () => {
    const same = [{ underlying_symbol: 'SNDK', option_type: 'C' }];
    const other = [{ option_chain_id: 'SNDK260501C01175000' }];
    mockDb.mockResolvedValueOnce(same).mockResolvedValueOnce(other);
    const lookbacks = lotteryTakeitLookbacks(
      mockDb,
      TODAY,
      AS_OF,
      'lottery_finder_fires',
    );

    await expect(lookbacks.fetchRecentSameType(35)).resolves.toBe(same);
    await expect(lookbacks.fetchRecentOtherTypeByChain(10)).resolves.toBe(
      other,
    );
  });

  it('fetchRecentSameType reads lottery_finder_fires_shadow when firesTable names it, and the co-fire read stays on silent_boom_alerts', async () => {
    await readBoth('lottery_finder_fires_shadow');

    expect(sqlOf(0).text).toMatch(/FROM lottery_finder_fires_shadow\s+WHERE/);
    expect(sqlOf(1).text).toMatch(/FROM silent_boom_alerts\s+WHERE/);
    expect(sqlOf(1).text).not.toContain('shadow');
  });

  it('reads the live table when firesTable names it, with the same statement bar the table name', async () => {
    await readBoth('lottery_finder_fires');
    await readBoth('lottery_finder_fires_shadow');

    const live = sqlOf(0);
    const shadow = sqlOf(2);
    expect(live.text).toMatch(/FROM lottery_finder_fires\s+WHERE/);
    expect(
      shadow.text.replace(
        'lottery_finder_fires_shadow',
        'lottery_finder_fires',
      ),
    ).toBe(live.text);
    expect(shadow.params).toEqual(live.params);
  });

  it('a read that fails reaches the caller', async () => {
    const down = new Error('relation "silent_boom_alerts" does not exist');
    mockDb.mockRejectedValue(down);
    const lookbacks = lotteryTakeitLookbacks(
      mockDb,
      TODAY,
      AS_OF,
      'lottery_finder_fires',
    );

    await expect(lookbacks.fetchRecentSameType(35)).rejects.toBe(down);
    await expect(lookbacks.fetchRecentOtherTypeByChain(10)).rejects.toBe(down);
  });
});

// ── Pass 2's per-fire steps ──────────────────────────────────

const ANCHOR: AnchorLegs = {
  anchorWsTradeId: '0c9d8e7f-6a5b-4c3d-9e2f-1a0b9c8d7e6f',
  anchorTradeCode: 'auto',
  legKind: 'single',
  spreadShape: null,
  spreadLegs: null,
};

const otherChain = () =>
  record({
    underlyingSymbol: 'RKLB',
    optionChainId: 'RKLB260501C00030000',
    strike: 30,
  });

describe('lookupFireAnchors', () => {
  it('asks for each fire’s anchor at its trigger ± 30 s, with one retry and a 5 s cap', async () => {
    const rec = record();
    const answer = new Map([[anchorKey(rec), ANCHOR]]);
    vi.mocked(lookupAnchorLegs).mockResolvedValue(answer);

    const anchors = await lookupFireAnchors(makeContext(), [rec]);

    expect(anchorKey(rec)).toBe('SNDK260501C01175000|2026-05-01T13:32:30.000Z');
    expect(lookupAnchorLegs).toHaveBeenCalledWith([
      {
        key: anchorKey(rec),
        ticker: 'SNDK',
        optionChain: 'SNDK260501C01175000',
        windowStart: new Date('2026-05-01T13:32:00Z'),
        windowEnd: new Date('2026-05-01T13:33:00Z'),
      },
    ]);
    expect(withDbRetry).toHaveBeenCalledWith(expect.any(Function), 1, 5_000);
    expect(anchors).toEqual({ byKey: answer, error: null });
  });

  it('counts anchors found, missing and without a trade code, adding up over one-fire calls', async () => {
    const found = record();
    const missing = otherChain();
    vi.mocked(lookupAnchorLegs)
      .mockResolvedValueOnce(
        new Map([[anchorKey(found), { ...ANCHOR, legKind: null }]]),
      )
      .mockResolvedValueOnce(new Map([[anchorKey(missing), null]]));
    const ctx = makeContext();

    await lookupFireAnchors(ctx, [found]);
    await lookupFireAnchors(ctx, [missing]);

    expect(ctx.counters).toMatchObject({
      anchorsFound: 1,
      anchorsMissing: 1,
      anchorsNoCode: 1,
    });
  });

  it('a lookup reject leaves every anchor null, records the error and warns once', async () => {
    const down = new Error('fetch failed');
    vi.mocked(lookupAnchorLegs).mockRejectedValue(down);
    const ctx = makeContext();
    const recs = [record(), otherChain()];

    const anchors = await lookupFireAnchors(ctx, recs);

    expect(anchors.error).toBe(down);
    expect(recs.map((r) => anchors.byKey.get(anchorKey(r)) ?? null)).toEqual([
      null,
      null,
    ]);
    expect(ctx.counters).toMatchObject({
      anchorsFound: 0,
      anchorsMissing: 0,
      anchorsNoCode: 0,
    });
    const message =
      'test-source: anchor_legs.lookup_failed; fires written without anchor legs';
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { err: down, fires: 2, transient: true },
      message,
    );
    expect(logger.error).not.toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(down, {
      level: 'warning',
      fingerprint: ['test-source', 'anchor_legs.lookup_failed'],
      tags: {
        'cron.job': 'test-source',
        'cron.anomaly': 'anchor_legs.lookup_failed',
      },
      extra: { fires: 2 },
    });
  });

  it('a broken lookup query is logged and reported as an error', async () => {
    const broken = new Error('column "trade_code" does not exist');
    vi.mocked(lookupAnchorLegs).mockRejectedValue(broken);

    await lookupFireAnchors(makeContext(), [record()]);

    expect(logger.error).toHaveBeenCalledWith(
      { err: broken, fires: 1, transient: false },
      'test-source: anchor_legs.lookup_failed; fires written without anchor legs',
    );
    expect(logger.warn).not.toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledWith(
      broken,
      expect.objectContaining({ level: 'error' }),
    );
  });

  it('a rejection with no value still reads as a failure', async () => {
    vi.mocked(lookupAnchorLegs).mockRejectedValue(undefined);

    const anchors = await lookupFireAnchors(makeContext(), [record()]);

    expect(anchors.error).toEqual(new Error('undefined'));
  });
});

describe('fetchFireMacro', () => {
  it('reads the macro as of the fire’s own trigger', async () => {
    mockDb.mockImplementation((strings) =>
      Promise.resolve(
        strings.join('').includes('FROM flow_data')
          ? [{ source: 'market_tide', ncp: '5', npp: '2' }]
          : [],
      ),
    );
    const ctx = makeContext();

    const macro = await fetchFireMacro(ctx, record());

    expect(macro.mkt_tide_diff).toBe(3);
    expect(sqlOf(0).params).toContain('2026-05-01T13:32:30.000Z');
    expect(ctx.counters.macroSnapshotFailures).toBe(0);
  });

  it('a reject returns EMPTY_MACRO, counts macroSnapshotFailures and reports to Sentry with cron = ctx.source', async () => {
    const down = new Error('relation "flow_data" does not exist');
    mockDb.mockRejectedValue(down);
    const ctx = makeContext();

    const macro = await fetchFireMacro(ctx, record());

    expect(macro).toBe(EMPTY_MACRO);
    expect(ctx.counters.macroSnapshotFailures).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { err: down, optionChain: 'SNDK260501C01175000' },
      'test-source macro snapshot failed; using EMPTY_MACRO',
    );
    expect(Sentry.captureException).toHaveBeenCalledWith(down, {
      level: 'warning',
      tags: { cron: 'test-source', stage: 'macro_snapshot' },
      extra: { optionChain: 'SNDK260501C01175000' },
    });
  });
});

describe('fetchFireRangePos', () => {
  // Two 1-min bars before the 13:32:30Z trigger: the range is 1160 to 1180,
  // so a spot of 1170 sits at 0.5.
  const BARS: UWStockCandle[] = [
    {
      start_time: '2026-05-01T13:30:00Z',
      open: '1165',
      high: '1175',
      low: '1160',
      close: '1170',
    },
    {
      start_time: '2026-05-01T13:31:00Z',
      open: '1170',
      high: '1180',
      low: '1168',
      close: '1172',
    },
  ];

  it('asks once per ticker-day, adds the lookup’s time and places the spot in the range', async () => {
    vi.mocked(fetchStockCandles1m).mockResolvedValue(BARS);
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(100)
      .mockReturnValueOnce(350);
    const ctx = makeContext();

    await expect(fetchFireRangePos(ctx, record())).resolves.toBe(0.5);
    await expect(
      fetchFireRangePos(ctx, record({ spotAtFirst: 1180 })),
    ).resolves.toBe(1);

    expect(fetchStockCandles1m).toHaveBeenCalledTimes(1);
    expect(fetchStockCandles1m).toHaveBeenCalledWith(
      'test-uw-key',
      'SNDK',
      DATE,
    );
    expect(ctx.stageMs.candles).toBe(250);
    expect([...ctx.candleCache.keys()]).toEqual([`SNDK_${DATE}`]);
  });

  it('an index root is skipped and counted, and nothing is fetched', async () => {
    const ctx = makeContext();

    const pos = await fetchFireRangePos(
      ctx,
      record({ underlyingSymbol: 'SPXW' }),
    );

    expect(pos).toBeNull();
    expect(ctx.counters.candleFetchSkippedIndex).toBe(1);
    expect(fetchStockCandles1m).not.toHaveBeenCalled();
    expect(ctx.stageMs.candles).toBe(0);
  });

  it('a 5xx opens the breaker, and the next ticker’s fetch is skipped and counted', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchStockCandles1m).mockRejectedValue(
      new Error('UW API 500: Internal Server Error'),
    );
    const ctx = makeContext();

    const pending = fetchFireRangePos(ctx, record());
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toBeNull();

    // The one retry, then the failure.
    expect(fetchStockCandles1m).toHaveBeenCalledTimes(2);
    expect(ctx.counters.candleFetchFailures).toBe(1);
    expect(ctx.counters.firstCandleFetchError).toEqual({
      ticker: 'SNDK',
      date: DATE,
      error: 'UW API 500: Internal Server Error',
    });
    expect(ctx.counters.candleBreakerOpen).toBe(true);

    await expect(fetchFireRangePos(ctx, otherChain())).resolves.toBeNull();

    expect(fetchStockCandles1m).toHaveBeenCalledTimes(2);
    expect(ctx.counters.candleFetchSkippedBreaker).toBe(1);
  });

  it.each([
    { error: 'UW API 404: Not Found', opens: false },
    { error: 'UW API 422: cboe_index_access_missing', opens: false },
    { error: 'UW API 429: too many requests', opens: true },
    { error: 'fetch failed', opens: true },
  ])('$error opens the breaker: $opens', async ({ error, opens }) => {
    vi.useFakeTimers();
    vi.mocked(fetchStockCandles1m).mockRejectedValue(new Error(error));
    const ctx = makeContext();

    const pending = fetchFireRangePos(ctx, record());
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;

    expect(ctx.counters.candleFetchFailures).toBe(1);
    expect(ctx.counters.candleBreakerOpen).toBe(opens);
  });

  it('keeps the text of a rejection that is no Error', async () => {
    vi.mocked(fetchStockCandles1m).mockRejectedValue('socket closed');
    const ctx = makeContext();

    await expect(fetchFireRangePos(ctx, record())).resolves.toBeNull();

    expect(ctx.counters.firstCandleFetchError?.error).toBe('socket closed');
    expect(ctx.counters.candleBreakerOpen).toBe(true);
  });

  it('a stalled lookup is cut at 5 s, counted as a failure, and opens the breaker', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchStockCandles1m).mockReturnValue(new Promise(() => {}));
    const ctx = makeContext();

    const pending = fetchFireRangePos(ctx, record());
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(pending).resolves.toBeNull();
    expect(ctx.counters.firstCandleFetchError?.error).toBe(
      'stock candle fetch passed its 5000 ms deadline',
    );
    expect(ctx.counters.candleBreakerOpen).toBe(true);
  });

  it('candlesAllowed false skips the fetch, counts it and caches [] for the ticker-day', async () => {
    const ctx = makeContext({
      deadlines: {
        flowSeriesMs: () => 15_000,
        candlesAllowed: () => false,
      },
    });

    await expect(fetchFireRangePos(ctx, record())).resolves.toBeNull();
    await expect(fetchFireRangePos(ctx, record())).resolves.toBeNull();

    expect(fetchStockCandles1m).not.toHaveBeenCalled();
    // The second fire of the ticker-day reads the cached [], uncounted.
    expect(ctx.counters.candleFetchSkippedCutoff).toBe(1);
    expect(ctx.candleCache.get(`SNDK_${DATE}`)).toEqual([]);
  });

  it('an empty candle answer counts candleFetchEmpty and gives null', async () => {
    const ctx = makeContext();

    await expect(fetchFireRangePos(ctx, record())).resolves.toBeNull();

    expect(ctx.counters.candleFetchEmpty).toBe(1);
    expect(ctx.counters.firstCandleFetchEmpty).toEqual({
      ticker: 'SNDK',
      date: DATE,
    });
    expect(ctx.counters.candleFetchFailures).toBe(0);
  });
});

function prepared(over: Partial<PreparedFire> = {}): PreparedFire {
  return {
    rec: record(),
    score: 20,
    isAligned: true,
    cumNcpAtFire: 5_000_000,
    cumNppAtFire: 1_000_000,
    ...over,
  };
}

const macroWithOtm = (otm: number | null): MacroSnapshot => ({
  ...EMPTY_MACRO,
  mkt_tide_otm_diff: otm,
});

// A loaded context; scoreLottery is answered by hand, so nothing reads it.
const TAKEIT_CTX = {} as TakeitDetectContext;

describe('scoreFireTakeit', () => {
  it.each([
    { optionType: 'C' as const, otm: -150_000_001, gated: true },
    { optionType: 'C' as const, otm: -150_000_000, gated: false },
    { optionType: 'C' as const, otm: 150_000_001, gated: false },
    { optionType: 'C' as const, otm: null, gated: false },
    { optionType: 'P' as const, otm: -150_000_001, gated: false },
    { optionType: 'P' as const, otm: 150_000_001, gated: false },
  ])(
    'a $optionType with mkt_tide_otm_diff $otm is gated: $gated',
    ({ optionType, otm, gated }) => {
      const result = scoreFireTakeit(
        makeContext(),
        prepared({ rec: record({ optionType }) }),
        macroWithOtm(otm),
      );

      expect(result.directionGated).toBe(gated);
    },
  );

  it('a null takeitCtx gives null prob, version and features and counts no failure', () => {
    const ctx = makeContext();

    const result = scoreFireTakeit(ctx, prepared(), EMPTY_MACRO);

    expect(result).toEqual({
      directionGated: false,
      takeitProb: null,
      takeitVersion: null,
      takeitFeaturesJson: null,
    });
    expect(ctx.counters.takeitScoreFailures).toBe(0);
  });

  it('scores the V1 score, the macro and the gate, and serialises the features', () => {
    vi.mocked(scoreLottery).mockReturnValueOnce({
      prob: 0.71,
      version: 'bundle-v1',
      features: { dte: 0 },
    });
    const ctx = makeContext({ takeitCtx: TAKEIT_CTX });
    const rec = record();

    const result = scoreFireTakeit(
      ctx,
      prepared({ rec }),
      macroWithOtm(-200_000_000),
    );

    expect(result).toEqual({
      directionGated: true,
      takeitProb: 0.71,
      takeitVersion: 'bundle-v1',
      takeitFeaturesJson: '{"dte":0}',
    });
    expect(scoreLottery).toHaveBeenCalledWith(
      TAKEIT_CTX,
      expect.objectContaining({
        fire_time: rec.triggerTimeCt,
        date: new Date(`${DATE}T00:00:00Z`),
        option_chain_id: rec.optionChainId,
        // record() by the V1 formula, not the feed's score of 20.
        score: 25,
        mkt_tide_otm_diff: -200_000_000,
        direction_gated: true,
      }),
    );
    expect(ctx.counters.takeitScoreFailures).toBe(0);
  });

  it('a loaded context whose scoring gave no version counts takeitScoreFailures', () => {
    vi.mocked(scoreLottery).mockReturnValueOnce({
      prob: null,
      version: null,
      features: null,
    });
    const ctx = makeContext({ takeitCtx: TAKEIT_CTX });

    scoreFireTakeit(ctx, prepared(), EMPTY_MACRO);

    expect(ctx.counters.takeitScoreFailures).toBe(1);
  });
});

describe('fetchFireGexbot', () => {
  const SNAPSHOT: FireTimeGexbotSnapshot = {
    oneCvroflow: 1,
    netPutDex: 2,
    oneDexoflow: 3,
    oneGexoflow: 4,
    zcvr: 5,
    zeroGamma: 5790,
    spot: 5800,
    capturedAt: new Date('2026-05-01T13:32:00Z'),
  };

  it('looks up the mapped ticker at the trigger and counts a hit', async () => {
    vi.mocked(getLatestGexbotSnapshotAt).mockResolvedValue(SNAPSHOT);
    const ctx = makeContext();
    const rec = record({ underlyingSymbol: 'SPXW' });

    await expect(fetchFireGexbot(ctx, rec)).resolves.toBe(SNAPSHOT);

    expect(getLatestGexbotSnapshotAt).toHaveBeenCalledWith(
      'SPX',
      rec.triggerTimeCt,
    );
    expect(ctx.counters).toMatchObject({ gexHits: 1, gexMisses: 0 });
  });

  it('no fresh snapshot counts a miss and no failure', async () => {
    const ctx = makeContext();

    await expect(
      fetchFireGexbot(ctx, record({ underlyingSymbol: 'SPY' })),
    ).resolves.toBeNull();

    expect(ctx.counters).toMatchObject({
      gexHits: 0,
      gexMisses: 1,
      gexLookupFailures: 0,
    });
  });

  it('an unmapped ticker gives null and counts gexOutOfUniverse; a lookup reject gives null, counts gexLookupFailures and reports to Sentry', async () => {
    const ctx = makeContext();

    await expect(fetchFireGexbot(ctx, record())).resolves.toBeNull();

    expect(ctx.counters).toMatchObject({
      gexOutOfUniverse: 1,
      gexHits: 0,
      gexMisses: 0,
    });
    expect(getLatestGexbotSnapshotAt).not.toHaveBeenCalled();

    const down = new Error('fetch failed');
    vi.mocked(getLatestGexbotSnapshotAt).mockRejectedValue(down);
    await expect(
      fetchFireGexbot(ctx, record({ underlyingSymbol: 'SPY' })),
    ).resolves.toBeNull();

    expect(ctx.counters).toMatchObject({
      gexLookupFailures: 1,
      gexMisses: 1,
      gexHits: 0,
    });
    expect(Sentry.captureException).toHaveBeenCalledWith(down, {
      tags: {
        cron: 'test-source',
        op: 'getLatestGexbotSnapshotAt',
        ticker: 'SPY',
      },
    });
  });
});

describe('cluster bonus', () => {
  const AT = Date.parse('2026-05-01T13:32:00Z');
  const entry = (
    ticker: string,
    offsetMs = 0,
    score: number | null = 20,
  ): CommittedFireEntry => ({ ticker, triggerTimeMs: AT + offsetMs, score });

  it('buildCofireEntries keeps each fire’s ticker, trigger time and feed score', () => {
    expect(
      buildCofireEntries([
        prepared(),
        prepared({ rec: otherChain(), score: null }),
      ]),
    ).toEqual([
      { ticker: 'SNDK', triggerTimeMs: AT + 30_000, score: 20 },
      { ticker: 'RKLB', triggerTimeMs: AT + 30_000, score: null },
    ]);
  });

  it('computeClusterSize counts the fire itself plus each other tier1 ticker within ±5 min', () => {
    const entries = [
      entry('SNDK'),
      entry('SNDK', 60_000),
      entry('AAA', 300_000),
      entry('BBB', -300_000),
      entry('BBB', 1_000),
      entry('CCC', 300_001),
      entry('DDD', 0, 19),
      entry('EEE', 0, null),
    ];

    expect(computeClusterSize(entries, 'SNDK', AT, 20)).toBe(3);
  });

  it.each([
    [1, 0],
    [2, 1],
    [3, 2],
    [4, 2],
    [5, 1],
    [9, 1],
  ])('applyClusterBonus(%i) is %i', (size, bonus) => {
    expect(applyClusterBonus(size)).toBe(bonus);
  });
});
