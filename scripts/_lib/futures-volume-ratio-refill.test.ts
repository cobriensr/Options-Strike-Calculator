// @vitest-environment node

/**
 * What needs no SQL of the refill of the stored futures volume ratio: the rule
 * for one row over bars held in memory, the rounding, the clock, the arguments
 * and the thin CLI (scripts/refill-futures-volume-ratio.ts).
 *
 * The CLI runs `main()` on import, so each case sets argv, imports it fresh and
 * waits for the exit code. Dotenv, the env-file lookup, the three runs and the
 * database client are mocked, so no env file is read and no database is
 * reached. The SQL behaviour is in futures-volume-ratio-refill-pglite.test.ts.
 *
 * Every bar and volume is made up. Opens are written out in UTC (13:30Z under
 * EDT, 14:30Z from the 2026-11-01 clock change), so a wrong open in the code
 * cannot also move the bars.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

const { config, resolveEnvFile, runs } = vi.hoisted(() => ({
  config: vi.fn(),
  resolveEnvFile: vi.fn(),
  runs: {
    runDryRun: vi.fn(),
    runApply: vi.fn(),
    runUndo: vi.fn(),
  },
}));

vi.mock('dotenv', () => ({ config }));
vi.mock('./anchor-backfill.js', () => ({ resolveEnvFile }));
vi.mock('../../api/_lib/db.js', () => ({
  getDb: vi.fn(() => {
    throw new Error('no database in this file');
  }),
}));
vi.mock('./futures-volume-ratio-refill.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('./futures-volume-ratio-refill.js')
  >()),
  ...runs,
}));

import {
  asStored,
  exitCodeOfWrite,
  parseArgs,
  ratioAt,
  refuseWindow,
  type DryRunResult,
  type SessionBars,
  type WriteResult,
} from './futures-volume-ratio-refill.js';

const MINUTE = 60_000;

// ── Made-up sessions ────────────────────────────────────────

/** The 9:30 ET open of a date of 2026. */
const openOf = (date: string): number =>
  Date.parse(`${date}T${date < '2026-11-01' ? '13:30' : '14:30'}:00Z`);

/** Bars as [minutes after the open, volume]. */
type Bars = ReadonlyArray<readonly [number, number]>;

const flat = (volume: number, from = 0, to = 389): Bars =>
  Array.from({ length: to - from + 1 }, (_, i) => [from + i, volume] as const);

function sessionOf(date: string, bars: Bars, cashMinutes = 390): SessionBars {
  let total = 0;
  return {
    open: openOf(date),
    cashMinutes,
    ts: bars.map(([minute]) => openOf(date) + minute * MINUTE),
    running: bars.map(([, volume]) => (total += volume)),
  };
}

/** The 20 full cash sessions before Wednesday 2026-12-02, nearest first. */
const BEFORE_DEC_2 = [
  '2026-12-01',
  '2026-11-30',
  '2026-11-25',
  '2026-11-24',
  '2026-11-23',
  '2026-11-20',
  '2026-11-19',
  '2026-11-18',
  '2026-11-17',
  '2026-11-16',
  '2026-11-13',
  '2026-11-12',
  '2026-11-11',
  '2026-11-10',
  '2026-11-09',
  '2026-11-06',
  '2026-11-05',
  '2026-11-04',
  '2026-11-03',
  '2026-11-02',
];
const DEC_2 = '2026-12-02';

/** Today's bars over 20 sessions of `past` each. */
function decBook(
  today: Bars,
  past: Bars = flat(100),
  dates: readonly string[] = BEFORE_DEC_2,
): Map<string, SessionBars> {
  return new Map([
    [DEC_2, sessionOf(DEC_2, today)],
    ...dates.map((date) => [date, sessionOf(date, past)] as const),
  ]);
}

/** The instant `minute` minutes and `ms` after the open of 12-02. */
const dec = (minute: number, ms = 0): number =>
  openOf(DEC_2) + minute * MINUTE + ms;

