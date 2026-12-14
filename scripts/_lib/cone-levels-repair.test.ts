// @vitest-environment node

/**
 * The pure part of the cone_levels repair (scripts/repair-cone-levels.ts ->
 * ./cone-levels-repair.ts): what each stored row becomes, how it is rounded,
 * which rows are stale, the comparison with a reviewed plan, the arguments and
 * the report. The SQL runs in cone-levels-repair-pglite.test.ts.
 *
 * The rows are real ones from the audit: 2026-11-27 (K 7265, C 24.90, P 25.75,
 * stored half-width 7239.25 to 7289.90) and the stale-mark day 2026-10-19 (C
 * 10.70, P 55.50 at K 7705 with spot 7705.52, 45.32 pts off parity).
 */

import { describe, expect, it } from 'vitest';

import {
  comparePlan,
  deletesOf,
  exitCodeOf,
  formatApplyReport,
  formatReport,
  formatUndoReport,
  listLine,
  parseArgs,
  planRepair,
  staleDatesOf,
  updatesOf,
  USAGE,
  type ConeRowText,
  type EventRowText,
  type RepairPlan,
  type RunResult,
  type UndoResult,
} from './cone-levels-repair.js';
import { exitCodeOfUndo } from './repair-files.js';

// ── Fixtures ────────────────────────────────────────────────────────────────

/** A stored row, as the old cron wrote it unless `over` says otherwise. */
function row(over: Partial<ConeRowText> = {}): ConeRowText {
  return {
    date: '2026-11-27',
    calc_time: '2026-11-27 14:32:21.123456+00',
    spot_at_calc: '7264.40',
    atm_strike: '7265',
    call_premium: '24.9000',
    put_premium: '25.7500',
    // The old formula: K + C, K - P, and the width between them.
    cone_upper: '7289.90',
    cone_lower: '7239.25',
    cone_width: '50.65',
    asymmetry_pts: '0.85',
    inserted_at: '2026-11-27 14:32:22.000001+00',
    ...over,
  };
}

/** The 2026-10-19 stale-mark day. */
const STALE = row({
  date: '2026-10-19',
  spot_at_calc: '7705.52',
  atm_strike: '7705',
  call_premium: '10.7000',
  put_premium: '55.5000',
  cone_upper: '7715.70',
  cone_lower: '7649.50',
  cone_width: '66.20',
  asymmetry_pts: '44.80',
});

function event(over: Partial<EventRowText> = {}): EventRowText {
  return {
    id: '41',
    date: '2026-10-19',
    direction: 'upper',
    breach_time: '2026-10-19 15:01:00+00',
    spot_at_breach: '7720.10',
    cone_bound_at_breach: '7715.70',
    pts_past_bound: '4.40',
    inserted_at: '2026-10-19 15:01:05+00',
    ...over,
  };
}

const only = (plan: RepairPlan) => {
  const [d] = plan.dates;
  if (d == null) throw new Error('the plan has no date');
  return d;
};

// ── What a row becomes ──────────────────────────────────────────────────────

