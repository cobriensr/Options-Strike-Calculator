// @vitest-environment node

import { describe, it, expect } from 'vitest';
import { ctHmToUtc } from '../_lib/ct-hm-to-utc.js';

describe('ctHmToUtc', () => {
  it.each([
    // CDT (UTC-5)
    ['2026-05-01', '08:30', '2026-05-01T13:30:00.000Z'],
    ['2026-05-01', '09:45', '2026-05-01T14:45:00.000Z'],
    ['2026-05-01', '15:00', '2026-05-01T20:00:00.000Z'],
    // CST (UTC-6)
    ['2026-01-15', '08:30', '2026-01-15T14:30:00.000Z'],
    ['2026-01-15', '15:00', '2026-01-15T21:00:00.000Z'],
    // The day the clocks go forward: the session itself is all CDT.
    ['2026-03-08', '15:00', '2026-03-08T20:00:00.000Z'],
    // Outside the session, so nothing leans on the 08:30 open: 07:00 CDT is
    // 12:00Z and 07:00 CST is 13:00Z.
    ['2026-05-01', '07:00', '2026-05-01T12:00:00.000Z'],
    ['2026-01-15', '07:00', '2026-01-15T13:00:00.000Z'],
    // Before the 02:00 change on the day the clocks go forward it is still
    // CST: 01:00 CST is 07:00Z.
    ['2026-03-08', '01:00', '2026-03-08T07:00:00.000Z'],
  ])('%s %s CT is %s', (date, hm, expected) => {
    expect(ctHmToUtc(date, hm)).toBe(expected);
  });

  it('reads a time with no minutes part as on the hour', () => {
    // The query schema only lets HH:MM through; the helper still takes a
    // missing minutes part as 0 rather than NaN.
    expect(ctHmToUtc('2026-05-01', '09')).toBe('2026-05-01T14:00:00.000Z');
  });
});
