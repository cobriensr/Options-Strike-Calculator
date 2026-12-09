// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  computeTradePlan,
  fmtSigned,
  type TradePlan,
} from '../../utils/periscope-trade-plan';
import type { PeriscopeView } from '../../hooks/usePeriscopeExposure';

/**
 * Coverage-fill tests for `computeTradePlan`. The public entry is the only
 * exported function from `periscope-trade-plan.ts`; the internal helpers
 * `buildSummary` and `buildWaitZone` are exercised by constructing views
 * that route through to each branch.
 *
 * Source uses two key constants (private to the module):
 *   - NEAR_WALL_PTS = 15
 *   - CHARM_TALLY_NOISE_THRESHOLD = 1_000_000
 *
 * We pass values clearly above/below those thresholds rather than importing
 * them.
 */

const NEAR = 10; // < 15 ⇒ "near spot"
const FAR = 30; // > 15 ⇒ "not near spot"
const CHARM_HIGH = 2_000_000; // > 1M ⇒ above noise
const CHARM_LOW = 100_000; // < 1M ⇒ flat / noise

interface ViewOverrides {
  spot?: number;
  ceiling?: PeriscopeView['gamma']['ceiling'];
  floor?: PeriscopeView['gamma']['floor'];
  charmNear?: number;
  charmWide?: number;
  breaches?: PeriscopeView['breaches'];
  cone?: PeriscopeView['cone'];
}

function makeView(overrides: ViewOverrides = {}): PeriscopeView {
  const spot = overrides.spot ?? 6000;
  return {
    capturedAt: '2026-05-10T15:00:00Z',
    priorCapturedAt: null,
    expiry: '2026-05-10',
    spot,
    gamma: {
      ceiling: overrides.ceiling ?? null,
      floor: overrides.floor ?? null,
      accelTop: [],
      topByAbsNear: [],
    },
    charm: {
      tallyNear50: overrides.charmNear ?? 0,
      tallyWide100: overrides.charmWide ?? 0,
      topByAbs: [],
      charmZeroStrike: null,
    },
    vanna: { topByAbs: [] },
    signFlips: [],
    cone: overrides.cone ?? null,
    breaches: overrides.breaches ?? [],
  };
}

function ranked(strike: number, value: number, spot: number) {
  return { strike, value, ptsFromSpot: strike - spot };
}

/** Wrapper so a test can express its case shape inline. */
function plan(overrides: ViewOverrides): TradePlan {
  return computeTradePlan(makeView(overrides));
}

describe('computeTradePlan — bias classifier', () => {
  it("returns bias='long-only' when long is safe and short is not safe", () => {
    // ceiling far above (not capped), no floor (short is noTradeReason avoid)
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: CHARM_HIGH, // charmDir = 'up' ⇒ long.verdict = 'safe'
      charmWide: CHARM_HIGH,
    });
    expect(result.long.verdict).toBe('safe');
    expect(result.short.verdict).toBe('avoid');
    expect(result.bias).toBe('long-only');
  });

  it("returns bias='short-only' when short is safe and long is not safe", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -CHARM_HIGH, // charmDir = 'down' ⇒ short.verdict = 'safe'
      charmWide: -CHARM_HIGH,
    });
    expect(result.short.verdict).toBe('safe');
    expect(result.long.verdict).toBe('avoid');
    expect(result.bias).toBe('short-only');
  });

  it("returns bias='fade-only' when neither side is safe and charm is flat", () => {
    // Both walls far (no avoid from wall proximity), charm flat ⇒ both plans
    // become 'conditional', so neither 'avoid' (bypasses no-trade branch) and
    // neither 'safe' (bypasses long-only / short-only) ⇒ fade-only.
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_LOW,
      charmWide: CHARM_LOW,
    });
    expect(result.long.verdict).toBe('conditional');
    expect(result.short.verdict).toBe('conditional');
    expect(result.bias).toBe('fade-only');
  });

  it("returns bias='two-sided' as the fallback when neither single-side branch applies and charm is not flat", () => {
    // ceiling NEAR (long ⇒ avoid), floor FAR (short ⇒ conditional, since
    // charmDir = 'up' not 'down'), charm not flat ⇒ falls through to the
    // final else ⇒ two-sided.
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + NEAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_HIGH,
      charmWide: CHARM_HIGH,
    });
    expect(result.long.verdict).toBe('avoid');
    expect(result.short.verdict).toBe('conditional');
    expect(result.bias).toBe('two-sided');
  });
});

