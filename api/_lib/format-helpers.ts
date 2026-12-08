/**
 * Claude-facing string formatters shared by the prompt-context modules in
 * `api/_lib/`. Every function in here is pure, side-effect free, and stable
 * across calls — they exist so the prompt text a number lands in is the same
 * wherever it is printed, without each module rolling its own.
 *
 * Who prints through each (extracted in Phase 1c of
 * docs/superpowers/specs/api-refactor-2026-05-02.md):
 *
 *   - fmtPct           — cross-asset-regime.ts, futures-context.ts,
 *                         uw-deltas.ts, vix-divergence.ts. Percent in 0–100
 *                         units; `opts.fromDecimal` multiplies a decimal
 *                         (0.1 → "+10.0%") first.
 *   - fmtPrice         — futures-context.ts: locale-formatted with fixed
 *                         decimal count.
 *   - formatSigned     — analyze-context.ts, analyze-context-formatters.ts,
 *                         db-nope.ts, futures-context.ts, periscope-format.ts,
 *                         uw-deltas.ts. Adds a leading '+' when the printed
 *                         figure is positive.
 *   - fmtDp            — darkpool.ts, db-oi-change.ts: premium scaling
 *                         (5.0K / 12.5M / 1.2B). Always non-negative — caller
 *                         passes Math.abs() or already-positive sums.
 *   - formatDollarAbbrev — uw-deltas.ts: signed dollar abbrev
 *                         ("-$1.5M" / "$2.00B" — note the higher-precision
 *                         B-suffix and no '+').
 *   - formatSignedDollar — db-flow.ts: flow premium, signed on every figure
 *                         with a side ("+$1.0M" / "-$500K" / "$0").
 *   - formatSignedCount — analyze-context-formatters.ts ($ADD, $VOLD),
 *                         db-flow.ts (net volume), db-oi-change.ts (OI change):
 *                         a count with en-US commas, signed the same way
 *                         ("+1,234" / "0").
 *
 * Rounding (repo-wide call 6): every function rounds first, then takes its
 * unit and its sign from the rounded figure, so 999,500 prints "1.0M" (never
 * "1000K"). A figure that prints as zero has no side (owner, 2026-12-07), so
 * it prints bare with neither sign: -0.4 and 0.4 both print "$0" through
 * `formatSignedDollar`, and -0.001 and 0.001 both print "0.00" through
 * `formatSigned`. The sign and the printed figure share one rounding, so they
 * cannot disagree.
 */

const NA = 'N/A';

/**
 * The magnitude `abs` as "750" / "6K" / "12.5M" / "1.2B", the unit chosen
 * after rounding: 999.6 is "1K", 999,500 is "1.0M", 999,960,000 is "1.0B".
 * `billionDigits` is the B suffix's precision (the one place the callers differ).
 */
function abbreviateMagnitude(abs: number, billionDigits: number): string {
  const whole = Number(abs.toFixed(0));
  const thousands = Number((abs / 1_000).toFixed(0));
  const millions = Number((abs / 1_000_000).toFixed(1));
  if (millions >= 1_000)
    return `${(abs / 1_000_000_000).toFixed(billionDigits)}B`;
  if (thousands >= 1_000) return `${millions.toFixed(1)}M`;
  if (whole >= 1_000) return `${thousands}K`;
  return `${whole}`;
}

/**
 * The sign `value` prints with, given the `magnitude` text it prints beside.
 * A magnitude that prints "0" has no side, so no sign: the sign and the figure
 * come from the one rounding in `abbreviateMagnitude`, and cannot disagree. A
 * negative figure takes '-', any other `positive`.
 */
function dollarSign(
  value: number,
  magnitude: string,
  positive: '' | '+',
): string {
  if (magnitude === '0') return '';
  return value < 0 ? '-' : positive;
}

/**
 * `value` to `digits` decimals, with a leading '+' on a positive figure. The
 * sign comes from the rounded figure, and a figure that rounds to zero has no
 * side: -0.001 and 0.001 at 2 digits are both "0.00", never "-0.00" or "+0.00"
 * (`(-0).toFixed(2)` is "0.00", so the rounded figure prints bare).
 */
