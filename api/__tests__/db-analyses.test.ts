// @vitest-environment node

/**
 * Tests for db-analyses.ts. Mocks the Neon SQL tagged template through
 * getDb and the withDbRetry passthrough, then verifies that the query
 * functions still return correct data through the retry wrapper (H7).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

import {
  getPreviousRecommendation,
  getPriorSettlement,
  saveAnalysis,
} from '../_lib/db-analyses.js';
import { getDb } from '../_lib/db.js';

function mockSqlReturning(rows: unknown[]) {
  const tag = vi.fn().mockResolvedValueOnce(rows);
  vi.mocked(getDb).mockReturnValue(tag as unknown as ReturnType<typeof getDb>);
  return tag;
}

describe('saveAnalysis', () => {
  beforeEach(() => {
    vi.mocked(getDb).mockReset();
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
  ])(
    'binds a suggested delta of 0 (a NOT NULL column) when it is %s',
    async (_name, suggestedDelta) => {
      const tag = mockSqlReturning([]);
      const analysis = {
        structure: 'IRON CONDOR',
        confidence: 'HIGH',
        suggestedDelta,
      };

      await saveAnalysis(
        { selectedDate: '2026-06-07', entryTime: '09:35' },
        analysis,
        42,
      );

      expect(tag).toHaveBeenCalledTimes(1);
      expect(tag.mock.calls[0]!.slice(1)).toEqual([
        42,
        '2026-06-07',
        '09:35',
        'entry',
        'IRON CONDOR',
        'HIGH',
        0,
        null,
        null,
        null,
        null,
        JSON.stringify(analysis),
        null,
      ]);
    },
  );

  it('binds every supplied field in column order', async () => {
    const tag = mockSqlReturning([]);
    const analysis = {
      mode: 'midday',
      structure: 'PUT CREDIT SPREAD',
      confidence: 'MEDIUM',
      suggestedDelta: 12,
      hedge: { recommendation: 'buy a put wing' },
    };

    await saveAnalysis(
      {
        selectedDate: '2026-06-07',
        entryTime: '12:05',
        spx: 6900,
        vix: 14.2,
        vix1d: 11,
      },
      analysis,
      null,
      'hash-1',
    );

    expect(tag.mock.calls[0]!.slice(1)).toEqual([
      null,
      '2026-06-07',
      '12:05',
      'midday',
      'PUT CREDIT SPREAD',
      'MEDIUM',
      12,
      6900,
      14.2,
      11,
      'buy a put wing',
      JSON.stringify(analysis),
      'hash-1',
    ]);
  });
});

describe('getPreviousRecommendation', () => {
  beforeEach(() => {
    vi.mocked(getDb).mockReset();
  });

  it('returns null for entry mode without querying the DB', async () => {
    const out = await getPreviousRecommendation('2026-06-07', 'entry');
    expect(out).toBeNull();
    expect(getDb).not.toHaveBeenCalled();
  });

  it('returns null for an unknown mode', async () => {
    const out = await getPreviousRecommendation('2026-06-07', 'bogus');
    expect(out).toBeNull();
  });

  it('returns null when midday mode finds no prior analysis', async () => {
    mockSqlReturning([]);
    const out = await getPreviousRecommendation('2026-06-07', 'midday');
    expect(out).toBeNull();
  });

  it('formats the prior recommendation through the withDbRetry wrapper (midday)', async () => {
    mockSqlReturning([
      {
        mode: 'entry',
        entry_time: '9:35 AM',
        structure: 'iron_condor',
        confidence: 'HIGH',
        suggested_delta: 12,
        hedge: 'none',
        spx: 6900,
        vix: 14.2,
        vix1d: 11.0,
        full_response: JSON.stringify({
          reasoning: 'Range-bound tape',
          observations: ['obs1', 'obs2'],
        }),
        created_at: '2026-06-07T13:40:00Z',
      },
    ]);
    const out = await getPreviousRecommendation('2026-06-07', 'midday');
    expect(out).toContain('=== Previous ENTRY Analysis (9:35 AM) ===');
    expect(out).toContain('Structure: iron_condor');
    expect(out).toContain('Reasoning: Range-bound tape');
    expect(out).toContain('- obs1');
  });

  it('handles an already-parsed full_response object (review)', async () => {
    mockSqlReturning([
      {
        mode: 'midday',
        entry_time: '12:00 PM',
        structure: 'put_spread',
        confidence: 'MEDIUM',
        suggested_delta: 20,
        hedge: null,
        spx: 6850,
        vix: 15.0,
        vix1d: 12.0,
        full_response: { reasoning: 'Trend down' },
        created_at: '2026-06-07T17:00:00Z',
      },
    ]);
    const out = await getPreviousRecommendation('2026-06-07', 'review');
    expect(out).toContain('=== Previous MIDDAY Analysis (12:00 PM) ===');
    expect(out).toContain('Reasoning: Trend down');
    expect(out).toContain('Hedge: N/A');
  });

  /** A prior entry analysis row whose full_response is `fullResponse`. */
  function priorRow(fullResponse: unknown) {
    return {
      mode: 'entry',
      entry_time: '9:35 AM',
      structure: 'iron_condor',
      confidence: 'HIGH',
      suggested_delta: 12,
      hedge: null,
      spx: 6900,
      vix: 14.2,
      vix1d: 11.0,
      full_response: fullResponse,
      created_at: '2026-06-07T13:40:00Z',
    };
  }

  it('prints only the block headers when the management, entry and strike sections are empty objects', async () => {
    mockSqlReturning([
      priorRow({ managementRules: {}, entryPlan: {}, strikeGuidance: {} }),
    ]);

    const out = await getPreviousRecommendation('2026-06-07', 'midday');

    // The entry-plan block was entered, so its header is there ...
    expect(out).toContain('Entry plan (RECOMMENDED strikes');
    // ... and every line inside the three blocks was skipped.
    for (const absent of [
      'Profit target:',
      'Stop conditions:',
      'Flow reversal signal:',
      'Max total size:',
      'Entry 1 (recommended)',
      'Entry 2 condition',
      'Entry 3 condition',
      'Put strike guidance:',
      'Call strike guidance:',
    ]) {
      expect(out).not.toContain(absent);
    }
  });

  it('ends the entry 1 line after the dash when it has no note, without printing undefined', async () => {
    mockSqlReturning([
      priorRow({
        entryPlan: {
          entry1: { structure: 'IRON CONDOR', delta: 10, sizePercent: 50 },
        },
      }),
    ]);

    const out = await getPreviousRecommendation('2026-06-07', 'midday');

    expect(out!.split('\n')).toContain(
      'Entry 1 (recommended): IRON CONDOR 10Δ at 50% — ',
    );
    expect(out).not.toContain('undefined');
  });
});

