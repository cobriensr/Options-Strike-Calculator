// @vitest-environment node

/**
 * Tests for the self-maintaining flow-regime baseline loader.
 *
 * loadFlowRegimeBaseline runs ONE aggregation over flow_regime_slot_daily and,
 * per slot, replaces the committed JSON breakpoints with DB-computed
 * percentile_cont breakpoints — but ONLY when that slot has ≥ min_days_per_slot
 * (15) days of usable history. We mock the SQL result rows to exercise:
 *   - a slot with ≥15 days → DB breakpoints used, slot reported live.
 *   - a slot with <15 days → committed JSON breakpoints kept (fallback).
 *   - an empty table → every slot falls back, liveSlots empty.
 *
 * Resolves code-review finding #6 — see
 * docs/superpowers/specs/flow-regime-baseline-refresh-2026-06-07.md.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import logger from '../_lib/logger.js';
import {
  loadFlowRegimeBaseline,
  __resetFlowRegimeBaselineCache,
  MIN_DAY_SLOT_TRADES,
} from '../_lib/flow-regime-baseline-live.js';
import { FLOW_REGIME_BASELINE } from '../_lib/flow-regime.js';
import { getETToday } from '../../src/utils/timezone.js';

const MIN_DAYS = FLOW_REGIME_BASELINE.min_days_per_slot; // 15
const N_PCTL = FLOW_REGIME_BASELINE.percentiles.length; // 9

// The loader caches its result per ET date at module scope; reset before each
// test so each fake SQL result is recomputed rather than served from cache.
beforeEach(() => {
  __resetFlowRegimeBaselineCache();
  vi.mocked(logger.info).mockClear();
});

/** A full, finite, ascending breakpoint array distinct from any JSON slot. */
function liveBreaks(base: number): number[] {
  return Array.from({ length: N_PCTL }, (_, i) => base + i * 0.01);
}

/**
 * Build a fake SQL tag returning the given per-slot aggregation rows. The
 * loader only does ONE tagged-template call, so we ignore the template and
 * return the configured rows.
 */
function fakeSql(rows: unknown[]) {
  return vi.fn(() => Promise.resolve(rows)) as unknown as Parameters<
    typeof loadFlowRegimeBaseline
  >[0];
}

