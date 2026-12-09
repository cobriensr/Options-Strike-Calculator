// @vitest-environment node

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mock DB ──────────────────────────────────────────────────────
const mockSql = vi.fn();

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

import {
  getStrikeExposures,
  getStrikeExposuresByExpiry,
  formatStrikeExposuresForClaude,
  getAllExpiryStrikeExposures,
  formatAllExpiryStrikesForClaude,
  formatGreekFlowForClaude,
  formatZeroGammaForClaude,
  getNetGexHeatmap,
  formatNetGexHeatmapForClaude,
} from '../_lib/db-strike-helpers.js';
import type {
  StrikeExposureRow,
  FlowDataRow,
  NetGexRow,
} from '../_lib/db-strike-helpers.js';
import type { ZeroGammaAnalysis } from '../../src/utils/zero-gamma.js';

// ── Helpers ──────────────────────────────────────────────────────

function makeRow(
  overrides: Partial<StrikeExposureRow> = {},
): StrikeExposureRow {
  return {
    strike: 5800,
    price: 5800,
    timestamp: '2026-03-24T15:00:00Z',
    netGamma: 1000000,
    netCharm: 50000,
    netDelta: 200000,
    callGammaOi: 600000,
    putGammaOi: 400000,
    callCharmOi: 30000,
    putCharmOi: 20000,
    dirGamma: 800000,
    dirCharm: 40000,
    ...overrides,
  };
}

/** Build a raw DB row (snake_case fields as returned by postgres). */
function makeDbRow(overrides: Record<string, unknown> = {}) {
  return {
    strike: 5800,
    price: 5800,
    timestamp: '2026-03-24T15:00:00Z',
    call_gamma_oi: 600000,
    put_gamma_oi: 400000,
    call_gamma_ask: 200000,
    call_gamma_bid: 150000,
    put_gamma_ask: 100000,
    put_gamma_bid: 50000,
    call_charm_oi: 30000,
    put_charm_oi: 20000,
    call_charm_ask: 10000,
    call_charm_bid: 8000,
    put_charm_ask: 6000,
    put_charm_bid: 4000,
    call_delta_oi: 120000,
    put_delta_oi: 80000,
    call_vanna_oi: 15000,
    put_vanna_oi: -10000,
    ...overrides,
  };
}

/**
 * Build a full set of StrikeExposureRow objects spanning 5700-5900.
 * ATM price is 5800. Gamma and charm values vary to exercise formatting logic.
 */
function buildStrikeRows(): StrikeExposureRow[] {
  const strikes = [5700, 5750, 5790, 5795, 5800, 5805, 5810, 5850, 5900];
  return strikes.map((s) => {
    const belowAtm = s < 5800;
    const aboveAtm = s > 5800;
    // Gamma: positive (walls) for round strikes, negative (acceleration) for others
    const netGamma =
      s === 5800
        ? 5_000_000
        : s === 5700
          ? 3_000_000
          : s === 5900
            ? 2_000_000
            : s === 5750
              ? -1_500_000
              : s === 5850
                ? -2_000_000
                : belowAtm
                  ? 500_000
                  : -300_000;
    // Charm: positive below ATM, negative above ATM → CCS-CONFIRMING
    const netCharm = belowAtm ? 80_000 : aboveAtm ? -60_000 : 10_000;
    return makeRow({
      strike: s,
      price: 5800,
      netGamma,
      netCharm,
      netDelta: 200_000,
      callGammaOi: netGamma > 0 ? netGamma * 0.6 : 0,
      putGammaOi: netGamma > 0 ? netGamma * 0.4 : netGamma,
      callCharmOi: netCharm > 0 ? netCharm * 0.6 : 0,
      putCharmOi: netCharm > 0 ? netCharm * 0.4 : netCharm,
      dirGamma: Math.abs(netGamma) * 0.8,
      dirCharm: Math.abs(netCharm) * 0.7,
    });
  });
}

// ── Tests ────────────────────────────────────────────────────────

