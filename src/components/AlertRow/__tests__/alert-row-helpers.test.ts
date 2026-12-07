// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { ContractTapeBar } from '../../LotteryFinder/types.js';
import {
  computeTapeStats,
  dteChipClass,
  flowInvertedBadge,
  flowMatchBadge,
  formatDollar,
  formatExpiryFull,
  formatExpiryShort,
  formatOtmPct,
  formatPct,
  formatVol,
  holdRemainingMin,
  isPrintedOtm,
  otmFooterTooltip,
  otmPanelTooltip,
  pctClass,
} from '../alert-row-helpers.js';

const ROSE = 'border-rose-500/50 bg-rose-950/40 text-rose-200';
const AMBER = 'border-amber-500/40 bg-amber-950/30 text-amber-200';
const NEUTRAL = 'border-neutral-700 bg-neutral-900 text-neutral-300';

describe('formatDollar', () => {
  it.each([
    [0.5, '$0.50'],
    [1.5, '$1.50'],
    [9.99, '$9.99'],
    [10, '$10.0'],
    [12.34, '$12.3'],
    [99.9, '$99.9'],
    [100, '$100'],
    [150.4, '$150'],
    // The step is chosen from the rounded figure. A price that rounds up to
    // the next step's first value prints in that step: $10.00 is $10.0 and
    // $100.0 is $100. Either side of each step reads in its own.
    [9.994, '$9.99'],
    [9.996, '$10.0'],
    [99.94, '$99.9'],
    [99.96, '$100'],
    [99.99, '$100'],
  ])('formats %s as %s', (n, expected) => {
    expect(formatDollar(n)).toBe(expected);
  });
});

describe('formatVol', () => {
  it.each([
    [0, '0'],
    [7, '7'],
    [999, '999'],
    [1_000, '1.0K'],
    [1_500, '1.5K'],
    [1_000_000, '1.0M'],
    [1_500_000, '1.5M'],
    [-5, '-5'],
    [-1_500, '-1.5K'],
    [-2_500_000, '-2.5M'],
    // The unit is chosen from the rounded figure, so a count that rounds up
    // to a unit's first value prints in that unit: 999.6 is 1.0K (not 1000)
    // and 999,950 is 1.0M (not 1000.0K). Either side of each boundary reads
    // in its own unit, for a negative as well.
    [999.4, '999'],
    [999.6, '1.0K'],
    [999_949, '999.9K'],
    [999_950, '1.0M'],
    [999_999, '1.0M'],
    [-999.4, '-999'],
    [-999.6, '-1.0K'],
    [-999_949, '-999.9K'],
    [-999_950, '-1.0M'],
  ])('formats %s as %s', (n, expected) => {
    expect(formatVol(n)).toBe(expected);
  });
});

describe('formatPct', () => {
  it.each([
    [null, '—'],
    [47, '+47.0%'],
    [0.5, '+0.5%'],
    // A flat result gets no plus sign: it is neutral, not a small win. Both
    // zeros print the same.
    [0, '0.0%'],
    [-0, '0.0%'],
    [-0.5, '-0.5%'],
    [-12.34, '-12.3%'],
    [-100, '-100.0%'],
    // The printed figure decides the sign: whatever rounds to 0.0 prints bare,
    // with no '+' (not a win) and no '-' (not a loss). 0.05 rounds up to 0.1,
    // so it is the first figure on either side that carries a sign.
    [0.04, '0.0%'],
    [-0.04, '0.0%'],
    [0.05, '+0.1%'],
    [-0.05, '-0.1%'],
    [0.06, '+0.1%'],
    [-0.06, '-0.1%'],
    // The figures either side of the 50 and -25 class boundaries, so the
    // pctClass rows below can be read against what each one prints.
    [49.94, '+49.9%'],
    [49.96, '+50.0%'],
    [-24.96, '-25.0%'],
    [-25.04, '-25.0%'],
    [-25.06, '-25.1%'],
  ])('formats %s as %s', (n, expected) => {
    expect(formatPct(n)).toBe(expected);
  });
});

