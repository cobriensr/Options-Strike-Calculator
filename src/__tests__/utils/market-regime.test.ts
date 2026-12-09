// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { InternalBar } from '../../types/market-internals';
import { classifyRegime, classifyTickBand } from '../../utils/market-regime';

// ============================================================
// FIXTURE HELPERS
// ============================================================

/** Generate N TICK bars with close values from the provided array. */
function makeTickBars(closes: number[]): InternalBar[] {
  return closes.map((close, i) => ({
    ts: new Date(2026, 3, 15, 9, 30 + i).toISOString(),
    symbol: '$TICK' as const,
    open: close - 10,
    high: close + 20,
    low: close - 20,
    close,
  }));
}

/** Generate N bars for an arbitrary symbol. */
function makeSymbolBars(
  symbol: '$ADD' | '$VOLD' | '$TRIN',
  closes: number[],
): InternalBar[] {
  return closes.map((close, i) => ({
    ts: new Date(2026, 3, 15, 9, 30 + i).toISOString(),
    symbol,
    open: close - 5,
    high: close + 10,
    low: close - 10,
    close,
  }));
}

// ============================================================
// classifyTickBand
// ============================================================

describe('classifyTickBand', () => {
  it('returns neutral for +100', () => {
    expect(classifyTickBand(100)).toBe('neutral');
  });

  it('returns elevated for +420', () => {
    expect(classifyTickBand(420)).toBe('elevated');
  });

  it('returns extreme for +650', () => {
    expect(classifyTickBand(650)).toBe('extreme');
  });

  it('returns blowoff for +1050', () => {
    expect(classifyTickBand(1050)).toBe('blowoff');
  });

  it('returns extreme for -650 (negative)', () => {
    expect(classifyTickBand(-650)).toBe('extreme');
  });

  it('returns blowoff for -1050 (negative)', () => {
    expect(classifyTickBand(-1050)).toBe('blowoff');
  });

  it('returns neutral for NaN', () => {
    expect(classifyTickBand(NaN)).toBe('neutral');
  });

  it('returns neutral for 0', () => {
    expect(classifyTickBand(0)).toBe('neutral');
  });

  it('returns elevated at exact threshold boundary (400)', () => {
    expect(classifyTickBand(400)).toBe('elevated');
  });

  it('returns extreme at exact threshold boundary (600)', () => {
    expect(classifyTickBand(600)).toBe('extreme');
  });

  it('returns blowoff at exact threshold boundary (1000)', () => {
    expect(classifyTickBand(1000)).toBe('blowoff');
  });
});

// ============================================================
// classifyRegime
// ============================================================

