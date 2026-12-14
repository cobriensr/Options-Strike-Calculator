// @vitest-environment node

/**
 * The pure part of the cone breach rebuild (scripts/rebuild-cone-breaches.ts ->
 * ./cone-breach-rebuild.ts): which dates it rebuilds and which it skips, what
 * the rule gives for a date, the errors one bad date makes, the live-window
 * refusal, the comparison with a reviewed plan, the arguments and the report.
 * The SQL runs in cone-breach-rebuild-pglite.test.ts.
 *
 * The rows are the audit's: the 2026-11-27 cone (K 7265, C 24.90, P 25.75,
 * repaired to 7214.35 to 7315.65, calc at 08:32:03 CT = 14:32:03Z) and the
 * 2026-10-19 stale-mark day.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  barDatesOf,
  changesOf,
  comparePlan,
  exitCodeOf,
  formatApplyReport,
  formatReport,
  formatUndoReport,
  liveWindowRefusal,
  parseArgs,
  pgInstant,
  planRebuild,
  sameEvents,
  tally,
  USAGE,
  type BarText,
  type RebuildPlan,
  type RebuiltEvent,
  type RunResult,
  type UndoResult,
} from './cone-breach-rebuild.js';
import type { ConeRowText, EventRowText } from './cone-levels-repair.js';
import { exitCodeOfUndo } from './repair-files.js';

// ── Fixtures ────────────────────────────────────────────────────────────────

const TODAY = '2026-12-05';

/** A stored row holding the repaired 2026-11-27 cone. */
function cone(over: Partial<ConeRowText> = {}): ConeRowText {
  return {
    date: '2026-11-27',
    calc_time: '2026-11-27 14:32:03+00',
    spot_at_calc: '7264.40',
    atm_strike: '7265',
    call_premium: '24.9000',
    put_premium: '25.7500',
    cone_upper: '7315.65',
    cone_lower: '7214.35',
    cone_width: '101.30',
    asymmetry_pts: '0.85',
    inserted_at: '2026-11-27 14:32:04+00',
    ...over,
  };
}

/** A bar as read: its start, its session and its close. */
const bar = (start: string, close: string, market = 'r'): BarText => ({
  timestamp: start,
  market_time: market,
  close,
});

/** The 08:32 bar closes past the upper bound; 11:10 closes past the lower. */
const BARS: BarText[] = [
  bar('2026-11-27 14:31:00+00', '7270.00'), // closes 14:32:00, before the calc
  bar('2026-11-27 14:32:00+00', '7316.40'), // closes 14:33:00: upper breach
  bar('2026-11-27 15:00:00+00', '7290.00'),
  bar('2026-11-27 17:10:00+00', '7210.00'), // closes 17:11:00: lower breach
  bar('2026-11-27 21:00:00+00', '7500.00', 'po'), // post-market
];

function stored(over: Partial<EventRowText> = {}): EventRowText {
  return {
    id: '7',
    date: '2026-11-27',
    direction: 'upper',
    breach_time: '2026-11-27 14:33:00+00',
    spot_at_breach: '7316.40',
    cone_bound_at_breach: '7315.65',
    pts_past_bound: '0.75',
    inserted_at: '2026-11-27 14:33:05+00',
    ...over,
  };
}

const UPPER: RebuiltEvent = {
  date: '2026-11-27',
  direction: 'upper',
  breach_time: '2026-11-27T14:33:00.000Z',
  spot_at_breach: '7316.40',
  cone_bound_at_breach: '7315.65',
  pts_past_bound: '0.75',
};
const LOWER: RebuiltEvent = {
  date: '2026-11-27',
  direction: 'lower',
  breach_time: '2026-11-27T17:11:00.000Z',
  spot_at_breach: '7210.00',
  cone_bound_at_breach: '7214.35',
  pts_past_bound: '4.35',
};

const none = new Map<string, EventRowText[]>();
const barsOf = (bars: BarText[], date = '2026-11-27') =>
  new Map([[date, bars]]);

const only = (plan: RebuildPlan) => {
  const [d] = plan.dates;
  if (d == null) throw new Error('the plan has no date');
  return d;
};

afterEach(() => {
  vi.useRealTimers();
});

// ── Instants ────────────────────────────────────────────────────────────────

