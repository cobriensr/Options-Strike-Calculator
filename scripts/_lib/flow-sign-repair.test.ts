// @vitest-environment node

/**
 * The pure part of the flow-sign repair (scripts/repair-flow-sign.ts ->
 * ./flow-sign-repair.ts): the frozen old readers, the pin, the kind of change
 * per date and column, the rows a plan writes, the comparison with a reviewed
 * plan, the scope and overnight guards, the arguments and the report. The SQL
 * runs in flow-sign-repair-pglite.test.ts.
 *
 * The fixture day, DAY (a Tuesday in EST, so the checkpoints t1 = 10:00 ET and
 * t2 = 10:30 ET are 15:00Z and 15:30Z), has five premium sources at both
 * checkpoints (S1). NCP is positive on every one, so the old rule calls all five
 * bullish. NCP - NPP is positive on two (SPX Net Flow, SPY Net Flow) and
 * negative on three (Market Tide, QQQ Net Flow, SPY ETF Tide). So:
 *
 *   flow_agreement   old 5, new 3 (the larger side of 2 and 3)
 *   etf divergence   old false (both NCPs positive), new true (SPY Net Flow
 *                    leans bull, SPY ETF Tide bear)
 *   flow_was_directional   old UP, new DOWN: so on a DOWN day old false, new
 *                    true; on an UP day old true, new false
 */

import { describe, expect, it } from 'vitest';

import { labelCompleteness } from '../../api/_lib/build-features-labels.js';
import type { FlowRow } from '../../api/_lib/build-features-types.js';
import {
  checkScopeDates,
  checkScopeShape,
  comparePlan,
  exitCodeOf,
  FLOW_COLUMNS,
  formatApplyReport,
  formatReport,
  formatUndoReport,
  frozenETFDivergence,
  frozenFlowAgreement,
  frozenFlowWasDirectional,
  GUARD_COLUMNS,
  movesOf,
  neonAsleep,
  parseArgs,
  pinOf,
  planDate,
  SET_COLUMNS,
  USAGE,
  WRITE_CHUNK,
  type DateInput,
  type DatePlan,
  type RepairPlan,
  type Values,
} from './flow-sign-repair.js';
import { exitCodeOfUndo } from './repair-files.js';

// ── Fixtures ────────────────────────────────────────────────────────────────

const DAY = '2026-12-01';
const T1 = `${DAY}T15:00:00.000Z`;
const T2 = `${DAY}T15:30:00.000Z`;

type Entry = readonly [source: string, ncp: string | null, npp: string | null];

/** The entries at each of the times (both checkpoints of DAY by default). */
function rowsAt(
  entries: readonly Entry[],
  times: readonly string[] = [T1, T2],
): FlowRow[] {
  return times.flatMap((timestamp) =>
    entries.map(([source, ncp, npp]) => ({ timestamp, source, ncp, npp })),
  );
}

/** The entries at both checkpoints of `date` (a winter date: EST, UTC-5). */
function rowsOn(date: string, entries: readonly Entry[]): FlowRow[] {
  return rowsAt(entries, [`${date}T15:00:00.000Z`, `${date}T15:30:00.000Z`]);
}

const S1: readonly Entry[] = [
  ['market_tide', '100', '300'],
  ['spx_flow', '50', '10'],
  ['spy_flow', '20', '5'],
  ['qqq_flow', '10', '40'],
  ['spy_etf_tide', '30', '90'],
];

/** Market Tide bear (-200) and SPX Net Flow bull (+40): a 1-1 tie, no majority. */
const TIE: readonly Entry[] = [
  ['market_tide', '100', '300'],
  ['spx_flow', '50', '10'],
];

const nulls = (names: readonly string[]): Values =>
  Object.fromEntries(names.map((n) => [n, null]));

/** What the build stored under the old rule for S1 (a DOWN day). */
const OLD_TRAINING: Values = {
  flow_agreement_t1: '5',
  flow_agreement_t2: '5',
  etf_tide_divergence_t1: 'false',
  etf_tide_divergence_t2: 'false',
};

/** The stored label of a DOWN day: 4 of the 9 completeness keys are set. */
const OLD_LABEL: Values = {
  ...nulls(GUARD_COLUMNS.day_labels),
  structure_correct: 'true',
  settlement_direction: 'DOWN',
  range_category: 'NORMAL',
  flow_was_directional: 'false',
  label_completeness: '0.44',
};

/** S1 on `date` (DAY unless a date is given), stored as the old rule built it. */
function input(over: Partial<DateInput> = {}): DateInput {
  const date = over.date ?? DAY;
  return {
    date,
    rows: rowsOn(date, S1),
    training: { ...OLD_TRAINING },
    label: { ...OLD_LABEL },
    ...over,
  };
}

function columnOf(plan: DatePlan, name: string) {
  const found = plan.columns.find((c) => c.column === name);
  if (found == null) throw new Error(`no column ${name} in the plan`);
  return found;
}

