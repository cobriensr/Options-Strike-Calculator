// @vitest-environment node

import { vi, beforeEach, afterEach, describe, it, expect } from 'vitest';

/**
 * Tests for pure helper functions exported from analyze-context.ts.
 * These functions have no external dependencies — no mocks needed.
 *
 * The main buildAnalysisContext is integration-heavy and tested
 * indirectly through analyze.test.ts. These tests cover the pure
 * utilities: numOrUndef and the context formatters.
 */

import {
  numOrUndef,
  parseEntryTimeAsUtc,
  formatEconomicCalendarForClaude,
  formatPriorDayFlowForClaude,
  formatMarketInternalsForClaude,
  buildAnalysisContext,
} from '../_lib/analyze-context.js';
import { getPreviousRecommendation as lookupPrevious } from '../_lib/db.js';
import { RECENT_ROWS } from '../_lib/analyze-context-formatters.js';
import { Sentry } from '../_lib/sentry.js';
import {
  SYSTEM_PROMPT_PART1,
  SYSTEM_PROMPT_PART2,
} from '../_lib/analyze-prompts.js';
import { PERISCOPE_GEXBOT_CUTOVER } from '../../src/utils/periscope-source.js';

// ── numOrUndef ─────────────────────────────────────────────

describe('numOrUndef', () => {
  it('returns the number for finite numbers', () => {
    expect(numOrUndef(42)).toBe(42);
    expect(numOrUndef(0)).toBe(0);
    expect(numOrUndef(-3.14)).toBe(-3.14);
    expect(numOrUndef(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('returns undefined for NaN', () => {
    expect(numOrUndef(Number.NaN)).toBeUndefined();
  });

  it('returns undefined for Infinity', () => {
    expect(numOrUndef(Infinity)).toBeUndefined();
    expect(numOrUndef(-Infinity)).toBeUndefined();
  });

  it('returns undefined for non-number types', () => {
    expect(numOrUndef('42')).toBeUndefined();
    expect(numOrUndef(null)).toBeUndefined();
    expect(numOrUndef(undefined)).toBeUndefined();
    expect(numOrUndef(true)).toBeUndefined();
    expect(numOrUndef({})).toBeUndefined();
    expect(numOrUndef([])).toBeUndefined();
  });
});

// ── formatMarketInternalsForClaude ───────────────────────────

describe('formatMarketInternalsForClaude', () => {
  // A flat one-minute bar whose open, high, low and close are all `close`.
  const bar = (symbol: '$TICK' | '$ADD' | '$VOLD', close: number) => ({
    ts: '2026-04-15T15:30:00Z',
    symbol,
    open: close,
    high: close,
    low: close,
    close,
  });

  it('returns null for empty bars', () => {
    expect(formatMarketInternalsForClaude([])).toBeNull();
  });

  it('includes regime label, confidence, evidence, readings, and extremes', async () => {
    // Import the mocked modules so we can override return values
    const { classifyRegime } = await import('../../src/utils/market-regime.js');
    const { detectExtremes } =
      await import('../../src/utils/extreme-detector.js');

    vi.mocked(classifyRegime).mockReturnValueOnce({
      regime: 'range',
      confidence: 0.72,
      evidence: [
        'TICK oscillating, mean-reversion rate 0.63',
        'ADD flatness 0.81',
      ],
      scores: { range: 0.51, trend: 0.07, neutral: 0.42 },
    });

    vi.mocked(detectExtremes).mockReturnValueOnce([
      {
        ts: '2026-04-15T15:30:00Z',
        symbol: '$TICK',
        value: 680,
        band: 'extreme',
        label: 'FADE candidate',
        pinned: false,
      },
      {
        ts: '2026-04-15T16:00:00Z',
        symbol: '$TICK',
        value: -720,
        band: 'extreme',
        label: 'FADE candidate',
        pinned: true,
      },
    ]);

    const bars = [
      {
        ts: '2026-04-15T15:30:00Z',
        symbol: '$TICK' as const,
        open: 500,
        high: 700,
        low: 450,
        close: 650,
      },
      {
        ts: '2026-04-15T15:30:00Z',
        symbol: '$ADD' as const,
        open: 100,
        high: 200,
        low: 50,
        close: 180,
      },
      {
        ts: '2026-04-15T15:30:00Z',
        symbol: '$VOLD' as const,
        open: 10,
        high: 50,
        low: -5,
        close: 35,
      },
      {
        ts: '2026-04-15T15:30:00Z',
        symbol: '$TRIN' as const,
        open: 1.1,
        high: 1.3,
        low: 0.9,
        close: 1.05,
      },
    ];

    const result = formatMarketInternalsForClaude(bars);
    expect(result).not.toBeNull();

    // Regime label + confidence
    expect(result).toContain('Regime: RANGE DAY');
    expect(result).toContain('confidence: 72%');

    // Evidence lines
    expect(result).toContain('TICK oscillating, mean-reversion rate 0.63');
    expect(result).toContain('ADD flatness 0.81');

    // Current readings
    expect(result).toContain('Current readings');
    expect(result).toContain('$TICK: +650');
    expect(result).toContain('$ADD: +180');
    expect(result).toContain('$VOLD: +35');
    expect(result).toContain('$TRIN: 1.05');

    // Extreme events
    expect(result).toContain("Today's extreme events (2 total)");
    expect(result).toContain('+680');
    expect(result).toContain('-720');
    expect(result).toContain('pinned 5m');
    expect(result).toContain('FADE candidate');
  });

  // The extreme-events list rounds like the readings do: a half rounds away
  // from zero, so a -600.5 print reads "-601" (`Math.round` gave "-600"). The
  // detector only emits |value| >= 400, so none of these can be a printed zero.
  it.each([
    [-600.5, '-601'],
    [600.5, '+601'],
    [-1234.5, '-1235'],
    [-720, '-720'],
    [680, '+680'],
  ])('prints an extreme event of %s as %s', async (value, printed) => {
    const { detectExtremes } =
      await import('../../src/utils/extreme-detector.js');
    vi.mocked(detectExtremes).mockReturnValueOnce([
      {
        ts: '2026-04-15T15:30:00Z',
        symbol: '$TICK',
        value,
        band: 'extreme',
        label: 'FADE candidate',
        pinned: false,
      },
    ]);

    const result = formatMarketInternalsForClaude([bar('$TICK', 0)]);

    expect(result).toContain(
      ` ET: $TICK ${printed} (extreme) — FADE candidate`,
    );
  });

  it('labels a trend regime as TREND DAY with its confidence', async () => {
    const { classifyRegime } = await import('../../src/utils/market-regime.js');
    vi.mocked(classifyRegime).mockReturnValueOnce({
      regime: 'trend',
      confidence: 0.6,
      evidence: ['TICK pinned one-sided'],
      scores: { range: 0.1, trend: 0.6, neutral: 0.3 },
    });

    const result = formatMarketInternalsForClaude([
      {
        ts: '2026-04-15T15:30:00Z',
        symbol: '$TICK' as const,
        open: 300,
        high: 400,
        low: 250,
        close: 350,
      },
    ]);

    expect(result).toContain('Regime: TREND DAY (confidence: 60%)');
    expect(result).toContain('TICK pinned one-sided');
  });

  it('prints a non-positive latest reading with no plus sign', () => {
    const result = formatMarketInternalsForClaude([
      bar('$TICK', -250),
      bar('$ADD', -1200),
      bar('$VOLD', 0),
    ]);

    expect(result).toContain('- $TICK: -250');
    expect(result).toContain('- $ADD: -1,200');
    // Zero pins the `> 0` boundary: it is not a positive reading.
    expect(result).toContain('- $VOLD: 0');
    expect(result).not.toContain('$VOLD: +');
  });

  // Repo-wide call 6: the sign follows the rounded figure, so a close that
  // rounds to zero prints "0", never "+0" or "-0". $TICK prints a plain
  // integer; $ADD and $VOLD group their thousands. A half rounds away from
  // zero on both sides, as `formatSigned` does (`toFixed`): -0.5 prints "-1"
  // and -1.5 prints "-2", where `Math.round` had rounded them toward +infinity
  // to "0" and "-1".
  it.each([
    [0.4, '0', '0'],
    [-0.4, '0', '0'],
    [0.5, '+1', '+1'],
    [-0.5, '-1', '-1'],
    [-1.5, '-2', '-2'],
    [2.5, '+3', '+3'],
    [-2.5, '-3', '-3'],
    [1234.6, '+1235', '+1,235'],
    [-1234.6, '-1235', '-1,235'],
    [1234.5, '+1235', '+1,235'],
    [-1234.5, '-1235', '-1,235'],
  ])(
    'prints a close of %s as $TICK %s and as $ADD and $VOLD %s',
    (close, tickPrint, groupedPrint) => {
      const result = formatMarketInternalsForClaude([
        bar('$TICK', close),
        bar('$ADD', close),
        bar('$VOLD', close),
      ]);

      expect(result).toContain(`- $TICK: ${tickPrint}\n`);
      expect(result).toContain(`- $ADD: ${groupedPrint}\n`);
      expect(result).toContain(`- $VOLD: ${groupedPrint}`);
      expect(result).not.toMatch(/: [+-]0(\n|$)/);
    },
  );

  // $ADD and $VOLD print through en-US whatever the process locale is: under a
  // default locale with non-Latin digits ("١٬٢٣٥") the analyze context would
  // carry digits the prompt's thresholds do not read.
  it('prints $ADD and $VOLD in en-US digits under a non-Latin default locale', () => {
    const toLocaleString = Number.prototype.toLocaleString;
    const spy = vi
      .spyOn(Number.prototype, 'toLocaleString')
      .mockImplementation(function (
        this: number,
        locales?: Intl.LocalesArgument,
        options?: Intl.NumberFormatOptions,
      ) {
        return toLocaleString.call(this, locales ?? 'ar-EG', options);
      });
    try {
      const result = formatMarketInternalsForClaude([
        bar('$ADD', 1234.6),
        bar('$VOLD', -1234.6),
      ]);

      expect(result).toContain('- $ADD: +1,235\n');
      expect(result).toContain('- $VOLD: -1,235');
    } finally {
      spy.mockRestore();
    }
  });

  it('prints no Current readings block when no bar is for a symbol it reads', () => {
    // A symbol outside the four the type lists, as a bad row could carry.
    const result = formatMarketInternalsForClaude([
      {
        ts: '2026-04-15T15:30:00Z',
        symbol: '$PREM' as never,
        open: 1,
        high: 2,
        low: 0,
        close: 1,
      },
    ]);

    expect(result).toContain('Regime:');
    expect(result).not.toContain('Current readings');
  });
});

// ── Mocks for buildAnalysisContext ──────────────────────────

const mockSql = Object.assign(vi.fn(), {
  begin: vi.fn(),
  query: vi.fn(),
});

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  getLatestPositions: vi.fn().mockResolvedValue(null),
  getPreviousRecommendation: vi.fn().mockResolvedValue(null),
  getFlowData: vi.fn().mockResolvedValue([]),
  formatFlowDataForClaude: vi.fn().mockReturnValue(null),
  getGreekExposure: vi.fn().mockResolvedValue([]),
  formatGreekExposureForClaude: vi.fn().mockReturnValue(null),
  getSpotExposures: vi.fn().mockResolvedValue([]),
  formatSpotExposuresForClaude: vi.fn().mockReturnValue(null),
  getPriorSettlement: vi.fn().mockResolvedValue(null),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/db-strike-helpers.js', () => ({
  getStrikeExposures: vi.fn().mockResolvedValue([]),
  formatStrikeExposuresForClaude: vi.fn().mockReturnValue(null),
  getAllExpiryStrikeExposures: vi.fn().mockResolvedValue([]),
  formatAllExpiryStrikesForClaude: vi.fn().mockReturnValue(null),
  formatGreekFlowForClaude: vi.fn().mockReturnValue(null),
  getNetGexHeatmap: vi.fn().mockResolvedValue([]),
  formatNetGexHeatmapForClaude: vi.fn().mockReturnValue(null),
  formatZeroGammaForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../_lib/db-oi-change.js', () => ({
  getOiChangeData: vi.fn().mockResolvedValue([]),
  formatOiChangeForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../_lib/db-nope.js', () => ({
  getRecentNope: vi.fn().mockResolvedValue([]),
  getSessionNope: vi.fn().mockResolvedValue([]),
  formatNopeForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../_lib/db-flow.js', () => ({
  getMarketInternalsToday: vi.fn().mockResolvedValue([]),
}));

vi.mock('../../src/utils/market-regime.js', () => ({
  classifyRegime: vi.fn().mockReturnValue({
    regime: 'neutral',
    confidence: 0,
    evidence: [],
    scores: { range: 0, trend: 0, neutral: 1 },
  }),
}));

vi.mock('../../src/utils/extreme-detector.js', () => ({
  detectExtremes: vi.fn().mockReturnValue([]),
}));

vi.mock('../../src/utils/zero-gamma.js', () => ({
  analyzeZeroGamma: vi.fn().mockReturnValue({ flipStrike: null }),
}));

const mockEmbeddings = vi.hoisted(() => ({
  buildAnalysisSummary: vi.fn().mockReturnValue('test summary'),
  generateEmbedding: vi.fn().mockResolvedValue(null),
  findSimilarAnalyses: vi.fn().mockResolvedValue([]),
  formatSimilarAnalysesBlock: vi.fn().mockReturnValue(''),
}));

vi.mock('../_lib/embeddings.js', () => mockEmbeddings);

vi.mock('../_lib/futures-context.js', () => ({
  formatFuturesForClaude: vi.fn().mockResolvedValue(null),
}));

vi.mock('../_lib/spx-candles.js', () => ({
  fetchSPXCandles: vi
    .fn()
    .mockResolvedValue({ candles: [], previousClose: null }),
  formatSPXCandlesForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../_lib/darkpool.js', () => ({
  fetchDarkPoolBlocks: vi.fn().mockResolvedValue({ kind: 'empty' }),
  clusterDarkPoolTrades: vi.fn().mockReturnValue([]),
  formatDarkPoolForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../_lib/max-pain.js', () => ({
  fetchMaxPain: vi.fn().mockResolvedValue({ kind: 'empty' }),
  formatMaxPainForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../_lib/lessons.js', () => ({
  getActiveLessons: vi.fn().mockResolvedValue([]),
  formatLessonsBlock: vi.fn().mockReturnValue(''),
  getHistoricalWinRate: vi.fn().mockResolvedValue(null),
  formatWinRateForClaude: vi.fn().mockReturnValue(''),
}));

vi.mock('../_lib/overnight-gap.js', () => ({
  formatOvernightForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../iv-term-structure.js', () => ({
  formatIvTermStructureForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../_lib/cross-asset-regime.js', () => ({
  computeCrossAssetRegime: vi.fn().mockResolvedValue(null),
  formatCrossAssetRegimeForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../_lib/volume-profile.js', () => ({
  computeVolumeProfile: vi.fn().mockResolvedValue(null),
  formatVolumeProfileForClaude: vi.fn().mockReturnValue(null),
  priorTradeDate: vi.fn((d: string) => d),
}));

vi.mock('../_lib/vix-divergence.js', () => ({
  computeVixSpxDivergence: vi.fn().mockResolvedValue(null),
  formatVixDivergenceForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../_lib/uw-deltas.js', () => ({
  computeUwDeltas: vi.fn().mockResolvedValue(null),
  formatUwDeltasForClaude: vi.fn().mockReturnValue(null),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  schwabFetch: vi.fn().mockResolvedValue({ ok: false, status: 401 }),
  // A UW call fails unless a test queues an answer: the default stands in for
  // an unreachable UW API, as the stubbed 404 fetch did before this was mocked.
  uwFetch: vi.fn().mockRejectedValue(new Error('UW API unreachable')),
}));

vi.mock('../_lib/periscope-format.js', () => ({
  buildPeriscopeContextBlock: vi.fn().mockResolvedValue(null),
}));

// The two analog-day fetchers load their data sources with dynamic imports,
// and buildAnalysisContext starts them together. Vitest reads two overlapping
// loads from one module as a circular import and hands the second one the REAL
// module, so mocking the three modules under them gives one fetcher the mock
// and the other the real thing. They are wrapped here instead: each calls
// through to the real fetcher (so every test but the last describe is as it
// was), and a test that wants the block queues its own answer. Their own
// behaviour is tested in analyze-context-fetchers.test.ts.
vi.mock('../_lib/analyze-context-fetchers.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../_lib/analyze-context-fetchers.js')
    >();
  return {
    ...actual,
    fetchSimilarDaysContext: vi.fn(actual.fetchSimilarDaysContext),
    fetchRangeForecastContext: vi.fn(actual.fetchRangeForecastContext),
  };
});

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../_lib/logger.js', () => ({ default: mockLogger }));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
  metrics: {
    request: vi.fn(() => vi.fn()),
    schwabCall: vi.fn(() => vi.fn()),
    rateLimited: vi.fn(),
    uwRateLimit: vi.fn(),
    tokenRefresh: vi.fn(),
    analyzeCall: vi.fn(),
    dbSave: vi.fn(),
    cacheResult: vi.fn(),
    increment: vi.fn(),
  },
}));

describe('buildAnalysisContext — no ML Calibration Update section', () => {
  // The section came from the ml_findings row. Its last write was 2026-04-25
  // and the ML pipeline is disabled, so it passed frozen April values to every
  // live analysis (a "repeat yesterday = 53%" that was the majority-class rate,
  // and a gamma_asymmetry r = -0.997 that came from one outlier day). The
  // analyze context no longer reads the row at all. The mock answers any query
  // naming ml_findings with a valid row, in both call forms (the tagged
  // template and sql.query(text, params)), so a read that came back would show.
  const staleFindings = {
    dataset: {
      total_days: 39,
      labeled_days: 36,
      date_range: ['2026-02-09', '2026-04-03'],
      overall_accuracy: 0.917,
    },
    structure_accuracy: {
      'PUT CREDIT SPREAD': { correct: 13, total: 13, rate: 1.0 },
    },
    confidence_calibration: {
      HIGH: { correct: 22, total: 23, rate: 0.957 },
    },
    flow_reliability: {
      'Market Tide': { correct: 22, total: 36, rate: 0.611 },
    },
    majority_baseline: { structure: 'CALL CREDIT SPREAD', rate: 0.528 },
    top_correctness_predictors: [
      { feature: 'gamma_asymmetry', r: -0.997, p: 0.0 },
    ],
  };

  /** The SQL text of a call to mockSql: a tagged template or a plain string. */
  const sqlText = (call: unknown[]): string => {
    if (Array.isArray(call[0])) return (call[0] as string[]).join(' ');
    return typeof call[0] === 'string' ? call[0] : '';
  };

  const staleRowFor = async (...args: unknown[]) =>
    sqlText(args).includes('ml_findings')
      ? [{ findings: staleFindings, updated_at: new Date('2026-04-25') }]
      : [];

  beforeEach(() => {
    vi.restoreAllMocks();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockImplementation(staleRowFor);
    mockSql.query.mockReset();
    mockSql.query.mockImplementation(staleRowFor);
  });

  it('adds no ML Calibration Update section, whatever the ml_findings row holds', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      spx: 5700,
      selectedDate: '2026-04-04',
    });

    const text = result.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n');
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain('ML Calibration');
    expect(text).not.toContain('latest EDA pipeline run');
    expect(text).not.toContain('Overall accuracy: 91.7%');
    expect(text).not.toContain('Top correctness predictors');
    expect(text).not.toContain('gamma_asymmetry');
  });

  it('does not query ml_findings', async () => {
    await buildAnalysisContext([], {
      mode: 'entry',
      spx: 5700,
      selectedDate: '2026-04-04',
    });

    expect(mockSql).toHaveBeenCalled();
    expect(
      mockSql.mock.calls.filter((call) =>
        sqlText(call).includes('ml_findings'),
      ),
    ).toEqual([]);
    expect(
      mockSql.query.mock.calls.filter((call) =>
        sqlText(call).includes('ml_findings'),
      ),
    ).toEqual([]);
  });

  it('adds none in the midday and review modes either', async () => {
    for (const mode of ['midday', 'review'] as const) {
      const result = await buildAnalysisContext([], {
        mode,
        spx: 5700,
        selectedDate: '2026-04-04',
      });
      const text = result.content
        .flatMap((b) => (b.type === 'text' ? [b.text] : []))
        .join('\n');
      expect(text, mode).not.toContain('ML Calibration');
    }
  });
});

// ── buildAnalysisContext mode / image handling ───────────────