describe('db-strike-helpers', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // ================================================================
  // getStrikeExposures
  // ================================================================
  describe('getStrikeExposures', () => {
    it('returns empty array when no timestamp found', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: null }]);

      const result = await getStrikeExposures('2026-03-24');

      expect(result).toEqual([]);
      // Only one query (the MAX(timestamp) query), no second query
      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('returns mapped rows with correct calculations when data exists', async () => {
      // First call: latest timestamp
      mockSql.mockResolvedValueOnce([{ latest_ts: '2026-03-24T15:00:00Z' }]);
      // Second call: actual rows
      mockSql.mockResolvedValueOnce([
        makeDbRow({
          strike: 5800,
          price: 5800,
          call_gamma_oi: 600000,
          put_gamma_oi: 400000,
          call_charm_oi: 30000,
          put_charm_oi: 20000,
          call_delta_oi: 120000,
          put_delta_oi: 80000,
          call_gamma_ask: 200000,
          call_gamma_bid: 150000,
          put_gamma_ask: 100000,
          put_gamma_bid: 50000,
          call_charm_ask: 10000,
          call_charm_bid: 8000,
          put_charm_ask: 6000,
          put_charm_bid: 4000,
        }),
      ]);

      const result = await getStrikeExposures('2026-03-24');

      expect(result).toHaveLength(1);
      const row = result[0]!;
      // netGamma = callGammaOi + putGammaOi
      expect(row.netGamma).toBe(600000 + 400000);
      // netCharm = callCharmOi + putCharmOi
      expect(row.netCharm).toBe(30000 + 20000);
      // netDelta = callDeltaOi + putDeltaOi
      expect(row.netDelta).toBe(120000 + 80000);
      // dirGamma = call_gamma_ask + call_gamma_bid + put_gamma_ask + put_gamma_bid
      expect(row.dirGamma).toBe(200000 + 150000 + 100000 + 50000);
      // dirCharm = call_charm_ask + call_charm_bid + put_charm_ask + put_charm_bid
      expect(row.dirCharm).toBe(10000 + 8000 + 6000 + 4000);
      expect(row.strike).toBe(5800);
      expect(row.price).toBe(5800);
      expect(row.timestamp).toBe('2026-03-24T15:00:00Z');
      expect(row.callGammaOi).toBe(600000);
      expect(row.putGammaOi).toBe(400000);
      expect(row.callCharmOi).toBe(30000);
      expect(row.putCharmOi).toBe(20000);
      expect(mockSql).toHaveBeenCalledTimes(2);
    });

    it('uses default ticker SPX when not specified', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: null }]);

      await getStrikeExposures('2026-03-24');

      // The tagged template call includes the date and ticker as parameters.
      // We can inspect the template call args — first call is the MAX query.
      // mockSql is called as a tagged template literal; the second arg should be 'SPX'.
      const callArgs = mockSql.mock.calls[0]!;
      // Tagged template: first arg = string[], rest = interpolated values
      // Interpolated values are date and ticker
      expect(callArgs[1]).toBe('2026-03-24');
      expect(callArgs[2]).toBe('SPX');
    });

    it('passes custom ticker when specified', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: null }]);

      await getStrikeExposures('2026-03-24', 'QQQ');

      const callArgs = mockSql.mock.calls[0]!;
      expect(callArgs[2]).toBe('QQQ');
    });

    it('handles null/undefined DB values gracefully (Number(null) || 0 → 0)', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: '2026-03-24T15:00:00Z' }]);
      mockSql.mockResolvedValueOnce([
        makeDbRow({
          call_gamma_oi: null,
          put_gamma_oi: undefined,
          call_charm_oi: null,
          put_charm_oi: null,
          call_delta_oi: null,
          put_delta_oi: null,
          call_gamma_ask: null,
          call_gamma_bid: null,
          put_gamma_ask: null,
          put_gamma_bid: null,
          call_charm_ask: null,
          call_charm_bid: null,
          put_charm_ask: null,
          put_charm_bid: null,
        }),
      ]);

      const result = await getStrikeExposures('2026-03-24');
      const row = result[0]!;

      expect(row.netGamma).toBe(0);
      expect(row.netCharm).toBe(0);
      expect(row.netDelta).toBe(0);
      expect(row.dirGamma).toBe(0);
      expect(row.dirCharm).toBe(0);
      expect(row.callGammaOi).toBe(0);
      expect(row.putGammaOi).toBe(0);
      expect(row.callCharmOi).toBe(0);
      expect(row.putCharmOi).toBe(0);
    });
  });

  // ================================================================
  // formatStrikeExposuresForClaude
  // ================================================================
  describe('formatStrikeExposuresForClaude', () => {
    it('returns null for empty array', () => {
      expect(formatStrikeExposuresForClaude([])).toBeNull();
    });

    it('returns header with ATM price and time', () => {
      const rows = [makeRow()];
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('SPX 0DTE Per-Strike Greek Profile');
      expect(result).toContain('ATM: 5800');
      // Timestamp is 15:00 UTC = 11:00 AM ET
      expect(result).toMatch(/\d{2}:\d{2}\s*(AM|PM)\s*ET/i);
    });

    it('identifies gamma walls (positive netGamma)', () => {
      const rows = buildStrikeRows();
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('Gamma Walls (positive');
      // 5800 is the largest wall at 5M
      expect(result).toContain('5800');
      // 5700 at 3M is second wall
      expect(result).toContain('5700');
      // 5900 at 2M is third wall
      expect(result).toContain('5900');
    });

    it('identifies acceleration zones (negative netGamma)', () => {
      const rows = buildStrikeRows();
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('Acceleration Zones (negative gamma');
      // 5850 at -2M is the most negative
      expect(result).toContain('5850');
      // 5750 at -1.5M is second most negative
      expect(result).toContain('5750');
    });

    it('identifies charm pattern: CCS-CONFIRMING (positive below, negative above ATM)', () => {
      // buildStrikeRows produces positive charm below ATM, negative above → CCS
      const rows = buildStrikeRows();
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('CCS-CONFIRMING');
    });

    it('identifies charm pattern: PCS-CONFIRMING (negative below, positive above)', () => {
      const rows = buildStrikeRows().map((r) => ({
        ...r,
        netCharm: r.strike < 5800 ? -50000 : r.strike > 5800 ? 70000 : 0,
      }));
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('PCS-CONFIRMING');
    });

    it('identifies charm pattern: ALL-NEGATIVE', () => {
      const rows = buildStrikeRows().map((r) => ({
        ...r,
        netCharm: -40000,
      }));
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('ALL-NEGATIVE');
    });

    it('identifies charm pattern: ALL-POSITIVE', () => {
      const rows = buildStrikeRows().map((r) => ({
        ...r,
        netCharm: 40000,
      }));
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('ALL-POSITIVE');
    });

    it('identifies charm pattern: MIXED (when avgCharmBelow or avgCharmAbove is 0)', () => {
      // Set charm to zero for all strikes outside the ±10 ATM band
      // so that avg below and avg above are both 0
      const rows = buildStrikeRows().map((r) => ({
        ...r,
        netCharm: 0,
      }));
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('MIXED');
    });

    it('shows charm floor and ceiling', () => {
      const rows = buildStrikeRows();
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('Charm Floor:');
      expect(result).toContain('strongest time-based support');
      expect(result).toContain('Charm Ceiling:');
      expect(result).toContain('strongest time-based resistance');
    });

    it('shows strike table with ±100 pts from ATM and ATM marker', () => {
      const rows = buildStrikeRows();
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('Per-Strike Profile (ATM ±100 pts)');
      expect(result).toContain('Strike | Net Gamma');

      // All strikes from 5700 to 5900 are within ±100 of 5800
      for (const s of [5700, 5750, 5790, 5795, 5800, 5805, 5810, 5850, 5900]) {
        expect(result).toContain(s.toString());
      }

      // ATM marker — strike 5800 is exactly ATM (|5800 - 5800| < 3)
      expect(result).toContain('← ATM');
    });

    it('excludes strikes outside ±100 from ATM in strike table', () => {
      const rows = [
        ...buildStrikeRows(),
        makeRow({ strike: 5600, price: 5800, netGamma: 100000 }),
        makeRow({ strike: 6000, price: 5800, netGamma: 100000 }),
      ];
      const result = formatStrikeExposuresForClaude(rows)!;

      // The table section should not include strikes > 100 pts away
      const tableSection = result.split('Per-Strike Profile')[1]!;
      expect(tableSection).not.toContain('5600');
      expect(tableSection).not.toContain('6000');
    });

    // ── fmtStrike (tested indirectly via output) ────────────────

    it('formats values in billions (B)', () => {
      const rows = [
        makeRow({
          strike: 5800,
          netGamma: 2_500_000_000,
          dirGamma: 0,
          netCharm: 0,
          dirCharm: 0,
        }),
      ];
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('+2.5B');
    });

    it('formats values in millions (M)', () => {
      const rows = [
        makeRow({
          strike: 5800,
          netGamma: 3_700_000,
          dirGamma: 0,
          netCharm: 0,
          dirCharm: 0,
        }),
      ];
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('+3.7M');
    });

    it('formats values in thousands (K)', () => {
      const rows = [
        makeRow({
          strike: 5800,
          netGamma: 45_000,
          dirGamma: 0,
          netCharm: 0,
          dirCharm: 0,
        }),
      ];
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('+45.0K');
    });

    it('formats unit values (>= 1, < 1000)', () => {
      const rows = [
        makeRow({
          strike: 5800,
          netGamma: 750,
          dirGamma: 0,
          netCharm: 0,
          dirCharm: 0,
        }),
      ];
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('+750');
    });

    it('formats decimal values (< 1)', () => {
      const rows = [
        makeRow({
          strike: 5800,
          netGamma: 0.42,
          dirGamma: 0,
          netCharm: 0,
          dirCharm: 0,
        }),
      ];
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('+0.42');
    });

    it('formats negative values with minus sign', () => {
      const rows = [
        makeRow({
          strike: 5800,
          netGamma: -1_200_000,
          dirGamma: 0,
          netCharm: 0,
          dirCharm: 0,
        }),
      ];
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('-1.2M');
    });

    it('formats zero as 0', () => {
      const rows = [
        makeRow({
          strike: 5800,
          netGamma: 0,
          dirGamma: 0,
          netCharm: 0,
          dirCharm: 0,
        }),
      ];
      const result = formatStrikeExposuresForClaude(rows)!;

      // The strike table should show "0" for the zero value
      expect(result).toMatch(/\b0\b/);
    });

    it('gamma wall location shows "pts below" or "pts above"', () => {
      const rows = [
        makeRow({
          strike: 5750,
          price: 5800,
          netGamma: 2_000_000,
          netCharm: 10000,
        }),
        makeRow({
          strike: 5850,
          price: 5800,
          netGamma: 1_500_000,
          netCharm: -10000,
        }),
      ];
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('50 pts below');
      expect(result).toContain('50 pts above');
    });

    it('marks gamma walls with "strengthens" or "decays" based on charm sign', () => {
      const rows = [
        makeRow({
          strike: 5750,
          price: 5800,
          netGamma: 2_000_000,
          netCharm: 50000,
        }),
        makeRow({
          strike: 5850,
          price: 5800,
          netGamma: 1_000_000,
          netCharm: -30000,
        }),
      ];
      const result = formatStrikeExposuresForClaude(rows)!;

      expect(result).toContain('strengthens');
      expect(result).toContain('decays');
    });

    // The Gamma Asymmetry line used to end its skewed labels with "Upside is
    // well-defended; downside is exposed." (and the mirror). The 2026-11-27
    // re-check found the "defended side" reading unsupported (p = 0.30; the
    // link to structure errors rested on one wrong day of 21), so the labels
    // now say only where the gamma sits. The percentages are unchanged.
    describe('gamma asymmetry line', () => {
      /** Price 5800: 5850 counts as above (> price + 5), 5750 as below. */
      function asymmetryLine(above: number, below: number): string {
        const out = formatStrikeExposuresForClaude([
          makeRow({ strike: 5850, price: 5800, netGamma: above }),
          makeRow({ strike: 5750, price: 5800, netGamma: below }),
        ])!;
        const line = out
          .split('\n')
          .find((l) => l.includes('Gamma Asymmetry:'));
        expect(line).toBeDefined();
        return line!;
      }

      it.each([
        [
          80,
          20,
          '  Gamma Asymmetry: 80% above / 20% below ATM — SKEWED ABOVE — gamma concentrated above price.',
        ],
        [
          20,
          80,
          '  Gamma Asymmetry: 20% above / 80% below ATM — SKEWED BELOW — gamma concentrated below price.',
        ],
        [
          50,
          50,
          '  Gamma Asymmetry: 50% above / 50% below ATM — BALANCED — roughly equal gamma on both sides.',
        ],
      ])(
        'labels above %s / below %s with where the gamma sits and nothing more',
        (above, below, expected) => {
          expect(asymmetryLine(above, below)).toBe(expected);
        },
      );

      // The cut is strictly above 65%, so exactly 65 is BALANCED.
      it.each([
        [65, 35, 'BALANCED', '65% above / 35% below'],
        [651, 349, 'SKEWED ABOVE', '65% above / 35% below'],
        [35, 65, 'BALANCED', '35% above / 65% below'],
        [349, 651, 'SKEWED BELOW', '35% above / 65% below'],
      ])(
        'weights above %s / below %s read %s at the 65 percent cut',
        (above, below, label, shares) => {
          const line = asymmetryLine(above, below);

          expect(line).toContain(`${shares} ATM — ${label}`);
        },
      );

      it('says nothing about a defended or exposed side, on any label', () => {
        for (const [above, below] of [
          [80, 20],
          [20, 80],
          [50, 50],
        ] as const) {
          const line = asymmetryLine(above, below);
          expect(line).not.toMatch(/defended|exposed/i);
        }
        expect(formatStrikeExposuresForClaude(buildStrikeRows())!).not.toMatch(
          /well-defended|is exposed/,
        );
      });

      it('weighs gamma by magnitude, whichever sign it has', () => {
        const line = asymmetryLine(-80, -20);

        expect(line).toContain('80% above / 20% below ATM — SKEWED ABOVE');
      });

      it('prints no asymmetry line when no gamma sits outside the ATM band', () => {
        // 5803 is within 5 points of price 5800, so neither side counts.
        const out = formatStrikeExposuresForClaude([
          makeRow({ strike: 5803, price: 5800, netGamma: 1_000_000 }),
        ])!;

        expect(out).not.toContain('Gamma Asymmetry:');
      });
    });
  });

  // ================================================================
  // getAllExpiryStrikeExposures
  // ================================================================
  describe('getAllExpiryStrikeExposures', () => {
    it('returns empty array when no timestamp found', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: null }]);

      const result = await getAllExpiryStrikeExposures('2026-03-24');

      expect(result).toEqual([]);
      expect(mockSql).toHaveBeenCalledTimes(1);
    });

    it('returns mapped rows with correct calculations when data exists', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: '2026-03-24T15:00:00Z' }]);
      mockSql.mockResolvedValueOnce([makeDbRow()]);

      const result = await getAllExpiryStrikeExposures('2026-03-24');

      expect(result).toHaveLength(1);
      const row = result[0]!;
      expect(row.netGamma).toBe(600000 + 400000);
      expect(row.netCharm).toBe(30000 + 20000);
      expect(row.netDelta).toBe(120000 + 80000);
      expect(row.dirGamma).toBe(200000 + 150000 + 100000 + 50000);
      expect(row.dirCharm).toBe(10000 + 8000 + 6000 + 4000);
      expect(row.strike).toBe(5800);
      expect(row.price).toBe(5800);
      expect(mockSql).toHaveBeenCalledTimes(2);
    });

    it('uses default ticker SPX', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: null }]);

      await getAllExpiryStrikeExposures('2026-03-24');

      const callArgs = mockSql.mock.calls[0]!;
      expect(callArgs[1]).toBe('2026-03-24');
      expect(callArgs[2]).toBe('SPX');
    });

    it('passes custom ticker when specified', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: null }]);

      await getAllExpiryStrikeExposures('2026-03-24', 'QQQ');

      const callArgs = mockSql.mock.calls[0]!;
      expect(callArgs[2]).toBe('QQQ');
    });

    it('filters by the 1970-01-01 sentinel expiry', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: '2026-03-24T15:00:00Z' }]);
      mockSql.mockResolvedValueOnce([]);

      await getAllExpiryStrikeExposures('2026-03-24');

      // Both queries should include the sentinel value as a parameter
      const firstCallArgs = mockSql.mock.calls[0]!;
      expect(firstCallArgs[3]).toBe('1970-01-01');
      const secondCallArgs = mockSql.mock.calls[1]!;
      expect(secondCallArgs).toEqual(
        expect.arrayContaining([expect.stringContaining('1970-01-01')]),
      );
    });

    it('handles null DB values gracefully', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: '2026-03-24T15:00:00Z' }]);
      mockSql.mockResolvedValueOnce([
        makeDbRow({
          call_gamma_oi: null,
          put_gamma_oi: null,
          call_charm_oi: null,
          put_charm_oi: null,
          call_delta_oi: null,
          put_delta_oi: null,
          call_gamma_ask: null,
          call_gamma_bid: null,
          put_gamma_ask: null,
          put_gamma_bid: null,
          call_charm_ask: null,
          call_charm_bid: null,
          put_charm_ask: null,
          put_charm_bid: null,
        }),
      ]);

      const result = await getAllExpiryStrikeExposures('2026-03-24');
      const row = result[0]!;

      expect(row.netGamma).toBe(0);
      expect(row.netCharm).toBe(0);
      expect(row.netDelta).toBe(0);
      expect(row.dirGamma).toBe(0);
      expect(row.dirCharm).toBe(0);
    });
  });

  // ================================================================
  // formatAllExpiryStrikesForClaude
  // ================================================================
  describe('formatAllExpiryStrikesForClaude', () => {
    it('returns null for empty array', () => {
      expect(formatAllExpiryStrikesForClaude([])).toBeNull();
    });

    it('returns header with ATM price and all-expiry label', () => {
      const rows = [makeRow()];
      const result = formatAllExpiryStrikesForClaude(rows)!;

      expect(result).toContain('SPX All-Expiry Per-Strike Profile');
      expect(result).toContain('ATM: 5800');
      expect(result).toContain('ALL expirations');
      expect(result).toMatch(/\d{2}:\d{2}\s*(AM|PM)\s*ET/i);
    });

    it('identifies multi-day gamma anchors (positive gamma walls)', () => {
      const rows = buildStrikeRows();
      const result = formatAllExpiryStrikesForClaude(rows)!;

      expect(result).toContain('Multi-Day Gamma Anchors');
      expect(result).toContain('5800');
      expect(result).toContain('5700');
    });

    it('shows "pts below" and "pts above" for wall locations', () => {
      const rows = [
        makeRow({
          strike: 5750,
          price: 5800,
          netGamma: 2_000_000,
          netCharm: 10000,
        }),
        makeRow({
          strike: 5850,
          price: 5800,
          netGamma: 1_500_000,
          netCharm: -10000,
        }),
      ];
      const result = formatAllExpiryStrikesForClaude(rows)!;

      expect(result).toContain('50 pts below');
      expect(result).toContain('50 pts above');
    });

    it('marks walls with "strengthens" or "decays" based on charm sign', () => {
      const rows = [
        makeRow({
          strike: 5750,
          price: 5800,
          netGamma: 2_000_000,
          netCharm: 50000,
        }),
        makeRow({
          strike: 5850,
          price: 5800,
          netGamma: 1_000_000,
          netCharm: -30000,
        }),
      ];
      const result = formatAllExpiryStrikesForClaude(rows)!;

      expect(result).toContain('strengthens');
      expect(result).toContain('decays');
    });

    it('identifies all-expiry acceleration zones (negative gamma)', () => {
      const rows = buildStrikeRows();
      const result = formatAllExpiryStrikesForClaude(rows)!;

      expect(result).toContain('All-Expiry Acceleration Zones');
      expect(result).toContain('5850');
      expect(result).toContain('5750');
    });

    // ── 0DTE vs All-Expiry comparison ──────────────────────────

    it('shows comparison section when zeroDteRows provided', () => {
      const allRows = buildStrikeRows();
      const zeroDteRows = buildStrikeRows();
      const result = formatAllExpiryStrikesForClaude(allRows, zeroDteRows)!;

      expect(result).toContain('0DTE vs All-Expiry Comparison');
    });

    it('shows "no major sign divergences" when 0DTE and all-expiry agree', () => {
      const allRows = buildStrikeRows();
      // Same sign gamma for all strikes → no divergence
      const zeroDteRows = buildStrikeRows();
      const result = formatAllExpiryStrikesForClaude(allRows, zeroDteRows)!;

      expect(result).toContain('No major sign divergences');
      expect(result).toContain('gamma structure is consistent');
    });

    it('detects divergence: 0DTE wall but all-expiry danger zone', () => {
      const allRows = [
        makeRow({ strike: 5800, price: 5800, netGamma: -2_000_000 }),
      ];
      const zeroDteRows = [
        makeRow({ strike: 5800, price: 5800, netGamma: 3_000_000 }),
      ];
      const result = formatAllExpiryStrikesForClaude(allRows, zeroDteRows)!;

      expect(result).toContain('0DTE wall but all-expiry danger zone');
      expect(result).toContain('wall may fail');
    });

    it('detects divergence: 0DTE danger zone but all-expiry wall', () => {
      const allRows = [
        makeRow({ strike: 5800, price: 5800, netGamma: 2_000_000 }),
      ];
      const zeroDteRows = [
        makeRow({ strike: 5800, price: 5800, netGamma: -1_500_000 }),
      ];
      const result = formatAllExpiryStrikesForClaude(allRows, zeroDteRows)!;

      expect(result).toContain('0DTE danger zone but all-expiry wall');
      expect(result).toContain('backstop');
    });

    it('limits divergences to 5 entries', () => {
      // Create 7 strikes that all diverge
      const strikes = [5770, 5780, 5790, 5800, 5810, 5820, 5830];
      const allRows = strikes.map((s) =>
        makeRow({ strike: s, price: 5800, netGamma: -500_000 }),
      );
      const zeroDteRows = strikes.map((s) =>
        makeRow({ strike: s, price: 5800, netGamma: 500_000 }),
      );
      const result = formatAllExpiryStrikesForClaude(allRows, zeroDteRows)!;

      const divergenceLines = result
        .split('\n')
        .filter((l) => l.includes('0DTE wall but'));
      expect(divergenceLines.length).toBeLessThanOrEqual(5);
    });

    it('skips comparison for strikes not present in both datasets', () => {
      const allRows = [
        makeRow({ strike: 5800, price: 5800, netGamma: -1_000_000 }),
      ];
      // zeroDteRows has a different strike — no overlap
      const zeroDteRows = [
        makeRow({ strike: 5900, price: 5800, netGamma: 1_000_000 }),
      ];
      const result = formatAllExpiryStrikesForClaude(allRows, zeroDteRows)!;

      // No overlapping strikes → no divergences found → consistent message
      expect(result).toContain('No major sign divergences');
    });

    it('omits comparison section when zeroDteRows is undefined', () => {
      const allRows = buildStrikeRows();
      const result = formatAllExpiryStrikesForClaude(allRows)!;

      expect(result).not.toContain('0DTE vs All-Expiry Comparison');
    });

    it('omits comparison section when zeroDteRows is empty', () => {
      const allRows = buildStrikeRows();
      const result = formatAllExpiryStrikesForClaude(allRows, [])!;

      expect(result).not.toContain('0DTE vs All-Expiry Comparison');
    });
  });

  // ================================================================
  // formatGreekFlowForClaude
  // ================================================================
  describe('formatGreekFlowForClaude', () => {
    function makeFlowRow(overrides: Partial<FlowDataRow> = {}): FlowDataRow {
      return {
        timestamp: '2026-03-24T15:00:00Z',
        ncp: 500000,
        npp: 300000,
        netVolume: 120000,
        // OTM fields default to null (non-greek-flow rows don't have them).
        // Specific OTM tests override these via the overrides arg.
        otmNcp: null,
        otmNpp: null,
        ...overrides,
      };
    }

    it('returns null for empty array', () => {
      expect(formatGreekFlowForClaude([])).toBeNull();
    });

    it('returns header with "0DTE SPX Delta Flow" label', () => {
      const result = formatGreekFlowForClaude([makeFlowRow()])!;

      expect(result).toContain('0DTE SPX Delta Flow');
    });

    it('shows latest values (Total Delta Flow, Directionalized Delta Flow, Volume)', () => {
      const result = formatGreekFlowForClaude([makeFlowRow()])!;

      expect(result).toContain('Total Delta Flow:');
      expect(result).toContain('Directionalized Delta Flow:');
      expect(result).toContain('Volume: 120,000');
    });

    it('shows direction: rising/falling/flat for total delta and dir delta', () => {
      const rows = [
        makeFlowRow({
          timestamp: '2026-03-24T14:00:00Z',
          ncp: 100000,
          npp: 400000,
        }),
        makeFlowRow({
          timestamp: '2026-03-24T15:00:00Z',
          ncp: 500000,
          npp: 200000,
        }),
      ];
      const result = formatGreekFlowForClaude(rows)!;

      expect(result).toContain('rising (bullish delta accumulation)');
      expect(result).toContain('falling (intent-weighted bearish)');
    });

    it('shows direction: flat when latest equals first', () => {
      const rows = [
        makeFlowRow({
          timestamp: '2026-03-24T14:00:00Z',
          ncp: 500000,
          npp: 300000,
        }),
        makeFlowRow({
          timestamp: '2026-03-24T15:00:00Z',
          ncp: 500000,
          npp: 300000,
        }),
      ];
      const result = formatGreekFlowForClaude(rows)!;

      expect(result).toContain('Direction: Total delta flat');
      expect(result).toContain('Dir delta: flat');
    });

    it('detects DIVERGENCE: Total delta positive but directionalized negative', () => {
      const rows = [makeFlowRow({ ncp: 500000, npp: -200000 })];
      const result = formatGreekFlowForClaude(rows)!;

      expect(result).toContain(
        'DIVERGENCE: Total delta positive but directionalized negative',
      );
    });

    it('detects DIVERGENCE: Total delta negative but directionalized positive', () => {
      const rows = [makeFlowRow({ ncp: -500000, npp: 200000 })];
      const result = formatGreekFlowForClaude(rows)!;

      expect(result).toContain(
        'DIVERGENCE: Total delta negative but directionalized positive',
      );
    });

    it('no divergence line when signs agree', () => {
      const rows = [makeFlowRow({ ncp: 500000, npp: 300000 })];
      const result = formatGreekFlowForClaude(rows)!;

      expect(result).not.toContain('DIVERGENCE');
    });

    it('shows recent history section when rows.length > 1', () => {
      const rows = [
        makeFlowRow({ timestamp: '2026-03-24T14:00:00Z' }),
        makeFlowRow({ timestamp: '2026-03-24T15:00:00Z' }),
      ];
      const result = formatGreekFlowForClaude(rows)!;

      expect(result).toContain('Recent History (5-min intervals)');
    });

    it('omits recent history when only 1 row', () => {
      const result = formatGreekFlowForClaude([makeFlowRow()])!;

      expect(result).not.toContain('Recent History');
    });

    it('shows at most 6 recent rows in history', () => {
      const rows = Array.from({ length: 10 }, (_, i) =>
        makeFlowRow({
          timestamp: `2026-03-24T14:${String(i * 5).padStart(2, '0')}:00Z`,
        }),
      );
      const result = formatGreekFlowForClaude(rows)!;

      const historySection = result.split(
        'Recent History (5-min intervals):',
      )[1]!;
      const historyLines = historySection
        .split('\n')
        .filter((l) => l.includes('ET —'));
      expect(historyLines).toHaveLength(6);
    });

    it('handles null netVolume (shows N/A)', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({ netVolume: null }),
      ])!;

      expect(result).toContain('Volume: N/A');
    });

    it('formatDeltaVal formats millions (output contains "+X.XM")', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({ ncp: 2_500_000 }),
      ])!;

      expect(result).toContain('+2.5M');
    });

    it('formatDeltaVal formats thousands (output contains "+X.XK")', () => {
      const result = formatGreekFlowForClaude([makeFlowRow({ ncp: 45_000 })])!;

      expect(result).toContain('+45.0K');
    });

    it('formatDeltaVal formats zero as "0"', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({ ncp: 0, npp: 0 }),
      ])!;

      expect(result).toMatch(/Total Delta Flow: 0/);
    });

    it('formatDeltaVal formats small values', () => {
      const result = formatGreekFlowForClaude([makeFlowRow({ ncp: 750 })])!;

      expect(result).toContain('+750');
    });

    it('formatDeltaVal formats negative values', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({ ncp: -1_200_000 }),
      ])!;

      expect(result).toContain('-1.2M');
    });

    // ── OTM display + divergence (ENH-FIX-001) ─────────────────

    it('omits OTM lines when otmNcp is null (backward compatibility)', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({ ncp: 1_000_000, npp: 500_000 }),
      ])!;

      expect(result).not.toContain('OTM Total Delta Flow');
      expect(result).not.toContain('OTM Directionalized Delta Flow');
      expect(result).not.toContain('OTM DIVERGENCE');
      expect(result).not.toContain('OTM-DOMINANT');
      expect(result).not.toContain('ATM-DOMINANT');
    });

    it('shows OTM values in Latest block when present', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          ncp: 5_000_000,
          npp: -3_000_000,
          otmNcp: 2_500_000,
          otmNpp: -1_800_000,
        }),
      ])!;

      expect(result).toContain('OTM Total Delta Flow: +2.5M');
      expect(result).toContain('OTM Directionalized Delta Flow: -1.8M');
    });

    it('flags OTM DIVERGENCE when total is positive but OTM is negative', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          ncp: 5_000_000, // total bullish
          npp: 4_000_000,
          otmNcp: -2_000_000, // but OTM bearish
          otmNpp: -1_500_000,
        }),
      ])!;

      expect(result).toContain('OTM DIVERGENCE');
      expect(result).toContain('Trust OTM for directional conviction');
    });

    it('flags OTM DIVERGENCE when total is negative but OTM is positive', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          ncp: -5_000_000, // total bearish
          npp: -4_000_000,
          otmNcp: 2_000_000, // but OTM bullish
          otmNpp: 1_500_000,
        }),
      ])!;

      expect(result).toContain('OTM DIVERGENCE');
    });

    it('flags OTM-DOMINANT when OTM share exceeds 70% (same-direction conviction)', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          ncp: 1_000_000,
          npp: 800_000,
          otmNcp: 800_000, // 80% of total
          otmNpp: 650_000,
        }),
      ])!;

      expect(result).toContain('OTM-DOMINANT');
      expect(result).not.toContain('OTM DIVERGENCE');
      expect(result).not.toContain('ATM-DOMINANT');
    });

    it('flags ATM-DOMINANT when OTM share is below 30% (hedging dilution)', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          ncp: 1_000_000,
          npp: 800_000,
          otmNcp: 200_000, // 20% of total
          otmNpp: 150_000,
        }),
      ])!;

      expect(result).toContain('ATM-DOMINANT');
      expect(result).not.toContain('OTM-DOMINANT');
      expect(result).not.toContain('OTM DIVERGENCE');
    });

    it('emits neither dominance label when OTM share is between 30% and 70%', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          ncp: 1_000_000,
          npp: 800_000,
          otmNcp: 500_000, // 50% of total
          otmNpp: 400_000,
        }),
      ])!;

      expect(result).not.toContain('OTM-DOMINANT');
      expect(result).not.toContain('ATM-DOMINANT');
      expect(result).not.toContain('OTM DIVERGENCE');
    });

    it('flags OTM EXCEEDS TOTAL when total ncp is zero but OTM has magnitude', () => {
      // Pure cancellation case: ATM hedging exactly offsets OTM directional.
      // The aggregate looks like "nothing happening" but OTM carries the signal.
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          ncp: 0,
          npp: 0,
          otmNcp: 500_000,
          otmNpp: 300_000,
        }),
      ])!;

      expect(result).toContain('OTM EXCEEDS TOTAL');
      expect(result).not.toContain('OTM-DOMINANT');
      expect(result).not.toContain('ATM-DOMINANT');
    });

    it('flags OTM EXCEEDS TOTAL when |otmNcp| > |ncp| with same sign (ATM cancellation)', () => {
      // ATM hedging is partially offsetting OTM conviction. A naive
      // "OTM share" ratio would report >70% (e.g., 300%) which is
      // factually wrong. The OTM EXCEEDS TOTAL branch catches this.
      // Reproducer for the bug the code-reviewer flagged.
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          ncp: 1_000_000, // total bullish but small
          npp: 800_000,
          otmNcp: 3_000_000, // OTM bullish and 3x bigger — ATM contributed -2M
          otmNpp: 2_500_000,
        }),
      ])!;

      expect(result).toContain('OTM EXCEEDS TOTAL');
      // Must NOT emit the misleading "Over 70%" label for this case.
      expect(result).not.toContain('OTM-DOMINANT');
      expect(result).not.toContain('ATM-DOMINANT');
      expect(result).not.toContain('OTM DIVERGENCE');
    });

    it('flags OTM EXCEEDS TOTAL for bearish cancellation (|otmNcp| > |ncp|, both negative)', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          ncp: -1_000_000,
          npp: -800_000,
          otmNcp: -3_000_000, // OTM bearish and bigger — ATM contributed +2M
          otmNpp: -2_500_000,
        }),
      ])!;

      expect(result).toContain('OTM EXCEEDS TOTAL');
      expect(result).not.toContain('OTM-DOMINANT');
      expect(result).not.toContain('OTM DIVERGENCE');
    });

    it('emits no labels when both total and OTM are below the noise floor', () => {
      // Both values under NEAR_ZERO_DELTA ($100K) — nothing meaningful
      // happening, the whole interpretation block should be skipped.
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          ncp: 50_000,
          npp: 30_000,
          otmNcp: 20_000,
          otmNpp: 10_000,
        }),
      ])!;

      expect(result).not.toContain('OTM-DOMINANT');
      expect(result).not.toContain('ATM-DOMINANT');
      expect(result).not.toContain('OTM DIVERGENCE');
      expect(result).not.toContain('OTM EXCEEDS TOTAL');
    });

    it('includes OTM segment in time series rows when otmNcp is present', () => {
      const result = formatGreekFlowForClaude([
        makeFlowRow({
          timestamp: '2026-03-24T14:30:00Z',
          ncp: 1_000_000,
          otmNcp: 600_000,
        }),
        makeFlowRow({
          timestamp: '2026-03-24T14:35:00Z',
          ncp: 1_500_000,
          otmNcp: 900_000,
        }),
      ])!;

      // Time series rows should include the OTM segment
      expect(result).toMatch(/OTM Δ: \+[0-9.]+[KM]/);
    });
  });
});

