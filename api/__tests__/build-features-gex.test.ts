// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks ─────────────────────────────────────────────────

const mockSql = vi.fn().mockResolvedValue([]);

vi.mock('@neondatabase/serverless', () => ({
  neon: vi.fn(() => mockSql),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Only captureException is spied on; the rest of the Sentry surface stays real.
const mockCaptureException = vi.hoisted(() => vi.fn());
vi.mock('../_lib/sentry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../_lib/sentry.js')>();
  return {
    ...actual,
    Sentry: { ...actual.Sentry, captureException: mockCaptureException },
  };
});

import {
  computeStrikeFeatures,
  engineerGexFeatures,
  engineerStrikeFeatures10ct,
  strikeFeaturesAt10ct,
  strikeSnapshotAt10ct,
} from '../_lib/build-features-gex.js';
import type {
  FeatureRow,
  GreekRow,
  StrikeRow,
} from '../_lib/build-features-types.js';
import logger from '../_lib/logger.js';

// ── Helpers ─────────────────────────────────────────────────

function makeFeatures(overrides: Partial<FeatureRow> = {}): FeatureRow {
  const row: FeatureRow = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) row[k] = v;
  }
  return row;
}

/**
 * Build a strike row at a given strike with specified gamma and charm.
 * Price defaults to '5800' (atm for most tests).
 */
function makeStrike(
  strike: number,
  opts: {
    callGamma?: number;
    putGamma?: number;
    callCharm?: number;
    putCharm?: number;
    price?: number;
  } = {},
): StrikeRow {
  return {
    strike: String(strike),
    price: String(opts.price ?? 5800),
    call_gamma_oi: String(opts.callGamma ?? 0),
    put_gamma_oi: String(opts.putGamma ?? 0),
    call_charm_oi: String(opts.callCharm ?? 0),
    put_charm_oi: String(opts.putCharm ?? 0),
  };
}

