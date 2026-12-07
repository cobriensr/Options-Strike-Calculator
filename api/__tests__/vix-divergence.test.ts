// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Fixed "now" used by every test in this file. The mock keys off
 * `Date.now() - atIso` to bucket queries into latest vs 5-min-prior;
 * freezing the clock keeps that deterministic across slow CI runs.
 */
const FIXED_NOW = new Date('2026-04-18T15:30:00.000Z');

const mockSql = vi.fn();

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

import {
  computeVixSpxDivergence,
  formatVixDivergenceForClaude,
} from '../_lib/vix-divergence.js';

/**
 * The helper issues four queries in parallel:
 *   1. VIX at now       (market_snapshots)
 *   2. VIX at now - 5m  (market_snapshots)
 *   3. SPX at now       (spx_candles_1m)
 *   4. SPX at now - 5m  (spx_candles_1m)
 *
 * We identify which query is which by sniffing the SQL template
 * strings (VIX queries contain "market_snapshots", SPX queries contain
 * "spx_candles_1m") and find the `at` parameter (latest vs 5-min
 * prior) by scanning params for the first ISO-timestamp string.
 */

interface Stub {
  source: 'vix' | 'spx';
  lookbackMs: 0 | 300_000;
  value: number | null;
}

const ISO_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function firstIsoParam(params: unknown[]): string | null {
  for (const p of params) {
    if (typeof p === 'string' && ISO_REGEX.test(p)) return p;
  }
  return null;
}

function stub(stubs: Stub[]) {
  mockSql.mockImplementation(
    async (strings: TemplateStringsArray, ...params: unknown[]) => {
      const sqlText = strings.join('');
      const source: 'vix' | 'spx' = sqlText.includes('market_snapshots')
        ? 'vix'
        : 'spx';
      const atIso = firstIsoParam(params);
      if (!atIso) return [];
      const diff = Date.now() - new Date(atIso).getTime();
      const lookbackMs: 0 | 300_000 = diff < 150_000 ? 0 : 300_000;

      const match = stubs.find(
        (s) => s.source === source && s.lookbackMs === lookbackMs,
      );
      if (!match || match.value == null) return [];
      return source === 'vix'
        ? [{ vix: String(match.value) }]
        : [{ close: String(match.value) }];
    },
  );
}

