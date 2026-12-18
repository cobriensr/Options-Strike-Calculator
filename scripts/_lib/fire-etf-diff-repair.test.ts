// @vitest-environment node

/**
 * The pure parts of the fire ETF diff repair (scripts/_lib/fire-etf-diff-repair.ts):
 * the as-of rule for history and live's write-time rule, as input/output
 * tables; how a parity miss is classed; the parity gate; the exit codes; the
 * argument rules; and the reports. The SQL runs on pglite in
 * fire-etf-diff-repair-pglite.test.ts and the thin CLI is in
 * fire-etf-diff-repair-cli.test.ts. No test connects to a database.
 *
 * Times are epoch microseconds, as the tool reads them, so the edges are exact.
 */

import { describe, expect, it } from 'vitest';

import {
  CUTOFF_DATE,
  HISTORY_LAG_SECONDS,
  USAGE,
  exitCodeOfApply,
  exitCodeOfDryRun,
  exitCodeOfUndo,
  formatApply,
  formatDryRun,
  formatUndo,
  gatePasses,
  historyPick,
  missKind,
  modeOf,
  parseArgs,
  writeTimePick,
  type ApplyResult,
  type DryRunResult,
  type EtfRow,
  type KindCounts,
  type UndoResult,
} from './fire-etf-diff-repair.js';

// ── The fixtures ────────────────────────────────────────────────────────────

const SPY = 'spy_etf_tide';
const QQQ = 'qqq_etf_tide';
const SECOND = 1_000_000;
const MS = 1_000;
const MINUTE = 60 * SECOND;
/** A fire's trigger: 2026-05-12 10:30:20 CDT. */
const T = Date.parse('2026-05-12T15:30:20.000Z') * MS;

let nextId = 1;

/** One ETF row labelled `offset` µs from the trigger, written when it was labelled. */
function row(offset: number, diff: string, more: Partial<EtfRow> = {}): EtfRow {
  const labelUs = T + offset;
  return {
    id: nextId++,
    source: SPY,
    labelUs,
    writtenUs: labelUs,
    diff,
    ncp: diff,
    npp: '0.00',
    ...more,
  };
}

const diffOf = (picked: EtfRow | null): string | null => picked?.diff ?? null;

// ── The rule for history ────────────────────────────────────────────────────

describe('historyPick: a row counts once its label is at least 120 s before the trigger, within live’s 30 minutes', () => {
  it('is 120 s, the owner’s default (open question 1)', () => {
    expect(HISTORY_LAG_SECONDS).toBe(120);
  });

  it.each([
    [
      'a row labelled exactly 120 s before counts',
      [row(-120 * SECOND, '1.00')],
      '1.00',
    ],
    [
      'a row labelled 119 s before does not',
      [row(-119 * SECOND, '1.00')],
      null,
    ],
    [
      'a row labelled exactly 30 minutes before counts',
      [row(-30 * MINUTE, '2.00')],
      '2.00',
    ],
    [
      'a row labelled 30 minutes and 1 ms before does not',
      [row(-30 * MINUTE - MS, '2.00')],
      null,
    ],
    [
      'the newest qualifying row wins, and a newer one that does not qualify is passed over',
      [
        row(-10 * MINUTE, '1.00'),
        row(-3 * MINUTE, '3.00'),
        row(-5 * MINUTE, '2.00'),
        row(-60 * SECOND, '4.00'),
      ],
      '3.00',
    ],
    [
      'no qualifying row gives NULL: too old, too new, after the trigger',
      [
        row(-31 * MINUTE, '1.00'),
        row(-90 * SECOND, '2.00'),
        row(5 * MINUTE, '3.00'),
      ],
      null,
    ],
    ['no row at all gives NULL', [], null],
    [
      'a row with a NULL ncp or npp still counts, as live’s Number(null) reads 0 (its diff is Postgres’s COALESCE)',
      [
        row(-10 * MINUTE, '5.00'),
        row(-5 * MINUTE, '-7.25', { ncp: null, npp: '7.25' }),
      ],
      '-7.25',
    ],
    [
      'a row written long after its label still counts: the rule stands in for the write time',
      [row(-5 * MINUTE, '6.00', { writtenUs: T + 60 * MINUTE })],
      '6.00',
    ],
  ])('%s', (_label, rows, expected) => {
    expect(diffOf(historyPick(T, rows).spy)).toBe(expected);
  });

  it('breaks a tie on one label by the newest flow_data id', () => {
    const rows = [
      row(-5 * MINUTE, '1.00', { id: 9 }),
      row(-5 * MINUTE, '2.00', { id: 41 }),
      row(-5 * MINUTE, '3.00', { id: 12 }),
    ];
    expect(historyPick(T, rows).spy?.id).toBe(41);
  });

  it('picks SPY and QQQ independently', () => {
    const rows = [
      row(-5 * MINUTE, '10.00'),
      // A newer QQQ row that qualifies does not move SPY's pick.
      row(-3 * MINUTE, '20.00', { source: QQQ }),
      // A QQQ row too new to count.
      row(-60 * SECOND, '30.00', { source: QQQ }),
    ];
    const picked = historyPick(T, rows);
    expect(diffOf(picked.spy)).toBe('10.00');
    expect(diffOf(picked.qqq)).toBe('20.00');

    const spyOnly = historyPick(T, [row(-5 * MINUTE, '10.00')]);
    expect(diffOf(spyOnly.spy)).toBe('10.00');
    expect(spyOnly.qqq).toBeNull();

    const qqqOnly = historyPick(T, [
      row(-5 * MINUTE, '20.00', { source: QQQ }),
    ]);
    expect(qqqOnly.spy).toBeNull();
    expect(diffOf(qqqOnly.qqq)).toBe('20.00');
  });
});

