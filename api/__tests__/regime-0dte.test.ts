// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  EARLY_CLOSE_DATES,
  MARKET_CLOSED_DATES,
  isHalfDay,
} from '../../src/data/marketHours.js';
import {
  gexNear,
  gradeGate,
  flipStrike,
  countCandles,
  ivBreak,
  evaluateRegime0dte,
  closeCtMinFor,
  REGIME_0DTE,
  type GexStrike,
} from '../_lib/regime-0dte';

// The cash close in CT minutes: 15:00 on a normal day, 12:00 on a half day.
const NORMAL_CLOSE = 900;
const HALF_DAY_CLOSE = 720;

const strikes = [
  { strike: 7400, netGex: -0.2 },
  { strike: 7450, netGex: -0.1 },
  { strike: 7500, netGex: 0.05 },
  { strike: 7600, netGex: 0.3 },
  { strike: 7700, netGex: 0.4 }, // far OTM, outside +/-1% band, satisfies MIN_STRIKES
];

describe('gexNear', () => {
  it('sums net GEX within +/-1% of spot', () => {
    // spot 7450, band +/-74.5 -> strikes 7400,7450,7500 in band
    expect(gexNear(strikes, 7450)).toBeCloseTo(-0.25, 5);
  });

  it('returns null when the chain is too sparse (< MIN_STRIKES)', () => {
    expect(gexNear(strikes.slice(0, 3), 7450)).toBeNull();
  });
});

describe('gradeGate', () => {
  it('positive -> calm', () => expect(gradeGate(0.1)).toBe('calm'));
  it('mild negative -> big_move', () =>
    expect(gradeGate(-0.05)).toBe('big_move'));
  it('deep negative -> lean_down', () =>
    expect(gradeGate(REGIME_0DTE.GATE_DEEP_NEG - 0.01)).toBe('lean_down'));
  it('null -> unknown', () => expect(gradeGate(null)).toBe('unknown'));
});

describe('flipStrike', () => {
  it('nearest sign-change to spot', () => {
    expect(
      flipStrike(
        [
          { strike: 7450, netGex: -0.1 },
          { strike: 7500, netGex: 0.05 },
        ],
        7470,
      ),
    ).toBeCloseTo(7475, 0);
  });

  it('keeps the nearer sign change when a later one is farther from spot', () => {
    // Flip 1 sits at 7475 (5 pts from spot), flip 2 at 7525 (55 pts, still
    // inside the 5% band): the farther one must not overwrite the nearer.
    expect(
      flipStrike(
        [
          { strike: 7450, netGex: -0.1 },
          { strike: 7500, netGex: 0.05 },
          { strike: 7550, netGex: -0.1 },
        ],
        7470,
      ),
    ).toBe(7475);
  });

  it('skips a missing strike instead of throwing (a hole in the profile)', () => {
    // The Array sort moves the hole last, so the pair (7500, hole) must be
    // skipped; the 7450/7500 sign change still answers.
    const withHole = [
      { strike: 7450, netGex: -0.1 },
      undefined,
      { strike: 7500, netGex: 0.05 },
    ] as unknown as GexStrike[];
    expect(flipStrike(withHole, 7470)).toBe(7475);
  });
});

describe('countCandles', () => {
  it('counts green/red up to a CT minute', () => {
    const c = [
      { ctMin: 510, open: 100, close: 99 },
      { ctMin: 540, open: 99, close: 98 },
      { ctMin: 570, open: 98, close: 97 },
      { ctMin: 600, open: 97, close: 96 },
      { ctMin: 630, open: 96, close: 97 }, // 1 green, 4 red by 11:00
    ];
    expect(countCandles(c, 660)).toEqual({ green: 1, red: 4 });
  });
});

describe('closeCtMinFor', () => {
  it.each([
    ['a normal EST day', '2026-12-16', 900],
    ['a normal EDT day', '2026-04-24', 900],
    ['the half day after Thanksgiving', '2026-11-27', 720],
    ['the half day on Christmas Eve', '2026-12-24', 720],
    // No data is read on a holiday; it falls back to the normal close.
    ['a holiday', '2026-12-25', 900],
  ])('is the CT close in minutes for %s', (_name, date, expected) => {
    expect(closeCtMinFor(date)).toBe(expected);
  });
});

