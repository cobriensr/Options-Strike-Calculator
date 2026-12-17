// @vitest-environment node

/**
 * The crontab evaluator behind the cron watchdog and the failure-streak
 * thresholds. Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md
 * ("Phase 1c", item 1). The two tables from the spec are here row for row,
 * plus the edges the spec leaves to the implementation. `countTicks` is the
 * Phase 1d addition (item 3.2, last bullet), and `nextTick` is its mirror of
 * `previousTick`, which the watchdog uses to name the first missed tick.
 *
 * Dates: 2026-12-06 and 2026-12-13 are Sundays, so 2026-12-14 is a Monday.
 * Crontabs are read in UTC.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  countTicks,
  expandField,
  nextTick,
  parseCron,
  previousTick,
  tightestSpan,
} from '../_lib/crontab.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Whole numbers lo..hi, for the expected side of a set. */
function range(lo: number, hi: number): number[] {
  return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
}

function sorted(values: Set<number>): number[] {
  return [...values].sort((a, b) => a - b);
}

/** The `fetch-gexbot-fast` crontabs in vercel.json: three windows, one job. */
const GEXBOT_FAST = ['30-59 13 * * 1-5', '* 14-20 * * 1-5', '0-1 21 * * 1-5'];

/** The `populate-periscope-from-gexbot` crontabs in vercel.json. */
const POPULATE_PERISCOPE = [
  '30,40,50 13 * * 1-5',
  '*/10 14-20 * * 1-5',
  '*/10 21 * * 1-5',
];

describe('test dates', () => {
  it('uses the weekdays the comments name', () => {
    expect(new Date('2026-12-06T00:00:00Z').getUTCDay()).toBe(0);
    expect(new Date('2026-12-13T00:00:00Z').getUTCDay()).toBe(0);
    expect(new Date('2026-12-14T00:00:00Z').getUTCDay()).toBe(1);
    expect(new Date('2026-12-15T00:00:00Z').getUTCDay()).toBe(2);
    expect(new Date('2026-12-11T00:00:00Z').getUTCDay()).toBe(5);
    expect(new Date('2026-12-12T00:00:00Z').getUTCDay()).toBe(6);
  });
});

describe('expandField', () => {
  it.each([
    ['*', 0, 59, range(0, 59)],
    ['*', 1, 3, [1, 2, 3]],
    ['7', 0, 59, [7]],
    ['2-4', 0, 59, [2, 3, 4]],
    ['*/20', 0, 59, [0, 20, 40]],
    ['*/20', 1, 59, [1, 21, 41]],
    ['10-30/10', 0, 59, [10, 20, 30]],
    ['1,3,5', 0, 6, [1, 3, 5]],
    ['0,2-3,5/2', 0, 6, [0, 2, 3, 5]],
    // A bare N with a step runs from N to the top of the field.
    ['5/20', 0, 59, [5, 25, 45]],
  ])('expands %s over %d-%d', (field, lo, hi, want) => {
    expect(sorted(expandField(field, lo, hi))).toEqual(want);
  });

  it('keeps the gaps in a list instead of flattening it to a range', () => {
    expect(sorted(expandField('13,15,17', 0, 23))).toEqual([13, 15, 17]);
  });

  it.each([
    ['', 0, 59],
    ['60', 0, 59],
    ['0', 1, 31],
    ['5-60', 0, 59],
    ['5-2', 0, 59],
    ['*/0', 0, 59],
    ['*/x', 0, 59],
    ['abc', 0, 59],
    ['-1', 0, 59],
    ['1-', 0, 59],
    ['1,,2', 0, 59],
    ['1,', 0, 59],
  ])('throws on "%s" over %d-%d', (field, lo, hi) => {
    expect(() => expandField(field, lo, hi)).toThrow(/Invalid crontab field/);
  });
});

