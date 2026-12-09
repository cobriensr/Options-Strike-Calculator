// @vitest-environment node
/**
 * Deterministic grader tests — Phase 2 of
 * docs/superpowers/specs/periscope-calibration-grading-2026-05-11.md.
 *
 * Table-driven: each it() locks one grading dimension's behavior with
 * minimal fixture data. The full Grade struct is asserted on a couple
 * end-to-end tests; individual rule tests assert only the field they
 * cover so a change to one rule doesn't ripple through every test.
 */

import { describe, it, expect } from 'vitest';
import {
  gradePlaybook,
  type GraderPlaybook,
  type GradePlaybookArgs,
} from '../_lib/periscope-grader.js';
import type { Candle } from '../_lib/periscope-grades-types.js';
import { GRADER_VERSION } from '../_lib/periscope-grades-types.js';

// ─── Fixture helpers ───────────────────────────────────────────────

function ts(hourCT: number, minute: number): Date {
  // 2026-05-08 (Friday). CT = UTC-5 in summer (CDT). So 08:30 CT =
  // 13:30 UTC.
  const utcHour = hourCT + 5;
  return new Date(Date.UTC(2026, 4, 8, utcHour, minute, 0));
}

function candle(args: {
  hourCT: number;
  minute: number;
  open: number;
  high?: number;
  low?: number;
  close: number;
}): Candle {
  return {
    ts: ts(args.hourCT, args.minute),
    open: args.open,
    high: args.high ?? Math.max(args.open, args.close),
    low: args.low ?? Math.min(args.open, args.close),
    close: args.close,
  };
}

function defaultPlaybook(
  overrides: Partial<GraderPlaybook> = {},
): GraderPlaybook {
  return {
    spot: 5800,
    cone: { lower: 5780, upper: 5820 },
    longTrigger: 5810,
    shortTrigger: 5790,
    regime: 'drift-and-cap',
    // The stored vocabulary (PeriscopeBias in periscope-db.ts), not the
    // spec's `long`/`short`.
    bias: 'long-only',
    recommended: [],
    avoid: [],
    gammaFloor: 5780,
    gammaCeiling: 5820,
    magnet: 5800,
    charmZero: 5800,
    confidence: 'medium',
    charmDriftDirection: null,
    ...overrides,
  };
}

function defaultArgs(
  overrides: Partial<GradePlaybookArgs> = {},
): GradePlaybookArgs {
  return {
    periscopeAnalysisId: 1,
    tradingDate: '2026-05-08',
    slotCapturedAt: ts(9, 0),
    mode: 'intraday',
    playbook: defaultPlaybook(),
    spxCandles: [],
    esCandles: [],
    nqCandles: [],
    spxPriorCandles: [],
    eodCloseTs: ts(15, 0),
    ...overrides,
  };
}

function flatCandlesAt(
  price: number,
  hourCT: number,
  minutes: number[],
): Candle[] {
  return minutes.map((m) =>
    candle({ hourCT, minute: m, open: price, close: price }),
  );
}

/**
 * Slot bar flat at 5800, then the day's last regular bar, 14:59 CT (it closes
 * at the 15:00 EOD), closing at `eodClose`.
 */
function openThenEod(eodClose: number): Candle[] {
  return [
    candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
    candle({ hourCT: 14, minute: 59, open: eodClose, close: eodClose }),
  ];
}

// Bar sets shared by the trigger-fire and trade-sim tests. Both fire on the
// 09:09 bar. With the default playbook (long trigger 5810, short trigger
// 5790, floor 5780, ceiling 5820) the long entry is 5812 and the short entry
// is 5790.
const LONG_FIRE: Candle[] = [
  candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
  candle({ hourCT: 9, minute: 5, open: 5805, high: 5811, close: 5810 }),
  candle({ hourCT: 9, minute: 6, open: 5810, close: 5811 }),
  candle({ hourCT: 9, minute: 7, open: 5811, close: 5811 }),
  candle({ hourCT: 9, minute: 8, open: 5811, close: 5810 }),
  candle({ hourCT: 9, minute: 9, open: 5810, close: 5812 }),
];
const SHORT_FIRE: Candle[] = [
  candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
  candle({ hourCT: 9, minute: 5, open: 5795, low: 5789, close: 5790 }),
  candle({ hourCT: 9, minute: 6, open: 5790, close: 5789 }),
  candle({ hourCT: 9, minute: 7, open: 5789, close: 5788 }),
  candle({ hourCT: 9, minute: 8, open: 5788, close: 5789 }),
  candle({ hourCT: 9, minute: 9, open: 5789, close: 5790 }),
];

// A day that breaks the cone's lower bound (5780) and never goes above 5820.
const BREACH_DOWN: Candle[] = [
  candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
  candle({ hourCT: 10, minute: 0, open: 5780, low: 5770, close: 5775 }),
  candle({ hourCT: 14, minute: 59, open: 5775, close: 5776 }),
];

// ─── Bias ──────────────────────────────────────────────────────────

