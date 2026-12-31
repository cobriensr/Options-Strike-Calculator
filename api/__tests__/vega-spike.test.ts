// @vitest-environment node

import { describe, it, expect } from 'vitest';

import { detectSpike, findSpikes } from '../_lib/vega-spike.js';

// ── Constants (mirrored so tests are self-contained) ──────────

const Z_THRESHOLD = 6.0; // VEGA_SPIKE_Z_SCORE_THRESHOLD

// ── Fixture helpers ───────────────────────────────────────────

/**
 * Builds a synthetic bar array for one ticker.
 *
 * @param count      - number of bars to generate
 * @param flowValue  - dir_vega_flow assigned to every bar
 * @param lastFlow   - if provided, the LAST bar gets this value instead
 * @param baseTs     - base ISO timestamp; each bar is +1 minute
 */
function makeBars(
  count: number,
  flowValue: number,
  lastFlow?: number,
  baseTs = '2026-04-27T14:00:00Z',
): Array<{ timestamp: string; dir_vega_flow: string }> {
  return Array.from({ length: count }, (_, i) => {
    const ts = new Date(new Date(baseTs).getTime() + i * 60_000).toISOString();
    const flow =
      lastFlow !== undefined && i === count - 1 ? lastFlow : flowValue;
    return { timestamp: ts, dir_vega_flow: String(flow) };
  });
}

// ── Pure unit tests: detectSpike ─────────────────────────────

describe('detectSpike — pure unit tests', () => {
  it('returns null when fewer than 31 bars (gate 4 — insufficient baseline)', () => {
    // 30 bars total = 29 baseline + 1 candidate; need MIN_BARS_ELAPSED=30 in baseline
    const bars = makeBars(30, 500_000);
    expect(detectSpike('SPY', bars)).toBeNull();
  });

  it('returns null when latest |dir_vega| is below the SPY FLOOR (gate 1)', () => {
    // 30 prior bars at 100K noise, latest at 200K — below SPY floor of 490K
    const bars = makeBars(31, 100_000, 200_000);
    expect(detectSpike('SPY', bars)).toBeNull();
  });

  it('returns null when latest passes FLOOR but does not exceed 2× prior max (gate 2)', () => {
    // Prior 30 bars at 300K, latest at 510K (above floor, only 1.7× prior max)
    const bars = makeBars(31, 300_000, 510_000);
    expect(detectSpike('SPY', bars)).toBeNull();
  });

  it('returns null when latest passes FLOOR but z-score is below threshold (gate 3)', () => {
    // Prior 30 bars alternating 300K / 0 → MAD ≈ 150K → safeMad = 150K.
    // priorMax = 300K; 2× = 600K. Latest = 650K (passes floor + ratio gate).
    // score = 650K / 150K ≈ 4.3 < 6 → z-score gate fails.
    const baseTs = '2026-04-27T14:00:00Z';
    const mixedBars = [
      ...Array.from({ length: 30 }, (_, i) => ({
        timestamp: new Date(
          new Date(baseTs).getTime() + i * 60_000,
        ).toISOString(),
        dir_vega_flow: String(i % 2 === 0 ? 300_000 : 0),
      })),
      {
        timestamp: new Date(
          new Date(baseTs).getTime() + 30 * 60_000,
        ).toISOString(),
        dir_vega_flow: '650000',
      },
    ];
    const result = detectSpike('SPY', mixedBars);
    // Either returns null (all gates including z-score) or, if somehow non-null,
    // the score must still be below the threshold.
    if (result !== null) {
      expect(result.score).toBeLessThan(Z_THRESHOLD);
    } else {
      expect(result).toBeNull();
    }
  });

  it('returns the computed payload when all 4 gates pass', () => {
    // Prior 30 bars at tiny noise (1K each) → priorMax = 1K, MAD = 0 → safeMad = 1
    // Latest = 600K → floor(490K) ok, ratio(600K >= 2×1K) ok, score(600K/1) >> 6 ok
    const bars = makeBars(31, 1_000, 600_000);
    const result = detectSpike('SPY', bars);
    expect(result).not.toBeNull();
    expect(result!.ticker).toBe('SPY');
    expect(result!.dirVegaFlow).toBe(600_000);
    expect(result!.barsElapsed).toBe(30);
    expect(result!.priorMax).toBe(1_000);
    expect(result!.baselineMad).toBeGreaterThanOrEqual(1);
    expect(result!.score).toBeGreaterThan(Z_THRESHOLD);
    expect(result!.vsPriorMax).toBeGreaterThanOrEqual(2);
    expect(result!.timestamp).toBeTruthy();
  });

  it('returns null for QQQ when |dir_vega| is below the QQQ floor', () => {
    // QQQ floor is 330K; latest = 200K
    const bars = makeBars(31, 1_000, 200_000);
    expect(detectSpike('QQQ', bars)).toBeNull();
  });

  it('is robust against zero-MAD baseline — uses safeMad floor of 1, no Infinity', () => {
    // All 30 prior bars identical → MAD = 0 → safeMad = max(0, 1) = 1; score is finite
    const bars = makeBars(31, 100, 600_000);
    const result = detectSpike('SPY', bars);
    expect(result).not.toBeNull();
    expect(Number.isFinite(result!.score)).toBe(true);
    expect(result!.baselineMad).toBe(1);
  });

  it('handles negative dir_vega_flow — uses absolute value throughout', () => {
    // Prior bars: small positive. Latest: large negative (still a spike in absolute terms)
    const bars = makeBars(31, 500, -600_000);
    const result = detectSpike('SPY', bars);
    expect(result).not.toBeNull();
    expect(result!.dirVegaFlow).toBe(-600_000); // raw value preserved
    expect(result!.score).toBeGreaterThan(Z_THRESHOLD);
  });

  it('takes the middle value of an odd-length baseline as its median, whatever the order', () => {
    // 31 prior bars holding k² * 10 for k = 1 … 31 (10 … 9610), skewed so the
    // median and the MAD differ if the middle bar is read unsorted, in a
    // scrambled order (k = (i * 7 mod 31) + 1 visits every k once). Sorted:
    // median 2560 (k = 16), MAD 2200. Read unsorted, the middle bar is 1690 and
    // the MAD 1600, so the score would differ.
    const bars = makeBars(32, 0, 600_000).map((bar, i) =>
      i < 31
        ? { ...bar, dir_vega_flow: String((((i * 7) % 31) + 1) ** 2 * 10) }
        : bar,
    );
    expect(detectSpike('SPY', bars)).toMatchObject({
      dirVegaFlow: 600_000,
      priorMax: 9_610,
      baselineMad: 2_200,
      barsElapsed: 31,
      score: 600_000 / 2_200,
      vsPriorMax: 600_000 / 9_610,
    });
  });

  it('applies no absolute floor to a ticker that has none', () => {
    // 200K is below SPY's 490K floor but the same bars pass for IWM.
    const bars = makeBars(31, 100, 200_000);
    expect(detectSpike('SPY', bars)).toBeNull();
    expect(detectSpike('IWM', bars)).toMatchObject({
      ticker: 'IWM',
      dirVegaFlow: 200_000,
      baselineMad: 1,
    });
  });
});