describe('engineerGexFeatures', () => {
  const DATE_STR = '2026-03-24';

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  // ── classifyCharmPattern null-check branches ──────────────

  describe('classifyCharmPattern null branches', () => {
    it('does not set charm_pattern when strike_exposures is empty', async () => {
      const features = makeFeatures();

      // Query 1: spot_exposures → empty
      mockSql.mockResolvedValueOnce([]);
      // Query 2: greek_exposure → empty
      mockSql.mockResolvedValueOnce([]);
      // Query 3: strike_exposures (0DTE) → empty
      mockSql.mockResolvedValueOnce([]);
      // Query 4: strike_exposures (all-expiry) → empty
      mockSql.mockResolvedValueOnce([]);

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      // computeStrikeFeatures returns {} for empty strikes
      expect(features.charm_pattern).toBeUndefined();
    });

    it('returns null charm_pattern when fewer than 5 nearby strikes', async () => {
      const features = makeFeatures();

      // Only 3 strikes within +/-50 of ATM (5800)
      const strikes = [
        makeStrike(5790, { callCharm: 100, putCharm: -50 }),
        makeStrike(5800, { callCharm: 200, putCharm: -80 }),
        makeStrike(5810, { callCharm: 150, putCharm: -60 }),
      ];

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(strikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.charm_pattern).toBeNull();
    });
  });

  // ── classifyCharmPattern pattern classifications ──────────

  describe('classifyCharmPattern classifications', () => {
    /**
     * Build 10 strikes around ATM=5800 (+/-50 range)
     * with specified charm patterns.
     */
    function buildCharmStrikes(
      charms: { strike: number; callCharm: number; putCharm: number }[],
    ): StrikeRow[] {
      return charms.map((c) =>
        makeStrike(c.strike, {
          callCharm: c.callCharm,
          putCharm: c.putCharm,
        }),
      );
    }

    it('classifies all_negative when >80% of nearby charm is negative', async () => {
      const features = makeFeatures();

      // 10 strikes, all with net negative charm
      const strikes = buildCharmStrikes([
        { strike: 5760, callCharm: -100, putCharm: -50 },
        { strike: 5770, callCharm: -80, putCharm: -60 },
        { strike: 5780, callCharm: -90, putCharm: -40 },
        { strike: 5790, callCharm: -110, putCharm: -30 },
        { strike: 5800, callCharm: -70, putCharm: -50 },
        { strike: 5810, callCharm: -120, putCharm: -10 },
        { strike: 5820, callCharm: -60, putCharm: -80 },
        { strike: 5830, callCharm: -100, putCharm: -20 },
        { strike: 5840, callCharm: -90, putCharm: -30 },
        { strike: 5850, callCharm: -85, putCharm: -15 },
      ]);

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(strikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.charm_pattern).toBe('all_negative');
    });

    it('classifies all_positive when >80% of nearby charm is positive', async () => {
      const features = makeFeatures();

      const strikes = buildCharmStrikes([
        { strike: 5760, callCharm: 100, putCharm: 50 },
        { strike: 5770, callCharm: 80, putCharm: 60 },
        { strike: 5780, callCharm: 90, putCharm: 40 },
        { strike: 5790, callCharm: 110, putCharm: 30 },
        { strike: 5800, callCharm: 70, putCharm: 50 },
        { strike: 5810, callCharm: 120, putCharm: 10 },
        { strike: 5820, callCharm: 60, putCharm: 80 },
        { strike: 5830, callCharm: 100, putCharm: 20 },
        { strike: 5840, callCharm: 90, putCharm: 30 },
        { strike: 5850, callCharm: 85, putCharm: 15 },
      ]);

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(strikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.charm_pattern).toBe('all_positive');
    });

    it('classifies ccs_confirming when positive charm above ATM dominates', async () => {
      const features = makeFeatures();

      // Above ATM: mostly positive charm (posAbove >> negAbove)
      // Below ATM: negative charm dominates (negBelow >= posBelow)
      const strikes = buildCharmStrikes([
        { strike: 5760, callCharm: -100, putCharm: -50 }, // below, neg
        { strike: 5770, callCharm: -80, putCharm: -60 }, // below, neg
        { strike: 5780, callCharm: -90, putCharm: -40 }, // below, neg
        { strike: 5790, callCharm: -110, putCharm: -30 }, // below, neg
        { strike: 5800, callCharm: 200, putCharm: 100 }, // at/above, pos
        { strike: 5810, callCharm: 250, putCharm: 80 }, // above, pos
        { strike: 5820, callCharm: 300, putCharm: 50 }, // above, pos
        { strike: 5830, callCharm: 180, putCharm: 100 }, // above, pos
        { strike: 5840, callCharm: 200, putCharm: 90 }, // above, pos
        { strike: 5850, callCharm: -5, putCharm: -5 }, // above, neg (1 neg)
      ]);

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(strikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.charm_pattern).toBe('ccs_confirming');
    });

    it('classifies pcs_confirming when positive charm below ATM dominates', async () => {
      const features = makeFeatures();

      // Below ATM: mostly positive charm (posBelow >> negBelow)
      // Above ATM: negative charm dominates (negAbove >= posAbove)
      const strikes = buildCharmStrikes([
        { strike: 5760, callCharm: 200, putCharm: 100 }, // below, pos
        { strike: 5770, callCharm: 250, putCharm: 80 }, // below, pos
        { strike: 5780, callCharm: 300, putCharm: 50 }, // below, pos
        { strike: 5790, callCharm: 180, putCharm: 100 }, // below, pos
        { strike: 5800, callCharm: -100, putCharm: -50 }, // at/above, neg
        { strike: 5810, callCharm: -80, putCharm: -60 }, // above, neg
        { strike: 5820, callCharm: -90, putCharm: -40 }, // above, neg
        { strike: 5830, callCharm: -110, putCharm: -30 }, // above, neg
        { strike: 5840, callCharm: -100, putCharm: -20 }, // above, neg
        { strike: 5850, callCharm: -5, putCharm: -5 }, // above, neg
      ]);

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(strikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.charm_pattern).toBe('pcs_confirming');
    });

    it('classifies mixed when no dominant pattern', async () => {
      const features = makeFeatures();

      // Roughly even split of positive/negative charm above and below
      const strikes = buildCharmStrikes([
        { strike: 5760, callCharm: 100, putCharm: 50 }, // below, pos
        { strike: 5770, callCharm: -80, putCharm: -60 }, // below, neg
        { strike: 5780, callCharm: 90, putCharm: 40 }, // below, pos
        { strike: 5790, callCharm: -110, putCharm: -30 }, // below, neg
        { strike: 5800, callCharm: 70, putCharm: 50 }, // at/above, pos
        { strike: 5810, callCharm: -120, putCharm: -10 }, // above, neg
        { strike: 5820, callCharm: 60, putCharm: 80 }, // above, pos
        { strike: 5830, callCharm: -100, putCharm: -20 }, // above, neg
        { strike: 5840, callCharm: 90, putCharm: 30 }, // above, pos
        { strike: 5850, callCharm: -85, putCharm: -15 }, // above, neg
      ]);

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(strikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.charm_pattern).toBe('mixed');
    });
  });

  // ── computeStrikeFeatures branches ────────────────────────

  describe('computeStrikeFeatures branches', () => {
    it('returns empty features when atmPrice is 0', async () => {
      const features = makeFeatures();

      // Strikes with null price → atmPrice=0 → early return
      const strikes: StrikeRow[] = [
        {
          strike: '5800',
          price: null,
          call_gamma_oi: '100',
          put_gamma_oi: '-50',
          call_charm_oi: '10',
          put_charm_oi: '-5',
        },
      ];

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(strikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      // computeStrikeFeatures returns {} when atmPrice=0
      expect(features.gamma_wall_above_dist).toBeUndefined();
      expect(features.charm_pattern).toBeUndefined();
    });

    it('sets gamma_asymmetry to null when sumPosBelow is 0', async () => {
      const features = makeFeatures();

      // All positive gamma is strictly above ATM (dist > 0).
      // Below and at ATM: negative gamma only → sumPosBelow=0.
      // Note: dist=0 (at ATM) goes to the else branch (sumPosBelow),
      // so the ATM strike must also have negative gamma.
      const strikes = [
        makeStrike(5790, { callGamma: -10, putGamma: -5 }), // below, neg
        makeStrike(5795, { callGamma: -8, putGamma: -3 }), // below, neg
        makeStrike(5800, { callGamma: -5, putGamma: -2 }), // at ATM, neg
        makeStrike(5805, { callGamma: 400, putGamma: 200 }), // above, pos
        makeStrike(5810, { callGamma: 300, putGamma: 100 }), // above, pos
        makeStrike(5815, { callGamma: 200, putGamma: 50 }), // above, pos
        makeStrike(5820, { callGamma: 150, putGamma: 30 }), // above, pos
      ];

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(strikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.gamma_asymmetry).toBeNull();
    });

    it('computes gamma_asymmetry ratio when sumPosBelow > 0', async () => {
      const features = makeFeatures();

      // Positive gamma both above and below ATM.
      // ATM price = num(strikeRows[0]!.price) = 5800.
      // dist = strike - 5800.
      // At dist=0 (strike 5800), positive gamma goes to sumPosBelow (else branch).
      const strikes = [
        makeStrike(5780, { callGamma: 100, putGamma: 50 }), // dist=-20, gamma=150 → sumPosBelow
        makeStrike(5790, { callGamma: 200, putGamma: 100 }), // dist=-10, gamma=300 → sumPosBelow
        makeStrike(5800, { callGamma: 10, putGamma: 5 }), // dist=0, gamma=15 → sumPosBelow
        makeStrike(5810, { callGamma: 300, putGamma: 150 }), // dist=10, gamma=450 → sumPosAbove
        makeStrike(5820, { callGamma: 400, putGamma: 200 }), // dist=20, gamma=600 → sumPosAbove
        makeStrike(5830, { callGamma: 50, putGamma: 25 }), // dist=30, gamma=75 → sumPosAbove
      ];

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(strikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      // sumPosAbove = 450 + 600 + 75 = 1125
      // sumPosBelow = 150 + 300 + 15 = 465
      // gamma_asymmetry = 1125 / 465 ≈ 2.4194
      expect(features.gamma_asymmetry).toBeCloseTo(1125 / 465, 4);
    });

    it('puts both charm max distances at the first strike when every net charm is 0', async () => {
      const features = makeFeatures();

      // Every net charm is 0: the first strike (5800, dist 0) becomes both the
      // max positive and the max negative charm, so both distances are 0.
      const strikes = [
        makeStrike(5800, { callCharm: 0, putCharm: 0 }),
        makeStrike(5810, { callCharm: 0, putCharm: 0 }),
        makeStrike(5820, { callCharm: 0, putCharm: 0 }),
      ];

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(strikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      // 0 > -Infinity, so maxPosCharm becomes 0 (finite) at dist 0; likewise
      // 0 < Infinity for maxNegCharm. Both distances are set, to 0, not null.
      expect(features.charm_max_pos_dist).toBe(0);
      expect(features.charm_max_neg_dist).toBe(0);
    });
  });

  // ── 0DTE vs all-expiry gamma agreement ────────────────────

  describe('gamma 0DTE/all-expiry agreement', () => {
    it('sets gamma_0dte_allexp_agree=true when top walls overlap', async () => {
      const features = makeFeatures();

      // 0DTE strikes with top gamma at 5800
      const zeroDteStrikes = [
        makeStrike(5790, { callGamma: 100, putGamma: 50 }),
        makeStrike(5800, { callGamma: 5000, putGamma: 3000 }),
        makeStrike(5810, { callGamma: 200, putGamma: 100 }),
      ];

      // All-expiry strikes with top gamma also at 5800 (within 10pts)
      const allExpStrikes: StrikeRow[] = [
        {
          strike: '5790',
          price: null,
          call_gamma_oi: '200',
          put_gamma_oi: '100',
          call_charm_oi: null,
          put_charm_oi: null,
        },
        {
          strike: '5805',
          price: null,
          call_gamma_oi: '6000',
          put_gamma_oi: '4000',
          call_charm_oi: null,
          put_charm_oi: null,
        },
        {
          strike: '5820',
          price: null,
          call_gamma_oi: '300',
          put_gamma_oi: '150',
          call_charm_oi: null,
          put_charm_oi: null,
        },
      ];

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(zeroDteStrikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce(allExpStrikes); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.gamma_0dte_allexp_agree).toBe(true);
    });

    it('sets gamma_0dte_allexp_agree=false when top walls are far apart', async () => {
      const features = makeFeatures();

      // 0DTE top gamma at 5800
      const zeroDteStrikes = [
        makeStrike(5790, { callGamma: 100, putGamma: 50 }),
        makeStrike(5800, { callGamma: 5000, putGamma: 3000 }),
        makeStrike(5810, { callGamma: 200, putGamma: 100 }),
      ];

      // All-expiry top gamma at 5900 (far from 5800)
      const allExpStrikes: StrikeRow[] = [
        {
          strike: '5880',
          price: null,
          call_gamma_oi: '100',
          put_gamma_oi: '50',
          call_charm_oi: null,
          put_charm_oi: null,
        },
        {
          strike: '5900',
          price: null,
          call_gamma_oi: '6000',
          put_gamma_oi: '4000',
          call_charm_oi: null,
          put_charm_oi: null,
        },
        {
          strike: '5920',
          price: null,
          call_gamma_oi: '300',
          put_gamma_oi: '150',
          call_charm_oi: null,
          put_charm_oi: null,
        },
      ];

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(zeroDteStrikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce(allExpStrikes); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.gamma_0dte_allexp_agree).toBe(false);
    });

    it('does not set gamma_0dte_allexp_agree when 0DTE strikes are empty', async () => {
      const features = makeFeatures();

      const allExpStrikes: StrikeRow[] = [
        {
          strike: '5800',
          price: null,
          call_gamma_oi: '6000',
          put_gamma_oi: '4000',
          call_charm_oi: null,
          put_charm_oi: null,
        },
      ];

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce([]); // strike_exposures (0DTE) → empty
      mockSql.mockResolvedValueOnce(allExpStrikes); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.gamma_0dte_allexp_agree).toBeUndefined();
    });

    it('does not set gamma_0dte_allexp_agree when all-expiry strikes are empty', async () => {
      const features = makeFeatures();

      const zeroDteStrikes = [
        makeStrike(5800, { callGamma: 5000, putGamma: 3000 }),
      ];

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([]); // greek_exposure
      mockSql.mockResolvedValueOnce(zeroDteStrikes); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry) → empty

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.gamma_0dte_allexp_agree).toBeUndefined();
    });
  });

  // ── Greek exposure aggregate/0DTE branches ────────────────

  describe('greek exposure features', () => {
    it('sets agg_net_gamma when aggregate row exists', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      // greek_exposure with agg row (dte=-1)
      mockSql.mockResolvedValueOnce([
        {
          expiry: '2026-03-24',
          dte: '-1',
          call_gamma: '5000000',
          put_gamma: '-3000000',
          call_charm: '100000',
          put_charm: '-80000',
        },
      ]);
      mockSql.mockResolvedValueOnce([]); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.agg_net_gamma).toBe(2000000); // 5M + (-3M)
    });

    it('sets dte0_net_charm and dte0_charm_pct when 0DTE row exists', async () => {
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      // Both agg and 0DTE greek rows
      mockSql.mockResolvedValueOnce([
        {
          expiry: '2026-03-24',
          dte: '-1',
          call_gamma: '5000000',
          put_gamma: '-3000000',
          call_charm: '100000',
          put_charm: '-80000',
        },
        {
          expiry: '2026-03-24',
          dte: '0',
          call_gamma: null,
          put_gamma: null,
          call_charm: '50000',
          put_charm: '-40000',
        },
      ]);
      mockSql.mockResolvedValueOnce([]); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.dte0_net_charm).toBe(10000); // 50K + (-40K)
      expect(features.dte0_charm_pct).toBeGreaterThan(0);
      expect(features.dte0_charm_pct).toBeLessThanOrEqual(1);
    });

    it('uses ONLY the latest snapshot for charm-% (no append-model inflation)', async () => {
      // greek_exposure now appends one snapshot per cron run. The SQL collapses
      // to MAX(timestamp), so the query returns exactly one row per dte — the
      // latest snapshot. We mock that already-collapsed result (2 dtes) and
      // assert dte0_charm_pct reflects a single snapshot, not a ~13× sum.
      //
      // Latest snapshot: dte=-1 (agg) charm 100K/-80K, dte=0 charm 60K/-40K.
      // |dte0 charm| = |60K - 40K| = 20K
      // total |charm| = |20K| (agg) + |20K| (dte0) = 40K
      // dte0_charm_pct = 20K / 40K = 0.5
      const features = makeFeatures();

      mockSql.mockResolvedValueOnce([]); // spot_exposures
      mockSql.mockResolvedValueOnce([
        {
          expiry: '2026-03-24',
          dte: '-1',
          call_gamma: '5000000',
          put_gamma: '-3000000',
          call_charm: '100000',
          put_charm: '-80000',
        },
        {
          expiry: '2026-03-24',
          dte: '0',
          call_gamma: null,
          put_gamma: null,
          call_charm: '60000',
          put_charm: '-40000',
        },
      ]); // greek_exposure (latest snapshot, already collapsed by MAX(timestamp))
      mockSql.mockResolvedValueOnce([]); // strike_exposures (0DTE)
      mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)

      await engineerGexFeatures(mockSql as never, DATE_STR, features);

      expect(features.dte0_net_charm).toBe(20000); // 60K - 40K, single snapshot
      // If the append model leaked (~13 snapshots summed), totalCharm would
      // balloon and this would collapse toward ~0.077; the collapse keeps 0.5.
      expect(features.dte0_charm_pct).toBe(0.5);
    });
  });
});

