/**
 * Frozen test oracle. This file must never change.
 *
 * `detectChainFiresOracle` is a verbatim copy of `detectChainFires`
 * (api/_lib/lottery-finder.ts) as it stood at commit 2b7552fbd, before the
 * detector was rebuilt as a stepper. It called no unexported helper.
 * lottery-detector-property.test.ts holds the live detector equal to it on
 * seeded random streams.
 *
 * Don't fix, tidy or modernize it: an oracle that moves with the code proves
 * nothing. The one departure from the original is that the returned fire list,
 * and so each push into it, is typed `OracleFire`, which stays valid when
 * `LotteryFire` gains `triggerVolToOiDay`.
 *
 * The constants come from the live module, so a change to a threshold moves
 * both sides.
 */
import {
  LOTTERY_SPEC_V4,
  LOTTERY_WINDOW_MIN,
  type LotteryFire,
  type OptionTradeTick,
} from '../../_lib/lottery-finder.js';

export type OracleFire = Omit<LotteryFire, 'triggerVolToOiDay'>;

/**
 * Run the v4 detector on a single chain's per-tick stream for one day.
 *
 * Returns all qualifying fires (cooldown-filtered). Caller is responsible
 * for filtering canceled trades and price>0 before passing in.
 *
 * NOTE on tick ordering: ticks must be sorted by executedAt ascending.
 * The function does not re-sort because the cron passes pre-sorted rows
 * straight from a Postgres ORDER BY.
 *
 * `priorLastFireMs` (required; `null` when the chain has no earlier fire)
 * seeds the cooldown gate from a fire that landed before the current tick
 * window — used by the cron handler to persist the 5-min cooldown across
 * invocations. Without a seed, a 1-min cron with a 7-min scan window
 * re-qualifies the next available tick each run and emits a duplicate fire
 * with a slightly later timestamp, so a caller that omits it doesn't compile.
 */
