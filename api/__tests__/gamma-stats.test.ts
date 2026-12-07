// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

// A passthrough, so each loader's own query runs without the retry delays and
// the retry arguments can be read back.
vi.mock('../_lib/db.js', () => ({
  withDbRetry: vi.fn(<T>(fn: () => Promise<T>): Promise<T> => fn()),
}));

import { withDbRetry } from '../_lib/db.js';
import {
  DRIFT_EDGE_RATIO_THRESHOLD,
  DRIFT_MIN_N,
  DRIFT_WIN_RATE_THRESHOLD,
  EXPECTED_EDGE_PTS,
  aggregateFireStats,
  detectDrift,
  loadFireStatsRows,
  loadFiresForExport,
} from '../_lib/gamma-stats.js';
import type { SignalType } from '../_lib/gamma-detector.js';

interface RowSpec {
  signal_type: SignalType;
  ret_30m: number | null;
}

function makeRows(specs: RowSpec[]) {
  return specs.map((s) => ({ signal_type: s.signal_type, ret_30m: s.ret_30m }));
}

const FROM = '2026-04-23';
const TO = '2026-05-21';

describe('aggregateFireStats', () => {
  it('returns zero-state on empty input', () => {
    const stats = aggregateFireStats([], FROM, TO);
    expect(stats.n_total).toBe(0);
    expect(stats.n_with_outcome).toBe(0);
    expect(stats.win_rate).toBeNull();
    expect(stats.mean_edge_pts).toBeNull();
    expect(stats.by_signal).toHaveLength(3);
    for (const s of stats.by_signal) {
      expect(s.n_total).toBe(0);
      expect(s.win_rate).toBeNull();
    }
  });

  it('lists the three signals in a fixed order, whatever order the rows come in', () => {
    // `by_signal` goes out as JSON from the weekly-stats endpoint, and
    // `detectDrift` walks it, so the order of the drift reasons follows it:
    // long call, long put, Monday put-call spread.
    const stats = aggregateFireStats(
      makeRows([
        { signal_type: 'pcs_monday', ret_30m: 1 },
        { signal_type: 'e5_long_put', ret_30m: 1 },
        { signal_type: 'e1_long_call', ret_30m: 1 },
      ]),
      FROM,
      TO,
    );

    expect(stats.by_signal.map((s) => s.signal_type)).toEqual([
      'e1_long_call',
      'e5_long_put',
      'pcs_monday',
    ]);
  });

  it('excludes NULL ret_30m rows from win-rate + mean calculations', () => {
    const rows = makeRows([
      { signal_type: 'e1_long_call', ret_30m: 5 },
      { signal_type: 'e1_long_call', ret_30m: null }, // pending outcome
      { signal_type: 'e1_long_call', ret_30m: -2 },
    ]);
    const stats = aggregateFireStats(rows, FROM, TO);
    expect(stats.n_total).toBe(3);
    expect(stats.n_with_outcome).toBe(2);
    expect(stats.win_rate).toBeCloseTo(0.5, 5);
    expect(stats.mean_edge_pts).toBeCloseTo(1.5, 5); // (5 + -2) / 2
  });

  it('computes per-signal stats independently', () => {
    const rows = makeRows([
      { signal_type: 'e1_long_call', ret_30m: 6 },
      { signal_type: 'e1_long_call', ret_30m: 4 },
      { signal_type: 'e5_long_put', ret_30m: 10 },
      { signal_type: 'e5_long_put', ret_30m: -5 },
      { signal_type: 'pcs_monday', ret_30m: 20 },
    ]);
    const stats = aggregateFireStats(rows, FROM, TO);

    const e1 = stats.by_signal.find((s) => s.signal_type === 'e1_long_call')!;
    expect(e1.n_total).toBe(2);
    expect(e1.win_rate).toBeCloseTo(1.0, 5);
    expect(e1.mean_edge_pts).toBeCloseTo(5, 5);
    expect(e1.edge_ratio).toBeCloseTo(5 / EXPECTED_EDGE_PTS.e1_long_call, 5);

    const e5 = stats.by_signal.find((s) => s.signal_type === 'e5_long_put')!;
    expect(e5.win_rate).toBeCloseTo(0.5, 5);
    expect(e5.mean_edge_pts).toBeCloseTo(2.5, 5);

    const pcs = stats.by_signal.find((s) => s.signal_type === 'pcs_monday')!;
    expect(pcs.n_total).toBe(1);
    expect(pcs.win_rate).toBeCloseTo(1.0, 5);
    expect(pcs.mean_edge_pts).toBeCloseTo(20, 5);
  });

  it('ignores a signal type outside the three in every per-signal row, though the composite still counts it', () => {
    // A defensive arm: migration #179 gives signal_type a CHECK that allows
    // only the three types, so the table cannot hold a fourth today. If the
    // CHECK is ever widened before this module learns the new type, the row is
    // in the composite totals and in none of the three per-signal rows (the
    // loader's SQL has no signal_type filter). The cast stands for that row.
    const rows = [
      ...makeRows([{ signal_type: 'e1_long_call', ret_30m: 5 }]),
      { signal_type: 'e9_unknown' as SignalType, ret_30m: 4 },
    ];

    const stats = aggregateFireStats(rows, FROM, TO);

    expect(stats.n_total).toBe(2);
    expect(stats.n_with_outcome).toBe(2);
    const perSignal = Object.fromEntries(
      stats.by_signal.map((s) => [s.signal_type, s.n_total]),
    );
    expect(perSignal).toEqual({
      e1_long_call: 1,
      e5_long_put: 0,
      pcs_monday: 0,
    });
  });

  it('handles all-NULL ret_30m by reporting nulls but counting n_total', () => {
    const rows = makeRows([
      { signal_type: 'e1_long_call', ret_30m: null },
      { signal_type: 'e1_long_call', ret_30m: null },
    ]);
    const stats = aggregateFireStats(rows, FROM, TO);
    expect(stats.n_total).toBe(2);
    expect(stats.n_with_outcome).toBe(0);
    expect(stats.win_rate).toBeNull();
    expect(stats.mean_edge_pts).toBeNull();
  });
});