// ================================================================
// getStrikeExposuresByExpiry
// ================================================================
describe('getStrikeExposuresByExpiry', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns empty array when no timestamp found for 0dte', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: null }]);

    const result = await getStrikeExposuresByExpiry('2026-04-10', '0dte');

    expect(result).toEqual([]);
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('returns empty array when no timestamp found for 1dte', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: null }]);

    const result = await getStrikeExposuresByExpiry('2026-04-10', '1dte');

    expect(result).toEqual([]);
    expect(mockSql).toHaveBeenCalledTimes(1);
  });

  it('returns mapped rows for 0dte expiry mode', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: '2026-04-10T15:00:00Z' }]);
    mockSql.mockResolvedValueOnce([
      makeDbRow({
        strike: 5300,
        price: 5300,
        call_gamma_oi: 400000,
        put_gamma_oi: 200000,
        call_charm_oi: 20000,
        put_charm_oi: 10000,
        call_delta_oi: 100000,
        put_delta_oi: 60000,
        call_gamma_ask: 150000,
        call_gamma_bid: 100000,
        put_gamma_ask: 80000,
        put_gamma_bid: 40000,
        call_charm_ask: 8000,
        call_charm_bid: 6000,
        put_charm_ask: 4000,
        put_charm_bid: 3000,
      }),
    ]);

    const result = await getStrikeExposuresByExpiry('2026-04-10', '0dte');

    expect(result).toHaveLength(1);
    const row = result[0]!;
    expect(row.strike).toBe(5300);
    expect(row.netGamma).toBe(400000 + 200000);
    expect(row.netCharm).toBe(20000 + 10000);
    expect(row.netDelta).toBe(100000 + 60000);
    expect(row.dirGamma).toBe(150000 + 100000 + 80000 + 40000);
    expect(row.dirCharm).toBe(8000 + 6000 + 4000 + 3000);
    expect(mockSql).toHaveBeenCalledTimes(2);
  });

  it('returns mapped rows for 1dte expiry mode', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: '2026-04-10T15:00:00Z' }]);
    mockSql.mockResolvedValueOnce([makeDbRow()]);

    const result = await getStrikeExposuresByExpiry('2026-04-10', '1dte');

    expect(result).toHaveLength(1);
    expect(result[0]!.netGamma).toBe(600000 + 400000);
    expect(mockSql).toHaveBeenCalledTimes(2);
  });

  it('uses default ticker SPX', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: null }]);

    await getStrikeExposuresByExpiry('2026-04-10', '0dte');

    const callArgs = mockSql.mock.calls[0]!;
    expect(callArgs[1]).toBe('2026-04-10');
    expect(callArgs[2]).toBe('SPX');
  });

  it('passes custom ticker when specified', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: null }]);

    await getStrikeExposuresByExpiry('2026-04-10', '0dte', 'QQQ');

    const callArgs = mockSql.mock.calls[0]!;
    expect(callArgs[2]).toBe('QQQ');
  });

  it('0dte mode: first query filters expiry = date', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: '2026-04-10T15:00:00Z' }]);
    mockSql.mockResolvedValueOnce([]);

    await getStrikeExposuresByExpiry('2026-04-10', '0dte');

    // The 0dte timestamp query uses expiry = date (not a sentinel)
    const firstCallArgs = mockSql.mock.calls[0]!;
    // interpolated values: date, ticker, date (expiry = date)
    expect(firstCallArgs[1]).toBe('2026-04-10');
    expect(firstCallArgs[2]).toBe('SPX');
    expect(firstCallArgs[3]).toBe('2026-04-10');
  });

  it('handles null DB values gracefully', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: '2026-04-10T15:00:00Z' }]);
    mockSql.mockResolvedValueOnce([
      makeDbRow({
        call_gamma_oi: null,
        put_gamma_oi: null,
        call_charm_oi: null,
        put_charm_oi: null,
        call_delta_oi: null,
        put_delta_oi: null,
        call_gamma_ask: null,
        call_gamma_bid: null,
        put_gamma_ask: null,
        put_gamma_bid: null,
        call_charm_ask: null,
        call_charm_bid: null,
        put_charm_ask: null,
        put_charm_bid: null,
      }),
    ]);

    const result = await getStrikeExposuresByExpiry('2026-04-10', '0dte');
    const row = result[0]!;

    expect(row.netGamma).toBe(0);
    expect(row.netCharm).toBe(0);
    expect(row.netDelta).toBe(0);
    expect(row.dirGamma).toBe(0);
    expect(row.dirCharm).toBe(0);
  });
});

