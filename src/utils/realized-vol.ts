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