describe('pctClass', () => {
  const NONE = 'text-neutral-500';
  const BIG_WIN = 'text-green-300';
  const WIN = 'text-green-400';
  const FLAT = 'text-neutral-300';
  const SMALL_LOSS = 'text-amber-300';
  const BIG_LOSS = 'text-red-300';

  it.each([
    [null, NONE],
    [75, BIG_WIN],
    [50, BIG_WIN],
    [49.9, WIN],
    [0.5, WIN],
    // Only a strictly positive figure is green; a flat 0 is neutral.
    [0, FLAT],
    [-0, FLAT],
    [-0.5, SMALL_LOSS],
    [-25, SMALL_LOSS],
    [-25.1, BIG_LOSS],
    [-40, BIG_LOSS],
    // The colour follows the printed figure, as the sign does in formatPct: a
    // value that prints "0.0%" is neutral on both sides, and the first value
    // that prints a sign takes its colour.
    [0.04, FLAT],
    [-0.04, FLAT],
    [0.05, WIN],
    [-0.05, SMALL_LOSS],
    [0.06, WIN],
    [-0.06, SMALL_LOSS],
    // The same at the 50 and -25 thresholds: the tier is read from the printed
    // figure. 49.96 prints +50.0% so it takes the 50+ colour, and -25.04
    // prints -25.0% so it takes the colour a printed -25.0 gets, while
    // 49.94 (+49.9%) and -25.06 (-25.1%) stay on the near side.
    [49.94, WIN],
    [49.96, BIG_WIN],
    [49.99, BIG_WIN],
    [-24.96, SMALL_LOSS],
    [-25.04, SMALL_LOSS],
    [-25.06, BIG_LOSS],
  ])('paints %s as %s', (n, expected) => {
    expect(pctClass(n)).toBe(expected);
  });
});

describe('formatExpiryShort and formatExpiryFull', () => {
  it.each([
    ['2026-05-09', '5/9', '05/09/2026'],
    ['2026-12-31', '12/31', '12/31/2026'],
    // A string with too few dash-separated parts comes back untouched (the
    // feeds are loose objects, so the shape is not guaranteed).
    ['2026-05', '2026-05', '2026-05'],
    ['soon', 'soon', 'soon'],
    ['', '', ''],
  ])('reads %j as %j short and %j full', (iso, short, full) => {
    expect(formatExpiryShort(iso)).toBe(short);
    expect(formatExpiryFull(iso)).toBe(full);
  });
});

describe('dteChipClass', () => {
  it.each([
    [0, ROSE],
    [1, AMBER],
    [2, AMBER],
    [3, AMBER],
    [4, NEUTRAL],
    [5, NEUTRAL],
  ])('colors dte %s', (dte, expected) => {
    expect(dteChipClass(dte)).toBe(expected);
  });
});

// The %OTM figure prints one decimal, and the word and the color follow the
// printed figure, not the raw fraction: a strike -0.03% in the money prints
// "0.0%", so it is neither in nor out of the money by that figure.
describe('otmFooterTooltip', () => {
  it.each([
    [0.025, 'Strike was 2.5% out of the money at fire time.'],
    [0, 'Strike was 0.0% out of the money at fire time.'],
    [-0.025, 'Strike was 2.5% in the money at fire time.'],
    // Rounds to 0.0: out of the money, as the pinned zero row, never a
    // "0.0% in the money".
    [-0.0003, 'Strike was 0.0% out of the money at fire time.'],
    [0.0003, 'Strike was 0.0% out of the money at fire time.'],
    // Rounds to 0.1 on either side of the line.
    [-0.0006, 'Strike was 0.1% in the money at fire time.'],
    [0.0006, 'Strike was 0.1% out of the money at fire time.'],
  ])('words an otm fraction of %s', (otmPct, expected) => {
    expect(otmFooterTooltip(otmPct)).toBe(expected);
  });
});

