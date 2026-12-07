export type MoneynessOptionType = 'C' | 'P';

/** A usable spot is finite and strictly positive; otherwise null. */
export function usableSpot(spot: number | null | undefined): number | null {
  return spot != null && Number.isFinite(spot) && spot > 0 ? spot : null;
}

/**
 * Inclusive ATM boundary on the raw, unrounded strike and spot: an exactly-ATM
 * fire (strike === spot) counts as OTM. The alert rows do not read this. They
 * read `isPrintedOtm` (`src/components/AlertRow/alert-row-helpers.ts`), which
 * tests the one-decimal %OTM figure the row prints, so a strike less than
 * 0.05% in the money prints "0.0%" and counts as OTM there but as ITM here.
 * The two can disagree for such a strike. Caller MUST pass an already-usable
 * (finite, > 0) spot — get one from usableSpot() first.
 */
export function isOtm(
  optionType: MoneynessOptionType,
  strike: number,
  spot: number,
): boolean {
  return optionType === 'C' ? strike >= spot : strike <= spot;
}

/**
 * Signed %OTM against a (possibly unusable) spot: > 0 = OTM, < 0 = ITM,
 * 0 = exactly ATM (counts as OTM). Returns null when the spot is unusable.
 * INVARIANT: for any usable spot, (signedOtmPct(...) as number) >= 0 === isOtm(...).
 * It holds for the raw value this returns. It does not hold for the rounded
 * figure a row prints: a value between -0.05% and 0 is below zero here and
 * prints "0.0%", which `isPrintedOtm` reads as OTM.
 */
export function signedOtmPct(
  optionType: MoneynessOptionType,
  strike: number,
  spot: number | null | undefined,
): number | null {
  const s = usableSpot(spot);
  if (s == null) return null;
  const raw = (strike - s) / s;
  return optionType === 'C' ? raw : -raw;
}
