/**
 * Types for the parts of scripts/_lib/index-candle-refit.mjs that a TypeScript
 * script uses (scripts/_lib/index-candle-h2.ts). Keep in step with the module;
 * a later step that imports more of it declares that here.
 */

import type { SchwabHistories } from './candles-backfill.mjs';
import type { SpotsSource } from './index-candle-fit.mjs';

/**
 * The one minute the 11-06 backfill wrote every summer row in, as `created_at`:
 * from (inclusive) to (exclusive), ISO.
 */
export const SUMMER_BACKFILL_WINDOW: Readonly<{ from: string; to: string }>;

/** An index_candles_1m row as `toIndexRows` maps it from a UW ETF bar: numbers, every session. */
export interface MappedIndexRow {
  symbol: string;
  /** The ET day, `YYYY-MM-DD`. */
  date: string;
  /** The minute's start, ISO. */
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  market_time: 'pr' | 'r' | 'po';
  spx_schwab_price: null;
  ndx_schwab_price: null;
}

/**
 * What `prepareRefitDay` answers: a day fetched, fitted, mapped and checked
 * (`ok: true`), or the reason it was skipped (`ok: false`, `kind` the failure
 * kind of a UW or Schwab problem, else `other`).
 */
export type PreparedRefitDay =
  | {
      ok: true;
      /** Every session's mapped rows, oldest first. */
      rows: MappedIndexRow[];
      /** The fitted index ÷ ETF ratio the rows carry. */
      ratio: number;
      /** Schwab's daily close ratio, the day's reference. */
      closeRatio: number;
      source: SpotsSource;
      /** Regular minutes present in both the ETF bars and the price file. */
      matched: number;
      scatter: number;
      /** Highest regular row high minus Schwab's daily high. */
      dh: number;
      /** Lowest regular row low minus Schwab's daily low. */
      dl: number;
      /** UW bars the mapper left out. */
      dropped: number;
    }
  | { ok: false; kind: string; reason: string };

/**
 * Fetch, fit, map and check one day for a refit, writing nothing: no Schwab
 * ratio, a price file that is missing or wrong (read before UW is asked), a UW
 * error, an empty or capped answer, a failed fit gate, a regular-bar count that
 * is not the session's, no Schwab daily range or a failed level check each give
 * `ok: false` with the reason. `sql` is taken and unused.
 */
export function prepareRefitDay(
  sql: unknown,
  args: {
    symbol: string;
    date: string;
    closes: SchwabHistories;
    uwKey: string;
    waitForSlot?: () => Promise<void>;
    spotsDir: string;
  },
): Promise<PreparedRefitDay>;