describe('computeTradePlan — regime classifier', () => {
  it("returns regime='drift-and-cap' when a wall sits near spot", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + NEAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_HIGH,
      charmWide: CHARM_HIGH,
    });
    expect(result.regime).toBe('drift-and-cap');
  });

  it("returns regime='chop' when no wall is near spot and charm is flat", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_LOW,
      charmWide: CHARM_LOW,
    });
    expect(result.regime).toBe('chop');
  });

  it("returns regime='drift-and-cap' (else branch) when no wall near spot but charm has direction", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_HIGH,
      charmWide: CHARM_HIGH,
    });
    expect(result.regime).toBe('drift-and-cap');
  });
});

describe('computeTradePlan — buildSummary regime prefixes', () => {
  it("regime='pin' produces a summary starting with 'Pin setup'", () => {
    // Both walls within NEAR_WALL_PTS ⇒ pinCandidate path (separate from
    // buildSummary, but the summary string still leads with 'Pin setup').
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + NEAR, 1e9, spot),
      floor: ranked(spot - NEAR, 1e9, spot),
      charmNear: CHARM_LOW,
      charmWide: CHARM_LOW,
    });
    expect(result.regime).toBe('pin');
    expect(result.summary.startsWith('Pin setup')).toBe(true);
  });

  it("regime='drift-and-cap' produces a summary starting with 'Drift-and-cap setup'", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + NEAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_HIGH,
      charmWide: CHARM_HIGH,
    });
    expect(result.regime).toBe('drift-and-cap');
    expect(result.summary.startsWith('Drift-and-cap setup')).toBe(true);
  });

  it("regime='chop' produces a summary starting with 'Range / chop'", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_LOW,
      charmWide: CHARM_LOW,
    });
    expect(result.regime).toBe('chop');
    expect(result.summary.startsWith('Range / chop')).toBe(true);
  });
});

describe('computeTradePlan — buildSummary wall clauses', () => {
  it("includes 'bracketed by +γ {floor}/{ceiling}' when both walls are present", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_LOW,
      charmWide: CHARM_LOW,
    });
    expect(result.summary).toContain(
      `bracketed by +γ ${spot - FAR}/${spot + FAR}`,
    );
  });

  it("includes '+γ ceiling {strike} caps upside' when only ceiling is present", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: CHARM_HIGH,
      charmWide: CHARM_HIGH,
    });
    expect(result.summary).toContain(`+γ ceiling ${spot + FAR} caps upside`);
    expect(result.summary).not.toContain('bracketed by');
  });

  it("includes '+γ floor {strike} catches downside' when only floor is present", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -CHARM_HIGH,
      charmWide: -CHARM_HIGH,
    });
    expect(result.summary).toContain(`+γ floor ${spot - FAR} catches downside`);
    expect(result.summary).not.toContain('bracketed by');
  });
});

describe('computeTradePlan — buildSummary charm clauses', () => {
  it("describes positive charm above noise as 'mechanical buy into close'", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_HIGH,
      charmWide: CHARM_HIGH,
    });
    expect(result.summary).toContain('mechanical buy into close');
    expect(result.summary).not.toContain('charm flow flat');
  });

  it("describes negative charm above noise as 'mechanical sell into close'", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -CHARM_HIGH,
      charmWide: -CHARM_HIGH,
    });
    expect(result.summary).toContain('mechanical sell into close');
    expect(result.summary).not.toContain('charm flow flat');
  });

  it("describes charm below noise as 'charm flow flat'", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_LOW,
      charmWide: CHARM_LOW,
    });
    expect(result.summary).toContain('charm flow flat');
    expect(result.summary).not.toContain('mechanical');
  });

  it("summary string ends with 'bias: {bias}.'", () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_LOW,
      charmWide: CHARM_LOW,
    });
    expect(result.bias).toBe('fade-only');
    expect(result.summary.endsWith(`bias: ${result.bias}.`)).toBe(true);
  });
});

