// @vitest-environment node

/**
 * The cron watchdog's decision rules: which gaps between a job's runs are
 * misses, which "still running" markers are stale, and each job's `since`.
 * Spec: docs/superpowers/specs/2026-12-12-cron-monitor-trim.md, Phase 1d items
 * 3.1 to 3.5 and 4. Every example of item 3.3 is a test here, on the real
 * crontabs and thresholds of vercel.json (through `cronCrontabs` and
 * `cronAlertThreshold`), so a schedule change shows up in this file.
 *
 * Times are UTC. The spec's examples are in CT, which is UTC-6 in December
 * (CST): 08:00 CT is 14:00 UTC. 2026-12-14 is a Monday, so 2026-12-11 is a
 * Friday and 2026-12-15 a Tuesday, the day most of the cases below run on.
 */

import { describe, it, expect } from 'vitest';
import { cronAlertThreshold, cronCrontabs } from '../_lib/cron-jobs.js';
import {
  GAP_LOOKBACK_MS,
  MISS_MARGIN_MS,
  TICK_SLOP_MS,
  UNFINISHED_AFTER_MS,
  crontabsString,
  findMisses,
  isMarkerStale,
  parseJobList,
  parseMarker,
  parseRunHistory,
  parseSchedEntry,
  resolveSince,
} from '../_lib/cron-watchdog-rules.js';
import type { CronMiss } from '../_lib/cron-watchdog-rules.js';

const MINUTE_MS = 60_000;

/** The ECMAScript time-value limit: a time further from the epoch is no valid Date. */
const DATE_LIMIT_MS = 8.64e15;

/** The jobs the spec's examples name, from vercel.json. */
const CANDLES = 'fetch-spx-candles-1m'; // every minute, 13-21 UTC, weekdays
const SILENT_BOOM = 'detect-silent-boom'; // every 5 minutes, 13-21 UTC, weekdays
const LIVE_SNAPSHOTS = 'check-live-snapshots'; // every 15 minutes, 14-20 UTC, weekdays
const SETTLE = 'settle-index-candles'; // once a day, 21:10 UTC, weekdays
const GEXBOT_FAST = 'fetch-gexbot-fast'; // three crontabs, one job

const at = (iso: string): number => Date.parse(iso);

/** An old `since`, so that no case below is held back by it unless it says so. */
const EARLY_SINCE = at('2026-11-01T00:00:00Z');

/**
 * The misses of `job` for a raw history, as the watchdog reads them: parsed
 * first, then measured against the job's real crontabs and threshold.
 */
function missesFor(
  job: string,
  history: readonly unknown[],
  now: string | number,
  since = EARLY_SINCE,
): CronMiss[] {
  return findMisses({
    crontabs: cronCrontabs(job),
    k: cronAlertThreshold(job),
    since,
    starts: parseRunHistory(history).starts,
    nowMs: typeof now === 'number' ? now : at(now),
  });
}

/**
 * A run's start 1 s into each whole minute from `from` to `to`, as the
 * history keeps them: newest first.
 */
function everyMinute(from: string, to: string): number[] {
  const starts: number[] = [];
  for (let ms = at(from); ms <= at(to); ms += MINUTE_MS)
    starts.push(ms + 1_000);
  return starts.reverse();
}

describe('the jobs these tests use', () => {
  it.each([
    [CANDLES, 3],
    [SILENT_BOOM, 3],
    [LIVE_SNAPSHOTS, 2],
    [SETTLE, 1],
    [GEXBOT_FAST, 3],
  ])('%s has a threshold of %d', (job, k) => {
    expect(cronCrontabs(job).length).toBeGreaterThan(0);
    expect(cronAlertThreshold(job)).toBe(k);
  });

  it('includes one job with several crontabs', () => {
    expect(cronCrontabs(GEXBOT_FAST)).toHaveLength(3);
  });
});

describe('the thresholds and constants', () => {
  it('are the spec values', () => {
    expect(MISS_MARGIN_MS).toBe(5 * MINUTE_MS);
    expect(GAP_LOOKBACK_MS).toBe(30 * MINUTE_MS);
    expect(TICK_SLOP_MS).toBe(5_000);
    expect(UNFINISHED_AFTER_MS).toBe(15 * MINUTE_MS);
  });
});

// =============================================================
// Gaps and misses (item 3.2) and the spec's examples (3.3)
// =============================================================

