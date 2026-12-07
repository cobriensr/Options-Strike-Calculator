// @vitest-environment node

import { describe, it, expect } from 'vitest';
import { computeCompleteness } from '../_lib/build-features-upsert.js';

describe('computeCompleteness', () => {
  it('is the fraction of countable keys that are not null', () => {
    expect(computeCompleteness({ date: '2026-04-14', a: 1, b: null })).toBe(
      0.5,
    );
  });

  it('rounds to two decimals', () => {
    expect(computeCompleteness({ a: 1, b: 1, c: null })).toBe(0.67);
  });

  it.each([
    ['an empty row', {}],
    [
      'only the date, the completeness, the creation time and a nullable key',
      {
        date: '2026-04-14',
        feature_completeness: 1,
        created_at: 'x',
        es_atm_iv: null,
      },
    ],
  ])('is 0, not NaN, for %s', (_name, features) => {
    expect(computeCompleteness(features)).toBe(0);
  });

  it('does not count a nullable key, whether it holds a value or null', () => {
    // es_atm_iv is in NULLABLE_FEATURE_KEYS: it neither adds to the keys nor
    // to the filled ones, so the result is that of `a` alone.
    expect(computeCompleteness({ a: 1, es_atm_iv: null })).toBe(1);
    expect(computeCompleteness({ a: null, es_atm_iv: 5 })).toBe(0);
  });
});