// ── Live's write-time rule ──────────────────────────────────────────────────

describe('writeTimePick: live’s window, among the rows written by the time the fire was inserted', () => {
  const INSERTED = T + 45 * SECOND;

  it.each([
    ['a row labelled exactly at the trigger counts', [row(0, '1.00')], '1.00'],
    [
      'a row labelled 1 ms after the trigger does not, though it was written before the insert (the label bound)',
      [
        row(-5 * MINUTE, '1.00'),
        row(MS, '2.00', { writtenUs: T + 2 * SECOND }),
      ],
      '1.00',
    ],
    [
      'a row written after the insert does not, though its label is before the trigger',
      [
        row(-10 * MINUTE, '1.00'),
        row(-20 * SECOND, '2.00', { writtenUs: INSERTED + 1 }),
      ],
      '1.00',
    ],
    [
      'a row written exactly at the insert counts',
      [row(-20 * SECOND, '2.00', { writtenUs: INSERTED })],
      '2.00',
    ],
    [
      'a row labelled exactly 30 minutes before counts',
      [row(-30 * MINUTE, '3.00')],
      '3.00',
    ],
    [
      'a row labelled 30 minutes and 1 ms before does not',
      [row(-30 * MINUTE - MS, '3.00')],
      null,
    ],
    [
      'the newest row it could see wins',
      [
        row(-10 * MINUTE, '1.00'),
        row(-30 * SECOND, '4.00'),
        row(-5 * MINUTE, '2.00'),
      ],
      '4.00',
    ],
  ])('%s', (_label, rows, expected) => {
    expect(diffOf(writeTimePick(T, INSERTED, rows).spy)).toBe(expected);
  });

  it('picks SPY and QQQ independently', () => {
    const picked = writeTimePick(T, INSERTED, [
      row(-5 * MINUTE, '10.00'),
      row(-20 * SECOND, '20.00', { source: QQQ, writtenUs: INSERTED + 1 }),
      row(-6 * MINUTE, '30.00', { source: QQQ }),
    ]);
    expect(diffOf(picked.spy)).toBe('10.00');
    expect(diffOf(picked.qqq)).toBe('30.00');
  });
});

// ── The parity's kinds and gate ─────────────────────────────────────────────