describe('detectDrift', () => {
  it('returns null when sample is below the floor (no false alarms early)', () => {
    // 5 fires, all losers — would trip win-rate rule at higher n, but
    // n < DRIFT_MIN_N so we must not fire.
    expect(DRIFT_MIN_N).toBe(10);
    const rows = makeRows([
      { signal_type: 'e1_long_call', ret_30m: -1 },
      { signal_type: 'e1_long_call', ret_30m: -1 },
      { signal_type: 'e1_long_call', ret_30m: -1 },
      { signal_type: 'e1_long_call', ret_30m: -1 },
      { signal_type: 'e1_long_call', ret_30m: -1 },
    ]);
    const stats = aggregateFireStats(rows, FROM, TO);
    expect(detectDrift(stats)).toBeNull();
  });

  it('fires when composite win rate falls below threshold (n >= 10)', () => {
    // 12 outcomes, 50% win rate (under DRIFT_WIN_RATE_THRESHOLD = 0.55).
    expect(DRIFT_WIN_RATE_THRESHOLD).toBe(0.55);
    const rows: RowSpec[] = [];
    for (let i = 0; i < 6; i += 1)
      rows.push({ signal_type: 'e1_long_call', ret_30m: 5 });
    for (let i = 0; i < 6; i += 1)
      rows.push({ signal_type: 'e1_long_call', ret_30m: -1 });
    const stats = aggregateFireStats(makeRows(rows), FROM, TO);
    const drift = detectDrift(stats);
    expect(drift).not.toBeNull();
    expect(drift!.reasons.some((r) => r.includes('win rate'))).toBe(true);
  });

  it('fires when a per-signal edge ratio collapses (n >= 10)', () => {
    // 10 e1 outcomes averaging +1 pt — below 50% of EXPECTED_EDGE_PTS.e1_long_call (5.36).
    expect(DRIFT_EDGE_RATIO_THRESHOLD).toBe(0.5);
    const rows: RowSpec[] = [];
    // 8 wins, 2 losses to keep win rate above the win-rate rule so we
    // isolate the edge-ratio rule specifically.
    for (let i = 0; i < 8; i += 1)
      rows.push({ signal_type: 'e1_long_call', ret_30m: 1.5 });
    for (let i = 0; i < 2; i += 1)
      rows.push({ signal_type: 'e1_long_call', ret_30m: -1 });
    const stats = aggregateFireStats(makeRows(rows), FROM, TO);
    const drift = detectDrift(stats);
    expect(drift).not.toBeNull();
    expect(drift!.reasons.some((r) => r.includes('edge ratio'))).toBe(true);
    expect(drift!.reasons.some((r) => r.includes('e1_long_call'))).toBe(true);
  });

  it('does not fire on a healthy sample matching backtest expectation', () => {
    // 12 e1 outcomes averaging the expected edge (+5.36 ish).
    const rows: RowSpec[] = [];
    for (let i = 0; i < 9; i += 1)
      rows.push({ signal_type: 'e1_long_call', ret_30m: 6 });
    for (let i = 0; i < 3; i += 1)
      rows.push({ signal_type: 'e1_long_call', ret_30m: -1 });
    const stats = aggregateFireStats(makeRows(rows), FROM, TO);
    expect(detectDrift(stats)).toBeNull();
  });
});

