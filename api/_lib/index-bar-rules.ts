/**
 * The rules the live index-candles cron and the nightly settle share, for
 * `index_candles_1m`'s regular-session bars from Schwab's own 1-minute
 * `$SPX` / `$NDX` series (spec docs/superpowers/specs/
 * 2026-12-05-index-candles-schwab-design.md, sections 2-4):
 *
 *   - the symbol table and the row types the writers share;
 *   - `regularMinutes`: every minute of a regular session;
 *   - `closedSchwabBars`: which of Schwab's bars count as closed at a given
 *     instant (the forming minute is out, and so is the newest closed bar
 *     until a later one proves it final);
 *   - `untrustedMinutes`: the flat-run rule that catches a frozen Schwab quote
 *     while the ETF still moves, and trusts a market-wide halt;
 *   - `haltMinutes`: the minutes neither Schwab nor the ETF has a bar for;
 *   - `ohlcDiffers`: what "a bar was revised" means.
 *
 * Everything here is pure: no clock, no I/O. The callers pass the time in.
 */

import { sessionWindowIso } from './closed-buckets.js';
import { sessionBars, type SettleCandle } from './schwab-minute-bars.js';

// ── Symbols and row shapes ──────────────────────────────────

export type StoredSymbol = 'SPX' | 'NDX';

/**
 * Where a stored bar's values came from. `etf_live` is a bar the live cron
 * built from the ETF while Schwab had none; `etf_fit` is one the history
 * repair fitted to the index. A row written before migration #216 has no
 * source (NULL), which `StoredBar` models as `null`.
 */
export type BarSource = 'schwab' | 'etf_live' | 'etf_fit';

/** The stored symbol, its Schwab `/pricehistory` symbol and its ETF. */
export const INDEX_SYMBOLS: readonly {
  stored: StoredSymbol;
  schwab: '$SPX' | '$NDX';
  etf: 'SPY' | 'QQQ';
}[] = [
  { stored: 'SPX', schwab: '$SPX', etf: 'SPY' },
  { stored: 'NDX', schwab: '$NDX', etf: 'QQQ' },
];

/**
 * A closed ETF minute bar (`etf_candles_1m` or UW's answer). `ts` is the
 * bar's start in epoch ms. A NULL `volume` means the ETF has no volume for
 * the minute: the stored row's volume is kept, else 0.
 */
export interface EtfBar {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
}

/** A regular-session `index_candles_1m` row as stored. `ts` is the bar's start in epoch ms. */
export interface StoredBar {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: BarSource | null;
}

/** A row the writers upsert: one regular-session bar. */
export interface IndexBarRow extends Record<string, unknown> {
  symbol: StoredSymbol;
  /** ET trading day, `YYYY-MM-DD`. */
  date: string;
  /** The bar's start, ISO. */
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  market_time: 'r';
  source: BarSource;
}

/**
 * The columns the writers store, in `IndexBarRow` order. They are also the
 * data columns of `index_candles_1m_revisions` (migration #216): the anchor
 * columns are not logged because new writers never write them.
 */
export const INDEX_ROW_COLUMNS = [
  'symbol',
  'date',
  'timestamp',
  'open',
  'high',
  'low',
  'close',
  'volume',
  'market_time',
  'source',
] as const;

// ── The regular session ─────────────────────────────────────

const MINUTE_MS = 60_000;

/**
 * Every regular minute start (epoch ms) of ET day `day`, from the 09:30 ET
 * open to the minute before the close: 390 on a full day, 210 on a half day
 * (`sessionWindowIso`). Throws on a malformed `day`.
 */
export function regularMinutes(day: string): number[] {
  const { openIso, closeIso } = sessionWindowIso(day);
  const open = Date.parse(openIso);
  const count = (Date.parse(closeIso) - open) / MINUTE_MS;
  return Array.from({ length: count }, (_, i) => open + i * MINUTE_MS);
}

// ── Closed bars ─────────────────────────────────────────────

const isAllZero = (c: SettleCandle): boolean =>
  c.open === 0 && c.high === 0 && c.low === 0 && c.close === 0;

/**
 * The bars of Schwab's answer `bars` that count as closed for ET day `day`
 * when the clock reads `nowMs`:
 *
 *   - the day's regular-session bars only (`sessionBars`: one per minute, the
 *     later of a repeated minute wins, oldest first);
 *   - all-zero bars dropped;
 *   - only bars that start before the minute `nowMs` is in, so the forming
 *     bar is out;
 *   - while `nowMs` is before the close, the newest of those bars is moved
 *     out to `heldBack` (its start, epoch ms) unless the answer holds a bar
 *     starting after it. Any bar of the answer counts for that, the forming
 *     one included. Why: Schwab does return the forming minute, and a run
 *     whose clock is ahead of Schwab's could otherwise take a bar that is not
 *     final yet. A later bar proves it is.
 *
 * At or after the close nothing is held back, since no later bar will ever
 * come. `heldBack` is NULL when nothing was held back.
 */
