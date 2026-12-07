/**
 * Compact magnitude text shared by the net-flow chart's figures and the alert
 * rows' Flow Match tooltip. The unit is picked from the figure as it prints,
 * never from the raw value.
 */

/**
 * Magnitude text for the compact formatters: bare under 1K, `K` with
 * `kDecimals` decimals, `M` with `mDecimals`. The unit is picked
 * from the ROUNDED value, so a figure that rounds up to 1,000 of its unit
 * moves up one: 999.6 reads "1K" (not "1000"), 999,600 reads "1.00M" (not
 * "1000K"). Choosing the unit first and rounding after left both gaps.
 */
export const compactMagnitude = (
  abs: number,
  kDecimals: number,
  mDecimals: number,
): string => {
  if (Number((abs / 1_000).toFixed(kDecimals)) >= 1_000) {
    return `${(abs / 1_000_000).toFixed(mDecimals)}M`;
  }
  if (Math.round(abs) >= 1_000) return `${(abs / 1_000).toFixed(kDecimals)}K`;
  return abs.toFixed(0);
};

/**
 * The magnitude text of a negative figure that rounded to nothing is "0".
 * Such a figure takes no minus sign (−0.3 reads "0", not "−0"), the same
 * rule headerVol applies by signing the rounded value.
 */
export const ROUNDED_TO_ZERO = '0';
