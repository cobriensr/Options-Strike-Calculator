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
vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { parseEntryTimeAsUtc } from '../_lib/analyze-context-helpers.js';
import {
  getPreviousRecommendation,
  getPriorSettlement,
  saveAnalysis,
} from '../_lib/db-analyses.js';
import { getDb } from '../_lib/db.js';
import logger from '../_lib/logger.js';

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

  // The previous-recommendation lookup trusts the stored mode, so it is the
  // mode the call asked for. `context.mode` is unchecked request input, so
  // anything but the three modes keeps the model's label.
  it.each<[string, unknown, string | undefined, string]>([
    ['the call asked for midday', 'midday', 'entry', 'midday'],
    ['the call asked for review', 'review', 'midday', 'review'],
    ['the call asked for entry', 'entry', 'midday', 'entry'],
    ['the call names no mode', undefined, 'midday', 'midday'],
    ['the call mode is not one of the three', 'intraday', 'midday', 'midday'],
    ['the call mode is not a string', 3, 'review', 'review'],
    ['neither names a mode', undefined, undefined, 'entry'],
    ['the call mode is unknown and unlabelled', 'MIDDAY', undefined, 'entry'],
  ])(
    'stores the right mode when %s',
    async (_name, callMode, label, stored) => {
      const tag = mockSqlReturning([]);
      const analysis = {
        mode: label,
        structure: 'IRON CONDOR',
        confidence: 'HIGH',
        suggestedDelta: 10,
      };

      await saveAnalysis(
        { selectedDate: '2026-06-07', entryTime: '9:35 AM CT', mode: callMode },
        analysis,
      );

      const values = tag.mock.calls[0]!.slice(1);
      expect(values[3]).toBe(stored);
      // full_response keeps the model's own label.
      expect(values[11]).toBe(JSON.stringify(analysis));
    },
  );

  it('rejects when the insert rejects', async () => {
    const failure = new Error('analyses unreachable');
    const tag = vi.fn().mockRejectedValueOnce(failure);
    vi.mocked(getDb).mockReturnValue(
      tag as unknown as ReturnType<typeof getDb>,
    );

    await expect(
      saveAnalysis(
        { selectedDate: '2026-06-07', mode: 'midday' },
        { structure: 'SIT OUT', confidence: 'LOW', suggestedDelta: 0 },
      ),
    ).rejects.toBe(failure);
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

  it('rejects when the read rejects, so the caller can tell it from no row', async () => {
    const failure = new Error('analyses unreachable');
    const tag = vi.fn().mockRejectedValueOnce(failure);
    vi.mocked(getDb).mockReturnValue(
      tag as unknown as ReturnType<typeof getDb>,
    );

    await expect(
      getPreviousRecommendation('2026-06-07', 'midday'),
    ).rejects.toBe(failure);
  });
});

