/**
 * The repair for dates whose 10:00 CT features were read from a snapshot slot
 * after 10:00 CT (spec: docs/superpowers/specs/2026-11-26-ml-morning-features-design.md,
 * phase 5; plan: docs/superpowers/plans/2026-11-27-ml-morning-features.md, Task
 * 14), the logic of scripts/repair-late-snapshot-picks.ts. It lives here so
 * vitest covers it (scripts/_lib/**).
 *
 * Why. The daily build used to take a date's volatility, regime and calculator
 * features from the trusted `market_snapshots` slot nearest 10:00 CT within an
 * hour, so some dates hold a slot of 10:05 to 11:00: a lookahead for a model
 * that decides at 10:00. The build now rejects a slot after 10:00
 * (`'after-cut'`, in `featureSnapshotRejection`). This repairs the dates already
 * built.
 *
 * Which dates. `training_features` does not store its pick, so the plan finds it
 * by matching: a `market_snapshots` row of the date that the rule before the cut
 * trusted (`featureSnapshotRejectionBeforeCut`) matches when its `vix`, `vix1d`,
 * `spx_open` and `sigma` equal the stored ones exactly. A date whose matches are
 * all after 10:00 CT is affected. A date with no match, or with matches on both
 * sides of 10:00, goes to a "check by hand" list and is never written. A date
 * with no vix, vix1d or sigma stored and a feature_completeness of 0 has no
 * pick to repair: a real no-pick build stores 0, and a date the repair left
 * with no pick still holds an `spx_open`, from `outcomes`. The same three NULL
 * with a completeness above 0 is a date whose blank was never followed by a
 * rebuild (an apply that was stopped), so it is listed to check by hand. A date
 * with no `market_snapshots` row at all and no stored vix, vix1d or sigma has
 * nothing to blank and is not listed; one that holds such values (a leftover of
 * an older build) is listed to check by hand. `--by-hand <dates>` is the owner's
 * override: each named date must still be on the "check by hand" list, and is
 * then planned (no stored slot, the new pick the build's rule takes now or none)
 * and applied like an affected date. That blanks a zero-row date too, and if the
 * apply stops between the blank and the rebuild, the date reads as no stored pick
 * and only `findUnfinished`, through its backup, catches it.
 *
 * What the plan says. Per affected date: the slots the stored row came from, the
 * slot the build's own rule (`pickFeatureSnapshot`, never a copy of it) takes
 * now or "no pick" (the date then stores feature_completeness 0 and leaves
 * training; a forced date with no row at all stores its other groups' share,
 * which `DatePlan.snapshotRows` tells apart), the 23 columns the apply blanks
 * (`BLANK_COLUMNS`), the md5 of the stored row, and the up-to-20 later dates
 * whose `vvix_percentile` the apply recomputes. A full rebuild recomputes every
 * column of the date, so the plan cannot say what the row will hold; the apply
 * prints what moved.
 *
 * The apply, one date at a time, oldest first, the way
 * docs/superpowers/specs/2026-11-22-feature-snapshot-trust-design.md (repair
 * runs) did it:
 *  1. read the full rows (`to_jsonb`, kept as text so a 20-digit NUMERIC survives)
 *     of the date and of the later dates it will recompute, and refuse if the
 *     date's md5 is no longer the plan's;
 *  2. write them to a backup file, with `wx`: an existing file is never
 *     overwritten, and the run stops before any write;
 *  3. blank the 23 columns, only where the row still hashes to the plan's md5;
 *  4. rebuild the date through the deployed cron (`?date=`), and parse its JSON:
 *     the cron answers HTTP 200 even when the date's build throws, so only
 *     `status === 'success'` with `featuresBuilt === 1` counts. 'partial' does
 *     not (the row may lack a group), nor an HTTP error or no answer;
 *  5. recompute `vvix_percentile` on the later dates, with the build's own
 *     `addVvixPercentileFeatures`;
 *  6. print every column of the rebuilt row that moved against the backup, and
 *     record in the backup what the rows hold now, which is what an undo checks.
 *     The record goes to a temporary file and is renamed over the backup, so a
 *     crash cannot leave the only copy of the old rows half written.
 *     Between 4 and 5 the rebuilt row must hold the new pick's vix, vix1d and
 *     sigma (NULL for no pick): a cron deployed before the cut re-picks a slot
 *     after 10:00 and still reports success, and that is a failure.
 * Any failure after step 2 restores the date and its later dates from the
 * backup, stops the run and makes it exit 1. The restore puts the whole row of
 * the date back (guarded on the blank form when the failing step is the blank
 * itself, so it never writes over a change this run did not make), and on a
 * later date only `vvix_percentile`, the one column the recompute changed, and
 * only where it still holds the value written, and only if this run's recompute
 * ran: a failure before it touched no later date. It is
 * `restored` only when a re-read of every row it touched matches the backup:
 * a row someone else changed, or deleted, is named and the date is not
 * restored. A step before the backup (a read, the backup file itself) is
 * `refused`: nothing was written, and the run stops with its report intact.
 * A backup whose date is the backup again (a restore that took, a blank that
 * matched nothing, an undo) is closed with an empty record of the end, so it is
 * not taken for a stopped apply once the date is repaired later.
 * Each step prints a line to stderr that starts with the date, so a terminal
 * that is stopped mid-run names the date it was on.
 *
 * No answer from the cron. The call may have reached the function and still be
 * running there, and a restore that came first would be overwritten by its
 * late write. So after a call that got no answer (an abort, a timeout, a
 * connection that dropped after the request went out), or an answer that is not
 * the cron's own JSON (a platform page: a 504 FUNCTION_INVOCATION_TIMEOUT, a
 * 502, an HTML body), the restore waits until `SETTLE_AFTER_CALL_MS` after the
 * call began, when the function (300 s) is dead. A cron answer of `error` or
 * `partial` is the function's own and ended it, so it restores at once. A
 * connection refused or a host that does not resolve never sent anything, and
 * does not wait.
 *
 * A run that is stopped between the blank and the end of a date (Ctrl-C, a
 * crash) leaves the 23 columns blank, the old feature_completeness and a backup
 * with no record of what the apply left. The next dry run or apply refuses
 * while any backup in the backup directory has no record and its date no longer
 * hashes to the backup (`findUnfinished`), naming the date and the file.
 * `--undo-file F --apply` restores such a date only when the row is exactly the
 * backup with the 23 columns blank (the guard is in the UPDATE too), and puts
 * back a later date's `vvix_percentile` where the rest of that row is still the
 * backup's. A row that was rebuilt since is for a person to check; the backup is
 * moved out of the directory then.
 *
 * A later date that the same plan also repairs is left out of step 5: its own
 * turn blanks and rebuilds it, and its own rebuild computes the percentile from
 * the earlier dates, which are final by then because dates run oldest first.
 *
 * `--undo-file F --apply` restores the backup's full rows, each only where the
 * row still hashes to what the apply left (a row changed since is listed and
 * left alone). One backup covers one date, so undo a run of several in reverse
 * order: a later date's recompute can touch the same row as an earlier one.
 *
 * The cron call. The rebuild is an HTTPS call to the deployed cron at APP_URL,
 * with CRON_SECRET as the bearer. Both come from the env file the CLI loads,
 * inside the process: neither is printed, written to a file or put on a command
 * line, and nothing the run prints holds the response body, only its status,
 * `featuresBuilt` and `errors`.
 *
 * The tool prints or writes no name derived from DATABASE_URL (`host/name`, see
 * `databaseOf` in db-host.ts) until a query on it has succeeded.
 */

import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import { addVvixPercentileFeatures } from '../../api/_lib/build-features-phase2.js';
import { num, type FeatureRow } from '../../api/_lib/build-features-types.js';
import { getDb, withDbRetry } from '../../api/_lib/db.js';
import {
  featureSnapshotRejection,
  featureSnapshotRejectionBeforeCut,
  pickFeatureSnapshot,
  SNAPSHOT_TRUST_COLUMNS_SQL,
  type SnapshotTrustRow,
} from '../../api/cron/build-features.js';
import { databaseOf, NO_DATABASE } from './db-host.js';

/** Where the plan and backup files go, relative to the working directory. */
export const BACKUP_DIR = 'docs/tmp/late-snapshot-picks';
/** A report line names at most this many dates; the count says the rest. */
const LISTED = 12;
/** Dates per batched snapshot read, so no response grows with the history (R5). */
const READ_CHUNK = 25;
/**
 * The rebuild's own abort, above the cron's `maxDuration` (300 s) so the
 * function's limit, not this one, ends a slow build. Node's `fetch` also gives
 * up on the headers after 300 s (undici's `headersTimeout`), which comes first;
 * either way the call ends with no answer, and the restore waits for
 * `SETTLE_AFTER_CALL_MS`.
 */
const REBUILD_ABORT_MS = 320_000;
/**
 * A restore after no answer waits until this long after the call began: the
 * function is dead by then (its 300 s, and 30 s for the call to reach it), so
 * it cannot write the date after the restore.
 */
const SETTLE_AFTER_CALL_MS = 330_000;
/**
 * The earlier rows `addVvixPercentileFeatures` ranks a date against, which fixes
 * how many later dates a changed `vvix` can reach.
 */
const VVIX_HISTORY = 20;
/** A moved column's value is cut to this many characters in the report. */
const SHOWN_VALUE = 60;

/**
 * The columns the apply blanks before the rebuild, because the upsert keeps a
 * stored value over a NULL: the 18 snapshot features the build copies from its
 * pick (`snapshotFeatures`), the four columns derived from them in the
 * precedent (`prev_day_vix_change`, `rv_iv_ratio`, `vix_term_slope`,
 * `vvix_percentile`) and `rv_iv_ratio_10ct`, which reads the pick's `vix`.
 */
export const BLANK_COLUMNS = [
  'vix',
  'vix1d',
  'vix9d',
  'vvix',
  'vix1d_vix_ratio',
  'vix_vix9d_ratio',
  'regime_zone',
  'cluster_mult',
  'dow_mult',
  'dow_label',
  'spx_open',
  'sigma',
  'hours_remaining',
  'ic_ceiling',
  'put_spread_ceiling',
  'call_spread_ceiling',
  'opening_range_signal',
  'opening_range_pct_consumed',
  'prev_day_vix_change',
  'rv_iv_ratio',
  'vix_term_slope',
  'vvix_percentile',
  'rv_iv_ratio_10ct',
] as const;

