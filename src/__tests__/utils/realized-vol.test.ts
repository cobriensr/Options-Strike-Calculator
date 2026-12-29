// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { parkinsonRV } from '../../utils/realized-vol';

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
