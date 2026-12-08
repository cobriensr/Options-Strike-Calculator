/**
 * The ratio behind an `etf_live` bar of `index_candles_1m`, and the bar built
 * from it (spec docs/superpowers/specs/2026-12-05-index-candles-schwab-design.md,
 * section 3). The live cron writes such a bar only for a minute that has no
 * trusted Schwab bar: the closed ETF (SPY or QQQ) bar times a ratio.
 *
 * Two ratios exist, and no other:
 *
 *   - `referenceRatio`: the median of stored Schwab close over ETF close across
 *     the session's latest stored Schwab minutes. Schwab's real index against
 *     the ETF, minute for minute.
 *   - `quoteRatio`: one fresh `/quotes` ratio, for the open, when no reference
 *     exists yet. Only a quote traded within 30 s of the run, before the close.
 *
 * Everything here is pure: no clock, no I/O. The callers pass the time in.
 */

import type {
  EtfBar,
  IndexBarRow,
  StoredBar,
  StoredSymbol,
} from './index-bar-rules.js';

/** How many of the latest qualifying minutes the reference takes. */
export const REFERENCE_MINUTES = 30;

/** The fewest qualifying minutes a reference may rest on. */
export const REFERENCE_MIN = 5;

/** The oldest (or furthest ahead) an index `tradeTime` may be against the run. */
export const QUOTE_MAX_AGE_MS = 30_000;

/** A finite number above zero: a usable price. */
const isPrice = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value) && value > 0;

/**
 * The median of `values`, which must not be empty: the middle value when the
 * count is odd, the mean of the middle pair when it is even.
 */
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  // One element for an odd count, the middle two for an even one.
  const middle = sorted.slice(
    Math.ceil(sorted.length / 2) - 1,
    Math.floor(sorted.length / 2) + 1,
  );
  return middle.reduce((sum, value) => sum + value, 0) / middle.length;
}

/**
 * The reference ratio: the median of `stored.close / etf.close` over the latest
 * 30 minutes (by start time, not a clock window) that qualify:
 *
 *   - the stored bar has `source = 'schwab'` (not `etf_live`, `etf_fit` or a
 *     pre-migration NULL) and a usable close;
 *   - the run trusts the minute (it is not in `untrusted`);
 *   - the ETF has a bar for the minute with a usable close.
 *
 * NULL when fewer than 5 minutes qualify. `stored` and `etf` are keyed by the
 * bar's start in epoch ms, as `untrusted` is.
 */
export function referenceRatio(
  stored: ReadonlyMap<number, StoredBar>,
  etf: ReadonlyMap<number, EtfBar>,
  untrusted: ReadonlySet<number>,
): number | null {
  const qualifying: { ts: number; ratio: number }[] = [];
  for (const [ts, bar] of stored) {
    if (bar.source !== 'schwab' || untrusted.has(ts)) continue;
    const etfClose = etf.get(ts)?.close;
    if (!isPrice(bar.close) || !isPrice(etfClose)) continue;
    qualifying.push({ ts, ratio: bar.close / etfClose });
  }
  if (qualifying.length < REFERENCE_MIN) return null;

  const latest = qualifying
    .sort((a, b) => b.ts - a.ts)
    .slice(0, REFERENCE_MINUTES);
  return median(latest.map((m) => m.ratio));
}

/** What one `/quotes` call gave for a symbol and its ETF. */
export interface QuoteSnapshot {
  indexLast?: number;
  /** The index quote's `tradeTime`, epoch ms. Index quotes carry no quote time. */
  indexTradeTimeMs?: number;
  etfLast?: number;
}

/**
 * The quote ratio, `indexLast / etfLast`, or NULL. It is taken only when both
 * prices are usable, the run (`nowMs`) is before the close (`closeMs`, so no
 * ETF after-hours price), and the index traded within 30 s of the run
 * (`QUOTE_MAX_AGE_MS`, either side). A missing or garbled `tradeTime` is not
 * fresh.
 */
export function quoteRatio(
  q: QuoteSnapshot,
  nowMs: number,
  closeMs: number,
): number | null {
  const { indexLast, indexTradeTimeMs, etfLast } = q;
  if (!isPrice(indexLast) || !isPrice(etfLast)) return null;
  if (nowMs >= closeMs) return null;
  // A NaN tradeTime would pass the age check below (every comparison with NaN
  // is false), so it is rejected on its own.
  if (indexTradeTimeMs === undefined || !Number.isFinite(indexTradeTimeMs)) {
    return null;
  }
  if (Math.abs(nowMs - indexTradeTimeMs) > QUOTE_MAX_AGE_MS) return null;
  return indexLast / etfLast;
}

/**
 * The `etf_live` row for ET day `day`: the closed ETF bar `etf` with its four
 * prices times `ratio`, the ETF volume (0 when the ETF has none), and the
 * bar's own start as `timestamp`. The caller guarantees `ratio` is a usable
 * `referenceRatio` or `quoteRatio`.
 */
export function fallbackBar(
  symbol: StoredSymbol,
  day: string,
  etf: EtfBar,
  ratio: number,
): IndexBarRow {
  return {
    symbol,
    date: day,
    timestamp: new Date(etf.ts).toISOString(),
    open: etf.open * ratio,
    high: etf.high * ratio,
    low: etf.low * ratio,
    close: etf.close * ratio,
    volume: etf.volume ?? 0,
    market_time: 'r',
    source: 'etf_live',
  };
}
