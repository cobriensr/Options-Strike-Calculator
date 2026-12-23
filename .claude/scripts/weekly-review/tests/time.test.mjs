import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ctDate,
  ctMidnight,
  ctOffsetHours,
  ctStamp,
  ctWallToMs,
  marketMinutesBetween,
  reviewWindows,
  WEEK,
} from '../lib/time.mjs';

const utc = (s) => Date.parse(s);

test('CT midnight follows the daylight-saving change on both sides', () => {
  assert.equal(
    ctMidnight('2026-10-31'),
    utc('2026-10-31T05:00:00Z'),
    'CDT, UTC-5',
  );
  assert.equal(
    ctMidnight('2026-11-01'),
    utc('2026-11-01T05:00:00Z'),
    'midnight of the fall-back day is still CDT',
  );
  assert.equal(
    ctMidnight('2026-11-02'),
    utc('2026-11-02T06:00:00Z'),
    'CST, UTC-6',
  );
  assert.equal(
    ctMidnight('2026-03-08'),
    utc('2026-03-08T06:00:00Z'),
    'CST on the spring-forward day',
  );
  assert.equal(
    ctMidnight('2026-03-09'),
    utc('2026-03-09T05:00:00Z'),
    'CDT after it',
  );
});

test('a CT wall-clock time just after a change resolves with the new offset', () => {
  assert.equal(
    ctWallToMs(2026, 3, 8, 3, 0),
    utc('2026-03-08T08:00:00Z'),
    '03:00 on spring-forward day is CDT',
  );
  assert.equal(
    ctWallToMs(2026, 11, 1, 3, 0),
    utc('2026-11-01T09:00:00Z'),
    '03:00 on fall-back day is CST',
  );
  assert.equal(ctWallToMs(2026, 11, 3, 8, 30), utc('2026-11-03T14:30:00Z'));
  assert.equal(ctWallToMs(2026, 10, 30, 8, 30), utc('2026-10-30T13:30:00Z'));
});

test('a CT date and stamp read back the same instant', () => {
  assert.equal(ctDate(utc('2026-11-06T03:30:00Z')), '2026-11-05');
  assert.equal(ctStamp(utc('2026-11-05T06:30:00Z')), '11-05 00:30 CT');
  assert.throws(() => ctMidnight('11/05/2026'), /YYYY-MM-DD/);
});

test('market minutes cover Mon-Fri 08:30-15:00 CT only', () => {
  // Tue 2026-11-03: 14:30 CT = 20:30Z, 15:30 CT = 21:30Z
  assert.equal(
    marketMinutesBetween(
      utc('2026-11-03T20:30:00Z'),
      utc('2026-11-03T21:30:00Z'),
    ),
    30,
  );
  // 08:00-09:00 CT = 14:00Z-15:00Z: 30 minutes inside
  assert.equal(
    marketMinutesBetween(
      utc('2026-11-03T14:00:00Z'),
      utc('2026-11-03T15:00:00Z'),
    ),
    30,
  );
  // Overnight, Tue 20:00 CT to Wed 07:00 CT
  assert.equal(
    marketMinutesBetween(
      utc('2026-11-04T02:00:00Z'),
      utc('2026-11-04T13:00:00Z'),
    ),
    0,
  );
  // A Saturday
  assert.equal(
    marketMinutesBetween(
      utc('2026-11-07T15:00:00Z'),
      utc('2026-11-07T20:00:00Z'),
    ),
    0,
  );
  // Tue 20:00 CT to Thu 10:00 CT spans Wed's full session (390 min) plus Thu 08:30-10:00 (90 min)
  assert.equal(
    marketMinutesBetween(
      utc('2026-11-04T02:00:00Z'),
      utc('2026-11-05T16:00:00Z'),
    ),
    390 + 90,
  );
  assert.equal(marketMinutesBetween(100, 100), 0);
});