// ── The rule for one row ────────────────────────────────────

describe('ratioAt: the rule for one row', () => {
  it('is 1 on a day like the sessions before it, and names the ET date', () => {
    expect(ratioAt(decBook(flat(100)), dec(150))).toEqual({
      date: DEC_2,
      ratio: 1,
      reason: null,
    });
  });

  it('is 2 on a day with double the volume', () => {
    expect(ratioAt(decBook(flat(200)), dec(150)).ratio).toBe(2);
  });

  it('uses the bar of a minute only once the whole minute has passed', () => {
    const book = decBook([
      [0, 100],
      [1, 900],
    ]);

    // 1 ms before 9:32 ET the 9:31 bar is still open: minute 0 only.
    expect(ratioAt(book, dec(2, -1)).ratio).toBe(1);
    expect(ratioAt(book, dec(2)).ratio).toBe(1000 / 200);
  });

  it('ends every past stretch at the newest bar used, that minute included', () => {
    // Each past session: 10 at the open and at minute 60, then 1,000.
    const past: Bars = [
      [0, 10],
      [60, 10],
      [61, 1000],
    ];

    const got = ratioAt(decBook(flat(100, 0, 60), past), dec(61));

    expect(got.ratio).toBe((61 * 100) / 20);
  });

  it('takes a bar 15 minutes old, and none a millisecond older', () => {
    const book = decBook(flat(100, 0, 99));

    expect(ratioAt(book, dec(99 + 15)).ratio).toBe(1);
    expect(ratioAt(book, dec(99 + 15, 1))).toEqual({
      date: DEC_2,
      ratio: null,
      reason: 'stale bar',
    });
  });

  it.each([
    ['before the open', dec(-90)],
    ['while the opening minute is still open', dec(1, -1)],
  ])('has no bar yet %s', (_when, at) => {
    expect(ratioAt(decBook(flat(100)), at).reason).toBe('no bar yet');
  });

  it('has no bar yet on a trading day with no bar at all', () => {
    const book = decBook(flat(100));
    book.delete(DEC_2);

    expect(ratioAt(book, dec(150)).reason).toBe('no bar yet');
  });

  it.each(['2026-11-26', '2026-12-05'])(
    'gives nothing on %s, which has no cash session, whatever traded',
    (date) => {
      const book = decBook(flat(100));
      book.set(date, sessionOf(date, flat(100)));

      expect(ratioAt(book, openOf(date) + 150 * MINUTE)).toEqual({
        date,
        ratio: null,
        reason: 'not a trading day',
      });
    },
  );

  it('averages the 20 full sessions before, past an early close and a holiday', () => {
    const book = decBook(flat(100));
    // The 20th session back counts.
    book.set('2026-11-02', sessionOf('2026-11-02', flat(300)));
    // These three do not: the holiday, the early close and the 21st back.
    for (const date of ['2026-11-26', '2026-11-27', '2026-10-30']) {
      book.set(date, sessionOf(date, flat(10_000)));
    }

    expect(ratioAt(book, dec(150)).ratio).toBeCloseTo(100 / 110, 12);
  });

  it('wants a bar in the stretch in 10 of the 20 sessions', () => {
    const nine = decBook(flat(100), flat(100), BEFORE_DEC_2.slice(0, 9));
    // Bars after the stretch only: these sessions do not count.
    for (const date of BEFORE_DEC_2.slice(9)) {
      nine.set(date, sessionOf(date, flat(100, 300, 389)));
    }

    expect(ratioAt(nine, dec(150)).reason).toBe('fewer than 10 sessions');

    const tenth = BEFORE_DEC_2[9]!;
    nine.set(tenth, sessionOf(tenth, flat(100)));
    expect(ratioAt(nine, dec(150)).ratio).toBe(1);
  });

  it('gives nothing when the average is 0', () => {
    expect(ratioAt(decBook(flat(100), flat(0)), dec(150)).reason).toBe(
      'an average of 0',
    );
  });

  it('wants bars for 90% of the cash minutes so far, and no fewer', () => {
    // 100 minutes so far (the newest bar is minute 99), 10 of them missing.
    const ninety = flat(100, 0, 99).filter(([m]) => m === 0 || m > 10);

    expect(ratioAt(decBook(ninety), dec(100)).ratio).toBeCloseTo(0.9, 12);
    const eightyNine = ninety.filter(([m]) => m !== 50);
    expect(ratioAt(decBook(eightyNine), dec(100)).reason).toBe(
      "under 90% of today's bars",
    );

    // Both ends count: with minute 100 the newest there are 101, and 90 bars
    // are enough of 100 but not of 101.
    const upTo101 = flat(100, 0, 100);
    const without = (missing: number): Bars =>
      upTo101.filter(([m]) => m === 0 || m > missing);

    expect(ratioAt(decBook(without(11)), dec(101)).reason).toBe(
      "under 90% of today's bars",
    );
    expect(ratioAt(decBook(without(10)), dec(101)).ratio).toBeCloseTo(
      9100 / 10_100,
      12,
    );
  });

  it('counts no bar of the minute the cash session ends in', () => {
    // 350 of the 390 cash minutes, and a bar at 16:00 ET: 351 would be enough.
    const today = [...flat(100, 0, 349), ...flat(40, 390, 390)];

    expect(ratioAt(decBook(today), dec(391)).reason).toBe(
      "under 90% of today's bars",
    );
  });

  it('asks only cash-session minutes of an evening row', () => {
    const today = [...flat(100), ...flat(40, 510, 569)];

    expect(ratioAt(decBook(today), dec(570)).ratio).toBe(
      (39_000 + 2400) / 39_000,
    );
  });

  it('keeps a hole in the cash session a hole when the evening bars arrive', () => {
    const today = [...flat(100, 0, 149), ...flat(40, 510, 809)];

    expect(ratioAt(decBook(today), dec(810)).reason).toBe(
      "under 90% of today's bars",
    );
  });

  it('asks 210 minutes of an early close', () => {
    const early = '2026-11-27';
    const dates = [
      ...BEFORE_DEC_2.slice(2),
      '2026-10-30',
      '2026-10-29',
    ] as const;
    const book = new Map([
      // Bars run on to 13:44 ET, past the 13:00 close.
      [early, sessionOf(early, flat(100, 0, 254), 210)],
      ...dates.map((date) => [date, sessionOf(date, flat(100))] as const),
    ]);

    expect(ratioAt(book, openOf(early) + 255 * MINUTE).ratio).toBe(1);
  });

  it('gives nothing before trade date 2026-08-25, whatever the bars give', () => {
    const dates = [
      '2026-07-27',
      '2026-07-28',
      '2026-07-29',
      '2026-07-30',
      '2026-07-31',
      '2026-08-03',
      '2026-08-04',
      '2026-08-05',
      '2026-08-06',
      '2026-08-07',
      '2026-08-10',
      '2026-08-11',
      '2026-08-12',
      '2026-08-13',
      '2026-08-14',
      '2026-08-17',
      '2026-08-18',
      '2026-08-19',
      '2026-08-20',
      '2026-08-21',
      '2026-08-24',
      '2026-08-25',
    ];
    const book = new Map(
      dates.map((date) => [date, sessionOf(date, flat(100))] as const),
    );

    expect(ratioAt(book, openOf('2026-08-24') + 150 * MINUTE)).toEqual({
      date: '2026-08-24',
      ratio: null,
      reason: 'before 08-25',
    });
    expect(ratioAt(book, openOf('2026-08-25') + MINUTE).ratio).toBe(1);
  });
});