describe('findMisses: the examples of the spec', () => {
  it('an every-minute job with no run from 08:00 to 08:06 CT: the 08:10 run files a closed gap of 7', () => {
    const history = [
      at('2026-12-15T14:07:01Z'), // 08:07 CT, back
      at('2026-12-15T13:59:01Z'), // 07:59 CT, the last before the gap
      at('2026-12-15T13:58:01Z'),
    ];
    expect(missesFor(CANDLES, history, '2026-12-15T14:10:03Z')).toEqual([
      {
        startBeforeMs: at('2026-12-15T13:59:01Z'),
        missed: 7,
        firstTickMs: at('2026-12-15T14:00:00Z'),
        lastTickMs: at('2026-12-15T14:06:00Z'),
        startAfterMs: at('2026-12-15T14:07:01Z'),
        open: false,
      },
    ]);
  });

  it('the same outage still going at 08:10 CT is an open gap of 6', () => {
    const history = [at('2026-12-15T13:59:01Z'), at('2026-12-15T13:58:01Z')];
    expect(missesFor(CANDLES, history, '2026-12-15T14:10:03Z')).toEqual([
      {
        startBeforeMs: at('2026-12-15T13:59:01Z'),
        missed: 6,
        firstTickMs: at('2026-12-15T14:00:00Z'),
        lastTickMs: at('2026-12-15T14:05:00Z'),
        startAfterMs: null,
        open: true,
      },
    ]);
  });

  it('an every-5-minutes job that skips only 15:55 CT, its last run of the day, is a gap of 1: no miss', () => {
    const history = [
      at('2026-12-15T13:00:02Z'), // 07:00 CT the next morning
      at('2026-12-14T21:50:02Z'), // 15:50 CT
      at('2026-12-14T21:45:02Z'),
    ];
    expect(missesFor(SILENT_BOOM, history, '2026-12-15T13:10:03Z')).toEqual([]);
  });

  it('check-live-snapshots, k = 2, that skips 14:45 CT and then 08:00 CT: the 08:10 run files an open gap of 2', () => {
    const history = [at('2026-12-14T20:30:02Z')]; // 14:30 CT
    expect(missesFor(LIVE_SNAPSHOTS, history, '2026-12-15T14:10:03Z')).toEqual([
      {
        startBeforeMs: at('2026-12-14T20:30:02Z'),
        missed: 2,
        firstTickMs: at('2026-12-14T20:45:00Z'), // 14:45 CT
        lastTickMs: at('2026-12-15T14:00:00Z'), // 08:00 CT
        startAfterMs: null,
        open: true,
      },
    ]);
  });

  it('the same night seen after the first run of the morning is a closed gap of 2', () => {
    const history = [
      at('2026-12-15T14:15:02Z'), // 08:15 CT, back
      at('2026-12-14T20:30:02Z'),
    ];
    expect(missesFor(LIVE_SNAPSHOTS, history, '2026-12-15T14:20:03Z')).toEqual([
      {
        startBeforeMs: at('2026-12-14T20:30:02Z'),
        missed: 2,
        firstTickMs: at('2026-12-14T20:45:00Z'),
        lastTickMs: at('2026-12-15T14:00:00Z'),
        startAfterMs: at('2026-12-15T14:15:02Z'),
        open: false,
      },
    ]);
  });

  it.each([
    [
      'the job started first at 14:30 CT',
      [at('2026-12-15T20:30:01Z'), at('2026-12-15T20:00:02Z')],
    ],
    ['the watchdog started first at 14:30 CT', [at('2026-12-15T20:00:02Z')]],
  ])(
    'check-live-snapshots that skips only 14:15 CT is a gap of 1, whichever started first: %s',
    (_name, history) => {
      expect(
        missesFor(LIVE_SNAPSHOTS, history, '2026-12-15T20:30:03Z'),
      ).toEqual([]);
    },
  );

  it('a daily job with no run at its 15:10 CT tick is reported by the 15:20 CT run', () => {
    const history = [at('2026-12-14T21:10:02Z')];
    expect(missesFor(SETTLE, history, '2026-12-15T21:20:03Z')).toEqual([
      {
        startBeforeMs: at('2026-12-14T21:10:02Z'),
        missed: 1,
        firstTickMs: at('2026-12-15T21:10:00Z'),
        lastTickMs: at('2026-12-15T21:10:00Z'),
        startAfterMs: null,
        open: true,
      },
    ]);
  });

  it('a daily job is counted once its tick is 5 minutes old, and not before', () => {
    const history = [at('2026-12-14T21:10:02Z')];
    expect(missesFor(SETTLE, history, '2026-12-15T21:14:59.999Z')).toEqual([]);
    expect(missesFor(SETTLE, history, '2026-12-15T21:15:00Z')).toHaveLength(1);
  });

  it('a known daily job whose tick falls just after a deploy is still checked (item 4)', () => {
    // The deploy goes live Wednesday 21:05 UTC (15:05 CT). The job's crontab
    // is unchanged and it is in the stored list, so its `since` stays old.
    const stored = {
      crontabs: crontabsString(cronCrontabs(SETTLE)),
      since: at('2026-11-20T21:20:00Z'),
    };
    const decision = resolveSince({
      job: SETTLE,
      crontabs: cronCrontabs(SETTLE),
      entry: stored,
      storedJobs: [SETTLE],
      nowMs: at('2026-12-16T21:20:03Z'),
    });
    expect(decision).toEqual({
      since: stored.since,
      write: null,
      futureSince: false,
    });

    const history = [at('2026-12-15T21:10:02Z')]; // Tuesday's run; no run on Wednesday
    const misses = missesFor(
      SETTLE,
      history,
      '2026-12-16T21:20:03Z',
      decision.since,
    );
    expect(misses).toHaveLength(1);
    expect(misses[0]).toMatchObject({
      missed: 1,
      firstTickMs: at('2026-12-16T21:10:00Z'),
    });
  });
});

