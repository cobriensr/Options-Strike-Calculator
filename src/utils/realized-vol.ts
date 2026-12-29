/**
 * Realized volatility from daily high-low ranges (Parkinson).
 */

/**
 * Parkinson realized volatility estimator (single day, annualized).
 * Uses high-low range which is ~5× more efficient than close-to-close.
 * σ_parkinson = sqrt(1 / (4·ln2)) × |ln(H/L)| × sqrt(252)
 */
export function parkinsonRV(high: number, low: number): number {
  if (high <= 0 || low <= 0 || high <= low) return 0;
  const logHL = Math.log(high / low);
  return Math.sqrt(1 / (4 * Math.LN2)) * logHL * Math.sqrt(252);
}

/**
 * Parkinson realized volatility over five sessions (annualized decimal).
 * σ = sqrt(mean(ln(H/L)² / (4·ln2)) × 252): it averages the variance, not the
 * volatility, which would underweight a high-vol day.
 *
 * Null unless there are exactly five days, each with finite prices and
 * high > low > 0, so a figure labeled "5-day" is always five days.
 */
export function fiveDayRV(
  days: ReadonlyArray<{ high: number; low: number }> | null | undefined,
): number | null {
  if (days?.length !== 5) return null;
  let sumVariance = 0;
  for (const { high, low } of days) {
    // A finite high above the low bounds the low too.
    if (!(Number.isFinite(high) && high > low && low > 0)) return null;
    const logHL = Math.log(high / low);
    sumVariance += (logHL * logHL) / (4 * Math.LN2);
  }
  return Math.sqrt((sumVariance / days.length) * 252);
}