describe('computeVixSpxDivergence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('flags divergence when VIX > 3% and SPX < 0.1%', async () => {
    stub([
      { source: 'vix', lookbackMs: 0, value: 20.6 },
      { source: 'vix', lookbackMs: 300_000, value: 20.0 }, // +3.0% (just at threshold)
      { source: 'spx', lookbackMs: 0, value: 5001 },
      { source: 'spx', lookbackMs: 300_000, value: 5000 }, // +0.02%
    ]);
    const now = FIXED_NOW;

    // Use a slightly larger VIX move to clear the strict > threshold
    stub([
      { source: 'vix', lookbackMs: 0, value: 20.8 }, // +4.0%
      { source: 'vix', lookbackMs: 300_000, value: 20.0 },
      { source: 'spx', lookbackMs: 0, value: 5001 }, // +0.02%
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(now);
    expect(result).not.toBeNull();
    expect(result!.triggered).toBe(true);
    expect(result!.vixRet5m!).toBeGreaterThan(0.03);
    expect(Math.abs(result!.spxRet5m!)).toBeLessThan(0.001);
  });

  it('finds the SPX bar from two minutes back in the first seconds of a minute', async () => {
    // fetch-spx-candles-1m writes a minute only after it closes, so at
    // 15:30:05 the newest SPX row can be 15:28 (15:29 lands seconds later,
    // or a run later when UW is slow). A 2-min window misses it.
    const now = new Date('2026-04-18T15:30:05.000Z');
    vi.setSystemTime(now);
    const closes = [20, 21, 22, 23, 24, 25, 26, 27, 28].map((m) => ({
      ts: Date.UTC(2026, 3, 18, 15, m),
      close: 4996 + (m - 20), // 15:25 → 5001, 15:28 → 5004
    }));
    mockSql.mockImplementation(
      async (strings: TemplateStringsArray, ...params: unknown[]) => {
        if (strings.join('').includes('market_snapshots')) return [];
        // Bound in order: dates, at, earliest.
        const at = Date.parse(params[1] as string);
        const earliest = Date.parse(params[2] as string);
        const hit = closes
          .filter((c) => c.ts <= at && c.ts >= earliest)
          .sort((a, b) => b.ts - a.ts)[0];
        return hit ? [{ close: String(hit.close) }] : [];
      },
    );

    const result = await computeVixSpxDivergence(now);

    expect(result).not.toBeNull();
    expect(result!.spxRet5m).toBeCloseTo((5004 - 5001) / 5001, 10);
    expect(result!.vixRet5m).toBeNull();
  });

  it('does not flag when SPX moves are large (both moving together)', async () => {
    stub([
      { source: 'vix', lookbackMs: 0, value: 21.0 }, // +5%
      { source: 'vix', lookbackMs: 300_000, value: 20.0 },
      { source: 'spx', lookbackMs: 0, value: 4975 }, // -0.5% — big move
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.triggered).toBe(false);
  });

  it('does not flag when VIX move is small', async () => {
    stub([
      { source: 'vix', lookbackMs: 0, value: 20.1 }, // +0.5%
      { source: 'vix', lookbackMs: 300_000, value: 20.0 },
      { source: 'spx', lookbackMs: 0, value: 5001 },
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.triggered).toBe(false);
  });

  it('returns null when both sources have no data', async () => {
    stub([]);
    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).toBeNull();
  });

  it('returns a result with vixRet5m=null when only SPX has data', async () => {
    stub([
      { source: 'spx', lookbackMs: 0, value: 5001 },
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.vixRet5m).toBeNull();
    expect(result!.spxRet5m).not.toBeNull();
    expect(result!.triggered).toBe(false);
  });

  it('returns a result with spxRet5m=null when only VIX has data', async () => {
    stub([
      { source: 'vix', lookbackMs: 0, value: 20.8 },
      { source: 'vix', lookbackMs: 300_000, value: 20.0 },
    ]);

    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.spxRet5m).toBeNull();
    expect(result!.vixRet5m).not.toBeNull();
    expect(result!.triggered).toBe(false);
  });

  it('handles zero prior VIX safely (no divide-by-zero)', async () => {
    stub([
      { source: 'vix', lookbackMs: 0, value: 20 },
      { source: 'vix', lookbackMs: 300_000, value: 0 },
      { source: 'spx', lookbackMs: 0, value: 5000 },
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.vixRet5m).toBeNull();
    expect(result!.triggered).toBe(false);
  });
});

describe('formatVixDivergenceForClaude', () => {
  it('returns null when input is null', () => {
    expect(formatVixDivergenceForClaude(null)).toBeNull();
  });

  it('prints both returns and the triggered banner when flag is true', () => {
    const output = formatVixDivergenceForClaude({
      triggered: true,
      vixRet5m: 0.045,
      spxRet5m: 0.0005,
      computedAt: '2026-04-18T15:30:00.000Z',
    });
    expect(output).not.toBeNull();
    expect(output).toContain('+4.50%');
    expect(output).toContain('+0.05%');
    expect(output).toContain('DIVERGENCE TRIGGERED');
  });

  it('prints the no-divergence message when flag is false', () => {
    const output = formatVixDivergenceForClaude({
      triggered: false,
      vixRet5m: 0.005,
      spxRet5m: 0.0005,
      computedAt: '2026-04-18T15:30:00.000Z',
    });
    expect(output).toContain('No divergence');
  });

  // A return that prints as zero has no side (owner, 2026-12-07): fmtPct
  // prints it bare, whichever way the raw return leans.
  it.each([
    { vix: 0, spx: 0 },
    { vix: 0.00004, spx: -0.00004 },
    { vix: -0.00004, spx: 0.00004 },
  ])('prints returns of $vix and $spx with no sign', ({ vix, spx }) => {
    const output = formatVixDivergenceForClaude({
      triggered: false,
      vixRet5m: vix,
      spxRet5m: spx,
      computedAt: '2026-04-18T15:30:00.000Z',
    });

    expect(output).toContain(
      'VIX 5-min return: 0.00%  |  SPX 5-min return: 0.00%',
    );
  });

  it('renders N/A when a return is null', () => {
    const output = formatVixDivergenceForClaude({
      triggered: false,
      vixRet5m: null,
      spxRet5m: 0.0005,
      computedAt: '2026-04-18T15:30:00.000Z',
    });
    expect(output).toContain('VIX 5-min return: N/A');
  });
});
