// @vitest-environment node

/**
 * Tests for the GexTarget feature helper (Phase 4, subagent 4A).
 *
 * Covers:
 *  - loadSnapshotHistory grouping, ordering, camelCase conversion, defensive
 *    behavior on malformed rows, and a failed query rethrown to the caller
 *  - writeFeatureRows happy path, empty-input short-circuits, row
 *    flattening, per-mode breakdown, nearest-wall computation, and a failed
 *    scorer or insert reported through `failed` and Sentry (never thrown)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockQuery = vi.fn();
const mockSql = vi.fn() as ReturnType<typeof vi.fn> & {
  query: typeof mockQuery;
};
mockSql.query = mockQuery;

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: { captureException: vi.fn() },
}));

// Wrap `computeGexTarget` at the module boundary: every existing test keeps
// the real implementation (the wrapper's default), and a test that needs the
// scorer to throw or to return empty leaderboards queues one override.
vi.mock('../../src/utils/gex-target/index.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../src/utils/gex-target/index.js')
    >();
  return { ...actual, computeGexTarget: vi.fn(actual.computeGexTarget) };
});

import {
  groupRowsByMode,
  loadSnapshotHistory,
  loadStrikeScoreHistory,
  toDateString,
  toIso,
  writeFeatureRows,
} from '../_lib/gex-target-features.js';
import type { GexTargetFeatureRow } from '../_lib/gex-target-features.js';
import logger from '../_lib/logger.js';
import { Sentry } from '../_lib/sentry.js';
import { computeGexTarget } from '../../src/utils/gex-target/index.js';
import type { GexSnapshot } from '../../src/utils/gex-target/index.js';

// ── Fixtures ────────────────────────────────────────────────────────────

function makeRawRow(overrides: Record<string, unknown> = {}) {
  return {
    timestamp: '2026-03-24T14:30:00.000Z',
    strike: '5800',
    price: '5800',
    call_gamma_oi: '100',
    put_gamma_oi: '-50',
    call_gamma_vol: '10',
    put_gamma_vol: '-5',
    call_gamma_ask: '5',
    call_gamma_bid: '4',
    put_gamma_ask: '-3',
    put_gamma_bid: '-2',
    call_charm_oi: '1000',
    put_charm_oi: '-500',
    call_charm_vol: '100',
    put_charm_vol: '-50',
    call_delta_oi: '200',
    put_delta_oi: '-100',
    call_vanna_oi: '50',
    put_vanna_oi: '-25',
    call_vanna_vol: '5',
    put_vanna_vol: '-2',
    ...overrides,
  };
}

/**
 * Build a plausible snapshot history for a synthetic session. The
 * returned sequence has enough history that `computeGexTarget` will
 * produce non-empty leaderboards.
 */
function buildSnapshotHistory(snapshotCount: number): GexSnapshot[] {
  const snapshots: GexSnapshot[] = [];
  const spot = 5800;
  for (let i = 0; i < snapshotCount; i++) {
    const ts = new Date(
      Date.parse('2026-03-24T18:00:00.000Z') + i * 60_000,
    ).toISOString();

    const strikes = [];
    for (let k = -4; k <= 4; k++) {
      const strike = spot + k * 5;
      const callBase = k >= 0 ? 100 + k * 20 + i * 2 : 20;
      const putBase = k <= 0 ? 80 + Math.abs(k) * 15 + i * 2 : 15;
      strikes.push({
        strike,
        price: spot,
        callGammaOi: callBase,
        putGammaOi: -putBase,
        callGammaVol: callBase / 10,
        putGammaVol: -putBase / 10,
        callGammaAsk: callBase / 4,
        callGammaBid: callBase / 5,
        putGammaAsk: -putBase / 4,
        putGammaBid: -putBase / 5,
        callCharmOi: callBase * 10,
        putCharmOi: -putBase * 10,
        callCharmVol: callBase,
        putCharmVol: -putBase,
        callDeltaOi: callBase * 2,
        putDeltaOi: -putBase * 2,
        callVannaOi: callBase / 2,
        putVannaOi: -putBase / 2,
        callVannaVol: callBase / 20,
        putVannaVol: -putBase / 20,
      });
    }

    snapshots.push({ timestamp: ts, price: spot, strikes });
  }
  return snapshots;
}