describe('planRepair', () => {
  it('turns the 2026-11-27 half-width cone into K +/- (C + P): 7214.35 to 7315.65, width 101.30', () => {
    const d = only(planRepair([row()], 'skip'));

    expect(d.status).toBe('change');
    expect(d.before).toEqual({
      cone_upper: '7289.90',
      cone_lower: '7239.25',
      cone_width: '50.65',
    });
    expect(d.after).toEqual({
      cone_upper: '7315.65',
      cone_lower: '7214.35',
      cone_width: '101.30',
    });
    // |(24.90 - 25.75) - (7264.40 - 7265)| = |-0.85 + 0.60|
    expect(d.parityErrPts).toBe(0.25);
    expect(d.inputs).toEqual({
      atm_strike: '7265',
      call_premium: '24.9000',
      put_premium: '25.7500',
      spot_at_calc: '7264.40',
    });
  });

  it('leaves a row that already holds the full-width values alone: a second apply writes nothing', () => {
    const fixed = row({
      cone_upper: '7315.65',
      cone_lower: '7214.35',
      cone_width: '101.30',
    });

    const plan = planRepair([fixed], 'skip');

    expect(only(plan).status).toBe('right');
    expect(updatesOf(plan)).toEqual([]);
    // Planning what the first plan wrote gives a plan with nothing to write.
    const again = planRepair(
      [{ ...row(), ...only(planRepair([row()], 'skip')).after }],
      'skip',
    );
    expect(only(again).status).toBe('right');
  });

  it('never moves the inputs or the asymmetry: only the three bounds are planned', () => {
    const [update] = updatesOf(planRepair([row()], 'skip'));

    expect(Object.keys(update?.after ?? {})).toEqual([
      'cone_upper',
      'cone_lower',
      'cone_width',
    ]);
    expect(Object.keys(update ?? {})).toEqual([
      'date',
      'inputs',
      'before',
      'after',
    ]);
  });

  it('rounds half away from zero on the decimal text, not on the binary value', () => {
    // Straddle 20.005: the upper bound is 5820.005 and the lower 5779.995. Both
    // sit on a tie, and a binary rounding takes either side of it.
    const d = only(
      planRepair(
        [
          row({
            atm_strike: '5800',
            spot_at_calc: '5800.00',
            call_premium: '10.0025',
            put_premium: '10.0025',
            cone_upper: '5810.00',
            cone_lower: '5790.00',
            cone_width: '20.00',
          }),
        ],
        'skip',
      ),
    );

    expect(d.after).toEqual({
      cone_upper: '5820.01',
      cone_lower: '5780.00',
      cone_width: '40.01',
    });
  });

  it('rounds the tie as the cron does above SPX 8192, where float rounding of 8520.005 gives 8520.00: K 8500, C = P = 10.0025', () => {
    // compute-cone's test pins the same three values from the same inputs.
    const d = only(
      planRepair(
        [
          row({
            atm_strike: '8500',
            spot_at_calc: '8500.00',
            call_premium: '10.0025',
            put_premium: '10.0025',
            cone_upper: '8510.00',
            cone_lower: '8490.00',
            cone_width: '20.00',
          }),
        ],
        'skip',
      ),
    );

    expect(d.after).toEqual({
      cone_upper: '8520.01',
      cone_lower: '8480.00',
      cone_width: '40.01',
    });
  });

  it('is exact where float arithmetic blurs: 7265 + 50.65 is 7315.65, not 7315.650000000001', () => {
    expect(only(planRepair([row()], 'skip')).after.cone_upper).toBe('7315.65');
  });

  it('plans a stored NaN bound as a change: it equals no planned value', () => {
    const d = only(planRepair([row({ cone_upper: 'NaN' })], 'skip'));

    expect(d.status).toBe('change');
    expect(d.before.cone_upper).toBe('NaN');
    expect(d.after.cone_upper).toBe('7315.65');
  });

  describe('the parity line', () => {
    const at = (callPremium: string) =>
      only(
        planRepair(
          [
            row({
              atm_strike: '5800',
              spot_at_calc: '5800.00',
              call_premium: callPremium,
              put_premium: '10.0000',
            }),
          ],
          'skip',
        ),
      );

    it('passes an error of exactly 10 pts', () => {
      const d = at('20.0000');
      expect(d.parityErrPts).toBe(10);
      expect(d.status).toBe('change');
    });

    it('fails an error of 10.01', () => {
      const d = at('20.0100');
      expect(d.parityErrPts).toBe(10.01);
      expect(d.status).toBe('stale');
    });
  });
});

// ── The stale rows ──────────────────────────────────────────────────────────

