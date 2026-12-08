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

type FormatInput = Parameters<typeof formatOvernightForClaude>[0];

/** The header of a block in ES terms: the levels are ES prices, not SPX. */
const ES_TERMS_HEADER =
  'ES Overnight Session (Globex 5:00 PM – 8:30 AM CT), in ES terms (8:30 basis unavailable; ES trades above SPX by its carry, so these levels are not comparable to SPX prices):';

/**
 * What the position and VWAP lines carry in a block in ES terms: the open they
 * measure is the ES 8:30 bar close, not an SPX price.
 */
const ES_OPEN_LABEL = ' (ES 8:30 CT bar close)';

/**
 * The block's text for a ZERO-basis open: the SPX and ES 8:30 bars close at
 * `cashOpen`, so the percentile and the VWAP distance read against the levels
 * as printed. Every test that is not about the conversion reads this way.
 */
function textAt(
  input: Omit<FormatInput, 'spx830' | 'es830'> & { cashOpen: number },
): string {
  const { cashOpen, ...rest } = input;
  return formatOvernightForClaude({
    ...rest,
    spx830: cashOpen,
    es830: cashOpen,
  })!.text;
}

/** The text of a block whose Globex row is complete. */
function textOf(input: FormatInput): string {
  return formatOvernightForClaude(input)!.text;
}

