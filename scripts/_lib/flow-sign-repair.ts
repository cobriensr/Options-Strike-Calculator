/**
 * The repair of the flow columns stored before the build scored a premium
 * source by NCP - NPP (spec: docs/superpowers/specs/2026-12-14-flow-sign-readers.md,
 * phase 2). Logic for scripts/repair-flow-sign.ts; it lives here so vitest
 * covers it (scripts/_lib/**).
 *
 * Why. Until phase 1, the build called a premium source bullish when its NCP
 * was above zero. UW's NCP is net call premium; the day leans bullish when call
 * buying beats put buying, which is NCP - NPP above zero. So the five columns
 * below hold the old rule's values for every date built before the deploy:
 *   training_features.flow_agreement_t1, flow_agreement_t2,
 *                     etf_tide_divergence_t1, etf_tide_divergence_t2
 *   day_labels.flow_was_directional (and label_completeness, which counts it)
 * This sets them to what the build computes now.
 *
 * The one input is the database: each date's `flow_data` rows for the agreement
 * sources, and the stored `day_labels.settlement_direction`. The new values come
 * from the build's own functions (`computeFlowAgreement`, `computeETFDivergence`,
 * `flowWasDirectional`, `labelCompleteness`), called on the rows the build reads,
 * so the two cannot diverge. The tool never calls UW.
 *
 * The kind of change, for each date and column. The plan computes three values:
 * what is stored, what the OLD rule gives on today's rows (the frozen copies of
 * the three old readers below, used only to classify), and what the new rule
 * gives on today's rows.
 * - unchanged: the new value is the stored one. Nothing is written.
 * - sign-rule: the old rule on today's rows is the stored value, and the new
 *   value differs. The sign rule is the only reason the value moves. Written.
 * - drift: the old rule on today's rows is not the stored value, so `flow_data`
 *   changed after the date was built (a restatement, a refill, rows gone). Held
 *   and listed, unless the dry run was given `--include-drift`. The plan file
 *   records whether drift is included, and an apply takes that from the plan,
 *   never from its own command line.
 * - skipped: the date has no `flow_data` rows for the agreement sources, so every
 *   column on it is left alone (the new agreement would be 0 over a stored value
 *   whose rows are gone). The label is also left alone where no
 *   `settlement_direction` is stored, since the build sets it only with an outcome.
 * The kind, and the write, are per date and column, not per date.
 *
 * Exact writes. A repair writes the values it computes, not COALESCE: a computed
 * NULL (a tie day's label, a null NPP) becomes NULL. `label_completeness` is
 * recomputed with `labelCompleteness` over the nine keys wherever the label is
 * written.
 *
 * The pin. Each date carries the md5 of its `flow_data` rows' text (source,
 * timestamp, ncp, npp, ordered by source and timestamp) and of the stored
 * settlement_direction. `flow_data` is upserted as UW restates, so a count and a
 * newest timestamp would miss a changed value. A date's rows are read in one
 * query, so the rows and the pin are one snapshot.
 *
 * The scope. `--date`, `--since` and `--until` narrow the dates; `--until` is
 * required for any run over more than one date, set to the last session before
 * the deploy of phase 1 (a date built after it already holds the new rule, and
 * "the old rule on today's rows equals the stored value" proves nothing there).
 * A `--date` or `--until` of today or later is refused: today's `flow_data` still
 * changes (`build-features` runs at 14:45 CT, `reconcile-zero-dte-greek-flow`
 * restates the session at 16:05 CT).
 *
 * The overnight guard. The tool refuses to run from 18:00 to 05:00 CT, when Neon
 * sleeps and a query would wake it (the hours are `NIGHT_START_HOUR_CT` and
 * `NIGHT_END_HOUR_CT` in api/_lib/futures-night.ts, mirrored by
 * uw-stream/src/night_window.py). `neonAsleep` takes the instant; the runs read
 * the clock once.
 *
 * The run. A dry run is the default: it reads the database and writes a plan
 * file under the backup directory and nothing to the database. `--apply --plan F`
 * refuses at once if F was written for another database (host and name), or if
 * F's scope covers more than one date and `--all` is not also given. It plans
 * afresh over F's scope (with F's drift choice) and refuses unless every row F
 * lists has the same stored values, new values and pin (a row that already holds
 * F's new values is fine: a second apply writes nothing). It then writes a backup
 * file (with `wx`: an existing file is never overwritten, and the run stops
 * before any write) and writes the rows, 500 to a statement, in one transaction
 * over both tables, each only where its table's guarded columns still hold the
 * values the read found. A row that changed since is listed and left alone. A
 * failure rolls the whole transaction back, so nothing is half written, and says
 * so, with the backup and the undo command. `--undo-file F --apply` restores a
 * backup, each row only where it still holds the repaired values, and refuses a
 * backup written for another database.
 *
 * The tool prints or writes no name derived from DATABASE_URL (`host/name`, see
 * `databaseOf` in db-host.ts) until a query on it has succeeded.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

import {
  computeETFDivergence,
  computeFlowAgreement,
  flowWasDirectional,
} from '../../api/_lib/build-features-flow.js';
import { labelCompleteness } from '../../api/_lib/build-features-labels.js';
import {
  AGREEMENT_SOURCES,
  CHECKPOINTS,
  findNearestCandle,
  num,
  type FlowRow,
} from '../../api/_lib/build-features-types.js';
import { getDb, withDbRetry } from '../../api/_lib/db.js';
import {
  NIGHT_END_HOUR_CT,
  NIGHT_START_HOUR_CT,
} from '../../api/_lib/futures-night.js';
import { getCTTime, getETDateStr } from '../../src/utils/timezone.js';
import { databaseOf, NO_DATABASE } from './db-host.js';

type Sql = ReturnType<typeof getDb>;

/** Where the plan and backup files go, relative to the working directory. */
export const BACKUP_DIR = 'docs/tmp/flow-sign-repair';
/** Rows per UPDATE (R5). */
export const WRITE_CHUNK = 500;
/** A report line names at most this many dates; the count says the rest. */
const LISTED = 12;

// ── The columns ─────────────────────────────────────────────────────────────

export type Table = 'training_features' | 'day_labels';
/** A column's value as text, or NULL: what is stored, planned and written. */
export type Cell = string | null;
export type Values = Record<string, Cell>;

interface ColumnSpec {
  name: string;
  sqlType: 'integer' | 'boolean' | 'numeric' | 'text';
}

/** The four training_features columns: read, guarded and set. */
const TRAINING_COLUMNS: readonly ColumnSpec[] = [
  { name: 'flow_agreement_t1', sqlType: 'integer' },
  { name: 'flow_agreement_t2', sqlType: 'integer' },
  { name: 'etf_tide_divergence_t1', sqlType: 'boolean' },
  { name: 'etf_tide_divergence_t2', sqlType: 'boolean' },
];

/** The two day_labels columns the repair sets. */
const LABEL_SET_COLUMNS: readonly ColumnSpec[] = [
  { name: 'flow_was_directional', sqlType: 'boolean' },
  { name: 'label_completeness', sqlType: 'numeric' },
];

/**
 * The day_labels columns an apply guards: the nine keys `labelCompleteness`
 * counts (a new completeness is only right while they hold what the read found)
 * and `label_completeness` itself. `settlement_direction` is one of the nine.
 * flow-sign-repair.test.ts pins that these are exactly the keys the function
 * reads.
 */