describe('otmPanelTooltip', () => {
  it.each([
    [0.025, '2.5% out of the money'],
    [0, '0.0% out of the money'],
    [-0.025, '2.5% in the money'],
    [-0.0003, '0.0% out of the money'],
    [0.0003, '0.0% out of the money'],
    [-0.0006, '0.1% in the money'],
    [0.0006, '0.1% out of the money'],
  ])('words an otm fraction of %s', (otmPct, expected) => {
    expect(otmPanelTooltip(otmPct)).toBe(expected);
  });
});

describe('formatOtmPct and isPrintedOtm', () => {
  it.each([
    // [otmPct, printed figure, out of the money by that figure]
    [0.025, '2.5%', true],
    [0, '0.0%', true],
    [-0.025, '-2.5%', false],
    // A rounded -0 prints "0.0%" with no minus and counts as out of the money.
    [-0.0003, '0.0%', true],
    [0.0003, '0.0%', true],
    [-0.0006, '-0.1%', false],
    [0.0006, '0.1%', true],
  ])('reads an otm fraction of %s as %s', (otmPct, text, otm) => {
    expect(formatOtmPct(otmPct)).toBe(text);
    expect(isPrintedOtm(otmPct)).toBe(otm);
  });
});

describe('flowMatchBadge', () => {
  const MATCH_CLS = 'border-emerald-500/60 bg-emerald-950/40 text-emerald-200';
  const MISMATCH_CLS = 'border-red-500/60 bg-red-950/40 text-red-200';

  // The sign leads the dollar figure: `+$7.0M` and `-$7.0M`, never `$-7.0M`.
  it.each([
    // [name, optionType, snapshot, expected]
    [
      'a call with calls ahead',
      'C',
      { cumNcp: 12_000_000, cumNpp: 5_000_000 },
      {
        label: 'Flow Match',
        cls: MATCH_CLS,
        tooltip:
          'Ticker cum NCP − NPP = +$7.0M. Same direction as this call alert — the dominant side of the tape agrees with the bet.',
      },
    ],
    [
      'a call with puts ahead',
      'C',
      { cumNcp: 5_000_000, cumNpp: 12_000_000 },
      {
        label: 'Flow Mismatch',
        cls: MISMATCH_CLS,
        tooltip:
          'Ticker cum NCP − NPP = -$7.0M. Opposite direction from this call alert — the dominant side of the tape is fighting the bet.',
      },
    ],
    [
      'a put with puts ahead',
      'P',
      { cumNcp: 5_000_000, cumNpp: 12_000_000 },
      {
        label: 'Flow Match',
        cls: MATCH_CLS,
        tooltip:
          'Ticker cum NCP − NPP = -$7.0M. Same direction as this put alert — the dominant side of the tape agrees with the bet.',
      },
    ],
    [
      'a put with calls ahead',
      'P',
      { cumNcp: 12_000_000, cumNpp: 5_000_000 },
      {
        label: 'Flow Mismatch',
        cls: MISMATCH_CLS,
        tooltip:
          'Ticker cum NCP − NPP = +$7.0M. Opposite direction from this put alert — the dominant side of the tape is fighting the bet.',
      },
    ],
    // Below $1M the unit follows the rounded figure, not a fixed "M": these
    // used to print "+$0.0M" and "-$0.0M", which read as no flow at all.
    [
      'a call with calls ahead by $30K',
      'C',
      { cumNcp: 30_000, cumNpp: 0 },
      {
        label: 'Flow Match',
        cls: MATCH_CLS,
        tooltip:
          'Ticker cum NCP − NPP = +$30K. Same direction as this call alert — the dominant side of the tape agrees with the bet.',
      },
    ],
    [
      'a call with puts ahead by $30K',
      'C',
      { cumNcp: 0, cumNpp: 30_000 },
      {
        label: 'Flow Mismatch',
        cls: MISMATCH_CLS,
        tooltip:
          'Ticker cum NCP − NPP = -$30K. Opposite direction from this call alert — the dominant side of the tape is fighting the bet.',
      },
    ],
    [
      'a put with puts ahead by $400',
      'P',
      { cumNcp: 0, cumNpp: 400 },
      {
        label: 'Flow Match',
        cls: MATCH_CLS,
        tooltip:
          'Ticker cum NCP − NPP = -$400. Same direction as this put alert — the dominant side of the tape agrees with the bet.',
      },
    ],
    [
      'a put with calls ahead by $400',
      'P',
      { cumNcp: 400, cumNpp: 0 },
      {
        label: 'Flow Mismatch',
        cls: MISMATCH_CLS,
        tooltip:
          'Ticker cum NCP − NPP = +$400. Opposite direction from this put alert — the dominant side of the tape is fighting the bet.',
      },
    ],
    // A delta that prints as "0" is neither ahead nor behind: no minus, the
    // same rule the net-flow chart's header applies to its figures.
    [
      'a put with puts ahead by 30 cents',
      'P',
      { cumNcp: 0, cumNpp: 0.3 },
      {
        label: 'Flow Match',
        cls: MATCH_CLS,
        tooltip:
          'Ticker cum NCP − NPP = +$0. Same direction as this put alert — the dominant side of the tape agrees with the bet.',
      },
    ],
  ] as const)('badges %s', (_name, optionType, snapshot, expected) => {
    expect(flowMatchBadge(optionType, snapshot)).toEqual(expected);
  });

  it('returns no badge before the first poll (null snapshot)', () => {
    expect(flowMatchBadge('C', null)).toBeNull();
    expect(flowMatchBadge('P', null)).toBeNull();
  });

  it('returns no badge when the two sides are equal', () => {
    expect(flowMatchBadge('C', { cumNcp: 1_000, cumNpp: 1_000 })).toBeNull();
    expect(flowMatchBadge('P', { cumNcp: 0, cumNpp: 0 })).toBeNull();
  });

  it.each([
    ['NaN calls', { cumNcp: Number.NaN, cumNpp: 5_000_000 }],
    ['infinite puts', { cumNcp: 5_000_000, cumNpp: Number.POSITIVE_INFINITY }],
  ])(
    'returns no badge on a corrupt snapshot (%s) instead of a Mismatch',
    (_name, snapshot) => {
      expect(flowMatchBadge('C', snapshot)).toBeNull();
      expect(flowMatchBadge('P', snapshot)).toBeNull();
    },
  );
});

