// @vitest-environment node

/**
 * api/_lib/strike-exposure-request.ts: the ticker windows, the expiry rule and
 * the request path that fetch-strike-exposure (the live cron) and
 * scripts/backfill-strike-exposure.ts (a past date) share. The cron's own
 * tests cover them through the handler; this file pins them directly.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

// The real calendar's longest closed run is four days, so the ten-step bound
// in getNextTradingDay is only reachable with a calendar that never opens. The
// wrapper delegates to the real function; one test overrides it.
vi.mock('../../src/data/marketHours.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/data/marketHours.js')>();
  return { ...actual, isTradingDay: vi.fn(actual.isTradingDay) };
});

import { isTradingDay } from '../../src/data/marketHours.js';
import {
  ATM_RANGE_BY_TICKER,
  getExpiriesToFetch,
  getNextTradingDay,
  strikeExposurePath,
} from '../_lib/strike-exposure-request.js';
import { ZERO_GAMMA_TICKERS } from '../_lib/zero-gamma-tickers.js';

const { isTradingDay: realIsTradingDay } = await vi.importActual<
  typeof import('../../src/data/marketHours.js')
>('../../src/data/marketHours.js');

afterEach(() => {
  vi.mocked(isTradingDay).mockImplementation(realIsTradingDay);
});

describe('ATM_RANGE_BY_TICKER', () => {
  it('has one range per zero-gamma ticker: SPX 200, SPY 20, QQQ 20', () => {
    expect(ATM_RANGE_BY_TICKER).toEqual({ SPX: 200, SPY: 20, QQQ: 20 });
    expect(Object.keys(ATM_RANGE_BY_TICKER).sort()).toEqual(
      [...ZERO_GAMMA_TICKERS].sort(),
    );
  });
});

describe('getNextTradingDay', () => {
  it.each([
    ['a weekday', '2026-03-24', '2026-03-25'],
    ['a Friday goes to Monday', '2026-03-27', '2026-03-30'],
    [
      'a Friday before a Monday holiday (Labor Day)',
      '2026-09-04',
      '2026-09-08',
    ],
    [
      'the day before a Friday holiday (Independence Day observed)',
      '2026-07-02',
      '2026-07-06',
    ],
    ['a Saturday', '2026-03-28', '2026-03-30'],
  ])('%s: %s -> %s', (_name, today, next) => {
    expect(getNextTradingDay(today)).toBe(next);
  });

  it('throws when no trading day opens within ten days', () => {
    vi.mocked(isTradingDay).mockReturnValue(false);
    expect(() => getNextTradingDay('2026-03-24')).toThrow(
      'getNextTradingDay: no trading day within 10 days of 2026-03-24',
    );
  });
});

describe('getExpiriesToFetch', () => {
  it('SPX: the day and the next trading day', () => {
    expect(getExpiriesToFetch('SPX', '2026-03-24')).toEqual([
      '2026-03-24',
      '2026-03-25',
    ]);
  });

  it('SPX before a holiday: the next trading day, not the holiday', () => {
    expect(getExpiriesToFetch('SPX', '2026-09-04')).toEqual([
      '2026-09-04',
      '2026-09-08',
    ]);
  });

  it.each(['SPY', 'QQQ'] as const)('%s: its primary expiry only', (ticker) => {
    expect(getExpiriesToFetch(ticker, '2026-03-24')).toEqual(['2026-03-24']);
  });
});

describe('strikeExposurePath', () => {
  it('asks for one expiry inside spot ± range, rounded out, at the page limit', () => {
    const url = new URL(
      strikeExposurePath('SPX', '2026-03-24', 5800.5),
      'https://uw.test',
    );
    expect(url.pathname).toBe('/stock/SPX/spot-exposures/expiry-strike');
    expect(url.searchParams.get('expirations[]')).toBe('2026-03-24');
    // 5800.5 - 200 = 5600.5 rounds down; 5800.5 + 200 = 6000.5 rounds up.
    expect(url.searchParams.get('min_strike')).toBe('5600');
    expect(url.searchParams.get('max_strike')).toBe('6001');
    expect(url.searchParams.get('limit')).toBe('500');
    expect(url.searchParams.has('date')).toBe(false);
  });

  it('uses the ticker range: SPY and QQQ are ± 20', () => {
    const spy = new URL(
      strikeExposurePath('SPY', '2026-03-24', 580),
      'https://uw.test',
    );
    expect(spy.searchParams.get('min_strike')).toBe('560');
    expect(spy.searchParams.get('max_strike')).toBe('600');
  });

  it('keeps the live parameter order, with the date last when asked for a past session', () => {
    expect(strikeExposurePath('QQQ', '2026-03-24', 500)).toBe(
      '/stock/QQQ/spot-exposures/expiry-strike?expirations%5B%5D=2026-03-24&min_strike=480&max_strike=520&limit=500',
    );
    expect(strikeExposurePath('QQQ', '2026-03-24', 500, '2026-03-24')).toBe(
      '/stock/QQQ/spot-exposures/expiry-strike?expirations%5B%5D=2026-03-24&min_strike=480&max_strike=520&limit=500&date=2026-03-24',
    );
  });
});