// ── The strike ladder as of 10:00 CT ──────────────────────────

/**
 * The instant of a CT wall-clock time, built from the UTC offset of the date
 * (5 hours in CDT, 6 in CST) rather than from the code under test.
 */
function ctInstant(
  dateStr: string,
  utcOffsetHours: number,
  time: string,
): Date {
  const [year = 0, month = 1, day = 1] = dateStr.split('-').map(Number);
  const [hour = 0, minute = 0, second = 0] = time.split(':').map(Number);
  return new Date(
    Date.UTC(year, month - 1, day, hour + utcOffsetHours, minute, second),
  );
}

const TEN_CT_COLUMNS = [
  'charm_max_neg_dist_10ct',
  'charm_max_pos_dist_10ct',
  'charm_pattern_10ct',
  'charm_slope_10ct',
  'gamma_asymmetry_10ct',
  'gamma_wall_above_dist_10ct',
  'gamma_wall_below_dist_10ct',
  'neg_gamma_nearest_dist_10ct',
];

/** The `_10ct` keys of a feature row, sorted. */
function tenCtKeys(features: FeatureRow): string[] {
  return Object.keys(features)
    .filter((key) => key.endsWith('_10ct'))
    .sort();
}

describe('strikeSnapshotAt10ct', () => {
  describe.each([
    { zone: 'CDT', date: '2026-06-15', offset: 5 },
    { zone: 'CST', date: '2026-03-06', offset: 6 },
  ])('on a $zone date ($date)', ({ date, offset }) => {
    const at = (time: string) => ctInstant(date, offset, time);

    it('takes the latest stamp from 08:30 CT up to, not including, 10:00 CT', () => {
      const stamps = [at('08:25'), at('08:30'), at('09:55'), at('10:00:00')];

      expect(strikeSnapshotAt10ct(stamps, date)).toEqual(at('09:55'));
    });

    it('does not take a stamp at exactly 10:00:00, the cut', () => {
      expect(strikeSnapshotAt10ct([at('10:00:00')], date)).toBeNull();
    });

    it('takes a stamp at exactly 08:30:00, the start of the window', () => {
      expect(strikeSnapshotAt10ct([at('08:30:00')], date)).toEqual(at('08:30'));
    });

    it('does not take a stamp before 08:30 CT', () => {
      expect(strikeSnapshotAt10ct([at('08:25')], date)).toBeNull();
    });

    it('takes a stamp one second before the cut', () => {
      expect(strikeSnapshotAt10ct([at('09:59:59')], date)).toEqual(
        at('09:59:59'),
      );
    });

    it('takes the latest whatever the order of the stamps', () => {
      const stamps = [at('09:55'), at('08:30'), at('09:30')];

      expect(strikeSnapshotAt10ct(stamps, date)).toEqual(at('09:55'));
    });

    it('returns null with no stamps', () => {
      expect(strikeSnapshotAt10ct([], date)).toBeNull();
    });

    it('ignores a stamp that is not a time', () => {
      expect(
        strikeSnapshotAt10ct([new Date('not a time'), at('09:00')], date),
      ).toEqual(at('09:00'));
      expect(strikeSnapshotAt10ct([new Date('not a time')], date)).toBeNull();
    });
  });

  it('does not take 09:55 CT of another day', () => {
    const stamps = [ctInstant('2026-06-12', 5, '09:55')];

    expect(strikeSnapshotAt10ct(stamps, '2026-06-15')).toBeNull();
  });

  it('throws, rather than cutting at 1970, for a date with no CT instant', () => {
    expect(() => strikeSnapshotAt10ct([], 'not-a-date')).toThrow(
      'no 08:30 CT instant for not-a-date',
    );
  });
});

