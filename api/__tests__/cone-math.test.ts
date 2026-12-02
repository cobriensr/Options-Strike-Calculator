// @vitest-environment node

import { describe, it, expect } from 'vitest';
import {
  CONE_PARITY_MAX_ERR_PTS,
  computeCone,
  conePassesParity,
  firstConeBreaches,
  fixed2,
  fixed2Text,
  FIXED2_LIMIT,
  regularBarsAfterCalc,
  type FirstConeBreach,
} from '../_lib/cone-math.js';

describe('computeCone', () => {
  it('returns the full long-straddle breakevens, ATM strike +/- (call + put)', () => {
    // 2026-11-27: K 7265, C 24.90, P 25.75, so the straddle is 50.65. The
    // old cron stored K + C / K - P (7239.25 / 7289.90, half this width).
    const cone = computeCone({
      atmStrike: 7265,
      callMark: 24.9,
      putMark: 25.75,
      spot: 7264.4,
    });
    expect(cone.coneUpper).toBeCloseTo(7315.65, 6);
    expect(cone.coneLower).toBeCloseTo(7214.35, 6);
    expect(cone.coneWidth).toBeCloseTo(101.3, 6);
  });

  it('is symmetric around the strike when the call and put marks match', () => {
    const cone = computeCone({
      atmStrike: 5800,
      callMark: 10,
      putMark: 10,
      spot: 5800,
    });
    expect(cone.coneUpper).toBe(5820);
    expect(cone.coneLower).toBe(5780);
    expect(cone.coneWidth).toBe(40);
    expect(cone.asymmetryPts).toBe(0);
  });

  it('keeps asymmetry as put mark minus call mark', () => {
    const cone = computeCone({
      atmStrike: 5800,
      callMark: 8,
      putMark: 12,
      spot: 5796,
    });
    expect(cone.asymmetryPts).toBe(4);
    // The cone is centred on the strike whatever the asymmetry is.
    expect(cone.coneUpper - 5800).toBe(5800 - cone.coneLower);
  });

  it('measures parity as |(call - put) - (spot - strike)|', () => {
    // C - P = -0.85 against spot - K = -0.60.
    expect(
      computeCone({
        atmStrike: 7265,
        callMark: 24.9,
        putMark: 25.75,
        spot: 7264.4,
      }).parityErrPts,
    ).toBeCloseTo(0.25, 6);

    // Spot above the strike with calls richer than puts by the same amount
    // agrees exactly.
    expect(
      computeCone({
        atmStrike: 5800,
        callMark: 14,
        putMark: 10,
        spot: 5804,
      }).parityErrPts,
    ).toBe(0);
  });

  it('finds the stale-mark day (2026-10-19) about 45.3 pts off parity', () => {
    // C 10.70, P 55.50 at K 7705 with spot 7705.52: the put leg is a stale
    // mark, so C - P (-44.80) is nowhere near spot - K (0.52).
    const cone = computeCone({
      atmStrike: 7705,
      callMark: 10.7,
      putMark: 55.5,
      spot: 7705.52,
    });
    expect(cone.parityErrPts).toBeCloseTo(45.32, 6);
    expect(conePassesParity(cone.parityErrPts)).toBe(false);
  });
});