const LABEL_GUARD_COLUMNS: readonly ColumnSpec[] = [
  { name: 'structure_correct', sqlType: 'boolean' },
  { name: 'charm_diverged', sqlType: 'boolean' },
  { name: 'naive_charm_signal', sqlType: 'text' },
  { name: 'spx_flow_signal', sqlType: 'text' },
  { name: 'market_tide_signal', sqlType: 'text' },
  { name: 'gex_signal', sqlType: 'text' },
  { name: 'settlement_direction', sqlType: 'text' },
  { name: 'range_category', sqlType: 'text' },
  ...LABEL_SET_COLUMNS,
];

/** For each table, the columns an apply sets and the columns it guards. */
const TABLE_SPECS: Record<
  Table,
  { set: readonly ColumnSpec[]; guard: readonly ColumnSpec[] }
> = {
  training_features: { set: TRAINING_COLUMNS, guard: TRAINING_COLUMNS },
  day_labels: { set: LABEL_SET_COLUMNS, guard: LABEL_GUARD_COLUMNS },
};
const TABLE_ORDER: readonly Table[] = ['training_features', 'day_labels'];

const namesOf = (columns: readonly ColumnSpec[]): string[] =>
  columns.map((c) => c.name);

export const SET_COLUMNS: Record<Table, readonly string[]> = {
  training_features: namesOf(TRAINING_COLUMNS),
  day_labels: namesOf(LABEL_SET_COLUMNS),
};
export const GUARD_COLUMNS: Record<Table, readonly string[]> = {
  training_features: namesOf(TRAINING_COLUMNS),
  day_labels: namesOf(LABEL_GUARD_COLUMNS),
};

/** The five columns the repair classifies, in report order. */
export const FLOW_COLUMNS: ReadonlyArray<{ table: Table; name: string }> = [
  ...namesOf(TRAINING_COLUMNS).map((name) => ({
    table: 'training_features' as const,
    name,
  })),
  { table: 'day_labels' as const, name: 'flow_was_directional' },
];

// ── The frozen old readers ──────────────────────────────────────────────────
//
// Copied verbatim from c4d85772d (the commit before the build scored NCP - NPP),
// each only renamed, and used only to classify a change: whether a stored value
// is what the OLD rule gives on today's rows. They differ on nulls, so one shared
// copy would misclassify: the agreement count skips a source with a null NCP or
// a null NPP; the label loop never selected NPP, so it skips only a null NCP; and
// the divergence check ignores NPP. They are pinned by their own tests in
// flow-sign-repair.test.ts. Never edit them to follow the build.

/** The agreement count of c4d85772d (`computeFlowAgreement`). */
export function frozenFlowAgreement(
  allFlowRows: FlowRow[],
  targetMinutes: number,
  dateStr: string,
): number {
  let bullish = 0;
  let bearish = 0;

  for (const source of AGREEMENT_SOURCES) {
    const sourceRows = allFlowRows.filter((r) => r.source === source);
    const candle = findNearestCandle(sourceRows, targetMinutes, dateStr);
    if (!candle) continue;

    const ncp = num(candle.ncp);
    const npp = num(candle.npp);
    if (ncp == null || npp == null) continue;

    if (ncp > 0) bullish++;
    else if (ncp < 0) bearish++;
  }

  return Math.max(bullish, bearish);
}

/** The divergence check of c4d85772d (`computeETFDivergence`). */
export function frozenETFDivergence(
  allFlowRows: FlowRow[],
  targetMinutes: number,
  dateStr: string,
): boolean | null {
  const spyNet = findNearestCandle(
    allFlowRows.filter((r) => r.source === 'spy_flow'),
    targetMinutes,
    dateStr,
  );
  const spyETF = findNearestCandle(
    allFlowRows.filter((r) => r.source === 'spy_etf_tide'),
    targetMinutes,
    dateStr,
  );

  if (!spyNet || !spyETF) return null;
  const netNcp = num(spyNet.ncp);
  const etfNcp = num(spyETF.ncp);
  if (netNcp == null || etfNcp == null) return null;

  return (netNcp > 0 && etfNcp < 0) || (netNcp < 0 && etfNcp > 0);
}

/**
 * The label loop of c4d85772d (the `flow_was_directional` block of
 * `extractLabelsForDate`): the majority side at 630 minutes ET against the
 * settlement direction. `allFlowT2` is every source's row of the date.
 */
export function frozenFlowWasDirectional(
  allFlowT2: FlowRow[],
  dateStr: string,
  settlementDirection: string,
): boolean | null {
  let bullishCount = 0;
  let bearishCount = 0;

  for (const source of AGREEMENT_SOURCES) {
    const sourceRows = allFlowT2.filter((r) => r.source === source);
    const candle = findNearestCandle(sourceRows, 630, dateStr);
    if (!candle) continue;
    const ncp = num(candle.ncp);
    if (ncp == null) continue;
    if (ncp > 0) bullishCount++;
    else if (ncp < 0) bearishCount++;
  }

  const flowDirection =
    bullishCount > bearishCount
      ? 'UP'
      : bearishCount > bullishCount
        ? 'DOWN'
        : null;
  return flowDirection != null ? flowDirection === settlementDirection : null;
}

// ── The pin ─────────────────────────────────────────────────────────────────

/**
 * The md5 of a date's `flow_data` rows' text, in the order given (the read
 * orders them by source and timestamp), and of the stored settlement direction.
 * A pin from the dry run that is not the pin at apply means the rows or the
 * direction changed in between, though the values they give may not have.
 */
export function pinOf(
  rows: readonly FlowRow[],
  settlementDirection: string | null,
): string {
  // md5 is the spec's choice and enough here: it detects a change, it guards
  // nothing against an attacker.
  // eslint-disable-next-line sonarjs/hashing
  const hash = createHash('md5');
  for (const r of rows) {
    hash.update(
      `${r.source}|${r.timestamp}|${r.ncp ?? 'NULL'}|${r.npp ?? 'NULL'}\n`,
    );
  }
  hash.update(`settlement|${settlementDirection ?? 'NULL'}`);
  return hash.digest('hex');
}

// ── The plan ────────────────────────────────────────────────────────────────

const DateText = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Pin = z.string().regex(/^[0-9a-f]{32}$/);
const NullableText = z.string().nullable();
const valuesOf = (columns: readonly ColumnSpec[]) =>
  z.strictObject(
    Object.fromEntries(columns.map((c) => [c.name, NullableText])),
  );

/**
 * One row of a plan or a backup: what a guarded UPDATE moves in one table, one
 * date. `before` holds the table's guard columns as the read found them, `after`
 * the columns the UPDATE sets. In training_features the two cover the same four
 * columns, a held one keeping its stored value.
 */
const RowSchema = z.discriminatedUnion('table', [
  z.strictObject({
    table: z.literal('training_features'),
    date: DateText,
    pin: Pin,
    before: valuesOf(TRAINING_COLUMNS),
    after: valuesOf(TRAINING_COLUMNS),
  }),
  z.strictObject({
    table: z.literal('day_labels'),
    date: DateText,
    pin: Pin,
    before: valuesOf(LABEL_GUARD_COLUMNS),
    after: valuesOf(LABEL_SET_COLUMNS),
  }),
]);
export type MoveRow = z.infer<typeof RowSchema>;

export type Kind = 'unchanged' | 'sign-rule' | 'drift' | 'skipped';
export type SkipReason = 'no-flow-rows' | 'no-settlement-direction';

/** A skip reason in words, for a message. */
const SKIP_TEXT: Record<SkipReason, string> = {
  'no-flow-rows': 'no flow_data rows',
  'no-settlement-direction': 'no stored settlement_direction',
};