describe('formatOvernightForClaude', () => {
  // ── Null guards ───────────────────────────────────────────

  it.each([
    ['globexHigh', { globexHigh: null }],
    ['globexLow', { globexLow: null }],
    ['globexClose', { globexClose: null }],
  ])('returns null when %s is null', (_label, overrides) => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket(overrides),
      spx830: 5715,
      es830: 5715,
      prevClose: 5700,
    });
    expect(result).toBeNull();
  });

  it('returns null for a Globex row with no levels, whatever the 8:30 prints', () => {
    expect(
      formatOvernightForClaude({
        preMarket: basePreMarket({
          globexHigh: null,
          globexLow: null,
          globexClose: null,
        }),
        spx830: null,
        es830: null,
        prevClose: null,
      }),
    ).toBeNull();
  });

  // ── Session summary ───────────────────────────────────────

  it('includes session summary with high, low, close, range', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
    });

    expect(result).toContain('ES Overnight Session');
    expect(result).toContain('High: 5720.00');
    expect(result).toContain('Low: 5690.00');
    expect(result).toContain('Close: 5710.00');
    expect(result).toContain('Range: 30.0 pts');
  });

  it('includes VWAP when provided', () => {
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5705 }),
      cashOpen: 5715,
      prevClose: 5700,
    });

    expect(result).toContain('VWAP: 5705.00');
  });

  it('omits VWAP when null', () => {
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: null }),
      cashOpen: 5715,
      prevClose: 5700,
    });

    expect(result).not.toContain('VWAP:');
  });

  // ── Cone context ──────────────────────────────────────────

  it('shows cone consumption percentage', () => {
    // cone width = 100 pts, overnight range = 30 pts → 30%
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5760,
      coneLower: 5660,
    });

    expect(result).toContain('30% of straddle cone');
  });

  it('warns when >60% of cone consumed', () => {
    // cone width = 40 pts, overnight range = 30 pts → 75%
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5730,
      coneLower: 5690,
    });

    expect(result).toContain('>60% of expected move happened overnight');
  });

  it('notes quiet overnight when <20% consumed', () => {
    // cone width = 200 pts, overnight range = 30 pts → 15%
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5800,
      coneLower: 5600,
    });

    expect(result).toContain('Quiet overnight');
  });

  it('omits cone lines when cone bounds are null', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: null,
      coneLower: null,
    });

    expect(result).not.toContain('straddle cone');
  });

  it('skips both cone lines when coneWidth is 0', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5700,
      coneLower: 5700,
    });

    // No consumption line, no remaining line: "0%" or "NaN%" would claim a
    // share of a cone that has no width.
    expect(result).not.toContain('Quiet overnight');
    expect(result).not.toContain('>60% of expected move');
    expect(result).not.toContain('straddle cone');
    expect(result).not.toContain('NaN');
  });

  it('skips both cone lines when the cone is upside down', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5660,
      coneLower: 5760,
    });

    expect(result).not.toContain('straddle cone');
  });

  // ── Gap analysis ──────────────────────────────────────────

  it('classifies gap UP with correct size', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5720,
      prevClose: 5700,
    });

    expect(result).toContain('Gap: UP 20.0 pts');
    expect(result).toContain('Gap Size: MODERATE');
  });

  it('classifies gap DOWN', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5680,
      prevClose: 5700,
    });

    expect(result).toContain('Gap: DOWN 20.0 pts');
  });

  it('classifies FLAT gap', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5700,
      prevClose: 5700,
    });

    expect(result).toContain('Gap: FLAT');
    expect(result).toContain('Gap Size: NEGLIGIBLE');
  });

  it('classifies NEGLIGIBLE gap (<5 pts)', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5703,
      prevClose: 5700,
    });

    expect(result).toContain('Gap Size: NEGLIGIBLE');
  });

  it('classifies SMALL gap (5-15 pts)', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5710,
      prevClose: 5700,
    });

    expect(result).toContain('Gap Size: SMALL');
  });

  it('classifies LARGE gap (30-50 pts)', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5740,
      prevClose: 5700,
    });

    expect(result).toContain('Gap Size: LARGE');
  });

  it('classifies EXTREME gap (>50 pts)', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5760,
      prevClose: 5700,
    });

    expect(result).toContain('Gap Size: EXTREME');
  });

  // ── Open position vs overnight range ──────────────────────

  it('labels AT GLOBEX HIGH when pctRank > 90', () => {
    // cashOpen near globexHigh: (5719-5690)/(30) = 96.7th percentile
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5719,
      prevClose: 5700,
    });

    expect(result).toContain('AT GLOBEX HIGH');
  });

  it('labels NEAR HIGH when pctRank 70-90', () => {
    // (5714-5690)/30 = 80th percentile
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5714,
      prevClose: 5700,
    });

    expect(result).toContain('NEAR HIGH');
  });

  it('labels MID-RANGE when pctRank 30-70', () => {
    // (5705-5690)/30 = 50th percentile
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5705,
      prevClose: 5700,
    });

    expect(result).toContain('MID-RANGE');
  });

  it('labels NEAR LOW when pctRank 10-30', () => {
    // (5696-5690)/30 = 20th percentile
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5696,
      prevClose: 5700,
    });

    expect(result).toContain('NEAR LOW');
  });

  it('labels AT GLOBEX LOW when pctRank < 10', () => {
    // (5691-5690)/30 = 3.3rd percentile
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5691,
      prevClose: 5700,
    });

    expect(result).toContain('AT GLOBEX LOW');
  });

  // ── VWAP interpretation ───────────────────────────────────

  it('interprets gap UP with open above VWAP as supported', () => {
    // gap UP (cashOpen > prevClose) + open above VWAP
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5700 }),
      cashOpen: 5715,
      prevClose: 5700,
    });

    expect(result).toContain('institutional support');
  });

  it('interprets gap UP with open below VWAP as overshoot', () => {
    // gap UP but open below VWAP
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5720 }),
      cashOpen: 5715,
      prevClose: 5700,
    });

    expect(result).toContain('overshoot');
    expect(result).toContain('likely to fade');
  });

  it('interprets gap DOWN with open below VWAP as extending', () => {
    // gap DOWN (cashOpen < prevClose) + open below VWAP
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5700 }),
      cashOpen: 5685,
      prevClose: 5700,
    });

    expect(result).toContain('likely to extend');
  });

  it('interprets gap DOWN with open above VWAP as filling', () => {
    // gap DOWN but open above VWAP
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5680 }),
      cashOpen: 5685,
      prevClose: 5700,
    });

    expect(result).toContain('likely to fill');
  });

  it('interprets flat gap', () => {
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5700 }),
      cashOpen: 5700,
      prevClose: 5700,
    });

    expect(result).toContain('Flat gap');
  });

  it('omits VWAP interpretation when VWAP is null', () => {
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: null }),
      cashOpen: 5715,
      prevClose: 5700,
    });

    expect(result).not.toContain('Open vs VWAP');
  });

  // ── Gap fill probability ──────────────────────────────────

  it('computes HIGH fill probability for small gap + extreme position + overshoot', () => {
    // Small gap (+5 pts): +30 score
    // At globex low (~3rd pctile): +20 score
    // Gap UP, open below VWAP (overshoot): +20 score
    // Total: 30 + 20 + 20 = 70 → HIGH
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5720 }),
      cashOpen: 5691,
      prevClose: 5686,
    });

    expect(result).toContain('Gap Fill Probability: HIGH');
  });

  it('computes LOW fill probability for large gap + supported', () => {
    // Large gap (+45 pts): -20 score
    // Mid-range position: -10 score
    // Gap UP + above VWAP: -15 score
    // Total: -20 + -10 + -15 = -45 → LOW
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5700 }),
      cashOpen: 5745,
      prevClose: 5700,
    });

    expect(result).toContain('Gap Fill Probability: LOW');
  });

  it('computes MODERATE fill probability for mid-size gap', () => {
    // Gap 15-20: +15 score
    // Near high (~80th pctile): +5 score
    // No VWAP: 0
    // Total: 15 + 5 = 20 → MODERATE
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: null }),
      cashOpen: 5715,
      prevClose: 5700,
    });

    expect(result).toContain('Gap Fill Probability: MODERATE');
  });

  // ── 0DTE implications ─────────────────────────────────────

  it('includes remaining cone percentage in implications', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5760,
      coneLower: 5660,
    });

    expect(result).toContain('Implication for 0DTE');
    expect(result).toContain('% of straddle cone remaining');
  });

  it('includes gap direction implication for UP gap with HIGH fill', () => {
    // Same inputs as HIGH fill test above
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5720 }),
      cashOpen: 5691,
      prevClose: 5686,
    });

    expect(result).toContain('likely to fill');
  });

  it('includes gap direction implication for gap with LOW fill', () => {
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5700 }),
      cashOpen: 5745,
      prevClose: 5700,
    });

    expect(result).toContain('likely to extend');
  });

  it('omits gap direction line for FLAT gap, and the header with it when no cone line prints', () => {
    const flat = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5700,
      prevClose: 5700,
    });

    // Nothing is left under the header, so the header does not print.
    expect(flat).not.toContain('Implication for 0DTE');
    expect(flat).not.toContain('Gap direction (FLAT)');

    // With a cone line under it, the header prints and the direction line
    // still does not.
    const flatWithCone = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5700,
      prevClose: 5700,
      coneUpper: 5760,
      coneLower: 5660,
    });
    expect(flatWithCone).toContain('Implication for 0DTE');
    expect(flatWithCone).toContain('% of straddle cone remaining');
    expect(flatWithCone).not.toContain('Gap direction (FLAT)');
  });

  it('omits cone remaining when no cone bounds', () => {
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: null,
      coneLower: null,
    });

    expect(result).not.toContain('% of straddle cone remaining');
  });

  // ── Flat overnight range ──────────────────────────────────

  it('gives no percentile rank or position factor when the overnight range is flat', () => {
    // High = low: an unguarded division by the zero range would give an
    // infinite rank, add the +20 extreme-position factor and read HIGH.
    const result = textAt({
      preMarket: basePreMarket({
        globexHigh: 5700,
        globexLow: 5700,
        globexClose: 5700,
        globexVwap: null,
      }),
      cashOpen: 5702,
      prevClose: 5700,
    });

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
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: null }),
      cashOpen: 5700.04,
      prevClose: 5700,
    });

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
      const result = textAt({
        preMarket: basePreMarket(),
        cashOpen: 5700 + gap,
        prevClose: 5700,
      });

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
      const result = textAt({
        preMarket: basePreMarket(),
        cashOpen,
        prevClose: 5700,
      });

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
    const result = textAt({
      preMarket: basePreMarket({
        globexHigh: 5700,
        globexLow: 5600,
        globexClose: 5650,
        globexVwap: null,
      }),
      cashOpen,
      prevClose: 5650,
    });

    expect(result).toContain(`Open Position: ${printedRank} percentile of`);
  });

  it('gives an open that prints 0.0 pts from VWAP no side', () => {
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5714.96 }),
      cashOpen: 5715,
      prevClose: 5700,
    });

    expect(result).toContain(
      'Open vs VWAP: 0.0 pts from VWAP (Gap UP with open at VWAP)',
    );
  });

  it('keeps the side and reading of a VWAP distance that prints nonzero', () => {
    const result = textAt({
      preMarket: basePreMarket({ globexVwap: 5714.9 }),
      cashOpen: 5715,
      prevClose: 5700,
    });

    expect(result).toContain(
      'Open vs VWAP: 0.1 pts above (Gap UP with open above VWAP',
    );
  });

  it('does not warn >60% when the consumed share prints 60%', () => {
    // 30 / 49.67 = 60.4%, printed "60%".
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5744.67,
      coneLower: 5695,
    });

    expect(result).toContain('Overnight range consumed 60% of straddle cone');
    expect(result).not.toContain('>60% of expected move');
  });

  it('does not call the overnight quiet when the consumed share prints 20%', () => {
    // 30 / 153.06 = 19.6%, printed "20%".
    const result = textAt({
      preMarket: basePreMarket(),
      cashOpen: 5715,
      prevClose: 5700,
      coneUpper: 5800.06,
      coneLower: 5647,
    });

    expect(result).toContain('Overnight range consumed 20% of straddle cone');
    expect(result).not.toContain('Quiet overnight');
  });
});

