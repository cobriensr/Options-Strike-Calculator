// @vitest-environment node

/**
 * The pure parts of the ETF feature repair (scripts/_lib/etf-feature-repair.ts):
 * the eight columns, how a value is read to the cent, what the build's own
 * lookup gives on a day's rows, the kind of each row, the comparison of a fresh
 * dry run with a plan file, the SQL builder's input checks, the argument rules
 * and the reports. The SQL itself runs on pglite in
 * etf-feature-repair-pglite.test.ts; the thin CLI is in
 * etf-feature-repair-cli.test.ts. No test connects to a database.
 */

import { describe, expect, it, vi } from 'vitest';
import type { NeonQueryFunction } from '@neondatabase/serverless';

import { engineerFlowFeatures } from '../../api/_lib/build-features-flow.js';
import type { FlowRow } from '../../api/_lib/build-features-types.js';
import {
  COLUMNS,
  USAGE,
  WRITE_CHUNK,
  applyBlock,
  canonicalCell,
  comparePlan,
  computedValues,
  formatApply,
  formatDryRun,
  formatUndo,
  modeOf,
  parseArgs,
  planRow,
  sameValues,
  undoStatement,
  windowsOf,
  type DryRunResult,
  type PlanRow,
  type Values,
} from './etf-feature-repair.js';

// ── The fixtures ────────────────────────────────────────────────────────────
//
// 2026-02-11 is EST (UTC-5): the build's checkpoints t1 (600 ET minutes, 10:00)
// and t2 (630, 10:30) are 15:00Z and 15:30Z.

const DATE = '2026-02-11';
const T1 = '2026-02-11T15:00:00.000Z';
const T2 = '2026-02-11T15:30:00.000Z';
const SPY = 'spy_etf_tide';
const QQQ = 'qqq_etf_tide';

function flow(
  source: string,
  timestamp: string,
  ncp: string | null,
  npp: string | null,
): FlowRow {
  return { timestamp, source, ncp, npp };
}

const NULLS: Values = Object.fromEntries(COLUMNS.map((c) => [c, null]));
const ZEROS: Values = Object.fromEntries(COLUMNS.map((c) => [c, '0.00']));

/** `base` with some columns changed. */
const values = (base: Values, over: Values = {}): Values => ({
  ...base,
  ...over,
});

// ── The eight columns ───────────────────────────────────────────────────────

describe('COLUMNS', () => {
  it('are the eight raw ETF tide columns, in the build’s order', () => {
    expect(COLUMNS).toEqual([
      'spy_etf_ncp_t1',
      'spy_etf_npp_t1',
      'spy_etf_ncp_t2',
      'spy_etf_npp_t2',
      'qqq_etf_ncp_t1',
      'qqq_etf_npp_t1',
      'qqq_etf_ncp_t2',
      'qqq_etf_npp_t2',
    ]);
  });

  it('are all written by the build: engineerFlowFeatures sets every one of them', async () => {
    const sql = vi.fn().mockResolvedValue([]);
    const features: Record<string, unknown> = {};

    await engineerFlowFeatures(
      sql as unknown as NeonQueryFunction<false, false>,
      DATE,
      features as never,
    );

    for (const column of COLUMNS) expect(features).toHaveProperty(column);
  });

  it('keep the build’s mapping: the value of each column is the lookup at its source and checkpoint', () => {
    // A different value for every column, so a swapped source, checkpoint or
    // field shows.
    const rows = [
      flow(SPY, T1, '1.00', '2.00'),
      flow(SPY, T2, '3.00', '4.00'),
      flow(QQQ, T1, '5.00', '6.00'),
      flow(QQQ, T2, '7.00', '8.00'),
    ];

    expect(computedValues(rows, DATE)).toEqual({
      spy_etf_ncp_t1: '1.00',
      spy_etf_npp_t1: '2.00',
      spy_etf_ncp_t2: '3.00',
      spy_etf_npp_t2: '4.00',
      qqq_etf_ncp_t1: '5.00',
      qqq_etf_npp_t1: '6.00',
      qqq_etf_ncp_t2: '7.00',
      qqq_etf_npp_t2: '8.00',
    });
  });
});

// ── A value read to the cent ────────────────────────────────────────────────

