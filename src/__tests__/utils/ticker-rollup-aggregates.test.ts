import { describe, it, expect } from 'vitest';
import {
  BURST_STORM_BADGE_LABEL,
  BURST_STORM_INTENSITY_THRESHOLDS,
  computeRollupAggregates,
  findEarliestConvictionWindow,
  formatBiasLabel,
  formatFlowLabel,
  formatPremiumAmount,
  formatSpreadDuration,
  formatTideLabel,
  HIGH_CONVICTION_BADGE_LABEL,
  isBurstStorm,
  isHighConviction,
  isStrongConviction,
  STRONG_CONVICTION_BADGE_LABEL,
  STRONG_CONVICTION_MAX_ENTRY,
  STRONG_CONVICTION_PM_START_CT_HOUR,
  type RollupAlertSummary,
} from '../../utils/ticker-rollup-aggregates';

function makeRow(
  overrides: Partial<RollupAlertSummary> = {},
): RollupAlertSummary {
  return {
    optionType: 'C',
    mktTideDiff: 100,
    directionGated: false,
    triggeredAt: '2026-05-15T13:30:00Z',
    strike: 100,
    tickerNetFlowAtFire: null,
    ...overrides,
  };
}

describe('computeRollupAggregates', () => {
  it('returns null bias and unknown tide on empty input', () => {
    const agg = computeRollupAggregates([]);
    expect(agg.bias).toBeNull();
    expect(agg.tide).toEqual({ dir: 'unknown', align: 'unknown' });
    expect(agg.spreadMinutes).toBeNull();
    expect(agg.gatedCount).toBe(0);
    expect(agg.strikeRange).toBeNull();
    expect(agg.totalPremium).toBeNull();
    expect(agg.maxIntensity).toBeNull();
    expect(agg.printCount).toBe(0);
  });

  // Owner decision 2026-12-09 ("exclude multi-leg"): the legs of one
  // multi-leg order are one fire for the conviction tests. The rows carry no
  // order or anchor-print id, so the key is `anchorLegKind === 'multi_leg'`
  // plus the same `triggeredAt`; every other row is a fire of its own.
  describe('printCount', () => {
    const SECOND = '2026-05-15T13:30:00Z';

    it('counts every row once when none is a multi-leg leg', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 100, triggeredAt: SECOND }),
        makeRow({ strike: 105, triggeredAt: SECOND, anchorLegKind: 'single' }),
        makeRow({
          strike: 110,
          triggeredAt: SECOND,
          anchorLegKind: 'stock_tied',
        }),
        makeRow({ strike: 115, triggeredAt: SECOND, anchorLegKind: null }),
      ]);
      expect(agg.printCount).toBe(4);
    });

    it('counts the legs of one multi-leg print (one instant) as one fire', () => {
      const agg = computeRollupAggregates([
        makeRow({
          strike: 100,
          triggeredAt: SECOND,
          anchorLegKind: 'multi_leg',
        }),
        makeRow({
          strike: 105,
          triggeredAt: SECOND,
          anchorLegKind: 'multi_leg',
        }),
        makeRow({
          strike: 110,
          triggeredAt: SECOND,
          anchorLegKind: 'multi_leg',
        }),
      ]);
      expect(agg.printCount).toBe(1);
    });

    it('counts multi-leg prints at different instants as separate fires', () => {
      const agg = computeRollupAggregates([
        makeRow({
          strike: 100,
          triggeredAt: SECOND,
          anchorLegKind: 'multi_leg',
        }),
        makeRow({
          strike: 105,
          triggeredAt: SECOND,
          anchorLegKind: 'multi_leg',
        }),
        makeRow({
          strike: 100,
          triggeredAt: '2026-05-15T13:31:00Z',
          anchorLegKind: 'multi_leg',
        }),
      ]);
      expect(agg.printCount).toBe(2);
    });

    it('keeps the key at the millisecond: two multi-leg rows 1 ms apart are two prints', () => {
      // The key is the exact instant, so legs merge only when their stamps
      // match to the millisecond. A key cut to the second or the minute
      // would merge these.
      const agg = computeRollupAggregates([
        makeRow({
          strike: 100,
          triggeredAt: '2026-05-15T13:30:00.000Z',
          anchorLegKind: 'multi_leg',
        }),
        makeRow({
          strike: 105,
          triggeredAt: '2026-05-15T13:30:00.001Z',
          anchorLegKind: 'multi_leg',
        }),
      ]);
      expect(agg.printCount).toBe(2);
    });

    it('reads the instant, not the text: one second written two ways is one print', () => {
      const agg = computeRollupAggregates([
        makeRow({
          strike: 100,
          triggeredAt: '2026-05-15T13:30:00Z',
          anchorLegKind: 'multi_leg',
        }),
        makeRow({
          strike: 105,
          triggeredAt: '2026-05-15T13:30:00.000Z',
          anchorLegKind: 'multi_leg',
        }),
      ]);
      expect(agg.printCount).toBe(1);
    });

    it('does not fold a single fire into a multi-leg print at the same instant', () => {
      const agg = computeRollupAggregates([
        makeRow({
          strike: 100,
          triggeredAt: SECOND,
          anchorLegKind: 'multi_leg',
        }),
        makeRow({
          strike: 105,
          triggeredAt: SECOND,
          anchorLegKind: 'multi_leg',
        }),
        makeRow({ strike: 110, triggeredAt: SECOND, anchorLegKind: 'single' }),
      ]);
      expect(agg.printCount).toBe(2);
    });

    it('counts a multi-leg row with an unparseable triggeredAt as its own fire', () => {
      const agg = computeRollupAggregates([
        makeRow({ triggeredAt: 'not-a-date', anchorLegKind: 'multi_leg' }),
        makeRow({
          strike: 105,
          triggeredAt: 'not-a-date',
          anchorLegKind: 'multi_leg',
        }),
      ]);
      expect(agg.printCount).toBe(2);
    });
  });

  describe('bias', () => {
    it('all calls → bull', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'C' }),
        makeRow({ optionType: 'C', strike: 105 }),
      ]);
      expect(agg.bias).toBe('bull');
    });

    it('all puts → bear', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'P' }),
        makeRow({ optionType: 'P', strike: 95 }),
      ]);
      expect(agg.bias).toBe('bear');
    });

    it('mixed call+put → mixed', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'C' }),
        makeRow({ optionType: 'P' }),
      ]);
      expect(agg.bias).toBe('mixed');
    });
  });

  describe('tide', () => {
    it('all positive tide + bull → aligned up', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'C', mktTideDiff: 200 }),
        makeRow({ optionType: 'C', mktTideDiff: 50, strike: 105 }),
      ]);
      expect(agg.tide).toEqual({ dir: 'up', align: 'aligned' });
    });

    it('all negative tide + bear → aligned down', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'P', mktTideDiff: -200 }),
        makeRow({ optionType: 'P', mktTideDiff: -50, strike: 95 }),
      ]);
      expect(agg.tide).toEqual({ dir: 'down', align: 'aligned' });
    });

    it('positive tide + bear → counter', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'P', mktTideDiff: 100 }),
        makeRow({ optionType: 'P', mktTideDiff: 200, strike: 95 }),
      ]);
      expect(agg.tide).toEqual({ dir: 'up', align: 'counter' });
    });

    it('mixed tide signs → mixed regardless of bias', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'C', mktTideDiff: 100 }),
        makeRow({ optionType: 'C', mktTideDiff: -200, strike: 105 }),
      ]);
      expect(agg.tide).toEqual({ dir: 'mixed', align: 'mixed' });
    });

    it('mixed bias → tide mixed regardless of sign agreement', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'C', mktTideDiff: 100 }),
        makeRow({ optionType: 'P', mktTideDiff: 200 }),
      ]);
      expect(agg.tide).toEqual({ dir: 'mixed', align: 'mixed' });
    });

    it('all null mktTideDiff → unknown', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'C', mktTideDiff: null }),
        makeRow({ optionType: 'C', mktTideDiff: null, strike: 105 }),
      ]);
      expect(agg.tide).toEqual({ dir: 'unknown', align: 'unknown' });
    });

    it('exact-zero tide values are ignored (neither pos nor neg)', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'C', mktTideDiff: 0 }),
        makeRow({ optionType: 'C', mktTideDiff: 0, strike: 105 }),
      ]);
      // No positive and no negative samples → mixed/unknown territory.
      // Implementation treats this as 'mixed' (pos=0, neg=0, but nonNull>0).
      expect(agg.tide).toEqual({ dir: 'mixed', align: 'mixed' });
    });
  });

  describe('spreadMinutes', () => {
    it('null for single fire', () => {
      const agg = computeRollupAggregates([makeRow()]);
      expect(agg.spreadMinutes).toBeNull();
    });

    // Owner decision 2026-12-09: a cluster that fired in one second is the
    // tightest cluster there is, so its spread is 0, not "no spread to
    // measure". (This test pinned `null` for identical timestamps before.)
    it('0 when all timestamps are identical', () => {
      const agg = computeRollupAggregates([
        makeRow({ triggeredAt: '2026-05-15T13:30:00Z' }),
        makeRow({ triggeredAt: '2026-05-15T13:30:00Z', strike: 105 }),
      ]);
      expect(agg.spreadMinutes).toBe(0);
    });

    it('0 for two fires a few seconds apart (rounds to the nearest minute)', () => {
      const agg = computeRollupAggregates([
        makeRow({ triggeredAt: '2026-05-15T13:30:00Z' }),
        makeRow({ triggeredAt: '2026-05-15T13:30:20Z', strike: 105 }),
      ]);
      expect(agg.spreadMinutes).toBe(0);
    });

    it('0 for a same-second pair beside an unparseable row (two parseable stamps are enough)', () => {
      const agg = computeRollupAggregates([
        makeRow({ triggeredAt: 'not-a-date' }),
        makeRow({ triggeredAt: '2026-05-15T13:30:00Z', strike: 105 }),
        makeRow({ triggeredAt: '2026-05-15T13:30:00Z', strike: 110 }),
      ]);
      expect(agg.spreadMinutes).toBe(0);
    });

    it('null when no two rows have a parseable timestamp', () => {
      const agg = computeRollupAggregates([
        makeRow({ triggeredAt: 'not-a-date' }),
        makeRow({ triggeredAt: '', strike: 105 }),
        makeRow({ triggeredAt: '2026-05-15T13:30:00Z', strike: 110 }),
      ]);
      expect(agg.spreadMinutes).toBeNull();
    });

    it('null for no parseable timestamp at all', () => {
      const agg = computeRollupAggregates([
        makeRow({ triggeredAt: 'not-a-date' }),
        makeRow({ triggeredAt: 'also-bad', strike: 105 }),
      ]);
      expect(agg.spreadMinutes).toBeNull();
    });

    it('rounds difference to nearest minute', () => {
      const agg = computeRollupAggregates([
        makeRow({ triggeredAt: '2026-05-15T13:30:00Z' }),
        makeRow({ triggeredAt: '2026-05-15T13:38:00Z', strike: 105 }),
      ]);
      expect(agg.spreadMinutes).toBe(8);
    });

    it.each([
      ['2026-05-15T13:30:29Z', 0],
      ['2026-05-15T13:30:30Z', 1],
      ['2026-05-15T13:31:29Z', 1],
      ['2026-05-15T13:31:30Z', 2],
    ])(
      'a last fire at %s gives a spread of %i min (nearest minute)',
      (last, minutes) => {
        const agg = computeRollupAggregates([
          makeRow({ triggeredAt: '2026-05-15T13:30:00Z' }),
          makeRow({ triggeredAt: last, strike: 105 }),
        ]);
        expect(agg.spreadMinutes).toBe(minutes);
      },
    );

    it('is the same whichever order the rows arrive in', () => {
      const early = makeRow({ triggeredAt: '2026-05-15T13:30:00Z' });
      const mid = makeRow({
        triggeredAt: '2026-05-15T13:34:00Z',
        strike: 105,
      });
      const late = makeRow({
        triggeredAt: '2026-05-15T13:38:00Z',
        strike: 110,
      });
      expect(computeRollupAggregates([early, mid, late]).spreadMinutes).toBe(8);
      expect(computeRollupAggregates([late, mid, early]).spreadMinutes).toBe(8);
      expect(computeRollupAggregates([mid, late, early]).spreadMinutes).toBe(8);
    });

    it('ignores invalid timestamps', () => {
      const agg = computeRollupAggregates([
        makeRow({ triggeredAt: 'not-a-date' }),
        makeRow({ triggeredAt: '2026-05-15T13:30:00Z', strike: 105 }),
      ]);
      // Only one valid timestamp remains → no spread (a single stamp, not
      // two stamps that agree).
      expect(agg.spreadMinutes).toBeNull();
    });
  });

  describe('gatedCount', () => {
    it('counts directionGated rows', () => {
      const agg = computeRollupAggregates([
        makeRow({ directionGated: true }),
        makeRow({ directionGated: false, strike: 105 }),
        makeRow({ directionGated: true, strike: 110 }),
      ]);
      expect(agg.gatedCount).toBe(2);
    });

    it('returns 0 when none are gated', () => {
      const agg = computeRollupAggregates([
        makeRow({ directionGated: false }),
        makeRow({ directionGated: false, strike: 105 }),
      ]);
      expect(agg.gatedCount).toBe(0);
    });
  });

  describe('maxIntensity', () => {
    it('returns null when no row provides intensity', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 100 }),
        makeRow({ strike: 105 }),
      ]);
      expect(agg.maxIntensity).toBeNull();
    });

    it('returns the max intensity, ignoring null/NaN', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 100, intensity: 14 }),
        makeRow({ strike: 105, intensity: null }),
        makeRow({ strike: 110, intensity: 221 }),
        makeRow({ strike: 115, intensity: Number.NaN }),
        makeRow({ strike: 120, intensity: 37 }),
      ]);
      expect(agg.maxIntensity).toBe(221);
    });

    it('handles negative intensity values (uses max even if negative)', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 100, intensity: -5 }),
        makeRow({ strike: 105, intensity: -10 }),
      ]);
      expect(agg.maxIntensity).toBe(-5);
    });
  });

  describe('totalPremium', () => {
    it('returns null when no row provides premium', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 100 }),
        makeRow({ strike: 105 }),
      ]);
      expect(agg.totalPremium).toBeNull();
    });

    it('sums provided premiums and ignores nulls', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 100, premium: 58_051 }),
        makeRow({ strike: 105, premium: null }),
        makeRow({ strike: 110, premium: 12_000 }),
      ]);
      expect(agg.totalPremium).toBe(70_051);
    });

    it('returns 0 when every contributing row was zero', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 100, premium: 0 }),
        makeRow({ strike: 105, premium: 0 }),
      ]);
      expect(agg.totalPremium).toBe(0);
    });

    it('ignores non-finite premium values', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 100, premium: Number.NaN }),
        makeRow({ strike: 105, premium: 5_000 }),
      ]);
      expect(agg.totalPremium).toBe(5_000);
    });
  });

  describe('strikeRange', () => {
    it('null for a single distinct strike', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 100 }),
        makeRow({ strike: 100 }),
      ]);
      expect(agg.strikeRange).toBeNull();
    });

    it('treats call+put at same strike as one distinct value', () => {
      const agg = computeRollupAggregates([
        makeRow({ optionType: 'C', strike: 100 }),
        makeRow({ optionType: 'P', strike: 100 }),
      ]);
      expect(agg.strikeRange).toBeNull();
    });

    it('returns min/max/spread across distinct strikes', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 68 }),
        makeRow({ strike: 71 }),
      ]);
      expect(agg.strikeRange).toEqual({ min: 68, max: 71, spreadPts: 3 });
    });

    it('handles three or more distinct strikes', () => {
      const agg = computeRollupAggregates([
        makeRow({ strike: 100 }),
        makeRow({ strike: 105 }),
        makeRow({ strike: 110 }),
        makeRow({ strike: 105 }),
      ]);
      expect(agg.strikeRange).toEqual({ min: 100, max: 110, spreadPts: 10 });
    });
  });
});