function planOf(dates: readonly DatePlan[], includeDrift = false): RepairPlan {
  return { includeDrift, dates: [...dates] };
}

// ── The frozen old readers ──────────────────────────────────────────────────

describe('frozenFlowAgreement (the agreement count of c4d85772d)', () => {
  it.each<[string, readonly Entry[], number]>([
    ['five positive NCPs, whatever the NPP: 5', S1, 5],
    [
      'counts bear on a negative NCP: 2 bull, 1 bear gives 2',
      [
        ['market_tide', '10', '0'],
        ['spx_flow', '10', '0'],
        ['spy_flow', '-10', '0'],
      ],
      2,
    ],
    [
      'a zero NCP counts for neither side',
      [
        ['market_tide', '0', '5'],
        ['spx_flow', '0', '-5'],
      ],
      0,
    ],
    [
      'leaves out a source with a null NPP (the rule needed both)',
      [
        ['market_tide', '10', null],
        ['spx_flow', '10', '0'],
      ],
      1,
    ],
    [
      'leaves out a source with a null NCP',
      [
        ['market_tide', null, '10'],
        ['spx_flow', '10', '0'],
      ],
      1,
    ],
    [
      'reads zero_dte_greek_flow like a premium source: a null NPP leaves it out',
      [
        ['zero_dte_greek_flow', '10', null],
        ['spx_flow', '10', '0'],
      ],
      1,
    ],
  ])('%s', (_label, entries, expected) => {
    expect(frozenFlowAgreement(rowsAt(entries), 600, DAY)).toBe(expected);
  });

  it('is not the new rule: S1 gives 5 here and 3 from computeFlowAgreement', () => {
    const plan = planDate(input(), false);
    expect(columnOf(plan, 'flow_agreement_t1')).toMatchObject({
      oldRule: '5',
      newRule: '3',
    });
  });
});

describe('frozenETFDivergence (the divergence check of c4d85772d)', () => {
  it.each<[string, readonly Entry[], boolean | null]>([
    [
      'opposite NCPs diverge',
      [
        ['spy_flow', '10', '0'],
        ['spy_etf_tide', '-10', '0'],
      ],
      true,
    ],
    [
      'opposite NCPs diverge the other way: SPY Net Flow bearish, ETF Tide bullish',
      [
        ['spy_flow', '-10', '0'],
        ['spy_etf_tide', '10', '0'],
      ],
      true,
    ],
    [
      'the same sign does not',
      [
        ['spy_flow', '10', '0'],
        ['spy_etf_tide', '10', '0'],
      ],
      false,
    ],
    [
      'a zero NCP does not diverge',
      [
        ['spy_flow', '0', '0'],
        ['spy_etf_tide', '-10', '0'],
      ],
      false,
    ],
    [
      'ignores NPP: opposite NCPs diverge though NCP - NPP agrees',
      [
        ['spy_flow', '10', '-100'],
        ['spy_etf_tide', '-10', '-100'],
      ],
      true,
    ],
    [
      'ignores NPP: a null NPP does not make it null',
      [
        ['spy_flow', '10', null],
        ['spy_etf_tide', '-10', null],
      ],
      true,
    ],
    [
      'is null when a NCP is null',
      [
        ['spy_flow', null, '0'],
        ['spy_etf_tide', '-10', '0'],
      ],
      null,
    ],
    ['is null when a source has no candle', [['spy_flow', '10', '0']], null],
  ])('%s', (_label, entries, expected) => {
    expect(frozenETFDivergence(rowsAt(entries), 600, DAY)).toBe(expected);
  });
});

describe('frozenFlowWasDirectional (the label loop of c4d85772d)', () => {
  it.each<[string, readonly Entry[], string, boolean | null]>([
    ['UP majority on an UP day', S1, 'UP', true],
    ['UP majority on a DOWN day', S1, 'DOWN', false],
    [
      'DOWN majority on a DOWN day',
      [
        ['market_tide', '-10', '0'],
        ['spx_flow', '-10', '0'],
        ['spy_flow', '10', '0'],
      ],
      'DOWN',
      true,
    ],
    [
      'a tie is no answer',
      [
        ['market_tide', '10', '0'],
        ['spx_flow', '-10', '0'],
      ],
      'UP',
      null,
    ],
    ['no source is no answer', [], 'UP', null],
    [
      'a zero NCP counts for neither side: one bear and a zero is a DOWN majority',
      [
        ['market_tide', '0', '5'],
        ['spx_flow', '-10', '0'],
      ],
      'DOWN',
      true,
    ],
    [
      'never read NPP: a null NPP still counts',
      [
        ['market_tide', '10', null],
        ['spx_flow', '10', null],
      ],
      'UP',
      true,
    ],
    [
      'skipped only a null NCP',
      [
        ['market_tide', null, '10'],
        ['spx_flow', '10', null],
      ],
      'UP',
      true,
    ],
    [
      'a FLAT day matches no majority',
      [
        ['market_tide', '10', '0'],
        ['spx_flow', '10', '0'],
      ],
      'FLAT',
      false,
    ],
  ])('%s', (_label, entries, settlement, expected) => {
    expect(frozenFlowWasDirectional(rowsAt(entries), DAY, settlement)).toBe(
      expected,
    );
  });

  it('reads 630 minutes ET (10:30), not the 600 checkpoint', () => {
    const rows = [
      ...rowsAt([['market_tide', '10', '0']], [T1]),
      ...rowsAt([['market_tide', '-10', '0']], [T2]),
    ];
    expect(frozenFlowWasDirectional(rows, DAY, 'DOWN')).toBe(true);
  });
});