describe('conePassesParity', () => {
  it('uses a 10-pt line', () => {
    expect(CONE_PARITY_MAX_ERR_PTS).toBe(10);
  });

  it('passes a parity error of exactly 10 and fails 10.01', () => {
    expect(conePassesParity(10)).toBe(true);
    expect(conePassesParity(10.01)).toBe(false);
  });

  it('passes the boundary when it comes out of computeCone', () => {
    // C - P = 10 with spot at the strike: exactly 10, no float noise.
    const atLine = computeCone({
      atmStrike: 5800,
      callMark: 20,
      putMark: 10,
      spot: 5800,
    });
    expect(atLine.parityErrPts).toBe(10);
    expect(conePassesParity(atLine.parityErrPts)).toBe(true);

    const pastLine = computeCone({
      atmStrike: 5800,
      callMark: 20.01,
      putMark: 10,
      spot: 5800,
    });
    expect(conePassesParity(pastLine.parityErrPts)).toBe(false);
  });

  it('passes a clean day and a small error', () => {
    expect(conePassesParity(0)).toBe(true);
    expect(conePassesParity(5.23)).toBe(true);
  });

  it('fails closed on a non-finite error', () => {
    expect(conePassesParity(Number.NaN)).toBe(false);
    expect(conePassesParity(Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe('firstConeBreaches', () => {
  // 2026-11-27 (CST, UTC-6). The cone is the repaired 7214.35 / 7315.65;
  // the calc ran at 08:32:03 CT = 14:32:03Z.
  const CONE = { upper: 7315.65, lower: 7214.35 };
  const CALC = new Date('2026-11-27T14:32:03.000Z');

  // A bar is stamped with its START, as index_candles_1m stores it.
  const bar = (startIso: string, close: number, marketTime = 'r') => ({
    timestamp: new Date(startIso),
    market_time: marketTime,
    close,
  });

  it('returns nothing for no bars', () => {
    expect(firstConeBreaches([], CALC, CONE)).toEqual([]);
  });

  it('returns nothing while every regular close stays inside the cone', () => {
    const out = firstConeBreaches(
      [
        bar('2026-11-27T14:33:00.000Z', 7265),
        bar('2026-11-27T14:34:00.000Z', 7315.65), // on the bound, not past it
        bar('2026-11-27T14:35:00.000Z', 7214.35), // on the bound, not past it
      ],
      CALC,
      CONE,
    );
    expect(out).toEqual([]);
  });

  it('ignores a pre-market bar, as on 2026-11-23', () => {
    // The 08:25 CT pre-market bar closed at 6909.91 against a lower bound
    // of 7179.75. The old cron took it as a 270 pt lower breach.
    const out = firstConeBreaches(
      [bar('2026-11-23T14:25:00.000Z', 6909.91, 'pr')],
      new Date('2026-11-23T14:32:21.000Z'),
      { upper: 7320, lower: 7179.75 },
    );
    expect(out).toEqual([]);
  });

  it('ignores a pre-market bar even when it closes after the calc time', () => {
    const out = firstConeBreaches(
      [bar('2026-11-27T14:40:00.000Z', 7400, 'pr')],
      CALC,
      CONE,
    );
    expect(out).toEqual([]);
  });

  it('ignores a post-market bar', () => {
    const out = firstConeBreaches(
      [bar('2026-11-27T21:00:00.000Z', 7400, 'po')],
      CALC,
      CONE,
    );
    expect(out).toEqual([]);
  });

  it('ignores a regular bar that closed before the calc time', () => {
    // 08:31 bar: start 14:31:00, close 14:32:00, before the 14:32:03 calc.
    const out = firstConeBreaches(
      [bar('2026-11-27T14:31:00.000Z', 7400)],
      CALC,
      CONE,
    );
    expect(out).toEqual([]);
  });

  it('ignores a bar that closes exactly at the calc time', () => {
    const out = firstConeBreaches(
      [bar('2026-11-27T14:31:00.000Z', 7400)],
      new Date('2026-11-27T14:32:00.000Z'),
      CONE,
    );
    expect(out).toEqual([]);
  });

  it('counts the 08:32 bar that opened before the calc and closed after it', () => {
    // Start 08:32:00, close 08:33:00, calc 08:32:03: the bar is still open
    // at the calc, so its close is information the cone did not have.
    const out = firstConeBreaches(
      [bar('2026-11-27T14:32:00.000Z', 7320.1)],
      new Date('2026-11-27T14:32:03.000Z'),
      CONE,
    );
    expect(out).toEqual([
      {
        side: 'upper',
        breachTime: new Date('2026-11-27T14:33:00.000Z'),
        spot: 7320.1,
        bound: 7315.65,
        ptsPast: 4.45,
      },
    ]);
  });

  it('stamps the breach with the bar close time, not its start', () => {
    const [first] = firstConeBreaches(
      [bar('2026-11-27T15:10:00.000Z', 7200)],
      CALC,
      CONE,
    );
    expect(first?.breachTime.toISOString()).toBe('2026-11-27T15:11:00.000Z');
    expect(first?.side).toBe('lower');
  });

  it('records the first breach of a batch even when the newest bar is back inside', () => {
    // The candle cron caught up in one batch: 10:01 closed past the upper
    // bound, 10:02 went further, and 10:04 is back inside. The old cron saw
    // only the newest bar and recorded nothing. Bars arrive out of order.
    const out = firstConeBreaches(
      [
        bar('2026-11-27T16:04:00.000Z', 7300), // 10:04 CT, inside
        bar('2026-11-27T16:02:00.000Z', 7330), // further past, not first
        bar('2026-11-27T16:03:00.000Z', 7310),
        bar('2026-11-27T16:01:00.000Z', 7318.2), // 10:01 CT, first past upper
      ],
      CALC,
      CONE,
    );
    expect(out).toEqual([
      {
        side: 'upper',
        breachTime: new Date('2026-11-27T16:02:00.000Z'), // 10:02 CT
        spot: 7318.2,
        bound: 7315.65,
        ptsPast: 2.55,
      },
    ]);
  });

  it('returns the first breach on each side, in time order', () => {
    const out = firstConeBreaches(
      [
        bar('2026-11-27T15:00:00.000Z', 7316), // first upper
        bar('2026-11-27T15:30:00.000Z', 7340), // second upper
        bar('2026-11-27T17:00:00.000Z', 7210), // first lower
        bar('2026-11-27T17:30:00.000Z', 7190), // second lower
      ],
      CALC,
      CONE,
    );
    expect(
      out.map((e) => [e.side, e.breachTime.toISOString(), e.spot]),
    ).toEqual([
      ['upper', '2026-11-27T15:01:00.000Z', 7316],
      ['lower', '2026-11-27T17:01:00.000Z', 7210],
    ]);
    expect(out[1]).toMatchObject({ bound: 7214.35, ptsPast: 4.35 });
  });

  it('keeps only the first lower breach when the lower side breaches again and the upper never does', () => {
    const out = firstConeBreaches(
      [
        bar('2026-11-27T15:00:00.000Z', 7210),
        bar('2026-11-27T15:01:00.000Z', 7190),
        bar('2026-11-27T15:02:00.000Z', 7150),
      ],
      CALC,
      CONE,
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      side: 'lower',
      breachTime: new Date('2026-11-27T15:01:00.000Z'),
      spot: 7210,
    });
  });

  it('lists a lower breach first when it came first', () => {
    const out = firstConeBreaches(
      [
        bar('2026-11-27T15:00:00.000Z', 7300),
        bar('2026-11-27T15:10:00.000Z', 7200),
        bar('2026-11-27T16:00:00.000Z', 7330),
      ],
      CALC,
      CONE,
    );
    expect(out.map((e) => e.side)).toEqual(['lower', 'upper']);
  });

  it('counts the last regular bar of a half day and ignores the post-market bar after it', () => {
    // 2026-11-27 closes at 13:00 ET = 12:00 CT = 18:00Z. The last regular
    // bar starts 17:59Z and closes 18:00Z.
    const out = firstConeBreaches(
      [
        bar('2026-11-27T17:58:00.000Z', 7300),
        bar('2026-11-27T17:59:00.000Z', 7316.4),
        bar('2026-11-27T18:00:00.000Z', 7500, 'po'),
      ],
      CALC,
      CONE,
    );
    expect(out).toEqual([
      {
        side: 'upper',
        breachTime: new Date('2026-11-27T18:00:00.000Z'),
        spot: 7316.4,
        bound: 7315.65,
        ptsPast: 0.75,
      },
    ]);
  });

  it('rounds spot, bound and points past to 2 dp', () => {
    const [first] = firstConeBreaches(
      [bar('2026-11-27T15:00:00.000Z', 7316.4567)],
      CALC,
      { upper: 7315.654, lower: 7214.35 },
    );
    expect(first).toMatchObject({
      spot: 7316.46,
      bound: 7315.65,
      ptsPast: 0.8,
    });
  });

  it('returns its events under the FirstConeBreach type', () => {
    // periscope-format.ts exports its own ConeBreach for stored events; this
    // is the rule's output, so it has its own name.
    const out: FirstConeBreach[] = firstConeBreaches(
      [bar('2026-11-27T15:00:00.000Z', 7316)],
      CALC,
      CONE,
    );
    expect(out.map((e) => e.side)).toEqual(['upper']);
  });

  // A rebuild that read bad stored data would otherwise get [] back, delete
  // the day's events and report nothing wrong. Better to fail loudly.
  describe('bad inputs', () => {
    const breaching = [bar('2026-11-27T15:00:00.000Z', 7400)];

    it('throws a RangeError when calcTime is an Invalid Date', () => {
      expect(() =>
        firstConeBreaches(breaching, new Date('not a date'), CONE),
      ).toThrow(RangeError);
      expect(() =>
        firstConeBreaches(breaching, new Date('not a date'), CONE),
      ).toThrow(/calcTime/);
    });

    it.each([
      ['upper is NaN', { upper: Number.NaN, lower: 7214.35 }],
      ['lower is NaN', { upper: 7315.65, lower: Number.NaN }],
      [
        'upper is Infinity',
        { upper: Number.POSITIVE_INFINITY, lower: 7214.35 },
      ],
      [
        'lower is -Infinity',
        { upper: 7315.65, lower: Number.NEGATIVE_INFINITY },
      ],
    ])('throws a RangeError when %s', (_label, cone) => {
      expect(() => firstConeBreaches(breaching, CALC, cone)).toThrow(
        RangeError,
      );
      expect(() => firstConeBreaches(breaching, CALC, cone)).toThrow(
        /cone bounds/,
      );
    });

    it('throws before looking at the bars, so an empty day cannot hide it', () => {
      expect(() => firstConeBreaches([], new Date('not a date'), CONE)).toThrow(
        RangeError,
      );
      expect(() =>
        firstConeBreaches([], CALC, { upper: Number.NaN, lower: 7214.35 }),
      ).toThrow(RangeError);
    });
  });

  it('skips a bar whose close is not a number', () => {
    const out = firstConeBreaches(
      [
        bar('2026-11-27T15:00:00.000Z', Number.NaN),
        bar('2026-11-27T15:01:00.000Z', 7320),
      ],
      CALC,
      CONE,
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.breachTime.toISOString()).toBe('2026-11-27T15:02:00.000Z');
  });
});

describe('regularBarsAfterCalc', () => {
  const at = (iso: string, close: number, market = 'r') => ({
    timestamp: new Date(iso),
    market_time: market,
    close,
  });
  const CALC = new Date('2026-11-27T14:32:03.000Z');

  it('keeps the regular-session bars that close after the calc, oldest first', () => {
    const out = regularBarsAfterCalc(
      [
        at('2026-11-27T15:00:00.000Z', 7290),
        at('2026-11-27T14:31:00.000Z', 7270), // closes 14:32:00, before the calc
        at('2026-11-27T14:32:00.000Z', 7300), // open at the calc, closes 14:33:00
        at('2026-11-27T14:40:00.000Z', 7400, 'pr'),
        at('2026-11-27T21:00:00.000Z', 7500, 'po'),
      ],
      CALC,
    );

    expect(out).toEqual([
      { closeMs: Date.parse('2026-11-27T14:33:00.000Z'), close: 7300 },
      { closeMs: Date.parse('2026-11-27T15:01:00.000Z'), close: 7290 },
    ]);
  });

  it('is empty for no bars, for only pre- and post-market bars, and for bars all before the calc', () => {
    expect(regularBarsAfterCalc([], CALC)).toEqual([]);
    expect(
      regularBarsAfterCalc(
        [
          at('2026-11-27T15:00:00.000Z', 7290, 'pr'),
          at('2026-11-27T16:00:00.000Z', 7290, 'po'),
        ],
        CALC,
      ),
    ).toEqual([]);
    expect(
      regularBarsAfterCalc([at('2026-11-27T14:31:00.000Z', 7270)], CALC),
    ).toEqual([]);
  });

  it('does not count a bar that closes exactly at the calc time', () => {
    expect(
      regularBarsAfterCalc(
        [at('2026-11-27T14:31:00.000Z', 7270)],
        new Date('2026-11-27T14:32:00.000Z'),
      ),
    ).toEqual([]);
  });
});

describe('fixed2Text and fixed2', () => {
  it.each([
    [0, '0.00'],
    [100.1, '100.10'],
    [7315.65, '7315.65'],
    // Float arithmetic blurs these: the decimal value is what is rounded.
    [7265 + 50.65, '7315.65'], // 7315.650000000001
    [5800 + 20.005, '5820.01'], // a tie, half away from zero
    [5800 - 20.005, '5780.00'], // 5779.995, a tie: away from zero is up here
    // Where Math.round(n * 100) / 100 is wrong: it gives 8520.00 and 1.00.
    [8500 + 20.005, '8520.01'],
    [1.005, '1.01'],
    [2.675, '2.68'],
    [-2.675, '-2.68'],
    [0.005, '0.01'],
    [0.004, '0.00'],
    [-0.004, '0.00'], // no negative zero
    [99999999.995, '100000000.00'],
  ])('renders %s as %s', (n, text) => {
    expect(fixed2Text(n)).toBe(text);
  });

  it('gives the number of that text', () => {
    expect(fixed2(5800 + 20.005)).toBe(5820.01);
    expect(fixed2(2.675)).toBe(2.68);
    expect(fixed2(-0.004)).toBe(0);
    expect(Object.is(fixed2(-0.004), 0)).toBe(true);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, FIXED2_LIMIT, -FIXED2_LIMIT])(
    'throws a RangeError for %s, which it cannot read',
    (n) => {
      expect(() => fixed2Text(n)).toThrow(RangeError);
    },
  );
});