// ── The stored form ─────────────────────────────────────────

describe('asStored: four decimals, as the column keeps them', () => {
  it.each([
    [0, '0.0000'],
    [1, '1.0000'],
    [2.5, '2.5000'],
    [123.456789, '123.4568'],
    [1e-7, '0.0000'],
    // Halves go up on the decimal text. The binary value of each is just under
    // the half, so toFixed rounds these three down.
    [2.00005, '2.0001'],
    [0.50005, '0.5001'],
    [8.00005, '8.0001'],
  ])('%s is %s', (ratio, text) => {
    expect(asStored(ratio)).toBe(text);
  });
});

// ── The clock ───────────────────────────────────────────────

describe('refuseWindow', () => {
  const NIGHT = /18:00 and 05:00 CT/;
  const DAY = /08:15–15:30 CT/;
  it.each([
    ['08:14 CT on a trading day', '2026-12-31T14:14:00Z', null],
    ['08:15 CT', '2026-12-31T14:15:00Z', DAY],
    ['15:29 CT', '2026-12-31T21:29:00Z', DAY],
    ['15:30 CT', '2026-12-31T21:30:00Z', null],
    ['13:00 CT on an early close', '2026-11-27T19:00:00Z', DAY],
    ['17:59 CT', '2026-12-31T23:59:00Z', null],
    ['18:00 CT', '2027-01-01T00:00:00Z', NIGHT],
    ['04:59 CT', '2026-12-31T10:59:00Z', NIGHT],
    ['05:00 CT', '2026-12-31T11:00:00Z', null],
    ['10:00 CT on a Saturday', '2026-12-26T16:00:00Z', null],
    ['10:00 CT on Christmas', '2026-12-25T16:00:00Z', null],
    // July is on daylight time: 15:30 CT is 20:30Z.
    ['15:29 CT in July', '2026-07-30T20:29:00Z', DAY],
    ['15:30 CT in July', '2026-07-30T20:30:00Z', null],
  ])('at %s', (_when, instant, refusal) => {
    const run = () => refuseWindow(new Date(instant));
    if (refusal === null) expect(run).not.toThrow();
    else expect(run).toThrow(refusal);
  });

  it('names --allow-night in the overnight refusal', () => {
    expect(() => refuseWindow(new Date('2026-12-31T08:00:00Z'))).toThrow(
      'Run it in daytime, or pass --allow-night for an owner-approved overnight run. Nothing was read or written.',
    );
  });

  it.each([
    ['18:00 CT', '2027-01-01T00:00:00Z', null],
    ['02:00 CT', '2026-12-31T08:00:00Z', null],
    ['04:59 CT', '2026-12-31T10:59:00Z', null],
    ['08:15 CT', '2026-12-31T14:15:00Z', DAY],
    ['10:00 CT', '2026-12-31T16:00:00Z', DAY],
    ['15:29 CT', '2026-12-31T21:29:00Z', DAY],
  ])('with --allow-night, at %s', (_when, instant, refusal) => {
    const run = () => refuseWindow(new Date(instant), true);
    if (refusal === null) expect(run).not.toThrow();
    else expect(run).toThrow(refusal);
  });
});

