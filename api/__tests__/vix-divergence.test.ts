// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * Fixed "now" used by every test in this file. The mock keys off
 * `Date.now() - atIso` to bucket queries into latest vs 5-min-prior;
 * freezing the clock keeps that deterministic across slow CI runs.
 */
const FIXED_NOW = new Date('2026-04-18T15:30:00.000Z');

const mockSql = vi.fn();

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import logger from '../_lib/logger.js';
import {
  computeVixSpxDivergence,
  formatVixDivergenceForClaude,
} from '../_lib/vix-divergence.js';

/**
 * The helper issues four queries in parallel:
 *   1. VIX at now       (market_snapshots)
 *   2. VIX at now - 5m  (market_snapshots)
 *   3. SPX at now       (spx_candles_1m)
 *   4. SPX at now - 5m  (spx_candles_1m)
 *
 * We identify which query is which by sniffing the SQL template
 * strings (VIX queries contain "market_snapshots", SPX queries contain
 * "spx_candles_1m") and find the `at` parameter (latest vs 5-min
 * prior) by scanning params for the first ISO-timestamp string.
 */

interface Stub {
  source: 'vix' | 'spx';
  lookbackMs: 0 | 300_000;
  value: number | null;
  /**
   * The slot of the VIX snapshot the read returns. Defaults to the read's own
   * instant (a live save made right then); a later or earlier one models a
   * snapshot that was saved before the read.
   */
  slotAt?: Date;
}

const ISO_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function firstIsoParam(params: unknown[]): string | null {
  for (const p of params) {
    if (typeof p === 'string' && ISO_REGEX.test(p)) return p;
  }
  return null;
}

const CT_CLOCK = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Chicago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/**
 * The market_snapshots row a live save at `at` would be: its CT date and the
 * label for its CT clock, which the reader turns back into the slot instant.
 */
function snapshotRowAt(at: Date, vix: number | string) {
  const p = Object.fromEntries(
    CT_CLOCK.formatToParts(at).map((part) => [part.type, part.value]),
  );
  const hour24 = Number(p.hour) % 24;
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return {
    vix: String(vix),
    snapshot_date: `${p.year}-${p.month}-${p.day}`,
    entry_time: `${hour12}:${p.minute} ${hour24 >= 12 ? 'PM' : 'AM'} CT`,
  };
}

function stub(stubs: Stub[]) {
  mockSql.mockImplementation(
    async (strings: TemplateStringsArray, ...params: unknown[]) => {
      const sqlText = strings.join('');
      const source: 'vix' | 'spx' = sqlText.includes('market_snapshots')
        ? 'vix'
        : 'spx';
      const atIso = firstIsoParam(params);
      if (!atIso) return [];
      const at = new Date(atIso);
      const diff = Date.now() - at.getTime();
      const lookbackMs: 0 | 300_000 = diff < 150_000 ? 0 : 300_000;

      const match = stubs.find(
        (s) => s.source === source && s.lookbackMs === lookbackMs,
      );
      if (!match || match.value == null) return [];
      return source === 'vix'
        ? [snapshotRowAt(match.slotAt ?? at, match.value)]
        : [{ close: String(match.value) }];
    },
  );
}

