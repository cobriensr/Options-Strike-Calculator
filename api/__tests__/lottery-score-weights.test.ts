// @vitest-environment node

import { describe, expect, it } from 'vitest';
import {
  computeLotteryScore,
  gammaScoreAdjustment,
  lotteryScoreTier,
  LOTTERY_TICKER_WEIGHTS,
  LOTTERY_TIER_THRESHOLDS,
} from '../_lib/lottery-score-weights.js';
import type { LotteryMode, TimeOfDay } from '../_lib/lottery-finder.js';

describe('computeLotteryScore', () => {
  it('returns the maximum score for a top-tier 0DTE call', () => {
    // SNDK (10) + 0DTE (5) + price ≤ $0.50 (5) + AM_open (3) + call (2)
    // Use a tier-1 ticker (weight 10) so this asserts the actual ceiling;
    // USO is tier-2 (weight 7) and would only sum to 22.
    expect(
      computeLotteryScore({
        ticker: 'SNDK',
        mode: 'A_intraday_0DTE',
        entryPrice: 0.4,
        tod: 'AM_open',
        optionType: 'C',
      }),
    ).toBe(25);
  });

  it('respects the price threshold ladder (≤$0.50 wins over ≤$1.00)', () => {
    // SNDK (10) + 0DTE (5) + price ≤ $0.50 (5, NOT 3) + MID (2) + call (2) = 24
    expect(
      computeLotteryScore({
        ticker: 'SNDK',
        mode: 'A_intraday_0DTE',
        entryPrice: 0.5,
        tod: 'MID',
        optionType: 'C',
      }),
    ).toBe(24);
  });

  it('zeroes price weight when entry price exceeds $1.00', () => {
    // SNDK (10) + 0DTE (5) + price > $1.00 (0) + MID (2) + call (2) = 19
    expect(
      computeLotteryScore({
        ticker: 'SNDK',
        mode: 'A_intraday_0DTE',
        entryPrice: 2.5,
        tod: 'MID',
        optionType: 'C',
      }),
    ).toBe(19);
  });

  it('returns 0 for an unweighted ticker / multi-day put / lunch / pricey', () => {
    // unknown ticker (0) + multi-day (0) + price > $1.00 (0) + LUNCH (0) + put (0)
    expect(
      computeLotteryScore({
        ticker: 'AAPL',
        mode: 'B_multi_day_DTE1_3',
        entryPrice: 4.5,
        tod: 'LUNCH',
        optionType: 'P',
      }),
    ).toBe(0);
  });

  // `scripts/backfill-lottery-score.ts` casts DB text columns to these types,
  // so a label the tables do not know must score as no bonus, never NaN.
  it.each([
    [
      'a mode',
      {
        ticker: 'AAPL',
        mode: 'legacy_mode' as LotteryMode,
        entryPrice: 4.5,
        tod: 'LUNCH' as const,
        optionType: 'P' as const,
      },
    ],
    [
      'a time of day',
      {
        ticker: 'AAPL',
        mode: 'B_multi_day_DTE1_3' as const,
        entryPrice: 4.5,
        tod: 'EVENING' as TimeOfDay,
        optionType: 'P' as const,
      },
    ],
  ])('scores an unrecognised %s as 0 (every other bucket is 0)', (_l, args) => {
    expect(computeLotteryScore(args)).toBe(0);
  });

  it('does not give 0DTE credit to OUT_OF_UNIVERSE mode', () => {
    // Use an unweighted ticker so the assertion isolates the mode bucket.
    expect(
      computeLotteryScore({
        ticker: 'AAPL',
        mode: 'OUT_OF_UNIVERSE',
        entryPrice: 0.3,
        tod: 'AM_open',
        optionType: 'C',
      }),
    ).toBe(0 + 0 + 5 + 3 + 2);
  });

  it('has at least one ticker at each weight tier', () => {
    // The shape only. The exact table is frozen (the live Take-It model was
    // trained on it) and takeit-backfill-mapper.test.ts holds every ticker to
    // fixtures/takeit-lottery-score.json. AAPL is not in the table.
    const weights = Object.values(LOTTERY_TICKER_WEIGHTS);
    expect(weights).toContain(10);
    expect(weights).toContain(7);
    expect(weights).toContain(5);
    expect(LOTTERY_TICKER_WEIGHTS.AAPL).toBeUndefined();
  });
});

describe('lotteryScoreTier', () => {
  it('classifies score ≥18 as tier1', () => {
    expect(lotteryScoreTier(LOTTERY_TIER_THRESHOLDS.tier1MinScore)).toBe(
      'tier1',
    );
    expect(lotteryScoreTier(25)).toBe('tier1');
  });

  it('classifies 12 ≤ score < 18 as tier2', () => {
    expect(lotteryScoreTier(LOTTERY_TIER_THRESHOLDS.tier2MinScore)).toBe(
      'tier2',
    );
    expect(lotteryScoreTier(17)).toBe('tier2');
  });

  it('classifies score <12 as tier3', () => {
    expect(lotteryScoreTier(11)).toBe('tier3');
    expect(lotteryScoreTier(0)).toBe('tier3');
  });

  it('treats null score as tier3', () => {
    expect(lotteryScoreTier(null)).toBe('tier3');
  });
});

// ============================================================
// The fire-count score adjustment (−3/−1/0/+1/+2 by chain fire count) is
// gone. Its read-time TS helper was retired in commit 16fd1655, the stored
// column and trigger from migration #167 were dropped by migration #209, and
// the qas no longer depends on fire count (spec
// 2026-11-15-retire-lottery-fire-count-adjustment.md).
// ============================================================

// ============================================================
// gammaScoreAdjustment — outside-the-box winner-feature bonus
// (basis: docs/tmp/gamma-deep-dive-findings-2026-05-17.md)
// ============================================================

describe('gammaScoreAdjustment', () => {
  it('awards +1 for gamma >= 0.025 on a non-excluded ticker', () => {
    expect(gammaScoreAdjustment(0.025, 'TSLA')).toBe(1);
    expect(gammaScoreAdjustment(0.05, 'NVDA')).toBe(1);
    expect(gammaScoreAdjustment(1.2, 'META')).toBe(1);
  });

  it('returns 0 below the 0.025 threshold (even on a non-excluded ticker)', () => {
    expect(gammaScoreAdjustment(0.024, 'TSLA')).toBe(0);
    expect(gammaScoreAdjustment(0.001, 'NVDA')).toBe(0);
  });

  it('returns 0 for SPY regardless of gamma magnitude (signal reverses)', () => {
    expect(gammaScoreAdjustment(0.05, 'SPY')).toBe(0);
    expect(gammaScoreAdjustment(1.0, 'SPY')).toBe(0);
  });

  it('returns 0 for USO regardless of gamma magnitude (signal reverses)', () => {
    expect(gammaScoreAdjustment(0.05, 'USO')).toBe(0);
    expect(gammaScoreAdjustment(0.5, 'USO')).toBe(0);
  });

  it('returns 0 for null gamma (no data — fail-open semantics)', () => {
    expect(gammaScoreAdjustment(null, 'TSLA')).toBe(0);
  });

  it('returns 0 for non-finite gamma (defensive)', () => {
    expect(gammaScoreAdjustment(Number.NaN, 'TSLA')).toBe(0);
    expect(gammaScoreAdjustment(Number.POSITIVE_INFINITY, 'TSLA')).toBe(0);
  });
});
