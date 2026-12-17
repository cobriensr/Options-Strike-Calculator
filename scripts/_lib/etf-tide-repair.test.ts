// @vitest-environment node

/**
 * The pure parts of the ETF tide repair (scripts/_lib/etf-tide-repair.ts): the
 * calendar, the expected key sets, the two input files, the clock guards, the
 * argument rules, the count by kind, the SQL builder's input checks and the
 * check's judgment of a set of stored rows. The SQL itself runs on pglite in
 * etf-tide-repair-pglite.test.ts; the thin CLI is in
 * etf-tide-repair-cli.test.ts. No test connects to a database.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  checkRows,
  dayCountsOf,
  deleteBlock,
  expectedKeySets,
  idDigest,
  nextTradingDay,
  parseArgs,
  USAGE,
  readProtectedDates,
  readShortfalls,
  refuseWindow,
  sessionKeys,
  tradingDays,
  type GroupRow,
  type StoredRow,
} from './etf-tide-repair.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'etf-tide-repair-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A JSON file in the temp folder; returns its path. */
function jsonFile(name: string, value: unknown): string {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(value));
  return file;
}

// ── The calendar ────────────────────────────────────────────────────────────

describe('sessionKeys', () => {
  it('is 78 END labels from 09:35 to 16:00 ET on a regular day, in UTC (EST)', () => {
    const keys = sessionKeys('2026-12-15');

    expect(keys).toHaveLength(78);
    expect(keys[0]).toBe('2026-12-15T14:35:00.000Z');
    expect(keys.at(-1)).toBe('2026-12-15T21:00:00.000Z');
    expect(new Set(keys).size).toBe(78);
  });

  it('follows daylight time: 13:35Z to 20:00Z in June', () => {
    const keys = sessionKeys('2026-06-10');

    expect(keys).toHaveLength(78);
    expect(keys[0]).toBe('2026-06-10T13:35:00.000Z');
    expect(keys.at(-1)).toBe('2026-06-10T20:00:00.000Z');
  });

  it('is 42 labels ending at 13:00 ET on the early close, 2026-11-27', () => {
    const keys = sessionKeys('2026-11-27');

    expect(keys).toHaveLength(42);
    expect(keys[0]).toBe('2026-11-27T14:35:00.000Z');
    expect(keys.at(-1)).toBe('2026-11-27T18:00:00.000Z');
  });

  it.each([
    ['a holiday (Thanksgiving)', '2026-11-26'],
    ['a Saturday', '2026-11-28'],
    ['a made-up date', '2026-02-30'],
  ])('is empty on %s', (_label, date) => {
    expect(sessionKeys(date)).toEqual([]);
  });
});

describe('nextTradingDay', () => {
  it.each([
    ['a weekday', '2026-11-04', '2026-11-05'],
    ['across a weekend and Presidents Day', '2026-02-13', '2026-02-17'],
    ['across Thanksgiving', '2026-11-25', '2026-11-27'],
    ['across Christmas and a weekend', '2026-12-24', '2026-12-28'],
  ])('%s: %s -> %s', (_label, date, next) => {
    expect(nextTradingDay(date)).toBe(next);
  });
});

describe('tradingDays', () => {
  it('lists the trading days of a range, both ends included, holidays out', () => {
    expect(tradingDays('2026-02-12', '2026-02-18')).toEqual([
      '2026-02-12',
      '2026-02-13',
      '2026-02-17',
      '2026-02-18',
    ]);
  });
});

// ── The expected key sets ───────────────────────────────────────────────────