type Sql = ReturnType<typeof getDb>;

// ── The plan ────────────────────────────────────────────────────────────────

/** A `training_features` row, with the four values the match reads. */
export interface StoredRow {
  date: string;
  vix: string | null;
  vix1d: string | null;
  spx_open: string | null;
  sigma: string | null;
  /** NUMERIC as text. A real no-pick build stores 0. */
  feature_completeness: string | null;
  /** `md5(to_jsonb(row)::text)`: pins the whole row. */
  rowMd5: string;
}

/** A `market_snapshots` row, with what the pick, the trust rule and the match read. */
export interface SnapshotRow extends SnapshotTrustRow {
  id: number;
  vix: string | null;
  vix1d: string | null;
  spx_open: string | null;
  sigma: string | null;
}

export interface PickRef {
  id: number;
  entryTime: string;
}

export type Verdict =
  | { kind: 'no-stored-pick' }
  | { kind: 'fine' }
  | { kind: 'affected'; stored: PickRef[]; newPick: PickRef | null }
  /**
   * `newPick`: what the build's rule takes now. `snapshotRows`: how many rows
   * the date has, which says what no pick means (see `DatePlan`). `--by-hand`
   * plans both.
   */
  | {
      kind: 'by-hand';
      reason: string;
      newPick: PickRef | null;
      snapshotRows: number;
    };

const sameNumber = (a: string | null, b: string | null): boolean =>
  num(a) === num(b);

const refOf = (row: SnapshotRow): PickRef => ({
  id: row.id,
  entryTime: row.entry_time,
});

/** The slot the build's own rule takes from a date's rows now, or null. */
function newPickOf(snapshots: readonly SnapshotRow[]): PickRef | null {
  const pick = pickFeatureSnapshot(snapshots);
  return pick == null ? null : refOf(pick);
}

const slotsOf = (rows: readonly SnapshotRow[]): string =>
  rows.map((r) => r.entry_time).join(', ');

/**
 * Which snapshot a stored row came from, and whether it must be repaired.
 * `snapshots` are the date's market_snapshots rows in id order.
 */
export function classifyDate(
  stored: StoredRow,
  snapshots: readonly SnapshotRow[],
): Verdict {
  // A date with no pick has no vix, vix1d or sigma. It may still hold an
  // `spx_open`, which the build fills from `outcomes.day_open` when the pick
  // gave none, so the open alone is not a stored pick (and a date the repair
  // left with no pick must not come back as one to check by hand). But a real
  // no-pick build stores feature_completeness 0. The same NULLs with more than
  // that, on a date that has snapshot rows, are what a stopped apply leaves
  // (the blank without the rebuild): never "no stored pick". A date with no
  // snapshot row at all was never picked from one, so the plain repair has
  // nothing to blank there and the same NULLs mean "no stored pick". A forced
  // `--by-hand` apply does blank such a date when it holds values of an older
  // build; if that apply stops between the blank and the rebuild, the date reads
  // as "no stored pick" here, and only `findUnfinished`, through the backup,
  // catches it.
  if ([stored.vix, stored.vix1d, stored.sigma].every((v) => num(v) == null)) {
    if (snapshots.length === 0 || num(stored.feature_completeness) === 0) {
      return { kind: 'no-stored-pick' };
    }
    return {
      kind: 'by-hand',
      reason: `no vix, vix1d or sigma is stored, but feature_completeness is ${stored.feature_completeness ?? 'NULL'} (a build with no pick stores 0): an apply may have stopped between the blank and the rebuild`,
      newPick: newPickOf(snapshots),
      snapshotRows: snapshots.length,
    };
  }
  const matches = snapshots.filter(
    (row) =>
      featureSnapshotRejectionBeforeCut(row) == null &&
      sameNumber(row.vix, stored.vix) &&
      sameNumber(row.vix1d, stored.vix1d) &&
      sameNumber(row.spx_open, stored.spx_open) &&
      sameNumber(row.sigma, stored.sigma),
  );
  if (matches.length === 0) {
    return {
      kind: 'by-hand',
      reason:
        'no trusted snapshot of the date holds the stored vix, vix1d, spx_open and sigma',
      newPick: newPickOf(snapshots),
      snapshotRows: snapshots.length,
    };
  }
  const late = matches.filter(
    (row) => featureSnapshotRejection(row) === 'after-cut',
  );
  if (late.length === 0) return { kind: 'fine' };
  if (late.length < matches.length) {
    return {
      kind: 'by-hand',
      reason: `the stored values match slots on both sides of 10:00 CT (${slotsOf(matches)})`,
      newPick: newPickOf(snapshots),
      snapshotRows: snapshots.length,
    };
  }
  return {
    kind: 'affected',
    stored: late.map(refOf),
    newPick: newPickOf(snapshots),
  };
}

export interface DatePlan {
  date: string;
  /** The slots the stored row's values match, all after 10:00 CT. */
  stored: PickRef[];
  /**
   * What the build's rule takes now; null: no row can be trusted by 10:00 CT, or
   * the date has no row (`snapshotRows` tells which on a forced date).
   */
  newPick: PickRef | null;
  rowMd5: string;
  /** Later dates whose `vvix_percentile` the apply recomputes. */
  vvixDates: string[];
  /**
   * Set on a date `--by-hand` forced: why the dry run listed it "check by hand".
   * Such a date has no stored slots (`stored` is empty).
   */
  byHandReason?: string;
  /**
   * Set with `byHandReason`: how many `market_snapshots` rows the date has. The
   * cron stores feature_completeness 0 for a date with rows and none trusted,
   * but for a date with no row it leaves the snapshot keys out and scores the
   * other groups, so no pick means something else there. An affected date always
   * has rows, so it does not carry this.
   */
  snapshotRows?: number;
}

export interface ByHand {
  date: string;
  reason: string;
}

export interface RepairPlan {
  /** Affected dates, oldest first. */
  dates: DatePlan[];
  byHand: ByHand[];
  /** `training_features` dates read. */
  read: number;
  /** Dates whose stored pick is at or before 10:00 CT. */
  fine: number;
  /** Dates holding no vix, vix1d or sigma: no pick to repair. */
  noStoredPick: number;
}

export interface Classified {
  stored: StoredRow;
  verdict: Verdict;
}

/** The verdict of every stored date. `snapshotsOf` maps a date to its rows. */
export function classifyAll(
  stored: readonly StoredRow[],
  snapshotsOf: ReadonlyMap<string, readonly SnapshotRow[]>,
): Classified[] {
  return stored.map((row) => ({
    stored: row,
    verdict: classifyDate(row, snapshotsOf.get(row.date) ?? []),
  }));
}

/**
 * The plan from the verdicts, and the up-to-20 later dates (`laterOf`: the first
 * `VVIX_HISTORY` later dates with a `vvix`, by repaired date). A later date the
 * plan repairs itself is left out of an earlier date's list. `forced` are the
 * dates `--by-hand` names: a "check by hand" verdict among them is planned like
 * an affected date (no stored slots, its reason on the plan) instead of listed.
 */
export function buildPlan(
  classified: readonly Classified[],
  laterOf: ReadonlyMap<string, readonly string[]>,
  forced: ReadonlySet<string> = new Set(),
): RepairPlan {
  const repaired = new Set(
    classified
      .filter(
        ({ stored, verdict }) =>
          verdict.kind === 'affected' ||
          (verdict.kind === 'by-hand' && forced.has(stored.date)),
      )
      .map((c) => c.stored.date),
  );
  const plan: RepairPlan = {
    dates: [],
    byHand: [],
    read: classified.length,
    fine: 0,
    noStoredPick: 0,
  };
  for (const { stored, verdict } of classified) {
    if (verdict.kind === 'fine') plan.fine += 1;
    else if (verdict.kind === 'no-stored-pick') plan.noStoredPick += 1;
    else if (verdict.kind === 'by-hand' && !forced.has(stored.date)) {
      plan.byHand.push({ date: stored.date, reason: verdict.reason });
    } else {
      const datePlan: DatePlan = {
        date: stored.date,
        stored: verdict.kind === 'affected' ? verdict.stored : [],
        newPick: verdict.newPick,
        rowMd5: stored.rowMd5,
        vvixDates: (laterOf.get(stored.date) ?? []).filter(
          (d) => !repaired.has(d),
        ),
      };
      if (verdict.kind === 'by-hand') {
        datePlan.byHandReason = verdict.reason;
        datePlan.snapshotRows = verdict.snapshotRows;
      }
      plan.dates.push(datePlan);
    }
  }
  return plan;
}

/** What each verdict that is not "check by hand" says the date is, for a refusal. */
const NOT_BY_HAND: Record<Exclude<Verdict['kind'], 'by-hand'>, string> = {
  fine: 'fine (its stored pick is at or before 10:00 CT)',
  affected: 'affected (a plain dry run plans it: leave it out of --by-hand)',
  'no-stored-pick':
    'no stored pick (no vix, vix1d or sigma is stored, so there is no pick to repair)',
};

/**
 * `--by-hand` takes only dates the dry run lists "check by hand": throws, naming
 * each named date that is not one and what it is instead, so nothing is planned.
 * A date with no `training_features` row is named too.
 */
export function requireByHandDates(
  named: readonly string[],
  classified: readonly Classified[],
): void {
  const verdictOf = new Map(classified.map((c) => [c.stored.date, c.verdict]));
  const problems: string[] = [];
  for (const date of named) {
    const verdict = verdictOf.get(date);
    if (verdict == null) problems.push(`${date}: no training_features row`);
    else if (verdict.kind !== 'by-hand') {
      problems.push(`${date}: ${NOT_BY_HAND[verdict.kind]}`);
    }
  }
  if (problems.length === 0) return;
  throw new Error(
    `--by-hand takes only dates the dry run lists "check by hand", and these are not. Nothing was planned or written.\n  ${problems.join('\n  ')}\nIf an earlier apply already repaired some of these dates, dry-run --by-hand again with the remaining dates.`,
  );
}

/**
 * What the file's plan and a fresh one disagree on, one line per problem. A date
 * the file lists that the fresh plan no longer does needs no repair now (it was
 * repaired since, or no longer matches), so it is not a problem and the apply
 * leaves it. A date the fresh plan lists that the file does not is left alone
 * too: the apply writes only what the dry run named.
 */