// ================================================================
// formatZeroGammaForClaude
// ================================================================
describe('formatZeroGammaForClaude', () => {
  function makeAnalysis(
    overrides: Partial<ZeroGammaAnalysis> = {},
  ): ZeroGammaAnalysis {
    return {
      zeroGammaStrike: 5750,
      distancePoints: 50,
      distanceConeFraction: 0.75,
      currentRegime: 'positive',
      crossingCount: 1,
      ...overrides,
    };
  }

  it('returns null when no flip strike AND regime is unknown', () => {
    const analysis = makeAnalysis({
      zeroGammaStrike: null,
      distancePoints: null,
      distanceConeFraction: null,
      currentRegime: 'unknown',
      crossingCount: 0,
    });

    expect(formatZeroGammaForClaude(analysis, 5800)).toBeNull();
  });

  it('returns string (not null) when flip strike is known even if regime unknown', () => {
    const analysis = makeAnalysis({ currentRegime: 'unknown' });

    const result = formatZeroGammaForClaude(analysis, 5800);

    expect(result).not.toBeNull();
  });

  it('returns string (not null) when regime is known even if no flip strike', () => {
    const analysis = makeAnalysis({
      zeroGammaStrike: null,
      distancePoints: null,
      distanceConeFraction: null,
      currentRegime: 'positive',
      crossingCount: 0,
    });

    const result = formatZeroGammaForClaude(analysis, 5800);

    expect(result).not.toBeNull();
  });

  it('includes zero-gamma strike and spot distance when flip strike is known', () => {
    const analysis = makeAnalysis({
      zeroGammaStrike: 5750,
      distancePoints: 50,
    });

    const result = formatZeroGammaForClaude(analysis, 5800)!;

    expect(result).toContain('Zero-gamma strike: 5750');
    expect(result).toContain('50 pts');
  });

  it('shows "above" when distancePoints >= 0', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({ distancePoints: 50 }),
      5800,
    )!;

    expect(result).toContain('above flip');
  });

  it('shows "below" when distancePoints < 0', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({ distancePoints: -30 }),
      5800,
    )!;

    expect(result).toContain('below flip');
  });

  it('includes cone fraction when distanceConeFraction is not null', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({ distanceConeFraction: 0.75 }),
      5800,
    )!;

    expect(result).toContain('Cone fraction:');
    expect(result).toContain('0.75');
    expect(result).toContain('inside');
  });

  it('shows "beyond" when distanceConeFraction >= 1', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({ distanceConeFraction: 1.5 }),
      5800,
    )!;

    expect(result).toContain('beyond');
  });

  it('omits cone fraction line when distanceConeFraction is null', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({ distanceConeFraction: null }),
      5800,
    )!;

    expect(result).not.toContain('Cone fraction');
  });

  it('shows NOT OBSERVED message when zeroGammaStrike is null but regime is known', () => {
    const analysis = makeAnalysis({
      zeroGammaStrike: null,
      distancePoints: null,
      distanceConeFraction: null,
      currentRegime: 'positive',
      crossingCount: 0,
    });

    const result = formatZeroGammaForClaude(analysis, 5800)!;

    expect(result).toContain('NOT OBSERVED');
    expect(result).toContain('single-regime day');
  });

  it('shows POSITIVE GAMMA regime label', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({ currentRegime: 'positive' }),
      5800,
    )!;

    expect(result).toContain('POSITIVE GAMMA');
    expect(result).toContain('mean-reverting');
  });

  it('shows NEGATIVE GAMMA regime label', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({ currentRegime: 'negative' }),
      5800,
    )!;

    expect(result).toContain('NEGATIVE GAMMA');
    expect(result).toContain('momentum-accelerating');
  });

  it('shows UNKNOWN regime label when regime is unknown but flip strike exists', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({ currentRegime: 'unknown' }),
      5800,
    )!;

    expect(result).toContain('UNKNOWN (insufficient strike data)');
  });

  it('includes DISTORTED PROFILE warning when crossingCount >= 2', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({ crossingCount: 2 }),
      5800,
    )!;

    expect(result).toContain('DISTORTED PROFILE');
    expect(result).toContain('Crossings detected: 2');
  });

  it('omits DISTORTED PROFILE when crossingCount is 1', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({ crossingCount: 1 }),
      5800,
    )!;

    expect(result).not.toContain('DISTORTED PROFILE');
  });

  it('omits DISTORTED PROFILE when crossingCount is 0', () => {
    const result = formatZeroGammaForClaude(
      makeAnalysis({
        zeroGammaStrike: null,
        distancePoints: null,
        distanceConeFraction: null,
        currentRegime: 'positive',
        crossingCount: 0,
      }),
      5800,
    )!;

    expect(result).not.toContain('DISTORTED PROFILE');
  });

  it('always includes spot at snapshot', () => {
    const result = formatZeroGammaForClaude(makeAnalysis(), 5812.5)!;

    expect(result).toContain('Spot (at snapshot): 5812.50');
  });
});