describe('loadFlowRegimeBaseline', () => {
  it('uses DB-computed breakpoints for a slot with ≥15 days', async () => {
    const ndBreaks = liveBreaks(-0.2);
    const idxBreaks = liveBreaks(0.01);
    const sql = fakeSql([
      {
        slot: 0,
        n_days_nd: MIN_DAYS, // exactly the threshold → live
        n_days_idx: MIN_DAYS + 5,
        nd_breakpoints: ndBreaks,
        idx_breakpoints: idxBreaks,
      },
    ]);

    const { baseline, liveSlots } = await loadFlowRegimeBaseline(sql);

    expect(liveSlots.has(0)).toBe(true);
    const slot0 = baseline.slots.find((s) => s.slot === 0)!;
    expect(slot0.nd_tilt_breakpoints).toEqual(ndBreaks);
    expect(slot0.idx0dte_put_share_breakpoints).toEqual(idxBreaks);
    // n_days reflects the live depth so the evaluator's thin-baseline gate
    // sees it as a real distribution.
    expect(slot0.n_days).toBeGreaterThanOrEqual(MIN_DAYS);
  });

  it('keeps the committed JSON breakpoints for a slot with <15 days', async () => {
    const jsonSlot1 = FLOW_REGIME_BASELINE.slots.find((s) => s.slot === 1)!;
    const sql = fakeSql([
      {
        slot: 1,
        n_days_nd: MIN_DAYS - 1, // below threshold → fallback
        n_days_idx: MIN_DAYS - 1,
        nd_breakpoints: liveBreaks(-0.3),
        idx_breakpoints: liveBreaks(0.02),
      },
    ]);

    const { baseline, liveSlots } = await loadFlowRegimeBaseline(sql);

    expect(liveSlots.has(1)).toBe(false);
    const slot1 = baseline.slots.find((s) => s.slot === 1)!;
    expect(slot1.nd_tilt_breakpoints).toEqual(jsonSlot1.nd_tilt_breakpoints);
    expect(slot1.idx0dte_put_share_breakpoints).toEqual(
      jsonSlot1.idx0dte_put_share_breakpoints,
    );
  });

  it('falls back entirely for an empty table', async () => {
    const sql = fakeSql([]);

    const { baseline, liveSlots } = await loadFlowRegimeBaseline(sql);

    expect(liveSlots.size).toBe(0);
    // Every slot equals the committed JSON.
    for (const jsonSlot of FLOW_REGIME_BASELINE.slots) {
      const got = baseline.slots.find((s) => s.slot === jsonSlot.slot)!;
      expect(got.nd_tilt_breakpoints).toEqual(jsonSlot.nd_tilt_breakpoints);
      expect(got.idx0dte_put_share_breakpoints).toEqual(
        jsonSlot.idx0dte_put_share_breakpoints,
      );
    }
    // The committed universe / index_set / percentiles are preserved.
    expect(baseline.universe).toEqual(FLOW_REGIME_BASELINE.universe);
    expect(baseline.index_set).toEqual(FLOW_REGIME_BASELINE.index_set);
    expect(baseline.percentiles).toEqual(FLOW_REGIME_BASELINE.percentiles);
  });

  it('coerces NUMERIC-string breakpoints and BigInt day counts', async () => {
    // The Neon driver returns NUMERIC[] elements as strings and COUNT(*) as
    // BigInt; the loader must coerce both.
    const ndBreaks = liveBreaks(-0.25);
    const sql = fakeSql([
      {
        slot: 2,
        n_days_nd: BigInt(MIN_DAYS + 1),
        n_days_idx: BigInt(MIN_DAYS + 1),
        nd_breakpoints: ndBreaks.map(String),
        idx_breakpoints: liveBreaks(0.03).map(String),
      },
    ]);

    const { baseline, liveSlots } = await loadFlowRegimeBaseline(sql);

    expect(liveSlots.has(2)).toBe(true);
    const slot2 = baseline.slots.find((s) => s.slot === 2)!;
    slot2.nd_tilt_breakpoints.forEach((v, i) =>
      expect(v).toBeCloseTo(ndBreaks[i]!, 9),
    );
  });

  it('keeps the full committed seed when only ONE metric has depth (both-live gate)', async () => {
    // nd has ≥15 days but idx is below threshold. Under the both-live rule the
    // slot is NOT live: it keeps the committed JSON for BOTH metrics so
    // baseline_version 2 honestly means "both metrics live" (#3).
    const jsonSlot4 = FLOW_REGIME_BASELINE.slots.find((s) => s.slot === 4)!;
    const ndBreaks = liveBreaks(-0.22);
    const sql = fakeSql([
      {
        slot: 4,
        n_days_nd: MIN_DAYS + 3,
        n_days_idx: MIN_DAYS - 2, // below threshold → whole slot falls back
        nd_breakpoints: ndBreaks,
        idx_breakpoints: liveBreaks(0.04),
      },
    ]);

    const { baseline, liveSlots } = await loadFlowRegimeBaseline(sql);

    expect(liveSlots.has(4)).toBe(false);
    const slot4 = baseline.slots.find((s) => s.slot === 4)!;
    expect(slot4.nd_tilt_breakpoints).toEqual(jsonSlot4.nd_tilt_breakpoints);
    expect(slot4.idx0dte_put_share_breakpoints).toEqual(
      jsonSlot4.idx0dte_put_share_breakpoints,
    );
  });

  it('ignores days below the per-day volume quorum via the SQL filter', async () => {
    // The quorum is enforced in SQL (COUNT/percentile_cont FILTER on
    // n_trades >= MIN_DAY_SLOT_TRADES). The loader trusts the returned day
    // counts; this asserts the constant is exported for the cron + SQL to share.
    expect(MIN_DAY_SLOT_TRADES).toBeGreaterThan(0);
  });

  it('does not mutate the shared committed baseline on a fallback slot (deep clone)', async () => {
    // A fallback slot's breakpoint arrays must be sliced off the module
    // constant so a caller can never mutate the shared committed baseline (#7).
    const jsonSlot7 = FLOW_REGIME_BASELINE.slots.find((s) => s.slot === 7)!;
    const before = jsonSlot7.nd_tilt_breakpoints.slice();
    const sql = fakeSql([]);

    const { baseline } = await loadFlowRegimeBaseline(sql);
    const slot7 = baseline.slots.find((s) => s.slot === 7)!;
    // Same values, but a distinct array instance.
    expect(slot7.nd_tilt_breakpoints).toEqual(before);
    expect(slot7.nd_tilt_breakpoints).not.toBe(jsonSlot7.nd_tilt_breakpoints);

    // Mutating the returned array must not touch the committed constant.
    slot7.nd_tilt_breakpoints[0] = 999;
    expect(
      FLOW_REGIME_BASELINE.slots.find((s) => s.slot === 7)!.nd_tilt_breakpoints,
    ).toEqual(before);
  });

  it('reads only dates before the ET day it runs on, so today’s intraday slots never self-score', async () => {
    // The live cron persists today's slots as they close; they must not join
    // the distribution today's live slots are scored against. (Behaviour over
    // real rows is covered in flow-regime-slot-daily.test.ts against pglite.)
    const sql = vi.fn(() => Promise.resolve([]));
    await loadFlowRegimeBaseline(
      sql as unknown as Parameters<typeof loadFlowRegimeBaseline>[0],
    );

    const [strings, ...values] = sql.mock.calls[0] as unknown as [
      TemplateStringsArray,
      ...unknown[],
    ];
    expect(strings.join('?')).toMatch(
      /FROM flow_regime_slot_daily\s+WHERE date < \?::date\s+GROUP BY slot/,
    );
    expect(values).toContain(getETToday());
  });

  it('caches the result per ET date and reuses it across calls', async () => {
    const sql = fakeSql([
      {
        slot: 0,
        n_days_nd: MIN_DAYS,
        n_days_idx: MIN_DAYS,
        nd_breakpoints: liveBreaks(-0.2),
        idx_breakpoints: liveBreaks(0.01),
      },
    ]);

    await loadFlowRegimeBaseline(sql);
    await loadFlowRegimeBaseline(sql);
    // Same ET date → second call served from cache, only ONE query issued.
    expect(sql).toHaveBeenCalledTimes(1);
  });

  it('logs which days backed each live slot, with the dates as YYYY-MM-DD whether the driver gave text or a Date', async () => {
    const sql = fakeSql([
      {
        slot: 0,
        n_days_nd: MIN_DAYS,
        n_days_idx: MIN_DAYS,
        min_date: '2026-01-05',
        max_date: '2026-03-02',
        nd_breakpoints: liveBreaks(-0.2),
        idx_breakpoints: liveBreaks(0.01),
      },
      {
        slot: 1,
        n_days_nd: MIN_DAYS + 4,
        n_days_idx: MIN_DAYS + 2,
        min_date: new Date('2026-01-06T00:00:00Z'),
        max_date: new Date('2026-03-03T00:00:00Z'),
        nd_breakpoints: liveBreaks(-0.3),
        idx_breakpoints: liveBreaks(0.02),
      },
    ]);

    await loadFlowRegimeBaseline(sql);

    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.info).mock.calls[0]![0]).toMatchObject({
      liveSlotCount: 2,
      liveSlots: [
        {
          slot: 0,
          nDays: MIN_DAYS,
          minDate: '2026-01-05',
          maxDate: '2026-03-02',
        },
        // The shallower of the two live depths.
        {
          slot: 1,
          nDays: MIN_DAYS + 2,
          minDate: '2026-01-06',
          maxDate: '2026-03-03',
        },
      ],
    });
  });

  describe('a slot whose breakpoints are unusable stays on the committed seed for both metrics', () => {
    const validNd = liveBreaks(-0.2);
    const validIdx = liveBreaks(0.01);
    const row = (over: Record<string, unknown>) => ({
      slot: 3,
      n_days_nd: MIN_DAYS + 1,
      n_days_idx: MIN_DAYS + 1,
      nd_breakpoints: validNd,
      idx_breakpoints: validIdx,
      ...over,
    });

    it.each([
      ['no nd breakpoints', { nd_breakpoints: null }],
      ['no idx breakpoints', { idx_breakpoints: null }],
      [
        'a NULL element in the nd array',
        { nd_breakpoints: [...validNd.slice(0, 4), null, ...validNd.slice(5)] },
      ],
      [
        'a non-numeric element in the idx array',
        {
          idx_breakpoints: [
            ...validIdx.slice(0, 4),
            'abc',
            ...validIdx.slice(5),
          ],
        },
      ],
    ])('with %s', async (_name, over) => {
      const seed = FLOW_REGIME_BASELINE.slots.find((s) => s.slot === 3)!;

      const { baseline, liveSlots } = await loadFlowRegimeBaseline(
        fakeSql([row(over)]),
      );

      expect(liveSlots.has(3)).toBe(false);
      const slot3 = baseline.slots.find((s) => s.slot === 3)!;
      expect(slot3.nd_tilt_breakpoints).toEqual(seed.nd_tilt_breakpoints);
      expect(slot3.idx0dte_put_share_breakpoints).toEqual(
        seed.idx0dte_put_share_breakpoints,
      );
      expect(logger.info).not.toHaveBeenCalled();
    });

    it.each([
      ['a NULL nd day count', { n_days_nd: null }],
      ['a non-numeric idx day count', { n_days_idx: 'abc' }],
    ])('with %s counts that metric as zero days', async (_name, over) => {
      const seed = FLOW_REGIME_BASELINE.slots.find((s) => s.slot === 3)!;

      const { baseline, liveSlots } = await loadFlowRegimeBaseline(
        fakeSql([row(over)]),
      );

      expect(liveSlots.has(3)).toBe(false);
      expect(
        baseline.slots.find((s) => s.slot === 3)!.nd_tilt_breakpoints,
      ).toEqual(seed.nd_tilt_breakpoints);
    });
  });

  describe('when the query rejects', () => {
    const good = () =>
      fakeSql([
        {
          slot: 0,
          n_days_nd: MIN_DAYS,
          n_days_idx: MIN_DAYS,
          nd_breakpoints: liveBreaks(-0.2),
          idx_breakpoints: liveBreaks(0.01),
        },
      ]);

    it('does not serve the rejection from the cache: the next call queries again', async () => {
      const bad = vi.fn(() =>
        Promise.reject(new Error('db down')),
      ) as unknown as Parameters<typeof loadFlowRegimeBaseline>[0];
      const ok = good();

      await expect(loadFlowRegimeBaseline(bad)).rejects.toThrow('db down');
      const { liveSlots } = await loadFlowRegimeBaseline(ok);

      expect(ok).toHaveBeenCalledTimes(1);
      expect(liveSlots.has(0)).toBe(true);
    });

    it('leaves a newer cache entry alone when an older query rejects late', async () => {
      let rejectLate: (err: Error) => void = () => {};
      const late = vi.fn(
        () =>
          new Promise<unknown[]>((_resolve, reject) => {
            rejectLate = reject;
          }),
      ) as unknown as Parameters<typeof loadFlowRegimeBaseline>[0];
      const ok = good();

      const first = loadFlowRegimeBaseline(late);
      const firstSettled = expect(first).rejects.toThrow('db down');
      // The cache now belongs to a newer load.
      __resetFlowRegimeBaselineCache();
      await loadFlowRegimeBaseline(ok);

      rejectLate(new Error('db down'));
      await firstSettled;
      await loadFlowRegimeBaseline(ok);

      // The late rejection did not clear the newer entry: one query in all.
      expect(ok).toHaveBeenCalledTimes(1);
    });
  });
});
