import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import {
  useTickerGrouping,
  type TickerGroupingExtract,
  type TickerGroupSortMode,
} from '../useTickerGrouping';
import type { AnchorLegKind } from '../../types/spread-legs';
import type { RollupAlertSummary } from '../../utils/ticker-rollup-aggregates';

// Fixture item shape — minimal stand-in for a LotteryFire / SilentBoomAlert.
interface Fix {
  ticker: string;
  side: 'call' | 'put';
  peak: number | null;
  ms: number;
  intensity: number;
  premium: number;
  entryPrice?: number;
  anchorLegKind?: AnchorLegKind | null;
}

function fix(overrides: Partial<Fix> = {}): Fix {
  return {
    ticker: 'AAPL',
    side: 'call',
    peak: 10,
    ms: 1_700_000_000_000,
    intensity: 1,
    premium: 1_000,
    ...overrides,
  };
}

function extract(item: Fix): TickerGroupingExtract {
  const rollupSummary: RollupAlertSummary = {
    optionType: item.side === 'call' ? 'C' : 'P',
    mktTideDiff: null,
    directionGated: false,
    triggeredAt: Number.isFinite(item.ms)
      ? new Date(item.ms).toISOString()
      : '',
    strike: 100,
    tickerNetFlowAtFire: null,
    premium: item.premium,
    intensity: item.intensity,
    entryPrice: item.entryPrice,
    anchorLegKind: item.anchorLegKind,
  };
  return {
    ticker: item.ticker,
    peakPct: item.peak,
    triggerMs: item.ms,
    rollupSummary,
  };
}

function render(items: readonly Fix[], sortMode: TickerGroupSortMode) {
  return renderHook(() =>
    useTickerGrouping({
      items,
      sortMode,
      extract,
      stormIntensityThreshold: 5,
    }),
  );
}