// ── The pin ─────────────────────────────────────────────────────────────────

describe('pinOf', () => {
  it('is the same for the same rows and settlement, and a 32-character md5', () => {
    expect(pinOf(rowsAt(S1), 'DOWN')).toBe(pinOf(rowsAt(S1), 'DOWN'));
    expect(pinOf(rowsAt(S1), 'DOWN')).toMatch(/^[0-9a-f]{32}$/);
  });

  it('changes when UW restates a value', () => {
    const restated = rowsAt([['market_tide', '100', '300.01'], ...S1.slice(1)]);
    expect(pinOf(restated, 'DOWN')).not.toBe(pinOf(rowsAt(S1), 'DOWN'));
  });

  it('changes when a row is gone, when a timestamp moves, and when a null becomes a value', () => {
    const base = pinOf(rowsAt(S1), 'DOWN');
    expect(pinOf(rowsAt(S1).slice(1), 'DOWN')).not.toBe(base);
    expect(
      pinOf(
        rowsAt(S1).map((r, i) =>
          i === 0 ? { ...r, timestamp: `${DAY}T15:01:00.000Z` } : r,
        ),
        'DOWN',
      ),
    ).not.toBe(base);
    expect(
      pinOf(rowsAt([['market_tide', '100', null], ...S1.slice(1)]), 'DOWN'),
    ).not.toBe(
      pinOf(rowsAt([['market_tide', '100', '0'], ...S1.slice(1)]), 'DOWN'),
    );
  });

  it('changes with the stored settlement direction, and a missing one differs from a stored one', () => {
    const rows = rowsAt(S1);
    expect(pinOf(rows, 'UP')).not.toBe(pinOf(rows, 'DOWN'));
    expect(pinOf(rows, null)).not.toBe(pinOf(rows, 'DOWN'));
  });
});

// ── The kinds of change ─────────────────────────────────────────────────────

describe('planDate: the kind of change, per date and column', () => {
  it('calls a value the build stored under the old rule a sign-rule change, and writes it', () => {
    const plan = planDate(input(), false);

    expect(columnOf(plan, 'flow_agreement_t1')).toEqual({
      table: 'training_features',
      column: 'flow_agreement_t1',
      kind: 'sign-rule',
      reason: null,
      stored: '5',
      oldRule: '5',
      newRule: '3',
      written: true,
    });
    expect(columnOf(plan, 'flow_agreement_t2')).toMatchObject({
      kind: 'sign-rule',
      newRule: '3',
    });
    expect(columnOf(plan, 'etf_tide_divergence_t1')).toMatchObject({
      kind: 'sign-rule',
      stored: 'false',
      newRule: 'true',
    });
    expect(columnOf(plan, 'flow_was_directional')).toMatchObject({
      table: 'day_labels',
      kind: 'sign-rule',
      stored: 'false',
      oldRule: 'false',
      newRule: 'true',
      written: true,
    });
  });

  it('leaves a value that already equals the new rule alone', () => {
    const plan = planDate(
      input({
        training: {
          flow_agreement_t1: '3',
          flow_agreement_t2: '3',
          etf_tide_divergence_t1: 'true',
          etf_tide_divergence_t2: 'true',
        },
        label: { ...OLD_LABEL, flow_was_directional: 'true' },
      }),
      true,
    );

    expect(plan.columns.map((c) => c.kind)).toEqual([
      'unchanged',
      'unchanged',
      'unchanged',
      'unchanged',
      'unchanged',
    ]);
    expect(plan.columns.some((c) => c.written)).toBe(false);
    expect(plan.moves).toEqual([]);
  });

  it('calls a date whose old reading of today’s rows is not what was stored data drift, and holds it', () => {
    // Stored 4: neither the old rule on today's rows (5) nor the new (3).
    const plan = planDate(
      input({ training: { ...OLD_TRAINING, flow_agreement_t1: '4' } }),
      false,
    );

    expect(columnOf(plan, 'flow_agreement_t1')).toMatchObject({
      kind: 'drift',
      stored: '4',
      oldRule: '5',
      newRule: '3',
      written: false,
    });
    const training = plan.moves.find((m) => m.table === 'training_features');
    expect(training?.after.flow_agreement_t1).toBe('4');
  });

  it('writes the drift column only when the plan includes drift', () => {
    const stored = { ...OLD_TRAINING, flow_agreement_t1: '4' };

    const held = planDate(input({ training: stored }), false);
    const written = planDate(input({ training: stored }), true);

    expect(columnOf(held, 'flow_agreement_t1').written).toBe(false);
    expect(columnOf(written, 'flow_agreement_t1')).toMatchObject({
      kind: 'drift',
      written: true,
    });
    expect(
      written.moves.find((m) => m.table === 'training_features')?.after
        .flow_agreement_t1,
    ).toBe('3');
  });

  it('classifies and writes per column: a sign-rule column is written while a drift column on the same date is held', () => {
    const plan = planDate(
      input({
        training: {
          flow_agreement_t1: '5', // old 5: sign rule, written
          flow_agreement_t2: '4', // old 5: drift, held
          etf_tide_divergence_t1: 'true', // new true: unchanged
          etf_tide_divergence_t2: null, // old false: drift, held
        },
      }),
      false,
    );

    expect(plan.columns.slice(0, 4).map((c) => [c.kind, c.written])).toEqual([
      ['sign-rule', true],
      ['drift', false],
      ['unchanged', false],
      ['drift', false],
    ]);
    const move = plan.moves.find((m) => m.table === 'training_features');
    expect(move?.before).toEqual({
      flow_agreement_t1: '5',
      flow_agreement_t2: '4',
      etf_tide_divergence_t1: 'true',
      etf_tide_divergence_t2: null,
    });
    expect(move?.after).toEqual({
      flow_agreement_t1: '3',
      flow_agreement_t2: '4',
      etf_tide_divergence_t1: 'true',
      etf_tide_divergence_t2: null,
    });
  });

  it('writes a computed NULL as NULL: a null NPP on one side makes the new divergence NULL', () => {
    // A null NPP on SPY ETF Tide: the old divergence ignored NPP (false here),
    // the new one is null. Stored false is the old rule's value.
    const rows = rowsAt([
      ['spy_flow', '20', '5'],
      ['spy_etf_tide', '30', null],
    ]);

    const plan = planDate(input({ rows, label: null }), false);

    expect(columnOf(plan, 'etf_tide_divergence_t1')).toMatchObject({
      kind: 'sign-rule',
      stored: 'false',
      oldRule: 'false',
      newRule: null,
      written: true,
    });
    expect(
      plan.moves.find((m) => m.table === 'training_features')?.after
        .etf_tide_divergence_t1,
    ).toBeNull();
  });
});

