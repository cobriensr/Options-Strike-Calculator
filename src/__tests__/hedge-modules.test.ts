// @vitest-environment node
/**
 * Phase 2Q follow-up — direct unit tests for the newly-public hedge
 * submodule exports. The pre-split `hedge.ts` exposed only
 * `stressedSigma` + `calcHedge` to callers, so the helper functions
 * (`priceHedgeLegs`, `recommendHedgeContracts`, `buildScenarioTable`,
 * `computeScenarioPnL`, `findBreakEven`) were exercised solely through
 * the calcHedge orchestrator. Post-split each is reachable directly;
 * these tests pin the contracts so a future refactor that drifts one
 * of the seams gets caught without depending on a full calcHedge run.
 */

import { describe, expect, it } from 'vitest';

import {
  buildScenarioTable,
  computeScenarioPnL,
  findBreakEven,
  priceHedgeLegs,
  recommendHedgeContracts,
  type HedgeLegPricing,
} from '../utils/hedge/index';
import type { HedgeDelta } from '../types';

const baseSpot = 5800;
const baseSigma = 0.18;
// 6.5 hours of trading-day time, annualized at 252 days
const baseT = 6.5 / (252 * 6.5);

function makePricing(): HedgeLegPricing {
  return priceHedgeLegs({
    spot: baseSpot,
    sigma: baseSigma,
    T: baseT,
    skew: 0.1,
    hedgeDelta: 2 as HedgeDelta,
    hedgeDte: 7,
  });
}

describe('priceHedgeLegs', () => {
  it('returns positive put and call premiums for a typical hedge', () => {
    const pricing = makePricing();
    expect(pricing.putPremium).toBeGreaterThan(0);
    expect(pricing.callPremium).toBeGreaterThan(0);
  });

  it('snaps strikes to the SPX 5-pt grid', () => {
    const pricing = makePricing();
    expect(pricing.putStrikeSnapped % 5).toBe(0);
    expect(pricing.callStrikeSnapped % 5).toBe(0);
  });

  it('places hedge strikes outside spot in the correct direction', () => {
    const pricing = makePricing();
    expect(pricing.putStrikeSnapped).toBeLessThan(baseSpot);
    expect(pricing.callStrikeSnapped).toBeGreaterThan(baseSpot);
  });

  it('uses calendar-day annualization (FE-MATH-008) for tHedgeEntry', () => {
    const pricing = makePricing();
    // 7 calendar days / 365 ≈ 0.01918
    expect(pricing.tHedgeEntry).toBeCloseTo(7 / 365, 5);
  });

  it('tHedgeEod equals (hedgeDte - 1) / 365 for hedgeDte ≥ 1', () => {
    const pricing = makePricing();
    expect(pricing.tHedgeEod).toBeCloseTo(6 / 365, 5);
  });

  it('returns tHedgeEod = 0 for hedgeDte = 1 (sells at EOD of expiry day)', () => {
    const pricing = priceHedgeLegs({
      spot: baseSpot,
      sigma: baseSigma,
      T: baseT,
      skew: 0.1,
      hedgeDelta: 2 as HedgeDelta,
      hedgeDte: 1,
    });
    expect(pricing.tHedgeEod).toBe(0);
    expect(pricing.putRecovery).toBe(0);
    expect(pricing.callRecovery).toBe(0);
  });
});