describe('computeTradePlan — buildWaitZone branches', () => {
  it('returns null when no actionable setup (both triggers null AND both verdicts avoid)', () => {
    // ceiling NEAR (long avoid, trigger null), floor null (short
    // noTradeReason avoid, trigger null). Both avoid + both null ⇒ null.
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + NEAR, 1e9, spot),
      floor: null,
      charmNear: CHARM_HIGH,
      charmWide: CHARM_HIGH,
    });
    expect(result.long.verdict).toBe('avoid');
    expect(result.short.verdict).toBe('avoid');
    expect(result.long.trigger).toBeNull();
    expect(result.short.trigger).toBeNull();
    expect(result.waitZone).toBeNull();
  });

  it("returns '{short}-{long} - no edge until either trigger fires.' when both triggers are present", () => {
    // Both walls FAR + charm flat ⇒ both plans 'conditional', both with
    // triggers (spot+2 / spot-2).
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_LOW,
      charmWide: CHARM_LOW,
    });
    expect(result.long.trigger).toBe(spot + 2);
    expect(result.short.trigger).toBe(spot - 2);
    expect(result.waitZone).toBe(
      `${(spot - 2).toFixed(0)}–${(spot + 2).toFixed(0)} — no edge until either trigger fires.`,
    );
  });

  it("returns 'Below {long} (current {spot}) - no long edge.' when only the long trigger is present", () => {
    // ceiling FAR + charm up ⇒ long safe with trigger=spot+2; floor null ⇒
    // short noTradeReason with trigger null.
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: CHARM_HIGH,
      charmWide: CHARM_HIGH,
    });
    expect(result.long.trigger).toBe(spot + 2);
    expect(result.short.trigger).toBeNull();
    expect(result.waitZone).toBe(
      `Below ${(spot + 2).toFixed(0)} (current ${spot.toFixed(0)}) — no long edge.`,
    );
  });

  it("returns 'Above {short} (current {spot}) - no short edge.' when only the short trigger is present", () => {
    // floor FAR + charm down ⇒ short safe with trigger=spot-2; ceiling null
    // ⇒ long noTradeReason with trigger null.
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -CHARM_HIGH,
      charmWide: -CHARM_HIGH,
    });
    expect(result.short.trigger).toBe(spot - 2);
    expect(result.long.trigger).toBeNull();
    expect(result.waitZone).toBe(
      `Above ${(spot - 2).toFixed(0)} (current ${spot.toFixed(0)}) — no short edge.`,
    );
  });
});