describe('findMisses: a gap of k is a miss and a gap of k - 1 is not', () => {
  // [job, earlier start, later start, now, ticks missed (0 = no miss)]
  it.each([
    [
      CANDLES,
      '2026-12-15T14:00:01Z',
      '2026-12-15T14:03:01Z',
      '2026-12-15T14:10:00Z',
      0,
    ],
    [
      CANDLES,
      '2026-12-15T14:00:01Z',
      '2026-12-15T14:04:01Z',
      '2026-12-15T14:10:00Z',
      3,
    ],
    [
      SILENT_BOOM,
      '2026-12-15T13:00:02Z',
      '2026-12-15T13:15:02Z',
      '2026-12-15T13:25:00Z',
      0,
    ],
    [
      SILENT_BOOM,
      '2026-12-15T13:00:02Z',
      '2026-12-15T13:20:02Z',
      '2026-12-15T13:25:00Z',
      3,
    ],
    [
      LIVE_SNAPSHOTS,
      '2026-12-15T14:00:02Z',
      '2026-12-15T14:30:02Z',
      '2026-12-15T14:40:00Z',
      0,
    ],
    [
      LIVE_SNAPSHOTS,
      '2026-12-15T14:00:02Z',
      '2026-12-15T14:45:02Z',
      '2026-12-15T14:55:00Z',
      2,
    ],
    [
      SETTLE,
      '2026-12-14T21:10:02Z',
      '2026-12-15T21:10:02Z',
      '2026-12-15T21:20:00Z',
      0,
    ],
    [
      SETTLE,
      '2026-12-14T21:10:02Z',
      '2026-12-16T21:10:02Z',
      '2026-12-16T21:20:00Z',
      1,
    ],
  ])(
    '%s: starts %s and %s, checked at %s, miss %d ticks',
    (job, earlier, later, now, want) => {
      const misses = missesFor(job, [at(later), at(earlier)], now);
      if (want === 0) {
        expect(misses).toEqual([]);
        return;
      }
      expect(misses).toHaveLength(1);
      expect(misses[0]).toMatchObject({
        startBeforeMs: at(earlier),
        missed: want,
        startAfterMs: at(later),
        open: false,
      });
    },
  );

  it('an open gap of k whose k-th tick is inside the 5-minute margin is not a miss yet', () => {
    const history = [at('2026-12-15T14:00:01Z')];
    expect(missesFor(CANDLES, history, '2026-12-15T14:07:59.999Z')).toEqual([]);
    expect(missesFor(CANDLES, history, '2026-12-15T14:08:00Z')).toEqual([
      {
        startBeforeMs: at('2026-12-15T14:00:01Z'),
        missed: 3,
        firstTickMs: at('2026-12-15T14:01:00Z'),
        lastTickMs: at('2026-12-15T14:03:00Z'),
        startAfterMs: null,
        open: true,
      },
    ]);
  });

  it('an open gap is reported however old the newest start is, over a weekend too', () => {
    // Friday's run is the last; Monday's and Tuesday's ticks are missed.
    const history = [at('2026-12-11T21:10:02Z')];
    expect(missesFor(SETTLE, history, '2026-12-15T21:20:03Z')).toEqual([
      {
        startBeforeMs: at('2026-12-11T21:10:02Z'),
        missed: 2,
        firstTickMs: at('2026-12-14T21:10:00Z'),
        lastTickMs: at('2026-12-15T21:10:00Z'),
        startAfterMs: null,
        open: true,
      },
    ]);
  });

  it('returns a closed gap before the open one, oldest first', () => {
    const history = [at('2026-12-15T14:07:01Z'), at('2026-12-15T13:59:01Z')];
    const misses = missesFor(CANDLES, history, '2026-12-15T14:20:00Z');
    expect(misses.map((m) => [m.startBeforeMs, m.missed, m.open])).toEqual([
      [at('2026-12-15T13:59:01Z'), 7, false],
      [at('2026-12-15T14:07:01Z'), 8, true], // 14:08 to 14:15
    ]);
  });

  it('credits a start made between ticks to the tick before it', () => {
    // 14:00:30 belongs to the 14:00 tick, so the gap to 14:04:01 is 14:01 to 14:03.
    const history = [at('2026-12-15T14:04:01Z'), at('2026-12-15T14:00:30Z')];
    expect(missesFor(CANDLES, history, '2026-12-15T14:10:00Z')).toMatchObject([
      { missed: 3, firstTickMs: at('2026-12-15T14:01:00Z') },
    ]);
  });
});

describe('findMisses: a job with several crontabs counts their union', () => {
  it('a gap that runs from one window into the next counts the ticks of both', () => {
    // fetch-gexbot-fast: 30-59 past 13, every minute 14-20, 0-1 past 21 (UTC).
    const history = [at('2026-12-15T14:03:01Z'), at('2026-12-15T13:57:01Z')];
    expect(missesFor(GEXBOT_FAST, history, '2026-12-15T14:10:00Z')).toEqual([
      {
        startBeforeMs: at('2026-12-15T13:57:01Z'),
        missed: 5, // 13:58, 13:59, 14:00, 14:01, 14:02
        firstTickMs: at('2026-12-15T13:58:00Z'),
        lastTickMs: at('2026-12-15T14:02:00Z'),
        startAfterMs: at('2026-12-15T14:03:01Z'),
        open: false,
      },
    ]);
  });

  it('counts nothing for the night between the last window of a day and the first of the next', () => {
    const history = [at('2026-12-16T13:30:01Z'), at('2026-12-15T21:01:01Z')];
    expect(missesFor(GEXBOT_FAST, history, '2026-12-16T13:36:00Z')).toEqual([]);
  });
});

describe('findMisses: the incident name is the start before the gap', () => {
  it('is the same whether the outage is seen open or, later, closed', () => {
    const open = missesFor(
      CANDLES,
      [at('2026-12-15T13:59:01Z')],
      '2026-12-15T14:10:03Z',
    );
    const closed = missesFor(
      CANDLES,
      [at('2026-12-15T14:07:01Z'), at('2026-12-15T13:59:01Z')],
      '2026-12-15T14:10:03Z',
    );
    expect(open[0]?.startBeforeMs).toBe(at('2026-12-15T13:59:01Z'));
    expect(closed[0]?.startBeforeMs).toBe(open[0]?.startBeforeMs);
    expect(open[0]?.open).toBe(true);
    expect(closed[0]?.open).toBe(false);
  });

  it('is later for the next outage, which follows a later start', () => {
    const history = [
      ...everyMinute('2026-12-15T14:28:00Z', '2026-12-15T14:31:00Z'),
      ...everyMinute('2026-12-15T14:07:00Z', '2026-12-15T14:20:00Z'),
      ...everyMinute('2026-12-15T13:50:00Z', '2026-12-15T13:59:00Z'),
    ];
    const misses = missesFor(CANDLES, history, '2026-12-15T14:32:03Z');
    expect(misses.map((m) => [m.startBeforeMs, m.missed])).toEqual([
      [at('2026-12-15T13:59:01Z'), 7], // 14:00 to 14:06
      [at('2026-12-15T14:20:01Z'), 7], // 14:21 to 14:27
    ]);
  });

  it('is null for an empty history, whose gap runs from `since`', () => {
    const since = at('2026-12-15T13:55:00Z');
    expect(missesFor(CANDLES, [], '2026-12-15T14:10:03Z', since)).toEqual([
      {
        startBeforeMs: null,
        missed: 11, // 13:55 to 14:05
        firstTickMs: at('2026-12-15T13:55:00Z'),
        lastTickMs: at('2026-12-15T14:05:00Z'),
        startAfterMs: null,
        open: true,
      },
    ]);
  });

  it('is null whichever run sees it, while the history stays empty', () => {
    const since = at('2026-12-15T13:55:00Z');
    const early = missesFor(CANDLES, [], '2026-12-15T14:10:03Z', since);
    const later = missesFor(CANDLES, [], '2026-12-15T14:40:03Z', since);
    expect(early[0]?.startBeforeMs).toBeNull();
    expect(later[0]?.startBeforeMs).toBeNull();
  });
});