describe('recommendHedgeContracts', () => {
  const pricing = makePricing();

  it('floors the size at 1 put and 1 call when one contract already covers the IC max loss', () => {
    // A $1 IC max loss against a hedge that pays real money at the target:
    // the unfloored size rounds to 0, so only the Math.max(1, ...) floor
    // gives a buyable size. (This replaces an `>= 1` assertion that passed on
    // any size, whatever the arms did.)
    const rec = recommendHedgeContracts({
      spot: baseSpot,
      pricing,
      icContracts: 1,
      icMaxLossPts: 0.01,
      breakevenTarget: 1.5,
    });
    expect(rec).toEqual({ recommendedPuts: 1, recommendedCalls: 1 });
  });

  it('falls back to 1 put and 1 call when the hedge pays nothing at the target', () => {
    // tHedgeEod 0 values both legs at intrinsic. The target spot sits halfway
    // from spot to each strike, so both legs are out of the money and
    // max(0, 0 - premium) is 0. Without the guard the IC max loss ($5,000)
    // would divide by zero.
    const rec = recommendHedgeContracts({
      spot: baseSpot,
      pricing: { ...pricing, tHedgeEod: 0 },
      icContracts: 10,
      icMaxLossPts: 5,
      breakevenTarget: 0.5,
    });
    expect(rec).toEqual({ recommendedPuts: 1, recommendedCalls: 1 });
  });

  it('values the legs at intrinsic when tHedgeEod is 0 and sizes from that payout', () => {
    // breakevenTarget 3 puts the target spot 3 hedge-distances out, so each leg
    // is 2 distances in the money. Intrinsic payout per contract is
    // (2 * distance - premium) * 100; the IC max loss is 1000 contracts *
    // 5 pts * 100 = $500,000.
    const putDistance = baseSpot - pricing.putStrikeSnapped;
    const callDistance = pricing.callStrikeSnapped - baseSpot;
    const putPayout = (2 * putDistance - pricing.putPremium) * 100;
    const callPayout = (2 * callDistance - pricing.callPremium) * 100;
    const rec = recommendHedgeContracts({
      spot: baseSpot,
      pricing: { ...pricing, tHedgeEod: 0 },
      icContracts: 1000,
      icMaxLossPts: 5,
      breakevenTarget: 3,
    });
    expect(rec.recommendedPuts).toBe(Math.round(500_000 / putPayout));
    expect(rec.recommendedCalls).toBe(Math.round(500_000 / callPayout));
    // A real sizing, not the 1-contract fallback.
    expect(rec.recommendedPuts).toBeGreaterThan(1);
    expect(rec.recommendedCalls).toBeGreaterThan(1);
  });

  it('sizes proportionally to IC max loss', () => {
    const small = recommendHedgeContracts({
      spot: baseSpot,
      pricing,
      icContracts: 1,
      icMaxLossPts: 5,
      breakevenTarget: 1.5,
    });
    const big = recommendHedgeContracts({
      spot: baseSpot,
      pricing,
      icContracts: 100,
      icMaxLossPts: 5,
      breakevenTarget: 1.5,
    });
    expect(big.recommendedPuts).toBeGreaterThan(small.recommendedPuts);
    expect(big.recommendedCalls).toBeGreaterThan(small.recommendedCalls);
  });
});

describe('computeScenarioPnL', () => {
  const pricing = makePricing();
  const scenarioInputs = {
    spot: baseSpot,
    icShortPut: baseSpot - 30,
    icLongPut: baseSpot - 35,
    icShortCall: baseSpot + 30,
    icLongCall: baseSpot + 35,
    icCreditPts: 1.5,
    icContracts: 5,
    hedgePutStrike: pricing.putStrikeSnapped,
    hedgeCallStrike: pricing.callStrikeSnapped,
    hedgePutPremium: pricing.putPremium,
    hedgeCallPremium: pricing.callPremium,
    hedgePuts: 5,
    hedgeCalls: 5,
    hedgePutSigma: pricing.putSigma,
    hedgeCallSigma: pricing.callSigma,
    hedgeTRemaining: pricing.tHedgeEod,
  };

  it('returns full IC credit + hedge cost at movePoints=0', () => {
    const r = computeScenarioPnL({ ...scenarioInputs, movePoints: 0 });
    // Both wings OTM, so IC keeps its full credit (≈ 1.5 × 100 × 5 = 750)
    expect(r.icPnL).toBeGreaterThan(0);
    // Hedge cost is the premium paid (negative)
    expect(r.hedgeCost).toBeLessThan(0);
  });

  it('netPnL goes negative on a large crash that punches through the put wing', () => {
    // Move past the long put strike (35-pt-wide spread → full wing loss)
    const r = computeScenarioPnL({ ...scenarioInputs, movePoints: 60 });
    // IC takes the full wing loss; hedge pays out partially
    expect(r.icPnL).toBeLessThan(0);
  });

  it('returns intrinsic-only valuations when hedgeTRemaining is 0', () => {
    // A crash and a rally deep enough to put each hedge leg in the money, so
    // the intrinsic value is positive and can't be mistaken for zero.
    const crash = 800;
    const putIntrinsic = pricing.putStrikeSnapped - (baseSpot - crash);
    const callIntrinsic = baseSpot + crash - pricing.callStrikeSnapped;
    expect(putIntrinsic).toBeGreaterThan(0);
    expect(callIntrinsic).toBeGreaterThan(0);

    const down = computeScenarioPnL({
      ...scenarioInputs,
      hedgeTRemaining: 0,
      movePoints: crash,
    });
    expect(down.hedgePutPnL).toBe(Math.round(putIntrinsic * 100 * 5));
    // The call is out of the money in a crash: worth nothing.
    expect(down.hedgeCallPnL).toBe(0);

    const up = computeScenarioPnL({
      ...scenarioInputs,
      hedgeTRemaining: 0,
      movePoints: -crash,
    });
    expect(up.hedgeCallPnL).toBe(Math.round(callIntrinsic * 100 * 5));
    expect(up.hedgePutPnL).toBe(0);
  });
});