test('the default window is the 7 days ending now, and the previous window is the 7 before', () => {
  const now = utc('2026-11-06T04:00:00Z');
  const w = reviewWindows({ now });
  assert.equal(w.current.end, now);
  assert.equal(w.current.start, now - WEEK);
  assert.deepEqual(w.previous, { start: now - 2 * WEEK, end: now - WEEK });
});

test('--since starts at CT midnight and runs 7 calendar days, capped at now', () => {
  const now = utc('2026-11-06T04:00:00Z');
  const w = reviewWindows({ since: '2026-10-29', now });
  assert.equal(w.current.start, ctMidnight('2026-10-29'));
  assert.equal(
    w.current.end,
    ctMidnight('2026-11-05'),
    'seven days on, at midnight',
  );
  const recent = reviewWindows({ since: '2026-11-04', now });
  assert.equal(
    recent.current.end,
    now,
    'a window that has not finished ends now',
  );
  assert.equal(recent.previous.end, recent.current.start);
});

test('a --since window across the fall-back change still ends at midnight, not 23:00', () => {
  const now = utc('2026-11-20T00:00:00Z');
  const w = reviewWindows({ since: '2026-10-28', now });
  assert.equal(w.current.start, utc('2026-10-28T05:00:00Z'), 'CDT midnight');
  assert.equal(
    w.current.end,
    utc('2026-11-04T06:00:00Z'),
    'CST midnight, a week of calendar days later',
  );
  assert.notEqual(
    w.current.end,
    w.current.start + WEEK,
    'adding 168 hours would land on 23:00 CT the evening before',
  );
  assert.equal(ctDate(w.current.end), '2026-11-04');
  assert.equal(w.previous.start, utc('2026-10-21T05:00:00Z'));
  assert.equal(w.previous.end, w.current.start);
  // the window before a CST window that starts after the change: 168 h earlier would be 01:00 CT
  const later = reviewWindows({ since: '2026-11-04', now });
  assert.equal(
    later.previous.start,
    utc('2026-10-28T05:00:00Z'),
    'CDT midnight',
  );
  assert.notEqual(later.previous.start, later.current.start - WEEK);
});

test('the same holds across spring-forward, and for --until', () => {
  const now = utc('2026-04-01T00:00:00Z');
  const w = reviewWindows({ since: '2026-03-05', now });
  assert.equal(w.current.end, utc('2026-03-12T05:00:00Z'), 'CDT midnight');
  const u = reviewWindows({
    until: '2026-11-04',
    now: utc('2026-11-20T00:00:00Z'),
  });
  assert.equal(u.current.start, ctMidnight('2026-10-28'));
  assert.equal(u.current.end, ctMidnight('2026-11-04'));
  const both = reviewWindows({
    since: '2026-10-25',
    until: '2026-10-28',
    now: utc('2026-11-20T00:00:00Z'),
  });
  assert.equal(
    both.previous.start,
    ctMidnight('2026-10-22'),
    'the window before is the same number of days',
  );
});

test('a window that ends before it starts is rejected', () => {
  assert.throws(
    () =>
      reviewWindows({ since: '2026-11-10', now: utc('2026-11-06T04:00:00Z') }),
    /empty/,
  );
});

test('the CT offset from UTC is 5 hours in daylight time and 6 after it ends', () => {
  assert.equal(ctOffsetHours(utc('2026-10-31T18:00:00Z')), 5, 'CDT');
  assert.equal(
    ctOffsetHours(utc('2026-11-01T06:59:00Z')),
    5,
    'one minute before the change',
  );
  assert.equal(
    ctOffsetHours(utc('2026-11-01T07:00:00Z')),
    6,
    'the change itself: 02:00 CDT becomes 01:00 CST',
  );
  assert.equal(ctOffsetHours(utc('2026-11-04T18:00:00Z')), 6, 'CST');
  assert.equal(
    ctOffsetHours(utc('2026-03-08T07:59:00Z')),
    6,
    'one minute before spring forward',
  );
  assert.equal(
    ctOffsetHours(utc('2026-03-08T08:00:00Z')),
    5,
    'after spring forward',
  );
});
