// @vitest-environment node

import { describe, it, expect } from 'vitest';
import { isNightSnapshotSkip, nightWindowEnd } from '../_lib/futures-night.js';

// Real timezone module, no mocks: the DST edge is the point of the
// CST (UTC-6) and CDT (UTC-5) rows.
describe('isNightSnapshotSkip', () => {
  it.each<[string, boolean]>([
    // CST (December): CT = UTC - 6
    ['2026-12-08T23:59:00Z', false], // 17:59, before the window
    ['2026-12-09T00:00:00Z', true], // 18:00, window opens, minute 0
    ['2026-12-09T00:05:00Z', false], // 18:05, the hourly slot
    ['2026-12-09T00:09:59Z', false], // 18:09, last second of the slot
    ['2026-12-09T00:10:00Z', true], // 18:10, slot closed
    ['2026-12-09T10:59:00Z', true], // 04:59
    ['2026-12-09T11:00:00Z', true], // 05:00, races uw-stream's last write
    ['2026-12-09T11:04:00Z', true], // 05:04
    ['2026-12-09T11:05:00Z', false], // 05:05, window over
    ['2026-12-09T11:10:00Z', false], // 05:10, off the slot but window over
    ['2026-12-09T15:00:00Z', false], // 09:00, day session
    ['2026-12-09T06:00:00Z', true], // 00:00, midnight reads as hour 0
    ['2026-12-09T06:05:00Z', false], // 00:05, the hourly slot
    ['2026-12-09T18:00:00Z', false], // 12:00, a minute-0 run by day goes on
  ])('CST %s -> %s', (iso, expected) => {
    expect(isNightSnapshotSkip(new Date(iso))).toBe(expected);
  });

  it.each<[string, boolean]>([
    // CDT (July): CT = UTC - 5
    ['2026-07-08T22:59:00Z', false], // 17:59
    ['2026-07-08T23:00:00Z', true], // 18:00
    ['2026-07-08T23:06:00Z', false], // 18:06, the hourly slot
    ['2026-07-09T10:00:00Z', true], // 05:00
    ['2026-07-09T10:05:00Z', false], // 05:05
  ])('CDT %s -> %s', (iso, expected) => {
    expect(isNightSnapshotSkip(new Date(iso))).toBe(expected);
  });
});

describe('nightWindowEnd', () => {
  it('is 05:00 CST on the CT day of the date', () => {
    expect(nightWindowEnd(new Date('2026-12-08T12:00:00Z')).toISOString()).toBe(
      '2026-12-08T11:00:00.000Z',
    );
  });

  it('is 05:00 CDT on the CT day of the date', () => {
    expect(nightWindowEnd(new Date('2026-07-08T12:00:00Z')).toISOString()).toBe(
      '2026-07-08T10:00:00.000Z',
    );
  });

  it('is 05:00 CDT on the spring-forward day (DST starts at 02:00 CT)', () => {
    expect(nightWindowEnd(new Date('2026-03-08T12:00:00Z')).toISOString()).toBe(
      '2026-03-08T10:00:00.000Z',
    );
  });

  it('is 05:00 CST on the fall-back day (DST ends at 02:00 CT)', () => {
    expect(nightWindowEnd(new Date('2026-11-01T12:00:00Z')).toISOString()).toBe(
      '2026-11-01T11:00:00.000Z',
    );
  });

  it('takes the CT calendar day, not the UTC day', () => {
    // 21:00 CST on Dec 8 is already Dec 9 in UTC: the window end is still
    // Dec 8's 05:00 CT, which passed 16 hours before.
    expect(nightWindowEnd(new Date('2026-12-09T03:00:00Z')).toISOString()).toBe(
      '2026-12-08T11:00:00.000Z',
    );
  });
});