// ── The conversion to SPX terms ──────────────────────────────

describe('formatOvernightForClaude in SPX terms', () => {
  // ES trades above SPX by +34: the Globex range 7000-7040 is 6966-7006 in SPX
  // terms. The 8:30 bars close at SPX 6990 and ES 7024.
  const ES_NIGHT = basePreMarket({
    globexHigh: 7040,
    globexLow: 7000,
    globexClose: 7030,
    globexVwap: 7025,
  });
  const CONVERTED = {
    preMarket: ES_NIGHT,
    spx830: 6990,
    es830: 7024,
    prevClose: 6980,
  };

  it('puts the open at the 60th percentile and 1.0 pts below VWAP, where the raw ES levels read -25th and 35.0 below', () => {
    // The old block set the SPX open (6990) against the raw ES range: a rank of
    // (6990 - 7000) / 40 = -25 and a distance of 6990 - 7025 = -35.0. The ES
    // bar is 34 pts above the SPX bar, so the open sits inside the night.
    const result = textOf(CONVERTED);

    expect(result).toContain(
      'Open Position: 60th percentile of overnight range',
    );
    expect(result).toContain('Open vs VWAP: 1.0 pts below');
    expect(result).not.toContain('-25th');
    expect(result).not.toContain('35.0 pts');
  });

  it('prints the whole block exactly, levels shifted by the basis', () => {
    const result = formatOvernightForClaude({
      ...CONVERTED,
      coneUpper: 7080,
      coneLower: 6980,
    });

    expect(result).toEqual({
      complete: true,
      text: [
        'ES Overnight Session (Globex 5:00 PM – 8:30 AM CT), in SPX terms (ES − 34.00 pt basis at the 8:30 CT bar close):',
        '  High: 7006.00 | Low: 6966.00 | Close: 6996.00',
        '  Range: 40.0 pts',
        '  VWAP: 6991.00',
        '  Overnight range consumed 40% of straddle cone (100 pts)',
        '',
        'Gap Analysis:',
        '  Cash Open (SPX 8:30 CT bar close): 6990.00 | Prev Close: 6980.00 | Gap: UP 10.0 pts (0.14%)',
        '  Gap Size: SMALL',
        '  Open Position: 60th percentile of overnight range (MID-RANGE — no strong overnight directional bias)',
        '  Open vs VWAP: 1.0 pts below (Gap UP but open below VWAP — gap is an overshoot above institutional positioning, likely to fade)',
        '',
        '  Gap Fill Probability: MODERATE (score: 25)',
        '',
        '  Implication for 0DTE:',
        '    60% of straddle cone remaining for cash session',
        '    Gap direction (UP) ambiguous — wait for opening range confirmation',
      ].join('\n'),
    });
  });

  it('shifts the levels by the basis as printed, so the printed basis reproduces every printed level', () => {
    // Basis 7000 - 6989.8551 = 10.1449, printed 10.14. The VWAP has three
    // decimals so that shifting by the raw basis (7025.306 - 10.1449 =
    // 7015.1611, "7015.16") would not agree with the printed figures.
    const result = textOf({
      preMarket: basePreMarket({
        globexHigh: 7040.25,
        globexLow: 6990,
        globexClose: 7010.5,
        globexVwap: 7025.306,
      }),
      spx830: 6989.8551,
      es830: 7000,
      prevClose: 6985,
    });

    expect(result).toContain('(ES − 10.14 pt basis at the 8:30 CT bar close):');
    // 7040.25 - 10.14, 6990 - 10.14, 7010.5 - 10.14, 7025.306 - 10.14.
    expect(result).toContain('High: 7030.11 | Low: 6979.86 | Close: 7000.36');
    expect(result).toContain('VWAP: 7015.17');
  });

  it('prints a negative basis as an addition, not as "ES − -2.50"', () => {
    const result = textOf({
      preMarket: basePreMarket({
        globexHigh: 7040,
        globexLow: 7000,
        globexClose: 7030,
        globexVwap: 7025,
      }),
      spx830: 7012.5,
      es830: 7010,
      prevClose: 7000,
    });

    expect(result).toContain('(ES + 2.50 pt basis at the 8:30 CT bar close):');
    expect(result).toContain('High: 7042.50 | Low: 7002.50 | Close: 7032.50');
    expect(result).not.toContain('− -');
  });

  it('prints a basis that rounds to zero as a zero basis, with no sign', () => {
    const result = textOf({
      preMarket: ES_NIGHT,
      spx830: 7024.004,
      es830: 7024,
      prevClose: 7000,
    });

    expect(result).toContain('(ES − 0.00 pt basis at the 8:30 CT bar close):');
    expect(result).toContain('High: 7040.00');
  });

  it('prints the levels in ES terms, unshifted, when the SPX 8:30 bar is missing', () => {
    const result = textOf({ ...CONVERTED, spx830: null });

    expect(result.split('\n')[0]).toBe(ES_TERMS_HEADER);
    expect(result).toContain('High: 7040.00 | Low: 7000.00 | Close: 7030.00');
    expect(result).toContain('VWAP: 7025.00');
    expect(result).not.toContain('pt basis');
    // The position needs only the ES bar, and reads against the ES levels.
    expect(result).toContain(
      `Open Position${ES_OPEN_LABEL}: 60th percentile of overnight range`,
    );
    expect(result).toContain(`Open vs VWAP${ES_OPEN_LABEL}: 1.0 pts below`);
  });

  it('labels the open on the position and VWAP lines as the ES 8:30 bar close in ES terms, and only there', () => {
    const esTerms = textOf({ ...CONVERTED, spx830: null }).split('\n');
    const spxTerms = textOf(CONVERTED).split('\n');

    // Both lines whole, in ES terms.
    expect(esTerms).toContain(
      '  Open Position (ES 8:30 CT bar close): 60th percentile of overnight range (MID-RANGE — no strong overnight directional bias)',
    );
    expect(esTerms).toContain(
      '  Open vs VWAP (ES 8:30 CT bar close): 1.0 pts below',
    );
    // Both lines whole, in SPX terms: no label, the open is on the SPX scale.
    expect(spxTerms).toContain(
      '  Open Position: 60th percentile of overnight range (MID-RANGE — no strong overnight directional bias)',
    );
    expect(spxTerms).toContain(
      '  Open vs VWAP: 1.0 pts below (Gap UP but open below VWAP — gap is an overshoot above institutional positioning, likely to fade)',
    );
    expect(spxTerms.join('\n')).not.toContain('ES 8:30 CT bar close');
  });

  it('prints the levels in ES terms when the ES 8:30 bar is missing', () => {
    const result = textOf({ ...CONVERTED, es830: null });

    expect(result.split('\n')[0]).toBe(ES_TERMS_HEADER);
    expect(result).toContain('High: 7040.00 | Low: 7000.00 | Close: 7030.00');
    expect(result).not.toContain('pt basis');
  });

  it('prints the levels in ES terms when neither 8:30 bar is there', () => {
    const result = textOf({ ...CONVERTED, spx830: null, es830: null });

    expect(result.split('\n')[0]).toBe(ES_TERMS_HEADER);
    expect(result).not.toContain('SPX terms');
  });

  it('leaves the range and the cone shares the same in either terms', () => {
    const shifted = textOf({ ...CONVERTED, coneUpper: 7080, coneLower: 6980 });
    const unshifted = textOf({
      ...CONVERTED,
      spx830: null,
      coneUpper: 7080,
      coneLower: 6980,
    });

    for (const text of [shifted, unshifted]) {
      expect(text).toContain('Range: 40.0 pts');
      expect(text).toContain(
        'Overnight range consumed 40% of straddle cone (100 pts)',
      );
      expect(text).toContain('60% of straddle cone remaining');
    }
  });

  it('measures the gap from the SPX 8:30 close and the previous close, not from ES', () => {
    const result = textOf({ ...CONVERTED, prevClose: 6950 });

    expect(result).toContain(
      'Cash Open (SPX 8:30 CT bar close): 6990.00 | Prev Close: 6950.00 | Gap: UP 40.0 pts (0.58%)',
    );
    expect(result).toContain('Gap Size: LARGE');
  });
});