export function comparePlan(
  file: readonly DatePlan[],
  fresh: readonly DatePlan[],
): string[] {
  const problems: string[] = [];
  const freshBy = new Map(fresh.map((d) => [d.date, d]));
  for (const then of file) {
    const now = freshBy.get(then.date);
    if (now == null) continue;
    if (!isDeepStrictEqual(now, then)) {
      problems.push(
        `${then.date}: the dry run read ${JSON.stringify(then)}, the fresh plan has ${JSON.stringify(now)}`,
      );
    }
  }
  return problems;
}

// ── Scope and exit codes ────────────────────────────────────────────────────

export interface Scope {
  /**
   * `YYYY-MM-DD`: only this date; null: every `training_features` date, or the
   * `byHand` ones.
   */
  date: string | null;
  /**
   * `--by-hand`: exactly these dates, oldest first, each one the dry run lists
   * "check by hand" (and `date` is null). Absent for every other scope.
   */
  byHand?: string[];
}

/** A short name for the scope: the plan file's, and the report's for all but by-hand. */
export function scopeLabel(scope: Scope): string {
  const [first, ...rest] = scope.byHand ?? [];
  if (first == null) return scope.date ?? 'all';
  return rest.length === 0
    ? `by-hand-${first}`
    : `by-hand-${first}-plus-${rest.length}`;
}

/**
 * The one-date-first rule, decided on the scope the PLAN FILE records: a file
 * that covers every date, or names more than one `--by-hand` date, writes
 * several, so it needs `--all`.
 */
export function checkApplyScope(
  file: { scope: Scope },
  args: { all: boolean; planFile: string },
): void {
  if (args.all) return;
  // The by-hand dates are read first: a scope that named a date as well would
  // otherwise skip the rule, while the read and the label go by the list.
  const named = file.scope.byHand;
  if (named != null) {
    if (named.length <= 1) return;
    throw new Error(
      `${args.planFile} names ${named.length} dates with --by-hand. Apply one date first: dry-run with --by-hand <date> and apply that plan. To apply every date in this plan, add --all. Nothing was written.`,
    );
  }
  if (file.scope.date != null) return;
  throw new Error(
    `${args.planFile} covers every date. Apply one date first: dry-run with --date <date> and apply that plan. To apply every date in this plan, add --all. Nothing was written.`,
  );
}

/**
 * `done`; `stale`: the row is not the one the dry run read, nothing was
 * written; `refused`: a read or the backup file failed before the first write,
 * nothing was written; `failed`: the apply wrote and then failed, and the date
 * was restored (or, with `restored` false, was not).
 */
type DateState = 'done' | 'stale' | 'refused' | 'failed';

export interface ColumnChange {
  column: string;
  before: string | null;
  after: string | null;
}

export interface DateOutcome {
  date: string;
  state: DateState;
  /** The backup written before the date's first write, or null when none was. */
  backupFile: string | null;
  /** What the rebuild answered, or why the date was left alone. */
  note: string;
  /** Columns of the rebuilt row that moved against the backup (`done`). */
  moved: ColumnChange[];
  /** Later dates whose `vvix_percentile` changed. */
  vvixMoved: string[];
  /** `failed`: whether the date and its later dates are back to the backup. */
  restored: boolean;
}

export interface ApplyResult {
  /** Outcomes in the order run; the run stops at the first one that is not `done`. */
  dates: DateOutcome[];
  /** Planned dates the run never reached. */
  notRun: string[];
}

export function exitCodeOf(result: { applied: ApplyResult | null }): 0 | 1 {
  return result.applied != null &&
    result.applied.dates.some((d) => d.state !== 'done')
    ? 1
    : 0;
}

// ── Arguments ───────────────────────────────────────────────────────────────

export interface CliArgs extends Scope {
  /** Confirms an apply of a plan whose file covers every date. */
  all: boolean;
  apply: boolean;
  planFile: string | null;
  undoFile: string | null;
  backupDir: string;
  envFile: string | null;
  help: boolean;
}

export const USAGE = `Usage: npx tsx scripts/repair-late-snapshot-picks.ts [--date D | --by-hand D[,D...]]
       npx tsx scripts/repair-late-snapshot-picks.ts --plan <dry-run file> [--apply [--all]]
       npx tsx scripts/repair-late-snapshot-picks.ts --undo-file <backup> [--apply]

Re-picks the dates whose 10:00 CT features came from a market_snapshots slot after
10:00 CT. The build now takes the nearest trusted slot at or before 10:00 CT
(within the hour), or none, which leaves the date with feature_completeness 0.
A date with no market_snapshots row at all (only --by-hand reaches one) is scored
on its other groups instead, so its completeness is that share, not 0.

The dry run is the default, with no scope meaning every date: it reads the
database DATABASE_URL points at (production, in .env.local), writes nothing to
it, and prints per affected date the slot the stored row came from, the slot the
build's rule takes now (or "no pick"), the 23 columns the apply blanks and the
later dates whose vvix_percentile it recomputes. A date whose stored values match
no trusted slot, or slots on both sides of 10:00 CT, is listed "check by hand"
and is not written unless you name it with --by-hand. It writes a plan file under
${BACKUP_DIR}/.

--by-hand <D[,D...]> is the dry run for exactly those dates, which you have
checked: each must still be "check by hand", or the run refuses, naming the date
and what it is instead (fine, affected, no stored pick, no training_features
row). Each is planned like an affected date, with the slot the build's rule takes
now (or "no pick") and no stored slot, and applied the same way: blank, rebuild,
check. That clears values a rebuild alone keeps (a leftover from an older build).

--apply needs --plan <that file>. It plans afresh over the file's scope and
refuses unless every date it will write is the file's. Then, one date at a time,
oldest first: it backs up the full rows of the date and of the later dates (never
overwriting a file), blanks the 23 columns only where the row still hashes to the
dry run's, rebuilds the date by calling the deployed cron (APP_URL and CRON_SECRET
from the env file, never printed), recomputes vvix_percentile on the later dates
and prints every column that moved. Any failure restores the date from its backup,
stops the run and exits 1. --plan without --apply only checks the file.

One date first: a plan that covers every date (a dry run with no --date), or
names more than one --by-hand date, is applied only with --all as well. Dry-run
one date with --date or --by-hand, apply that plan, then the rest.

--undo-file restores one date's backup, each row only where it still holds what
the apply left. Undo several dates in reverse order.

Options:
  --date <D>         only this date, YYYY-MM-DD (a dry run's scope)
  --by-hand <D[,D...]>  exactly these dates, each "check by hand" now (a dry
                     run's scope); it contradicts --date
  --plan <f>         a dry-run file: check it, or with --apply write it; it
                     contradicts --date and --by-hand
  --apply            write the plan named by --plan
  --all              with --apply --plan: confirm a plan that covers every date
                     or names more than one --by-hand date
  --undo-file <f>    restore a backup (with --apply; without it, only counts)
  --backup-dir <d>   where the plan and the backups go (default ${BACKUP_DIR})
  --env-file <path>  .env.local to load (default: the nearest one up the tree)
  --help, -h         print this and exit`;

function checkDate(flag: string, value: string | undefined): string {
  if (value == null || value.startsWith('--')) {
    throw new Error(`${flag} needs a value`);
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`${flag} must be a real date, YYYY-MM-DD (got "${value}")`);
  }
  return value;
}

/** A comma-separated list of real dates: at least one, none twice, oldest first. */
function checkDates(flag: string, value: string | undefined): string[] {
  if (value == null || value.startsWith('--')) {
    throw new Error(`${flag} needs a value`);
  }
  if (value === '') throw new Error(`${flag} needs at least one date`);
  const dates = value.split(',').map((d) => checkDate(flag, d));
  const twice = dates.find((d, i) => dates.indexOf(d) !== i);
  if (twice != null) throw new Error(`${flag} names ${twice} twice`);
  return dates.sort((a, b) => a.localeCompare(b));
}

export function parseArgs(argv: readonly string[]): CliArgs {
  const args: CliArgs = {
    date: null,
    all: false,
    apply: false,
    planFile: null,
    undoFile: null,
    backupDir: BACKUP_DIR,
    envFile: null,
    help: false,
  };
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
      case '--all':
        args.all = true;
        break;
      case '--date':
        args.date = checkDate(flag, next);
        i += 1;
        break;
      case '--by-hand':
        args.byHand = checkDates(flag, next);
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
  if (
    args.undoFile != null &&
    (args.planFile != null || args.all || args.date != null)
  ) {
    throw new Error(
      '--undo-file restores a backup: it contradicts --plan, --all and --date',
    );
  }
  if (args.undoFile != null && args.byHand != null) {
    throw new Error('--undo-file restores a backup: it contradicts --by-hand');
  }
  if (args.undoFile != null) return args;
  if (args.planFile != null && args.date != null) {
    throw new Error(
      '--plan names its own scope (the dry-run file records it): it contradicts --date',
    );
  }
  if (args.planFile != null && args.byHand != null) {
    throw new Error(
      '--plan names its own scope (the dry-run file records it): it contradicts --by-hand',
    );
  }
  if (args.date != null && args.byHand != null) {
    throw new Error('--by-hand names its own dates: it contradicts --date');
  }
  if (args.apply && args.planFile == null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written',
    );
  }
  if (args.all && !(args.apply && args.planFile != null)) {
    throw new Error(
      '--all only confirms --apply --plan <dry-run file>: it lets a plan that covers every date be applied',
    );
  }
  return args;
}

// ── The report ──────────────────────────────────────────────────────────────

const shown = (value: string | null): string => {
  if (value == null) return 'NULL';
  return value.length > SHOWN_VALUE
    ? `${value.slice(0, SHOWN_VALUE)}...`
    : value;
};

/** A list of items, at most LISTED of them, and the count of the rest. */
function listed(items: readonly string[]): string {
  const head = items.slice(0, LISTED).join(', ');
  return items.length > LISTED
    ? `${head}, and ${items.length - LISTED} more`
    : head;
}

const refText = (ref: PickRef): string => `${ref.entryTime} (id ${ref.id})`;

export interface ReportInput {
  plan: RepairPlan;
  scope: Scope;
  planFile: string | null;
}