describe('gradePlaybook: bias', () => {
  it('grades long-only bias correct when EOD return positive', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ bias: 'long-only' }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5830, close: 5830 }),
        ],
      }),
    );
    expect(grade.biasCall).toBe('long-only');
    expect(grade.biasCorrect).toBe(true);
    expect(grade.biasObservedReturn).toBeCloseTo((5830 - 5800) / 5800, 6);
  });

  it('grades long-only bias incorrect when EOD return negative', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ bias: 'long-only' }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5770, close: 5770 }),
        ],
      }),
    );
    expect(grade.biasCorrect).toBe(false);
  });

  // Every value a stored playbook can carry (PeriscopeBias, the CHECK on
  // periscope_analyses.bias). The grader once matched the spec's `long` and
  // `short`, so every `long-only` / `short-only` playbook graded wrong
  // (Neon, 2026-12-06: 20 rows, all bias_correct = false). Owner call 1
  // (2026-12-06): `fade-only` is scored like `two-sided` (price stays inside
  // the band), `no-trade` is ungraded. Open is 5800, so 0.2% is 11.6 pts.
  it.each([
    ['long-only', 5830, true],
    ['long-only', 5770, false],
    ['long-only', 5800, false],
    ['short-only', 5770, true],
    ['short-only', 5830, false],
    ['short-only', 5800, false],
    ['two-sided', 5805, true],
    ['two-sided', 5850, false],
    ['fade-only', 5805, true],
    ['fade-only', 5795, true],
    ['fade-only', 5811, true],
    ['fade-only', 5812, false],
    ['fade-only', 5788, false],
    ['fade-only', 5850, false],
    ['no-trade', 5830, null],
    ['no-trade', 5770, null],
    ['no-trade', 5800, null],
  ])(
    'bias %s with an EOD close of %d grades biasCorrect %s',
    (bias, eodClose, expected) => {
      const grade = gradePlaybook(
        defaultArgs({
          playbook: defaultPlaybook({ bias }),
          spxCandles: openThenEod(eodClose),
        }),
      );
      expect(grade.biasCall).toBe(bias);
      expect(grade.biasCorrect).toBe(expected);
      // The return is recorded even when the call is ungraded.
      expect(grade.biasObservedReturn).toBeCloseTo((eodClose - 5800) / 5800, 6);
    },
  );

  // `long` / `short` are the spec's words, never stored: a label outside the
  // stored vocabulary is ungraded (null), like an unmapped regime or an
  // unknown structure, not counted as a wrong call.
  it.each(['long', 'short', 'bogus', ''])(
    'leaves the unrecognized bias label "%s" ungraded, not wrong',
    (bias) => {
      const grade = gradePlaybook(
        defaultArgs({
          playbook: defaultPlaybook({ bias }),
          spxCandles: openThenEod(5830),
        }),
      );
      expect(grade.biasCall).toBe(bias);
      expect(grade.biasCorrect).toBeNull();
      expect(grade.biasObservedReturn).toBeCloseTo((5830 - 5800) / 5800, 6);
    },
  );

  it('leaves a missing bias ungraded but still records the return', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ bias: null }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5810, close: 5810 }),
        ],
      }),
    );
    expect(grade.biasCall).toBeNull();
    expect(grade.biasCorrect).toBeNull();
    expect(grade.biasObservedReturn).toBeCloseTo(10 / 5800, 6);
  });

  it('measures the return from the first SPX bar open when the playbook has no spot', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ spot: null, bias: 'long-only' }),
        spxCandles: openThenEod(5830),
      }),
    );
    expect(grade.biasObservedReturn).toBeCloseTo(30 / 5800, 6);
    expect(grade.biasCorrect).toBe(true);
  });

  it('records no return and grades nothing when the slot spot is 0 (no spot, no bars)', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          spot: null,
          charmZero: 5800,
          charmDriftDirection: null,
          recommended: ['iron_condor'],
          avoid: ['iron_condor'],
        }),
        spxCandles: [],
      }),
    );
    expect(grade.eodClose).toBeNull();
    expect(grade.biasObservedReturn).toBeNull();
    expect(grade.biasCorrect).toBeNull();
    // A slot spot of 0 switches the charm-zero fallback off.
    expect(grade.charmDriftCall).toBeNull();
    expect(grade.recommendedStructuresCorrect).toEqual({});
    expect(grade.avoidStructuresCorrect).toEqual({});
  });

  it('grades two-sided bias correct when |return| < 0.2%', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ bias: 'two-sided' }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5800, close: 5805 }),
        ],
      }),
    );
    expect(grade.biasCorrect).toBe(true);
  });

  it('grades two-sided bias incorrect on big directional moves', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ bias: 'two-sided' }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5850, close: 5850 }),
        ],
      }),
    );
    expect(grade.biasCorrect).toBe(false);
  });
});

// ─── The day's close ───────────────────────────────────────────────

// The close of a past day is the last bar that has closed by the EOD instant
// (15:00 CT): a bar counts once its start + 1 minute is at or before it. A bar
// that starts at 15:00 closes at 15:01, a minute the session did not have.
describe("gradePlaybook: the day's close", () => {
  it('does not take a bar starting at 15:00 CT as the EOD close', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ bias: 'long-only' }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5830, close: 5830 }),
          // Starts at the EOD instant, so it closes a minute after it.
          candle({ hourCT: 15, minute: 0, open: 5770, close: 5770 }),
        ],
      }),
    );
    expect(grade.eodClose).toBe(5830);
    expect(grade.biasObservedReturn).toBeCloseTo((5830 - 5800) / 5800, 6);
    expect(grade.biasCorrect).toBe(true);
  });

  it('keeps a bar starting at 15:00 CT out of the levels it judges', () => {
    // A late slot, so the 60-minute window the levels are judged over reaches
    // the 15:00 bar. That bar breaks both gamma levels, but it is not part of
    // the session, so both held.
    const grade = gradePlaybook(
      defaultArgs({
        slotCapturedAt: ts(14, 30),
        playbook: defaultPlaybook({ gammaFloor: 5780, gammaCeiling: 5820 }),
        spxCandles: [
          ...flatCandlesAt(5800, 14, [30, 45, 59]),
          candle({
            hourCT: 15,
            minute: 0,
            open: 5800,
            high: 5900,
            low: 5700,
            close: 5800,
          }),
        ],
      }),
    );
    expect(grade.gammaFloorHeld).toBe(true);
    expect(grade.gammaCeilingHeld).toBe(true);
  });

  it('drops ES and NQ bars that close after the EOD', () => {
    const spx = [
      ...LONG_FIRE,
      candle({ hourCT: 14, minute: 59, open: 5812, close: 5815 }),
    ];
    // The long enters at 5812 on the 09:09 bar with the target at 5820 (the
    // gamma ceiling), scaled onto each future by its entry-time ratio. The
    // 15:00 bar of each reaches far past the target, but it closes a minute
    // after the EOD, so the sim never sees it.
    const scaled = (k: number, extraHigh: number): Candle[] => [
      ...spx.map((c) => ({
        ts: c.ts,
        open: c.open * k,
        high: c.high * k,
        low: c.low * k,
        close: c.close * k,
      })),
      {
        ts: ts(15, 0),
        open: 5815 * k,
        high: extraHigh,
        low: 5815 * k,
        close: 5815 * k,
      },
    ];
    const grade = gradePlaybook(
      defaultArgs({
        spxCandles: spx,
        esCandles: scaled(1.001, 9000),
        nqCandles: scaled(3.5, 30000),
      }),
    );
    const sims = grade.tradeSims.filter((s) => s.side === 'long');
    expect(sims.map((s) => s.asset)).toEqual(['SPX', 'ES', 'NQ']);
    // Every sim runs out to the last bar that closed by the EOD, 14:59.
    for (const sim of sims) {
      expect(sim.exitReason).toBe('eod');
      expect(sim.exitAt).toBe(ts(14, 59).toISOString());
    }
    expect(sims[1]!.exitPrice).toBeCloseTo(5815 * 1.001, 6);
    expect(sims[2]!.exitPrice).toBeCloseTo(5815 * 3.5, 6);
  });
});