// ── The arguments ───────────────────────────────────────────

describe('parseArgs', () => {
  const BEFORE = '2026-12-31T22:00:00.000Z';
  const INSTANT = '2026-12-31T22:00:00Z';
  const DRY = { mode: 'dry-run', before: BEFORE, planOut: 'p.json' };
  const APPLY = { mode: 'apply', planFile: 'p.json' };
  const UNDO = { mode: 'undo', planFile: 'p.json' };
  const day = { allowNight: false };
  const night = { allowNight: true };

  it.each([
    [['--before', INSTANT, '--plan-out', 'p.json'], { ...DRY, ...day }],
    [
      ['--before', '2026-12-31T16:00-06:00', '--plan-out', 'p.json'],
      { ...DRY, ...day },
    ],
    [['--apply', '--plan', 'p.json'], { ...APPLY, ...day }],
    [['--undo', '--plan', 'p.json'], { ...UNDO, ...day }],
    [
      ['--allow-night', '--before', INSTANT, '--plan-out', 'p.json'],
      { ...DRY, ...night },
    ],
    [
      ['--before', INSTANT, '--allow-night', '--plan-out', 'p.json'],
      { ...DRY, ...night },
    ],
    [['--apply', '--plan', 'p.json', '--allow-night'], { ...APPLY, ...night }],
    [['--undo', '--allow-night', '--plan', 'p.json'], { ...UNDO, ...night }],
  ])('reads %j', (argv, args) => {
    expect(parseArgs(argv)).toEqual(args);
  });

  it('names --allow-night in the usage', () => {
    expect(() => parseArgs([])).toThrow(/Usage: [\s\S]*--allow-night/);
  });

  it.each([
    [[]],
    [['--allow-night']],
    [['--apply', '--plan', 'p.json', '--allow-nights']],
    [['--apply', '--plan', 'p.json', '--allow-night=no']],
    [['--before', INSTANT]],
    [['--plan-out', 'p.json']],
    [['--apply']],
    [['--undo']],
    [['--apply', '--undo', '--plan', 'p.json']],
    [['--apply', '--plan', 'p.json', '--before', INSTANT]],
    [['--undo', '--plan', 'p.json', '--plan-out', 'q.json']],
    [['--before', INSTANT, '--plan-out', 'p.json', '--plan', 'q.json']],
    [['--apply', '--plan', 'p.json', '--all']],
    [['--apply', '--plan', 'p.json', 'extra']],
  ])('refuses %j with the usage', (argv) => {
    expect(() => parseArgs(argv)).toThrow(/Usage: npx tsx/);
  });

  it.each(['2026-12-31', '2026-12-31T22:00:00', 'yesterday', ''])(
    'refuses --before "%s", which names no instant',
    (before) => {
      expect(() =>
        parseArgs(['--before', before, '--plan-out', 'p.json']),
      ).toThrow(/--before must be an instant with its time zone/);
    },
  );
});

