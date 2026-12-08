/**
 * What the nightly settle writes for one symbol and one session (spec docs/
 * superpowers/specs/2026-12-05-index-candles-schwab-design.md, section 4):
 *
 *   - `planSettleSession`, for each of the 5 sessions before the run's date:
 *     the session's full replacement by Schwab's bars, or nothing when the
 *     session is not complete;
 *   - `planFillPass`, for the run's own session: Schwab's bars written only
 *     into minutes that are missing or `etf_live`, by the live cron's own
 *     closed-bar and trust rules.
 *
 * Everything here is pure: no clock, no I/O. The cron (`settle-index-candles`)
 * reads the inputs, calls these, and writes the rows under their own fences
 * (`index_candles_1m.source IS NOT NULL` for the settle,
 * `= 'etf_live'` for the fill pass).
 *
 * A stored row with a NULL `source` (written before migration #216) is never
 * planned: only the history runbooks rewrite those.
 */

import {
  closedSchwabBars,
  haltMinutes,
  ohlcDiffers,
  regularMinutes,
  untrustedMinutes,
  type EtfBar,
  type IndexBarRow,
  type StoredBar,
  type StoredSymbol,
} from './index-bar-rules.js';
import { schwabRow, volumeFor } from './index-candles-live.js';
import { isAllZero, type SettleCandle } from './schwab-minute-bars.js';

const MINUTE_MS = 60_000;

export interface SettleSessionInput {
  symbol: StoredSymbol;
  /** ET trading day, `YYYY-MM-DD`. */
  day: string;
  /**
   * The session's Schwab bars (`sessionBars`: regular session only, one per
   * minute), all-zero bars included.
   */
  bars: readonly SettleCandle[];
  /** `etf_candles_1m`'s bars for the session, keyed by the bar's start in epoch ms. */
  etf: ReadonlyMap<number, EtfBar>;
  /** The session's stored regular rows, keyed the same way. */
  stored: ReadonlyMap<number, StoredBar>;
}

export interface SettleSessionPlan {
  status: 'complete' | 'incomplete';
  /** One `schwab` row per planned bar, oldest first. Empty when incomplete. */
  rows: IndexBarRow[];
  /** Minutes (epoch ms, oldest first) that neither Schwab nor the ETF has a bar for. */
  haltMinutes: number[];
  /** Minutes with no usable Schwab bar that are not halt minutes. */
  missing: number[];
  /** Minutes in an untrusted flat run (`untrustedMinutes`). */
  untrusted: number[];
  /** Schwab's all-zero bars: each one counts its minute as missing. */
  zeroBars: number;
  /**
   * Planned minutes whose stored `schwab` row differs in open, high, low or
   * close: readers saw the old bar. Empty when incomplete: nothing is written.
   */
  revisedSchwab: number[];
  /**
   * Planned minutes stored as `etf_live` or not stored at all: this write
   * replaces a fallback bar or fills a gap. A halt minute gets no row, so it is
   * never healed. Empty when incomplete.
   */
  healed: number[];
}

/**
 * Plan the settle of one session. The session is complete when each of its
 * regular minutes (390, or 210 on a half day: the same count as
 * `cashSessionMinutes`) has a non-zero Schwab bar or is a halt minute, and no
 * bar is in an untrusted flat run. An all-zero bar is a bar Schwab returned
 * and could not fill, so its minute is missing, never a halt minute. A session
 * Schwab returned no bar at all for is incomplete, with every regular minute
 * missing: a market-wide halt lasts minutes, so an empty answer is a data
 * problem, not a day of halt minutes.
 *
 * Complete: one `schwab` row per bar, skipping a minute whose stored row has a
 * NULL `source`. Volume is the ETF bar's when it is not NULL, else the stored
 * row's, else 0. Incomplete: no rows; the report carries what is wrong.
 * `haltMinutes` is filled for a session that has at least one Schwab bar.
 * `day` must be a trading day: the caller takes it from `settleSessions`.
 */
export function planSettleSession(
  input: SettleSessionInput,
): SettleSessionPlan {
  const { symbol, day, bars, etf, stored } = input;
  const minutes = regularMinutes(day);
  if (bars.length === 0) {
    return {
      status: 'incomplete',
      rows: [],
      haltMinutes: [],
      missing: minutes,
      untrusted: [],
      zeroBars: 0,
      revisedSchwab: [],
      healed: [],
    };
  }
  const returned = new Map(bars.map((c) => [c.datetime, c]));
  const usable = bars.filter((c) => !isAllZero(c));
  const byMinute = new Map(usable.map((c) => [c.datetime, c]));

  const halts = haltMinutes(minutes, returned, etf);
  const halted = new Set(halts);
  const missing = minutes.filter((m) => !byMinute.has(m) && !halted.has(m));
  const untrusted = [...untrustedMinutes(usable, etf)].sort((a, b) => a - b);
  const zeroBars = bars.length - usable.length;

  const plan: SettleSessionPlan = {
    status: 'incomplete',
    rows: [],
    haltMinutes: halts,
    missing,
    untrusted,
    zeroBars,
    revisedSchwab: [],
    healed: [],
  };
  if (missing.length > 0 || untrusted.length > 0) return plan;

  plan.status = 'complete';
  for (const m of minutes) {
    const bar = byMinute.get(m);
    if (bar === undefined) continue; // a halt minute: no bar, no row
    const row = stored.get(m);
    if (row !== undefined && row.source === null) continue;

    plan.rows.push(schwabRow(symbol, day, bar, volumeFor(etf.get(m), row)));
    if (row === undefined || row.source === 'etf_live') {
      plan.healed.push(m);
    } else if (row.source === 'schwab' && ohlcDiffers(bar, row)) {
      plan.revisedSchwab.push(m);
    }
  }
  return plan;
}

/**
 * Plan the fill pass for the run's own session: the closed regular minutes
 * (`closedSchwabBars` at `nowMs`, so the minute the clock is in is out, and so
 * is the newest bar until a later one proves it final) whose stored row is
 * missing or `etf_live` get Schwab's bar when it is trusted (not in an
 * untrusted flat run). A stored `schwab`, `etf_fit` or NULL-source row is never
 * touched. Volume is the ETF bar's when it is not NULL, else the stored row's,
 * else 0.
 *
 * `unfilled` counts the closed minutes that were fillable and have no trusted
 * bar: one the run left as it is, for the next evening's settle.
 */
export function planFillPass(input: SettleSessionInput & { nowMs: number }): {
  rows: IndexBarRow[];
  filled: number;
  unfilled: number;
} {
  const { symbol, day, nowMs, etf, stored } = input;
  const closed = closedSchwabBars(input.bars, day, nowMs).bars;
  const untrusted = untrustedMinutes(closed, etf);
  const trusted = new Map(
    closed
      .filter((c) => !untrusted.has(c.datetime))
      .map((c) => [c.datetime, c]),
  );
  const runMinute = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;

  const rows: IndexBarRow[] = [];
  let unfilled = 0;
  for (const m of regularMinutes(day).filter((x) => x < runMinute)) {
    const row = stored.get(m);
    if (row !== undefined && row.source !== 'etf_live') continue;
    const bar = trusted.get(m);
    if (bar === undefined) {
      unfilled += 1;
    } else {
      rows.push(schwabRow(symbol, day, bar, volumeFor(etf.get(m), row)));
    }
  }
  return { rows, filled: rows.length, unfilled };
}