/**
 * 11 strikes from 5780 to 5880. Gamma walls at 5790 (4000) and 5830 (5000),
 * charm equal to the strike less 5800. With a spot of 5812, which every row
 * carries as its price, the ladder is, by hand:
 * - wall above 5830: 18 away; wall below 5790: 22 away;
 * - no negative gamma;
 * - asymmetry 5000 / 4000 = 1.25;
 * - charm above (5820-5880: 20..80) averages 50, below (5780-5810: -20, -10,
 *   0, 10) averages -5: slope 55;
 * - the most positive charm, 80 at 5880: 68 away; the most negative, -20 at
 *   5780: -32 away;
 * - nine strikes within 50 points, five positive above and three of four
 *   non-positive below: ccs_confirming.
 */
function ladderRows(spot: number): StrikeRow[] {
  const gamma: Record<number, number> = { 5790: 4000, 5830: 5000 };
  return Array.from({ length: 11 }, (_, i) => {
    const strike = 5780 + i * 10;
    return makeStrike(strike, {
      callGamma: gamma[strike] ?? 0,
      callCharm: strike - 5800,
      price: spot,
    });
  });
}

/** The ladder of `ladderRows(5812)`, by hand, at its `_10ct` names. */
const LADDER_AT_5812 = {
  charm_slope_10ct: 55,
  gamma_wall_above_dist_10ct: 18,
  gamma_wall_below_dist_10ct: 22,
  neg_gamma_nearest_dist_10ct: null,
  gamma_asymmetry_10ct: 1.25,
  charm_max_pos_dist_10ct: 68,
  charm_max_neg_dist_10ct: -32,
  charm_pattern_10ct: 'ccs_confirming',
};