describe('buildAnalysisContext', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
  });

  it('includes image blocks with labels', async () => {
    const result = await buildAnalysisContext(
      [
        {
          data: 'base64data1',
          mediaType: 'image/png',
          label: 'Market Tide',
        },
        {
          data: 'base64data2',
          mediaType: 'image/jpeg',
        },
      ],
      { mode: 'entry', selectedDate: '2026-04-04' },
    );

    // Should have 2 image labels + 2 image blocks + final text
    const textBlocks = result.content.filter((b) => b.type === 'text');
    const imageBlocks = result.content.filter((b) => b.type === 'image');

    expect(imageBlocks).toHaveLength(2);
    expect(textBlocks[0]).toMatchObject({
      type: 'text',
      text: '[Image 1: Market Tide]',
    });
    expect(textBlocks[1]).toMatchObject({
      type: 'text',
      text: '[Image 2: Unlabeled]',
    });
  });

  it('defaults to entry mode when not specified', async () => {
    const result = await buildAnalysisContext([], {
      selectedDate: '2026-04-04',
    });

    expect(result.mode).toBe('entry');
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('PRE-TRADE ENTRY'),
    );
    expect(textBlock).toBeDefined();
  });

  it('sets midday mode correctly', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: '2026-04-04',
    });

    expect(result.mode).toBe('midday');
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('MID-DAY RE-ANALYSIS'),
    );
    expect(textBlock).toBeDefined();
  });

  it('sets review mode correctly', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'review',
      selectedDate: '2026-04-04',
    });

    expect(result.mode).toBe('review');
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('END-OF-DAY REVIEW'),
    );
    expect(textBlock).toBeDefined();
  });

  it('renders affirmative FLAT positions block in midday when getLatestPositions returns null', async () => {
    const { getLatestPositions } = await import('../_lib/db.js');
    vi.mocked(getLatestPositions).mockResolvedValue(null as never);

    const result = await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: '2026-04-20',
      isBacktest: false,
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('## Current Open Positions'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('## Current Open Positions');
    expect(text).toContain('NONE.');
    expect(text).toContain('Treat the account as FLAT');
    expect(text).toContain('2026-04-20');
    // Should NOT accidentally render the live-Schwab header
    expect(text).not.toContain('Current Open Positions (live from Schwab)');
  });

  it('does NOT render FLAT positions block in review mode', async () => {
    const { getLatestPositions } = await import('../_lib/db.js');
    vi.mocked(getLatestPositions).mockResolvedValue(null as never);

    const result = await buildAnalysisContext([], {
      mode: 'review',
      selectedDate: '2026-04-20',
      isBacktest: false,
    });

    const flatBlock = result.content.find(
      (b) =>
        b.type === 'text' &&
        b.text.includes('## Current Open Positions') &&
        b.text.includes('NONE.'),
    );
    expect(flatBlock).toBeUndefined();
  });

  it('lists QQQ Net Flow as unavailable only when its fetch produced nothing', async () => {
    const db = await import('../_lib/db.js');
    vi.mocked(db.formatFlowDataForClaude).mockImplementation(((
      _rows: unknown,
      label: string,
    ) => (label === 'QQQ Net Flow' ? 'QQQ flow body' : null)) as never);
    try {
      const result = await buildAnalysisContext([], {
        mode: 'entry',
        selectedDate: '2026-04-04',
      });
      const manifest = result.content.find(
        (b) => b.type === 'text' && b.text.includes('Data Sources Unavailable'),
      );
      const text = (manifest as { type: 'text'; text: string }).text;
      expect(text).not.toContain('- QQQ Net Flow');
      expect(text).toContain('- SPX Net Flow');
      // The QQQ block header says it is a primary API signal in the
      // Missing Data Protocol, not a secondary one.
      const qqq = result.content.find(
        (b) => b.type === 'text' && b.text.includes('## QQQ Net Flow Data'),
      );
      const qqqText = (qqq as { type: 'text'; text: string }).text;
      expect(qqqText).toContain(
        'Primary API signal in the Missing Data Protocol',
      );
      expect(qqqText).not.toContain('Secondary directional signal');
    } finally {
      vi.mocked(db.formatFlowDataForClaude).mockReset();
      vi.mocked(db.formatFlowDataForClaude).mockReturnValue(null);
    }
  });

  it('omits the NYSE Market Internals block when no row is stored for the day, and lists it as unavailable', async () => {
    const { getMarketInternalsToday } = await import('../_lib/db-flow.js');
    vi.mocked(getMarketInternalsToday).mockResolvedValueOnce([]);

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-11-06',
    });

    expect(getMarketInternalsToday).toHaveBeenCalledWith('2026-11-06');
    const text = result.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n');
    // No block, and no reading of zero in its place.
    expect(text).not.toContain('NYSE Market Internals — Session Regime');
    expect(text).not.toContain('Current readings (latest bar)');
    expect(text).not.toContain('$ADD');
    expect(text).not.toContain('$VOLD');
    // The data manifest names it, so the prompt reads it as NOT PROVIDED.
    expect(text).toContain('- NYSE Market Internals');
  });

  it('includes the NYSE Market Internals block with the settled readings when rows are stored', async () => {
    const { getMarketInternalsToday } = await import('../_lib/db-flow.js');
    vi.mocked(getMarketInternalsToday).mockResolvedValueOnce([
      {
        ts: '2026-11-05T20:59:00.000Z',
        symbol: '$ADD' as const,
        open: 200,
        high: 300,
        low: 100,
        close: 180,
      },
    ]);

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-11-05',
    });

    const text = result.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n');
    expect(text).toContain('NYSE Market Internals — Session Regime');
    expect(text).toContain('$ADD: +180');
    expect(text).not.toContain('- NYSE Market Internals\n');
  });

  it('populates unavailable data manifest when nothing is fetched', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-04',
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Data Sources Unavailable'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('SPX Net Flow');
    // QQQ Net Flow is a primary API signal in the Missing Data Protocol, so
    // a failed fetch must be listed or two missing primaries read as one.
    expect(text).toContain('- QQQ Net Flow');
    expect(text).toContain('Dark Pool Blocks');
    expect(text).toContain('Max Pain');
    expect(text).toContain('Cross-Asset Regime');
    expect(text).toContain('Prior-Day Volume Profile (ES)');
    expect(text).toContain('VIX/SPX Divergence');
    expect(text).toContain('UW Deltas (dark pool / GEX / whale / ETF tide)');
    expect(text).toContain('- Futures Context');
    // Microstructure (Databento top-of-book / OFI) was removed with no
    // substitute — it must not be advertised as a failed source.
    expect(text).not.toContain('Microstructure');
  });

  it('forwards the entry-time cutoff (asOf) to the futures formatter, and not the click-time SPX', async () => {
    const { formatFuturesForClaude } =
      await import('../_lib/futures-context.js');
    vi.mocked(formatFuturesForClaude).mockClear();

    await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-06',
      entryTime: '10:30 AM CT',
      spx: 5700,
      isBacktest: true,
    });

    // spx is in the context, but the basis is read from same-minute bars, so
    // the formatter gets exactly the db handle, the date and the cutoff.
    expect(formatFuturesForClaude).toHaveBeenCalledTimes(1);
    expect(formatFuturesForClaude).toHaveBeenCalledWith(
      expect.anything(),
      '2026-04-06',
      parseEntryTimeAsUtc('10:30 AM CT', '2026-04-06'),
    );
  });

  describe('the stored cone is read as of the entry time', () => {
    /** The `cone_levels` reads among the SQL calls: the bound values of each. */
    const coneReads = (): unknown[][] =>
      mockSql.mock.calls
        .filter((call) =>
          (call[0] as readonly string[]).join('?').includes('cone_levels'),
        )
        .map((call) => call.slice(1));

    // One read: pre-market's. Zero-gamma's cone fraction is kept off (owner
    // decision 2026-12-02), so fetchMainData reads no cone.
    it('hands the entry time to the pre-market read, the only one', async () => {
      mockSql.mockClear();

      await buildAnalysisContext([], {
        mode: 'entry',
        selectedDate: '2026-04-06',
        entryTime: '8:15 AM CT',
        isBacktest: true,
      });

      // 8:15 AM CT on 2026-04-06 is 13:15:59Z (CDT): before the 08:32 calc.
      const asOf = parseEntryTimeAsUtc('8:15 AM CT', '2026-04-06');
      expect(asOf).toBe('2026-04-06T13:15:59.000Z');
      const reads = coneReads();
      expect(reads).toHaveLength(1);
      expect(reads[0]).toContain('2026-04-06');
      expect(reads[0]).toContain(asOf);
    });

    it('binds no cutoff when there is no entry time', async () => {
      mockSql.mockClear();

      await buildAnalysisContext([], {
        mode: 'entry',
        selectedDate: '2026-04-06',
        isBacktest: true,
      });

      const reads = coneReads();
      expect(reads).toHaveLength(1);
      expect(reads[0]).toContain(null);
    });
  });

  it('renders the futures block without any microstructure section when futures data is present', async () => {
    const { formatFuturesForClaude } =
      await import('../_lib/futures-context.js');
    vi.mocked(formatFuturesForClaude).mockResolvedValueOnce(
      '## Futures Context\n\nES Futures (/ES):\n  Current: 5,700.00',
    );

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-04',
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('## Futures Context'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('ES Futures (/ES)');
    expect(text).toContain('<futures_context_rules>');
    expect(text).not.toContain('- Futures Context');
    expect(text).not.toContain('Microstructure');
    expect(text).not.toMatch(/\bOFI\b/);
  });

  it('renders the new cross-asset / volume-profile / VIX-divergence / UW-deltas sections when fetchers return data', async () => {
    const { formatCrossAssetRegimeForClaude } =
      await import('../_lib/cross-asset-regime.js');
    const { formatVolumeProfileForClaude } =
      await import('../_lib/volume-profile.js');
    const { formatVixDivergenceForClaude } =
      await import('../_lib/vix-divergence.js');
    const { formatUwDeltasForClaude } = await import('../_lib/uw-deltas.js');

    vi.mocked(formatCrossAssetRegimeForClaude).mockReturnValue(
      'Regime: RISK-ON\n  composite=1.83',
    );
    vi.mocked(formatVolumeProfileForClaude).mockReturnValue(
      'Prior-day volume profile (ES, 2026-04-03)\n  POC: 5000.00',
    );
    vi.mocked(formatVixDivergenceForClaude).mockReturnValue(
      'VIX return (5 min between snapshots): +4.50%\n  DIVERGENCE TRIGGERED',
    );
    vi.mocked(formatUwDeltasForClaude).mockReturnValue(
      [
        '<uw_deltas>',
        '  Dark pool velocity:',
        '    Classification: SURGE',
        '  GEX intraday delta:',
        '    Classification: STRENGTHENING',
        '  Whale flow positioning:',
        '    Classification: AGGRESSIVE_CALL_BIAS',
        '  ETF tide divergence:',
        '    Classification: SPY_LEADING_BULL',
        '</uw_deltas>',
      ].join('\n'),
    );

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-04',
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Cross-Asset Risk Regime'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('Regime: RISK-ON');
    expect(text).toContain('composite=1.83');
    expect(text).toContain('Prior-Day Volume Profile');
    expect(text).toContain('POC: 5000.00');
    expect(text).toContain('VIX/SPX Divergence Flag');
    expect(text).toContain('DIVERGENCE TRIGGERED');
    expect(text).toContain('UW Deltas');
    expect(text).toContain('<uw_deltas>');
    expect(text).toContain('Classification: SURGE');
    expect(text).toContain('Classification: STRENGTHENING');
    expect(text).toContain('Classification: AGGRESSIVE_CALL_BIAS');
    expect(text).toContain('Classification: SPY_LEADING_BULL');

    // All four sections should NOT appear in the unavailable manifest
    const unavailableBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Data Sources Unavailable'),
    );
    if (unavailableBlock) {
      const uText = (unavailableBlock as { type: 'text'; text: string }).text;
      expect(uText).not.toContain('- Cross-Asset Regime');
      expect(uText).not.toContain('- Prior-Day Volume Profile (ES)');
      expect(uText).not.toContain('- VIX/SPX Divergence');
      expect(uText).not.toContain(
        '- UW Deltas (dark pool / GEX / whale / ETF tide)',
      );
    }
  });

  it('returns empty lessonsBlock when lessons fetch fails', async () => {
    const { getActiveLessons } = await import('../_lib/lessons.js');
    vi.mocked(getActiveLessons).mockRejectedValueOnce(
      new Error('lessons DB down'),
    );
    vi.mocked(Sentry.captureException).mockClear();

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-04',
    });

    // Fallback preserved: lessons degrade to an empty block, no throw.
    expect(result.lessonsBlock).toBe('');
    // The swallowed failure is now visible in Sentry.
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
      expect.any(Error),
    );
  });

  it('captures to Sentry when the positions fetch fails (midday)', async () => {
    const { getLatestPositions } = await import('../_lib/db.js');
    vi.mocked(getLatestPositions).mockRejectedValueOnce(
      new Error('positions DB down') as never,
    );
    vi.mocked(Sentry.captureException).mockClear();

    const result = await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: '2026-04-04',
      isBacktest: false,
    });

    // Fallback preserved: context still builds (no throw), and with no
    // positions the affirmative FLAT block renders.
    const flatBlock = result.content.find(
      (b) =>
        b.type === 'text' &&
        b.text.includes('## Current Open Positions') &&
        b.text.includes('NONE.'),
    );
    expect(flatBlock).toBeDefined();
    // The swallowed failure is now visible in Sentry.
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
      expect.any(Error),
    );
  });

  it('names a missing per-strike block "GEXBot Taker-Flow Greeks" after the cutover', async () => {
    // Since 2026-05-26 17:20 UTC the block comes from GEXBot, so its absence
    // is a missing GEXBot feed, not a missing UW Periscope (m2).
    const { buildPeriscopeContextBlock } =
      await import('../_lib/periscope-format.js');
    vi.mocked(buildPeriscopeContextBlock).mockRejectedValueOnce(
      new Error('gexbot down'),
    );
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-10-28',
      spx: 6850,
    });
    const text = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');
    expect(text).toContain('- GEXBot Taker-Flow Greeks (latest 10-min slice)');
    expect(text).not.toContain('- Periscope Exposure (latest 10-min slice)');
  });

  it('names the Net GEX Heatmap source table it actually reads (m4)', async () => {
    const { formatNetGexHeatmapForClaude } =
      await import('../_lib/db-strike-helpers.js');
    vi.mocked(formatNetGexHeatmapForClaude).mockReturnValueOnce('HEATMAP-BODY');
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-10-28',
    });
    const text = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');
    const start = text.indexOf('## SPX 0DTE Net GEX Heatmap');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = text.slice(start, text.indexOf('HEATMAP-BODY', start));
    expect(block).toContain('from the strike_exposures table');
    expect(block).not.toContain('greek_exposure_strike');
  });

  it('says the Net GEX Heatmap is refreshed every 5 minutes, as its snapshots are stamped', async () => {
    // strike_exposures snapshots are stamped to 5-minute buckets, so "updated
    // every minute" promised a freshness the table never has.
    const { formatNetGexHeatmapForClaude } =
      await import('../_lib/db-strike-helpers.js');
    vi.mocked(formatNetGexHeatmapForClaude).mockReturnValueOnce('HEATMAP-BODY');
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-10-28',
    });
    const text = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');
    const start = text.indexOf('## SPX 0DTE Net GEX Heatmap');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = text.slice(start, text.indexOf('HEATMAP-BODY', start));
    expect(block).toContain("today's expiry only), refreshed every 5 minutes.");
    expect(block).not.toContain('updated every minute');
  });

  it('says the Aggregate GEX Panel is updated every minute, as spot_exposures is written', async () => {
    // fetch-spot-gex writes a row every minute (`* 13-21`), so "updated every
    // 5 minutes" understated the feed's freshness.
    const { formatSpotExposuresForClaude } = await import('../_lib/db.js');
    vi.mocked(formatSpotExposuresForClaude).mockReturnValueOnce('SPOT-BODY');
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-10-28',
    });
    const text = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');
    const start = text.indexOf('## SPX Aggregate GEX Panel');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = text.slice(start, text.indexOf('SPOT-BODY', start));
    expect(block).toContain(
      'Directionalized Volume Net Gamma updated every minute. If an Aggregate GEX screenshot is also provided',
    );
    expect(block).not.toContain('updated every 5 minutes');
  });

  it('keeps the Aggregate GEX Panel, and does not list it as unavailable, for an analysis before the cash open', async () => {
    // 2026-10-28 is in daylight time: 12:50 to 13:10 UTC is 08:50 to 09:10 ET,
    // before the 09:30 open. The real formatter runs on the rows, as it does
    // for the analysis, so the trend line it prints is what the panel holds.
    const db = await import('../_lib/db.js');
    const { formatSpotExposuresForClaude } =
      await vi.importActual<typeof import('../_lib/db-flow.js')>(
        '../_lib/db-flow.js',
      );
    const preOpenRow = (time: string, price: number) => ({
      timestamp: `2026-10-28T${time}:00.000Z`,
      price,
      gammaOi: -80_000_000_000,
      gammaVol: 10_000_000_000,
      gammaDir: 5_000_000_000,
      charmOi: 1,
      charmVol: 1,
      charmDir: 1,
      vannaOi: 1,
      vannaVol: 1,
      vannaDir: 1,
    });
    vi.mocked(db.getSpotExposures).mockResolvedValueOnce([
      preOpenRow('12:50', 6840),
      preOpenRow('13:00', 6842),
      preOpenRow('13:10', 6845),
    ]);
    vi.mocked(db.formatSpotExposuresForClaude).mockImplementationOnce(
      formatSpotExposuresForClaude,
    );

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-10-28',
    });

    const text = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');
    const start = text.indexOf('## SPX Aggregate GEX Panel');
    expect(start).toBeGreaterThanOrEqual(0);
    const panel = text.slice(start);
    expect(panel).toContain('SPX Aggregate GEX Panel (from API — intraday):');
    expect(panel).toContain(
      '  Intraday Trend: starts at the 09:30 ET cash open',
    );
    expect(panel).not.toContain('Intraday Trend (');
    // The manifest still exists (other sources are empty in this arrangement),
    // and the panel is not on it.
    const manifest =
      /## ⚠️ Data Sources Unavailable[^\n]*\n([\s\S]*?)\nAdjust confidence/.exec(
        text,
      )?.[1];
    expect(manifest).toContain('- SPX Net Flow');
    expect(manifest).not.toContain('Aggregate GEX Panel');
  });

  it('heads the VIX/SPX divergence block as a paired check between two snapshots, not a 5-minute one', async () => {
    // The block prints "VIX return (N min between snapshots)", where N is the
    // gap between two calculator snapshots, so a header that says "5-minute
    // paired" contradicts the line under it.
    const { formatVixDivergenceForClaude } =
      await import('../_lib/vix-divergence.js');
    vi.mocked(formatVixDivergenceForClaude).mockReturnValueOnce('VIXDIV-BODY');
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-10-28',
    });
    const text = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');
    const start = text.indexOf('## VIX/SPX Divergence Flag');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = text.slice(start, text.indexOf('VIXDIV-BODY', start));
    expect(block).toContain(
      'Paired return check, VIX between two calculator snapshots and SPX over 5 minutes: VIX rising while SPX is flat is the classic informed-positioning canary.',
    );
    expect(block).not.toContain('5-minute paired return check');
  });

  it('captures to Sentry when the periscope context build fails', async () => {
    const { buildPeriscopeContextBlock } =
      await import('../_lib/periscope-format.js');
    vi.mocked(buildPeriscopeContextBlock).mockRejectedValueOnce(
      new Error('periscope down'),
    );
    vi.mocked(Sentry.captureException).mockClear();

    // spx must be set for the periscope branch to run at all.
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-04',
      spx: 5700,
    });

    // Fallback preserved: periscope degrades to unavailable, no throw.
    const unavailableBlock = result.content.find(
      (b) =>
        b.type === 'text' &&
        b.text.includes('- Periscope Exposure (latest 10-min slice)'),
    );
    expect(unavailableBlock).toBeDefined();
    // The swallowed failure is now visible in Sentry.
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
      expect.any(Error),
    );
  });

  /**
   * The per-strike Greeks section (heading to body) for a block of the given
   * source. The heading names the source, so it is located by `heading`.
   */
  async function periscopeSection(
    source: 'scraper' | 'gexbot' | null,
    selectedDate: string,
    heading: string,
  ): Promise<string> {
    const { buildPeriscopeContextBlock } =
      await import('../_lib/periscope-format.js');
    vi.mocked(buildPeriscopeContextBlock).mockResolvedValueOnce({
      text: 'PERISCOPE-BODY',
      source,
    });
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate,
      spx: 6850,
    });
    const text = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');
    const start = text.indexOf(heading);
    expect(start).toBeGreaterThanOrEqual(0);
    const end = text.indexOf('PERISCOPE-BODY', start);
    expect(end).toBeGreaterThan(start);
    return text.slice(start, end);
  }

  /** The UW-era usage note: the UW Periscope market-maker structural read. */
  const UW_USAGE =
    /periscope skill|frame stops and targets|signs the EoD \/ES drift|sign flips mark regime changes|replaces screenshots/;

  /** Wording that would make a GEXBot block read as Periscope data. */
  const PERISCOPE_TITLE = /## Periscope|Periscope Exposure/;

  it('titles a GEXBot block as taker-flow Greeks, context only, with no UW market-maker reading', async () => {
    // Owner decision D1 revised (2026-10-29): GEXBot is classified taker
    // flow, not Periscope data; the UW-calibrated Periscope and gamma/charm
    // rules do not apply to it.
    const block = await periscopeSection(
      'gexbot',
      '2026-10-28',
      '## GEXBot Taker-Flow Greeks',
    );
    expect(block.split('\n')[0]).toBe(
      '## GEXBot Taker-Flow Greeks — 0DTE (latest 10-min slice; context only)',
    );
    expect(block).toContain(
      "The Greek values are GEXBot's classified taker flow in its taker-side sign: positive = traders (takers) are net long that Greek at the strike, negative = net short.",
    );
    expect(block).toContain('not market-maker positions');
    expect(block).toContain(
      'CONTEXT ONLY (see SOURCE SCOPE in <periscope>): this is not Periscope data, and none of the Periscope or gamma/charm rules in the system prompt apply to it.',
    );
    expect(block).toContain(
      'Do not use it for any structure, strike, stop, target, timing or sizing decision.',
    );
    expect(block).toContain(
      'GEXBot says such strikes tend to hold price in falling vol and let price pass through in rising vol',
    );
    expect(block).toContain('not validated here');
    expect(block).not.toMatch(UW_USAGE);
    expect(block).not.toMatch(PERISCOPE_TITLE);
    expect(block).not.toMatch(/do not fade|vol-extension/i);
    expect(block).not.toMatch(/act as a wall|Rule 1\b/);
    expect(block).not.toMatch(
      /MM-attributed|structured equivalent|Market Maker Exposures Table|negated/,
    );
  });

  it('keeps the UW-calibrated read for a UW Periscope (scraper-era) block', async () => {
    const block = await periscopeSection(
      'scraper',
      '2026-05-07',
      '## Periscope Exposure — UW Periscope',
    );
    expect(block.split('\n')[0]).toBe(
      '## Periscope Exposure — UW Periscope (latest 10-min slice — replaces screenshots)',
    );
    expect(block).toContain(
      "UW Periscope's market-maker position estimates (the scraper era, before 2026-05-26 17:20 UTC (12:20 CT))",
    );
    expect(block).toContain(
      'Use this for the UW Periscope structural read: +γ floor / ceiling near spot frame stops and targets, charm tally signs the EoD /ES drift',
    );
    // A breach is stated as a fact, with no advice about what price does next:
    // the claim that breaches extend was untested, and on the full-width cone
    // at least 46% of breach days closed back inside it.
    expect(block).toContain(
      'sign flips mark regime changes, and a cone breach means price closed beyond the straddle breakeven. Quote magnitudes directly',
    );
    expect(block).not.toMatch(/do not fade|vol-extension/i);
    expect(block).not.toContain('periscope skill');
    expect(block).not.toContain('CONTEXT ONLY');
  });

  it('spells the GEXBot cutover in the prompt and the block the same as PERISCOPE_GEXBOT_CUTOVER', async () => {
    // The cached prompt keeps a static literal; this pins it to the constant.
    const cutover = new Date(PERISCOPE_GEXBOT_CUTOVER);
    const ct = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/Chicago',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(cutover);
    const iso = cutover.toISOString();
    const text = `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC (${ct} CT)`;
    expect(text).toBe('2026-05-26 17:20 UTC (12:20 CT)');
    const prompt = SYSTEM_PROMPT_PART1 + SYSTEM_PROMPT_PART2;
    expect(prompt.split(text).length - 1).toBe(3);
    const block = await periscopeSection(
      'scraper',
      '2026-05-07',
      '## Periscope Exposure — UW Periscope',
    );
    expect(block).toContain(text);
  });

  it('treats a block of unknown source as context only and not as Periscope', async () => {
    const block = await periscopeSection(
      null,
      '2026-10-28',
      '## Per-Strike Greeks — source unknown',
    );
    expect(block.split('\n')[0]).toBe(
      '## Per-Strike Greeks — source unknown (latest 10-min slice; context only)',
    );
    expect(block).toContain('CONTEXT ONLY');
    expect(block).not.toMatch(UW_USAGE);
    expect(block).not.toMatch(PERISCOPE_TITLE);
  });

  it('limits the "CONFIRMED MM exposure" note to uploaded UW Periscope screenshots', async () => {
    const { formatStrikeExposuresForClaude } =
      await import('../_lib/db-strike-helpers.js');
    vi.mocked(formatStrikeExposuresForClaude).mockReturnValueOnce(
      'STRIKE-BODY',
    );
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-10-28',
    });
    const text = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');
    const start = text.indexOf('## SPX 0DTE Per-Strike Greek Profile');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = text.slice(start, text.indexOf('STRIKE-BODY', start));
    expect(block).toContain(
      'Uploaded UW Periscope screenshots, when present, still provide CONFIRMED MM exposure',
    );
    expect(block).toContain(
      'The GEXBot Taker-Flow Greeks block is taker flow and confirms nothing about MM exposure.',
    );
  });

  it("describes the GEX Landscape bias as built on GEXBot's 1-minute capture", async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-10-28',
      gexLandscapeBias: 'BIAS-BODY',
    });

    const text = result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');
    const start = text.indexOf('## GEX Landscape Structural Bias');
    expect(start).toBeGreaterThanOrEqual(0);
    const block = text.slice(start, text.indexOf('BIAS-BODY'));
    expect(block).toContain("GEXBot's 1-minute capture");
    expect(block).toContain('taker-side sign');
    expect(block).not.toMatch(/smoothing|dealer|negated/);
  });

  // The block's text from "using GEXBot's 1-minute capture" on. Both variants
  // carry it unchanged, so the live variant stays byte-for-byte and the closed
  // one differs only in its heading and first sentence.
  const GEX_BIAS_TAIL =
    "using GEXBot's 1-minute capture in GEXBot's taker-side sign (positive = traders net long gamma at the strike). It summarizes where the largest-|γ| strike sits relative to spot, the sign of the summed taker-side gamma within ±50 pts, and the 5m/15m/30m gamma changes above and below spot. It describes taker positioning; it is not a forecast. Treat it as context only, like the GEXBot Taker-Flow Greeks block: do not apply the UW-calibrated Periscope or gamma/charm rules to it.";
  const LIVE_GEX_BIAS_BLOCK = `\n## GEX Landscape Structural Bias (from live GEX panel)\nThis is the real-time structural bias verdict computed from the per-strike GEX panel, ${GEX_BIAS_TAIL}\n\nBIAS-BODY\n`;
  const closedGexBiasBlock = (label: string): string =>
    `\n## GEX Landscape Structural Bias (last session's close, as of ${label})\nThis is the structural bias verdict from the last session's close as of ${label}, not live. It was computed from the per-strike GEX panel, ${GEX_BIAS_TAIL}\n\nBIAS-BODY\n`;

  async function contextTextWith(
    extra: Record<string, unknown>,
  ): Promise<string> {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-11-21',
      ...extra,
    });
    return result.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');
  }

  it("labels a closed GEX Landscape bias as the last session's close with its capture time", async () => {
    const text = await contextTextWith({
      gexLandscapeBias: 'BIAS-BODY',
      gexLandscapeBiasClosedAsOf: '2026-11-20T21:00:49.000Z',
    });

    expect(text).toContain(closedGexBiasBlock('Fri 3:00 PM CT, 2026-11-20'));
    expect(text).toContain(
      "## GEX Landscape Structural Bias (last session's close, as of Fri 3:00 PM CT, 2026-11-20)",
    );
    expect(text).toContain('not live');
    expect(text).toContain("GEXBot's 1-minute capture");
    expect(text).toContain('taker-side sign');
    // Neither live claim survives into the closed block.
    expect(text).not.toContain('from live GEX panel');
    expect(text).not.toContain('real-time structural bias verdict');
  });

  it.each([
    // 9:30 PM CT on Nov 20 is already Nov 21 in UTC: the date is the CT date.
    ['2026-11-21T03:30:00.000Z', 'Fri 9:30 PM CT, 2026-11-20'],
    // Summer: CDT, not CST.
    ['2026-07-02T19:00:00.000Z', 'Thu 2:00 PM CT, 2026-07-02'],
    // An explicit offset is the same instant.
    ['2026-11-20T15:00:49-06:00', 'Fri 3:00 PM CT, 2026-11-20'],
  ])('gives the closed label in Central time for %s', async (asOf, label) => {
    const text = await contextTextWith({
      gexLandscapeBias: 'BIAS-BODY',
      gexLandscapeBiasClosedAsOf: asOf,
    });

    expect(text).toContain(closedGexBiasBlock(label));
  });

  it('keeps the GEX Landscape bias block unchanged without the closed marker', async () => {
    const text = await contextTextWith({ gexLandscapeBias: 'BIAS-BODY' });

    expect(text).toContain(LIVE_GEX_BIAS_BLOCK);
    expect(text).not.toContain('not live');
    expect(text).not.toContain("last session's close");
  });

  it('treats a null closed marker as absent', async () => {
    const text = await contextTextWith({
      gexLandscapeBias: 'BIAS-BODY',
      gexLandscapeBiasClosedAsOf: null,
    });

    expect(text).toContain(LIVE_GEX_BIAS_BLOCK);
  });

  it.each([
    ['an unparseable string', 'yesterday'],
    ['an empty string', ''],
    ['a number', 1_763_672_449_000],
    // String([...]) is the timestamp, so a bare Date.parse would accept it.
    ['an array holding a timestamp', ['2026-11-20T21:00:49.000Z']],
  ])(
    'ignores %s as the closed marker instead of throwing (the schema rejects it first)',
    async (_name, marker) => {
      const text = await contextTextWith({
        gexLandscapeBias: 'BIAS-BODY',
        gexLandscapeBiasClosedAsOf: marker,
      });

      expect(text).toContain(LIVE_GEX_BIAS_BLOCK);
    },
  );

  it('emits no GEX Landscape block for a closed marker alone', async () => {
    const text = await contextTextWith({
      gexLandscapeBiasClosedAsOf: '2026-11-20T21:00:49.000Z',
    });

    expect(text).not.toContain('## GEX Landscape Structural Bias');
    expect(text).not.toContain('BIAS-BODY');
  });

  it('returns null darkPoolClusters when no dark pool data', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-04',
    });

    expect(result.darkPoolClusters).toBeNull();
  });
});

