/**
 * ES-SPX basis readers: the futures-over-cash spread measured from same-minute
 * bars in Neon, for the analyze context.
 *
 * ES trades above SPX by its carry (interest minus dividends to expiry), so
 * the size of the basis is not a signal; its change since the session's open
 * is. The basis readers pair an SPX row (`index_candles_1m`, `symbol = 'SPX'`,
 * `market_time = 'r'`) with the ES row (`futures_bars`, `symbol = 'ES'`) that
 * has the same bar start, as `computeEsBasisChange5m` in `gamma-detector.ts`
 * does, and take `esClose - spxClose`. Pairing by bar start (not by "latest
 * of each") keeps the two legs on the same minute: the 5-minute snapshot cron
 * and a click-time quote sit 1-7 minutes apart, which alone moves the basis
 * past any useful threshold.
 *
 * Each of the two basis readers reduces its paired bars to a median, never a
 * single minute: today's SPX candles are SPY bars times a live SPX/SPY ratio,
 * and that ratio is wrong at the session's final bar every day and now and then
 * mid-session. Either returns null with fewer than MIN_PAIRS pairs.
 *
 * `readFirstMinute` is the exception, and reads one minute on purpose: the
 * closes of the session's 8:30 CT bar, SPX and ES apart, for the overnight gap
 * block (which converts ES levels to SPX terms by the basis at that bar and
 * prints the SPX close as the cash open). Neither print needs the other.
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

/**
 * The one row of a first-minute lookup. The same rule as a pair's closes: a
 * close that is not a finite number above zero is a bad bar, and its print is
 * null.
 */
const closeRowSchema = z.object({
  close: z.number().positive(),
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

/** The closes of a session's 8:30 CT bars; a side with no usable bar is null. */
export interface FirstMinute {
  /** Close of the SPX 1-minute bar that starts at 8:30 CT. */
  spx830: number | null;
  /** Close of the ES front-month 1-minute bar that starts at 8:30 CT. */
  es830: number | null;
}

/** One warning naming how many rows failed the schema, so drift shows up. */
function warnDropped(dropped: number, rows: number): void {
  logger.warn(
    { dropped, rows },
    'es-spx-basis rows failed schema validation — dropping',
  );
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
  if (dropped > 0) warnDropped(dropped, rawRows.length);
  return pairs;
}

/**
 * The close of a first-minute lookup's row, or null when there is no row. A
 * row that fails the schema gives null too, with the same warning.
 */
function toClose(rawRows: readonly unknown[]): number | null {
  const [raw] = rawRows;
  if (raw === undefined) return null;
  const parsed = closeRowSchema.safeParse(raw);
  if (parsed.success) return parsed.data.close;
  warnDropped(1, rawRows.length);
  return null;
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

/**
 * The closes of the session's 8:30 CT bars, SPX and ES: the SPX regular-session
 * row of `index_candles_1m` and the ES row of `futures_bars` that start at that
 * instant. Each side is null when it has no usable bar, and does not depend on
 * the other. `date` is the ET calendar date; 8:30 CT is its 9:30 ET open, and a
 * date that is not YYYY-MM-DD gives both null with no query.
 *
 * The close, not the open: the SPX bar opens on the index's first calculation,
 * which still carries prior closes for stocks that have not yet traded (a mean
 * 7.0 pts, up to 33.6, from the SPY-derived open on the saved Schwab sessions),
 * while the two closes are one instant after a minute of trading on both sides.
 *
 * With `asOf` set, a bar counts only when it has closed by then (`ts + 1 min
 * <= asOf`). Both bars start at the open, so one comparison does it: an asOf
 * before 8:31:00 CT gives both null with no query.
 */
export async function readFirstMinute(
  sql: Sql,
  date: string,
  asOf?: Date,
): Promise<FirstMinute> {
  const none: FirstMinute = { spx830: null, es830: null };
  const openIso = getETMarketOpenUtcIso(date);
  if (openIso == null) return none;
  if (asOf != null && Date.parse(openIso) + MINUTE_MS > asOf.getTime()) {
    return none;
  }
  const [spxRows, esRows] = await Promise.all([
    sql`
      SELECT close::float8 AS close
      FROM index_candles_1m
      WHERE symbol = 'SPX' AND market_time = 'r'
        AND "timestamp" = ${openIso}::timestamptz
      LIMIT 1
    `,
    sql`
      SELECT close::float8 AS close
      FROM futures_bars
      WHERE symbol = 'ES' AND ts = ${openIso}::timestamptz
      LIMIT 1
    `,
  ]);
  return { spx830: toClose(spxRows), es830: toClose(esRows) };
}
