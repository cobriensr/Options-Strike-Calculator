// @vitest-environment node

import { describe, it, expect } from 'vitest';
import { formatOvernightForClaude } from '../_lib/overnight-gap.js';
import type { PreMarketData } from '../pre-market.js';

/** Base pre-market data with all required fields */
function basePreMarket(overrides: Partial<PreMarketData> = {}): PreMarketData {
  return {
    globexHigh: 5720,
    globexLow: 5690,
    globexClose: 5710,
    globexVwap: 5705,
    savedAt: '2026-03-28T12:00:00Z',
    ...overrides,
  };
}

describe('formatOvernightForClaude', () => {
  // ── Null guards ───────────────────────────────────────────

  it('returns null when globexHigh is null', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexHigh: null }),
      cashOpen: 5715,
      prevClose: 5700,
    });
    expect(result).toBeNull();
  });

  it('returns null when globexLow is null', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexLow: null }),
      cashOpen: 5715,
      prevClose: 5700,
    });
    expect(result).toBeNull();
  });

  it('returns null when globexClose is null', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexClose: null }),
      cashOpen: 5715,
      prevClose: 5700,
    });
    expect(result).toBeNull();
  });

  // ── Session summary ───────────────────────────────────────

  it('includes session summary with high, low, close, range', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
    })!;

    expect(result).toContain('ES Overnight Session');
    expect(result).toContain('High: 5720.00');
    expect(result).toContain('Low: 5690.00');
    expect(result).toContain('Close: 5710.00');
    expect(result).toContain('Range: 30.0 pts');
  });

  it('includes VWAP when provided', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5705 }),
      cashOpen: 5715,
      prevClose: 5700,
    })!;

    expect(result).toContain('VWAP: 5705.00');
  });

  it('omits VWAP when null', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: null }),
      cashOpen: 5715,
      prevClose: 5700,
    })!;

    expect(result).not.toContain('VWAP:');
  });

  // ── Cone context ──────────────────────────────────────────

  it('shows cone consumption percentage', () => {
    // cone width = 100 pts, overnight range = 30 pts → 30%
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5760,
      coneLower: 5660,
    })!;

    expect(result).toContain('30% of straddle cone');
  });

  it('warns when >60% of cone consumed', () => {
    // cone width = 40 pts, overnight range = 30 pts → 75%
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5730,
      coneLower: 5690,
    })!;

    expect(result).toContain('>60% of expected move happened overnight');
  });

  it('notes quiet overnight when <20% consumed', () => {
    // cone width = 200 pts, overnight range = 30 pts → 15%
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5800,
      coneLower: 5600,
    })!;

    expect(result).toContain('Quiet overnight');
  });

  it('omits cone lines when cone bounds are null', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: null,
      coneLower: null,
    })!;

    expect(result).not.toContain('straddle cone');
  });

  it('skips cone consumption when coneWidth is 0', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5700,
      coneLower: 5700,
    })!;

    // Zero-width cone skips the consumption line but implications still reference it
    expect(result).not.toContain('Quiet overnight');
    expect(result).not.toContain('>60% of expected move');
  });

  // ── Gap analysis ──────────────────────────────────────────

  it('classifies gap UP with correct size', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5720,
      prevClose: 5700,
    })!;

    expect(result).toContain('Gap: UP 20.0 pts');
    expect(result).toContain('Gap Size: MODERATE');
  });

  it('classifies gap DOWN', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5680,
      prevClose: 5700,
    })!;

    expect(result).toContain('Gap: DOWN 20.0 pts');
  });

  it('classifies FLAT gap', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5700,
      prevClose: 5700,
    })!;

    expect(result).toContain('Gap: FLAT');
    expect(result).toContain('Gap Size: NEGLIGIBLE');
  });

  it('classifies NEGLIGIBLE gap (<5 pts)', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5703,
      prevClose: 5700,
    })!;

    expect(result).toContain('Gap Size: NEGLIGIBLE');
  });

  it('classifies SMALL gap (5-15 pts)', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5710,
      prevClose: 5700,
    })!;

    expect(result).toContain('Gap Size: SMALL');
  });

  it('classifies LARGE gap (30-50 pts)', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5740,
      prevClose: 5700,
    })!;

    expect(result).toContain('Gap Size: LARGE');
  });

  it('classifies EXTREME gap (>50 pts)', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5760,
      prevClose: 5700,
    })!;

    expect(result).toContain('Gap Size: EXTREME');
  });

  // ── Open position vs overnight range ──────────────────────

  it('labels AT GLOBEX HIGH when pctRank > 90', () => {
    // cashOpen near globexHigh: (5719-5690)/(30) = 96.7th percentile
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5719,
      prevClose: 5700,
    })!;

    expect(result).toContain('AT GLOBEX HIGH');
  });

  it('labels NEAR HIGH when pctRank 70-90', () => {
    // (5714-5690)/30 = 80th percentile
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5714,
      prevClose: 5700,
    })!;

    expect(result).toContain('NEAR HIGH');
  });

  it('labels MID-RANGE when pctRank 30-70', () => {
    // (5705-5690)/30 = 50th percentile
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5705,
      prevClose: 5700,
    })!;

    expect(result).toContain('MID-RANGE');
  });

  it('labels NEAR LOW when pctRank 10-30', () => {
    // (5696-5690)/30 = 20th percentile
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5696,
      prevClose: 5700,
    })!;

    expect(result).toContain('NEAR LOW');
  });

  it('labels AT GLOBEX LOW when pctRank < 10', () => {
    // (5691-5690)/30 = 3.3rd percentile
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5691,
      prevClose: 5700,
    })!;

    expect(result).toContain('AT GLOBEX LOW');
  });

  // ── VWAP interpretation ───────────────────────────────────

  it('interprets gap UP with open above VWAP as supported', () => {
    // gap UP (cashOpen > prevClose) + open above VWAP
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5700 }),
      cashOpen: 5715,
      prevClose: 5700,
    })!;

    expect(result).toContain('institutional support');
  });

  it('interprets gap UP with open below VWAP as overshoot', () => {
    // gap UP but open below VWAP
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5720 }),
      cashOpen: 5715,
      prevClose: 5700,
    })!;

    expect(result).toContain('overshoot');
    expect(result).toContain('likely to fade');
  });

  it('interprets gap DOWN with open below VWAP as extending', () => {
    // gap DOWN (cashOpen < prevClose) + open below VWAP
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5700 }),
      cashOpen: 5685,
      prevClose: 5700,
    })!;

    expect(result).toContain('likely to extend');
  });

  it('interprets gap DOWN with open above VWAP as filling', () => {
    // gap DOWN but open above VWAP
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5680 }),
      cashOpen: 5685,
      prevClose: 5700,
    })!;

    expect(result).toContain('likely to fill');
  });

  it('interprets flat gap', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5700 }),
      cashOpen: 5700,
      prevClose: 5700,
    })!;

    expect(result).toContain('Flat gap');
  });

  it('omits VWAP interpretation when VWAP is null', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: null }),
      cashOpen: 5715,
      prevClose: 5700,
    })!;

    expect(result).not.toContain('Open vs VWAP');
  });

  // ── Gap fill probability ──────────────────────────────────

  it('computes HIGH fill probability for small gap + extreme position + overshoot', () => {
    // Small gap (+5 pts): +30 score
    // At globex low (~3rd pctile): +20 score
    // Gap UP, open below VWAP (overshoot): +20 score
    // Total: 30 + 20 + 20 = 70 → HIGH
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5720 }),
      cashOpen: 5691,
      prevClose: 5686,
    })!;

    expect(result).toContain('Gap Fill Probability: HIGH');
  });

  it('computes LOW fill probability for large gap + supported', () => {
    // Large gap (+45 pts): -20 score
    // Mid-range position: -10 score
    // Gap UP + above VWAP: -15 score
    // Total: -20 + -10 + -15 = -45 → LOW
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5700 }),
      cashOpen: 5745,
      prevClose: 5700,
    })!;

    expect(result).toContain('Gap Fill Probability: LOW');
  });

  it('computes MODERATE fill probability for mid-size gap', () => {
    // Gap 15-20: +15 score
    // Near high (~80th pctile): +5 score
    // No VWAP: 0
    // Total: 15 + 5 = 20 → MODERATE
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: null }),
      cashOpen: 5715,
      prevClose: 5700,
    })!;

    expect(result).toContain('Gap Fill Probability: MODERATE');
  });

  // ── 0DTE implications ─────────────────────────────────────

  it('includes remaining cone percentage in implications', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5760,
      coneLower: 5660,
    })!;

    expect(result).toContain('Implication for 0DTE');
    expect(result).toContain('% of straddle cone remaining');
  });

  it('includes gap direction implication for UP gap with HIGH fill', () => {
    // Same inputs as HIGH fill test above
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5720 }),
      cashOpen: 5691,
      prevClose: 5686,
    })!;

    expect(result).toContain('likely to fill');
  });

  it('includes gap direction implication for gap with LOW fill', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5700 }),
      cashOpen: 5745,
      prevClose: 5700,
    })!;

    expect(result).toContain('likely to extend');
  });

  it('omits gap direction line for FLAT gap', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5700,
      prevClose: 5700,
    })!;

    expect(result).toContain('Implication for 0DTE');
    // FLAT gap should not include gap direction implication
    expect(result).not.toContain('Gap direction (FLAT)');
  });

  it('omits cone remaining when no cone bounds', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: null,
      coneLower: null,
    })!;

    expect(result).not.toContain('% of straddle cone remaining');
  });

  // ── Flat overnight range ──────────────────────────────────

  it('gives no percentile rank or position factor when the overnight range is flat', () => {
    // High = low: an unguarded division by the zero range would give an
    // infinite rank, add the +20 extreme-position factor and read HIGH.
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({
        globexHigh: 5700,
        globexLow: 5700,
        globexClose: 5700,
        globexVwap: null,
      }),
      cashOpen: 5702,
      prevClose: 5700,
    })!;

    expect(result).toContain('Range: 0.0 pts');
    expect(result).not.toContain('Open Position');
    // Only the +30 small-gap factor counts.
    expect(result).toContain('Gap Fill Probability: MODERATE (score: 30)');
    expect(result).toContain(
      'Gap direction (UP) ambiguous — wait for opening range confirmation',
    );
  });
});