/**
 * Where the rebuild takes a date's features from: the new pick, or what no pick
 * means. With rows and none trusted the build stores completeness 0 and the
 * date leaves training. With no row at all (a forced date only) it sets no
 * no-pick flag: the snapshot keys are absent, and completeness is the other
 * groups'. In both, `spx_open` may still come back from `outcomes` (the
 * build's fallback).
 */
function pickText(d: DatePlan): string {
  if (d.newPick != null) return refText(d.newPick);
  return d.snapshotRows === 0
    ? 'no pick (no market_snapshots row: the snapshot features stay NULL, except that spx_open may come back from outcomes, and the cron computes feature_completeness from the other groups)'
    : 'no pick (feature_completeness 0: the date leaves training, and the snapshot features stay NULL, except that spx_open may come back from outcomes)';
}

export function formatReport(result: ReportInput): string {
  const { plan } = result;
  const { byHand } = result.scope;
  const scopeText =
    byHand == null ? scopeLabel(result.scope) : `by hand, ${listed(byHand)}`;
  const lines = [
    `Scope: ${scopeText}`,
    `Dates read: ${plan.read}. To repair: ${plan.dates.length}. Stored pick at or before 10:00 CT: ${plan.fine}. No stored pick: ${plan.noStoredPick}. Check by hand: ${plan.byHand.length}.`,
  ];
  if (plan.dates.length > 0) {
    lines.push(
      `The apply blanks ${BLANK_COLUMNS.length} columns per date, then rebuilds it: ${BLANK_COLUMNS.join(', ')}.`,
      'A rebuild recomputes every column of the date, so the values it leaves cannot be predicted here: the apply prints each column that moved.',
    );
  }
  for (const d of plan.dates) {
    const next = pickText(d);
    lines.push(
      d.byHandReason == null
        ? `${d.date}: stored pick ${d.stored.map(refText).join(' / ')} -> ${next}`
        : `${d.date}: check by hand (${d.byHandReason}), forced by --by-hand -> ${next}`,
      `  row md5 ${d.rowMd5}; vvix_percentile recomputed on ${d.vvixDates.length} later dates${
        d.vvixDates.length > 0 ? ` (${listed(d.vvixDates)})` : ''
      }`,
    );
  }
  if (plan.byHand.length > 0) {
    lines.push('Check by hand (never written):');
    for (const b of plan.byHand.slice(0, LISTED)) {
      lines.push(`  ${b.date}: ${b.reason}`);
    }
    if (plan.byHand.length > LISTED) {
      lines.push(`  ... and ${plan.byHand.length - LISTED} more`);
    }
  }
  if (result.planFile != null) lines.push(`Plan file: ${result.planFile}`);
  return lines.join('\n');
}

export function formatApplyReport(applied: ApplyResult): string {
  if (applied.dates.length === 0) {
    return 'Nothing to write: no planned date needs a repair now.';
  }
  const lines: string[] = [];
  for (const d of applied.dates) {
    lines.push(`${d.date}: ${d.state}. ${d.note}`);
    if (d.backupFile != null) lines.push(`  Backup: ${d.backupFile}`);
    if (d.state === 'done') {
      lines.push(
        `  vvix_percentile moved on ${d.vvixMoved.length} later dates${
          d.vvixMoved.length > 0 ? ` (${listed(d.vvixMoved)})` : ''
        }`,
        `  ${d.moved.length} columns moved:`,
      );
      for (const c of d.moved) {
        lines.push(`    ${c.column}: ${shown(c.before)} -> ${shown(c.after)}`);
      }
    }
    if (d.state === 'failed') {
      lines.push(
        d.restored
          ? '  The date and its later dates are restored from the backup.'
          : '  NOT RESTORED: the rows named above are not the backup, and the backup above is what to restore from. A run refuses to go on while the date itself is not that backup; if only a later date is left, it refuses once the date is next repaired.',
      );
    }
  }
  if (applied.notRun.length > 0) {
    lines.push(`Not run, the run stopped: ${listed(applied.notRun)}`);
  }
  const backups = applied.dates
    .filter((d) => d.state === 'done' && d.backupFile != null)
    .map((d) => d.backupFile as string);
  if (backups.length > 0) {
    lines.push(
      `To undo, newest first: ${[...backups]
        .reverse()
        .map(
          (f) =>
            `npx tsx scripts/repair-late-snapshot-picks.ts --undo-file ${f} --apply`,
        )
        .join('; ')}`,
    );
  }
  return lines.join('\n');
}

// ── Reading the database ────────────────────────────────────────────────────

function chunksOf<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

const textOrNull = (value: unknown): string | null =>
  value == null ? null : String(value);

/**
 * The `training_features` dates in a scope that exist, oldest first. A date the
 * scope names with no row is not among them.
 */
async function readStored(sql: Sql, scope: Scope): Promise<StoredRow[]> {
  const named = scope.byHand ?? (scope.date == null ? null : [scope.date]);
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(t.date, 'YYYY-MM-DD') AS date,
              t.vix::text AS vix, t.vix1d::text AS vix1d,
              t.spx_open::text AS spx_open, t.sigma::text AS sigma,
              t.feature_completeness::text AS feature_completeness,
              md5(to_jsonb(t)::text) AS row_md5
         FROM training_features t
        WHERE ($1::date[] IS NULL OR t.date = ANY($1::date[]))
        ORDER BY t.date`,
      [named],
    ),
  )) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    date: String(r.date),
    vix: textOrNull(r.vix),
    vix1d: textOrNull(r.vix1d),
    spx_open: textOrNull(r.spx_open),
    sigma: textOrNull(r.sigma),
    feature_completeness: textOrNull(r.feature_completeness),
    rowMd5: String(r.row_md5),
  }));
}

/**
 * The dates' `market_snapshots` rows, in id order, with the columns the build's
 * own read takes for its pick and the same trust text (R5: a chunk of dates per
 * query).
 */
async function readSnapshots(
  sql: Sql,
  dates: readonly string[],
): Promise<Map<string, SnapshotRow[]>> {
  const bySnapshotDate = new Map<string, SnapshotRow[]>();
  for (const chunk of chunksOf(dates, READ_CHUNK)) {
    const rows = (await withDbRetry(() =>
      sql.query(
        `SELECT id, to_char(date, 'YYYY-MM-DD') AS day, entry_time,
                vix::text AS vix, vix1d::text AS vix1d,
                spx_open::text AS spx_open, sigma::text AS sigma,
                spx::text AS spx, spx_low::text AS spx_low,
                spx_high::text AS spx_high,
                ${SNAPSHOT_TRUST_COLUMNS_SQL}
           FROM market_snapshots
          WHERE date = ANY($1::date[])
          ORDER BY id ASC`,
        [chunk],
      ),
    )) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const day = String(r.day);
      const list = bySnapshotDate.get(day) ?? [];
      list.push({
        id: Number(r.id),
        entry_time: String(r.entry_time),
        vix: textOrNull(r.vix),
        vix1d: textOrNull(r.vix1d),
        spx_open: textOrNull(r.spx_open),
        sigma: textOrNull(r.sigma),
        spx: textOrNull(r.spx),
        spx_low: textOrNull(r.spx_low),
        spx_high: textOrNull(r.spx_high),
        is_backtest: r.is_backtest as boolean | null,
        flag_reliable: r.flag_reliable as boolean,
        missing_yesterday: r.missing_yesterday as boolean,
        saved_day_offset: Number(r.saved_day_offset),
        saved_minutes_ct: Number(r.saved_minutes_ct),
      });
      bySnapshotDate.set(day, list);
    }
  }
  return bySnapshotDate;
}

/** Per date, the first `VVIX_HISTORY` later dates with a `vvix`, oldest first. */
async function readLater(
  sql: Sql,
  dates: readonly string[],
): Promise<Map<string, string[]>> {
  const later = new Map<string, string[]>();
  if (dates.length === 0) return later;
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(a.d, 'YYYY-MM-DD') AS affected,
              to_char(l.date, 'YYYY-MM-DD') AS later
         FROM unnest($1::date[]) AS a(d)
        CROSS JOIN LATERAL (
              SELECT t.date FROM training_features t
               WHERE t.date > a.d AND t.vvix IS NOT NULL
               ORDER BY t.date LIMIT ${VVIX_HISTORY}) l
        ORDER BY a.d, l.date`,
      [dates],
    ),
  )) as Array<Record<string, unknown>>;
  for (const r of rows) {
    const key = String(r.affected);
    later.set(key, [...(later.get(key) ?? []), String(r.later)]);
  }
  return later;
}

/** The plan for a scope: the reads, then the pure steps. */
async function readPlan(sql: Sql, scope: Scope): Promise<RepairPlan> {
  const stored = await readStored(sql, scope);
  const snapshotsOf = await readSnapshots(
    sql,
    stored.map((s) => s.date),
  );
  const classified = classifyAll(stored, snapshotsOf);
  // `--by-hand` plans the dates it names, and only while each is still "check by
  // hand": any other kind refuses here, before a plan or a file exists.
  if (scope.byHand != null) requireByHandDates(scope.byHand, classified);
  const forced = new Set(scope.byHand);
  const repaired = classified
    .filter((c) => c.verdict.kind === 'affected' || forced.has(c.stored.date))
    .map((c) => c.stored.date);
  return buildPlan(classified, await readLater(sql, repaired), forced);
}

// ── Files ───────────────────────────────────────────────────────────────────

const DateText = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Md5 = z.string().regex(/^[0-9a-f]{32}$/);
const PickRefSchema = z.strictObject({
  id: z.number().int(),
  entryTime: z.string(),
});
const DatePlanSchema: z.ZodType<DatePlan> = z.strictObject({
  date: DateText,
  stored: z.array(PickRefSchema),
  newPick: PickRefSchema.nullable(),
  rowMd5: Md5,
  vvixDates: z.array(DateText),
  byHandReason: z.string().optional(),
  snapshotRows: z.number().int().nonnegative().optional(),
});
const PlanFileSchema = z.strictObject({
  note: z.string(),
  createdAt: z.string(),
  database: z.string(),
  // One date or a --by-hand list, never both: the one-date-first rule, the read
  // and the file name each go by one of them.
  scope: z
    .strictObject({
      date: DateText.nullable(),
      byHand: z.array(DateText).min(1).optional(),
    })
    .refine((s) => s.date == null || s.byHand == null, {
      message: 'a scope names one date or a --by-hand list, not both',
    }),
  summary: z.string(),
  dates: z.array(DatePlanSchema),
});
const BackupSchema = z.strictObject({
  note: z.string(),
  createdAt: z.string(),
  database: z.string(),
  date: DateText,
  /** Full rows as `to_jsonb(row)::text`, verbatim, so a NUMERIC keeps every digit. */
  rows: z.array(
    z.strictObject({
      date: DateText,
      role: z.enum(['target', 'later']),
      md5: Md5,
      json: z.string(),
    }),
  ),
  /** What the rows held when the date was done; null while it is not. */
  applied: z
    .strictObject({
      at: z.string(),
      rows: z.array(z.strictObject({ date: DateText, md5: Md5 })),
    })
    .nullable(),
});
type Backup = z.infer<typeof BackupSchema>;