describe('expectedKeySets', () => {
  const range = { since: '2026-02-11', until: '2026-02-18' };

  it('has both sources for every trading day, and none for a protected date', () => {
    const sets = expectedKeySets({
      ...range,
      protectedDates: ['2026-02-13'],
      shortfalls: {},
    });

    expect(Object.keys(sets)).toEqual([
      '2026-02-11',
      '2026-02-12',
      '2026-02-17',
      '2026-02-18',
    ]);
    expect(sets['2026-02-11']?.spy_etf_tide).toEqual(sessionKeys('2026-02-11'));
    expect(sets['2026-02-11']?.qqq_etf_tide).toHaveLength(78);
  });

  it('subtracts a day’s shortfalls from that source only', () => {
    const sets = expectedKeySets({
      ...range,
      protectedDates: [],
      shortfalls: {
        '2026-02-12': { qqq_etf_tide: ['2026-02-12T14:35:00.000Z'] },
        '2026-02-11': { spy_etf_tide: ['2026-02-11T14:40:00.000Z'] },
      },
    });

    expect(sets['2026-02-12']?.qqq_etf_tide).toHaveLength(77);
    expect(sets['2026-02-12']?.qqq_etf_tide).not.toContain(
      '2026-02-12T14:35:00.000Z',
    );
    expect(sets['2026-02-12']?.spy_etf_tide).toHaveLength(78);
    expect(sets['2026-02-11']?.spy_etf_tide).toHaveLength(77);
    expect(sets['2026-02-11']?.spy_etf_tide).not.toContain(
      '2026-02-11T14:40:00.000Z',
    );
    expect(sets['2026-02-11']?.qqq_etf_tide).toHaveLength(78);
  });

  it('throws on a shortfall that is not a bucket of that day, so a typo cannot hide a missing key', () => {
    expect(() =>
      expectedKeySets({
        ...range,
        protectedDates: [],
        shortfalls: {
          '2026-02-12': { spy_etf_tide: ['2026-02-12T14:36:00.000Z'] },
        },
      }),
    ).toThrow(
      /Shortfall 2026-02-12 spy_etf_tide 2026-02-12T14:36:00.000Z is not an END label/,
    );
    expect(() =>
      expectedKeySets({
        ...range,
        protectedDates: [],
        shortfalls: {
          '2026-02-14': { spy_etf_tide: ['2026-02-14T14:35:00.000Z'] },
        },
      }),
    ).toThrow(/2026-02-14 spy_etf_tide/);
  });

  it.each([
    ['the day before the first day', '2026-02-10', [] as string[]],
    ['the day after until', '2026-02-19', [] as string[]],
    ['a protected day outside the range', '2026-02-19', ['2026-02-19']],
  ])(
    'throws on a shortfall dated %s, even with a real END label',
    (_label, date, protectedDates) => {
      // 14:35Z is 09:35 ET, the first END label of any winter session.
      const shortfalls = {
        [date]: { spy_etf_tide: [`${date}T14:35:00.000Z`] },
      };

      expect(() =>
        expectedKeySets({ ...range, protectedDates, shortfalls }),
      ).toThrow(
        new RegExp(
          `Shortfalls name ${date}, outside the plan's days 2026-02-11 to 2026-02-18`,
        ),
      );
    },
  );

  it('ignores the shortfalls of a protected date: it has no expected set', () => {
    const sets = expectedKeySets({
      ...range,
      protectedDates: ['2026-02-12'],
      shortfalls: {
        '2026-02-12': { spy_etf_tide: ['2026-02-12T14:36:00.000Z'] },
      },
    });

    expect(sets['2026-02-12']).toBeUndefined();
  });
});

// ── The input files ─────────────────────────────────────────────────────────

describe('readProtectedDates', () => {
  it('takes the dates, ignores source and reasons, and collapses repeats (protection is per date)', () => {
    const file = jsonFile('p.json', [
      { date: '2026-04-06', source: 'spy_etf_tide', reasons: ['uwEmpty'] },
      { date: '2026-04-02', source: 'spy_etf_tide', reasons: ['uwError'] },
      { date: '2026-04-06', source: 'qqq_etf_tide', reasons: ['uwEmpty'] },
      { date: '2026-11-30' },
    ]);

    expect(readProtectedDates(file)).toEqual([
      '2026-04-02',
      '2026-04-06',
      '2026-11-30',
    ]);
  });

  it('accepts an empty list', () => {
    expect(readProtectedDates(jsonFile('p.json', []))).toEqual([]);
  });

  it.each([
    [
      'a date that is not a trading day',
      [{ date: '2026-04-04' }],
      /2026-04-04 is not a trading day/,
    ],
    [
      'an entry with no date',
      [{ source: 'spy_etf_tide' }],
      /not a protected-days file/,
    ],
    [
      'an object instead of an array',
      { date: '2026-04-02' },
      /not a protected-days file/,
    ],
    ['a malformed date', [{ date: '04/02/2026' }], /not a protected-days file/],
  ])('rejects %s, naming the file', (_label, content, message) => {
    const file = jsonFile('p.json', content);

    expect(() => readProtectedDates(file)).toThrow(message);
    expect(() => readProtectedDates(file)).toThrow(file);
  });

  it('rejects a file that is not JSON, naming it', () => {
    const file = join(dir, 'p.json');
    writeFileSync(file, '[{ "date": ');

    expect(() => readProtectedDates(file)).toThrow(/not a protected-days file/);
  });
});