describe('parseCron', () => {
  it.each([
    {
      name: 'every minute of the day',
      crontab: '* * * * *',
      minutes: range(0, 59),
      hours: range(0, 23),
      daysOfWeek: range(0, 6),
    },
    {
      name: 'single values',
      crontab: '30 22 * * 5',
      minutes: [30],
      hours: [22],
      daysOfWeek: [5],
    },
    {
      name: 'a-b ranges',
      crontab: '0-5 9-11 * * 2-4',
      minutes: range(0, 5),
      hours: range(9, 11),
      daysOfWeek: [2, 3, 4],
    },
    {
      name: '*/N steps',
      crontab: '*/15 */6 * * */2',
      minutes: [0, 15, 30, 45],
      hours: [0, 6, 12, 18],
      daysOfWeek: [0, 2, 4, 6],
    },
    {
      name: 'a-b/N steps',
      crontab: '10-30/10 8-20/4 * * 1-5/2',
      minutes: [10, 20, 30],
      hours: [8, 12, 16, 20],
      daysOfWeek: [1, 3, 5],
    },
    {
      name: 'comma lists that keep their gaps',
      crontab: '0,5,10 13,15,17 * * 0,6',
      minutes: [0, 5, 10],
      hours: [13, 15, 17],
      daysOfWeek: [0, 6],
    },
    {
      name: 'a list that mixes a value, a range and a value',
      crontab: '0 2,12-21,23 * * *',
      minutes: [0],
      hours: [2, ...range(12, 21), 23],
      daysOfWeek: range(0, 6),
    },
    {
      name: 'Sunday as 0 and Saturday as 6',
      crontab: '0 6,12 * * 0-6',
      minutes: [0],
      hours: [6, 12],
      daysOfWeek: range(0, 6),
    },
    {
      name: 'extra spaces around and between fields',
      crontab: '  0   5 * * 0 ',
      minutes: [0],
      hours: [5],
      daysOfWeek: [0],
    },
  ])('parses $name', ({ crontab, minutes, hours, daysOfWeek }) => {
    const parsed = parseCron(crontab);
    expect(sorted(parsed.minutes)).toEqual(minutes);
    expect(sorted(parsed.hours)).toEqual(hours);
    expect(sorted(parsed.daysOfWeek)).toEqual(daysOfWeek);
  });

  it('keeps the raw minute field and the day-of-month, month, weekday tail', () => {
    const parsed = parseCron('*/5 13-21 * * 1-5');
    expect(parsed.minute).toBe('*/5');
    expect(parsed.rest).toBe('* * 1-5');
  });

  it.each([
    ['four fields', '* * * *'],
    ['six fields', '* * * * * *'],
    ['an empty string', ''],
    ['a day-of-month', '0 0 1 * *'],
    ['a day-of-month step', '0 0 */2 * *'],
    ['a question mark in the day-of-month', '0 0 ? * *'],
    ['a month', '0 0 * 1 *'],
    ['a month name', '0 0 * JAN *'],
    ['a weekday name', '0 0 * * MON'],
    ['a minute of 60', '60 * * * *'],
    ['an hour of 24', '* 24 * * *'],
    ['a weekday of 7', '* * * * 7'],
    ['a weekday range ending at 7', '* * * * 1-7'],
    ['a reversed range', '5-2 * * * *'],
    ['a zero step', '*/0 * * * *'],
    ['an empty list element', '1,,2 * * * *'],
  ])('throws on %s', (_name, crontab) => {
    expect(() => parseCron(crontab)).toThrow(/Invalid crontab/);
  });
});