describe('classifyRegime', () => {
  it('returns neutral with confidence 0 for empty bars', () => {
    const result = classifyRegime([]);
    expect(result.regime).toBe('neutral');
    expect(result.confidence).toBe(0);
    expect(result.evidence).toContain('No bars available');
    expect(result.scores).toEqual({ range: 0, trend: 0, neutral: 1 });
  });

  it('returns neutral with "Insufficient data" for fewer than 10 TICK bars', () => {
    const bars = makeTickBars([100, -100, 200, -200, 150]);
    const result = classifyRegime(bars);
    expect(result.regime).toBe('neutral');
    expect(result.evidence.some((e) => e.includes('Insufficient data'))).toBe(
      true,
    );
    expect(result.evidence.some((e) => e.includes('5 TICK bars'))).toBe(true);
  });

  it('classifies a range-day fixture', () => {
    // TICK flips sign nearly every bar — classic range-bound oscillation.
    // Every-other-bar flips give MRR ~0.9, well above the 0.3 threshold.
    const tickCloses = [
      250, -280, 260, -250, 270, -260, 240, -270, 250, -260, 300, -310, 290,
      -320, 310, -290, 300, -300, 280, -310,
    ];
    const tickBars = makeTickBars(tickCloses);

    // ADD hovers near the same value — flat.
    const addCloses = [
      500, 510, 495, 505, 498, 502, 508, 496, 504, 501, 507, 493, 506, 499, 503,
      497, 505, 500, 502, 498,
    ];
    const addBars = makeSymbolBars('$ADD', addCloses);

    // VOLD balanced — no strong direction.
    const voldCloses = [
      1000, 1010, 990, 1005, 995, 1008, 992, 1003, 997, 1006, 994, 1002, 998,
      1007, 991, 1004, 996, 1001, 999, 1005,
    ];
    const voldBars = makeSymbolBars('$VOLD', voldCloses);

    const result = classifyRegime([...tickBars, ...addBars, ...voldBars]);
    expect(result.regime).toBe('range');
    expect(result.confidence).toBeGreaterThan(0.3);
    expect(result.evidence.length).toBeGreaterThan(0);
  });

  it('classifies a trend-day fixture', () => {
    // TICK consistently above +600 — pinned extreme.
    const tickCloses = [
      620, 650, 680, 700, 720, 690, 710, 740, 680, 650, 720, 700, 680, 750, 710,
      660, 690, 730, 670, 640,
    ];
    const tickBars = makeTickBars(tickCloses);

    // ADD drifts steadily upward — directional.
    const addCloses = [
      100, 200, 300, 400, 500, 600, 700, 800, 900, 1000, 1100, 1200, 1300, 1400,
      1500, 1600, 1700, 1800, 1900, 2000,
    ];
    const addBars = makeSymbolBars('$ADD', addCloses);

    // VOLD drifts strongly one direction.
    const voldCloses = [
      100, 300, 500, 700, 900, 1100, 1300, 1500, 1700, 1900, 2100, 2300, 2500,
      2700, 2900, 3100, 3300, 3500, 3700, 3900,
    ];
    const voldBars = makeSymbolBars('$VOLD', voldCloses);

    const result = classifyRegime([...tickBars, ...addBars, ...voldBars]);
    expect(result.regime).toBe('trend');
    expect(result.confidence).toBeGreaterThan(0.3);
  });

  it('classifies a neutral fixture', () => {
    // TICK mostly positive, drifting slightly — few sign flips, low MRR.
    // Not pinned extreme either (all values well below 600).
    const tickCloses = [
      50, 80, 60, 90, 40, 70, 100, 55, 85, 65, 75, 45, 95, 60, 80, 50, 70, 90,
      55, 85,
    ];
    const tickBars = makeTickBars(tickCloses);

    // ADD moderately drifting — not flat enough for range, not steep
    // enough for trend.
    const addCloses = [
      500, 520, 540, 560, 550, 570, 590, 580, 600, 610, 605, 620, 615, 630, 625,
      640, 635, 650, 645, 660,
    ];
    const addBars = makeSymbolBars('$ADD', addCloses);

    // VOLD flat.
    const voldCloses = [
      1000, 1005, 1010, 1008, 1012, 1006, 1009, 1011, 1007, 1013, 1005, 1010,
      1008, 1012, 1006, 1009, 1011, 1007, 1013, 1010,
    ];
    const voldBars = makeSymbolBars('$VOLD', voldCloses);

    const result = classifyRegime([...tickBars, ...addBars, ...voldBars]);
    expect(result.regime).toBe('neutral');
  });

  it('classifies with only TICK bars and notes missing symbols', () => {
    // 20 TICK bars flipping sign every bar: mean-reversion rate 1. With no
    // ADD bars the flatness falls back to 0.5, so range = 1 * 0.5. Nothing
    // reaches 600, so trend = 0 and neutral = 1 - 0.5. The tie between range
    // and neutral goes to range (checked first).
    const tickCloses = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0 ? 300 : -300,
    );

    const result = classifyRegime(makeTickBars(tickCloses));

    expect(result.regime).toBe('range');
    expect(result.confidence).toBe(0.5);
    expect(result.scores).toEqual({ range: 0.5, trend: 0, neutral: 0.5 });
    expect(result.evidence).toContain('Missing symbols: $ADD, $VOLD');
  });

  it('names only the symbol that is missing', () => {
    const tick = makeTickBars(Array.from({ length: 12 }, () => 100));
    const add = makeSymbolBars('$ADD', [100, 100]);
    const vold = makeSymbolBars('$VOLD', [100, 100]);

    expect(classifyRegime([...tick, ...vold]).evidence).toContain(
      'Missing symbols: $ADD',
    );
    expect(classifyRegime([...tick, ...add]).evidence).toContain(
      'Missing symbols: $VOLD',
    );
    expect(
      classifyRegime([...tick, ...add, ...vold]).evidence.some((e) =>
        e.startsWith('Missing symbols'),
      ),
    ).toBe(false);
  });

  it('reports no TICK bars as insufficient data when only other symbols arrive', () => {
    const result = classifyRegime(makeSymbolBars('$ADD', [100, 200, 300]));

    expect(result.regime).toBe('neutral');
    expect(result.confidence).toBe(0);
    expect(result.evidence).toEqual(['Insufficient data (0 TICK bars)']);
    expect(result.scores).toEqual({ range: 0, trend: 0, neutral: 1 });
  });

  it('needs exactly 10 TICK bars: 9 is insufficient, 10 classifies', () => {
    const nine = classifyRegime(
      makeTickBars(Array.from({ length: 9 }, () => 100)),
    );
    const ten = classifyRegime(
      makeTickBars(Array.from({ length: 10 }, () => 100)),
    );

    expect(nine.evidence).toEqual(['Insufficient data (9 TICK bars)']);
    expect(ten.evidence.some((e) => e.startsWith('Insufficient'))).toBe(false);
  });

  it('leaves the scores un-normalised when a NaN ADD close poisons the range score', () => {
    // Defensive: closes come from the DB, so NaN is not expected. NaN turns
    // addMax, the flatness and so range and neutral into NaN, the sum is
    // not > 0, and the guard keeps trend (0) from being divided by NaN.
    const tick = makeTickBars(
      Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? 300 : -300)),
    );
    const add = makeSymbolBars('$ADD', [100, Number.NaN]);

    const result = classifyRegime([...tick, ...add]);

    expect(result.regime).toBe('neutral');
    expect(result.confidence).toBeNaN();
    expect(result.scores.range).toBeNaN();
    expect(result.scores.trend).toBe(0);
    expect(result.scores.neutral).toBeNaN();
    expect(result.evidence).toContain('ADD flatness NaN');
  });

  it('normalises scores that would sum past 1 when both signals are strong', () => {
    // Every other bar flips sign (rate 1) and every bar is >= 600 (extreme),
    // so range = 1 * 0.5 and trend = 1 * 0.5 (no ADD/VOLD) and neutral clamps
    // to 0: raw sum 1. Make ADD flat and VOLD fully directional so both
    // exceed that: range 1 * 1 and trend 1 * 1, neutral 0, raw sum 2.
    const tick = makeTickBars(
      Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? 700 : -700)),
    );
    const add = makeSymbolBars('$ADD', [500, 500]);
    const vold = makeSymbolBars('$VOLD', [0, 1000]);

    const result = classifyRegime([...tick, ...add, ...vold]);

    expect(result.scores).toEqual({ range: 0.5, trend: 0.5, neutral: 0 });
    expect(result.confidence).toBe(0.5);
    // A tie between range and trend goes to range (checked first).
    expect(result.regime).toBe('range');
  });

  describe('score inputs', () => {
    const alternating = (n: number, mag: number) =>
      makeTickBars(
        Array.from({ length: n }, (_, i) => (i % 2 === 0 ? mag : -mag)),
      );
    const flat = (n: number, value: number) =>
      makeTickBars(Array.from({ length: n }, () => value));

    it('counts only strict sign changes as mean reversion, not a zero', () => {
      const closes = [100, 0, -100, 0, 100, 0, -100, 0, 100, 0];
      const result = classifyRegime(makeTickBars(closes));

      expect(result.evidence).toContain(
        'TICK oscillating, mean-reversion rate 0.00',
      );
    });

    it('divides sign changes by the number of bar pairs', () => {
      // 12 bars alternate: 11 changes over 11 pairs is 1, not 11 / 12.
      const result = classifyRegime(alternating(12, 300));

      expect(result.evidence).toContain(
        'TICK oscillating, mean-reversion rate 1.00',
      );
    });

    it('counts a flip in either direction', () => {
      // Starts negative: -, +, -, ... the same 11 changes as starting positive.
      const closes = Array.from({ length: 12 }, (_, i) =>
        i % 2 === 0 ? -300 : 300,
      );
      const result = classifyRegime(makeTickBars(closes));

      expect(result.evidence).toContain(
        'TICK oscillating, mean-reversion rate 1.00',
      );
    });

    it('uses 0.5 for a single ADD bar, which is too few to measure flatness', () => {
      const result = classifyRegime([
        ...alternating(12, 300),
        ...makeSymbolBars('$ADD', [900]),
      ]);

      expect(result.scores).toEqual({ range: 0.5, trend: 0, neutral: 0.5 });
      expect(result.evidence.some((e) => e.startsWith('ADD flatness'))).toBe(
        false,
      );
    });

    it('uses 0.5 for a single VOLD bar, which is too few to measure direction', () => {
      const result = classifyRegime([
        ...flat(12, 700),
        ...makeSymbolBars('$VOLD', [900]),
      ]);

      expect(result.scores).toEqual({ range: 0, trend: 0.5, neutral: 0.5 });
      expect(result.regime).toBe('trend');
      expect(
        result.evidence.some((e) => e.startsWith('VOLD directional')),
      ).toBe(false);
    });

    it('treats an all-zero ADD series as perfectly flat (the divisor floors at 1)', () => {
      const result = classifyRegime([
        ...alternating(12, 300),
        ...makeSymbolBars('$ADD', [0, 0]),
      ]);

      expect(result.evidence).toContain('ADD flatness 1.00');
      expect(result.scores).toEqual({ range: 1, trend: 0, neutral: 0 });
      expect(result.regime).toBe('range');
    });

    it('clamps ADD flatness at 0 when the ADD line swings across zero', () => {
      // |-100 - 100| / 100 = 2, so the raw flatness is -1.
      const result = classifyRegime([
        ...alternating(12, 300),
        ...makeSymbolBars('$ADD', [100, -100]),
      ]);

      expect(result.evidence).toContain('ADD flatness 0.00');
      expect(result.scores).toEqual({ range: 0, trend: 0, neutral: 1 });
      expect(result.regime).toBe('neutral');
    });

    it('clamps VOLD directionality at 1 when the VOLD line swings across zero', () => {
      // |-100 - 100| / 100 = 2, clamped to 1.
      const result = classifyRegime([
        ...flat(12, 700),
        ...makeSymbolBars('$VOLD', [100, -100]),
      ]);

      expect(result.evidence).toContain(
        'VOLD directional (normalized slope 1.00)',
      );
      expect(result.scores).toEqual({ range: 0, trend: 1, neutral: 0 });
    });

    it('counts a TICK close of exactly 600 (either sign) as pinned extreme, 599 not', () => {
      const vold = makeSymbolBars('$VOLD', [0, 1000]);
      const at600 = classifyRegime([...alternating(12, 600), ...vold]);
      const at599 = classifyRegime([...alternating(12, 599), ...vold]);

      expect(at600.evidence).toContain('TICK pinned extreme 100% of session');
      expect(at599.evidence).toContain('TICK pinned extreme 0% of session');
    });
  });

  it('scores sum to approximately 1.0', () => {
    const tickCloses = [
      250, -300, 280, -310, 260, -290, 250, -320, 270, -310, 260, -290, 240,
      -300, 270, -300, 250, -280, 260, -310,
    ];
    const bars = makeTickBars(tickCloses);
    const result = classifyRegime(bars);
    const sum =
      result.scores.range + result.scores.trend + result.scores.neutral;
    expect(sum).toBeCloseTo(1, 0);
  });
});
