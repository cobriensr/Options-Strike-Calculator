// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockSql = vi.fn();
vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

import {
  evaluateOpeningFlow,
  InvalidTradingDateError,
} from '../_lib/opening-flow-evaluator.js';

beforeEach(() => {
  vi.resetAllMocks();
  mockSql.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('evaluateOpeningFlow', () => {
  it('throws InvalidTradingDateError on a malformed date', async () => {
    await expect(
      evaluateOpeningFlow('not-a-date', { now: new Date() }),
    ).rejects.toBeInstanceOf(InvalidTradingDateError);
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns before_open status + null per-ticker payloads when now is pre-09:30 ET', async () => {
    // 2026-05-13 06:00 ET = 10:00 UTC. Open is at 13:30 UTC.
    const result = await evaluateOpeningFlow('2026-05-13', {
      now: new Date('2026-05-13T10:00:00Z'),
    });
    expect(result.windowStatus).toBe('before_open');
    expect(result.tickers.SPY).toEqual({
      slice1: null,
      slice2: null,
      signal: null,
    });
    expect(result.tickers.QQQ).toEqual({
      slice1: null,
      slice2: null,
      signal: null,
    });
    // No DB query when the window hasn't opened.
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns slice1 status when now is mid-slice-1 (09:32 ET, only slice 1 queried)', async () => {
    // 09:32 ET on 2026-05-13 — 2 minutes into slice 1. Provide synthetic
    // winning-call trades so slice1 has data; slice2 must NOT be queried.
    mockSql.mockResolvedValueOnce([
      {
        executed_at: '2026-05-13T13:31:00Z',
        strike: 745,
        option_type: 'C',
        price: 1.36,
        size: 30_000,
      },
    ]);
    const result = await evaluateOpeningFlow('2026-05-13', {
      now: new Date('2026-05-13T13:32:00Z'),
    });
    expect(result.windowStatus).toBe('slice1');
    expect(result.tickers.SPY?.slice1).not.toBeNull();
    // slice2 is populated by evaluateRule with zero-counts (not yet
    // confirmed). The evaluator only suppresses the slice2 SQL query
    // during slice1 — it doesn't suppress the result shape.
    expect(result.tickers.SPY?.slice2?.confirms).toBe(false);
    expect(result.tickers.SPY?.slice2?.totalPremium).toBe(0);
    // 2 tickers × 1 query each = 2 SQL calls in slice1 phase
    expect(mockSql).toHaveBeenCalledTimes(2);
  });

  it('reads NUMERIC columns that arrive as strings the same as numbers', async () => {
    // Neon returns NUMERIC as text. The numeric twin pins what the string
    // form must equal: a ticket for strike 745, a call, premium over $1M.
    const now = new Date('2026-05-13T13:32:00Z');
    mockSql.mockResolvedValueOnce([
      {
        executed_at: '2026-05-13T13:31:00Z',
        strike: 745,
        option_type: 'C',
        price: 1.36,
        size: 30_000,
      },
    ]);
    const numeric = await evaluateOpeningFlow('2026-05-13', { now });

    mockSql.mockResolvedValueOnce([
      {
        executed_at: '2026-05-13T13:31:00Z',
        strike: '745.000',
        option_type: 'C',
        price: '1.36',
        size: '30000',
      },
    ]);
    const fromText = await evaluateOpeningFlow('2026-05-13', { now });

    const ticket = fromText.tickers.SPY?.slice1?.tickets[0];
    expect(ticket?.strike).toBe(745);
    expect(ticket?.side).toBe('call');
    expect(ticket?.premium).toBeGreaterThan(1_000_000);
    expect(fromText.tickers.SPY?.slice1).toEqual(numeric.tickers.SPY?.slice1);
  });

  it('caps the slice-2 query at now while slice 2 is still running', async () => {
    const result = await evaluateOpeningFlow('2026-05-13', {
      now: new Date('2026-05-13T13:37:00Z'),
    });
    expect(result.windowStatus).toBe('slice2');
    // SPY slice 1, SPY slice 2, QQQ slice 1, QQQ slice 2.
    expect(mockSql).toHaveBeenCalledTimes(4);
    expect(mockSql.mock.calls[1]?.slice(1)).toEqual([
      'SPY',
      '2026-05-13',
      '2026-05-13T13:35:00.000Z',
      '2026-05-13T13:37:00.000Z',
    ]);
  });

  it('reads the system clock when no now is given', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-13T10:00:00Z'));
    const result = await evaluateOpeningFlow('2026-05-13');
    // 06:00 ET on the requested date: before the open, and not treated as
    // a historical replay, so no query runs.
    expect(result.windowStatus).toBe('before_open');
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('returns evaluating status at 09:42 ET (between slice2End and close)', async () => {
    // 09:42 ET — past slice 2 end (09:40), before close (09:45). Both
    // slice1 + slice2 queries run.
    const result = await evaluateOpeningFlow('2026-05-13', {
      now: new Date('2026-05-13T13:42:00Z'),
    });
    expect(result.windowStatus).toBe('evaluating');
    // 2 tickers × 2 queries = 4 SQL calls
    expect(mockSql).toHaveBeenCalledTimes(4);
  });

  it('returns closed status for a historical date (time-travel forces effective-now to 1h past open)', async () => {
    // Real wall-clock is days later, but the evaluator should ignore
    // that and pretend the request landed an hour past the requested
    // date's open — yielding 'closed' status.
    const result = await evaluateOpeningFlow('2026-05-13', {
      now: new Date('2026-05-19T20:00:00Z'),
    });
    expect(result.windowStatus).toBe('closed');
    // The asOfUtc reflects the synthetic effective-now (openMs + 1h),
    // not the wall-clock provided in `opts.now`.
    const asOfMs = Date.parse(result.asOfUtc);
    const openMs = Date.parse(result.openUtc);
    expect(asOfMs - openMs).toBe(60 * 60_000);
  });

  it('echoes the requested date, open ISO, and OFS constants on the result', async () => {
    const result = await evaluateOpeningFlow('2026-05-13', {
      now: new Date('2026-05-13T10:00:00Z'),
    });
    expect(result.date).toBe('2026-05-13');
    expect(result.openUtc).toBe('2026-05-13T13:30:00.000Z');
    expect(result.slice1EndUtc).toBe('2026-05-13T13:35:00.000Z');
    expect(result.slice2EndUtc).toBe('2026-05-13T13:40:00.000Z');
    // OFS constants are frozen on the result for historical replays.
    expect(typeof result.stopPct).toBe('number');
    expect(typeof result.exitMinutesFromEntry).toBe('number');
  });
});