// ─── Cone held ─────────────────────────────────────────────────────

describe('gradePlaybook: cone held', () => {
  it('returns true when EOD close lands inside the cone', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          cone: { lower: 5780, upper: 5820 },
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          // Intraday wick breaches the cone (high=5825), but settle
          // is inside (5810) — the 0DTE breakeven cone is a *settle*
          // bet, not an intraday-touch bet.
          candle({
            hourCT: 9,
            minute: 30,
            open: 5815,
            high: 5825,
            low: 5810,
            close: 5818,
          }),
          candle({ hourCT: 14, minute: 59, open: 5810, close: 5810 }),
        ],
      }),
    );
    expect(grade.coneHeld).toBe(true);
  });

  it('returns false when EOD close settles outside the cone', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          cone: { lower: 5780, upper: 5820 },
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5825, close: 5830 }),
        ],
      }),
    );
    expect(grade.coneHeld).toBe(false);
  });

  it('returns null when cone is absent from playbook', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ cone: null }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5810, close: 5810 }),
        ],
      }),
    );
    expect(grade.coneHeld).toBeNull();
  });
});

// ─── Gamma floor / ceiling held ────────────────────────────────────

describe('gradePlaybook: gamma levels', () => {
  it('floor held when all bar lows stay strictly above', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ gammaFloor: 5780 }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, low: 5790, close: 5795 }),
          candle({ hourCT: 9, minute: 30, open: 5795, low: 5785, close: 5790 }),
        ],
      }),
    );
    expect(grade.gammaFloorHeld).toBe(true);
  });

  it('floor not held when any bar low touches or breaks', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ gammaFloor: 5780 }),
        spxCandles: [
          candle({ hourCT: 9, minute: 30, open: 5795, low: 5775, close: 5790 }),
        ],
      }),
    );
    expect(grade.gammaFloorHeld).toBe(false);
  });

  it('ceiling held when all bar highs stay strictly below', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ gammaCeiling: 5820 }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5805, high: 5815, close: 5810 }),
        ],
      }),
    );
    expect(grade.gammaCeilingHeld).toBe(true);
  });
});

// ─── Trigger fires ─────────────────────────────────────────────────

describe('gradePlaybook: trigger fires', () => {
  it('long trigger fires when 5-min bar closes ≥ trigger after touch', () => {
    // Build 5 consecutive 1m bars where each closes ≥ trigger (5810).
    const spx = [
      candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
      candle({ hourCT: 9, minute: 5, open: 5805, high: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 6, open: 5810, close: 5811 }),
      candle({ hourCT: 9, minute: 7, open: 5811, close: 5812 }),
      candle({ hourCT: 9, minute: 8, open: 5812, close: 5811 }),
      candle({ hourCT: 9, minute: 9, open: 5811, close: 5812 }),
    ];
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ longTrigger: 5810 }),
        spxCandles: spx,
      }),
    );
    expect(grade.longFired).toBe(true);
    expect(grade.longFiredAt).not.toBeNull();
  });

  it('long trigger does NOT fire on a single wick touch with close below', () => {
    const spx = [
      candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
      candle({ hourCT: 9, minute: 5, open: 5805, high: 5811, close: 5806 }),
      candle({ hourCT: 9, minute: 6, open: 5806, close: 5805 }),
      candle({ hourCT: 9, minute: 7, open: 5805, close: 5806 }),
      candle({ hourCT: 9, minute: 8, open: 5806, close: 5805 }),
      candle({ hourCT: 9, minute: 9, open: 5805, close: 5808 }),
    ];
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ longTrigger: 5810 }),
        spxCandles: spx,
      }),
    );
    expect(grade.longFired).toBe(false);
  });

  it('short trigger fires when 5-min close ≤ trigger after touch', () => {
    const spx = [
      candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
      candle({ hourCT: 9, minute: 5, open: 5795, low: 5789, close: 5790 }),
      candle({ hourCT: 9, minute: 6, open: 5790, close: 5789 }),
      candle({ hourCT: 9, minute: 7, open: 5789, close: 5788 }),
      candle({ hourCT: 9, minute: 8, open: 5788, close: 5789 }),
      candle({ hourCT: 9, minute: 9, open: 5789, close: 5790 }),
    ];
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ shortTrigger: 5790 }),
        spxCandles: spx,
      }),
    );
    expect(grade.shortFired).toBe(true);
  });

  it('returns no fire when trigger is null', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ longTrigger: null }),
        spxCandles: flatCandlesAt(5810, 9, [0, 5, 6, 7, 8, 9]),
      }),
    );
    expect(grade.longFired).toBe(false);
    expect(grade.longFiredAt).toBeNull();
  });
});