describe('previousTick', () => {
  it.each([
    {
      name: 'mid-window, between ticks',
      crontabs: ['*/5 13-21 * * 1-5'],
      at: '2026-12-14T13:07:00Z', // Mon
      want: '2026-12-14T13:05:00Z',
    },
    {
      name: 'before the window opens: the previous trading day',
      crontabs: ['*/5 13-21 * * 1-5'],
      at: '2026-12-14T12:00:00Z', // Mon
      want: '2026-12-11T21:55:00Z', // Fri
    },
    {
      name: 'a two-hour list, between its hours',
      crontabs: ['30 13,14 * * 1-5'],
      at: '2026-12-15T14:00:00Z', // Tue
      want: '2026-12-15T13:30:00Z',
    },
    {
      name: 'the three fetch-gexbot-fast crontabs, after the last window',
      crontabs: GEXBOT_FAST,
      at: '2026-12-14T21:30:00Z', // Mon
      want: '2026-12-14T21:01:00Z',
    },
    {
      name: 'a Sunday job, from the Saturday before: the previous Sunday',
      crontabs: ['0 5 * * 0'],
      at: '2026-12-12T12:00:00Z', // Sat
      want: '2026-12-06T05:00:00Z',
    },
    {
      name: 'exactly on a tick: that minute (inclusive)',
      crontabs: ['0 5 * * 0'],
      at: '2026-12-13T05:00:00Z', // Sun
      want: '2026-12-13T05:00:00Z',
    },
    {
      name: 'a tick minute with seconds on the clock: that minute',
      crontabs: ['*/5 13-21 * * 1-5'],
      at: '2026-12-14T13:05:59.999Z',
      want: '2026-12-14T13:05:00.000Z',
    },
    {
      name: 'the last second before a tick minute: the tick before it',
      crontabs: ['*/5 13-21 * * 1-5'],
      at: '2026-12-14T13:04:59.999Z',
      want: '2026-12-14T13:00:00Z',
    },
    {
      name: 'just past midnight Sunday: the Saturday 23:59 tick',
      crontabs: ['59 23 * * 6'],
      at: '2026-12-13T00:00:00Z', // Sun
      want: '2026-12-12T23:59:00Z', // Sat
    },
    {
      name: 'a weekend between ticks: Friday afternoon',
      crontabs: ['30 13,14 * * 1-5'],
      at: '2026-12-14T13:00:00Z', // Mon
      want: '2026-12-11T14:30:00Z', // Fri
    },
    {
      name: 'a weekly tick one minute away: nearly a full week back',
      crontabs: ['0 5 * * 0'],
      at: '2026-12-13T04:59:00Z', // Sun
      want: '2026-12-06T05:00:00Z', // the Sunday before
    },
    {
      name: 'two crontabs on one day: the later tick wins',
      crontabs: ['0 5 * * 0', '30 6 * * 0'],
      at: '2026-12-13T12:00:00Z',
      want: '2026-12-13T06:30:00Z',
    },
    {
      name: 'the same two crontabs in the other order',
      crontabs: ['30 6 * * 0', '0 5 * * 0'],
      at: '2026-12-13T12:00:00Z',
      want: '2026-12-13T06:30:00Z',
    },
  ])('$name', ({ crontabs, at, want }) => {
    expect(previousTick(crontabs, new Date(at))?.toISOString()).toBe(
      new Date(want).toISOString(),
    );
  });

  it('returns null when there are no crontabs', () => {
    expect(previousTick([], new Date('2026-12-14T13:07:00Z'))).toBeNull();
  });

  it('never reaches back more than a week, so the 8-day search limit cannot bind', () => {
    // Every crontab repeats weekly, so the previous tick of a non-empty list
    // is at most 7 days back, one tick per week being the worst case.
    const at = new Date('2026-12-13T05:00:00Z').getTime() - MINUTE_MS;
    const tick = previousTick(['0 5 * * 0'], new Date(at));
    expect(at - (tick?.getTime() ?? Number.NaN)).toBeLessThanOrEqual(
      7 * 24 * HOUR_MS,
    );
  });

  it('does not change the date it is given', () => {
    const at = new Date('2026-12-14T13:07:31.500Z');
    previousTick(['*/5 13-21 * * 1-5'], at);
    expect(at.toISOString()).toBe('2026-12-14T13:07:31.500Z');
  });

  it('throws on a crontab with a day-of-month', () => {
    expect(() =>
      previousTick(['0 0 1 * *'], new Date('2026-12-14T13:07:00Z')),
    ).toThrow(/Invalid crontab/);
  });

  it('throws on an invalid date', () => {
    expect(() => previousTick(['0 5 * * 0'], new Date(Number.NaN))).toThrow(
      RangeError,
    );
  });
});

