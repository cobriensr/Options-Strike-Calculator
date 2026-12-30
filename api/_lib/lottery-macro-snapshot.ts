/**
 * The macro snapshot of one Lottery Finder fire: an asof read of flow_data,
 * spot_exposures and strike_exposures. Used per fire by fetchFireMacro
 * (api/_lib/lottery-fire-pipeline.ts), which maps a rejection to EMPTY_MACRO.
 */

import { withDbRetry } from './db.js';
import type { LotteryFireRecord } from './lottery-finder.js';

export type DbNumeric = string | number;
export type DbNullableNumeric = DbNumeric | null;

export interface FlowMacroRow {
  source: string;
  ncp: DbNumeric;
  npp: DbNumeric;
}

export interface SpotMacroRow {
  gamma_oi: DbNullableNumeric;
  gamma_vol: DbNullableNumeric;
  charm_oi: DbNullableNumeric;
  vanna_oi: DbNullableNumeric;
}

export interface StrikeMacroRow {
  strike: DbNumeric;
  call_minus_put: DbNullableNumeric;
  call_ask_minus_bid: DbNullableNumeric;
  put_ask_minus_bid: DbNullableNumeric;
}

/**
 * Macro snapshot pulled once per fire (asof lookup). All fields are
 * optional — many will be null on early-session fires before the
 * upstream ingest crons have populated their tables.
 */
export interface MacroSnapshot {
  mkt_tide_ncp: number | null;
  mkt_tide_npp: number | null;
  mkt_tide_diff: number | null;
  mkt_tide_otm_diff: number | null;
  spx_flow_diff: number | null;
  spy_etf_diff: number | null;
  qqq_etf_diff: number | null;
  zero_dte_diff: number | null;
  spx_spot_gamma_oi: number | null;
  spx_spot_gamma_vol: number | null;
  spx_spot_charm_oi: number | null;
  spx_spot_vanna_oi: number | null;
  gex_strike_call_minus_put: number | null;
  gex_strike_call_ask_minus_bid: number | null;
  gex_strike_put_ask_minus_bid: number | null;
  gex_strike_actual_strike: number | null;
}

export const EMPTY_MACRO: MacroSnapshot = {
  mkt_tide_ncp: null,
  mkt_tide_npp: null,
  mkt_tide_diff: null,
  mkt_tide_otm_diff: null,
  spx_flow_diff: null,
  spy_etf_diff: null,
  qqq_etf_diff: null,
  zero_dte_diff: null,
  spx_spot_gamma_oi: null,
  spx_spot_gamma_vol: null,
  spx_spot_charm_oi: null,
  spx_spot_vanna_oi: null,
  gex_strike_call_minus_put: null,
  gex_strike_call_ask_minus_bid: null,
  gex_strike_put_ask_minus_bid: null,
  gex_strike_actual_strike: null,
};

export const TICKERS_WITH_GEX_STRIKE = new Set([
  'SPX',
  'SPXW',
  'NDX',
  'NDXP',
  'SPY',
  'QQQ',
]);

// ============================================================
// Macro snapshot lookup — asof, NULLs tolerated.
// ============================================================

export interface DbClient {
  // Tagged-template SQL accessor — matches @neondatabase/serverless's
  // call signature without coupling to its concrete type so tests can
  // mock with a plain `vi.fn()`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<any[]>;
}