describe('missKind: how a history-rule miss differs from what live saw', () => {
  const older = row(-10 * MINUTE, '1.00');
  const newer = row(-5 * MINUTE, '2.00');

  it.each([
    ['live saw a row and the history rule none', null, newer, 'liveNewer'],
    ['live saw a newer row', older, newer, 'liveNewer'],
    [
      'the history rule picked a row live saw none of',
      newer,
      null,
      'historyNewer',
    ],
    [
      'the history rule picked a newer row than live',
      newer,
      older,
      'historyNewer',
    ],
    [
      'both picked the same label (the write-time rule missed too)',
      newer,
      newer,
      'other',
    ],
    ['neither picked a row', null, null, 'other'],
  ] as const)('%s', (_label, history, live, expected) => {
    expect(missKind(history, live)).toBe(expected);
  });
});

describe('gatePasses: unexplained misses at most 0.5% of the non-fallback fires, of which there is at least one', () => {
  it.each([
    // No non-fallback fire: nothing was checked, so the gate does not pass.
    [0, 0, false],
    [0, 1, true],
    [0, 10, true],
    [1, 200, true],
    [1, 199, false],
    [2, 400, true],
    [2, 399, false],
    [1, 0, false],
  ])(
    '%i unexplained of %i non-fallback fires: %s',
    (unexplained, nonFallback, passes) => {
      expect(gatePasses(unexplained, nonFallback)).toBe(passes);
    },
  );
});

// ── The exit codes ──────────────────────────────────────────────────────────

describe('exit codes', () => {
  const undo = (more: Partial<UndoResult>): UndoResult => ({
    apply: true,
    rows: 5,
    restored: 5,
    already: 0,
    changedSince: [],
    database: 'h/db',
    ...more,
  });

  it('fails an undo only for a row holding a third value: rows already holding their old values count as restored', () => {
    expect(exitCodeOfUndo(undo({}))).toBe(0);
    expect(exitCodeOfUndo(undo({ restored: 2, already: 3 }))).toBe(0);
    expect(exitCodeOfUndo(undo({ restored: 4, changedSince: [17] }))).toBe(1);
    expect(
      exitCodeOfUndo(undo({ apply: false, restored: 0, changedSince: [17] })),
    ).toBe(0);
  });

  it('fails an apply that found a row changed by someone else', () => {
    const applied: ApplyResult = {
      database: 'h/db',
      backupFile: '/abs/b.json',
      planned: 3,
      alreadyDone: 1,
      written: 2,
      alreadyNew: 0,
      changedBySomeoneElse: [],
      batches: 1,
    };
    expect(exitCodeOfApply(applied)).toBe(0);
    expect(exitCodeOfApply({ ...applied, changedBySomeoneElse: [9] })).toBe(1);
  });

  it('fails a dry run whose parity gate failed, or checked no live fire', () => {
    expect(exitCodeOfDryRun({ plan: { parity: { gate: 'pass' } } })).toBe(0);
    expect(exitCodeOfDryRun({ plan: { parity: { gate: 'fail' } } })).toBe(1);
    expect(exitCodeOfDryRun({ plan: { parity: { gate: 'none' } } })).toBe(1);
  });
});

// ── The arguments ───────────────────────────────────────────────────────────