describe('getPreviousRecommendation: only what came earlier in the day', () => {
  const DATE = '2026-06-08';

  beforeEach(() => {
    vi.mocked(getDb).mockReset();
    vi.mocked(logger.warn).mockReset();
  });

  /** A stored row. `structure` names it, so the output shows which was picked. */
  function storedRow(
    structure: string,
    mode: string,
    entryTime: string,
    createdAt: string | Date,
  ) {
    return {
      mode,
      entry_time: entryTime,
      structure,
      confidence: 'HIGH',
      suggested_delta: 10,
      hedge: null,
      spx: 6900,
      vix: 14.2,
      vix1d: 11,
      full_response: {},
      created_at: createdAt,
    };
  }

  /** The name of the row the lookup picked for this call, or null. */
  async function picked(
    rows: unknown[],
    mode: 'midday' | 'review',
    entryTime?: string,
  ): Promise<string | null> {
    mockSqlReturning(rows);
    const asOf =
      entryTime === undefined
        ? undefined
        : parseEntryTimeAsUtc(entryTime, DATE);
    const out = await getPreviousRecommendation(DATE, mode, asOf);
    return /Structure: (\S+)/.exec(out ?? '')?.[1] ?? null;
  }

  it('picks the latest earlier entry time over a newer created_at', async () => {
    const rows = [
      storedRow('saved-late', 'midday', '9:30 AM CT', '2026-06-08T20:00:00Z'),
      storedRow('latest', 'midday', '10:00 AM CT', '2026-06-08T15:00:00Z'),
    ];

    expect(await picked(rows, 'midday', '11:00 AM CT')).toBe('latest');
  });

  it('skips a row after the entry time of the call', async () => {
    const later = storedRow(
      'after',
      'midday',
      '1:00 PM CT',
      '2026-06-08T20:00:00Z',
    );
    const rows = [
      later,
      storedRow('before', 'entry', '9:05 AM CT', '2026-06-08T15:00:00Z'),
    ];

    expect(await picked(rows, 'midday', '11:00 AM CT')).toBe('before');
    expect(await picked([later], 'midday', '11:00 AM CT')).toBeNull();
  });

  describe('at the same minute as the call', () => {
    const sameEntry = storedRow(
      'same-entry',
      'entry',
      '10:30 AM CT',
      '2026-06-08T15:31:00Z',
    );
    const sameMidday = storedRow(
      'same-midday',
      'midday',
      '10:30 AM CT',
      '2026-06-08T15:35:00Z',
    );

    it('a midday call skips an earlier midday but reads an entry', async () => {
      expect(
        await picked([sameMidday, sameEntry], 'midday', '10:30 AM CT'),
      ).toBe('same-entry');
      expect(await picked([sameMidday], 'midday', '10:30 AM CT')).toBeNull();
    });

    it('a review call reads a midday', async () => {
      expect(await picked([sameMidday], 'review', '10:30 AM CT')).toBe(
        'same-midday',
      );
    });
  });

  // The older row's created_at is a Date and the newer one's a string: compared
  // as text a Date sorts above any ISO string, so only a time compare passes.
  it.each([
    ['older first', false],
    ['newer first', true],
  ])(
    'breaks a tie at the same entry time by the newer created_at (%s)',
    async (_order, newerFirst) => {
      const older = storedRow(
        'tie-older',
        'midday',
        '10:30 AM CT',
        new Date('2026-06-08T15:31:00Z'),
      );
      const newer = storedRow(
        'tie-newer',
        'midday',
        '10:30 AM CT',
        '2026-06-08T15:40:00.000Z',
      );
      const rows = newerFirst ? [newer, older] : [older, newer];

      expect(await picked(rows, 'midday', '11:00 AM CT')).toBe('tie-newer');
    },
  );

  it.each([
    ['its pattern rejects', '09:35'],
    ['makes the parser throw', '13:00 PM CT'],
  ])(
    'skips a row whose entry time %s, and keeps the good row',
    async (_label, entryTime) => {
      const bad = storedRow('bad', 'midday', entryTime, '2026-06-08T20:00:00Z');
      const good = storedRow(
        'good',
        'entry',
        '9:05 AM CT',
        '2026-06-08T14:00:00Z',
      );

      expect(await picked([bad, good], 'midday', '11:00 AM CT')).toBe('good');
      expect(await picked([bad], 'midday', '11:00 AM CT')).toBeNull();
    },
  );

  it('compares a row stored in ET with a call in CT', async () => {
    // 11:15 AM ET is 10:15 CT, before the call. 11:45 AM ET is 10:45 CT.
    const rows = [
      storedRow('in-ct', 'entry', '10:00 AM CT', '2026-06-08T15:00:00Z'),
      storedRow('in-et', 'midday', '11:15 AM ET', '2026-06-08T15:16:00Z'),
      storedRow('in-et-later', 'midday', '11:45 AM ET', '2026-06-08T15:46:00Z'),
    ];

    expect(await picked(rows, 'midday', '10:30 AM CT')).toBe('in-et');
  });

  it.each<['midday' | 'review', string | undefined]>([
    ['midday', '11:00 AM CT'],
    ['midday', undefined],
    ['review', '3:00 PM CT'],
    ['review', undefined],
  ])('never picks a review row (%s call at %s)', async (mode, entryTime) => {
    const review = storedRow(
      'a-review',
      'review',
      '9:00 AM CT',
      '2026-06-08T21:00:00Z',
    );
    const entry = storedRow(
      'an-entry',
      'entry',
      '8:45 AM CT',
      '2026-06-08T14:00:00Z',
    );

    expect(await picked([review, entry], mode, entryTime)).toBe('an-entry');
    expect(await picked([review], mode, entryTime)).toBeNull();
  });

  it('prefers a bounded midday in review mode, else an entry', async () => {
    const rows = [
      storedRow('entry-1100', 'entry', '11:00 AM CT', '2026-06-08T20:00:00Z'),
      storedRow('midday-1000', 'midday', '10:00 AM CT', '2026-06-08T15:00:00Z'),
    ];

    expect(await picked(rows, 'review', '3:00 PM CT')).toBe('midday-1000');
    expect(await picked(rows, 'midday', '3:00 PM CT')).toBe('entry-1100');

    const onlyLaterMidday = [
      storedRow('entry-0905', 'entry', '9:05 AM CT', '2026-06-08T14:05:00Z'),
      storedRow('midday-1300', 'midday', '1:00 PM CT', '2026-06-08T18:00:00Z'),
    ];

    expect(await picked(onlyLaterMidday, 'review', '12:00 PM CT')).toBe(
      'entry-0905',
    );
  });

  describe('with no entry time for the call', () => {
    const laterTime = storedRow(
      'later-time',
      'midday',
      '1:00 PM CT',
      '2026-06-08T15:00:00Z',
    );
    const newerSave = storedRow(
      'newer-save',
      'entry',
      '9:05 AM CT',
      '2026-06-08T20:00:00Z',
    );

    it('a midday call reads the newest created_at', async () => {
      expect(await picked([laterTime, newerSave], 'midday')).toBe('newer-save');
    });

    it('a review call reads the newest midday, else the newest entry', async () => {
      const olderMidday = storedRow(
        'older-midday',
        'midday',
        '2:00 PM CT',
        '2026-06-08T14:00:00Z',
      );
      const olderEntry = storedRow(
        'older-entry',
        'entry',
        '9:00 AM CT',
        '2026-06-08T14:00:00Z',
      );

      expect(await picked([olderMidday, newerSave, laterTime], 'review')).toBe(
        'later-time',
      );
      expect(await picked([olderEntry, newerSave], 'review')).toBe(
        'newer-save',
      );
    });
  });

  it.each([
    [49, 0],
    [50, 1],
  ])(
    'with %i rows back, warns about the row limit %i time(s)',
    async (count, warnings) => {
      const rows = Array.from({ length: count }, (_, i) =>
        storedRow(`r${i}`, 'entry', '9:05 AM CT', '2026-06-08T14:00:00Z'),
      );

      await picked(rows, 'midday', '11:00 AM CT');

      expect(logger.warn).toHaveBeenCalledTimes(warnings);
      if (warnings > 0) {
        expect(logger.warn).toHaveBeenCalledWith(
          { date: DATE, limit: 50 },
          'previous recommendation read hit its row limit',
        );
      }
    },
  );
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