// ── The exit code and the CLI ───────────────────────────────

const DATABASE = 'ep-test-1.neon.tech/db';

const ZEROS = {
  'before 08-25': 0,
  'not a trading day': 0,
  'no bar yet': 0,
  'stale bar': 0,
  'fewer than 10 sessions': 0,
  'an average of 0': 0,
  "under 90% of today's bars": 0,
};

const DRY_RESULT: DryRunResult = {
  database: DATABASE,
  planFile: '/abs/plan.json',
  plan: {
    database: DATABASE,
    before: '2026-12-31T22:00:00.000Z',
    roots: { ES: [], NQ: [], ZN: [], RTY: [], CL: [], GC: [] },
  },
  roots: [
    {
      symbol: 'ES',
      read: 4,
      changed: 1,
      fromNull: 0,
      unchanged: 3,
      toNull: ZEROS,
      months: [],
      largest: [],
      baseSessions: [],
      rolls: [],
      wrongDates: { rows: 0, first: [] },
    },
  ],
  others: [],
  checked: 3,
};

const WRITTEN: WriteResult = {
  database: DATABASE,
  mode: 'apply',
  planned: 12,
  atTarget: 12,
  atSource: 0,
  neither: 0,
  named: [],
};

describe('exitCodeOfWrite', () => {
  it('is 0 only when every planned row holds its new value', () => {
    expect(exitCodeOfWrite(WRITTEN)).toBe(0);
    expect(exitCodeOfWrite({ ...WRITTEN, planned: 0, atTarget: 0 })).toBe(0);
    expect(exitCodeOfWrite({ ...WRITTEN, atTarget: 11, neither: 1 })).toBe(1);
    expect(exitCodeOfWrite({ ...WRITTEN, atTarget: 11, atSource: 1 })).toBe(1);
  });
});