describe('IVBREAK_WIN_END_BEFORE_CLOSE', () => {
  it('ends the window 150 minutes before the close: 12:30 CT on a normal day, before the 10:00 CT start on a half day', () => {
    expect(REGIME_0DTE.IVBREAK_WIN_END_BEFORE_CLOSE).toBe(150);
    expect(NORMAL_CLOSE - REGIME_0DTE.IVBREAK_WIN_END_BEFORE_CLOSE).toBe(750);
    expect(
      HALF_DAY_CLOSE - REGIME_0DTE.IVBREAK_WIN_END_BEFORE_CLOSE,
    ).toBeLessThan(REGIME_0DTE.IVBREAK_WIN_START);
  });
});

// The panel tags the IV-break and midday lights "half day" for every date
// `isHalfDay` accepts (src/components/Regime0dte/index.tsx). That is true only
// while the evaluator really turns both lights off on those dates, and it is
// today because every early close is 13:00 ET. A 14:00 ET close would give a
// CT close of 780: the evaluator would keep both lights (the IV window would end
// at 630, after its 600 start, and 780 is after 12:30), and the panel would
// still tag them off. This fails first.
describe('every early-close date turns the IV-break and midday lights off', () => {
  const halfDays = [...EARLY_CLOSE_DATES.keys()].filter(
    (date) => !MARKET_CLOSED_DATES.has(date),
  );

  it('has early-close dates to check', () => {
    expect(halfDays.length).toBeGreaterThan(0);
  });

  it.each(halfDays)('%s', (date) => {
    const closeCtMin = closeCtMinFor(date);
    expect(isHalfDay(date)).toBe(true);
    // no midday re-measure
    expect(closeCtMin).toBeLessThanOrEqual(REGIME_0DTE.MIDDAY_AFTER_MIN);
    // no IV-break window: `ivBreak` takes a point at its end minute, so the
    // window is empty only when its end is before its start
    expect(closeCtMin - REGIME_0DTE.IVBREAK_WIN_END_BEFORE_CLOSE).toBeLessThan(
      REGIME_0DTE.IVBREAK_WIN_START,
    );
  });
});

describe('ivBreak', () => {
  const series = [
    { ctMin: 520, iv: 0.2 },
    { ctMin: 580, iv: 0.21 }, // ref range hi 0.21
    { ctMin: 620, iv: 0.213 }, // ~1.4% over refHi 0.21 -> below 2% rel -> no break
    { ctMin: 650, iv: 0.25 }, // break at 650
  ];
  it('fires when IV exceeds morning range by >2% within the window', () => {
    const r = ivBreak(series, 700, NORMAL_CLOSE);
    expect(r.fired).toBe(true);
    expect(r.atCtMin).toBe(650);
  });
  it('ignores breaks after 12:30 (EOD blowup)', () => {
    expect(
      ivBreak(
        [
          { ctMin: 520, iv: 0.2 },
          { ctMin: 800, iv: 0.9 },
        ],
        820,
        NORMAL_CLOSE,
      ).fired,
    ).toBe(false);
  });

  describe('the window end follows the real close', () => {
    // refHi 0.2 from the 08:40 CT point; one point at the break time under test.
    const breakAt = (ctMin: number) => [
      { ctMin: 520, iv: 0.2 },
      { ctMin, iv: 0.3 },
    ];

    it.each([
      ['11:00 CT', 660, true],
      ['12:30 CT sharp, the last minute of the window', 750, true],
      ['12:31 CT, a minute past the window', 751, false],
      ['12:45 CT', 765, false],
    ])(
      'on a normal day a break at %s fires: %s',
      (_name, ctMin, expectedFired) => {
        expect(ivBreak(breakAt(ctMin), 800, NORMAL_CLOSE).fired).toBe(
          expectedFired,
        );
      },
    );

    it('on a half day there is no window: a break at 11:00 CT does not fire, and refHi is still reported', () => {
      const r = ivBreak(breakAt(660), 700, HALF_DAY_CLOSE);

      expect(r).toEqual({
        fired: false,
        atCtMin: null,
        magPct: null,
        refHi: 0.2,
      });
    });

    it('on a half day even a break at the first minute of the window (10:01 CT; 10:00 CT is still the reference range) does not fire', () => {
      expect(ivBreak(breakAt(600), 720, HALF_DAY_CLOSE).refHi).toBe(0.3);
      expect(ivBreak(breakAt(601), 720, HALF_DAY_CLOSE).fired).toBe(false);
      expect(ivBreak(breakAt(601), 720, NORMAL_CLOSE).fired).toBe(true);
    });

    it('still ends the window at the live clock when that is earlier than the close-based end', () => {
      // 11:00 CT is the clock: a break at 11:30 CT has not happened yet.
      expect(ivBreak(breakAt(690), 660, NORMAL_CLOSE).fired).toBe(false);
      expect(ivBreak(breakAt(690), 690, NORMAL_CLOSE).fired).toBe(true);
    });
  });
});