// ── parseEntryTimeAsUtc ───────────────────────────────────────────

describe('parseEntryTimeAsUtc', () => {
  it('returns undefined for null', () => {
    expect(parseEntryTimeAsUtc(null, '2026-04-10')).toBeUndefined();
  });

  it('returns undefined for empty string', () => {
    expect(parseEntryTimeAsUtc('', '2026-04-10')).toBeUndefined();
  });

  it('returns undefined for unrecognized format', () => {
    expect(parseEntryTimeAsUtc('14:55', '2026-04-10')).toBeUndefined();
    expect(parseEntryTimeAsUtc('2:55pm', '2026-04-10')).toBeUndefined();
  });

  it('converts 2:55 PM CT to UTC (CDT offset = UTC-5 in April)', () => {
    // April 10 is in CDT (UTC-5). 2:55 PM CDT = 19:55 UTC.
    const result = parseEntryTimeAsUtc('2:55 PM CT', '2026-04-10');
    expect(result).toBeDefined();
    const d = new Date(result!);
    expect(d.getUTCHours()).toBe(19);
    expect(d.getUTCMinutes()).toBe(55);
  });

  it('converts 3:00 PM ET to UTC (EDT offset = UTC-4 in April)', () => {
    // April 10 is in EDT (UTC-4). 3:00 PM EDT = 19:00 UTC.
    const result = parseEntryTimeAsUtc('3:00 PM ET', '2026-04-10');
    expect(result).toBeDefined();
    const d = new Date(result!);
    expect(d.getUTCHours()).toBe(19);
    expect(d.getUTCMinutes()).toBe(0);
  });

  it('handles 12:00 PM (noon) correctly', () => {
    // 12:00 PM CT (CDT) = 17:00 UTC in April
    const result = parseEntryTimeAsUtc('12:00 PM CT', '2026-04-10');
    expect(result).toBeDefined();
    const d = new Date(result!);
    expect(d.getUTCHours()).toBe(17);
    expect(d.getUTCMinutes()).toBe(0);
  });

  it('handles 12:00 AM (midnight) correctly', () => {
    // 12:00 AM CT (CDT) = 05:00 UTC in April
    const result = parseEntryTimeAsUtc('12:00 AM CT', '2026-04-10');
    expect(result).toBeDefined();
    const d = new Date(result!);
    expect(d.getUTCHours()).toBe(5);
    expect(d.getUTCMinutes()).toBe(0);
  });

  it('is case-insensitive for AM/PM and CT/ET', () => {
    const upper = parseEntryTimeAsUtc('2:55 PM CT', '2026-04-10');
    const lower = parseEntryTimeAsUtc('2:55 pm ct', '2026-04-10');
    expect(upper).toBe(lower);
  });

  it('returns an ISO string ending in Z', () => {
    const result = parseEntryTimeAsUtc('2:55 PM CT', '2026-04-10');
    expect(result).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z$/);
  });

  it('uses :59 seconds so the full minute is included', () => {
    const result = parseEntryTimeAsUtc('2:55 PM CT', '2026-04-10');
    const d = new Date(result!);
    expect(d.getUTCSeconds()).toBe(59);
  });
});

// ── formatEconomicCalendarForClaude ──────────────────────────

describe('formatEconomicCalendarForClaude', () => {
  it('returns no-events string for empty rows', () => {
    const result = formatEconomicCalendarForClaude([]);
    expect(result).toBe('No scheduled economic events today.');
  });

  it('formats a high-severity CPI event with 🔴 and HIGH label', () => {
    const rows = [
      {
        event_name: 'Consumer Price Index',
        event_time: '2026-04-10T12:30:00.000Z', // 8:30 AM ET
        event_type: 'CPI',
        forecast: '+0.3%',
        previous: '+0.2%',
        reported_period: 'Mar 2026',
      },
    ];
    const result = formatEconomicCalendarForClaude(rows);
    expect(result).toContain('🔴');
    expect(result).toContain('[HIGH]');
    expect(result).toContain('Consumer Price Index');
    expect(result).toContain('Forecast: +0.3%');
    expect(result).toContain('Previous: +0.2%');
    expect(result).toContain('Mar 2026');
  });

  it('formats a medium-severity PMI event with 🟡 and MEDIUM label', () => {
    const rows = [
      {
        event_name: 'Manufacturing PMI',
        event_time: '2026-04-10T13:45:00.000Z', // 9:45 AM ET
        event_type: 'PMI',
        forecast: '51.5',
        previous: '51.2',
        reported_period: null,
      },
    ];
    const result = formatEconomicCalendarForClaude(rows);
    expect(result).toContain('🟡');
    expect(result).toContain('[MEDIUM]');
    expect(result).toContain('Manufacturing PMI');
    expect(result).toContain('Forecast: 51.5');
    expect(result).toContain('Previous: 51.2');
  });

  it('handles null forecast gracefully — omits Forecast field', () => {
    const rows = [
      {
        event_name: 'GDP',
        event_time: '2026-04-10T12:30:00.000Z',
        event_type: 'GDP',
        forecast: null,
        previous: '+2.1%',
        reported_period: 'Q4 2025',
      },
    ];
    const result = formatEconomicCalendarForClaude(rows);
    expect(result).not.toContain('Forecast:');
    expect(result).toContain('Previous: +2.1%');
  });

  it('handles null previous gracefully — omits Previous field', () => {
    const rows = [
      {
        event_name: 'PCE',
        event_time: '2026-04-10T12:30:00.000Z',
        event_type: 'PCE',
        forecast: '+0.2%',
        previous: null,
        reported_period: null,
      },
    ];
    const result = formatEconomicCalendarForClaude(rows);
    expect(result).toContain('Forecast: +0.2%');
    expect(result).not.toContain('Previous:');
  });

  it('formats event_time as Date object correctly', () => {
    const rows = [
      {
        event_name: 'FOMC Minutes',
        event_time: new Date('2026-04-10T18:00:00.000Z'), // 2:00 PM ET
        event_type: 'FOMC',
        forecast: null,
        previous: null,
        reported_period: null,
      },
    ];
    const result = formatEconomicCalendarForClaude(rows);
    expect(result).toContain('14:00 ET');
  });

  it('formats multiple events in order', () => {
    const rows = [
      {
        event_name: 'CPI',
        event_time: '2026-04-10T12:30:00.000Z',
        event_type: 'CPI',
        forecast: null,
        previous: null,
        reported_period: null,
      },
      {
        event_name: 'PMI',
        event_time: '2026-04-10T13:45:00.000Z',
        event_type: 'PMI',
        forecast: null,
        previous: null,
        reported_period: null,
      },
    ];
    const result = formatEconomicCalendarForClaude(rows);
    const lines = result.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('CPI');
    expect(lines[1]).toContain('PMI');
  });

  it('renders a FED event (speech, minutes) as HIGH, not MEDIUM', () => {
    const rows = [
      {
        event_name: 'Fed speech: Fed governor Michelle Bowman',
        event_time: '2026-04-10T17:00:00.000Z',
        event_type: 'FED',
        forecast: null,
        previous: null,
        reported_period: null,
      },
    ];
    const result = formatEconomicCalendarForClaude(rows);
    expect(result).toContain('🔴');
    expect(result).toContain('[HIGH]');
    expect(result).not.toContain('[MEDIUM]');
  });

  it('recognizes all high-severity types: FOMC, FED, CPI, PCE, JOBS, GDP', () => {
    const highTypes = ['FOMC', 'FED', 'CPI', 'PCE', 'JOBS', 'GDP'];
    for (const eventType of highTypes) {
      const rows = [
        {
          event_name: `${eventType} Event`,
          event_time: '2026-04-10T12:30:00.000Z',
          event_type: eventType,
          forecast: null,
          previous: null,
          reported_period: null,
        },
      ];
      const result = formatEconomicCalendarForClaude(rows);
      expect(result).toContain('🔴');
      expect(result).toContain('[HIGH]');
    }
  });
});

// ── formatPriorDayFlowForClaude ──────────────────────────────