export interface ColumnPlan {
  table: Table;
  column: string;
  kind: Kind;
  /** Why a skipped column is skipped; null for the other kinds. */
  reason: SkipReason | null;
  stored: Cell;
  /** The old rule on today's rows; null for a skipped column (not computed). */
  oldRule: Cell;
  /** The new rule on today's rows; null for a skipped column (not computed). */
  newRule: Cell;
  written: boolean;
}

/** What the read found for one date. A table with no row for the date is null. */
export interface DateInput {
  date: string;
  /** Today's `flow_data` rows of the agreement sources. */
  rows: FlowRow[];
  training: Values | null;
  label: Values | null;
}

export interface DatePlan {
  date: string;
  pin: string;
  /** The stored values the plan read, by table. */
  stored: { training: Values | null; label: Values | null };
  columns: ColumnPlan[];
  /** The rows to write: at most one per table. */
  moves: MoveRow[];
}

export interface RepairPlan {
  includeDrift: boolean;
  dates: DatePlan[];
}

const boolText = (value: boolean | null): Cell =>
  value == null ? null : String(value);

/** The two readings of one training column, on today's rows. */
interface Reader {
  name: string;
  oldRule: (rows: FlowRow[], date: string) => Cell;
  newRule: (rows: FlowRow[], date: string) => Cell;
}

const T1 = CHECKPOINTS[0].minutes;
const T2 = CHECKPOINTS[1].minutes;

/** The readers of the four training columns, in column order. */
const TRAINING_READERS: readonly Reader[] = [
  {
    name: 'flow_agreement_t1',
    oldRule: (rows, date) => String(frozenFlowAgreement(rows, T1, date)),
    newRule: (rows, date) => String(computeFlowAgreement(rows, T1, date)),
  },
  {
    name: 'flow_agreement_t2',
    oldRule: (rows, date) => String(frozenFlowAgreement(rows, T2, date)),
    newRule: (rows, date) => String(computeFlowAgreement(rows, T2, date)),
  },
  {
    name: 'etf_tide_divergence_t1',
    oldRule: (rows, date) => boolText(frozenETFDivergence(rows, T1, date)),
    newRule: (rows, date) => boolText(computeETFDivergence(rows, T1, date)),
  },
  {
    name: 'etf_tide_divergence_t2',
    oldRule: (rows, date) => boolText(frozenETFDivergence(rows, T2, date)),
    newRule: (rows, date) => boolText(computeETFDivergence(rows, T2, date)),
  },
];

/** One column's kind and whether it is written, from its three values. */
function decide(
  stored: Cell,
  oldRule: Cell,
  newRule: Cell,
  includeDrift: boolean,
): { kind: Kind; written: boolean } {
  if (newRule === stored) return { kind: 'unchanged', written: false };
  if (oldRule === stored) return { kind: 'sign-rule', written: true };
  return { kind: 'drift', written: includeDrift };
}

function skipped(
  table: Table,
  column: string,
  stored: Cell,
  reason: SkipReason,
): ColumnPlan {
  return {
    table,
    column,
    kind: 'skipped',
    reason,
    stored,
    oldRule: null,
    newRule: null,
    written: false,
  };
}

/** `names` taken from `from`, a column the read did not find as NULL. */
function pickValues(from: Values, names: readonly string[]): Values {
  return Object.fromEntries(names.map((n) => [n, from[n] ?? null]));
}

/**
 * Plan one date. Pure: the rows and the stored values are its only input. The
 * stored rows of a table that has none for the date are null, and that table is
 * left out.
 */
export function planDate(input: DateInput, includeDrift: boolean): DatePlan {
  const { date, rows, training, label } = input;
  const settlement = label?.settlement_direction ?? null;
  const pin = pinOf(rows, settlement);
  const noRows = rows.length === 0;
  const columns: ColumnPlan[] = [];

  if (training != null) {
    for (const reader of TRAINING_READERS) {
      const stored = training[reader.name] ?? null;
      if (noRows) {
        columns.push(
          skipped('training_features', reader.name, stored, 'no-flow-rows'),
        );
        continue;
      }
      const oldRule = reader.oldRule(rows, date);
      const newRule = reader.newRule(rows, date);
      columns.push({
        table: 'training_features',
        column: reader.name,
        reason: null,
        stored,
        oldRule,
        newRule,
        ...decide(stored, oldRule, newRule, includeDrift),
      });
    }
  }

  if (label != null) {
    const stored = label.flow_was_directional ?? null;
    if (noRows) {
      columns.push(
        skipped('day_labels', 'flow_was_directional', stored, 'no-flow-rows'),
      );
    } else if (settlement == null) {
      columns.push(
        skipped(
          'day_labels',
          'flow_was_directional',
          stored,
          'no-settlement-direction',
        ),
      );
    } else {
      const oldRule = boolText(
        frozenFlowWasDirectional(rows, date, settlement),
      );
      const newRule = boolText(flowWasDirectional(rows, date, settlement));
      columns.push({
        table: 'day_labels',
        column: 'flow_was_directional',
        reason: null,
        stored,
        oldRule,
        newRule,
        ...decide(stored, oldRule, newRule, includeDrift),
      });
    }
  }

  return {
    date,
    pin,
    stored: {
      training: training == null ? null : { ...training },
      label: label == null ? null : { ...label },
    },
    columns,
    moves: movesOfDate(date, pin, columns, training, label),
  };
}

/** The rows a date writes: one per table with a written column. */
function movesOfDate(
  date: string,
  pin: string,
  columns: readonly ColumnPlan[],
  training: Values | null,
  label: Values | null,
): MoveRow[] {
  const moves: MoveRow[] = [];

  const trainingColumns = columns.filter(
    (c) => c.table === 'training_features',
  );
  if (training != null && trainingColumns.some((c) => c.written)) {
    const before = pickValues(training, SET_COLUMNS.training_features);
    const after = { ...before };
    for (const c of trainingColumns) {
      if (c.written) after[c.column] = c.newRule;
    }
    moves.push({ table: 'training_features', date, pin, before, after });
  }

  const labelColumn = columns.find((c) => c.table === 'day_labels');
  if (label != null && labelColumn?.written === true) {
    const before = pickValues(label, GUARD_COLUMNS.day_labels);
    // The nine keys with the new flow_was_directional: a false is a set key.
    const completeness = labelCompleteness({
      ...before,
      flow_was_directional: labelColumn.newRule,
    });
    moves.push({
      table: 'day_labels',
      date,
      pin,
      before,
      after: {
        flow_was_directional: labelColumn.newRule,
        label_completeness: completeness.toFixed(2),
      },
    });
  }

  return moves;
}

/** Every row a plan writes, in date order. */
export function movesOf(plan: RepairPlan): MoveRow[] {
  return plan.dates.flatMap((d) => d.moves);
}

// ── Comparing a fresh plan with the reviewed one ────────────────────────────

const rowKey = (r: { table: Table; date: string }): string =>
  `${r.table} ${r.date}`;

const shown = (value: Cell): string => value ?? 'NULL';

/** The names that differ between two value sets, as `name a then, b now`. */
function showDifference(then: Values, now: Values): string {
  const names = [...new Set([...Object.keys(then), ...Object.keys(now)])];
  const diffs = names
    .filter((n) => (then[n] ?? null) !== (now[n] ?? null))
    .map(
      (n) =>
        `${n} ${shown(then[n] ?? null)} then, ${shown(now[n] ?? null)} now`,
    );
  const head = diffs.slice(0, 3).join('; ');
  return diffs.length > 3 ? `${head}; and ${diffs.length - 3} more` : head;
}