describe('strikeFeaturesAt10ct', () => {
  it('sets the eight ladder values at their _10ct names, measured from the rows spot', () => {
    expect(strikeFeaturesAt10ct(ladderRows(5812), '2026-06-15')).toEqual(
      LADDER_AT_5812,
    );
  });

  it('measures the walls from the spot of the rows it is given', () => {
    // The same strikes with a spot of 5800: the walls are 30 and 10 away.
    const features = strikeFeaturesAt10ct(ladderRows(5800), '2026-06-15');

    expect(features.gamma_wall_above_dist_10ct).toBe(30);
    expect(features.gamma_wall_below_dist_10ct).toBe(10);
  });

  it('copies the eight and nothing else: no _mag value is a key', () => {
    const features = strikeFeaturesAt10ct(ladderRows(5812), '2026-06-15');

    expect(Object.keys(features).sort()).toEqual(TEN_CT_COLUMNS);
    expect(features).not.toHaveProperty('gamma_wall_above_mag_10ct');
    expect(features).not.toHaveProperty('gamma_wall_below_mag_10ct');
    expect(features).not.toHaveProperty('neg_gamma_nearest_mag_10ct');
  });

  it('sets all eight to null for rows with no spot, or no rows', () => {
    const noSpot = ladderRows(5812).map((row) => ({ ...row, price: null }));
    const allNull = Object.fromEntries(TEN_CT_COLUMNS.map((c) => [c, null]));

    expect(strikeFeaturesAt10ct(noSpot, '2026-06-15')).toEqual(allNull);
    expect(strikeFeaturesAt10ct([], '2026-06-15')).toEqual(allNull);
  });

  it.each([
    ['1e17, past the DECIMAL(20,4) range', 1e17, null],
    ['9e15, inside it', 9e15, 9e15],
  ])('fits charm_slope_10ct: %s', (_label, charm, expected) => {
    // Charm of `charm` on the two strikes above the spot and none below: the
    // slope is the above average, `charm`.
    const rows = [5780, 5790, 5810, 5820].map((strike) =>
      makeStrike(strike, { callCharm: strike > 5800 ? charm : 0 }),
    );

    const features = strikeFeaturesAt10ct(rows, '2026-06-16');

    expect(features.charm_slope_10ct).toBe(expected);
  });

  it('logs the charm_slope_10ct that does not fit, with its date', () => {
    const rows = [5790, 5810].map((strike) =>
      makeStrike(strike, { callCharm: strike > 5800 ? 1e17 : 0 }),
    );

    strikeFeaturesAt10ct(rows, '2026-06-17');

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        date: '2026-06-17',
        column: 'charm_slope_10ct',
      }),
      'feature value does not fit its column',
    );
  });
});

describe('computeStrikeFeatures', () => {
  it('is the end-of-day ladder, with its _mag values, from the first row spot', () => {
    const features = computeStrikeFeatures(ladderRows(5812), 5812);

    expect(features).toMatchObject({
      gamma_wall_above_dist: 18,
      gamma_wall_above_mag: 5000,
      gamma_wall_below_dist: 22,
      gamma_wall_below_mag: 4000,
      charm_slope: 55,
      charm_pattern: 'ccs_confirming',
    });
    expect(computeStrikeFeatures([], 5812)).toEqual({});
    expect(computeStrikeFeatures(ladderRows(5812), 0)).toEqual({});
  });
});

