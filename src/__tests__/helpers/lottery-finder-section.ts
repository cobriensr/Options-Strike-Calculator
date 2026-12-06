/**
 * Fixtures for the Lottery Finder section's focused test files
 * (`LotteryFinderSectionGaps.test.tsx`): the pinned clock, the fire factory and
 * the return shape of the feed hook the section reads. Factories and data
 * only. Each test file keeps its own `vi.mock` calls, because vitest hoists
 * those per file.
 *
 * `LotteryFinderSection.test.tsx` (one of the slow files, so it takes no new
 * tests) still carries its own copy of these fixtures.
 */

import { vi } from 'vitest';
import { getETDateStr } from '../../utils/timezone';
import type {
  LotteryFinderResponse,
  LotteryFire,
} from '../../components/LotteryFinder/types';

/**
 * The clock the section tests pin: Monday 2026-06-15, 12:00 CT. It falls after
 * every past day the tests pick (the latest is 2026-05-08), so those stay
 * historical.
 */
export const PINNED_NOW = '2026-06-15T17:00:00Z';

/**
 * The never-vanish union is only ENGAGED on the live day, and its hard-floor /
 * cross-day `retain` guard purges any pinned row whose `f.date` is not the
 * engaged day. Engaged-path fixtures must therefore be dated to TODAY (ET) or
 * the guard correctly drops them. Lottery fires are stamped with the ET date.
 */
export const TODAY_ET = getETDateStr(new Date(PINNED_NOW));

/**
 * One fire, dated TODAY_ET, 0DTE, Take-It 0.75 (above the default 0.70 floor,
 * so it stays visible unless a test overrides it). Every fire-time macro
 * snapshot is null.
 */
export function makeFire(overrides: Partial<LotteryFire> = {}): LotteryFire {
  return {
    id: 1,
    date: TODAY_ET,
    triggerTimeCt: '2026-05-08T19:30:00Z',
    entryTimeCt: '2026-05-08T19:31:00Z',
    optionChainId: 'AAPL260508C00200000',
    underlyingSymbol: 'AAPL',
    optionType: 'C',
    strike: 200,
    expiry: '2026-05-08',
    dte: 0,
    score: 15,
    scoreTier: 'tier2',
    directionGated: false,
    forecastHighPeakPct: '40-60%',
    avgHoldMinutes: 160,
    tickerStats: null,
    fireCount: 1,
    firstFireTimeCt: '2026-05-08T19:30:00Z',
    trigger: {
      volToOiWindow: 1.5,
      volToOiCum: 2.2,
      iv: 0.35,
      delta: 0.25,
      askPct: 0.7,
      windowSize: 5,
      windowPrints: 50,
    },
    entry: {
      price: 0.85,
      openInterest: 5000,
      spotAtFirst: 198.5,
      spotAtTrigger: 198.5,
      alertSeq: 7,
      minutesSincePrevFire: 30,
    },
    tags: {
      flowQuad: 'call_ask',
      tod: 'PM',
      mode: 'A_intraday_0DTE',
      reload: false,
      cheapCallPm: true,
      burstRatioVsPrev: null,
      entryDropPctVsPrev: null,
    },
    macro: {
      mktTideNcp: null,
      mktTideNpp: null,
      mktTideDiff: null,
      mktTideOtmDiff: null,
      tickerCumNcpAtFire: null,
      tickerCumNppAtFire: null,
      spxFlowDiff: null,
      spyEtfDiff: null,
      qqqEtfDiff: null,
      zeroDteDiff: null,
      spxSpotGammaOi: null,
      spxSpotGammaVol: null,
      spxSpotCharmOi: null,
      spxSpotVannaOi: null,
      gexStrikeCallMinusPut: null,
      gexStrikeCallAskMinusBid: null,
      gexStrikePutAskMinusBid: null,
      gexStrikeActualStrike: null,
    },
    gex: {
      oneCvroflow: null,
      netPutDex: null,
      oneDexoflow: null,
      oneGexoflow: null,
      zcvr: null,
      zeroGamma: null,
      spot: null,
      capturedAt: null,
    },
    outcomes: {
      realizedTrail30_10Pct: 22.5,
      realizedHard30mPct: null,
      realizedTier50HoldEodPct: null,
      realizedFlowInversionPct: null,
      realizedEodPct: -10,
      peakCeilingPct: 47,
      minutesToPeak: 12,
      enrichedAt: '2026-05-08T20:00:00Z',
    },
    qualityAdjustedScore: 15,
    inversionQuintile: null,
    inversionBlend: null,
    inversionN21d: null,
    inversionN90d: null,
    insertedAt: '2026-05-08T19:31:00Z',
    takeitProb: 0.75,
    ...overrides,
  };
}

/** What `useLotteryFinder` returns once a response has landed. */
export interface DefaultHookResult {
  data: {
    fires: LotteryFire[];
    reignitedFires: LotteryFire[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
    /** Q1/Q2 inversion-quality chains hidden by default (server-supplied). */
    suppressedCount?: number;
    /** Active weights version's tier cutoffs; absent on an older server build. */
    tierCutoffs?: LotteryFinderResponse['tierCutoffs'];
  };
  loading: boolean;
  error: string | null;
  fetchedAt: number | null;
  refresh: ReturnType<typeof vi.fn>;
}

export const defaultHookResult: DefaultHookResult = {
  data: {
    fires: [],
    reignitedFires: [],
    total: 0,
    limit: 50,
    offset: 0,
    hasMore: false,
  },
  loading: false,
  error: null,
  fetchedAt: null,
  refresh: vi.fn(),
};

/**
 * Helper for overriding the mock with a custom fires array + paged metadata.
 * The hook returns a nested `data` object, so test cases that spread
 * `defaultHookResult` and override the (formerly top-level) `fires` / `total`
 * fields would silently fall through to the empty default. Funneling through
 * this builder keeps the test bodies legible. The hook-state fields
 * (`loading`, `error`, `fetchedAt`, `refresh`) can be overridden in the same
 * call.
 */
export function feedResult(
  overrides: Partial<DefaultHookResult['data']> &
    Partial<Omit<DefaultHookResult, 'data'>> = {},
): DefaultHookResult {
  const {
    fires,
    reignitedFires,
    total,
    limit,
    offset,
    hasMore,
    suppressedCount,
    tierCutoffs,
    ...rest
  } = overrides;
  return {
    ...defaultHookResult,
    ...rest,
    data: {
      ...defaultHookResult.data,
      ...(fires !== undefined && { fires }),
      ...(reignitedFires !== undefined && { reignitedFires }),
      ...(total !== undefined && { total }),
      ...(limit !== undefined && { limit }),
      ...(offset !== undefined && { offset }),
      ...(hasMore !== undefined && { hasMore }),
      ...(suppressedCount !== undefined && { suppressedCount }),
      ...(tierCutoffs !== undefined && { tierCutoffs }),
    },
  };
}
