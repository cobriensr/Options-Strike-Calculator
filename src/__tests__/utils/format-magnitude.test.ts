// @vitest-environment node
/**
 * Unit tests for the Greek Heatmap section's compact magnitude
 * formatters. Three flavors share the same scale-and-suffix engine
 * but differ in sign / currency / scale-offset semantics — easy to
 * regress when refactored.
 */

import { describe, expect, it } from 'vitest';

import {
  formatDollars,
  formatNetGexShort,
  formatOI,
  formatPremiumShort,
  formatSignedShort,
} from '../../utils/format-magnitude';

describe('formatSignedShort', () => {
  it('renders zero without a sign', () => {
    expect(formatSignedShort(0)).toBe('0');
  });

  it('always sign-prefixes non-zero values', () => {
    expect(formatSignedShort(290)).toBe('+290');
    expect(formatSignedShort(-290)).toBe('-290');
  });

  it('scales K / M / B with appropriate decimal places', () => {
    expect(formatSignedShort(1_500)).toBe('+2K'); // (1500/1000).toFixed(0) = "2" (rounds up)
    expect(formatSignedShort(1_499)).toBe('+1K');
    expect(formatSignedShort(67_300_000)).toBe('+67.3M');
    expect(formatSignedShort(-4_044_250_000_000)).toBe('-4044.25B');
  });

  it('handles fractional values inside the unit band', () => {
    expect(formatSignedShort(491)).toBe('+491');
    expect(formatSignedShort(-491)).toBe('-491');
  });

  // The unit and the sign are read from the figure as it prints, so a value
  // that rounds up to the next unit prints in that unit, and a value that
  // rounds to nothing prints no sign.
  describe('reads the unit and sign from the rounded figure', () => {
    it.each([
      // whole dollars round up to 1000: print +1K, not +1000
      [999.5, '+1K'],
      [-999.5, '-1K'],
      [999.4, '+999'],
      // whole K rounds up to 1000K: print +1.0M, not +1000K
      [999_500, '+1.0M'],
      [-999_500, '-1.0M'],
      [999_499, '+999K'],
      // one-decimal M rounds up to 1000.0M: print +1.00B, not +1000.0M
      [999_950_000, '+1.00B'],
      [-999_950_000, '-1.00B'],
      [999_949_999, '+999.9M'],
      // a figure under half a unit rounds to nothing: no sign
      [0.4, '0'],
      [-0.4, '0'],
      [-0, '0'],
      [Number.MIN_VALUE, '0'],
      [0.5, '+1'],
      [-0.5, '-1'],
    ])('formatSignedShort(%s) prints %s', (input, printed) => {
      expect(formatSignedShort(input)).toBe(printed);
    });
  });
});

describe('formatPremiumShort', () => {
  it('renders zero as "$0" with no sign', () => {
    expect(formatPremiumShort(0)).toBe('$0');
  });

  it('omits "+" for positive but prefixes "-" for negative', () => {
    expect(formatPremiumShort(1_716_000)).toBe('$1.72M');
    expect(formatPremiumShort(-21_410_000)).toBe('-$21.41M');
  });

  it('uses two decimals at M and B, one decimal at K', () => {
    expect(formatPremiumShort(1_500)).toBe('$1.5K');
    expect(formatPremiumShort(1_500_000_000)).toBe('$1.50B');
  });

  it('prints whole dollars below $1,000, negatives with a "-"', () => {
    expect(formatPremiumShort(500)).toBe('$500');
    expect(formatPremiumShort(-42)).toBe('-$42');
    // 0.4 is not the zero case: it rounds to "0" at whole dollars.
    expect(formatPremiumShort(0.4)).toBe('$0');
  });

  // The unit and the sign are read from the figure as it prints, so a value
  // that rounds up to the next unit prints in that unit, and a value that
  // rounds to nothing prints no sign.
  describe('reads the unit and sign from the rounded figure', () => {
    it.each([
      // whole dollars round up to 1000: print $1.0K, not $1000
      [999.5, '$1.0K'],
      [-999.5, '-$1.0K'],
      [999.4, '$999'],
      // one-decimal K rounds up to 1000.0K: print $1.00M, not $1000.0K
      [999_950, '$1.00M'],
      [-999_950, '-$1.00M'],
      [999_949, '$999.9K'],
      // two-decimal M rounds up to 1000.00M: print $1.00B, not $1000.00M
      [999_999_500, '$1.00B'],
      [-999_999_500, '-$1.00B'],
      [999_994_999, '$999.99M'],
      // a figure under half a dollar rounds to nothing: no sign
      [-0.4, '$0'],
      [-0, '$0'],
      [Number.MIN_VALUE, '$0'],
      [-Number.MIN_VALUE, '$0'],
      [-0.5, '-$1'],
    ])('formatPremiumShort(%s) prints %s', (input, printed) => {
      expect(formatPremiumShort(input)).toBe(printed);
    });
  });
});