describe('engineerStrikeFeatures10ct', () => {
  // A CDT date, so the window is 13:30Z to 15:00Z.
  const DATE = '2026-06-15';
  const STAMPS = {
    early: '2026-06-15T13:25:00.000Z', // 08:25 CT
    open: '2026-06-15T13:30:00.000Z', // 08:30 CT
    late: '2026-06-15T14:55:00.000Z', // 09:55 CT
    cut: '2026-06-15T15:00:00.000Z', // 10:00:00 CT
  };

  /** What the stamps query returns: a Date, as Neon does, or ISO text. */
  const stampRows = (...stamps: (string | Date)[]) =>
    stamps.map((timestamp) => ({ timestamp }));

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('reads the 09:55 snapshot of the four stamps, and sets the ladder from its spot', async () => {
    const features = makeFeatures();
    mockSql.mockResolvedValueOnce(
      stampRows(
        STAMPS.early,
        new Date(STAMPS.open),
        new Date(STAMPS.late),
        STAMPS.cut,
      ),
    );
    mockSql.mockResolvedValueOnce(ladderRows(5812));

    const result = await engineerStrikeFeatures10ct(
      mockSql as never,
      DATE,
      features,
    );

    expect(result).toEqual({ morningReadOk: true });
    expect(mockSql).toHaveBeenCalledTimes(2);
    // The first read is the day's SPX stamps, on its 0DTE expiry (the date
    // bound twice: the day and the expiry).
    const [stampStrings, ...stampValues] = mockSql.mock.calls[0] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const stampSql = stampStrings.join(' ');
    expect(stampSql).toContain('FROM strike_exposures');
    expect(stampSql).toContain("ticker = 'SPX'");
    expect(stampSql).toContain('expiry');
    expect(stampValues).toEqual([DATE, DATE]);
    // The second read is asked for 09:55 CT, on the date, SPX and its 0DTE
    // expiry.
    const [rowStrings, ...rowValues] = mockSql.mock.calls[1] as [
      TemplateStringsArray,
      ...unknown[],
    ];
    const rowSql = rowStrings.join(' ');
    expect(rowSql).toContain('FROM strike_exposures');
    expect(rowSql).toContain("ticker = 'SPX'");
    expect(rowSql).toContain('expiry');
    expect(rowValues).toEqual([DATE, DATE, STAMPS.late]);
    // The wall distances are from the spot of the 09:55 rows.
    expect(features).toEqual(LADDER_AT_5812);
  });

  it('sets nothing, and reads no rows, when no snapshot is from 08:30 to before 10:00 CT', async () => {
    const features = makeFeatures();
    mockSql.mockResolvedValueOnce(stampRows(STAMPS.early, STAMPS.cut));

    const result = await engineerStrikeFeatures10ct(
      mockSql as never,
      DATE,
      features,
    );

    expect(result).toEqual({ morningReadOk: true });
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(features).toEqual({});
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('sets nothing for a day with no stamps', async () => {
    const features = makeFeatures();

    const result = await engineerStrikeFeatures10ct(
      mockSql as never,
      DATE,
      features,
    );

    expect(result).toEqual({ morningReadOk: true });
    expect(features).toEqual({});
  });

  it('is a failed read, with no _10ct key set, when the picked snapshot has no rows', async () => {
    // A stamp the first read just returned has rows: none means the second
    // read missed it (a stamp that does not match to the millisecond, a row
    // deleted between the reads), not a snapshot with no ladder.
    const features = makeFeatures();
    mockSql.mockResolvedValueOnce(stampRows(STAMPS.late));
    mockSql.mockResolvedValueOnce([]);

    const result = await engineerStrikeFeatures10ct(
      mockSql as never,
      DATE,
      features,
    );

    expect(result).toEqual({ morningReadOk: false });
    // No key at all: not the eight nulls of a snapshot with no spot.
    expect(tenCtKeys(features)).toEqual([]);
    expect(features).toEqual({});
    // Sentry has an error that names the date and the stamp, under the group's
    // fingerprint, and the log a warning that names them too.
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [error, options] = mockCaptureException.mock.calls[0] as [
      Error,
      unknown,
    ];
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain(DATE);
    expect(error.message).toContain(STAMPS.late);
    expect(options).toEqual({
      tags: { feature_group: 'strike' },
      fingerprint: ['build-features-10ct-read', 'strike'],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: error, date: DATE }),
      expect.stringContaining(STAMPS.late),
    );
  });

  it('sets the eight to null, and reads ok, when the picked snapshot has rows but no spot', async () => {
    // A data state, not a failed read: the snapshot is there with no price.
    const features = makeFeatures();
    mockSql.mockResolvedValueOnce(stampRows(STAMPS.late));
    mockSql.mockResolvedValueOnce(
      ladderRows(5812).map((row) => ({ ...row, price: null })),
    );

    const result = await engineerStrikeFeatures10ct(
      mockSql as never,
      DATE,
      features,
    );

    expect(result).toEqual({ morningReadOk: true });
    expect(tenCtKeys(features)).toEqual(TEN_CT_COLUMNS);
    expect(Object.values(features).every((v) => v === null)).toBe(true);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('never sets a _mag value: only the eight _10ct keys exist', async () => {
    const features = makeFeatures();
    mockSql.mockResolvedValueOnce(stampRows(STAMPS.late));
    mockSql.mockResolvedValueOnce(ladderRows(5812));

    await engineerStrikeFeatures10ct(mockSql as never, DATE, features);

    expect(tenCtKeys(features)).toEqual(TEN_CT_COLUMNS);
    expect(Object.keys(features).sort()).toEqual(TEN_CT_COLUMNS);
    expect(features).not.toHaveProperty('gamma_wall_above_mag_10ct');
  });

  it('sets no _10ct key, and reports it, when the stamps query rejects', async () => {
    const features = makeFeatures();
    const failure = new Error('strike stamps read failed');
    mockSql.mockRejectedValueOnce(failure);

    const result = await engineerStrikeFeatures10ct(
      mockSql as never,
      DATE,
      features,
    );

    expect(result).toEqual({ morningReadOk: false });
    expect(tenCtKeys(features)).toEqual([]);
    expect(mockSql).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        tags: { feature_group: 'strike' },
        fingerprint: ['build-features-10ct-read', 'strike'],
      }),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: failure, date: DATE }),
      expect.stringContaining('strike'),
    );
  });

  it('sets no _10ct key, and reports it, when the snapshot rows query rejects', async () => {
    const features = makeFeatures();
    const failure = new Error('strike rows read failed');
    mockSql.mockResolvedValueOnce(stampRows(STAMPS.late));
    mockSql.mockRejectedValueOnce(failure);

    const result = await engineerStrikeFeatures10ct(
      mockSql as never,
      DATE,
      features,
    );

    expect(result).toEqual({ morningReadOk: false });
    expect(tenCtKeys(features)).toEqual([]);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        fingerprint: ['build-features-10ct-read', 'strike'],
      }),
    );
  });

  it('fails the date, with no Sentry read error, for a date with no CT instant', async () => {
    const features = makeFeatures();

    await expect(
      engineerStrikeFeatures10ct(mockSql as never, 'not-a-date', features),
    ).rejects.toThrow('no 08:30 CT instant for not-a-date');

    expect(mockCaptureException).not.toHaveBeenCalled();
    expect(tenCtKeys(features)).toEqual([]);
  });
});

describe('engineerGexFeatures: the strike ladder as of 10:00 CT', () => {
  const DATE = '2026-06-15';
  const LATE_STAMP = '2026-06-15T14:55:00.000Z'; // 09:55 CT

  /** One greek_exposure row that sets agg_net_gamma. */
  const GREEK_ROWS = [
    {
      expiry: '1970-01-01',
      dte: '-1',
      call_gamma: '5000000',
      put_gamma: '-3000000',
      call_charm: '1',
      put_charm: '1',
    },
  ];

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  /** The four end-of-day reads, with the end-of-day ladder at a spot of 5800. */
  function queueEndOfDayReads() {
    mockSql.mockResolvedValueOnce([]); // spot_exposures
    mockSql.mockResolvedValueOnce(GREEK_ROWS); // greek_exposure
    mockSql.mockResolvedValueOnce(ladderRows(5800)); // strike_exposures (0DTE)
    mockSql.mockResolvedValueOnce([]); // strike_exposures (all-expiry)
  }

  it('sets the _10ct ladder from the 09:55 snapshot beside the end-of-day one', async () => {
    const features = makeFeatures();
    queueEndOfDayReads();
    mockSql.mockResolvedValueOnce([{ timestamp: LATE_STAMP }]); // stamps
    mockSql.mockResolvedValueOnce(ladderRows(5812)); // the 09:55 rows

    const result = await engineerGexFeatures(mockSql as never, DATE, features);

    expect(result).toEqual({ morningReadOk: true });
    expect(features).toMatchObject(LADDER_AT_5812);
    // The end-of-day columns keep the last snapshot of the day, and its spot.
    expect(features).toMatchObject({
      gamma_wall_above_dist: 30,
      gamma_wall_below_dist: 10,
      gamma_wall_above_mag: 5000,
    });
  });

  it('still sets the end-of-day strike and greek features, and returns morningReadOk false, when the stamps query rejects', async () => {
    const features = makeFeatures();
    queueEndOfDayReads();
    mockSql.mockRejectedValueOnce(new Error('strike stamps read failed'));

    const result = await engineerGexFeatures(mockSql as never, DATE, features);

    // The call resolves, so the date is not failed ...
    expect(result).toEqual({ morningReadOk: false });
    // ... the end-of-day features are all set ...
    expect(features.agg_net_gamma).toBe(2000000);
    expect(features).toMatchObject({
      gamma_wall_above_dist: 30,
      gamma_wall_below_dist: 10,
      charm_pattern: 'ccs_confirming',
    });
    // ... and no _10ct key is.
    expect(tenCtKeys(features)).toEqual([]);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
  });

  it('returns morningReadOk true with no snapshot in the window', async () => {
    const features = makeFeatures();
    queueEndOfDayReads();

    const result = await engineerGexFeatures(mockSql as never, DATE, features);

    expect(result).toEqual({ morningReadOk: true });
    expect(tenCtKeys(features)).toEqual([]);
    expect(features.gamma_wall_above_dist).toBe(30);
  });
});