// ─── Trade simulation ──────────────────────────────────────────────

describe('gradePlaybook: trade sims', () => {
  it('long sim hits target → exit_reason=target, positive pnl', () => {
    // Long fires at minute 8 (close 5810); target 5820 (ceiling).
    // Bar at minute 30 prints high 5825 → target hit.
    const spx = [
      candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
      candle({ hourCT: 9, minute: 5, open: 5805, high: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 6, open: 5810, close: 5811 }),
      candle({ hourCT: 9, minute: 7, open: 5811, close: 5811 }),
      candle({ hourCT: 9, minute: 8, open: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 9, open: 5810, close: 5812 }),
      candle({ hourCT: 9, minute: 30, open: 5815, high: 5825, close: 5820 }),
      candle({ hourCT: 14, minute: 59, open: 5820, close: 5825 }),
    ];
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          longTrigger: 5810,
          shortTrigger: 5790,
          gammaCeiling: 5820,
          gammaFloor: 5780,
        }),
        spxCandles: spx,
      }),
    );
    expect(grade.longFired).toBe(true);
    const spxSim = grade.tradeSims.find(
      (s) => s.asset === 'SPX' && s.side === 'long',
    );
    expect(spxSim).toBeDefined();
    expect(spxSim!.exitReason).toBe('target');
    expect(spxSim!.pnlPct).toBeGreaterThan(0);
  });

  it('long sim hits stop → exit_reason=stop, negative pnl', () => {
    // Fire first (5 consecutive 1m bars closing >= trigger 5810), then
    // a later bar prints low <= stop (5790 = shortTrigger) for the
    // stop hit.
    const spx = [
      candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
      candle({ hourCT: 9, minute: 5, open: 5805, high: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 6, open: 5810, close: 5811 }),
      candle({ hourCT: 9, minute: 7, open: 5811, close: 5812 }),
      candle({ hourCT: 9, minute: 8, open: 5812, close: 5811 }),
      candle({ hourCT: 9, minute: 9, open: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 30, open: 5800, low: 5785, close: 5788 }),
      candle({ hourCT: 14, minute: 59, open: 5788, close: 5795 }),
    ];
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          longTrigger: 5810,
          shortTrigger: 5790,
          gammaCeiling: 5820,
          gammaFloor: 5780,
        }),
        spxCandles: spx,
      }),
    );
    const spxSim = grade.tradeSims.find(
      (s) => s.asset === 'SPX' && s.side === 'long',
    );
    expect(spxSim).toBeDefined();
    expect(spxSim!.exitReason).toBe('stop');
    expect(spxSim!.pnlPct).toBeLessThan(0);
  });

  it('does NOT exit on the entry bar itself (entry happens at bar close, intra-bar high/low already in past)', () => {
    // Fire at min 9 close=5810. Same bar has an intra-bar low of 5780
    // and high of 5811. Without the entry-bar skip, the loop would
    // detect a stop hit at 5780 immediately (durationMin=0). With the
    // skip, the trade survives the entry bar and proceeds to next.
    const spx = [
      candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
      candle({ hourCT: 9, minute: 5, open: 5805, high: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 6, open: 5810, close: 5811 }),
      candle({ hourCT: 9, minute: 7, open: 5811, close: 5812 }),
      candle({ hourCT: 9, minute: 8, open: 5812, close: 5811 }),
      // Entry bar: trigger fires here at close=5810, but bar low=5780
      // would have been a stop hit if entry bar were scanned.
      candle({ hourCT: 9, minute: 9, open: 5810, low: 5780, close: 5810 }),
      candle({ hourCT: 9, minute: 10, open: 5810, close: 5815 }),
      candle({ hourCT: 14, minute: 59, open: 5815, close: 5815 }),
    ];
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          longTrigger: 5810,
          shortTrigger: 5790,
          gammaCeiling: 5820,
          gammaFloor: 5780,
        }),
        spxCandles: spx,
      }),
    );
    const spxSim = grade.tradeSims.find(
      (s) => s.asset === 'SPX' && s.side === 'long',
    );
    expect(spxSim).toBeDefined();
    expect(spxSim!.exitReason).toBe('eod');
    expect(spxSim!.durationMin).toBeGreaterThan(0);
  });

  it('long sim times out at EOD → exit_reason=eod', () => {
    const spx = [
      candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
      candle({ hourCT: 9, minute: 5, open: 5805, high: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 6, open: 5810, close: 5811 }),
      candle({ hourCT: 9, minute: 7, open: 5811, close: 5811 }),
      candle({ hourCT: 9, minute: 8, open: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 9, open: 5810, close: 5812 }),
      candle({ hourCT: 10, minute: 0, open: 5812, close: 5815 }),
      candle({ hourCT: 11, minute: 0, open: 5815, close: 5813 }),
      candle({ hourCT: 12, minute: 0, open: 5813, close: 5811 }),
      candle({ hourCT: 13, minute: 0, open: 5811, close: 5812 }),
      candle({ hourCT: 14, minute: 0, open: 5812, close: 5813 }),
      candle({ hourCT: 14, minute: 59, open: 5813, close: 5814 }),
    ];
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          longTrigger: 5810,
          shortTrigger: 5790,
          gammaCeiling: 5820,
          gammaFloor: 5780,
        }),
        spxCandles: spx,
      }),
    );
    const spxSim = grade.tradeSims.find(
      (s) => s.asset === 'SPX' && s.side === 'long',
    );
    expect(spxSim?.exitReason).toBe('eod');
  });

  it('skips long sim entirely when target ≤ entry (inverted levels — gammaCeiling tighter than longTrigger fire)', () => {
    // Long fires at minute 9 with close=5810; target=5805 (below entry).
    // The pre-fix grader recorded this as a "target hit loss" at exit
    // 5805. With the level-sanity gate, no trade row is recorded.
    const spx = [
      candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
      candle({ hourCT: 9, minute: 5, open: 5805, high: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 6, open: 5810, close: 5811 }),
      candle({ hourCT: 9, minute: 7, open: 5811, close: 5812 }),
      candle({ hourCT: 9, minute: 8, open: 5812, close: 5811 }),
      candle({ hourCT: 9, minute: 9, open: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 10, open: 5810, low: 5800, close: 5808 }),
      candle({ hourCT: 14, minute: 59, open: 5808, close: 5808 }),
    ];
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          longTrigger: 5810,
          shortTrigger: 5790,
          gammaCeiling: 5805, // INVERTED — below entry
          gammaFloor: 5780,
        }),
        spxCandles: spx,
      }),
    );
    expect(grade.longFired).toBe(true);
    expect(grade.tradeSims.filter((s) => s.side === 'long')).toHaveLength(0);
  });

  it('skips short sim when target ≥ entry (gammaFloor above shortTrigger fire)', () => {
    const spx = [
      candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
      candle({ hourCT: 9, minute: 5, open: 5795, low: 5789, close: 5790 }),
      candle({ hourCT: 9, minute: 6, open: 5790, close: 5789 }),
      candle({ hourCT: 9, minute: 7, open: 5789, close: 5788 }),
      candle({ hourCT: 9, minute: 8, open: 5788, close: 5789 }),
      candle({ hourCT: 9, minute: 9, open: 5789, close: 5790 }),
      candle({ hourCT: 9, minute: 10, open: 5790, high: 5800, close: 5798 }),
      candle({ hourCT: 14, minute: 59, open: 5798, close: 5798 }),
    ];
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          longTrigger: 5810,
          shortTrigger: 5790,
          gammaCeiling: 5820,
          gammaFloor: 5795, // INVERTED — above entry
        }),
        spxCandles: spx,
      }),
    );
    expect(grade.shortFired).toBe(true);
    expect(grade.tradeSims.filter((s) => s.side === 'short')).toHaveLength(0);
  });

  it('records ES + NQ sims alongside SPX when their candles exist', () => {
    const spx = [
      candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
      candle({ hourCT: 9, minute: 5, open: 5805, high: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 6, open: 5810, close: 5811 }),
      candle({ hourCT: 9, minute: 7, open: 5811, close: 5811 }),
      candle({ hourCT: 9, minute: 8, open: 5811, close: 5810 }),
      candle({ hourCT: 9, minute: 9, open: 5810, close: 5812 }),
      candle({ hourCT: 9, minute: 30, open: 5815, high: 5825, close: 5820 }),
      candle({ hourCT: 14, minute: 59, open: 5820, close: 5825 }),
    ];
    // ES ratio ~ 1.001 to SPX; NQ ratio ~ 3.5x SPX (Nasdaq numerics).
    const es = spx.map((c) => ({
      ...c,
      open: c.open * 1.001,
      high: c.high * 1.001,
      low: c.low * 1.001,
      close: c.close * 1.001,
    }));
    const nq = spx.map((c) => ({
      ...c,
      open: c.open * 3.5,
      high: c.high * 3.5,
      low: c.low * 3.5,
      close: c.close * 3.5,
    }));
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          longTrigger: 5810,
          shortTrigger: 5790,
          gammaCeiling: 5820,
          gammaFloor: 5780,
        }),
        spxCandles: spx,
        esCandles: es,
        nqCandles: nq,
      }),
    );
    const sims = grade.tradeSims;
    expect(sims.some((s) => s.asset === 'ES' && s.side === 'long')).toBe(true);
    expect(sims.some((s) => s.asset === 'NQ' && s.side === 'long')).toBe(true);
  });

  // Short side: with the default playbook the short stop is the long trigger
  // (5810) and the target is the gamma floor (5780); entry is 5790.
  it('short sim hits the stop → exit_reason=stop, negative pnl', () => {
    const grade = gradePlaybook(
      defaultArgs({
        spxCandles: [
          ...SHORT_FIRE,
          // High reaches the 5810 stop. It also touches the long trigger,
          // but no five-bar window follows, so no long fire.
          candle({
            hourCT: 9,
            minute: 10,
            open: 5795,
            high: 5812,
            low: 5794,
            close: 5805,
          }),
        ],
      }),
    );
    expect(grade.shortFired).toBe(true);
    expect(grade.longFired).toBe(false);
    const sim = grade.tradeSims.find(
      (s) => s.asset === 'SPX' && s.side === 'short',
    );
    expect(sim).toBeDefined();
    expect(sim!.entryPrice).toBe(5790);
    expect(sim!.exitReason).toBe('stop');
    expect(sim!.exitPrice).toBe(5810);
    expect(sim!.pnlPct).toBeCloseTo((5790 - 5810) / 5790, 8);
    expect(sim!.durationMin).toBe(1);
  });

  it('short sim hits the target → exit_reason=target, positive pnl', () => {
    const grade = gradePlaybook(
      defaultArgs({
        spxCandles: [
          ...SHORT_FIRE,
          candle({
            hourCT: 9,
            minute: 10,
            open: 5789,
            high: 5790,
            low: 5779,
            close: 5781,
          }),
        ],
      }),
    );
    const sim = grade.tradeSims.find(
      (s) => s.asset === 'SPX' && s.side === 'short',
    );
    expect(sim).toBeDefined();
    expect(sim!.exitReason).toBe('target');
    expect(sim!.exitPrice).toBe(5780);
    expect(sim!.pnlPct).toBeCloseTo((5790 - 5780) / 5790, 8);
    expect(sim!.durationMin).toBe(1);
  });

  it('short sim that touches neither level exits at the last close → exit_reason=eod, a rise is a loss', () => {
    const grade = gradePlaybook(
      defaultArgs({
        spxCandles: [
          ...SHORT_FIRE,
          candle({ hourCT: 14, minute: 59, open: 5793, close: 5795 }),
        ],
      }),
    );
    const sim = grade.tradeSims.find(
      (s) => s.asset === 'SPX' && s.side === 'short',
    );
    expect(sim).toBeDefined();
    expect(sim!.exitReason).toBe('eod');
    expect(sim!.exitPrice).toBe(5795);
    expect(sim!.pnlPct).toBeCloseTo((5790 - 5795) / 5790, 8);
    expect(sim!.pnlPct).toBeLessThan(0);
  });

  it('stops a long at the gamma floor when there is no short trigger', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ shortTrigger: null }),
        spxCandles: [
          ...LONG_FIRE,
          // Low 5775 is under the floor (5780), the stop that stands in for
          // the missing short trigger. The 5790 short trigger would stop at
          // 5790.
          candle({
            hourCT: 9,
            minute: 30,
            open: 5790,
            high: 5795,
            low: 5775,
            close: 5778,
          }),
        ],
      }),
    );
    const sim = grade.tradeSims.find(
      (s) => s.asset === 'SPX' && s.side === 'long',
    );
    expect(sim).toBeDefined();
    expect(sim!.exitReason).toBe('stop');
    expect(sim!.exitPrice).toBe(5780);
  });

  // A trigger fired, but a trade without both levels is not invented: the
  // fire flag is set and no sim row exists.
  it.each([
    [
      'long without a stop (no short trigger, no floor)',
      LONG_FIRE,
      { shortTrigger: null, gammaFloor: null },
      'longFired',
    ],
    [
      'long without a target (no ceiling)',
      LONG_FIRE,
      { gammaCeiling: null },
      'longFired',
    ],
    [
      'short without a stop (no long trigger, no ceiling)',
      SHORT_FIRE,
      { longTrigger: null, gammaCeiling: null },
      'shortFired',
    ],
    [
      'short without a target (no floor)',
      SHORT_FIRE,
      { gammaFloor: null },
      'shortFired',
    ],
  ] as const)(
    'records no sim for a fired %s',
    (_name, bars, overrides, firedFlag) => {
      const grade = gradePlaybook(
        defaultArgs({
          playbook: defaultPlaybook({ ...overrides }),
          spxCandles: [...bars],
        }),
      );
      expect(grade[firedFlag]).toBe(true);
      expect(grade.tradeSims).toEqual([]);
    },
  );
});