describe('tightestSpan', () => {
  it.each([
    {
      name: 'every minute in a window',
      crontabs: ['* 13-21 * * 1-5'],
      want: 2 * MINUTE_MS,
    },
    {
      name: 'every 5 minutes in a window',
      crontabs: ['*/5 13-21 * * 1-5'],
      want: 10 * MINUTE_MS,
    },
    {
      name: 'every 10 minutes in a window: exactly the 20 minute limit',
      crontabs: ['*/10 14-22 * * 1-5'],
      want: 20 * MINUTE_MS,
    },
    {
      name: 'the three populate-periscope-from-gexbot crontabs',
      crontabs: POPULATE_PERISCOPE,
      want: 20 * MINUTE_MS,
    },
    {
      name: 'two ticks a day: three ticks take a day',
      crontabs: ['30 13,14 * * 1-5'],
      want: 24 * HOUR_MS,
    },
    {
      name: 'every 15 minutes in a window',
      crontabs: ['*/15 14-20 * * 1-5'],
      want: 30 * MINUTE_MS,
    },
  ])('three ticks of $name', ({ crontabs, want }) => {
    expect(tightestSpan(crontabs, 3)).toBe(want);
  });

  it('returns null when the week has fewer than n ticks', () => {
    expect(tightestSpan(['0 5 * * 0'], 3)).toBeNull();
    expect(tightestSpan(['0 5 * * 0'], 2)).toBeNull();
    expect(tightestSpan(['0 5,6 * * 0'], 3)).toBeNull();
  });

  it('returns null for an empty list of crontabs', () => {
    expect(tightestSpan([], 3)).toBeNull();
  });

  it('counts a tick two crontabs share once', () => {
    expect(tightestSpan(['0 5 * * 0', '0 5 * * 0'], 2)).toBeNull();
    expect(tightestSpan(['0,30 5 * * 0', '30 5 * * 0'], 2)).toBe(
      30 * MINUTE_MS,
    );
  });

  it('measures one tick as no time at all', () => {
    expect(tightestSpan(['0 5 * * 0'], 1)).toBe(0);
  });

  it('measures n consecutive ticks across the week, wrapping Saturday into Sunday', () => {
    // Sat 23:58, Sat 23:59 and Sun 00:00 are three consecutive ticks only
    // across the wrap, and they are the whole week's ticks.
    expect(tightestSpan(['58-59 23 * * 6', '0 0 * * 0'], 3)).toBe(
      2 * MINUTE_MS,
    );
    // Two ticks one minute apart across the wrap, the rest of the week empty.
    expect(tightestSpan(['59 23 * * 6', '0 0 * * 0'], 2)).toBe(MINUTE_MS);
  });

  it('finds a tightest run that starts late in the week and wraps', () => {
    // Ticks: Sat 12:00, Sun 00:00 and Sun 00:01. The only tight run of three
    // starts on Saturday, wraps into Sunday and spans 12h01m. The runs that
    // start on Sunday span almost a week.
    expect(tightestSpan(['0 12 * * 6', '0-1 0 * * 0'], 3)).toBe(
      12 * HOUR_MS + MINUTE_MS,
    );
  });

  it('skips the longest gap of the week when n is the tick count', () => {
    // Ticks: Sun, Mon and Tue at 00:00. The run Sun to Tue spans 2 days. Each
    // run that wraps past the 5-day gap spans 6 days.
    expect(tightestSpan(['0 0 * * 0-2'], 3)).toBe(2 * 24 * HOUR_MS);
  });

  it.each([0, -1, 1.5, Number.NaN])('throws on n = %s', (n) => {
    expect(() => tightestSpan(['0 5 * * 0'], n)).toThrow(RangeError);
  });

  it('throws on a crontab with a month', () => {
    expect(() => tightestSpan(['0 0 * 1 *'], 3)).toThrow(/Invalid crontab/);
  });
});

/** Sunday 00:00 UTC: the start of the week the ticks below are laid on. */
const SUNDAY = Date.parse('2026-12-13T00:00:00Z');
const WEEK_MS = 7 * 24 * HOUR_MS;

/**
 * Every tick of one crontab over the week that starts at SUNDAY, in ms and
 * ascending. It is built from `parseCron`'s sets, not from `previousTick`, so
 * it is an independent answer for `previousTick` to be held to.
 */
function weekTicksOf(schedule: string): number[] {
  const { daysOfWeek, hours, minutes } = parseCron(schedule);
  const ticks: number[] = [];
  for (const day of daysOfWeek) {
    for (const hour of hours) {
      for (const minute of minutes) {
        ticks.push(
          SUNDAY + day * 24 * HOUR_MS + hour * HOUR_MS + minute * MINUTE_MS,
        );
      }
    }
  }
  return ticks.sort((a, b) => a - b);
}

describe('every vercel.json crontab', () => {
  const cfg = JSON.parse(
    readFileSync(resolve(process.cwd(), 'vercel.json'), 'utf8'),
  ) as { crons: { path: string; schedule: string }[] };
  const schedules = cfg.crons.map((c) => c.schedule);
  const at = new Date('2026-12-14T15:00:00Z');

  it('has the 88 crontabs left after fetch-strike-trade-volume and the ETF per-strike GEX cron went', () => {
    expect(schedules).toHaveLength(88);
  });

  it.each([...new Set(schedules)])(
    'parses, finds a tick within a week and spans three ticks: %s',
    (schedule) => {
      expect(() => parseCron(schedule)).not.toThrow();
      const tick = previousTick([schedule], at);
      expect(tick).not.toBeNull();
      expect(tick?.getTime()).toBeLessThanOrEqual(at.getTime());
      expect(at.getTime() - (tick?.getTime() ?? 0)).toBeLessThanOrEqual(
        WEEK_MS,
      );

      // Three ticks of one crontab are distinct minutes, so the span is a
      // positive whole number of minutes, or null when the week has fewer.
      const span = tightestSpan([schedule], 3);
      if (span != null) {
        expect(span).toBeGreaterThan(0);
        expect(span % MINUTE_MS).toBe(0);
      }
    },
  );

  // At a tick, previousTick answers that same minute; one minute earlier it
  // answers the tick before, which for the week's first tick is last week's
  // last one. Checked at the first, middle and last tick of every crontab.
  it.each([...new Set(schedules)])(
    'previousTick answers a tick of it with that tick: %s',
    (schedule) => {
      const ticks = weekTicksOf(schedule);
      expect(ticks.length).toBeGreaterThan(0);
      const picked = new Set([
        0,
        Math.floor(ticks.length / 2),
        ticks.length - 1,
      ]);
      for (const i of picked) {
        const tick = ticks[i]!;
        expect(previousTick([schedule], new Date(tick))?.getTime()).toBe(tick);
        const before = i === 0 ? ticks.at(-1)! - WEEK_MS : ticks[i - 1]!;
        expect(
          previousTick([schedule], new Date(tick - MINUTE_MS))?.getTime(),
        ).toBe(before);
      }
    },
  );
});