// ── Sparse inputs: null columns, wall order, unreadable strikes ────────────

/** `rows` with every null gamma and charm column read as '0'. */
function zeroFilled(rows: StrikeRow[]): StrikeRow[] {
  return rows.map((r) => ({
    ...r,
    call_gamma_oi: r.call_gamma_oi ?? '0',
    put_gamma_oi: r.put_gamma_oi ?? '0',
    call_charm_oi: r.call_charm_oi ?? '0',
    put_charm_oi: r.put_charm_oi ?? '0',
  }));
}

/** A strike row with some columns replaced, null included. */
function rawStrike(strike: number, cols: Partial<StrikeRow>): StrikeRow {
  return { ...makeStrike(strike), ...cols };
}

describe('computeStrikeFeatures: sparse input', () => {
  // Twelve zero-gamma strikes far from ATM, so a few 100s stand out as walls:
  // four 100s give mean 25, sigma 43.3, a positive threshold of about 90.
  const FILLER = Array.from({ length: 12 }, (_, i) => makeStrike(5500 + i * 5));

  it('reads a null gamma column as 0 in the asymmetry', () => {
    const rows = [
      rawStrike(5790, { call_gamma_oi: '10', put_gamma_oi: null }),
      rawStrike(5800, { call_gamma_oi: null, put_gamma_oi: '10' }),
      rawStrike(5810, { call_gamma_oi: '30', put_gamma_oi: null }),
      rawStrike(5820, { call_gamma_oi: null, put_gamma_oi: null }),
    ];

    const features = computeStrikeFeatures(rows, 5800);

    // Below (dist <= 0): 10 + 10. Above: 30.
    expect(features.gamma_asymmetry).toBe(1.5);
    expect(features).toEqual(computeStrikeFeatures(zeroFilled(rows), 5800));
  });

  it('reads a null charm column as 0 in the slope, the max distances and the pattern', () => {
    const rows = [
      rawStrike(5780, { call_charm_oi: null, put_charm_oi: '-20' }),
      rawStrike(5790, { call_charm_oi: '30', put_charm_oi: null }),
      rawStrike(5800, { call_charm_oi: null, put_charm_oi: null }),
      rawStrike(5810, { call_charm_oi: '100', put_charm_oi: null }),
      rawStrike(5820, { call_charm_oi: '50', put_charm_oi: '-10' }),
      rawStrike(5830, { call_charm_oi: null, put_charm_oi: '40' }),
    ];

    const features = computeStrikeFeatures(rows, 5800);

    // Net charm by strike: -20, 30, 0, 100, 40, 40. Above ATM averages 60,
    // below averages 5. The max is 100 at +10, the min -20 at -20.
    expect(features).toMatchObject({
      charm_slope: 55,
      charm_max_pos_dist: 10,
      charm_max_neg_dist: -20,
      charm_pattern: 'ccs_confirming',
    });
    expect(features).toEqual(computeStrikeFeatures(zeroFilled(rows), 5800));
  });

  it('skips a strike that is not a number, even with an outlying gamma', () => {
    // 500 among twelve zeros is a wall (threshold about 238) wherever it sits;
    // read as a strike of 0 it would be a wall 5800 below ATM.
    const rows = [
      ...FILLER,
      rawStrike(5800, { strike: 'abc', call_gamma_oi: '500' }),
    ];

    const features = computeStrikeFeatures(rows, 5800);

    expect(features.gamma_wall_above_dist).toBeNull();
    expect(features.gamma_wall_below_dist).toBeNull();
    expect(features.neg_gamma_nearest_dist).toBeNull();
  });

  it('has null charm max distances when no strike is readable', () => {
    const features = computeStrikeFeatures(
      [rawStrike(5800, { strike: 'abc' })],
      5800,
    );

    expect(features.charm_max_pos_dist).toBeNull();
    expect(features.charm_max_neg_dist).toBeNull();
    expect(features.charm_pattern).toBeNull();
  });

  it('returns no features for an empty ladder', () => {
    // It returns before classifyCharmPattern runs; the unreadable-strike case
    // above is the one that reaches the "fewer than 5 nearby strikes" answer.
    expect(computeStrikeFeatures([], 5800)).toEqual({});
  });

  it.each([
    ['nearest above and below first', [5810, 5820], [5790, 5780]],
    ['farthest above and below first', [5820, 5810], [5780, 5790]],
  ])(
    'keeps the nearest gamma wall on each side, %s',
    (_name, aboveOrder, belowOrder) => {
      const walls = [...aboveOrder!, ...belowOrder!].map((s) =>
        makeStrike(s, { callGamma: 100 }),
      );

      const features = computeStrikeFeatures([...FILLER, ...walls], 5800);

      expect(features).toMatchObject({
        gamma_wall_above_dist: 10,
        gamma_wall_above_mag: 100,
        gamma_wall_below_dist: 10,
        gamma_wall_below_mag: 100,
      });
    },
  );

  it.each([
    ['nearest first', [5805, 5785]],
    ['farthest first', [5785, 5805]],
  ])('keeps the nearest negative-gamma strike, %s', (_name, order) => {
    // Two -100s among twelve zeros: mean -14.3, sigma 35, so the negative
    // threshold is about -66.8 and both are below it.
    const negatives = order!.map((s) => makeStrike(s, { callGamma: -100 }));

    const features = computeStrikeFeatures([...FILLER, ...negatives], 5800);

    expect(features.neg_gamma_nearest_dist).toBe(5);
    expect(features.neg_gamma_nearest_mag).toBe(-100);
  });
});

