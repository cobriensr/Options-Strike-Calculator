/**
 * Pure helpers the Silent Boom and Lottery alert rows share. Each row used to
 * carry its own copy of these; one module keeps them from drifting apart and
 * gives them one table test (`__tests__/alert-row-helpers.test.ts`).
 *
 * It sits beside the two feature folders, not in `src/utils/`: it reads the
 * cohort countdown (`../ui/cohort-countdown-utils`) and a hook's snapshot
 * type, and no file in `src/utils/` imports from `src/components/` or
 * `src/hooks/`.
 */

import type { TickerNetFlowSnapshot } from '../../hooks/useTickerNetFlowBatch.js';
import { computeFlowInverted } from '../../utils/flow-inverted.js';
import {
  compactMagnitude,
  ROUNDED_TO_ZERO,
} from '../../utils/compact-figure.js';
import { computeFlowMatch } from '../../utils/flow-match.js';
import type { ContractTapeBar } from '../LotteryFinder/types.js';
import { computeCountdownRemaining } from '../ui/cohort-countdown-utils.js';

/**
 * A price at three precisions: whole dollars from $100, one decimal from $10,
 * two below. Each step is chosen from the figure rounded to the step before
 * it, so a price that rounds up into the next step prints there: 99.96 is
 * "$100" (not "$100.0") and 9.996 is "$10.0" (not "$10.00").
 */
export const formatDollar = (n: number): string => {
  if (Number(n.toFixed(1)) >= 100) return `$${n.toFixed(0)}`;
  if (Number(n.toFixed(2)) >= 10) return `$${n.toFixed(1)}`;
  return `$${n.toFixed(2)}`;
};

/**
 * Compact MM/DD form for the row chip (e.g. "5/6"). Strips the year
 * and any zero-padding so the chip stays tight.
 */
export const formatExpiryShort = (iso: string): string => {
  const parts = iso.split('-');
  const m = parts[1];
  const d = parts[2];
  if (m == null || d == null) return iso;
  return `${Number.parseInt(m, 10)}/${Number.parseInt(d, 10)}`;
};

/** Full MM/DD/YYYY form for the expand-panel header. */
export const formatExpiryFull = (iso: string): string => {
  const parts = iso.split('-');
  const y = parts[0];
  const m = parts[1];
  const d = parts[2];
  if (y == null || m == null || d == null) return iso;
  return `${m}/${d}/${y}`;
};

/**
 * DTE chip class — rose for 0DTE (the user's primary trade), amber
 * for 1-3D, neutral for the long tail. Same accent language as the
 * conviction chips so the visual hierarchy is consistent.
 */
export const dteChipClass = (dte: number): string => {
  if (dte === 0) return 'border-rose-500/50 bg-rose-950/40 text-rose-200';
  if (dte <= 3) return 'border-amber-500/40 bg-amber-950/30 text-amber-200';
  return 'border-neutral-700 bg-neutral-900 text-neutral-300';
};

/**
 * Compact thousands/millions formatter for volume tallies. The unit is chosen
 * from the rounded figure, so a count that rounds up to a unit's first value
 * prints in that unit: 999.6 is "1.0K" (not "1000") and 999,950 is "1.0M"
 * (not "1000.0K"). Same rule as `compactMagnitude` in `utils/compact-figure`.
 */