describe('computeVixSpxDivergence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('flags divergence when VIX > 3% and SPX < 0.1%', async () => {
    stub([
      { source: 'vix', lookbackMs: 0, value: 20.6 },
      { source: 'vix', lookbackMs: 300_000, value: 20.0 }, // +3.0% (just at threshold)
      { source: 'spx', lookbackMs: 0, value: 5001 },
      { source: 'spx', lookbackMs: 300_000, value: 5000 }, // +0.02%
    ]);
    const now = FIXED_NOW;

    // Use a slightly larger VIX move to clear the strict > threshold
    stub([
      { source: 'vix', lookbackMs: 0, value: 20.8 }, // +4.0%
      { source: 'vix', lookbackMs: 300_000, value: 20.0 },
      { source: 'spx', lookbackMs: 0, value: 5001 }, // +0.02%
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(now);
    expect(result).not.toBeNull();
    expect(result!.triggered).toBe(true);
    expect(result!.vixRet!).toBeGreaterThan(0.03);
    expect(Math.abs(result!.spxRet5m!)).toBeLessThan(0.001);
  });

  it('finds the SPX bar from two minutes back in the first seconds of a minute', async () => {
    // fetch-spx-candles-1m writes a minute only after it closes, so at
    // 15:30:05 the newest SPX row can be 15:28 (15:29 lands seconds later,
    // or a run later when UW is slow). A 2-min window misses it.
    const now = new Date('2026-04-18T15:30:05.000Z');
    vi.setSystemTime(now);
    const closes = [20, 21, 22, 23, 24, 25, 26, 27, 28].map((m) => ({
      ts: Date.UTC(2026, 3, 18, 15, m),
      close: 4996 + (m - 20), // 15:25 → 5001, 15:28 → 5004
    }));
    mockSql.mockImplementation(
      async (strings: TemplateStringsArray, ...params: unknown[]) => {
        if (strings.join('').includes('market_snapshots')) return [];
        // Bound in order: dates, at, earliest.
        const at = Date.parse(params[1] as string);
        const earliest = Date.parse(params[2] as string);
        const hit = closes
          .filter((c) => c.ts <= at && c.ts >= earliest)
          .sort((a, b) => b.ts - a.ts)[0];
        return hit ? [{ close: String(hit.close) }] : [];
      },
    );

    const result = await computeVixSpxDivergence(now);

    expect(result).not.toBeNull();
    expect(result!.spxRet5m).toBeCloseTo((5004 - 5001) / 5001, 10);
    expect(result!.vixRet).toBeNull();
  });

  // The staleness windows reach back across ET midnight, where the
  // date = ANY(...) filter has to carry both ET dates or it drops the
  // pre-midnight bars.
  it('carries both ET dates for a window that straddles ET midnight', async () => {
    // 00:05 EDT on 04-21. VIX looks back 10 min (23:55 EDT 04-20), SPX 3 min
    // (00:02 EDT 04-21); the 5-min-prior SPX window starts 23:57 EDT 04-20.
    const midnightNow = new Date('2026-04-21T04:05:00.000Z');
    vi.setSystemTime(midnightNow);
    stub([
      { source: 'vix', lookbackMs: 0, value: 20.8 },
      { source: 'vix', lookbackMs: 300_000, value: 20.0 },
      { source: 'spx', lookbackMs: 0, value: 5001 },
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(midnightNow);

    // Calls go out in order: VIX now, VIX prior, SPX now, SPX prior.
    const dates = mockSql.mock.calls.map((call) => call[1] as string[]);
    expect(dates).toEqual([
      ['2026-04-20', '2026-04-21'],
      ['2026-04-20', '2026-04-21'],
      ['2026-04-21'],
      ['2026-04-20', '2026-04-21'],
    ]);
    // And the window still computes both returns.
    expect(result).not.toBeNull();
    expect(result!.vixRet).toBeCloseTo(0.04, 10);
    expect(result!.spxRet5m).toBeCloseTo(0.0002, 10);
    expect(result!.triggered).toBe(true);
  });

  it('does not flag when SPX moves are large (both moving together)', async () => {
    stub([
      { source: 'vix', lookbackMs: 0, value: 21.0 }, // +5%
      { source: 'vix', lookbackMs: 300_000, value: 20.0 },
      { source: 'spx', lookbackMs: 0, value: 4975 }, // -0.5% — big move
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.triggered).toBe(false);
  });

  it('does not flag when VIX move is small', async () => {
    stub([
      { source: 'vix', lookbackMs: 0, value: 20.1 }, // +0.5%
      { source: 'vix', lookbackMs: 300_000, value: 20.0 },
      { source: 'spx', lookbackMs: 0, value: 5001 },
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.triggered).toBe(false);
  });

  it('returns null when both sources have no data', async () => {
    stub([]);
    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).toBeNull();
  });

  it('treats a snapshot whose label is not a clock time as a missing VIX', async () => {
    // The reader ranks rows by the slot their entry_time names; "pre-market"
    // names none, so the row is no VIX reading. SPX still computes.
    mockSql.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('').includes('market_snapshots')
        ? [
            {
              vix: '25',
              snapshot_date: '2026-04-18',
              entry_time: 'pre-market',
            },
          ]
        : [{ close: '5000' }],
    );

    const result = await computeVixSpxDivergence(FIXED_NOW);

    expect(result).not.toBeNull();
    expect(result!.vixRet).toBeNull();
    expect(result!.spxRet5m).toBe(0);
    // "pre-market" is the one label that is expected to go: no warning.
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns about a snapshot label the parser does not know, and drops the row', async () => {
    // A format the app might start writing ("9:30 AM CST"): every live row
    // would be dropped, so the drop must be visible, not a quiet missing VIX.
    mockSql.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('').includes('market_snapshots')
        ? [
            {
              vix: '25',
              snapshot_date: '2026-04-18',
              entry_time: '9:30 AM CST',
            },
          ]
        : [{ close: '5000' }],
    );

    const result = await computeVixSpxDivergence(FIXED_NOW);

    expect(result!.vixRet).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ count: 1, samples: ['9:30 AM CST'] }),
      'market_snapshots rows dropped: entry_time did not parse',
    );
  });

  it('surfaces a rejected VIX query to the caller, not as a missing reading', async () => {
    mockSql.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join('').includes('market_snapshots')) {
        throw new Error('connection lost');
      }
      return [{ close: '5000' }];
    });

    await expect(computeVixSpxDivergence(FIXED_NOW)).rejects.toThrow(
      'connection lost',
    );
  });

  // A NUMERIC column can hold 'NaN'. The reader drops it as missing, so the
  // one return it feeds is null and the other side still computes.
  it.each([
    {
      broken: 'VIX',
      vixNow: Number.NaN,
      spxNow: 5001,
      vixRet: null,
      spxRet: 5001 / 5000 - 1,
    },
    {
      broken: 'SPX',
      vixNow: 20.8,
      spxNow: Number.NaN,
      vixRet: 20.8 / 20 - 1,
      spxRet: null,
    },
  ])(
    'treats a $broken reading that is not a number as missing',
    async ({ vixNow, spxNow, vixRet, spxRet }) => {
      stub([
        { source: 'vix', lookbackMs: 0, value: vixNow },
        { source: 'vix', lookbackMs: 300_000, value: 20.0 },
        { source: 'spx', lookbackMs: 0, value: spxNow },
        { source: 'spx', lookbackMs: 300_000, value: 5000 },
      ]);

      const result = await computeVixSpxDivergence(FIXED_NOW);

      expect(result).not.toBeNull();
      expect(result!.vixRet).toBe(vixRet);
      expect(result!.spxRet5m).toBe(spxRet);
      expect(result!.triggered).toBe(false);
    },
  );

  it('returns a result with vixRet=null when only SPX has data', async () => {
    stub([
      { source: 'spx', lookbackMs: 0, value: 5001 },
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.vixRet).toBeNull();
    expect(result!.vixGapMinutes).toBeNull();
    expect(result!.spxRet5m).not.toBeNull();
    expect(result!.triggered).toBe(false);
  });

  it('returns a result with spxRet5m=null when only VIX has data', async () => {
    stub([
      { source: 'vix', lookbackMs: 0, value: 20.8 },
      { source: 'vix', lookbackMs: 300_000, value: 20.0 },
    ]);

    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.spxRet5m).toBeNull();
    expect(result!.vixRet).not.toBeNull();
    expect(result!.triggered).toBe(false);
  });

  it('handles zero prior VIX safely (no divide-by-zero)', async () => {
    stub([
      { source: 'vix', lookbackMs: 0, value: 20 },
      { source: 'vix', lookbackMs: 300_000, value: 0 },
      { source: 'spx', lookbackMs: 0, value: 5000 },
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ]);

    const result = await computeVixSpxDivergence(FIXED_NOW);
    expect(result).not.toBeNull();
    expect(result!.vixRet).toBeNull();
    // No return, so no gap to label it with.
    expect(result!.vixGapMinutes).toBeNull();
    expect(result!.triggered).toBe(false);
  });

  // The thresholds are the ones the prompt states (VIX |return| > 3%, SPX
  // |return| < 0.1%): the VIX leg now spans two snapshots, but the trigger rule
  // did not move. Values sit clear of the exact edge, where 20.6 / 20 - 1 is
  // 0.030000000000000027 in floating point.
  it.each([
    { vixNow: 20.62, spxNow: 5004, triggered: true, why: 'VIX +3.1%' },
    { vixNow: 19.38, spxNow: 5004, triggered: true, why: 'VIX -3.1%' },
    { vixNow: 20.58, spxNow: 5004, triggered: false, why: 'VIX +2.9%' },
    { vixNow: 19.42, spxNow: 5004, triggered: false, why: 'VIX -2.9%' },
    { vixNow: 20.62, spxNow: 4996, triggered: true, why: 'SPX -0.08%' },
    { vixNow: 20.62, spxNow: 5006, triggered: false, why: 'SPX +0.12%' },
    { vixNow: 20.62, spxNow: 4994, triggered: false, why: 'SPX -0.12%' },
  ])(
    'triggers $triggered at $why (3% and 0.1% unchanged)',
    async ({ vixNow, spxNow, triggered }) => {
      stub([
        { source: 'vix', lookbackMs: 0, value: vixNow },
        { source: 'vix', lookbackMs: 300_000, value: 20 },
        { source: 'spx', lookbackMs: 0, value: spxNow },
        { source: 'spx', lookbackMs: 300_000, value: 5000 },
      ]);

      const result = await computeVixSpxDivergence(FIXED_NOW);

      expect(result!.triggered).toBe(triggered);
    },
  );

  // The trigger is on |VIX return|, so a drop fires it as a rise does, and the
  // banner must say so: "VIX > 3%" would read as a rise only.
  it.each([
    { vixNow: 20.8, direction: 'rise', sign: '+4.00%' },
    { vixNow: 19.2, direction: 'drop', sign: '-4.00%' },
  ])(
    'prints the trigger banner for a VIX $direction past 3% with SPX flat',
    async ({ vixNow, sign }) => {
      stub([
        { source: 'vix', lookbackMs: 0, value: vixNow },
        { source: 'vix', lookbackMs: 300_000, value: 20 },
        { source: 'spx', lookbackMs: 0, value: 5001 },
        { source: 'spx', lookbackMs: 300_000, value: 5000 },
      ]);

      const result = await computeVixSpxDivergence(FIXED_NOW);
      const text = formatVixDivergenceForClaude(result)!;

      expect(result!.triggered).toBe(true);
      expect(text).toContain(`VIX return (5 min between snapshots): ${sign}`);
      expect(text).toContain(
        'DIVERGENCE TRIGGERED — |VIX return| > 3% while |SPX 5-min return| < 0.1%. Informed positioning ahead of price move.',
      );
      expect(text).not.toContain('VIX > 3% while SPX');
    },
  );

  describe('the VIX reads and the gap between them', () => {
    // 10:10 CT on 2026-04-18, with SPX quiet so a VIX jump would trigger.
    const AT_1010 = new Date('2026-04-18T15:10:00.000Z');
    const SPX_QUIET: Stub[] = [
      { source: 'spx', lookbackMs: 0, value: 5001 },
      { source: 'spx', lookbackMs: 300_000, value: 5000 },
    ];

    beforeEach(() => {
      vi.setSystemTime(AT_1010);
    });

    it('carries the minutes between the two snapshots on the result', async () => {
      // The read at 10:10 finds the 10:07 snapshot, the read at 10:05 the 10:00.
      stub([
        {
          source: 'vix',
          lookbackMs: 0,
          value: 20.8,
          slotAt: new Date('2026-04-18T15:07:00.000Z'),
        },
        {
          source: 'vix',
          lookbackMs: 300_000,
          value: 20,
          slotAt: new Date('2026-04-18T15:00:00.000Z'),
        },
        ...SPX_QUIET,
      ]);

      const result = await computeVixSpxDivergence(AT_1010);

      expect(result!.vixGapMinutes).toBe(7);
      expect(result!.vixRet).toBeCloseTo(0.04, 10);
      expect(result!.triggered).toBe(true);
      expect(formatVixDivergenceForClaude(result)).toContain(
        'VIX return (7 min between snapshots): +4.00%  |  SPX 5-min return: +0.02%',
      );
    });

    it('gives no VIX return when both reads land on one snapshot', async () => {
      // One snapshot at 10:02, saved before 10:05: the 10:05 and 10:10 reads
      // both take it, so there is no pair and no 0.00% return to print.
      const slotAt = new Date('2026-04-18T15:02:00.000Z');
      stub([
        { source: 'vix', lookbackMs: 0, value: 20, slotAt },
        { source: 'vix', lookbackMs: 300_000, value: 20, slotAt },
        ...SPX_QUIET,
      ]);

      const result = await computeVixSpxDivergence(AT_1010);

      expect(result).not.toBeNull();
      expect(result!.vixRet).toBeNull();
      expect(result!.vixGapMinutes).toBeNull();
      expect(result!.triggered).toBe(false);
      const text = formatVixDivergenceForClaude(result)!;
      expect(text).toContain('VIX return: N/A');
      expect(text).toContain('Divergence check could not run');
      expect(text).not.toContain('No divergence');
      expect(text).not.toContain('min between snapshots');
    });

    it('never triggers off one snapshot, even when its VIX would clear 3% against itself', async () => {
      // Two reads of one snapshot return one VIX, so real data never gives
      // different values here. A guard on equal numbers would pass the test
      // above and fail this one: the slot is the key, not the VIX.
      const slotAt = new Date('2026-04-18T15:02:00.000Z');
      stub([
        { source: 'vix', lookbackMs: 0, value: 25, slotAt },
        { source: 'vix', lookbackMs: 300_000, value: 20, slotAt },
        ...SPX_QUIET,
      ]);

      const result = await computeVixSpxDivergence(AT_1010);

      expect(result!.vixRet).toBeNull();
      expect(result!.triggered).toBe(false);
    });
  });
});