// =============================================================
// countTicks
// =============================================================
//
// The number of ticks `t` with `after < t <= upTo`, compared in ms: a tick at
// the `after` instant is not counted, one at the `upTo` instant is, and
// neither bound is floored to its minute. The expected numbers in the table
// are worked by hand; the reference counts below build the same number two
// other ways.

/** Every tick minute of the crontabs' union that lies in `(after, upTo]`, one minute at a time. */
function countByMinute(
  crontabs: readonly string[],
  after: Date,
  upTo: Date,
): number {
  const parsed = crontabs.map(parseCron);
  let count = 0;
  // The first minute start strictly after `after`.
  let minute = Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  for (; minute <= upTo.getTime(); minute += MINUTE_MS) {
    const at = new Date(minute);
    if (
      parsed.some(
        ({ daysOfWeek, hours, minutes }) =>
          daysOfWeek.has(at.getUTCDay()) &&
          hours.has(at.getUTCHours()) &&
          minutes.has(at.getUTCMinutes()),
      )
    ) {
      count++;
    }
  }
  return count;
}

/** The same count by walking back from `upTo` with `previousTick`, one tick at a time. */
function countByWalk(
  crontabs: readonly string[],
  after: Date,
  upTo: Date,
): number {
  let count = 0;
  let tick = previousTick(crontabs, upTo);
  while (tick != null && tick.getTime() > after.getTime()) {
    count++;
    tick = previousTick(crontabs, new Date(tick.getTime() - MINUTE_MS));
  }
  return count;
}