// ── loadSnapshotHistory ─────────────────────────────────────────────────

describe('loadSnapshotHistory', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns empty array when the DB returns no rows', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const result = await loadSnapshotHistory(
      '2026-03-24',
      '2026-03-24T20:00:00.000Z',
      10,
    );
    expect(result).toEqual([]);
  });

  it('returns empty array when historySize is non-positive', async () => {
    const result = await loadSnapshotHistory(
      '2026-03-24',
      '2026-03-24T20:00:00.000Z',
      0,
    );
    expect(result).toEqual([]);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('groups flat rows by timestamp and returns ascending order', async () => {
    mockQuery.mockResolvedValueOnce([
      makeRawRow({
        timestamp: '2026-03-24T14:31:00.000Z',
        strike: '5800',
      }),
      makeRawRow({
        timestamp: '2026-03-24T14:31:00.000Z',
        strike: '5805',
      }),
      makeRawRow({
        timestamp: '2026-03-24T14:30:00.000Z',
        strike: '5800',
      }),
      makeRawRow({
        timestamp: '2026-03-24T14:30:00.000Z',
        strike: '5805',
      }),
    ]);

    const result = await loadSnapshotHistory(
      '2026-03-24',
      '2026-03-24T14:31:00.000Z',
      2,
    );

    expect(result).toHaveLength(2);
    expect(result[0]!.timestamp).toBe('2026-03-24T14:30:00.000Z');
    expect(result[1]!.timestamp).toBe('2026-03-24T14:31:00.000Z');
    expect(result[0]!.strikes).toHaveLength(2);
    expect(result[1]!.strikes).toHaveLength(2);
  });

  it('converts snake_case DB columns to camelCase and parses numbers', async () => {
    mockQuery.mockResolvedValueOnce([
      makeRawRow({
        call_gamma_oi: '123.45',
        put_gamma_oi: '-67.89',
        call_charm_oi: '1000',
      }),
    ]);

    const result = await loadSnapshotHistory(
      '2026-03-24',
      '2026-03-24T14:30:00.000Z',
      1,
    );

    expect(result).toHaveLength(1);
    const strike = result[0]!.strikes[0]!;
    expect(strike.strike).toBe(5800);
    expect(strike.price).toBe(5800);
    expect(strike.callGammaOi).toBeCloseTo(123.45);
    expect(strike.putGammaOi).toBeCloseTo(-67.89);
    expect(strike.callCharmOi).toBe(1000);
  });

  it('honors the historySize limit via the LIMIT parameter', async () => {
    mockQuery.mockResolvedValueOnce([]);
    await loadSnapshotHistory('2026-03-24', '2026-03-24T14:30:00.000Z', 61);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [, params] = mockQuery.mock.calls[0]!;
    expect((params as unknown[])[2]).toBe(61);
  });

  it('drops rows with non-finite price or strike defensively', async () => {
    mockQuery.mockResolvedValueOnce([
      makeRawRow({ price: 'not-a-number', strike: '5800' }),
      makeRawRow({
        timestamp: '2026-03-24T14:31:00.000Z',
        strike: 'garbage',
      }),
      makeRawRow({
        timestamp: '2026-03-24T14:32:00.000Z',
        strike: '5800',
        price: '5800',
      }),
    ]);

    const result = await loadSnapshotHistory(
      '2026-03-24',
      '2026-03-24T14:32:00.000Z',
      5,
    );

    expect(result).toHaveLength(1);
    expect(result[0]!.timestamp).toBe('2026-03-24T14:32:00.000Z');
  });

  it('coerces null Greek columns to 0 without throwing', async () => {
    mockQuery.mockResolvedValueOnce([
      makeRawRow({
        call_charm_oi: null,
        put_charm_oi: null,
        call_delta_oi: null,
      }),
    ]);

    const result = await loadSnapshotHistory(
      '2026-03-24',
      '2026-03-24T14:30:00.000Z',
      1,
    );

    const strike = result[0]!.strikes[0]!;
    expect(strike.callCharmOi).toBe(0);
    expect(strike.putCharmOi).toBe(0);
    expect(strike.callDeltaOi).toBe(0);
  });

  it('reads a Date timestamp (Neon returns TIMESTAMPTZ as a Date) as its ISO string', async () => {
    mockQuery.mockResolvedValueOnce([
      makeRawRow({ timestamp: new Date('2026-03-24T14:30:00.000Z') }),
    ]);

    const result = await loadSnapshotHistory(
      '2026-03-24',
      '2026-03-24T14:30:00.000Z',
      1,
    );

    expect(result).toHaveLength(1);
    expect(result[0]!.timestamp).toBe('2026-03-24T14:30:00.000Z');
  });

  it('logs a failed query and rethrows it, so a read failure is not read as no history', async () => {
    const queryError = new Error('connection reset');
    mockQuery.mockRejectedValueOnce(queryError);

    await expect(
      loadSnapshotHistory('2026-03-24', '2026-03-24T14:30:00.000Z', 10),
    ).rejects.toBe(queryError);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: queryError }),
      'loadSnapshotHistory: gex_strike_0dte query failed',
    );
    // The caller captures what it catches: one event, not two.
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});