const BACKUP_NOTE =
  'Backup of one date and the later dates whose vvix_percentile a repair recomputes, as full training_features rows. `--undo-file <this file> --apply` restores them, each row only where it still holds what the repair left.';
const PLAN_NOTE =
  "What a dry run found. `--apply --plan <this file>` plans afresh over this file's scope and writes only the dates listed here, and only if each is still as read. A plan that covers every date also needs `--all`: apply one date first.";
const PLAN_NOTE_BY_HAND =
  'What a --by-hand dry run planned for the dates the owner named. `--apply --plan <this file>` plans afresh over those dates, refuses unless each is still "check by hand", and writes only the dates listed here, and only if each is still as read. A plan of more than one date also needs `--all`: apply one date first.';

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

/**
 * A rename onto a file that a virus scanner, an indexer or an editor holds open
 * fails on Windows with one of these until the lock lets go.
 */
const RENAME_LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY']);
/** How many times the rename is tried, and the wait between tries (about 1 s in all). */
const RENAME_TRIES = 5;
const RENAME_WAIT_MS = 250;

/**
 * Replace a file this run wrote with its completed version. The new content goes
 * to a temporary file first and is renamed over the old one, so the old content
 * (a backup is the only copy of the rows) is whole until the rename, whatever
 * happens before it. A temporary file left by an earlier run is overwritten (it
 * is this file's own, and a run that stopped between the two steps left it): the
 * file is opened with `w`, never removed. The rename is tried a few times when
 * the file is locked.
 */
async function replaceFile(file: string, payload: object): Promise<void> {
  const temporary = `${file}.tmp`;
  writeFileSync(temporary, JSON.stringify(payload), {
    flag: 'w',
    flush: true,
  });
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(temporary, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (!RENAME_LOCKED.has(code) || attempt >= RENAME_TRIES) throw err;
      await sleep(RENAME_WAIT_MS);
    }
  }
}

/**
 * Mark a backup finished with nothing left to undo: its record of the end has no
 * rows. For a backup whose date is back to the backup (a failure that was
 * restored, an undo, a blank that matched nothing). Without it `findUnfinished`
 * would call the backup a stopped apply as soon as the date is repaired later,
 * because the date no longer hashes to the backup then.
 */
async function closeBackup(file: string, backup: Backup): Promise<void> {
  await replaceFile(file, {
    ...backup,
    applied: { at: new Date().toISOString(), rows: [] },
  });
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

// ── The cron call ───────────────────────────────────────────────────────────

interface CronTarget {
  origin: string;
  secret: string;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Where the rebuild goes and how it authenticates, from the env the CLI loaded.
 * Checked before the apply reads or writes anything. The messages name the
 * variables and never their values. The secret goes only to an `https` origin
 * (a local dev server on a loopback host may be `http`).
 */
function cronTarget(): CronTarget {
  const appUrl = process.env.APP_URL;
  const secret = process.env.CRON_SECRET;
  if (appUrl == null || appUrl === '') {
    throw new Error(
      'APP_URL is not set: the apply rebuilds each date through the deployed cron. Nothing was written.',
    );
  }
  if (secret == null || secret === '') {
    throw new Error(
      'CRON_SECRET is not set: the cron answers only a bearer. Nothing was written.',
    );
  }
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch (err) {
    throw new Error('APP_URL is not a URL. Nothing was written.', {
      cause: err,
    });
  }
  const local = url.protocol === 'http:' && LOOPBACK.has(url.hostname);
  if (url.protocol !== 'https:' && !local) {
    throw new Error(
      'APP_URL must be an https URL: the bearer goes in the request. Nothing was written.',
    );
  }
  return { origin: url.origin, secret };
}

/**
 * The statuses the cron answers with (`CronStatus`). Any other text is not the
 * cron's answer, so no text of a body can reach a report through `status`.
 */
const CronAnswer = z.object({
  status: z.enum(['success', 'partial', 'error', 'skipped']),
  featuresBuilt: z.number(),
});
const CronErrors = z.object({ errors: z.number() });

/**
 * Connection errors that mean the request never went out: the host did not
 * resolve or refused the connection. Any other failure of the call (an abort, a
 * reset, a timeout, and ENETUNREACH or EHOSTUNREACH, which undici can raise on a
 * socket that already carried the request) may have come after the function
 * started.
 */
const NEVER_SENT = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED']);

/** Whether a failed `fetch` never sent the request (see `NEVER_SENT`). */
function neverSent(err: unknown): boolean {
  const cause = (err as { cause?: unknown } | null)?.cause as
    | { code?: unknown; errors?: Array<{ code?: unknown }> }
    | undefined;
  const codes = [
    cause?.code,
    ...(cause?.errors ?? []).map((e) => e.code),
  ].filter((c) => c != null);
  return codes.length > 0 && codes.every((c) => NEVER_SENT.has(String(c)));
}

interface Rebuild {
  ok: boolean;
  /** HTTP status, the body's `status`, `featuresBuilt` and `errors`: never the body. */
  summary: string;
  /**
   * When the call got no answer, or an answer that is not the cron's own JSON
   * (a platform error page), and the function may still be running: the instant
   * (ms) before which a restore must not run. Null when the cron answered
   * (even `error` or `partial`) or the request never went out.
   */
  settleAt: number | null;
}

/**
 * Rebuild one date through the deployed cron and read its JSON answer. The cron
 * answers HTTP 200 even when the date's build throws (`status: 'error'`), so the
 * HTTP status alone says nothing: the rebuild counts only for `status ===
 * 'success'` with `featuresBuilt === 1`.
 */
async function rebuildDate(target: CronTarget, date: string): Promise<Rebuild> {
  const url = new URL('/api/cron/build-features', target.origin);
  url.searchParams.set('date', date);
  const startedAt = Date.now();
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { authorization: `Bearer ${target.secret}` },
      signal: AbortSignal.timeout(REBUILD_ABORT_MS),
    });
  } catch (err) {
    // The call may have reached the function and still be running there: a
    // restore that came first would be overwritten by its late write. So the
    // restore waits until the function is dead (`SETTLE_AFTER_CALL_MS` after the
    // call began), unless the request never went out.
    const name = err instanceof Error ? err.name : 'error';
    const sent = !neverSent(err);
    return {
      ok: false,
      summary: `no answer from the cron (${name})${
        sent ? '; its function may still have been running' : ''
      }`,
      settleAt: sent ? startedAt + SETTLE_AFTER_CALL_MS : null,
    };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // Not JSON: reported below.
  }
  const answer = CronAnswer.safeParse(body);
  if (!answer.success) {
    // Not the cron's own answer: a platform page (a 504 FUNCTION_INVOCATION_TIMEOUT,
    // a 502, an HTML body). The function may have run on, and a platform
    // timeout is no proof that it stopped, so this waits like no answer. A
    // cron answer of `error` or `partial` is the function's own and ended it.
    return {
      ok: false,
      summary: `HTTP ${res.status}, the answer was not the cron's JSON; its function may still have been running`,
      settleAt: startedAt + SETTLE_AFTER_CALL_MS,
    };
  }
  const errors = CronErrors.safeParse(body);
  const summary = `HTTP ${res.status}, status ${answer.data.status}, featuresBuilt ${answer.data.featuresBuilt}${
    errors.success ? `, errors ${errors.data.errors}` : ''
  }`;
  return {
    ok:
      res.status === 200 &&
      answer.data.status === 'success' &&
      answer.data.featuresBuilt === 1,
    summary,
    settleAt: null,
  };
}

// ── The write ───────────────────────────────────────────────────────────────

/** One full row as it is stored: its date, `to_jsonb(row)::text` and the md5 of that. */
interface Image {
  date: string;
  json: string;
  md5: string;
}

async function readImages(
  sql: Sql,
  dates: readonly string[],
): Promise<Image[]> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(t.date, 'YYYY-MM-DD') AS date,
              to_jsonb(t)::text AS json,
              md5(to_jsonb(t)::text) AS md5
         FROM training_features t
        WHERE t.date = ANY($1::date[])
        ORDER BY t.date`,
      [dates],
    ),
  )) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    date: String(r.date),
    json: String(r.json),
    md5: String(r.md5),
  }));
}

/** The columns of `training_features` now: what a backup's keys must be. */
async function readColumns(sql: Sql): Promise<Set<string>> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'training_features'`,
    ),
  )) as Array<{ column_name: string }>;
  return new Set(rows.map((r) => r.column_name));
}

interface Statement {
  text: string;
  params: unknown[];
}

/** Blank the 23 columns of one date, only where the row still hashes to `md5`. */
const BLANK_SQL = `UPDATE training_features t
   SET ${BLANK_COLUMNS.map((c) => `${c} = NULL`).join(', ')}
 WHERE t.date = $1::date AND md5(to_jsonb(t)::text) = $2
RETURNING to_char(t.date, 'YYYY-MM-DD') AS day`;

/**
 * Put a full row back. `expectMd5` guards it: the row is written only where it
 * still hashes to that; null writes it whatever it holds (a restore of a date
 * this run itself just wrote). The columns are the backup row's own keys, each
 * checked against the table's columns first, so no text from a file reaches SQL
 * unless it names a real column.
 */