// ── The four groups and what each one needs ──────────────────

describe('formatOvernightForClaude with a missing 8:30 print or previous close', () => {
  const NIGHT = basePreMarket({
    globexHigh: 7040,
    globexLow: 7000,
    globexClose: 7030,
    globexVwap: 7025,
  });
  const MISSING_CASH_OPEN =
    '  Cash open (SPX 8:30 CT bar) not available — gap lines omitted.';
  const MISSING_PREV_CLOSE =
    '  Previous close not available — gap lines omitted.';
  const MISSING_ES =
    '  ES 8:30 CT bar not available — position and VWAP lines omitted.';

  const run = (
    spx830: number | null,
    prevClose: number | null,
    es830: number | null,
  ) =>
    formatOvernightForClaude({
      preMarket: NIGHT,
      spx830,
      es830,
      prevClose,
    })!;

  interface GroupCase {
    /** Whether [spx830, prevClose, es830] are present. */
    has: [boolean, boolean, boolean];
    /** The missing-input lines that print. */
    missing: string[];
    /** The Gap group prints. */
    gap: boolean;
    /** The Position group prints. */
    position: boolean;
    /** The Reading group prints. */
    reading: boolean;
    complete: boolean;
  }

  const GROUP_CASES: GroupCase[] = [
    {
      has: [true, true, true],
      missing: [],
      gap: true,
      position: true,
      reading: true,
      complete: true,
    },
    {
      has: [false, true, true],
      missing: [MISSING_CASH_OPEN],
      gap: false,
      position: true,
      reading: false,
      complete: false,
    },
    {
      has: [true, false, true],
      missing: [MISSING_PREV_CLOSE],
      gap: false,
      position: true,
      reading: false,
      complete: false,
    },
    {
      has: [true, true, false],
      missing: [MISSING_ES],
      gap: true,
      position: false,
      reading: false,
      complete: false,
    },
    {
      has: [false, false, true],
      missing: [MISSING_CASH_OPEN, MISSING_PREV_CLOSE],
      gap: false,
      position: true,
      reading: false,
      complete: false,
    },
    {
      has: [false, true, false],
      missing: [MISSING_CASH_OPEN, MISSING_ES],
      gap: false,
      position: false,
      reading: false,
      complete: false,
    },
    {
      has: [true, false, false],
      missing: [MISSING_PREV_CLOSE, MISSING_ES],
      gap: false,
      position: false,
      reading: false,
      complete: false,
    },
    {
      has: [false, false, false],
      missing: [MISSING_CASH_OPEN, MISSING_PREV_CLOSE, MISSING_ES],
      gap: false,
      position: false,
      reading: false,
      complete: false,
    },
  ];

  it.each(GROUP_CASES)(
    'prints the right groups and lines for the prints present $has',
    ({ has, missing, gap, position, reading, complete }) => {
      const [spx, prev, es] = has;
      const result = run(
        spx ? 6990 : null,
        prev ? 6980 : null,
        es ? 7024 : null,
      );
      const lines = result.text.split('\n');

      // The levels group always prints.
      expect(result.text).toContain('High:');
      expect(result.text).toContain('Range: 40.0 pts');
      expect(result.complete).toBe(complete);
      // Each missing input has its own line, and no other line of that kind.
      for (const line of [MISSING_CASH_OPEN, MISSING_PREV_CLOSE, MISSING_ES]) {
        expect(lines.includes(line)).toBe(missing.includes(line));
      }
      expect(result.text.includes('Gap Size:')).toBe(gap);
      expect(result.text.includes('Cash Open (SPX 8:30 CT bar close):')).toBe(
        gap,
      );
      // The block is in ES terms when either 8:30 print is missing, and then
      // the open on these two lines is labeled as the ES bar close.
      const openLabel = spx && es ? '' : ES_OPEN_LABEL;
      expect(result.text.includes(`Open Position${openLabel}:`)).toBe(position);
      expect(result.text.includes(`Open vs VWAP${openLabel}:`)).toBe(position);
      // The reading group needs both: the fill probability and the gap
      // direction, and the VWAP reading in brackets.
      expect(result.text.includes('Gap Fill Probability:')).toBe(reading);
      expect(result.text.includes('Gap direction')).toBe(reading);
      expect(result.text.includes('(Gap UP but open below VWAP')).toBe(reading);
    },
  );

  it('prints the block as the levels in ES terms and the three missing lines when nothing from 8:30 is there', () => {
    const result = formatOvernightForClaude({
      preMarket: NIGHT,
      spx830: null,
      es830: null,
      prevClose: null,
      coneUpper: 7080,
      coneLower: 6980,
    });

    expect(result).toEqual({
      complete: false,
      text: [
        ES_TERMS_HEADER,
        '  High: 7040.00 | Low: 7000.00 | Close: 7030.00',
        '  Range: 40.0 pts',
        '  VWAP: 7025.00',
        '  Overnight range consumed 40% of straddle cone (100 pts)',
        '',
        'Gap Analysis:',
        MISSING_CASH_OPEN,
        MISSING_PREV_CLOSE,
        MISSING_ES,
        '',
        '  Implication for 0DTE:',
        '    60% of straddle cone remaining for cash session',
      ].join('\n'),
    });
  });

  // ── The VWAP line without the Reading group ────────────────

  it.each([
    // Without the SPX bar the block is in ES terms, and the line says so.
    ['the SPX 8:30 close', null, 6980, ES_OPEN_LABEL],
    ['the previous close', 6990, null, ''],
  ])(
    'prints the VWAP distance alone, with no reading, when %s is missing',
    (_label, spx830, prevClose, openLabel) => {
      const result = run(spx830, prevClose, 7024);

      expect(result.text.split('\n')).toContain(
        `  Open vs VWAP${openLabel}: 1.0 pts below`,
      );
      expect(result.text).not.toContain('Gap UP');
      expect(result.text).not.toContain('likely to fade');
    },
  );

  it('prints the VWAP distance of an open at VWAP with no side and no reading', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({ globexVwap: 5714.96 }),
      spx830: null,
      es830: 5715,
      prevClose: 5700,
    })!;

    expect(result.text.split('\n')).toContain(
      `  Open vs VWAP${ES_OPEN_LABEL}: 0.0 pts from VWAP`,
    );
  });

  it('keeps the percentile when the gap is missing, and reads its label from the printed rank', () => {
    const result = run(null, 6980, 7024);

    expect(result.text).toContain(
      `Open Position${ES_OPEN_LABEL}: 60th percentile of overnight range (MID-RANGE — no strong overnight directional bias)`,
    );
  });

  // ── Row gaps are not missing 8:30 prints ───────────────────

  it('drops the VWAP lines and factor for a null VWAP, and stays complete', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({
        globexHigh: 7040,
        globexLow: 7000,
        globexClose: 7030,
        globexVwap: null,
      }),
      spx830: 6990,
      es830: 7024,
      prevClose: 6980,
    })!;

    expect(result.complete).toBe(true);
    expect(result.text).not.toContain('VWAP');
    // Gap +15 (10 pts) and mid-range -10: no VWAP factor either way.
    expect(result.text).toContain('Gap Fill Probability: LOW (score: 5)');
    expect(result.text).toContain('Open Position: 60th percentile');
  });

  it('drops the percentile line for a zero range, and stays complete', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({
        globexHigh: 7040,
        globexLow: 7040,
        globexClose: 7040,
        globexVwap: 7040,
      }),
      spx830: 7006,
      es830: 7040,
      prevClose: 6996,
    })!;

    expect(result.complete).toBe(true);
    expect(result.text).not.toContain('Open Position');
    expect(result.text).toContain('Open vs VWAP: 0.0 pts from VWAP');
    expect(result.text).toContain('Gap Fill Probability:');
  });

  it('is complete when the VWAP is null and the range is zero together', () => {
    const result = formatOvernightForClaude({
      preMarket: basePreMarket({
        globexHigh: 7040,
        globexLow: 7040,
        globexClose: 7040,
        globexVwap: null,
      }),
      spx830: 7006,
      es830: 7040,
      prevClose: 6996,
    })!;

    expect(result.complete).toBe(true);
    expect(result.text).not.toContain('Open Position');
    expect(result.text).not.toContain('Open vs VWAP');
  });

  // ── The Implication header ─────────────────────────────────

  it('prints the header with only the cone-remaining line when the reading is missing', () => {
    const result = formatOvernightForClaude({
      preMarket: NIGHT,
      spx830: 6990,
      es830: null,
      prevClose: 6980,
      coneUpper: 7080,
      coneLower: 6980,
    })!;

    expect(result.text).toContain(
      '  Implication for 0DTE:\n    60% of straddle cone remaining for cash session',
    );
    expect(result.text).not.toContain('Gap direction');
  });

  it('prints the header with only the gap-direction line when no cone is known', () => {
    const result = run(6990, 6980, 7024);

    expect(result.text).toContain(
      '  Implication for 0DTE:\n    Gap direction (UP) ambiguous',
    );
    expect(result.text).not.toContain('straddle cone');
  });

  it('prints no header when neither line prints', () => {
    const noReading = run(null, null, null);
    const zeroWidthCone = formatOvernightForClaude({
      preMarket: NIGHT,
      spx830: 6980,
      es830: 7014,
      prevClose: 6980,
      coneUpper: 7000,
      coneLower: 7000,
    })!;

    expect(noReading.text).not.toContain('Implication for 0DTE');
    // A flat gap prints no direction line and a zero-width cone no remaining
    // line, so nothing sits under the header.
    expect(zeroWidthCone.text).toContain('Gap: FLAT 0.0 pts');
    expect(zeroWidthCone.text).not.toContain('Implication for 0DTE');
    expect(zeroWidthCone.text).not.toContain('NaN');
  });

  it('prints neither cone line for a zero-width cone, with the gap line under the header', () => {
    const result = formatOvernightForClaude({
      preMarket: NIGHT,
      spx830: 6990,
      es830: 7024,
      prevClose: 6980,
      coneUpper: 7000,
      coneLower: 7000,
    })!;

    expect(result.text).not.toContain('straddle cone');
    expect(result.text).not.toContain('NaN');
    expect(result.text).toContain('  Implication for 0DTE:\n    Gap direction');
  });
});