function signedFixed(value: number, digits: number): string {
  const rounded = Number(value.toFixed(digits));
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(digits)}`;
}

// ── Percent ────────────────────────────────────────────────

/**
 * Format a percent value with a leading sign.
 *
 *   fmtPct(2.5)                              → '+2.50%'
 *   fmtPct(-1)                               → '-1.00%'
 *   fmtPct(0)                                → '0.00%'  (no side, no sign)
 *   fmtPct(null)                             → 'N/A'
 *   fmtPct(0.025, { fromDecimal: true })     → '+2.5%'  (matches uw-deltas)
 *   fmtPct(2.5, { digits: 1 })               → '+2.5%'
 *
 * `fromDecimal: true` multiplies by 100 first — for the
 * `formatPct(0.025) → "+2.5%"` shape that uw-deltas / db-flow use.
 */
export function fmtPct(
  value: number | null | undefined,
  opts: { digits?: number; fromDecimal?: boolean } = {},
): string {
  if (value == null || !Number.isFinite(value)) return NA;
  const { digits = 2, fromDecimal = false } = opts;
  return `${signedFixed(fromDecimal ? value * 100 : value, digits)}%`;
}

// ── Price ──────────────────────────────────────────────────

/**
 * Format a price with US-locale grouping and fixed decimal places.
 *
 *   fmtPrice(5825.5)              → '5,825.50'
 *   fmtPrice(5825.5, { digits: 0 }) → '5,826'
 *   fmtPrice(null)                → 'N/A'
 */
export function fmtPrice(
  value: number | null | undefined,
  opts: { digits?: number } = {},
): string {
  if (value == null || !Number.isFinite(value)) return NA;
  const digits = opts.digits ?? 2;
  return value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

// ── Signed numbers ─────────────────────────────────────────

/**
 * Format a signed number with a leading '+' on a positive figure. A figure
 * that rounds to zero prints bare.
 *
 *   formatSigned(2)                  → '+2.00'
 *   formatSigned(-1.234, { digits: 3 }) → '-1.234'
 *   formatSigned(0)                  → '0.00'
 *   formatSigned(null)               → 'N/A'
 */
export function formatSigned(
  value: number | null | undefined,
  opts: { digits?: number } = {},
): string {
  if (value == null || !Number.isFinite(value)) return NA;
  return signedFixed(value, opts.digits ?? 2);
}

// ── Dark-pool premium scaling ──────────────────────────────

/**
 * Dollar-abbreviation matching `darkpool.ts`'s `fmtDp`. Operates on
 * absolute magnitude (the function in darkpool already calls
 * `Math.abs()` on its input, then formats positive). We accept any
 * sign and return the magnitude only — this matches the exact behavior
 * adoption sites expect.
 *
 *   fmtDp(750)            → '750'
 *   fmtDp(5_500)          → '6K'    (toFixed(0))
 *   fmtDp(12_500_000)     → '12.5M'
 *   fmtDp(1_200_000_000)  → '1.2B'
 */
export function fmtDp(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return NA;
  return abbreviateMagnitude(Math.abs(value), 1);
}

// ── Signed dollar abbreviation ─────────────────────────────

/**
 * Signed dollar abbreviation matching `uw-deltas.ts`'s
 * `formatDollarAbbrev`. Note the asymmetric precision: B is 2 decimals
 * (so `$1.50B` doesn't lose resolution), M and K are 1 / 0 decimals.
 *
 *   formatDollarAbbrev(null)              → 'N/A'
 *   formatDollarAbbrev(950)               → '$950'
 *   formatDollarAbbrev(-5_500)            → '-$6K'
 *   formatDollarAbbrev(12_500_000)        → '$12.5M'
 *   formatDollarAbbrev(1_500_000_000)     → '$1.50B'
 */
export function formatDollarAbbrev(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return NA;
  const magnitude = abbreviateMagnitude(Math.abs(value), 2);
  return `${dollarSign(value, magnitude, '')}$${magnitude}`;
}

// ── Signed flow premium ────────────────────────────────────

/**
 * Flow premium (NCP / NPP) with a sign on every figure that has a side, as
 * db-flow.ts prints it. Unlike `formatDollarAbbrev` there is a '+' on a
 * positive figure and the B suffix has one decimal. A figure that prints as
 * zero has no side, so it prints bare.
 *
 *   formatSignedDollar(150_000_000)   → '+$150.0M'
 *   formatSignedDollar(-500_000)      → '-$500K'
 *   formatSignedDollar(999_600)       → '+$1.0M'  (not '+$1000K')
 *   formatSignedDollar(-0.4)          → '$0'      (not '-$0' or '+$0')
 */
export function formatSignedDollar(value: number): string {
  const magnitude = abbreviateMagnitude(Math.abs(value), 1);
  return `${dollarSign(value, magnitude, '+')}$${magnitude}`;
}

// ── Signed count ───────────────────────────────────────────

/**
 * A count (net volume, OI change, a breadth reading) with en-US commas and a
 * sign on every figure that has a side: "+5,000", "-3,000", "0". The sign comes
 * from the printed magnitude, so a count that prints as zero has no side (call
 * 6): 0.0004 and -0.0004 both read "0" (`toLocaleString` would print the
 * second as "-0"). The locale is pinned to en-US: under a default locale with
 * non-Latin digits the digit test below would never match and every sign would
 * drop.
 *
 *   formatSignedCount(1234)     → '+1,234'
 *   formatSignedCount(-1234)    → '-1,234'
 *   formatSignedCount(-0.0004)  → '0'
 */
export function formatSignedCount(value: number): string {
  const magnitude = Math.abs(value).toLocaleString('en-US');
  if (!/[1-9]/.test(magnitude)) return magnitude;
  return `${value < 0 ? '-' : '+'}${magnitude}`;
}
