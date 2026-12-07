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