describe('findMisses: the lookback for closed gaps', () => {
  /** The 7-tick gap 14:00 to 14:06, then a run every minute to 14:36. */
  const history = [
    ...everyMinute('2026-12-15T14:07:00Z', '2026-12-15T14:36:00Z'),
    at('2026-12-15T13:59:01Z'),
  ];
  const laterStart = at('2026-12-15T14:07:01Z');

  it('checks a closed gap while its later start is newer than GAP_LOOKBACK_MS', () => {
    const misses = missesFor(
      CANDLES,
      history,
      laterStart + GAP_LOOKBACK_MS - 1,
    );
    expect(misses).toHaveLength(1);
    expect(misses[0]).toMatchObject({ missed: 7, open: false });
  });

  it('does not return one whose later start is GAP_LOOKBACK_MS old or older', () => {
    expect(missesFor(CANDLES, history, laterStart + GAP_LOOKBACK_MS)).toEqual(
      [],
    );
    expect(
      missesFor(CANDLES, history, laterStart + GAP_LOOKBACK_MS + MINUTE_MS),
    ).toEqual([]);
  });
});

describe('findMisses: which tick a start is credited to', () => {
  // Runs at 13:55:01 and 14:01:01, and one near the 14:00 tick.
  const before = at('2026-12-15T13:55:01Z');
  const after = at('2026-12-15T14:01:01Z');
  const now = '2026-12-15T14:05:30Z';
  const tick = at('2026-12-15T14:00:00Z');

  it.each([
    ['4 s before its tick', tick - 4_000],
    ['TICK_SLOP_MS before its tick', tick - TICK_SLOP_MS],
  ])('a start %s is credited to that tick', (_name, near) => {
    // 13:56, 13:57, 13:58 and 13:59 fall between the 13:55 and 14:00 ticks.
    expect(missesFor(CANDLES, [after, near, before], now)).toEqual([
      {
        startBeforeMs: before,
        missed: 4,
        firstTickMs: at('2026-12-15T13:56:00Z'),
        lastTickMs: at('2026-12-15T13:59:00Z'),
        startAfterMs: near,
        open: false,
      },
    ]);
  });

  it.each([
    ['6 s before its tick', tick - 6_000],
    ['a millisecond more than TICK_SLOP_MS before it', tick - TICK_SLOP_MS - 1],
  ])('a start %s is credited to the tick before', (_name, near) => {
    // It belongs to 13:59, so only 13:56, 13:57 and 13:58 fall before it.
    expect(missesFor(CANDLES, [after, near, before], now)).toEqual([
      {
        startBeforeMs: before,
        missed: 3,
        firstTickMs: at('2026-12-15T13:56:00Z'),
        lastTickMs: at('2026-12-15T13:58:00Z'),
        startAfterMs: near,
        open: false,
      },
    ]);
  });
});

describe('findMisses: duplicates and order', () => {
  const sorted = [
    at('2026-12-15T13:58:01Z'),
    at('2026-12-15T13:59:01Z'),
    at('2026-12-15T14:07:01Z'),
  ];
  const now = '2026-12-15T14:10:03Z';

  it('reads a start that appears twice as one start', () => {
    const doubled = [sorted[2], sorted[1], sorted[1], sorted[0], sorted[2]];
    expect(missesFor(CANDLES, doubled, now)).toEqual(
      missesFor(CANDLES, [...sorted].reverse(), now),
    );
    expect(missesFor(CANDLES, doubled, now)).toHaveLength(1);
  });

  it('gives the same result for a history out of order as for a sorted one', () => {
    const scrambled = [sorted[1], sorted[2], sorted[0]];
    expect(missesFor(CANDLES, scrambled, now)).toEqual(
      missesFor(CANDLES, [...sorted].reverse(), now),
    );
    expect(missesFor(CANDLES, scrambled, now)).toHaveLength(1);
  });

  it('sorts the starts itself, and a repeated one changes nothing, without `parseRunHistory`', () => {
    // The `LRANGE` order is newest first, and a retried start pushes its value
    // twice: `findMisses` must give the sorted answer for the raw numbers.
    const newestFirst = [sorted[2]!, sorted[1]!, sorted[0]!];
    const doubledAndScrambled = [
      sorted[1]!,
      sorted[2]!,
      sorted[1]!,
      sorted[0]!,
      sorted[2]!,
    ];
    const run = (starts: readonly number[]) =>
      findMisses({
        crontabs: cronCrontabs(CANDLES),
        k: cronAlertThreshold(CANDLES),
        since: EARLY_SINCE,
        starts,
        nowMs: at(now),
      });
    const want = run(sorted);

    expect(want).toEqual([
      {
        startBeforeMs: at('2026-12-15T13:59:01Z'),
        missed: 7,
        firstTickMs: at('2026-12-15T14:00:00Z'),
        lastTickMs: at('2026-12-15T14:06:00Z'),
        startAfterMs: at('2026-12-15T14:07:01Z'),
        open: false,
      },
    ]);
    expect(run(newestFirst)).toEqual(want);
    expect(run(doubledAndScrambled)).toEqual(want);
  });

  it('does not reorder the starts it is given', () => {
    const newestFirst = [sorted[2]!, sorted[1]!, sorted[0]!];
    findMisses({
      crontabs: cronCrontabs(CANDLES),
      k: cronAlertThreshold(CANDLES),
      since: EARLY_SINCE,
      starts: newestFirst,
      nowMs: at(now),
    });
    expect(newestFirst).toEqual([sorted[2], sorted[1], sorted[0]]);
  });

  it('reads a start stored as a numeric string like the number', () => {
    const strings = sorted.map(String).reverse();
    expect(missesFor(CANDLES, strings, now)).toEqual(
      missesFor(CANDLES, [...sorted].reverse(), now),
    );
  });
});