describe('a stale row (the marks break put-call parity)', () => {
  it('is found by its parity error, 45.32 for 2026-10-19', () => {
    const d = only(planRepair([STALE], 'skip'));

    expect(d.status).toBe('stale');
    expect(d.parityErrPts).toBe(45.32);
    // Nothing is computed for it: the stored bounds stay as they are.
    expect(d.after).toEqual(d.before);
    expect(staleDatesOf([row(), STALE])).toEqual(['2026-10-19']);
  });

  it('is left alone and listed under --stale=skip: no update, no delete', () => {
    const plan = planRepair(
      [STALE],
      'skip',
      new Map([['2026-10-19', [event()]]]),
    );

    expect(updatesOf(plan)).toEqual([]);
    expect(deletesOf(plan)).toEqual([]);
    // Its events are not even carried: skip reads none.
    expect(only(plan).events).toEqual([]);
  });

  it('is deleted with its date’s breach events under --stale=delete', () => {
    const events = [event(), event({ id: '42', direction: 'lower' })];

    const plan = planRepair(
      [row(), STALE],
      'delete',
      new Map([['2026-10-19', events]]),
    );

    expect(updatesOf(plan).map((u) => u.date)).toEqual(['2026-11-27']);
    expect(deletesOf(plan)).toEqual([
      { row: STALE, parityErrPts: 45.32, events },
    ]);
  });

  it('does not take a row that passes parity for one, whatever events it has', () => {
    const plan = planRepair(
      [row()],
      'delete',
      new Map([['2026-11-27', [event({ date: '2026-11-27' })]]]),
    );

    expect(deletesOf(plan)).toEqual([]);
    expect(only(plan).events).toEqual([]);
  });
});

// ── Values it refuses ───────────────────────────────────────────────────────

describe('a value it cannot use', () => {
  it.each([
    ['call_premium', { call_premium: 'abc' }],
    ['put_premium', { put_premium: '' }],
    ['atm_strike', { atm_strike: 'NaN' }],
    ['spot_at_calc', { spot_at_calc: 'Infinity' }],
  ])(
    'stops the run, naming the date and %s, when it is not a number',
    (name, over) => {
      expect(() => planRepair([row(over)], 'skip')).toThrow(RangeError);
      expect(() => planRepair([row(over)], 'skip')).toThrow(
        new RegExp(
          `2026-11-27: ${name} .* is not a number\\. Nothing was written`,
        ),
      );
      expect(() => staleDatesOf([row(over)])).toThrow(RangeError);
    },
  );

  it('stops the run, naming the date and the column, when a bound does not fit', () => {
    // 999999999 + 50.65 does not fit NUMERIC(10,2), which holds below 10^8.
    expect(() =>
      planRepair(
        [row({ atm_strike: '999999999', spot_at_calc: '999999999.00' })],
        'skip',
      ),
    ).toThrow(
      /2026-11-27: cone_upper: .* does not fit NUMERIC\(10,2\)\. Nothing was written/,
    );
  });

  it('stops when the width does not fit its narrower column', () => {
    // A straddle of 600000 gives a width of 1.2 million: NUMERIC(8,2) holds below 10^6.
    expect(() =>
      planRepair(
        [
          row({
            atm_strike: '1000000',
            spot_at_calc: '1000000.00',
            call_premium: '600000.0000',
            put_premium: '600000.0000',
          }),
        ],
        'skip',
      ),
    ).toThrow(
      /cone_width: 2400000 does not fit NUMERIC\(8,2\)|cone_upper: .* does not fit/,
    );
  });
});

// ── The comparison with a reviewed plan ─────────────────────────────────────

