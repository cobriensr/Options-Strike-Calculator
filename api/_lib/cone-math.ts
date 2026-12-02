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

/** `fixed2Text` reads |n| below this; far beyond any column the cone is stored in. */
export const FIXED2_LIMIT = 1e9;

/**
 * `n` at 2 decimals as text, rounded half away from zero on its decimal value.
 * This is how Postgres rounds a NUMERIC(_,2), so the compute-cone cron, which
 * writes the cone, and the repair script, which recomputes it from the stored
 * premiums, agree to the cent on every tie: K 5800 with a call and put of
 * 10.0025 each gives 5820.01 / 5780.00 / 40.01 from both.
 *
 * `Math.round(n * 100) / 100` does not always: it rounds the binary value, so
 * it gives 1.00 for 1.005 and 8520.00 for 8500 + 20.005, where the decimal
 * rounds up. Tried on every X.YY5 tie, it misrounds some below 5243 (1.005 is
 * the first) and some from 8192 to about 10486, and it agrees on all of them
 * from about 5243 to 8192, SPX 6900 to 7500 included. The cone is built from
 * marks of at most 4 decimals, so `toFixed(6)` first recovers the exact
 * decimal that float arithmetic blurred (7265 + 50.65 is 7315.650000000001),
 * and the rounding to 2 is then done on that text. No negative zero. Throws a
 * RangeError for a value that is not finite or is {@link FIXED2_LIMIT} or
 * more.
 */
export function fixed2Text(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) >= FIXED2_LIMIT) {
    throw new RangeError(`fixed2Text: ${n} is not a value it can read`);
  }
  const [whole = '0', fraction = ''] = Math.abs(n).toFixed(6).split('.');
  const hundredths =
    BigInt(whole + fraction.slice(0, 2)) +
    ((fraction[2] ?? '0') >= '5' ? 1n : 0n);
  const digits = hundredths.toString().padStart(3, '0');
  const body = `${digits.slice(0, -2)}.${digits.slice(-2)}`;
  return n < 0 && hundredths !== 0n ? `-${body}` : body;
}

/** The number `fixed2Text` renders: what a NUMERIC(_,2) column holds for `n`. */
export const fixed2 = (n: number): number => Number(fixed2Text(n));

/**
 * The regular-session bars the rule judges, oldest first: `market_time = 'r'`
 * and a close (the bar's start + 60 s) after `calcTime`. A bar still open at
 * the calc (the 08:32 bar for a 08:32:03 calc) counts, because its close is
 * information the cone did not have. One definition, so a caller that counts
 * the bars (the rebuild asks whether a session has any) cannot disagree with
 * the rule about which ones there are.
 */
export function regularBarsAfterCalc(
  bars: readonly ConeBar[],
  calcTime: Date,
): Array<{ closeMs: number; close: number }> {
  const calcMs = calcTime.getTime();
  return bars
    .filter((b) => b.market_time === 'r')
    .map((b) => ({ closeMs: b.timestamp.getTime() + BAR_MS, close: b.close }))
    .filter((b) => b.closeMs > calcMs)
    .sort((a, b) => a.closeMs - b.closeMs);
}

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
  const regular = regularBarsAfterCalc(bars, calcTime);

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