describe('pgInstant', () => {
  it.each([
    ['2026-11-27 14:32:21.123456+00', '2026-11-27T14:32:21.123Z'],
    ['2026-11-27 14:32:21+00', '2026-11-27T14:32:21.000Z'],
    ['2026-11-27 14:32:21.5+00', '2026-11-27T14:32:21.500Z'],
    ['2026-11-27 14:32:21.123456+05:30', '2026-11-27T09:02:21.123Z'],
    ['2026-11-27 09:32:21-05', '2026-11-27T14:32:21.000Z'],
    [' 2026-11-27 14:32:21+00 ', '2026-11-27T14:32:21.000Z'],
  ])('reads %s as %s', (text, iso) => {
    expect(pgInstant(text).toISOString()).toBe(iso);
  });

  it.each([
    'infinity',
    '-infinity',
    '',
    '2026-11-27',
    '2026-11-27 14:32:21',
    'garbage',
  ])('reads %j as an Invalid Date', (text) => {
    expect(Number.isNaN(pgInstant(text).getTime())).toBe(true);
  });
});

// ── What a date becomes ─────────────────────────────────────────────────────

describe('planRebuild', () => {
  it('rebuilds the first close past each bound, stamped with the bar close time', () => {
    const d = only(planRebuild([cone()], barsOf(BARS), none, TODAY));

    expect(d.status).toBe('change');
    // The 08:32 bar (start 14:32:00, open at the 14:32:03 calc) counts and is
    // stamped 14:33:00; the bar that closed at 14:32:00 does not; neither does
    // the post-market bar.
    expect(d.after).toEqual([UPPER, LOWER]);
    expect(d.before).toEqual([]);
  });

  it('restamps an event stored with the bar START: same bar, same values, one minute later', () => {
    const old = stored({ breach_time: '2026-11-27 14:32:00+00' });

    const d = only(
      planRebuild(
        [cone()],
        barsOf(BARS),
        new Map([['2026-11-27', [old]]]),
        TODAY,
      ),
    );

    expect(d.status).toBe('change');
    expect(d.before).toEqual([old]);
    expect(d.after[0]?.breach_time).toBe('2026-11-27T14:33:00.000Z');
  });

  it('leaves a date whose stored events are already the rebuilt ones alone', () => {
    const events = new Map([
      [
        '2026-11-27',
        [
          stored(),
          stored({
            id: '8',
            direction: 'lower',
            breach_time: '2026-11-27 17:11:00+00',
            spot_at_breach: '7210.00',
            cone_bound_at_breach: '7214.35',
            pts_past_bound: '4.35',
          }),
        ],
      ],
    ]);

    const plan = planRebuild([cone()], barsOf(BARS), events, TODAY);

    expect(only(plan).status).toBe('same');
    expect(changesOf(plan)).toEqual([]);
  });

  it('deletes an event the rule does not give: a pre-market bar, as on 2026-11-23', () => {
    const bogus = stored({
      date: '2026-11-23',
      direction: 'lower',
      breach_time: '2026-11-23 14:25:00+00',
      spot_at_breach: '6909.91',
      cone_bound_at_breach: '7179.75',
      pts_past_bound: '269.84',
    });

    const d = only(
      planRebuild(
        [
          cone({
            date: '2026-11-23',
            calc_time: '2026-11-23 14:32:21+00',
          }),
        ],
        barsOf(
          [
            bar('2026-11-23 14:25:00+00', '6909.91', 'pr'),
            bar('2026-11-23 15:00:00+00', '7300.00'),
          ],
          '2026-11-23',
        ),
        new Map([['2026-11-23', [bogus]]]),
        TODAY,
      ),
    );

    expect(d.status).toBe('change');
    expect(d.before).toEqual([bogus]);
    expect(d.after).toEqual([]);
  });

  it('gives a date with no events and no breach nothing to do', () => {
    const d = only(
      planRebuild(
        [cone()],
        barsOf([bar('2026-11-27 15:00:00+00', '7290.00')]),
        none,
        TODAY,
      ),
    );

    expect(d.status).toBe('same');
    expect(d.after).toEqual([]);
  });

  it('counts the regular bars after the calc for each date it rebuilds', () => {
    // BARS: the 14:31 bar closes before the calc and the post-market bar is
    // not regular, so three bars are judged.
    expect(only(planRebuild([cone()], barsOf(BARS), none, TODAY)).bars).toBe(3);
  });
});

