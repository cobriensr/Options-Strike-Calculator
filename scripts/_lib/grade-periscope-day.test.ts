// @vitest-environment node

/**
 * The pure helpers of scripts/grade-periscope-day.mjs: the EOD instant of a
 * trading date and the one-line-per-slot print of its --dry-run. The script
 * itself connects to Neon when it loads, so nothing here imports it.
 */

import { describe, expect, it } from 'vitest';

import { eodForDate, formatSlotLine } from './grade-periscope-day.js';

describe('eodForDate', () => {
  it('is 20:00 UTC in CDT (March to November): 15:00 CT', () => {
    expect(eodForDate('2026-05-08')?.toISOString()).toBe(
      '2026-05-08T20:00:00.000Z',
    );
  });

  // The script once pinned 20:00 UTC for every date, which is 14:00 CST from
  // November to March: the EOD close and the clamp of every candle stream sat
  // an hour early.
  it('is 21:00 UTC in CST (November to March): 15:00 CT', () => {
    expect(eodForDate('2026-01-15')?.toISOString()).toBe(
      '2026-01-15T21:00:00.000Z',
    );
  });

  it.each([
    // The Sunday DST starts: 2 AM CST becomes 3 AM CDT, so 15:00 is CDT.
    ['2026-03-08', '2026-03-08T20:00:00.000Z'],
    // The Sunday DST ends: 2 AM CDT becomes 1 AM CST, so 15:00 is CST.
    ['2026-11-01', '2026-11-01T21:00:00.000Z'],
  ])('is right on the DST change day %s', (date, expected) => {
    expect(eodForDate(date)?.toISOString()).toBe(expected);
  });

  it('returns a Date, not an ISO string', () => {
    expect(eodForDate('2026-05-08')).toBeInstanceOf(Date);
  });

  it.each(['2026-13-45', '2026-02-30', 'not-a-date', ''])(
    'returns null for the bad date "%s", so the script can stop naming it',
    (date) => {
      expect(eodForDate(date)).toBeNull();
    },
  );
});

describe('formatSlotLine', () => {
  const GRADE = {
    periscopeAnalysisId: 101,
    // 14:00 UTC on 2026-05-08 is 09:00 CT (CDT).
    slotCapturedAt: '2026-05-08T14:00:00.000Z',
    mode: 'intraday',
    biasCall: 'long-only',
    biasCorrect: true,
    regimeCorrect: false,
  } as const;

  it('prints the analysis id, the slot time in CT, the mode, the bias and both verdicts', () => {
    expect(formatSlotLine(GRADE)).toBe(
      '  #101  09:00 CT  intraday  bias=long-only  bias_correct=true  regime_correct=false',
    );
  });

  it('reads the slot in CST as well: 15:30 UTC in January is 09:30 CT', () => {
    expect(
      formatSlotLine({ ...GRADE, slotCapturedAt: '2026-01-15T15:30:00.000Z' }),
    ).toContain('  09:30 CT  ');
  });

  it('pads a single-digit CT hour and minute', () => {
    // 13:05 UTC in May is 08:05 CT.
    expect(
      formatSlotLine({ ...GRADE, slotCapturedAt: '2026-05-08T13:05:00.000Z' }),
    ).toContain('  08:05 CT  ');
  });

  it('shows an ungraded bias (a no-trade slot) as null, not false', () => {
    const line = formatSlotLine({
      ...GRADE,
      biasCall: 'no-trade',
      biasCorrect: null,
    });
    expect(line).toContain('bias=no-trade  bias_correct=null  ');
    expect(line).not.toContain('bias_correct=false');
  });

  it('shows an ungraded regime as null', () => {
    expect(formatSlotLine({ ...GRADE, regimeCorrect: null })).toMatch(
      /regime_correct=null$/,
    );
  });

  it('shows a playbook with no bias as bias=null', () => {
    expect(
      formatSlotLine({ ...GRADE, biasCall: null, biasCorrect: null }),
    ).toContain('  bias=null  bias_correct=null  ');
  });

  it('prints each mode as it is stored', () => {
    expect(formatSlotLine({ ...GRADE, mode: 'pre_trade' })).toContain(
      '  pre_trade  ',
    );
  });
});