describe('computeTradePlan — drift levels and the charm threshold', () => {
  const spot = 6000;

  it('levels a safe long and a conditional short with structural stops', () => {
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: CHARM_HIGH,
      charmWide: CHARM_HIGH,
    });

    expect(result.long).toEqual({
      verdict: 'safe',
      reason:
        'charm tally positive (+2.0M near 50); mechanical /ES drift up toward 6030',
      trigger: 6002,
      stop: 5965,
      target: 6030,
    });
    expect(result.short).toEqual({
      verdict: 'conditional',
      reason:
        "+γ floor at 5970 is 30 pts away — room to drop, but charm tally +2.0M near 50 doesn't confirm",
      trigger: 5998,
      stop: 6035,
      target: 5970,
    });
  });

  it('levels a safe short and a conditional long when charm is negative', () => {
    const result = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -CHARM_HIGH,
      charmWide: -CHARM_HIGH,
    });

    expect(result.short).toEqual({
      verdict: 'safe',
      reason:
        'charm tally negative (-2.0M near 50); mechanical /ES drift down toward 5970',
      trigger: 5998,
      stop: 6035,
      target: 5970,
    });
    expect(result.long).toEqual({
      verdict: 'conditional',
      reason:
        "+γ ceiling at 6030 is 30 pts away — room to drift, but charm tally -2.0M near 50 doesn't confirm",
      trigger: 6002,
      stop: 5965,
      target: 6030,
    });
  });

  it('gives a long no stop when there is no floor to defend, and a short none without a ceiling', () => {
    const longOnly = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: CHARM_HIGH,
    });
    const shortOnly = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -CHARM_HIGH,
    });

    expect(longOnly.long.stop).toBeNull();
    expect(shortOnly.short.stop).toBeNull();
  });

  // The charm threshold is read from the tally as the panel prints it: the
  // tally "+1.0M" is a direction and "+999.9K" is flat, so 999,950 (which
  // prints as +1.0M) is a direction and 999,949 (+999.9K) is flat.
  it('reads a near-50 charm tally on its printed size: exactly 1M and 999,950 are a direction, 999,949 is flat', () => {
    const upAt1M = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: 1_000_000,
    });
    const upAtRoundedUp = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: 999_950,
    });
    const flatJustBelow = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: 999_949,
    });
    const downAt1M = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -1_000_000,
    });
    const downAtRoundedUp = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -999_950,
    });
    const flatJustAbove = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -999_949,
    });

    expect(upAt1M.long.verdict).toBe('safe');
    expect(upAtRoundedUp.long.verdict).toBe('safe');
    expect(flatJustBelow.long.verdict).toBe('conditional');
    expect(downAt1M.short.verdict).toBe('safe');
    expect(downAtRoundedUp.short.verdict).toBe('safe');
    expect(flatJustAbove.short.verdict).toBe('conditional');
  });

  // The direction reason names a side ("positive" / "negative") from the
  // near-50 tally, so it prints that tally, not the ±100 one: the two can
  // lean opposite ways.
  it('prints the near-50 tally beside the direction word, even when the ±100 tally leans the other way', () => {
    const longUp = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: CHARM_HIGH,
      charmWide: -1_500_000,
    });
    const shortDown = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -CHARM_HIGH,
      charmWide: 1_500_000,
    });

    expect(longUp.long.verdict).toBe('safe');
    expect(longUp.long.reason).toBe(
      'charm tally positive (+2.0M near 50); mechanical /ES drift up toward 6030',
    );
    expect(shortDown.short.verdict).toBe('safe');
    expect(shortDown.short.reason).toBe(
      'charm tally negative (-2.0M near 50); mechanical /ES drift down toward 5970',
    );
  });

  it('prints the near-50 tally in the "doesn\'t confirm" reasons too, whatever the ±100 tally is', () => {
    const longFlat = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: 300_000,
      charmWide: -2_000_000,
    });
    const shortFlat = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - FAR, 1e9, spot),
      charmNear: -300_000,
      charmWide: 2_000_000,
    });

    expect(longFlat.long.reason).toBe(
      "+γ ceiling at 6030 is 30 pts away — room to drift, but charm tally +300.0K near 50 doesn't confirm",
    );
    expect(shortFlat.short.reason).toBe(
      "+γ floor at 5970 is 30 pts away — room to drop, but charm tally -300.0K near 50 doesn't confirm",
    );
  });

  it('never calls a near-50 tally flat beside a figure that prints as a million', () => {
    const flat = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: 999_949,
      charmWide: 999_949,
    });
    const direction = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: null,
      charmNear: 999_950,
      charmWide: 999_950,
    });

    // flat: the reason prints the figure it called flat
    expect(flat.long.reason).toContain('charm tally +999.9K near 50');
    expect(flat.long.reason).toContain("doesn't confirm");
    // direction: the reason prints the figure it called a direction
    expect(direction.long.reason).toBe(
      'charm tally positive (+1.0M near 50); mechanical /ES drift up toward 6030',
    );
  });

  it('words the summary charm clause from the wide tally on its printed size: 1M and 999,950 are a direction, 999,949 is flat', () => {
    const at1M = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmWide: 1_000_000,
    });
    const roundedUp = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmWide: 999_950,
    });
    const roundedUpNegative = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmWide: -999_950,
    });
    const below = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmWide: 999_949,
    });
    const belowNegative = plan({
      spot,
      ceiling: ranked(spot + FAR, 1e9, spot),
      floor: ranked(spot - FAR, 1e9, spot),
      charmWide: -999_949,
    });

    expect(at1M.summary).toContain(
      'charm ±100 +1.0M (mechanical buy into close)',
    );
    expect(roundedUp.summary).toContain(
      'charm ±100 +1.0M (mechanical buy into close)',
    );
    expect(roundedUpNegative.summary).toContain(
      'charm ±100 -1.0M (mechanical sell into close)',
    );
    expect(below.summary).toContain('charm flow flat');
    expect(belowNegative.summary).toContain('charm flow flat');
  });
});

describe('computeTradePlan — a near +γ floor', () => {
  it('avoids the short side when a +γ floor sits within 15 pts below spot', () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - NEAR, 1e9, spot),
    });

    expect(result.short).toEqual({
      verdict: 'avoid',
      reason:
        '+γ floor 5990 sits 10 pts below spot — passive bid catches selloffs',
      trigger: null,
      stop: null,
      target: 5990,
    });
    expect(result.long.reason).toBe('no +γ ceiling identified');
    expect(result.regime).toBe('drift-and-cap');
    expect(result.bias).toBe('no-trade');
    expect(result.waitZone).toBeNull();
  });

  it('mirrors the near +γ ceiling read: the long side avoids and targets the ceiling', () => {
    const spot = 6000;
    const result = plan({
      spot,
      ceiling: ranked(spot + NEAR, 1e9, spot),
      floor: null,
    });

    expect(result.long).toEqual({
      verdict: 'avoid',
      reason:
        '+γ ceiling 6010 sits 10 pts above spot — mechanical cap, naked longs fight dealer hedging',
      trigger: null,
      stop: null,
      target: 6010,
    });
    expect(result.short.reason).toBe('no +γ floor identified');
  });

  it('treats a floor exactly 15 pts away as near and one at 16 as not near', () => {
    const spot = 6000;
    const at15 = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - 15, 1e9, spot),
    });
    const at16 = plan({
      spot,
      ceiling: null,
      floor: ranked(spot - 16, 1e9, spot),
    });

    expect(at15.short.verdict).toBe('avoid');
    expect(at16.short.verdict).toBe('conditional');
  });

  it('treats a ceiling exactly 15 pts away as near and one at 16 as not near', () => {
    const spot = 6000;
    const at15 = plan({
      spot,
      ceiling: ranked(spot + 15, 1e9, spot),
      floor: null,
    });
    const at16 = plan({
      spot,
      ceiling: ranked(spot + 16, 1e9, spot),
      floor: null,
    });

    expect(at15.long.verdict).toBe('avoid');
    expect(at16.long.verdict).toBe('conditional');
  });
});

