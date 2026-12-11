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
 * planned by the live settle: only the history runbooks rewrite those, and
 * H1 does it through `nullSource: 'replace'` (`SettleSessionInput`).
 */

import {
  MINUTE_MS,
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
import {
  isAllZero,
  sessionBars,
  type SettleCandle,
} from './schwab-minute-bars.js';

/**
 * The most halt minutes a session may have and still be complete. A market-wide
 * halt steps by 15 minutes, so 30 allows two. More is not a halt: it is a
 * partial Schwab answer during a gap in `etf_candles_1m`, and it must not read
 * as complete and stay quiet.
 */
export const MAX_HALT_MINUTES = 30;

export interface SettleSessionInput {
  symbol: StoredSymbol;
  /** ET trading day, `YYYY-MM-DD`. */
  day: string;
  /**
   * The session's Schwab bars (`sessionBars`), all-zero bars included. The
   * settle windows them to the session again, so a stray bar outside it does
   * not count.
   */
  bars: readonly SettleCandle[];
  /** `etf_candles_1m`'s bars for the session, keyed by the bar's start in epoch ms. */
  etf: ReadonlyMap<number, EtfBar>;
  /** The session's stored regular rows, keyed the same way. */
  stored: ReadonlyMap<number, StoredBar>;
  /**
   * What `planSettleSession` does with a stored row whose `source` is NULL
   * (written before migration #216). `'skip'` (the default) plans no row for
   * it, so the live settle never touches one. `'replace'` plans it like an
   * `etf_live` row and counts it in `healed`: the history tool H1
   * (scripts/_lib/index-candle-h1.ts) settles past sessions that are made of
   * such rows. `planFillPass` does not read it: the fill pass never touches a
   * NULL-source row.
   */
  nullSource?: 'skip' | 'replace';
}

export interface SettleSessionPlan {
  status: 'complete' | 'incomplete';
  /** One `schwab` row per planned bar, oldest first. Empty when incomplete. */
  rows: IndexBarRow[];
  /**
   * Minutes (epoch ms, oldest first) that neither Schwab nor the ETF has a bar
   * for. Empty when there are more than `MAX_HALT_MINUTES` of them or Schwab
   * has no bar at all: they count as `missing` then.
   */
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
   * Planned minutes stored as `etf_live` or not stored at all, and with
   * `nullSource: 'replace'` those stored with a NULL `source` too: this write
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
 * problem, not a day of halt minutes. So is a session with more than
 * `MAX_HALT_MINUTES` halt minutes: they count as missing.
 *
 * Complete: one `schwab` row per bar, skipping a minute whose stored row has a
 * NULL `source` (unless `nullSource` is `'replace'`: then it is planned like an
 * `etf_live` row and counted in `healed`). Volume is the ETF bar's when it is
 * not NULL, else the stored row's, else 0. A halt minute plans no row, so a
 * stored row there is left as it is and is not healed. Incomplete: no rows; the
 * report carries what is wrong. `day` must be a trading day: the caller takes
 * it from `settleSessions`.
 */
export function planSettleSession(
  input: SettleSessionInput,
): SettleSessionPlan {
  const { symbol, day, etf, stored } = input;
  const replaceNull = input.nullSource === 'replace';
  const minutes = regularMinutes(day);
  // Only the session's own bars count: a stray bar outside it (flat bars after
  // a half day's close, say) must not add to `zeroBars` or make an untrusted run.
  const bars = sessionBars(input.bars, [day]).bySession.get(day) ?? [];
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
  // Past the cap a gap is no halt: its minutes are missing like any other.
  const halted = new Set(halts.length > MAX_HALT_MINUTES ? [] : halts);
  const missing = minutes.filter((m) => !byMinute.has(m) && !halted.has(m));
  const untrusted = [...untrustedMinutes(usable, etf)].sort((a, b) => a - b);

  const plan: SettleSessionPlan = {
    status: 'incomplete',
    rows: [],
    haltMinutes: [...halted],
    missing,
    untrusted,
    zeroBars: bars.length - usable.length,
    revisedSchwab: [],
    healed: [],
  };
  // `zeroBars` needs no check of its own: `returned` keeps a zero bar out of
  // the halt set and `byMinute` leaves it out, so its minute is missing.
  if (missing.length > 0 || untrusted.length > 0) return plan;

  plan.status = 'complete';
  for (const m of minutes) {
    const bar = byMinute.get(m);
    if (bar === undefined) continue; // a halt minute: no bar, no row
    const row = stored.get(m);
    if (row !== undefined && row.source === null && !replaceNull) continue;

    plan.rows.push(schwabRow(symbol, day, bar, volumeFor(etf.get(m), row)));
    if (
      row === undefined ||
      row.source === 'etf_live' ||
      (row.source === null && replaceNull)
    ) {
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
export function planFillPass(
  input: Omit<SettleSessionInput, 'nullSource'> & { nowMs: number },
): {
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