describe('countTicks', () => {
  it.each([
    {
      name: 'inside one hour: the tick at `after` is out, the one at `upTo` is in',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T13:00:00Z', // Mon
      upTo: '2026-12-14T13:30:00Z',
      want: 6, // 13:05, :10, :15, :20, :25, :30
    },
    {
      name: 'an hour with no tick in it',
      crontabs: ['30 13,14 * * 1-5'],
      after: '2026-12-14T13:31:00Z',
      upTo: '2026-12-14T14:29:00Z',
      want: 0,
    },
    {
      name: 'across a night: the last tick of one day and the first three of the next',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T21:50:00Z', // Mon
      upTo: '2026-12-15T13:10:00Z', // Tue
      want: 4, // Mon 21:55, then Tue 13:00, 13:05, 13:10
    },
    {
      name: 'across a weekend',
      crontabs: ['30 13,14 * * 1-5'],
      after: '2026-12-11T14:00:00Z', // Fri
      upTo: '2026-12-14T14:00:00Z', // Mon
      want: 2, // Fri 14:30, Mon 13:30
    },
    {
      name: 'across the week boundary, Saturday 23:59 into Sunday 00:00',
      crontabs: ['59 23 * * 6', '0 0 * * 0'],
      after: '2026-12-12T23:58:00Z', // Sat
      upTo: '2026-12-13T00:00:00Z', // Sun
      want: 2,
    },
    {
      name: 'a Sunday 00:00 tick, from Saturday noon',
      crontabs: ['0 0 * * 0'],
      after: '2026-12-12T12:00:00Z',
      upTo: '2026-12-13T00:00:00Z',
      want: 1,
    },
    {
      name: 'across four whole weeks of a weekly job, the last tick on the upper bound',
      crontabs: ['0 5 * * 0'],
      after: '2026-12-13T05:00:00Z', // Sun, a tick
      upTo: '2027-01-10T05:00:00Z', // Sun, a tick
      want: 4, // Dec 20, Dec 27, Jan 3, Jan 10
    },
    {
      name: 'across exactly three whole weeks: 540 ticks a week',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-13T00:00:00Z', // Sun
      upTo: '2027-01-03T00:00:00Z', // Sun, three weeks on
      want: 1620,
    },
    {
      name: 'whole weeks and the two partial weeks around them',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T13:07:00Z', // Mon
      upTo: '2027-01-06T13:07:00Z', // Wed, three weeks and two days on
      // 3 x 540, then Mon after 13:07 (106) + Tue (108) + Wed 13:00, 13:05 (2)
      want: 1836,
    },
    {
      name: 'one whole week of three crontabs on separate minutes',
      crontabs: POPULATE_PERISCOPE, // 15 + 210 + 30 ticks a week
      after: '2026-12-13T00:00:00Z',
      upTo: '2026-12-20T00:00:00Z',
      want: 255,
    },
    {
      name: 'both bounds exactly on a tick',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T13:05:00Z',
      upTo: '2026-12-14T13:15:00Z',
      want: 2, // 13:10, 13:15
    },
    {
      name: '`after` mid-minute inside a tick minute: that tick is already past',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T13:05:30Z',
      upTo: '2026-12-14T13:15:00Z',
      want: 2, // 13:10, 13:15, not 13:05
    },
    {
      name: '`upTo` mid-minute inside a tick minute: that tick is in',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T13:05:00Z',
      upTo: '2026-12-14T13:15:59.999Z',
      want: 2, // 13:10, 13:15
    },
    {
      name: '`upTo` one millisecond before a tick: not yet',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T13:00:00Z',
      upTo: '2026-12-14T13:04:59.999Z',
      want: 0,
    },
    {
      name: '`upTo` on a tick, `after` a millisecond before it: just that tick',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T13:04:59.999Z',
      upTo: '2026-12-14T13:05:00.000Z',
      want: 1,
    },
    {
      name: 'a bound pair inside one tick minute, past its start: nothing',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T13:05:00.001Z',
      upTo: '2026-12-14T13:05:59.999Z',
      want: 0,
    },
    {
      name: 'a bound pair that spans one tick minute from just before it to just before the next',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T13:04:59.999Z',
      upTo: '2026-12-14T13:05:59.999Z',
      want: 1,
    },
    {
      name: 'the union of the three fetch-gexbot-fast crontabs',
      crontabs: GEXBOT_FAST,
      after: '2026-12-14T20:58:00Z',
      upTo: '2026-12-14T21:03:00Z',
      want: 3, // 20:59, 21:00, 21:01
    },
    {
      name: 'a minute two crontabs share counts once',
      crontabs: ['*/5 13-21 * * 1-5', '0 13 * * 1-5'],
      after: '2026-12-14T12:59:00Z',
      upTo: '2026-12-14T13:10:00Z',
      want: 3, // 13:00, 13:05, 13:10
    },
    {
      name: 'the same crontab twice counts as one',
      crontabs: ['0 5 * * 0', '0 5 * * 0'],
      after: '2026-12-06T00:00:00Z',
      upTo: '2026-12-20T00:00:00Z',
      want: 2,
    },
    {
      name: 'no crontabs',
      crontabs: [],
      after: '2026-12-14T13:00:00Z',
      upTo: '2026-12-15T13:00:00Z',
      want: 0,
    },
    {
      name: '`upTo` equal to `after` on a tick: the tick is excluded as `after`',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T13:05:00Z',
      upTo: '2026-12-14T13:05:00Z',
      want: 0,
    },
    {
      name: '`upTo` before `after`',
      crontabs: ['*/5 13-21 * * 1-5'],
      after: '2026-12-14T14:00:00Z',
      upTo: '2026-12-14T13:00:00Z',
      want: 0,
    },
  ])('$name', ({ crontabs, after, upTo, want }) => {
    expect(countTicks(crontabs, new Date(after), new Date(upTo))).toBe(want);
  });

  describe.each([
    ['every 5 minutes in a weekday window', ['*/5 13-21 * * 1-5']],
    ['the three fetch-gexbot-fast crontabs', GEXBOT_FAST],
    ['a Sunday job', ['0 5 * * 0']],
    [
      'two seam ticks and a two-hour list',
      ['59 23 * * 6', '0 0 * * 0', '30 13,14 * * 1-5'],
    ],
    ['every minute of every day', ['* * * * *']],
  ])(
    'against a count of every minute and a previousTick walk: %s',
    (_name, crontabs) => {
      const RANGES: [after: string, upTo: string][] = [
        ['2026-12-14T13:00:00Z', '2026-12-14T13:30:00Z'],
        ['2026-12-14T13:07:31.500Z', '2026-12-14T15:42:10.250Z'],
        ['2026-12-14T21:50:00Z', '2026-12-15T13:10:00Z'],
        ['2026-12-11T14:00:00Z', '2026-12-14T14:00:00Z'],
        ['2026-12-12T23:58:30Z', '2026-12-13T00:01:00Z'],
        ['2026-12-13T00:00:00Z', '2026-12-20T00:00:00Z'],
        ['2026-12-14T13:07:00Z', '2027-01-06T13:07:00Z'],
        ['2026-12-06T05:00:00Z', '2026-12-27T05:00:00Z'],
        ['2026-12-31T23:59:30Z', '2027-01-01T00:00:30Z'],
        ['2026-12-14T13:05:00.000Z', '2026-12-14T13:05:59.999Z'],
        ['2026-12-11T12:00:00Z', '2026-12-11T12:00:00Z'],
        ['2026-12-14T14:00:00Z', '2026-12-14T13:00:00Z'],
      ];

      it.each(RANGES)('(%s, %s]', (after, upTo) => {
        const a = new Date(after);
        const b = new Date(upTo);
        const want = countByMinute(crontabs, a, b);
        expect(countTicks(crontabs, a, b)).toBe(want);
        // A walk of previousTick is slow on a dense schedule, so it takes the
        // short ranges only.
        if (b.getTime() - a.getTime() <= 3 * HOUR_MS) {
          expect(countByWalk(crontabs, a, b)).toBe(want);
        }
      });
    },
  );

  it('costs the same for a range of weeks as for a range of minutes: 28 million weeks answer at once', () => {
    // From the earliest date a Date holds, about 540,000 years. A walk of
    // minutes (2.8e11 of them) could not finish in the test's timeout, so only
    // a count by whole weeks does. Shifting a window by whole weeks never
    // changes how many ticks it holds, so the answer is known.
    const WEEKS = 28_000_000;
    const after = new Date(-8.64e15);
    const upTo = new Date(after.getTime() + WEEKS * WEEK_MS);
    expect(countTicks(['0 5 * * 0'], after, upTo)).toBe(WEEKS);
    expect(countTicks(['*/5 13-21 * * 1-5'], after, upTo)).toBe(WEEKS * 540);
  });

  it('does not change the dates it is given', () => {
    const after = new Date('2026-12-14T13:07:31.500Z');
    const upTo = new Date('2026-12-15T13:07:31.500Z');
    countTicks(['*/5 13-21 * * 1-5'], after, upTo);
    expect(after.toISOString()).toBe('2026-12-14T13:07:31.500Z');
    expect(upTo.toISOString()).toBe('2026-12-15T13:07:31.500Z');
  });

  it.each([
    ['`after`', new Date(Number.NaN), new Date('2026-12-14T13:07:00Z')],
    ['`upTo`', new Date('2026-12-14T13:07:00Z'), new Date(Number.NaN)],
  ])('throws a RangeError on an invalid %s', (_name, after, upTo) => {
    expect(() => countTicks(['0 5 * * 0'], after, upTo)).toThrow(RangeError);
    // Whatever the list holds, as `previousTick` does.
    expect(() => countTicks([], after, upTo)).toThrow(RangeError);
  });

  it('throws on a crontab with a day-of-month', () => {
    expect(() =>
      countTicks(
        ['0 0 1 * *'],
        new Date('2026-12-14T13:00:00Z'),
        new Date('2026-12-14T14:00:00Z'),
      ),
    ).toThrow(/Invalid crontab/);
  });
});