const sameValues = (a: Values, b: Values): boolean =>
  showDifference(a, b) === '';

/**
 * The problems that make a fresh plan differ from the file the owner reviewed:
 * a row planned now that the file did not list, a row whose new values differ, a
 * row whose stored values changed since (it would be overwritten unreviewed), a
 * row whose `flow_data` rows or settlement direction changed (a different pin),
 * and a listed row no longer planned (unless its table already holds the file's
 * new values: a second apply writes nothing). Empty when the fresh plan writes
 * exactly what the file says, or what is left of it.
 */
export function comparePlan(
  file: { rows: readonly MoveRow[] },
  plan: RepairPlan,
): string[] {
  const problems: string[] = [];
  const listed = new Map(file.rows.map((r) => [rowKey(r), r]));
  const fresh = movesOf(plan);
  const freshKeys = new Set(fresh.map(rowKey));

  for (const m of fresh) {
    const was = listed.get(rowKey(m));
    if (was == null) {
      problems.push(`${rowKey(m)} is planned now and is not in the file`);
      continue;
    }
    if (!sameValues(was.after, m.after)) {
      problems.push(
        `${rowKey(m)}: the new values differ from the file's (${showDifference(was.after, m.after)})`,
      );
    }
    if (!sameValues(was.before, m.before)) {
      problems.push(
        `${rowKey(m)}: the stored values changed since the dry run (${showDifference(was.before, m.before)})`,
      );
    }
    if (was.pin !== m.pin) {
      problems.push(
        `${rowKey(m)}: the flow_data rows or the stored settlement_direction changed since the dry run`,
      );
    }
  }

  const dates = new Map(plan.dates.map((d) => [d.date, d]));
  for (const was of file.rows) {
    if (freshKeys.has(rowKey(was))) continue;
    const datePlan = dates.get(was.date);
    const stored =
      was.table === 'training_features'
        ? datePlan?.stored.training
        : datePlan?.stored.label;
    if (
      stored != null &&
      sameValues(was.after, pickValues(stored, Object.keys(was.after)))
    ) {
      continue;
    }
    const skippedNow = datePlan?.columns.find(
      (c) => c.table === was.table && c.kind === 'skipped',
    );
    const why =
      stored == null
        ? 'it is no longer read'
        : skippedNow != null
          ? `it is skipped now: ${SKIP_TEXT[skippedNow.reason ?? 'no-flow-rows']}`
          : 'it holds other values than the file writes';
    problems.push(
      `${rowKey(was)} is in the file and is no longer planned (${why})`,
    );
  }
  return problems;
}

// ── The scope and the clock ─────────────────────────────────────────────────

export interface Scope {
  date: string | null;
  since: string | null;
  until: string | null;
}

/** Whether a scope is one date: `--date`, or `--since` and `--until` naming it. */
function isSingleDate(scope: Scope): boolean {
  return (
    scope.date != null || (scope.since != null && scope.since === scope.until)
  );
}

/**
 * The shape rules of a scope, which need no clock: a run over more than one
 * date needs `--until` (the last session before phase 1's deploy), and `--since`
 * is not after `--until`.
 */
export function checkScopeShape(scope: Scope): void {
  if (scope.since != null && scope.until != null && scope.since > scope.until) {
    throw new Error(
      `--since ${scope.since} is after --until ${scope.until}. Nothing was read or written.`,
    );
  }
  if (!isSingleDate(scope) && scope.until == null) {
    throw new Error(
      'A run over more than one date needs --until, set to the last session before the build switched to NCP - NPP (phase 1 of the flow-sign spec). A date built after that already holds the new rule, and comparing it with the old rule would read as a sign-rule change. Nothing was read or written.',
    );
  }
}

/**
 * Refuse a `--date` or `--until` of `today` (an ET date) or later: today's
 * `flow_data` still changes, so a plan made now would not be the plan at the
 * close.
 */
export function checkScopeDates(scope: Scope, today: string): void {
  const last = scope.date ?? scope.until;
  if (last != null && last >= today) {
    throw new Error(
      `${scope.date != null ? '--date' : '--until'} ${last} is today or later: today's flow_data still changes (build-features runs at 14:45 CT and the 0DTE greek flow is restated at 16:05 CT). Nothing was read or written.`,
    );
  }
}

/**
 * Whether it is 18:00 to 05:00 in Chicago at `instant`, when Neon sleeps and a
 * query would wake it. The hours are the ones `api/_lib/futures-night.ts` and
 * `uw-stream/src/night_window.py` share, and the check is by hour alone: the
 * snapshot cron's 05:05 end in `futures-night.ts` is that cron's own.
 */
export function neonAsleep(instant: Date): boolean {
  const { hour } = getCTTime(instant);
  return hour >= NIGHT_START_HOUR_CT || hour < NIGHT_END_HOUR_CT;
}

function refuseOvernight(now: Date): void {
  if (neonAsleep(now)) {
    throw new Error(
      'Refusing to run between 18:00 and 05:00 CT: Neon sleeps overnight and a query would wake it. Run it in daytime. Nothing was read or written.',
    );
  }
}

// ── Reading the database ────────────────────────────────────────────────────

interface StoredTables {
  training: Map<string, Values>;
  label: Map<string, Values>;
}

const selectColumns = (columns: readonly ColumnSpec[]): string =>
  columns.map((c) => `${c.name}::text AS ${c.name}`).join(', ');

/**
 * The stored dates of both tables in a scope, the columns the repair reads as
 * text. A date held by one table only appears in that table's map.
 */
async function readStored(
  sql: Sql,
  bounds: { since: string | null; until: string | null },
): Promise<StoredTables> {
  const read = async (
    table: Table,
    columns: readonly ColumnSpec[],
  ): Promise<Map<string, Values>> => {
    // The table and column names are code constants, never request data.
    const rows = (await withDbRetry(() =>
      sql.query(
        `SELECT to_char(date, 'YYYY-MM-DD') AS d, ${selectColumns(columns)}
           FROM ${table}
          WHERE ($1::date IS NULL OR date >= $1::date)
            AND ($2::date IS NULL OR date <= $2::date)
          ORDER BY date`,
        [bounds.since, bounds.until],
      ),
    )) as Array<Record<string, string | null>>;
    return new Map(
      rows.map((r) => [
        String(r.d),
        Object.fromEntries(columns.map((c) => [c.name, r[c.name] ?? null])),
      ]),
    );
  };
  return {
    training: await read('training_features', TRAINING_COLUMNS),
    label: await read('day_labels', LABEL_GUARD_COLUMNS),
  };
}

/**
 * One date's `flow_data` rows for the agreement sources, ordered by source and
 * timestamp. What is the same as in the build: `ncp` and `npp` are the NUMERIC
 * text the driver returns, and the timestamp is the same instant to the
 * millisecond. The build gets a `Date` from the driver and this reads an ISO
 * string in UTC, and `findNearestCandle` reads both through `new Date(...)`.
 */
