/**
 * Types for the parts of scripts/_lib/candles-backfill.mjs that a TypeScript
 * script uses (scripts/_lib/etf-candle-refresh.ts, scripts/_lib/index-candle-
 * h2.ts). Keep in step with the module; a later step that imports more of it
 * declares that here.
 */

import type { Redis } from '@upstash/redis';

/** UW's cap on /stock/{ticker}/ohlc/{size} rows: an answer this long was cut short. */
export const UW_CANDLE_LIMIT: number;

/** Why a UW bar is left out of `toEtfRows`' and `toIndexRows`' rows, in the words a report gives for its count. */
export const DROPPED_BAR_REASONS: string;

/** One bar of UW's /stock/{ticker}/ohlc/1m answer: it always has a `start_time`. */
export interface UwCandleRow {
  start_time: string;
  [field: string]: unknown;
}

/**
 * What `fetchUwCandles` answers; it never throws. `status` of an error is
 * `http_<n>`, `network`, `timeout` or `malformed`.
 */
export type UwCandleOutcome =
  | { kind: 'ok'; rows: UwCandleRow[] }
  | { kind: 'empty' }
  | { kind: 'error'; status: string; detail: string };

/**
 * One UW GET /stock/{ticker}/ohlc/1m?date=&limit=2500 for an ET day. `waitForSlot`
 * is awaited before every attempt (a throttle; none by default).
 */
export function fetchUwCandles(
  apiKey: string,
  ticker: string,
  date: string,
  waitForSlot?: () => Promise<void>,
): Promise<UwCandleOutcome>;

/** An etf_candles_1m row as `toEtfRows` builds it: prices as UW sent them, volume whole or null. */
export interface EtfCandleRow {
  ticker: string;
  /** The minute's start, ISO. */
  timestamp: string;
  open: string | number;
  high: string | number;
  low: string | number;
  close: string | number;
  volume: number | null;
}

/**
 * UW bars as etf_candles_1m rows, oldest first, one a minute, for ET `date`.
 * `dropped` counts the bars left out: an unreadable start, another ET day, a
 * price or volume that is not a number, or a minute already taken.
 */
export function toEtfRows(
  ticker: string,
  date: string,
  bars: readonly UwCandleRow[],
): { rows: EtfCandleRow[]; dropped: number };

/** One Schwab daily candle: the close, and the day's high and low (null when Schwab's were not usable). */
export interface SchwabDailyCandle {
  close: number;
  high: number | null;
  low: number | null;
}

/**
 * Schwab's daily candles of `symbol` from `from` to `to` (ET dates), by ET
 * date, in one /pricehistory call. Throws on an HTTP error, a network error, a
 * body that is not a candle list, and a candle that is not on a trading day.
 */
export function fetchSchwabDailyCandles(
  accessToken: string,
  symbol: string,
  from: string,
  to: string,
): Promise<Map<string, SchwabDailyCandle>>;

/** One Schwab symbol's daily history: its closes and its daily ranges by ET date, or why there is none. */
export type SchwabHistory =
  | {
      closes: Map<string, number>;
      extremes: Map<string, { high: number; low: number }>;
    }
  | { failure: { kind: string; detail: string } };

/** The four histories a ratio needs, by Schwab symbol (`$SPX`, `$NDX`, `SPY`, `QQQ`). */
export type SchwabHistories = Map<string, SchwabHistory>;

/**
 * Schwab's daily history for the four symbols, `from` to `to`. It never throws:
 * a symbol whose call fails, or a token that cannot be had, is that symbol's
 * `failure`, which surfaces as the failed days that needed it.
 */
export function loadSchwabCloses(
  redis: Redis,
  credentials: { clientId: string; clientSecret: string },
  from: string,
  to: string,
): Promise<SchwabHistories>;