describe('comparePlan', () => {
  const fileOf = (plan: RepairPlan) => ({
    updates: updatesOf(plan),
    deletes: deletesOf(plan),
  });
  const events = [event(), event({ id: '42', direction: 'lower' })];
  const stored = [row(), STALE];
  const events1 = new Map([['2026-10-19', events]]);
  const reviewed = () => planRepair(stored, 'delete', events1);

  it('finds nothing when the fresh plan is the file’s', () => {
    expect(comparePlan(fileOf(reviewed()), reviewed())).toEqual([]);
  });

  it('names a date the fresh plan writes and the file never listed', () => {
    const file = { updates: [], deletes: deletesOf(reviewed()) };

    expect(comparePlan(file, reviewed())).toEqual([
      '2026-11-27 is planned now and is not in the file',
    ]);
  });

  it('names new values that differ from the file’s', () => {
    const file = fileOf(reviewed());
    const [u] = file.updates;
    if (u == null) throw new Error('no update');
    u.after = { ...u.after, cone_upper: '9999.99' };

    expect(comparePlan(file, reviewed())).toEqual([
      "2026-11-27: the new values differ from the file's (cone_upper 9999.99 then, 7315.65 now)",
    ]);
  });

  it('names stored values that changed since the dry run', () => {
    const file = fileOf(reviewed());
    const moved = planRepair(
      [row({ cone_upper: '7300.00' }), STALE],
      'delete',
      events1,
    );

    expect(comparePlan(file, moved)).toEqual([
      '2026-11-27: the stored values changed since the dry run (cone_upper 7289.90 then, 7300.00 now)',
    ]);
  });

  it('names inputs that changed since the dry run, even with the same new values', () => {
    const file = fileOf(reviewed());
    const moved = planRepair(
      [row({ spot_at_calc: '7264.50' }), STALE],
      'delete',
      events1,
    );

    expect(comparePlan(file, moved)).toEqual([
      '2026-11-27: the premiums, strike or spot it is computed from changed since the dry run',
    ]);
  });

  it('accepts a listed date that already holds the file’s new values: a second apply', () => {
    const file = fileOf(reviewed());
    const after = planRepair(
      [{ ...row(), ...only(planRepair([row()], 'skip')).after }, STALE],
      'delete',
      events1,
    );

    expect(comparePlan(file, after)).toEqual([]);
  });

  it('refuses a listed date that no longer holds the file’s values and is not planned', () => {
    const file = fileOf(reviewed());
    // Its marks went stale since the dry run.
    const moved = planRepair(
      [row({ call_premium: '60.0000' }), STALE],
      'delete',
      events1,
    );

    expect(comparePlan(file, moved)).toEqual([
      '2026-11-27 is in the file and is no longer planned (it holds other values than the file writes)',
      '2026-11-27 is a stale row now and is not in the file',
    ]);
  });

  it('names a listed date the read no longer returns, unless it was deleted', () => {
    const file = fileOf(reviewed());

    // 2026-11-27 is gone from the read: named. 2026-10-19 (a delete) is gone too: fine.
    expect(comparePlan(file, planRepair([], 'delete'))).toEqual([
      '2026-11-27 is in the file and is no longer planned (it is no longer read)',
    ]);
  });

  it('names a stale row that is not in the file, a stale row that changed, and changed events', () => {
    const empty = { updates: updatesOf(reviewed()), deletes: [] };
    expect(comparePlan(empty, reviewed())).toEqual([
      '2026-10-19 is a stale row now and is not in the file',
    ]);

    const file = fileOf(reviewed());
    const changed = planRepair(
      [row(), { ...STALE, asymmetry_pts: '1.00' }],
      'delete',
      events1,
    );
    expect(comparePlan(file, changed)).toEqual([
      '2026-10-19: the stale row changed since the dry run',
    ]);

    const newEvent = planRepair(
      stored,
      'delete',
      new Map([['2026-10-19', [...events, event({ id: '43' })]]]),
    );
    expect(comparePlan(file, newEvent)).toEqual([
      '2026-10-19: its breach events changed since the dry run',
    ]);
  });

  it('refuses a deleted row whose marks pass parity now', () => {
    const file = fileOf(reviewed());
    const fixed = planRepair(
      [row(), row({ date: '2026-10-19' })],
      'delete',
      events1,
    );

    expect(comparePlan(file, fixed)).toEqual([
      '2026-10-19 is planned now and is not in the file',
      '2026-10-19 is a stale row in the file and is no longer one (its marks pass parity now)',
    ]);
  });
});

// ── Arguments ───────────────────────────────────────────────────────────────

