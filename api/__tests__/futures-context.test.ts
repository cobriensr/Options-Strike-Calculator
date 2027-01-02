// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  readCurrentBasis,
  readOpeningBasis,
  type CurrentBasis,
} from '../_lib/es-spx-basis.js';
import { formatFuturesForClaude } from '../_lib/futures-context.js';
import logger from '../_lib/logger.js';
import { metrics, Sentry } from '../_lib/sentry.js';
import {
  fetchVixTermStructure,
  type VixTermStructure,
} from '../_lib/vix-term-structure.js';

// ── Mock logger so debug calls don't pollute output ──────────
vi.mock('../_lib/logger.js', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/sentry.js', () => ({
  metrics: { increment: vi.fn() },
  Sentry: { captureException: vi.fn() },
}));

// VIX term structure is fetched at the module boundary; its own failure
// modes are covered in vix-term-structure.test.ts.
vi.mock('../_lib/vix-term-structure.js', () => ({
  fetchVixTermStructure: vi.fn(),
}));

// The ES-SPX basis readers are mocked at the module boundary; their windows,
// medians and failure modes are covered in es-spx-basis.test.ts.
vi.mock('../_lib/es-spx-basis.js', () => ({
  readCurrentBasis: vi.fn(),
  readOpeningBasis: vi.fn(),
}));

const NO_VIX_TERM: VixTermStructure = {
  live: null,
  priorClose: null,
  futuresRegime: null,
};

// ── Types matching the query's row shape ─────────────────────

interface SnapshotRow {
  symbol: string;
  /** futures_snapshots.ts — the cron's write time. */
  ts: string | Date;
  /** Latest futures_bars.ts at-or-before the snapshot (null = no bar). */
  bar_ts: string | Date | null;
  price: string | null;
  change_1h_pct: string | null;
  change_day_pct: string | null;
  volume_ratio: string | null;
}

// ── Clock ────────────────────────────────────────────────────
//
// Freshness is judged against the analysis reference time. Pin the
// wall clock mid-session (11:00 ET) so the "fresh by default" fixtures
// below stay fresh.

const NOW = new Date('2026-04-06T15:00:00.000Z');
const MINUTE_MS = 60_000;
const STALE_NOTE = 'Omitted (stale >15m):';
const STALE_LOG_MSG =
  'futures price stale — omitting symbols from analyze context';

function minutesBefore(ref: Date, minutes: number): string {
  return new Date(ref.getTime() - minutes * MINUTE_MS).toISOString();
}

// ── Helpers ──────────────────────────────────────────────────

function makeSnapshot(
  symbol: string,
  overrides: Partial<SnapshotRow> = {},
): SnapshotRow {
  return {
    symbol,
    ts: minutesBefore(NOW, 2),
    bar_ts: minutesBefore(NOW, 3),
    price: '5700.00',
    change_1h_pct: '0.15',
    change_day_pct: '-0.30',
    volume_ratio: '1.1',
    ...overrides,
  };
}

const analysisDate = '2026-04-06';

// ── Mock sql (tagged template literal) ───────────────────────

let mockSql: ReturnType<typeof vi.fn>;

function mockSnapshots(rows: SnapshotRow[]): void {
  mockSql.mockResolvedValueOnce(rows);
}

/** Tagged-template params of the Nth sql call (strings array stripped). */
function queryParams(callIndex = 0): unknown[] {
  return mockSql.mock.calls[callIndex]!.slice(1);
}

