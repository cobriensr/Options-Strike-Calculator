/**
 * Compact magnitude formatters — the canonical home for K/M/B helpers
 * across the app.
 *
 * Several closely-related conventions live here. Pairs that look similar
 * (e.g. `formatPremium` vs `formatPremiumShort`) are intentionally
 * distinct: input scale, billions branch, and null/zero handling differ
 * subtly enough that consumers can't be swapped without re-checking the
 * exact column the formatter feeds.
 *
 * - `formatSignedShort` — Greek-style values. Always sign-prefixed
 *   (+/-), K/M/B suffixes, no currency. A figure that prints as zero
 *   renders as plain "0", with no sign. The unit is read from the rounded
 *   figure, so 999,500 prints "+1.0M", never "+1000K". Used by
 *   GreekHeatmapTable cells (gamma/charm/vanna) and the TopStrikesCallout
 *   chip labels.
 *
 * - `formatPremiumShort` — Premium-style $ values with billions branch
 *   and two-decimal M/B. Leading "$" and negative gets a "-" prefix;
 *   positives have no "+". A figure that prints as zero is "$0" with no
 *   sign, and the unit is read from the rounded figure (999,950 prints
 *   "$1.00M", never "$1000.0K"). Used by NetFlowRow.
 *
 * - `formatPremium` — Options-flow premium formatter. Positive-only
 *   (negative / non-finite coalesce to "$0"), no billions branch,
 *   single-decimal M / parameterized K decimals. The unit is read from
 *   the rounded figure (999,950 prints "$1.0M"). Consumed by the
 *   options-flow tables via `flow-formatters` re-export.
 *
 * - `formatGex` — Signed dollar GEX with K/M/B. Null/non-finite render
 *   as em dash; a figure that prints as zero is "$0" with no sign, and
 *   the unit is read from the rounded figure (999,500 prints "+$1M").
 *   Consumed via `flow-formatters` re-export.
 *
 * - `formatNetGexShort` — Aggregate-GEX values where the input is
 *   already in thousands of dollars (the `netGexK` snapshot field).
 *   Sign-prefixed (a figure that rounds to $0 prints "$0" with no sign),
 *   "$" suffix, K/M/B scaling against the K-scaled input. The unit
 *   is read from the rounded figure, so 999.5k prints "+$1.0M", never
 *   "+$1000K". Used by RegimeChip.
 *
 * - `formatOI` — Open-interest compact formatter. Unsigned, K suffix
 *   at >= 1000. Used by the Pin Risk surface.
 *
 * Centralized here because every previous copy of these helpers was
 * subtly different (one omitted "+" sign, another emitted "+0" for
 * zero, a third divided differently because of the netGexK scale)
 * and the divergence was a real audit finding.
 */

// ============================================================
// SCALE THRESHOLDS — explicit names so consumers and tests can refer
// to the same boundaries the formatters use internally.
// ============================================================

/** Lowest "billion" boundary — used by `formatGex`. */
export const BILLION = 1_000_000_000;
/** Lowest "million" boundary — used by `formatPremium`, `formatGex`. */
export const MILLION = 1_000_000;
/** Lowest "thousand" boundary — used by `formatPremium`, `formatGex`. */
export const THOUSAND = 1_000;

function divideByScale(abs: number, scale: number, decimals: number): string {
  return (abs / scale).toFixed(decimals);
}

/**
 * The magnitude `abs` as it prints, at the smallest unit whose rounded figure
 * stays under 1000: whole units, then K, then M, then B (which takes whatever
 * is left). The unit is read from the rounded figure, so 999.5K prints as
 * "1.0M", never "1000K". A magnitude that rounds to nothing prints "0", which
 * the callers read as "no sign".
 */
function printedMagnitude(
  abs: number,
  kDecimals: number,
  mDecimals: number,
): string {
  const whole = abs.toFixed(0);
  if (Number(whole) < 1_000) return whole;
  const thousands = divideByScale(abs, 1_000, kDecimals);
  if (Number(thousands) < 1_000) return `${thousands}K`;
  const millions = divideByScale(abs, 1_000_000, mDecimals);
  if (Number(millions) < 1_000) return `${millions}M`;
  return `${divideByScale(abs, 1_000_000_000, 2)}B`;
}

export function formatSignedShort(value: number): string {
  const magnitude = printedMagnitude(Math.abs(value), 0, 1);
  if (magnitude === '0') return magnitude;
  return `${value > 0 ? '+' : '-'}${magnitude}`;
}

export function formatPremiumShort(value: number): string {
  const magnitude = printedMagnitude(Math.abs(value), 1, 2);
  if (magnitude === '0') return '$0';
  return `${value < 0 ? '-' : ''}$${magnitude}`;
}