describe('findMisses: ticks before `since` never count', () => {
  const history = [
    at('2026-12-15T14:07:01Z'),
    at('2026-12-15T13:59:01Z'),
    at('2026-12-15T13:58:01Z'),
  ];
  const now = '2026-12-15T14:10:03Z';

  it('counts a closed gap from `since` on, keeping the start before it as the name', () => {
    expect(
      missesFor(CANDLES, history, now, at('2026-12-15T14:03:00Z')),
    ).toEqual([
      {
        startBeforeMs: at('2026-12-15T13:59:01Z'),
        missed: 4, // 14:03 to 14:06
        firstTickMs: at('2026-12-15T14:03:00Z'),
        lastTickMs: at('2026-12-15T14:06:00Z'),
        startAfterMs: at('2026-12-15T14:07:01Z'),
        open: false,
      },
    ]);
  });

  it('counts a tick that falls exactly at `since`, and not one a millisecond before it', () => {
    const exact = missesFor(CANDLES, history, now, at('2026-12-15T14:03:00Z'));
    expect(exact[0]?.firstTickMs).toBe(at('2026-12-15T14:03:00Z'));
    const justAfter = missesFor(
      CANDLES,
      history,
      now,
      at('2026-12-15T14:03:00Z') + 1,
    );
    expect(justAfter[0]).toMatchObject({
      missed: 3,
      firstTickMs: at('2026-12-15T14:04:00Z'),
    });
  });

  it('drops a gap that `since` cuts below k ticks', () => {
    expect(
      missesFor(CANDLES, history, now, at('2026-12-15T14:05:00Z')),
    ).toEqual([]);
    expect(
      missesFor(CANDLES, history, now, at('2026-12-15T14:08:00Z')),
    ).toEqual([]);
  });

  it('counts an open gap from `since` on too', () => {
    const misses = missesFor(
      CANDLES,
      [at('2026-12-15T13:59:01Z')],
      now,
      at('2026-12-15T14:02:00Z'),
    );
    expect(misses).toEqual([
      {
        startBeforeMs: at('2026-12-15T13:59:01Z'),
        missed: 4, // 14:02 to 14:05
        firstTickMs: at('2026-12-15T14:02:00Z'),
        lastTickMs: at('2026-12-15T14:05:00Z'),
        startAfterMs: null,
        open: true,
      },
    ]);
  });

  it('keeps the same incident name when a schedule change gives an outage a later `since`', () => {
    const before = missesFor(CANDLES, [at('2026-12-15T13:59:01Z')], now);
    const after = missesFor(
      CANDLES,
      [at('2026-12-15T13:59:01Z')],
      now,
      at('2026-12-15T14:02:00Z'),
    );
    expect(before[0]?.startBeforeMs).toBe(at('2026-12-15T13:59:01Z'));
    expect(after[0]?.startBeforeMs).toBe(before[0]?.startBeforeMs);
    expect(after[0]?.missed).toBeLessThan(before[0]?.missed ?? 0);
  });

  it('skips the tick before a schedule change on the next run as well, and checks the next day', () => {
    // A daily job moves from 22:30 to 23:30 UTC, live Wednesday 23:35. The
    // 23:40 run sees the new crontab and sets `since` to its own time.
    const moved = ['30 23 * * 1-5'];
    const lastRun = at('2026-12-16T22:30:02Z'); // Wed, under the old schedule
    const decision = resolveSince({
      job: 'daily-job',
      crontabs: moved,
      entry: { crontabs: '30 22 * * 1-5', since: EARLY_SINCE },
      storedJobs: ['daily-job'],
      nowMs: at('2026-12-16T23:40:03Z'),
    });
    expect(decision.since).toBe(at('2026-12-16T23:40:03Z'));

    const check = (now: string) =>
      findMisses({
        crontabs: moved,
        k: 1,
        since: decision.since,
        starts: [lastRun],
        nowMs: at(now),
      });
    // Wednesday 23:30 is before `since`: skipped by the 23:50 run, and by the
    // next one, 10 minutes later, which reads the stored `since`.
    expect(check('2026-12-16T23:50:03Z')).toEqual([]);
    expect(check('2026-12-17T00:00:03Z')).toEqual([]);
    // Thursday 23:30 is the first tick it is held to.
    expect(check('2026-12-17T23:50:03Z')).toEqual([
      {
        startBeforeMs: lastRun,
        missed: 1,
        firstTickMs: at('2026-12-17T23:30:00Z'),
        lastTickMs: at('2026-12-17T23:30:00Z'),
        startAfterMs: null,
        open: true,
      },
    ]);
  });
});

describe('findMisses: inputs it cannot use', () => {
  it('finds nothing for a job with no crontabs', () => {
    expect(
      findMisses({
        crontabs: [],
        k: 1,
        since: EARLY_SINCE,
        starts: [at('2026-12-15T14:00:01Z')],
        nowMs: at('2026-12-15T14:10:00Z'),
      }),
    ).toEqual([]);
  });

  it.each([0, -1, 1.5, Number.NaN])('throws a RangeError for k = %s', (k) => {
    expect(() =>
      findMisses({
        crontabs: cronCrontabs(CANDLES),
        k,
        since: EARLY_SINCE,
        starts: [],
        nowMs: at('2026-12-15T14:10:00Z'),
      }),
    ).toThrow(RangeError);
  });

  it('throws on an invalid time instead of returning a wrong count', () => {
    expect(() =>
      findMisses({
        crontabs: cronCrontabs(CANDLES),
        k: 3,
        since: EARLY_SINCE,
        starts: [],
        nowMs: Number.NaN,
      }),
    ).toThrow(RangeError);
  });
});

// =============================================================
// The stale marker (item 3.5)
// =============================================================