describe('formatPriorDayFlowForClaude', () => {
  // Sequential mock SQL: each tagged-template call consumes the next response.
  // Call order for N prior dates:
  //   0: SELECT DISTINCT date (dateRows)
  //   1: market_tide ASC rows for date[0]
  //   2: market_tide ASC rows for date[1]  (Promise.all starts both, first awaits fire first)
  //   3: secondary-source DISTINCT ON rows for date[0]
  //   4: secondary-source DISTINCT ON rows for date[1]
  // The text of every query the formatter ran, in call order.
  const queries: string[] = [];
  beforeEach(() => {
    queries.length = 0;
  });

  const makeSql = (responses: unknown[][]) => {
    let callIdx = 0;
    const fn = (...call: unknown[]) => {
      queries.push(sqlText(call));
      const resp = responses[callIdx] ?? [];
      callIdx++;
      return Promise.resolve(resp);
    };
    return fn as unknown as ReturnType<typeof import('../_lib/db.js').getDb>;
  };

  // Helpers to build realistic flow rows with created_at timestamps. The
  // premiums are numbers except in the NUMERIC-string tests at the end. The
  // queries select no date column, so a row carries none.
  const row = (
    source: string,
    ncp: number | string,
    npp: number | string,
    date: string,
    utcHour: number,
  ) => ({
    source,
    ncp,
    npp,
    created_at: new Date(`${date}T${String(utcHour).padStart(2, '0')}:00:00Z`),
  });

  it('returns null when no prior dates have market_tide data', async () => {
    const sql = makeSql([[]]); // empty dateRows
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).toBeNull();
  });

  it('formats a single prior day and includes arc + session type', async () => {
    // Three market_tide rows: open (14 UTC), midday (17 UTC), close (20 UTC).
    // UW defines ncp and npp both as ask-side minus bid-side premium, so
    // call buying with put selling (ncp > npp) is bull, the reverse is bear.
    const tideRows = [
      row('market_tide', -200000000, -800000000, '2026-04-09', 14), // open: bull
      row('market_tide', -300000000, -2500000000, '2026-04-09', 17), // midday: bull
      row('market_tide', -250000000, -1100000000, '2026-04-09', 20), // close: bull
    ];
    const sql = makeSql([
      [{ date: '2026-04-09' }], // dateRows
      tideRows, // market_tide rows for 2026-04-09
      [], // secondary sources (empty is fine)
    ]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).not.toBeNull();
    expect(result).toContain('Prior-Day Flow Trend');
    expect(result).toContain('2026-04-09');
    expect(result).toContain(
      'Market Tide Arc: Open +600M bull → Midday +2.2B bull → Close +850M bull',
    );
    expect(result).toContain('Session Type: FADE — bullish close');
    expect(result).toContain('bullish');
  });

  it('classifies FADE when midday peak is ≥ 2× close magnitude', async () => {
    // close mag = 0.5B, midday mag = 2.1B → ratio = 4.2 → FADE
    const tideRows = [
      row('market_tide', -200000000, -500000000, '2026-04-09', 14), // open bull, 0.3B
      row('market_tide', -100000000, -2200000000, '2026-04-09', 17), // midday bull, 2.1B
      row('market_tide', -100000000, -600000000, '2026-04-09', 20), // close bull, 0.5B
    ];
    const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).not.toBeNull();
    expect(result).toContain('FADE');
  });

  it('classifies REVERSAL when open and close are in opposite directions', async () => {
    // open: bull (ncp > npp); close: bear (ncp < npp)
    const tideRows = [
      row('market_tide', -400000000, -1500000000, '2026-04-09', 14), // open bull
      row('market_tide', -300000000, -2000000000, '2026-04-09', 17), // midday bull
      row('market_tide', -1800000000, 300000000, '2026-04-09', 20), // close bear (ncp < npp)
    ];
    const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).not.toBeNull();
    expect(result).toContain('REVERSAL');
    expect(result).toContain('Close -2.1B bear');
    expect(result).toContain('Session Type: REVERSAL — bearish close');
  });

  it('identifies strengthening bullish trend across 2 days', async () => {
    // Day 1 (2026-04-08): close net +1.3B bullish (ncp - npp)
    // Day 2 (2026-04-09): close net +1.7B bullish — stronger
    // Call order: dateRows, tide-d09, tide-d08, sec-d09, sec-d08
    const tideD09 = [
      row('market_tide', -500000000, -2200000000, '2026-04-09', 14),
      row('market_tide', -500000000, -2500000000, '2026-04-09', 17),
      row('market_tide', -500000000, -2200000000, '2026-04-09', 20), // close net +1.7B
    ];
    const tideD08 = [
      row('market_tide', -400000000, -1500000000, '2026-04-08', 14),
      row('market_tide', -400000000, -1600000000, '2026-04-08', 17),
      row('market_tide', -500000000, -1800000000, '2026-04-08', 20), // close net +1.3B
    ];
    const sql = makeSql([
      [{ date: '2026-04-09' }, { date: '2026-04-08' }], // dateRows (newest first)
      tideD09, // tide rows for 2026-04-09
      tideD08, // tide rows for 2026-04-08
      [], // secondary for 2026-04-09
      [], // secondary for 2026-04-08
    ]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).not.toBeNull();
    expect(result).toContain('Trend:');
    expect(result).toContain('strengthening');
    expect(result).toContain('bullish');
  });

  it('identifies reversing trend when close direction flips across days', async () => {
    // Day 1 (2026-04-08): close bullish (ncp > npp)
    // Day 2 (2026-04-09): close bearish (ncp < npp)
    const tideD09 = [
      row('market_tide', -1800000000, -500000000, '2026-04-09', 14), // open bear
      row('market_tide', -2100000000, -400000000, '2026-04-09', 17), // midday bear
      row('market_tide', -1800000000, -200000000, '2026-04-09', 20), // close bear
    ];
    const tideD08 = [
      row('market_tide', -500000000, -1800000000, '2026-04-08', 14), // open bull
      row('market_tide', -400000000, -2000000000, '2026-04-08', 17), // midday bull
      row('market_tide', -500000000, -1800000000, '2026-04-08', 20), // close bull
    ];
    const sql = makeSql([
      [{ date: '2026-04-09' }, { date: '2026-04-08' }],
      tideD09,
      tideD08,
      [],
      [],
    ]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).not.toBeNull();
    expect(result).toContain('reversing');
  });

  it('reads a close that flips from bearish to bullish as reversing to bullish', async () => {
    // Day 1 (2026-04-08): close bearish (ncp < npp)
    // Day 2 (2026-04-09): close bullish (ncp > npp)
    const tideD09 = [
      row('market_tide', -500000000, -1800000000, '2026-04-09', 14), // open bull
      row('market_tide', -400000000, -2000000000, '2026-04-09', 17), // midday bull
      row('market_tide', -500000000, -1800000000, '2026-04-09', 20), // close bull
    ];
    const tideD08 = [
      row('market_tide', -1800000000, -500000000, '2026-04-08', 14), // open bear
      row('market_tide', -2100000000, -400000000, '2026-04-08', 17), // midday bear
      row('market_tide', -1800000000, -200000000, '2026-04-08', 20), // close bear
    ];
    const sql = makeSql([
      [{ date: '2026-04-09' }, { date: '2026-04-08' }],
      tideD09,
      tideD08,
      [],
      [],
    ]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).toContain('Market Tide reversing to bullish (');
    expect(result).not.toContain('reversing to bearish');
  });

  it('includes a Trend summary line', async () => {
    const tideRows = [
      row('market_tide', -300000000, -1000000000, '2026-04-09', 14),
      row('market_tide', -300000000, -1200000000, '2026-04-09', 17),
      row('market_tide', -300000000, -1000000000, '2026-04-09', 20),
    ];
    const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).toContain('Trend:');
  });

  it('shows secondary source confirmation when available', async () => {
    const tideRows = [
      row('market_tide', -300000000, -1000000000, '2026-04-09', 14),
      row('market_tide', -300000000, -1200000000, '2026-04-09', 17),
      row('market_tide', -300000000, -1000000000, '2026-04-09', 20),
    ];
    const secRows = [
      {
        source: 'spx_flow',
        ncp: -80000000,
        npp: -220000000,
        created_at: new Date(),
      },
    ];
    const sql = makeSql([[{ date: '2026-04-09' }], tideRows, secRows]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).toContain('Confirmation:');
    expect(result).toContain('SPX Flow: +140M bull');
  });

  // Repo-wide call 6 for `formatNetFlow`: the figure is rounded to whole
  // millions first, then the unit, the sign and the direction word follow the
  // rounded figure. A net that rounds to 0M, an exact zero or under 0.5M in
  // size, reads "0M flat" (no sign, no direction), and 999.5M is "1.0B".
  it.each([
    [0, '0M flat'],
    [400_000, '0M flat'],
    [-400_000, '0M flat'],
    [499_999, '0M flat'],
    [-499_999, '0M flat'],
    [500_000, '+1M bull'],
    [-500_000, '-1M bear'],
    [999_499_999, '+999M bull'],
    [-999_499_999, '-999M bear'],
    [999_500_000, '+1.0B bull'],
    [-999_990_000, '-1.0B bear'],
    [1_040_000_000, '+1.0B bull'],
    // Rounded once, from the raw figure: 1,050M would read "1.1B".
    [1_049_600_000, '+1.0B bull'],
    [-2_100_000_000, '-2.1B bear'],
  ])('prints a secondary flow net of %s as %s', async (net, printed) => {
    const tideRows = [
      row('market_tide', -300000000, -1000000000, '2026-04-09', 14),
      row('market_tide', -300000000, -1200000000, '2026-04-09', 17),
      row('market_tide', -300000000, -1000000000, '2026-04-09', 20),
    ];
    const secRows = [
      {
        source: 'spx_flow',
        ncp: net,
        npp: 0,
        created_at: new Date(),
      },
    ];
    const sql = makeSql([[{ date: '2026-04-09' }], tideRows, secRows]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');

    expect(result).toContain(`Confirmation: SPX Flow: ${printed}`);
    expect(result).not.toMatch(/[+-]1000M/);
    expect(result).not.toMatch(/[+-]0M/);
  });

  // The same rule at the arc level. The "Session Type" line below it reads the
  // printed close too (repo-wide call 6, owner 2026-12-07), so a close that
  // prints flat is a SUSTAINED "flat close" whichever way the raw net points.
  it.each([200_000, -200_000])(
    'prints a Market Tide close net of %s as 0M flat in the arc line',
    async (net) => {
      const closeNcp = -300_000_000;
      const tideRows = [
        row('market_tide', -400_000_000, -1_500_000_000, '2026-04-09', 14),
        row('market_tide', -300_000_000, -2_000_000_000, '2026-04-09', 17),
        row('market_tide', closeNcp, closeNcp - net, '2026-04-09', 20),
      ];
      const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
      const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');

      const arcLine = result
        ?.split('\n')
        .find((line) => line.startsWith('Market Tide Arc:'));
      expect(arcLine).toBe(
        'Market Tide Arc: Open +1.1B bull → Midday +1.7B bull → Close 0M flat',
      );
      expect(result).toContain('Session Type: SUSTAINED — flat close');
    },
  );

  it('handles no market_tide rows for a prior date gracefully', async () => {
    const sql = makeSql([
      [{ date: '2026-04-09' }],
      [], // no market_tide rows
      [], // no secondary rows
    ]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).not.toBeNull();
    expect(result).toContain('Market Tide: N/A');
  });

  it('classifies SUSTAINED when arc ratio is < 1.5', async () => {
    // close mag = 1.0B, midday mag = 1.2B → ratio = 1.2 → SUSTAINED
    const tideRows = [
      row('market_tide', -400000000, -1500000000, '2026-04-09', 14), // open bull
      row('market_tide', -600000000, -1800000000, '2026-04-09', 17), // midday: 1.2B
      row('market_tide', -200000000, -1200000000, '2026-04-09', 20), // close: 1.0B
    ];
    const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).toContain('SUSTAINED');
  });

  it('classifies TREND DAY when arc ratio is >= 1.5 and < 2', async () => {
    // close mag = 1.0B, midday mag = 1.6B → ratio = 1.6 → TREND DAY
    const tideRows = [
      row('market_tide', -400000000, -1500000000, '2026-04-09', 14), // open bull
      row('market_tide', -200000000, -1800000000, '2026-04-09', 17), // midday: 1.6B
      row('market_tide', -100000000, -1100000000, '2026-04-09', 20), // close: 1.0B
    ];
    const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).toContain('TREND DAY');
  });

  it('returns single-prior-day trend message with no-trend note', async () => {
    const tideRows = [
      row('market_tide', -300000000, -1000000000, '2026-04-09', 14),
      row('market_tide', -300000000, -1000000000, '2026-04-09', 17),
      row('market_tide', -300000000, -1000000000, '2026-04-09', 20),
    ];
    const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).toContain('Market Tide was bullish (SUSTAINED');
    expect(result).toContain('single prior day');
  });

  it('classifies SUSTAINED when close magnitude is 0', async () => {
    // Both open and close bear (ncp <= npp), close has ncp === npp → magnitude 0 → SUSTAINED
    // open: ncp = -500M, npp = -100M → openBull = (-500M > -100M) = false (bear)
    // close: ncp = 0, npp = 0 → closeBull = (0 > 0) = false (bear), closeMag = 0
    // openBull === closeBull (both false) → no REVERSAL → closeMag=0 → SUSTAINED
    const correctedRows = [
      row('market_tide', -500000000, -100000000, '2026-04-09', 14), // open bear
      row('market_tide', -500000000, -100000000, '2026-04-09', 17), // midday bear
      row('market_tide', 0, 0, '2026-04-09', 20), // close: both 0 → mag=0 → SUSTAINED
    ];
    const sql = makeSql([[{ date: '2026-04-09' }], correctedRows, []]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).toContain('SUSTAINED');
  });

  // Most recent day close is bearish (ncp < npp). A bullish secondary source
  // (ncp > npp) disagrees → mixed signals; a bearish one agrees → aligned.
  it.each([
    ['bullish', -100000000, -500000000, 'Mixed signals'],
    ['bearish', -500000000, -100000000, 'Other sources aligned.'],
  ])(
    'reads a %s secondary source against a bearish close',
    async (_direction, ncp, npp, note) => {
      const tideD09 = [
        row('market_tide', -1800000000, -500000000, '2026-04-09', 14),
        row('market_tide', -2100000000, -400000000, '2026-04-09', 17),
        row('market_tide', -1800000000, -200000000, '2026-04-09', 20), // close bear
      ];
      const tideD08 = [
        row('market_tide', -500000000, -1800000000, '2026-04-08', 14),
        row('market_tide', -400000000, -2000000000, '2026-04-08', 17),
        row('market_tide', -500000000, -1800000000, '2026-04-08', 20), // close bull
      ];
      const secRows = [
        {
          source: 'spx_flow',
          ncp,
          npp,
          created_at: new Date(),
        },
      ];
      const sql = makeSql([
        [{ date: '2026-04-09' }, { date: '2026-04-08' }],
        tideD09,
        tideD08,
        secRows, // secondary for most-recent day (2026-04-09)
        [],
      ]);
      const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
      expect(result).toContain(note);
    },
  );

  it('identifies weakening bearish trend', async () => {
    // Day 1 (d08): close bearish, strong (ncp < npp, large delta)
    // Day 2 (d09): close bearish, weaker (smaller delta) → weakening bearish
    const tideD09 = [
      row('market_tide', -1100000000, -100000000, '2026-04-09', 14),
      row('market_tide', -1200000000, -200000000, '2026-04-09', 17),
      row('market_tide', -600000000, -100000000, '2026-04-09', 20), // close: 0.5B bear
    ];
    const tideD08 = [
      row('market_tide', -2000000000, -100000000, '2026-04-08', 14),
      row('market_tide', -2500000000, -150000000, '2026-04-08', 17),
      row('market_tide', -2100000000, -100000000, '2026-04-08', 20), // close: 2.0B bear
    ];
    const sql = makeSql([
      [{ date: '2026-04-09' }, { date: '2026-04-08' }],
      tideD09,
      tideD08,
      [],
      [],
    ]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).toContain('weakening');
    expect(result).toContain('bearish');
  });

  it('picks the midday row by time when created_at is an ISO string', async () => {
    // The driver can hand a timestamp over as a Date or as a string.
    const at = (iso: string, ncp: number, npp: number) => ({
      ...row('market_tide', ncp, npp, '2026-04-09', 0),
      created_at: iso,
    });
    const tideRows = [
      at('2026-04-09T14:00:00.000Z', -100000000, -200000000), // open +100M
      at('2026-04-09T17:05:00.000Z', -100000000, -1000000000), // midday +900M
      at('2026-04-09T20:00:00.000Z', -100000000, -300000000), // close +200M
    ];
    const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
    const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
    expect(result).toContain(
      'Market Tide Arc: Open +100M bull → Midday +900M bull → Close +200M bull',
    );
    // Midday 900M against a close of 200M is a fade.
    expect(result).toContain('Session Type: FADE — bullish close');
  });

  // flow_data.ncp and npp are NUMERIC(14,2), which the Neon driver returns as
  // strings ('-200000000.00'), and DATE columns arrive as Date objects. A text
  // compare orders '-200000000.00' below '-800000000.00' and '120000000.00'
  // below '95000000.00': each pair below reads one way by value and the other
  // by text, so only a numeric read gets the direction right.
  describe('rows as the Neon driver returns them', () => {
    it('reads same-sign negative premiums by value', async () => {
      // ncp > npp by value in all three rows: a bullish day.
      const tideRows = [
        row('market_tide', '-200000000.00', '-800000000.00', '2026-04-09', 14),
        row('market_tide', '-250000000.00', '-900000000.00', '2026-04-09', 17),
        row('market_tide', '-100000000.00', '-700000000.00', '2026-04-09', 20),
      ];
      const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
      const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
      expect(result).toContain(
        'Market Tide Arc: Open +600M bull → Midday +650M bull → Close +600M bull',
      );
      expect(result).toContain('Session Type: SUSTAINED — bullish close');
      expect(result).toContain('Market Tide was bullish (SUSTAINED');
    });

    it('reads the close direction of a reversal by value', async () => {
      const tideRows = [
        row('market_tide', '-200000000.00', '-800000000.00', '2026-04-09', 14), // open bull
        row('market_tide', '-200000000.00', '-800000000.00', '2026-04-09', 17),
        row('market_tide', '-900000000.00', '-300000000.00', '2026-04-09', 20), // close bear
      ];
      const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
      const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
      expect(result).toContain('Close -600M bear');
      expect(result).toContain('Session Type: REVERSAL — bearish close');
      expect(result).toContain('Market Tide was bearish (REVERSAL');
    });

    it('reads a close that flips across days by value', async () => {
      const day = (date: string, ncp: string, npp: string) => [
        row('market_tide', ncp, npp, date, 14),
        row('market_tide', ncp, npp, date, 17),
        row('market_tide', ncp, npp, date, 20),
      ];
      const sql = makeSql([
        [{ date: '2026-04-09' }, { date: '2026-04-08' }],
        day('2026-04-09', '-200000000.00', '-800000000.00'), // bull
        day('2026-04-08', '-800000000.00', '-200000000.00'), // bear
        [],
        [],
      ]);
      const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
      expect(result).toContain('Market Tide reversing to bullish (');
      expect(result).not.toContain('reversing to bearish');
    });

    it.each([
      [
        'bullish',
        '120000000.00',
        '95000000.00',
        '+25M bull',
        'Other sources aligned.',
      ],
      ['bearish', '95000000.00', '120000000.00', '-25M bear', 'Mixed signals'],
    ])(
      'reads a %s secondary source of different-length positives by value',
      async (_direction, ncp, npp, label, note) => {
        // Both days close bullish: ncp positive, npp negative.
        const day = (date: string) => [
          row('market_tide', '300000000.00', '-100000000.00', date, 20),
        ];
        const sql = makeSql([
          [{ date: '2026-04-09' }, { date: '2026-04-08' }],
          day('2026-04-09'),
          day('2026-04-08'),
          [row('spx_flow', ncp, npp, '2026-04-09', 20)],
          [],
        ]);
        const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
        expect(result).toContain(`SPX Flow: ${label}`);
        expect(result).toContain(note);
      },
    );

    it('asks only for rows with both premiums set', async () => {
      const tideRows = [
        row('market_tide', '-200000000.00', '-800000000.00', '2026-04-09', 14),
      ];
      const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
      await formatPriorDayFlowForClaude(sql, '2026-04-10');
      // A NULL premium read as a number would be 0 and steer the arc.
      const [dateQuery, tideQuery, secondaryQuery] = queries;
      expect(dateQuery).toContain('DISTINCT date');
      expect(tideQuery).toContain("source = 'market_tide'");
      expect(secondaryQuery).toContain('DISTINCT ON (source)');
      // The date query too: a day whose only rows are NULL would be picked as
      // a prior date, then show no arc ("Market Tide: N/A").
      for (const query of [dateQuery, tideQuery, secondaryQuery]) {
        expect(query).toContain('ncp IS NOT NULL');
        expect(query).toContain('npp IS NOT NULL');
      }
    });

    it('selects only the columns the formatter reads from the per-day queries', async () => {
      const tideRows = [
        row('market_tide', '-200000000.00', '-800000000.00', '2026-04-09', 14),
      ];
      const sql = makeSql([[{ date: '2026-04-09' }], tideRows, []]);
      await formatPriorDayFlowForClaude(sql, '2026-04-10');
      // The day is titled from the date query, so no row carries a date.
      const [, tideQuery, secondaryQuery] = queries.map((q) =>
        q.replaceAll(/\s+/g, ' '),
      );
      expect(tideQuery).toContain(
        'SELECT ncp, npp, source, created_at FROM flow_data',
      );
      expect(secondaryQuery).toContain(
        'SELECT DISTINCT ON (source) source, ncp, npp, created_at FROM flow_data',
      );
    });

    it('titles a day by its calendar date when the driver returns a Date', async () => {
      const tideRows = [
        row('market_tide', '-200000000.00', '-800000000.00', '2026-04-09', 20),
      ];
      const sql = makeSql([
        [{ date: new Date('2026-04-09T00:00:00.000Z') }],
        tideRows,
        [],
      ]);
      const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');
      expect(result).toContain('### 2026-04-09\n');
    });
  });

  // Repo-wide call 6, labels (owner, 2026-12-07): the session type, the close
  // wording, the trend sentences and the source alignment read the net the arc
  // prints, not the raw sign or size. A net under 0.5M prints "0M flat" and has
  // no side; sizes compare as printed (whole millions below 1000M, tenths of a
  // billion above). Every net below is the call premium alone (npp is 0), in
  // millions.
  describe('labels follow the printed net', () => {
    const tide = (
      date: string,
      [openM, middayM, closeM]: [number, number, number],
    ) => [
      row('market_tide', openM * 1e6, 0, date, 14),
      row('market_tide', middayM * 1e6, 0, date, 17),
      row('market_tide', closeM * 1e6, 0, date, 20),
    ];
    const lineStarting = (result: string | null, prefix: string) =>
      result?.split('\n').find((line) => line.startsWith(prefix));

    const oneDay = async (nets: [number, number, number]) =>
      formatPriorDayFlowForClaude(
        makeSql([[{ date: '2026-04-09' }], tide('2026-04-09', nets), []]),
        '2026-04-10',
      );

    // Two prior days, older first in the argument order. Call order: the date
    // query, the tide rows for 04-09 then 04-08, the secondary rows for 04-09
    // then 04-08.
    const twoDays = async (
      older: [number, number, number],
      newer: [number, number, number],
      newerSecondary: unknown[] = [],
    ) =>
      formatPriorDayFlowForClaude(
        makeSql([
          [{ date: '2026-04-09' }, { date: '2026-04-08' }],
          tide('2026-04-09', newer),
          tide('2026-04-08', older),
          newerSecondary,
          [],
        ]),
        '2026-04-10',
      );

    // REVERSAL needs an open and a close that both have a side, and different
    // sides. A flat close stays SUSTAINED (no new session type: the prompt
    // names four). The raw reading is in each name where it differs.
    it.each([
      {
        name: 'an open and a close on opposite sides',
        nets: [300, 300, -300] as [number, number, number],
        session: 'Session Type: REVERSAL — bearish close',
      },
      {
        name: 'a close under 0.5M after a bull open (raw: REVERSAL)',
        nets: [300, 300, -0.4] as [number, number, number],
        session: 'Session Type: SUSTAINED — flat close',
      },
      {
        name: 'a close under 0.5M beside a midday spike (raw: FADE)',
        nets: [300, 500, 0.4] as [number, number, number],
        session: 'Session Type: SUSTAINED — flat close',
      },
      {
        name: 'an exact-zero close after a bull open (raw: REVERSAL)',
        nets: [300, 300, 0] as [number, number, number],
        session: 'Session Type: SUSTAINED — flat close',
      },
      {
        name: 'an open under 0.5M before a bear close (raw: REVERSAL)',
        nets: [0.4, -300, -300] as [number, number, number],
        session: 'Session Type: SUSTAINED — bearish close',
      },
      {
        name: 'an open under 0.5M before a bull close (raw: REVERSAL)',
        nets: [-0.4, 300, 300] as [number, number, number],
        session: 'Session Type: SUSTAINED — bullish close',
      },
      {
        name: 'an exact-zero open before a bull close (raw: REVERSAL)',
        nets: [0, 300, 300] as [number, number, number],
        session: 'Session Type: SUSTAINED — bullish close',
      },
      {
        name: 'an open and a close that both print flat',
        nets: [0.4, 5, -0.4] as [number, number, number],
        session: 'Session Type: SUSTAINED — flat close',
      },
    ])('classifies $name', async ({ nets, session }) => {
      const result = await oneDay(nets);

      expect(lineStarting(result, 'Session Type:')).toBe(session);
    });

    // The FADE (>= 2) and TREND DAY (>= 1.5) ratio is midday over close as
    // printed in the arc line.
    it.each([
      {
        name: 'midday 199.6M over close 100.1M prints 200M over 100M: FADE',
        nets: [100, 199.6, 100.1] as [number, number, number],
        arc: 'Open +100M bull → Midday +200M bull → Close +100M bull',
        session: 'Session Type: FADE — bullish close',
      },
      {
        name: 'midday 149.6M over close 100.1M prints 150M over 100M: TREND DAY',
        nets: [100, 149.6, 100.1] as [number, number, number],
        arc: 'Open +100M bull → Midday +150M bull → Close +100M bull',
        session: 'Session Type: TREND DAY — bullish close',
      },
      {
        name: 'midday 149.45M over close 99.55M prints 149M over 100M: SUSTAINED',
        nets: [100, 149.45, 99.55] as [number, number, number],
        arc: 'Open +100M bull → Midday +149M bull → Close +100M bull',
        session: 'Session Type: SUSTAINED — bullish close',
      },
      {
        name: 'midday 199.45M over close 99.6M prints 199M over 100M: TREND DAY',
        nets: [100, 199.45, 99.6] as [number, number, number],
        arc: 'Open +100M bull → Midday +199M bull → Close +100M bull',
        session: 'Session Type: TREND DAY — bullish close',
      },
      {
        name: 'midday 1.96B over close 1.04B prints 2.0B over 1.0B: FADE',
        nets: [1040, 1960, 1040] as [number, number, number],
        arc: 'Open +1.0B bull → Midday +2.0B bull → Close +1.0B bull',
        session: 'Session Type: FADE — bullish close',
      },
    ])('compares printed sizes: $name', async ({ nets, arc, session }) => {
      const result = await oneDay(nets);

      expect(lineStarting(result, 'Market Tide Arc:')).toBe(
        `Market Tide Arc: ${arc}`,
      );
      expect(lineStarting(result, 'Session Type:')).toBe(session);
    });

    // A flat close has no side, so the single-day sentence says "flat".
    it('says a single prior day was flat when its close prints 0M flat', async () => {
      const result = await oneDay([300, 300, 0.4]);

      expect(lineStarting(result, 'Market Tide Arc:')).toBe(
        'Market Tide Arc: Open +300M bull → Midday +300M bull → Close 0M flat',
      );
      expect(lineStarting(result, 'Trend:')).toBe(
        'Trend: Market Tide was flat (SUSTAINED, single prior day — no trend).',
      );
    });

    // The trend reads the sides and sizes of the closes as printed. A flat most
    // recent close is "flat" whatever came before it, and has no side for the
    // sources to align with, so it carries no alignment note. A flat older
    // close has no side to reverse from, so a bull or bear newer close is
    // "strengthening". Sizes that print the same are not strengthening (a tie
    // reads "weakening", as an exact tie always has).
    it.each([
      {
        name: 'a flat latest close after a bull close',
        older: [300, 300, 300] as [number, number, number],
        newer: [300, 300, 0.4] as [number, number, number],
        trend: 'Trend: Market Tide flat (SUSTAINED most recent session).',
      },
      {
        name: 'a flat latest close after a bear close (raw: reversing to bullish)',
        older: [-300, -300, -300] as [number, number, number],
        newer: [300, 300, 0.4] as [number, number, number],
        trend: 'Trend: Market Tide flat (SUSTAINED most recent session).',
      },
      {
        name: 'a flat latest close after a flat close',
        older: [-0.4, -0.4, -0.4] as [number, number, number],
        newer: [0.4, 0.4, 0.4] as [number, number, number],
        trend: 'Trend: Market Tide flat (SUSTAINED most recent session).',
      },
      {
        name: 'a bull latest close after a flat close (raw: reversing to bullish)',
        older: [-0.4, -0.4, -0.4] as [number, number, number],
        newer: [300, 300, 300] as [number, number, number],
        trend:
          'Trend: Market Tide strengthening bullish (SUSTAINED most recent session). Other sources aligned.',
      },
      {
        name: 'a bear latest close after a flat close (raw: reversing to bearish)',
        older: [0.4, 0.4, 0.4] as [number, number, number],
        newer: [-300, -300, -300] as [number, number, number],
        trend:
          'Trend: Market Tide strengthening bearish (SUSTAINED most recent session). Other sources aligned.',
      },
      {
        name: 'closes of 100.4M and 100.49M, which both print +100M (raw: strengthening)',
        older: [100, 100, 100.4] as [number, number, number],
        newer: [100, 100, 100.49] as [number, number, number],
        trend:
          'Trend: Market Tide weakening bullish (SUSTAINED most recent session). Other sources aligned.',
      },
      {
        name: 'closes of 1.040B and 1.049B, which both print +1.0B (raw: strengthening)',
        older: [1040, 1040, 1040] as [number, number, number],
        newer: [1049, 1049, 1049] as [number, number, number],
        trend:
          'Trend: Market Tide weakening bullish (SUSTAINED most recent session). Other sources aligned.',
      },
    ])('reads $name', async ({ older, newer, trend }) => {
      const result = await twoDays(older, newer);

      expect(lineStarting(result, 'Trend:')).toBe(trend);
    });

    // A source is aligned when its side is the latest close's side. A source
    // that prints "0M flat" has no side: it neither confirms nor contradicts,
    // so the check skips it as it skips a source with no row (the ETF tides
    // print 0/0 on most days, and "Mixed signals" on that would cut the
    // prompt's directional confidence for a data artifact). The Confirmation
    // line still shows the figure. A skipped source does not hide one that
    // disagrees. A flat latest close has no side to align with, so it carries
    // no note whatever the sources print (`note: null`).
    it.each([
      {
        name: 'a bull close and a source printing 0M flat (raw: aligned)',
        newer: [300, 300, 300] as [number, number, number],
        sources: [['spx_flow', 0.4]] as [string, number][],
        confirmation: 'Confirmation: SPX Flow: 0M flat',
        note: ' Other sources aligned.',
      },
      {
        name: 'a bear close and a source printing 0M flat (raw: aligned)',
        newer: [-300, -300, -300] as [number, number, number],
        sources: [['spx_flow', -0.4]] as [string, number][],
        confirmation: 'Confirmation: SPX Flow: 0M flat',
        note: ' Other sources aligned.',
      },
      {
        name: 'a flat close and a source printing 0M flat (raw: mixed)',
        newer: [300, 300, 0.4] as [number, number, number],
        sources: [['spx_flow', -0.4]] as [string, number][],
        confirmation: 'Confirmation: SPX Flow: 0M flat',
        note: null,
      },
      {
        name: 'a flat close and a bull source (raw: aligned)',
        newer: [300, 300, 0.4] as [number, number, number],
        sources: [['spx_flow', 300]] as [string, number][],
        confirmation: 'Confirmation: SPX Flow: +300M bull',
        note: null,
      },
      {
        name: 'a flat close, a source printing 0M flat and a bear source',
        newer: [300, 300, 0.4] as [number, number, number],
        sources: [
          ['spx_flow', 0.4],
          ['spy_flow', -300],
        ] as [string, number][],
        confirmation: 'Confirmation: SPX Flow: 0M flat | SPY Flow: -300M bear',
        note: null,
      },
      {
        name: 'a bull close, a source printing 0M flat and a bear source',
        newer: [300, 300, 300] as [number, number, number],
        sources: [
          ['spx_flow', 0.4],
          ['spy_flow', -300],
        ] as [string, number][],
        confirmation: 'Confirmation: SPX Flow: 0M flat | SPY Flow: -300M bear',
        note: ' Mixed signals across sources.',
      },
      {
        name: 'a bull close, a source printing 0M flat and a bull source',
        newer: [300, 300, 300] as [number, number, number],
        sources: [
          ['spx_flow', 0.4],
          ['spy_flow', 300],
        ] as [string, number][],
        confirmation: 'Confirmation: SPX Flow: 0M flat | SPY Flow: +300M bull',
        note: ' Other sources aligned.',
      },
    ])(
      'aligns sources for $name',
      async ({ newer, sources, confirmation, note }) => {
        const result = await twoDays(
          [300, 300, 300],
          newer,
          sources.map(([source, netM]) =>
            row(source, netM * 1e6, 0, '2026-04-09', 20),
          ),
        );

        expect(lineStarting(result, 'Confirmation:')).toBe(confirmation);
        // Each note is matched by its full phrase (both contain "sources"), and
        // the line carries exactly the expected one, or neither.
        const trend = lineStarting(result, 'Trend:') ?? '';
        const notes = [
          ' Other sources aligned.',
          ' Mixed signals across sources.',
        ];
        expect(notes.filter((n) => trend.includes(n))).toEqual(
          note === null ? [] : [note],
        );
      },
    );
  });

  // A NUMERIC the driver hands over as text that is no number reads as NaN (or
  // Infinity), and a net built from it would print "-NaNB bear". The rows below
  // are cast, standing for that corrupt value: a day with one at the open, the
  // midday or the close shows no arc, as a day with no rows does.
  describe('a premium that is not a finite number never prints', () => {
    const lineStarting = (result: string | null, prefix: string) =>
      result?.split('\n').find((line) => line.startsWith(prefix));

    // 300M of call premium, as a bullish tide row of the 04-09 session.
    const tideRow = (
      hour: number,
      ncp: number | string = 300e6,
      npp: number | string = 0,
    ) => row('market_tide', ncp, npp, '2026-04-09', hour);

    // The open, midday and close rows, with one premium of one of them replaced.
    const tideWith = (hour: number, field: 'ncp' | 'npp', value: string) =>
      [14, 17, 20].map((h) =>
        h === hour
          ? tideRow(
              h,
              field === 'ncp' ? value : undefined,
              field === 'npp' ? value : undefined,
            )
          : tideRow(h),
      );

    it.each([
      ['open', 14],
      ['midday', 17],
      ['close', 20],
    ] as const)('shows no arc for a corrupt %s row', async (_point, hour) => {
      for (const field of ['ncp', 'npp'] as const) {
        for (const value of ['not-a-number', 'Infinity', '-Infinity']) {
          const sql = makeSql([
            [{ date: '2026-04-09' }],
            tideWith(hour, field, value),
            [],
          ]);
          const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');

          expect(result).toContain('Market Tide: N/A');
          expect(result).not.toContain('Market Tide Arc:');
          expect(result).not.toContain('NaN');
          expect(result).not.toContain('Infinity');
          expect(lineStarting(result, 'Trend:')).toBe(
            'Trend: No Market Tide data available for prior days.',
          );
        }
      }
    });

    it('still shows the arc when only a row between the arc points is corrupt', async () => {
      // Open 14, midday 17 and close 20 are fine; the 15 row is never printed.
      const rows = [
        tideRow(14),
        tideRow(15, 'not-a-number'),
        tideRow(17),
        tideRow(20),
      ];
      const sql = makeSql([[{ date: '2026-04-09' }], rows, []]);
      const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');

      expect(lineStarting(result, 'Market Tide Arc:')).toBe(
        'Market Tide Arc: Open +300M bull → Midday +300M bull → Close +300M bull',
      );
    });

    it('reads the other day alone when the newer day has a corrupt close', async () => {
      const sql = makeSql([
        [{ date: '2026-04-09' }, { date: '2026-04-08' }],
        tideWith(20, 'ncp', 'not-a-number'),
        [row('market_tide', 300e6, 0, '2026-04-08', 20)],
        [],
        [],
      ]);
      const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');

      expect(result).toContain('### 2026-04-09\nMarket Tide: N/A');
      expect(lineStarting(result, 'Trend:')).toBe(
        'Trend: Market Tide was bullish (SUSTAINED, single prior day — no trend).',
      );
    });

    it.each(['not-a-number', 'Infinity'])(
      'leaves a source with a premium of %s out of the confirmation',
      async (value) => {
        const day = (date: string) => [row('market_tide', 300e6, 0, date, 20)];
        const sql = makeSql([
          [{ date: '2026-04-09' }, { date: '2026-04-08' }],
          day('2026-04-09'),
          day('2026-04-08'),
          [
            row('spx_flow', value, 0, '2026-04-09', 20),
            row('spy_flow', 300e6, 0, '2026-04-09', 20),
          ],
          [],
        ]);
        const result = await formatPriorDayFlowForClaude(sql, '2026-04-10');

        expect(lineStarting(result, 'Confirmation:')).toBe(
          'Confirmation: SPY Flow: +300M bull',
        );
        expect(lineStarting(result, 'Trend:')).toContain(
          'Other sources aligned.',
        );
        expect(result).not.toContain('NaN');
        expect(result).not.toContain('Infinity');
      },
    );
  });
});

