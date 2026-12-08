/**
 * useAnalysisContext — Builds the AnalysisContext object sent to the
 * /api/analyze endpoint.
 *
 * Extracted from the App.tsx useMemo block to reduce component size.
 * Pure computation — no side effects, no API calls.
 */

import { useMemo } from 'react';
import { getTopOIStrikes } from '../utils/pin-risk';
import {
  CHAIN_DELTA_RUNGS,
  FLOOR_ENTRY_DELTA,
  PREFERRED_ENTRY_DELTA,
} from '../constants';
import type {
  AnalysisContext,
  DeltaRung,
} from '../components/ChartAnalysis/types';
import type { CalculationResults } from '../types';
import type { ComputedSignals } from './useComputedSignals';
import type { ChainResponse, ChainStrike, EventItem } from '../types/api';

/**
 * For a given target rung (absolute delta in %), find the nearest-|delta|
 * strike in the provided chain side. Returns null if the side is empty.
 */
function nearestByAbsDelta(
  strikes: readonly ChainStrike[],
  targetAbsDelta: number,
): ChainStrike | null {
  if (strikes.length === 0) return null;
  const target = targetAbsDelta / 100;
  return strikes.reduce((best, s) =>
    Math.abs(Math.abs(s.delta) - target) <
    Math.abs(Math.abs(best.delta) - target)
      ? s
      : best,
  );
}

/**
 * Build the delta-rungs table for one side of the chain. For each rung in
 * CHAIN_DELTA_RUNGS, picks the nearest-|delta| strike. When two rungs collapse
 * onto the same actual strike, keeps the rung whose |delta| target is closest
 * to that strike's |delta|.
 */
function buildDeltaRungs(strikes: readonly ChainStrike[]): DeltaRung[] {
  if (strikes.length === 0) return [];
  // Map strike -> { match, targetRung } so dedupe can keep the best rung.
  const byStrike = new Map<
    number,
    { match: ChainStrike; targetRung: number }
  >();
  for (const rung of CHAIN_DELTA_RUNGS) {
    const match = nearestByAbsDelta(strikes, rung);
    if (!match) continue;
    const existing = byStrike.get(match.strike);
    if (!existing) {
      byStrike.set(match.strike, { match, targetRung: rung });
      continue;
    }
    // Same strike picked by two rungs — keep the one whose target is
    // closest to the strike's actual |delta|.
    const absDelta = Math.abs(match.delta) * 100;
    const existingDist = Math.abs(absDelta - existing.targetRung);
    const newDist = Math.abs(absDelta - rung);
    if (newDist < existingDist) {
      byStrike.set(match.strike, { match, targetRung: rung });
    }
  }
  return Array.from(byStrike.values())
    .map(({ match }) => ({
      delta: Math.abs(match.delta),
      strike: match.strike,
      bid: match.bid,
      ask: match.ask,
      iv: match.iv,
      oi: match.oi,
    }))
    .sort((a, b) => a.delta - b.delta);
}

export interface UseAnalysisContextParams {
  selectedDate: string;
  timeHour: string;
  timeMinute: string;
  timeAmPm: string;
  timezone: string;
  results: CalculationResults | null;
  dSpot: string;
  dVix: string;
  signals: ComputedSignals;
  clusterMult: number;
  /**
   * True when the selected date is past (ET): App's one flag, shared with
   * useComputedSignals' data note so the two can't disagree.
   */
  isBacktest: boolean;
  events: readonly EventItem[] | undefined;
  chain: ChainResponse | null;
  gexLandscapeBias?: string | null;
  /**
   * ISO capture time of a closed-session landscape (the landscape hook's
   * sanitized asOf). Sent untouched: the analyze body schema 400s the whole
   * call on a value that is not an ISO datetime with an offset.
   */
  gexLandscapeBiasClosedAsOf?: string | null;
}