export async function fetchMacroSnapshot(
  db: DbClient,
  rec: LotteryFireRecord,
  asOf: Date,
): Promise<MacroSnapshot> {
  // Single round-trip per fire. flow_data + spot_exposures are required;
  // strike_exposures only matters for index/ETF tickers and is left null
  // otherwise.
  const flowQuery = withDbRetry(
    () =>
      db`
        SELECT source, ncp, npp
        FROM flow_data
        WHERE timestamp <= ${asOf.toISOString()}
          AND timestamp >= ${asOf.toISOString()}::timestamptz - INTERVAL '30 minutes'
          AND source IN (
            'market_tide', 'market_tide_otm', 'spx_flow',
            'spy_etf_tide', 'qqq_etf_tide', 'zero_dte_greek_flow'
          )
        ORDER BY timestamp DESC
        LIMIT 200
      ` as Promise<FlowMacroRow[]>,
    2,
    10_000,
  );

  const spotQuery = withDbRetry(
    () =>
      db`
        SELECT gamma_oi, gamma_vol, charm_oi, vanna_oi
        FROM spot_exposures
        WHERE ticker = 'SPX'
          AND timestamp <= ${asOf.toISOString()}
          AND timestamp >= ${asOf.toISOString()}::timestamptz - INTERVAL '30 minutes'
        ORDER BY timestamp DESC
        LIMIT 1
      ` as Promise<SpotMacroRow[]>,
    2,
    10_000,
  );

  const wantStrike = TICKERS_WITH_GEX_STRIKE.has(rec.underlyingSymbol);
  // Look up the closest stored strike (within ±1% of fire strike) for
  // SPX/SPXW/NDX/NDXP/SPY/QQQ. Other tickers don't have per-strike GEX
  // ingested, so we skip the query.
  const strikeQuery: Promise<StrikeMacroRow[]> = wantStrike
    ? withDbRetry(
        () =>
          db`
            SELECT
              strike,
              (call_gamma_oi - put_gamma_oi) AS call_minus_put,
              (call_gamma_ask - call_gamma_bid) AS call_ask_minus_bid,
              (put_gamma_ask - put_gamma_bid) AS put_ask_minus_bid
            FROM strike_exposures
            WHERE ticker = ${rec.underlyingSymbol}
              AND timestamp <= ${asOf.toISOString()}
              AND timestamp >= ${asOf.toISOString()}::timestamptz - INTERVAL '30 minutes'
              AND ABS(strike - ${rec.strike}::numeric) / NULLIF(${rec.strike}::numeric, 0) <= 0.01
            ORDER BY timestamp DESC, ABS(strike - ${rec.strike}::numeric) ASC
            LIMIT 1
          ` as Promise<StrikeMacroRow[]>,
        2,
        10_000,
      )
    : Promise.resolve<StrikeMacroRow[]>([]);

  const [flowRows, spotRows, strikeRows] = await Promise.all([
    flowQuery,
    spotQuery,
    strikeQuery,
  ]);

  // Reduce flowRows to one row per source (the most recent each).
  interface ParsedFlowRow {
    ncp: number;
    npp: number;
  }
  const latestBySource = new Map<string, ParsedFlowRow>();
  for (const r of flowRows) {
    if (latestBySource.has(r.source)) continue;
    latestBySource.set(r.source, {
      ncp: Number(r.ncp),
      npp: Number(r.npp),
    });
  }
  const tide = latestBySource.get('market_tide');
  const otm = latestBySource.get('market_tide_otm');
  const spxF = latestBySource.get('spx_flow');
  const spyE = latestBySource.get('spy_etf_tide');
  const qqqE = latestBySource.get('qqq_etf_tide');
  const zd = latestBySource.get('zero_dte_greek_flow');

  const spot = spotRows[0];
  const strikeRow = strikeRows[0];

  return {
    ...EMPTY_MACRO,
    mkt_tide_ncp: tide?.ncp ?? null,
    mkt_tide_npp: tide?.npp ?? null,
    mkt_tide_diff: tide ? tide.ncp - tide.npp : null,
    // For source='market_tide_otm', the OTM data lives in the regular
    // ncp/npp columns — the otm_ncp/otm_npp columns on flow_data are
    // vestigial and NULL for this source (verified 2026-05-13: 0/5,277
    // rows populated vs. 5,277/5,277 for ncp/npp). A prior form read
    // otm_ncp/otm_npp here and produced NULL on every row.
    mkt_tide_otm_diff: otm ? otm.ncp - otm.npp : null,
    spx_flow_diff: spxF ? spxF.ncp - spxF.npp : null,
    spy_etf_diff: spyE ? spyE.ncp - spyE.npp : null,
    qqq_etf_diff: qqqE ? qqqE.ncp - qqqE.npp : null,
    zero_dte_diff: zd ? zd.ncp - zd.npp : null,
    spx_spot_gamma_oi:
      spot && spot.gamma_oi != null ? Number(spot.gamma_oi) : null,
    spx_spot_gamma_vol:
      spot && spot.gamma_vol != null ? Number(spot.gamma_vol) : null,
    spx_spot_charm_oi:
      spot && spot.charm_oi != null ? Number(spot.charm_oi) : null,
    spx_spot_vanna_oi:
      spot && spot.vanna_oi != null ? Number(spot.vanna_oi) : null,
    gex_strike_call_minus_put:
      strikeRow && strikeRow.call_minus_put != null
        ? Number(strikeRow.call_minus_put)
        : null,
    gex_strike_call_ask_minus_bid:
      strikeRow && strikeRow.call_ask_minus_bid != null
        ? Number(strikeRow.call_ask_minus_bid)
        : null,
    gex_strike_put_ask_minus_bid:
      strikeRow && strikeRow.put_ask_minus_bid != null
        ? Number(strikeRow.put_ask_minus_bid)
        : null,
    gex_strike_actual_strike: strikeRow ? Number(strikeRow.strike) : null,
  };
}