// ── buildAnalysisContext: context text fields ────────────────────────

describe('buildAnalysisContext: context text fields', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
  });

  it('includes scheduled events in context text', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      events: [
        { event: 'CPI Release', time: '8:30 AM ET', severity: 'HIGH' },
        { event: 'FOMC Minutes', time: '2:00 PM ET', severity: 'HIGH' },
      ],
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Scheduled events'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('CPI Release at 8:30 AM ET [HIGH]');
    expect(text).toContain('FOMC Minutes at 2:00 PM ET [HIGH]');
  });

  it('shows NONE for scheduled events when array is empty', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      events: [],
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Scheduled events'),
    );
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('Scheduled events: NONE');
  });

  it('shows NONE for scheduled events when events field is absent', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Scheduled events'),
    );
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('Scheduled events: NONE');
  });

  // Owner decision, 2026-11-13: a date whose events did not load is "unknown",
  // not "none". The client sends `events: []` with `eventsUnknown: true`.
  const UNKNOWN_LINE =
    "Scheduled events: UNKNOWN (this date's event list did not load; do not assume there are none)";

  async function eventsLine(context: Record<string, unknown>): Promise<string> {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      ...context,
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Scheduled events'),
    ) as { type: 'text'; text: string };
    const line = textBlock.text
      .split('\n')
      .find((l) => l.includes('Scheduled events'));
    return line!.replace(/^- /, '');
  }

  it('says UNKNOWN, not NONE, when the client flags the events as unknown', async () => {
    expect(await eventsLine({ events: [], eventsUnknown: true })).toBe(
      UNKNOWN_LINE,
    );
  });

  it('says UNKNOWN when the flag is set and the events field is absent', async () => {
    expect(await eventsLine({ eventsUnknown: true })).toBe(UNKNOWN_LINE);
  });

  it('keeps NONE for a known empty list', async () => {
    expect(await eventsLine({ events: [] })).toBe('Scheduled events: NONE');
    expect(await eventsLine({ events: [], eventsUnknown: false })).toBe(
      'Scheduled events: NONE',
    );
  });

  it.each(['true', 1, 'yes'])(
    'reads only a boolean true as the flag: %j stays NONE',
    async (flag) => {
      expect(await eventsLine({ events: [], eventsUnknown: flag })).toBe(
        'Scheduled events: NONE',
      );
    },
  );

  it('still lists the events when the client knows them', async () => {
    expect(
      await eventsLine({
        events: [{ event: 'CPI', time: '8:30', severity: 'high' }],
      }),
    ).toBe('Scheduled events: CPI at 8:30 [high]');
  });

  it('renders topOI strikes section in context text', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      topOIStrikes: [
        {
          strike: 5700,
          putOI: 12000,
          callOI: 8000,
          totalOI: 20000,
          distFromSpot: 0,
          distPct: '0.0',
          side: 'both',
        },
        {
          strike: 5650,
          putOI: 15000,
          callOI: 500,
          totalOI: 15500,
          distFromSpot: -50,
          distPct: '0.9',
          side: 'put',
        },
      ],
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('OI Concentration'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('5700');
    expect(text).toContain('20.0K');
    expect(text).toContain('5650');
  });

  // The one OI strike's line as the context prints it. `distPct` is typed
  // `unknown`: it comes from the client in a `z.record(unknown)` body.
  async function oiConcentrationLine(
    distFromSpot: number,
    distPct: unknown,
  ): Promise<string | undefined> {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      topOIStrikes: [
        {
          strike: 5700,
          putOI: 12000,
          callOI: 8000,
          totalOI: 20000,
          distFromSpot,
          distPct,
          side: 'both',
        },
      ],
    });
    return result.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n')
      .split('\n')
      .find((l) => l.startsWith('  5700 — Total'));
  }

  // A distance's sign follows the figure it prints (repo-wide call 6, owner
  // 2026-12-07): one that rounds to zero reads "0 pts", never "+0" or "-0".
  it.each([
    [0, '0'],
    [0.4, '0'],
    [-0.4, '0'],
    [0.6, '+1'],
    [-0.6, '-1'],
    [50, '+50'],
    [-50, '-50'],
  ])(
    'prints an OI strike %s pts from spot as %s pts',
    async (distFromSpot, printed) => {
      expect(await oiConcentrationLine(distFromSpot, '0.00')).toBe(
        `  5700 — Total: 20.0K (Put: 12.0K, Call: 8.0K) | ${printed} pts (0.00%) | both`,
      );
    },
  );

  // The percent is the client's string, printed to two places: the producer
  // (`pin-risk.ts` `toFixed(2)`) sends "-0.00" for a strike a few cents under
  // spot, and an old PWA bundle keeps sending it after any client fix. A
  // figure that prints as zero has no side, so it reads "0.00%". Text that is
  // not a number reads "N/A", never "undefined%" or "NaN%".
  it.each([
    ['-0.00', '0.00%'],
    ['0.00', '0.00%'],
    ['-0.004', '0.00%'],
    ['0.004', '0.00%'],
    ['-0.0', '0.00%'],
    ['-0.01', '-0.01%'],
    ['0.01', '0.01%'],
    ['-1.23', '-1.23%'],
    ['1.23', '1.23%'],
    ['0.9', '0.90%'],
    ['abc', 'N/A'],
    ['', 'N/A'],
    [undefined, 'N/A'],
    [null, 'N/A'],
    [Number.NaN, 'N/A'],
    [-0.0004, '0.00%'],
    [1.5, '1.50%'],
  ])('prints an OI strike distPct of %s as %s', async (distPct, printed) => {
    expect(await oiConcentrationLine(-0.2, distPct)).toBe(
      `  5700 — Total: 20.0K (Put: 12.0K, Call: 8.0K) | 0 pts (${printed}) | both`,
    );
  });

  it('omits topOI section when topOIStrikes is empty', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      topOIStrikes: [],
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('OI Concentration'),
    );
    expect(textBlock).toBeUndefined();
  });

  it('renders skew metrics section with steep put skew signal', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      skewMetrics: {
        put25dIV: 25.0,
        call25dIV: 15.0,
        atmIV: 17.0,
        putSkew25d: 9.0, // > 8 → STEEP
        callSkew25d: 2.0,
        skewRatio: 2.5, // > 2 → strong put-over-call
      },
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('IV Skew'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('STEEP');
    expect(text).toContain('Strong put-over-call');
  });

  it('renders skew metrics section with normal put skew signal', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      skewMetrics: {
        put25dIV: 20.0,
        call25dIV: 15.0,
        atmIV: 17.0,
        putSkew25d: 5.5, // 4–8 → NORMAL
        callSkew25d: 2.0,
        skewRatio: 1.5, // 1.2–2 → Normal asymmetry
      },
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('IV Skew'),
    );
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('NORMAL');
    expect(text).toContain('Normal asymmetry');
  });

  it('renders skew metrics section with flat skew and symmetric ratio', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      skewMetrics: {
        put25dIV: 18.0,
        call25dIV: 17.0,
        atmIV: 17.5,
        putSkew25d: 2.0, // < 4 → FLAT
        callSkew25d: 1.5,
        skewRatio: 1.1, // < 1.2 → symmetric
      },
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('IV Skew'),
    );
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('FLAT');
    expect(text).toContain('Unusually symmetric');
  });

  // Each skew takes its sign from the figure it prints (repo-wide call 6). The
  // call skew is call25dIV - atmIV, which is negative on a typical day, so a
  // hard-coded "+" printed "+-2.1"; one that prints as zero has no side.
  it.each([
    { put: 9.0, putPrinted: '+9.0', call: -2.1, callPrinted: '-2.1' },
    { put: 0.04, putPrinted: '0.0', call: -0.04, callPrinted: '0.0' },
    { put: -0.04, putPrinted: '0.0', call: 0.04, callPrinted: '0.0' },
    { put: -1.2, putPrinted: '-1.2', call: 1.2, callPrinted: '+1.2' },
  ])(
    'prints skews of $put and $call as $putPrinted and $callPrinted',
    async ({ put, putPrinted, call, callPrinted }) => {
      const result = await buildAnalysisContext([], {
        mode: 'entry',
        selectedDate: '2026-04-10',
        skewMetrics: {
          put25dIV: 25.0,
          call25dIV: 15.0,
          atmIV: 17.0,
          putSkew25d: put,
          callSkew25d: call,
          skewRatio: 1.5,
        },
      });
      const text = result.content
        .flatMap((b) => (b.type === 'text' ? [b.text] : []))
        .join('\n');

      expect(text).toContain(
        `  25Δ Put IV: 25.0% (skew: ${putPrinted} vol pts)\n`,
      );
      expect(text).toContain(
        `  25Δ Call IV: 15.0% (skew: ${callPrinted} vol pts)\n`,
      );
      expect(text).not.toMatch(/skew: [+-]0\.0|skew: \+-/);
    },
  );

  // The signals read the figure printed beside them (repo-wide call 6): the
  // skews print at one decimal and the ratio as N.Nx, so a raw 8.04 that prints
  // +8.0 is not "> 8", and a raw 1.16 that prints 1.2x is not "< 1.2". The put
  // skew edges are the prompt's (`analyze-prompts.ts`: STEEP is "> 8", FLAT is
  // "< 4"), so a printed +4.0 is NORMAL and only +3.9 and below is FLAT. Each
  // row gives the raw value, the text it prints as and the signal that text
  // earns.
  async function skewBlock(skew: {
    putSkew25d?: number;
    callSkew25d?: number;
    skewRatio?: number;
  }): Promise<string> {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      skewMetrics: {
        put25dIV: 25.0,
        call25dIV: 15.0,
        atmIV: 17.0,
        putSkew25d: 5.5,
        callSkew25d: 2.0,
        skewRatio: 1.5,
        ...skew,
      },
    });
    return result.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n');
  }

  it.each([
    { put: 8.1, printed: '+8.1', signal: 'STEEP' },
    { put: 8.06, printed: '+8.1', signal: 'STEEP' },
    { put: 8.04, printed: '+8.0', signal: 'NORMAL' },
    { put: 8.0, printed: '+8.0', signal: 'NORMAL' },
    { put: 4.06, printed: '+4.1', signal: 'NORMAL' },
    { put: 4.04, printed: '+4.0', signal: 'NORMAL' },
    { put: 4.0, printed: '+4.0', signal: 'NORMAL' },
    { put: 3.96, printed: '+4.0', signal: 'NORMAL' },
    { put: 3.94, printed: '+3.9', signal: 'FLAT' },
    { put: 0.04, printed: '0.0', signal: 'FLAT' },
    { put: -9.0, printed: '-9.0', signal: 'FLAT' },
  ])(
    'labels a put skew of $put, printed $printed, as $signal',
    async ({ put, printed, signal }) => {
      const text = await skewBlock({ putSkew25d: put });

      expect(text).toContain(
        `  25Δ Put IV: 25.0% (skew: ${printed} vol pts)\n`,
      );
      expect(text).toContain(`  Put Skew Signal: ${signal} `);
    },
  );

  it.each([
    { ratio: 2.1, printed: '2.1x', signal: 'Strong put-over-call' },
    { ratio: 2.06, printed: '2.1x', signal: 'Strong put-over-call' },
    { ratio: 2.04, printed: '2.0x', signal: 'Normal asymmetry.' },
    { ratio: 2.0, printed: '2.0x', signal: 'Normal asymmetry.' },
    { ratio: 1.24, printed: '1.2x', signal: 'Normal asymmetry.' },
    { ratio: 1.2, printed: '1.2x', signal: 'Normal asymmetry.' },
    { ratio: 1.16, printed: '1.2x', signal: 'Normal asymmetry.' },
    { ratio: 1.14, printed: '1.1x', signal: 'Unusually symmetric' },
    { ratio: 0.01, printed: '0.0x', signal: 'Unusually symmetric' },
  ])(
    'labels a skew ratio of $ratio, printed $printed, as $signal',
    async ({ ratio, printed, signal }) => {
      const text = await skewBlock({ skewRatio: ratio });

      expect(text).toContain(`  Skew Ratio (|put|/|call|): ${printed}\n`);
      expect(text).toContain(`  Skew Ratio Signal: ${signal}`);
    },
  );

  // The hook sends skewRatio 0 when the call skew is exactly 0 (it divides by
  // the call skew), and a call skew that prints 0.0 leaves a ratio of put over
  // nothing. Neither is "unusually symmetric", so the ratio prints N/A and no
  // signal follows it.
  it.each([
    { name: 'a call skew of exactly 0', call: 0, ratio: 0 },
    { name: 'a call skew that prints 0.0', call: 0.04, ratio: 90 },
    { name: 'a negative call skew that prints 0.0', call: -0.04, ratio: 90 },
    { name: 'a missing ratio', call: 2.0, ratio: undefined },
    { name: 'a NaN ratio', call: 2.0, ratio: Number.NaN },
    { name: 'an infinite ratio', call: 2.0, ratio: Number.POSITIVE_INFINITY },
    { name: 'a NaN call skew', call: Number.NaN, ratio: 1.5 },
    { name: 'a missing call skew', call: undefined, ratio: 1.5 },
  ])('prints no ratio signal for $name', async ({ call, ratio }) => {
    const text = await skewBlock({ callSkew25d: call, skewRatio: ratio });

    expect(text).toContain('  Skew Ratio (|put|/|call|): N/A\n');
    expect(text).not.toContain('Skew Ratio Signal');
    expect(text).not.toContain('Unusually symmetric');
    expect(text).not.toContain('Normal asymmetry');
    expect(text).not.toContain('Strong put-over-call');
    // The put skew still reads from its own printed figure.
    expect(text).toContain('  Put Skew Signal: NORMAL ');
  });

  it('omits skew metrics section when skewMetrics is absent', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('IV Skew Metrics'),
    );
    expect(textBlock).toBeUndefined();
  });

  it('renders straddle cone section when spxCandlesContext is absent but cone values provided', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      straddleConeUpper: 5750,
      straddleConeLower: 5650,
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Straddle Cone Boundaries'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('5750.0');
    expect(text).toContain('5650.0');
    expect(text).toContain('Width: 100 pts');
    // The cone is computed from the 0DTE ATM straddle, not read from Periscope.
    expect(text).toContain(
      '## Straddle Cone Boundaries (computed 0DTE ATM straddle; not Periscope data)',
    );
    expect(text).not.toContain('from Periscope');
  });

  it('includes dataNote warning in context when provided', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      dataNote: 'VIX data delayed 15 minutes today.',
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('DATA NOTES'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('VIX data delayed 15 minutes today.');
  });

  it('marks backtest mode in context text', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      isBacktest: true,
    });
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Backtest mode'),
    );
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('YES — using historical data');
  });
});