describe('engineerGexFeatures: sparse Greek and strike reads', () => {
  const DATE = '2026-03-24';

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  function greek(dte: string, cols: Partial<GreekRow>): GreekRow {
    return {
      expiry: '2026-03-24',
      dte,
      call_gamma: '0',
      put_gamma: '0',
      call_charm: '0',
      put_charm: '0',
      ...cols,
    };
  }

  /** The four end-of-day reads; the 10:00 CT stamps read resolves `[]`. */
  async function run(reads: {
    greek?: GreekRow[];
    zeroDte?: StrikeRow[];
    allExp?: StrikeRow[];
  }): Promise<FeatureRow> {
    const features = makeFeatures();
    mockSql.mockResolvedValueOnce([]); // spot_exposures
    mockSql.mockResolvedValueOnce(reads.greek ?? []);
    mockSql.mockResolvedValueOnce(reads.zeroDte ?? []);
    mockSql.mockResolvedValueOnce(reads.allExp ?? []);
    await engineerGexFeatures(mockSql as never, DATE, features);
    return features;
  }

  it.each([
    [
      'a null call gamma',
      { call_gamma: null, put_gamma: '-3000000' },
      -3000000,
    ],
    ['a null put gamma', { call_gamma: '5000000', put_gamma: null }, 5000000],
  ])('sums the aggregate gamma with %s', async (_name, cols, expected) => {
    const features = await run({ greek: [greek('-1', cols)] });

    expect(features.agg_net_gamma).toBe(expected);
  });

  it.each([
    ['a null call charm', { call_charm: null, put_charm: '-80000' }, -80000],
    ['a null put charm', { call_charm: '100000', put_charm: null }, 100000],
  ])('sums the 0DTE charm with %s', async (_name, cols, expected) => {
    const features = await run({ greek: [greek('0', cols)] });

    expect(features.dte0_net_charm).toBe(expected);
    // The only row, so it is all of the total.
    expect(features.dte0_charm_pct).toBe(1);
  });

  it('adds nothing to the total charm for a row with null charm columns', async () => {
    const features = await run({
      greek: [
        greek('0', { call_charm: '100000', put_charm: '-80000' }),
        greek('1', { call_charm: null, put_charm: null }),
      ],
    });

    expect(features.dte0_net_charm).toBe(20000);
    expect(features.dte0_charm_pct).toBe(1);
  });

  it('has a null 0DTE charm share when every charm column is null', async () => {
    const features = await run({
      greek: [greek('0', { call_charm: null, put_charm: null })],
    });

    expect(features.dte0_net_charm).toBe(0);
    expect(features.dte0_charm_pct).toBeNull();
  });

  // Four rows each, so the top 3 leave one out. The 0DTE top 3 sit at 5800,
  // 5810 and 5820, each with one gamma column null; 5900 has none at all.
  const ZERO_DTE = [
    rawStrike(5800, { call_gamma_oi: null, put_gamma_oi: '5000' }),
    rawStrike(5810, { call_gamma_oi: '4000', put_gamma_oi: null }),
    rawStrike(5820, { call_gamma_oi: null, put_gamma_oi: '3000' }),
    rawStrike(5900, { call_gamma_oi: null, put_gamma_oi: null }),
  ];

  it('reads null gamma columns as 0 when comparing the top walls (far apart)', async () => {
    // All-expiry top 3 are 5600..5602; the 5805 row has no gamma and is 4th.
    const allExp = [
      rawStrike(5600, { call_gamma_oi: '9000', put_gamma_oi: null }),
      rawStrike(5601, { call_gamma_oi: null, put_gamma_oi: '8000' }),
      rawStrike(5602, { call_gamma_oi: '7000', put_gamma_oi: null }),
      rawStrike(5805, { call_gamma_oi: null, put_gamma_oi: null }),
    ];

    const features = await run({ zeroDte: ZERO_DTE, allExp });

    expect(features.gamma_0dte_allexp_agree).toBe(false);
  });

  it('reads null gamma columns as 0 when comparing the top walls (overlapping)', async () => {
    // 5805 now carries the top all-expiry gamma through one column alone.
    const allExp = [
      rawStrike(5805, { call_gamma_oi: '9500', put_gamma_oi: null }),
      rawStrike(5601, { call_gamma_oi: null, put_gamma_oi: '8000' }),
      rawStrike(5602, { call_gamma_oi: '7000', put_gamma_oi: null }),
      rawStrike(5600, { call_gamma_oi: null, put_gamma_oi: null }),
    ];

    const features = await run({ zeroDte: ZERO_DTE, allExp });

    expect(features.gamma_0dte_allexp_agree).toBe(true);
  });
});

describe('engineerGexFeatures: the GEX checkpoints from spot_exposures', () => {
  const DATE = '2026-03-24';

  /** A spot_exposures row; 2026-03-24 is EDT, so 14:00Z is 10:00 AM ET. */
  const spotRow = (stamp: string, gammaOi: string) => ({
    timestamp: stamp,
    gamma_oi: gammaOi,
    gamma_vol: '1',
    gamma_dir: '2',
    charm_oi: '3',
    price: '5800',
  });

  beforeEach(() => {
    vi.resetAllMocks();
    mockSql.mockResolvedValue([]);
  });

  it('reads T1 to T4 and takes the slope from the T1 and T4 readings', async () => {
    const features = makeFeatures();
    mockSql.mockResolvedValueOnce([
      spotRow('2026-03-24T14:00:00Z', '100'),
      spotRow('2026-03-24T14:30:00Z', '250'),
      spotRow('2026-03-24T15:00:00Z', '400'),
      spotRow('2026-03-24T15:30:00Z', '700'),
    ]);

    await engineerGexFeatures(mockSql as never, DATE, features);

    expect(features).toMatchObject({
      gex_oi_t1: 100,
      gex_oi_t2: 250,
      gex_oi_t3: 400,
      gex_oi_t4: 700,
      gex_oi_slope: 600,
    });
  });

  it('leaves the slope null when the T4 reading is missing', async () => {
    const features = makeFeatures();
    mockSql.mockResolvedValueOnce([
      spotRow('2026-03-24T14:00:00Z', '100'),
      spotRow('2026-03-24T14:30:00Z', '250'),
      spotRow('2026-03-24T15:00:00Z', '400'),
    ]);

    await engineerGexFeatures(mockSql as never, DATE, features);

    expect(features.gex_oi_t3).toBe(400);
    expect(features.gex_oi_t4).toBeNull();
    expect(features.gex_oi_slope).toBeNull();
  });

  it('leaves the slope null when the T1 reading is missing', async () => {
    const features = makeFeatures();
    mockSql.mockResolvedValueOnce([
      spotRow('2026-03-24T14:30:00Z', '250'),
      spotRow('2026-03-24T15:30:00Z', '700'),
    ]);

    await engineerGexFeatures(mockSql as never, DATE, features);

    expect(features.gex_oi_t1).toBeNull();
    expect(features.gex_oi_t4).toBe(700);
    expect(features.gex_oi_slope).toBeNull();
  });
});
