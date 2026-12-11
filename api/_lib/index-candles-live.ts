/**
 * What the live index-candles cron writes for one symbol on one run (spec
 * docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md, section
 * 2.4): given the closed Schwab bars, the closed ETF bars, today's stored
 * rows, the untrusted minutes and the fallback ratio, it decides for every
 * closed regular minute whether to write a Schwab row, a fallback row (a
 * closed ETF bar times the ratio, `source = 'etf_live'`), a demotion of a
 * stored Schwab row the run does not trust, or nothing, and counts each case
 * for the report.
 *
 * Everything here is pure: no clock, no I/O, no module state. The cron reads
 * the inputs, calls this once per symbol, and writes the three row lists
 * under their own fences (`index_candles_1m.source IS NOT NULL` for
 * `schwabRows`, `= 'etf_live'` for `fallbackRows`, `= 'schwab'` for
 * `demoteRows`).
 *
 * A stored row with a NULL `source` (written before migration #216) and a row
 * with `source = 'etf_fit'` are never touched: only the history runbooks
 * rewrite those.
 */

import {
  MINUTE_MS,
  ohlcDiffers,
  regularMinutes,
  type EtfBar,
  type IndexBarRow,
  type StoredBar,
  type StoredSymbol,
} from './index-bar-rules.js';
import { fallbackBar } from './index-fallback-ratio.js';
import type { SettleCandle } from './schwab-minute-bars.js';

/**
 * A stored Schwab row is rewritten when its values changed and its minute is
 * within this many minutes of the run's minute. The probe saw no bar change
 * after its close, so the window is a margin for a few missed runs.
 */
export const REWRITE_MINUTES = 10;

/** The streak alert watches this many of the latest closed minutes. */
export const STREAK_MINUTES = 5;

export interface LiveSymbolInput {
  symbol: StoredSymbol;
  /** ET trading day, `YYYY-MM-DD`. */
  day: string;
  /** The run's clock, epoch ms. */
  nowMs: number;
  /**
   * `closedSchwabBars`' bars: closed, regular-session, non-zero. NULL when
   * the Schwab call failed, which decides exactly like no bars.
   */
  schwab: readonly SettleCandle[] | null;
  /** `closedSchwabBars`' held-back minute (its start), or NULL. */
  heldBack: number | null;
  /** Closed regular ETF bars, keyed by the bar's start in epoch ms. */
  etf: ReadonlyMap<number, EtfBar>;
  /** Today's stored regular-session rows, keyed the same way. */
  stored: ReadonlyMap<number, StoredBar>;
  /** `untrustedMinutes`' answer. */
  untrusted: ReadonlySet<number>;
  /**
   * A usable `referenceRatio`, `quoteRatio` or `priorSessionRatio`, or NULL
   * when there is none.
   */
  ratio: number | null;
  /**
   * True when a stored untrusted Schwab row is never demoted: it counts as
   * `untrustedKept` whatever the ratio. The cron sets it when the ratio is the
   * prior session's, which is good enough for a minute Schwab never delivered
   * but not for replacing a Schwab bar already held. Absent or false: the row
   * is demoted when a fallback bar can be made.
   */
  keepUntrusted?: boolean;
}

export interface LiveDecision {
  /** Rows to upsert with `source = 'schwab'`, oldest minute first. */
  schwabRows: IndexBarRow[];
  /** Fallback rows for minutes with no stored row, oldest first. */
  fallbackRows: IndexBarRow[];
  /** Fallback rows that overwrite a stored untrusted Schwab row, oldest first. */
  demoteRows: IndexBarRow[];
  counts: {
    /** Closed Schwab bars the run was given. */
    schwabBars: number;
    /** Schwab rows written this run (`schwabRows.length`). */
    written: number;
    /** The written Schwab rows that replaced an `etf_live` row. */
    replacedFallback: number;
    /** `fallbackRows.length`. */
    fallbackWritten: number;
    /** `demoteRows.length`. */
    demoted: number;
    /**
     * Stored untrusted Schwab rows left as they are: no fallback bar could be
     * made, or `keepUntrusted` is set.
     */
    untrustedKept: number;
    /** Written Schwab rows whose open, high, low or close changed. */
    revised: number;
    /** Minutes with no trusted Schwab bar and no fallback bar to write. */
    empty: number;
    /** Written Schwab rows whose minute had no closed ETF bar (volume not fresh). */
    etfNotClosed: number;
  };
  /**
   * Minutes (epoch ms, oldest first) of stored Schwab rows whose open, high,
   * low or close differ from Schwab's bar, outside the rewrite window. They
   * are not written: they raise the alert.
   */
  revisedOutsideWindow: number[];
  /**
   * After this run's writes, each of the last `STREAK_MINUTES` closed minutes
   * that has a stored or written row is `etf_live`. Empty minutes and the
   * held-back minute are skipped, not counted. False when fewer than
   * `STREAK_MINUTES` such minutes exist.
   */
  streakAllFallback: boolean;
}

