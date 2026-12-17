// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

// ── Sentry mock (must come before importing the module under test) ──

const { mockMetricsIncrement } = vi.hoisted(() => ({
  mockMetricsIncrement: vi.fn(),
}));

vi.mock('../_lib/sentry.js', () => ({
  metrics: {
    increment: mockMetricsIncrement,
  },
}));

import {
  getCalibrationExample,
  parseAnalysis,
} from '../_lib/analyze-calibration.js';

// ── Tests ─────────────────────────────────────────────────────

describe('analyze-calibration.ts', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // ============================================================
  // getCalibrationExample — branch coverage
  // ============================================================

  describe('getCalibrationExample', () => {
    it('returns a non-empty string for the entry mode (default)', () => {
      const result = getCalibrationExample('entry');
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('returns a non-empty string for the midday mode', () => {
      const result = getCalibrationExample('midday');
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('returns a non-empty string for the review mode', () => {
      const result = getCalibrationExample('review');
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('returns the entry calibration as the default for an unknown mode', () => {
      const defaultResult = getCalibrationExample('entry');
      const unknownResult = getCalibrationExample('unknown-mode');
      expect(unknownResult).toBe(defaultResult);
    });

    it.each(['entry', 'midday', 'review'])(
      '%s example cites no removed Databento-only source (DX, ES options, OFI)',
      (mode) => {
        // Few-shot outputs that quote a feed the context no longer carries
        // teach the model to invent a reading for it.
        const example = getCalibrationExample(mode);
        expect(example).not.toMatch(/\bDX\b/);
        expect(example).not.toMatch(/ES options/i);
        expect(example).not.toMatch(/\bOFI\b/);
      },
    );

    it('returns the entry calibration for an empty string mode', () => {
      const defaultResult = getCalibrationExample('entry');
      const emptyResult = getCalibrationExample('');
      expect(emptyResult).toBe(defaultResult);
    });

    it('midday calibration differs from entry calibration', () => {
      const entry = getCalibrationExample('entry');
      const midday = getCalibrationExample('midday');
      expect(midday).not.toBe(entry);
    });

    it('review calibration differs from entry calibration', () => {
      const entry = getCalibrationExample('entry');
      const review = getCalibrationExample('review');
      expect(review).not.toBe(entry);
    });

    it('midday and review calibrations differ from each other', () => {
      const midday = getCalibrationExample('midday');
      const review = getCalibrationExample('review');
      expect(midday).not.toBe(review);
    });
  });

  // ============================================================
  // parseAnalysis — the module parses its three pastes at import time, so
  // the repair, the direct-array path and the throw are reached here by
  // calling the exported parser with its own payloads.
  // ============================================================

  describe('parseAnalysis', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    // A payload whose single row holds `value` as its full_response string.
    const directRow = (value: unknown): string =>
      JSON.stringify([{ full_response: JSON.stringify(value) }]);

    it('repairs UTF-8 read as latin1 in a nested string (Neon envelope path)', () => {
      // 'â\u0080\u0094' is the em dash (E2 80 94) read byte-by-byte as latin1.
      const inner = JSON.stringify([
        { full_response: JSON.stringify({ note: 'â\u0080\u0094 gap' }) },
      ]);
      const parsed = parseAnalysis(JSON.stringify([{ result: inner }]));
      expect(parsed).toEqual({ note: '— gap' });
    });

    it('repairs a bare mojibake string in the direct-array path', () => {
      expect(parseAnalysis(directRow('â\u0080\u0094 gap'))).toBe('— gap');
    });

    it('leaves a string without a marker character untouched', () => {
      expect(parseAnalysis(directRow('plain ascii — already fine'))).toBe(
        'plain ascii — already fine',
      );
      expect(mockMetricsIncrement).not.toHaveBeenCalled();
    });

    it('keeps the original when the round trip would produce U+FFFD', () => {
      // 'Î' alone is the byte 0xCE, an invalid UTF-8 sequence on its own.
      expect(parseAnalysis(directRow('Î lone marker'))).toBe('Î lone marker');
      expect(mockMetricsIncrement).not.toHaveBeenCalled();
    });

    it('returns the original string and counts the failure when the decode throws', () => {
      const from = vi.spyOn(Buffer, 'from').mockImplementationOnce(() => {
        throw new Error('latin1 decode failure');
      });
      expect(parseAnalysis(directRow('Î x'))).toBe('Î x');
      expect(from).toHaveBeenCalledWith('Î x', 'latin1');
      expect(mockMetricsIncrement).toHaveBeenCalledTimes(1);
      expect(mockMetricsIncrement).toHaveBeenCalledWith(
        'analyze_calibration.mojibake_repair_error',
      );
    });

    it('parses a direct full_response row (no Neon envelope)', () => {
      expect(parseAnalysis('[{"full_response":"{\\"a\\":\\"b\\"}"}]')).toEqual({
        a: 'b',
      });
    });

    it('throws a named error when the first row has neither key', () => {
      expect(() => parseAnalysis('[{"unknown_key":1}]')).toThrow(
        'parseAnalysis: unrecognized shape',
      );
    });
  });
});

const MODES = ['entry', 'midday', 'review'] as const;

const outputSchema = z.looseObject({
  chartConfidence: z.record(
    z.string(),
    z.looseObject({
      note: z.string(),
      signal: z.string(),
      confidence: z.string(),
    }),
  ),
  risks: z.array(z.string()),
});

// The example embeds the parsed analysis through JSON.stringify, so the
// rendered text after "Correct output:" parses back to the same JSON.
const rendered = (mode: string) => {
  const example = getCalibrationExample(mode);
  const marker = 'Correct output:\n';
  const start = example.indexOf(marker);
  const end = example.lastIndexOf('\n</calibration_example>');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return outputSchema.parse(
    JSON.parse(example.slice(start + marker.length, end)),
  );
};

const chartEntry = (mode: string, key: string) => {
  const entry = rendered(mode).chartConfidence[key];
  if (entry === undefined) throw new Error(`${mode}: no ${key}`);
  return entry;
};

const ivTermStructure = (mode: string) => chartEntry(mode, 'ivTermStructure');

describe('calibration examples — no raw ES-SPX basis reading (2026-12-07)', () => {
  // ES trades +10 to +60 pts above SPX by its carry, and the prompt now reads
  // the basis as a change since the 8:30-8:34 CT reference. Worked examples
  // that judged the raw size (the old ±2 / >5 pts bands) would teach the
  // model the rule the prompt just dropped.
  it.each(MODES)('%s example still renders a parseable analysis', (mode) => {
    expect(Object.keys(rendered(mode).chartConfidence)).toHaveLength(16);
  });

  it.each(MODES)(
    '%s example carries none of the raw-basis passages',
    (mode) => {
      const example = getCalibrationExample(mode);
      for (const passage of [
        '±2 range',
        'STRESS (>5 pts)',
        'ES-SPX BASIS STRESS',
        '+41.75 pts is elevated',
        'flagged as STRESS',
      ]) {
        expect(example).not.toContain(passage);
      }
      // No example mentions the basis at all: the prompt reads it only from
      // the new line. A refresh that quotes the new-format line on purpose
      // must relax this.
      expect(example).not.toMatch(/\bbasis\b/i);
    },
  );

  it.each([
    ['entry', 'RISK_OFF', 'MODERATE'],
    ['midday', 'RISK_OFF', 'HIGH'],
    ['review', 'MIXED', 'LOW'],
  ] as const)(
    '%s example keeps its futuresContext signal and confidence',
    (mode, signal, confidence) => {
      const { futuresContext } = rendered(mode).chartConfidence;
      expect(futuresContext).toMatchObject({ signal, confidence });
    },
  );

  it('midday risks run on from the Lesson 11 risk to the volume GEX risk', () => {
    const { risks } = rendered('midday');
    const next = risks.findIndex((r) => r.startsWith('VOLUME GEX WORSENING'));
    expect(next).toBeGreaterThan(0);
    expect(risks[next - 1]).toContain(
      'Per Lesson 11, if VIX1D continues rising, the inversion thesis weakens.',
    );
  });
});

describe('calibration examples — the σ reading compares yearly with yearly (2026-12-08)', () => {
  // The old line set the calculator's yearly σ beside UW's 0DTE implied move,
  // a move to expiry, and printed "1004% wider". The line now compares σ with
  // the 0DTE row's yearly IV, so an example that teaches the old reading
  // would teach the model to read a cone as wider when it is narrower.
  it.each(MODES)(
    '%s ivTermStructure note sets no implied move against the calculator σ',
    (mode) => {
      const { note } = ivTermStructure(mode);
      expect(note).not.toContain('1004%');
      expect(note).not.toContain('API 0DTE move');
      // A move quoted next to the calculator's σ, in either order. A number
      // like 1.40% holds a dot, so the gap is a length, not "no full stop".
      expect(note).not.toMatch(/implied move.{0,60}calculator σ/);
      expect(note).not.toMatch(/calculator σ.{0,60}implied move/);
    },
  );

  it('midday reads σ 19.88% against a 0DTE IV of 24% as a cone 17% narrower', () => {
    const { note, signal, confidence } = ivTermStructure('midday');
    expect(note).toContain(
      'σ calibration shows the cone is 17% narrower than market pricing (calculator σ 19.88% vs 0DTE IV 24%). RV/IV at 0.28',
    );
    // The example holds six short calls inside its straddle cone, so it does
    // not add a rule about keeping strikes outside the cone.
    expect(note).not.toContain('keep the short strikes outside the cone');
    // The realized-vs-implied reading is a separate, valid measure.
    expect(note).toContain(
      'RV/IV at 0.28 = deeply IV-rich. The market is massively overpricing movement relative to realized.',
    );
    expect({ signal, confidence }).toEqual({
      signal: 'FAVORABLE',
      confidence: 'HIGH',
    });
  });

  it('review drops the σ clause and keeps the range-versus-implied-move check', () => {
    const { note, signal, confidence } = ivTermStructure('review');
    expect(note).toBe(
      'Flat term structure (0DTE/30D ratio 0.98). The flat structure combined with VIX1D extreme inversion (25%) confirmed premium-rich conditions for selling — actual range (42.2 pts, 0.64%) was well within the 1.40% implied move.',
    );
    expect({ signal, confidence }).toEqual({
      signal: 'FAVORABLE',
      confidence: 'MODERATE',
    });
  });
});

describe('calibration examples — the IV percentile reads on 0-100 (2026-12-09)', () => {
  // The table printed UW's 0-1 fraction as "1.0th" or "0.9th", so the two
  // notes below read the IV as at the 1st percentile while calling it
  // extreme. The table now prints the percentile on 0-100. Entry (9:55 AM
  // CT) printed "1.0th", so it reads 100th. Midday's day value was 0.947, so
  // it reads 95th.
  it('entry names the top of the range, not the 1st percentile', () => {
    const { note } = ivTermStructure('entry');
    expect(note).toContain(
      'All percentiles at 100th — IV is extremely elevated across all tenors.',
    );
    expect(note).not.toContain('1.0th');
  });

  it('midday names the 95th percentile, not the 1st or the 100th', () => {
    const { note } = ivTermStructure('midday');
    expect(note).toContain('All IVs at 95th percentile — extreme readings.');
    expect(note).not.toContain('1st percentile');
    expect(note).not.toContain('100th');
  });
});

describe('calibration examples — no pre-rescore flow accuracy figures (2026-12-14)', () => {
  // The examples quoted the April NCP-alone figures (61%, 47%, 31%) and called
  // QQQ Net Flow and the ETF Tides "reliable". Rule 8 now states the December
  // rescore, which puts QQQ Net Flow and the ETF Tides a few points either side
  // of chance, within luck, and leaves only the 0DTE Index at too few days to
  // judge. The examples are the text the model copies most closely, so a stale
  // figure there would sit beside Rule 8's own.
  it.each(MODES)('%s example quotes no flow accuracy figure', (mode) => {
    const example = getCalibrationExample(mode);
    expect(example).not.toMatch(/\d+% (directional )?accuracy/);
    expect(example).not.toContain('coin flip');
  });

  it.each(MODES)(
    '%s example labels no flow source a reliable source',
    (mode) => {
      // Two kinds of flow-source "reliable" stay, both in the review
      // example, and neither labels QQQ, SPY or the ETF Tides. One is its
      // singular "reliable signal" passages, which describe that session's
      // Market Tide OTM reading. The other is its lesson "Market Tide OTM is
      // more reliable than All-In", which compares two views of one source.
      // Only the "reliable source(s)" label is banned here; "reliable flow
      // signals" and the like are banned below.
      expect(getCalibrationExample(mode)).not.toMatch(/reliable sources?\b/i);
    },
  );

  it.each(MODES)('%s example calls no flow signals reliable', (mode) => {
    // The entry example said "all reliable flow signals" and "0 reliable
    // signals contradict" for the four confirming flow sources. The pattern also
    // covers "reliable flow source(s)" and "reliable flow signal". It does
    // not match the review example's singular "reliable signal" passages or
    // its "more reliable than All-In" lesson.
    expect(getCalibrationExample(mode)).not.toMatch(
      /reliable (flow (signals?|sources?)|signals)\b/i,
    );
  });

  it.each([
    ['entry', 'qqqNetFlow', 'CONFIRMS', 'HIGH'],
    ['midday', 'qqqNetFlow', 'CONFIRMS', 'HIGH'],
    ['midday', 'spyNetFlow', 'NEUTRAL', 'LOW'],
    ['review', 'spxNetFlow', 'BEARISH', 'HIGH'],
  ] as const)(
    '%s %s note keeps its signal and confidence after the cut',
    (mode, key, signal, confidence) => {
      expect(chartEntry(mode, key)).toMatchObject({ signal, confidence });
    },
  );

  it.each([
    [
      'entry',
      'qqqNetFlow',
      'sustained for 85 minutes with zero reversals.',
      'QQQ has',
    ],
    [
      'midday',
      'qqqNetFlow',
      'Monotonically bearish since open. Confirms bearish thesis.',
      'directional accuracy',
    ],
    [
      'midday',
      'spyNetFlow',
      'Tiny magnitudes, near-zero signal. Neither confirms nor contradicts.',
      'SPY-specific',
    ],
    [
      'review',
      'spxNetFlow',
      'Pointed the wrong way: NCP stayed negative all day',
      'directional accuracy',
    ],
  ] as const)(
    '%s %s note reads on from the cut with no gap or stray space',
    (mode, key, tail, gone) => {
      const { note } = chartEntry(mode, key);
      expect(note).toContain(tail);
      expect(note).not.toContain(gone);
      // A cut at the end of a note (entry's) leaves a trailing space, which
      // the double-space check below cannot see.
      expect(note).toBe(note.trim());
      expect(note).not.toMatch(/ {2}| \./);
    },
  );

  it('entry keeps its source counts and the passages that leave SPX Net Flow out of the count', () => {
    const example = getCalibrationExample('entry');
    expect(example).toContain('Bearish flow consensus across 4 sources (');
    expect(example).toContain(
      'Four sources (Market Tide, QQQ, SPY ETF Tide, QQQ ETF Tide) all confirm bearish.',
    );
    // Three passages used "reliable" to mean the four confirming flow
    // sources, while SPX Net Flow was bullish that session, so cutting only
    // the word would make them false. All three now count sources and keep
    // SPX Net Flow out of the count, and none adds a figure.
    expect(example).toContain(
      'PUT CREDIT SPREAD is wrong-direction against all 4 bearish flow sources.',
    );
    expect(example).toContain(
      '0 of the 4 sources contradict (SPX Net Flow classed as hedging)',
    );
    expect(example).toContain(
      'Not PCS because against all 4 bearish flow sources.',
    );
  });
});

describe('calibration examples — SPX Net Flow is not called an anti-signal (2026-12-15)', () => {
  // Scored against SPX's 9:00 AM CT price, Rule 8 finds SPX Net Flow no better
  // than chance, so the label comes out. The six passages that used it keep
  // their day's facts: on each of those days SPX Net Flow's NCP - NPP leaned
  // against the move, and the passages now say it pointed the wrong way.
  it.each(MODES)('%s example never says anti-signal', (mode) => {
    expect(getCalibrationExample(mode)).not.toMatch(/anti-signal/i);
  });

  // The entry example held none, so it has no row below.
  it('midday spxNetFlow says the flow pointed the wrong way that day (K1)', () => {
    const { note, signal, confidence } = chartEntry('midday', 'spxNetFlow');
    expect(note).toContain(
      'SPX price dropped 36 pts from open while NCP surged — it pointed the wrong way. Assigned 10% weight, effectively ignored.',
    );
    expect({ signal, confidence }).toEqual({
      signal: 'BULLISH',
      confidence: 'LOW',
    });
  });

  // K2 and K6 sit under "Key signals that predicted the outcome" and "What
  // worked", so a bare "pointed the wrong way" there would read as a signal to
  // fade. They say it was correctly discounted, as K5 says it was ignored.
  it.each([
    [
      'K2, item (5) of the review',
      '(5) SPX Net Flow pointed the wrong way and was correctly discounted (NCP -$60.6M while SPX rallied 30+ pts — institutional hedging, not direction).',
    ],
    [
      'K3, lesson title',
      'SPX NET FLOW POINTED THE WRONG WAY: SPX NCP was negative (-$60.6M peak at 1:25 PM) while SPX rallied 30+ pts.',
    ],
    [
      'K5, flowReversalSignal',
      'SPX Net Flow kept pointing the wrong way (NCP negative, NPP +$110M) — correctly ignored per Rule 10.',
    ],
    [
      'K6, template item (e)',
      '(e) SPX Net Flow pointed the wrong way and was correctly discounted (NCP -$60.6M while SPX rallied 30+ pts = institutional hedging).',
    ],
  ])(
    'review example says the flow pointed the wrong way, %s',
    (_where, text) => {
      expect(getCalibrationExample('review')).toContain(text);
    },
  );

  it('review spxNetFlow note opens on the wrong-way read and keeps its signal (K4)', () => {
    const { note, signal, confidence } = chartEntry('review', 'spxNetFlow');
    const opening =
      'Pointed the wrong way: NCP stayed negative all day (trough -$60.6M at 1:25 PM, recovered to -$3.5M by close).';
    // Compared as text, so a failure prints the note it got.
    expect(note.slice(0, opening.length)).toBe(opening);
    expect({ signal, confidence }).toEqual({
      signal: 'BEARISH',
      confidence: 'HIGH',
    });
  });
});

describe('calibration examples — UW Periscope was uploaded those days (D1 revised)', () => {
  // The examples model the Periscope Charm Override and Periscope walls as
  // decisive. Those are UW-only rules, so each example states that UW
  // Periscope screenshots were uploaded, or it would teach the model to
  // apply them to GEXBot data.
  it.each(['entry', 'midday', 'review'])(
    '%s example says UW Periscope screenshots were uploaded that day',
    (mode) => {
      expect(getCalibrationExample(mode)).toContain(
        'UW Periscope screenshots (Gamma and Charm) were uploaded that day, so the UW-only Periscope rules applied.',
      );
    },
  );
});