describe('a date with no regular bar after the calc', () => {
  const stale = new Map([['2026-11-27', [stored()]]]);
  const NO_BAR_NOTE = 'no regular-session SPX bar after calc_time';

  it.each([
    ['no bar at all', new Map<string, BarText[]>()],
    [
      'only pre-market and post-market bars',
      barsOf([
        bar('2026-11-27 14:40:00+00', '7400.00', 'pr'),
        bar('2026-11-27 21:00:00+00', '7500.00', 'po'),
      ]),
    ],
    [
      'only a bar that closed before the calc',
      barsOf([bar('2026-11-27 14:31:00+00', '7300.00')]),
    ],
  ])('is an error and keeps its stored events, with %s', (_label, bars) => {
    // The rule returns no events for such a date, which, with events stored,
    // used to plan them deleted: a session the feed never filled looked like
    // a session with no breach.
    const plan = planRebuild([cone()], bars, stale, TODAY);

    const d = only(plan);
    expect(d.status).toBe('error');
    expect(d.note).toBe(NO_BAR_NOTE);
    expect(d.before).toEqual([stored()]);
    expect(d.after).toEqual([]);
    expect(d.bars).toBe(0);
    expect(changesOf(plan)).toEqual([]);
  });

  it('exits 1 for it, even when it has no stored events', () => {
    const plan = planRebuild([cone()], new Map(), none, TODAY);

    expect(only(plan).status).toBe('error');
    expect(
      exitCodeOf({
        plan,
        apply: false,
        scope: { date: null, since: null, until: null },
        backupFile: null,
        planFile: 'p.json',
        applied: null,
        database: 'ep-test.neon.tech/db',
      }),
    ).toBe(1);
  });

  it('is still judged by the rule first: an Invalid Date calc_time says so, not that there are no bars', () => {
    const d = only(
      planRebuild([cone({ calc_time: 'infinity' })], new Map(), none, TODAY),
    );

    expect(d.status).toBe('error');
    expect(d.note).toBe('firstConeBreaches: calcTime is not a valid date');
  });

  it('judges a date with at least one such bar, however few, and plans its stored event replaced', () => {
    const d = only(
      planRebuild(
        [cone()],
        barsOf([bar('2026-11-27 15:00:00+00', '7290.00')]),
        stale,
        TODAY,
      ),
    );

    // One regular bar after the calc, inside the cone: a session, with no
    // breach. Its stored event is the rule's to delete.
    expect(d.status).toBe('change');
    expect(d.bars).toBe(1);
    expect(d.after).toEqual([]);
  });
});

describe('planRebuild, the dates around it', () => {
  it('never rebuilds today or a later date, and lists them', () => {
    const plan = planRebuild(
      [
        cone({ date: '2026-12-04' }),
        cone({ date: TODAY }),
        cone({ date: '2026-12-07' }),
      ],
      new Map(),
      none,
      TODAY,
    );

    expect(plan.dates.map((d) => d.date)).toEqual(['2026-12-04']);
    expect(plan.excluded).toEqual([TODAY, '2026-12-07']);
  });
});

describe('a date it skips', () => {
  it('skips a stale-mark date (parity error over 10 pts) and names the error', () => {
    const d = only(
      planRebuild(
        [
          cone({
            date: '2026-10-19',
            atm_strike: '7705',
            spot_at_calc: '7705.52',
            call_premium: '10.7000',
            put_premium: '55.5000',
            cone_upper: '7771.20',
            cone_lower: '7638.80',
          }),
        ],
        new Map(),
        none,
        TODAY,
      ),
    );

    expect(d.status).toBe('stale');
    expect(d.note).toBe('parity error 45.32, over 10');
    expect(d.after).toEqual([]);
  });

  it('skips a date whose cone is still the half-width one, and says what the repaired cone is', () => {
    const d = only(
      planRebuild(
        [cone({ cone_upper: '7289.90', cone_lower: '7239.25' })],
        barsOf(BARS),
        none,
        TODAY,
      ),
    );

    expect(d.status).toBe('unrepaired');
    expect(d.note).toBe(
      'stored 7239.25 to 7289.90, the repaired cone is 7214.35 to 7315.65',
    );
  });

  it('takes the repaired bounds as repaired (a stored tie is within half a cent) and a cent off as not', () => {
    // 5800 +/- 20.005: the stored 5820.01 is the computed 5820.005 rounded up.
    const tie = cone({
      atm_strike: '5800',
      spot_at_calc: '5800.00',
      call_premium: '10.0025',
      put_premium: '10.0025',
      cone_upper: '5820.01',
      cone_lower: '5780.00',
    });

    // A bar inside the cone after the calc: a quiet session, so it is judged.
    const inside = barsOf([bar('2026-11-27 15:00:00+00', '5800.00')]);

    expect(only(planRebuild([tie], inside, none, TODAY)).status).toBe('same');
    expect(
      only(
        planRebuild([cone({ cone_upper: '7315.66' })], new Map(), none, TODAY),
      ).status,
    ).toBe('unrepaired');
    expect(
      only(
        planRebuild([cone({ cone_lower: '7214.34' })], new Map(), none, TODAY),
      ).status,
    ).toBe('unrepaired');
  });

  it('skips a stored NaN bound as not repaired', () => {
    expect(
      only(planRebuild([cone({ cone_lower: 'NaN' })], new Map(), none, TODAY))
        .status,
    ).toBe('unrepaired');
  });

  it('does not read the bars of a skipped, an excluded or an errored date', () => {
    const rows = [
      cone({ date: '2026-11-24' }),
      cone({ date: '2026-11-25', cone_upper: '7289.90' }),
      cone({ date: '2026-11-26', call_premium: 'abc' }),
      cone({ date: TODAY }),
    ];

    expect(barDatesOf(rows, TODAY)).toEqual(['2026-11-24']);
  });
});