describe('flowInvertedBadge', () => {
  const INVERTED = {
    label: 'Flow Inverted ⚠',
    cls: 'border-amber-500/70 bg-amber-950/40 text-amber-200',
    tooltip:
      'Ticker net flow agreed with this alert at fire time but no longer does. Per the lottery-net-flow-eda simulation, this is the strongest documented exit signal — the matched side has stopped winning.',
  };

  it.each([
    [
      'a call that matched at fire time and has flipped',
      'C',
      10_000_000,
      5_000_000,
      { cumNcp: 5_000_000, cumNpp: 10_000_000 },
    ],
    [
      'a put that matched at fire time and has flipped',
      'P',
      5_000_000,
      10_000_000,
      { cumNcp: 10_000_000, cumNpp: 5_000_000 },
    ],
  ] as const)('badges %s', (_name, optionType, ncp, npp, live) => {
    expect(flowInvertedBadge(optionType, ncp, npp, live)).toEqual(INVERTED);
  });

  it.each([
    [
      'the flow still agrees',
      10_000_000,
      5_000_000,
      { cumNcp: 12_000_000, cumNpp: 5_000_000 },
    ],
    [
      'it never had the tailwind (mismatched at fire time)',
      5_000_000,
      10_000_000,
      { cumNcp: 3_000_000, cumNpp: 10_000_000 },
    ],
    ['there is no live snapshot yet', 10_000_000, 5_000_000, null],
    [
      'the fire-time snapshot is missing',
      null,
      null,
      { cumNcp: 5_000_000, cumNpp: 10_000_000 },
    ],
    [
      'the live snapshot is corrupt',
      10_000_000,
      5_000_000,
      { cumNcp: Number.NaN, cumNpp: 10_000_000 },
    ],
  ] as const)('returns no badge when %s', (_name, ncp, npp, live) => {
    expect(flowInvertedBadge('C', ncp, npp, live)).toBeNull();
  });
});