describe('getPriorSettlement', () => {
  beforeEach(() => {
    vi.mocked(getDb).mockReset();
  });

  it('returns the stored settlement of the prior trading day', async () => {
    const tag = mockSqlReturning([{ settlement: 7182.73 }]);

    expect(await getPriorSettlement('2026-11-27')).toBe(7182.73);

    expect(tag).toHaveBeenCalledTimes(1);
    const text = (tag.mock.calls[0]![0] as readonly string[]).join('$?');
    expect(text).toMatch(/FROM\s+outcomes/);
    expect(text).toMatch(/settlement::float8/);
  });

  // The date bound into the query is the prior trading day, so a weekend or a
  // closed day between the two dates is skipped.
  it.each([
    ['across a weekend (Monday)', '2026-12-07', '2026-12-04'],
    ['across a weekend (Monday, 12-14)', '2026-12-14', '2026-12-11'],
    [
      'across a holiday (the day after Thanksgiving)',
      '2026-11-27',
      '2026-11-25',
    ],
    [
      'across a Monday holiday (the day after Labor Day)',
      '2026-09-08',
      '2026-09-04',
    ],
    ['an ordinary weekday', '2026-12-03', '2026-12-02'],
  ])(
    'reads the row of the prior trading day %s',
    async (_label, date, prior) => {
      const tag = mockSqlReturning([{ settlement: 6900 }]);

      await getPriorSettlement(date);

      expect(tag.mock.calls[0]!.slice(1)).toEqual([prior]);
    },
  );

  it('returns null when outcomes has no row for that day', async () => {
    mockSqlReturning([]);

    expect(await getPriorSettlement('2026-12-07')).toBeNull();
  });

  // settlement is a nullable column, and a print at or below zero is not a
  // price: the gap line divides by it.
  it.each([
    ['NULL', null],
    ['zero', 0],
    ['negative', -7182.73],
    ['NaN', Number.NaN],
    // float8 holds Infinity, and a NUMERIC does from Postgres 14.
    ['Infinity', Number.POSITIVE_INFINITY],
    ['text', '7182.73'],
  ])('returns null when the stored settlement is %s', async (_label, value) => {
    mockSqlReturning([{ settlement: value }]);

    expect(await getPriorSettlement('2026-12-07')).toBeNull();
  });

  it('rejects when the query rejects', async () => {
    const failure = new Error('outcomes unreachable');
    const tag = vi.fn().mockRejectedValueOnce(failure);
    vi.mocked(getDb).mockReturnValue(
      tag as unknown as ReturnType<typeof getDb>,
    );

    await expect(getPriorSettlement('2026-12-07')).rejects.toBe(failure);
  });

  it('rejects for a date that is not YYYY-MM-DD, without querying', async () => {
    const tag = mockSqlReturning([]);

    await expect(getPriorSettlement('not-a-date')).rejects.toThrow(
      /priorTradingDay/,
    );

    expect(tag).not.toHaveBeenCalled();
  });
});