describe('a date that fails', () => {
  it('lists an Invalid Date calc_time as that date’s error, from the rule’s RangeError, and the run goes on', () => {
    const rows = [
      cone({ date: '2026-11-24', calc_time: '2026-11-24 14:32:03+00' }),
      cone({ date: '2026-11-25', calc_time: 'infinity' }),
      cone({ date: '2026-11-26', calc_time: '2026-11-26 14:32:03+00' }),
    ];
    const bars = new Map([
      ['2026-11-24', [bar('2026-11-24 15:00:00+00', '7400.00')]],
      ['2026-11-25', [bar('2026-11-25 15:00:00+00', '7400.00')]],
      ['2026-11-26', [bar('2026-11-26 15:00:00+00', '7400.00')]],
    ]);

    const plan = planRebuild(rows, bars, none, TODAY);

    expect(plan.dates.map((d) => [d.date, d.status])).toEqual([
      ['2026-11-24', 'change'],
      ['2026-11-25', 'error'],
      ['2026-11-26', 'change'],
    ]);
    expect(plan.dates[1]?.note).toBe(
      'firstConeBreaches: calcTime is not a valid date',
    );
    // The bad date is left alone: nothing planned for it.
    expect(plan.dates[1]?.after).toEqual([]);
    expect(changesOf(plan).map((d) => d.date)).toEqual([
      '2026-11-24',
      '2026-11-26',
    ]);
  });

  it.each([
    ['atm_strike', { atm_strike: 'x' }],
    ['call_premium', { call_premium: '' }],
    ['put_premium', { put_premium: 'NaN' }],
    ['spot_at_calc', { spot_at_calc: 'Infinity' }],
  ])(
    'lists a %s that is not a number as an error, and does not throw',
    (name, over) => {
      const d = only(planRebuild([cone(over)], new Map(), none, TODAY));

      expect(d.status).toBe('error');
      expect(d.note).toMatch(new RegExp(`${name} .* is not a number`));
    },
  );

  it('lists a bar with no readable close as an error', () => {
    const d = only(
      planRebuild(
        [cone()],
        barsOf([bar('2026-11-27 15:00:00+00', 'garbage')]),
        none,
        TODAY,
      ),
    );

    expect(d.status).toBe('error');
    expect(d.note).toContain('has no readable start or close');
  });

  it('lists a bar with no readable start as an error', () => {
    expect(
      only(
        planRebuild(
          [cone()],
          barsOf([bar('infinity', '7300.00')]),
          none,
          TODAY,
        ),
      ).status,
    ).toBe('error');
  });
});

describe('sameEvents', () => {
  it('compares the time to the millisecond and the values as numbers', () => {
    expect(sameEvents([stored()], [UPPER])).toBe(true);
    // 7316.4 and 7316.40 are the same number.
    expect(sameEvents([stored({ spot_at_breach: '7316.4' })], [UPPER])).toBe(
      true,
    );
    expect(
      sameEvents(
        [stored({ breach_time: '2026-11-27 14:33:00.123+00' })],
        [UPPER],
      ),
    ).toBe(false);
    expect(sameEvents([stored({ pts_past_bound: '0.76' })], [UPPER])).toBe(
      false,
    );
    expect(sameEvents([stored({ direction: 'lower' })], [UPPER])).toBe(false);
  });

  it('needs the same number of events, and a match for each', () => {
    expect(sameEvents([], [])).toBe(true);
    expect(sameEvents([stored()], [])).toBe(false);
    expect(sameEvents([], [UPPER])).toBe(false);
    expect(sameEvents([stored()], [UPPER, LOWER])).toBe(false);
  });
});