describe('canonicalCell', () => {
  it.each([
    [null, null],
    [0, '0.00'],
    ['0.00', '0.00'],
    ['0', '0.00'],
    [12.5, '12.50'],
    ['12.5', '12.50'],
    ['12.50', '12.50'],
    [-3.25, '-3.25'],
    ['-3.25', '-3.25'],
    // Not a negative zero: a column holds none.
    ['-0.00', '0.00'],
    [-0, '0.00'],
    // The float sum 0.1 + 0.2 is 0.30000000000000004.
    [0.1 + 0.2, '0.30'],
    // The product 0.29 * 100 is 28.999999999999996.
    [0.29, '0.29'],
    [1234567890.12, '1234567890.12'],
    ['999999999999.99', '999999999999.99'],
    ['-999999999999.99', '-999999999999.99'],
  ])('reads %j as %j', (value, want) => {
    expect(canonicalCell(value)).toBe(want);
  });

  it.each([['abc'], [''], ['1e3'], ['1,5'], [Number.NaN], [Infinity]])(
    'throws, naming the value, on %j',
    (value) => {
      expect(() => canonicalCell(value)).toThrow(/not a number/);
    },
  );
});

describe('sameValues', () => {
  it('is equal for the same cells, NULL against NULL included', () => {
    expect(sameValues(NULLS, { ...NULLS })).toBe(true);
    expect(sameValues(ZEROS, { ...ZEROS })).toBe(true);
  });

  it('differs on one cell, on NULL against a zero, and on a missing key', () => {
    expect(sameValues(ZEROS, values(ZEROS, { spy_etf_npp_t2: '0.01' }))).toBe(
      false,
    );
    expect(sameValues(ZEROS, values(ZEROS, { qqq_etf_ncp_t1: null }))).toBe(
      false,
    );
    expect(sameValues(NULLS, values(NULLS, { qqq_etf_ncp_t1: '0.00' }))).toBe(
      false,
    );
    const partial = Object.fromEntries(
      Object.entries(NULLS).filter(([column]) => column !== 'spy_etf_ncp_t1'),
    );
    expect(sameValues(partial, NULLS)).toBe(true);
    expect(sameValues(partial, ZEROS)).toBe(false);
  });
});

// ── What the build's lookup gives on a day's rows ───────────────────────────

describe('computedValues', () => {
  it('is NULL for every column on a day with no ETF row', () => {
    expect(computedValues([], DATE)).toEqual(NULLS);
  });

  it('keeps a stored zero as 0.00, and a candle with no premium as NULL', () => {
    const rows = [flow(SPY, T1, '0.00', '0.00'), flow(SPY, T2, null, '4.5')];

    expect(computedValues(rows, DATE)).toEqual(
      values(NULLS, {
        spy_etf_ncp_t1: '0.00',
        spy_etf_npp_t1: '0.00',
        spy_etf_ncp_t2: null,
        spy_etf_npp_t2: '4.50',
      }),
    );
  });

  it('takes the nearest candle within 5 minutes, and nothing past it', () => {
    const rows = [
      // 3 minutes past t1: the nearest.
      flow(SPY, '2026-02-11T15:03:00.000Z', '9.00', '9.00'),
      // 6 minutes past t2: out of range.
      flow(SPY, '2026-02-11T15:36:00.000Z', '8.00', '8.00'),
    ];

    expect(computedValues(rows, DATE)).toEqual(
      values(NULLS, { spy_etf_ncp_t1: '9.00', spy_etf_npp_t1: '9.00' }),
    );
  });

  it('ignores a row stamped on another ET date (the wrong-day copy) and other sources', () => {
    const rows = [
      flow(SPY, '2026-02-10T15:00:00.000Z', '7.00', '7.00'),
      flow('market_tide', T1, '6.00', '6.00'),
    ];

    expect(computedValues(rows, DATE)).toEqual(NULLS);
  });
});

// ── The kind of a row ───────────────────────────────────────────────────────

