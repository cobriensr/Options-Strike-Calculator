// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { fiveDayRV, parkinsonRV } from '../../utils/realized-vol';

describe('parkinsonRV', () => {
  it('annualizes one day’s high-low range', () => {
    expect(parkinsonRV(5750, 5650)).toBeCloseTo(0.167261, 6);
  });

  it.each([
    ['high equals low', 5700, 5700],
    ['high below low', 5650, 5750],
    ['high of 0', 0, 5650],
    ['low of 0', 5750, 0],
    ['negative high', -5750, 5650],
    ['negative low', 5750, -5650],
  ])('reads 0 for a %s', (_label, high, low) => {
    expect(parkinsonRV(high, low)).toBe(0);
  });
});

describe('fiveDayRV', () => {
  /** A day whose ln(high / low) is `logRange`. */
  const day = (logRange: number) => ({
    high: 6000 * Math.exp(logRange),
    low: 6000,
  });
  // Four quiet days and one wild one.
  const FIVE = [day(0.01), day(0.01), day(0.01), day(0.01), day(0.04)];

  it('equals the one-day figure over five equal days', () => {
    const equal = Array.from({ length: 5 }, () => ({ high: 5750, low: 5650 }));

    expect(fiveDayRV(equal)).toBeCloseTo(parkinsonRV(5750, 5650), 12);
  });

  it('averages the variance, not the volatility', () => {
    // Averaging the five one-day volatilities would read 0.1525.
    expect(fiveDayRV(FIVE)).toBeCloseTo(0.1907, 4);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty list', []],
    ['four days', FIVE.slice(1)],
    ['six days', [...FIVE, day(0.01)]],
  ])('reads null for %s', (_label, days) => {
    expect(fiveDayRV(days)).toBeNull();
  });

  it.each([
    ['a high below its low', { high: 5650, low: 5750 }],
    ['a high equal to its low', { high: 5700, low: 5700 }],
    ['a high of 0', { high: 0, low: 5650 }],
    ['a low of 0', { high: 5750, low: 0 }],
    ['a NaN high', { high: Number.NaN, low: 5650 }],
    ['a NaN low', { high: 5750, low: Number.NaN }],
    ['an infinite high', { high: Number.POSITIVE_INFINITY, low: 5650 }],
  ])('reads null when one of the five days has %s', (_label, bad) => {
    expect(fiveDayRV([...FIVE.slice(1), bad])).toBeNull();
  });
});