describe('planDate: what is skipped', () => {
  it('leaves every column alone on a date with no flow_data rows, and says why', () => {
    const plan = planDate(input({ rows: [] }), true);

    expect(plan.columns).toHaveLength(5);
    expect(
      plan.columns.every(
        (c) =>
          c.kind === 'skipped' && c.reason === 'no-flow-rows' && !c.written,
      ),
    ).toBe(true);
    expect(plan.moves).toEqual([]);
  });

  it('leaves the label alone where no settlement_direction is stored, and still repairs the training columns', () => {
    const plan = planDate(
      input({ label: { ...OLD_LABEL, settlement_direction: null } }),
      false,
    );

    expect(columnOf(plan, 'flow_was_directional')).toMatchObject({
      kind: 'skipped',
      reason: 'no-settlement-direction',
      written: false,
    });
    expect(columnOf(plan, 'flow_agreement_t1').written).toBe(true);
    expect(plan.moves.map((m) => m.table)).toEqual(['training_features']);
  });

  it('plans only the columns of the tables that have a row for the date', () => {
    const trainingOnly = planDate(input({ label: null }), false);
    const labelOnly = planDate(input({ training: null }), false);

    expect(trainingOnly.columns.map((c) => c.column)).toEqual(
      FLOW_COLUMNS.filter((c) => c.table === 'training_features').map(
        (c) => c.name,
      ),
    );
    expect(labelOnly.columns.map((c) => c.column)).toEqual([
      'flow_was_directional',
    ]);
    expect(labelOnly.moves.map((m) => m.table)).toEqual(['day_labels']);
  });
});