describe('planRow', () => {
  const rows = [
    flow(SPY, T1, '1.50', '2.50'),
    flow(SPY, T2, '3.50', '4.50'),
    flow(QQQ, T1, '5.50', '6.50'),
    flow(QQQ, T2, '7.50', '8.50'),
  ];
  const computed = computedValues(rows, DATE);

  it('is null (unchanged) when all eight stored values equal the computed ones', () => {
    expect(planRow(DATE, rows, computed)).toBeNull();
  });

  it('is unchanged on NULL against NULL, with no row at all', () => {
    expect(planRow(DATE, [], NULLS)).toBeNull();
  });

  it('is unchanged on a stored zero that the rows also say is zero', () => {
    const zeroRows = [
      flow(SPY, T1, '0.00', '0.00'),
      flow(SPY, T2, '0', '0'),
      flow(QQQ, T1, '0.00', '0.00'),
      flow(QQQ, T2, '0.00', '0.00'),
    ];

    expect(planRow(DATE, zeroRows, ZEROS)).toBeNull();
  });

  it('compares NUMERIC to the cent: a stored string without its trailing zero is the same value', () => {
    const stored = values(computed, { spy_etf_ncp_t1: '1.5' });

    expect(planRow(DATE, rows, stored)).toBeNull();
  });

  it('is refilled, with all eight before and after, when one value differs by a cent', () => {
    const stored = values(computed, { qqq_etf_npp_t2: '8.49' });

    expect(planRow(DATE, rows, stored)).toEqual({
      date: DATE,
      before: stored,
      after: computed,
    });
  });

  it('turns a stored 0 into the value, a stored value into NULL, and NULL into the value', () => {
    const only = [flow(SPY, T1, '1.50', null)];

    const row = planRow(
      DATE,
      only,
      values(ZEROS, { qqq_etf_ncp_t2: '5.00', spy_etf_npp_t1: null }),
    );

    expect(row?.after).toEqual(values(NULLS, { spy_etf_ncp_t1: '1.50' }));
    expect(row?.before.spy_etf_ncp_t1).toBe('0.00');
    expect(row?.before.spy_etf_npp_t1).toBeNull();
    expect(row?.before.qqq_etf_ncp_t2).toBe('5.00');
  });
});

// ── A fresh dry run against the plan file ───────────────────────────────────

describe('comparePlan', () => {
  const a: PlanRow = {
    date: '2026-02-11',
    before: ZEROS,
    after: values(ZEROS, { spy_etf_ncp_t1: '1.50' }),
  };
  const b: PlanRow = {
    date: '2026-02-12',
    before: ZEROS,
    after: NULLS,
  };

  it('has no problem when the fresh rows are the file’s rows', () => {
    expect(comparePlan([a, b], [a, { ...b }])).toEqual([]);
  });

  it('names a row planned now that the file does not list', () => {
    expect(comparePlan([a], [a, b])).toEqual([
      '2026-02-12 is planned now and is not in the file',
    ]);
  });

  it('names a listed row that is no longer planned', () => {
    expect(comparePlan([a, b], [a])).toEqual([
      '2026-02-12 is in the file and is no longer planned: its stored values now equal what the build computes (applied already, or changed since the dry run)',
    ]);
  });

  it('names the columns whose stored values changed since the dry run', () => {
    const moved = { ...a, before: values(ZEROS, { qqq_etf_npp_t2: '9.99' }) };

    expect(comparePlan([a], [moved])).toEqual([
      '2026-02-11: the stored values changed since the dry run (qqq_etf_npp_t2 0.00 then, 9.99 now)',
    ]);
  });

  it('names the columns whose new values differ: the flow_data rows changed', () => {
    const moved = { ...a, after: values(a.after, { spy_etf_ncp_t1: '1.51' }) };

    expect(comparePlan([a], [moved])).toEqual([
      '2026-02-11: the new values differ from the file’s (spy_etf_ncp_t1 1.50 then, 1.51 now)',
    ]);
  });

  it('writes NULL as NULL, and shortens a long list of differences', () => {
    const moved = {
      ...a,
      before: Object.fromEntries(COLUMNS.map((c) => [c, '1.00'])),
    };

    const [problem] = comparePlan([a], [moved]);

    expect(problem).toMatch(/spy_etf_ncp_t1 0.00 then, 1.00 now/);
    expect(problem).toMatch(/; and 5 more\)$/);
    expect(comparePlan([a], [{ ...a, after: NULLS }])[0]).toContain(
      'spy_etf_ncp_t1 1.50 then, NULL now',
    );
  });
});