export function detectChainFiresOracle(
  ticks: OptionTradeTick[],
  oi: number,
  dte: number,
  priorLastFireMs: number | null,
): OracleFire[] {
  if (dte > LOTTERY_SPEC_V4.dteMax || oi <= 0) return [];
  if (ticks.length < LOTTERY_SPEC_V4.cntWindowMin) return [];

  const n = ticks.length;
  const windowMs = LOTTERY_WINDOW_MIN * 60 * 1000;
  const cooldownMs = LOTTERY_SPEC_V4.cooldownMin * 60 * 1000;

  // Cumulative size (for cum vol/OI).
  let cumVol = 0;
  // First-tick underlying spot — matches Python p14 `iloc[0]` exactly so
  // the TS detector can't silently emit fires on a stream Python would
  // skip (per feedback_no_silent_methodology_changes).
  const firstTick = ticks[0]!;
  if (firstTick.underlyingPrice == null || firstTick.underlyingPrice <= 0) {
    return [];
  }
  const spotAtFirst = firstTick.underlyingPrice;

  const fires: OracleFire[] = [];
  // Seed from caller so the cooldown gate honors fires emitted in
  // prior cron invocations on the same chain.
  let lastFireTs: number | null = priorLastFireMs;

  // Two-pointer rolling window: windowStart slides right as ticks fall
  // out of the 5-min trailing window. Each iteration advances cumVol by
  // the current tick's size (so the trigger check uses the fresh sum).
  let windowStart = 0;
  let askSum = 0;
  let abSum = 0;
  let ivSum = 0;
  let ivCount = 0;
  let deltaSum = 0;
  let deltaCount = 0;
  let gammaSum = 0;
  let gammaCount = 0;
  let sizeSum = 0;
  let printCount = 0;

  const applyTick = (t: OptionTradeTick, sign: 1 | -1): void => {
    if (t.side === 'ask') askSum += sign;
    if (t.side === 'ask' || t.side === 'bid') abSum += sign;
    if (t.impliedVolatility != null) {
      ivSum += sign * t.impliedVolatility;
      ivCount += sign;
    }
    if (t.delta != null) {
      deltaSum += sign * t.delta;
      deltaCount += sign;
    }
    if (t.gamma != null) {
      gammaSum += sign * t.gamma;
      gammaCount += sign;
    }
    sizeSum += sign * t.size;
    printCount += sign;
  };

  for (let i = 0; i < n; i++) {
    const cur = ticks[i]!;
    applyTick(cur, 1);
    cumVol += cur.size;
    const tsMs = cur.executedAt.getTime();

    // Slide windowStart forward until every tick in [windowStart, i] is
    // strictly within the trailing 5-min window. Pandas `rolling('5min')`
    // is closed='right' = (t-5min, t], so a tick at exactly t-5min is
    // EXCLUDED. Hence `>=`, not `>`.
    while (
      windowStart < i &&
      tsMs - ticks[windowStart]!.executedAt.getTime() >= windowMs
    ) {
      applyTick(ticks[windowStart]!, -1);
      windowStart += 1;
    }

    if (printCount < LOTTERY_SPEC_V4.cntWindowMin) continue;

    const volToOiWindow = sizeSum / oi;
    if (volToOiWindow < LOTTERY_SPEC_V4.volToOiWindowMin) continue;

    const volToOiCum = cumVol / oi;
    if (volToOiCum < LOTTERY_SPEC_V4.volToOiCumMin) continue;

    if (ivCount === 0) continue;
    const ivMean = ivSum / ivCount;
    if (ivMean < LOTTERY_SPEC_V4.ivMin) continue;

    if (deltaCount === 0) continue;
    const deltaMean = deltaSum / deltaCount;
    if (Math.abs(deltaMean) < LOTTERY_SPEC_V4.absDeltaMin) continue;

    if (abSum === 0) continue;
    const askPct = askSum / abSum;
    if (askPct < LOTTERY_SPEC_V4.askPctMin) continue;

    // Cooldown gate.
    if (lastFireTs != null && tsMs - lastFireTs < cooldownMs) continue;

    // Entry = next print (or current if last in series).
    const entryIdx = Math.min(i + 1, n - 1);
    const entry = ticks[entryIdx]!;
    if (entry.price <= 0) continue;

    // Per-fire spot — captured from the trigger tick so successive
    // fires on the same chain carry their own underlying anchor for
    // cross-fire Δ computations. Mirrors the firstTick null-guard
    // (line 481) so a tick without a spot can't emit a fire.
    if (cur.underlyingPrice == null || cur.underlyingPrice <= 0) continue;
    const spotAtTrigger = cur.underlyingPrice;

    fires.push({
      triggerTimeCt: cur.executedAt,
      entryTimeCt: entry.executedAt,
      entryPrice: entry.price,
      triggerVolToOiWindow: volToOiWindow,
      triggerVolToOiCum: volToOiCum,
      triggerIv: ivMean,
      triggerDelta: deltaMean,
      // Mean gamma over the same window. NULL when no tick carried
      // a gamma value (older raw_payloads). Not part of any v4 gate
      // — informational, used for the gamma_at_trigger snapshot
      // column + combined_score's gamma bonus.
      triggerGamma: gammaCount > 0 ? gammaSum / gammaCount : null,
      triggerAskPct: askPct,
      triggerWindowPrints: printCount,
      triggerWindowSize: sizeSum,
      openInterest: oi,
      spotAtFirst,
      spotAtTrigger,
      alertSeq: 0, // tagged below
      minutesSincePrevFire: 0,
    });
    lastFireTs = tsMs;
  }

  // Tag alert_seq + minutes_since_prev_fire.
  for (let k = 0; k < fires.length; k++) {
    const f = fires[k]!;
    f.alertSeq = k + 1;
    if (k === 0) {
      f.minutesSincePrevFire = 0;
    } else {
      const prev = fires[k - 1]!;
      f.minutesSincePrevFire =
        (f.triggerTimeCt.getTime() - prev.triggerTimeCt.getTime()) / 60_000;
    }
  }
  return fires;
}