// ── Net GEX Heatmap ───────────────────────────────────────────────

function makeNetGexRow(overrides: Partial<NetGexRow> = {}): NetGexRow {
  return {
    strike: 6800,
    callGex: 5_000_000_000,
    putGex: -2_000_000_000,
    netGex: 3_000_000_000,
    absGex: 7_000_000_000,
    callGexFraction: 5 / 7,
    netDelta: 1_200_000,
    netCharm: 40_000,
    // 15:15 UTC in April is 10:15 CT.
    timestamp: '2026-04-10T15:15:00.000Z',
    ...overrides,
  };
}

describe('getNetGexHeatmap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('queries strike_exposures latest timestamp and computes derived fields', async () => {
    // 1st call: MAX(timestamp)
    mockSql.mockResolvedValueOnce([{ latest_ts: '2026-04-10T18:00:00.000Z' }]);
    // 2nd call: data rows
    mockSql.mockResolvedValueOnce([
      {
        strike: 6800,
        timestamp: '2026-04-10T18:00:00.000Z',
        call_gamma_oi: '5000000000',
        put_gamma_oi: '-2000000000',
        call_delta_oi: '1200000',
        put_delta_oi: '0',
        call_charm_oi: '40000',
        put_charm_oi: '0',
      },
    ]);

    const rows = await getNetGexHeatmap('2026-04-10');

    expect(rows).toHaveLength(1);
    expect(rows[0]!.strike).toBe(6800);
    expect(rows[0]!.callGex).toBe(5_000_000_000);
    expect(rows[0]!.putGex).toBe(-2_000_000_000);
    expect(rows[0]!.netGex).toBe(3_000_000_000);
    expect(rows[0]!.absGex).toBe(7_000_000_000);
    expect(rows[0]!.callGexFraction).toBeCloseTo(5 / 7);
    expect(rows[0]!.netDelta).toBe(1_200_000);
    expect(rows[0]!.netCharm).toBe(40_000);
  });

  it('returns empty array when no timestamp exists', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: null }]);
    const rows = await getNetGexHeatmap('2026-04-10');
    expect(rows).toEqual([]);
  });

  it('clamps to the latest snapshot at-or-before asOf when provided', async () => {
    // Two intraday snapshots straddle asOf=14:00. The MAX(timestamp <= asOf)
    // step returns the earlier (13:00) snapshot and the data step reads it.
    const asOf = '2026-04-10T14:00:00.000Z';
    const earlierTs = '2026-04-10T13:00:00.000Z';
    mockSql.mockResolvedValueOnce([{ latest_ts: earlierTs }]);
    mockSql.mockResolvedValueOnce([
      {
        strike: 6800,
        timestamp: earlierTs,
        call_gamma_oi: '1000000000',
        put_gamma_oi: '-400000000',
        call_delta_oi: '0',
        put_delta_oi: '0',
        call_charm_oi: '0',
        put_charm_oi: '0',
      },
    ]);

    const rows = await getNetGexHeatmap('2026-04-10', asOf);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.netGex).toBe(600_000_000);
    // The MAX query carried the asOf cutoff; the data query carried the
    // chosen earlier timestamp.
    expect(mockSql.mock.calls[0]!).toContain(asOf);
    expect(mockSql.mock.calls[1]!).toContain(earlierTs);
  });

  it('computes null callGexFraction when absGex is zero', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: '2026-04-10T18:00:00.000Z' }]);
    mockSql.mockResolvedValueOnce([
      {
        strike: 6800,
        timestamp: '2026-04-10T18:00:00.000Z',
        call_gamma_oi: '0',
        put_gamma_oi: '0',
        call_delta_oi: '0',
        put_delta_oi: '0',
        call_charm_oi: '0',
        put_charm_oi: '0',
      },
    ]);
    const rows = await getNetGexHeatmap('2026-04-10');
    expect(rows[0]!.callGexFraction).toBeNull();
  });

  describe('the snapshot time on each row', () => {
    const SNAPSHOT = '2026-04-10T15:15:00.000Z';

    function dbRow(strike: number, timestamp: string | Date) {
      return {
        strike,
        timestamp,
        call_gamma_oi: '1000000000',
        put_gamma_oi: '-400000000',
        call_delta_oi: '0',
        put_delta_oi: '0',
        call_charm_oi: '0',
        put_charm_oi: '0',
      };
    }

    // The driver hands a TIMESTAMPTZ back as a string or as a Date, so the
    // row's time is normalized to the one ISO form the formatter reads.
    it.each([
      ['an ISO string', SNAPSHOT],
      ['a Date', new Date(SNAPSHOT)],
    ])(
      'puts the snapshot time on every row as ISO when the driver returns %s',
      async (_label, driverTs) => {
        mockSql.mockResolvedValueOnce([{ latest_ts: driverTs }]);
        mockSql.mockResolvedValueOnce([
          dbRow(6800, driverTs),
          dbRow(6805, driverTs),
        ]);

        const rows = await getNetGexHeatmap('2026-04-10');

        expect(rows.map((r) => r.timestamp)).toEqual([SNAPSHOT, SNAPSHOT]);
      },
    );

    it('carries the at-or-before snapshot time with asOf, not the cutoff itself', async () => {
      const asOf = '2026-04-10T15:19:00.000Z';
      mockSql.mockResolvedValueOnce([{ latest_ts: SNAPSHOT }]);
      mockSql.mockResolvedValueOnce([dbRow(6800, SNAPSHOT)]);

      const rows = await getNetGexHeatmap('2026-04-10', asOf);

      expect(rows[0]!.timestamp).toBe(SNAPSHOT);
      expect(rows[0]!.timestamp).not.toBe(asOf);
    });

    it('selects the timestamp column in the per-strike query', async () => {
      mockSql.mockResolvedValueOnce([{ latest_ts: SNAPSHOT }]);
      mockSql.mockResolvedValueOnce([dbRow(6800, SNAPSHOT)]);

      await getNetGexHeatmap('2026-04-10');

      // The WHERE clause names timestamp too, so read only the SELECT list.
      const text = (mockSql.mock.calls[1]![0] as readonly string[]).join('?');
      const selectList = text.slice(
        text.indexOf('SELECT'),
        text.indexOf('FROM'),
      );
      expect(selectList).toMatch(/\btimestamp\b/);
    });
  });
});