// ── The SQL builder ─────────────────────────────────────────────────────────

describe('applyBlock', () => {
  const rows: PlanRow[] = [
    {
      date: '2026-02-11',
      before: ZEROS,
      after: values(NULLS, { spy_etf_ncp_t1: '1.50', qqq_etf_npp_t2: '-2.25' }),
    },
    {
      date: '2026-02-12',
      before: values(ZEROS, { spy_etf_ncp_t1: null }),
      after: ZEROS,
    },
  ];

  it('is one DO block that updates the rows where all eight columns still hold their before-values, and raises unless it wrote every row', () => {
    const sql = applyBlock(rows);

    expect(sql).toMatch(/^DO \$etf_features\$/);
    expect(sql).toContain('UPDATE training_features AS t');
    expect(sql).toContain("ARRAY['2026-02-11', '2026-02-12']::date[]");
    for (const [i, column] of COLUMNS.entries()) {
      expect(sql).toContain(`${column} = v.t${i}`);
      expect(sql).toContain(`t.${column} IS NOT DISTINCT FROM v.f${i}`);
    }
    // The before-values (f) and the after-values (t), NULL as NULL.
    expect(sql).toContain('ARRAY[0.00, NULL]::numeric[]');
    expect(sql).toContain('ARRAY[1.50, 0.00]::numeric[]');
    expect(sql).toContain('ARRAY[-2.25, 0.00]::numeric[]');
    expect(sql).toContain('IF updated_rows <> 2 THEN');
    expect(sql).toContain(
      "RAISE EXCEPTION 'ETF features update: expected 2 rows, updated %, rolled back', updated_rows",
    );
  });

  it.each([
    ['a date that is not a date', [{ ...rows[0], date: "2026-02-11'; --" }]],
    [
      'a cell that is not a number with two decimals',
      [
        {
          ...rows[0],
          after: values(ZEROS, { spy_etf_ncp_t1: '1; DROP TABLE x' }),
        },
      ],
    ],
    [
      'a cell with one decimal',
      [{ ...rows[0], after: values(ZEROS, { spy_etf_ncp_t1: '1.5' }) }],
    ],
    ['a repeated date', [rows[0], rows[0]]],
    ['no row', []],
  ] as Array<[string, PlanRow[]]>)(
    'refuses %s, before any SQL is built',
    (_name, bad) => {
      expect(() => applyBlock(bad)).toThrow(
        /not a date for SQL|not a cell for SQL|repeats a date|no rows/,
      );
    },
  );
});

describe('undoStatement', () => {
  it('guards on the after-values and sets the before-values, one array a column, and returns the dates it moved', () => {
    const rows: PlanRow[] = [
      {
        date: '2026-02-11',
        before: ZEROS,
        after: values(NULLS, { spy_etf_ncp_t1: '1.50' }),
      },
    ];

    const { text, params } = undoStatement(rows);

    expect(params).toHaveLength(1 + 8 + 8);
    expect(params[0]).toEqual(['2026-02-11']);
    // The guard arrays hold the after-values, the set arrays the before-values.
    expect(params[1]).toEqual(['1.50']);
    expect(params[2]).toEqual([null]);
    expect(params[9]).toEqual(['0.00']);
    for (const [i, column] of COLUMNS.entries()) {
      expect(text).toContain(
        `t.${column} IS NOT DISTINCT FROM v.f${i}::numeric`,
      );
      expect(text).toContain(`${column} = v.t${i}::numeric`);
    }
    expect(text).toContain("RETURNING to_char(t.date, 'YYYY-MM-DD') AS day");
  });
});

describe('windowsOf', () => {
  it.each([
    ['one day', '2026-02-11', '2026-02-11', [['2026-02-11', '2026-02-11']]],
    [
      'exactly 31 days',
      '2026-02-01',
      '2026-03-03',
      [['2026-02-01', '2026-03-03']],
    ],
    [
      '32 days: a second window of one',
      '2026-02-01',
      '2026-03-04',
      [
        ['2026-02-01', '2026-03-03'],
        ['2026-03-04', '2026-03-04'],
      ],
    ],
    ['an empty range', '2026-02-12', '2026-02-11', []],
  ])(
    'cuts %s into windows with no gap and no overlap',
    (_name, from, to, want) => {
      expect(windowsOf(from, to).map((w) => [w.from, w.to])).toEqual(want);
    },
  );
});