describe('evaluateRegime0dte', () => {
  // live-units net GEX (~1e10); band sum well below GATE_DEEP_NEG (-1.5e10).
  // The OPEN profile is anchored at the open spot (7530); the gate reads it.
  const openDeepNeg = {
    strikes: [
      { strike: 7510, netGex: -6e9 },
      { strike: 7520, netGex: -6e9 },
      { strike: 7530, netGex: -6e9 },
      { strike: 7540, netGex: -6e9 },
      { strike: 7550, netGex: -6e9 },
    ],
    spot: 7530,
  };

  it('lean_down (OPEN-anchored gate) + mostly_red on a crash-shaped day', () => {
    const s = evaluateRegime0dte({
      nowCtMin: 700,
      closeCtMin: NORMAL_CLOSE,
      openProfile: openDeepNeg,
      middayProfile: null,
      // The CURRENT profile is anchored at the live (lower) spot 7450 — the
      // viz read. The gate must come from the OPEN profile, not this one.
      currentProfile: {
        strikes: [
          { strike: 7440, netGex: -6e9 },
          { strike: 7450, netGex: -6e9 },
          { strike: 7460, netGex: -6e9 },
          { strike: 7470, netGex: -6e9 },
          { strike: 7480, netGex: -6e9 },
        ],
        spot: 7450,
      },
      putIv: [
        { ctMin: 520, iv: 0.2 },
        { ctMin: 650, iv: 0.26 },
      ],
      candles30: [
        { ctMin: 510, open: 7530, close: 7520 },
        { ctMin: 540, open: 7520, close: 7510 },
        { ctMin: 570, open: 7510, close: 7500 },
        { ctMin: 600, open: 7500, close: 7480 },
        { ctMin: 630, open: 7480, close: 7470 },
      ],
    });
    expect(s.gate).toBe('lean_down');
    // gexAtOpen is the OPEN-profile sum (~-3e10), NOT ~0 (the old close-gate bug).
    expect(s.gexAtOpen).toBeCloseTo(-3e10, 0);
    expect(s.gexAtOpen).toBeLessThan(REGIME_0DTE.GATE_DEEP_NEG);
    // gexNearSpot is the CURRENT profile read (informational).
    expect(s.gexNearSpot).toBeCloseTo(-3e10, 0);
    expect(s.triggers.mostlyRed.fired).toBe(true);
    expect(s.triggers.ivBreak.fired).toBe(true);
  });

  it('gate is OPEN-anchored even when the CURRENT profile reads positive', () => {
    const s = evaluateRegime0dte({
      nowCtMin: 700,
      closeCtMin: NORMAL_CLOSE,
      openProfile: openDeepNeg, // deep-neg at the open
      middayProfile: null,
      // Later in the day the profile flipped positive at the live spot — but the
      // morning regime (the gate) is still lean_down.
      currentProfile: {
        strikes: [
          { strike: 7440, netGex: 6e9 },
          { strike: 7450, netGex: 6e9 },
          { strike: 7460, netGex: 6e9 },
          { strike: 7470, netGex: 6e9 },
          { strike: 7480, netGex: 6e9 },
        ],
        spot: 7450,
      },
      putIv: [],
      candles30: [],
    });
    expect(s.gate).toBe('lean_down');
    expect(s.gexNearSpot).toBeCloseTo(3e10, 0); // current read is positive
  });

  it('gexNearSpot falls back to the open read when currentProfile is null', () => {
    const s = evaluateRegime0dte({
      nowCtMin: 515,
      closeCtMin: NORMAL_CLOSE,
      openProfile: openDeepNeg,
      middayProfile: null,
      currentProfile: null,
      putIv: [],
      candles30: [],
    });
    expect(s.gexNearSpot).toBe(s.gexAtOpen);
  });
});

