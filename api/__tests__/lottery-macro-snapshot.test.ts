// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LotteryFireRecord } from '../_lib/lottery-finder.js';
import {
  createSqlRouter,
  type SqlCall,
  type SqlRouter,
} from './helpers/sql-router.js';

// The real withDbRetry behind a spy, so a test can read the retry budget each
// query was given.
vi.mock('../_lib/db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/db.js')>();
  return { ...actual, withDbRetry: vi.fn(actual.withDbRetry) };
});

import { withDbRetry } from '../_lib/db.js';
import {
  EMPTY_MACRO,
  fetchMacroSnapshot,
} from '../_lib/lottery-macro-snapshot.js';

const mockSql = vi.fn();

const ROUTES = {
  flowData: /FROM flow_data/,
  spotExposures: /FROM spot_exposures/,
  strikeExposures: /FROM strike_exposures/,
} as const;
type Route = keyof typeof ROUTES;
let router: SqlRouter<Route>;

// The instant the reads are bounded by. Deliberately not the record's own
// trigger time, so a read bounded by the record would show.
const AS_OF = new Date('2026-05-01T14:00:00.000Z');

// fetchMacroSnapshot reads only the ticker and the strike off the record.
function fire(underlyingSymbol: string, strike = 600): LotteryFireRecord {
  return {
    underlyingSymbol,
    strike,
    triggerTimeCt: new Date('2026-05-01T13:31:00.000Z'),
  } as LotteryFireRecord;
}

/** NUMERIC columns arrive from Neon as strings. */
function flowRow(source: string, ncp: string, npp: string) {
  return { source, ncp, npp };
}

/** A call's SQL with its bound values put back and its whitespace collapsed. */
function boundSql(call: SqlCall<Route>): string {
  return call.text
    .replace(/\$(\d+)/g, (_, n: string) => String(call.params[Number(n) - 1]))
    .replace(/\s+/g, ' ')
    .trim();
}

beforeEach(() => {
  vi.resetAllMocks();
  router = createSqlRouter(mockSql, ROUTES);
});

afterEach(() => {
  router.assertNoUnmatched();
});

describe('fetchMacroSnapshot', () => {
  it('parses the three queries into a MacroSnapshot', async () => {
    router.on('flowData', [
      flowRow('market_tide', '1000', '400'),
      flowRow('market_tide_otm', '900', '50'),
      flowRow('spx_flow', '700', '1000'),
      flowRow('spy_etf_tide', '500', '20'),
      flowRow('qqq_etf_tide', '10', '200'),
      flowRow('zero_dte_greek_flow', '-30', '-100'),
    ]);
    router.on('spotExposures', [
      { gamma_oi: '11.5', gamma_vol: '-22', charm_oi: '33', vanna_oi: '44.25' },
    ]);
    router.on('strikeExposures', [
      {
        strike: '601',
        call_minus_put: '1.5',
        call_ask_minus_bid: '-2.5',
        put_ask_minus_bid: '3',
      },
    ]);

    const macro = await fetchMacroSnapshot(mockSql, fire('SPY'), AS_OF);

    expect(macro).toEqual({
      mkt_tide_ncp: 1000,
      mkt_tide_npp: 400,
      mkt_tide_diff: 600,
      mkt_tide_otm_diff: 850,
      spx_flow_diff: -300,
      spy_etf_diff: 480,
      qqq_etf_diff: -190,
      zero_dte_diff: 70,
      spx_spot_gamma_oi: 11.5,
      spx_spot_gamma_vol: -22,
      spx_spot_charm_oi: 33,
      spx_spot_vanna_oi: 44.25,
      gex_strike_call_minus_put: 1.5,
      gex_strike_call_ask_minus_bid: -2.5,
      gex_strike_put_ask_minus_bid: 3,
      gex_strike_actual_strike: 601,
    });
    // The spot read is always the SPX row; the strike read is the fire's own
    // ticker, near the fire's strike.
    expect(boundSql(router.calls('spotExposures')[0]!)).toContain(
      "ticker = 'SPX'",
    );
    const strikeSql = boundSql(router.calls('strikeExposures')[0]!);
    expect(strikeSql).toContain('ticker = SPY ');
    expect(strikeSql).toContain(
      'ABS(strike - 600::numeric) / NULLIF(600::numeric, 0) <= 0.01',
    );
  });

  it('keeps the first (newest) row of each flow source', async () => {
    router.on('flowData', [
      flowRow('market_tide', '50', '10'),
      flowRow('market_tide', '999', '1'),
    ]);

    const macro = await fetchMacroSnapshot(mockSql, fire('SNDK'), AS_OF);

    expect(macro).toEqual({
      ...EMPTY_MACRO,
      mkt_tide_ncp: 50,
      mkt_tide_npp: 10,
      mkt_tide_diff: 40,
    });
  });

  it('leaves every field null when no query returns a row', async () => {
    const macro = await fetchMacroSnapshot(mockSql, fire('SPY'), AS_OF);

    expect(Object.values(EMPTY_MACRO)).toEqual(Array(16).fill(null));
    expect(macro).toEqual(EMPTY_MACRO);
  });

  it('leaves a spot or strike value null when its column is null', async () => {
    router.on('spotExposures', [
      { gamma_oi: null, gamma_vol: null, charm_oi: null, vanna_oi: null },
    ]);
    router.on('strikeExposures', [
      {
        strike: '600',
        call_minus_put: null,
        call_ask_minus_bid: null,
        put_ask_minus_bid: null,
      },
    ]);

    const macro = await fetchMacroSnapshot(mockSql, fire('QQQ'), AS_OF);

    expect(macro).toEqual({ ...EMPTY_MACRO, gex_strike_actual_strike: 600 });
  });

  it('skips the strike query for a ticker outside TICKERS_WITH_GEX_STRIKE', async () => {
    const macro = await fetchMacroSnapshot(mockSql, fire('SNDK'), AS_OF);

    expect(router.counts()).toEqual({ flowData: 1, spotExposures: 1 });
    expect(macro.gex_strike_actual_strike).toBeNull();
  });

  it('bounds every read by asOf', async () => {
    await fetchMacroSnapshot(mockSql, fire('SPY'), AS_OF);

    const calls = router.calls();
    expect(calls.map((c) => c.route)).toEqual([
      'flowData',
      'spotExposures',
      'strikeExposures',
    ]);
    const iso = AS_OF.toISOString();
    for (const call of calls) {
      expect(boundSql(call), call.route).toContain(
        `timestamp <= ${iso} AND timestamp >= ${iso}::timestamptz - INTERVAL '30 minutes'`,
      );
    }
  });

  it.each(['flowData', 'spotExposures', 'strikeExposures'] as const)(
    'rejects when the %s query rejects after its retries',
    async (route) => {
      // Not a transient message, so the real withDbRetry rethrows at once.
      const err = new Error('relation does not exist');
      router.on(route, err);

      await expect(
        fetchMacroSnapshot(mockSql, fire('SPY'), AS_OF),
      ).rejects.toBe(err);
      // Each of the three queries gets two retries, 10 s an attempt.
      expect(vi.mocked(withDbRetry).mock.calls).toEqual([
        [expect.any(Function), 2, 10_000],
        [expect.any(Function), 2, 10_000],
        [expect.any(Function), 2, 10_000],
      ]);
    },
  );
});