// ── The arguments ───────────────────────────────────────────────────────────

describe('parseArgs', () => {
  it('reads a dry run: --until and --plan-out, --from optional', () => {
    expect(
      parseArgs(['--until', '2026-12-16', '--plan-out', 'plan.json']),
    ).toEqual({
      from: null,
      until: '2026-12-16',
      planOut: 'plan.json',
      apply: false,
      planFile: null,
      backupOut: null,
      undoFile: null,
      allowNight: false,
      envFile: null,
      help: false,
    });
    expect(
      parseArgs([
        '--from',
        '2026-03-01',
        '--until',
        '2026-12-16',
        '--plan-out',
        'p.json',
        '--allow-night',
        '--env-file',
        'e',
      ]),
    ).toMatchObject({
      from: '2026-03-01',
      allowNight: true,
      envFile: 'e',
    });
  });

  it('reads an apply and an undo', () => {
    const apply = parseArgs([
      '--apply',
      '--plan',
      'p.json',
      '--backup-out',
      'b.json',
    ]);
    expect(modeOf(apply)).toBe('apply');
    expect(apply).toMatchObject({ planFile: 'p.json', backupOut: 'b.json' });

    expect(modeOf(parseArgs(['--undo-file', 'b.json']))).toBe('undo');
    expect(parseArgs(['--undo-file', 'b.json', '--apply']).apply).toBe(true);
    expect(
      modeOf(parseArgs(['--until', '2026-12-16', '--plan-out', 'p'])),
    ).toBe('dry-run');
  });

  it('answers --help and -h without checking the rest', () => {
    expect(parseArgs(['--help', '--apply']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
  });

  it.each([
    [[], /dry-run needs --until/],
    [['--until', '2026-12-16'], /dry-run needs --plan-out/],
    [['--plan-out', 'p.json'], /dry-run needs --until/],
    [['--apply'], /apply needs --plan/],
    [['--apply', '--plan', 'p.json'], /apply needs --backup-out/],
    [
      [
        '--apply',
        '--plan',
        'p.json',
        '--backup-out',
        'b.json',
        '--until',
        '2026-12-16',
      ],
      /--until does not go with apply/,
    ],
    [
      [
        '--apply',
        '--plan',
        'p.json',
        '--backup-out',
        'b.json',
        '--from',
        '2026-03-01',
      ],
      /--from does not go with apply/,
    ],
    [
      ['--until', '2026-12-16', '--plan-out', 'p.json', '--plan', 'q.json'],
      /--plan does not go with dry-run/,
    ],
    [
      [
        '--until',
        '2026-12-16',
        '--plan-out',
        'p.json',
        '--backup-out',
        'b.json',
      ],
      /--backup-out does not go with dry-run/,
    ],
    [
      ['--undo-file', 'b.json', '--plan', 'p.json'],
      /--plan does not go with undo/,
    ],
    [
      ['--undo-file', 'b.json', '--until', '2026-12-16'],
      /--until does not go with undo/,
    ],
    [['--until'], /--until needs a value/],
    [['--until', '2026-02-30'], /must be a real date/],
    [['--from', 'x'], /must be a real date/],
    [['--plan'], /--plan needs a value/],
    [['--plan', '--apply'], /--plan needs a value/],
    [['--nope'], /unknown argument --nope/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('has a usage text that names the tool, its three modes, the guards and the override', () => {
    expect(USAGE).toContain('Usage: npx tsx scripts/repair-etf-features.ts');
    expect(USAGE).toContain('--until');
    expect(USAGE).toContain('--undo-file');
    expect(USAGE).toContain('08:15-15:30 CT');
    expect(USAGE).toContain('18:00-05:00 CT');
    expect(USAGE).toMatch(/--allow-night[\s\S]*wakes Neon on purpose/);
    expect(USAGE).toContain('never calls UW');
    for (const column of COLUMNS) expect(USAGE).toContain(column);
    expect(WRITE_CHUNK).toBe(500);
  });
});

// ── The reports ─────────────────────────────────────────────────────────────

describe('reports', () => {
  const row: PlanRow = {
    date: '2026-02-11',
    before: ZEROS,
    after: values(NULLS, { spy_etf_ncp_t1: '1.50' }),
  };
  const result: DryRunResult = {
    database: 'ep-test.neon.tech/neondb',
    planFile: '/abs/plan.json',
    plan: {
      note: 'n',
      createdAt: '2026-12-16T22:00:00.000Z',
      database: 'ep-test.neon.tech/neondb',
      from: '2026-02-11',
      until: '2026-12-15',
      read: 5,
      unchanged: 4,
      refilled: 1,
      counts: Object.fromEntries(
        COLUMNS.map((c) => [
          c,
          {
            unchanged: 4,
            refilled: 1,
            toNull: c === 'spy_etf_ncp_t1' ? 0 : 1,
          },
        ]),
      ),
      rows: [row],
    },
  };

  it('says what a dry run read, what it would change per column, and where the plan is', () => {
    const text = formatDryRun(result);

    expect(text).toContain(
      'Read 5 training_features rows dated 2026-02-11 to 2026-12-15: 4 unchanged, 1 refilled',
    );
    expect(text).toContain(
      'spy_etf_ncp_t1: 4 unchanged, 1 refilled (0 to NULL)',
    );
    expect(text).toContain(
      'qqq_etf_npp_t2: 4 unchanged, 1 refilled (1 to NULL)',
    );
    // Only the cells that change are listed, each as stored -> new.
    expect(text).toContain(
      '  2026-02-11  spy_etf_ncp_t1 0.00 -> 1.50, spy_etf_npp_t1 0.00 -> NULL, spy_etf_ncp_t2 0.00 -> NULL',
    );
    expect(text).toContain('Plan file: /abs/plan.json');
  });

  it('lists at most six rows and counts the rest', () => {
    const many = Array.from({ length: 9 }, (_, i) => ({
      ...row,
      date: `2026-02-${String(i + 1).padStart(2, '0')}`,
    }));

    const text = formatDryRun({
      ...result,
      plan: { ...result.plan, refilled: 9, rows: many },
    });

    expect(text).toContain('  2026-02-06  ');
    expect(text).not.toContain('  2026-02-07  ');
    expect(text).toContain('and 3 more rows');
  });

  it('says there is nothing to refill on a clean run', () => {
    const text = formatDryRun({
      ...result,
      plan: { ...result.plan, unchanged: 5, refilled: 0, rows: [] },
    });

    expect(text).toContain('5 unchanged, 0 refilled');
    expect(text).toContain('Nothing to refill');
  });

  it('reports an apply, and says so when there was nothing to write', () => {
    expect(
      formatApply({
        database: 'd',
        planned: 3,
        written: 3,
        backupFile: '/abs/b.json',
        appliedAt: '2026-12-16T22:00:00.000Z',
      }),
    ).toBe(
      'Wrote 3 of 3 planned rows, in one transaction.\nBackup: /abs/b.json (applied 2026-12-16T22:00:00.000Z)\nDry-run again to confirm: it should read 0 refilled.',
    );
    expect(
      formatApply({
        database: 'd',
        planned: 0,
        written: 0,
        backupFile: null,
        appliedAt: 'x',
      }),
    ).toBe('Nothing to write: every row already holds the computed values.');
  });

  it('reports an undo: a count, a restore, and the dates left alone', () => {
    expect(
      formatUndo({
        apply: false,
        rows: 4,
        restored: 0,
        changedSince: [],
        database: 'd',
      }),
    ).toBe(
      'The backup holds 4 rows. Add --apply to restore them, each only where it still holds the repaired values.',
    );
    expect(
      formatUndo({
        apply: true,
        rows: 4,
        restored: 3,
        changedSince: ['2026-02-12'],
        database: 'd',
      }),
    ).toBe(
      'Restored 3 of 4 rows.\nNot restored, because they no longer hold the repaired values (changed since, or restored already) (1): 2026-02-12',
    );
  });
});
