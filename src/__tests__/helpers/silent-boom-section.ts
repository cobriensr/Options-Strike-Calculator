/**
 * Fixtures shared by the Silent Boom section's test files
 * (`SilentBoomSection.test.tsx` and `SilentBoomSection.controls.test.tsx`):
 * the pinned clock, the alert factory and the return shapes of the two feed
 * hooks the section reads. Factories and data only. Each test file keeps its
 * own `vi.mock` calls, because vitest hoists those per file.
 */

import { vi } from 'vitest';
import { getETDateStr } from '../../utils/timezone';
import type { SilentBoomAlert } from '../../components/SilentBoom/types';

/**
 * The clock both files pin: Monday 2026-06-15, 12:00 CT. It falls after every
 * past day the tests pick (the latest is 2026-05-08), so those stay
 * historical.
 */
export const PINNED_NOW = '2026-06-15T17:00:00Z';

/**
 * The never-vanish union is only ENGAGED on the live day, and its hard-floor /
 * cross-day `retain` guard purges any pinned alert whose `a.date` is not the
 * engaged day. Engaged-path fixtures must therefore be dated to TODAY (ET) or
 * the guard correctly drops them. Silent-boom alerts are stamped with the ET
 * date, which differs from the CT date from 23:00 to 24:00 CT.
 */
export const TODAY_ET = getETDateStr(new Date(PINNED_NOW));

/**
 * One alert, dated TODAY_ET, 0DTE, Take-It 0.75. `bucketCt` is only a
 * union-key segment and the TOD-display source (retain keys off `date`, not
 * `bucketCt`), so it is left at a fixed value.
 */
export function makeAlert(
  overrides: Partial<SilentBoomAlert> = {},
): SilentBoomAlert {
  return {
    id: 1,
    date: TODAY_ET,
    bucketCt: '2026-05-08T14:30:00Z',
    optionChainId: 'AAPL260508C00200000',
    underlyingSymbol: 'AAPL',
    optionType: 'C',
    strike: 200,
    expiry: '2026-05-08',
    dte: 0,
    spikeVolume: 1500,
    baselineVolume: 100,
    spikeRatio: 15,
    askPct: 0.75,
    volOi: 0.45,
    entryPrice: 1.5,
    openInterest: 5000,
    score: 12,
    scoreTier: 'tier2',
    directionGated: false,
    mktTideDiff: null,
    zeroDteDiff: null,
    spxSpotGammaOi: null,
    underlyingPriceAtSpike: null,
    multiLegShare: null,
    tickerCumNcpAtFire: null,
    tickerCumNppAtFire: null,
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
    avgHoldMinutes: 197,
    takeitProb: 0.75,
    outcomes: {
      peakCeilingPct: null,
      minutesToPeak: null,
      realized30mPct: null,
      realized60mPct: null,
      realized120mPct: null,
      realizedEodPct: null,
      realizedTrail3010Pct: null,
      enrichedAt: null,
    },
    insertedAt: '2026-05-08T14:31:00Z',
    ...overrides,
  };
}

/** What `useSilentBoomFeed` returns once a response has landed. */
export interface DefaultHookResult {
  data: {
    alerts: SilentBoomAlert[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  };
  loading: boolean;
  error: string | null;
  fetchedAt: number | null;
  refresh: ReturnType<typeof vi.fn>;
}

export const defaultHookResult: DefaultHookResult = {
  data: {
    alerts: [],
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
 * Helper for overriding the mock with a custom alerts array + total.
 * The hook returns a nested `data` object, so test cases that spread
 * `defaultHookResult` and override the (formerly top-level) `alerts` /
 * `total` fields would silently fall through to the empty default. Funneling
 * through this builder keeps the test bodies legible. The hook-state fields
 * (`loading`, `error`, `fetchedAt`, `refresh`) can be overridden in the same
 * call.
 */
export function feedResult(
  overrides: Partial<DefaultHookResult['data']> &
    Partial<Omit<DefaultHookResult, 'data'>> = {},
): DefaultHookResult {
  const { alerts, total, limit, offset, hasMore, ...rest } = overrides;
  return {
    ...defaultHookResult,
    ...rest,
    data: {
      ...defaultHookResult.data,
      ...(alerts !== undefined && { alerts }),
      ...(total !== undefined && { total }),
      ...(limit !== undefined && { limit }),
      ...(offset !== undefined && { offset }),
      ...(hasMore !== undefined && { hasMore }),
    },
  };
}

/** The feed hook's state before its first fetch resolves: no `data` at all. */
export function noDataFeed(
  loading: boolean,
): Omit<DefaultHookResult, 'data'> & { data: null } {
  return { ...defaultHookResult, data: null, loading };
}

/** What `useSilentBoomTickerCounts` returns for a list of ticker counts. */
export function tickerCountsResult(
  tickers: Array<{ ticker: string; count: number }>,
) {
  return {
    data: { tickers },
    loading: false,
    error: null,
    fetchedAt: null,
    refresh: vi.fn(),
  };
}