// =============================================================
// nextTick
// =============================================================
//
// The earliest tick strictly after an instant, compared in ms and not floored,
// as `countTicks` compares its lower bound: a tick at the `after` instant is
// not the answer, one a millisecond later is. The expected times in the table
// are worked by hand.

/** The first minute start after `after` on which any crontab fires, found by testing each minute. */
function nextByMinute(crontabs: readonly string[], after: Date): number | null {
  const parsed = crontabs.map(parseCron);
  const first = Math.floor(after.getTime() / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  // Every crontab repeats weekly, so a tick is at most a week and a minute on.
  for (let minute = first; minute <= first + WEEK_MS; minute += MINUTE_MS) {
    const at = new Date(minute);
    if (
      parsed.some(
        ({ daysOfWeek, hours, minutes }) =>
          daysOfWeek.has(at.getUTCDay()) &&
          hours.has(at.getUTCHours()) &&
          minutes.has(at.getUTCMinutes()),
      )
    ) {
      return minute;
    }
  }
  return null;
}

describe('nextTick', () => {
  const EVERY_5 = ['*/5 13-21 * * 1-5'];

  const CASES = [
    {
      name: 'mid-window, between ticks',
      crontabs: EVERY_5,
      after: '2026-12-14T13:07:00Z', // Mon
      want: '2026-12-14T13:10:00Z',
    },
    {
      name: 'exactly on a tick: the next one (exclusive)',
      crontabs: EVERY_5,
      after: '2026-12-14T13:05:00Z',
      want: '2026-12-14T13:10:00Z',
    },
    {
      name: 'a millisecond before a tick: that tick',
      crontabs: EVERY_5,
      after: '2026-12-14T13:04:59.999Z',
      want: '2026-12-14T13:05:00Z',
    },
    {
      name: 'inside a tick minute: the tick after it, not the minute itself',
      crontabs: EVERY_5,
      after: '2026-12-14T13:05:30Z',
      want: '2026-12-14T13:10:00Z',
    },
    {
      name: 'after the last tick of the day: the next day first tick',
      crontabs: EVERY_5,
      after: '2026-12-14T21:55:00Z', // Mon
      want: '2026-12-15T13:00:00Z', // Tue
    },
    {
      name: 'after the last tick of the week: Monday of the next week',
      crontabs: EVERY_5,
      after: '2026-12-11T21:55:00Z', // Fri
      want: '2026-12-14T13:00:00Z', // Mon
    },
    {
      name: 'a weekly job exactly on its tick: the same time a week on',
      crontabs: ['0 5 * * 0'],
      after: '2026-12-13T05:00:00Z', // Sun
      want: '2026-12-20T05:00:00Z',
    },
    {
      name: 'a weekly job a minute before its tick: that tick',
      crontabs: ['0 5 * * 0'],
      after: '2026-12-13T04:59:00Z',
      want: '2026-12-13T05:00:00Z',
    },
    {
      name: 'a weekly job from the Saturday before: the next day',
      crontabs: ['0 5 * * 0'],
      after: '2026-12-12T12:00:00Z', // Sat
      want: '2026-12-13T05:00:00Z', // Sun
    },
    {
      name: 'across the week seam: Saturday 23:59 into Sunday 00:00',
      crontabs: ['59 23 * * 6', '0 0 * * 0'],
      after: '2026-12-12T23:59:00Z', // Sat
      want: '2026-12-13T00:00:00Z', // Sun
    },
    {
      name: 'from Sunday 00:00: the Saturday 23:59 tick, nearly a week on',
      crontabs: ['59 23 * * 6', '0 0 * * 0'],
      after: '2026-12-13T00:00:00Z', // Sun
      want: '2026-12-19T23:59:00Z', // Sat
    },
    {
      name: 'the three fetch-gexbot-fast crontabs, from one window into the next',
      crontabs: GEXBOT_FAST,
      after: '2026-12-14T13:59:00Z',
      want: '2026-12-14T14:00:00Z',
    },
    {
      name: 'the three fetch-gexbot-fast crontabs, after the last window',
      crontabs: GEXBOT_FAST,
      after: '2026-12-14T21:01:00Z', // Mon
      want: '2026-12-15T13:30:00Z', // Tue
    },
    {
      name: 'two crontabs that share a minute: that minute once',
      crontabs: [...EVERY_5, '0 13 * * 1-5'],
      after: '2026-12-14T12:59:00Z',
      want: '2026-12-14T13:00:00Z',
    },
  ];

  it.each(CASES)('$name', ({ crontabs, after, want }) => {
    expect(nextTick(crontabs, new Date(after))?.toISOString()).toBe(
      new Date(want).toISOString(),
    );
  });

  it.each(CASES)(
    'agrees with a minute-by-minute scan and with countTicks: $name',
    ({ crontabs, after }) => {
      const from = new Date(after);
      const next = nextTick(crontabs, from);
      expect(next?.getTime()).toBe(nextByMinute(crontabs, from));
      // It is the first tick after `from`: one tick in (from, next], none in
      // (from, next - 1 ms].
      expect(countTicks(crontabs, from, next!)).toBe(1);
      expect(countTicks(crontabs, from, new Date(next!.getTime() - 1))).toBe(0);
    },
  );

  it('returns null when there are no crontabs', () => {
    expect(nextTick([], new Date('2026-12-14T13:07:00Z'))).toBeNull();
  });

  it('does not change the date it is given', () => {
    const after = new Date('2026-12-14T13:07:31.500Z');
    nextTick(EVERY_5, after);
    expect(after.toISOString()).toBe('2026-12-14T13:07:31.500Z');
  });

  it('throws a RangeError on an invalid date, whatever the list holds', () => {
    expect(() => nextTick(EVERY_5, new Date(Number.NaN))).toThrow(RangeError);
    expect(() => nextTick([], new Date(Number.NaN))).toThrow(RangeError);
  });

  it('throws on a crontab with a day-of-month', () => {
    expect(() =>
      nextTick(['0 0 1 * *'], new Date('2026-12-14T13:07:00Z')),
    ).toThrow(/Invalid crontab/);
  });
});