describe('tally', () => {
  it('counts the stored and the rebuilt events of the dates the rule judged, up and down', () => {
    const plan = planRebuild(
      [
        cone(),
        cone({ date: '2026-11-24', cone_upper: '7289.90' }), // unrepaired: not judged
      ],
      barsOf(BARS),
      new Map([
        ['2026-11-27', [stored({ breach_time: '2026-11-27 14:32:00+00' })]],
      ]),
      TODAY,
    );

    expect(tally(plan)).toEqual({
      dates: 1,
      stored: { total: 1, upper: 1, lower: 0 },
      storedDays: 1,
      rebuilt: { total: 2, upper: 1, lower: 1 },
      rebuiltDays: 1,
    });
  });
});

// ── The window the live cron writes in ──────────────────────────────────────

describe('liveWindowRefusal', () => {
  const at = (iso: string) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(iso));
    return liveWindowRefusal();
  };

  it.each([
    ['Monday 13:00 UTC, the first minute', '2026-12-07T13:00:00Z'],
    ['Tuesday 14:00 UTC', '2026-12-01T14:00:00Z'],
    ['Friday 22:59 UTC, the last minute', '2026-12-04T22:59:59Z'],
  ])('refuses %s', (_label, iso) => {
    expect(at(iso)).toMatch(
      /^Refusing to write on a weekday 13:00–22:59 UTC: the live check-cone-breach cron inserts into cone_breach_events then/,
    );
  });

  it.each([
    ['Monday 12:59 UTC, a minute before', '2026-12-07T12:59:59Z'],
    ['Friday 23:00 UTC, the hour after', '2026-12-04T23:00:00Z'],
    ['Saturday 14:00 UTC', '2026-12-05T14:00:00Z'],
    ['Sunday 14:00 UTC', '2026-12-06T14:00:00Z'],
    ['Wednesday 03:00 UTC', '2026-12-02T03:00:00Z'],
  ])('allows %s', (_label, iso) => {
    expect(at(iso)).toBeNull();
  });

  it('gives the window in CT as well, in both zones, and the first free hour as 23:00 UTC in each', () => {
    const text = at('2026-12-01T14:00:00Z');

    expect(text).toContain(
      '8:00 AM-5:59 PM CT in daylight time, 7:00 AM-4:59 PM CT otherwise',
    );
    // 23:00 UTC is 6 PM CDT and 5 PM CST, not 6 PM CT all year.
    expect(text).toContain('Run after 23:00 UTC (6 PM CDT, 5 PM CST)');
    expect(text).not.toContain('(6 PM CT)');
  });

  it('says a dry run is not refused, and that nothing was written', () => {
    expect(at('2026-12-01T14:00:00Z')).toContain(
      'A dry run is not refused. Nothing was written.',
    );
  });
});

// ── The comparison with a reviewed plan ─────────────────────────────────────

describe('comparePlan', () => {
  const fileOf = (plan: RebuildPlan) => ({
    dates: changesOf(plan).map((d) => ({
      date: d.date,
      before: d.before,
      after: d.after,
    })),
  });
  const reviewed = () => planRebuild([cone()], barsOf(BARS), none, TODAY);

  it('finds nothing when the fresh plan is the file’s', () => {
    expect(comparePlan(fileOf(reviewed()), reviewed())).toEqual([]);
  });

  it('names a date planned now that the file never listed', () => {
    expect(comparePlan({ dates: [] }, reviewed())).toEqual([
      '2026-11-27 is planned now and is not in the file',
    ]);
  });

  it('names rebuilt events that differ from the file’s', () => {
    const file = fileOf(reviewed());
    const fresh = planRebuild(
      [cone()],
      barsOf([bar('2026-11-27 14:32:00+00', '7320.00')]),
      none,
      TODAY,
    );

    expect(comparePlan(file, fresh)).toEqual([
      "2026-11-27: the rebuilt events differ from the file's (upper 08:33 CT spot 7316.40; lower 11:11 CT spot 7210.00 then, upper 08:33 CT spot 7320.00 now)",
    ]);
  });

  it('names stored events that changed since the dry run', () => {
    const file = fileOf(reviewed());
    const fresh = planRebuild(
      [cone()],
      barsOf(BARS),
      new Map([
        ['2026-11-27', [stored({ breach_time: '2026-11-27 14:32:00+00' })]],
      ]),
      TODAY,
    );

    expect(comparePlan(file, fresh)).toEqual([
      '2026-11-27: the stored events changed since the dry run (none then, upper 08:32 CT spot 7316.40 now)',
    ]);
  });

  it('accepts a listed date that already holds the file’s rebuilt events: a second apply', () => {
    const file = fileOf(reviewed());
    const written = new Map([
      [
        '2026-11-27',
        [
          stored(),
          stored({
            id: '8',
            direction: 'lower',
            breach_time: '2026-11-27 17:11:00+00',
            spot_at_breach: '7210.00',
            cone_bound_at_breach: '7214.35',
            pts_past_bound: '4.35',
          }),
        ],
      ],
    ]);

    expect(
      comparePlan(file, planRebuild([cone()], barsOf(BARS), written, TODAY)),
    ).toEqual([]);
  });

  it('refuses a listed date that is no longer planned and does not hold the file’s events', () => {
    const file = fileOf(reviewed());

    expect(
      comparePlan(
        file,
        planRebuild(
          [cone()],
          barsOf([bar('2026-11-27 15:00:00+00', '7290.00')]),
          none,
          TODAY,
        ),
      ),
    ).toEqual([
      '2026-11-27 is in the file and is no longer planned (it holds other events than the file writes)',
    ]);
    expect(
      comparePlan(
        file,
        planRebuild([cone({ cone_upper: '7289.90' })], new Map(), none, TODAY),
      ),
    ).toEqual([
      '2026-11-27 is in the file and is no longer planned (it is unrepaired now: stored 7214.35 to 7289.90, the repaired cone is 7214.35 to 7315.65)',
    ]);
    expect(comparePlan(file, planRebuild([], new Map(), none, TODAY))).toEqual([
      '2026-11-27 is in the file and is no longer planned (it is no longer read)',
    ]);
  });
});