// The near-wall threshold is read from the distance as the reason prints it
// (whole points): a wall that prints "15 pts" is near whatever the cents say,
// and one that prints "16 pts" is not.
describe('computeTradePlan — wall distance read as printed', () => {
  it('reads a ceiling 15.4 pts away as near, the same as one 15.0 pts away', () => {
    const ceiling = ranked(6015, 1e9, 6000);
    const exact = plan({ spot: 6000, ceiling });
    const roundsDown = plan({ spot: 5999.6, ceiling });
    const roundsUp = plan({ spot: 5999.4, ceiling });

    expect(exact.long.verdict).toBe('avoid');
    expect(exact.long.reason).toContain('sits 15 pts above spot');
    expect(roundsDown.long.verdict).toBe('avoid');
    expect(roundsDown.long.reason).toContain('sits 15 pts above spot');
    expect(roundsUp.long.verdict).toBe('conditional');
    expect(roundsUp.long.reason).toContain('is 16 pts away');
  });

  it('reads a floor 15.4 pts away as near, the same as one 15.0 pts away', () => {
    const floor = ranked(5985, 1e9, 6000);
    const exact = plan({ spot: 6000, floor });
    const roundsDown = plan({ spot: 6000.4, floor });
    const roundsUp = plan({ spot: 6000.6, floor });

    expect(exact.short.verdict).toBe('avoid');
    expect(exact.short.reason).toContain('sits 15 pts below spot');
    expect(roundsDown.short.verdict).toBe('avoid');
    expect(roundsDown.short.reason).toContain('sits 15 pts below spot');
    expect(roundsUp.short.verdict).toBe('conditional');
    expect(roundsUp.short.reason).toContain('is 16 pts away');
  });

  it('reads the pin test from the printed distances too: both walls at 15.4 pts still pin', () => {
    const result = plan({
      spot: 6000,
      ceiling: ranked(6015.4, 1e9, 6000),
      floor: ranked(5984.6, 1e9, 6000),
    });
    const tooFar = plan({
      spot: 6000,
      ceiling: ranked(6015.6, 1e9, 6000),
      floor: ranked(5984.4, 1e9, 6000),
    });

    expect(result.regime).toBe('pin');
    expect(result.long.reason).toBe(
      '+γ ceiling at 6015.4 caps rallies (15 pts above)',
    );
    expect(result.short.reason).toBe(
      '+γ floor at 5984.6 catches selloffs (15 pts below)',
    );
    expect(tooFar.regime).not.toBe('pin');
  });

  it('words the pin summary distances with a sign, and prints a distance that rounds to zero as "0 pts"', () => {
    const spot = 6000.4;
    const result = plan({
      spot,
      ceiling: ranked(6010, 1e9, spot),
      floor: ranked(6000, 1e9, spot),
    });

    expect(result.regime).toBe('pin');
    expect(result.summary).toContain(
      '+γ ceiling 6010 (+10 pts) and +γ floor 6000 (0 pts) bracket spot tightly.',
    );
  });

  it('prints a ceiling that rounds to zero distance as "0 pts" too', () => {
    const spot = 5999.6;
    const result = plan({
      spot,
      ceiling: ranked(6000, 1e9, spot),
      floor: ranked(5990, 1e9, spot),
    });

    expect(result.summary).toContain(
      '+γ ceiling 6000 (0 pts) and +γ floor 5990 (-10 pts) bracket spot tightly.',
    );
  });
});