function queryText(callIndex = 0): string {
  const strings = mockSql.mock.calls[callIndex]![0] as readonly string[];
  return strings.join('$?');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  mockSql = vi.fn();
  vi.mocked(fetchVixTermStructure).mockReset().mockResolvedValue(NO_VIX_TERM);
  // Default: no basis reading. Only the "ES-SPX basis line" tests set one, so
  // every other test keeps its order-queued mockSql sequence and prints no line.
  vi.mocked(readCurrentBasis).mockReset().mockResolvedValue(null);
  vi.mocked(readOpeningBasis).mockReset().mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

// ============================================================
// TESTS
// ============================================================

describe('formatFuturesForClaude', () => {
  // ── Error handling ───────────────────────────────────────

  it('returns null, warns, and reports to Sentry when the query rejects', async () => {
    const err = new Error('relation "futures_snapshots" does not exist');
    mockSql.mockRejectedValueOnce(err);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      { err },
      'futures context query failed — omitting futures symbols',
    );
    expect(Sentry.captureException).toHaveBeenCalledWith(err);
    expect(metrics.increment).toHaveBeenCalledWith(
      'futures_context.fetch_error',
    );
  });

  it('returns null when no snapshot rows exist', async () => {
    mockSnapshots([]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toBeNull();
  });

  it('drops a malformed row with a schema warning and keeps valid rows', async () => {
    mockSnapshots([
      makeSnapshot('ES'),
      makeSnapshot('NQ', { price: null }),
      makeSnapshot('ZN', { bar_ts: 'not-a-timestamp' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('ES Futures (/ES)');
    expect(result).not.toContain('NQ Futures');
    expect(result).not.toContain('10Y Treasury');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        row: expect.objectContaining({ symbol: 'NQ' }),
      }),
      'futures_snapshots row failed schema validation — dropping',
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        row: expect.objectContaining({ symbol: 'ZN' }),
      }),
      'futures_snapshots row failed schema validation — dropping',
    );
  });

  it('accepts ts and bar_ts as Date objects (Neon TIMESTAMPTZ parsing)', async () => {
    mockSnapshots([
      makeSnapshot('ES', {
        ts: new Date(NOW.getTime() - 2 * MINUTE_MS),
        bar_ts: new Date(NOW.getTime() - 3 * MINUTE_MS),
      }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('ES Futures (/ES)');
  });

  // ── Query shape ─────────────────────────────────────────

  it('reads every rendered symbol in one lateral query that seeks by (symbol, ts)', async () => {
    mockSnapshots([makeSnapshot('ES')]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(mockSql).toHaveBeenCalledTimes(1);
    const text = queryText();
    expect(text).toContain('unnest(');
    expect(text).toContain('WITH ORDINALITY');
    expect(text).toContain('CROSS JOIN LATERAL');
    expect(text).toContain('futures_snapshots');
    expect(text).toContain('futures_bars');
    expect(text).toMatch(/ts <= \$\?/);
    // trade_date is unindexed — the seek is on (symbol, ts).
    expect(text).not.toContain('trade_date');
    expect(text).not.toContain('futures_options_daily');
    // DX and VX1/VX2 (no bars since Databento; no UW substitute) are
    // never requested.
    expect(queryParams()).toContainEqual(['ES', 'NQ', 'ZN', 'RTY', 'CL', 'GC']);
    expect(result).not.toContain('ES Options');
  });

  // ── Price-age guard (age of the underlying bar) ─────────

  it('renders a symbol whose underlying bar is within the 15-minute max age', async () => {
    mockSnapshots([makeSnapshot('ES', { bar_ts: minutesBefore(NOW, 14) })]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('ES Futures (/ES)');
    expect(result).not.toContain(STALE_NOTE);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(metrics.increment).not.toHaveBeenCalled();
  });

  it('omits a symbol whose snapshot row is fresh but whose underlying bar is frozen', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '0.50' }),
      makeSnapshot('NQ', {
        price: '20500.00',
        change_day_pct: '0.80',
        ts: minutesBefore(NOW, 1), // cron still writing…
        bar_ts: minutesBefore(NOW, 60 * 24 * 26), // …a 26-day-old price
      }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('ES Futures (/ES)');
    expect(result).not.toContain('NQ Futures');
    // Cross-symbol derivations must not read the stale NQ row either.
    expect(result).not.toContain('NQ/ES Ratio');
    expect(result).toContain(`${STALE_NOTE} NQ`);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        stale: [expect.objectContaining({ symbol: 'NQ', ageMin: 37440 })],
      }),
      STALE_LOG_MSG,
    );
    expect(metrics.increment).toHaveBeenCalledWith(
      'futures_context.stale_snapshot',
    );
  });

  it('treats a null bar ts (no bar behind the snapshot) as stale', async () => {
    mockSnapshots([makeSnapshot('ES'), makeSnapshot('ZN', { bar_ts: null })]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('ES Futures (/ES)');
    expect(result).not.toContain('10Y Treasury');
    expect(result).toContain(`${STALE_NOTE} ZN`);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        stale: [{ symbol: 'ZN', barTs: null, ageMin: null }],
      }),
      STALE_LOG_MSG,
    );
  });

  it('names every omitted stale symbol in one note line at the end of the block', async () => {
    mockSnapshots([
      makeSnapshot('ES'),
      makeSnapshot('ZN', { bar_ts: minutesBefore(NOW, 16) }),
      makeSnapshot('GC', { bar_ts: minutesBefore(NOW, 45) }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toMatch(/^## Futures Context\n\nES Futures \(\/ES\):/);
    expect(result).toMatch(/\n\nOmitted \(stale >15m\): ZN, GC$/);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        stale: [
          expect.objectContaining({ symbol: 'ZN', ageMin: 16 }),
          expect.objectContaining({ symbol: 'GC', ageMin: 45 }),
        ],
      }),
      STALE_LOG_MSG,
    );
  });

  it('never queries VX1/VX2 and renders no VIX section when the term structure is empty', async () => {
    mockSnapshots([makeSnapshot('ES'), makeSnapshot('ZN')]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    const symbols = queryParams().find(Array.isArray) as string[];
    expect(symbols).not.toContain('VX1');
    expect(symbols).not.toContain('VX2');
    expect(result).toContain('ES Futures (/ES)');
    expect(result).toContain('10Y Treasury (/ZN)');
    expect(result).not.toContain('VIX Futures (/VX)');
    expect(result).not.toContain('VIX Term Structure');
    expect(result).not.toContain('Near-term stress');
    expect(result).not.toContain('Normal vol regime');
    expect(result).not.toContain(STALE_NOTE);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(metrics.increment).not.toHaveBeenCalled();
  });

  it('returns null when every symbol is stale so the caller marks Futures Context unavailable', async () => {
    mockSnapshots([
      makeSnapshot('ES', { bar_ts: minutesBefore(NOW, 60 * 24 * 26) }),
      makeSnapshot('NQ', { bar_ts: null }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toBeNull();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        stale: [
          expect.objectContaining({ symbol: 'ES' }),
          expect.objectContaining({ symbol: 'NQ' }),
        ],
      }),
      STALE_LOG_MSG,
    );
    expect(metrics.increment).toHaveBeenCalledWith(
      'futures_context.stale_snapshot',
    );
  });

  // ── Reference time ──────────────────────────────────────

  it('bounds the query at wall clock during the session when no asOf is given', async () => {
    mockSnapshots([makeSnapshot('ES')]);

    await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(queryParams()).toContain(NOW.toISOString());
  });

  it('judges freshness against asOf in backtest mode, not wall clock', async () => {
    const asOf = '2026-03-10T15:30:59.000Z';
    mockSnapshots([
      makeSnapshot('ES', { bar_ts: minutesBefore(new Date(asOf), 4) }),
      makeSnapshot('NQ', { bar_ts: minutesBefore(new Date(asOf), 20) }),
    ]);

    const result = await formatFuturesForClaude(
      mockSql as never,
      '2026-03-10',
      asOf,
    );

    // ES bar is 4 min before the entry time → fresh; NQ 20 min → stale.
    expect(result).toContain('ES Futures (/ES)');
    expect(result).not.toContain('NQ Futures');
    expect(result).toContain(`${STALE_NOTE} NQ`);
    // Query bounded at the entry time, so rows after it can't leak in.
    expect(queryParams()).toContain(asOf);
  });

  it('caps a historical run with no asOf at that date’s 4 PM ET session close', async () => {
    // 2026-03-10 is EDT → 16:00 ET = 20:00 UTC.
    const close = '2026-03-10T20:00:00.000Z';
    mockSnapshots([
      makeSnapshot('ES', { bar_ts: minutesBefore(new Date(close), 4) }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, '2026-03-10');

    expect(result).toContain('ES Futures (/ES)');
    expect(queryParams()).toContain(close);
  });

  it('caps a no-asOf run on an early-close day at that day’s actual close', async () => {
    // 2026-11-27 (Black Friday) closes at 13:00 ET; EST → 18:00 UTC.
    vi.setSystemTime(new Date('2026-12-01T15:00:00.000Z'));
    const close = '2026-11-27T18:00:00.000Z';
    mockSnapshots([
      makeSnapshot('ES', {
        ts: minutesBefore(new Date(close), 2),
        bar_ts: minutesBefore(new Date(close), 4),
      }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, '2026-11-27');

    expect(result).toContain('ES Futures (/ES)');
    expect(queryParams()).toContain(close);
  });

  it('caps today’s run at the session close once the session is over', async () => {
    vi.setSystemTime(new Date('2026-04-06T22:00:00.000Z')); // 6 PM ET
    mockSnapshots([
      makeSnapshot('ES', {
        bar_ts: minutesBefore(new Date('2026-04-06T20:00:00.000Z'), 1),
      }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('ES Futures (/ES)');
    expect(queryParams()).toContain('2026-04-06T20:00:00.000Z');
  });

  it('clamps a future asOf (pre-market default entry time) to wall clock', async () => {
    const futureAsOf = new Date(NOW.getTime() + 2 * 60 * MINUTE_MS);
    mockSnapshots([makeSnapshot('ES')]);

    const result = await formatFuturesForClaude(
      mockSql as never,
      analysisDate,
      futureAsOf.toISOString(),
    );

    expect(result).toContain('ES Futures (/ES)');
    expect(queryParams()).toContain(NOW.toISOString());
    expect(queryParams()).not.toContain(futureAsOf.toISOString());
  });

  it('falls back to the session-close default when asOf is unparseable', async () => {
    mockSnapshots([makeSnapshot('ES')]);

    const result = await formatFuturesForClaude(
      mockSql as never,
      analysisDate,
      'garbage',
    );

    // Mid-session, min(session close, now) = now.
    expect(result).toContain('ES Futures (/ES)');
    expect(queryParams()).toContain(NOW.toISOString());
  });

  // ── ES section ───────────────────────────────────────────

  it('formats the ES section with price, momentum and volume', async () => {
    mockSnapshots([
      makeSnapshot('ES', {
        price: '5720.50',
        change_1h_pct: '0.25',
        change_day_pct: '-0.40',
        volume_ratio: '1.5',
      }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).not.toBeNull();
    expect(result).toContain('ES Futures (/ES)');
    expect(result).toContain('5,720.50');
    expect(result).toContain('+0.25%'); // 1H
    expect(result).toContain('-0.40%'); // Day
    expect(result).toContain('Volume Ratio');
    // Both basis readers resolve null here (beforeEach), so no basis line.
    expect(result).not.toContain('ES-SPX Basis');
  });

  // ── ES-SPX basis line ────────────────────────────────────
  //
  // The line reads same-minute ES and SPX bars through es-spx-basis.ts
  // (mocked here) and labels the change since the 8:30-8:34 CT reference.

  describe('ES-SPX basis line', () => {
    const BASIS_MSG = 'ES-SPX basis read failed — omitting the basis line';

    /**
     * A current-basis reading whose newest paired bar started at the given CT
     * clock time on 2026-04-06 (CDT, UTC-5). The readers are mocked, so the
     * bar's place against the pinned clock does not matter here.
     */
    function reading(
      basis: number,
      ctHour: number,
      ctMinute: number,
    ): CurrentBasis {
      return {
        basis,
        newestTs: new Date(Date.UTC(2026, 3, 6, ctHour + 5, ctMinute)),
      };
    }

    function setReadings(
      current: CurrentBasis | null,
      reference: number | null,
    ) {
      vi.mocked(readCurrentBasis).mockResolvedValue(current);
      vi.mocked(readOpeningBasis).mockResolvedValue(reference);
    }

    /** The basis line, or undefined when the block has none. */
    function basisLine(result: string | null): string | undefined {
      return result?.split('\n').find((l) => l.includes('ES-SPX Basis'));
    }

    it('prints the current basis and its change since the reference, inside the ES section', async () => {
      setReadings(reading(10.1, 10, 13), 10.3);
      mockSnapshots([makeSnapshot('ES'), makeSnapshot('NQ')]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(basisLine(result)).toBe(
        '  ES-SPX Basis: +10.1 pts at 10:13 CT (8:30-8:34 CT reference +10.3, change -0.2: normal)',
      );
      // It is the ES section's last line, so a stale or missing ES drops it.
      expect(result).toMatch(
        /ES Futures \(\/ES\):\n {2}Current: [^\n]+\n {2}Volume Ratio: [^\n]+\n {2}ES-SPX Basis: [^\n]+\n\nNQ Futures/,
      );
    });

    it('prints the basis with a note, not a label, when there is no reference', async () => {
      setReadings(reading(10.1, 8, 33), null);
      mockSnapshots([makeSnapshot('ES')]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(basisLine(result)).toBe(
        '  ES-SPX Basis: +10.1 pts at 8:33 CT (no 8:30-8:34 CT reference)',
      );
    });

    it('prints no line when there is no current basis, whatever the reference', async () => {
      setReadings(null, 10.3);
      mockSnapshots([makeSnapshot('ES')]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain('ES Futures (/ES)');
      expect(result).not.toContain('ES-SPX Basis');
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('prints the bar time on a 24-hour clock, minutes padded', async () => {
      setReadings(reading(10.1, 14, 5), 10.1);
      mockSnapshots([makeSnapshot('ES')]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(basisLine(result)).toContain(' pts at 14:05 CT (');
    });

    // Repo-wide call 6: the change is the difference of the two printed
    // figures, and the label reads that printed change, at the edges 3.5
    // (normal) and 6 (wide) that the prompt states.
    it.each([
      // current, reference, printed current, printed reference, change, label
      [10.0, 6.5, '+10.0', '+6.5', '+3.5', 'normal'],
      [10.1, 6.5, '+10.1', '+6.5', '+3.6', 'wide'],
      [3.0, 6.5, '+3.0', '+6.5', '-3.5', 'normal'],
      [2.9, 6.5, '+2.9', '+6.5', '-3.6', 'wide'],
      [12.5, 6.5, '+12.5', '+6.5', '+6.0', 'wide'],
      [12.6, 6.5, '+12.6', '+6.5', '+6.1', 'STRESS'],
      [0.5, 6.5, '+0.5', '+6.5', '-6.0', 'wide'],
      [0.4, 6.5, '+0.4', '+6.5', '-6.1', 'STRESS'],
      [6.5, 6.5, '+6.5', '+6.5', '0.0', 'normal'],
      // A figure that prints as zero has no side, and neither has a change of
      // zero from two raw figures that differ.
      [0.04, 0.04, '0.0', '0.0', '0.0', 'normal'],
      [6.54, 6.46, '+6.5', '+6.5', '0.0', 'normal'],
      [-2.34, -2.0, '-2.3', '-2.0', '-0.3', 'normal'],
    ])(
      'reads current %s against reference %s as %s, %s, change %s: %s',
      async (current, reference, printedCurrent, printedRef, change, label) => {
        setReadings(reading(current, 10, 13), reference);
        mockSnapshots([makeSnapshot('ES')]);

        const result = await formatFuturesForClaude(
          mockSql as never,
          analysisDate,
        );

        expect(basisLine(result)).toBe(
          `  ES-SPX Basis: ${printedCurrent} pts at 10:13 CT (8:30-8:34 CT reference ${printedRef}, change ${change}: ${label})`,
        );
        expect(result).not.toContain('-0.0');
        expect(result).not.toContain('+0.0 ');
      },
    );

    it.each([
      // Raw difference 3.58 would read "wide"; the printed figures give 3.5.
      [10.04, 6.46, '+10.0', '+6.5', '+3.5', 'normal'],
      // Raw difference 3.48 would print "+3.5"; the printed figures give 3.4.
      [10.14, 6.66, '+10.1', '+6.7', '+3.4', 'normal'],
    ])(
      'takes the change from the printed figures (current %s, reference %s)',
      async (current, reference, printedCurrent, printedRef, change, label) => {
        setReadings(reading(current, 10, 13), reference);
        mockSnapshots([makeSnapshot('ES')]);

        const result = await formatFuturesForClaude(
          mockSql as never,
          analysisDate,
        );

        expect(basisLine(result)).toBe(
          `  ES-SPX Basis: ${printedCurrent} pts at 10:13 CT (8:30-8:34 CT reference ${printedRef}, change ${change}: ${label})`,
        );
      },
    );

    it.each(['current', 'opening'] as const)(
      'omits the line, logs and reports when the %s read rejects, and prints the rest',
      async (read) => {
        const err = new Error(`${read} read failed`);
        setReadings(reading(10.1, 10, 13), 10.3);
        vi.mocked(
          read === 'current' ? readCurrentBasis : readOpeningBasis,
        ).mockRejectedValue(err);
        mockSnapshots([makeSnapshot('ES'), makeSnapshot('NQ')]);

        const result = await formatFuturesForClaude(
          mockSql as never,
          analysisDate,
        );

        expect(result).not.toContain('ES-SPX Basis');
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith({ err, read }, BASIS_MSG);
        expect(Sentry.captureException).toHaveBeenCalledTimes(1);
        expect(Sentry.captureException).toHaveBeenCalledWith(err);
        // The rest of the block prints as usual.
        expect(result).toContain('ES Futures (/ES)');
        expect(result).toContain('  Current: 5,700.00');
        expect(result).toContain('NQ Futures (/NQ)');
        expect(result).toContain('NQ/ES Ratio');
      },
    );

    it('logs and reports each read when both reject', async () => {
      const currentErr = new Error('current read failed');
      const openingErr = new Error('opening read failed');
      vi.mocked(readCurrentBasis).mockRejectedValue(currentErr);
      vi.mocked(readOpeningBasis).mockRejectedValue(openingErr);
      mockSnapshots([makeSnapshot('ES')]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain('ES Futures (/ES)');
      expect(result).not.toContain('ES-SPX Basis');
      expect(logger.error).toHaveBeenCalledWith(
        { err: currentErr, read: 'current' },
        BASIS_MSG,
      );
      expect(logger.error).toHaveBeenCalledWith(
        { err: openingErr, read: 'opening' },
        BASIS_MSG,
      );
      expect(Sentry.captureException).toHaveBeenCalledWith(currentErr);
      expect(Sentry.captureException).toHaveBeenCalledWith(openingErr);
    });

    it('prints no line when the ES price is stale, even with both readings', async () => {
      setReadings(reading(10.1, 10, 13), 10.3);
      mockSnapshots([
        makeSnapshot('ES', { bar_ts: minutesBefore(NOW, 60) }),
        makeSnapshot('NQ'),
      ]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain('NQ Futures (/NQ)');
      expect(result).toContain(`${STALE_NOTE} ES`);
      expect(result).not.toContain('ES-SPX Basis');
    });

    it('prints no line when there is no ES snapshot, even with both readings', async () => {
      setReadings(reading(10.1, 10, 13), 10.3);
      mockSnapshots([makeSnapshot('NQ')]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain('NQ Futures (/NQ)');
      expect(result).not.toContain('ES-SPX Basis');
    });

    it('starts both reads with the snapshot query, not after it', async () => {
      let releaseSnapshots!: (rows: SnapshotRow[]) => void;
      mockSql.mockReturnValueOnce(
        new Promise<SnapshotRow[]>((resolve) => {
          releaseSnapshots = resolve;
        }),
      );

      const pending = formatFuturesForClaude(mockSql as never, analysisDate);

      // The snapshot query is still pending, and both reads are already out.
      expect(readCurrentBasis).toHaveBeenCalledTimes(1);
      expect(readOpeningBasis).toHaveBeenCalledTimes(1);
      releaseSnapshots([makeSnapshot('ES')]);
      await pending;
    });

    it('reads both as of the entry time, and the opening read for the analysis date', async () => {
      const asOf = '2026-03-10T15:30:59.000Z';
      mockSnapshots([
        makeSnapshot('ES', { bar_ts: minutesBefore(new Date(asOf), 4) }),
      ]);

      await formatFuturesForClaude(mockSql as never, '2026-03-10', asOf);

      expect(readCurrentBasis).toHaveBeenCalledWith(mockSql, new Date(asOf));
      expect(readOpeningBasis).toHaveBeenCalledWith(
        mockSql,
        '2026-03-10',
        new Date(asOf),
      );
    });

    it('clamps a future entry time to wall clock for both reads', async () => {
      const futureAsOf = new Date(NOW.getTime() + 2 * 60 * MINUTE_MS);
      mockSnapshots([makeSnapshot('ES')]);

      await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
        futureAsOf.toISOString(),
      );

      expect(readCurrentBasis).toHaveBeenCalledWith(mockSql, NOW);
      expect(readOpeningBasis).toHaveBeenCalledWith(mockSql, analysisDate, NOW);
    });

    it.each([
      // 2026-03-10 is EDT: 16:00 ET = 15:00 CT = 20:00Z.
      ['2026-03-10', '2026-03-10T20:00:00.000Z'],
      // 2026-11-27 closes early: 13:00 ET = 12:00 CT = 18:00Z (EST).
      ['2026-11-27', '2026-11-27T18:00:00.000Z'],
    ])(
      'reads both as of the session close when %s has no entry time',
      async (date, closeIso) => {
        vi.setSystemTime(new Date('2026-12-01T15:00:00.000Z'));
        mockSnapshots([]);

        await formatFuturesForClaude(mockSql as never, date);

        expect(readCurrentBasis).toHaveBeenCalledWith(
          mockSql,
          new Date(closeIso),
        );
        expect(readOpeningBasis).toHaveBeenCalledWith(
          mockSql,
          date,
          new Date(closeIso),
        );
      },
    );
  });

  // ── NQ section with NQ/ES ratio ─────────────────────────

  it('formats NQ section with NQ/ES ratio and direction', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '0.50' }),
      makeSnapshot('NQ', {
        price: '20500.00',
        change_1h_pct: '0.30',
        change_day_pct: '0.80',
      }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).not.toBeNull();
    expect(result).toContain('NQ Futures (/NQ)');
    expect(result).toContain('NQ/ES Ratio');
    // 20500 / 5700 = 3.596
    expect(result).toContain('3.596');
    // Both day changes positive → ALIGNED
    expect(result).toContain('ALIGNED');
  });

  it('shows NQ-ES DIVERGING when day directions differ', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '-0.30' }),
      makeSnapshot('NQ', { price: '20500.00', change_day_pct: '0.50' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('DIVERGING');
  });

  // ── VIX term structure (spot VIX / VIX3M) ───────────────

  describe('VIX term structure', () => {
    const LIVE_CONTANGO = {
      vix: 16.5,
      vix3m: 18.6,
      ratio: 0.887,
      band: 'CONTANGO',
      asOf: minutesBefore(NOW, 1),
    } as const;
    const PRIOR_CONTANGO = {
      vix: 16.39,
      vix3m: 18.58,
      ratio: 0.882,
      band: 'CONTANGO',
    } as const;

    function vixTerm(overrides: Partial<VixTermStructure>): void {
      vi.mocked(fetchVixTermStructure).mockResolvedValueOnce({
        ...NO_VIX_TERM,
        ...overrides,
      });
    }

    /** Run with an explicit entry time (the analysis reference time). */
    function runAt(asOf: string) {
      return formatFuturesForClaude(mockSql as never, analysisDate, asOf);
    }

    it('renders the live ratio, the prior close and the futures label between NQ and ZN', async () => {
      vixTerm({
        live: LIVE_CONTANGO,
        priorClose: PRIOR_CONTANGO,
        futuresRegime: 'CONTANGO',
      });
      mockSnapshots([
        makeSnapshot('ES'),
        makeSnapshot('NQ', { price: '20500.00' }),
        makeSnapshot('ZN', { price: '110.50' }),
      ]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain(
        [
          'VIX Term Structure (VIX/VIX3M):',
          '  Live: VIX 16.50 / VIX3M 18.60 = 0.887 (CONTANGO)',
          '  Prior close: VIX 16.39 / VIX3M 18.58 = 0.882 (CONTANGO)',
          '  VIX futures regime (front two VX futures, current): CONTANGO',
          '  Signal: Normal vol regime. Favorable for premium selling.',
        ].join('\n'),
      );
      expect(result).not.toMatch(/Latest daily close|latest close/);
      const nq = result!.indexOf('NQ Futures (/NQ)');
      const vix = result!.indexOf('VIX Term Structure');
      const zn = result!.indexOf('10Y Treasury (/ZN)');
      expect(nq).toBeLessThan(vix);
      expect(vix).toBeLessThan(zn);
      expect(result).not.toContain('Shift:');
    });

    it('gives the BACKWARDATION stress signal from the live band', async () => {
      vixTerm({
        live: {
          ...LIVE_CONTANGO,
          vix: 28,
          vix3m: 25,
          ratio: 1.12,
          band: 'BACKWARDATION',
        },
      });
      mockSnapshots([makeSnapshot('ES')]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain('= 1.120 (BACKWARDATION)');
      // The whole line, not a substring: a prefix match would also pass on
      // the old line that went on to claim the straddle cones understate.
      expect(result!.split('\n')).toContain(
        '  Signal: Near-term stress priced in.',
      );
      expect(result).not.toContain('cones may understate');
      expect(result).not.toContain('premium selling');
    });

    it('gives no band signal for FLAT', async () => {
      vixTerm({
        live: {
          ...LIVE_CONTANGO,
          vix: 19,
          vix3m: 20,
          ratio: 0.95,
          band: 'FLAT',
        },
      });
      mockSnapshots([makeSnapshot('ES')]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain('= 0.950 (FLAT)');
      expect(result).not.toContain('Signal:');
    });

    it('flags a band shift between the prior close and the live ratio', async () => {
      vixTerm({
        live: {
          ...LIVE_CONTANGO,
          vix: 19,
          vix3m: 20,
          ratio: 0.95,
          band: 'FLAT',
        },
        priorClose: PRIOR_CONTANGO,
      });
      mockSnapshots([makeSnapshot('ES')]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain(
        '  Shift: CONTANGO at the prior close → FLAT live',
      );
    });

    it('gives no band signal from the prior close alone', async () => {
      vixTerm({ priorClose: PRIOR_CONTANGO });
      mockSnapshots([]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain(
        'VIX Term Structure (VIX/VIX3M):\n  Live: unavailable\n  Prior close: VIX 16.39 / VIX3M 18.58 = 0.882 (CONTANGO)',
      );
      expect(result).not.toContain('Signal:');
    });

    it('renders the futures label alone when it is the only reading', async () => {
      vixTerm({ futuresRegime: 'BACKWARDATION' });
      mockSnapshots([]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain(
        'VIX Term Structure (VIX/VIX3M):\n  Live: unavailable\n  VIX futures regime (front two VX futures, current): BACKWARDATION',
      );
      expect(result).not.toContain('Prior close');
      expect(result).not.toContain('Signal:');
    });

    // ── Look-ahead gate: wall clock vs the reference time ──

    it('renders no VIX section and fetches nothing for a run 10 min after its reference time', async () => {
      const asOf = minutesBefore(NOW, 10);
      vixTerm({ live: LIVE_CONTANGO, futuresRegime: 'CONTANGO' });
      mockSnapshots([
        makeSnapshot('ES', { bar_ts: minutesBefore(new Date(asOf), 2) }),
      ]);

      const result = await runAt(asOf);

      expect(fetchVixTermStructure).not.toHaveBeenCalled();
      expect(result).toContain('ES Futures (/ES)');
      expect(result).not.toContain('VIX Term Structure');
    });

    it('keeps the VIX section for a run 1 min after its reference time', async () => {
      vixTerm({ live: LIVE_CONTANGO });
      mockSnapshots([]);

      const result = await runAt(minutesBefore(NOW, 1));

      expect(fetchVixTermStructure).toHaveBeenCalledTimes(1);
      expect(result).toContain('Live: VIX 16.50');
    });

    it('keeps the VIX section at the 5-min entry-time snap edge (5m59s)', async () => {
      vixTerm({ live: LIVE_CONTANGO });
      mockSnapshots([]);

      const result = await runAt(
        new Date(NOW.getTime() - (5 * 60 + 59) * 1000).toISOString(),
      );

      expect(fetchVixTermStructure).toHaveBeenCalledTimes(1);
      expect(result).toContain('Live: VIX 16.50');
    });

    it('drops the VIX section just past the 6-min tolerance (6m01s)', async () => {
      vixTerm({ live: LIVE_CONTANGO });
      mockSnapshots([]);

      const result = await runAt(
        new Date(NOW.getTime() - (6 * 60 + 1) * 1000).toISOString(),
      );

      expect(fetchVixTermStructure).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it('makes no Schwab/UW calls for a past-date replay', async () => {
      const asOf = '2026-03-10T15:30:00.000Z';
      mockSnapshots([
        makeSnapshot('ES', { bar_ts: minutesBefore(new Date(asOf), 2) }),
      ]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        '2026-03-10',
        asOf,
      );

      expect(fetchVixTermStructure).not.toHaveBeenCalled();
      expect(result).toContain('ES Futures (/ES)');
      expect(result).not.toContain('VIX Term Structure');
    });

    it('makes no calls for an after-close run, whose reference is the session close', async () => {
      vi.setSystemTime(new Date('2026-04-06T22:00:00.000Z')); // 6 PM ET
      mockSnapshots([]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(fetchVixTermStructure).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it('drops a live quote more than 15 min older than the reference time but keeps the rest', async () => {
      vixTerm({
        live: { ...LIVE_CONTANGO, asOf: minutesBefore(NOW, 16) },
        priorClose: PRIOR_CONTANGO,
        futuresRegime: 'CONTANGO',
      });
      mockSnapshots([makeSnapshot('ES')]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain('  Live: unavailable\n  Prior close: VIX 16.39');
      expect(result).not.toContain('VIX 16.50');
      expect(result).toContain('VIX futures regime');
      expect(result).not.toContain('Signal:');
    });

    // ── Independence from the futures rows ─────────────────

    it('still renders the VIX section when every futures symbol is stale', async () => {
      vixTerm({ live: LIVE_CONTANGO });
      mockSnapshots([
        makeSnapshot('ES', { bar_ts: minutesBefore(NOW, 60 * 24 * 26) }),
      ]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toMatch(
        /^## Futures Context\n\nVIX Term Structure \(VIX\/VIX3M\):/,
      );
      expect(result).not.toContain('ES Futures');
      expect(result).toMatch(/\n\nOmitted \(stale >15m\): ES$/);
    });

    it('still renders the VIX section when the futures query fails', async () => {
      vixTerm({ live: LIVE_CONTANGO });
      const err = new Error('connection reset');
      mockSql.mockRejectedValueOnce(err);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain('VIX Term Structure (VIX/VIX3M):');
      expect(result).toContain('Live: VIX 16.50');
      expect(metrics.increment).toHaveBeenCalledWith(
        'futures_context.fetch_error',
      );
      expect(Sentry.captureException).toHaveBeenCalledWith(err);
    });
  });

  // ── ZN section with flight-to-safety ────────────────────

  it('formats ZN section with flight-to-safety signal', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '-0.50' }),
      makeSnapshot('ZN', {
        price: '110.50',
        change_1h_pct: '0.10',
        change_day_pct: '0.30',
      }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('10Y Treasury (/ZN)');
    // ZN day +0.30 > 0.1 && ES day -0.50 < -0.2 → flight to safety
    expect(result).toContain('FLIGHT TO SAFETY');
  });

  it('detects broad liquidation when bonds and equities both sell', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '-0.50' }),
      makeSnapshot('ZN', { price: '109.00', change_day_pct: '-0.30' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('Broad liquidation');
  });

  it('shows ZN flat signal when ZN change is negligible', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '-0.50' }),
      makeSnapshot('ZN', { price: '110.00', change_day_pct: '0.05' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('ZN flat');
    expect(result).toContain('not macro-driven');
  });

  // ── CL section with vol signals ─────────────────────────

  it('formats CL section with vol compression signal', async () => {
    mockSnapshots([
      makeSnapshot('CL', {
        price: '72.50',
        change_1h_pct: '-0.10',
        change_day_pct: '-2.50',
      }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('Crude Oil (/CL)');
    // day change -2.50 < -2 → vol compression signal
    expect(result).toContain('vol compression favorable');
  });

  it('formats CL section with vol expansion signal', async () => {
    mockSnapshots([
      makeSnapshot('CL', { price: '80.00', change_day_pct: '3.00' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    // day change +3.00 > 2 → vol expansion signal
    expect(result).toContain('vol expansion likely');
  });

  // ── Partial data ────────────────────────────────────────

  it('handles partial data with only some symbols present', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00' }),
      makeSnapshot('CL', { price: '75.00' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).not.toBeNull();
    expect(result).toContain('ES Futures (/ES)');
    expect(result).toContain('Crude Oil (/CL)');
    expect(result).not.toContain('NQ Futures');
    expect(result).not.toContain('VIX Futures');
    expect(result).not.toContain('10Y Treasury');
    expect(result).not.toContain('Russell 2000');
  });

  // ── RTY section ─────────────────────────────────────────────

  it('formats RTY section with aligned breadth signal', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '0.40' }),
      makeSnapshot('RTY', {
        price: '2100.00',
        change_1h_pct: '0.20',
        change_day_pct: '0.60',
      }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('Russell 2000 (/RTY)');
    // Both day changes positive → ALIGNED (broad move)
    expect(result).toContain('ALIGNED (broad move)');
  });

  it('formats RTY section with diverging breadth signal', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '0.40' }),
      makeSnapshot('RTY', { price: '2100.00', change_day_pct: '-0.30' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    // ES positive, RTY negative → DIVERGING (narrow/fragile)
    expect(result).toContain('DIVERGING (narrow/fragile)');
  });

  // ── GC section ───────────────────────────────────────────────

  it('formats GC section with safe-haven bid signal', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '-0.50' }),
      makeSnapshot('GC', {
        price: '2900.00',
        change_1h_pct: '0.30',
        change_day_pct: '1.20',
      }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('Gold (/GC)');
    // gcDay > 0.5 && esDay < -0.2 → safe haven bid
    expect(result).toContain('SAFE HAVEN BID');
    expect(result).toContain('Fear-driven positioning');
  });

  it('formats GC with HIGH-CONVICTION flight to safety when ZN also bid', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '-0.50' }),
      makeSnapshot('ZN', { price: '110.00', change_day_pct: '0.30' }),
      makeSnapshot('GC', { price: '2900.00', change_day_pct: '1.20' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    // Gold + ZN both up while ES down → HIGH-CONVICTION flight to safety
    expect(result).toContain('HIGH-CONVICTION flight to safety');
  });

  it('formats GC section with risk-on rotation signal', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', change_day_pct: '0.50' }),
      makeSnapshot('GC', { price: '2800.00', change_day_pct: '-1.00' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    // gcDay < -0.5 && esDay > 0.2 → risk-on rotation
    expect(result).toContain('Risk-on rotation');
    expect(result).toContain('premium selling');
  });

  it('shows no signal on GC when moves are below threshold', async () => {
    mockSnapshots([
      makeSnapshot('GC', { price: '2850.00', change_day_pct: '0.10' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('Gold (/GC)');
    // change < 0.5 → no signal
    expect(result).not.toContain('SAFE HAVEN BID');
    expect(result).not.toContain('Risk-on rotation');
  });

  // ── fmtVolRatio labels ────────────────────────────────────────

  it('shows VERY ELEVATED volume ratio label when ratio >= 2.0', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', volume_ratio: '2.5' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('VERY ELEVATED');
  });

  it('shows LOW volume ratio label when ratio < 0.7', async () => {
    mockSnapshots([
      makeSnapshot('ES', { price: '5700.00', volume_ratio: '0.50' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('LOW');
  });

  // ── Sections whose companion symbol is absent or quiet ────────────

  it('prints the ES section with no Volume Ratio line when the snapshot has none', async () => {
    mockSnapshots([makeSnapshot('ES', { volume_ratio: null })]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('ES Futures (/ES)');
    expect(result).not.toContain('Volume Ratio');
  });

  it('renders ZN with no signal when ES is absent', async () => {
    mockSnapshots([makeSnapshot('ZN', { change_day_pct: '0.30' })]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('10Y Treasury (/ZN)');
    expect(result).not.toContain('FLIGHT TO SAFETY');
    expect(result).not.toContain('ZN flat');
    expect(result).not.toContain('Signal:');
  });

  it('gives ZN no signal when bonds moved more than flat and equities did not sell', async () => {
    mockSnapshots([
      makeSnapshot('ES', { change_day_pct: '0.00' }),
      makeSnapshot('ZN', { change_day_pct: '0.50' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('ES Futures (/ES)');
    expect(result).toContain('10Y Treasury (/ZN)');
    expect(result).not.toContain('Signal:');
  });

  it('renders RTY with no breadth line when ES is absent', async () => {
    mockSnapshots([makeSnapshot('RTY')]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('Russell 2000 (/RTY)');
    expect(result).not.toContain('RTY-ES Breadth');
  });

  it('renders CL with no signal when it has no day change', async () => {
    mockSnapshots([makeSnapshot('CL', { change_day_pct: null })]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('Crude Oil (/CL)');
    expect(result).not.toContain('Signal: Oil');
  });

  it('gives GC no signal beside ES when neither moved past its threshold', async () => {
    mockSnapshots([
      makeSnapshot('ES', { change_day_pct: '-0.10' }),
      makeSnapshot('GC', { change_day_pct: '0.10' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('Gold (/GC)');
    expect(result).not.toContain('SAFE HAVEN BID');
    expect(result).not.toContain('Risk-on rotation');
  });

  // ── The reference time when the entry time is missing ──────────

  it('falls back to the wall clock when the analysis date cannot be read and there is no entry time', async () => {
    mockSnapshots([makeSnapshot('ES')]);

    const result = await formatFuturesForClaude(mockSql as never, 'not-a-date');

    expect(result).not.toBeNull();
    expect(queryParams()).toContain(NOW.toISOString());
  });

  it('judges a market holiday against a 16:00 ET close (20:00Z in April)', async () => {
    // 2026-04-03 is Good Friday: no session, so no close hour of its own. The
    // clock (2026-04-06) is later, so the 16:00 ET fallback is the cutoff.
    mockSnapshots([makeSnapshot('ES')]);

    await formatFuturesForClaude(mockSql as never, '2026-04-03');

    expect(queryParams()).toContain('2026-04-03T20:00:00.000Z');
  });

  // ── Repo-wide call 6: a figure's sign and label follow what it prints ──

  // The ES-SPX basis line follows call 6 too; its tests are in the "ES-SPX
  // basis line" describe above.

  it.each([
    ['1.25', 'Volume Ratio: 1.3× 20-day avg — ELEVATED'],
    ['1.96', 'Volume Ratio: 2.0× 20-day avg — VERY ELEVATED'],
    ['0.66', 'Volume Ratio: 0.7× 20-day avg — NORMAL'],
    ['0.64', 'Volume Ratio: 0.6× 20-day avg — LOW'],
  ])(
    'labels a volume ratio of %s by the figure it prints',
    async (ratio, line) => {
      mockSnapshots([makeSnapshot('ES', { volume_ratio: ratio })]);

      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );

      expect(result).toContain(line);
    },
  );

  // ── Repo-wide call 6, labels: a cross-asset label reads the printed change ──
  //
  // fmtPct prints two decimals, so every threshold below compares the change
  // rounded to two decimals: a ZN change of 0.0996 prints "+0.10%" and is not
  // "flat", and one of 0.1049 prints "+0.10%" and is not "bonds rallying".
  // The figures sit on both sides of each threshold: a raw value just past it
  // that prints as the threshold itself, and one whose printed figure is past it.
  describe('labels follow the printed day change', () => {
    // The table rows below name different symbols, so the type is a partial map.
    const labelled = async (
      changes: Partial<Record<string, string>>,
    ): Promise<string> => {
      mockSnapshots(
        Object.entries(changes).map(([symbol, change_day_pct]) =>
          makeSnapshot(symbol, { change_day_pct }),
        ),
      );
      const result = await formatFuturesForClaude(
        mockSql as never,
        analysisDate,
      );
      return result ?? '';
    };

    it.each([
      // ZN `> 0.1`, `< -0.1` and `|x| < 0.1`, beside ES `< -0.2`
      {
        name: 'a ZN change printed +0.10% is not flat',
        changes: { ES: '-0.50', ZN: '0.0996' },
        printed: ['10Y Treasury (/ZN):', 'Since 8:30 CT: +0.10%'],
        absent: ['ZN flat', 'FLIGHT TO SAFETY', 'Broad liquidation'],
      },
      {
        name: 'a ZN change printed +0.09% is flat',
        changes: { ES: '-0.50', ZN: '0.0949' },
        printed: ['Since 8:30 CT: +0.09%', 'Signal: ZN flat'],
        absent: ['FLIGHT TO SAFETY', 'Broad liquidation'],
      },
      {
        name: 'a ZN change printed 0.00% is flat, with no minus sign',
        changes: { ES: '-0.50', ZN: '-0.004' },
        printed: ['Since 8:30 CT: 0.00%', 'Signal: ZN flat'],
        absent: ['-0.00'],
      },
      {
        name: 'a ZN change printed +0.10% is not bonds rallying',
        changes: { ES: '-0.50', ZN: '0.1049' },
        printed: ['10Y Treasury (/ZN):', 'Since 8:30 CT: +0.10%'],
        absent: ['FLIGHT TO SAFETY', 'ZN flat'],
      },
      {
        name: 'a ZN change printed +0.11% is bonds rallying',
        changes: { ES: '-0.50', ZN: '0.1051' },
        printed: ['Since 8:30 CT: +0.11%', 'Signal: FLIGHT TO SAFETY'],
        absent: ['ZN flat'],
      },
      {
        name: 'a ZN change printed -0.10% is not bonds selling',
        changes: { ES: '-0.50', ZN: '-0.1049' },
        printed: ['10Y Treasury (/ZN):', 'Since 8:30 CT: -0.10%'],
        absent: ['Broad liquidation', 'ZN flat'],
      },
      {
        name: 'a ZN change printed -0.11% is bonds selling',
        changes: { ES: '-0.50', ZN: '-0.1051' },
        printed: ['Since 8:30 CT: -0.11%', 'Signal: Broad liquidation'],
        absent: ['ZN flat'],
      },
      {
        name: 'an ES change printed -0.20% is not equities selling (ZN)',
        changes: { ES: '-0.2049', ZN: '0.30' },
        printed: ['Since 8:30 CT: -0.20%'],
        absent: ['FLIGHT TO SAFETY'],
      },
      {
        name: 'an ES change printed -0.21% is equities selling (ZN)',
        changes: { ES: '-0.2051', ZN: '0.30' },
        printed: ['Since 8:30 CT: -0.21%', 'Signal: FLIGHT TO SAFETY'],
        absent: [],
      },
      // CL `< -2` and `> 2`
      {
        name: 'a CL change printed -2.00% gives no oil signal',
        changes: { CL: '-2.004' },
        printed: ['Since 8:30 CT: -2.00%'],
        absent: ['Signal: Oil'],
      },
      {
        name: 'a CL change printed -2.01% is oil weakness',
        changes: { CL: '-2.006' },
        printed: ['Since 8:30 CT: -2.01%', 'Signal: Oil weakness'],
        absent: [],
      },
      {
        name: 'a CL change printed +2.00% gives no oil signal',
        changes: { CL: '2.004' },
        printed: ['Since 8:30 CT: +2.00%'],
        absent: ['Signal: Oil'],
      },
      {
        name: 'a CL change printed +2.01% is oil strength',
        changes: { CL: '2.006' },
        printed: ['Since 8:30 CT: +2.01%', 'Signal: Oil strength'],
        absent: [],
      },
      // GC `> 0.5` and `< -0.5`, with ES `< -0.2` / `> 0.2` and ZN `> 0.1`
      {
        name: 'a GC change printed +0.50% is not a safe-haven bid',
        changes: { ES: '-0.50', GC: '0.5049' },
        printed: ['Gold (/GC):', 'Since 8:30 CT: +0.50%'],
        absent: ['SAFE HAVEN BID'],
      },
      {
        name: 'a GC change printed +0.51% is a safe-haven bid',
        changes: { ES: '-0.50', GC: '0.5051' },
        printed: ['Since 8:30 CT: +0.51%', 'SAFE HAVEN BID'],
        absent: [],
      },
      {
        name: 'an ES change printed -0.20% is not equities falling (GC)',
        changes: { ES: '-0.2049', GC: '1.20' },
        printed: ['ES Futures (/ES):', 'Since 8:30 CT: -0.20%'],
        absent: ['SAFE HAVEN BID'],
      },
      {
        name: 'an ES change printed -0.21% is equities falling (GC)',
        changes: { ES: '-0.2051', GC: '1.20' },
        printed: ['Since 8:30 CT: -0.21%', 'SAFE HAVEN BID'],
        absent: [],
      },
      {
        name: 'a ZN change printed +0.10% is not bonds bid beside gold',
        changes: { ES: '-0.50', ZN: '0.1049', GC: '1.20' },
        printed: ['SAFE HAVEN BID'],
        absent: ['HIGH-CONVICTION'],
      },
      {
        name: 'a ZN change printed +0.11% is bonds bid beside gold',
        changes: { ES: '-0.50', ZN: '0.1051', GC: '1.20' },
        printed: ['SAFE HAVEN BID', 'HIGH-CONVICTION flight to safety'],
        absent: [],
      },
      {
        name: 'a GC change printed -0.50% is not gold sold',
        changes: { ES: '0.50', GC: '-0.5049' },
        printed: ['Gold (/GC):', 'Since 8:30 CT: -0.50%'],
        absent: ['Risk-on rotation'],
      },
      {
        name: 'a GC change printed -0.51% is gold sold',
        changes: { ES: '0.50', GC: '-0.5051' },
        printed: ['Since 8:30 CT: -0.51%', 'Risk-on rotation'],
        absent: [],
      },
      {
        name: 'an ES change printed +0.20% is not equities rallying (GC)',
        changes: { ES: '0.2049', GC: '-1.00' },
        printed: ['ES Futures (/ES):', 'Since 8:30 CT: +0.20%'],
        absent: ['Risk-on rotation'],
      },
      {
        name: 'an ES change printed +0.21% is equities rallying (GC)',
        changes: { ES: '0.2051', GC: '-1.00' },
        printed: ['Since 8:30 CT: +0.21%', 'Risk-on rotation'],
        absent: [],
      },
    ])('$name', async ({ changes, printed, absent }) => {
      const result = await labelled(changes);

      for (const text of printed) expect(result).toContain(text);
      for (const text of absent) expect(result).not.toContain(text);
    });

    // A change that prints 0.00% has no side (the owner's rule), so a line that
    // says two moves are aligned or diverging has nothing to say about it: the
    // line is left out, with no new word. The raw value's sign is never read.
    it.each([
      {
        name: 'NQ-ES: an ES change printed 0.00% beside a rising NQ',
        changes: { ES: '-0.004', NQ: '0.50' },
        absent: 'NQ-ES Direction',
      },
      {
        name: 'NQ-ES: an ES change printed 0.00% beside a falling NQ',
        changes: { ES: '0.004', NQ: '-0.50' },
        absent: 'NQ-ES Direction',
      },
      {
        name: 'NQ-ES: an NQ change printed 0.00% beside a falling ES',
        changes: { ES: '-0.50', NQ: '-0.004' },
        absent: 'NQ-ES Direction',
      },
      {
        name: 'NQ-ES: an NQ change printed 0.00% beside a rising ES',
        changes: { ES: '0.50', NQ: '0.004' },
        absent: 'NQ-ES Direction',
      },
      {
        name: 'NQ-ES: an exact-zero ES beside a rising NQ',
        changes: { ES: '0.00', NQ: '0.50' },
        absent: 'NQ-ES Direction',
      },
      {
        name: 'NQ-ES: an exact-zero NQ beside a falling ES',
        changes: { ES: '-0.50', NQ: '0.00' },
        absent: 'NQ-ES Direction',
      },
      {
        name: 'NQ-ES: both legs printed 0.00%',
        changes: { ES: '0.004', NQ: '-0.004' },
        absent: 'NQ-ES Direction',
      },
      {
        name: 'RTY-ES: an ES change printed 0.00% beside a rising RTY',
        changes: { ES: '-0.004', RTY: '0.50' },
        absent: 'RTY-ES Breadth',
      },
      {
        name: 'RTY-ES: an ES change printed 0.00% beside a falling RTY',
        changes: { ES: '0.004', RTY: '-0.50' },
        absent: 'RTY-ES Breadth',
      },
      {
        name: 'RTY-ES: an RTY change printed 0.00% beside a falling ES',
        changes: { ES: '-0.50', RTY: '0.004' },
        absent: 'RTY-ES Breadth',
      },
      {
        name: 'RTY-ES: an RTY change printed 0.00% beside a rising ES',
        changes: { ES: '0.50', RTY: '-0.004' },
        absent: 'RTY-ES Breadth',
      },
      {
        name: 'RTY-ES: an exact-zero ES beside a rising RTY',
        changes: { ES: '0.00', RTY: '0.50' },
        absent: 'RTY-ES Breadth',
      },
      {
        name: 'RTY-ES: an exact-zero RTY beside a falling ES',
        changes: { ES: '-0.50', RTY: '0.00' },
        absent: 'RTY-ES Breadth',
      },
      {
        name: 'RTY-ES: both legs printed 0.00%',
        changes: { ES: '-0.004', RTY: '0.004' },
        absent: 'RTY-ES Breadth',
      },
    ])('leaves out the alignment line, $name', async ({ changes, absent }) => {
      const result = await labelled(changes);

      expect(result).not.toContain(absent);
      // The other sections still print, with the zero as fmtPct shows it.
      expect(result).toContain('Since 8:30 CT: 0.00%');
      expect(result).not.toContain('-0.00');
      expect(result).not.toContain('+0.00');
    });

    // A change that prints 0.01% has a side, whatever the raw value was.
    it.each([
      {
        name: 'NQ-ES: an ES change printed +0.01% beside a rising NQ',
        changes: { ES: '0.0051', NQ: '0.50' },
        line: 'NQ-ES Direction: ALIGNED',
      },
      {
        name: 'NQ-ES: an ES change printed -0.01% beside a rising NQ',
        changes: { ES: '-0.0051', NQ: '0.50' },
        line: 'NQ-ES Direction: DIVERGING',
      },
      {
        name: 'NQ-ES: an NQ change printed -0.01% beside a rising ES',
        changes: { ES: '0.50', NQ: '-0.0051' },
        line: 'NQ-ES Direction: DIVERGING',
      },
      {
        name: 'RTY-ES: an ES change printed +0.01% beside a rising RTY',
        changes: { ES: '0.0051', RTY: '0.50' },
        line: 'RTY-ES Breadth: ALIGNED (broad move)',
      },
      {
        name: 'RTY-ES: an RTY change printed -0.01% beside a falling ES',
        changes: { ES: '-0.50', RTY: '-0.0051' },
        line: 'RTY-ES Breadth: ALIGNED (broad move)',
      },
      {
        name: 'RTY-ES: an ES change printed -0.01% beside a rising RTY',
        changes: { ES: '-0.0051', RTY: '0.50' },
        line: 'RTY-ES Breadth: DIVERGING (narrow/fragile)',
      },
    ])('keeps the alignment line, $name', async ({ changes, line }) => {
      const result = await labelled(changes);

      expect(result).toContain(line);
    });

    // "ZN flat — equity move is not macro-driven" needs an equity move: with
    // ES printing 0.00% there is none to explain.
    it.each([
      {
        name: 'an ES change printed 0.00% beside a flat ZN',
        changes: { ES: '-0.004', ZN: '0.05' },
        flat: false,
      },
      {
        name: 'an exact-zero ES beside a flat ZN',
        changes: { ES: '0.00', ZN: '0.05' },
        flat: false,
      },
      {
        name: 'a ZN change printed 0.00% beside an ES change printed 0.00%',
        changes: { ES: '0.004', ZN: '-0.004' },
        flat: false,
      },
      {
        name: 'an ES change printed +0.01% beside a flat ZN',
        changes: { ES: '0.0051', ZN: '0.05' },
        flat: true,
      },
      {
        name: 'an ES change printed -0.01% beside a flat ZN',
        changes: { ES: '-0.0051', ZN: '0.05' },
        flat: true,
      },
    ])('ZN flat signal, $name', async ({ changes, flat }) => {
      const result = await labelled(changes);

      expect(result.includes('Signal: ZN flat')).toBe(flat);
    });
  });

  // ── NQ without ES present ─────────────────────────────────────

  it('omits NQ/ES ratio when ES is absent', async () => {
    mockSnapshots([
      makeSnapshot('NQ', { price: '20500.00', change_day_pct: '0.5' }),
    ]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toContain('NQ Futures (/NQ)');
    // No NQ/ES ratio without ES
    expect(result).not.toContain('NQ/ES Ratio');
    // No direction check without ES day pct
    expect(result).not.toContain('NQ-ES Direction');
  });

  // ── The change-since-the-open label ─────────────────────

  // change_day_pct runs from the 8:30 CT open, not from the previous close
  // (computeSnapshot), and the block says so.
  it('labels the change "Since 8:30 CT" on all six contracts, never "Day:"', async () => {
    mockSnapshots(
      ['ES', 'NQ', 'ZN', 'RTY', 'CL', 'GC'].map((symbol) =>
        makeSnapshot(symbol),
      ),
    );

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    const lines = (result ?? '').split('\n');
    expect(lines.filter((line) => line.startsWith('  Current: '))).toEqual(
      new Array(6).fill(
        '  Current: 5,700.00 | 1H: +0.15% | Since 8:30 CT: -0.30%',
      ),
    );
    expect(lines.filter((line) => line.includes('Day:'))).toEqual([]);
  });

  // ── Output structure ────────────────────────────────────

  it('wraps output in Futures Context header', async () => {
    mockSnapshots([makeSnapshot('ES', { price: '5700.00' })]);

    const result = await formatFuturesForClaude(mockSql as never, analysisDate);

    expect(result).toMatch(/^## Futures Context\n\n/);
  });
});