// ── writeFeatureRows ────────────────────────────────────────────────────

describe('writeFeatureRows', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // Default: every row gets a unique id back and mode labels alternate
    // per-insert — tests override when they need a specific shape.
    mockQuery.mockImplementation(
      async (_text: string, params: unknown[] = []) => {
        const cols = 31;
        const rowCount = Math.floor(params.length / cols);
        return Array.from({ length: rowCount }, (_v, i) => {
          // Walk the params to find the mode of the i-th row (position 2
          // inside each 31-column block).
          const mode = params[i * cols + 2] as string;
          return { id: i + 1, mode };
        });
      },
    );
  });

  it('returns zeros without calling DB when snapshots is empty', async () => {
    const result = await writeFeatureRows(
      [],
      '2026-03-24',
      '2026-03-24T18:00:00.000Z',
    );
    expect(result.written).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.failed).toBe(false);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns zeros without calling DB when snapshots.length < 2', async () => {
    const snapshots = buildSnapshotHistory(1);
    const result = await writeFeatureRows(
      snapshots,
      '2026-03-24',
      snapshots[0]!.timestamp,
    );
    expect(result.written).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.failed).toBe(false);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('happy path: writes 3 modes of leaderboard rows in a single INSERT', async () => {
    const snapshots = buildSnapshotHistory(5);
    const timestamp = snapshots.at(-1)!.timestamp;
    const result = await writeFeatureRows(snapshots, '2026-03-24', timestamp);

    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sqlText, params] = mockQuery.mock.calls[0]!;
    expect(sqlText).toMatch(/INSERT INTO gex_target_features/);
    expect(sqlText).toMatch(
      /ON CONFLICT \(date, timestamp, mode, strike, math_version\)/,
    );
    expect(sqlText).toMatch(/DO NOTHING/);
    expect(sqlText).toMatch(/RETURNING id, mode/);

    // With 9 strikes × 3 modes we expect 27 flattened rows × 31 cols.
    const p = params as unknown[];
    expect(p.length % 31).toBe(0);
    const rowCount = p.length / 31;
    expect(rowCount).toBe(27);
    expect(result.written).toBe(27);
    expect(result.skipped).toBe(0);
    expect(result.modes.oi.written).toBe(9);
    expect(result.modes.vol.written).toBe(9);
    expect(result.modes.dir.written).toBe(9);
  });

  it('reflects ON CONFLICT skips when the DB returns fewer rows than attempted', async () => {
    const snapshots = buildSnapshotHistory(5);
    mockQuery.mockImplementationOnce(async () => {
      // Pretend only the first 3 oi rows were written — everything else
      // hit the unique constraint.
      return [
        { id: 1, mode: 'oi' },
        { id: 2, mode: 'oi' },
        { id: 3, mode: 'oi' },
      ];
    });

    const result = await writeFeatureRows(
      snapshots,
      '2026-03-24',
      snapshots.at(-1)!.timestamp,
    );

    expect(result.written).toBe(3);
    expect(result.skipped).toBe(24);
    expect(result.modes.oi.written).toBe(3);
    expect(result.modes.oi.skipped).toBe(6);
    expect(result.modes.vol.written).toBe(0);
    expect(result.modes.vol.skipped).toBe(9);
    expect(result.modes.dir.written).toBe(0);
    expect(result.modes.dir.skipped).toBe(9);
  });

  it('reports a rejected insert as failed: zero counts, a warning, one Sentry capture, no re-throw', async () => {
    const snapshots = buildSnapshotHistory(5);
    const insertError = new Error('deadlock detected');
    mockQuery.mockRejectedValueOnce(insertError);

    const result = await writeFeatureRows(
      snapshots,
      '2026-03-24',
      snapshots.at(-1)!.timestamp,
    );

    expect(result.failed).toBe(true);
    expect(result.written).toBe(0);
    expect(result.skipped).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: insertError }),
      'writeFeatureRows: gex_target_features insert failed',
    );
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(insertError, {
      tags: { 'feature.phase': 'insert' },
    });
  });

  it('reports failed: false and captures nothing on a clean write', async () => {
    const snapshots = buildSnapshotHistory(5);

    const result = await writeFeatureRows(
      snapshots,
      '2026-03-24',
      snapshots.at(-1)!.timestamp,
    );

    expect(result.failed).toBe(false);
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('row flattening: identity and Layer 2 columns land in the right slots', async () => {
    const snapshots = buildSnapshotHistory(5);
    const timestamp = snapshots.at(-1)!.timestamp;
    await writeFeatureRows(snapshots, '2026-03-24', timestamp);

    const [, params] = mockQuery.mock.calls[0]!;
    const p = params as unknown[];
    // First row identity block ($1..$5).
    expect(p[0]).toBe('2026-03-24');
    expect(p[1]).toBe(timestamp);
    expect(['oi', 'vol', 'dir']).toContain(p[2]);
    expect(p[3]).toBe('v1');
    expect(typeof p[4]).toBe('number');
    // Layer 2 anchor: gex_dollars at slot $6
    expect(typeof p[5]).toBe('number');
    // Layer 2 tail: nearest-wall block at $28..$31 (pos_dist, pos_gex,
    // neg_dist, neg_gex). The values themselves may be null for a given
    // universe; here we just assert the slot exists by checking that the
    // flattened row length hits exactly 31 columns.
    expect(p.length % 31).toBe(0);
  });

  it('nearest-wall: picks the closest call wall above spot and put wall below spot', async () => {
    // Build a minimal 2-snapshot history where the universe contains
    // clear walls on both sides. The 4-wide positive strike has the
    // largest |gex|, but the 2-wide is geometrically closer — so the
    // nearest-wall logic must pick the close one, not the biggest.
    const baseTime = Date.parse('2026-03-24T18:00:00.000Z');
    const makeStrike = (
      strike: number,
      callGammaOi: number,
      putGammaOi: number,
    ) => ({
      strike,
      price: 5800,
      callGammaOi,
      putGammaOi,
      callGammaVol: 0,
      putGammaVol: 0,
      callGammaAsk: 0,
      callGammaBid: 0,
      putGammaAsk: 0,
      putGammaBid: 0,
      callCharmOi: 0,
      putCharmOi: 0,
      callCharmVol: 0,
      putCharmVol: 0,
      callDeltaOi: 0,
      putDeltaOi: 0,
      callVannaOi: 0,
      putVannaOi: 0,
      callVannaVol: 0,
      putVannaVol: 0,
    });

    const strikes = [
      // Nearest positive wall: strike 5802, small gex
      makeStrike(5802, 50, 0),
      // Bigger positive wall further away
      makeStrike(5804, 1000, 0),
      // Nearest negative wall: strike 5798, small gex
      makeStrike(5798, 0, -60),
      // Bigger negative wall further away
      makeStrike(5796, 0, -900),
    ];

    const snapshots: GexSnapshot[] = [
      {
        timestamp: new Date(baseTime).toISOString(),
        price: 5800,
        strikes,
      },
      {
        timestamp: new Date(baseTime + 60_000).toISOString(),
        price: 5800,
        strikes,
      },
    ];

    await writeFeatureRows(snapshots, '2026-03-24', snapshots[1]!.timestamp);
    expect(mockQuery).toHaveBeenCalledTimes(1);

    const [, params] = mockQuery.mock.calls[0]!;
    const p = params as unknown[];
    // Every row in the same (snapshot × mode) gets identical wall
    // metadata. Slots 28..31 are the nearest wall block for the first
    // row: nearest_pos_wall_dist, nearest_pos_wall_gex,
    // nearest_neg_wall_dist, nearest_neg_wall_gex.
    expect(p[27]).toBe(2); // 5802 − 5800
    expect(typeof p[28]).toBe('number');
    expect((p[28] as number) > 0).toBe(true);
    expect(p[29]).toBe(2); // 5800 − 5798
    expect(typeof p[30]).toBe('number');
    expect((p[30] as number) > 0).toBe(true);
  });

  it('nearest-wall: stores null when no wall exists on a given side', async () => {
    // Universe with ONLY call walls (all above spot, all positive).
    const baseTime = Date.parse('2026-03-24T18:00:00.000Z');
    const makeStrike = (strike: number, callGammaOi: number) => ({
      strike,
      price: 5800,
      callGammaOi,
      putGammaOi: 0,
      callGammaVol: 0,
      putGammaVol: 0,
      callGammaAsk: 0,
      callGammaBid: 0,
      putGammaAsk: 0,
      putGammaBid: 0,
      callCharmOi: 0,
      putCharmOi: 0,
      callCharmVol: 0,
      putCharmVol: 0,
      callDeltaOi: 0,
      putDeltaOi: 0,
      callVannaOi: 0,
      putVannaOi: 0,
      callVannaVol: 0,
      putVannaVol: 0,
    });
    const strikes = [
      makeStrike(5805, 100),
      makeStrike(5810, 200),
      makeStrike(5815, 300),
    ];
    const snapshots: GexSnapshot[] = [
      {
        timestamp: new Date(baseTime).toISOString(),
        price: 5800,
        strikes,
      },
      {
        timestamp: new Date(baseTime + 60_000).toISOString(),
        price: 5800,
        strikes,
      },
    ];

    await writeFeatureRows(snapshots, '2026-03-24', snapshots[1]!.timestamp);

    const [, params] = mockQuery.mock.calls[0]!;
    const p = params as unknown[];
    // Positive wall present (5805 is closest)
    expect(p[27]).toBe(5);
    expect(typeof p[28]).toBe('number');
    // No negative wall on any strike — both neg slots must be null
    expect(p[29]).toBeNull();
    expect(p[30]).toBeNull();
  });
});