// The drift messages print each figure and its threshold at one decimal, and
// the test is on those printed figures: a value that prints equal to its
// threshold is not "below" it ("55.0% < 55%" and "50% < 50%" read as a bug).
describe('detectDrift on the printed figures', () => {
  // 12 e1 outcomes at +6: every one wins and the edge ratio is above its floor,
  // so a case overrides only the figure under test.
  const healthy = () =>
    aggregateFireStats(
      makeRows(
        Array.from({ length: 12 }, () => ({
          signal_type: 'e1_long_call' as const,
          ret_30m: 6,
        })),
      ),
      FROM,
      TO,
    );
  const withWinRate = (winRate: number) => ({
    ...healthy(),
    win_rate: winRate,
  });
  const withEdgeRatio = (edgeRatio: number) => {
    const stats = healthy();
    return {
      ...stats,
      by_signal: stats.by_signal.map((s) =>
        s.signal_type === 'e1_long_call' ? { ...s, edge_ratio: edgeRatio } : s,
      ),
    };
  };

  it('prints a win rate below the floor with the floor at the same precision', () => {
    const drift = detectDrift(withWinRate(0.5494));

    expect(drift?.reasons).toEqual([
      'composite win rate 54.9% < 55.0% threshold (n=12)',
    ]);
  });

  it.each([0.5496, 0.55, 0.5501])(
    'does not fire on a win rate of %s, which prints as 55.0% or more',
    (winRate) => {
      expect(detectDrift(withWinRate(winRate))).toBeNull();
    },
  );

  it('prints an edge ratio below the floor with the floor at the same precision', () => {
    const drift = detectDrift(withEdgeRatio(0.496));

    expect(drift?.reasons).toHaveLength(1);
    expect(drift?.reasons[0]).toContain(
      'e1_long_call edge ratio 49.6% < 50.0% ',
    );
  });

  it.each([0.4996, 0.5, 0.5004])(
    'does not fire on an edge ratio of %s, which prints as 50.0% or more',
    (edgeRatio) => {
      expect(detectDrift(withEdgeRatio(edgeRatio))).toBeNull();
    },
  );
});

describe.each([
  [
    'loadFireStatsRows',
    loadFireStatsRows,
    [{ signal_type: 'e1_long_call', ret_30m: '1.5' }],
  ],
  ['loadFiresForExport', loadFiresForExport, [{ id: 1, is_winner: true }]],
] as const)('%s', (_name, load, rows) => {
  const sqlThatAnswers = (answer: Promise<unknown>) =>
    vi.fn(() => answer) as unknown as Parameters<typeof load>[0];

  beforeEach(() => {
    vi.mocked(withDbRetry).mockClear();
  });

  it('returns the rows it reads, binds the window dates, and retries twice with a 10 s attempt', async () => {
    const sql = sqlThatAnswers(Promise.resolve(rows));

    const out = await load(sql, FROM, TO);

    expect(out).toEqual(rows);
    const mock = sql as unknown as { mock: { calls: unknown[][] } };
    expect(mock.mock.calls).toHaveLength(1);
    // A tagged template call is [strings, ...values].
    expect(mock.mock.calls[0]!.slice(1)).toEqual([FROM, TO]);
    expect(withDbRetry).toHaveBeenCalledWith(expect.any(Function), 2, 10_000);
  });

  it('rejects with the database error, so the cron reports a failure instead of an empty window', async () => {
    const sql = sqlThatAnswers(Promise.reject(new Error('db down')));

    await expect(load(sql, FROM, TO)).rejects.toThrow('db down');
  });
});