// ─── IC blown ──────────────────────────────────────────────────────

describe('gradePlaybook: IC blown at EOD', () => {
  it('blown when EOD close above ceiling', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          gammaFloor: 5780,
          gammaCeiling: 5820,
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5825, close: 5825 }),
        ],
      }),
    );
    expect(grade.icBlownAtEod).toBe(true);
  });

  it('blown when EOD close below floor', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          gammaFloor: 5780,
          gammaCeiling: 5820,
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5770, close: 5770 }),
        ],
      }),
    );
    expect(grade.icBlownAtEod).toBe(true);
  });

  it('safe when EOD close inside [floor, ceiling]', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          gammaFloor: 5780,
          gammaCeiling: 5820,
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5810, close: 5810 }),
        ],
      }),
    );
    expect(grade.icBlownAtEod).toBe(false);
  });
});

// ─── Structures ────────────────────────────────────────────────────

describe('gradePlaybook: structures', () => {
  it('debit_put_spread correct when EOD return ≤ -1 ATR', () => {
    // Build prior candles with avg range 0.5pt → ATR ~= 0.5/5800 ≈ 0.0001
    const prior: Candle[] = [
      candle({
        hourCT: 8,
        minute: 30,
        open: 5800,
        high: 5800.5,
        low: 5800,
        close: 5800,
      }),
      candle({
        hourCT: 8,
        minute: 31,
        open: 5800,
        high: 5800.5,
        low: 5800,
        close: 5800,
      }),
    ];
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          bias: 'short-only',
          recommended: ['debit_put_spread'],
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5790, close: 5790 }),
        ],
        spxPriorCandles: prior,
      }),
    );
    expect(grade.recommendedStructuresCorrect['debit_put_spread']).toBe(true);
  });

  // No prior bars (an 08:30 CT slot), so computeAtrPct is 0 and the debit
  // spreads fall back to the fixed 0.06% move: 0.0345% is not enough, 0.069%
  // is.
  it.each([
    ['debit_put_spread', 'short-only', 5798, false],
    ['debit_put_spread', 'short-only', 5796, true],
    ['debit_call_spread', 'long-only', 5802, false],
    ['debit_call_spread', 'long-only', 5804, true],
  ] as const)(
    '%s with no prior bars needs the fallback move (%s, close %s)',
    (structure, bias, eodClose, expected) => {
      const grade = gradePlaybook(
        defaultArgs({
          playbook: defaultPlaybook({ bias, recommended: [structure] }),
          spxCandles: openThenEod(eodClose),
          spxPriorCandles: [],
        }),
      );
      expect(grade.recommendedStructuresCorrect[structure]).toBe(expected);
    },
  );

  it('iron_condor correct when spot ends inside floor/ceiling', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          recommended: ['iron_condor'],
          gammaFloor: 5780,
          gammaCeiling: 5820,
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5810, close: 5810 }),
        ],
      }),
    );
    expect(grade.recommendedStructuresCorrect['iron_condor']).toBe(true);
  });

  it('iron_condor incorrect when spot blows out', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          recommended: ['iron_condor'],
          gammaFloor: 5780,
          gammaCeiling: 5820,
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5830, close: 5830 }),
        ],
      }),
    );
    expect(grade.recommendedStructuresCorrect['iron_condor']).toBe(false);
  });

  it('unknown structure name grades as null', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          recommended: ['some_made_up_structure'],
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5810, close: 5810 }),
        ],
      }),
    );
    expect(
      grade.recommendedStructuresCorrect['some_made_up_structure'],
    ).toBeNull();
  });

  it('avoid list inverts the correctness — avoided structure that would have LOST is correct', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          avoid: ['iron_condor'],
          gammaFloor: 5780,
          gammaCeiling: 5820,
        }),
        // Spot ends ABOVE ceiling → IC would have lost → avoiding it
        // was correct.
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5830, close: 5830 }),
        ],
      }),
    );
    expect(grade.avoidStructuresCorrect['iron_condor']).toBe(true);
  });

  it('keeps an avoided structure it cannot grade as null (not inverted into true)', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({ avoid: ['not_a_structure'] }),
        spxCandles: openThenEod(5801),
      }),
    );
    expect(grade.eodClose).toBe(5801);
    expect(grade.avoidStructuresCorrect).toEqual({ not_a_structure: null });
  });
});

