// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { compactMagnitude, ROUNDED_TO_ZERO } from '../../utils/compact-figure';

describe('compactMagnitude', () => {
  it.each([
    // [label, abs, kDecimals, mDecimals, expected]
    ['zero', 0, 0, 1, '0'],
    ['a figure that rounds to nothing', 0.3, 0, 1, '0'],
    ['a bare figure under 1K', 400, 0, 1, '400'],
    ['the last bare figure that stays bare', 999.4, 0, 1, '999'],
    ['999.6, which rolls up to 1K, not "1000"', 999.6, 0, 1, '1K'],
    ['K with no decimals', 30_000, 0, 1, '30K'],
    ['K with one decimal', 12_345, 1, 2, '12.3K'],
    ['999,400, which stays in K', 999_400, 0, 1, '999K'],
    ['999,940 with a K decimal, which stays in K', 999_940, 1, 2, '999.9K'],
    ['999,960 with a K decimal, which rolls up to M', 999_960, 1, 2, '1.00M'],
    ['999,600 with no K decimals, which rolls up to M', 999_600, 0, 2, '1.00M'],
    ['999,600 with one M decimal', 999_600, 0, 1, '1.0M'],
    ['M with one decimal', 7_000_000, 0, 1, '7.0M'],
    ['M with two decimals', 1_234_567, 0, 2, '1.23M'],
  ])('prints %s', (_label, abs, kDecimals, mDecimals, expected) => {
    expect(compactMagnitude(abs, kDecimals, mDecimals)).toBe(expected);
  });
});

describe('ROUNDED_TO_ZERO', () => {
  it('is what a figure that rounds to nothing prints, so a caller can test for it', () => {
    expect(compactMagnitude(0.3, 0, 1)).toBe(ROUNDED_TO_ZERO);
    expect(compactMagnitude(0.49, 1, 2)).toBe(ROUNDED_TO_ZERO);
    expect(compactMagnitude(0.5, 0, 1)).not.toBe(ROUNDED_TO_ZERO);
  });
});