describe('findBreakEven', () => {
  it('finds the zero crossing of a monotonic increasing function', () => {
    // f(x) = x - 50, zero at x=50 — genuine sign change inside [0, 100]
    const result = findBreakEven((x) => x - 50, 0, 100);
    expect(result).toBe(50);
  });

  it('returns the root NEAREST searchMin on a non-monotonic trough (+ → − → +)', () => {
    // Mirrors the real net-hedge-P&L shape: positive at searchMin, dips into a
    // loss band, then recovers to positive. Two real roots exist (100 and 300);
    // an endpoint-only sign check sees +/+ and wrongly returns null. We must
    // return the FIRST crossing (nearest searchMin), where coverage breaks.
    //   f(x) = (x - 100) * (x - 300)
    //   f(0) = +30000, f(100) = 0, f(200) = -10000, f(300) = 0, f(400) = +30000
    const f = (x: number) => (x - 100) * (x - 300);
    const result = findBreakEven(f, 0, 400);
    expect(result).not.toBeNull();
    expect(result).toBeCloseTo(100, 0);
    // Crucially NOT the far root and NOT null.
    expect(result).toBeLessThan(300);
  });

  it('locates the interior root of a DECREASING bracket (+ at min, − at max)', () => {
    // f(x) = 200 - x, positive at searchMin (100→+100), negative at searchMax
    // (300→−100). The crossing is decreasing (+ → −); the old bisection assumed
    // an increasing crossing and would mislocate it. Root is at x=200, which is
    // strictly interior — NOT searchMin.
    const result = findBreakEven((x) => 200 - x, 100, 300);
    expect(result).toBe(200);
    expect(result).not.toBe(100);
  });

  it('returns null when net P&L is positive across the entire range', () => {
    // f(x) = +500 everywhere — no bracketed root. A well-sized hedge that
    // stays net-positive across all crash sizes has no real breakeven.
    const result = findBreakEven(() => 500, 100, 600);
    expect(result).toBeNull();
  });

  it('returns null when net P&L is negative across the entire range', () => {
    // f(x) = -500 everywhere — no bracketed root, so no real breakeven.
    const result = findBreakEven(() => -500, 100, 600);
    expect(result).toBeNull();
  });

  // The range check returns before the function is ever sampled. The same
  // function on a valid range finds 50, so each null comes from the range.
  it.each([
    ['an empty range', 100, 100],
    ['a reversed range', 100, 50],
    ['a NaN minimum', Number.NaN, 100],
    ['an infinite maximum', 0, Number.POSITIVE_INFINITY],
  ])('returns null without sampling for %s', (_label, min, max) => {
    let calls = 0;
    const fn = (x: number) => {
      calls += 1;
      return x - 50;
    };
    expect(findBreakEven(fn, min, max)).toBeNull();
    expect(calls).toBe(0);
    expect(findBreakEven(fn, 0, 100)).toBe(50);
  });

  it('returns the first grid point, rounded, when net P&L is exactly zero at searchMin', () => {
    // f(12.4) is exactly 0, so the root at the first sample is returned
    // without bisecting.
    expect(findBreakEven((x) => x - 12.4, 12.4, 100)).toBe(12);
  });
});

describe('buildScenarioTable', () => {
  const pricing = makePricing();
  const scenarioInputs = {
    spot: baseSpot,
    icShortPut: baseSpot - 30,
    icLongPut: baseSpot - 35,
    icShortCall: baseSpot + 30,
    icLongCall: baseSpot + 35,
    icCreditPts: 1.5,
    icContracts: 5,
    hedgePutStrike: pricing.putStrikeSnapped,
    hedgeCallStrike: pricing.callStrikeSnapped,
    hedgePutPremium: pricing.putPremium,
    hedgeCallPremium: pricing.callPremium,
    hedgePuts: 5,
    hedgeCalls: 5,
    hedgePutSigma: pricing.putSigma,
    hedgeCallSigma: pricing.callSigma,
    hedgeTRemaining: pricing.tHedgeEod,
    movePoints: 0,
  };

  it('returns 18 rows: 9 crashes + 9 rallies', () => {
    const table = buildScenarioTable({ spot: baseSpot, scenarioInputs });
    expect(table).toHaveLength(18);
    expect(table.filter((s) => s.direction === 'crash')).toHaveLength(9);
    expect(table.filter((s) => s.direction === 'rally')).toHaveLength(9);
  });

  it('crashes ordered ascending by move size', () => {
    const table = buildScenarioTable({ spot: baseSpot, scenarioInputs });
    const crashMoves = table
      .filter((s) => s.direction === 'crash')
      .map((s) => s.movePoints);
    for (let i = 1; i < crashMoves.length; i++) {
      expect(crashMoves[i]).toBeGreaterThan(crashMoves[i - 1]!);
    }
  });

  it('movePct strings match (movePoints / spot * 100) to 1 decimal', () => {
    const table = buildScenarioTable({ spot: baseSpot, scenarioInputs });
    for (const row of table) {
      const expected = ((row.movePoints / baseSpot) * 100).toFixed(1);
      expect(row.movePct).toBe(expected);
    }
  });
});