describe('parseArgs', () => {
  it('reads a dry run over a range, over one date and over every date', () => {
    expect(
      parseArgs([
        '--since',
        '2026-02-11',
        '--until',
        '2026-04-06',
        '--plan-out',
        'p.json',
      ]),
    ).toMatchObject({
      since: '2026-02-11',
      until: '2026-04-06',
      all: false,
      planOut: 'p.json',
      apply: false,
      allowNight: false,
    });
    expect(
      parseArgs(['--until', '2026-11-06', '--plan-out', 'p.json']),
    ).toMatchObject({
      since: null,
      until: CUTOFF_DATE,
    });
    expect(
      parseArgs(['--all', '--plan-out', 'p.json', '--allow-night']),
    ).toMatchObject({
      since: null,
      until: null,
      all: true,
      allowNight: true,
    });
  });

  it('reads an apply, with --all to confirm a plan over many dates, and an undo', () => {
    const apply = parseArgs([
      '--apply',
      '--plan',
      'p.json',
      '--backup-out',
      'b.json',
      '--all',
    ]);
    expect(apply).toMatchObject({
      apply: true,
      planFile: 'p.json',
      backupOut: 'b.json',
      all: true,
    });
    expect(modeOf(apply)).toBe('apply');

    const undo = parseArgs([
      '--undo-file',
      'b.json',
      '--apply',
      '--env-file',
      'x/.env.local',
    ]);
    expect(undo).toMatchObject({
      undoFile: 'b.json',
      apply: true,
      envFile: 'x/.env.local',
    });
    expect(modeOf(undo)).toBe('undo');
    expect(modeOf(parseArgs(['--all', '--plan-out', 'p.json']))).toBe(
      'dry-run',
    );
  });

  it('answers --help and -h without checking the rest', () => {
    expect(parseArgs(['--help']).help).toBe(true);
    expect(parseArgs(['-h', '--apply']).help).toBe(true);
  });

  it.each([
    [['--plan-out', 'p.json'], /needs --since, --until or --all/],
    [
      ['--all', '--since', '2026-02-11', '--plan-out', 'p.json'],
      /--all covers every date.*--since/,
    ],
    [
      ['--until', '2026-11-09', '--plan-out', 'p.json'],
      /--until 2026-11-09 is after 2026-11-06/,
    ],
    [
      ['--since', '2026-11-07', '--plan-out', 'p.json'],
      /--since 2026-11-07 is after 2026-11-06/,
    ],
    [
      [
        '--since',
        '2026-04-07',
        '--until',
        '2026-04-06',
        '--plan-out',
        'p.json',
      ],
      /--since 2026-04-07 is after --until 2026-04-06/,
    ],
    [
      ['--until', '2026-02-30', '--plan-out', 'p.json'],
      /--until must be a real date/,
    ],
    [['--since', '--plan-out', 'p.json'], /--since needs a value/],
    [['--all'], /dry-run needs --plan-out/],
    [
      ['--all', '--plan-out', 'p.json', '--backup-out', 'b.json'],
      /--backup-out does not go with dry-run/,
    ],
    [['--apply', '--plan', 'p.json'], /apply needs --backup-out/],
    [['--apply', '--backup-out', 'b.json'], /apply needs --plan/],
    [
      [
        '--apply',
        '--plan',
        'p.json',
        '--backup-out',
        'b.json',
        '--since',
        '2026-02-11',
      ],
      /--since does not go with apply/,
    ],
    [
      [
        '--apply',
        '--plan',
        'p.json',
        '--backup-out',
        'b.json',
        '--plan-out',
        'q.json',
      ],
      /--plan-out does not go with apply/,
    ],
    [
      ['--undo-file', 'b.json', '--plan', 'p.json'],
      /--plan does not go with undo/,
    ],
    [['--undo-file', 'b.json', '--all'], /--all does not go with undo/],
    [['--plan-out'], /--plan-out needs a value/],
    [['--frobnicate'], /unknown argument --frobnicate/],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('has a usage text that names the tool, its modes, the history rule, the cutoff and the guards', () => {
    expect(USAGE).toContain('npx tsx scripts/repair-fire-etf-diffs.ts');
    expect(USAGE).toContain('--undo-file');
    expect(USAGE).toContain('120 s');
    expect(USAGE).toContain(CUTOFF_DATE);
    expect(USAGE).toContain('08:15-15:30 CT');
    expect(USAGE).toContain('--allow-night');
  });
});

// ── The reports ─────────────────────────────────────────────────────────────

describe('reports', () => {
  const counts = (more: Partial<KindCounts> = {}): KindCounts => ({
    unchanged: 0,
    zeroToValue: 0,
    zeroToNull: 0,
    nullToValue: 0,
    valueToOther: 0,
    valueToNull: 0,
    floatTail: 0,
    ...more,
  });
  const parityColumn = {
    writeTime: { match: 9, floatMatch: 2, unexplained: 0 },
    history: {
      match: 8,
      floatMatch: 1,
      liveNewer: 1,
      historyNewer: 0,
      other: 0,
    },
  };

  const DRY: DryRunResult = {
    database: 'h/db',
    planFile: '/abs/plan.json',
    plan: {
      note: 'n',
      createdAt: '2026-12-16T22:00:00.000Z',
      database: 'h/db',
      scope: { date: null, since: null, until: null },
      historyLagSeconds: 120,
      read: 12,
      fallback: 1,
      changed: 2,
      floatTailOnly: 0,
      etfRowsRead: 40,
      etfRowsWithNull: 3,
      firesWithTwin: 0,
      ranges: [
        {
          label: 'before 2026-04-07',
          first: '2026-03-10',
          last: '2026-03-10',
          fires: 4,
          fallback: 0,
          spy: counts({ floatTail: 1, unchanged: 3 }),
          qqq: counts({ nullToValue: 1, unchanged: 3 }),
        },
        {
          label: '2026-04-07 to 2026-11-06',
          first: '2026-05-12',
          last: '2026-05-12',
          fires: 8,
          fallback: 1,
          spy: counts({ zeroToValue: 1, unchanged: 7 }),
          qqq: counts({ unchanged: 8 }),
        },
      ],
      parity: {
        first: '2026-12-10',
        last: '2026-12-10',
        fires: 10,
        fallback: 1,
        spy: parityColumn,
        qqq: parityColumn,
        gate: 'pass',
      },
      rows: [
        {
          id: 3,
          date: '2026-03-10',
          spyOld: '24691357.019999996',
          spyNew: '24691357.02',
          qqqOld: null,
          qqqNew: '5.00',
        },
        {
          id: 7,
          date: '2026-05-12',
          spyOld: '0',
          spyNew: '1333333.32',
          qqqOld: '1.00',
          qqqNew: '1.00',
        },
      ],
    },
    samples: [
      {
        range: '2026-04-07 to 2026-11-06',
        column: 'spy_etf_diff',
        kind: 'zeroToValue',
        id: 7,
        date: '2026-05-12',
        triggerUs: T,
        old: '0',
        new: '1333333.32',
        labelUs: T - 5 * MINUTE - 20 * SECOND,
      },
    ],
    unexplained: [],
  };

  it('says what a dry run read, what it would change by range, kind and column, and where the plan is', () => {
    const out = formatDryRun(DRY);
    expect(out).toContain(
      'Read 12 fires dated through 2026-11-06 (scope all): 2 to write (0 of them only drop a float tail), 1 fallback fire left NULL.',
    );
    expect(out).toContain(
      'ETF rows read: 40, 3 of them with a NULL ncp or npp (counted as 0, as live does).',
    );
    expect(out).toContain(
      'before 2026-04-07 (2026-03-10 to 2026-03-10): 4 fires, 0 fallback',
    );
    expect(out).toContain('qqq_etf_diff: NULL -> value 1, unchanged 3');
    expect(out).toContain('spy_etf_diff: 0 -> value 1, unchanged 7');
    expect(out).toContain(
      '  2026-04-07 to 2026-11-06, spy_etf_diff 0 -> value:\n    fire 7 (2026-05-12, trigger 2026-05-12T15:30:20.000Z): 0 -> 1333333.32, from the row labelled 2026-05-12T15:25:00.000Z',
    );
    expect(out).toContain('Plan file: /abs/plan.json');
  });

  it('reports a change that only drops a float tail apart from the real changes', () => {
    const out = formatDryRun({
      ...DRY,
      plan: {
        ...DRY.plan,
        floatTailOnly: 1,
        ranges: [
          {
            label: 'before 2026-04-07',
            first: '2026-03-10',
            last: '2026-03-10',
            fires: 4,
            fallback: 0,
            spy: counts({ valueToOther: 1, floatTail: 2, unchanged: 1 }),
            qqq: counts({ unchanged: 4 }),
          },
        ],
      },
    });
    expect(out).toContain('2 to write (1 of them only drop a float tail)');
    expect(out).toContain(
      'spy_etf_diff: value -> other value 1, unchanged 1; only a float tail dropped (no real change) 2',
    );
    expect(out).toContain('qqq_etf_diff: unchanged 4\n');
  });

  it('reports the parity: the write-time self-check with its gate, and the history rule’s calibration, the float matches counted apart', () => {
    const out = formatDryRun(DRY);
    expect(out).toContain(
      'Parity on the 10 fires dated 2026-12-10 to 2026-12-10 (1 fallback)',
    );
    expect(out).toContain(
      "spy_etf_diff: 9 match (2 of them only under live's float arithmetic), 1 fallback, 0 unexplained",
    );
    expect(out).toContain(
      'Gate (unexplained at most 0.5% of the 9 non-fallback fires): PASS',
    );
    expect(out).toContain(
      "spy_etf_diff: 8 of 10 match (80.0%; 1 only under live's float arithmetic); misses: live saw a newer row 1, the rule picked a newer row than live 0, fallback 1, other 0",
    );
  });

  it('says the gate checked nothing when no live fire was there, with fallback fires or none at all', () => {
    const none = (fires: number, fallback: number): string =>
      formatDryRun({
        ...DRY,
        plan: {
          ...DRY.plan,
          parity: { ...DRY.plan.parity, fires, fallback, gate: 'none' },
        },
      });
    expect(none(3, 3)).toContain(
      'Gate (unexplained at most 0.5% of the 0 non-fallback fires): NONE: no live fire was there to check, so nothing was checked; an apply refuses this plan',
    );
    expect(none(0, 0)).toContain(
      'Parity: no fires dated after 2026-11-06 to check against.\n    Gate: NONE: no live fire was there to check',
    );
  });

  it('says the gate failed, with the unexplained samples', () => {
    const failed: DryRunResult = {
      ...DRY,
      plan: {
        ...DRY.plan,
        parity: {
          ...DRY.plan.parity,
          spy: {
            ...parityColumn,
            writeTime: { match: 8, floatMatch: 0, unexplained: 1 },
          },
          gate: 'fail',
        },
      },
      unexplained: [
        {
          column: 'spy_etf_diff',
          id: 99,
          date: '2026-12-10',
          triggerUs: T,
          insertedUs: T + 40 * SECOND,
          stored: '42',
          picked: {
            diff: '41.00',
            labelUs: T - 20 * SECOND,
            writtenUs: T + 10 * SECOND,
          },
        },
      ],
    };
    const out = formatDryRun(failed);
    expect(out).toContain('FAIL: do not apply this plan');
    expect(out).toContain(
      'fire 99 (2026-12-10) spy_etf_diff: stored 42, the write-time rule gives 41.00 (row labelled 2026-05-12T15:30:00.000Z, written 2026-05-12T15:30:30.000Z)',
    );
  });

  it('says there is nothing to write on a clean run', () => {
    expect(
      formatDryRun({ ...DRY, plan: { ...DRY.plan, changed: 0, rows: [] } }),
    ).toContain(
      'Nothing to write: every fire in scope already holds the values the rule gives.',
    );
  });

  it('reports an apply, a resumed one, one with nothing left, and the rows someone else changed', () => {
    const applied: ApplyResult = {
      database: 'h/db',
      backupFile: '/abs/b.json',
      planned: 1200,
      alreadyDone: 1000,
      written: 199,
      alreadyNew: 0,
      changedBySomeoneElse: [77],
      batches: 1,
    };
    const out = formatApply(applied);
    expect(out).toContain(
      'Planned 1200 rows: 1000 already held their new values (an earlier apply), 199 written now in 1 batch.',
    );
    expect(out).toContain('Backup: /abs/b.json');
    expect(out).toContain('Changed by someone else, not written (1): 77');
    expect(
      formatApply({
        ...applied,
        alreadyDone: 1200,
        written: 0,
        batches: 0,
        changedBySomeoneElse: [],
      }),
    ).toContain(
      'Nothing left to write: every planned row already holds its new values.',
    );
  });

  it('reports an undo: a count, a restore, rows already restored and rows left alone', () => {
    const base: UndoResult = {
      apply: false,
      rows: 5,
      restored: 0,
      already: 0,
      changedSince: [],
      database: 'h/db',
    };
    expect(formatUndo(base)).toContain('The file holds 5 rows. Add --apply');
    const out = formatUndo({
      ...base,
      apply: true,
      restored: 3,
      already: 1,
      changedSince: [42],
    });
    expect(out).toContain(
      'Restored 3 of 5 rows; 1 already held their old values (counted as restored).',
    );
    expect(out).toContain('Left alone, holding a third value (1): 42');
  });
});