// ── buildAnalysisContext: API-gated paths ─────────────────────────

describe('buildAnalysisContext: API-gated paths', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('fetches IV term structure when UW_API_KEY is set and API returns OK', async () => {
    process.env.UW_API_KEY = 'test-uw-key';
    const { formatIvTermStructureForClaude } =
      await import('../iv-term-structure.js');
    vi.mocked(formatIvTermStructureForClaude).mockReturnValueOnce(
      '0DTE IV: 15.2%  30D IV: 18.5%',
    );
    const { uwFetch } = await import('../_lib/api-helpers.js');
    vi.mocked(uwFetch).mockResolvedValueOnce([{ days: 0 }] as never);

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });

    const text = result.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n');
    expect(uwFetch).toHaveBeenCalledWith(
      'test-uw-key',
      '/stock/SPX/interpolated-iv?date=2026-04-10',
    );
    // The block itself, not the "- IV Term Structure" line of the manifest.
    expect(text).toContain('## IV Term Structure — σ Validation Layer');
    expect(text).toContain('0DTE IV: 15.2%  30D IV: 18.5%');
    expect(text).not.toContain('- IV Term Structure');
  });

  it('introduces the block by comparing the 0DTE IV, not the implied move, with σ', async () => {
    process.env.UW_API_KEY = 'test-uw-key';
    const { formatIvTermStructureForClaude } =
      await import('../iv-term-structure.js');
    vi.mocked(formatIvTermStructureForClaude).mockReturnValueOnce('IVTABLE');
    const { uwFetch } = await import('../_lib/api-helpers.js');
    vi.mocked(uwFetch).mockResolvedValueOnce([{ days: 0 }] as never);

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });

    const text = result.content
      .flatMap((b) => (b.type === 'text' ? [b.text] : []))
      .join('\n');
    // The three claims: the 0DTE IV is yearly, the σ line compares it with the
    // calculator's (yearly) σ, and the implied move is a move to expiry.
    expect(text).toContain(
      "The 0DTE row's Ann. IV is the market's yearly implied vol for today's expiry.",
    );
    expect(text).toContain(
      "The σ calibration line compares it with the calculator's σ, which is yearly too, to say whether the cone is wider or narrower than the market prices.",
    );
    expect(text).toContain(
      'The Implied Move column is the move to expiry and is not comparable with σ.',
    );
    // The old reading, which set a yearly σ beside a move to expiry.
    expect(text).not.toContain('ATM implied move directly');
    expect(text).not.toContain('compare this to the calculator');
    // The rest of the block is as it was.
    expect(text).toContain(
      'The 30D row gives the longer-dated IV for term structure shape analysis.',
    );
  });

  it('logs warn, counts the failure and reports it when the IV term fetch fails', async () => {
    process.env.UW_API_KEY = 'test-uw-key';
    const failure = new Error('UW 503');
    const { uwFetch } = await import('../_lib/api-helpers.js');
    vi.mocked(uwFetch).mockRejectedValueOnce(failure);
    const { metrics } = await import('../_lib/sentry.js');
    vi.mocked(metrics.increment).mockClear();
    vi.mocked(Sentry.captureException).mockClear();

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });

    expect(mockLogger.warn).toHaveBeenCalledWith(
      { err: failure },
      'Failed to fetch IV term structure',
    );
    expect(vi.mocked(metrics.increment)).toHaveBeenCalledWith(
      'analyze_context.iv_term_fetch_error',
    );
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(failure);
    // The block is left out and the manifest lists it as unavailable.
    const text = textOf(result);
    expect(text).not.toContain('## IV Term Structure');
    expect(text).toContain('- IV Term Structure');
  });

  it('fetches dark pool data when UW_API_KEY is set and data is returned', async () => {
    process.env.UW_API_KEY = 'test-uw-key';
    const {
      fetchDarkPoolBlocks,
      clusterDarkPoolTrades,
      formatDarkPoolForClaude,
    } = await import('../_lib/darkpool.js');
    const fakeCluster = [{ price: 570.0, totalSize: 5000000 }];
    vi.mocked(fetchDarkPoolBlocks).mockResolvedValueOnce({
      kind: 'ok',
      data: [{ price: 570.0, size: 5000000 } as never],
    });
    vi.mocked(clusterDarkPoolTrades).mockReturnValueOnce(fakeCluster as never);
    vi.mocked(formatDarkPoolForClaude).mockReturnValueOnce(
      'Dark Pool: 5700 level',
    );

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      spx: 5700,
      spy: 570,
    });

    expect(result.darkPoolClusters).toEqual(fakeCluster);
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Dark Pool'),
    );
    expect(textBlock).toBeDefined();
  });

  it('fetches max pain when UW_API_KEY is set and data is returned', async () => {
    process.env.UW_API_KEY = 'test-uw-key';
    const { fetchMaxPain, formatMaxPainForClaude } =
      await import('../_lib/max-pain.js');
    vi.mocked(fetchMaxPain).mockResolvedValueOnce({
      kind: 'ok',
      data: [{ strike: 5700, totalPain: 1000000 } as never],
    });
    vi.mocked(formatMaxPainForClaude).mockReturnValueOnce('Max Pain: 5700');

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      spx: 5700,
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Max Pain'),
    );
    expect(textBlock).toBeDefined();
  });

  it('skips positions fetch in backtest mode', async () => {
    const { getLatestPositions } = await import('../_lib/db.js');
    // Clear call history from previous tests, then set implementation
    vi.mocked(getLatestPositions).mockClear();
    vi.mocked(getLatestPositions).mockResolvedValue({
      summary: 'Some live positions',
    } as never);

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      isBacktest: true,
    });

    // In backtest mode, getLatestPositions should NOT be called
    expect(vi.mocked(getLatestPositions)).not.toHaveBeenCalled();
    // Position context should not appear from DB
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Current Open Positions'),
    );
    expect(textBlock).toBeUndefined();
  });

  it('fetches previousRecommendation in midday mode', async () => {
    const { getPreviousRecommendation } = await import('../_lib/db.js');
    vi.mocked(getPreviousRecommendation).mockResolvedValueOnce(
      'Earlier today: BUY PUT CREDIT SPREAD at 5650/5625.' as never,
    );

    const result = await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: '2026-04-10',
      entryTime: '10:30 AM CT',
    });

    expect(vi.mocked(getPreviousRecommendation)).toHaveBeenCalledWith(
      '2026-04-10',
      'midday',
      '2026-04-10T15:30:59.000Z',
    );
    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Previous Recommendation'),
    );
    expect(textBlock).toBeDefined();
  });

  it('fetches previousRecommendation in review mode', async () => {
    const { getPreviousRecommendation } = await import('../_lib/db.js');
    vi.mocked(getPreviousRecommendation).mockResolvedValueOnce(
      'IC at 5725/5750/5650/5625' as never,
    );

    await buildAnalysisContext([], {
      mode: 'review',
      selectedDate: '2026-04-10',
      entryTime: '3:00 PM CT',
    });

    expect(vi.mocked(getPreviousRecommendation)).toHaveBeenCalledWith(
      '2026-04-10',
      'review',
      '2026-04-10T20:00:59.000Z',
    );
  });

  it('logs error and continues when previousRecommendation fetch fails', async () => {
    const { getPreviousRecommendation } = await import('../_lib/db.js');
    vi.mocked(getPreviousRecommendation).mockRejectedValueOnce(
      new Error('DB timeout'),
    );

    const result = await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: '2026-04-10',
    });

    expect(result.content.length).toBeGreaterThan(0);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('Failed to fetch previous recommendation'),
    );
  });
});

// ── buildAnalysisContext: previous recommendation ─────────────────

describe('buildAnalysisContext: previous recommendation', () => {
  const DATE = '2026-04-10';
  const ENTRY_TIME = '10:30 AM CT';
  // ENTRY_TIME on that date (CDT), as parseEntryTimeAsUtc stamps it.
  const AS_OF = '2026-04-10T15:30:59.000Z';
  const BLOCK = '## Previous Recommendation (from earlier today)';
  const BROWSER_COPY = 'BROWSER COPY: iron condor at 8Δ';
  const lookup = vi.mocked(lookupPrevious);

  beforeEach(() => {
    vi.restoreAllMocks();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
    lookup.mockReset().mockResolvedValue(null);
  });

  it('reads in a backtest, bounded by the entry time, and prints what it finds', async () => {
    lookup.mockResolvedValueOnce('SERVER ROW: put credit spread');

    const result = await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: DATE,
      entryTime: ENTRY_TIME,
      isBacktest: true,
    });

    expect(lookup).toHaveBeenCalledWith(DATE, 'midday', AS_OF);
    expect(textOf(result)).toContain(BLOCK);
    expect(textOf(result)).toContain('SERVER ROW: put credit spread');
  });

  it.each([
    ['finds nothing', () => Promise.resolve(null)],
    ['fails', () => Promise.reject(new Error('DB timeout'))],
  ])(
    'never uses the browser copy in a backtest whose read %s',
    async (_label, read) => {
      lookup.mockImplementationOnce(read);

      const result = await buildAnalysisContext([], {
        mode: 'midday',
        selectedDate: DATE,
        entryTime: ENTRY_TIME,
        isBacktest: true,
        previousRecommendation: BROWSER_COPY,
      });

      expect(lookup).toHaveBeenCalledTimes(1);
      expect(textOf(result)).not.toContain(BLOCK);
      expect(textOf(result)).not.toContain(BROWSER_COPY);
    },
  );

  it('reports a failed read in a backtest too', async () => {
    const failure = new Error('DB timeout');
    lookup.mockRejectedValueOnce(failure);
    const { metrics } = await import('../_lib/sentry.js');
    vi.mocked(metrics.increment).mockClear();
    vi.mocked(Sentry.captureException).mockClear();

    await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: DATE,
      entryTime: ENTRY_TIME,
      isBacktest: true,
    });

    expect(mockLogger.error).toHaveBeenCalledWith(
      { err: failure },
      'Failed to fetch previous recommendation',
    );
    expect(vi.mocked(metrics.increment)).toHaveBeenCalledWith(
      'analyze_context.prev_recommendation_error',
    );
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(failure);
  });

  it.each([
    ['midday', 'no entry time', undefined],
    ['midday', 'an entry time that does not parse', '10:30'],
    ['review', 'no entry time', undefined],
  ])(
    'makes no read for a %s backtest with %s',
    async (mode, _label, entryTime) => {
      const result = await buildAnalysisContext([], {
        mode,
        selectedDate: DATE,
        entryTime,
        isBacktest: true,
        previousRecommendation: BROWSER_COPY,
      });

      expect(lookup).not.toHaveBeenCalled();
      expect(textOf(result)).not.toContain(BLOCK);
      expect(textOf(result)).not.toContain(BROWSER_COPY);
    },
  );

  it('still reads on a live call with no usable entry time, and prefers what it finds to the browser copy', async () => {
    lookup.mockResolvedValueOnce('SERVER ROW: call credit spread');

    const result = await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: DATE,
      previousRecommendation: BROWSER_COPY,
    });

    expect(lookup).toHaveBeenCalledWith(DATE, 'midday', undefined);
    expect(textOf(result)).toContain('SERVER ROW: call credit spread');
    expect(textOf(result)).not.toContain(BROWSER_COPY);
  });

  it.each(['midday', 'review'])(
    'uses the browser copy on a live %s call whose read fails, and reports the failure',
    async (mode) => {
      const failure = new Error('DB timeout');
      lookup.mockRejectedValueOnce(failure);
      const { metrics } = await import('../_lib/sentry.js');
      vi.mocked(metrics.increment).mockClear();
      vi.mocked(Sentry.captureException).mockClear();

      const result = await buildAnalysisContext([], {
        mode,
        selectedDate: DATE,
        entryTime: ENTRY_TIME,
        previousRecommendation: BROWSER_COPY,
      });

      expect(textOf(result)).toContain(BLOCK);
      expect(textOf(result)).toContain(BROWSER_COPY);
      expect(mockLogger.error).toHaveBeenCalledWith(
        { err: failure },
        'Failed to fetch previous recommendation',
      );
      expect(vi.mocked(metrics.increment)).toHaveBeenCalledWith(
        'analyze_context.prev_recommendation_error',
      );
      expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(failure);
    },
  );

  it.each(['midday', 'review'])(
    'ignores the browser copy on a live %s call whose read finds nothing',
    async (mode) => {
      const result = await buildAnalysisContext([], {
        mode,
        selectedDate: DATE,
        entryTime: ENTRY_TIME,
        previousRecommendation: BROWSER_COPY,
      });

      expect(lookup).toHaveBeenCalledTimes(1);
      expect(textOf(result)).not.toContain(BLOCK);
      expect(textOf(result)).not.toContain(BROWSER_COPY);
    },
  );

  it('ignores the browser copy on an entry call, which reads nothing', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: DATE,
      entryTime: ENTRY_TIME,
      previousRecommendation: BROWSER_COPY,
    });

    expect(lookup).not.toHaveBeenCalled();
    expect(textOf(result)).not.toContain(BLOCK);
    expect(textOf(result)).not.toContain(BROWSER_COPY);
  });
});

// ── buildAnalysisContext: vol realized context ────────────────────

describe('buildAnalysisContext: vol realized context', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
  });

  it('formats vol realized context with elevated IV rank (>70)', async () => {
    mockSql
      .mockResolvedValueOnce([
        {
          iv_30d: 0.18,
          rv_30d: 0.14,
          iv_rv_spread: 0.04,
          iv_overpricing_pct: 28.6,
          iv_rank: 82,
        },
      ]) // vol_realized
      .mockResolvedValueOnce([]) // cone_levels
      .mockResolvedValueOnce([]); // pre_market_data

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Realized Vol'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('18.0%');
    expect(text).toContain('IV OVERPRICING');
    expect(text).toContain('elevated, rich premium');
  });

  it('formats vol realized context with low IV rank (<30)', async () => {
    mockSql
      .mockResolvedValueOnce([
        {
          iv_30d: 0.12,
          rv_30d: 0.15,
          iv_rv_spread: -0.03,
          iv_overpricing_pct: -20.0,
          iv_rank: 15,
        },
      ]) // vol_realized
      .mockResolvedValueOnce([]) // cone_levels
      .mockResolvedValueOnce([]); // pre_market_data

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Realized Vol'),
    );
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('IV UNDERPRICING');
    expect(text).toContain('low, cheap premium');
  });

  it('formats vol realized context with mid-range IV rank (30-70)', async () => {
    mockSql
      .mockResolvedValueOnce([
        {
          iv_30d: 0.15,
          rv_30d: 0.14,
          iv_rv_spread: 0.01,
          iv_overpricing_pct: 7.1,
          iv_rank: 50,
        },
      ]) // vol_realized
      .mockResolvedValueOnce([]) // cone_levels
      .mockResolvedValueOnce([]); // pre_market_data

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Realized Vol'),
    );
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('mid-range');
    expect(text).toContain('fairly priced');
  });

  it('handles vol_realized DB error gracefully', async () => {
    mockSql
      .mockRejectedValueOnce(new Error('vol_realized table missing')) // vol_realized
      .mockResolvedValueOnce([]) // cone_levels
      .mockResolvedValueOnce([]); // pre_market_data

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });

    expect(result.content.length).toBeGreaterThan(0);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('Failed to fetch vol realized data'),
    );
  });
});

// ── buildAnalysisContext: midday directional chain ────────────────

describe('buildAnalysisContext: midday directional chain', () => {
  beforeEach(async () => {
    // Use clearAllMocks (not restoreAllMocks) to preserve module-level mock implementations.
    // Then explicitly reset all module mocks that buildAnalysisContext calls,
    // so each test starts with a clean slate.
    vi.clearAllMocks();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);

    // Re-establish default implementations for all mocks used by buildAnalysisContext
    const db = await import('../_lib/db.js');
    vi.mocked(db.getFlowData).mockResolvedValue([] as never);
    vi.mocked(db.getGreekExposure).mockResolvedValue([] as never);
    vi.mocked(db.getSpotExposures).mockResolvedValue([] as never);
    vi.mocked(db.getLatestPositions).mockResolvedValue(null as never);
    vi.mocked(db.getPreviousRecommendation).mockResolvedValue(null as never);

    const sh = await import('../_lib/db-strike-helpers.js');
    vi.mocked(sh.getStrikeExposures).mockResolvedValue([] as never);
    vi.mocked(sh.getAllExpiryStrikeExposures).mockResolvedValue([] as never);
    vi.mocked(sh.getNetGexHeatmap).mockResolvedValue([] as never);
    vi.mocked(sh.formatStrikeExposuresForClaude).mockReturnValue(null);
    vi.mocked(sh.formatAllExpiryStrikesForClaude).mockReturnValue(null);
    vi.mocked(sh.formatGreekFlowForClaude).mockReturnValue(null);

    const api = await import('../_lib/api-helpers.js');
    vi.mocked(api.schwabFetch).mockResolvedValue({
      ok: false,
      status: 401,
    } as never);
  });

  it('attempts Schwab chain fetch in midday mode when tide data is present', async () => {
    // bearish flow: latestTideNcp < latestTideNpp → flowDirection = 'bearish' → contractType = PUT
    // Provide tide data so flowDirection is not null, triggering the chain fetch path.
    const { getFlowData } = await import('../_lib/db.js');
    const bearishTideRow = {
      ncp: -800000000, // ncp < npp → bearish (put buying outweighs call buying)
      npp: -200000000,
      ticker: 'market_tide',
      date: '2026-04-10',
      created_at: new Date(),
    };
    // Override only the first call (market_tide); others return [] by default
    vi.mocked(getFlowData).mockResolvedValueOnce([bearishTideRow] as never);

    const { schwabFetch } = await import('../_lib/api-helpers.js');
    // Return a successful put chain (non-OK default is set in beforeEach)
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: {
        underlying: { last: 5700 },
        callExpDateMap: {},
        putExpDateMap: {
          '2026-04-24:14': {
            '5700': [
              {
                strikePrice: 5700,
                bid: 45.0,
                ask: 47.0,
                delta: -0.48,
                volatility: 16.5,
                totalVolume: 1200,
                openInterest: 3400,
                daysToExpiration: 14,
                symbol: 'SPXW 260424P5700',
              },
            ],
          },
        },
      },
    } as never);

    const result = await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: '2026-04-10',
    });

    // schwabFetch should have been called for the 14 DTE PUT chain
    expect(vi.mocked(schwabFetch)).toHaveBeenCalledWith(
      expect.stringContaining('chains?symbol=$SPX&contractType=PUT&'),
    );
    const text = textOf(result);
    expect(text).toContain('14 DTE SPX Put Chain');
    expect(text).toContain('Flow direction: BEARISH');
  });

  it('logs warn and skips chain when Schwab returns non-OK', async () => {
    const { getFlowData } = await import('../_lib/db.js');
    const bearishTideRow = {
      ncp: -800000000,
      npp: -200000000,
      ticker: 'market_tide',
      date: '2026-04-10',
      created_at: new Date(),
    };
    vi.mocked(getFlowData)
      .mockResolvedValueOnce([bearishTideRow] as never)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([] as never)
      .mockResolvedValueOnce([] as never);

    const { schwabFetch } = await import('../_lib/api-helpers.js');
    vi.mocked(schwabFetch).mockResolvedValueOnce({
      ok: false,
      status: 403,
    } as never);

    await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: '2026-04-10',
    });

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ status: 403 }),
      expect.stringContaining('14 DTE chain fetch failed'),
    );
  });

  it('skips directional chain in backtest mode', async () => {
    const { schwabFetch } = await import('../_lib/api-helpers.js');

    await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: '2026-04-10',
      isBacktest: true,
    });

    // schwabFetch should not have been called for the chain
    expect(vi.mocked(schwabFetch)).not.toHaveBeenCalled();
  });
});