export function useAnalysisContext({
  selectedDate,
  timeHour,
  timeMinute,
  timeAmPm,
  timezone,
  results,
  dSpot,
  dVix,
  signals,
  clusterMult,
  isBacktest,
  events,
  chain,
  gexLandscapeBias,
  gexLandscapeBiasClosedAsOf,
}: UseAnalysisContextParams): AnalysisContext {
  return useMemo(
    () =>
      ({
        selectedDate,
        entryTime: `${timeHour}:${timeMinute} ${timeAmPm} ${timezone}`,
        spx: results?.spot,
        spy: Number.parseFloat(dSpot) || undefined,
        vix: Number.parseFloat(dVix) || undefined,
        vix1d: signals.vix1d,
        vix9d: signals.vix9d,
        vvix: signals.vvix,
        sigma: results?.sigma,
        sigmaSource: signals.sigmaSource,
        T: results?.T,
        hoursRemaining: results?.hoursRemaining,
        deltaCeiling: signals.icCeiling ?? undefined,
        putSpreadCeiling: signals.putSpreadCeiling ?? undefined,
        callSpreadCeiling: signals.callSpreadCeiling ?? undefined,
        regimeZone: signals.regimeZone ?? undefined,
        clusterMult,
        dowLabel: signals.dowLabel ?? undefined,
        openingRangeSignal: signals.openingRangeSignal ?? undefined,
        openingRangeAvailable: signals.openingRangeAvailable,
        openingRangeHigh: signals.openingRangeHigh ?? undefined,
        openingRangeLow: signals.openingRangeLow ?? undefined,
        openingRangePctConsumed: signals.openingRangePctConsumed ?? undefined,
        vixTermSignal: signals.vixTermSignal ?? undefined,
        vixTermShape: signals.vixTermShape ?? undefined,
        clusterPutMult: signals.clusterPutMult ?? undefined,
        clusterCallMult: signals.clusterCallMult ?? undefined,
        rvIvRatio:
          signals.rvIvRatio == null
            ? undefined
            : `${signals.rvIvRatio.toFixed(2)} (${signals.rvIvLabel})`,
        rvAnnualized: signals.rvAnnualized ?? undefined,
        ivAccelMult: (() => {
          const row = results?.allDeltas.find((r) => !('error' in r));
          return row && !('error' in row) ? row.ivAccelMult : undefined;
        })(),
        prevClose: signals.prevClose ?? undefined,
        overnightGap:
          signals.overnightGap == null
            ? undefined
            : String(signals.overnightGap),
        // The selected date decides (App's flag), not whether it has
        // intraday history: today has history from its first candle, and
        // analyze skips the live-only context (positions, SPX candles,
        // midday chain) on a backtest.
        isBacktest,
        dataNote: signals.dataNote,
        events: (events ?? [])
          .filter(
            (e) =>
              (e.severity === 'high' || e.severity === 'medium') &&
              e.date === selectedDate,
          )
          .map((e) => ({
            event: e.event,
            time: e.time,
            severity: e.severity,
          })),
        // Undefined means the date's events are not known (still loading,
        // failed, or the forward list never loaded), which is not the same as
        // none: an explicit flag says so (owner decision, 2026-11-13). Sent
        // only then, so an older client's payload and a known list are
        // unchanged and the server keeps printing NONE for them.
        ...(events === undefined ? { eventsUnknown: true } : {}),
        topOIStrikes:
          chain?.puts?.length && chain?.calls?.length && results?.spot
            ? getTopOIStrikes(chain.puts, chain.calls, results.spot, 5)
            : undefined,
        skewMetrics: (() => {
          if (!chain?.puts?.length || !chain?.calls?.length) return undefined;
          // Find ~25-delta put and call, plus ATM
          const put25 = chain.puts.reduce((best, p) =>
            Math.abs(Math.abs(p.delta) - 0.25) <
            Math.abs(Math.abs(best.delta) - 0.25)
              ? p
              : best,
          );
          const call25 = chain.calls.reduce((best, c) =>
            Math.abs(c.delta - 0.25) < Math.abs(best.delta - 0.25) ? c : best,
          );
          const atm = chain.calls.reduce((best, c) =>
            Math.abs(c.delta - 0.5) < Math.abs(best.delta - 0.5) ? c : best,
          );
          if (!put25.iv || !call25.iv || !atm.iv) return undefined;
          const atmIV = atm.iv * 100;
          const put25dIV = put25.iv * 100;
          const call25dIV = call25.iv * 100;
          const putSkew25d = Math.round((put25dIV - atmIV) * 100) / 100;
          const callSkew25d = Math.round((call25dIV - atmIV) * 100) / 100;
          const skewRatio =
            callSkew25d !== 0
              ? Math.round(
                  (Math.abs(putSkew25d) / Math.abs(callSkew25d)) * 100,
                ) / 100
              : 0;
          return {
            put25dIV: Math.round(put25dIV * 100) / 100,
            call25dIV: Math.round(call25dIV * 100) / 100,
            atmIV: Math.round(atmIV * 100) / 100,
            putSkew25d,
            callSkew25d,
            skewRatio,
          };
        })(),
        targetDeltaStrikes: (() => {
          if (!chain?.puts?.length && !chain?.calls?.length) return undefined;
          const puts = buildDeltaRungs(chain?.puts ?? []);
          const calls = buildDeltaRungs(chain?.calls ?? []);
          if (puts.length === 0 && calls.length === 0) return undefined;
          return {
            preferredDelta: PREFERRED_ENTRY_DELTA,
            floorDelta: FLOOR_ENTRY_DELTA,
            puts,
            calls,
          };
        })(),
        gexLandscapeBias: gexLandscapeBias ?? undefined,
        gexLandscapeBiasClosedAsOf: gexLandscapeBiasClosedAsOf ?? undefined,
      }) satisfies AnalysisContext,
    [
      selectedDate,
      timeHour,
      timeMinute,
      timeAmPm,
      timezone,
      results,
      dSpot,
      dVix,
      signals,
      clusterMult,
      isBacktest,
      events,
      chain,
      gexLandscapeBias,
      gexLandscapeBiasClosedAsOf,
    ],
  );
}