// ── Arguments ───────────────────────────────────────────────────────────────

describe('parseArgs', () => {
  it('is a dry run of every date with no arguments', () => {
    expect(parseArgs([])).toEqual({
      apply: false,
      all: false,
      date: null,
      since: null,
      until: null,
      planFile: null,
      undoFile: null,
      backupDir: 'docs/tmp/cone-breach-rebuild',
      envFile: null,
      help: false,
    });
  });

  it('reads the scope, the plan, the undo file, the backup directory and the env file', () => {
    expect(
      parseArgs([
        '--since',
        '2026-11-01',
        '--until',
        '2026-11-30',
        '--backup-dir',
        'out',
        '--env-file',
        'e',
      ]),
    ).toMatchObject({
      since: '2026-11-01',
      until: '2026-11-30',
      backupDir: 'out',
      envFile: 'e',
    });
    expect(parseArgs(['--apply', '--plan', 'p.json', '--all'])).toMatchObject({
      apply: true,
      planFile: 'p.json',
      all: true,
    });
    expect(parseArgs(['--undo-file', 'b.json', '--apply'])).toMatchObject({
      undoFile: 'b.json',
      apply: true,
    });
  });

  it.each([
    [['--date', '2026-02-30'], /--date must be a real date/],
    [['--plan'], /--plan needs a value/],
    [['--bogus'], /unknown argument --bogus/],
    [['--stale=delete'], /unknown argument --stale=delete/],
    [
      ['--date', '2026-11-27', '--until', '2026-11-30'],
      /--date cannot be combined/,
    ],
    [['--apply', '--dry-run'], /contradict/],
    [['--apply'], /Refusing to apply without --plan/],
    [['--all'], /--all only confirms --apply --plan/],
    [
      ['--plan', 'p.json', '--date', '2026-11-27'],
      /--plan names its own scope/,
    ],
    [
      ['--plan', 'p.json', '--undo-file', 'b.json'],
      /--plan names its own scope/,
    ],
    [
      ['--undo-file', 'b.json', '--since', '2026-11-01'],
      /--undo-file restores a backup/,
    ],
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('answers --help before it checks anything else, and the usage names the window', () => {
    expect(parseArgs(['--help', '--apply']).help).toBe(true);
    expect(USAGE).toContain('13:00 to 22:59 UTC');
    expect(USAGE).toContain('Today and later dates are never rebuilt');
    // A production run needs a durable folder, and the undo order matters.
    expect(USAGE).toContain('pass --backup-dir <a durable folder>');
    expect(USAGE).toContain(
      'every report\nand error prints their absolute paths',
    );
    expect(USAGE).toContain('undo this\nrebuild first, then the repair');
    expect(USAGE).toContain(
      '1 for a date listed as an error or as not repaired yet',
    );
  });
});

// ── The report ──────────────────────────────────────────────────────────────

const REPORT_PLAN = (): RebuildPlan =>
  planRebuild(
    [
      cone(),
      cone({
        date: '2026-10-19',
        call_premium: '10.7000',
        put_premium: '55.5000',
        atm_strike: '7705',
        spot_at_calc: '7705.52',
      }),
      cone({ date: '2026-10-01', cone_upper: '7289.90' }),
      cone({ date: '2026-11-13', calc_time: 'infinity' }),
      cone({ date: TODAY }),
    ],
    new Map([
      ['2026-11-27', BARS],
      ['2026-11-13', [bar('2026-11-13 15:00:00+00', '7300.00')]],
    ]),
    new Map([
      ['2026-11-27', [stored({ breach_time: '2026-11-27 14:32:00+00' })]],
    ]),
    TODAY,
  );
const REPORT = (): Pick<RunResult, 'plan' | 'scope' | 'planFile'> => ({
  plan: REPORT_PLAN(),
  scope: { date: null, since: null, until: null },
  planFile: 'docs/tmp/cone-breach-rebuild/dry-run-all-x.json',
});

describe('formatReport', () => {
  it('counts the dates, the stored and the rebuilt events, and says the times are CT', () => {
    const text = formatReport(REPORT());

    expect(text).toContain('Scope: all');
    expect(text).toContain(
      'cone_levels dates read: 5 (1 today or later, never rebuilt)',
    );
    expect(text).toContain(
      'Planned: 1 dates to rewrite, 0 already right, 1 stale and 1 unrepaired skipped, 1 errors',
    );
    expect(text).toContain(
      'Over the 1 dates the rule judged: stored 1 events on 1 days (1 up, 0 down); rebuilt 2 on 1 days (1 up, 1 down)',
    );
    expect(text).toContain('Per date (times are the bar close, CT):');
    // 14:33Z is 08:33 CT (CST); the stored one was stamped at the bar start, 08:32.
    expect(text).toContain(
      '  2026-11-27  change  stored [upper 08:32 CT spot 7316.40] -> rebuilt [upper 08:33 CT spot 7316.40; lower 11:11 CT spot 7210.00]  (3 regular bars after the calc)',
    );
    expect(text).toContain(
      'Plan file: docs/tmp/cone-breach-rebuild/dry-run-all-x.json',
    );
  });

  it('lists the stale and unrepaired dates as skipped, the errors, and the dates left alone', () => {
    const text = formatReport(REPORT());

    expect(text).toContain(
      'Skipped, not rebuilt (their events are left as they are):',
    );
    expect(text).toContain('  2026-10-19: stale, parity error 45.32, over 10');
    expect(text).toContain(
      '  2026-10-01: unrepaired, stored 7214.35 to 7289.90',
    );
    expect(text).toContain('Errors (the date is left alone; the run went on):');
    expect(text).toContain(
      '  2026-11-13: firstConeBreaches: calcTime is not a valid date',
    );
    expect(text).toContain('Today or later, left alone (1): 2026-12-05');
  });

  describe('thin sessions', () => {
    const THIN_HEADING =
      'Thin sessions (fewer than 200 regular bars after the calc; a full day has about 388, a half day about 208), planned all the same:';
    // `n` one-minute bars from the calc on, all inside the cone: no breach.
    const session = (n: number): BarText[] =>
      Array.from({ length: n }, (_, i) =>
        bar(
          new Date(Date.UTC(2026, 10, 27, 14, 32 + i))
            .toISOString()
            .replace('T', ' ')
            .replace('.000Z', '+00'),
          '7290.00',
        ),
      );
    const report = (bars: BarText[]) =>
      formatReport({
        plan: planRebuild(
          [cone()],
          barsOf(bars),
          new Map([['2026-11-27', [stored()]]]),
          TODAY,
        ),
        scope: { date: null, since: null, until: null },
        planFile: null,
      });

    it('lists a date rebuilt from one bar, so an --all apply does not rest on reading every line', () => {
      const text = report([bar('2026-11-27 15:00:00+00', '7290.00')]);

      expect(
        text.endsWith(`\n\n${THIN_HEADING}\n  2026-11-27: 1 regular bar`),
      ).toBe(true);
      // Said once in the list, and still in the date's own line.
      expect(text).toContain('(1 regular bar after the calc)');
    });

    it('lists a date from 3 bars, with the plural', () => {
      const text = formatReport(REPORT());

      expect(text).toContain(`${THIN_HEADING}\n  2026-11-27: 3 regular bars`);
    });

    it('lists 199 bars and not 200', () => {
      expect(report(session(199))).toContain('  2026-11-27: 199 regular bars');
      const full = report(session(200));
      expect(full).not.toContain('Thin sessions');
      // The date is still planned: only the list is absent.
      expect(full).toContain('(200 regular bars after the calc)');
    });

    it('lists only the dates it is going to rewrite: not a skipped, a failed or a right one', () => {
      const text = formatReport(REPORT());

      // 2026-11-13 is an error with 0 bars; 10-19 and 10-01 are skipped.
      expect(text).not.toMatch(/\n {2}\d{4}-\d{2}-\d{2}: 0 regular bars/);
      const thin = text.slice(text.indexOf(THIN_HEADING));
      expect(thin.split('\n\n')[0]).toBe(
        `${THIN_HEADING}\n  2026-11-27: 3 regular bars`,
      );
    });
  });
});

describe('the apply and undo reports and the exit codes', () => {
  const applied = (over: Partial<NonNullable<RunResult['applied']>>) => ({
    backupFile: 'b.json',
    planned: 4,
    written: 4,
    changedSinceRead: [],
    skipped: 0,
    ...over,
  });
  const clean: RebuildPlan = { dates: [], excluded: [] };
  const result = (a: RunResult['applied'], plan = clean): RunResult => ({
    plan,
    scope: { date: null, since: null, until: null },
    apply: true,
    backupFile: a?.backupFile ?? null,
    planFile: 'p.json',
    applied: a,
    database: 'ep-test.neon.tech/db',
  });

  it('reports a clean apply, and exits 0', () => {
    expect(formatApplyReport(applied({}))).toBe(
      'Wrote 4 of 4 planned writes.\nBackup: b.json',
    );
    expect(exitCodeOf(result(applied({})))).toBe(0);
  });

  it('says there is nothing to write when there is not, and that dates were skipped when they were', () => {
    const nothing = { planned: 0, written: 0, backupFile: null };

    expect(formatApplyReport(applied(nothing))).toBe(
      'Nothing to write: every date is already right.',
    );
    // "Already right" would be false of a stale, unrepaired or failed date.
    expect(formatApplyReport(applied({ ...nothing, skipped: 3 }))).toBe(
      'Nothing to write; 3 dates skipped (listed above).',
    );
    expect(formatApplyReport(applied({ skipped: 3 }))).toBe(
      'Wrote 4 of 4 planned writes.\nBackup: b.json\n3 dates skipped and left as they are (listed above).',
    );
  });

  it('exits 1 when fewer were written than planned, naming what changed since the read', () => {
    const partial = applied({
      written: 3,
      changedSinceRead: ['2026-11-24 upper event 41'],
    });

    expect(formatApplyReport(partial)).toContain(
      'Changed since the read, not written (1): 2026-11-24 upper event 41',
    );
    expect(exitCodeOf(result(partial))).toBe(1);
    expect(exitCodeOf(result(applied({ written: 3 })))).toBe(1);
  });

  it('exits 1 when any date errored, even on a dry run, because the run did not cover it', () => {
    expect(exitCodeOf({ ...result(null), apply: false })).toBe(0);
    expect(exitCodeOf({ ...result(null, REPORT_PLAN()), apply: false })).toBe(
      1,
    );
  });

  it('exits 1 for a date that is not repaired yet, and 0 for a stale-mark date the repair left on purpose', () => {
    const only1 = (row: ConeRowText) =>
      planRebuild([row], barsOf(BARS), none, TODAY);
    const unrepaired = only1(
      cone({ cone_upper: '7289.90', cone_lower: '7239.25' }),
    );
    const staleMarks = only1(
      cone({ call_premium: '10.7000', put_premium: '55.5000' }),
    );
    const dry = (plan: RebuildPlan): RunResult => ({
      ...result(null, plan),
      apply: false,
    });

    expect(only(unrepaired).status).toBe('unrepaired');
    expect(exitCodeOf(dry(unrepaired))).toBe(1);
    expect(only(staleMarks).status).toBe('stale');
    expect(exitCodeOf(dry(staleMarks))).toBe(0);
  });

  it('reports an undo, and exits 1 when it restored fewer than the file holds', () => {
    const undo = (over: Partial<UndoResult>): UndoResult => ({
      apply: true,
      rows: 4,
      restored: 4,
      changedSince: [],
      database: 'ep-test.neon.tech/db',
      ...over,
    });

    expect(formatUndoReport(undo({ apply: false, restored: 0 }))).toContain(
      'The backup holds 4 writes. Add --apply',
    );
    expect(formatUndoReport(undo({}))).toBe('Restored 4 of 4 writes.');
    expect(exitCodeOfUndo(undo({}))).toBe(0);
    expect(exitCodeOfUndo(undo({ apply: false, restored: 0 }))).toBe(0);
    const short = undo({
      restored: 3,
      changedSince: ['2026-11-27 upper (rebuilt)'],
    });
    expect(formatUndoReport(short)).toContain(
      'Changed since the rebuild, not restored (1): 2026-11-27 upper (rebuilt)',
    );
    expect(exitCodeOfUndo(short)).toBe(1);
  });
});