function restoreRowStatement(
  columns: ReadonlySet<string>,
  json: string,
  expectMd5: string | null,
): Statement {
  const keys = Object.keys(JSON.parse(json) as Record<string, unknown>).filter(
    (k) => k !== 'id' && k !== 'date',
  );
  const unknown = keys.filter((k) => !columns.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `the backup holds columns training_features no longer has (${unknown.join(', ')}). Nothing was written.`,
    );
  }
  const set = keys
    .map((k) => {
      const q = `"${k.replaceAll('"', '""')}"`;
      return `${q} = r.${q}`;
    })
    .join(', ');
  return {
    text: `UPDATE training_features t SET ${set}
  FROM jsonb_populate_record(NULL::training_features, $1::jsonb) r
 WHERE t.date = r.date AND ($2::text IS NULL OR md5(to_jsonb(t)::text) = $2::text)
RETURNING to_char(t.date, 'YYYY-MM-DD') AS day`,
    params: [json, expectMd5],
  };
}

/**
 * What lets `vvix_percentile` go back on a later date. The recompute is the only
 * step that wrote it, so only that column is put back, never the row.
 * - `written`: the value the recompute wrote; it goes back only where the
 *   column still holds it.
 * - `rest`: the write is not known (the recompute's answer was lost, or the
 *   run was stopped); it goes back only where every other column of the row is
 *   still the backup's.
 */
type PercentileGuard = { kind: 'written'; value: number } | { kind: 'rest' };

function restorePercentileStatement(
  json: string,
  guard: PercentileGuard,
): Statement {
  const guardSql =
    guard.kind === 'written'
      ? 't.vvix_percentile IS NOT DISTINCT FROM $2::numeric(5,4)'
      : `md5((to_jsonb(t) - 'vvix_percentile')::text) = md5(($1::jsonb - 'vvix_percentile')::text)`;
  const params: unknown[] = [json];
  if (guard.kind === 'written') params.push(guard.value);
  return {
    text: `UPDATE training_features t
   SET vvix_percentile = (($1::jsonb) ->> 'vvix_percentile')::numeric
 WHERE t.date = (($1::jsonb) ->> 'date')::date AND ${guardSql}
RETURNING to_char(t.date, 'YYYY-MM-DD') AS day`,
    params,
  };
}

/**
 * Run statements in one transaction. Returns the dates a statement wrote. A
 * transaction is not retried: if its answer were lost after a commit, the retry
 * would match nothing and call the rows changed.
 */
async function commit(
  sql: Sql,
  statements: readonly Statement[],
): Promise<Set<string>> {
  const results = (await sql.transaction((txn) =>
    statements.map(({ text, params }) => txn.query(text, params)),
  )) as unknown as Array<Array<{ day: string }>>;
  const written = new Set<string>();
  for (const done of results) for (const r of done) written.add(r.day);
  return written;
}

/**
 * Every column that differs between two `to_jsonb` rows, as exact text (jsonb
 * keeps a NUMERIC's digits; a JavaScript number would not).
 */
async function diffImages(
  sql: Sql,
  before: string,
  after: string,
): Promise<ColumnChange[]> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT coalesce(a.key, b.key) AS column_name,
              a.value::text AS before, b.value::text AS after
         FROM jsonb_each($1::jsonb) a
         FULL JOIN jsonb_each($2::jsonb) b ON a.key = b.key
        WHERE a.value IS DISTINCT FROM b.value
        ORDER BY 1`,
      [before, after],
    ),
  )) as Array<Record<string, unknown>>;
  // A JSON null is the column's NULL, and so is a key the other row lacks.
  const cell = (value: unknown): string | null =>
    value == null || value === 'null' ? null : String(value);
  return rows.map((r) => ({
    column: String(r.column_name),
    before: cell(r.before),
    after: cell(r.after),
  }));
}

/**
 * Recompute `vvix_percentile` on `dates` with the build's own
 * `addVvixPercentileFeatures`, which reads the table as it stands, and write the
 * values that moved. A date the function sets no value for (too little history)
 * keeps what it holds, as the build's COALESCE does. Returns the dates that
 * moved with the value each was given, which is what a restore guards on.
 */
async function recomputeVvix(
  sql: Sql,
  dates: readonly string[],
): Promise<Array<{ day: string; value: number }>> {
  if (dates.length === 0) return [];
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT to_char(date, 'YYYY-MM-DD') AS day, vvix::float8 AS vvix
         FROM training_features
        WHERE date = ANY($1::date[])
        ORDER BY date`,
      [dates],
    ),
  )) as Array<{ day: string; vvix: number | null }>;
  const days: string[] = [];
  const values: number[] = [];
  for (const row of rows) {
    const features: FeatureRow = { date: row.day, vvix: row.vvix };
    await addVvixPercentileFeatures(sql, row.day, features);
    if (typeof features.vvix_percentile === 'number') {
      days.push(row.day);
      values.push(features.vvix_percentile);
    }
  }
  if (days.length === 0) return [];
  const moved = (await sql.query(
    `UPDATE training_features t SET vvix_percentile = v.pct
       FROM unnest($1::date[], $2::numeric[]) AS v(d, pct)
      WHERE t.date = v.d
        AND t.vvix_percentile IS DISTINCT FROM v.pct::numeric(5,4)
  RETURNING to_char(t.date, 'YYYY-MM-DD') AS day`,
    [days, values],
  )) as Array<{ day: string }>;
  const given = new Map(days.map((day, i) => [day, values[i]!]));
  return moved
    .map((r) => ({ day: r.day, value: given.get(r.day)! }))
    .sort((a, b) => a.day.localeCompare(b.day));
}

interface ApplyContext {
  backupDir: string;
  database: string;
  target: CronTarget;
}

/** What an interrupted terminal shows first: the date, then what it is doing. */
function progress(date: string, text: string): void {
  process.stderr.write(`${date}: ${text}\n`);
}

/** The 23 blank columns as JSON null, laid over a backup row to get its blank form. */
const BLANK_JSON = JSON.stringify(
  Object.fromEntries(BLANK_COLUMNS.map((c) => [c, null])),
);

/**
 * The md5 a date's row has when it is the backup row with the 23 columns blank,
 * worked out by Postgres on the backup's own text, so the digits and the key
 * order are the database's.
 */
async function blankedMd5(sql: Sql, json: string): Promise<string> {
  const rows = (await withDbRetry(() =>
    sql.query(`SELECT md5(($1::jsonb || $2::jsonb)::text) AS md5`, [
      json,
      BLANK_JSON,
    ]),
  )) as Array<{ md5: unknown }>;
  return String(rows[0]?.md5);
}

/**
 * What a failed date puts back, and on what guard. The date's own row goes back
 * whole (the cron rewrote it whole); `target` guards that restore on the md5 the
 * row must hold, or is null when the row's state after this run is not known.
 * A later date goes in `later` only when this run's recompute ran (or may have),
 * and gets only its `vvix_percentile` back, guarded as `later` says for it. A
 * later date not in `later` was not touched by this run, so it is left alone.
 */
interface RestoreGuards {
  target: string | null;
  later: ReadonlyMap<string, PercentileGuard>;
}

/**
 * Put back what a failed date changed, then say what is still not the backup.
 * Returns the dates of the rows this run touched whose row, re-read afterwards,
 * is not the backup's: a row someone else changed since, a row that is gone, a
 * restore that did not take.
 */
async function restoreAfterFailure(
  sql: Sql,
  backup: Backup,
  columns: ReadonlySet<string>,
  guards: RestoreGuards,
): Promise<string[]> {
  const touched = backup.rows.filter(
    (r) => r.role === 'target' || guards.later.has(r.date),
  );
  const dates = touched.map((r) => r.date);
  const current = new Map(
    (await readImages(sql, dates)).map((i) => [i.date, i.md5]),
  );
  const statements: Statement[] = [];
  for (const row of touched) {
    const now = current.get(row.date);
    if (now == null || now === row.md5) continue;
    statements.push(
      row.role === 'target'
        ? restoreRowStatement(columns, row.json, guards.target)
        : restorePercentileStatement(row.json, guards.later.get(row.date)!),
    );
  }
  if (statements.length > 0) await commit(sql, statements);
  const after = new Map(
    (await readImages(sql, dates)).map((i) => [i.date, i.md5]),
  );
  return touched.filter((r) => after.get(r.date) !== r.md5).map((r) => r.date);
}

/** Wait until `at` (ms), saying so: the date is named while the run sleeps. */
async function settleUntil(date: string, at: number): Promise<void> {
  const ms = at - Date.now();
  if (ms <= 0) return;
  progress(
    date,
    `no answer from the cron: waiting ${Math.ceil(ms / 1000)} s so its function cannot write the date after the restore`,
  );
  await sleep(ms);
}

const messageOf = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

/** Close a backup. Returns why it could not be closed, or null when it was. */
async function tryCloseBackup(
  file: string,
  backup: Backup,
): Promise<string | null> {
  try {
    await closeBackup(file, backup);
    return null;
  } catch (err) {
    return messageOf(err);
  }
}

const unclosedNote = (why: string): string =>
  `The backup could not be marked finished (${why}); move it out of the backup directory before the next run.`;

/**
 * Whether the rebuilt row holds the vix, vix1d and sigma of the snapshot the plan
 * says is the new pick, or NULL when there is no pick. The cron that answered
 * may be a deploy older than the cut, which re-picks a slot after 10:00 and
 * still reports success. Returns what differs, or null when the row is right.
 */
async function pickNotTaken(sql: Sql, plan: DatePlan): Promise<string | null> {
  const rows = (await withDbRetry(() =>
    sql.query(
      `SELECT t.vix::text AS vix, t.vix1d::text AS vix1d, t.sigma::text AS sigma,
              s.vix::text AS pick_vix, s.vix1d::text AS pick_vix1d,
              s.sigma::text AS pick_sigma
         FROM training_features t
         LEFT JOIN market_snapshots s ON s.id = $2::int
        WHERE t.date = $1::date`,
      [plan.date, plan.newPick?.id ?? null],
    ),
  )) as Array<Record<string, unknown>>;
  const row = rows[0];
  if (row == null) return 'the date has no row';
  const wrong = (['vix', 'vix1d', 'sigma'] as const).filter(
    (c) => num(textOrNull(row[c])) !== num(textOrNull(row[`pick_${c}`])),
  );
  if (wrong.length === 0) return null;
  const expects =
    plan.newPick == null
      ? 'no pick, so NULL'
      : `${plan.newPick.entryTime} (id ${plan.newPick.id})`;
  const shownValue = (key: string): string => textOrNull(row[key]) ?? 'NULL';
  const differences = wrong
    .map((c) => `${c} is ${shownValue(c)}, not ${shownValue('pick_' + c)}`)
    .join('; ');
  return `${differences} (expected from ${expects})`;
}