export function closedSchwabBars(
  bars: readonly SettleCandle[],
  day: string,
  nowMs: number,
): { bars: SettleCandle[]; heldBack: number | null } {
  const session = sessionBars(bars, [day]).bySession.get(day) ?? [];
  const minuteStart = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  const closed = session.filter(
    (c) => !isAllZero(c) && c.datetime < minuteStart,
  );

  const newest = closed.at(-1);
  const closeMs = Date.parse(sessionWindowIso(day).closeIso);
  if (
    newest === undefined ||
    nowMs >= closeMs ||
    bars.some((c) => c.datetime > newest.datetime)
  ) {
    return { bars: closed, heldBack: null };
  }
  return { bars: closed.slice(0, -1), heldBack: newest.datetime };
}

// ── Trust ───────────────────────────────────────────────────

/** The shortest run of flat bars that can be distrusted. */
const MIN_FLAT_RUN = 3;

const isFlat = (c: SettleCandle): boolean =>
  c.open === c.high && c.high === c.low && c.low === c.close;

/**
 * Maximal runs of flat bars at one price on consecutive minutes (each one
 * 60 000 ms after the last), in time order. A gap or a change of price ends a
 * run; a bar that moved is a gap between the flat bars either side of it.
 */
function flatRuns(bars: readonly SettleCandle[]): SettleCandle[][] {
  const flat = bars.filter(isFlat).sort((a, b) => a.datetime - b.datetime);
  const runs: SettleCandle[][] = [];
  let run: SettleCandle[] = [];
  for (const c of flat) {
    const last = run.at(-1);
    if (
      last === undefined ||
      c.datetime - last.datetime !== MINUTE_MS ||
      c.close !== last.close
    ) {
      // Start a new run; `runs` holds it from here on, and `push` below
      // grows the same array.
      run = [];
      runs.push(run);
    }
    run.push(c);
  }
  return runs;
}

/**
 * Whether the ETF moved during `run`: any ETF bar present at the run's
 * minutes has `high ≠ low`, or the present bars' closes are not all equal.
 * No ETF bar at those minutes means it did not move.
 */
function etfMovedDuring(
  run: readonly SettleCandle[],
  etf: ReadonlyMap<number, EtfBar>,
): boolean {
  const present = run.flatMap((c) => {
    const bar = etf.get(c.datetime);
    return bar === undefined ? [] : [bar];
  });
  const first = present[0];
  if (first === undefined) return false;
  return present.some((b) => b.high !== b.low || b.close !== first.close);
}

/**
 * The start (epoch ms) of every Schwab bar that sits in a run of 3 or more
 * flat bars (`open = high = low = close`) at one price on consecutive minutes
 * while the ETF moved. A frozen Schwab quote shows as such a run (`$NDX` on
 * 2026-11-02) while SPY and QQQ keep trading.
 *
 * The ETF moved when any ETF bar at the run's minutes has `high ≠ low`, or the
 * present ETF bars' closes differ. With no ETF bar at those minutes, or all of
 * them flat at one price, the market itself stopped (a halt): nothing better
 * exists to store, so the run is trusted.
 *
 * `bars` are the closed regular-session bars (`closedSchwabBars`); the check
 * runs after the session filter because a half day's post-close bars are flat.
 * A run is judged whole: every bar of an untrusted run is returned, including
 * one already stored.
 */
export function untrustedMinutes(
  bars: readonly SettleCandle[],
  etf: ReadonlyMap<number, EtfBar>,
): Set<number> {
  const untrusted = new Set<number>();
  for (const run of flatRuns(bars)) {
    if (run.length >= MIN_FLAT_RUN && etfMovedDuring(run, etf)) {
      for (const c of run) untrusted.add(c.datetime);
    }
  }
  return untrusted;
}

// ── Halts and revisions ─────────────────────────────────────

/**
 * The minutes of `minutes` that neither Schwab (`bars`) nor the ETF (`etf`)
 * has a bar for, keyed by the bar's start in epoch ms. Such a minute is a
 * halt minute: it counts toward a complete session, and the report names it.
 */
export function haltMinutes(
  minutes: readonly number[],
  bars: ReadonlyMap<number, SettleCandle>,
  etf: ReadonlyMap<number, EtfBar>,
): number[] {
  return minutes.filter((m) => !bars.has(m) && !etf.has(m));
}

/** Prices as they come from a driver: numbers, or `NUMERIC` as strings. */
export interface OhlcValues {
  open: number | string;
  high: number | string;
  low: number | string;
  close: number | string;
}

const OHLC_FIELDS = ['open', 'high', 'low', 'close'] as const;

/**
 * True when `a` and `b` differ in open, high, low or close, compared as
 * numbers (`'6000.00'` equals `6000`). Volume and source are not looked at:
 * a volume-only change is not a revision. A value that is not a number
 * counts as different, so a garbled price is never taken for unchanged.
 */
export function ohlcDiffers(a: OhlcValues, b: OhlcValues): boolean {
  return OHLC_FIELDS.some((field) => Number(a[field]) !== Number(b[field]));
}