describe('readShortfalls', () => {
  it('reads date, then source, then END labels, and writes each label as toISOString()', () => {
    const file = jsonFile('s.json', {
      '2026-04-06': {
        qqq_etf_tide: ['2026-04-06T13:35:00Z', '2026-04-06T13:35:00.000Z'],
      },
    });

    expect(readShortfalls(file)).toEqual({
      '2026-04-06': { qqq_etf_tide: ['2026-04-06T13:35:00.000Z'] },
    });
  });

  it('accepts an empty object', () => {
    expect(readShortfalls(jsonFile('s.json', {}))).toEqual({});
  });

  it.each([
    [
      'an unknown source',
      { '2026-04-06': { zero_dte_index: [] } },
      /not a shortfalls file/,
    ],
    [
      'a malformed date key',
      { april: { spy_etf_tide: [] } },
      /not a shortfalls file/,
    ],
    [
      'a list that is not an array',
      { '2026-04-06': { spy_etf_tide: 'x' } },
      /not a shortfalls file/,
    ],
    [
      'a label that is not a timestamp',
      { '2026-04-06': { spy_etf_tide: ['soon'] } },
      /"soon" is not a timestamp/,
    ],
  ])('rejects %s, naming the file', (_label, content, message) => {
    const file = jsonFile('s.json', content);

    expect(() => readShortfalls(file)).toThrow(message);
    expect(() => readShortfalls(file)).toThrow(file);
  });
});

// ── The clock ───────────────────────────────────────────────────────────────

describe('refuseWindow', () => {
  // 2026-12-16 is a Wednesday, CST (UTC-6); 2026-06-10 a Wednesday, CDT (UTC-5).
  it.each([
    ['08:14 CT Wednesday', '2026-12-16T14:14:00Z', false],
    ['08:15 CT Wednesday', '2026-12-16T14:15:00Z', true],
    ['15:29 CT Wednesday', '2026-12-16T21:29:00Z', true],
    ['15:30 CT Wednesday', '2026-12-16T21:30:00Z', false],
    ['10:00 CDT Wednesday', '2026-06-10T15:00:00Z', true],
    ['10:00 CT Saturday', '2026-12-19T16:00:00Z', false],
    ['10:00 CT Sunday', '2026-12-20T16:00:00Z', false],
  ])('market hours: %s -> %s', (_label, instant, inside) => {
    const at = new Date(instant);

    if (inside) {
      expect(() => refuseWindow(at, true)).toThrow(
        /08:15–15:30 CT on a weekday/,
      );
    } else {
      expect(() => refuseWindow(at, true)).not.toThrow();
    }
  });

  it('refuses the crons’ hours with and without --allow-night', () => {
    const tenCt = new Date('2026-12-16T16:00:00Z');

    expect(() => refuseWindow(tenCt, false)).toThrow(
      /08:15–15:30 CT on a weekday/,
    );
    expect(() => refuseWindow(tenCt, true)).toThrow(
      /08:15–15:30 CT on a weekday/,
    );
  });

  it.each([
    ['17:59 CT', '2026-12-16T23:59:00Z', false],
    ['18:00 CT', '2026-12-17T00:00:00Z', true],
    ['04:59 CT', '2026-12-16T10:59:00Z', true],
    ['05:00 CT', '2026-12-16T11:00:00Z', false],
  ])(
    'overnight: %s refused is %s, and --allow-night lifts it',
    (_label, instant, refused) => {
      const at = new Date(instant);

      if (refused) {
        expect(() => refuseWindow(at, false)).toThrow(
          /18:00 and 05:00 CT.*--allow-night/,
        );
      } else {
        expect(() => refuseWindow(at, false)).not.toThrow();
      }
      expect(() => refuseWindow(at, true)).not.toThrow();
    },
  );
});