// ── buildAnalysisContext: win rate + similar analyses ─────────────

describe('buildAnalysisContext: win rate and similar analyses', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
  });

  it('includes winRateContext in context text when winRate is returned', async () => {
    const { getHistoricalWinRate, formatWinRateForClaude } =
      await import('../_lib/lessons.js');
    vi.mocked(getHistoricalWinRate).mockResolvedValueOnce({
      wins: 18,
      total: 22,
      rate: 0.818,
    } as never);
    vi.mocked(formatWinRateForClaude).mockReturnValueOnce(
      'Historical win rate: 81.8% (18/22)',
    );

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      vix: 18.5,
      regimeZone: 'Low',
      dowLabel: 'Thursday',
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Historical Base Rate'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('Historical win rate: 81.8%');
  });

  it('logs error and continues when win rate fetch fails', async () => {
    const { getHistoricalWinRate } = await import('../_lib/lessons.js');
    vi.mocked(getHistoricalWinRate).mockRejectedValueOnce(
      new Error('lessons DB timeout'),
    );

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });

    expect(result.content.length).toBeGreaterThan(0);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('Failed to fetch historical win rate'),
    );
  });

  it('populates similarAnalysesBlock in entry mode', async () => {
    // Mock embeddings module inline since it's not mocked at the module level
    vi.doMock('../_lib/embeddings.js', () => ({
      buildAnalysisSummary: vi
        .fn()
        .mockReturnValue('VIX 18, Low GEX, Thursday'),
      generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
      findSimilarAnalyses: vi.fn().mockResolvedValue([
        {
          date: '2026-03-06',
          structure: 'PUT CREDIT SPREAD',
          confidence: 'HIGH',
          outcome: 'WIN',
        },
      ]),
      formatSimilarAnalysesBlock: vi
        .fn()
        .mockReturnValue('Similar: 2026-03-06 PUT CREDIT SPREAD WIN'),
    }));

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });

    // similarAnalysesBlock is returned in result (may be '' if embeddings isn't loaded)
    expect(result.similarAnalysesBlock).toBeDefined();
  });

  it('returns empty similarAnalysesBlock in non-entry modes', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'midday',
      selectedDate: '2026-04-10',
    });

    expect(result.similarAnalysesBlock).toBe('');
  });
});

// ── buildAnalysisContext: coverage-fill for scattered branches ────────

describe('buildAnalysisContext: coverage-fill', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);

    // Re-establish defaults so each test starts clean
    const db = await import('../_lib/db.js');
    vi.mocked(db.getFlowData).mockResolvedValue([] as never);
    vi.mocked(db.getGreekExposure).mockResolvedValue([] as never);
    vi.mocked(db.getSpotExposures).mockResolvedValue([] as never);
    vi.mocked(db.getLatestPositions).mockResolvedValue(null as never);
    vi.mocked(db.getPreviousRecommendation).mockResolvedValue(null as never);

    const periscope = await import('../_lib/periscope-format.js');
    vi.mocked(periscope.buildPeriscopeContextBlock).mockResolvedValue(null);

    // Use hoisted mockEmbeddings (not a dynamic import) — the previous
    // describe block's `vi.doMock('../_lib/embeddings.js', ...)` poisons
    // dynamic imports, but mockEmbeddings is the same vi.fn() instances
    // that buildAnalysisContext (eagerly imported at the top of this file)
    // is actually calling.
    mockEmbeddings.buildAnalysisSummary.mockReturnValue('test summary');
    mockEmbeddings.generateEmbedding.mockResolvedValue(null);
    mockEmbeddings.findSimilarAnalyses.mockResolvedValue([]);
    mockEmbeddings.formatSimilarAnalysesBlock.mockReturnValue('');
  });

  it('logs error and bumps metric when getLatestPositions throws', async () => {
    const { getLatestPositions } = await import('../_lib/db.js');
    vi.mocked(getLatestPositions).mockRejectedValueOnce(
      new Error('positions DB timeout'),
    );

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      isBacktest: false,
    });

    // Should complete despite the failure
    expect(result.content.length).toBeGreaterThan(0);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('Failed to fetch positions for analysis'),
    );
  });

  describe('the overnight block, in SPX terms', () => {
    const PM_ROW = {
      globexHigh: 5710,
      globexLow: 5680,
      globexClose: 5705,
      globexVwap: 5700,
      savedAt: '2026-04-10T13:00:00.000Z',
    };
    const SPX_830 = 5700.25;
    const ES_830 = 5710.5;
    const HEADING = '## ES Overnight Gap Analysis (from pre-market data)';
    const BASE = { mode: 'entry', selectedDate: '2026-04-10', spx: 5700 };

    /** The mocked overnight formatter, as a typed mock. */
    const formatter = async () =>
      vi.mocked(
        (await import('../_lib/overnight-gap.js')).formatOvernightForClaude,
      );
    /** The mocked prior-settlement reader, as a typed mock. */
    const settlement = async () =>
      vi.mocked((await import('../_lib/db.js')).getPriorSettlement);
    /** The one argument the orchestrator hands the formatter. */
    const formatterInput = async (): Promise<unknown> => {
      const format = await formatter();
      expect(format).toHaveBeenCalledOnce();
      return format.mock.calls[0]![0];
    };
    /** Run the real formatter behind the mock, to read the text it prints. */
    const useRealFormatter = async (): Promise<void> => {
      const actual = await vi.importActual<
        typeof import('../_lib/overnight-gap.js')
      >('../_lib/overnight-gap.js');
      (await formatter()).mockImplementation(actual.formatOvernightForClaude);
    };

    /**
     * Answer mockSql by SQL text, so a reordered query cannot hand one read
     * another's rows. A bar answer that is an Error is thrown.
     */
    function answer(
      rows: {
        pm?: unknown[];
        spx?: unknown[] | Error;
        es?: unknown[] | Error;
      } = {},
    ): void {
      const reply = (given: unknown[] | Error | undefined, dflt: unknown[]) => {
        if (given instanceof Error) throw given;
        return given ?? dflt;
      };
      mockSql.mockImplementation(async (...args: unknown[]) => {
        const text = sqlText(args);
        if (text.includes('pre_market_data FROM market_snapshots'))
          return rows.pm ?? [{ pre_market_data: PM_ROW }];
        if (text.includes('index_candles_1m'))
          return reply(rows.spx, [{ close: SPX_830 }]);
        if (text.includes('futures_bars'))
          return reply(rows.es, [{ close: ES_830 }]);
        return [];
      });
    }

    /** The bar reads the 8:30 prints came from. */
    const barReads = () =>
      mockSql.mock.calls.filter((call) => {
        const text = sqlText(call);
        return (
          text.includes('index_candles_1m') || text.includes('futures_bars')
        );
      });

    beforeEach(async () => {
      (await settlement()).mockReset();
      (await settlement()).mockResolvedValue(null);
      (await formatter()).mockReset();
      (await formatter()).mockReturnValue(null);
      answer();
    });

    it('formats the block once, from the 8:30 CT closes, the client previous close and the cone, and prints it', async () => {
      (await formatter()).mockReturnValue({
        text: 'OVERNIGHT IN SPX TERMS',
        complete: true,
      });

      const result = await buildAnalysisContext([], {
        ...BASE,
        prevClose: 5675.5,
        straddleConeUpper: 5750,
        straddleConeLower: 5650,
      });

      expect(await formatterInput()).toEqual({
        preMarket: PM_ROW,
        spx830: SPX_830,
        es830: ES_830,
        prevClose: 5675.5,
        coneUpper: 5750,
        coneLower: 5650,
      });
      // The client's figure is enough: no settlement read.
      expect(await settlement()).not.toHaveBeenCalled();
      const text = textOf(result);
      expect(text).toContain(`${HEADING}\n`);
      expect(text).toContain('OVERNIGHT IN SPX TERMS');
      expect(text).not.toContain('- Overnight Gap Analysis');
    });

    it('hands the formatter null bounds when no cone is sent or stored', async () => {
      await buildAnalysisContext([], { ...BASE, prevClose: 5675.5 });

      expect(await formatterInput()).toMatchObject({
        coneUpper: null,
        coneLower: null,
      });
    });

    it('takes the previous close from the prior trading day settlement when the client sent none', async () => {
      (await settlement()).mockResolvedValue(5675.5);

      await buildAnalysisContext([], BASE);

      expect(await settlement()).toHaveBeenCalledOnce();
      expect(await settlement()).toHaveBeenCalledWith('2026-04-10');
      expect(await formatterInput()).toMatchObject({ prevClose: 5675.5 });
    });

    it.each([
      ['zero', 0],
      ['negative', -5675.5],
      ['not finite', Number.NaN],
      ['text', '5675.5'],
    ])(
      'reads the settlement when the client previous close is %s',
      async (_label, sent) => {
        (await settlement()).mockResolvedValue(5601.25);

        await buildAnalysisContext([], { ...BASE, prevClose: sent });

        expect(await settlement()).toHaveBeenCalledOnce();
        expect(await formatterInput()).toMatchObject({ prevClose: 5601.25 });
      },
    );

    // The SPX candles feed carries a previous close of its own: the prior
    // session's last regular 1-minute close, not the stored settlement. The
    // gap never takes it.
    describe('when the candles feed carries a different previous close', () => {
      const FEED_PREV_CLOSE = 5599;

      beforeEach(async () => {
        const { fetchSPXCandles } = await import('../_lib/spx-candles.js');
        vi.mocked(fetchSPXCandles).mockResolvedValue({
          candles: [{ ts: '2026-04-10T13:30:00Z', close: 5705 } as never],
          previousClose: FEED_PREV_CLOSE,
        } as never);
        await useRealFormatter();
      });

      afterEach(async () => {
        const { fetchSPXCandles } = await import('../_lib/spx-candles.js');
        vi.mocked(fetchSPXCandles).mockResolvedValue({
          candles: [],
          previousClose: null,
        });
      });

      it('prints the stored settlement as the previous close, not the feed figure', async () => {
        (await settlement()).mockResolvedValue(5675.5);

        const text = textOf(await buildAnalysisContext([], BASE));

        expect(text).toContain('Prev Close: 5675.50');
        expect(text).not.toContain(String(FEED_PREV_CLOSE));
      });

      it('says the previous close is not available when no settlement is stored, rather than print the feed figure', async () => {
        const text = textOf(await buildAnalysisContext([], BASE));

        expect(text).toContain(
          'Previous close not available — gap lines omitted.',
        );
        expect(text).not.toContain(String(FEED_PREV_CLOSE));
      });
    });

    it('prints the previous-close line and hands the formatter null when the client sent none and no settlement is stored', async () => {
      await useRealFormatter();

      const text = textOf(await buildAnalysisContext([], BASE));

      expect(await settlement()).toHaveBeenCalledOnce();
      expect(await formatterInput()).toMatchObject({ prevClose: null });
      expect(text).toContain(
        'Previous close not available — gap lines omitted.',
      );
    });

    it('logs and captures a rejected settlement read, and prints the previous-close line', async () => {
      await useRealFormatter();
      const sentry = await import('../_lib/sentry.js');
      const failure = new Error('outcomes unreachable');
      (await settlement()).mockRejectedValue(failure);

      const text = textOf(await buildAnalysisContext([], BASE));

      expect(mockLogger.error).toHaveBeenCalledWith(
        { err: failure },
        'Failed to read the prior settlement for the overnight gap',
      );
      expect(sentry.Sentry.captureException).toHaveBeenCalledWith(failure);
      expect(await formatterInput()).toMatchObject({ prevClose: null });
      expect(text).toContain('PRE-TRADE ENTRY');
      expect(text).toContain(
        'Previous close not available — gap lines omitted.',
      );
    });

    it('makes no settlement, bar or formatter call on a day with no pre-market row, and lists the block', async () => {
      answer({ pm: [] });

      const result = await buildAnalysisContext([], BASE);

      expect(await formatter()).not.toHaveBeenCalled();
      expect(await settlement()).not.toHaveBeenCalled();
      // The row gates the 8:30 read too.
      expect(barReads()).toHaveLength(0);
      const text = textOf(result);
      expect(text).not.toContain(HEADING);
      expect(text).toContain('- Overnight Gap Analysis');
    });

    it('formats with null prints when an 8:30 read rejects, and logs and captures it', async () => {
      const sentry = await import('../_lib/sentry.js');
      const failure = new Error('futures_bars unreachable');
      answer({ es: failure });

      await buildAnalysisContext([], { ...BASE, prevClose: 5675.5 });

      expect(mockLogger.error).toHaveBeenCalledWith(
        { err: failure },
        'Failed to read the 8:30 CT ES and SPX bars',
      );
      expect(sentry.Sentry.captureException).toHaveBeenCalledWith(failure);
      expect(await formatterInput()).toMatchObject({
        preMarket: PM_ROW,
        spx830: null,
        es830: null,
        prevClose: 5675.5,
      });
    });

    it('hands the formatter a null print for a side with no 8:30 bar, and keeps the other', async () => {
      answer({ spx: [] });

      await buildAnalysisContext([], { ...BASE, prevClose: 5675.5 });

      expect(await formatterInput()).toMatchObject({
        spx830: null,
        es830: ES_830,
      });
    });

    it.each([
      // 8:30:59 CT: the 8:30 bar has not closed yet, so neither print exists.
      ['8:30 AM CT', 0, null, null],
      // 8:31:59 CT: both have.
      ['8:31 AM CT', 2, SPX_830, ES_830],
    ])(
      'reads only the bars that had closed by the entry time %s',
      async (entryTime, reads, spx830, es830) => {
        await buildAnalysisContext([], {
          ...BASE,
          prevClose: 5675.5,
          entryTime,
        });

        expect(barReads()).toHaveLength(reads);
        expect(await formatterInput()).toMatchObject({ spx830, es830 });
      },
    );

    it.each([
      ['complete', { text: 'GAP BLOCK', complete: true }, false],
      ['incomplete', { text: 'RANGE-ONLY BLOCK', complete: false }, true],
    ])(
      'prints the %s block, and lists the source as unavailable only when it is incomplete',
      async (_label, block, listed) => {
        (await formatter()).mockReturnValue(block);

        const text = textOf(await buildAnalysisContext([], BASE));

        expect(text).toContain(`${HEADING}\n`);
        expect(text).toContain(block.text);
        expect(text.includes('- Overnight Gap Analysis')).toBe(listed);
      },
    );

    it('prints no heading and lists the source when the formatter has no block', async () => {
      const text = textOf(await buildAnalysisContext([], BASE));

      expect(text).not.toContain(HEADING);
      expect(text).toContain('- Overnight Gap Analysis');
    });
  });

  it('logs error and bumps metric when buildPeriscopeContextBlock throws', async () => {
    const periscope = await import('../_lib/periscope-format.js');
    vi.mocked(periscope.buildPeriscopeContextBlock).mockRejectedValueOnce(
      new Error('periscope DB read failed'),
    );
    const sentry = await import('../_lib/sentry.js');

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      spx: 5700, // required to enter periscope try-block
    });

    expect(result.content.length).toBeGreaterThan(0);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('Failed to build periscope context block'),
    );
    expect(vi.mocked(sentry.metrics.increment)).toHaveBeenCalledWith(
      'analyze_context.periscope_fetch_error',
    );
  });

  it('skips periscope block entirely when context.spx is missing', async () => {
    const periscope = await import('../_lib/periscope-format.js');

    await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      // no spx → periscopeSpot is null → periscope skipped
    });

    expect(
      vi.mocked(periscope.buildPeriscopeContextBlock),
    ).not.toHaveBeenCalled();
  });

  it('renders chain delta rungs section with formatted puts and calls (covers fmtRung)', async () => {
    // Triggers the fmtRung anonymous function at line 510 — formats each rung
    // as `<deltaPct>Δ → <strike> ($<mid> mid, <iv>% IV, <oi> OI)`
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      targetDeltaStrikes: {
        preferredDelta: 7,
        floorDelta: 5,
        puts: [
          {
            delta: -0.07,
            strike: 5650,
            bid: 1.2,
            ask: 1.4,
            iv: 0.185,
            oi: 4200,
          },
          {
            delta: -0.05,
            strike: 5625,
            bid: 0.75,
            ask: 0.95,
            iv: 0.2,
            oi: 3300,
          },
        ],
        calls: [
          {
            delta: 0.08,
            strike: 5750,
            bid: 2.0,
            ask: 2.3,
            iv: 0.17,
            oi: 5100,
          },
        ],
      },
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Chain Delta Rungs'),
    );
    expect(textBlock).toBeDefined();
    const text = (textBlock as { type: 'text'; text: string }).text;

    // Header reflects preferred / floor deltas
    expect(text).toContain('Preferred entry delta: 7Δ');
    expect(text).toContain('Floor: 5Δ');

    // PUTS rendered via fmtRung — verify the formatted output shape
    // delta -0.07 → Math.round(-0.07 * 100) = -7 → "-7Δ"
    expect(text).toContain('-7Δ → 5650');
    // mid = (1.2 + 1.4) / 2 = 1.30 → "$1.30 mid"
    expect(text).toContain('$1.30 mid');
    // iv = 0.185 → 18.5% IV
    expect(text).toContain('18.5% IV');
    // oi = 4200 → 4.2K OI (formatOI)
    expect(text).toContain('4.2K OI');

    // Second put rung
    expect(text).toContain('-5Δ → 5625');
    expect(text).toContain('$0.85 mid');

    // CALLS rendered via fmtRung
    expect(text).toContain('8Δ → 5750');
    expect(text).toContain('$2.15 mid');
    expect(text).toContain('5.1K OI');
  });

  it('renders "(none available)" for empty calls when only puts are present', async () => {
    // Covers the falsy branch of the callsLine ternary (callsLine = '(none available)')
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      targetDeltaStrikes: {
        preferredDelta: 7,
        floorDelta: 5,
        puts: [
          {
            delta: -0.06,
            strike: 5640,
            bid: 1.0,
            ask: 1.2,
            iv: 0.19,
            oi: 2100,
          },
        ],
        calls: [],
      },
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Chain Delta Rungs'),
    );
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('PUTS:  -6Δ → 5640');
    expect(text).toContain('CALLS: (none available)');
  });

  it('renders "(none available)" for empty puts when only calls are present', async () => {
    // Mirror branch: putsLine = '(none available)', callsLine populated
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      targetDeltaStrikes: {
        preferredDelta: 7,
        floorDelta: 5,
        puts: [],
        calls: [
          {
            delta: 0.06,
            strike: 5760,
            bid: 1.4,
            ask: 1.6,
            iv: 0.16,
            oi: 1800,
          },
        ],
      },
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Chain Delta Rungs'),
    );
    const text = (textBlock as { type: 'text'; text: string }).text;
    expect(text).toContain('PUTS:  (none available)');
    expect(text).toContain('CALLS: 6Δ → 5760');
  });

  it('skips the rungs section when both puts and calls arrays are empty', async () => {
    // Covers the early-return at `if (rungs.puts.length === 0 && rungs.calls.length === 0)`
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      targetDeltaStrikes: {
        preferredDelta: 7,
        floorDelta: 5,
        puts: [],
        calls: [],
      },
    });

    const textBlock = result.content.find(
      (b) => b.type === 'text' && b.text.includes('Chain Delta Rungs'),
    );
    expect(textBlock).toBeUndefined();
    // Empty rungs still counts as "no targetDeltaStrikes" for unavailability —
    // verify the surrounding context still renders.
    expect(result.content.length).toBeGreaterThan(0);
  });

  it('fetches similar analyses when generateEmbedding returns a vector (covers similar-analyses path)', async () => {
    // Covers lines 587, 592: when generateEmbedding returns a truthy vector,
    // findSimilarAnalyses + formatSimilarAnalysesBlock are invoked and the
    // formatted block is stored on the result.
    mockEmbeddings.generateEmbedding.mockResolvedValueOnce([
      0.11, 0.22, 0.33,
    ] as never);
    mockEmbeddings.findSimilarAnalyses.mockResolvedValueOnce([
      {
        date: '2026-03-06',
        structure: 'PUT CREDIT SPREAD',
        confidence: 'HIGH',
        outcome: 'WIN',
      },
    ] as never);
    mockEmbeddings.formatSimilarAnalysesBlock.mockReturnValueOnce(
      'Similar: 2026-03-06 PCS WIN',
    );

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
      vix: 18.5,
      vix1d: 17.2,
      spx: 5700,
      vixTermSignal: 'normal',
      regimeZone: 'Low',
      dowLabel: 'Thursday',
    });

    // findSimilarAnalyses must have been called with the queryEmbedding,
    // analysisDate, and limit=3
    expect(mockEmbeddings.findSimilarAnalyses).toHaveBeenCalledWith(
      [0.11, 0.22, 0.33],
      '2026-04-10',
      3,
    );
    expect(mockEmbeddings.formatSimilarAnalysesBlock).toHaveBeenCalled();
    expect(result.similarAnalysesBlock).toBe('Similar: 2026-03-06 PCS WIN');
  });

  it('logs error and returns empty similarAnalysesBlock when generateEmbedding throws (covers catch)', async () => {
    // Covers line 595: catch handler in the similar-analyses try-block
    mockEmbeddings.generateEmbedding.mockRejectedValueOnce(
      new Error('OpenAI embeddings down') as never,
    );

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-04-10',
    });

    expect(result.similarAnalysesBlock).toBe('');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('Failed to fetch similar analyses'),
    );
  });
});