// ─── Regime ────────────────────────────────────────────────────────

describe('gradePlaybook: regime', () => {
  it('classifies cone-breach-up when SPX highs > cone upper', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          regime: 'cone-breach-up',
          cone: { lower: 5780, upper: 5820 },
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({
            hourCT: 10,
            minute: 0,
            open: 5820,
            high: 5830,
            close: 5825,
          }),
          candle({ hourCT: 14, minute: 59, open: 5825, close: 5824 }),
        ],
      }),
    );
    expect(grade.regimeObserved).toBe('cone-breach-up');
    expect(grade.regimeCorrect).toBe(true);
  });

  it('grades generic `cone-breach` call correct when either direction is observed', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          regime: 'cone-breach',
          cone: { lower: 5780, upper: 5820 },
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({
            hourCT: 10,
            minute: 0,
            open: 5820,
            high: 5830,
            close: 5825,
          }),
          candle({ hourCT: 14, minute: 59, open: 5825, close: 5825 }),
        ],
      }),
    );
    expect(grade.regimeObserved).toBe('cone-breach-up');
    expect(grade.regimeCorrect).toBe(true);
  });

  it('maps chop call to observed mixed', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          regime: 'chop',
          bias: 'two-sided',
          cone: { lower: 5780, upper: 5820 },
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          // No breach, no pin, two-sided → mixed.
          candle({ hourCT: 10, minute: 0, open: 5810, close: 5790 }),
          candle({ hourCT: 14, minute: 59, open: 5795, close: 5808 }),
        ],
      }),
    );
    expect(grade.regimeObserved).toBe('mixed');
    expect(grade.regimeCorrect).toBe(true);
  });

  it('maps gap-and-rip call to observed cone-breach-up', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          regime: 'gap-and-rip',
          cone: { lower: 5780, upper: 5820 },
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({
            hourCT: 10,
            minute: 0,
            open: 5820,
            high: 5830,
            close: 5825,
          }),
          candle({ hourCT: 14, minute: 59, open: 5825, close: 5825 }),
        ],
      }),
    );
    expect(grade.regimeCorrect).toBe(true);
  });

  it('returns null (ungraded) for an unrecognized regime call', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          regime: 'made-up-regime',
          cone: { lower: 5780, upper: 5820 },
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5810, close: 5810 }),
        ],
      }),
    );
    expect(grade.regimeCorrect).toBeNull();
  });

  it('classifies pin when spot ends within 5pt of magnet AND cone held', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          regime: 'pin',
          magnet: 5800,
          cone: { lower: 5780, upper: 5820 },
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 12, minute: 0, open: 5805, close: 5803 }),
          candle({ hourCT: 14, minute: 59, open: 5802, close: 5802 }),
        ],
      }),
    );
    expect(grade.regimeObserved).toBe('pin');
    expect(grade.regimeCorrect).toBe(true);
  });

  it('anchors the pin on the charm zero when the playbook has no magnet', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          regime: 'pin',
          magnet: null,
          charmZero: 5800,
          charmDriftDirection: null,
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5802, close: 5802 }),
        ],
      }),
    );
    expect(grade.regimeObserved).toBe('pin');
    expect(grade.regimeCorrect).toBe(true);
  });

  it('observes no pin without an anchor: a close at the open is mixed', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          regime: 'pin',
          magnet: null,
          charmZero: null,
          bias: 'two-sided',
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5802, close: 5802 }),
        ],
      }),
    );
    expect(grade.regimeObserved).toBe('mixed');
    expect(grade.regimeCorrect).toBe(false);
  });

  it.each(['cone-breach-down', 'gap-and-rug', 'gap-and-flush', 'cone-breach'])(
    'grades a `%s` call correct when only the lower cone bound breaks',
    (regime) => {
      const grade = gradePlaybook(
        defaultArgs({
          playbook: defaultPlaybook({ regime }),
          spxCandles: BREACH_DOWN,
        }),
      );
      expect(grade.regimeObserved).toBe('cone-breach-down');
      expect(grade.regimeCorrect).toBe(true);
    },
  );

  // G02-S3: the drift check read playbook.spot, while the bias and charm
  // checks use the slot spot the grader resolves (the first SPX bar's open
  // when the playbook has none). A playbook with no spot graded bias correct
  // but never observed drift-and-cap.
  it('observes drift-and-cap from the resolved slot spot when the playbook has no spot', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          spot: null,
          magnet: null,
          charmZero: null,
          bias: 'long-only',
          regime: 'drift-and-cap',
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 14, minute: 59, open: 5810, close: 5810 }),
        ],
      }),
    );
    expect(grade.biasCorrect).toBe(true);
    expect(grade.regimeObserved).toBe('drift-and-cap');
    expect(grade.regimeCorrect).toBe(true);
  });

  it('observes drift-and-cap for a short-only call that drifts down inside the cone', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          bias: 'short-only',
          magnet: null,
          charmZero: null,
          regime: 'drift-and-cap',
        }),
        spxCandles: openThenEod(5790),
      }),
    );
    expect(grade.regimeObserved).toBe('drift-and-cap');
    expect(grade.regimeCorrect).toBe(true);
  });

  it('does not observe drift-and-cap when the move is against the call', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          bias: 'long-only',
          magnet: null,
          charmZero: null,
          regime: 'drift-and-cap',
        }),
        spxCandles: openThenEod(5790),
      }),
    );
    expect(grade.regimeObserved).toBe('mixed');
    expect(grade.regimeCorrect).toBe(false);
  });

  // Only a directional call can observe drift-and-cap. A fade or a no-trade
  // call that sees a directional move inside the cone is mixed.
  it.each(['fade-only', 'no-trade'])(
    'observes mixed, not drift-and-cap, for a `%s` call on a directional day',
    (bias) => {
      const grade = gradePlaybook(
        defaultArgs({
          playbook: defaultPlaybook({ bias, magnet: null, charmZero: null }),
          spxCandles: openThenEod(5810),
        }),
      );
      expect(grade.regimeObserved).toBe('mixed');
    },
  );

  it('does not divide by a slot spot of 0 when classifying drift-and-cap', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          spot: 0,
          bias: 'long-only',
          magnet: null,
          charmZero: null,
        }),
        spxCandles: openThenEod(5810),
      }),
    );
    // A zero spot would give an infinite return that "confirms" any long.
    expect(grade.biasObservedReturn).toBeNull();
    expect(grade.biasCorrect).toBeNull();
    expect(grade.regimeObserved).toBe('mixed');
  });
});