describe('formatNetGexShort', () => {
  it('renders zero as "$0"', () => {
    expect(formatNetGexShort(0)).toBe('$0');
  });

  it('scales the K-already-applied input correctly', () => {
    // 1591.2 netGexK = $1.59M of net gamma.
    expect(formatNetGexShort(1591.2)).toBe('+$1.6M');
    // 142672.6 netGexK = $142.7M.
    expect(formatNetGexShort(142672.6)).toBe('+$142.7M');
    // 2_500_000 netGexK = $2.5B.
    expect(formatNetGexShort(2_500_000)).toBe('+$2.50B');
  });

  it('signs negative values', () => {
    expect(formatNetGexShort(-1_500_000)).toBe('-$1.50B');
    expect(formatNetGexShort(-0.5)).toBe('-$500');
  });

  it('renders sub-1K values in raw dollars', () => {
    expect(formatNetGexShort(0.5)).toBe('+$500');
  });

  it('prints a K figure for inputs from 1 up to 1,000 (already in thousands)', () => {
    expect(formatNetGexShort(500)).toBe('+$500K');
    expect(formatNetGexShort(-25)).toBe('-$25K');
    expect(formatNetGexShort(1)).toBe('+$1K');
  });

  // The unit and the sign are read from the figure as it prints, so a value
  // that rounds up to the next unit prints in that unit, and a value that
  // rounds to nothing prints no sign.
  describe('reads the unit and sign from the rounded figure', () => {
    it.each([
      // whole K rounds up to 1000K: print $1.0M, not +$1000K
      [999.5, '+$1.0M'],
      [-999.5, '-$1.0M'],
      [999.4, '+$999K'],
      // one-decimal M rounds up to 1000.0M: print $1.00B, not +$1000.0M
      [999_950, '+$1.00B'],
      [-999_950, '-$1.00B'],
      [999_949, '+$999.9M'],
      // raw dollars round up to 1000: print $1K, not +$1000
      [0.9995, '+$1K'],
      [-0.9995, '-$1K'],
      [0.9994, '+$999'],
      // a figure under half a dollar rounds to nothing: no sign
      [0.0004, '$0'],
      [-0.0004, '$0'],
      [Number.MIN_VALUE, '$0'],
      [0.0006, '+$1'],
      [-0.0006, '-$1'],
    ])('formatNetGexShort(%s) prints %s', (input, printed) => {
      expect(formatNetGexShort(input)).toBe(printed);
    });

    it('never prints a four-digit figure ahead of a K or M unit', () => {
      for (const input of [
        999.5, 999.9, 999_949, 999_950, 999_999, 0.9995, 1.0004,
      ]) {
        expect(formatNetGexShort(input)).not.toMatch(/\d{4}(\.\d+)?[KM]$/);
      }
    });
  });
});

describe('formatOI', () => {
  it('returns number as-is for values below 1000', () => {
    expect(formatOI(0)).toBe('0');
    expect(formatOI(1)).toBe('1');
    expect(formatOI(500)).toBe('500');
    expect(formatOI(999)).toBe('999');
  });

  it('returns K suffix for values >= 1000', () => {
    expect(formatOI(1000)).toBe('1.0K');
    expect(formatOI(1500)).toBe('1.5K');
    expect(formatOI(10000)).toBe('10.0K');
    expect(formatOI(25300)).toBe('25.3K');
  });

  it('rounds to one decimal place', () => {
    expect(formatOI(1234)).toBe('1.2K');
    expect(formatOI(1250)).toBe('1.3K'); // 1.250 → toFixed(1) → "1.3" (JS rounds 5 up)
    expect(formatOI(1260)).toBe('1.3K');
  });
});

describe('formatDollars', () => {
  it('rounds and formats large values without cents', () => {
    expect(formatDollars(1234)).toBe('1,234');
  });

  it('formats small values with two decimal places', () => {
    expect(formatDollars(42.5)).toBe('42.50');
  });

  it('formats exactly 100 without cents', () => {
    expect(formatDollars(100)).toBe('100');
  });

  it('formats 99.99 with cents', () => {
    expect(formatDollars(99.99)).toBe('99.99');
  });

  it('handles negative large values', () => {
    expect(formatDollars(-500)).toBe('-500');
  });

  it('handles negative small values', () => {
    expect(formatDollars(-42.5)).toBe('-42.50');
  });

  it('handles zero', () => {
    expect(formatDollars(0)).toBe('0.00');
  });

  // The band and the sign are read from the figure as it prints: a value that
  // rounds to 100.00 prints as 100 (no cents), and a value that rounds to
  // 0.00 prints with no sign, whichever way the raw value leans.
  describe('reads the band and sign from the rounded figure', () => {
    it.each([
      [99.996, '100'],
      [-99.996, '-100'],
      [99.994, '99.99'],
      [-99.994, '-99.99'],
      [0.004, '0.00'],
      [-0.004, '0.00'],
      [-0, '0.00'],
      [Number.MIN_VALUE, '0.00'],
      [0.006, '0.01'],
      [-0.006, '-0.01'],
    ])('formatDollars(%s) prints %s', (input, printed) => {
      expect(formatDollars(input)).toBe(printed);
    });
  });
});