// ── writeFeatureRows: scorer and RETURNING edge cases ───────────────────

describe('writeFeatureRows scorer and RETURNING edge cases', () => {
  // Nothing to write and nothing broken: `failed` is false.
  const ZERO_RESULT = {
    written: 0,
    skipped: 0,
    failed: false,
    modes: {
      oi: { written: 0, skipped: 0 },
      vol: { written: 0, skipped: 0 },
      dir: { written: 0, skipped: 0 },
    },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mockQuery.mockImplementation(
      async (_text: string, params: unknown[] = []) => {
        const cols = 31;
        const rowCount = Math.floor(params.length / cols);
        return Array.from({ length: rowCount }, (_v, i) => ({
          id: i + 1,
          mode: params[i * cols + 2] as string,
        }));
      },
    );
  });

  it('reports a scorer that throws as failed: zero counts, a warning naming it, one Sentry capture, no insert', async () => {
    const scorerError = new Error('bad shape');
    vi.mocked(computeGexTarget).mockImplementationOnce(() => {
      throw scorerError;
    });
    const snapshots = buildSnapshotHistory(2);

    const result = await writeFeatureRows(
      snapshots,
      '2026-03-24',
      snapshots[1]!.timestamp,
    );

    expect(result).toEqual({ ...ZERO_RESULT, failed: true });
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      { err: scorerError },
      'writeFeatureRows: computeGexTarget threw',
    );
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(scorerError, {
      tags: { 'feature.phase': 'compute' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('skips a mode whose leaderboard is empty and writes the other two', async () => {
    const actual = await vi.importActual<
      typeof import('../../src/utils/gex-target/index.js')
    >('../../src/utils/gex-target/index.js');
    const snapshots = buildSnapshotHistory(5);
    vi.mocked(computeGexTarget).mockImplementationOnce((history) => ({
      ...actual.computeGexTarget(history),
      oi: { target: null, leaderboard: [] },
    }));

    const result = await writeFeatureRows(
      snapshots,
      '2026-03-24',
      snapshots.at(-1)!.timestamp,
    );

    expect(mockQuery).toHaveBeenCalledTimes(1);
    const params = mockQuery.mock.calls[0]![1] as unknown[];
    const rowModes = Array.from(
      { length: params.length / 31 },
      (_v, i) => params[i * 31 + 2],
    );
    expect(rowModes).toHaveLength(18);
    expect(rowModes).not.toContain('oi');
    expect(result.modes.oi).toEqual({ written: 0, skipped: 0 });
    expect(result.modes.vol).toEqual({ written: 9, skipped: 0 });
    expect(result.modes.dir).toEqual({ written: 9, skipped: 0 });
    expect(result.written).toBe(18);
  });

  it('returns the zero result without a query when every mode has an empty leaderboard', async () => {
    const empty = { target: null, leaderboard: [] };
    vi.mocked(computeGexTarget).mockImplementationOnce(() => ({
      oi: empty,
      vol: empty,
      dir: empty,
    }));
    const snapshots = buildSnapshotHistory(5);

    const result = await writeFeatureRows(
      snapshots,
      '2026-03-24',
      snapshots.at(-1)!.timestamp,
    );

    expect(result).toEqual(ZERO_RESULT);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('counts a RETURNING row with an unknown mode in the total only (known defensive result)', async () => {
    mockQuery.mockImplementationOnce(async () => [
      { id: 1, mode: 'oi' },
      { id: 2, mode: 'zzz' },
    ]);
    const snapshots = buildSnapshotHistory(5);

    const result = await writeFeatureRows(
      snapshots,
      '2026-03-24',
      snapshots.at(-1)!.timestamp,
    );

    expect(result.written).toBe(2);
    expect(result.skipped).toBe(25);
    expect(result.modes.oi.written).toBe(1);
    expect(result.modes.vol.written).toBe(0);
    expect(result.modes.dir.written).toBe(0);
  });
});

// ── coercion helpers ────────────────────────────────────────────────────

describe('coercion helpers', () => {
  it.each([[null], [undefined]])('toIso(%s) is null', (value) => {
    expect(toIso(value)).toBeNull();
  });

  it('toIso hands back a string it cannot parse, unchanged', () => {
    expect(toIso('not a date')).toBe('not a date');
  });

  it.each([[null], [undefined]])('toDateString(%s) is null', (value) => {
    expect(toDateString(value)).toBeNull();
  });

  it('toDateString parses a non-ISO date string to its UTC day', () => {
    expect(toDateString('June 5, 2026 12:00:00 UTC')).toBe('2026-06-05');
  });

  it('toDateString is null for a string that is neither ISO nor parseable', () => {
    expect(toDateString('not a date')).toBeNull();
  });
});

// ── loadStrikeScoreHistory: bulk merge ──────────────────────────────────

describe('loadStrikeScoreHistory bulk merge', () => {
  const TS = '2026-04-08T19:00:00.000Z';

  /** A bulk feature row as the first SELECT returns it. */
  function makeBulkFeatureRow(overrides: Record<string, unknown> = {}) {
    return {
      date: '2026-04-08',
      timestamp: TS,
      mode: 'oi',
      math_version: 'v1',
      strike: '5800',
      gex_dollars: '1200000000',
      net_gex: null,
      call_gex: null,
      put_gex: null,
      call_delta: null,
      put_delta: null,
      delta_gex_1m: null,
      delta_gex_5m: null,
      delta_gex_20m: null,
      delta_gex_60m: null,
      prev_gex_dollars_1m: null,
      prev_gex_dollars_5m: null,
      prev_gex_dollars_10m: null,
      prev_gex_dollars_15m: null,
      prev_gex_dollars_20m: null,
      prev_gex_dollars_60m: null,
      delta_pct_1m: null,
      delta_pct_5m: null,
      delta_pct_20m: null,
      delta_pct_60m: null,
      call_ratio: '0.6',
      charm_net: '5000000',
      delta_net: '2000000000',
      vanna_net: '1500000',
      dist_from_spot: '10',
      spot_price: '5790',
      minutes_after_noon_ct: '60',
      ...overrides,
    };
  }

  /** A raw gex_strike_0dte row as the second SELECT returns it. */
  function makeRawGexRow(overrides: Record<string, unknown> = {}) {
    return {
      timestamp: TS,
      strike: '5800',
      call_gamma_vol: '111',
      put_gamma_vol: '222',
      call_gamma_ask: '10',
      call_gamma_bid: '20',
      put_gamma_ask: '30',
      put_gamma_bid: '40',
      ...overrides,
    };
  }

  async function load(
    featureRows: unknown[],
    rawRows: unknown[],
  ): Promise<GexTargetFeatureRow[]> {
    mockSql.mockReset();
    mockSql.mockResolvedValueOnce(featureRows).mockResolvedValueOnce(rawRows);
    return loadStrikeScoreHistory({
      sql: mockSql as never,
      date: '2026-04-08',
    });
  }

  function at(rows: GexTargetFeatureRow[], strike: string) {
    const row = rows.find((r) => r.strike === strike);
    if (row == null) throw new Error(`no row for strike ${strike}`);
    return row;
  }

  it('scales an oi row by spot x 0.01 for the net, call and put sides', async () => {
    const rows = await load(
      [
        makeBulkFeatureRow({
          net_gex: '1000',
          call_gex: '600',
          put_gex: '400',
          spot_price: '5790',
        }),
      ],
      [],
    );

    const row = at(rows, '5800');
    expect(Number(row.gex_dollars)).toBeCloseTo(57_900, 6);
    expect(Number(row.call_gex_dollars)).toBeCloseTo(34_740, 6);
    expect(Number(row.put_gex_dollars)).toBeCloseTo(23_160, 6);
  });

  it('keeps the stored gex_dollars and zero sides for an oi row whose spot is not a number', async () => {
    const rows = await load(
      [
        makeBulkFeatureRow({
          net_gex: '1000',
          call_gex: '600',
          put_gex: '400',
          spot_price: 'abc',
        }),
      ],
      [],
    );

    const row = at(rows, '5800');
    expect(row.gex_dollars).toBe('1200000000');
    expect(row.call_gex_dollars).toBe(0);
    expect(row.put_gex_dollars).toBe(0);
  });

  it('sums a vol row from the raw call and put gamma', async () => {
    const rows = await load(
      [makeBulkFeatureRow({ mode: 'vol' })],
      [makeRawGexRow()],
    );

    const row = at(rows, '5800');
    expect(row.gex_dollars).toBe(333);
    expect(row.call_gex_dollars).toBe(111);
    expect(row.put_gex_dollars).toBe(222);
  });

  it('falls back to the stored gex_dollars when a vol row has no put gamma', async () => {
    const rows = await load(
      [makeBulkFeatureRow({ mode: 'vol' })],
      [makeRawGexRow({ put_gamma_vol: null })],
    );

    const row = at(rows, '5800');
    expect(row.gex_dollars).toBe('1200000000');
    expect(row.call_gex_dollars).toBe(111);
    expect(row.put_gex_dollars).toBe(0);
  });

  it('reads a missing call side as 0 on one vol row and a missing put side as 0 on another', async () => {
    const rows = await load(
      [
        makeBulkFeatureRow({ mode: 'vol', strike: '5805' }),
        makeBulkFeatureRow({ mode: 'vol', strike: '5810' }),
      ],
      [
        makeRawGexRow({ strike: '5805', call_gamma_vol: null }),
        makeRawGexRow({ strike: '5810', put_gamma_vol: null }),
      ],
    );

    expect(at(rows, '5805').call_gex_dollars).toBe(0);
    expect(at(rows, '5805').put_gex_dollars).toBe(222);
    expect(at(rows, '5810').call_gex_dollars).toBe(111);
    expect(at(rows, '5810').put_gex_dollars).toBe(0);
  });

  it('sums a dir row from the four raw sides, ask plus bid on each', async () => {
    const rows = await load(
      [makeBulkFeatureRow({ mode: 'dir' })],
      [makeRawGexRow()],
    );

    const row = at(rows, '5800');
    expect(row.gex_dollars).toBe(100);
    expect(row.call_gex_dollars).toBe(30);
    expect(row.put_gex_dollars).toBe(70);
  });

  it('falls back to the stored gex_dollars when a dir row misses one of its four sides', async () => {
    const rows = await load(
      [makeBulkFeatureRow({ mode: 'dir' })],
      [makeRawGexRow({ put_gamma_bid: null })],
    );

    const row = at(rows, '5800');
    expect(row.gex_dollars).toBe('1200000000');
    expect(row.call_gex_dollars).toBe(30);
    expect(row.put_gex_dollars).toBe(0);
  });

  it('zeroes the call side of a dir row missing a call bid and the put side of one missing a put ask', async () => {
    const rows = await load(
      [
        makeBulkFeatureRow({ mode: 'dir', strike: '5805' }),
        makeBulkFeatureRow({ mode: 'dir', strike: '5810' }),
      ],
      [
        makeRawGexRow({ strike: '5805', call_gamma_bid: null }),
        makeRawGexRow({ strike: '5810', put_gamma_ask: null }),
      ],
    );

    expect(at(rows, '5805').call_gex_dollars).toBe(0);
    expect(at(rows, '5805').put_gex_dollars).toBe(70);
    expect(at(rows, '5810').call_gex_dollars).toBe(30);
    expect(at(rows, '5810').put_gex_dollars).toBe(0);
  });

  it('leaves a row with an unknown mode on its own values, zero sides, and does not throw', async () => {
    const rows = await load(
      [makeBulkFeatureRow({ mode: 'zzz' })],
      [makeRawGexRow()],
    );

    const row = at(rows, '5800');
    expect(row.gex_dollars).toBe('1200000000');
    expect(row.call_gex_dollars).toBe(0);
    expect(row.put_gex_dollars).toBe(0);
  });

  it('still joins a row on its text key when the strike is not a number', async () => {
    const rows = await load(
      [makeBulkFeatureRow({ mode: 'vol', strike: 'abc' })],
      [makeRawGexRow({ strike: 'abc' })],
    );

    const row = at(rows, 'abc');
    expect(row.gex_dollars).toBe(333);
    expect(row.call_gex_dollars).toBe(111);
  });

  it('does not join a row whose timestamp is missing, and keeps its own values', async () => {
    // The driver should never hand back a null TIMESTAMPTZ (the column is
    // NOT NULL), so this is the defensive path for a payload that did.
    const rows = await load(
      [makeBulkFeatureRow({ mode: 'vol', timestamp: null })],
      [makeRawGexRow({ timestamp: null })],
    );

    const row = at(rows, '5800');
    expect(row.gex_dollars).toBe('1200000000');
    expect(row.call_gex_dollars).toBe(0);
    expect(row.put_gex_dollars).toBe(0);
  });
});

// ── groupRowsByMode ─────────────────────────────────────────────────────

describe('groupRowsByMode', () => {
  const row: GexTargetFeatureRow = {
    date: '2026-04-08',
    timestamp: '2026-04-08T19:00:00.000Z',
    mode: 'oi',
    math_version: 'v1',
    strike: '5800',
    gex_dollars: '1200000000',
    call_gex_dollars: '700000000',
    put_gex_dollars: '500000000',
    call_delta: null,
    put_delta: null,
    delta_gex_1m: null,
    delta_gex_5m: null,
    delta_gex_20m: null,
    delta_gex_60m: null,
    prev_gex_dollars_1m: null,
    prev_gex_dollars_5m: null,
    prev_gex_dollars_10m: null,
    prev_gex_dollars_15m: null,
    prev_gex_dollars_20m: null,
    prev_gex_dollars_60m: null,
    delta_pct_1m: null,
    delta_pct_5m: null,
    delta_pct_20m: null,
    delta_pct_60m: null,
    call_ratio: '0.6',
    charm_net: '5000000',
    delta_net: '2000000000',
    vanna_net: '1500000',
    dist_from_spot: '10',
    spot_price: '5790',
    minutes_after_noon_ct: '60',
  };

  it('drops a row whose mode is not oi, vol or dir', () => {
    const grouped = groupRowsByMode([row, { ...row, mode: 'zzz' }]);

    expect(grouped.oi?.leaderboard).toHaveLength(1);
    expect(grouped.vol).toBeNull();
    expect(grouped.dir).toBeNull();
  });
});
