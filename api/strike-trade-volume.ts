/**
 * GET /api/strike-trade-volume
 *
 * Owner-or-guest read endpoint over `strike_trade_volume`. It was built
 * for the retired IV-anomaly detector's bid-side-surge exit signal; the
 * data is kept for future research, and no UI reads it today.
 *
 * Writer: from the 2026-12-17 session on, the uw-stream rollup
 * (`uw-stream/src/rollups.py`, passes `trade_volume_evening` and
 * `trade_volume_catchup`) fills the table from `ws_option_trades` after each
 * close. It replaced the `fetch-strike-trade-volume` cron, so earlier dates
 * are not comparable: the rollup writes about 12x the rows (Phase 0e,
 * 2026-12-14, 08:30-15:00 CT: 496,242 against 41,523; see
 * docs/superpowers/specs/2026-12-13-retire-ws-duplicated-crons-design.md).
 * The cron caught 13.1% of the tape's contracts across the 17 labels (6.0%
 * for SPXW, 63.7% for RUTW), so totals rise 7-8x overall and more on SPXW,
 * and it kept 30-47 strikes per label where the tape has 129-553. The SPXW,
 * NDXP and RUTW labels cover the weekly roots only: the websocket carries no
 * SPX-, NDX- or RUT-root trades.
 *
 * Two modes:
 *   1. **Bulk mode** (default): `?ticker=SPY&since=<ISO>` → returns all
 *      (strike, side, ts) tape rows for the ticker since `since`, in one
 *      query rather than N parallel per-key queries.
 *
 *   2. **Single-key mode**: `?ticker=SPY&strike=705&side=put&since=<ISO>` →
 *      returns one strike's time series since `since`.
 *
 * Note: `strike_trade_volume` has no `expiry` column, so there is no `expiry`
 * filter parameter. The rollup combines expiries, as the REST endpoint the
 * cron read (UW's flow-per-strike-intraday) did.
 */

import { getDb, withDbRetry } from './_lib/db.js';
import { withDbReader } from './_lib/request-scope.js';
import { setCacheHeaders } from './_lib/api-helpers.js';
import { strikeTradeVolumeQuerySchema } from './_lib/validation.js';
import type { StrikeIVTicker } from './_lib/constants.js';

// ── Public types ─────────────────────────────────────────────

export interface StrikeTradeVolumeSample {
  ts: string;
  bidSideVol: number;
  askSideVol: number;
  midVol: number;
  totalVol: number;
}

export interface StrikeTradeVolumeSeries {
  ticker: StrikeIVTicker;
  strike: number;
  side: 'call' | 'put';
  data: StrikeTradeVolumeSample[];
}

export interface StrikeTradeVolumeResponse {
  series: StrikeTradeVolumeSeries[];
}

// ── DB row shape ─────────────────────────────────────────────

type NumericFromDb = string | number | null;

interface RawVolumeRow {
  ticker: string;
  strike: NumericFromDb;
  side: string;
  ts: string | Date;
  bid_side_vol: NumericFromDb;
  ask_side_vol: NumericFromDb;
  mid_vol: NumericFromDb;
  total_vol: NumericFromDb;
}

function toIso(value: string | Date): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function parseNum(value: NumericFromDb): number {
  if (value == null) return 0;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function parseSide(value: string): 'call' | 'put' {
  return value === 'call' ? 'call' : 'put';
}

// ── Handler ──────────────────────────────────────────────────

export default withDbReader(
  '/api/strike-trade-volume',
  'strike_trade_volume',
  'owner-or-guest',
  async (req, res, done) => {
    const parseResult = strikeTradeVolumeQuerySchema.safeParse(req.query);
    if (!parseResult.success) {
      done({ status: 400 });
      res
        .status(400)
        .json({ error: 'Invalid query', issues: parseResult.error.issues });
      return;
    }
    const q = parseResult.data;

    const sql = getDb();
    const rows = (
      q.strike != null && q.side != null
        ? await withDbRetry(
            () => sql`
            SELECT ticker, strike, side, ts,
                   bid_side_vol, ask_side_vol, mid_vol, total_vol
            FROM strike_trade_volume
            WHERE ticker = ${q.ticker}
              AND strike = ${q.strike}
              AND side = ${q.side}
              AND ts >= ${q.since}
            ORDER BY ts ASC
          `,
            2,
            10_000,
          )
        : await withDbRetry(
            () => sql`
            SELECT ticker, strike, side, ts,
                   bid_side_vol, ask_side_vol, mid_vol, total_vol
            FROM strike_trade_volume
            WHERE ticker = ${q.ticker}
              AND ts >= ${q.since}
            ORDER BY strike ASC, side ASC, ts ASC
          `,
            2,
            10_000,
          )
    ) as RawVolumeRow[];

    // Group by (strike, side) → series
    const byKey = new Map<string, StrikeTradeVolumeSeries>();
    for (const r of rows) {
      const strike = parseNum(r.strike);
      const side = parseSide(r.side);
      const key = `${strike}:${side}`;
      let series = byKey.get(key);
      if (!series) {
        series = {
          ticker: q.ticker,
          strike,
          side,
          data: [],
        };
        byKey.set(key, series);
      }
      series.data.push({
        ts: toIso(r.ts),
        bidSideVol: parseNum(r.bid_side_vol),
        askSideVol: parseNum(r.ask_side_vol),
        midVol: parseNum(r.mid_vol),
        totalVol: parseNum(r.total_vol),
      });
    }

    const response: StrikeTradeVolumeResponse = {
      series: [...byKey.values()],
    };

    setCacheHeaders(res, 30);
    done({ status: 200 });
    res.status(200).json(response);
  },
);