describe('formatNetGexHeatmapForClaude', () => {
  it('returns null for empty rows', () => {
    expect(formatNetGexHeatmapForClaude([])).toBeNull();
  });

  // The snapshot is stamped to a 5-minute bucket and Claude has to know which
  // one it is reading, in the review and replay case above all. Chicago is
  // UTC-6 in winter and UTC-5 in summer, so one UTC time reads an hour apart.
  it.each([
    ['winter, UTC-6', '2026-01-15T15:15:00.000Z', '09:15'],
    ['summer, UTC-5', '2026-07-15T15:15:00.000Z', '10:15'],
  ])(
    'prints the snapshot time in CT in the heading (%s)',
    (_season, timestamp, printed) => {
      const result = formatNetGexHeatmapForClaude([
        makeNetGexRow({ timestamp }),
      ])!;

      expect(result.split('\n')[0]).toBe(
        `SPX 0DTE Net GEX Heatmap (live spot — latest intraday snapshot, ${printed} CT):`,
      );
      expect(result).not.toContain('latest intraday snapshot):');
    },
  );

  it('prints the heading with no time when the snapshot time does not parse', () => {
    const result = formatNetGexHeatmapForClaude([
      makeNetGexRow({ timestamp: 'not-a-date' }),
    ])!;

    expect(result.split('\n')[0]).toBe(
      'SPX 0DTE Net GEX Heatmap (live spot — latest intraday snapshot):',
    );
    expect(result).not.toContain('Invalid Date');
  });

  it('includes top gamma walls with correct labels', () => {
    const rows: NetGexRow[] = [
      makeNetGexRow({
        strike: 6875,
        netGex: 14_000_000_000,
        callGexFraction: 0.73,
      }),
      makeNetGexRow({
        strike: 6825,
        netGex: 7_000_000_000,
        callGexFraction: 0.68,
      }),
      makeNetGexRow({
        strike: 6775,
        netGex: -12_000_000_000,
        callGexFraction: 0.25,
      }),
    ];

    const result = formatNetGexHeatmapForClaude(rows)!;
    expect(result).toMatch(/Gamma Walls/);
    expect(result).toMatch(/6875/);
    expect(result).toMatch(/\+14\.0B/);
    expect(result).toMatch(/73% call/);
  });

  it('includes acceleration zones for negative net_gex rows', () => {
    const rows: NetGexRow[] = [
      makeNetGexRow({ strike: 6800, netGex: 5_000_000_000 }),
      makeNetGexRow({
        strike: 6775,
        netGex: -12_000_000_000,
        callGexFraction: 0.25,
      }),
    ];

    const result = formatNetGexHeatmapForClaude(rows)!;
    expect(result).toMatch(/Acceleration Zones/);
    expect(result).toMatch(/6775/);
    expect(result).toMatch(/-12\.0B/);
    expect(result).toMatch(/25% call/);
  });

  it('reports NET LONG GAMMA regime when total is positive', () => {
    const rows: NetGexRow[] = [
      makeNetGexRow({
        strike: 6800,
        netGex: 5_000_000_000,
        absGex: 5_000_000_000,
      }),
      makeNetGexRow({
        strike: 6750,
        netGex: 3_000_000_000,
        absGex: 3_000_000_000,
      }),
    ];
    const result = formatNetGexHeatmapForClaude(rows)!;
    expect(result).toMatch(/NET LONG GAMMA/);
  });

  it('reports NET SHORT GAMMA regime when total is negative', () => {
    const rows: NetGexRow[] = [
      makeNetGexRow({
        strike: 6800,
        netGex: -5_000_000_000,
        absGex: 5_000_000_000,
      }),
    ];
    const result = formatNetGexHeatmapForClaude(rows)!;
    expect(result).toMatch(/NET SHORT GAMMA/);
  });

  it('identifies the gamma flip zone between negative and positive strikes', () => {
    const rows: NetGexRow[] = [
      makeNetGexRow({ strike: 6810, netGex: -3_000_000_000 }),
      makeNetGexRow({ strike: 6815, netGex: 2_000_000_000 }),
      makeNetGexRow({ strike: 6825, netGex: 5_000_000_000 }),
    ];
    const result = formatNetGexHeatmapForClaude(rows)!;
    expect(result).toMatch(/Gamma Flip Zone.*6810.*6815/);
  });

  it('marks the flip strike in the per-strike table', () => {
    const rows: NetGexRow[] = [
      makeNetGexRow({
        strike: 6810,
        netGex: -3_000_000_000,
        absGex: 3_000_000_000,
      }),
      makeNetGexRow({
        strike: 6815,
        netGex: 2_000_000_000,
        absGex: 2_000_000_000,
      }),
      makeNetGexRow({
        strike: 6825,
        netGex: 5_000_000_000,
        absGex: 5_000_000_000,
      }),
    ];
    const result = formatNetGexHeatmapForClaude(rows)!;
    expect(result).toMatch(/6815.*gamma flip/);
  });

  it('labels a wall whose call share is unknown, and prints "?%" for it in the table', () => {
    // The second row is what getNetGexHeatmap really yields for an empty
    // strike (absGex 0 gives a null fraction); the first has a net but no
    // fraction, which no producer builds, so the label arm is defensive.
    const rows: NetGexRow[] = [
      makeNetGexRow({
        strike: 6800,
        netGex: 5_000_000_000,
        callGexFraction: null,
      }),
      makeNetGexRow({
        strike: 6805,
        callGex: 0,
        putGex: 0,
        netGex: 0,
        absGex: 0,
        callGexFraction: null,
      }),
    ];
    const result = formatNetGexHeatmapForClaude(rows)!;

    expect(result).toMatch(/6800: \+5\.0B \(split unknown\)/);
    expect(result).toContain('|   ?% |');
  });

  describe('regime for a net that is zero', () => {
    const flat = {
      callGex: 0,
      putGex: 0,
      netGex: 0,
      absGex: 0,
      callGexFraction: null,
    };

    it('calls a heatmap with exactly zero net gamma neutral, not short (owner call 5)', () => {
      const result = formatNetGexHeatmapForClaude([makeNetGexRow(flat)])!;

      expect(result).toContain(
        'Total Net GEX Balance: 0 (0% of gross abs GEX)',
      );
      expect(result).toContain('Session Regime: NEUTRAL GAMMA');
      expect(result).not.toContain('NET SHORT GAMMA');
      expect(result).not.toContain('NET LONG GAMMA');
    });

    it.each([
      ['long residue', 0.004],
      ['short residue', -0.004],
    ])(
      'calls a %s that prints as 0 neutral (repo-wide call 6)',
      (_name, netGex) => {
        const result = formatNetGexHeatmapForClaude([
          makeNetGexRow({ ...flat, netGex, absGex: 1_000_000 }),
        ])!;

        expect(result).toContain('Total Net GEX Balance: 0 (0%');
        expect(result).toContain('Session Regime: NEUTRAL GAMMA');
      },
    );
  });
});