export const formatVol = (n: number): string => {
  const abs = Math.abs(n);
  if (Number((abs / 1_000).toFixed(1)) >= 1_000) {
    return `${(n / 1_000_000).toFixed(1)}M`;
  }
  if (Math.round(abs) >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toFixed(0);
};

/**
 * The one-decimal figure `formatPct` prints, as a number: 0.04 and -0.04 are 0,
 * 49.96 is 50, -25.04 is -25. The sign and every colour tier read this value
 * and never the raw one, so what a row shows and how it is painted cannot
 * disagree.
 */
const printedPct = (n: number): number => Number(n.toFixed(1));

/** Signed one-decimal percent, an em dash for a missing figure. */
export const formatPct = (n: number | null): string => {
  if (n == null) return '—';
  // Sign and digits both come from the printed figure. One that prints as 0.0%
  // is flat, not a small win or a small loss: no '+' (it is not above zero) and
  // no '-' (a rounded -0 prints "0.0"), mirrored by the neutral color in
  // pctClass.
  const shown = printedPct(n);
  return `${shown > 0 ? '+' : ''}${shown.toFixed(1)}%`;
};

/** Text color for a realized or peak percent, matching `formatPct`. */
export const pctClass = (n: number | null): string => {
  if (n == null) return 'text-neutral-500';
  const shown = printedPct(n);
  if (shown >= 50) return 'text-green-300';
  // A figure that prints as 0.0% is neutral, not a (small) win or loss: only a
  // figure that prints above zero paints green, so a flat outcome can't be
  // mistaken for a winner and a rounded-away one can't for a loser.
  if (shown === 0) return 'text-neutral-300';
  if (shown > 0) return 'text-green-400';
  if (shown >= -25) return 'text-amber-300';
  return 'text-red-300';
};

/**
 * The one-decimal %OTM figure a row prints, as a number. It goes through
 * `printedPct`, so a strike -0.03% in the money is 0 (not -0): the figure, its
 * color and the hover words below all read this value and never the raw
 * fraction, so they cannot disagree.
 */
const printedOtmPct = (otmPct: number): number => printedPct(otmPct * 100);

/** Signed one-decimal %OTM text ("2.5%", "-2.5%"); a rounded zero is "0.0%". */
export const formatOtmPct = (otmPct: number): string =>
  `${printedOtmPct(otmPct).toFixed(1)}%`;

/**
 * Whether the printed %OTM figure is out of the money. It reads the rounded
 * one-decimal figure the row shows, and zero counts as OTM. The rows color the
 * figure from this, so a figure that prints "0.0%" is neutral, never amber.
 * The moneyness filters read the raw value instead (`isOtm` in
 * `src/utils/moneyness.ts`), so for a strike less than 0.05% in the money this
 * says OTM while the filter says ITM: the two can disagree at that boundary.
 */
export const isPrintedOtm = (otmPct: number): boolean =>
  printedOtmPct(otmPct) >= 0;

/** "2.5% out of the money" / "2.5% in the money", from the printed figure. */
const otmWords = (otmPct: number): string =>
  `${Math.abs(printedOtmPct(otmPct)).toFixed(1)}% ${isPrintedOtm(otmPct) ? 'out of' : 'in'} the money`;

/** Hover text of the always-visible footer's %OTM figure. */
export const otmFooterTooltip = (otmPct: number): string =>
  `Strike was ${otmWords(otmPct)} at fire time.`;

/** Hover text of the %OTM figure in the expanded contract strip. */
export const otmPanelTooltip = (otmPct: number): string => otmWords(otmPct);

/**
 * Flow Match / Flow Mismatch badge — does the ticker's current
 * cumulative net flow agree with this alert's option type? Green when
 * the side that owns the tape (NCP for a call, NPP for a put) is
 * winning; red when the opposite is winning. No badge when the
 * snapshot is missing (cold start) or flat — the row stays clean
 * rather than displaying a meaningless chip.
 */
export const flowMatchBadge = (
  optionType: 'C' | 'P',
  liveFlowSnapshot: Pick<TickerNetFlowSnapshot, 'cumNcp' | 'cumNpp'> | null,
): { label: string; cls: string; tooltip: string } | null => {
  if (liveFlowSnapshot == null) return null;
  const state = computeFlowMatch(
    optionType,
    liveFlowSnapshot.cumNcp,
    liveFlowSnapshot.cumNpp,
  );
  if (state === 'unknown' || state === 'flat') return null;
  const delta = liveFlowSnapshot.cumNcp - liveFlowSnapshot.cumNpp;
  // The sign leads the dollar figure ("-$7.0M"), never trails it ("$-7.0M").
  // Both come from the rounded figure: the unit moves with it ($30K, not
  // "$0.0M"), and a delta that prints as "0" takes no minus.
  const magnitude = compactMagnitude(Math.abs(delta), 0, 1);
  const sign = delta < 0 && magnitude !== ROUNDED_TO_ZERO ? '-' : '+';
  const deltaStr = `${sign}$${magnitude}`;
  if (state === 'match') {
    return {
      label: 'Flow Match',
      cls: 'border-emerald-500/60 bg-emerald-950/40 text-emerald-200',
      tooltip: `Ticker cum NCP − NPP = ${deltaStr}. Same direction as this ${optionType === 'C' ? 'call' : 'put'} alert — the dominant side of the tape agrees with the bet.`,
    };
  }
  return {
    label: 'Flow Mismatch',
    cls: 'border-red-500/60 bg-red-950/40 text-red-200',
    tooltip: `Ticker cum NCP − NPP = ${deltaStr}. Opposite direction from this ${optionType === 'C' ? 'call' : 'put'} alert — the dominant side of the tape is fighting the bet.`,
  };
};

/**
 * Flow Inverted badge — amber. Fires only when the alert had a flow
 * tailwind at trigger time and that tailwind has since reversed. Per
 * the lottery-net-flow-eda simulation this is the single highest-edge
 * exit signal we surface: when the matched side stops winning, the
 * trade has typically passed its peak. We deliberately do NOT light
 * up Inverted for alerts that fired against the tape — those never
 * had a tailwind, so its reversal isn't actionable.
 */
export const flowInvertedBadge = (
  optionType: 'C' | 'P',
  fireTimeCumNcp: number | null,
  fireTimeCumNpp: number | null,
  liveFlowSnapshot: Pick<TickerNetFlowSnapshot, 'cumNcp' | 'cumNpp'> | null,
): { label: string; cls: string; tooltip: string } | null => {
  const state = computeFlowInverted({
    optionType,
    fireTimeCumNcp,
    fireTimeCumNpp,
    currentCumNcp: liveFlowSnapshot?.cumNcp,
    currentCumNpp: liveFlowSnapshot?.cumNpp,
  });
  if (state !== 'inverted') return null;
  return {
    label: 'Flow Inverted ⚠',
    cls: 'border-amber-500/70 bg-amber-950/40 text-amber-200',
    tooltip:
      'Ticker net flow agreed with this alert at fire time but no longer does. Per the lottery-net-flow-eda simulation, this is the strongest documented exit signal — the matched side has stopped winning.',
  };
};

/**
 * Aggregate side-volume + vol-weighted avg fill across the tape
 * series. Mirrors the totals UW shows above their contract chart
 * (Bid Vol / Mid Vol / Ask Vol / Avg Fill) so the user gets the
 * day's fill mix at a glance without staring at the bars. Null for an
 * empty series.
 */
export const computeTapeStats = (
  tapeSeries: readonly ContractTapeBar[],
): {
  bid: number;
  ask: number;
  mid: number;
  noSide: number;
  total: number;
  avgFill: number | null;
} | null => {
  if (tapeSeries.length === 0) return null;
  let bid = 0;
  let ask = 0;
  let mid = 0;
  let noSide = 0;
  let priceVolSum = 0;
  let volSum = 0;
  for (const r of tapeSeries) {
    bid += r.bidVol;
    ask += r.askVol;
    mid += r.midVol;
    noSide += r.noSideVol;
    if (r.avgPrice != null && Number.isFinite(r.avgPrice) && r.totalVol > 0) {
      priceVolSum += r.avgPrice * r.totalVol;
      volSum += r.totalVol;
    }
  }
  return {
    bid,
    ask,
    mid,
    noSide,
    total: bid + ask + mid + noSide,
    avgFill: volSum > 0 ? priceVolSum / volSum : null,
  };
};

/**
 * Minutes left in the cohort's average-hold window (negative once it has
 * closed), or null when the alert carries no average hold. The type says
 * `number`, but the feeds are `z.looseObject` payloads and a row can come
 * back from localStorage, so nothing at the client guarantees the field. A
 * missing or null hold leaves the EXIT chip without a countdown. The guard
 * covers both: an `undefined` hold would make the countdown NaN, and a `null`
 * one would count as 0 minutes, which `computeExitNow` reads as an expired
 * hold and paints a false EXIT chip (`remainingMin <= 0` is expired).
 */
export const holdRemainingMin = (
  anchorIso: string,
  avgHoldMinutes: number | null | undefined,
  nowMs: number,
): number | null =>
  avgHoldMinutes != null
    ? computeCountdownRemaining(anchorIso, avgHoldMinutes, nowMs)
    : null;
