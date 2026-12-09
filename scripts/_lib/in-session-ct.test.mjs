// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { isInSessionCT } from './in-session-ct.mjs';

// The 08:30-14:59 CT session window, tested at its edges in both offsets:
// CDT is UTC-5 (March 24, 2026 is after the March 8 clock change) and CST is
// UTC-6 (January 21, 2026).
describe('isInSessionCT', () => {
  it.each([
    // [label, UTC instant, expected]
    ['mid-session, CDT', '2026-03-24T14:30:00Z', true],
    ['the open, 08:30 CDT', '2026-03-24T13:30:00Z', true],
    ['one minute before the open, CDT', '2026-03-24T13:29:00Z', false],
    ['the last minute, 14:59 CDT', '2026-03-24T19:59:00Z', true],
    ['the close, 15:00 CDT', '2026-03-24T20:00:00Z', false],
    ['the open, 08:30 CST', '2026-01-21T14:30:00Z', true],
    ['one minute before the open, CST', '2026-01-21T14:29:00Z', false],
    ['the last minute, 14:59 CST', '2026-01-21T20:59:00Z', true],
    ['the close, 15:00 CST', '2026-01-21T21:00:00Z', false],
    ['pre-market, 04:00 CDT', '2026-03-24T09:00:00Z', false],
    ['after hours, 19:00 CDT', '2026-03-25T00:00:00Z', false],
    // Intl may print the midnight hour as "24" with hour12:false; either way
    // it is outside the window.
    ['midnight CDT', '2026-03-24T05:00:00Z', false],
    ['half past midnight CDT', '2026-03-24T05:30:00Z', false],
  ])('%s', (_label, instant, expected) => {
    expect(isInSessionCT(instant)).toBe(expected);
  });

  it('takes a Date or epoch milliseconds as well as a string', () => {
    const at = '2026-03-24T14:30:00Z';
    expect(isInSessionCT(new Date(at))).toBe(true);
    expect(isInSessionCT(Date.parse(at))).toBe(true);
  });

  // One unparseable timestamp used to throw a RangeError out of the
  // formatter and abort the whole backfill. It is out of the session now:
  // the row is dropped and the run goes on.
  it.each([
    ['an unparseable string', 'not a timestamp'],
    ['an empty string', ''],
    ['undefined', undefined],
    ['an invalid Date', new Date('nope')],
    ['NaN', Number.NaN],
  ])('returns false for %s, without throwing', (_label, value) => {
    expect(() => isInSessionCT(value)).not.toThrow();
    expect(isInSessionCT(value)).toBe(false);
  });

  it('drops only the bad row when it filters a mixed batch', () => {
    const rows = [
      '2026-03-24T14:30:00Z',
      'garbage',
      '2026-03-24T20:30:00Z',
      '2026-03-24T15:00:00Z',
    ];
    expect(rows.filter((r) => isInSessionCT(r))).toEqual([
      '2026-03-24T14:30:00Z',
      '2026-03-24T15:00:00Z',
    ]);
  });
});