describe('planDate: the label row', () => {
  it('writes flow_was_directional with a label_completeness recomputed over the nine keys', () => {
    const plan = planDate(input({ rows: rowsAt(TIE) }), false);

    // Tie: the new rule has no majority, so the label becomes NULL and the
    // share of set keys drops from 4/9 to 3/9.
    expect(columnOf(plan, 'flow_was_directional')).toMatchObject({
      kind: 'sign-rule',
      stored: 'false',
      oldRule: 'false',
      newRule: null,
      written: true,
    });
    const move = plan.moves.find((m) => m.table === 'day_labels');
    expect(move?.after).toEqual({
      flow_was_directional: null,
      label_completeness: '0.33',
    });
  });

  it('keeps the completeness at 4/9 when the label only flips', () => {
    const plan = planDate(input(), false);

    const move = plan.moves.find((m) => m.table === 'day_labels');
    expect(move?.after).toEqual({
      flow_was_directional: 'true',
      label_completeness: '0.44',
    });
  });

  it('guards the nine keys and the stored completeness, and writes two columns', () => {
    const plan = planDate(input(), false);

    const move = plan.moves.find((m) => m.table === 'day_labels');
    expect(Object.keys(move?.before ?? {}).sort()).toEqual(
      [...GUARD_COLUMNS.day_labels].sort(),
    );
    expect(Object.keys(move?.after ?? {}).sort()).toEqual(
      [...SET_COLUMNS.day_labels].sort(),
    );
    expect(move?.before.label_completeness).toBe('0.44');
  });

  it('guards exactly the keys labelCompleteness counts, so a key the build adds to it cannot slip past the guard', () => {
    const keys = GUARD_COLUMNS.day_labels.filter(
      (k) => k !== 'label_completeness',
    );

    expect(keys).toHaveLength(9);
    expect(
      labelCompleteness(Object.fromEntries(keys.map((k) => [k, 'x']))),
    ).toBe(1);
    // label_completeness itself is not one of the nine.
    expect(labelCompleteness({ label_completeness: '0.5' })).toBe(0);
  });

  it('counts a stored false as set: a label of false is not a missing key', () => {
    const plan = planDate(
      input({
        rows: rowsAt(TIE),
        label: { ...OLD_LABEL, structure_correct: 'false' },
      }),
      false,
    );

    expect(
      plan.moves.find((m) => m.table === 'day_labels')?.after
        .label_completeness,
    ).toBe('0.33');
  });
});

describe('planDate: the rows a plan writes', () => {
  it('writes the four training columns and the label as one row per table and date, each with the date’s pin', () => {
    const plan = planDate(input(), false);

    expect(plan.pin).toBe(pinOf(rowsAt(S1), 'DOWN'));
    expect(plan.moves.map((m) => [m.table, m.date, m.pin])).toEqual([
      ['training_features', DAY, plan.pin],
      ['day_labels', DAY, plan.pin],
    ]);
    expect(plan.moves[0]?.before).toEqual(OLD_TRAINING);
    expect(plan.moves[0]?.after).toEqual({
      flow_agreement_t1: '3',
      flow_agreement_t2: '3',
      etf_tide_divergence_t1: 'true',
      etf_tide_divergence_t2: 'true',
    });
  });

  it('pins a date with no label row on its rows alone', () => {
    const plan = planDate(input({ label: null }), false);
    expect(plan.pin).toBe(pinOf(rowsAt(S1), null));
  });

  it('flattens a plan into its rows in date order', () => {
    const second = planDate(input({ date: '2026-12-02' }), false);
    const first = planDate(input(), false);

    expect(movesOf(planOf([first, second])).map((m) => m.date)).toEqual([
      DAY,
      DAY,
      '2026-12-02',
      '2026-12-02',
    ]);
  });
});

// ── Comparing a fresh plan with the reviewed one ────────────────────────────

describe('comparePlan', () => {
  const reviewed = (): { rows: ReturnType<typeof movesOf> } => ({
    rows: movesOf(planOf([planDate(input(), false)])),
  });

  it('accepts a fresh plan that writes what the file lists', () => {
    expect(comparePlan(reviewed(), planOf([planDate(input(), false)]))).toEqual(
      [],
    );
  });

  it('names a date whose stored values changed since the dry run', () => {
    const fresh = planOf([
      planDate(
        input({ training: { ...OLD_TRAINING, flow_agreement_t2: '4' } }),
        true,
      ),
    ]);

    const problems = comparePlan(reviewed(), fresh);

    expect(problems.join('\n')).toMatch(
      /training_features 2026-12-01: the stored values changed since the dry run \(flow_agreement_t2 5 then, 4 now\)/,
    );
  });

  it('names a date whose flow_data rows or settlement changed since, though it writes the same values', () => {
    const restated = rowsAt([['market_tide', '100', '301'], ...S1.slice(1)]);

    const problems = comparePlan(
      reviewed(),
      planOf([planDate(input({ rows: restated }), false)]),
    );

    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(
      /training_features 2026-12-01: the flow_data rows or the stored settlement_direction changed since the dry run/,
    );
  });

  it('names a date the fresh plan writes that the file does not list', () => {
    const fresh = planOf([
      planDate(input(), false),
      planDate(input({ date: '2026-12-02' }), false),
    ]);

    const problems = comparePlan(reviewed(), fresh);

    expect(problems.join('\n')).toContain(
      'training_features 2026-12-02 is planned now and is not in the file',
    );
    expect(problems.join('\n')).toContain(
      'day_labels 2026-12-02 is planned now and is not in the file',
    );
  });

  it('names a new value that differs from the file’s', () => {
    // SPX Net Flow's NPP moves to 100: NCP is still positive (the old values
    // are unchanged, so every column is still a sign-rule change), but its
    // NCP - NPP turns bear, and the new agreement is 4, not the file's 3.
    const fresh = planOf([
      planDate(
        input({
          rows: rowsAt([
            ['market_tide', '100', '300'],
            ['spx_flow', '50', '100'],
            ['spy_flow', '20', '5'],
            ['qqq_flow', '10', '40'],
            ['spy_etf_tide', '30', '90'],
          ]),
        }),
        false,
      ),
    ]);

    const problems = comparePlan(reviewed(), fresh);

    expect(problems.join('\n')).toMatch(
      /training_features 2026-12-01: the new values differ from the file's/,
    );
  });

  it('names a listed date that is no longer read, and one that holds other values than the file writes', () => {
    expect(comparePlan(reviewed(), planOf([])).join('\n')).toContain(
      'training_features 2026-12-01 is in the file and is no longer planned (it is no longer read)',
    );

    const other = planOf([
      planDate(
        input({
          training: {
            flow_agreement_t1: '1',
            flow_agreement_t2: '1',
            etf_tide_divergence_t1: 'true',
            etf_tide_divergence_t2: 'true',
          },
          rows: rowsAt(S1),
        }),
        false,
      ),
    ]);
    expect(comparePlan(reviewed(), other).join('\n')).toContain(
      'it holds other values than the file writes',
    );
  });

  it('accepts a date that already holds the file’s new values: a second apply writes nothing', () => {
    const applied = planDate(
      input({
        training: {
          flow_agreement_t1: '3',
          flow_agreement_t2: '3',
          etf_tide_divergence_t1: 'true',
          etf_tide_divergence_t2: 'true',
        },
        label: {
          ...OLD_LABEL,
          flow_was_directional: 'true',
          label_completeness: '0.44',
        },
      }),
      false,
    );

    expect(comparePlan(reviewed(), planOf([applied]))).toEqual([]);
  });
});