describe('computeTapeStats', () => {
  const bar = (overrides: Partial<ContractTapeBar>): ContractTapeBar => ({
    ts: '2026-05-08T14:30:00Z',
    askVol: 0,
    bidVol: 0,
    midVol: 0,
    noSideVol: 0,
    totalVol: 0,
    avgPrice: null,
    highPrice: null,
    lowPrice: null,
    ...overrides,
  });

  it('returns null for an empty series', () => {
    expect(computeTapeStats([])).toBeNull();
  });

  it('sums each side and weights the average fill by volume', () => {
    expect(
      computeTapeStats([
        bar({
          bidVol: 10,
          askVol: 5,
          midVol: 2,
          noSideVol: 1,
          totalVol: 18,
          avgPrice: 1,
        }),
        bar({
          bidVol: 0,
          askVol: 20,
          midVol: 0,
          noSideVol: 0,
          totalVol: 20,
          avgPrice: 2,
        }),
      ]),
    ).toEqual({
      bid: 10,
      ask: 25,
      mid: 2,
      noSide: 1,
      total: 38,
      // (1 * 18 + 2 * 20) / (18 + 20)
      avgFill: 58 / 38,
    });
  });

  it.each([
    ['a null price', bar({ totalVol: 15, avgPrice: null })],
    ['a zero volume', bar({ totalVol: 0, avgPrice: 1.2 })],
    // A zero volume adds nothing either way; these two are the corrupt
    // volumes the `totalVol > 0` check keeps out of the weighted sum.
    ['a NaN volume', bar({ totalVol: Number.NaN, avgPrice: 1.2 })],
    ['a negative volume', bar({ totalVol: -4, avgPrice: 1.2 })],
    ['a NaN price', bar({ totalVol: 15, avgPrice: Number.NaN })],
    [
      'an infinite price',
      bar({ totalVol: 15, avgPrice: Number.POSITIVE_INFINITY }),
    ],
  ])(
    'leaves a row with %s out of the average fill but still sums its sides',
    (_name, unpriced) => {
      const withSides = {
        ...unpriced,
        bidVol: 10,
        askVol: 5,
      };
      const priced = bar({ totalVol: 10, avgPrice: 3, midVol: 10 });
      expect(computeTapeStats([withSides, priced])).toEqual({
        bid: 10,
        ask: 5,
        mid: 10,
        noSide: 0,
        total: 25,
        avgFill: 3,
      });
    },
  );

  it('has no average fill when no row has a usable price', () => {
    expect(
      computeTapeStats([
        bar({ bidVol: 10, askVol: 5, totalVol: 15, avgPrice: null }),
      ]),
    ).toEqual({
      bid: 10,
      ask: 5,
      mid: 0,
      noSide: 0,
      total: 15,
      avgFill: null,
    });
  });
});

describe('holdRemainingMin', () => {
  const ANCHOR = '2026-05-08T14:30:00Z';
  const anchorMs = Date.parse(ANCHOR);
  const minutes = (n: number): number => anchorMs + n * 60_000;

  it.each([
    ['inside the window', 60, 20, 40],
    ['at the anchor', 60, 0, 60],
    ['at the end of the window', 60, 60, 0],
    ['after the window has closed', 60, 90, -30],
  ])('counts down %s', (_name, hold, elapsed, expected) => {
    expect(holdRemainingMin(ANCHOR, hold, minutes(elapsed))).toBe(expected);
  });

  it.each([
    ['null', null],
    // The feeds are z.looseObject and a row can come back from localStorage,
    // so an alert may reach the row with no hold at all.
    ['undefined', undefined],
  ])('returns null when the average hold is %s', (_name, hold) => {
    expect(holdRemainingMin(ANCHOR, hold, minutes(20))).toBeNull();
  });
});
