/**
 * Types for the parts of scripts/_lib/index-candle-fit.mjs that a TypeScript
 * script uses (scripts/_lib/index-candle-h2.ts). Keep in step with the module;
 * a later step that imports more of it declares that here.
 */

/** Where a day's minute prices came from: the tape tool's options tape (SPX) or NDXP put-call parity (NDX). */
export type SpotsSource = 'tape' | 'parity';

/** The price file source each symbol's fit needs. */
export const SOURCE_FOR: Readonly<Record<'SPX' | 'NDX', SpotsSource>>;

/**
 * What `readSpots` answers; it never throws. `minutes` maps a UTC epoch minute
 * to the price the tape tool derived for it. `reason` names the file, except
 * for a bad price (`bad price at minute <key>`).
 */
export type SpotsOutcome =
  | { ok: true; source: SpotsSource; minutes: Map<number, number> }
  | { ok: false; reason: string };

/**
 * Read `<dir>/<SYMBOL>-<date>-spots.json`. A file that is missing, unreadable,
 * not JSON, for another symbol or date, from another source, without minutes
 * or holding one bad minute key or price is `ok: false`.
 */
export function readSpots(
  dir: string,
  symbol: string,
  date: string,
): Promise<SpotsOutcome>;
