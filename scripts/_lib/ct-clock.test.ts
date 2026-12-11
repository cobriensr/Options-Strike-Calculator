// @vitest-environment node

/**
 * The Central-time labels the history commands print (ct-clock.ts): a minute
 * as `08:30`, and as `08:30 CT`. Pure; the zone is the formatter's, not the
 * machine's, so a run on a box set to another zone reads the same.
 */

import { describe, expect, it } from 'vitest';

import { ctClock, ctTime, minuteRuns } from './ct-clock.js';

const iso = (value: string): number => Date.parse(value);

describe('ctTime and ctClock', () => {
  it.each([
    ['the open in daylight time', '2026-10-13T13:30:00.000Z', '08:30'],
    ['the open in standard time', '2026-11-05T14:30:00.000Z', '08:30'],
    ['the last session minute', '2026-10-13T19:59:00.000Z', '14:59'],
    [
      'a single-digit hour and minute, padded',
      '2026-10-13T12:05:00.000Z',
      '07:05',
    ],
    ['midnight, as 00:00 and not 24:00', '2026-10-13T05:00:00.000Z', '00:00'],
    ['the minute before midnight', '2026-10-13T04:59:00.000Z', '23:59'],
    [
      '01:30 before the fall clock change (CDT)',
      '2026-11-01T06:30:00.000Z',
      '01:30',
    ],
    [
      '01:30 after the fall clock change (CST)',
      '2026-11-01T07:30:00.000Z',
      '01:30',
    ],
    [
      '03:30 after the spring clock change (CDT)',
      '2026-03-08T08:30:00.000Z',
      '03:30',
    ],
  ])('reads %s', (_name, instant, time) => {
    expect(ctTime(iso(instant))).toBe(time);
    expect(ctClock(iso(instant))).toBe(`${time} CT`);
  });

  it('ignores the seconds and the date', () => {
    expect(ctTime(iso('2026-10-13T13:30:59.999Z'))).toBe('08:30');
    expect(ctTime(iso('2025-01-02T14:30:00.000Z'))).toBe('08:30');
  });
});

describe('minuteRuns', () => {
  const OPEN = iso('2026-10-13T13:30:00.000Z'); // 08:30 CT
  const at = (i: number): number => OPEN + i * 60_000;

  it.each([
    ['no minute', [], ''],
    ['one minute', [at(100)], '10:10 CT'],
    ['a run of two', [at(0), at(1)], '08:30-08:31 CT (2 min)'],
    [
      'a whole session as one run',
      Array.from({ length: 390 }, (_, i) => at(i)),
      '08:30-14:59 CT (390 min)',
    ],
    [
      'a run and a single minute, in time order whatever the input order',
      [at(200), at(11), at(10), at(12)],
      '08:40-08:42 CT (3 min), 11:50 CT',
    ],
  ])('writes %s', (_name, minutes, text) => {
    expect(minuteRuns(minutes)).toBe(text);
  });

  it('stops at 8 runs and says how many more', () => {
    // 21 minutes two apart: 21 runs of one.
    const minutes = Array.from({ length: 21 }, (_, i) => at(i * 2));

    const text = minuteRuns(minutes);

    expect(text.split(', ')).toHaveLength(8);
    expect(text.startsWith('08:30 CT, 08:32 CT, 08:34 CT')).toBe(true);
    expect(text.endsWith('08:44 CT and 13 more run(s)')).toBe(true);
  });
});