// ── The scope and the clock ─────────────────────────────────────────────────

/** A scope with every bound open, except the ones given. */
const scope = (over: Partial<Record<'date' | 'since' | 'until', string>>) => ({
  date: null,
  since: null,
  until: null,
  ...over,
});

describe('checkScopeShape', () => {
  it.each([
    ['every date with no --until', scope({})],
    ['--since with no --until', scope({ since: '2026-12-01' })],
  ])('refuses a run over more than one date: %s', (_label, s) => {
    expect(() => checkScopeShape(s)).toThrow(
      /A run over more than one date needs --until/,
    );
  });

  it.each([
    ['one --date', scope({ date: '2026-12-01' })],
    [
      '--since and --until naming one date',
      scope({ since: '2026-12-01', until: '2026-12-01' }),
    ],
    ['--until alone', scope({ until: '2026-12-11' })],
    ['a range', scope({ since: '2026-12-01', until: '2026-12-11' })],
  ])('accepts %s', (_label, s) => {
    expect(() => checkScopeShape(s)).not.toThrow();
  });

  it('refuses a --since after --until', () => {
    expect(() =>
      checkScopeShape(scope({ since: '2026-12-09', until: '2026-12-01' })),
    ).toThrow(/--since 2026-12-09 is after --until 2026-12-01/);
  });
});

describe('checkScopeDates', () => {
  const TODAY = '2026-12-14';

  it.each([
    ['--date of today', scope({ date: TODAY })],
    ['--date of a later day', scope({ date: '2026-12-15' })],
    ['--until of today', scope({ until: TODAY })],
    [
      '--until of a later day',
      scope({ since: '2026-12-01', until: '2027-01-02' }),
    ],
  ])('refuses %s: today’s flow_data still changes', (_label, s) => {
    expect(() => checkScopeDates(s, TODAY)).toThrow(
      /is today or later: today's flow_data still changes/,
    );
  });

  it.each([
    ['--date of yesterday', scope({ date: '2026-12-13' })],
    ['--until of yesterday', scope({ until: '2026-12-13' })],
    [
      'a range ending before today',
      scope({ since: '2026-12-01', until: '2026-12-11' }),
    ],
  ])('accepts %s', (_label, s) => {
    expect(() => checkScopeDates(s, TODAY)).not.toThrow();
  });
});

describe('neonAsleep', () => {
  it.each([
    // December, CST (UTC-6): 18:00 CT is 00:00Z, 05:00 CT is 11:00Z.
    ['2026-12-14T23:59:00Z', false], // 17:59 CT
    ['2026-12-15T00:00:00Z', true], // 18:00 CT
    ['2026-12-15T10:59:00Z', true], // 04:59 CT
    ['2026-12-15T11:00:00Z', false], // 05:00 CT
    ['2026-12-14T18:00:00Z', false], // 12:00 CT: midday
    // July, CDT (UTC-5): 18:00 CT is 23:00Z, 05:00 CT is 10:00Z.
    ['2026-07-14T22:59:00Z', false], // 17:59 CT
    ['2026-07-14T23:00:00Z', true], // 18:00 CT
    ['2026-07-15T09:59:00Z', true], // 04:59 CT
    ['2026-07-15T10:00:00Z', false], // 05:00 CT
    // Not the UTC hour: 20:00Z is 14:00 CT in winter, and 04:00Z is 22:00 CT.
    ['2026-12-14T20:00:00Z', false],
    ['2026-12-15T04:00:00Z', true],
    // Midnight CT, which some ICU builds print as hour 24.
    ['2026-12-15T06:00:00Z', true],
  ])('at %s the answer is %s', (instant, asleep) => {
    expect(neonAsleep(new Date(instant))).toBe(asleep);
  });
});