/**
 * The volume a row carries: the closed ETF bar's, unless it has none (NULL) or
 * no bar is closed yet, then the stored row's, else 0. The stored volume is
 * read as a number: a driver returns BIGINT as a string. The nightly settle
 * (`index-candles-settle.ts`) uses the same rule.
 */
export const volumeFor = (
  etf: EtfBar | undefined,
  stored: StoredBar | undefined,
): number => etf?.volume ?? (stored === undefined ? 0 : Number(stored.volume));

/**
 * The row for a Schwab bar: `source = 'schwab'`, regular session. The nightly
 * settle (`index-candles-settle.ts`) builds its rows with this too.
 */
export function schwabRow(
  symbol: StoredSymbol,
  day: string,
  c: SettleCandle,
  volume: number,
): IndexBarRow {
  return {
    symbol,
    date: day,
    timestamp: new Date(c.datetime).toISOString(),
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume,
    market_time: 'r',
    source: 'schwab',
  };
}

/**
 * Decide every closed regular minute of `day`: the regular minutes that start
 * before the minute `nowMs` is in (the regular minutes all start before the
 * close, so the close needs no check of its own). The minute the clock is in
 * is never decided.
 *
 * Per minute, in order:
 *
 *   - the held-back minute is skipped: nothing is written or counted (Schwab
 *     has that bar, and the next run stores it);
 *   - a stored row with a NULL `source` or `etf_fit` is skipped the same way.
 *     No branch below acts on such a row: each one matches a missing row or
 *     names the source it rewrites, so the row is left alone without a check
 *     of its own;
 *   - a trusted Schwab bar (one the run has, and `untrusted` lacks) is written
 *     when the row is missing or `etf_live`, or when the row is `schwab`, its
 *     OHLC or volume differ and the minute is within `REWRITE_MINUTES` of the
 *     run's minute. An OHLC difference further back is listed in
 *     `revisedOutsideWindow` and left alone, a volume-only difference there is
 *     ignored;
 *   - with no trusted Schwab bar, a missing row gets the fallback bar when the
 *     ETF has a closed bar and there is a `ratio`, else it counts `empty`;
 *   - a stored `schwab` row whose minute is untrusted is overwritten with the
 *     fallback bar (a demotion), else it counts `untrustedKept`. With
 *     `keepUntrusted` it is never overwritten: it counts `untrustedKept`.
 *
 * Volume of every row written: the ETF bar's when it is not NULL, else the
 * stored row's, else 0.
 */