describe('refill-futures-volume-ratio CLI', () => {
  const argv = process.argv;
  let log: MockInstance<typeof console.log>;
  let error: MockInstance<typeof console.error>;

  beforeEach(() => {
    config.mockReset();
    resolveEnvFile.mockReset().mockReturnValue('/made-up/.env.local');
    runs.runDryRun.mockReset().mockResolvedValue(DRY_RESULT);
    runs.runApply.mockReset().mockResolvedValue(WRITTEN);
    runs.runUndo.mockReset().mockResolvedValue({ ...WRITTEN, mode: 'undo' });
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    // A leftover exit code would end the vitest worker with it.
    process.exitCode = undefined;
    process.argv = argv;
    vi.restoreAllMocks();
  });

  async function runCli(...args: string[]): Promise<unknown> {
    vi.resetModules();
    process.exitCode = undefined;
    process.argv = ['node', 'refill-futures-volume-ratio.ts', ...args];
    await import('../refill-futures-volume-ratio.js');
    await vi.waitFor(() => expect(process.exitCode).not.toBeUndefined());
    const code = process.exitCode;
    process.exitCode = undefined;
    return code;
  }

  const printed = (spy: MockInstance<typeof console.log>): string =>
    spy.mock.calls.map((call) => String(call[0])).join('\n');

  it('is a dry run with --before and --plan-out: the database, then the report', async () => {
    const code = await runCli(
      '--before',
      '2026-12-31T22:00:00Z',
      '--plan-out',
      'plan.json',
    );

    expect(code).toBe(0);
    expect(runs.runDryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        before: '2026-12-31T22:00:00.000Z',
        planOut: 'plan.json',
        allowNight: false,
      }),
    );
    expect(runs.runApply).not.toHaveBeenCalled();
    expect(runs.runUndo).not.toHaveBeenCalled();
    expect(config).toHaveBeenCalledWith({
      path: '/made-up/.env.local',
      quiet: true,
    });
    const out = printed(log);
    expect(out.indexOf(`Database: ${DATABASE}`)).toBe(0);
    expect(out).toContain('ES: 4 rows read');
    expect(out).toContain('Plan file: /abs/plan.json');
  });

  it.each([
    ['--apply', 'runApply', 'runUndo'],
    ['--undo', 'runUndo', 'runApply'],
  ] as const)('%s writes that way only', async (flag, ran, other) => {
    expect(await runCli(flag, '--plan', 'plan.json')).toBe(0);

    expect(runs[ran]).toHaveBeenCalledWith('plan.json', false);
    expect(runs[other]).not.toHaveBeenCalled();
    expect(runs.runDryRun).not.toHaveBeenCalled();
  });

  it.each([
    ['--apply', 'runApply'],
    ['--undo', 'runUndo'],
  ] as const)('%s passes --allow-night on', async (flag, ran) => {
    expect(await runCli(flag, '--plan', 'plan.json', '--allow-night')).toBe(0);

    expect(runs[ran]).toHaveBeenCalledWith('plan.json', true);
  });

  it('passes --allow-night on to a dry run', async () => {
    await runCli(
      '--allow-night',
      '--before',
      '2026-12-31T22:00:00Z',
      '--plan-out',
      'plan.json',
    );

    expect(runs.runDryRun).toHaveBeenCalledWith(
      expect.objectContaining({ allowNight: true }),
    );
  });

  it('exits 1 when a planned row does not hold its new value', async () => {
    runs.runApply.mockResolvedValue({
      ...WRITTEN,
      atTarget: 11,
      neither: 1,
      named: ['id 7 (holds 2.0000)'],
    });

    expect(await runCli('--apply', '--plan', 'plan.json')).toBe(1);

    expect(printed(log)).toContain('id 7 (holds 2.0000)');
  });

  it('prints an error and exits 1', async () => {
    runs.runApply.mockRejectedValue(new Error('fetch failed'));

    expect(await runCli('--apply', '--plan', 'plan.json')).toBe(1);

    expect(printed(error)).toBe('fetch failed');
  });

  it('exits 1 on a bad argument, before any env file is read', async () => {
    expect(await runCli('--apply')).toBe(1);

    expect(printed(error)).toContain('Usage: npx tsx');
    expect(resolveEnvFile).not.toHaveBeenCalled();
    expect(runs.runApply).not.toHaveBeenCalled();
  });
});