describe('isMarkerStale', () => {
  const stale = (job: string, markerMs: number, nowMs: number) =>
    isMarkerStale({
      crontabs: cronCrontabs(job),
      k: cronAlertThreshold(job),
      markerMs,
      nowMs,
    });

  describe('k = 1', () => {
    const m = at('2026-12-15T21:10:03Z');

    it('is stale at 15 minutes and not at 14:59', () => {
      expect(stale(SETTLE, m, m + UNFINISHED_AFTER_MS)).toBe(true);
      expect(stale(SETTLE, m, m + UNFINISHED_AFTER_MS - 1)).toBe(false);
      expect(stale(SETTLE, m, m + 14 * MINUTE_MS + 59_000)).toBe(false);
    });

    it('is stale long after that, whatever ticks followed', () => {
      expect(stale(SETTLE, m, m + 3 * 86_400_000)).toBe(true);
    });
  });

  describe('k = 2: check-live-snapshots dies at 09:15 CT', () => {
    const m = at('2026-12-15T15:15:02Z'); // 09:15 CT

    it('is not stale 25 minutes on, when no later tick is 15 minutes old', () => {
      // 09:40 CT run: the 09:30 tick is only 10 minutes old.
      expect(stale(LIVE_SNAPSHOTS, m, at('2026-12-15T15:40:03Z'))).toBe(false);
    });

    it('is stale once the 09:30 CT tick is 15 minutes old: the 09:50 CT run', () => {
      expect(stale(LIVE_SNAPSHOTS, m, at('2026-12-15T15:50:03Z'))).toBe(true);
    });

    it('turns stale exactly when that tick is 15 minutes old', () => {
      expect(stale(LIVE_SNAPSHOTS, m, at('2026-12-15T15:44:59.999Z'))).toBe(
        false,
      );
      expect(stale(LIVE_SNAPSHOTS, m, at('2026-12-15T15:45:00Z'))).toBe(true);
    });

    it('is not stale before it is 15 minutes old, whatever ticks followed', () => {
      expect(stale(LIVE_SNAPSHOTS, m, m + UNFINISHED_AFTER_MS - 1)).toBe(false);
    });
  });

  describe('k = 3: an every-minute job needs two later ticks past 15 minutes', () => {
    const m = at('2026-12-15T14:00:02Z');

    it('is not stale with one such tick, and is with two', () => {
      expect(stale(CANDLES, m, at('2026-12-15T14:16:59.999Z'))).toBe(false);
      expect(stale(CANDLES, m, at('2026-12-15T14:17:00Z'))).toBe(true);
    });
  });

  it('credits a marker set a few seconds before a tick to that tick', () => {
    // 15:14:56 is 4 s before the 15:15 tick, so it turns stale at 15:45:00
    // UTC, as a marker at 15:15:02 does.
    const m = at('2026-12-15T15:14:56Z');
    expect(stale(LIVE_SNAPSHOTS, m, at('2026-12-15T15:44:59.999Z'))).toBe(
      false,
    );
    expect(stale(LIVE_SNAPSHOTS, m, at('2026-12-15T15:45:00Z'))).toBe(true);
  });

  it.each([
    ['now is NaN', at('2026-12-15T15:15:02Z'), Number.NaN],
    ['now is Infinity', at('2026-12-15T15:15:02Z'), Number.POSITIVE_INFINITY],
    ['the marker is NaN', Number.NaN, at('2026-12-15T15:50:03Z')],
    [
      'the marker is -Infinity',
      Number.NEGATIVE_INFINITY,
      at('2026-12-15T15:50:03Z'),
    ],
  ])('throws a RangeError when %s, whatever k is', (_name, markerMs, nowMs) => {
    // One job with k = 1 and one with k = 2: neither answers "not stale".
    for (const job of [SETTLE, LIVE_SNAPSHOTS]) {
      expect(() => stale(job, markerMs, nowMs)).toThrow(RangeError);
      expect(() => stale(job, markerMs, nowMs)).toThrow(
        'isMarkerStale: invalid time',
      );
    }
  });

  it('is not stale for k = 2 when the job has no ticks', () => {
    expect(
      isMarkerStale({
        crontabs: [],
        k: 2,
        markerMs: at('2026-12-15T15:15:02Z'),
        nowMs: at('2026-12-16T15:15:02Z'),
      }),
    ).toBe(false);
  });

  it.each([0, -1, 1.5, Number.NaN])('throws a RangeError for k = %s', (k) => {
    expect(() =>
      isMarkerStale({
        crontabs: cronCrontabs(SETTLE),
        k,
        markerMs: at('2026-12-15T21:10:03Z'),
        nowMs: at('2026-12-15T21:40:03Z'),
      }),
    ).toThrow(RangeError);
  });
});

// =============================================================
// Parsing what Upstash stores (item 3.1, "Malformed state")
// =============================================================