async function readFlowRows(sql: Sql, date: string): Promise<FlowRow[]> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ts,
              source, ncp::text AS ncp, npp::text AS npp
         FROM flow_data
        WHERE date = $1::date AND source = ANY($2::text[])
        ORDER BY source, timestamp`,
      [date, AGREEMENT_SOURCES],
    ),
  )) as Array<{
    ts: string;
    source: string;
    ncp: string | null;
    npp: string | null;
  }>;
  return rows.map((r) => ({
    timestamp: r.ts,
    source: r.source,
    ncp: r.ncp,
    npp: r.npp,
  }));
}

/**
 * Read and plan every stored date in a scope. One query a date, each a page of a
 * few thousand rows (R5: paged by date, never a query a row), and only the plan
 * is kept, not the rows.
 */
async function planFromDatabase(
  sql: Sql,
  scope: Scope,
  includeDrift: boolean,
): Promise<RepairPlan> {
  const stored = await readStored(sql, {
    since: scope.date ?? scope.since,
    until: scope.date ?? scope.until,
  });
  const dates = [
    ...new Set([...stored.training.keys(), ...stored.label.keys()]),
  ].sort();
  if (dates.length === 0) {
    throw new Error('no training_features or day_labels rows in that range');
  }
  const plans: DatePlan[] = [];
  for (const date of dates) {
    const rows = await readFlowRows(sql, date);
    plans.push(
      planDate(
        {
          date,
          rows,
          training: stored.training.get(date) ?? null,
          label: stored.label.get(date) ?? null,
        },
        includeDrift,
      ),
    );
  }
  return { includeDrift, dates: plans };
}

// ── Writes ──────────────────────────────────────────────────────────────────

interface Statement {
  table: Table;
  text: string;
  params: unknown[];
}

/**
 * The guarded UPDATE of one chunk of rows of one table. Each date moves from its
 * `from` values to its `to` values only where the table's guard columns still
 * hold `from` (the text is cast in SQL and compared with `IS NOT DISTINCT FROM`,
 * so NULL matches NULL). `apply` guards the table's guard columns with `before`
 * and sets the set columns to `after`; `undo` guards the set columns with
 * `after` and sets them back to `before`. The column names are code constants
 * (never request data), so splicing them is safe. The statement takes one array
 * of dates, one array per guard column and one per set column.
 */
function updateStatement(
  table: Table,
  chunk: readonly MoveRow[],
  direction: 'apply' | 'undo',
): Statement {
  const { set, guard: guardColumns } = TABLE_SPECS[table];
  const forward = direction === 'apply';
  const guard = forward ? guardColumns : set;
  const from = (r: MoveRow): Values => (forward ? r.before : r.after);
  const to = (r: MoveRow): Values => (forward ? r.after : r.before);

  const params: unknown[] = [
    chunk.map((r) => r.date),
    ...guard.map((c) => chunk.map((r) => from(r)[c.name] ?? null)),
    ...set.map((c) => chunk.map((r) => to(r)[c.name] ?? null)),
  ];
  const arrays = [
    '$1::date[]',
    ...guard.map((_, i) => `$${i + 2}::text[]`),
    ...set.map((_, i) => `$${guard.length + i + 2}::text[]`),
  ].join(', ');
  const aliases = [
    'date',
    ...guard.map((_, i) => `f${i}`),
    ...set.map((_, i) => `t${i}`),
  ].join(', ');
  const setClause = set
    .map((c, i) => `${c.name} = v.t${i}::${c.sqlType}`)
    .join(', ');
  const guardClause = guard
    .map((c, i) => `t.${c.name} IS NOT DISTINCT FROM v.f${i}::${c.sqlType}`)
    .join('\n       AND ');
  const text = `
    UPDATE ${table} AS t
       SET ${setClause}
      FROM unnest(${arrays}) AS v(${aliases})
     WHERE t.date = v.date
       AND ${guardClause}
    RETURNING to_char(t.date, 'YYYY-MM-DD') AS day`;
  return { table, text, params };
}

/**
 * All the statements, both tables and every chunk, in one transaction, so a
 * failure part-way leaves nothing written. Returns the rows a statement moved,
 * as `table date`. A transaction is not retried: if its answer were lost after a
 * commit, the retry would match nothing and call the rows changed.
 */
async function commit(
  sql: Sql,
  rows: readonly MoveRow[],
  direction: 'apply' | 'undo',
): Promise<Set<string>> {
  const statements: Statement[] = [];
  for (const table of TABLE_ORDER) {
    const mine = rows.filter((r) => r.table === table);
    for (let i = 0; i < mine.length; i += WRITE_CHUNK) {
      statements.push(
        updateStatement(table, mine.slice(i, i + WRITE_CHUNK), direction),
      );
    }
  }
  const results = (await sql.transaction((txn) =>
    statements.map((s) => txn.query(s.text, s.params)),
  )) as unknown as Array<Array<{ day: string }>>;
  const moved = new Set<string>();
  statements.forEach((s, i) => {
    for (const r of results[i] ?? []) {
      moved.add(rowKey({ table: s.table, date: r.day }));
    }
  });
  return moved;
}

// ── The files ───────────────────────────────────────────────────────────────

const ScopeSchema = z.strictObject({
  date: DateText.nullable(),
  since: DateText.nullable(),
  until: DateText.nullable(),
});
const CountsSchema = z.strictObject({
  unchanged: z.number().int(),
  'sign-rule': z.number().int(),
  drift: z.number().int(),
  skipped: z.number().int(),
  written: z.number().int(),
});
const ChangeSchema = z.strictObject({
  date: DateText,
  table: z.enum(['training_features', 'day_labels']),
  column: z.string(),
  kind: z.enum(['sign-rule', 'drift', 'skipped']),
  reason: z.enum(['no-flow-rows', 'no-settlement-direction']).nullable(),
  stored: NullableText,
  oldRule: NullableText,
  newRule: NullableText,
  written: z.boolean(),
});
const PlanSchema = z.strictObject({
  note: z.string(),
  createdAt: z.string(),
  database: z.string(),
  scope: ScopeSchema,
  /** Whether drift columns are written. An apply takes this from here. */
  includeDrift: z.boolean(),
  summary: z.string(),
  /** The count of each kind, per column. */
  counts: z.record(z.string(), CountsSchema),
  /** Every column that is not unchanged, for the owner's review. */
  changes: z.array(ChangeSchema),
  rows: z.array(RowSchema),
});
const BackupSchema = z.strictObject({
  note: z.string(),
  createdAt: z.string(),
  database: z.string(),
  scope: z.string(),
  rows: z.array(RowSchema),
});
type PlanFile = z.infer<typeof PlanSchema>;
type BackupFile = z.infer<typeof BackupSchema>;
type Counts = z.infer<typeof CountsSchema>;

const BACKUP_NOTE =
  'Backup of the flow columns a repair replaced. `--undo-file <this file> --apply` restores them, each row only where it still holds the new values.';
const PLAN_NOTE =
  "What a dry run would write. `--apply --plan <this file>` plans afresh over this scope, with this file's choice on drift, and writes only if the file was written for this database and every row, the values it holds now, its new values and its pin, is the same as here. A plan that covers more than one date also needs `--all`: apply one date first.";

/**
 * A new JSON file, written with `wx`: a file already there is never
 * overwritten (a backup is the only record of an earlier run), and `flush` puts
 * it on disk before anything can need it.
 */
function writeNewFile(
  dir: string,
  prefix: string,
  scope: string,
  payload: object,
  now: Date,
): string {
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replaceAll(':', '-');
  const file = join(dir, `${prefix}-${scope}-${stamp}.json`);
  try {
    writeFileSync(file, JSON.stringify(payload), { flag: 'wx', flush: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `Refusing to overwrite ${file}. Nothing was written to the database.`,
        { cause: err },
      );
    }
    throw err;
  }
  return file;
}

/** What the file names say about the run's reach: a date, a range or all. */
function scopeLabel(scope: Scope): string {
  if (scope.date != null) return scope.date;
  if (scope.since == null && scope.until == null) return 'all';
  return `${scope.since ?? 'first'}..${scope.until ?? 'last'}`;
}

/** Read a JSON file this script wrote, or say it is not one. */
function readFileAs<T>(file: string, schema: z.ZodType<T>, what: string): T {
  try {
    return schema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`${file} is not a ${what} this script wrote: ${why}`, {
      cause: err,
    });
  }
}

/**
 * Refuse a file written for another database than DATABASE_URL names, before
 * any connection. The message carries the name the file recorded and never the
 * one derived from DATABASE_URL, which no query has confirmed yet. A file that
 * records no usable name, or a DATABASE_URL that gives none, never matches.
 */
function requireSameDatabase(file: string, recorded: string): void {
  if (recorded === NO_DATABASE) {
    throw new Error(
      `${file} records no usable database name, so it cannot be matched to DATABASE_URL. Nothing was written.`,
    );
  }
  if (databaseOf(process.env.DATABASE_URL) !== recorded) {
    throw new Error(
      `${file} was written for the database ${recorded}, and DATABASE_URL names a different database or is not a usable URL. Nothing was written.`,
    );
  }
}

/** Refuse a dry run, before `getDb()`, when DATABASE_URL names no usable database. */
function requireUsableDatabase(): void {
  if (databaseOf(process.env.DATABASE_URL) === NO_DATABASE) {
    throw new Error(
      'DATABASE_URL is missing or is not a usable database URL. Nothing was read or written.',
    );
  }
}

// ── Run ─────────────────────────────────────────────────────────────────────

export interface RunOptions {
  /** `YYYY-MM-DD`: only this date. */
  date: string | null;
  since: string | null;
  until: string | null;
  /** A dry run only: write the drift columns too. An apply takes it from the plan. */
  includeDrift: boolean;
  /**
   * Write. Needs `planFile`, whose scope and drift choice replace `date`,
   * `since`, `until` and `includeDrift`. Without it, `planFile` only checks the
   * file against a fresh plan.
   */
  apply: boolean;
  planFile: string | null;
  /**
   * The owner's one-date-first rule: an apply of a plan that covers more than
   * one date needs this as a confirmation. A single-date plan does not.
   */
  all: boolean;
  backupDir: string;
}

/** A table and a date: one row of a plan. */
export interface RowRef {
  table: Table;
  date: string;
}

export interface ApplyResult {
  backupFile: string | null;
  planned: number;
  written: number;
  /** Planned rows no statement wrote: their table changed since the read. */
  changedSinceRead: RowRef[];
}

export interface RunResult {
  apply: boolean;
  plan: RepairPlan;
  scope: Scope;
  backupFile: string | null;
  /** The plan file a dry run wrote, or the one `--plan` named. */
  planFile: string | null;
  applied: ApplyResult | null;
  /**
   * The database it read, `host/name`, derived from DATABASE_URL only after the
   * reads succeeded. The CLI prints this, not a name of its own taken earlier.
   */
  database: string;
}

/** The count of each kind, and of written columns, per column. */
function countsOf(plan: RepairPlan): Record<string, Counts> {
  const counts: Record<string, Counts> = Object.fromEntries(
    FLOW_COLUMNS.map((c) => [
      c.name,
      { unchanged: 0, 'sign-rule': 0, drift: 0, skipped: 0, written: 0 },
    ]),
  );
  for (const d of plan.dates) {
    for (const c of d.columns) {
      const row = counts[c.column];
      if (row == null) continue;
      row[c.kind] += 1;
      if (c.written) row.written += 1;
    }
  }
  return counts;
}

/** Every column that is not unchanged, for the plan file. */
function changesOf(plan: RepairPlan): PlanFile['changes'] {
  return plan.dates.flatMap((d) =>
    d.columns.flatMap((c) =>
      c.kind === 'unchanged'
        ? []
        : [
            {
              date: d.date,
              table: c.table,
              column: c.column,
              kind: c.kind,
              reason: c.reason,
              stored: c.stored,
              oldRule: c.oldRule,
              newRule: c.newRule,
              written: c.written,
            },
          ],
    ),
  );
}

function planSummary(plan: RepairPlan): string {
  const rows = movesOf(plan);
  const byTable = (t: Table): number =>
    rows.filter((r) => r.table === t).length;
  const columns = plan.dates.flatMap((d) => d.columns);
  const count = (kind: Kind): number =>
    columns.filter((c) => c.kind === kind).length;
  const driftHeld = columns.filter(
    (c) => c.kind === 'drift' && !c.written,
  ).length;
  return `Planned ${rows.length} rows to write (${byTable('training_features')} training_features, ${byTable('day_labels')} day_labels) over ${plan.dates.length} dates: ${count('sign-rule')} sign-rule columns, ${count('drift') - driftHeld} drift columns written, ${driftHeld} held, ${count('skipped')} skipped.`;
}

/**
 * Whether a plan reaches more than one date: its scope is not a single date
 * (`--date`, or `--since` and `--until` naming the same one). This is the scope
 * the dry run was given, not the dates that happened to need a write.
 */
function coversManyDates(scope: Scope): boolean {
  return !isSingleDate(scope);
}

/**
 * Read, plan and, with `apply`, write. A dry run reads the database, writes a
 * plan file and nothing to the database. `--plan F` plans afresh with F's scope
 * and drift choice and refuses unless the plan is F's; without `apply` it only
 * says so.
 */
export async function runRepair(opts: RunOptions): Promise<RunResult> {
  if (opts.apply && opts.planFile == null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written.',
    );
  }
  if (opts.planFile != null && opts.includeDrift) {
    throw new Error(
      '--include-drift belongs to a dry run: a plan file says whether drift is included, and an apply takes it from the plan.',
    );
  }
  const now = new Date();
  refuseOvernight(now);
  const reviewed =
    opts.planFile == null
      ? null
      : readFileAs(opts.planFile, PlanSchema, 'dry-run plan');
  if (reviewed == null) requireUsableDatabase();
  else requireSameDatabase(opts.planFile ?? '', reviewed.database);
  if (
    opts.apply &&
    reviewed != null &&
    !opts.all &&
    coversManyDates(reviewed.scope)
  ) {
    throw new Error(
      `${opts.planFile} covers more than one date (${scopeLabel(reviewed.scope)}). Apply one date first: dry-run with --date <date> and apply that plan. To apply every date in this plan, add --all. Nothing was written.`,
    );
  }
  const scope: Scope = reviewed?.scope ?? {
    date: opts.date,
    since: opts.since,
    until: opts.until,
  };
  checkScopeShape(scope);
  checkScopeDates(scope, getETDateStr(now));
  const includeDrift = reviewed?.includeDrift ?? opts.includeDrift;

  const sql = getDb();
  const plan = await planFromDatabase(sql, scope, includeDrift);
  // Queries on this URL have succeeded (the reads): from here its name may be
  // printed and written, and not before.
  const database = databaseOf(process.env.DATABASE_URL);

  if (reviewed != null) {
    const problems = comparePlan(reviewed, plan);
    if (problems.length > 0) {
      const lines = problems.slice(0, 10).join('\n  ');
      const more =
        problems.length > 10 ? `\n  ... and ${problems.length - 10} more` : '';
      throw new Error(
        `A fresh plan is not the plan in ${opts.planFile}. Nothing was written.\n  ${lines}${more}`,
      );
    }
    if (!opts.apply) {
      return {
        apply: false,
        plan,
        scope,
        backupFile: null,
        planFile: opts.planFile,
        applied: null,
        database,
      };
    }
    const applied = await applyPlan(sql, plan, {
      backupDir: opts.backupDir,
      scope: scopeLabel(scope),
      database,
    });
    return {
      apply: true,
      plan,
      scope,
      backupFile: applied.backupFile,
      planFile: opts.planFile,
      applied,
      database,
    };
  }

  const planFile = writeNewFile(
    opts.backupDir,
    'dry-run',
    scopeLabel(scope),
    {
      note: PLAN_NOTE,
      createdAt: now.toISOString(),
      database,
      scope,
      includeDrift,
      summary: planSummary(plan),
      counts: countsOf(plan),
      changes: changesOf(plan),
      rows: movesOf(plan),
    } satisfies PlanFile,
    new Date(),
  );
  return {
    apply: false,
    plan,
    scope,
    backupFile: null,
    planFile,
    applied: null,
    database,
  };
}

/**
 * The backup first, then every row in one transaction. Nothing to write writes
 * no backup. A failure rolls the whole transaction back, and throws with what is
 * and is not done, the backup and the undo command.
 */
async function applyPlan(
  sql: Sql,
  plan: RepairPlan,
  ctx: { backupDir: string; scope: string; database: string },
): Promise<ApplyResult> {
  const rows = movesOf(plan);
  if (rows.length === 0) {
    return { backupFile: null, planned: 0, written: 0, changedSinceRead: [] };
  }
  const backupFile = writeNewFile(
    ctx.backupDir,
    'backup',
    ctx.scope,
    {
      note: BACKUP_NOTE,
      createdAt: new Date().toISOString(),
      database: ctx.database,
      scope: ctx.scope,
      rows,
    } satisfies BackupFile,
    new Date(),
  );
  let moved: Set<string>;
  try {
    moved = await commit(sql, rows, 'apply');
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. The apply did not complete: the ${rows.length} planned rows are written in one transaction, so none of them was written by it. Backup: ${backupFile}. If a dry run shows otherwise, undo with: npx tsx scripts/repair-flow-sign.ts --undo-file ${backupFile} --apply`,
      { cause: err },
    );
  }
  return {
    backupFile,
    planned: rows.length,
    written: moved.size,
    changedSinceRead: rows
      .filter((r) => !moved.has(rowKey(r)))
      .map((r) => ({ table: r.table, date: r.date })),
  };
}