// ── Per-strike figures: unit and sign follow the printed figure ───────────
// (repo-wide call 6). fmtStrike and formatDeltaVal are private, so the tables
// read them through the lines of the formatters that print them.

describe('per-strike figures round before choosing the unit and the sign', () => {
  // A single wall or acceleration zone prints `${strike}: ${fmtStrike(netGex)} (`.
  it.each([
    [1_500_000_000, '+1.5B'],
    [999_960_000, '+1.0B'],
    [-999_960_000, '-1.0B'],
    [999_960, '+1.0M'],
    [999_949, '+999.9K'],
    [999.6, '+1.0K'],
    [999.4, '+999'],
    [1.4, '+1'],
    [0.5, '+0.50'],
    [-0.5, '-0.50'],
  ])('prints a net GEX of %s as %s', (netGex, printed) => {
    const result = formatNetGexHeatmapForClaude([
      makeNetGexRow({ strike: 6800, netGex, absGex: 1e12 }),
    ])!;

    expect(result).toContain(`6800: ${printed} (`);
  });

  it.each([0.004, -0.004])(
    'prints a net GEX of %s as a bare 0, with no sign',
    (netGex) => {
      const result = formatNetGexHeatmapForClaude([
        makeNetGexRow({ strike: 6800, netGex, absGex: 1e12 }),
      ])!;

      // The single row is a wall (netGex > 0) or an acceleration zone.
      expect(result).toContain('6800: 0 (');
      expect(result).not.toMatch(/[+-]0\.00/);
    },
  );

  it('prints a figure that is not a number as N/A', () => {
    const result = formatNetGexHeatmapForClaude([
      makeNetGexRow({ strike: 6800, netDelta: Number.NaN }),
    ])!;

    expect(result).toMatch(/6800 \|[^|]*\|[^|]*\| +N\/A \|/);
  });

  function flowRow(ncp: number, overrides: Partial<FlowDataRow> = {}) {
    return {
      timestamp: '2026-03-24T15:00:00Z',
      ncp,
      npp: 300_000,
      netVolume: 120_000,
      otmNcp: null,
      otmNpp: null,
      ...overrides,
    } satisfies FlowDataRow;
  }

  it.each([
    [1_500_000, '+1.5M'],
    [999_960, '+1.0M'],
    [-999_960, '-1.0M'],
    [999_949, '+999.9K'],
    [999.6, '+1.0K'],
    [999.4, '+999'],
    [-999.4, '-999'],
    [0.4, '0'],
    [-0.4, '0'],
    [0, '0'],
  ])('prints a total delta flow of %s as %s', (ncp, printed) => {
    const result = formatGreekFlowForClaude([flowRow(ncp)])!;

    expect(result).toContain(`Total Delta Flow: ${printed}\n`);
  });

  it('prints a delta flow that is not a number as N/A', () => {
    const result = formatGreekFlowForClaude([flowRow(Number.NaN)])!;

    expect(result).toContain('Total Delta Flow: N/A\n');
  });
});

describe('formatStrikeExposuresForClaude, ladders and ties', () => {
  it('leaves out the strike table when no strike is within 100 points of the price', () => {
    const result = formatStrikeExposuresForClaude([
      makeRow({ strike: 5500, price: 5800 }),
    ])!;

    expect(result).not.toContain('Per-Strike Profile (ATM ±100 pts)');
    expect(result).not.toContain('← ATM');
    // One row is both the floor and the ceiling.
    expect(result).toContain('Charm Floor: 5500');
    expect(result).toContain('Charm Ceiling: 5500');
  });

  it('takes the first row of a charm tie as the floor and the last as the ceiling', () => {
    const result = formatStrikeExposuresForClaude([
      makeRow({ strike: 5780, netCharm: 10_000 }),
      makeRow({ strike: 5790, netCharm: 10_000 }),
      makeRow({ strike: 5800, netCharm: -20_000 }),
      makeRow({ strike: 5810, netCharm: -20_000 }),
    ])!;

    expect(result).toContain('Charm Floor: 5780 at +10.0K');
    expect(result).toContain('Charm Ceiling: 5810 at -20.0K');
  });
});

describe('formatGreekFlowForClaude, falling total and rising dir delta', () => {
  const row = (timestamp: string, ncp: number, npp: number, netVolume = 1) => ({
    timestamp,
    ncp,
    npp,
    netVolume: netVolume as number | null,
    otmNcp: null,
    otmNpp: null,
  });

  it('reads a falling total delta and a rising dir delta', () => {
    const result = formatGreekFlowForClaude([
      row('2026-03-24T14:00:00Z', 500_000, 200_000),
      row('2026-03-24T15:00:00Z', 100_000, 400_000),
    ])!;

    expect(result).toContain(
      'Direction: Total delta falling (bearish delta accumulation)',
    );
    expect(result).toContain('Dir delta: rising (intent-weighted bullish)');
    expect(result).not.toContain('DIVERGENCE');
  });

  it('prints N/A for a history row with no net volume', () => {
    const result = formatGreekFlowForClaude([
      { ...row('2026-03-24T14:55:00Z', 500_000, 300_000), netVolume: null },
      row('2026-03-24T15:00:00Z', 500_000, 300_000, 120_000),
    ])!;

    const history = result.split('\n').filter((l) => l.includes('ET —'));
    expect(history).toHaveLength(2);
    expect(history[0]).toMatch(/Vol: N\/A$/);
    expect(history[1]).toMatch(/Vol: 120,000$/);
    expect(result).toContain('Volume: 120,000');
  });
});