// ── The arguments ───────────────────────────────────────────────────────────

describe('parseArgs', () => {
  it('defaults to a dry run with drift held, and the backup directory', () => {
    expect(parseArgs(['--until', '2026-12-11'])).toEqual({
      apply: false,
      all: false,
      includeDrift: false,
      date: null,
      since: null,
      until: '2026-12-11',
      planFile: null,
      undoFile: null,
      backupDir: 'docs/tmp/flow-sign-repair',
      allowNight: false,
      envFile: null,
      help: false,
    });
  });

  it('reads --allow-night with a dry run, an apply and an undo', () => {
    expect(parseArgs(['--until', '2026-12-11', '--allow-night'])).toMatchObject(
      { allowNight: true },
    );
    expect(
      parseArgs(['--apply', '--plan', 'p.json', '--allow-night']),
    ).toMatchObject({ allowNight: true, apply: true });
    expect(
      parseArgs(['--undo-file', 'b.json', '--apply', '--allow-night']),
    ).toMatchObject({ allowNight: true, undoFile: 'b.json' });
  });

  it('reads the scope, --include-drift, --backup-dir and --env-file', () => {
    expect(
      parseArgs([
        '--since',
        '2026-12-01',
        '--until',
        '2026-12-11',
        '--include-drift',
        '--backup-dir',
        'out',
        '--env-file',
        'other/.env.local',
      ]),
    ).toMatchObject({
      since: '2026-12-01',
      until: '2026-12-11',
      includeDrift: true,
      backupDir: 'out',
      envFile: 'other/.env.local',
    });
  });

  it('reads an apply of a plan, and --all with it', () => {
    expect(parseArgs(['--apply', '--plan', 'p.json', '--all'])).toMatchObject({
      apply: true,
      planFile: 'p.json',
      all: true,
    });
  });

  it('reads an undo', () => {
    expect(parseArgs(['--undo-file', 'b.json', '--apply'])).toMatchObject({
      undoFile: 'b.json',
      apply: true,
    });
  });

  it('answers --help and -h without checking the rest', () => {
    expect(parseArgs(['--help', '--apply']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
  });

  it.each([
    [['--apply'], /Refusing to apply without --plan/],
    [['--all'], /--all only confirms --apply --plan/],
    [['--all', '--plan', 'p.json'], /--all only confirms --apply --plan/],
    [['--dry-run', '--apply', '--plan', 'p.json'], /contradict/],
    [
      ['--date', '2026-12-01', '--since', '2026-11-01'],
      /--date cannot be combined/,
    ],
    [
      ['--plan', 'p.json', '--date', '2026-12-01'],
      /--plan names its own scope/,
    ],
    [
      ['--plan', 'p.json', '--undo-file', 'b.json'],
      /--plan names its own scope/,
    ],
    [
      ['--undo-file', 'b.json', '--until', '2026-12-11'],
      /--undo-file restores a backup/,
    ],
    [
      ['--apply', '--plan', 'p.json', '--include-drift'],
      /--include-drift belongs to a dry run/,
    ],
    [
      ['--include-drift', '--plan', 'p.json'],
      /--include-drift belongs to a dry run/,
    ],
    [
      ['--undo-file', 'b.json', '--include-drift'],
      /--undo-file restores a backup/,
    ],
    [['--date'], /--date needs a value/],
    [['--date', '2026-02-30'], /must be a real date/],
    [['--plan'], /--plan needs a value/],
    [['--nope'], /unknown argument --nope/],
    [['--since', '2026-12-09', '--until', '2026-12-01'], /is after --until/],
    [[], /needs --until/],
    [['--since', '2026-12-01'], /needs --until/],
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('accepts a dry run of one date and of a dated range', () => {
    expect(() => parseArgs(['--date', '2026-12-01'])).not.toThrow();
    expect(() => parseArgs(['--until', '2026-12-11'])).not.toThrow();
  });

  it('lets --plan without --apply through: it only checks the file', () => {
    expect(parseArgs(['--plan', 'p.json']).planFile).toBe('p.json');
  });

  it('has a usage text that names the tool, the scope rule and the overnight guard', () => {
    expect(USAGE).toContain('Usage: npx tsx scripts/repair-flow-sign.ts');
    expect(USAGE).toContain('--until');
    expect(USAGE).toContain('18:00 to 05:00 CT');
    expect(USAGE).toContain('--include-drift');
  });

  it('documents --allow-night as the owner-approved overnight override, with its reason', () => {
    expect(USAGE).toMatch(
      /--allow-night\s+run 18:00 to 05:00 CT too[\s\S]*wakes Neon on purpose/,
    );
  });
});

// ── The report ──────────────────────────────────────────────────────────────

describe('formatReport', () => {
  const plan = (): RepairPlan =>
    planOf([
      planDate(input(), false),
      planDate(
        input({
          date: '2026-12-02',
          training: { ...OLD_TRAINING, flow_agreement_t1: '4' },
        }),
        false,
      ),
      planDate(input({ date: '2026-12-03', rows: [] }), false),
      planDate(
        input({
          date: '2026-12-04',
          label: { ...OLD_LABEL, settlement_direction: null },
        }),
        false,
      ),
    ]);

  const report = (): string =>
    formatReport({
      plan: plan(),
      scope: { date: null, since: null, until: '2026-12-11' },
      planFile: 'docs/tmp/flow-sign-repair/dry-run-x.json',
    });

  it('counts each kind per column', () => {
    const text = report();
    expect(text).toContain('Scope: first..2026-12-11, drift held');
    expect(text).toContain(
      'flow_agreement_t1: 0 unchanged, 2 sign-rule, 1 drift, 1 skipped; 2 written',
    );
    expect(text).toContain(
      'flow_was_directional: 0 unchanged, 2 sign-rule, 0 drift, 2 skipped; 2 written',
    );
  });

  it('shows a sign-rule change as old then new, and a drift with its three values', () => {
    const text = report();
    expect(text).toContain('2026-12-01  flow_agreement_t1: 5 -> 3');
    expect(text).toContain(
      '2026-12-01  flow_was_directional: false -> true (label_completeness 0.44 -> 0.44)',
    );
    expect(text).toContain(
      "2026-12-02  flow_agreement_t1: stored 4, old rule on today's rows 5, new rule 3 (held)",
    );
  });

  it('lists the skipped dates by reason and ends with the plan file', () => {
    const text = report();
    expect(text).toContain(
      'No flow_data rows, every column left alone (1): 2026-12-03',
    );
    expect(text).toContain(
      'No stored settlement_direction, label left alone (1): 2026-12-04',
    );
    expect(text).toContain(
      'Plan file: docs/tmp/flow-sign-repair/dry-run-x.json',
    );
  });

  it('says drift is included when the plan includes it, and marks the drift written', () => {
    const text = formatReport({
      plan: {
        ...plan(),
        includeDrift: true,
        dates: [
          planDate(
            input({ training: { ...OLD_TRAINING, flow_agreement_t1: '4' } }),
            true,
          ),
        ],
      },
      scope: { date: DAY, since: null, until: null },
      planFile: null,
    });
    expect(text).toContain('Scope: 2026-12-01, drift included');
    expect(text).toContain('(written)');
    expect(text).not.toContain('Plan file');
  });

  it('prints counts, dates and small integers and booleans, never a premium value', () => {
    const text = report();
    expect(text).not.toMatch(/\b300\b|\b100\b/);
  });
});

describe('the apply and undo reports and exit codes', () => {
  it('says there was nothing to write', () => {
    expect(
      formatApplyReport({
        backupFile: null,
        planned: 0,
        written: 0,
        changedSinceRead: [],
      }),
    ).toBe('Nothing to write: every date is already right.');
  });

  it('names the rows an apply left alone, and exits 1', () => {
    const applied = {
      backupFile: 'b.json',
      planned: 3,
      written: 2,
      changedSinceRead: [{ table: 'day_labels' as const, date: DAY }],
    };
    const text = formatApplyReport(applied);
    expect(text).toContain('Wrote 2 of 3 planned rows.');
    expect(text).toContain('Backup: b.json');
    expect(text).toContain(
      'Changed since the read, not written (1): day_labels 2026-12-01',
    );
    const result = {
      apply: true,
      plan: planOf([]),
      scope: { date: null, since: null, until: null },
      backupFile: 'b.json',
      planFile: 'p.json',
      applied,
      database: 'h/db',
    };
    expect(exitCodeOf(result)).toBe(1);
    expect(
      exitCodeOf({
        ...result,
        applied: { ...applied, written: 3, changedSinceRead: [] },
      }),
    ).toBe(0);
    expect(exitCodeOf({ ...result, applied: null })).toBe(0);
  });

  it('counts an undo without --apply, and reports one that restored fewer rows than the file holds', () => {
    expect(
      formatUndoReport({
        apply: false,
        rows: 4,
        restored: 0,
        changedSince: [],
        database: 'h/db',
      }),
    ).toMatch(/The backup holds 4 rows\. Add --apply/);
    const undone = {
      apply: true,
      rows: 4,
      restored: 3,
      changedSince: [{ table: 'training_features' as const, date: DAY }],
      database: 'h/db',
    };
    expect(formatUndoReport(undone)).toContain(
      'Changed since the repair, not restored (1): training_features 2026-12-01',
    );
    expect(exitCodeOfUndo(undone)).toBe(1);
    expect(exitCodeOfUndo({ ...undone, restored: 4, changedSince: [] })).toBe(
      0,
    );
    expect(exitCodeOfUndo({ ...undone, apply: false })).toBe(0);
  });

  it('writes 500 rows to a statement', () => {
    expect(WRITE_CHUNK).toBe(500);
  });
});
