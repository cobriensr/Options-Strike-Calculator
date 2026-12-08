// @vitest-environment node

/**
 * Unit tests for api/_lib/format-helpers.ts (Phase 1c).
 *
 * Covers boundary cases at scale thresholds and parity with the
 * pre-existing reinvented homes (futures-context, uw-deltas,
 * darkpool). Adoption (Phase 5d) must produce
 * identical Claude-prompt output, so each test pins a known string.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  fmtPct,
  fmtPrice,
  formatSigned,
  fmtDp,
  formatDollarAbbrev,
  formatSignedDollar,
  formatSignedCount,
} from '../_lib/format-helpers.js';

describe('fmtPct', () => {
  it('returns N/A for null / undefined / non-finite', () => {
    expect(fmtPct(null)).toBe('N/A');
    expect(fmtPct(undefined)).toBe('N/A');
    expect(fmtPct(Number.NaN)).toBe('N/A');
    expect(fmtPct(Number.POSITIVE_INFINITY)).toBe('N/A');
  });

  it('default 2 digits, leading + on a positive figure (futures-context shape)', () => {
    expect(fmtPct(2.5)).toBe('+2.50%');
    expect(fmtPct(-1)).toBe('-1.00%');
  });

  it('prints zero with no sign', () => {
    expect(fmtPct(0)).toBe('0.00%');
    expect(fmtPct(-0)).toBe('0.00%');
    expect(fmtPct(0, { digits: 1 })).toBe('0.0%');
    expect(fmtPct(0, { fromDecimal: true, digits: 1 })).toBe('0.0%');
  });

  it('honors digits override', () => {
    expect(fmtPct(2.5, { digits: 1 })).toBe('+2.5%');
  });

  it('fromDecimal multiplies by 100 (uw-deltas / db-flow shape)', () => {
    expect(fmtPct(0.025, { fromDecimal: true, digits: 1 })).toBe('+2.5%');
    expect(fmtPct(-0.012, { fromDecimal: true, digits: 1 })).toBe('-1.2%');
  });

  // Repo-wide call 6: round first, then take the sign from the rounded
  // figure, so a value that rounds to zero prints bare: never "-0.00%", and
  // never "+0.00%" either (a figure that prints as zero has no side).
  it.each([
    { value: -0.001, opts: {}, printed: '0.00%' },
    { value: -0.004, opts: {}, printed: '0.00%' },
    { value: -0.006, opts: {}, printed: '-0.01%' },
    { value: 0.004, opts: {}, printed: '0.00%' },
    { value: 0.006, opts: {}, printed: '+0.01%' },
    { value: -0.04, opts: { digits: 1 }, printed: '0.0%' },
    { value: 0.04, opts: { digits: 1 }, printed: '0.0%' },
    { value: -0.06, opts: { digits: 1 }, printed: '-0.1%' },
    {
      value: -0.00001,
      opts: { fromDecimal: true },
      printed: '0.00%',
    },
    {
      value: 0.00001,
      opts: { fromDecimal: true },
      printed: '0.00%',
    },
  ])('prints $value with $opts as $printed', ({ value, opts, printed }) => {
    expect(fmtPct(value, opts)).toBe(printed);
  });
});

describe('fmtPrice', () => {
  it('returns N/A for null / non-finite', () => {
    expect(fmtPrice(null)).toBe('N/A');
    expect(fmtPrice(Number.NaN)).toBe('N/A');
  });

  it('formats with US-locale grouping at 2 decimals by default', () => {
    expect(fmtPrice(5825.5)).toBe('5,825.50');
    expect(fmtPrice(0.5)).toBe('0.50');
  });

  it('honors digits override', () => {
    expect(fmtPrice(5825.5, { digits: 0 })).toBe('5,826');
    expect(fmtPrice(1234567.89, { digits: 4 })).toBe('1,234,567.8900');
  });
});

describe('formatSigned', () => {
  it('returns N/A for null / non-finite', () => {
    expect(formatSigned(null)).toBe('N/A');
    expect(formatSigned(Number.NaN)).toBe('N/A');
  });

  it('default 2 digits with leading + on a positive figure', () => {
    expect(formatSigned(2)).toBe('+2.00');
    expect(formatSigned(-1.234)).toBe('-1.23');
  });

  it('prints zero with no sign', () => {
    expect(formatSigned(0)).toBe('0.00');
    expect(formatSigned(-0)).toBe('0.00');
    expect(formatSigned(0, { digits: 0 })).toBe('0');
    expect(formatSigned(0, { digits: 6 })).toBe('0.000000');
  });

  it('honors digits override', () => {
    expect(formatSigned(-1.234, { digits: 3 })).toBe('-1.234');
    expect(formatSigned(7, { digits: 0 })).toBe('+7');
  });

  // Repo-wide call 6: round first, then take the sign from the rounded figure.
  // A figure that rounds to zero prints bare, with neither sign.
  it.each([
    { value: -0.001, opts: {}, printed: '0.00' },
    { value: -0.004, opts: {}, printed: '0.00' },
    { value: -0.006, opts: {}, printed: '-0.01' },
    { value: 0.004, opts: {}, printed: '0.00' },
    { value: 0.006, opts: {}, printed: '+0.01' },
    { value: -0.4, opts: { digits: 0 }, printed: '0' },
    { value: 0.4, opts: { digits: 0 }, printed: '0' },
    { value: -0.6, opts: { digits: 0 }, printed: '-1' },
    { value: 0.6, opts: { digits: 0 }, printed: '+1' },
    { value: -0.0000004, opts: { digits: 6 }, printed: '0.000000' },
    { value: 0.0000004, opts: { digits: 6 }, printed: '0.000000' },
    { value: 0.0000006, opts: { digits: 6 }, printed: '+0.000001' },
  ])('prints $value with $opts as $printed', ({ value, opts, printed }) => {
    expect(formatSigned(value, opts)).toBe(printed);
  });
});

describe('fmtDp', () => {
  it('returns N/A for null / non-finite', () => {
    expect(fmtDp(null)).toBe('N/A');
    expect(fmtDp(Number.NaN)).toBe('N/A');
  });

  it('returns absolute value for sub-1K', () => {
    expect(fmtDp(0)).toBe('0');
    expect(fmtDp(750)).toBe('750');
    expect(fmtDp(-750)).toBe('750');
  });

  it('K-scale uses 0 decimals (matches darkpool.ts)', () => {
    expect(fmtDp(1_000)).toBe('1K');
    expect(fmtDp(5_500)).toBe('6K');
    expect(fmtDp(999_499)).toBe('999K');
  });

  it('M-scale at 1M boundary', () => {
    expect(fmtDp(1_000_000)).toBe('1.0M');
    expect(fmtDp(12_500_000)).toBe('12.5M');
  });

  it('B-scale at 1B boundary', () => {
    expect(fmtDp(1_000_000_000)).toBe('1.0B');
    expect(fmtDp(1_200_000_000)).toBe('1.2B');
  });

  // Repo-wide call 6: round first, then pick the unit from the rounded
  // figure, so a value just under a unit boundary never prints "1000K".
  it.each([
    { value: 999.4, printed: '999' },
    { value: 999.6, printed: '1K' },
    { value: 999_500, printed: '1.0M' },
    { value: 999_999, printed: '1.0M' },
    { value: -999_999, printed: '1.0M' },
    { value: 999_940_000, printed: '999.9M' },
    { value: 999_960_000, printed: '1.0B' },
  ])('prints $value as $printed', ({ value, printed }) => {
    expect(fmtDp(value)).toBe(printed);
  });
});

describe('formatDollarAbbrev', () => {
  it('returns N/A for null / non-finite', () => {
    expect(formatDollarAbbrev(null)).toBe('N/A');
    expect(formatDollarAbbrev(Number.NaN)).toBe('N/A');
  });

  it('sub-1K is $XXX with 0 decimals', () => {
    expect(formatDollarAbbrev(0)).toBe('$0');
    expect(formatDollarAbbrev(950)).toBe('$950');
    expect(formatDollarAbbrev(-950)).toBe('-$950');
  });

  it('K-scale: 0 decimals, sign preserved', () => {
    expect(formatDollarAbbrev(1_000)).toBe('$1K');
    expect(formatDollarAbbrev(-5_500)).toBe('-$6K');
  });

  it('M-scale: 1 decimal', () => {
    expect(formatDollarAbbrev(1_000_000)).toBe('$1.0M');
    expect(formatDollarAbbrev(12_500_000)).toBe('$12.5M');
    expect(formatDollarAbbrev(-2_400_000)).toBe('-$2.4M');
  });

  it('B-scale: 2 decimals (asymmetric precision matches uw-deltas)', () => {
    expect(formatDollarAbbrev(1_000_000_000)).toBe('$1.00B');
    expect(formatDollarAbbrev(1_500_000_000)).toBe('$1.50B');
    expect(formatDollarAbbrev(-2_345_000_000)).toBe('-$2.35B');
  });

  // Repo-wide call 6: round first, then pick the unit and the sign from the
  // rounded figure.
  it.each([
    { value: -0.4, printed: '$0' },
    { value: 0.4, printed: '$0' },
    { value: -0.6, printed: '-$1' },
    { value: -400, printed: '-$400' },
    { value: -499.6, printed: '-$500' },
    { value: 999.4, printed: '$999' },
    { value: 999.6, printed: '$1K' },
    { value: -999.6, printed: '-$1K' },
    { value: 999_500, printed: '$1.0M' },
    { value: -999_500, printed: '-$1.0M' },
    { value: 999_940_000, printed: '$999.9M' },
    { value: 999_960_000, printed: '$1.00B' },
    { value: -999_960_000, printed: '-$1.00B' },
  ])('prints $value as $printed', ({ value, printed }) => {
    expect(formatDollarAbbrev(value)).toBe(printed);
  });
});

describe('formatSignedDollar', () => {
  // The flow-premium style used by db-flow.ts: signed on every figure with a
  // side, a bare "$0" for zero, B with one decimal (formatDollarAbbrev has no
  // plus and two B decimals). Repo-wide call 6: it rounds first, then picks the
  // unit and the sign from the rounded figure, and a figure that prints as zero
  // has no side.
  it.each([
    { value: 2_500_000_000, printed: '+$2.5B' },
    { value: -1_200_000_000, printed: '-$1.2B' },
    { value: 1_000_000_000, printed: '+$1.0B' },
    { value: -140_000_000, printed: '-$140.0M' },
    { value: 1_000_000, printed: '+$1.0M' },
    { value: 999_960_000, printed: '+$1.0B' },
    { value: -999_960_000, printed: '-$1.0B' },
    { value: 999_940_000, printed: '+$999.9M' },
    { value: 999_600, printed: '+$1.0M' },
    { value: -999_600, printed: '-$1.0M' },
    { value: 999_400, printed: '+$999K' },
    { value: -500_000, printed: '-$500K' },
    { value: 1_500, printed: '+$2K' },
    { value: 999.6, printed: '+$1K' },
    { value: -999.6, printed: '-$1K' },
    { value: 999.4, printed: '+$999' },
    { value: 499.6, printed: '+$500' },
    { value: -499.6, printed: '-$500' },
    { value: 400, printed: '+$400' },
    { value: -400, printed: '-$400' },
    { value: 0.6, printed: '+$1' },
    { value: -0.6, printed: '-$1' },
    { value: -0.4, printed: '$0' },
    { value: 0.4, printed: '$0' },
    { value: 0, printed: '$0' },
    { value: -0, printed: '$0' },
  ])('prints $value as $printed', ({ value, printed }) => {
    expect(formatSignedDollar(value)).toBe(printed);
  });
});

describe('formatSignedCount', () => {
  // A count with en-US commas and a sign on every figure that has a side
  // (Market Tide net volume, OI change, the strike blocks' net volume, $ADD and
  // $VOLD). Repo-wide call 6: the sign comes from the printed magnitude, so a
  // figure that prints as zero has no side: `toLocaleString` alone would print
  // -0.0004 as "-0".
  it.each([
    { value: 1234, printed: '+1,234' },
    { value: -1234, printed: '-1,234' },
    { value: 1, printed: '+1' },
    { value: -1, printed: '-1' },
    { value: 1_234_567, printed: '+1,234,567' },
    { value: -1_234_567, printed: '-1,234,567' },
    { value: 0, printed: '0' },
    { value: -0, printed: '0' },
    { value: 0.0004, printed: '0' },
    { value: -0.0004, printed: '0' },
    { value: 0.0006, printed: '+0.001' },
    { value: -0.0006, printed: '-0.001' },
  ])('prints $value as $printed', ({ value, printed }) => {
    expect(formatSignedCount(value)).toBe(printed);
  });

  // The figure prints through en-US whatever the process locale is. Under a
  // default locale with non-Latin digits ("٣٬٠٠٠") the digit test on the
  // printed text would never match and every sign would drop.
  it('prints en-US digits and keeps the sign under a non-Latin default locale', () => {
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
      expect(formatSignedCount(-3000)).toBe('-3,000');
      expect(formatSignedCount(3000)).toBe('+3,000');
      expect(formatSignedCount(-0.0004)).toBe('0');
    } finally {
      spy.mockRestore();
    }
  });
});

// A figure that prints as zero has no side (owner, 2026-12-07; repo-wide call
// 6). The sign and the figure come from one rounding, so no value can print a
// sign beside a zero, or print a figure with the wrong sign. Each row sweeps
// the values at the rounding edges of its own digits and units.
describe('signed formatters: the sign follows the printed figure', () => {
  const printsZero = (text: string): boolean =>
    /^[+-]?\$?0(?:\.0+)?%?$/.test(text);
  const leadingSign = (text: string): string => {
    const first = text.slice(0, 1);
    return '+-'.includes(first) ? first : '';
  };

  const values = [
    0, -0, 0.004, -0.004, 0.04, -0.04, 0.4, -0.4, 0.49, -0.49, 0.5, -0.5, 0.51,
    -0.51, 400, -400, 499.9, -499.9, 999.4, -999.4, 999.6, -999.6, 49_999,
    -49_999, 999_499, -999_499, 999_500, -999_500, 999_940_000, -999_940_000,
    999_960_000, -999_960_000,
  ];

  it.each([
    { name: 'fmtPct', fn: (v: number) => fmtPct(v), plus: '+' },
    {
      name: 'fmtPct, 1 digit',
      fn: (v: number) => fmtPct(v, { digits: 1 }),
      plus: '+',
    },
    {
      name: 'fmtPct, fromDecimal',
      fn: (v: number) => fmtPct(v / 100, { fromDecimal: true }),
      plus: '+',
    },
    { name: 'formatSigned', fn: (v: number) => formatSigned(v), plus: '+' },
    {
      name: 'formatSigned, 0 digits',
      fn: (v: number) => formatSigned(v, { digits: 0 }),
      plus: '+',
    },
    { name: 'formatDollarAbbrev', fn: formatDollarAbbrev, plus: '' },
    { name: 'formatSignedDollar', fn: formatSignedDollar, plus: '+' },
    { name: 'formatSignedCount', fn: formatSignedCount, plus: '+' },
  ])('$name signs exactly the figures that are not zero', ({ fn, plus }) => {
    for (const value of values) {
      const text = fn(value);
      const expected = printsZero(text) ? '' : value < 0 ? '-' : plus;
      expect(leadingSign(text), `${value} printed as ${text}`).toBe(expected);
    }
  });
});