// ── The arguments ───────────────────────────────────────────────────────────

describe('parseArgs', () => {
  const dry = [
    '--protected',
    'p.json',
    '--shortfalls',
    's.json',
    '--plan-out',
    'plan.json',
  ];

  it('reads each of the four modes with its flags', () => {
    expect(
      parseArgs([...dry, '--until', '2026-12-15', '--allow-night']),
    ).toMatchObject({
      protectedFile: 'p.json',
      shortfallsFile: 's.json',
      planOut: 'plan.json',
      until: '2026-12-15',
      allowNight: true,
      apply: false,
    });
    expect(
      parseArgs(['--apply', '--plan', 'plan.json', '--backup-out', 'b.json']),
    ).toMatchObject({
      apply: true,
      planFile: 'plan.json',
      backupOut: 'b.json',
    });
    expect(parseArgs(['--undo-file', 'b.json'])).toMatchObject({
      undoFile: 'b.json',
      apply: false,
    });
    expect(parseArgs(['--undo-file', 'b.json', '--apply'])).toMatchObject({
      apply: true,
    });
    expect(
      parseArgs(['--check', '--plan', 'plan.json', '--backup', 'b.json']),
    ).toMatchObject({
      check: true,
      planFile: 'plan.json',
      backupFile: 'b.json',
    });
    expect(parseArgs(['--help']).help).toBe(true);
  });

  it.each([
    [['--bogus'], /unknown argument --bogus/],
    [['--protected'], /--protected needs a value/],
    [['--protected', '--plan-out', 'x'], /--protected needs a value/],
    [['--until', '2026-13-01'], /--until must be a real date/],
    [
      ['--protected', 'p.json', '--shortfalls', 's.json'],
      /dry-run needs --plan-out/,
    ],
    [
      ['--shortfalls', 's.json', '--plan-out', 'x'],
      /dry-run needs --protected/,
    ],
    [[...dry, '--plan', 'plan.json'], /--plan does not go with dry-run/],
    [['--apply', '--plan', 'plan.json'], /apply needs --backup-out/],
    [['--apply', '--backup-out', 'b.json'], /apply needs --plan/],
    [
      ['--apply', '--plan', 'p', '--backup-out', 'b', '--protected', 'x'],
      /--protected does not go with apply/,
    ],
    [
      ['--undo-file', 'b.json', '--plan', 'plan.json'],
      /--plan does not go with undo/,
    ],
    [['--check', '--plan', 'plan.json'], /check needs --backup/],
    [['--check', '--backup', 'b.json'], /check needs --plan/],
    [
      ['--check', '--plan', 'p', '--backup', 'b', '--apply'],
      /--apply does not go with check/,
    ],
    [
      ['--check', '--undo-file', 'b.json'],
      /--check and --undo-file contradict each other/,
    ],
    [[], /dry-run needs --protected/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });
});

describe('USAGE', () => {
  it('says what the tool never does and documents --allow-night as the owner-approved overnight run', () => {
    expect(USAGE).toContain('calls UW and never refills');
    expect(USAGE).toMatch(
      /--allow-night\s+run 18:00-05:00 CT too\. For an owner-approved overnight run/,
    );
    expect(USAGE).toContain('refuses 08:15-15:30 CT on a');
  });
});

// ── The delete's SQL ────────────────────────────────────────────────────────

describe('deleteBlock', () => {
  const lists = {
    protectedDates: ['2026-02-12'],
    nextDays: [{ date: '2026-02-12', next: '2026-02-13' }],
  };

  it('is a DO block that raises, with its own text each, unless the count and the id digest are the backup’s', () => {
    const text = deleteBlock(lists, ['100', '9', '10']);

    expect(text).toContain('RETURNING id');
    expect(text).toContain('IF n <> 3 THEN');
    expect(text).toContain('expected 3 rows, deleted %, rolled back');
    expect(text).toContain("IF h <> '8425d9d6f54cf665f2a19b92f9484e8e' THEN");
    expect(text).toContain('the deleted rows are not the backed-up rows');
    expect(text).toContain(
      "md5(coalesce(string_agg(id::text, ',' ORDER BY id), ''))",
    );
    expect(text).toContain("ARRAY['2026-02-12']::date[]");
    expect(text).toContain("ARRAY['2026-02-13']::date[]");
    expect(text).toContain("DATE '2026-11-06'");
  });

  it('writes an empty list as a typed empty array, and an empty id list as md5 of the empty string', () => {
    const text = deleteBlock({ protectedDates: [], nextDays: [] }, []);

    expect(text).toContain('ARRAY[]::date[]');
    expect(text).toContain('IF n <> 0 THEN');
    expect(text).toContain("IF h <> 'd41d8cd98f00b204e9800998ecf8427e' THEN");
  });

  it('digests the ids in numeric order, whatever order they come in', () => {
    expect(idDigest(['100', '9', '10'])).toBe(
      '8425d9d6f54cf665f2a19b92f9484e8e',
    );
    expect(idDigest(['9', '10', '100'])).toBe(
      '8425d9d6f54cf665f2a19b92f9484e8e',
    );
    expect(idDigest([])).toBe('d41d8cd98f00b204e9800998ecf8427e');
  });

  it.each([
    [
      'a date that is not a date',
      { protectedDates: ["x'); DROP TABLE flow_data; --"], nextDays: [] },
      ['1'],
      /not a date for SQL/,
    ],
    [
      'an id that is not a number',
      { protectedDates: [], nextDays: [] },
      ["1'); DROP TABLE flow_data; --"],
      /not a row id for SQL/,
    ],
    [
      'a negative id',
      { protectedDates: [], nextDays: [] },
      ['-1'],
      /not a row id for SQL/,
    ],
  ])('refuses %s before any SQL is built', (_label, input, ids, message) => {
    expect(() => deleteBlock(input, ids)).toThrow(message);
  });
});

// ── The count by kind ───────────────────────────────────────────────────────

describe('dayCountsOf', () => {
  const group = (
    d: string,
    same_day: boolean,
    zero: boolean,
    doomed: boolean,
    n: number,
  ): GroupRow => ({ d, same_day, zero, doomed, n });

  it('splits a date into same-day / wrong-day and zero / real, and keeps the rows kept apart', () => {
    const days = dayCountsOf([
      group('2026-04-02', true, false, true, 3),
      group('2026-04-02', true, true, true, 5),
      group('2026-04-02', false, false, true, 7),
      group('2026-04-02', false, true, true, 11),
      group('2026-04-03', true, false, false, 13),
      group('2026-04-03', false, false, false, 17),
      group('2026-04-03', true, true, true, 19),
    ]);

    expect(days).toEqual([
      {
        date: '2026-04-02',
        sameDayReal: 3,
        sameDayZero: 5,
        wrongDayReal: 7,
        wrongDayZero: 11,
        kept: 0,
      },
      {
        date: '2026-04-03',
        sameDayReal: 0,
        sameDayZero: 19,
        wrongDayReal: 0,
        wrongDayZero: 0,
        kept: 30,
      },
    ]);
  });
});

// ── The check's judgment ────────────────────────────────────────────────────

describe('checkRows', () => {
  const KEYS = [
    '2026-03-02T14:35:00.000Z',
    '2026-03-02T14:40:00.000Z',
    '2026-03-02T14:45:00.000Z',
  ];
  const plan = {
    cutoff: '2026-11-06' as const,
    protectedDates: ['2026-02-12'],
    nextDays: [{ date: '2026-02-12', next: '2026-02-13' }],
    expected: {
      '2026-03-02': { spy_etf_tide: KEYS, qqq_etf_tide: KEYS },
      '2026-02-13': {
        spy_etf_tide: ['2026-02-13T14:35:00.000Z'],
        qqq_etf_tide: ['2026-02-13T14:35:00.000Z'],
      },
    },
  };
  const row = (over: Partial<StoredRow>): StoredRow => ({
    date: '2026-03-02',
    source: 'spy_etf_tide',
    ts: KEYS[0] ?? '',
    zero: false,
    etDate: '2026-03-02',
    old: false,
    ...over,
  });
  /** A clean table: every expected key stored once, for both sources. */
  const clean = (): StoredRow[] =>
    (['spy_etf_tide', 'qqq_etf_tide'] as const).flatMap((source) => [
      ...KEYS.map((ts) => row({ source, ts })),
      row({
        source,
        date: '2026-02-13',
        ts: '2026-02-13T14:35:00.000Z',
        etDate: '2026-02-13',
      }),
    ]);

  it('passes a clean table', () => {
    expect(checkRows(plan, clean())).toEqual([]);
  });

  it('exempts the protected rows: the protected date, and the next day’s copy of it, whatever they hold', () => {
    const kept: StoredRow[] = [
      row({
        date: '2026-02-12',
        etDate: '2026-02-12',
        zero: true,
        old: true,
        ts: '2026-02-12T14:30:00.000Z',
      }),
      row({
        date: '2026-02-13',
        etDate: '2026-02-12',
        zero: true,
        old: true,
        ts: '2026-02-12T14:30:00.000Z',
      }),
    ];

    expect(checkRows(plan, [...clean(), ...kept])).toEqual([]);
  });

  it('names a missing key', () => {
    const rows = clean().filter(
      (r) => !(r.source === 'qqq_etf_tide' && r.ts === KEYS[1]),
    );

    expect(checkRows(plan, rows)).toEqual([
      `2026-03-02 qqq_etf_tide: missing 1 of 3 keys: ${KEYS[1]}`,
    ]);
  });

  it('names an extra key, and a row on a day with no expected set', () => {
    const rows = [
      ...clean(),
      row({ ts: '2026-03-02T14:30:00.000Z' }),
      row({
        date: '2026-03-07',
        etDate: '2026-03-07',
        ts: '2026-03-07T14:35:00.000Z',
      }),
    ];

    expect(checkRows(plan, rows)).toEqual([
      '2026-03-02 spy_etf_tide: 1 keys that are not expected: 2026-03-02T14:30:00.000Z',
      '2026-03-07 spy_etf_tide: 1 keys that are not expected: 2026-03-07T14:35:00.000Z',
    ]);
  });

  it('names an all-zero row, a wrong-day row and a row from before the apply', () => {
    const rows = clean().map((r) => {
      if (r.source !== 'spy_etf_tide') return r;
      if (r.ts === KEYS[0]) return { ...r, zero: true };
      if (r.ts === KEYS[1]) return { ...r, etDate: '2026-03-01' };
      if (r.ts === KEYS[2]) return { ...r, old: true };
      return r;
    });

    expect(checkRows(plan, rows)).toEqual([
      `2026-03-02 spy_etf_tide: 1 all-zero rows: ${KEYS[0]}`,
      `2026-03-02 spy_etf_tide: 1 wrong-day rows, timestamped on another ET date: ${KEYS[1]} (ET 2026-03-01)`,
      `2026-03-02 spy_etf_tide: 1 rows created before the apply time, so not refilled: ${KEYS[2]}`,
    ]);
  });

  it('judges a row’s age only in the delete’s range: an old row dated after 2026-11-06 is the live cron’s', () => {
    const key = '2026-11-09T14:35:00.000Z';
    const live = {
      ...plan,
      protectedDates: [],
      nextDays: [],
      expected: { '2026-11-09': { spy_etf_tide: [key], qqq_etf_tide: [] } },
    };

    expect(
      checkRows(live, [
        row({ date: '2026-11-09', etDate: '2026-11-09', ts: key, old: true }),
      ]),
    ).toEqual([]);
  });

  it('lists at most six keys and counts the rest', () => {
    const rows = Array.from({ length: 8 }, (_, i) =>
      row({ ts: `2026-03-02T15:${String(10 + i)}:00.000Z` }),
    );
    const failures = checkRows(plan, rows);

    expect(failures).toContain(
      `2026-03-02 spy_etf_tide: missing 3 of 3 keys: ${KEYS.join(', ')}`,
    );
    expect(failures.find((f) => f.includes('not expected'))).toMatch(
      /8 keys that are not expected: (\S+, ){6}and 2 more/,
    );
  });
});
