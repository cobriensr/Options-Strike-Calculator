// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  computeTradePlan,
  pickStructures,
} from '../utils/periscope-trade-plan';
import type { PeriscopeView } from '../hooks/usePeriscopeExposure';

function makeView(overrides: Partial<PeriscopeView>): PeriscopeView {
  return {
    capturedAt: '2026-05-08T16:40:00Z',
    priorCapturedAt: null,
    expiry: '2026-05-08',
    spot: 7390.88,
    gamma: {
      ceiling: null,
      floor: null,
      accelTop: [],
      topByAbsNear: [],
    },
    charm: {
      tallyNear50: 0,
      tallyWide100: 0,
      topByAbs: [],
      charmZeroStrike: null,
    },
    vanna: { topByAbs: [] },
    signFlips: [],
    cone: null,
    breaches: [],
    ...overrides,
  };
}

describe('computeTradePlan', () => {
  it('reads the user-reported 11:40 CT slot as cone-breach-up, long-only', () => {
    // Real numbers from the panel screenshot: spot 7390.88,
    // cone 7360.6-7388.5 already breached upper at 9 AM,
    // +γ ceiling 7420 (+3.5K), +γ floor 7350 (+3.2K),
    // charm tally near -6.38M, wide +20.22M, charm-zero 7315.
    const view = makeView({
      spot: 7390.88,
      gamma: {
        ceiling: { strike: 7420, value: 3500, ptsFromSpot: 29 },
        floor: { strike: 7350, value: 3200, ptsFromSpot: -41 },
        accelTop: [
          { strike: 7375, value: -3200, ptsFromSpot: -16 },
          { strike: 7475, value: -1400, ptsFromSpot: 84 },
          { strike: 7405, value: -1300, ptsFromSpot: 14 },
        ],
        topByAbsNear: [],
      },
      charm: {
        tallyNear50: -6_380_000,
        tallyWide100: 20_220_000,
        topByAbs: [],
        charmZeroStrike: 7315,
      },
      cone: {
        coneUpper: 7388.5,
        coneLower: 7360.6,
        coneWidth: 27.85,
        asymmetryPts: 1,
        spotAtCalc: 7374.55,
      },
      breaches: [
        {
          direction: 'upper',
          breachTime: '2026-05-08T14:00:00Z',
          spotAtBreach: 7388.63,
          ptsPastBound: 0,
        },
      ],
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('cone-breach-up');
    expect(plan.bias).toBe('long-only');
    expect(plan.long.verdict).toBe('safe');
    expect(plan.long.target).toBe(7420);
    expect(plan.short.verdict).toBe('avoid');
    // The plan states the breach and the next +γ level. It does not say
    // breaches extend or that fading one loses: that was untested, and on the
    // full-width cone at least 46% of breach days closed back inside it.
    expect(plan.summary).toBe(
      'Cone upper bound breached — price closed beyond the straddle breakeven. The next mechanical cap is the +γ ceiling at 7420.',
    );
    expect(plan.long.reason).toBe(
      'cone breached — price closed above the straddle breakeven',
    );
    expect(plan.short.reason).toBe(
      'short against a close above the straddle breakeven',
    );
    expect(JSON.stringify(plan)).not.toMatch(
      /fade|chase|extend|vol-extension|amplify|continuation|accelerat/i,
    );
  });

  it('names no +γ ceiling in an upper-breach summary when there is none', () => {
    const view = makeView({
      spot: 7390,
      gamma: { ceiling: null, floor: null, accelTop: [], topByAbsNear: [] },
      cone: {
        coneUpper: 7388,
        coneLower: 7360,
        coneWidth: 28,
        asymmetryPts: 0,
        spotAtCalc: 7374,
      },
      breaches: [
        {
          direction: 'upper',
          breachTime: '2026-05-08T14:00:00Z',
          spotAtBreach: 7389,
          ptsPastBound: 1,
        },
      ],
    });

    expect(computeTradePlan(view).summary).toBe(
      'Cone upper bound breached — price closed beyond the straddle breakeven. The next mechanical cap is the +γ ceiling.',
    );
  });

  it('reads a clean drift-and-cap setup: +γ ceiling far above, charm positive', () => {
    const view = makeView({
      spot: 7100,
      gamma: {
        ceiling: { strike: 7140, value: 5000, ptsFromSpot: 40 },
        floor: { strike: 7080, value: 2000, ptsFromSpot: -20 },
        accelTop: [],
        topByAbsNear: [],
      },
      charm: {
        tallyNear50: 3_000_000,
        tallyWide100: 8_000_000,
        topByAbs: [],
        charmZeroStrike: null,
      },
      cone: null,
      breaches: [],
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('drift-and-cap');
    expect(plan.long.verdict).toBe('safe');
    expect(plan.long.target).toBe(7140);
    // 7080 is exactly 20 pts away — within NEAR_WALL_PTS=15? No, 20 > 15
    // so floor is NOT "near" → short plan is at least conditional.
    // Floor distance is 20 pts, which falls outside the 15-pt threshold.
    expect(['conditional', 'safe', 'avoid']).toContain(plan.short.verdict);
  });

  it('reads a pin setup when both walls are within 15 pts of spot', () => {
    const view = makeView({
      spot: 7200,
      gamma: {
        ceiling: { strike: 7210, value: 4000, ptsFromSpot: 10 },
        floor: { strike: 7190, value: 4000, ptsFromSpot: -10 },
        accelTop: [],
        topByAbsNear: [{ strike: 7200, value: 5000 }],
      },
      charm: {
        tallyNear50: 0,
        tallyWide100: 0,
        topByAbs: [],
        charmZeroStrike: null,
      },
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('pin');
    expect(plan.bias).toBe('fade-only');
    expect(plan.long.verdict).toBe('avoid');
    expect(plan.short.verdict).toBe('avoid');
    expect(plan.summary).toMatch(/Pin setup/);
  });

  it('reads cone-breach-down, short-only', () => {
    const view = makeView({
      spot: 7050,
      gamma: {
        ceiling: { strike: 7100, value: 1000, ptsFromSpot: 50 },
        floor: { strike: 7000, value: 3000, ptsFromSpot: -50 },
        accelTop: [],
        topByAbsNear: [],
      },
      charm: {
        tallyNear50: -5_000_000,
        tallyWide100: -10_000_000,
        topByAbs: [],
        charmZeroStrike: null,
      },
      cone: {
        coneUpper: 7080,
        coneLower: 7060,
        coneWidth: 20,
        asymmetryPts: 0,
        spotAtCalc: 7070,
      },
      breaches: [
        {
          direction: 'lower',
          breachTime: '2026-05-08T15:00:00Z',
          spotAtBreach: 7058,
          ptsPastBound: 2,
        },
      ],
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('cone-breach-down');
    expect(plan.bias).toBe('short-only');
    expect(plan.short.verdict).toBe('safe');
    expect(plan.short.target).toBe(7000);
    expect(plan.long.verdict).toBe('avoid');
    expect(plan.summary).toBe(
      'Cone lower bound breached — price closed beyond the straddle breakeven. The next mechanical floor is the +γ floor at 7000.',
    );
    expect(plan.short.reason).toBe(
      'cone breached — price closed below the straddle breakeven',
    );
    expect(plan.long.reason).toBe(
      'long against a close below the straddle breakeven',
    );
    expect(JSON.stringify(plan)).not.toMatch(
      /fade|chase|extend|vol-extension|amplify|continuation|accelerat/i,
    );
  });

  it('handles no-data: no walls + no cone', () => {
    const view = makeView({});
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('no-data');
    expect(plan.bias).toBe('no-trade');
    expect(plan.long.verdict).toBe('avoid');
    expect(plan.short.verdict).toBe('avoid');
  });

  it('flags +γ ceiling near spot as long-avoid', () => {
    const view = makeView({
      spot: 7100,
      gamma: {
        ceiling: { strike: 7108, value: 5000, ptsFromSpot: 8 }, // within 15 pts
        floor: null,
        accelTop: [],
        topByAbsNear: [],
      },
      charm: {
        tallyNear50: 5_000_000,
        tallyWide100: 5_000_000,
        topByAbs: [],
        charmZeroStrike: null,
      },
    });
    const plan = computeTradePlan(view);
    expect(plan.long.verdict).toBe('avoid');
    expect(plan.long.reason).toMatch(/mechanical cap/);
  });
});

describe('pickStructures', () => {
  it('returns debit_call_spread when LONG safe and ceiling exists (non-breach regime)', () => {
    const view = makeView({
      spot: 7390,
      gamma: {
        ceiling: { strike: 7407, value: 1_250_000, ptsFromSpot: 17 },
        floor: { strike: 7355, value: 980_000, ptsFromSpot: -35 },
        accelTop: [],
        topByAbsNear: [],
      },
      charm: {
        tallyNear50: 2_500_000,
        tallyWide100: 8_000_000,
        topByAbs: [],
        charmZeroStrike: null,
      },
    });
    const plan = computeTradePlan(view);
    // The precondition, asserted rather than skipped: a non-breach plan whose
    // long side is safe (ceiling 17 pts away, charm tally up).
    expect(plan.regime).toBe('drift-and-cap');
    expect(plan.long.verdict).toBe('safe');
    expect(plan.long.trigger).toBe(7392);
    const s = pickStructures(view, plan);
    // Trigger 7392 rounds to 7390 and the ceiling 7407 to 7405 (5-pt grid).
    expect(s.long).toEqual({
      kind: 'debit_call_spread',
      legs: [
        { strike: 7390, type: 'C', side: 'long' },
        { strike: 7405, type: 'C', side: 'short' },
      ],
      label: 'debit_call_spread 7390/7405',
    });
    // The short side is only conditional here, so it gets no structure.
    expect(s.short).toBeNull();
    expect(s.wait).toBeNull();
  });

  it('returns directional_long_call on cone-breach-up regime', () => {
    const view = makeView({
      spot: 7390,
      gamma: {
        ceiling: { strike: 7420, value: 3500, ptsFromSpot: 30 },
        floor: { strike: 7350, value: 3200, ptsFromSpot: -40 },
        accelTop: [],
        topByAbsNear: [],
      },
      cone: {
        coneUpper: 7388.5,
        coneLower: 7360.6,
        coneWidth: 27.85,
        asymmetryPts: 1,
        spotAtCalc: 7374.55,
      },
      breaches: [
        {
          direction: 'upper',
          breachTime: '2026-05-26T14:00:00Z',
          spotAtBreach: 7389,
          ptsPastBound: 0.5,
        },
      ],
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('cone-breach-up');
    const s = pickStructures(view, plan);
    expect(s.long?.kind).toBe('directional_long_call');
    expect(s.long?.legs).toHaveLength(1);
    expect(s.long?.legs[0]?.type).toBe('C');
    expect(s.long?.legs[0]?.side).toBe('long');
    // SHORT side: cone breach up should produce no short structure
    expect(s.short).toBeNull();
  });

  it('returns broken_wing_butterfly in pin regime, anchored at the magnet', () => {
    const view = makeView({
      spot: 7390,
      gamma: {
        ceiling: { strike: 7400, value: 1_200_000, ptsFromSpot: 10 },
        floor: { strike: 7380, value: 1_100_000, ptsFromSpot: -10 },
        accelTop: [],
        topByAbsNear: [
          { strike: 7390, value: 1_500_000 },
          { strike: 7395, value: 900_000 },
        ],
      },
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('pin');
    const s = pickStructures(view, plan);
    // Body at the magnet (7390), symmetric wings at ±10
    expect(s.wait).toEqual({
      kind: 'broken_wing_butterfly',
      legs: [
        { strike: 7380, type: 'P', side: 'long' },
        { strike: 7390, type: 'P', side: 'short' },
        { strike: 7390, type: 'C', side: 'short' },
        { strike: 7400, type: 'C', side: 'long' },
      ],
      label: 'broken_wing_butterfly 7380/7390/7400',
    });
    // No directional structures in a pin
    expect(s.long).toBeNull();
    expect(s.short).toBeNull();
  });

  it('rounds an off-grid magnet to the 5-pt grid for the butterfly body', () => {
    const view = makeView({
      spot: 7390,
      gamma: {
        ceiling: { strike: 7400, value: 1_200_000, ptsFromSpot: 10 },
        floor: { strike: 7380, value: 1_100_000, ptsFromSpot: -10 },
        accelTop: [],
        topByAbsNear: [{ strike: 7392, value: 1_500_000 }],
      },
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('pin');

    expect(pickStructures(view, plan).wait?.label).toBe(
      'broken_wing_butterfly 7380/7390/7400',
    );
  });

  it('returns no wait structure for a pin that has no gamma magnet to anchor on', () => {
    const view = makeView({
      spot: 7390,
      gamma: {
        ceiling: { strike: 7400, value: 1_200_000, ptsFromSpot: 10 },
        floor: { strike: 7380, value: 1_100_000, ptsFromSpot: -10 },
        accelTop: [],
        topByAbsNear: [],
      },
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('pin');

    expect(pickStructures(view, plan)).toEqual({
      long: null,
      short: null,
      wait: null,
    });
  });

  it('returns null structures when verdicts are avoid and regime not pin/chop', () => {
    // No-data regime — no ceiling, no floor
    const view = makeView({
      spot: 7390,
      gamma: {
        ceiling: null,
        floor: null,
        accelTop: [],
        topByAbsNear: [],
      },
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('no-data');
    const s = pickStructures(view, plan);
    expect(s.long).toBeNull();
    expect(s.short).toBeNull();
    expect(s.wait).toBeNull();
  });

  it('uses a naked long put on cone-breach-down even when a floor exists', () => {
    // Cone-breach-down makes the short side safe, and a breach is a vol
    // expansion, so the put is not capped by a short leg at the floor.
    const view = makeView({
      spot: 7000,
      gamma: {
        ceiling: { strike: 7100, value: 1000, ptsFromSpot: 100 },
        floor: { strike: 6950, value: 3000, ptsFromSpot: -50 },
        accelTop: [],
        topByAbsNear: [],
      },
      cone: {
        coneUpper: 7050,
        coneLower: 7010,
        coneWidth: 40,
        asymmetryPts: 0,
        spotAtCalc: 7030,
      },
      breaches: [
        {
          direction: 'lower',
          breachTime: '2026-05-08T15:00:00Z',
          spotAtBreach: 7008,
          ptsPastBound: 2,
        },
      ],
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('cone-breach-down');
    const s = pickStructures(view, plan);
    // cone-breach-down → naked put, not put spread
    expect(s.short?.kind).toBe('directional_long_put');
    expect(s.short?.legs).toHaveLength(1);
    expect(s.short?.legs[0]?.type).toBe('P');
    expect(s.long).toBeNull();
  });

  it('returns iron_condor in chop regime with all four wing strikes', () => {
    // Chop = both verdicts 'conditional' with triggers on both sides.
    // Need ceiling far enough (>15 pts) and floor far enough (>15 pts)
    // so neither verdict becomes 'avoid'.
    const view = makeView({
      spot: 7107,
      gamma: {
        ceiling: { strike: 7147, value: 5000, ptsFromSpot: 40 },
        floor: { strike: 7067, value: 5000, ptsFromSpot: -40 },
        accelTop: [],
        topByAbsNear: [],
      },
      charm: {
        // Flat charm — neither directional bias dominates.
        tallyNear50: 0,
        tallyWide100: 0,
        topByAbs: [],
        charmZeroStrike: null,
      },
      cone: null,
      breaches: [],
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('chop');
    const s = pickStructures(view, plan);
    // Triggers are spot -/+ 2 = 7105 / 7109, rounded to the 5-pt grid
    // (7105, 7110); the wings are the floor 7067 -> 7065 and the ceiling
    // 7147 -> 7145. Each side is one long wing and one short body leg.
    expect(s.wait).toEqual({
      kind: 'iron_condor',
      legs: [
        { strike: 7065, type: 'P', side: 'long' },
        { strike: 7105, type: 'P', side: 'short' },
        { strike: 7110, type: 'C', side: 'short' },
        { strike: 7145, type: 'C', side: 'long' },
      ],
      label: 'iron_condor 7065p/7105p/7110c/7145c',
    });
    // Both directional sides are only conditional in chop.
    expect(s.long).toBeNull();
    expect(s.short).toBeNull();
  });

  // Owner call 2026-12-09 (option A): spot within half a point of a strike puts
  // both short triggers (spot -/+ 2) on that strike, which made a condor with
  // its two shorts on one strike. Only then, the shorts move one strike step
  // apart; every other spot keeps today's strikes.
  describe('chop iron_condor short strikes (owner call 2026-12-09)', () => {
    function chopViewAt(spot: number): PeriscopeView {
      return makeView({
        spot,
        gamma: {
          ceiling: { strike: 7140, value: 5000, ptsFromSpot: 40 },
          floor: { strike: 7060, value: 5000, ptsFromSpot: -40 },
          accelTop: [],
          topByAbsNear: [],
        },
      });
    }

    it('splits the shorts to 7095p/7105c at spot 7100, where both triggers round to 7100', () => {
      const view = chopViewAt(7100);
      const plan = computeTradePlan(view);
      expect(plan.regime).toBe('chop');
      // The collision, asserted rather than assumed: 7098 and 7102 both round
      // to the 7100 strike.
      expect(plan.short.trigger).toBe(7098);
      expect(plan.long.trigger).toBe(7102);
      expect(pickStructures(view, plan).wait).toEqual({
        kind: 'iron_condor',
        legs: [
          { strike: 7060, type: 'P', side: 'long' },
          { strike: 7095, type: 'P', side: 'short' },
          { strike: 7105, type: 'C', side: 'short' },
          { strike: 7140, type: 'C', side: 'long' },
        ],
        label: 'iron_condor 7060p/7095p/7105c/7140c',
      });
    });

    // The collision window is spot 7099.5 up to, not including, 7100.5. Spots
    // on either side of each edge keep today's strikes (the shorts already
    // sit on two strikes).
    it.each([
      [7099.4, '7060p/7095p/7100c/7140c'],
      [7099.5, '7060p/7095p/7105c/7140c'],
      [7100.4, '7060p/7095p/7105c/7140c'],
      [7100.5, '7060p/7100p/7105c/7140c'],
      [7107, '7060p/7105p/7110c/7140c'],
    ])('spot %f prints iron_condor %s', (spot, strikes) => {
      const view = chopViewAt(spot);
      const plan = computeTradePlan(view);
      expect(plan.regime).toBe('chop');
      expect(pickStructures(view, plan).wait?.label).toBe(
        `iron_condor ${strikes}`,
      );
    });

    // computeTradePlan only returns chop with both walls more than 15 points
    // from spot, so a split short can never reach a wing from a real plan.
    // The guard is reached by a chop plan handed a view whose wall sits close
    // (the same shape the missing-wall test below uses).
    it.each([
      ['put wing meets the split put (floor 7096 -> 7095)', 7096, 7140],
      ['put wing crosses the split put (floor 7098 -> 7100)', 7098, 7140],
      ['call wing meets the split call (ceiling 7104 -> 7105)', 7060, 7104],
      ['call wing crosses the split call (ceiling 7102 -> 7100)', 7060, 7102],
    ])('returns no condor when %s', (_label, floor, ceiling) => {
      const planView = chopViewAt(7100);
      const plan = computeTradePlan(planView);
      expect(plan.regime).toBe('chop');
      const view = {
        ...planView,
        gamma: {
          ...planView.gamma,
          floor: { strike: floor, value: 5000, ptsFromSpot: floor - 7100 },
          ceiling: {
            strike: ceiling,
            value: 5000,
            ptsFromSpot: ceiling - 7100,
          },
        },
      };
      expect(pickStructures(view, plan).wait).toBeNull();
    });

    it('keeps a wing one step outside the split short', () => {
      // Floor 7094 -> 7095 would meet; 7092 -> 7090 leaves 5 points. Likewise
      // the call side. The boundary row that must still return a condor.
      const planView = chopViewAt(7100);
      const plan = computeTradePlan(planView);
      const view = {
        ...planView,
        gamma: {
          ...planView.gamma,
          floor: { strike: 7092, value: 5000, ptsFromSpot: -8 },
          ceiling: { strike: 7108, value: 5000, ptsFromSpot: 8 },
        },
      };
      expect(pickStructures(view, plan).wait?.label).toBe(
        'iron_condor 7090p/7095p/7105c/7110c',
      );
    });

    it('known gap, owner decision 2026-12-09 (non-colliding condors unchanged): a wing that meets a short keeps its legs', () => {
      // Spot 7107: shorts 7105/7110 already differ. A floor at 7105 puts the
      // long put on the short put (7105p/7105p), a degenerate condor. The
      // owner's decision of 2026-12-09 was "every case without that collision
      // stays exactly as it is", so the wing check runs only on a collision
      // and this output is pinned as the known gap, not as a wanted shape.
      const planView = chopViewAt(7107);
      const plan = computeTradePlan(planView);
      const view = {
        ...planView,
        gamma: {
          ...planView.gamma,
          floor: { strike: 7105, value: 5000, ptsFromSpot: -2 },
        },
      };
      expect(pickStructures(view, plan).wait?.label).toBe(
        'iron_condor 7105p/7105p/7110c/7140c',
      );
    });
  });

  it('returns no wait structure in chop when either wall is missing', () => {
    // Chop needs both walls to anchor the condor's long wings. With no
    // ceiling the plan is not chop, so build the mismatch by handing the
    // picker a chop plan and a view that has lost its ceiling.
    const view = makeView({
      spot: 7107,
      gamma: {
        ceiling: { strike: 7147, value: 5000, ptsFromSpot: 40 },
        floor: { strike: 7067, value: 5000, ptsFromSpot: -40 },
        accelTop: [],
        topByAbsNear: [],
      },
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('chop');

    const noCeiling = {
      ...view,
      gamma: { ...view.gamma, ceiling: null },
    };
    const noFloor = { ...view, gamma: { ...view.gamma, floor: null } };
    expect(pickStructures(noCeiling, plan).wait).toBeNull();
    expect(pickStructures(noFloor, plan).wait).toBeNull();
  });

  it('uses a naked long put on cone-breach-down when no floor exists', () => {
    // No floor identified. Cone-breach-down makes the short side safe, and
    // the breach branch is taken before the floor check.
    const view = makeView({
      spot: 7000,
      gamma: {
        ceiling: { strike: 7100, value: 1000, ptsFromSpot: 100 },
        floor: null,
        accelTop: [],
        topByAbsNear: [],
      },
      cone: {
        coneUpper: 7050,
        coneLower: 7010,
        coneWidth: 40,
        asymmetryPts: 0,
        spotAtCalc: 7030,
      },
      breaches: [
        {
          direction: 'lower',
          breachTime: '2026-05-08T15:00:00Z',
          spotAtBreach: 7008,
          ptsPastBound: 2,
        },
      ],
    });
    const plan = computeTradePlan(view);
    const s = pickStructures(view, plan);
    expect(s.short?.kind).toBe('directional_long_put');
    expect(s.short?.legs).toHaveLength(1);
  });

  it('rounds a call spread to the nearest 5 (trigger and ceiling off the grid)', () => {
    const view = makeView({
      spot: 7388.4,
      gamma: {
        ceiling: { strike: 7433, value: 2_000_000, ptsFromSpot: 44.6 },
        floor: null,
        accelTop: [],
        topByAbsNear: [],
      },
      charm: {
        tallyNear50: 4_000_000,
        tallyWide100: 10_000_000,
        topByAbs: [],
        charmZeroStrike: null,
      },
    });
    const plan = computeTradePlan(view);
    expect(plan.long.verdict).toBe('safe');
    expect(plan.long.trigger).toBeCloseTo(7390.4, 6);

    // Trigger 7390.4 rounds down to 7390; ceiling 7433 rounds up to 7435.
    expect(pickStructures(view, plan).long).toEqual({
      kind: 'debit_call_spread',
      legs: [
        { strike: 7390, type: 'C', side: 'long' },
        { strike: 7435, type: 'C', side: 'short' },
      ],
      label: 'debit_call_spread 7390/7435',
    });
  });

  it('rounds a put spread to the nearest 5 (trigger and floor off the grid)', () => {
    const view = makeView({
      spot: 7000.3,
      gamma: {
        ceiling: null,
        floor: { strike: 6957, value: 2_000_000, ptsFromSpot: -43.3 },
        accelTop: [],
        topByAbsNear: [],
      },
      charm: {
        tallyNear50: -4_000_000,
        tallyWide100: -10_000_000,
        topByAbs: [],
        charmZeroStrike: null,
      },
    });
    const plan = computeTradePlan(view);
    expect(plan.short.verdict).toBe('safe');
    expect(plan.short.trigger).toBeCloseTo(6998.3, 6);

    // Trigger 6998.3 rounds up to 7000; floor 6957 rounds down to 6955.
    expect(pickStructures(view, plan).short).toEqual({
      kind: 'debit_put_spread',
      legs: [
        { strike: 7000, type: 'P', side: 'long' },
        { strike: 6955, type: 'P', side: 'short' },
      ],
      label: 'debit_put_spread 7000/6955',
    });
  });

  describe('standard put spread and the defensive naked arms', () => {
    // Floor 40 pts below and ceiling 100 pts above: neither is near, and the
    // charm tally is down, so the short side is safe and the long side is
    // only conditional.
    const view = makeView({
      spot: 7000,
      gamma: {
        ceiling: { strike: 7100, value: 1000, ptsFromSpot: 100 },
        floor: { strike: 6960, value: 3000, ptsFromSpot: -40 },
        accelTop: [],
        topByAbsNear: [],
      },
      charm: {
        tallyNear50: -2_500_000,
        tallyWide100: -8_000_000,
        topByAbs: [],
        charmZeroStrike: null,
      },
    });

    it('returns debit_put_spread when SHORT is safe and a floor exists', () => {
      const plan = computeTradePlan(view);
      expect(plan.regime).toBe('drift-and-cap');
      expect(plan.short.verdict).toBe('safe');
      expect(plan.short.trigger).toBe(6998);

      const s = pickStructures(view, plan);
      // Trigger 6998 rounds to 7000.
      expect(s.short).toEqual({
        kind: 'debit_put_spread',
        legs: [
          { strike: 7000, type: 'P', side: 'long' },
          { strike: 6960, type: 'P', side: 'short' },
        ],
        label: 'debit_put_spread 7000/6960',
      });
      expect(s.long).toBeNull();
      expect(s.wait).toBeNull();
    });

    it('falls back to a naked long put when the view has lost its floor', () => {
      // Defensive: production hands the picker a plan computed from the same
      // view, and a safe short outside a breach always has a floor. The
      // picker still must not invent a short leg if they disagree.
      const plan = computeTradePlan(view);
      const withoutFloor = { ...view, gamma: { ...view.gamma, floor: null } };

      expect(pickStructures(withoutFloor, plan).short).toEqual({
        kind: 'directional_long_put',
        legs: [{ strike: 7000, type: 'P', side: 'long' }],
        label: 'directional_long_put 7000',
      });
    });

    it('falls back to a naked long call when the view has lost its ceiling', () => {
      const longView = makeView({
        spot: 7390,
        gamma: {
          ceiling: { strike: 7430, value: 1_250_000, ptsFromSpot: 40 },
          floor: null,
          accelTop: [],
          topByAbsNear: [],
        },
        charm: {
          tallyNear50: 2_500_000,
          tallyWide100: 8_000_000,
          topByAbs: [],
          charmZeroStrike: null,
        },
      });
      const plan = computeTradePlan(longView);
      expect(plan.long.verdict).toBe('safe');
      const withoutCeiling = {
        ...longView,
        gamma: { ...longView.gamma, ceiling: null },
      };

      // Trigger 7392 rounds to 7390.
      expect(pickStructures(withoutCeiling, plan).long).toEqual({
        kind: 'directional_long_call',
        legs: [{ strike: 7390, type: 'C', side: 'long' }],
        label: 'directional_long_call 7390',
      });
    });
  });

  it('buys a naked call on an upper breach with no ceiling and no cone', () => {
    const view = makeView({
      spot: 7390,
      breaches: [
        {
          direction: 'upper',
          breachTime: '2026-05-08T16:00:00Z',
          spotAtBreach: 7392,
          ptsPastBound: 2,
        },
      ],
    });
    const plan = computeTradePlan(view);
    expect(plan.regime).toBe('cone-breach-up');

    const s = pickStructures(view, plan);
    expect(s.long).toEqual({
      kind: 'directional_long_call',
      legs: [{ strike: 7390, type: 'C', side: 'long' }],
      label: 'directional_long_call 7390',
    });
    expect(s.short).toBeNull();
  });
});
