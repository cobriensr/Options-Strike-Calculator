// @vitest-environment node

/**
 * api/_lib/zero-gamma-tickers.ts: the ticker list and the per-ticker primary
 * expiry. Pure functions, no mocks. The callers reach `getFrontNdxExpiry`
 * only on days before the month's third Friday, so the roll-forward arms
 * live here.
 */

import { describe, expect, it } from 'vitest';

import {
  ZERO_GAMMA_TICKERS,
  getFrontNdxExpiry,
  getPrimaryExpiry,
} from '../_lib/zero-gamma-tickers.js';

describe('ZERO_GAMMA_TICKERS', () => {
  it('lists SPX, SPY and QQQ; NDX was dropped on purpose', () => {
    expect([...ZERO_GAMMA_TICKERS]).toEqual(['SPX', 'SPY', 'QQQ']);
  });
});

describe('getFrontNdxExpiry', () => {
  // Third Fridays: 2026-04-17, 2026-05-15, 2026-12-18, 2027-01-15.
  it.each<[string, string, string]>([
    ['the first of the month', '2026-04-01', '2026-04-17'],
    ['a day before the third Friday', '2026-04-16', '2026-04-17'],
    ['an earlier day of the month', '2026-04-10', '2026-04-17'],
    [
      'the third Friday itself, which rolls to next month',
      '2026-04-17',
      '2026-05-15',
    ],
    ['a day after the third Friday', '2026-04-20', '2026-05-15'],
    ['the last day of the month', '2026-04-30', '2026-05-15'],
  ])('maps %s (%s) to %s', (_label, today, expected) => {
    expect(getFrontNdxExpiry(today)).toBe(expected);
  });

  it.each<[string, string]>([
    ['2026-12-18', '2027-01-15'],
    ['2026-12-20', '2027-01-15'],
    ['2026-12-31', '2027-01-15'],
  ])('rolls %s in December over the year end to %s', (today, expected) => {
    expect(getFrontNdxExpiry(today)).toBe(expected);
  });

  it('stays in December before the third Friday', () => {
    expect(getFrontNdxExpiry('2026-12-17')).toBe('2026-12-18');
  });

  it('keeps the year for a roll that does not cross the year end', () => {
    expect(getFrontNdxExpiry('2026-05-20')).toBe('2026-06-19');
  });
});

describe('getPrimaryExpiry', () => {
  it('gives NDX the front monthly expiry', () => {
    expect(getPrimaryExpiry('NDX', '2026-04-20')).toBe('2026-05-15');
    expect(getPrimaryExpiry('NDX', '2026-04-10')).toBe('2026-04-17');
  });

  it.each(['SPX', 'SPY', 'QQQ'] as const)(
    'gives %s today, since it has a daily expiry',
    (ticker) => {
      expect(getPrimaryExpiry(ticker, '2026-04-20')).toBe('2026-04-20');
    },
  );
});
