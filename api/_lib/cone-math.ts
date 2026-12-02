/**
 * Straddle breakeven cone math, shared by the compute-cone cron and the
 * history repair scripts.
 *
 * The 0DTE long-straddle breakevens are the ATM strike plus and minus the
 * whole straddle (call mark + put mark). That is the width UW draws, the
 * width every consumer of `cone_levels` assumes (the Periscope skill, the
 * analyze prompt, the grader), and the one the owner chose on 2026-10-27
 * (Q8 in review-remediation-2026-10-26.md).
 *
 * Spec: docs/superpowers/specs/2026-11-28-cone-width-fix-design.md
 */

/**
 * Largest put-call parity error (pts) at which the ATM marks are still
 * trusted. Parity says C - P = F - K, and at 0DTE F is spot to within a
 * point or so, so |(C - P) - (spot - K)| is near zero when both marks are
 * live. Of the 123 stored sessions only four exceeded 5 pts: 2026-10-19
 * (45.32) and 2026-08-25 (26.07), both stale-mark days, and 2026-06-23
 * (5.23) and 2026-10-01 (5.01), which are fine. 10 keeps the last two and
 * catches the first two.
 */
export const CONE_PARITY_MAX_ERR_PTS = 10;

export interface ConeInputs {
  atmStrike: number;
  callMark: number;
  putMark: number;
  /** Underlying last at calc time. Used only for the parity check. */
  spot: number;
}

export interface ConeMath {
  coneUpper: number;
  coneLower: number;
  /** coneUpper - coneLower, two straddles. */
  coneWidth: number;
  /**
   * ATM put mark - ATM call mark. By put-call parity this is about
   * K - F, the strike's distance from the forward, so it tracks where the
   * ATM strike sits against spot. It is not put/call skew.
   */
  asymmetryPts: number;
  /** |(callMark - putMark) - (spot - atmStrike)|; see conePassesParity. */
  parityErrPts: number;
}

export function computeCone(q: ConeInputs): ConeMath {
  const straddle = q.callMark + q.putMark;
  return {
    coneUpper: q.atmStrike + straddle,
    coneLower: q.atmStrike - straddle,
    coneWidth: 2 * straddle,
    asymmetryPts: q.putMark - q.callMark,
    parityErrPts: Math.abs(q.callMark - q.putMark - (q.spot - q.atmStrike)),
  };
}

/** True when the marks agree with put-call parity closely enough to use. */
export function conePassesParity(parityErrPts: number): boolean {
  return parityErrPts <= CONE_PARITY_MAX_ERR_PTS;
}

/** One `index_candles_1m` row: `timestamp` is the bar's START. */
export interface ConeBar {
  timestamp: Date;
  /** 'pr' pre-market, 'r' regular, 'po' post-market. */
  market_time: string;
  close: number;
}

/**
 * One event `firstConeBreaches` returns. Not `ConeBreach`: periscope-format.ts
 * exports that name for the stored `cone_breach_events` shape.
 */
export interface FirstConeBreach {
  side: 'upper' | 'lower';
  /** The breaching bar's CLOSE time (its start + 60 s). */
  breachTime: Date;
  spot: number;
  bound: number;
  ptsPast: number;
}

const BAR_MS = 60_000;

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * The first close past each cone bound, per side, for one session.
 *
 * One rule for the live cron and the history rebuild, so the two agree by
 * construction. It looks only at regular-session bars (`market_time = 'r'`)
 * whose close is after `calcTime`: a pre-market or post-market print is not
 * a breach, and neither is a bar that finished before the cone existed. A
 * bar still open at the calc (the 08:32 bar for a 08:32:03 calc) counts,
 * because its close is information the cone did not have.
 *
 * Bars are put in time order here, so a batch the candle cron wrote in one go
 * gives the same answer as bars that arrived one a minute. The breach is
 * stamped with the bar's close time, the moment the close was known. A close
 * exactly on a bound is not past it.
 *
 * Throws a RangeError on an Invalid Date `calcTime` or a non-finite bound,
 * before it looks at the bars. Those make every comparison false, so the
 * rule would return no events and a caller that replaces a day's stored
 * events with the result (the history rebuild) would erase them on bad data
 * without any error.
 */
export function firstConeBreaches(
  bars: readonly ConeBar[],
  calcTime: Date,
  cone: { upper: number; lower: number },
): FirstConeBreach[] {
  const calcMs = calcTime.getTime();
  if (!Number.isFinite(calcMs)) {
    throw new RangeError('firstConeBreaches: calcTime is not a valid date');
  }
  if (!Number.isFinite(cone.upper) || !Number.isFinite(cone.lower)) {
    throw new RangeError(
      `firstConeBreaches: cone bounds must be finite (upper ${cone.upper}, lower ${cone.lower})`,
    );
  }
  const regular = bars
    .filter((b) => b.market_time === 'r')
    .map((b) => ({ closeMs: b.timestamp.getTime() + BAR_MS, close: b.close }))
    .filter((b) => b.closeMs > calcMs)
    .sort((a, b) => a.closeMs - b.closeMs);

  const found: FirstConeBreach[] = [];
  let upperDone = false;
  let lowerDone = false;
  for (const { closeMs, close } of regular) {
    if (upperDone && lowerDone) break;
    if (!upperDone && close > cone.upper) {
      upperDone = true;
      found.push({
        side: 'upper',
        breachTime: new Date(closeMs),
        spot: round2(close),
        bound: round2(cone.upper),
        ptsPast: round2(close - cone.upper),
      });
    } else if (!lowerDone && close < cone.lower) {
      lowerDone = true;
      found.push({
        side: 'lower',
        breachTime: new Date(closeMs),
        spot: round2(close),
        bound: round2(cone.lower),
        ptsPast: round2(cone.lower - close),
      });
    }
  }
  return found;
}