describe('parseArgs', () => {
  it('is a dry run of every date that skips stale rows with no arguments', () => {
    expect(parseArgs([])).toMatchObject({
      apply: false,
      all: false,
      date: null,
      since: null,
      until: null,
      stale: 'skip',
      staleGiven: false,
      planFile: null,
      undoFile: null,
      backupDir: 'docs/tmp/cone-levels-repair',
      envFile: null,
      help: false,
    });
  });

  it.each([
    [['--stale=delete'], 'delete'],
    [['--stale', 'delete'], 'delete'],
    [['--stale=skip'], 'skip'],
    [['--stale', 'skip'], 'skip'],
  ])('reads %j as --stale %s', (argv, mode) => {
    expect(parseArgs(argv)).toMatchObject({ stale: mode, staleGiven: true });
  });

  it.each([
    [['--stale=drop'], /--stale must be skip or delete \(got "drop"\)/],
    [['--stale'], /--stale must be skip or delete \(got ""\)/],
    [['--stale='], /--stale must be skip or delete \(got ""\)/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('reads the scope, the plan, the backup directory and the env file', () => {
    expect(
      parseArgs([
        '--since',
        '2026-11-01',
        '--until',
        '2026-11-30',
        '--backup-dir',
        'out',
        '--env-file',
        'other/.env.local',
      ]),
    ).toMatchObject({
      since: '2026-11-01',
      until: '2026-11-30',
      backupDir: 'out',
      envFile: 'other/.env.local',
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
    [['--date'], /--date needs a value/],
    [['--plan'], /--plan needs a value/],
    [['--plan', '--apply'], /--plan needs a value/],
    [['--bogus'], /unknown argument --bogus/],
    [
      ['--date', '2026-11-27', '--since', '2026-11-01'],
      /--date cannot be combined/,
    ],
    [['--apply', '--dry-run'], /contradict/],
    [['--apply'], /Refusing to apply without --plan/],
    [['--all'], /--all only confirms --apply --plan/],
    [['--all', '--plan', 'p.json'], /--all only confirms --apply --plan/],
    [
      ['--plan', 'p.json', '--date', '2026-11-27'],
      /--plan names its own scope and stale mode/,
    ],
    [
      ['--plan', 'p.json', '--stale=delete'],
      /--plan names its own scope and stale mode/,
    ],
    [
      ['--plan', 'p.json', '--undo-file', 'b.json'],
      /--plan names its own scope/,
    ],
    [
      ['--undo-file', 'b.json', '--stale=delete'],
      /--undo-file restores a backup/,
    ],
    [
      ['--undo-file', 'b.json', '--since', '2026-11-01'],
      /--undo-file restores a backup/,
    ],
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('answers --help before it checks anything else', () => {
    expect(parseArgs(['--help', '--apply']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
    expect(USAGE).toContain('--stale=<mode>');
    expect(USAGE).toContain('over 10 pts');
    // A production run needs a durable folder, and the undo order matters.
    expect(USAGE).toContain('pass --backup-dir <a durable folder>');
    expect(USAGE).toContain(
      'every report\nand error prints their absolute paths',
    );
    expect(USAGE).toContain('undo the\nrebuild first, then this repair');
  });
});

// ── The report ──────────────────────────────────────────────────────────────

const RESULT = (
  stale: 'skip' | 'delete',
): Pick<RunResult, 'plan' | 'scope' | 'planFile'> => ({
  plan: planRepair(
    [
      row(),
      STALE,
      row({
        date: '2026-11-13',
        cone_upper: '7315.65',
        cone_lower: '7214.35',
        cone_width: '101.30',
      }),
    ],
    stale,
    new Map([['2026-10-19', [event()]]]),
  ),
  scope: { date: null, since: null, until: null },
  planFile: 'docs/tmp/cone-levels-repair/dry-run-all-x.json',
});

describe('formatReport', () => {
  it('counts the rows, lists each date with its parity error and every changed value', () => {
    const text = formatReport(RESULT('skip'));

    expect(text).toContain('Scope: all');
    expect(text).toContain('cone_levels rows read: 3');
    expect(text).toContain(
      'Planned: 1 dates to write (cone_upper, cone_lower, cone_width), 1 already right, 1 fail parity (over 10 pts), --stale=skip',
    );
    expect(text).toContain('  2026-11-27  change  parity error 0.25');
    expect(text).toContain('  2026-10-19  STALE: skip  parity error 45.32');
    expect(text).toContain('  2026-11-13  right  parity error 0.25');
    expect(text).toContain('    cone_upper: 7289.90 -> 7315.65');
    expect(text).toContain('    cone_lower: 7239.25 -> 7214.35');
    expect(text).toContain('    cone_width: 50.65 -> 101.30');
    expect(text).toContain(
      'Plan file: docs/tmp/cone-levels-repair/dry-run-all-x.json',
    );
  });

  it('says what happens to a stale row: left alone under skip, deleted with its events under delete', () => {
    const skip = formatReport(RESULT('skip'));
    expect(skip).toContain(
      '2026-10-19: parity error 45.32, stored 7649.50 to 7715.70',
    );
    expect(skip).toContain(
      'These rows are left as they are. Use --stale=delete',
    );

    const del = formatReport(RESULT('delete'));
    expect(del).toContain('  2026-10-19  STALE: delete  parity error 45.32');
    expect(del).toContain('1 breach events upper');
    expect(del).toContain(
      'These rows and their breach events will be deleted, after a backup.',
    );
  });

  it('names a scope that is a date or a range', () => {
    const { plan, planFile } = RESULT('skip');
    expect(
      formatReport({
        plan,
        planFile,
        scope: { date: '2026-11-27', since: null, until: null },
      }),
    ).toContain('Scope: 2026-11-27');
    expect(
      formatReport({
        plan,
        planFile,
        scope: { date: null, since: '2026-11-01', until: null },
      }),
    ).toContain('Scope: 2026-11-01..last');
  });
});

describe('the apply and undo reports and the exit codes', () => {
  const applied = (over: Partial<NonNullable<RunResult['applied']>>) => ({
    backupFile: 'b.json',
    planned: 3,
    written: 3,
    changedSinceRead: [],
    skipped: 0,
    ...over,
  });
  const result = (a: RunResult['applied']): RunResult => ({
    ...RESULT('skip'),
    apply: true,
    backupFile: a?.backupFile ?? null,
    applied: a,
    database: 'ep-test.neon.tech/db',
  });

  it('reports a clean apply, and exits 0', () => {
    expect(formatApplyReport(applied({}))).toBe(
      'Wrote 3 of 3 planned writes.\nBackup: b.json',
    );
    expect(exitCodeOf(result(applied({})))).toBe(0);
  });

  it('says there is nothing to write when there is not, and that dates were skipped when they were', () => {
    const nothing = { planned: 0, written: 0, backupFile: null };

    expect(formatApplyReport(applied(nothing))).toBe(
      'Nothing to write: every date is already right.',
    );
    // "Already right" would be false of a skipped stale row.
    expect(formatApplyReport(applied({ ...nothing, skipped: 2 }))).toBe(
      'Nothing to write; 2 dates skipped (listed above).',
    );
    expect(formatApplyReport(applied({ skipped: 2 }))).toBe(
      'Wrote 3 of 3 planned writes.\nBackup: b.json\n2 dates skipped and left as they are (listed above).',
    );
  });

  it('names what changed since the read, and exits 1 when fewer were written than planned', () => {
    const partial = applied({ written: 2, changedSinceRead: ['2026-11-12'] });

    expect(formatApplyReport(partial)).toContain(
      'Changed since the read, not written (1): 2026-11-12',
    );
    expect(exitCodeOf(result(partial))).toBe(1);
    expect(exitCodeOf(result(applied({ written: 2 })))).toBe(1);
    expect(exitCodeOf(result(null))).toBe(0);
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
    const short = undo({ restored: 3, changedSince: ['2026-10-19 (row)'] });
    expect(formatUndoReport(short)).toContain(
      'Changed since the repair, not restored (1): 2026-10-19 (row)',
    );
    expect(exitCodeOfUndo(short)).toBe(1);
  });

  it('names at most 12 dates in a list and counts the rest', () => {
    const dates = Array.from(
      { length: 15 },
      (_, i) => `2026-11-${String(i + 1).padStart(2, '0')}`,
    );

    expect(listLine('Changed', dates)).toEqual([
      'Changed (15): 2026-11-01, 2026-11-02, 2026-11-03, 2026-11-04, 2026-11-05, 2026-11-06, 2026-11-07, 2026-11-08, 2026-11-09, 2026-11-10, 2026-11-11, 2026-11-12, and 3 more',
    ]);
    expect(listLine('Changed', [])).toEqual([]);
  });
});