describe('evaluateRegime0dte — edges + honesty line', () => {
  // live-units net GEX (~1e10); band sum (-3e10) is below GATE_DEEP_NEG (-1.5e10).
  // Anchored at spot 7460 so all five strikes fall inside the ±1% open band.
  const deepNegProfile = {
    strikes: [
      { strike: 7440, netGex: -6e9 },
      { strike: 7450, netGex: -6e9 },
      { strike: 7460, netGex: -6e9 },
      { strike: 7470, netGex: -6e9 },
      { strike: 7480, netGex: -6e9 },
    ],
    spot: 7460,
  };

  it('lean_down with no down-trigger yet -> up-ambush risk note', () => {
    const s = evaluateRegime0dte({
      nowCtMin: 620, // 10:20 CT: before 11:00 (mostlyRed) and 12:30 (midday)
      closeCtMin: NORMAL_CLOSE,
      openProfile: deepNegProfile,
      middayProfile: null,
      currentProfile: deepNegProfile,
      putIv: [
        { ctMin: 520, iv: 0.2 },
        { ctMin: 560, iv: 0.2 }, // no points in the 10:00-12:30 break window
      ],
      candles30: [{ ctMin: 510, open: 7530, close: 7525 }],
    });
    expect(s.gate).toBe('lean_down');
    expect(s.triggers.mostlyRed.fired).toBe(false);
    expect(s.triggers.ivBreak.fired).toBe(false);
    expect(s.triggers.middayDeepNeg.fired).toBe(false);
    expect(s.note).toContain('up-ambush risk');
  });

  it('a half day gets no IV-break confirmation: the series that confirms a normal day leaves lean_down unconfirmed', () => {
    const input = {
      nowCtMin: 700,
      openProfile: deepNegProfile,
      middayProfile: null,
      currentProfile: deepNegProfile,
      putIv: [
        { ctMin: 520, iv: 0.2 },
        { ctMin: 660, iv: 0.27 }, // 11:00 CT, 35% over the morning high
      ],
      candles30: [{ ctMin: 510, open: 7530, close: 7525 }],
    };

    const normal = evaluateRegime0dte({ ...input, closeCtMin: NORMAL_CLOSE });
    const half = evaluateRegime0dte({ ...input, closeCtMin: HALF_DAY_CLOSE });

    expect(normal.triggers.ivBreak).toMatchObject({
      fired: true,
      atCtMin: 660,
    });
    expect(normal.note).toBe('downside confirmed by intraday trigger(s)');
    expect(half.triggers.ivBreak).toEqual({
      fired: false,
      atCtMin: null,
      magPct: null,
      refHi: 0.2,
    });
    expect(half.note).toContain('up-ambush risk');
    // Only the IV-break trigger moves: the gate reads the same open profile.
    expect(half.gate).toBe(normal.gate);
  });

  it('calm open gate -> mean-revert note, and the flip is read against the open spot', () => {
    // Net GEX in the band is +1.9e10 (calm); the 7440/7450 sign change is the
    // only flip, 7445, which is 15 pts under the 7460 open spot.
    const calmProfile = {
      strikes: [
        { strike: 7440, netGex: -1e9 },
        { strike: 7450, netGex: 5e9 },
        { strike: 7460, netGex: 5e9 },
        { strike: 7470, netGex: 5e9 },
        { strike: 7480, netGex: 5e9 },
      ],
      spot: 7460,
    };
    const s = evaluateRegime0dte({
      nowCtMin: 620, // 10:20 CT, before any intraday trigger can arm
      closeCtMin: NORMAL_CLOSE,
      openProfile: calmProfile,
      middayProfile: null,
      currentProfile: null,
      putIv: [],
      candles30: [],
    });
    expect(s.gate).toBe('calm');
    expect(s.note).toBe('positive gamma — mean-revert / tight range likely');
    expect(s.flipStrike).toBe(7445);
    expect(s.flipMinusOpenPct).toBeCloseTo(((7445 - 7460) / 7460) * 100, 6);
    expect(s.flipMinusOpenPct).toBeCloseTo(-0.2011, 3);
  });

  it('middayDeepNeg fires only after 12:30 CT (mfo 750) from the MIDDAY profile', () => {
    const base = {
      closeCtMin: NORMAL_CLOSE,
      openProfile: deepNegProfile,
      // midday re-measure is also deep-neg → trigger arms after 12:30.
      middayProfile: deepNegProfile,
      currentProfile: deepNegProfile,
      putIv: [{ ctMin: 520, iv: 0.2 }],
      candles30: [],
    };
    expect(
      evaluateRegime0dte({ ...base, nowCtMin: 740 }).triggers.middayDeepNeg
        .fired,
    ).toBe(false);
    expect(
      evaluateRegime0dte({ ...base, nowCtMin: 760 }).triggers.middayDeepNeg
        .fired,
    ).toBe(true);
  });

  it('a half day has no midday re-measure: a deep-negative midday profile is ignored and confirms nothing', () => {
    // On a half day gex_strike_0dte has no profile at or after 12:30 CT, so the
    // 'midday' read is the ~12:00 CT latest profile, not a midday reading.
    const input = {
      nowCtMin: 900, // the cron's as-of time, three hours past the half-day close
      openProfile: deepNegProfile, // gate lean_down from the open
      middayProfile: deepNegProfile, // deep negative: -3e10 in band
      currentProfile: null,
      putIv: [],
      candles30: [],
    };

    const half = evaluateRegime0dte({ ...input, closeCtMin: HALF_DAY_CLOSE });

    expect(half.triggers.middayDeepNeg).toEqual({
      fired: false,
      atCtMin: null,
      gexMid: null,
    });
    expect(half.gate).toBe('lean_down');
    // Nothing else confirms the downside, so the lean_down note stays unconfirmed.
    expect(half.note).toContain('up-ambush risk');
  });

  it('the same deep-negative midday profile on a normal day still fires and confirms the downside', () => {
    const s = evaluateRegime0dte({
      nowCtMin: 900,
      closeCtMin: NORMAL_CLOSE,
      openProfile: deepNegProfile,
      middayProfile: deepNegProfile,
      currentProfile: null,
      putIv: [],
      candles30: [],
    });

    expect(s.triggers.middayDeepNeg.fired).toBe(true);
    expect(s.triggers.middayDeepNeg.atCtMin).toBe(900);
    expect(s.triggers.middayDeepNeg.gexMid).toBeCloseTo(-3e10, 0);
    expect(s.note).toBe('downside confirmed by intraday trigger(s)');
  });

  it.each([
    // The midday re-measure needs a close after MIDDAY_AFTER_MIN (750).
    { closeCtMin: 720, computed: false }, // 12:00 CT, a half day
    { closeCtMin: REGIME_0DTE.MIDDAY_AFTER_MIN, computed: false }, // 12:30 CT
    { closeCtMin: REGIME_0DTE.MIDDAY_AFTER_MIN + 1, computed: true }, // 12:31 CT
    { closeCtMin: NORMAL_CLOSE, computed: true },
  ])(
    'midday re-measure at closeCtMin $closeCtMin is computed: $computed',
    ({ closeCtMin, computed }) => {
      const s = evaluateRegime0dte({
        nowCtMin: 900,
        closeCtMin,
        openProfile: deepNegProfile,
        middayProfile: deepNegProfile,
        currentProfile: null,
        putIv: [],
        candles30: [],
      });

      expect(s.triggers.middayDeepNeg.fired).toBe(computed);
      expect(s.triggers.middayDeepNeg.gexMid == null).toBe(!computed);
    },
  );

  it('middayDeepNeg does NOT fire when the midday profile recovered to positive', () => {
    const recoveredMidday = {
      strikes: [
        { strike: 7440, netGex: 6e9 },
        { strike: 7450, netGex: 6e9 },
        { strike: 7460, netGex: 6e9 },
        { strike: 7470, netGex: 6e9 },
        { strike: 7480, netGex: 6e9 },
      ],
      spot: 7460,
    };
    const s = evaluateRegime0dte({
      nowCtMin: 760, // after 12:30
      closeCtMin: NORMAL_CLOSE,
      openProfile: deepNegProfile, // gate still lean_down from the open
      middayProfile: recoveredMidday,
      currentProfile: recoveredMidday,
      putIv: [],
      candles30: [],
    });
    expect(s.gate).toBe('lean_down'); // open-anchored
    expect(s.triggers.middayDeepNeg.fired).toBe(false); // midday recovered
    expect(s.triggers.middayDeepNeg.gexMid).toBeCloseTo(3e10, 0);
  });

  it('mostlyRed does not fire before 11:00 even if every candle is red', () => {
    const allRed = [
      { ctMin: 510, open: 7530, close: 7520 },
      { ctMin: 540, open: 7520, close: 7510 },
      { ctMin: 570, open: 7510, close: 7500 },
      { ctMin: 600, open: 7500, close: 7490 },
      { ctMin: 630, open: 7490, close: 7480 },
    ];
    const s = evaluateRegime0dte({
      nowCtMin: 645, // 10:45 CT, before 11:00
      closeCtMin: NORMAL_CLOSE,
      openProfile: deepNegProfile,
      middayProfile: null,
      currentProfile: deepNegProfile,
      putIv: [],
      candles30: allRed,
    });
    expect(s.triggers.mostlyRed.fired).toBe(false);
  });

  it('empty chain / null spot -> unknown gate, no throw', () => {
    const s = evaluateRegime0dte({
      nowCtMin: 515,
      closeCtMin: NORMAL_CLOSE,
      openProfile: { strikes: [], spot: null },
      middayProfile: null,
      currentProfile: null,
      putIv: [],
      candles30: [],
    });
    expect(s.gate).toBe('unknown');
    expect(s.gexNearSpot).toBeNull();
    expect(s.gexAtOpen).toBeNull();
    expect(s.triggers.ivBreak.fired).toBe(false);
  });
});