describe('parseRunHistory', () => {
  const A = 1_765_800_000_000;
  const B = 1_765_800_060_000;

  it('reads a number and a numeric string the same', () => {
    expect(parseRunHistory([A, String(B)])).toEqual({
      starts: [A, B],
      skipped: 0,
    });
    expect(parseRunHistory([String(A), B])).toEqual(parseRunHistory([A, B]));
  });

  it('sorts the history oldest first and drops repeated values', () => {
    expect(parseRunHistory([B, A, B, String(A), A])).toEqual({
      starts: [A, B],
      skipped: 0,
    });
  });

  it.each([
    ['a non-numeric string', 'abc'],
    ['an empty string', ''],
    ['a string with a unit', '12ms'],
    ['hexadecimal text', '0x10'],
    ['exponent text', '1e3'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['the text "NaN"', 'NaN'],
    ['an object', { start: A }],
    ['an array', [A]],
    ['null', null],
    ['undefined', undefined],
    ['a boolean', true],
    ['a time past the latest Date', DATE_LIMIT_MS + 1],
    ['a time before the earliest Date', -(DATE_LIMIT_MS + 1)],
    ['1e20', 1e20],
    ['the text of a time past the latest Date', String(DATE_LIMIT_MS + 1)],
  ])('skips %s and counts it', (_name, bad) => {
    expect(parseRunHistory([A, bad, B])).toEqual({
      starts: [A, B],
      skipped: 1,
    });
  });

  it('keeps a time at either edge of the Date range', () => {
    expect(parseRunHistory([DATE_LIMIT_MS, -DATE_LIMIT_MS, A])).toEqual({
      starts: [-DATE_LIMIT_MS, A, DATE_LIMIT_MS],
      skipped: 0,
    });
  });

  it('counts every skipped value', () => {
    expect(parseRunHistory(['x', null, A, {}, 'y'])).toEqual({
      starts: [A],
      skipped: 4,
    });
  });

  it('answers an empty list for an empty history', () => {
    expect(parseRunHistory([])).toEqual({ starts: [], skipped: 0 });
  });

  it('does not change the list it is given', () => {
    const raw = [B, A];
    parseRunHistory(raw);
    expect(raw).toEqual([B, A]);
  });
});

describe('parseMarker', () => {
  const M = 1_765_800_000_000;

  it('reads a number and a numeric string the same', () => {
    expect(parseMarker(M)).toEqual({ value: M, malformed: false });
    expect(parseMarker(String(M))).toEqual({ value: M, malformed: false });
  });

  it.each([null, undefined])(
    'treats %s as no marker, which is not malformed',
    (raw) => {
      expect(parseMarker(raw)).toEqual({ value: null, malformed: false });
    },
  );

  it.each([
    ['a non-numeric string', 'abc'],
    ['NaN', Number.NaN],
    ['Infinity', Number.NEGATIVE_INFINITY],
    ['an object', { m: M }],
    ['a boolean', false],
    ['an empty string', ''],
    ['a time past the latest Date', DATE_LIMIT_MS + 1],
    ['a time before the earliest Date', -(DATE_LIMIT_MS + 1)],
    ['the text of a time past the latest Date', String(DATE_LIMIT_MS + 1)],
  ])('treats %s as malformed and absent', (_name, raw) => {
    expect(parseMarker(raw)).toEqual({ value: null, malformed: true });
  });

  it.each([DATE_LIMIT_MS, -DATE_LIMIT_MS])(
    'reads %s, the edge of the Date range',
    (edge) => {
      expect(parseMarker(edge)).toEqual({ value: edge, malformed: false });
    },
  );
});

describe('parseSchedEntry', () => {
  const entry = { crontabs: '*/5 13-21 * * 1-5', since: 1_765_800_000_000 };

  it('reads an object', () => {
    expect(parseSchedEntry(entry)).toEqual({ value: entry, malformed: false });
  });

  it('reads a JSON string of the same object', () => {
    expect(parseSchedEntry(JSON.stringify(entry))).toEqual({
      value: entry,
      malformed: false,
    });
  });

  it('keeps only the two fields', () => {
    const parsed = parseSchedEntry({ ...entry, extra: 'ignored' });
    expect(parsed.value).toStrictEqual(entry);
  });

  it.each([DATE_LIMIT_MS, -DATE_LIMIT_MS])(
    'reads a `since` of %s, the edge of the Date range',
    (since) => {
      const edge = { crontabs: entry.crontabs, since };
      expect(parseSchedEntry(edge)).toEqual({ value: edge, malformed: false });
    },
  );

  it.each([null, undefined])(
    'treats %s as no entry, which is not malformed',
    (raw) => {
      expect(parseSchedEntry(raw)).toEqual({ value: null, malformed: false });
    },
  );

  it.each([
    ['an object missing `since`', { crontabs: entry.crontabs }],
    ['an object missing `crontabs`', { since: entry.since }],
    ['a `since` that is a string', { crontabs: entry.crontabs, since: '1' }],
    ['a `since` of NaN', { crontabs: entry.crontabs, since: Number.NaN }],
    [
      'a `since` of Infinity',
      { crontabs: entry.crontabs, since: Number.POSITIVE_INFINITY },
    ],
    [
      'a `since` past the latest Date',
      { crontabs: entry.crontabs, since: DATE_LIMIT_MS + 1 },
    ],
    [
      'a `since` before the earliest Date',
      { crontabs: entry.crontabs, since: -(DATE_LIMIT_MS + 1) },
    ],
    [
      'JSON text with a `since` past the latest Date',
      JSON.stringify({ crontabs: entry.crontabs, since: DATE_LIMIT_MS + 1 }),
    ],
    ['`crontabs` that is a number', { crontabs: 5, since: entry.since }],
    ['`crontabs` that is a list', { crontabs: ['*'], since: entry.since }],
    ['an array', [entry]],
    ['a number', 5],
    ['text that is not JSON', 'not json'],
    ['the JSON text "null"', 'null'],
    ['JSON text of the wrong shape', JSON.stringify({ since: 1 })],
    ['JSON text of an array', JSON.stringify([entry])],
    ['a boolean', true],
  ])('treats %s as malformed and absent', (_name, raw) => {
    expect(parseSchedEntry(raw)).toEqual({ value: null, malformed: true });
  });
});

describe('parseJobList', () => {
  it('reads a list of names and a JSON string of one', () => {
    expect(parseJobList(['a', 'b'])).toEqual({
      value: ['a', 'b'],
      malformed: false,
    });
    expect(parseJobList('["a","b"]')).toEqual({
      value: ['a', 'b'],
      malformed: false,
    });
  });

  it('reads an empty list as a list', () => {
    expect(parseJobList([])).toEqual({ value: [], malformed: false });
  });

  it.each([null, undefined])(
    'treats %s as no list, which is not malformed',
    (raw) => {
      expect(parseJobList(raw)).toEqual({ value: null, malformed: false });
    },
  );

  it.each([
    ['a list with a non-string', ['a', 1]],
    ['an object', { a: true }],
    ['a number', 5],
    ['text that is not JSON', 'a,b'],
    ['JSON text of an object', '{"a":1}'],
  ])('treats %s as malformed and absent', (_name, raw) => {
    expect(parseJobList(raw)).toEqual({ value: null, malformed: true });
  });
});

// =============================================================
// Each job's `since` (item 4)
// =============================================================

describe('crontabsString', () => {
  it('sorts the crontabs and joins them with |', () => {
    expect(crontabsString(['b b', 'a a', 'c c'])).toBe('a a|b b|c c');
    expect(crontabsString(['*/5 13-21 * * 1-5'])).toBe('*/5 13-21 * * 1-5');
    expect(crontabsString([])).toBe('');
  });

  it('is the same for any order of the same crontabs, and does not change the list', () => {
    const crontabs = cronCrontabs(GEXBOT_FAST);
    const reversed = [...crontabs].reverse();
    expect(crontabsString(reversed)).toBe(crontabsString(crontabs));
    expect(crontabsString(crontabs)).toBe(
      '* 14-20 * * 1-5|0-1 21 * * 1-5|30-59 13 * * 1-5',
    );
    expect(crontabs[0]).toBe('30-59 13 * * 1-5');
  });
});

describe('resolveSince', () => {
  const NOW = at('2026-12-16T23:40:03Z');
  const OLD = at('2026-11-20T00:00:00Z');
  const crontabs = cronCrontabs(SILENT_BOOM);
  const current = crontabsString(crontabs);

  it('keeps the stored `since` and writes nothing for an unchanged job that is in the list', () => {
    expect(
      resolveSince({
        job: SILENT_BOOM,
        crontabs,
        entry: { crontabs: current, since: OLD },
        storedJobs: ['other', SILENT_BOOM],
        nowMs: NOW,
      }),
    ).toEqual({ since: OLD, write: null, futureSince: false });
  });

  it("is unchanged when only the order of the job's crontabs differs", () => {
    const crontabsOfMany = cronCrontabs(GEXBOT_FAST);
    expect(
      resolveSince({
        job: GEXBOT_FAST,
        crontabs: [...crontabsOfMany].reverse(),
        entry: { crontabs: crontabsString(crontabsOfMany), since: OLD },
        storedJobs: [GEXBOT_FAST],
        nowMs: NOW,
      }),
    ).toEqual({ since: OLD, write: null, futureSince: false });
  });

  // A new entry for a reason other than a future `since`.
  const NEW_ENTRY = {
    since: NOW,
    write: { crontabs: current, since: NOW },
    futureSince: false,
  };

  it('gives a job with no entry a new one, `since` = now', () => {
    expect(
      resolveSince({
        job: SILENT_BOOM,
        crontabs,
        entry: null,
        storedJobs: [SILENT_BOOM],
        nowMs: NOW,
      }),
    ).toEqual(NEW_ENTRY);
  });

  it('gives a job whose crontabs changed a new entry', () => {
    expect(
      resolveSince({
        job: SILENT_BOOM,
        crontabs,
        entry: { crontabs: '*/10 13-21 * * 1-5', since: OLD },
        storedJobs: [SILENT_BOOM],
        nowMs: NOW,
      }),
    ).toEqual(NEW_ENTRY);
  });

  it('gives a job missing from the stored list a new entry, even with a current one', () => {
    expect(
      resolveSince({
        job: SILENT_BOOM,
        crontabs,
        entry: { crontabs: current, since: OLD },
        storedJobs: ['other'],
        nowMs: NOW,
      }),
    ).toEqual(NEW_ENTRY);
  });

  it('gives every job a new entry when there is no stored list: the first run', () => {
    expect(
      resolveSince({
        job: SILENT_BOOM,
        crontabs,
        entry: { crontabs: current, since: OLD },
        storedJobs: null,
        nowMs: NOW,
      }),
    ).toEqual(NEW_ENTRY);
  });

  it('gives a job in an empty stored list a new entry', () => {
    expect(
      resolveSince({
        job: SILENT_BOOM,
        crontabs,
        entry: { crontabs: current, since: OLD },
        storedJobs: [],
        nowMs: NOW,
      }),
    ).toMatchObject({ since: NOW });
  });

  describe('a stored `since` later than now', () => {
    // `cron:sched` has no TTL: a `since` in the future (a corrupt value, or a
    // clock gone backwards) would hide the job's misses until it passed.
    const withSince = (since: number) =>
      resolveSince({
        job: SILENT_BOOM,
        crontabs,
        entry: { crontabs: current, since },
        storedJobs: [SILENT_BOOM],
        nowMs: NOW,
      });

    it('is replaced by a new entry, `since` = now, and flagged', () => {
      expect(withSince(NOW + 1)).toEqual({
        since: NOW,
        write: { crontabs: current, since: NOW },
        futureSince: true,
      });
    });

    it('is flagged however far ahead it is', () => {
      expect(withSince(NOW + 30 * 86_400_000)).toMatchObject({
        since: NOW,
        futureSince: true,
      });
    });

    it('is kept when it is exactly now', () => {
      expect(withSince(NOW)).toEqual({
        since: NOW,
        write: null,
        futureSince: false,
      });
    });

    it('is kept one ms before now', () => {
      expect(withSince(NOW - 1)).toEqual({
        since: NOW - 1,
        write: null,
        futureSince: false,
      });
    });

    it('is flagged when the crontabs also changed: both reasons give the one new entry', () => {
      expect(
        resolveSince({
          job: SILENT_BOOM,
          crontabs,
          entry: { crontabs: '*/10 13-21 * * 1-5', since: NOW + 1 },
          storedJobs: [SILENT_BOOM],
          nowMs: NOW,
        }),
      ).toEqual({
        since: NOW,
        write: { crontabs: current, since: NOW },
        futureSince: true,
      });
    });

    it('is not flagged for a job with no entry', () => {
      expect(
        resolveSince({
          job: SILENT_BOOM,
          crontabs,
          entry: null,
          storedJobs: [SILENT_BOOM],
          nowMs: NOW,
        }).futureSince,
      ).toBe(false);
    });
  });
});