export function formatNetGexShort(netGexK: number): string {
  // Input is already in thousands of dollars. 1k netGexK = $1K,
  // 1000k = $1M, 1_000_000k = $1B.
  //
  // The unit and the sign come from the figure as it prints, not from the
  // raw value: 999.5k rounds to "1000" at whole K, so it prints as $1.0M, and
  // a value under half a dollar rounds to nothing, so it prints "$0" with no
  // sign.
  const absK = Math.abs(netGexK);
  const dollars = Math.round(absK * 1000);
  if (dollars === 0) return '$0';
  const sign = netGexK > 0 ? '+' : '-';
  if (dollars < 1_000) return `${sign}$${dollars}`;
  const wholeK = Math.round(absK);
  if (wholeK < 1_000) return `${sign}$${wholeK}K`;
  const millions = divideByScale(absK, 1_000, 1);
  if (Number(millions) < 1_000) return `${sign}$${millions}M`;
  return `${sign}$${divideByScale(absK, 1_000_000, 2)}B`;
}

/**
 * Open-interest compact formatter: `"500"`, `"1.0K"`, `"25.3K"`.
 * Used by the Pin Risk chip + table. Unsigned; OI is always non-negative.
 * Values below 1000 render as the raw integer; values >= 1000 use a
 * single-decimal K suffix.
 */
export function formatOI(oi: number): string {
  if (oi >= 1000) return (oi / 1000).toFixed(1) + 'K';
  return String(oi);
}

/**
 * Plain dollar amount with thousands separators, no `$` prefix.
 * Values >= $100 render as a comma-grouped integer (`"1,234"`); values
 * below $100 keep two decimals (`"42.50"`, `"99.99"`, `"0.00"`). The
 * IronCondor / BWB / Hedge P&L tables prepend `$` or `+$` manually so
 * the caller controls sign presentation.
 *
 * The band and the sign are read from the rounded figure: 99.996 prints as
 * `"100"` (not `"100.00"`), and a value under half a cent prints `"0.00"`
 * with no sign (not `"-0.00"`).
 *
 * Distinct from `src/components/FuturesCalculator/formatters.ts`'s local
 * `fmtDollar`, which has different semantics (always `$` prefix, optional
 * always-sign) and intentionally stays scoped to that feature folder.
 */
export function formatDollars(value: number): string {
  const cents = Number(Math.abs(value).toFixed(2));
  if (cents >= 100) {
    return Math.round(value).toLocaleString('en-US');
  }
  if (cents === 0) return '0.00';
  return value.toFixed(2);
}

// ============================================================
// OPTIONS-FLOW CURRENCY (PREMIUM)
// ============================================================

export interface FormatPremiumOptions {
  /**
   * Decimals to keep in the `$NK` branch. Whale-flow tables prefer `0`
   * (`"$850K"`) for column density; intraday flow prefers `1` (`"$850.0K"`)
   * for finer-grained reads on smaller premium prints. Defaults to `1` —
   * the more common case across the codebase.
   */
  kDigits?: 0 | 1;
}

/**
 * Compact dollar premium: `"$206.5M"`, `"$1.4M"`, `"$850K"`, `"$0"`.
 * Negative or non-finite inputs render as `"$0"` — premium magnitudes are
 * always non-negative in the underlying flow data, so a negative value
 * indicates upstream corruption that's safer to coalesce than to render.
 * The unit is read from the rounded figure, so 999,950 prints `"$1.0M"`,
 * never `"$1000.0K"`, and 999.6 prints `"$1.0K"`, never `"$1000"`.
 */
export function formatPremium(
  value: number,
  opts: FormatPremiumOptions = {},
): string {
  const { kDigits = 1 } = opts;
  if (!Number.isFinite(value) || value <= 0) return '$0';
  const whole = Math.round(value);
  if (whole < THOUSAND) return `$${whole}`;
  const thousands = (value / THOUSAND).toFixed(kDigits);
  if (Number(thousands) < THOUSAND) return `$${thousands}K`;
  return `$${(value / MILLION).toFixed(1)}M`;
}

// ============================================================
// SIGNED DEALER GAMMA EXPOSURE (GEX)
// ============================================================

/**
 * Compact signed-dollar formatter for dealer GEX exposure. Matches the
 * sign-leading convention used in `GexTarget`: `"+$120M"`, `"-$80M"`.
 * The leading `+` / `-` is the text affordance so color is never the
 * sole signal. Null / non-finite renders as `'—'`. The unit and the sign
 * are read from the rounded figure: 999,500 prints `"+$1M"`, never
 * `"+$1000K"`, and a value under half a dollar prints `"$0"` with no sign.
 */
export function formatGex(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const whole = abs.toFixed(0);
  if (whole === '0') return '$0';
  const sign = value > 0 ? '+' : '-';
  if (Number(whole) < THOUSAND) return `${sign}$${whole}`;
  const thousands = (abs / THOUSAND).toFixed(0);
  if (Number(thousands) < THOUSAND) return `${sign}$${thousands}K`;
  const millions = (abs / MILLION).toFixed(0);
  if (Number(millions) < THOUSAND) return `${sign}$${millions}M`;
  return `${sign}$${(abs / BILLION).toFixed(1)}B`;
}