/**
 * One date: the steps in the module comment. Returns its outcome and never
 * throws for a failed step: the caller stops the run on any state but `done`.
 */
async function applyDate(
  sql: Sql,
  plan: DatePlan,
  ctx: ApplyContext,
): Promise<DateOutcome> {
  const outcome: DateOutcome = {
    date: plan.date,
    state: 'stale',
    backupFile: null,
    note: '',
    moved: [],
    vvixMoved: [],
    restored: false,
  };
  const said = (text: string): void => progress(plan.date, text);
  const stopped = (state: DateState, note: string): DateOutcome => {
    said(`${state}: ${note}`);
    return { ...outcome, state, note };
  };

  // Before the first write: two reads and the backup file. An error here wrote
  // nothing, so it stops the run with this date's outcome and its report.
  let target: Image;
  let columns: Set<string>;
  let backup: Backup;
  try {
    said('reading the date and its later dates');
    const images = await readImages(sql, [plan.date, ...plan.vvixDates]);
    const found = images.find((i) => i.date === plan.date);
    if (found?.md5 !== plan.rowMd5) {
      return stopped(
        'stale',
        "the row changed since the dry run read it (its md5 is not the plan's). Nothing was written.",
      );
    }
    target = found;
    columns = await readColumns(sql);
    backup = {
      note: BACKUP_NOTE,
      createdAt: new Date().toISOString(),
      database: ctx.database,
      date: plan.date,
      rows: images.map((i) => ({
        date: i.date,
        role: i.date === plan.date ? 'target' : 'later',
        md5: i.md5,
        json: i.json,
      })),
      applied: null,
    };
    outcome.backupFile = writeNewFile(
      ctx.backupDir,
      'backup',
      plan.date,
      backup,
      new Date(),
    );
    said(`backup written: ${outcome.backupFile}`);
  } catch (err) {
    const why = messageOf(err);
    return stopped(
      'refused',
      why.includes('Nothing was written')
        ? why
        : `${why}. Nothing was written.`,
    );
  }
  const backupFile = outcome.backupFile;

  // What a failure puts back: the date whole, and the later dates' percentile
  // only if this run's recompute ran: where it is known to have written it
  // (`wrote`) or may have (`recomputeUnknown`). A failure before the recompute
  // touched no later date, so it restores none. `step` names the step that is
  // running, and a failure of the blank itself restores the date only if it
  // still holds the blank form, never over a change this run did not make.
  let wrote: Array<{ day: string; value: number }> = [];
  let recomputeUnknown = false;
  let step = 'the blank';
  const failed = async (
    note: string,
    settleAt: number | null = null,
  ): Promise<DateOutcome> => {
    said(`failed: ${note}`);
    try {
      if (settleAt != null) await settleUntil(plan.date, settleAt);
      const later = new Map<string, PercentileGuard>(
        wrote.map((w) => [w.day, { kind: 'written', value: w.value }]),
      );
      if (recomputeUnknown) {
        for (const d of plan.vvixDates) later.set(d, { kind: 'rest' });
      }
      const left = await restoreAfterFailure(sql, backup, columns, {
        target:
          step === 'the blank' ? await blankedMd5(sql, target.json) : null,
        later,
      });
      if (left.length > 0) {
        const why = `${note}. The restore left these rows other than the backup (changed or deleted since): ${left.join(', ')}`;
        said(`NOT restored: ${left.join(', ')}`);
        return { ...outcome, state: 'failed', note: why, restored: false };
      }
      // Every row this run touched is the backup again: close the backup, so
      // that a later repair of the date does not make it look like a stopped
      // apply. If it cannot be closed, it stays open and the next run asks for a
      // person.
      const unclosed = await tryCloseBackup(backupFile, backup);
      said('restored from the backup');
      return {
        ...outcome,
        state: 'failed',
        note: unclosed == null ? note : `${note}. ${unclosedNote(unclosed)}`,
        restored: true,
      };
    } catch (err) {
      const why = messageOf(err);
      said(`NOT restored: ${why}`);
      return {
        ...outcome,
        state: 'failed',
        note: `${note}. The restore failed too: ${why}`,
        restored: false,
      };
    }
  };

  // From the first write on, any error restores the date: `step` names it.
  try {
    said('blanking the 23 columns');
    const blanked = await commit(sql, [
      { text: BLANK_SQL, params: [plan.date, plan.rowMd5] },
    ]);
    if (!blanked.has(plan.date)) {
      // Nothing was written, so the backup has nothing to undo: close it. A
      // failure to close it is reported, and never a reason to restore: the row
      // is another writer's now.
      const unclosed = await tryCloseBackup(backupFile, backup);
      return stopped(
        'stale',
        `the row changed between the read and the blank (its md5 is not the plan's). Nothing was blanked.${
          unclosed == null ? '' : ` ${unclosedNote(unclosed)}`
        }`,
      );
    }

    step = 'the rebuild';
    said('blanked; rebuilding through the cron (the call can take 5 minutes)');
    const rebuilt = await rebuildDate(ctx.target, plan.date);
    if (!rebuilt.ok) {
      return await failed(
        `the rebuild failed: ${rebuilt.summary}`,
        rebuilt.settleAt,
      );
    }
    said(`rebuilt: ${rebuilt.summary}`);

    // The cron that answered may be an older deploy that still picks the
    // 10:05 slot and reports success: the rebuilt row must hold the new pick.
    step = 'the check that the rebuild took the new pick';
    const missed = await pickNotTaken(sql, plan);
    if (missed != null) {
      return await failed(`the rebuild did not take the new pick: ${missed}`);
    }

    step = 'the vvix_percentile recompute';
    // If this throws, its UPDATE may still have been committed (the answer lost),
    // so a later date is then restored on the `rest` guard.
    recomputeUnknown = true;
    wrote = await recomputeVvix(sql, plan.vvixDates);
    recomputeUnknown = false;
    outcome.vvixMoved = wrote.map((w) => w.day);
    said(`vvix_percentile moved on ${wrote.length} later dates`);

    // The closing steps read what the rows hold now, for the diff and for the
    // record an undo checks. One that fails leaves the date unrecorded, so the
    // date is restored like any other failure.
    step = 'the check of the rebuilt row';
    const after = await readImages(sql, [plan.date, ...plan.vvixDates]);
    const rebuiltRow = after.find((i) => i.date === plan.date);
    if (rebuiltRow == null) return await failed('the rebuilt row is missing');
    outcome.moved = await diffImages(sql, target.json, rebuiltRow.json);
    await replaceFile(backupFile, {
      ...backup,
      applied: {
        at: new Date().toISOString(),
        rows: after.map((i) => ({ date: i.date, md5: i.md5 })),
      },
    });
    said(`done: ${outcome.moved.length} columns moved`);
    return { ...outcome, state: 'done', note: rebuilt.summary };
  } catch (err) {
    return await failed(`${step} failed: ${messageOf(err)}`);
  }
}

/** Oldest first, stopping at the first date that is not done. */
async function applyPlan(
  sql: Sql,
  dates: readonly DatePlan[],
  ctx: ApplyContext,
): Promise<ApplyResult> {
  const result: ApplyResult = { dates: [], notRun: [] };
  for (const plan of dates) {
    if (result.dates.some((d) => d.state !== 'done')) {
      result.notRun.push(plan.date);
      continue;
    }
    result.dates.push(await applyDate(sql, plan, ctx));
  }
  return result;
}

// ── Run ─────────────────────────────────────────────────────────────────────

export interface RunOptions {
  /** `YYYY-MM-DD`: only this date. */
  date: string | null;
  /**
   * `--by-hand`: exactly these dates (sorted, none twice), each one the dry run
   * lists "check by hand". Replaces `date`; like `date`, a `planFile`'s scope
   * replaces it.
   */
  byHand?: string[];
  /**
   * Write. Needs `planFile`, whose scope replaces `date`. Without it, `planFile`
   * only checks the file against a fresh plan.
   */
  apply: boolean;
  planFile: string | null;
  /**
   * The owner's one-date-first rule: confirms a plan that covers every date or
   * names more than one `--by-hand` date.
   */
  all: boolean;
  backupDir: string;
}

export interface RunResult {
  apply: boolean;
  plan: RepairPlan;
  scope: Scope;
  /** The plan file a dry run wrote, or the one `--plan` named. */
  planFile: string | null;
  applied: ApplyResult | null;
  /**
   * The database it read, `host/name`, derived from DATABASE_URL only after the
   * reads succeeded. The CLI prints this, not a name of its own taken earlier.
   */
  database: string;
}

function planSummary(plan: RepairPlan): string {
  return `Found ${plan.dates.length} dates to repair, ${plan.byHand.length} to check by hand, ${plan.fine} already at or before 10:00 CT.`;
}

/** An apply that did not finish: a date whose backup has no record of the end. */
export interface Unfinished {
  date: string;
  file: string;
  /**
   * `<file>.tmp` exists: the record of the end is written there first and renamed
   * over the backup, so a run that stopped between the two left a finished record
   * in it.
   */
  hasTemporary: boolean;
}

/**
 * The backups in `dir`, for this database, whose apply has no record of its end
 * and whose date no longer hashes to the backup. That date is blank, or half
 * rebuilt: the apply that wrote the backup was stopped between its first write
 * and its end. A backup whose date still holds the backup (a restore took, or
 * nothing was written) is not one. A file that is not a backup, or is cut short
 * (the backup is written whole before any write, so a cut one wrote nothing), is
 * skipped.
 */
async function findUnfinished(
  sql: Sql,
  dir: string,
  database: string,
): Promise<Unfinished[]> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const open: Array<Unfinished & { md5: string }> = [];
  for (const name of names.sort()) {
    if (!/^backup-.*\.json$/.test(name)) continue;
    const file = join(dir, name);
    let backup: Backup;
    try {
      backup = BackupSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      continue;
    }
    if (backup.applied != null || backup.database !== database) continue;
    const target = backup.rows.find((r) => r.role === 'target');
    if (target != null) {
      open.push({
        date: target.date,
        file,
        md5: target.md5,
        hasTemporary: names.includes(`${name}.tmp`),
      });
    }
  }
  if (open.length === 0) return [];
  const now = new Map(
    (
      await readImages(
        sql,
        open.map((o) => o.date),
      )
    ).map((i) => [i.date, i.md5]),
  );
  return open
    .filter((o) => now.get(o.date) !== o.md5)
    .map(({ date, file, hasTemporary }) => ({ date, file, hasTemporary }));
}