describe('useTickerGrouping', () => {
  it('groups items by ticker', () => {
    const items = [
      fix({ ticker: 'AAPL', ms: 1 }),
      fix({ ticker: 'TSLA', ms: 2 }),
      fix({ ticker: 'AAPL', ms: 3 }),
    ];
    const { result } = render(items, 'default');
    const tickers = result.current.map((g) => g.ticker).sort();
    expect(tickers).toEqual(['AAPL', 'TSLA']);
    expect(result.current.find((g) => g.ticker === 'AAPL')?.items).toHaveLength(
      2,
    );
    expect(result.current.find((g) => g.ticker === 'TSLA')?.items).toHaveLength(
      1,
    );
  });

  it('sets latestTriggerMs to the max ms in the group', () => {
    const items = [
      fix({ ticker: 'AAPL', ms: 100 }),
      fix({ ticker: 'AAPL', ms: 300 }),
      fix({ ticker: 'AAPL', ms: 200 }),
    ];
    const { result } = render(items, 'default');
    expect(result.current[0]?.latestTriggerMs).toBe(300);
  });

  it('computes peakBest as the max non-null peak', () => {
    const items = [
      fix({ ticker: 'AAPL', peak: 10 }),
      fix({ ticker: 'AAPL', peak: null }),
      fix({ ticker: 'AAPL', peak: 25 }),
    ];
    const { result } = render(items, 'default');
    expect(result.current[0]?.peakBest).toBe(25);
  });

  it('returns peakBest=null when every peak is null', () => {
    const items = [
      fix({ ticker: 'AAPL', peak: null }),
      fix({ ticker: 'AAPL', peak: null }),
    ];
    const { result } = render(items, 'default');
    expect(result.current[0]?.peakBest).toBeNull();
  });

  describe('peak sort', () => {
    it('orders groups by peakBest desc, nulls last', () => {
      const items = [
        fix({ ticker: 'A', peak: 5 }),
        fix({ ticker: 'B', peak: 20 }),
        fix({ ticker: 'C', peak: null }),
      ];
      const { result } = render(items, 'peak');
      expect(result.current.map((g) => g.ticker)).toEqual(['B', 'A', 'C']);
    });

    it('orders within-group items by peak desc too', () => {
      const items = [
        fix({ ticker: 'AAPL', peak: 5, ms: 1 }),
        fix({ ticker: 'AAPL', peak: 20, ms: 2 }),
        fix({ ticker: 'AAPL', peak: 10, ms: 3 }),
      ];
      const { result } = render(items, 'peak');
      expect(result.current[0]?.items.map((f) => f.peak)).toEqual([20, 10, 5]);
    });

    it('tiebreaks equal peakBest by latestTriggerMs desc', () => {
      const items = [
        fix({ ticker: 'A', peak: 10, ms: 100 }),
        fix({ ticker: 'B', peak: 10, ms: 300 }),
      ];
      const { result } = render(items, 'peak');
      expect(result.current.map((g) => g.ticker)).toEqual(['B', 'A']);
    });

    // The engine decides which operand of a comparator is the earlier item,
    // so each case runs with the item that has no peak first and last.
    it.each([
      ['no peak first', [fix({ peak: null, ms: 1 }), fix({ peak: 5, ms: 2 })]],
      ['no peak last', [fix({ peak: 5, ms: 2 }), fix({ peak: null, ms: 1 })]],
    ])(
      'sinks an item with no peak below one with a peak (%s)',
      (_label, items) => {
        const { result } = render(items, 'peak');
        expect(result.current[0]?.items.map((f) => f.peak)).toEqual([5, null]);
      },
    );

    it.each([
      [
        'no peak first',
        [
          fix({ ticker: 'NONE', peak: null, ms: 1 }),
          fix({ ticker: 'SOME', peak: 7, ms: 2 }),
        ],
      ],
      [
        'no peak last',
        [
          fix({ ticker: 'SOME', peak: 7, ms: 2 }),
          fix({ ticker: 'NONE', peak: null, ms: 1 }),
        ],
      ],
    ])(
      'puts a group with no peak below one with a peak (%s)',
      (_label, items) => {
        const { result } = render(items, 'peak');
        expect(result.current.map((g) => g.ticker)).toEqual(['SOME', 'NONE']);
        expect(result.current[1]?.peakBest).toBeNull();
      },
    );
  });

  describe('default sort', () => {
    it('falls back to item-count desc when conviction/storm tie', () => {
      // Default fixture (intensity=1, single item) won't trigger
      // conviction or storm — both groups fall through to count.
      const items = [
        fix({ ticker: 'A', ms: 1 }),
        fix({ ticker: 'B', ms: 2 }),
        fix({ ticker: 'B', ms: 3 }),
      ];
      const { result } = render(items, 'default');
      expect(result.current.map((g) => g.ticker)).toEqual(['B', 'A']);
    });

    it('tiebreaks equal item counts by latestTriggerMs desc', () => {
      const items = [
        fix({ ticker: 'A', ms: 100 }),
        fix({ ticker: 'B', ms: 300 }),
      ];
      const { result } = render(items, 'default');
      expect(result.current.map((g) => g.ticker)).toEqual(['B', 'A']);
    });

    it('leaves within-group order untouched in default mode', () => {
      const items = [
        fix({ ticker: 'AAPL', ms: 300, peak: 5 }),
        fix({ ticker: 'AAPL', ms: 100, peak: 20 }),
        fix({ ticker: 'AAPL', ms: 200, peak: 10 }),
      ];
      const { result } = render(items, 'default');
      // Order preserved: input was [300, 100, 200] by ms
      expect(result.current[0]?.items.map((f) => f.ms)).toEqual([
        300, 100, 200,
      ]);
    });
  });

  describe('time sort', () => {
    // Bug repro from the 2026-06-12 guest screenshot: the feeds'
    // never-vanish kept-set union can interleave rows, so arrival
    // order within a ticker is NOT guaranteed time-desc even though
    // the API's global ORDER BY is. 'time' mode re-sorts each group
    // by triggerMs desc so SB 'newest' / Lottery 'chronological'
    // render newest-first within every ticker group.

    it('orders within-group items by triggerMs desc when supplied out of order', () => {
      const items = [
        fix({ ticker: 'TSLA', ms: 200 }),
        fix({ ticker: 'TSLA', ms: 300 }),
        fix({ ticker: 'TSLA', ms: 100 }),
      ];
      const { result } = render(items, 'time');
      expect(result.current[0]?.items.map((f) => f.ms)).toEqual([
        300, 200, 100,
      ]);
    });

    it('does not mutate the input array', () => {
      const items = [
        fix({ ticker: 'TSLA', ms: 200 }),
        fix({ ticker: 'TSLA', ms: 300 }),
        fix({ ticker: 'TSLA', ms: 100 }),
      ];
      render(items, 'time');
      expect(items.map((f) => f.ms)).toEqual([200, 300, 100]);
    });

    // One non-finite trigger time per case: two would make the comparator
    // subtract -Infinity from -Infinity. Each runs in both input orders so the
    // result does not depend on which operand the engine calls the earlier.
    it.each([
      ['NaN first', [Number.NaN, 100]],
      ['NaN last', [100, Number.NaN]],
      ['Infinity first', [Number.POSITIVE_INFINITY, 100]],
      ['Infinity last', [100, Number.POSITIVE_INFINITY]],
    ])(
      'sinks a non-finite trigger time below a finite one (%s)',
      (_label, times) => {
        const items = times.map((ms) => fix({ ms }));
        const { result } = render(items, 'time');
        const ordered = result.current[0]?.items.map((f) => f.ms);
        expect(ordered?.[0]).toBe(100);
        expect(Number.isFinite(ordered?.[1])).toBe(false);
        expect(result.current[0]?.latestTriggerMs).toBe(100);
      },
    );

    it('keeps the default group-level ordering (count desc then recency)', () => {
      const items = [
        fix({ ticker: 'A', ms: 1_000 }),
        fix({ ticker: 'B', ms: 2 }),
        fix({ ticker: 'B', ms: 3 }),
      ];
      const { result } = render(items, 'time');
      // B wins on item count despite A's later trigger — same
      // group-level rule as 'default' mode.
      expect(result.current.map((g) => g.ticker)).toEqual(['B', 'A']);
    });

    it('default mode preserves arrival order on the same input (metric-mode contract)', () => {
      // Pins the contrast: metric chips (score / spike_ratio / vol_oi)
      // map to 'default' where the API order IS the chosen ordering.
      const items = [
        fix({ ticker: 'TSLA', ms: 200 }),
        fix({ ticker: 'TSLA', ms: 300 }),
        fix({ ticker: 'TSLA', ms: 100 }),
      ];
      const { result } = render(items, 'default');
      expect(result.current[0]?.items.map((f) => f.ms)).toEqual([
        200, 300, 100,
      ]);
    });
  });

  describe('empty input', () => {
    it('returns an empty array', () => {
      const { result } = render([], 'default');
      expect(result.current).toEqual([]);
    });
  });

  describe('NaN safety in caller-provided triggerMs', () => {
    it('treats non-finite triggerMs as 0 in latestTriggerMs reduction', () => {
      // Defense-in-depth: a caller that forgets to validate
      // Date.parse output should not surface NaN as the group's
      // latestTriggerMs. The hook coerces non-finite to 0.
      const items = [
        fix({ ticker: 'AAPL', ms: Number.NaN }),
        fix({ ticker: 'AAPL', ms: 100 }),
      ];
      const { result } = render(items, 'default');
      expect(result.current[0]?.latestTriggerMs).toBe(100);
    });

    it('returns 0 when every triggerMs is non-finite', () => {
      const items = [
        fix({ ticker: 'AAPL', ms: Number.NaN }),
        fix({ ticker: 'AAPL', ms: Number.NaN }),
      ];
      const { result } = render(items, 'default');
      expect(result.current[0]?.latestTriggerMs).toBe(0);
    });
  });

  describe('byte-identical parity with pre-refactor sort orders', () => {
    // Realistic-shape fixtures captured from the pre-Phase-2E useMemo
    // blocks in LotteryFinder + SilentBoom. Each fixture asserts the
    // FULL output (ticker, items count, peakBest, latestTriggerMs,
    // sort order) so any future tweak to the hook's ordering logic
    // is caught.

    it('lottery-shape: peak sort orders three tickers by peak then recency', () => {
      // Mirror of LotteryFinderSection.tsx grouped-by-ticker output
      // for a sortMode='peak' run. AAPL peaks lower than TSLA but
      // its single fire has a later trigger time — so TSLA still
      // wins on peak. AMZN has a null peak and lands last.
      const items = [
        fix({ ticker: 'AAPL', peak: 12, ms: 3_000 }),
        fix({ ticker: 'TSLA', peak: 35, ms: 1_000 }),
        fix({ ticker: 'TSLA', peak: 28, ms: 2_000 }),
        fix({ ticker: 'AMZN', peak: null, ms: 4_000 }),
      ];
      const { result } = render(items, 'peak');
      expect(
        result.current.map((g) => ({
          ticker: g.ticker,
          count: g.items.length,
          peakBest: g.peakBest,
          latestTriggerMs: g.latestTriggerMs,
        })),
      ).toEqual([
        { ticker: 'TSLA', count: 2, peakBest: 35, latestTriggerMs: 2_000 },
        { ticker: 'AAPL', count: 1, peakBest: 12, latestTriggerMs: 3_000 },
        { ticker: 'AMZN', count: 1, peakBest: null, latestTriggerMs: 4_000 },
      ]);
    });

    it('silent-boom-shape: default sort uses count-desc then recency-desc', () => {
      // Mirror of SilentBoomSection.tsx default-sort output. All
      // items are below the conviction/storm thresholds (intensity=1)
      // so groups fall through to count → recency.
      const items = [
        fix({ ticker: 'NVDA', ms: 100 }),
        fix({ ticker: 'NVDA', ms: 200 }),
        fix({ ticker: 'NVDA', ms: 150 }),
        fix({ ticker: 'GOOGL', ms: 500 }),
        fix({ ticker: 'GOOGL', ms: 400 }),
        fix({ ticker: 'META', ms: 1_000 }),
      ];
      const { result } = render(items, 'default');
      expect(
        result.current.map((g) => ({
          ticker: g.ticker,
          count: g.items.length,
          latestTriggerMs: g.latestTriggerMs,
        })),
      ).toEqual([
        { ticker: 'NVDA', count: 3, latestTriggerMs: 200 },
        { ticker: 'GOOGL', count: 2, latestTriggerMs: 500 },
        { ticker: 'META', count: 1, latestTriggerMs: 1_000 },
      ]);
    });

    it('peak sort flips within-group order to peak desc', () => {
      // Verifies within-group reordering — the original code did
      // [...list].sort() only in peak mode and left items untouched
      // in default mode.
      const items = [
        fix({ ticker: 'AAPL', peak: 5, ms: 1 }),
        fix({ ticker: 'AAPL', peak: 30, ms: 2 }),
        fix({ ticker: 'AAPL', peak: 15, ms: 3 }),
        fix({ ticker: 'AAPL', peak: null, ms: 4 }),
      ];
      const { result } = render(items, 'peak');
      expect(result.current[0]?.items.map((f) => f.peak)).toEqual([
        30,
        15,
        5,
        null,
      ]);
    });
  });

  describe('unfilteredItems preserves conviction/storm under filtering', () => {
    // Bug repro from the 2026-05-21 trader feedback session:
    // chip filters used to silently drop the ✦ conviction badge
    // once `fires.length` slipped below 3, even though the underlying
    // ticker had ≥3 clean fires within 15 min earlier in the day.

    function convictionFixture(): Fix[] {
      // 4 same-side fires across distinct strikes within 6 min — clean
      // conviction footprint. Different strikes are required by
      // computeRollupAggregates (single-strike groups have null
      // strikeRange and fail isHighConviction).
      const baseMs = 1_700_000_000_000;
      return [
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms: baseMs,
          intensity: 1,
          premium: 100_000,
          peak: 30,
        }),
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms: baseMs + 60_000,
          intensity: 1,
          premium: 100_000,
          peak: 25,
        }),
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms: baseMs + 180_000,
          intensity: 1,
          premium: 100_000,
          peak: 20,
        }),
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms: baseMs + 360_000,
          intensity: 1,
          premium: 100_000,
          peak: 15,
        }),
      ].map((f, i) => ({ ...f, premium: f.premium + i }));
    }

    function extractMultiStrike(item: Fix, idx: number): TickerGroupingExtract {
      // Override strike so the 4-fire fixture has multiple distinct
      // strikes (required for the strikeRange gate inside
      // isHighConviction). The default extract pins strike=100.
      const base = extract(item);
      return {
        ...base,
        rollupSummary: {
          ...base.rollupSummary,
          strike: 100 + idx,
        },
      };
    }

    it('keeps conviction=true when the displayed subset is filtered below the threshold', () => {
      const full = convictionFixture();
      const filtered = full.slice(0, 1); // 1-of-4 visible — below MIN_FIRES=3
      const { result } = renderHook(() =>
        useTickerGrouping({
          items: filtered,
          unfilteredItems: full,
          sortMode: 'default',
          extract: (item) => extractMultiStrike(item, full.indexOf(item)),
          stormIntensityThreshold: 5,
        }),
      );
      expect(result.current[0]?.ticker).toBe('MSFT');
      expect(result.current[0]?.items).toHaveLength(1);
      expect(result.current[0]?.conviction).toBe(true);
    });

    it('marks a cluster that fired in one instant as conviction (spread 0, owner decision 2026-12-09)', () => {
      const baseMs = 1_700_000_000_000;
      const items: Fix[] = [0, 1, 2].map((i) =>
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms: baseMs,
          intensity: 1,
          premium: 100_000 + i,
          peak: 30,
        }),
      );
      const { result } = renderHook(() =>
        useTickerGrouping({
          items,
          unfilteredItems: items,
          sortMode: 'default',
          extract: (item) => extractMultiStrike(item, items.indexOf(item)),
          stormIntensityThreshold: 5,
        }),
      );
      expect(result.current[0]?.conviction).toBe(true);
      // The past-tense window finds the same cluster.
      expect(result.current[0]?.wasConvictionAt).toBe(baseMs);
      expect(result.current[0]?.wasConvictionFireCount).toBe(3);
    });

    // Owner decision 2026-12-09 ("exclude multi-leg"): the legs of one
    // multi-leg order are one fire, so one 3-leg order is not a cluster. The
    // projection carries `anchorLegKind` into the rollup summary; the hook
    // then reads one distinct-print count for every conviction path.
    describe('multi-leg orders count as one fire', () => {
      // 09:30 CT, before the strong tier's PM cutoff, with cheap entries: a
      // cluster that counts as conviction here is also strong conviction.
      const baseMs = Date.parse('2026-05-08T14:30:00Z');
      const printAt = (
        ms: number,
        premium: number,
        anchorLegKind: AnchorLegKind,
      ) =>
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms,
          premium,
          entryPrice: 0.5,
          anchorLegKind,
        });
      const legAt = (ms: number, premium: number) =>
        printAt(ms, premium, 'multi_leg');

      // Two multi-leg orders (two legs each) plus one single fire: five rows
      // but three prints, inside six minutes.
      const twoOrdersAndASingle = () => [
        legAt(baseMs, 100_000),
        legAt(baseMs, 100_001),
        legAt(baseMs + 120_000, 100_002),
        legAt(baseMs + 120_000, 100_003),
        printAt(baseMs + 360_000, 100_004, 'single'),
      ];

      function group(items: Fix[], withUnfiltered = true) {
        const { result } = renderHook(() =>
          useTickerGrouping({
            items,
            ...(withUnfiltered && { unfilteredItems: items }),
            sortMode: 'default',
            extract: (item) => extractMultiStrike(item, items.indexOf(item)),
            stormIntensityThreshold: 5,
          }),
        );
        return result.current[0];
      }

      it('is not conviction for one 3-leg order in one instant, and finds no window', () => {
        const g = group([
          legAt(baseMs, 100_000),
          legAt(baseMs, 100_001),
          legAt(baseMs, 100_002),
        ]);
        expect(g?.conviction).toBe(false);
        expect(g?.strongConviction).toBe(false);
        expect(g?.wasConvictionAt).toBeNull();
        expect(g?.wasConvictionFireCount).toBe(0);
      });

      it('is conviction, and strong conviction, for two multi-leg orders plus one single fire, counting 3 fires in the window', () => {
        const g = group(twoOrdersAndASingle());
        expect(g?.conviction).toBe(true);
        expect(g?.strongConviction).toBe(true);
        expect(g?.wasConvictionAt).toBe(baseMs);
        expect(g?.wasConvictionFireCount).toBe(3);
      });

      it('applies the same count to the displayed set when unfilteredItems is omitted', () => {
        const oneOrder = group(
          [
            legAt(baseMs, 100_000),
            legAt(baseMs, 100_001),
            legAt(baseMs, 100_002),
          ],
          false,
        );
        expect(oneOrder?.conviction).toBe(false);
        expect(oneOrder?.strongConviction).toBe(false);

        const mixed = group(twoOrdersAndASingle(), false);
        expect(mixed?.conviction).toBe(true);
        expect(mixed?.strongConviction).toBe(true);
      });
    });

    it('drops conviction when unfilteredItems is omitted (back-compat)', () => {
      const full = convictionFixture();
      const filtered = full.slice(0, 1);
      const { result } = renderHook(() =>
        useTickerGrouping({
          items: filtered,
          // unfilteredItems intentionally omitted
          sortMode: 'default',
          extract: (item) => extractMultiStrike(item, full.indexOf(item)),
          stormIntensityThreshold: 5,
        }),
      );
      expect(result.current[0]?.conviction).toBe(false);
    });

    it('peakBest + latestTriggerMs still reflect the FILTERED set, not the unfiltered', () => {
      const full = convictionFixture(); // peaks 30, 25, 20, 15
      const filtered = [full[3]!]; // only the last fire (peak=15)
      const { result } = renderHook(() =>
        useTickerGrouping({
          items: filtered,
          unfilteredItems: full,
          sortMode: 'default',
          extract: (item) => extractMultiStrike(item, full.indexOf(item)),
          stormIntensityThreshold: 5,
        }),
      );
      // peakBest reflects the visible subset, not unfiltered max
      expect(result.current[0]?.peakBest).toBe(15);
    });

    describe('group order: conviction, then storm, then item count', () => {
      const msft = convictionFixture();
      /** Five calls on one strike: more items than MSFT, but no conviction. */
      const aapl = Array.from({ length: 5 }, (_, i) =>
        fix({ ticker: 'AAPL', ms: 1_700_000_000_000 + i * 1_000 }),
      );
      /** One print loud enough to be a storm, and nothing else. */
      const loud = [fix({ ticker: 'LOUD', intensity: 10 })];
      /** Three quiet calls on one strike: no conviction, no storm. */
      const quiet = Array.from({ length: 3 }, (_, i) =>
        fix({ ticker: 'QUIET', ms: 1_700_000_000_000 + i * 1_000 }),
      );

      const extractAny = (item: Fix): TickerGroupingExtract =>
        item.ticker === 'MSFT'
          ? extractMultiStrike(item, msft.indexOf(item))
          : extract(item);

      /** The groups, ordered, for `first` then `second` and the reverse. */
      function bothOrders(
        first: readonly Fix[],
        second: readonly Fix[],
        sortMode: TickerGroupSortMode,
      ) {
        return [
          [...first, ...second],
          [...second, ...first],
        ].map((items) => {
          const { result } = renderHook(() =>
            useTickerGrouping({
              items,
              sortMode,
              extract: extractAny,
              stormIntensityThreshold: 5,
            }),
          );
          return result.current;
        });
      }

      it('the premises hold: only MSFT has conviction, only LOUD is a storm', () => {
        const [groups] = bothOrders(
          [...msft, ...aapl],
          [...loud, ...quiet],
          'default',
        );
        const flags = Object.fromEntries(
          (groups ?? []).map((g) => [g.ticker, [g.conviction, g.storm]]),
        );

        expect(flags).toEqual({
          MSFT: [true, false],
          AAPL: [false, false],
          LOUD: [false, true],
          QUIET: [false, false],
        });
      });

      it.each<TickerGroupSortMode>(['default', 'time'])(
        'puts a group with conviction above a larger one without it (%s)',
        (sortMode) => {
          for (const groups of bothOrders(msft, aapl, sortMode)) {
            expect(groups.map((g) => g.ticker)).toEqual(['MSFT', 'AAPL']);
          }
        },
      );

      it.each<TickerGroupSortMode>(['default', 'time'])(
        'puts a storm above a larger group without one (%s)',
        (sortMode) => {
          for (const groups of bothOrders(loud, quiet, sortMode)) {
            expect(groups.map((g) => g.ticker)).toEqual(['LOUD', 'QUIET']);
          }
        },
      );

      it('puts conviction above a storm', () => {
        for (const groups of bothOrders(msft, loud, 'default')) {
          expect(groups.map((g) => g.ticker)).toEqual(['MSFT', 'LOUD']);
        }
      });
    });
  });

  describe('wasConvictionAt past-tense conviction window', () => {
    function extractMultiStrike(item: Fix, idx: number): TickerGroupingExtract {
      const base = extract(item);
      return {
        ...base,
        rollupSummary: { ...base.rollupSummary, strike: 100 + idx },
      };
    }

    it('exposes the earliest qualifying window first-fire ms when conviction has since dropped', () => {
      // 3 same-side puts in the first 6 minutes (qualifying window),
      // then a 4th fire ~30 minutes later — pushes spreadMinutes past
      // the 15-min cap → live conviction false, but wasConvictionAt
      // points at the early cluster's first fire.
      const baseMs = 1_700_000_000_000;
      const items: Fix[] = [
        fix({ ticker: 'MSFT', side: 'put', ms: baseMs, premium: 100_000 }),
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms: baseMs + 60_000,
          premium: 100_000,
        }),
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms: baseMs + 360_000,
          premium: 100_000,
        }),
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms: baseMs + 30 * 60_000,
          premium: 100_000,
        }),
      ];
      const { result } = renderHook(() =>
        useTickerGrouping({
          items,
          unfilteredItems: items,
          sortMode: 'default',
          extract: (item) => extractMultiStrike(item, items.indexOf(item)),
          stormIntensityThreshold: 5,
        }),
      );
      const g = result.current[0];
      expect(g?.conviction).toBe(false);
      expect(g?.wasConvictionAt).toBe(baseMs);
      expect(g?.wasConvictionFireCount).toBe(3);
    });

    it('is null when the ticker never met the conviction gate', () => {
      const baseMs = 1_700_000_000_000;
      const items: Fix[] = [
        fix({ ticker: 'AAPL', ms: baseMs, premium: 1_000 }),
        fix({ ticker: 'AAPL', ms: baseMs + 60_000, premium: 1_000 }),
      ];
      const { result } = renderHook(() =>
        useTickerGrouping({
          items,
          unfilteredItems: items,
          sortMode: 'default',
          extract: (item) => extractMultiStrike(item, items.indexOf(item)),
          stormIntensityThreshold: 5,
        }),
      );
      expect(result.current[0]?.wasConvictionAt).toBeNull();
      expect(result.current[0]?.wasConvictionFireCount).toBe(0);
    });

    it('is null when unfilteredItems is omitted (back-compat)', () => {
      const baseMs = 1_700_000_000_000;
      const items: Fix[] = [
        fix({ ticker: 'MSFT', side: 'put', ms: baseMs, premium: 100_000 }),
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms: baseMs + 60_000,
          premium: 100_000,
        }),
        fix({
          ticker: 'MSFT',
          side: 'put',
          ms: baseMs + 360_000,
          premium: 100_000,
        }),
      ];
      const { result } = renderHook(() =>
        useTickerGrouping({
          items,
          sortMode: 'default',
          extract: (item) => extractMultiStrike(item, items.indexOf(item)),
          stormIntensityThreshold: 5,
        }),
      );
      expect(result.current[0]?.wasConvictionAt).toBeNull();
    });
  });

  describe('clusterStrikes upstream reduction', () => {
    // Cluster-badge state is computed upstream against the UNFILTERED
    // set so filter chips that hide individual rows (e.g. the TAKE-IT
    // floor) can't silently erase the violet 🎰 OTM SWEEP badge on a
    // ticker whose cluster members all fall below the floor. Mirrors
    // the conviction/storm upstream-computation pattern.

    function extractWithCluster(
      item: Fix,
      clusterStrikeCount: number,
    ): TickerGroupingExtract {
      return { ...extract(item), clusterStrikeCount };
    }

    it('reduces clusterStrikes to the per-ticker max across the unfiltered set', () => {
      const items = [
        fix({ ticker: 'META', ms: 1 }),
        fix({ ticker: 'META', ms: 2 }),
        fix({ ticker: 'META', ms: 3 }),
      ];
      const counts = [3, 5, 2];
      const { result } = renderHook(() =>
        useTickerGrouping({
          items,
          unfilteredItems: items,
          sortMode: 'default',
          extract: (item) =>
            extractWithCluster(item, counts[items.indexOf(item)] ?? 0),
          stormIntensityThreshold: 5,
        }),
      );
      expect(result.current[0]?.clusterStrikes).toBe(5);
    });

    it('keeps clusterStrikes from the UNFILTERED set when the displayed subset is filtered down', () => {
      // Real-world flow: TAKE-IT floor hides the only cluster member
      // (count=4) from the visible page but the underlying ticker is
      // still genuinely a clustered sweep. Badge must survive.
      const fullItems = [
        fix({ ticker: 'META', ms: 1 }), // cluster member
        fix({ ticker: 'META', ms: 2 }), // non-cluster
        fix({ ticker: 'META', ms: 3 }), // non-cluster
      ];
      const counts = [4, 0, 0];
      const filtered = fullItems.slice(1); // drops the cluster member
      const { result } = renderHook(() =>
        useTickerGrouping({
          items: filtered,
          unfilteredItems: fullItems,
          sortMode: 'default',
          extract: (item) =>
            extractWithCluster(item, counts[fullItems.indexOf(item)] ?? 0),
          stormIntensityThreshold: 5,
        }),
      );
      expect(result.current[0]?.clusterStrikes).toBe(4);
    });

    it('falls back to the filtered set when unfilteredItems is omitted (back-compat)', () => {
      const items = [fix({ ticker: 'META', ms: 1 })];
      const { result } = renderHook(() =>
        useTickerGrouping({
          items,
          // unfilteredItems intentionally omitted
          sortMode: 'default',
          extract: (item) => extractWithCluster(item, 3),
          stormIntensityThreshold: 5,
        }),
      );
      expect(result.current[0]?.clusterStrikes).toBe(3);
    });

    it('returns 0 when no items carry a clusterStrikeCount projection', () => {
      const items = [
        fix({ ticker: 'META', ms: 1 }),
        fix({ ticker: 'META', ms: 2 }),
      ];
      const { result } = renderHook(() =>
        useTickerGrouping({
          items,
          unfilteredItems: items,
          sortMode: 'default',
          // extract omits clusterStrikeCount entirely — equivalent to
          // an item that simply isn't part of a cluster.
          extract: (item) => extract(item),
          stormIntensityThreshold: 5,
        }),
      );
      expect(result.current[0]?.clusterStrikes).toBe(0);
    });
  });

  describe('stable extract identity is not required', () => {
    it('does not rerun the memo when extract changes ref but items/sortMode stay', () => {
      // Without the extractRef trick, a new `extract` ref each render
      // would invalidate the memo. Here we re-render with a fresh
      // closure each time and assert the output is deeply equal —
      // proxy for "the memoized work was reused or at least produced
      // the same shape."
      const items = [fix({ ticker: 'A', ms: 1 }), fix({ ticker: 'B', ms: 2 })];
      const { result, rerender } = renderHook(() =>
        useTickerGrouping({
          items,
          sortMode: 'default',
          extract: (item) => extract(item),
          stormIntensityThreshold: 5,
        }),
      );
      const first = result.current;
      rerender();
      expect(result.current.map((g) => g.ticker)).toEqual(
        first.map((g) => g.ticker),
      );
    });
  });
});