describe('computeTradePlan — cone-breach levels', () => {
  const upperBreach = {
    direction: 'upper' as const,
    breachTime: '2026-05-10T15:00:00Z',
    spotAtBreach: 6003,
    ptsPastBound: 3,
  };
  const lowerBreach = {
    direction: 'lower' as const,
    breachTime: '2026-05-10T15:00:00Z',
    spotAtBreach: 5997,
    ptsPastBound: 3,
  };
  const cone = {
    coneUpper: 6010,
    coneLower: 5990,
    coneWidth: 20,
    asymmetryPts: 0,
    spotAtCalc: 6000,
  };

  it('stops an upper-breach long 2 pts inside the cone upper bound', () => {
    const result = plan({ spot: 6000, cone, breaches: [upperBreach] });

    expect(result.regime).toBe('cone-breach-up');
    expect(result.long.trigger).toBe(6000);
    expect(result.long.stop).toBe(6008);
  });

  it('falls back to spot - 2 as the upper bound when there is no cone', () => {
    const result = plan({ spot: 6000, cone: null, breaches: [upperBreach] });

    expect(result.regime).toBe('cone-breach-up');
    expect(result.long.trigger).toBe(6000);
    expect(result.long.stop).toBe(5996);
    expect(result.long.target).toBeNull();
  });

  it('stops a lower-breach short 2 pts inside the cone lower bound', () => {
    const result = plan({ spot: 6000, cone, breaches: [lowerBreach] });

    expect(result.regime).toBe('cone-breach-down');
    expect(result.short.trigger).toBe(6000);
    expect(result.short.stop).toBe(5992);
  });

  it('falls back to spot + 2 as the lower bound when there is no cone', () => {
    const result = plan({ spot: 6000, cone: null, breaches: [lowerBreach] });

    expect(result.regime).toBe('cone-breach-down');
    expect(result.short.trigger).toBe(6000);
    expect(result.short.stop).toBe(6004);
    expect(result.short.target).toBeNull();
  });

  it('reads an upper breach before a lower one when both are present', () => {
    const result = plan({
      spot: 6000,
      cone,
      breaches: [lowerBreach, upperBreach],
    });

    expect(result.regime).toBe('cone-breach-up');
  });
});

describe('fmtSigned', () => {
  it('formats values >= 1M with M suffix and explicit sign', () => {
    expect(fmtSigned(2_500_000)).toBe('+2.5M');
    expect(fmtSigned(-2_500_000)).toBe('-2.5M');
    expect(fmtSigned(1_000_000)).toBe('+1.0M');
  });

  it('formats values in [1K, 1M) with K suffix and explicit sign', () => {
    expect(fmtSigned(2_500)).toBe('+2.5K');
    expect(fmtSigned(-2_500)).toBe('-2.5K');
    expect(fmtSigned(1_000)).toBe('+1.0K');
    expect(fmtSigned(999_949)).toBe('+999.9K');
  });

  it('formats values < 1K with no suffix and explicit sign', () => {
    expect(fmtSigned(500)).toBe('+500');
    expect(fmtSigned(-500)).toBe('-500');
    expect(fmtSigned(999)).toBe('+999');
    expect(fmtSigned(-999)).toBe('-999');
  });

  it('rounds the < 1K branch to integer (no decimals)', () => {
    expect(fmtSigned(123.456)).toBe('+123');
    expect(fmtSigned(-123.456)).toBe('-123');
    expect(fmtSigned(123.567)).toBe('+124');
  });

  // The unit and the sign are read from the figure as it prints, so a value
  // that rounds up to the next unit prints in that unit, and a value that
  // rounds to nothing prints no sign.
  describe('reads the unit and sign from the rounded figure', () => {
    it.each([
      // whole units round up to 1000: print +1.0K, not +1000
      [999.5, '+1.0K'],
      [-999.5, '-1.0K'],
      [999.4, '+999'],
      // one-decimal K rounds up to 1000.0K: print +1.0M, not +1000.0K
      [999_950, '+1.0M'],
      [-999_950, '-1.0M'],
      [999_999, '+1.0M'],
      [999_949, '+999.9K'],
      [-999_949, '-999.9K'],
      // a figure under half a unit rounds to nothing: no sign
      [0, '0'],
      [-0, '0'],
      [0.4, '0'],
      [-0.4, '0'],
      [Number.MIN_VALUE, '0'],
      [0.5, '+1'],
      [-0.5, '-1'],
    ])('fmtSigned(%s) prints %s', (input, printed) => {
      expect(fmtSigned(input)).toBe(printed);
    });
  });
});