// The `Volume:` line of the latest reading and the `Vol:` column of each
// history row print the delta-flow row's total volume (UW's `volume`, stored in
// `flow_data.net_volume`): a count of contracts, never negative, so it carries
// no sign. It prints with en-US commas, whatever the process locale is.
describe('formatGreekFlowForClaude, delta flow volume prints unsigned', () => {
  const flowRow = (
    timestamp: string,
    netVolume: number | null,
  ): FlowDataRow => ({
    timestamp,
    ncp: 500_000,
    npp: 300_000,
    netVolume,
    otmNcp: null,
    otmNpp: null,
  });
  const T1 = '2026-03-24T14:55:00Z';
  const T2 = '2026-03-24T15:00:00Z';

  const volumeLine = (result: string): string | undefined =>
    result.split('\n').find((l) => l.startsWith('    Volume: '));
  const historyLines = (result: string): string[] =>
    result.split('\n').filter((l) => l.includes('ET —'));

  it.each([
    [120_000, '120,000'],
    [115_973, '115,973'],
    [1, '1'],
    [0, '0'],
    [null, 'N/A'],
  ])('prints a volume of %s as %s', (netVolume, printed) => {
    const result = formatGreekFlowForClaude([
      flowRow(T1, netVolume),
      flowRow(T2, netVolume),
    ])!;

    expect(volumeLine(result)).toBe(`    Volume: ${printed}`);
    const history = historyLines(result);
    expect(history).toHaveLength(2);
    for (const line of history) {
      expect(line.endsWith(` | Vol: ${printed}`)).toBe(true);
    }
  });

  // Under a default locale with non-Latin digits ("١٢٠٬٠٠٠") the analyze
  // context would carry digits the prompt does not read.
  it('prints en-US digits under a non-Latin default locale', () => {
    const toLocaleString = Number.prototype.toLocaleString;
    const spy = vi
      .spyOn(Number.prototype, 'toLocaleString')
      .mockImplementation(function (
        this: number,
        locales?: Intl.LocalesArgument,
        options?: Intl.NumberFormatOptions,
      ) {
        return toLocaleString.call(this, locales ?? 'ar-EG', options);
      });
    try {
      const result = formatGreekFlowForClaude([
        flowRow(T1, 3_000),
        flowRow(T2, 120_000),
      ])!;

      expect(volumeLine(result)).toBe('    Volume: 120,000');
      const history = historyLines(result);
      expect(history[0]!.endsWith(' | Vol: 3,000')).toBe(true);
      expect(history[1]!.endsWith(' | Vol: 120,000')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

// ── Greek flow labels follow the printed figure (repo-wide call 6) ────────
// formatDeltaVal prints to a coarse grid (0.1M, 0.1K, whole dollars, "0" below
// 0.5), so a direction word, a divergence side or a share label read off the
// raw value can contradict the figures printed beside it.

describe('formatGreekFlowForClaude, labels follow the printed figure', () => {
  const T1 = '2026-03-24T14:00:00Z';
  const T2 = '2026-03-24T15:00:00Z';

  function flow(
    timestamp: string,
    ncp: number,
    npp: number,
    otmNcp: number | null = null,
  ): FlowDataRow {
    return { timestamp, ncp, npp, netVolume: 1, otmNcp, otmNpp: null };
  }

  const TOTAL_WORDS = {
    flat: 'flat',
    rising: 'rising (bullish delta accumulation)',
    falling: 'falling (bearish delta accumulation)',
  };
  const DIR_WORDS = {
    flat: 'flat',
    rising: 'rising (intent-weighted bullish)',
    falling: 'falling (intent-weighted bearish)',
  };

  // [first, latest, the word the printed figures give]
  const MOVES: [number, number, 'flat' | 'rising' | 'falling'][] = [
    // Raw values differ, the printed figure does not: flat, whichever way.
    [1_000_100, 1_040_000, 'flat'], // both +1.0M
    [1_040_000, 1_000_100, 'flat'],
    [-1_040_000, -1_000_100, 'flat'], // both -1.0M
    [100_040, 100_010, 'flat'], // both +100.0K
    [700.4, 699.6, 'flat'], // both +700
    [-0.4, 0.4, 'flat'], // both print 0
    // A move across a unit boundary reads in the printed units.
    [999_949, 999_960, 'rising'], // +999.9K to +1.0M
    [999_960, 999_949, 'falling'],
    [-999_949, -999_960, 'falling'], // -999.9K to -1.0M
    [999.4, 999.6, 'rising'], // +999 to +1.0K
    // A figure that prints 0 against one that does not.
    [-500, 0.4, 'rising'],
    [500, -0.4, 'falling'],
    [-0.4, 500, 'rising'],
  ];

  it.each(MOVES)(
    'reads a total delta that goes %s to %s as %s',
    (first, latest, word) => {
      const result = formatGreekFlowForClaude([
        flow(T1, first, 500_000),
        flow(T2, latest, 500_000),
      ])!;

      expect(result).toContain(`Direction: Total delta ${TOTAL_WORDS[word]}\n`);
      expect(result).toContain('Dir delta: flat');
    },
  );

  it.each(MOVES)(
    'reads a dir delta that goes %s to %s as %s',
    (first, latest, word) => {
      const result = formatGreekFlowForClaude([
        flow(T1, 500_000, first),
        flow(T2, 500_000, latest),
      ])!;

      expect(result).toContain(`Dir delta: ${DIR_WORDS[word]}`);
      expect(result).toContain('Direction: Total delta flat\n');
    },
  );

  it('reads a total delta that is not a number as flat', () => {
    const result = formatGreekFlowForClaude([
      flow(T1, 500_000, 300_000),
      flow(T2, Number.NaN, 300_000),
    ])!;

    expect(result).toContain('Direction: Total delta flat\n');
  });

  // [total, dir, the divergence line the printed figures give, or null]
  const SIDES: [number, number, string | null][] = [
    // A figure that prints 0 has no side, so it starts no divergence.
    [400_000, -0.4, null],
    [-400_000, 0.4, null],
    [0.4, -400_000, null],
    [-0.4, 400_000, null],
    [0.4, -0.4, null],
    // An exact zero is the same: no side.
    [0, -400_000, null],
    [-400_000, 0, null],
    // Both figures print a side, and the sides differ.
    [0.6, -0.6, 'Total delta positive but directionalized negative'],
    [-0.6, 0.6, 'Total delta negative but directionalized positive'],
    // Both print a side, and the sides agree.
    [0.6, 0.6, null],
    [-0.6, -0.6, null],
  ];

  it.each(SIDES)(
    'reads a total of %s and a dir delta of %s as divergence: %s',
    (ncp, npp, line) => {
      const result = formatGreekFlowForClaude([flow(T2, ncp, npp)])!;

      if (line === null) {
        expect(result).not.toContain('DIVERGENCE');
      } else {
        expect(result).toContain(`  DIVERGENCE: ${line}`);
      }
    },
  );

  // [total, OTM, the one label the printed figures give, or null]. Both sit
  // above the noise floor, so the printed share is the printed OTM figure over
  // the printed total.
  const SHARES: [number, number, string | null][] = [
    // Raw share just over 70%, printed share under it (+736.0K over +1.1M).
    [1_051_000, 736_000, null],
    // Raw share just under 70%, printed share over it (+720.0K over +1.0M).
    [1_040_000, 720_000, 'OTM-DOMINANT:'],
    // Raw share just under 30%, printed share over it (+314.0K over +1.0M).
    [1_049_000, 314_000, null],
    // Raw share just over 30%, printed share under it (+320.0K over +1.1M).
    [1_051_000, 320_000, 'ATM-DOMINANT:'],
    // A printed share of exactly 70% or 30% is neither over nor under.
    [1_000_000, 700_000, null],
    [1_000_000, 300_000, null],
    // The OTM figure rounds too: +3.5M over +5.0M is 70%, not the raw 70.2%,
    // and +1.5M over +5.0M is 30%, not the raw 29.2%.
    [5_040_000, 3_540_000, null],
    [5_040_000, 1_460_000, null],
    // Printed 70% exactly, where a float product is a hair over: 16.1 * 1e6
    // over 23.0 * 1e6 is 0.7000000000000001, so the figures are read to whole
    // dollars before the share is taken.
    [23_000_000, 16_100_000, null],
    [46_000_000, 32_200_000, null],
    // The share labels still fire well clear of their thresholds.
    [1_000_000, 800_000, 'OTM-DOMINANT:'],
    [1_000_000, 200_000, 'ATM-DOMINANT:'],
    // Equal printed figures: OTM at or past the total is the exceeds label;
    // OTM just under the total is a share of nearly 100%.
    [1_040_000, 1_049_000, 'OTM EXCEEDS TOTAL:'],
    [1_049_000, 1_040_000, 'OTM-DOMINANT:'],
  ];
  const SHARE_LABELS = [
    'OTM-DOMINANT:',
    'ATM-DOMINANT:',
    'OTM EXCEEDS TOTAL:',
    'OTM DIVERGENCE:',
  ];

  it.each(SHARES)(
    'reads a total of %s with an OTM of %s as the label: %s',
    (ncp, otmNcp, label) => {
      const result = formatGreekFlowForClaude([flow(T2, ncp, 0, otmNcp)])!;

      const shown = SHARE_LABELS.filter((l) => result.includes(l));
      expect(shown).toEqual(label === null ? [] : [label]);
    },
  );
});

describe('strike exposure timestamps', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // TIMESTAMPTZ arrives from the Neon driver as a Date, whatever the type says.
  const driverTs = new Date('2026-03-24T15:00:00.000Z');

  it('getStrikeExposures returns a Date timestamp as an ISO string', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: driverTs }]);
    mockSql.mockResolvedValueOnce([makeDbRow({ timestamp: driverTs })]);

    const [row] = await getStrikeExposures('2026-03-24');

    expect(row!.timestamp).toBe('2026-03-24T15:00:00.000Z');
  });

  it('getAllExpiryStrikeExposures returns a Date timestamp as an ISO string', async () => {
    mockSql.mockResolvedValueOnce([{ latest_ts: driverTs }]);
    mockSql.mockResolvedValueOnce([makeDbRow({ timestamp: driverTs })]);

    const [row] = await getAllExpiryStrikeExposures('2026-03-24');

    expect(row!.timestamp).toBe('2026-03-24T15:00:00.000Z');
  });

  it('getAllExpiryStrikeExposures reads at or before asOf and then the chosen snapshot', async () => {
    const asOf = '2026-03-24T15:00:00.000Z';
    const chosen = '2026-03-24T14:00:00.000Z';
    mockSql.mockResolvedValueOnce([{ latest_ts: chosen }]);
    mockSql.mockResolvedValueOnce([makeDbRow()]);

    const result = await getAllExpiryStrikeExposures('2026-03-24', 'SPX', asOf);

    expect(result).toHaveLength(1);
    expect(mockSql).toHaveBeenCalledTimes(2);
    const [strings, ...params] = mockSql.mock.calls[0]! as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(strings.join('')).toContain('timestamp <=');
    expect(params).toContain(asOf);
    // The data read is pinned to the snapshot the MAX step chose, not asOf.
    expect(mockSql.mock.calls[1]!).toContain(chosen);
    expect(mockSql.mock.calls[1]!).not.toContain(asOf);
  });
});