describe('formatSpreadDuration', () => {
  it('renders minutes when ≤ 60', () => {
    // A same-second cluster has spread 0 (owner decision 2026-12-09).
    expect(formatSpreadDuration(0)).toBe('Δ 0min');
    expect(formatSpreadDuration(8)).toBe('Δ 8min');
    expect(formatSpreadDuration(60)).toBe('Δ 60min');
  });

  it('renders hours with one decimal when > 60', () => {
    expect(formatSpreadDuration(150)).toBe('Δ 2.5h');
    expect(formatSpreadDuration(61)).toBe('Δ 1.0h');
  });
});

describe('isBurstStorm', () => {
  // MSFT 2026-05-15 golden case: 9 SilentBoom alerts, max spikeRatio
  // 221, tide counter, mixed-bias passes — burst-storm catches what
  // conviction rejects.
  it('matches the MSFT 9-alert golden case (count gate)', () => {
    const rows = Array.from({ length: 9 }, (_, i) =>
      makeRow({
        optionType: 'C',
        strike: 430 + i,
        triggeredAt: `2026-05-15T${14 + i}:30:00Z`,
        intensity: i === 5 ? 221 : 14 + i,
        premium: 50_000,
      }),
    );
    const agg = computeRollupAggregates(rows);
    expect(
      isBurstStorm(
        agg,
        rows.length,
        BURST_STORM_INTENSITY_THRESHOLDS.silentBoom,
      ),
    ).toBe(true);
  });

  // NVDA 2026-05-15 golden case: 18 fires, max fireCount 22 — count
  // alone catches it.
  it('matches the NVDA 18-fire golden case (count gate)', () => {
    const rows = Array.from({ length: 18 }, (_, i) =>
      makeRow({
        optionType: 'C',
        strike: 220 + i,
        triggeredAt: `2026-05-15T${13 + (i % 4)}:30:00Z`,
        intensity: i === 0 ? 22 : 1,
      }),
    );
    const agg = computeRollupAggregates(rows);
    expect(
      isBurstStorm(agg, rows.length, BURST_STORM_INTENSITY_THRESHOLDS.lottery),
    ).toBe(true);
  });

  it('fires on max intensity alone even when count and premium are quiet', () => {
    const rows = [
      makeRow({ strike: 100, intensity: 150, premium: 1_000 }),
      makeRow({ strike: 105, intensity: 5, premium: 1_000 }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(
      isBurstStorm(
        agg,
        rows.length,
        BURST_STORM_INTENSITY_THRESHOLDS.silentBoom,
      ),
    ).toBe(true);
  });

  it('fires on aggregate premium alone when count + intensity are quiet', () => {
    const rows = [
      makeRow({ strike: 100, intensity: 1, premium: 300_000 }),
      makeRow({ strike: 105, intensity: 1, premium: 300_000 }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(agg.totalPremium).toBe(600_000);
    expect(
      isBurstStorm(
        agg,
        rows.length,
        BURST_STORM_INTENSITY_THRESHOLDS.silentBoom,
      ),
    ).toBe(true);
  });

  it('rejects quiet tickers below all three thresholds', () => {
    const rows = [
      makeRow({ strike: 100, intensity: 3, premium: 5_000 }),
      makeRow({ strike: 105, intensity: 5, premium: 5_000 }),
      makeRow({ strike: 110, intensity: 7, premium: 5_000 }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(
      isBurstStorm(
        agg,
        rows.length,
        BURST_STORM_INTENSITY_THRESHOLDS.silentBoom,
      ),
    ).toBe(false);
  });

  it('boundary: exactly 8 fires passes the count gate', () => {
    const rows = Array.from({ length: 8 }, (_, i) =>
      makeRow({ strike: 100 + i, intensity: 1 }),
    );
    const agg = computeRollupAggregates(rows);
    expect(
      isBurstStorm(
        agg,
        rows.length,
        BURST_STORM_INTENSITY_THRESHOLDS.silentBoom,
      ),
    ).toBe(true);
  });

  it('boundary: 7 fires below count gate (and other gates quiet) rejects', () => {
    const rows = Array.from({ length: 7 }, (_, i) =>
      makeRow({ strike: 100 + i, intensity: 1, premium: 1_000 }),
    );
    const agg = computeRollupAggregates(rows);
    expect(
      isBurstStorm(
        agg,
        rows.length,
        BURST_STORM_INTENSITY_THRESHOLDS.silentBoom,
      ),
    ).toBe(false);
  });

  it('boundary: exactly ×100 spike passes the intensity gate', () => {
    const rows = [
      makeRow({ strike: 100, intensity: 100, premium: 1_000 }),
      makeRow({ strike: 105, intensity: 5, premium: 1_000 }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(
      isBurstStorm(
        agg,
        rows.length,
        BURST_STORM_INTENSITY_THRESHOLDS.silentBoom,
      ),
    ).toBe(true);
  });

  it('boundary: exactly $500K aggregate premium passes', () => {
    const rows = [
      makeRow({ strike: 100, intensity: 1, premium: 250_000 }),
      makeRow({ strike: 105, intensity: 1, premium: 250_000 }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(
      isBurstStorm(
        agg,
        rows.length,
        BURST_STORM_INTENSITY_THRESHOLDS.silentBoom,
      ),
    ).toBe(true);
  });

  it('exports a label constant for chip rendering', () => {
    expect(BURST_STORM_BADGE_LABEL).toBe('⚡ storm');
  });
});

describe('formatPremiumAmount', () => {
  it('uses K abbreviation between 1K and 1M', () => {
    expect(formatPremiumAmount(58_051)).toBe('$58K');
    expect(formatPremiumAmount(1_000)).toBe('$1K');
    expect(formatPremiumAmount(999_499)).toBe('$999K');
  });

  // The unit, the sign and the zero are read from the figure as it prints
  // (repo-wide call 6): 999,999 rounds to 1000 at whole K, so it prints in
  // M, never "$1000K"; an amount that rounds to $0 has no sign.
  it.each([
    [999_500, '$1.0M'],
    [999_999, '$1.0M'],
    [1_000_000, '$1.0M'],
    [-999_999, '-$1.0M'],
    [999_499, '$999K'],
    [-999_499, '-$999K'],
    [999.5, '$1K'],
    [999.49, '$999'],
    [-999.5, '-$1K'],
    [0.4, '$0'],
    [-0.4, '$0'],
    [-0, '$0'],
    [0.5, '$1'],
    [-0.5, '-$1'],
  ])('prints %f as %s', (dollars, printed) => {
    expect(formatPremiumAmount(dollars)).toBe(printed);
  });

  it('uses M abbreviation at or above 1M with one decimal', () => {
    expect(formatPremiumAmount(1_500_000)).toBe('$1.5M');
    expect(formatPremiumAmount(2_100_000)).toBe('$2.1M');
  });

  it('renders sub-1K values without abbreviation', () => {
    expect(formatPremiumAmount(0)).toBe('$0');
    expect(formatPremiumAmount(420)).toBe('$420');
  });

  it('renders non-finite as $—', () => {
    expect(formatPremiumAmount(Number.NaN)).toBe('$—');
    expect(formatPremiumAmount(Number.POSITIVE_INFINITY)).toBe('$—');
  });

  it('handles negative input with a leading minus', () => {
    expect(formatPremiumAmount(-5_000)).toBe('-$5K');
  });
});

describe('formatBiasLabel', () => {
  it('formats each bias variant', () => {
    expect(formatBiasLabel('bull')).toBe('↑ bull');
    expect(formatBiasLabel('bear')).toBe('↓ bear');
    expect(formatBiasLabel('mixed')).toBe('~ mixed');
  });
});

describe('isHighConviction', () => {
  // XOM golden case from 2026-05-15: 3 fires, all calls, 3 distinct
  // strikes, Δ 7min. Must pass.
  it('matches the XOM golden case', () => {
    const rows = [
      makeRow({
        optionType: 'C',
        strike: 152.5,
        triggeredAt: '2026-05-15T13:39:00Z',
      }),
      makeRow({
        optionType: 'C',
        strike: 155,
        triggeredAt: '2026-05-15T13:33:00Z',
      }),
      makeRow({
        optionType: 'C',
        strike: 150,
        triggeredAt: '2026-05-15T13:32:00Z',
      }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(isHighConviction(agg)).toBe(true);
  });

  // SNDK rejection from 2026-05-15: 5 fires but a 1295P among 4 calls.
  it('rejects the SNDK mixed-bias case', () => {
    const rows = [
      makeRow({
        optionType: 'P',
        strike: 1295,
        triggeredAt: '2026-05-15T13:38:00Z',
      }),
      makeRow({
        optionType: 'C',
        strike: 1320,
        triggeredAt: '2026-05-15T13:35:00Z',
      }),
      makeRow({
        optionType: 'C',
        strike: 1360,
        triggeredAt: '2026-05-15T13:32:00Z',
      }),
      makeRow({
        optionType: 'C',
        strike: 1375,
        triggeredAt: '2026-05-15T13:32:00Z',
      }),
      makeRow({
        optionType: 'C',
        strike: 1330,
        triggeredAt: '2026-05-15T13:32:00Z',
      }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(isHighConviction(agg)).toBe(false);
  });

  // Owner decision 2026-12-09: fires that all land in the same second are the
  // tightest possible cluster, so they count (spread 0 <= 15).
  it('accepts a same-second cluster (spread 0)', () => {
    const rows = [
      makeRow({ strike: 100, triggeredAt: '2026-05-15T13:30:00Z' }),
      makeRow({ strike: 105, triggeredAt: '2026-05-15T13:30:00Z' }),
      makeRow({ strike: 110, triggeredAt: '2026-05-15T13:30:00Z' }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(agg.spreadMinutes).toBe(0);
    expect(isHighConviction(agg)).toBe(true);
  });

  // Owner decision 2026-12-09 ("exclude multi-leg"): the legs of one
  // multi-leg order are ONE fire, so a single 3-leg order cannot earn the
  // badge on its own (3 rows, 2+ strikes, one second: it met every condition
  // once the same-second cluster counted).
  describe('multi-leg orders count as one fire', () => {
    const SECOND = '2026-05-15T13:30:00Z';
    const leg = (strike: number, over: Partial<RollupAlertSummary> = {}) =>
      makeRow({
        strike,
        triggeredAt: SECOND,
        anchorLegKind: 'multi_leg',
        ...over,
      });

    it('rejects one 3-leg multi-leg print on three strikes in one second', () => {
      const agg = computeRollupAggregates([leg(100), leg(105), leg(110)]);
      expect(agg.spreadMinutes).toBe(0);
      expect(agg.strikeRange).not.toBeNull();
      expect(agg.bias).toBe('bull');
      expect(isHighConviction(agg)).toBe(false);
    });

    it('accepts three separate single fires in one second', () => {
      const rows = [100, 105, 110].map((strike) =>
        makeRow({ strike, triggeredAt: SECOND, anchorLegKind: 'single' }),
      );
      expect(isHighConviction(computeRollupAggregates(rows))).toBe(true);
    });

    it('accepts three stock-tied fires in one second (each is its own fire)', () => {
      const rows = [100, 105, 110].map((strike) =>
        makeRow({ strike, triggeredAt: SECOND, anchorLegKind: 'stock_tied' }),
      );
      expect(isHighConviction(computeRollupAggregates(rows))).toBe(true);
    });

    it('accepts two multi-leg prints plus one single fire (three distinct prints)', () => {
      const rows = [
        leg(100),
        leg(105),
        leg(110, { triggeredAt: '2026-05-15T13:32:00Z' }),
        leg(115, { triggeredAt: '2026-05-15T13:32:00Z' }),
        makeRow({
          strike: 120,
          triggeredAt: '2026-05-15T13:34:00Z',
          anchorLegKind: 'single',
        }),
      ];
      const agg = computeRollupAggregates(rows);
      expect(agg.printCount).toBe(3);
      expect(agg.spreadMinutes).toBe(4);
      expect(isHighConviction(agg)).toBe(true);
    });

    it('rejects two 2-leg multi-leg prints (four rows, two fires)', () => {
      const rows = [
        leg(100),
        leg(105),
        leg(110, { triggeredAt: '2026-05-15T13:32:00Z' }),
        leg(115, { triggeredAt: '2026-05-15T13:32:00Z' }),
      ];
      const agg = computeRollupAggregates(rows);
      expect(agg.printCount).toBe(2);
      expect(isHighConviction(agg)).toBe(false);
    });

    it('still needs a spread within 15 minutes for the prints that count', () => {
      const rows = [
        leg(100),
        leg(105),
        leg(110, { triggeredAt: '2026-05-15T13:20:00Z' }),
        makeRow({ strike: 120, triggeredAt: '2026-05-15T13:50:00Z' }),
      ];
      const agg = computeRollupAggregates(rows);
      expect(agg.printCount).toBe(3);
      expect(agg.spreadMinutes).toBe(30);
      expect(isHighConviction(agg)).toBe(false);
    });
  });

  it('rejects a cluster with only one parseable timestamp (no spread to measure)', () => {
    const rows = [
      makeRow({ strike: 100, triggeredAt: '2026-05-15T13:30:00Z' }),
      makeRow({ strike: 105, triggeredAt: 'not-a-date' }),
      makeRow({ strike: 110, triggeredAt: 'also-bad' }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(agg.spreadMinutes).toBeNull();
    expect(isHighConviction(agg)).toBe(false);
  });

  it('rejects fewer than 3 fires', () => {
    const rows = [
      makeRow({ strike: 100, triggeredAt: '2026-05-15T13:30:00Z' }),
      makeRow({ strike: 105, triggeredAt: '2026-05-15T13:32:00Z' }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(isHighConviction(agg)).toBe(false);
  });

  it('rejects fewer than 3 fires even when they share one second', () => {
    const rows = [
      makeRow({ strike: 100, triggeredAt: '2026-05-15T13:30:00Z' }),
      makeRow({ strike: 105, triggeredAt: '2026-05-15T13:30:00Z' }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(agg.spreadMinutes).toBe(0);
    expect(isHighConviction(agg)).toBe(false);
  });

  it('rejects when only one distinct strike', () => {
    const rows = [
      makeRow({ strike: 100, triggeredAt: '2026-05-15T13:30:00Z' }),
      makeRow({ strike: 100, triggeredAt: '2026-05-15T13:32:00Z' }),
      makeRow({ strike: 100, triggeredAt: '2026-05-15T13:34:00Z' }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(isHighConviction(agg)).toBe(false);
  });

  it('rejects when spread exceeds 15 minutes', () => {
    const rows = [
      makeRow({ strike: 100, triggeredAt: '2026-05-15T13:00:00Z' }),
      makeRow({ strike: 105, triggeredAt: '2026-05-15T13:10:00Z' }),
      makeRow({ strike: 110, triggeredAt: '2026-05-15T13:16:00Z' }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(agg.spreadMinutes).toBe(16);
    expect(isHighConviction(agg)).toBe(false);
  });

  it('accepts exactly 15-minute spread (boundary)', () => {
    const rows = [
      makeRow({ strike: 100, triggeredAt: '2026-05-15T13:00:00Z' }),
      makeRow({ strike: 105, triggeredAt: '2026-05-15T13:07:00Z' }),
      makeRow({ strike: 110, triggeredAt: '2026-05-15T13:15:00Z' }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(agg.spreadMinutes).toBe(15);
    expect(isHighConviction(agg)).toBe(true);
  });

  it('accepts a bearish 3-put cluster', () => {
    const rows = [
      makeRow({
        optionType: 'P',
        strike: 100,
        mktTideDiff: -200,
        triggeredAt: '2026-05-15T13:30:00Z',
      }),
      makeRow({
        optionType: 'P',
        strike: 95,
        mktTideDiff: -100,
        triggeredAt: '2026-05-15T13:34:00Z',
      }),
      makeRow({
        optionType: 'P',
        strike: 105,
        mktTideDiff: -50,
        triggeredAt: '2026-05-15T13:38:00Z',
      }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(isHighConviction(agg)).toBe(true);
  });

  it('accepts when tide is counter (alignment is not required)', () => {
    const rows = [
      makeRow({
        optionType: 'C',
        strike: 100,
        mktTideDiff: -200,
        triggeredAt: '2026-05-15T13:30:00Z',
      }),
      makeRow({
        optionType: 'C',
        strike: 105,
        mktTideDiff: -100,
        triggeredAt: '2026-05-15T13:34:00Z',
      }),
      makeRow({
        optionType: 'C',
        strike: 110,
        mktTideDiff: -50,
        triggeredAt: '2026-05-15T13:38:00Z',
      }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(agg.tide).toEqual({ dir: 'down', align: 'counter' });
    expect(isHighConviction(agg)).toBe(true);
  });

  it('accepts when tide is unknown (Phase-4 ramp)', () => {
    const rows = [
      makeRow({
        optionType: 'C',
        strike: 100,
        mktTideDiff: null,
        triggeredAt: '2026-05-15T13:30:00Z',
      }),
      makeRow({
        optionType: 'C',
        strike: 105,
        mktTideDiff: null,
        triggeredAt: '2026-05-15T13:34:00Z',
      }),
      makeRow({
        optionType: 'C',
        strike: 110,
        mktTideDiff: null,
        triggeredAt: '2026-05-15T13:38:00Z',
      }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(agg.tide).toEqual({ dir: 'unknown', align: 'unknown' });
    expect(isHighConviction(agg)).toBe(true);
  });

  it('rejects when the spread is unknown (fewer than two parseable timestamps)', () => {
    // Bias, strike range and fire count all pass; only one timestamp parses,
    // so there is no spread to measure. `null <= 15` is true in JS, so the
    // null check is what rejects it.
    const rows = [
      makeRow({ strike: 100, triggeredAt: '2026-05-15T13:30:00Z' }),
      makeRow({ strike: 105, triggeredAt: 'not-a-date' }),
      makeRow({ strike: 110, triggeredAt: 'also-bad' }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(agg.bias).toBe('bull');
    expect(agg.strikeRange).not.toBeNull();
    expect(agg.spreadMinutes).toBeNull();
    expect(isHighConviction(agg)).toBe(false);
  });

  it('exports a label constant for chip rendering', () => {
    expect(HIGH_CONVICTION_BADGE_LABEL).toBe('✦ conviction');
  });
});

describe('isStrongConviction', () => {
  // A clean ✦ conviction cluster: 3 calls, 3 strikes, within 15 min,
  // all in the AM (13:30Z = 8:30 CT). `over` lets each case set
  // entryPrice / triggeredAt per row.
  function cluster(over: Partial<RollupAlertSummary>[]): RollupAlertSummary[] {
    const base = [
      { strike: 100, triggeredAt: '2026-05-15T13:30:00Z' },
      { strike: 105, triggeredAt: '2026-05-15T13:34:00Z' },
      { strike: 110, triggeredAt: '2026-05-15T13:38:00Z' },
    ];
    return base.map((b, i) =>
      makeRow({ optionType: 'C', entryPrice: 0.5, ...b, ...over[i] }),
    );
  }

  it('accepts a cheap, pre-PM conviction cluster', () => {
    const rows = cluster([
      { entryPrice: 0.3 },
      { entryPrice: 0.45 },
      { entryPrice: 0.2 },
    ]);
    const agg = computeRollupAggregates(rows);
    expect(isHighConviction(agg)).toBe(true);
    expect(isStrongConviction(agg, rows)).toBe(true);
  });

  it('accepts a cheap, pre-PM cluster that fired in one second', () => {
    const sameSecond = '2026-05-15T13:30:00Z';
    const rows = cluster([
      { entryPrice: 0.3, triggeredAt: sameSecond },
      { entryPrice: 0.45, triggeredAt: sameSecond },
      { entryPrice: 0.2, triggeredAt: sameSecond },
    ]);
    const agg = computeRollupAggregates(rows);
    expect(agg.spreadMinutes).toBe(0);
    expect(isHighConviction(agg)).toBe(true);
    expect(isStrongConviction(agg, rows)).toBe(true);
  });

  describe('multi-leg orders count as one fire (owner decision 2026-12-09)', () => {
    const cheap = (over: Partial<RollupAlertSummary>) =>
      makeRow({ optionType: 'C', entryPrice: 0.3, ...over });

    it('rejects one cheap, pre-PM 3-leg multi-leg print', () => {
      const rows = [100, 105, 110].map((strike) =>
        cheap({
          strike,
          triggeredAt: '2026-05-15T13:30:00Z',
          anchorLegKind: 'multi_leg',
        }),
      );
      const agg = computeRollupAggregates(rows);
      expect(isHighConviction(agg)).toBe(false);
      expect(isStrongConviction(agg, rows)).toBe(false);
    });

    it('accepts two cheap multi-leg prints plus one cheap single fire', () => {
      const rows = [
        cheap({
          strike: 100,
          triggeredAt: '2026-05-15T13:30:00Z',
          anchorLegKind: 'multi_leg',
        }),
        cheap({
          strike: 105,
          triggeredAt: '2026-05-15T13:30:00Z',
          anchorLegKind: 'multi_leg',
        }),
        cheap({
          strike: 110,
          triggeredAt: '2026-05-15T13:34:00Z',
          anchorLegKind: 'multi_leg',
        }),
        cheap({
          strike: 115,
          triggeredAt: '2026-05-15T13:38:00Z',
          anchorLegKind: 'single',
        }),
      ];
      const agg = computeRollupAggregates(rows);
      expect(agg.printCount).toBe(3);
      expect(isStrongConviction(agg, rows)).toBe(true);
    });
  });

  it('rejects when the base conviction predicate fails (only 2 fires)', () => {
    const rows = [
      makeRow({
        strike: 100,
        entryPrice: 0.3,
        triggeredAt: '2026-05-15T13:30:00Z',
      }),
      makeRow({
        strike: 105,
        entryPrice: 0.3,
        triggeredAt: '2026-05-15T13:32:00Z',
      }),
    ];
    const agg = computeRollupAggregates(rows);
    expect(isStrongConviction(agg, rows)).toBe(false);
  });

  it('rejects when any fire is above the cheap ceiling', () => {
    const rows = cluster([
      { entryPrice: 0.3 },
      { entryPrice: 1.5 }, // one pricey ticket disqualifies the cluster
      { entryPrice: 0.2 },
    ]);
    const agg = computeRollupAggregates(rows);
    expect(isHighConviction(agg)).toBe(true);
    expect(isStrongConviction(agg, rows)).toBe(false);
  });

  it('rejects when a fire is missing its entry price', () => {
    const rows = cluster([{ entryPrice: 0.3 }, { entryPrice: null }, {}]);
    const agg = computeRollupAggregates(rows);
    expect(isStrongConviction(agg, rows)).toBe(false);
  });

  it('accepts at the cheap-ceiling boundary (entry == $1.00)', () => {
    const rows = cluster([
      { entryPrice: STRONG_CONVICTION_MAX_ENTRY },
      { entryPrice: STRONG_CONVICTION_MAX_ENTRY },
      { entryPrice: STRONG_CONVICTION_MAX_ENTRY },
    ]);
    const agg = computeRollupAggregates(rows);
    expect(isStrongConviction(agg, rows)).toBe(true);
  });

  it('rejects a PM cluster (>= 12:30 CT)', () => {
    // 18:00/18:04/18:08Z = 13:00–13:08 CT — cheap and clean, but PM.
    const rows = cluster([
      { entryPrice: 0.3, triggeredAt: '2026-05-15T18:00:00Z' },
      { entryPrice: 0.3, triggeredAt: '2026-05-15T18:04:00Z' },
      { entryPrice: 0.3, triggeredAt: '2026-05-15T18:08:00Z' },
    ]);
    const agg = computeRollupAggregates(rows);
    expect(isHighConviction(agg)).toBe(true);
    expect(isStrongConviction(agg, rows)).toBe(false);
  });

  it('treats exactly 12:30 CT as PM (excluded)', () => {
    // 17:30Z = 12:30 CT (CDT) — the PM boundary is inclusive.
    const rows = cluster([
      { entryPrice: 0.3, triggeredAt: '2026-05-15T17:30:00Z' },
      { entryPrice: 0.3, triggeredAt: '2026-05-15T17:31:00Z' },
      { entryPrice: 0.3, triggeredAt: '2026-05-15T17:32:00Z' },
    ]);
    const agg = computeRollupAggregates(rows);
    expect(isStrongConviction(agg, rows)).toBe(false);
  });

  it('accepts a cluster ending just before PM (12:29 CT)', () => {
    // 17:21/17:25/17:29Z = 12:21–12:29 CT — all < 12:30, still qualifies.
    const rows = cluster([
      { entryPrice: 0.3, triggeredAt: '2026-05-15T17:21:00Z' },
      { entryPrice: 0.3, triggeredAt: '2026-05-15T17:25:00Z' },
      { entryPrice: 0.3, triggeredAt: '2026-05-15T17:29:00Z' },
    ]);
    const agg = computeRollupAggregates(rows);
    expect(isStrongConviction(agg, rows)).toBe(true);
  });

  it('rejects when a fire has an unparseable triggeredAt, though the base predicate holds', () => {
    // The unparseable stamp is skipped by the spread (the other two are 8 min
    // apart), so the cluster is a conviction cluster; the strong tier is
    // conservative on partial data and fails it at the parse. The second row
    // is cheap and clean on every other check.
    const rows = cluster([
      { entryPrice: 0.3 },
      { triggeredAt: 'not-a-date' },
      {},
    ]);
    const agg = computeRollupAggregates(rows);
    expect(isHighConviction(agg)).toBe(true);
    expect(isStrongConviction(agg, rows)).toBe(false);
  });

  it('exposes the canonical constants and label', () => {
    expect(STRONG_CONVICTION_MAX_ENTRY).toBe(1.0);
    expect(STRONG_CONVICTION_PM_START_CT_HOUR).toBe(12.5);
    expect(STRONG_CONVICTION_BADGE_LABEL).toBe('✦✦ conviction');
  });
});

describe('findEarliestConvictionWindow', () => {
  // Helper to build a clean-bias multi-strike row sequence at the
  // given epoch-ms offsets from a base time.
  const baseMs = Date.parse('2026-05-15T13:30:00Z');
  function rowAt(offsetMin: number, strike: number): RollupAlertSummary {
    return makeRow({
      optionType: 'C',
      strike,
      triggeredAt: new Date(baseMs + offsetMin * 60_000).toISOString(),
    });
  }

  it('returns null when fewer than MIN_FIRES (=3) rows', () => {
    expect(findEarliestConvictionWindow([])).toBeNull();
    expect(findEarliestConvictionWindow([rowAt(0, 100)])).toBeNull();
    expect(
      findEarliestConvictionWindow([rowAt(0, 100), rowAt(1, 101)]),
    ).toBeNull();
  });

  it('returns null when no 15-min window has 3+ qualifying fires', () => {
    // 3 fires but spread over 30 min — no window contains all 3
    const rows = [rowAt(0, 100), rowAt(16, 101), rowAt(30, 102)];
    expect(findEarliestConvictionWindow(rows)).toBeNull();
  });

  it('returns the earliest qualifying window when one exists', () => {
    // First 3 are inside 15 min (qualifies). The 4th is far away and
    // would push the spread past 15 min if the whole set were used,
    // but the earliest 3-fire window still qualifies on its own.
    const rows = [rowAt(0, 100), rowAt(2, 101), rowAt(6, 102), rowAt(40, 103)];
    const result = findEarliestConvictionWindow(rows);
    expect(result?.firstFireMs).toBe(baseMs);
    expect(result?.fireCount).toBe(3);
  });

  it('returns null when the only window has mixed bias', () => {
    const rows = [
      rowAt(0, 100),
      { ...rowAt(2, 101), optionType: 'P' as const },
      rowAt(6, 102),
    ];
    expect(findEarliestConvictionWindow(rows)).toBeNull();
  });

  it('returns null when the only window has a single strike', () => {
    const rows = [rowAt(0, 100), rowAt(2, 100), rowAt(6, 100)];
    expect(findEarliestConvictionWindow(rows)).toBeNull();
  });

  it('finds a window made of fires from one second (spread 0)', () => {
    const rows = [rowAt(0, 100), rowAt(0, 101), rowAt(0, 102)];
    expect(findEarliestConvictionWindow(rows)).toEqual({
      firstFireMs: baseMs,
      fireCount: 3,
    });
  });

  // Owner decision 2026-12-09 ("exclude multi-leg"): the legs of one order are
  // one fire, so the window's fire count is its distinct prints, the number
  // the conviction test reads.
  describe('multi-leg orders count as one fire', () => {
    const leg = (offsetMin: number, strike: number): RollupAlertSummary => ({
      ...rowAt(offsetMin, strike),
      anchorLegKind: 'multi_leg',
    });

    it('finds no window in one 3-leg print', () => {
      expect(
        findEarliestConvictionWindow([leg(0, 100), leg(0, 101), leg(0, 102)]),
      ).toBeNull();
    });

    it('counts two multi-leg prints plus one single fire as a 3-fire window', () => {
      const rows = [
        leg(0, 100),
        leg(0, 101),
        leg(2, 102),
        leg(2, 103),
        rowAt(6, 104),
      ];
      expect(findEarliestConvictionWindow(rows)).toEqual({
        firstFireMs: baseMs,
        fireCount: 3,
      });
    });

    it('skips an early window of too few prints and returns a later one', () => {
      // Minutes 0 to 2: two prints in four rows, not enough. From minute 20
      // there are three prints.
      const rows = [
        leg(0, 100),
        leg(0, 101),
        leg(2, 102),
        leg(2, 103),
        rowAt(20, 104),
        rowAt(22, 105),
        rowAt(24, 106),
      ];
      expect(findEarliestConvictionWindow(rows)).toEqual({
        firstFireMs: baseMs + 20 * 60_000,
        fireCount: 3,
      });
    });
  });

  it('counts a same-second cluster that opens the day inside a longer window', () => {
    // Three fires in one second, then a fourth 10 minutes on: all four sit
    // inside 15 minutes, so the window holds all four.
    const rows = [rowAt(0, 100), rowAt(0, 101), rowAt(0, 102), rowAt(10, 103)];
    expect(findEarliestConvictionWindow(rows)).toEqual({
      firstFireMs: baseMs,
      fireCount: 4,
    });
  });

  it('sorts unsorted input by timestamp before scanning', () => {
    const rows = [rowAt(6, 102), rowAt(0, 100), rowAt(2, 101)];
    const result = findEarliestConvictionWindow(rows);
    expect(result?.firstFireMs).toBe(baseMs);
    expect(result?.fireCount).toBe(3);
  });

  it('drops rows with non-finite triggeredAt', () => {
    const rows = [
      makeRow({ triggeredAt: 'not-a-date' }),
      rowAt(0, 100),
      rowAt(2, 101),
      rowAt(6, 102),
    ];
    const result = findEarliestConvictionWindow(rows);
    expect(result?.firstFireMs).toBe(baseMs);
    expect(result?.fireCount).toBe(3);
  });

  it('returns null when fewer than MIN_FIRES rows have a parseable triggeredAt', () => {
    // Four rows, so the length check passes, but two stamps do not parse.
    const unparseable = [
      makeRow({ triggeredAt: 'not-a-date' }),
      makeRow({ triggeredAt: 'also-bad' }),
    ];
    expect(
      findEarliestConvictionWindow([
        ...unparseable,
        rowAt(0, 100),
        rowAt(2, 101),
      ]),
    ).toBeNull();
    // A third parseable row turns the same input into a window, so it is the
    // dropped rows that left it short.
    expect(
      findEarliestConvictionWindow([
        ...unparseable,
        rowAt(0, 100),
        rowAt(2, 101),
        rowAt(6, 102),
      ]),
    ).toEqual({ firstFireMs: baseMs, fireCount: 3 });
  });

  it('reports the FULL count when the qualifying window spans more than MIN_FIRES', () => {
    // 5 fires inside 12 minutes — fireCount on the window is 5
    const rows = [
      rowAt(0, 100),
      rowAt(2, 101),
      rowAt(5, 102),
      rowAt(8, 103),
      rowAt(12, 104),
    ];
    const result = findEarliestConvictionWindow(rows);
    expect(result?.firstFireMs).toBe(baseMs);
    expect(result?.fireCount).toBe(5);
  });
});

describe('formatTideLabel', () => {
  it('renders unknown as muted dash', () => {
    expect(formatTideLabel({ dir: 'unknown', align: 'unknown' })).toBe(
      'tide —',
    );
  });

  it('renders mixed without arrow', () => {
    expect(formatTideLabel({ dir: 'mixed', align: 'mixed' })).toBe(
      'tide mixed',
    );
  });

  it('renders aligned/counter with arrow', () => {
    expect(formatTideLabel({ dir: 'up', align: 'aligned' })).toBe(
      'tide ↑ aligned',
    );
    expect(formatTideLabel({ dir: 'down', align: 'counter' })).toBe(
      'tide ↓ counter',
    );
  });
});

describe('computeRollupAggregates — flow aggregation', () => {
  it('returns flow: aligned when bull bias and all flows positive', () => {
    const agg = computeRollupAggregates([
      makeRow({ optionType: 'C', tickerNetFlowAtFire: 5_000_000 }),
      makeRow({ optionType: 'C', tickerNetFlowAtFire: 3_000_000 }),
    ]);
    expect(agg.flow).toEqual({ dir: 'up', align: 'aligned' });
  });

  it('returns flow: aligned when bear bias and all flows negative', () => {
    const agg = computeRollupAggregates([
      makeRow({ optionType: 'P', tickerNetFlowAtFire: -5_000_000 }),
      makeRow({ optionType: 'P', tickerNetFlowAtFire: -2_000_000 }),
    ]);
    expect(agg.flow).toEqual({ dir: 'down', align: 'aligned' });
  });

  it('returns flow: counter when bull bias but flows negative', () => {
    const agg = computeRollupAggregates([
      makeRow({ optionType: 'C', tickerNetFlowAtFire: -1_000_000 }),
      makeRow({ optionType: 'C', tickerNetFlowAtFire: -2_000_000 }),
    ]);
    expect(agg.flow).toEqual({ dir: 'down', align: 'counter' });
  });

  it('returns flow: mixed when group has both call and put alerts', () => {
    const agg = computeRollupAggregates([
      makeRow({ optionType: 'C', tickerNetFlowAtFire: 1_000_000 }),
      makeRow({ optionType: 'P', tickerNetFlowAtFire: 1_000_000 }),
    ]);
    expect(agg.flow.dir).toBe('mixed');
    expect(agg.flow.align).toBe('mixed');
  });

  it('returns flow: mixed when single-bias group has split flow signs', () => {
    const agg = computeRollupAggregates([
      makeRow({ optionType: 'C', tickerNetFlowAtFire: 3_000_000 }),
      makeRow({ optionType: 'C', tickerNetFlowAtFire: -2_000_000 }),
    ]);
    expect(agg.flow.dir).toBe('mixed');
  });

  it('returns flow: unknown when every row has null tickerNetFlowAtFire', () => {
    const agg = computeRollupAggregates([
      makeRow({ optionType: 'C', tickerNetFlowAtFire: null }),
      makeRow({ optionType: 'C', tickerNetFlowAtFire: null }),
    ]);
    expect(agg.flow).toEqual({ dir: 'unknown', align: 'unknown' });
  });
});

describe('formatFlowLabel', () => {
  it('renders "flow ↑ aligned"', () => {
    expect(formatFlowLabel({ dir: 'up', align: 'aligned' })).toBe(
      'flow ↑ aligned',
    );
  });

  it('renders "flow ↓ counter"', () => {
    expect(formatFlowLabel({ dir: 'down', align: 'counter' })).toBe(
      'flow ↓ counter',
    );
  });

  it('renders "flow mixed"', () => {
    expect(formatFlowLabel({ dir: 'mixed', align: 'mixed' })).toBe(
      'flow mixed',
    );
  });

  it('renders "flow —" for unknown', () => {
    expect(formatFlowLabel({ dir: 'unknown', align: 'unknown' })).toBe(
      'flow —',
    );
  });
});