function unfinishedMessage(found: readonly Unfinished[], dir: string): string {
  const lines = found
    .map(
      (u) =>
        `  ${u.date}: ${u.file}${
          u.hasTemporary
            ? ` (${u.file}.tmp sits beside it: a finished record may be in it. If the run had finished the date, check the rows against it, and rename it over the backup)`
            : ''
        }`,
    )
    .join('\n');
  return `An earlier apply did not finish. These dates hold neither their backup nor a finished repair (blank, or half rebuilt):\n${lines}\nIf a row is exactly its backup with the 23 columns blank, restore it with: npx tsx scripts/repair-late-snapshot-picks.ts --undo-file <file> --apply. Otherwise check the date (it may have been rebuilt), and once it is settled move its backup out of ${dir}. Nothing was written.`;
}

/**
 * The scope a dry run's options name. The CLI never sends an empty list or a
 * date with a list (`parseArgs` refuses both), so each is an error here, rather
 * than a scope that reads no dates, or a date that is dropped.
 */
function scopeOfOptions(opts: RunOptions): Scope {
  if (opts.byHand == null) return { date: opts.date };
  if (opts.byHand.length === 0) {
    throw new Error(
      '--by-hand needs at least one date. Nothing was read or written.',
    );
  }
  if (opts.date != null) {
    throw new Error(
      '--by-hand names its own dates: it contradicts a date (--date). Nothing was read or written.',
    );
  }
  return { date: null, byHand: opts.byHand };
}

/**
 * Read, plan and, with `apply`, write. A dry run reads the database, writes a
 * plan file and nothing to the database. `--plan F` plans afresh over F's scope
 * (never the options') and refuses unless every date F lists is as it was read;
 * without `apply` it only says so.
 */
export async function runRepair(opts: RunOptions): Promise<RunResult> {
  if (opts.apply && opts.planFile == null) {
    throw new Error(
      'Refusing to apply without --plan <dry-run file>: the dry run names what will be written.',
    );
  }
  const review =
    opts.planFile == null
      ? null
      : {
          file: opts.planFile,
          plan: readFileAs(opts.planFile, PlanFileSchema, 'dry-run plan'),
        };
  // The cron's address and bearer are checked first: a run that cannot rebuild
  // must not blank a date.
  const target = opts.apply ? cronTarget() : null;
  if (review == null) requireUsableDatabase();
  else requireSameDatabase(review.file, review.plan.database);
  if (opts.apply && review != null) {
    checkApplyScope(review.plan, { all: opts.all, planFile: review.file });
  }
  const scope: Scope = review?.plan.scope ?? scopeOfOptions(opts);

  const sql = getDb();
  // Before anything is planned or written (a dry run too): a date a stopped
  // apply left blank would read as a date with no pick, and a new apply would
  // skip it.
  const unfinished = await findUnfinished(
    sql,
    opts.backupDir,
    databaseOf(process.env.DATABASE_URL),
  );
  if (unfinished.length > 0) {
    throw new Error(unfinishedMessage(unfinished, opts.backupDir));
  }
  const plan = await readPlan(sql, scope);
  // Queries on this URL have succeeded (the reads): from here its name may be
  // printed and written, and not before.
  const database = databaseOf(process.env.DATABASE_URL);

  if (review != null) {
    const fileDates = new Set(review.plan.dates.map((d) => d.date));
    const problems = comparePlan(review.plan.dates, plan.dates);
    if (problems.length > 0) {
      const shownProblems = problems.slice(0, 10).join('\n  ');
      const more =
        problems.length > 10 ? `\n  ... and ${problems.length - 10} more` : '';
      throw new Error(
        `A fresh plan is not the plan in ${review.file}. Nothing was written.\n  ${shownProblems}${more}`,
      );
    }
    const applied =
      opts.apply && target != null
        ? await applyPlan(
            sql,
            plan.dates.filter((d) => fileDates.has(d.date)),
            { backupDir: opts.backupDir, database, target },
          )
        : null;
    return {
      apply: opts.apply,
      plan,
      scope,
      planFile: review.file,
      applied,
      database,
    };
  }

  const planFile = writeNewFile(
    opts.backupDir,
    'dry-run',
    scopeLabel(scope),
    {
      note: scope.byHand == null ? PLAN_NOTE : PLAN_NOTE_BY_HAND,
      createdAt: new Date().toISOString(),
      database,
      scope,
      summary: planSummary(plan),
      dates: plan.dates,
    } satisfies z.infer<typeof PlanFileSchema>,
    new Date(),
  );
  return { apply: false, plan, scope, planFile, applied: null, database };
}

export interface UndoResult {
  apply: boolean;
  rows: number;
  /** Rows an UPDATE wrote back. */
  restored: number;
  /** Rows already holding their backed-up values. */
  already: number;
  /** Rows that hold neither what the repair left nor the backup: left alone. */
  changedSince: string[];
  /**
   * The database the backup was written for, as the file recorded it. It
   * matched DATABASE_URL's, so it is the one named, and it is not taken from
   * the URL.
   */
  database: string;
  /**
   * Why the backup could not be marked finished after the rows were restored,
   * or null. The rows are restored whatever it says; the backup stays open, and
   * the next run refuses once the date is repaired until it is moved away.
   */
  closeError: string | null;
}

/**
 * For a backup with no record of the apply's end: the md5 its date's row has
 * when it is the backup with the 23 columns blank (`blankedMd5`). Throws,
 * writing nothing, unless the row holds that or the backup: any other row was
 * rebuilt, or changed, since, and is for a person to check.
 */
async function requireBlankTarget(
  sql: Sql,
  file: string,
  backup: Backup,
  current: ReadonlyMap<string, string>,
): Promise<string> {
  const target = backup.rows.find((r) => r.role === 'target');
  if (target == null) {
    throw new Error(`${file} holds no target row. Nothing was written.`);
  }
  const blank = await blankedMd5(sql, target.json);
  const now = current.get(target.date);
  if (now !== target.md5 && now !== blank) {
    throw new Error(
      `${file}: the row of ${target.date} holds neither the backup nor the backup with the 23 columns blank, so the apply that wrote it got past the blank (the date may have been rebuilt). Nothing was written. Check the date; once it is settled, move this backup out of its directory.`,
    );
  }
  return blank;
}

/**
 * Restore a backup in one transaction: each row only where it still holds what
 * the repair left. Without `apply` it only counts what the file holds. A backup
 * written for another database is refused, counting or not. A backup with no
 * record of what the repair left (the run was stopped before the date was done)
 * restores its date only while that row is the backup with the 23 columns blank
 * (`requireBlankTarget`), and its later dates only by `vvix_percentile`.
 */
export async function runUndo(opts: {
  file: string;
  apply: boolean;
}): Promise<UndoResult> {
  const parsed = readFileAs(opts.file, BackupSchema, 'backup');
  requireSameDatabase(opts.file, parsed.database);
  const base = {
    apply: opts.apply,
    rows: parsed.rows.length,
    database: parsed.database,
  };
  if (!opts.apply) {
    return {
      ...base,
      restored: 0,
      already: 0,
      changedSince: [],
      closeError: null,
    };
  }
  const sql = getDb();
  const columns = await readColumns(sql);
  const current = new Map(
    (
      await readImages(
        sql,
        parsed.rows.map((r) => r.date),
      )
    ).map((i) => [i.date, i.md5]),
  );
  // What each row may hold for the undo to write it, and what writes it. A
  // finished apply left a record of every row: a row is restored whole only
  // where it still holds that. An apply with no record was stopped: its date is
  // restored only if it is exactly the backup with the 23 columns blank, and a
  // later date only gets `vvix_percentile` back, where the rest of its row is
  // still the backup's.
  const afterOf = new Map(parsed.applied?.rows.map((r) => [r.date, r.md5]));
  const blank =
    parsed.applied == null
      ? await requireBlankTarget(sql, opts.file, parsed, current)
      : null;
  let already = 0;
  const changedSince: string[] = [];
  const statements: Statement[] = [];
  const planned: string[] = [];
  for (const row of parsed.rows) {
    const now = current.get(row.date);
    if (now === row.md5) {
      already += 1;
    } else if (now == null) {
      changedSince.push(row.date);
    } else if (blank != null) {
      statements.push(
        row.role === 'target'
          ? restoreRowStatement(columns, row.json, blank)
          : restorePercentileStatement(row.json, { kind: 'rest' }),
      );
      planned.push(row.date);
    } else if (now === afterOf.get(row.date)) {
      statements.push(restoreRowStatement(columns, row.json, now));
      planned.push(row.date);
    } else {
      changedSince.push(row.date);
    }
  }
  let written = new Set<string>();
  try {
    if (statements.length > 0) written = await commit(sql, statements);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${why}. The undo did not complete: the rows are restored in one transaction, so none of them was restored by it. Run the same command again.`,
      { cause: err },
    );
  }
  changedSince.push(...planned.filter((d) => !written.has(d)));
  // A backup with no record of the end whose rows are all the backup again is
  // finished: close it, so repairing the date later does not make it look like
  // a stopped apply. One with a row left is still for a person. The rows are
  // restored by now, so a backup that cannot be closed is reported after the
  // counts and never throws them away.
  const closeError =
    parsed.applied == null && changedSince.length === 0
      ? await tryCloseBackup(opts.file, parsed)
      : null;
  return {
    ...base,
    restored: written.size,
    already,
    changedSince: changedSince.sort(),
    closeError,
  };
}

export function exitCodeOfUndo(result: UndoResult): 0 | 1 {
  return result.apply &&
    (result.changedSince.length > 0 || result.closeError != null)
    ? 1
    : 0;
}

export function formatUndoReport(result: UndoResult): string {
  if (!result.apply) {
    return `The backup holds ${result.rows} rows. Add --apply to restore them, each only where it still holds what the repair left.`;
  }
  const lines = [
    `Restored ${result.restored} of ${result.rows} rows (${result.already} already held their backed-up values).`,
  ];
  if (result.changedSince.length > 0) {
    lines.push(
      `Changed since the repair, not restored: ${listed(result.changedSince)}`,
    );
  }
  if (result.closeError != null) lines.push(unclosedNote(result.closeError));
  return lines.join('\n');
}