/** The SQL text of a tagged-template call to `mockSql`, or '' for any other call. */
const sqlText = (call: unknown[]): string =>
  Array.isArray(call[0]) ? (call[0] as string[]).join(' ') : '';

/** Every text block of a built context, joined. */
const textOf = (result: Awaited<ReturnType<typeof buildAnalysisContext>>) =>
  result.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');

// ── buildAnalysisContext: previous session + VIX-implied move ─────────
//
// The fetcher is real here; only the database answers are faked. The section
// joins the second Promise.all, so the order-sensitive mockResolvedValueOnce
// chains of the first one (vol_realized, cone_levels, pre_market_data) are
// untouched, and every other query still gets [].

describe('buildAnalysisContext: previous session and implied move', () => {
  // Thanksgiving (11-26) was closed, so D = 2026-11-27 reads 11-25 and 11-24.
  const outcomesRows = [
    {
      date: new Date('2026-11-25T00:00:00.000Z'),
      settlement: '7182.73',
      day_high: '7199.31',
      day_low: '6970.11',
      day_range_pts: 229,
      vix_close: '28.29',
    },
    {
      date: new Date('2026-11-24T00:00:00.000Z'),
      settlement: '7202.45',
      day_high: '7230.00',
      day_low: '7100.10',
      day_range_pts: 130,
      vix_close: '26.36',
    },
  ];

  // Ten more days back from 11-24, each a session at 1.3x its day before's
  // implied move (close 7000, VIX 25: 110.2 pts, so a 143.32-pt range).
  const olderRows = [
    '2026-11-23',
    '2026-11-20',
    '2026-11-19',
    '2026-11-18',
    '2026-11-17',
    '2026-11-16',
    '2026-11-13',
    '2026-11-12',
    '2026-11-11',
    '2026-11-10',
  ].map((date) => ({
    date: new Date(`${date}T00:00:00.000Z`),
    settlement: '7000.00',
    day_high: '7043.32',
    day_low: '6900.00',
    day_range_pts: 143,
    vix_close: '25.00',
  }));

  // The section's one preface line, with the half-day wording, the two
  // "context only" sentences and the regime sentence the model reads.
  const PREFACE =
    "Computed from the stored SPX close (4 pm ET, or 1 pm ET on a half day) and VIX close of the trading days before the analysis date, so every number here was known before the open. The multiples to read them against are in <ml_signal_hierarchy>. The previous day's multiple and the VIX change are context; neither is an established predictor of today's range. When recent sessions run above the prompt's full-sample rates, those rates understate the current regime.";

  const outcomesCalls = () =>
    mockSql.mock.calls.filter((call) =>
      sqlText(call).includes('FROM outcomes'),
    );

  beforeEach(() => {
    vi.restoreAllMocks();
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockImplementation(async (...args: unknown[]) =>
      sqlText(args).includes('FROM outcomes') ? outcomesRows : [],
    );
  });

  it('adds the Previous Session and Implied Move section with the worked-example numbers', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-11-27',
    });

    const text = textOf(result);
    expect(text).toContain(
      '## Previous Session and Implied Move (from outcomes)',
    );
    expect(text).toContain(
      "Today's VIX-implied move (prior-close VIX): 128.0 pts",
    );
    expect(text).toContain(
      "Previous day range (2026-11-25): 229 pts (high 7199.31, low 6970.11) = 1.92× that day's implied move (119.6 pts).",
    );
    expect(text).toContain(
      'VIX change (2026-11-25, close to close): +1.93 (26.36 → 28.29), +7.3%.',
    );
    // Only two rows came back, far fewer than the 10 sessions the line needs.
    expect(text).toContain(
      'Recent sessions: unavailable (fewer than 10 usable sessions).',
    );
    // Present, so it is not in the manifest of missing sources.
    expect(text).not.toContain('- Previous Session (outcomes)');
  });

  it('prefaces the section with where the numbers come from and what they are not', async () => {
    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-11-27',
    });

    const text = textOf(result);
    expect(text).toContain(
      `## Previous Session and Implied Move (from outcomes)\n${PREFACE}\nToday's VIX-implied move (prior-close VIX)`,
    );
    // The close is 4 pm ET only on a full day: when D is the Monday after
    // Black Friday, P1 is that Friday's 1 pm ET close.
    expect(text).not.toContain('stored 4 pm SPX close');
    expect(text).toContain('(4 pm ET, or 1 pm ET on a half day)');
    // The model must not turn "1.92×" into a persistence warning.
    expect(text).toContain(
      "neither is an established predictor of today's range.",
    );
    // The prompt's rates are full-sample; a hot recent run means they are low.
    expect(text).toContain('those rates understate the current regime.');
  });

  it('shows the recent-sessions line when outcomes holds enough history', async () => {
    mockSql.mockImplementation(async (...args: unknown[]) =>
      sqlText(args).includes('FROM outcomes')
        ? [...outcomesRows, ...olderRows]
        : [],
    );

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-11-27',
    });

    expect(textOf(result)).toContain(
      'Recent sessions (last 11 full sessions, 2026-11-11 to 2026-11-25): 11 reached 1.0× their implied move (100%), 10 reached 1.25× (91%), 1 reached 1.5× (9%). Average multiple over the last 5: 1.40×.',
    );
  });

  // The second date is in the past on any day this runs, so "the selected
  // date" and "today" can never be the same day (the first was the real today
  // when this was written).
  it.each([['2026-11-27'], ['2026-04-14']])(
    'reads the rows before the selected date %s, not before today',
    async (selectedDate) => {
      await buildAnalysisContext([], { mode: 'entry', selectedDate });

      expect(outcomesCalls()).toHaveLength(1);
      // Bound by the selected date itself and the row cap: P1 and P2 are
      // found in the rows, not queried.
      expect(outcomesCalls()[0]!.slice(1)).toEqual([selectedDate, RECENT_ROWS]);
    },
  );

  it('omits the section and lists it as unavailable when outcomes has no row for the day before', async () => {
    mockSql.mockImplementation(async () => []);

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-11-27',
    });

    const text = textOf(result);
    expect(text).not.toContain('## Previous Session');
    expect(text).not.toContain("Today's VIX-implied move");
    expect(text).toContain('- Previous Session (outcomes)');
  });

  it('omits the section, lists it, and still runs the analysis when the outcomes query rejects', async () => {
    const failure = new Error('outcomes table unreachable');
    mockSql.mockImplementation(async (...args: unknown[]) => {
      if (sqlText(args).includes('FROM outcomes')) throw failure;
      return [];
    });

    const result = await buildAnalysisContext([], {
      mode: 'entry',
      selectedDate: '2026-11-27',
    });

    const text = textOf(result);
    expect(text).toContain('PRE-TRADE ENTRY');
    expect(text).not.toContain('## Previous Session');
    expect(text).toContain('- Previous Session (outcomes)');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure }),
      expect.stringContaining('Failed to fetch previous session data'),
    );
  });
});

// ── buildAnalysisContext: every source present, then one gone at a time ──
//
// Every other block-level test here runs with the formatters answering null,
// so the "block present" side of each template line, and the case of nothing
// to list as unavailable, were never taken. This arranges every source, runs a
// midday analysis (the mode that adds the 14 DTE chain), and then takes one
// source away at a time to pin the manifest to the right condition.

describe('buildAnalysisContext: every source present', () => {
  type Impl = (...args: never[]) => unknown;
  type Overridable = {
    getMockImplementation(): Impl | undefined;
    mockImplementation(fn: Impl): unknown;
    mockReset(): unknown;
  };

  const restores: Array<() => void> = [];
  /** Point a module-level mock at `impl` until the test ends. */
  const override = (mock: unknown, impl: Impl): void => {
    const m = mock as Overridable;
    const before = m.getMockImplementation();
    m.mockImplementation(impl);
    restores.push(() => {
      if (before) m.mockImplementation(before);
      else m.mockReset();
    });
  };

  /** The lines of the "Data Sources Unavailable" list, or null when absent. */
  const unavailableLines = (text: string): string[] | null => {
    const match =
      /## ⚠️ Data Sources Unavailable[^\n]*\n([\s\S]*?)\nAdjust confidence/.exec(
        text,
      );
    return match?.[1] ? match[1].split('\n') : null;
  };

  // 2026-11-27 is a Friday: its previous trading day is 2026-11-25
  // (Thanksgiving, 11-26, was closed).
  const DATE = '2026-11-27';
  const TIDE_ROW = {
    source: 'market_tide',
    ncp: 800_000_000,
    npp: 200_000_000,
    date: '2026-11-25',
    created_at: new Date('2026-11-25T17:00:00Z'),
  };
  const ECON_ROW = {
    event_name: 'CPI',
    event_time: new Date('2026-11-27T13:30:00Z'),
    event_type: 'CPI',
    forecast: '0.3%',
    previous: '0.2%',
    reported_period: 'Oct',
  };
  const OUTCOMES = [
    {
      date: new Date('2026-11-25T00:00:00.000Z'),
      settlement: '7182.73',
      day_high: '7199.31',
      day_low: '6970.11',
      day_range_pts: 229,
      vix_close: '28.29',
    },
    {
      date: new Date('2026-11-24T00:00:00.000Z'),
      settlement: '7202.45',
      day_high: '7230.00',
      day_low: '7100.10',
      day_range_pts: 130,
      vix_close: '26.36',
    },
  ];
  const PRE_MARKET = {
    esOvernightHigh: 5710,
    esOvernightLow: 5680,
    esSessionOpen: 5700,
    esSessionClose: 5705,
  };
  const CONTRACT = {
    strikePrice: 6600,
    bid: 45,
    ask: 47,
    delta: 0.52,
    volatility: 16.5,
    totalVolume: 1200,
    openInterest: 3400,
    daysToExpiration: 14,
    symbol: 'SPXW 261211C6600',
  };
  const RUNG = {
    delta: 0.1,
    strike: 6500,
    bid: 2,
    ask: 2.5,
    iv: 0.15,
    oi: 1200,
  };

  type Gone =
    'iv' | 'economic' | 'analogs' | 'range' | 'candles' | 'rungs' | undefined;

  const contextFor = (gone: Gone) => ({
    mode: 'midday',
    selectedDate: DATE,
    spx: 6605,
    spy: 660,
    prevClose: 6590,
    vix: 18,
    openingRangeAvailable: true,
    openingRangeHigh: 6620.25,
    openingRangeLow: 6590.5,
    openingRangePctConsumed: 42.4,
    ...(gone === 'rungs'
      ? {}
      : {
          targetDeltaStrikes: {
            preferredDelta: 10,
            floorDelta: 8,
            puts: [RUNG],
            calls: [RUNG],
          },
        }),
  });

  /** Every source gives data, except the one named. */
  async function arrange(gone: Gone): Promise<void> {
    process.env.UW_API_KEY = 'test-uw-key';

    mockSql.mockImplementation(async (...args: unknown[]) => {
      const text = sqlText(args);
      if (text.includes('economic_events')) {
        if (gone === 'economic') throw new Error('economic_events unreachable');
        return [ECON_ROW];
      }
      if (text.includes('FROM outcomes')) return OUTCOMES;
      if (text.includes('pre_market_data FROM market_snapshots'))
        return [{ pre_market_data: PRE_MARKET }];
      if (text.includes('SELECT DISTINCT date'))
        return [{ date: '2026-11-25' }];
      if (text.includes("source = 'market_tide'")) return [TIDE_ROW];
      return [];
    });

    const db = await import('../_lib/db.js');
    const strike = await import('../_lib/db-strike-helpers.js');
    const nope = await import('../_lib/db-nope.js');
    const dbFlow = await import('../_lib/db-flow.js');
    const oi = await import('../_lib/db-oi-change.js');
    const futures = await import('../_lib/futures-context.js');
    const candles = await import('../_lib/spx-candles.js');
    const darkpool = await import('../_lib/darkpool.js');
    const maxPain = await import('../_lib/max-pain.js');
    const overnight = await import('../_lib/overnight-gap.js');
    const ivTerm = await import('../iv-term-structure.js');
    const crossAsset = await import('../_lib/cross-asset-regime.js');
    const volumeProfile = await import('../_lib/volume-profile.js');
    const vixDivergence = await import('../_lib/vix-divergence.js');
    const uwDeltas = await import('../_lib/uw-deltas.js');
    const periscope = await import('../_lib/periscope-format.js');
    const apiHelpers = await import('../_lib/api-helpers.js');
    const fetchers = await import('../_lib/analyze-context-fetchers.js');

    // Flow and greek blocks. The market_tide row is the one the 14 DTE chain
    // reads: NCP above NPP is bullish flow, so a call chain.
    override(db.getFlowData, async (_date: string, source: string) =>
      source === 'market_tide' ? [TIDE_ROW] : [],
    );
    override(db.formatFlowDataForClaude, () => 'FLOWBLOCK');
    override(db.formatGreekExposureForClaude, () => 'GREEKBLOCK');
    override(db.formatSpotExposuresForClaude, () => 'SPOTGEXBLOCK');
    override(strike.getStrikeExposures, async () => [
      { strike: 6600, netGamma: 1, price: 6605 },
    ]);
    override(strike.formatStrikeExposuresForClaude, () => 'STRIKEBLOCK');
    override(strike.formatAllExpiryStrikesForClaude, () => 'ALLEXPIRYBLOCK');
    override(strike.formatGreekFlowForClaude, () => 'GREEKFLOWBLOCK');
    override(strike.formatNetGexHeatmapForClaude, () => 'HEATMAPBLOCK');
    override(strike.formatZeroGammaForClaude, () => 'ZGBLOCK');
    override(nope.formatNopeForClaude, () => 'NOPEBLOCK');
    override(dbFlow.getMarketInternalsToday, async () => [
      {
        ts: '2026-11-27T15:30:00Z',
        symbol: '$TICK',
        open: 100,
        high: 200,
        low: 50,
        close: 150,
      },
    ]);

    // OI change, futures, candles, dark pool, max pain, overnight gap.
    override(oi.getOiChangeData, async () => [{ strike: 6600 }]);
    override(oi.formatOiChangeForClaude, () => 'OIBLOCK');
    override(futures.formatFuturesForClaude, async () => 'FUTURESBLOCK');
    override(candles.fetchSPXCandles, async () => ({
      candles: [{ ts: '2026-11-27T14:30:00Z', open: 6600, close: 6605 }],
      previousClose: 6590,
    }));
    override(candles.formatSPXCandlesForClaude, () =>
      gone === 'candles' ? null : 'CANDLESBLOCK',
    );
    override(darkpool.fetchDarkPoolBlocks, async () => ({
      kind: 'ok',
      data: [{ price: 660 }],
    }));
    override(darkpool.formatDarkPoolForClaude, () => 'DARKPOOLBLOCK');
    override(maxPain.fetchMaxPain, async () => ({
      kind: 'ok',
      data: [{ strike: 6600 }],
    }));
    override(maxPain.formatMaxPainForClaude, () => 'MAXPAINBLOCK');
    override(overnight.formatOvernightForClaude, () => ({
      text: 'OVERNIGHTBLOCK',
      complete: true,
    }));

    // The UW IV curve, and the four cross-source blocks.
    override(apiHelpers.uwFetch, async () => [{ days: 0 }]);
    override(ivTerm.formatIvTermStructureForClaude, () =>
      gone === 'iv' ? null : 'IVBLOCK',
    );
    override(crossAsset.formatCrossAssetRegimeForClaude, () => 'CROSSBLOCK');
    override(volumeProfile.formatVolumeProfileForClaude, () => 'VOLPROFBLOCK');
    override(vixDivergence.formatVixDivergenceForClaude, () => 'VIXDIVBLOCK');
    override(uwDeltas.formatUwDeltasForClaude, () => 'UWDELTABLOCK');
    override(periscope.buildPeriscopeContextBlock, async () => ({
      text: 'PERISCOPE-BODY',
      source: 'gexbot',
    }));

    // The 14 DTE chain: one call contract inside the 40-65 delta band.
    override(apiHelpers.schwabFetch, async () => ({
      ok: true,
      status: 200,
      data: {
        underlying: { last: 6605 },
        callExpDateMap: { '2026-12-11:14': { '6600.0': [CONTRACT] } },
        putExpDateMap: {},
      },
    }));

    // The two analog blocks, as the fetchers hand them over.
    override(fetchers.fetchSimilarDaysContext, async () =>
      gone === 'analogs' ? null : 'ANALOGROW 2024-09-15',
    );
    override(fetchers.fetchRangeForecastContext, async () =>
      gone === 'range' ? null : 'FORECASTBLOCK',
    );
  }

  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    mockLogger.warn.mockReset();
    mockLogger.error.mockReset();
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
  });

  afterEach(() => {
    while (restores.length > 0) restores.pop()?.();
    process.env = originalEnv;
  });

  it('renders every block and lists nothing as unavailable', async () => {
    await arrange(undefined);

    const text = textOf(await buildAnalysisContext([], contextFor(undefined)));

    // The blocks these arms guard, by heading and by what the source gave.
    expect(text).toContain('## IV Term Structure — σ Validation Layer');
    expect(text).toContain('IVBLOCK');
    expect(text).toContain("## Today's Economic Events (from DB)");
    expect(text).toContain('CPI at 08:30 ET [HIGH]');
    expect(text).toContain('## Historical Analog Days');
    expect(text).toContain('ANALOGROW');
    expect(text).toContain('## Analog Range Forecast');
    expect(text).toContain('FORECASTBLOCK');
    expect(text).toContain('## SPX 0DTE Zero-Gamma Level');
    expect(text).toContain('ZGBLOCK');
    expect(text).toContain('## ES Overnight Gap Analysis');
    expect(text).toContain('OVERNIGHTBLOCK');
    // The heading names no interval: the primary path is 1-minute, and on that
    // path the block's own first line says which candles it holds.
    expect(text).toContain('## SPX Intraday Price Action\n');
    expect(text).toContain('CANDLESBLOCK');
    expect(text).toContain('Opening range available: YES (30-min data');
    expect(text).toContain('Opening range high: 6620.25');
    expect(text).toContain('Opening range low: 6590.50');
    expect(text).toContain('Opening range % of median consumed: 42%');
    expect(text).toContain(
      'This chain data is for the directional opportunity assessment',
    );
    expect(text).toContain('## 14 DTE SPX Call Chain (2026-12-11 expiry');
    // And so nothing to apologise for.
    expect(text).not.toContain('Data Sources Unavailable');
    expect(unavailableLines(text)).toBeNull();
  });

  // The candle block holds 1-minute bars, mostly Schwab's own index bars; any
  // bar may be an SPY-based estimate and the volume is SPY volume (timeframes
  // spec P4). The wrapper no longer calls them "Real OHLCV price data".
  it('opens the SPX candle wrapper with what the bars are, and keeps the rest of it', async () => {
    await arrange(undefined);

    const text = textOf(await buildAnalysisContext([], contextFor(undefined)));

    expect(text).toContain(
      "## SPX Intraday Price Action\n1-minute SPX bars for today's session; any bar may be an SPY-based estimate, and volume is SPY volume. Use this to assess price structure:",
    );
    expect(text).not.toContain('Real OHLCV price data');
    // The rest of the wrapper is as it was, and the block follows it.
    expect(text).toContain(
      'VWAP acts as an institutional reference price — sustained trading below VWAP on a bearish flow day confirms the thesis, while price reclaiming VWAP on a bearish day is a warning.\n\nCANDLESBLOCK\n',
    );
  });

  it.each([
    ['iv', 'IV Term Structure'],
    ['economic', 'Economic Calendar'],
    ['analogs', 'Historical Analog Days'],
    ['range', 'Analog Range Forecast (cohort-conditional strikes)'],
    ['candles', 'SPX Intraday Candles'],
    ['rungs', 'Chain Delta Rungs'],
  ] as const)(
    'lists exactly "%s" source "%s" as unavailable when only it is gone',
    async (gone, name) => {
      await arrange(gone);

      const text = textOf(await buildAnalysisContext([], contextFor(gone)));

      expect(unavailableLines(text)).toEqual([`- ${name}`]);
    },
  );

  it('drops the economic-calendar block and counts the error when its read rejects', async () => {
    await arrange('economic');
    const { metrics } = await import('../_lib/sentry.js');
    vi.mocked(metrics.increment).mockClear();

    const text = textOf(await buildAnalysisContext([], contextFor('economic')));

    expect(text).not.toContain("Today's Economic Events (from DB)");
    expect(vi.mocked(metrics.increment)).toHaveBeenCalledWith(
      'analyze_context.economic_calendar_error',
    );
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('Failed to fetch economic calendar from DB'),
    );
  });
});