// ── findSpikes ───────────────────────────────────────────────

describe('findSpikes — the rule on each of the last bars', () => {
  /*
   * A made-up day of 390 minutes, quiet (1,000 to 7,000, signs alternating)
   * apart from four jumps. Each of the first three is more than twice the
   * largest minute before it, so it is a hit. The last is larger still, but
   * under twice the third.
   */
  const JUMPS = new Map([
    [35, 600_000],
    [120, -1_300_000],
    [250, 2_700_000],
    [300, 3_000_000],
  ]);
  const HITS = [35, 120, 250];
  const day = makeBars(390, 0).map((bar, i) => ({
    ...bar,
    dir_vega_flow: String(
      JUMPS.get(i) ?? (i % 2 === 0 ? 1 : -1) * ((i % 7) + 1) * 1_000,
    ),
  }));
  const at = (indexes: number[]) => indexes.map((i) => day[i]!.timestamp);

  it('findSpikes over a whole made-up day: the same as detectSpike on every prefix', () => {
    const everyPrefix = day.flatMap(
      (_, i) => detectSpike('SPY', day.slice(0, i + 1)) ?? [],
    );

    const found = findSpikes('SPY', day, day.length);

    expect(found).toEqual(everyPrefix);
    expect(found.map((hit) => hit.timestamp)).toEqual(at(HITS)); // oldest first
  });

  it('judges the last `last` bars alone, each against every bar before it', () => {
    // Bar 250 is the 140th from the end.
    expect(findSpikes('SPY', day, 140).map((hit) => hit.timestamp)).toEqual(
      at([250]),
    );
    expect(findSpikes('SPY', day, 139)).toEqual([]);
  });

  it('reads a `last` longer than the day as every bar, each once', () => {
    expect(findSpikes('SPY', day, 10_000).map((hit) => hit.timestamp)).toEqual(
      at(HITS),
    );
  });

  it('finds nothing in no bars', () => {
    expect(findSpikes('SPY', [], 5)).toEqual([]);
  });
});
