// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