// ─── Charm drift ───────────────────────────────────────────────────

describe('gradePlaybook: charm drift', () => {
  it('predicts up when charmZero > spot, grades correct on up move', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          spot: 5800,
          charmZero: 5810,
          charmDriftDirection: null,
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 9, minute: 30, open: 5803, close: 5808 }),
        ],
      }),
    );
    expect(grade.charmDriftCall).toBe('up');
    expect(grade.charmDriftCorrect).toBe(true);
  });

  it('grades correct when explicit drift direction matches observed', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          spot: 5800,
          charmDriftDirection: 'down',
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 9, minute: 30, open: 5795, close: 5793 }),
        ],
      }),
    );
    expect(grade.charmDriftCall).toBe('down');
    expect(grade.charmDriftCorrect).toBe(true);
  });

  it('flat call correct when |return| under noise threshold', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          spot: 5800,
          charmDriftDirection: 'flat',
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 9, minute: 30, open: 5800.5, close: 5800.5 }),
        ],
      }),
    );
    expect(grade.charmDriftCorrect).toBe(true);
  });

  it('predicts down when charmZero < spot, grades correct on a down move', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          spot: 5800,
          charmZero: 5790,
          charmDriftDirection: null,
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 9, minute: 30, open: 5795, close: 5793 }),
        ],
      }),
    );
    expect(grade.charmDriftCall).toBe('down');
    // 5793 vs 5800 is -0.12%, beyond the 0.05% noise band.
    expect(grade.charmDriftObservedPct).toBeCloseTo((5793 - 5800) / 5800, 8);
    expect(grade.charmDriftCorrect).toBe(true);
  });

  it('makes no charm call without an explicit direction or a charm zero', () => {
    const grade = gradePlaybook(
      defaultArgs({
        playbook: defaultPlaybook({
          charmZero: null,
          charmDriftDirection: null,
        }),
        spxCandles: [
          candle({ hourCT: 9, minute: 0, open: 5800, close: 5800 }),
          candle({ hourCT: 9, minute: 30, open: 5803, close: 5803 }),
        ],
      }),
    );
    expect(grade.charmDriftCall).toBeNull();
    expect(grade.charmDriftObservedPct).toBeNull();
    expect(grade.charmDriftCorrect).toBeNull();
  });
});