export function decideLiveWrites(input: LiveSymbolInput): LiveDecision {
  const { symbol, day, nowMs, heldBack, etf, stored, untrusted, ratio } = input;
  const keepUntrusted = input.keepUntrusted === true;
  const bars = new Map((input.schwab ?? []).map((c) => [c.datetime, c]));
  const runMinute = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  const windowStart = runMinute - REWRITE_MINUTES * MINUTE_MS;
  const closed = regularMinutes(day).filter((m) => m < runMinute);

  const decision: LiveDecision = {
    schwabRows: [],
    fallbackRows: [],
    demoteRows: [],
    counts: {
      schwabBars: input.schwab?.length ?? 0,
      written: 0,
      replacedFallback: 0,
      fallbackWritten: 0,
      demoted: 0,
      untrustedKept: 0,
      revised: 0,
      empty: 0,
      etfNotClosed: 0,
    },
    revisedOutsideWindow: [],
    streakAllFallback: false,
  };
  const { counts } = decision;
  /** What each minute written this run is now stored as. */
  const wrote = new Map<number, 'schwab' | 'etf_live'>();

  const writeSchwab = (m: number, bar: SettleCandle, volume: number): void => {
    decision.schwabRows.push(schwabRow(symbol, day, bar, volume));
    wrote.set(m, 'schwab');
    counts.written += 1;
    if (!etf.has(m)) counts.etfNotClosed += 1;
  };

  /** The fallback bar for a minute's ETF bar, or NULL when none can be made. */
  const fallbackFor = (
    etfBar: EtfBar | undefined,
    row: StoredBar | undefined,
  ): IndexBarRow | null =>
    etfBar === undefined || ratio === null
      ? null
      : {
          ...fallbackBar(symbol, day, etfBar, ratio),
          volume: volumeFor(etfBar, row),
        };

  for (const m of closed) {
    // Schwab has the held-back bar, and the next run stores it.
    if (m === heldBack) continue;

    const row = stored.get(m);
    const bar = bars.get(m);
    const etfBar = etf.get(m);

    if (bar !== undefined && !untrusted.has(m)) {
      const volume = volumeFor(etfBar, row);
      if (row === undefined || row.source === 'etf_live') {
        writeSchwab(m, bar, volume);
        if (row !== undefined) counts.replacedFallback += 1;
      } else if (row.source === 'schwab') {
        const ohlcChanged = ohlcDiffers(bar, row);
        // A volume from the driver may be a string (BIGINT): compare numbers.
        if (!ohlcChanged && volume === Number(row.volume)) continue;
        if (m >= windowStart) {
          writeSchwab(m, bar, volume);
          if (ohlcChanged) counts.revised += 1;
        } else if (ohlcChanged) {
          decision.revisedOutsideWindow.push(m);
        }
      }
      continue;
    }

    if (row === undefined) {
      const fallback = fallbackFor(etfBar, row);
      if (fallback === null) {
        counts.empty += 1;
      } else {
        decision.fallbackRows.push(fallback);
        wrote.set(m, 'etf_live');
        counts.fallbackWritten += 1;
      }
    } else if (row.source === 'schwab' && untrusted.has(m)) {
      const fallback = keepUntrusted ? null : fallbackFor(etfBar, row);
      if (fallback === null) {
        counts.untrustedKept += 1;
      } else {
        decision.demoteRows.push(fallback);
        wrote.set(m, 'etf_live');
        counts.demoted += 1;
      }
    }
  }

  // The streak reads the minutes that have a row once the writes are in. An
  // empty minute is skipped, not counted against the streak: during a Schwab
  // failure the newest minute is often empty for a run (UW has not closed its
  // ETF bar yet), and a streak that needed it would never fire. The held-back
  // minute is skipped too: Schwab has its bar, and the next run stores it.
  const latest = closed
    .filter((m) => m !== heldBack && (wrote.has(m) || stored.has(m)))
    .slice(-STREAK_MINUTES);
  decision.streakAllFallback =
    latest.length === STREAK_MINUTES &&
    latest.every((m) => (wrote.get(m) ?? stored.get(m)?.source) === 'etf_live');
  return decision;
}

/**
 * Whether the decision would write a fallback bar or a demotion once it has a
 * ratio: some minute has no trusted Schwab bar and no stored row (or a stored
 * untrusted Schwab row) and the ETF has a closed bar to multiply. The cron
 * asks for a `/quotes` ratio only then, and only when it has no reference. It
 * reads the prior session's ratio only when this is still true with
 * `keepUntrusted` (a demotion alone does not count: that ratio never demotes).
 *
 * It runs the decision itself with a stand-in ratio, so the answer cannot
 * drift from what `decideLiveWrites` does.
 */
export function needsFallback(input: Omit<LiveSymbolInput, 'ratio'>): boolean {
  const { fallbackRows, demoteRows } = decideLiveWrites({ ...input, ratio: 1 });
  return fallbackRows.length > 0 || demoteRows.length > 0;
}
