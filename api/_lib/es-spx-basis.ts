/**
 * ES-SPX basis readers: the futures-over-cash spread measured from same-minute
 * bars in Neon, for the analyze context.
 *
 * ES trades above SPX by its carry (interest minus dividends to expiry), so
 * the size of the basis is not a signal; its change since the session's open
 * is. Every reader pairs an SPX row (`index_candles_1m`, `symbol = 'SPX'`,
 * `market_time = 'r'`) with the ES row (`futures_bars`, `symbol = 'ES'`) that
 * has the same bar start, as `computeEsBasisChange5m` in `gamma-detector.ts`
 * does, and takes `esClose - spxClose`. Pairing by bar start (not by "latest
 * of each") keeps the two legs on the same minute: the 5-minute snapshot cron
 * and a click-time quote sit 1-7 minutes apart, which alone moves the basis
 * past any useful threshold.
 *
 * Each reader reduces its paired bars to a median, never a single minute:
 * today's SPX candles are SPY bars times a live SPX/SPY ratio, and that ratio
 * is wrong at the session's final bar every day and now and then mid-session.
 * Either reader returns null with fewer than MIN_PAIRS pairs.
 *
 * Closed bars only: a bar counts when `ts + 1 min <= asOf`, so a replay at a
 * given `asOf` sees what a live run saw.
 *
 * The readers don't catch: their caller owns the try, and an error there is
 * logged and reported where the result is used. No `withDbRetry`, as the
 * futures-context reader beside them doesn't use one either.
 *
 * Spec: docs/superpowers/specs/2026-12-07-es-spx-basis-design.md
 */

import type { NeonQueryFunction } from '@neondatabase/serverless';
import { z } from 'zod';
import logger from './logger.js';
import { getETMarketOpenUtcIso } from '../../src/utils/timezone.js';

type Sql = NeonQueryFunction<false, false>;

const MINUTE_MS = 60_000;

/** A reading needs at least this many paired bars. */
const MIN_PAIRS = 3;

/** Bars in a reading: the 5 minutes ending at `asOf`, or the session's first 5. */
const WINDOW_MINUTES = 5;

/**
 * One paired minute as the join returns it. Neon hands back `timestamp` as a
 * Date and a `float8` as a number; a row whose closes are not finite numbers
 * above zero (a NULL, NaN, Infinity, 0 or a negative) fails here and is not a
 * pair. Neither ES nor SPX prints at or below zero, so such a close is a bad
 * bar, and it would put a basis of thousands of points into the median.
 */
const pairRowSchema = z.object({
  ts: z.coerce.date(),
  spx_close: z.number().positive(),
  es_close: z.number().positive(),
});

interface BasisPair {
  ts: Date;
  basis: number;
}

export interface CurrentBasis {
  /** Median of esClose − spxClose over the paired closed bars. */
  basis: number;
  /** Start of the newest paired bar. */
  newestTs: Date;
}

/**
 * Validate the join's rows into pairs. Rows that fail the schema are dropped
 * with one warning naming how many, so schema drift shows up in the logs.
 */
function toPairs(rawRows: readonly unknown[]): BasisPair[] {
  const pairs: BasisPair[] = [];
  for (const raw of rawRows) {
    const parsed = pairRowSchema.safeParse(raw);
    if (parsed.success) {
      pairs.push({
        ts: parsed.data.ts,
        basis: parsed.data.es_close - parsed.data.spx_close,
      });
    }
  }
  const dropped = rawRows.length - pairs.length;
  if (dropped > 0) {
    logger.warn(
      { dropped, rows: rawRows.length },
      'es-spx-basis rows failed schema validation — dropping',
    );
  }
  return pairs;
}

/**
 * The median of `values`: the middle one of an odd count, the mean of the
 * middle two of an even count. The slice holds one value or two, so no index
 * can miss.
 */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.slice(
    Math.floor((sorted.length - 1) / 2),
    Math.floor(sorted.length / 2) + 1,
  );
  return middle.reduce((sum, v) => sum + v, 0) / middle.length;
}

/**
 * The median basis of `pairs` and the newest pair's bar start, or null with
 * fewer than MIN_PAIRS of them. The newest is the largest start, whatever the
 * row order.
 */
function summarize(pairs: readonly BasisPair[]): CurrentBasis | null {
  if (pairs.length < MIN_PAIRS) return null;
  return {
    basis: median(pairs.map((p) => p.basis)),
    newestTs: new Date(Math.max(...pairs.map((p) => p.ts.getTime()))),
  };
}

/**
 * The current ES-SPX basis: the median of `esClose − spxClose` over the paired
 * closed bars of the 5 minutes ending at `asOf`, with the newest paired bar's
 * start. Bar starts in `(asOf − 6 min, asOf − 1 min]`, which are the five bars
 * whose closes fall in `(asOf − 5 min, asOf]`. Null with fewer than 3 pairs.
 */
export async function readCurrentBasis(
  sql: Sql,
  asOf: Date,
): Promise<CurrentBasis | null> {
  const afterIso = new Date(
    asOf.getTime() - (WINDOW_MINUTES + 1) * MINUTE_MS,
  ).toISOString();
  const upToIso = new Date(asOf.getTime() - MINUTE_MS).toISOString();
  const rows = await sql`
    SELECT i."timestamp" AS ts,
           i.close::float8 AS spx_close,
           f.close::float8 AS es_close
    FROM index_candles_1m i
    JOIN futures_bars f ON f.symbol = 'ES' AND f.ts = i."timestamp"
    WHERE i.symbol = 'SPX' AND i.market_time = 'r'
      AND i."timestamp" > ${afterIso}::timestamptz
      AND i."timestamp" <= ${upToIso}::timestamptz
    ORDER BY i."timestamp"
  `;
  return summarize(toPairs(rows));
}

/**
 * The session's opening reference: the median of `esClose − spxClose` over the
 * paired bars of its first 5 minutes (bar starts in `[8:30 CT, 8:35 CT)`),
 * and, when `asOf` is given, only those closed by it (`ts <= asOf − 1 min`).
 * Null with fewer than 3 pairs, and for a date that is not YYYY-MM-DD (no
 * query). `date` is the ET calendar date; 8:30 CT is its 9:30 ET open.
 */
export async function readOpeningBasis(
  sql: Sql,
  date: string,
  asOf?: Date,
): Promise<number | null> {
  const openIso = getETMarketOpenUtcIso(date);
  if (openIso == null) return null;
  const endIso = new Date(
    Date.parse(openIso) + WINDOW_MINUTES * MINUTE_MS,
  ).toISOString();
  // The newest start that has closed by `asOf`. Without an asOf the cap is the
  // window's own end, which the `<` bound already stops at, so it removes
  // nothing.
  const capIso =
    asOf == null ? endIso : new Date(asOf.getTime() - MINUTE_MS).toISOString();
  const rows = await sql`
    SELECT i."timestamp" AS ts,
           i.close::float8 AS spx_close,
           f.close::float8 AS es_close
    FROM index_candles_1m i
    JOIN futures_bars f ON f.symbol = 'ES' AND f.ts = i."timestamp"
    WHERE i.symbol = 'SPX' AND i.market_time = 'r'
      AND i."timestamp" >= ${openIso}::timestamptz
      AND i."timestamp" < ${endIso}::timestamptz
      AND i."timestamp" <= ${capIso}::timestamptz
    ORDER BY i."timestamp"
  `;
  return summarize(toPairs(rows))?.basis ?? null;
}