describe('formatVixDivergenceForClaude', () => {
  it('returns null when input is null', () => {
    expect(formatVixDivergenceForClaude(null)).toBeNull();
  });

  it('prints both returns and the triggered banner when flag is true', () => {
    const output = formatVixDivergenceForClaude({
      triggered: true,
      vixRet: 0.045,
      vixGapMinutes: 5,
      spxRet5m: 0.0005,
      computedAt: '2026-04-18T15:30:00.000Z',
    });
    expect(output).not.toBeNull();
    expect(output).toContain('+4.50%');
    expect(output).toContain('+0.05%');
    expect(output).toContain(
      'DIVERGENCE TRIGGERED — |VIX return| > 3% while |SPX 5-min return| < 0.1%. Informed positioning ahead of price move.',
    );
  });

  it('prints the no-divergence message when both returns are present and nothing fires', () => {
    const output = formatVixDivergenceForClaude({
      triggered: false,
      vixRet: 0.005,
      vixGapMinutes: 5,
      spxRet5m: 0.0005,
      computedAt: '2026-04-18T15:30:00.000Z',
    });
    expect(output).toContain(
      'No divergence — VIX and SPX moves are consistent with each other.',
    );
    expect(output).not.toContain('could not run');
  });

  it.each([
    { gap: 5, label: 'VIX return (5 min between snapshots): +0.50%' },
    { gap: 13, label: 'VIX return (13 min between snapshots): +0.50%' },
    { gap: 1, label: 'VIX return (1 min between snapshots): +0.50%' },
  ])('labels the VIX return with the $gap-minute gap', ({ gap, label }) => {
    const output = formatVixDivergenceForClaude({
      triggered: false,
      vixRet: 0.005,
      vixGapMinutes: gap,
      spxRet5m: 0.0005,
      computedAt: '2026-04-18T15:30:00.000Z',
    });

    expect(output).toContain(`${label}  |  SPX 5-min return: +0.05%`);
  });

  it('no longer labels the VIX return a 5-min return', () => {
    const output = formatVixDivergenceForClaude({
      triggered: false,
      vixRet: 0.005,
      vixGapMinutes: 7,
      spxRet5m: 0.0005,
      computedAt: '2026-04-18T15:30:00.000Z',
    });

    expect(output).not.toContain('VIX 5-min return');
  });

  // A return that prints as zero has no side (owner, 2026-12-07): fmtPct
  // prints it bare, whichever way the raw return leans.
  it.each([
    { vix: 0, spx: 0 },
    { vix: 0.00004, spx: -0.00004 },
    { vix: -0.00004, spx: 0.00004 },
  ])('prints returns of $vix and $spx with no sign', ({ vix, spx }) => {
    const output = formatVixDivergenceForClaude({
      triggered: false,
      vixRet: vix,
      vixGapMinutes: 5,
      spxRet5m: spx,
      computedAt: '2026-04-18T15:30:00.000Z',
    });

    expect(output).toContain(
      'VIX return (5 min between snapshots): 0.00%  |  SPX 5-min return: 0.00%',
    );
  });

  describe('when a return is missing, the check could not run', () => {
    const COULD_NOT_RUN = 'Divergence check could not run';

    it('names the VIX side and prints no gap when the VIX return is null', () => {
      const output = formatVixDivergenceForClaude({
        triggered: false,
        vixRet: null,
        vixGapMinutes: null,
        spxRet5m: 0.0005,
        computedAt: '2026-04-18T15:30:00.000Z',
      })!;

      expect(output).toContain('VIX return: N/A  |  SPX 5-min return: +0.05%');
      const line2 = output.split('\n')[1]!;
      expect(line2).toContain(COULD_NOT_RUN);
      expect(line2).toContain('no VIX return');
      expect(line2).not.toContain('SPX');
      expect(output).not.toContain('No divergence');
    });

    it('names the SPX side when the SPX return is null', () => {
      const output = formatVixDivergenceForClaude({
        triggered: false,
        vixRet: 0.005,
        vixGapMinutes: 5,
        spxRet5m: null,
        computedAt: '2026-04-18T15:30:00.000Z',
      })!;

      expect(output).toContain(
        'VIX return (5 min between snapshots): +0.50%  |  SPX 5-min return: N/A',
      );
      const line2 = output.split('\n')[1]!;
      expect(line2).toContain(COULD_NOT_RUN);
      expect(line2).toContain('no SPX return');
      expect(line2).not.toContain('VIX');
      expect(output).not.toContain('No divergence');
    });

    it('names both sides when both are null', () => {
      const output = formatVixDivergenceForClaude({
        triggered: false,
        vixRet: null,
        vixGapMinutes: null,
        spxRet5m: null,
        computedAt: '2026-04-18T15:30:00.000Z',
      })!;

      expect(output).toContain('no VIX or SPX return');
      expect(output).not.toContain('No divergence');
    });
  });
});
