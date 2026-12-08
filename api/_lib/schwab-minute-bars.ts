/**
 * Schwab `/pricehistory` one-minute bars: the request window, the request path,
 * the payload check and the session windowing. Used by every job that settles
 * a symbol's bars from Schwab's series: the NYSE market internals
 * (`market-internals-settle.ts`) and the index candles.
 *
 * This module holds only helpers that do not depend on which symbol family
 * they serve. What a symbol's bars mean (the $TICK clamp, what to do with an
 * all-zero bar, how many bars make a complete session, where they are written)
 * is each caller's to decide.
 */

import { z } from 'zod';

import { getETDateStr } from '../../src/utils/timezone.js';
import { sessionWindowIso } from './closed-buckets.js';

/**
 * The request window reaches this far before the oldest open and after the
 * newest close, so a bound that turns out to be exclusive cannot cost the
 * 09:30 bar. The extra bars are out of session and dropped.
 */
export const FETCH_MARGIN_MS = 60 * 60_000;

export interface SettleCandle {
  open: number;
  high: number;
  low: number;
  close: number;
  /** Epoch ms of the bar's start. */
  datetime: number;
}

export type SettleFailureKind =
  | 'schwab_logged_out'
  | 'schwab_error'
  | 'empty_payload'
  | 'malformed_payload'
  /** A throw from our own parse or plan code: not Schwab's fault. */
  | 'unexpected';

/** Why a symbol's fetch could not be used, by name. */
export class SettleFailure extends Error {
  kind: SettleFailureKind;
  constructor(kind: SettleFailureKind, message: string) {
    super(message);
    this.name = 'SettleFailure';
    this.kind = kind;
  }
}

// ── The request ─────────────────────────────────────────────

/** First open and last close of `sessions` (oldest first, non-empty), as ISO. */
export function sessionSpan(sessions: readonly string[]): {
  openIso: string;
  closeIso: string;
} {
  const first = sessions[0];
  const last = sessions.at(-1);
  if (first === undefined || last === undefined) {
    throw new Error('sessionSpan: no sessions');
  }
  return {
    openIso: sessionWindowIso(first).openIso,
    closeIso: sessionWindowIso(last).closeIso,
  };
}

/** The request window for `sessions`: their span plus FETCH_MARGIN_MS each side. */
export function fetchWindow(sessions: readonly string[]): {
  startMs: number;
  endMs: number;
} {
  const { openIso, closeIso } = sessionSpan(sessions);
  return {
    startMs: Date.parse(openIso) - FETCH_MARGIN_MS,
    endMs: Date.parse(closeIso) + FETCH_MARGIN_MS,
  };
}

/** Schwab path and query for `symbol`'s 1-minute bars between two instants. */
export function pricehistoryPath(
  symbol: string,
  startMs: number,
  endMs: number,
): string {
  const params = new URLSearchParams({
    symbol,
    periodType: 'day',
    frequencyType: 'minute',
    frequency: '1',
    startDate: String(startMs),
    endDate: String(endMs),
    needExtendedHoursData: 'false',
    needPreviousClose: 'false',
  });
  return `/pricehistory?${params.toString()}`;
}

// ── The payload ─────────────────────────────────────────────

const payloadSchema = z.object({
  empty: z.boolean().optional(),
  candles: z.array(z.unknown()),
});

const candleSchema = z.object({
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
  datetime: z.number(),
});

/**
 * The usable candles of a Schwab pricehistory answer. A body that is not
 * `{ candles: [...] }` throws `malformed_payload`; no candle at all (the list
 * is empty, or Schwab says `empty`) throws `empty_payload`, as does a list
 * where none is usable. A single candle with a missing or non-finite field is
 * dropped and counted in `malformed`.
 */
export function parsePriceHistory(body: unknown): {
  candles: SettleCandle[];
  malformed: number;
} {
  const payload = payloadSchema.safeParse(body);
  if (!payload.success) {
    throw new SettleFailure(
      'malformed_payload',
      'Schwab pricehistory payload has no candles list',
    );
  }
  if (payload.data.empty === true || payload.data.candles.length === 0) {
    throw new SettleFailure(
      'empty_payload',
      'Schwab pricehistory returned no candles',
    );
  }
  const candles: SettleCandle[] = [];
  for (const raw of payload.data.candles) {
    const parsed = candleSchema.safeParse(raw);
    if (parsed.success) candles.push(parsed.data);
  }
  if (candles.length === 0) {
    throw new SettleFailure(
      'malformed_payload',
      `Schwab pricehistory returned ${payload.data.candles.length} candles and none is usable`,
    );
  }
  return { candles, malformed: payload.data.candles.length - candles.length };
}

/**
 * An all-zero bar: open, high, low and close all 0. Both callers (the NYSE
 * internals and the index candles) reject one as no data. The predicate is
 * shared; whether to drop it, and what an incomplete session then means, is
 * each caller's rule (`sessionBars` keeps it).
 */
export const isAllZero = (c: SettleCandle): boolean =>
  c.open === 0 && c.high === 0 && c.low === 0 && c.close === 0;

// ── The session windowing ───────────────────────────────────

/**
 * `candles` split into the regular-session bars of each of `sessions` (ET
 * trading days, `YYYY-MM-DD`): from the 09:30 ET open up to, not including,
 * the close (16:00 ET, or 13:00 ET on an early-close day:
 * `sessionWindowIso`). Every requested session has an entry, empty when no bar
 * fell in it. Within a session the bars are one per timestamp, oldest first;
 * a bar that repeats a timestamp replaces the earlier one and is counted in
 * `duplicates`. Every other candle (extended hours, a day that was not
 * requested) is counted in `outOfSession`. An all-zero bar is kept: whether
 * it is valid is the caller's rule. Pure.
 */
export function sessionBars(
  candles: readonly SettleCandle[],
  sessions: readonly string[],
): {
  bySession: Map<string, SettleCandle[]>;
  outOfSession: number;
  duplicates: number;
} {
  const buckets = new Map(
    sessions.map((day) => {
      const { openIso, closeIso } = sessionWindowIso(day);
      return [
        day,
        {
          open: Date.parse(openIso),
          close: Date.parse(closeIso),
          byTime: new Map<number, SettleCandle>(),
        },
      ] as const;
    }),
  );

  let outOfSession = 0;
  let duplicates = 0;
  for (const candle of candles) {
    const bucket = buckets.get(getETDateStr(new Date(candle.datetime)));
    if (
      bucket === undefined ||
      candle.datetime < bucket.open ||
      candle.datetime >= bucket.close
    ) {
      outOfSession++;
      continue;
    }
    if (bucket.byTime.has(candle.datetime)) duplicates++;
    bucket.byTime.set(candle.datetime, candle);
  }

  const bySession = new Map<string, SettleCandle[]>();
  for (const [day, bucket] of buckets) {
    bySession.set(
      day,
      [...bucket.byTime.values()].sort((a, b) => a.datetime - b.datetime),
    );
  }
  return { bySession, outOfSession, duplicates };
}