export interface UndoResult {
  apply: boolean;
  rows: number;
  restored: number;
  changedSince: RowRef[];
  /**
   * The database the backup was written for, as the file recorded it. It
   * matched DATABASE_URL's, so it is the one named, and it is not taken from
   * the URL.
   */
  database: string;
}

/**
 * Restore a backup in one transaction: each row only where it still holds the
 * values the repair wrote. Without `apply` it only counts what the file holds. A
 * backup written for another database is refused, counting or not.
 */
export async function runUndo(opts: {
  file: string;
  apply: boolean;
}): Promise<UndoResult> {
  refuseOvernight(new Date());
  const parsed = readFileAs(opts.file, BackupSchema, 'backup');
  requireSameDatabase(opts.file, parsed.database);
  const base = {
    apply: opts.apply,
    rows: parsed.rows.length,
    database: parsed.database,
  };
  if (!opts.apply) return { ...base, restored: 0, changedSince: [] };
  let moved: Set<string>;
  try {
    moved = await commit(getDb(), parsed.rows, 'undo');
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. The undo did not complete: the rows are restored in one transaction, so none of them was restored by it. Run the same command again.`,
      { cause: err },
    );
  }
  return {
    ...base,
    restored: moved.size,
    changedSince: parsed.rows
      .filter((r) => !moved.has(rowKey(r)))
      .map((r) => ({ table: r.table, date: r.date })),
  };
}

export function exitCodeOf(result: RunResult): 0 | 1 {
  const a = result.applied;
  // A guarded write that matched nothing (a row that changed since the read)
  // is a run that did not do what it planned.
  return a != null && (a.changedSinceRead.length > 0 || a.written < a.planned)
    ? 1
    : 0;
}

export function exitCodeOfUndo(result: UndoResult): 0 | 1 {
  return result.apply &&
    (result.changedSince.length > 0 || result.restored < result.rows)
    ? 1
    : 0;
}

// ── Arguments ───────────────────────────────────────────────────────────────

export interface CliArgs {
  apply: boolean;
  /** Confirms an apply of a plan that covers more than one date. */
  all: boolean;
  includeDrift: boolean;
  date: string | null;
  since: string | null;
  until: string | null;
  planFile: string | null;
  undoFile: string | null;
  backupDir: string;
  envFile: string | null;
  help: boolean;
}

export const USAGE = `Usage: npx tsx scripts/repair-flow-sign.ts --until D [--since D | --date D] [--include-drift]
       npx tsx scripts/repair-flow-sign.ts --plan <dry-run file> [--apply [--all]]
       npx tsx scripts/repair-flow-sign.ts --undo-file <backup> [--apply]

Sets the five flow columns the build stored under the old rule, which called a
premium source bullish on NCP alone, to what it computes now, NCP - NPP:
training_features.flow_agreement_t1/_t2 and etf_tide_divergence_t1/_t2, and
day_labels.flow_was_directional with its label_completeness. The new values come
from the build's own functions, called on each date's flow_data rows. The tool
never calls UW.

For each date and column the dry run says which kind of change it is: unchanged;
a sign-rule change (the old rule on today's rows is what is stored, the new one
differs: written); data drift (flow_data changed after the date was built, so the
old rule on today's rows is no longer what is stored: held and listed, unless the
dry run is given --include-drift); or skipped (no flow_data rows for the date, or
for the label no stored settlement_direction). Values are written exactly, not
COALESCE: a computed NULL becomes NULL.

Run it from 05:00 to 18:00 CT only: it refuses from 18:00 to 05:00 CT, when Neon
sleeps. A run over more than one date needs --until, set to the last session
before the build switched to NCP - NPP. A --date or --until of today or later is
refused, because today's flow_data still changes.

The dry run is the default: it reads the database DATABASE_URL points at
(production, in .env.local) and writes nothing to it. It prints the counts of
each kind per column and every change, and writes a plan file under ${BACKUP_DIR}/.
--plan <that file> with --apply plans afresh over the file's scope (and with its
choice on drift), refuses unless the file was written for this database (host and
name) and every row, the values it holds now, its new values and its pin (an md5
of the date's flow_data rows and stored settlement_direction), is the file's,
writes a backup file under ${BACKUP_DIR}/ first (never overwriting one), then
every row in one transaction (500 to a statement), each only where its table's
guarded columns still hold the values the dry run read. --plan without --apply
only checks the file.

One date first: a plan whose scope covers more than one date is applied only
with --all as well. Dry-run one date with --date, apply that plan, then the rest.

Options:
  --date <D>         only this date, YYYY-MM-DD (not today or later)
  --since <D>        first date to cover, YYYY-MM-DD
  --until <D>        last date to cover, YYYY-MM-DD (required over more than one
                     date; not today or later)
  --include-drift    dry run only: write the data-drift columns too (the plan
                     file records it, and an apply takes it from the plan)
  --plan <f>         a dry-run file: check it, or with --apply write it
  --apply            write the plan named by --plan
  --all              with --apply --plan: confirm a plan that covers more than
                     one date (apply one date first, then this)
  --dry-run          the default, said aloud; contradicts --apply
  --undo-file <f>    restore a backup (with --apply; without it, only counts)
  --backup-dir <d>   where the plan and the backup go (default ${BACKUP_DIR})
  --env-file <path>  .env.local to load (default: the nearest one up the tree)
  --help, -h         print this and exit`;

const IsoDate = /^\d{4}-\d{2}-\d{2}$/;

function checkDate(flag: string, value: string | undefined): string {
  if (value == null || value.startsWith('--')) {
    throw new Error(`${flag} needs a value`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (
    !IsoDate.test(value) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`${flag} must be a real date, YYYY-MM-DD (got "${value}")`);
  }
  return value;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    apply: false,
    all: false,
    includeDrift: false,
    date: null,
    since: null,
    until: null,
    planFile: null,
    undoFile: null,
    backupDir: BACKUP_DIR,
    envFile: null,
    help: false,
  };
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--apply':
        args.apply = true;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--all':
        args.all = true;
        break;
      case '--include-drift':
        args.includeDrift = true;
        break;
      case '--date':
        args.date = checkDate(flag, next);
        i += 1;
        break;
      case '--since':
        args.since = checkDate(flag, next);
        i += 1;
        break;
      case '--until':
        args.until = checkDate(flag, next);
        i += 1;
        break;
      case '--plan':
      case '--undo-file':
      case '--backup-dir':
      case '--env-file': {
        if (next == null || next.startsWith('--')) {
          throw new Error(`${flag} needs a value`);
        }
        if (flag === '--plan') args.planFile = next;
        else if (flag === '--undo-file') args.undoFile = next;
        else if (flag === '--backup-dir') args.backupDir = next;
        else args.envFile = next;
        i += 1;
        break;
      }
      default:
        throw new Error(`unknown argument ${flag ?? ''}. Try --help.`);
    }
  }
  if (args.help) return args;
  if (dryRun && args.apply) {
    throw new Error('--dry-run and --apply contradict each other');
  }
  if (args.date != null && (args.since != null || args.until != null)) {
    throw new Error('--date cannot be combined with --since or --until');
  }
  if (
    args.planFile != null &&
    (args.date != null ||
      args.since != null ||
      args.until != null ||
      args.undoFile != null)
  ) {
    throw new Error(
      '--plan names its own scope: it contradicts --date, --since, --until and --undo-file',
    );
  }
  if (
    args.undoFile != null &&
    (args.date != null ||
      args.since != null ||
      args.until != null ||
      args.includeDrift)
  ) {
    throw new Error(
      '--undo-file restores a backup: it contradicts --date, --since, --until and --include-drift',
    );
  }
  if (args.apply && args.undoFile == null && args.planFile == null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written',
    );
  }
  if (args.all && !(args.apply && args.planFile != null)) {
    throw new Error(
      '--all only confirms --apply --plan <dry-run file>: it lets a plan that covers more than one date be applied. Apply one date first',
    );
  }
  if (args.planFile != null && args.includeDrift) {
    throw new Error(
      '--include-drift belongs to a dry run: a plan file says whether drift is included, and an apply takes it from the plan',
    );
  }
  if (args.planFile == null && args.undoFile == null) checkScopeShape(args);
  return args;
}

// ── The report ──────────────────────────────────────────────────────────────

/** A list of dates, at most LISTED of them, and the count of the rest. */
function listLine(label: string, items: readonly string[]): string[] {
  if (items.length === 0) return [];
  const head = items.slice(0, LISTED).join(', ');
  const more =
    items.length > LISTED ? `, and ${items.length - LISTED} more` : '';
  return [`${label} (${items.length}): ${head}${more}`];
}

/** `from -> to` for a sign-rule change, with the completeness for the label. */
function changeLine(d: DatePlan, c: ColumnPlan): string {
  const move = d.moves.find((m) => m.table === c.table);
  const completeness =
    c.table === 'day_labels' && move != null
      ? ` (label_completeness ${shown(move.before.label_completeness ?? null)} -> ${shown(move.after.label_completeness ?? null)})`
      : '';
  return `  ${d.date}  ${c.column}: ${shown(c.stored)} -> ${shown(c.newRule)}${completeness}`;
}

export function formatReport(
  result: Pick<RunResult, 'plan' | 'scope' | 'planFile'>,
): string {
  const { plan } = result;
  const lines: string[] = [];
  const rows = movesOf(plan);
  const byTable = (t: Table): number =>
    rows.filter((r) => r.table === t).length;
  lines.push(
    `Scope: ${scopeLabel(result.scope)}, drift ${plan.includeDrift ? 'included' : 'held'}`,
    `Dates read: ${plan.dates.length} (${plan.dates.filter((d) => d.stored.training != null).length} in training_features, ${plan.dates.filter((d) => d.stored.label != null).length} in day_labels)`,
    `Planned: ${rows.length} rows to write (${byTable('training_features')} training_features, ${byTable('day_labels')} day_labels)`,
    '',
    'Per column (the kind of each date, and how many are written):',
  );
  const counts = countsOf(plan);
  for (const col of FLOW_COLUMNS) {
    const n = counts[col.name];
    if (n == null) continue;
    lines.push(
      `  ${col.name}: ${n.unchanged} unchanged, ${n['sign-rule']} sign-rule, ${n.drift} drift, ${n.skipped} skipped; ${n.written} written`,
    );
  }

  const signRule = plan.dates.flatMap((d) =>
    d.columns
      .filter((c) => c.kind === 'sign-rule')
      .map((c) => changeLine(d, c)),
  );
  if (signRule.length > 0) {
    lines.push(
      '',
      'Sign-rule changes, as stored (the old rule) -> new:',
      ...signRule,
    );
  }
  const drift = plan.dates.flatMap((d) =>
    d.columns
      .filter((c) => c.kind === 'drift')
      .map(
        (c) =>
          `  ${d.date}  ${c.column}: stored ${shown(c.stored)}, old rule on today's rows ${shown(c.oldRule)}, new rule ${shown(c.newRule)} (${c.written ? 'written' : 'held'})`,
      ),
  );
  if (drift.length > 0) {
    lines.push(
      '',
      'Data drift, flow_data changed since the date was built:',
      ...drift,
    );
  }

  const datesWhere = (reason: SkipReason): string[] =>
    plan.dates
      .filter((d) => d.columns.some((c) => c.reason === reason))
      .map((d) => d.date);
  const lists = [
    ...listLine(
      'No flow_data rows, every column left alone',
      datesWhere('no-flow-rows'),
    ),
    ...listLine(
      'No stored settlement_direction, label left alone',
      datesWhere('no-settlement-direction'),
    ),
  ];
  if (lists.length > 0) lines.push('', ...lists);
  if (result.planFile != null) lines.push('', `Plan file: ${result.planFile}`);
  return lines.join('\n');
}

const refText = (r: RowRef): string => `${r.table} ${r.date}`;

export function formatApplyReport(applied: ApplyResult): string {
  if (applied.planned === 0)
    return 'Nothing to write: every date is already right.';
  const lines = [
    `Wrote ${applied.written} of ${applied.planned} planned rows.`,
    `Backup: ${applied.backupFile ?? 'none'}`,
  ];
  lines.push(
    ...listLine(
      'Changed since the read, not written',
      applied.changedSinceRead.map(refText),
    ),
  );
  return lines.join('\n');
}

export function formatUndoReport(result: UndoResult): string {
  if (!result.apply) {
    return `The backup holds ${result.rows} rows. Add --apply to restore them, each only where it still holds the repaired values.`;
  }
  const lines = [`Restored ${result.restored} of ${result.rows} rows.`];
  lines.push(
    ...listLine(
      'Changed since the repair, not restored',
      result.changedSince.map(refText),
    ),
  );
  return lines.join('\n');
}