// ─── Grader version + plumbing ─────────────────────────────────────

describe('gradePlaybook: meta + smoke', () => {
  it('stamps the current GRADER_VERSION on every grade', () => {
    const grade = gradePlaybook(defaultArgs());
    expect(grade.graderVersion).toBe(GRADER_VERSION);
  });

  // Rubric 2 changed the bias vocabulary and the regime's slot spot (owner
  // call 1, G02-S3). Rubric 3 changed the candle inputs (the EOD close and
  // the trade exits come from the last bar closed by 15:00 CT; SPX reads
  // regular-session bars only). scripts/grade-periscope-day.mjs upserts
  // ON CONFLICT (periscope_analysis_id, grader_version) DO UPDATE, so
  // without a bump a re-grade would overwrite the stored v2 grades.
  it('is rubric version 3', () => {
    expect(GRADER_VERSION).toBe(3);
  });

  it('returns null bias when EOD close cannot be resolved (no candles)', () => {
    const grade = gradePlaybook(
      defaultArgs({
        spxCandles: [],
      }),
    );
    expect(grade.biasCorrect).toBeNull();
    expect(grade.eodClose).toBeNull();
  });

  it('records mode + tradingDate + slot as passed in', () => {
    const grade = gradePlaybook(
      defaultArgs({
        mode: 'pre_trade',
        tradingDate: '2026-05-08',
        slotCapturedAt: ts(8, 30),
      }),
    );
    expect(grade.mode).toBe('pre_trade');
    expect(grade.tradingDate).toBe('2026-05-08');
    expect(grade.slotCapturedAt).toBe(ts(8, 30).toISOString());
  });
});
