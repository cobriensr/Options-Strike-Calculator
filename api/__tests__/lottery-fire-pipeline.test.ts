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

import { isRetryableDbError, withDbRetry } from '../_lib/db.js';
import {
  createLotteryRunCounters,
  lotteryTakeitLookbacks,
  prepareFires,
  scoreFireRecord,
  type LotteryFiresTable,
  type LotteryScoringContext,
} from '../_lib/lottery-fire-pipeline.js';
import type { LotteryFireRecord } from '../_lib/lottery-finder.js';
import type { DbClient } from '../_lib/lottery-macro-snapshot.js';
import { scoreLotteryV2 } from '../_lib/lottery-score-weights-v2.js';
import type { ChainGroup } from '../_lib/lottery-tick-scan.js';
import type { LotteryWeights } from '../_lib/lottery-weights-schema.js';
import {
  SEED_LOTTERY_WEIGHTS,
  SEED_LOTTERY_WEIGHTS_VERSION,
} from '../_lib/lottery-weights-seed.js';
import logger from '../_lib/logger.js';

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
});

afterEach(() => {
  vi.useRealTimers();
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
      takeitScore: null,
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

  it('scores with the takeit weights only when their version differs', async () => {
    mockDb.mockResolvedValue(ALIGNED_CALL_FLOW);
    const heavier = seedPlus3('SNDK');

    const differs = await scoreFireRecord(
      makeContext({
        weights: {
          active: SEED,
          takeit: { version: 'pinned', weights: heavier },
        },
      }),
      record(),
    );
    expect(differs.takeitScore).toBe(differs.score! + 3);
    expect(vi.mocked(scoreLotteryV2).mock.calls.map((c) => c[0])).toEqual([
      SEED_LOTTERY_WEIGHTS,
      heavier,
    ]);

    vi.mocked(scoreLotteryV2).mockClear();
    const same = await scoreFireRecord(
      makeContext({
        weights: {
          active: SEED,
          takeit: { version: SEED.version, weights: heavier },
        },
      }),
      record(),
    );
    expect(same.takeitScore).toBe(same.score);
    expect(scoreLotteryV2).toHaveBeenCalledTimes(1);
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