// A label beside a figure reads the figure as printed (owner rule,
// 2026-12-07): a value that prints as zero has no side, and a value that
// prints on a threshold takes the threshold's class.
describe('formatOvernightForClaude labels follow the printed figure', () => {
  it('calls a gap that prints 0.0 pts FLAT, with no direction implication', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: null }),
      cashOpen: 5700.04,
      prevClose: 5700,
    })!;

    expect(result).toContain('Gap: FLAT 0.0 pts');
    expect(result).toContain('Gap Size: NEGLIGIBLE');
    expect(result).not.toContain('Gap direction');
  });

  it.each([
    [4.96, '5.0', 'SMALL'],
    [14.96, '15.0', 'MODERATE'],
    [29.96, '30.0', 'LARGE'],
    [49.96, '50.0', 'EXTREME'],
  ])(
    'classes a %s pt gap, which prints %s pts, as %s',
    (gap, printedPts, size) => {
      const result = formatOvernightForClaude({
        preMarket: basePreMarket(),
        cashOpen: 5700 + gap,
        prevClose: 5700,
      })!;

      expect(result).toContain(`Gap: UP ${printedPts} pts`);
      expect(result).toContain(`Gap Size: ${size}`);
    },
  );

  // Each open is 0.4 of a percentile past a band edge of the 30-pt range
  // (low 5690): the raw rank is in the band above, the printed rank is not.
  it.each([
    [5717.12, '90th', 'NEAR HIGH'],
    [5711.12, '70th', 'MID-RANGE'],
    [5699.12, '30th', 'NEAR LOW'],
    [5693.12, '10th', 'AT GLOBEX LOW'],
  ])(
    'labels a rank at %s that prints %s as %s',
    (cashOpen, printedRank, label) => {
      const result = formatOvernightForClaude({
        preMarket: basePreMarket(),
        cashOpen,
        prevClose: 5700,
      })!;

      expect(result).toContain(
        `${printedRank} percentile of overnight range (${label}`,
      );
    },
  );

  // Range 5600-5700, so the rank in percent is the open minus 5600. An open
  // past either end gives a rank beyond 0-100; the printed rank keeps its sign.
  it.each([
    [5600, '0th'],
    [5601, '1st'],
    [5602, '2nd'],
    [5603, '3rd'],
    [5604, '4th'],
    [5611, '11th'],
    [5612, '12th'],
    [5613, '13th'],
    [5621, '21st'],
    [5622, '22nd'],
    [5623, '23rd'],
    [5683, '83rd'],
    [5700, '100th'],
    [5701, '101st'],
    [5711, '111th'],
    [5712, '112th'],
    [5573, '-27th'],
    [5579, '-21st'],
    [5599.7, '0th'],
  ])('prints a rank from an open at %s as %s', (cashOpen, printedRank) => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({
        globexHigh: 5700,
        globexLow: 5600,
        globexClose: 5650,
        globexVwap: null,
      }),
      cashOpen,
      prevClose: 5650,
    })!;

    expect(result).toContain(`Open Position: ${printedRank} percentile of`);
  });

  it('gives an open that prints 0.0 pts from VWAP no side', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5714.96 }),
      cashOpen: 5715,
      prevClose: 5700,
    })!;

    expect(result).toContain(
      'Open vs VWAP: 0.0 pts from VWAP (Gap UP with open at VWAP)',
    );
  });

  it('keeps the side and reading of a VWAP distance that prints nonzero', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5714.9 }),
      cashOpen: 5715,
      prevClose: 5700,
    })!;

    expect(result).toContain(
      'Open vs VWAP: 0.1 pts above (Gap UP with open above VWAP',
    );
  });

  it('does not warn >60% when the consumed share prints 60%', () => {
    // 30 / 49.67 = 60.4%, printed "60%".
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5744.67,
      coneLower: 5695,
    })!;

    expect(result).toContain('Overnight range consumed 60% of straddle cone');
    expect(result).not.toContain('>60% of expected move');
  });

  it('does not call the overnight quiet when the consumed share prints 20%', () => {
    // 30 / 153.06 = 19.6%, printed "20%".
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5800.06,
      coneLower: 5647,
    })!;

    expect(result).toContain('Overnight range consumed 20% of straddle cone');
    expect(result).not.toContain('Quiet overnight');
  });
});
