/**
 * Short futures bars: stored minutes that hold fewer contracts than UW's
 * REST tape printed, found and rebuilt after the fact.
 *
 * uw-stream builds each minute's bar from the websocket's prints. A deploy,
 * a reconnect or a socket closing loses some of a minute's prints, and the
 * bar is stored short: its volume and flow are low, and after a start its
 * open is wrong. The gap cron (`api/cron/backfill-futures-gaps.ts`) refills
 * only missing minutes and NULL flow, so a short bar was never touched. This
 * pass runs in that cron, after its OHLC pass and before its flow pass:
 *
 *   1. It reads each root's stored bars over the run's window, one UTC day a
 *      read, and flags a minute whose REST candle, of the contract the
 *      minute's trade date was decided on (`pickScheduledFront`), holds more
 *      than 2% and at least one contract more (`isShort`). A bar whose
 *      `contract` is NULL or another contract is set aside: which contract
 *      it should be is the contract repair's question, not this one's. A
 *      root keeps at most 500 flags a run, the oldest; the rest wait for
 *      the next run (`MAX_FLAGGED_PER_ROOT`).
 *   2. It groups the flags into runs (`groupShortRuns`) and pages each run's
 *      prints, oldest run first, under the cron's page budget
 *      (`fetchContractFlow`).
 *   3. It rebuilds each minute from its prints (`toBar`) and rewrites it only
 *      when the prints, too, hold more than the bar: a candle can count
 *      prints the bar never should (blocks), and such a minute stays as it is.
 *   4. Per root, it writes the rows it is about to overwrite to R2 as JSONL,
 *      and only then rewrites them (`updateFuturesBars`, guarded on the open
 *      and close it read, so a row changed since the read is left alone).
 *
 * A re-run finds the rewritten minutes whole and changes nothing. The live
 * insert stays DO NOTHING; this guarded rebuild, after the fact, is the
 * revisit the 09-08 migration spec asks for.
 *
 * Spec: docs/superpowers/specs/2026-12-21-uw-stream-tier2-design.md (F1,
 * option b). Plan: docs/superpowers/plans/2026-12-21-uw-stream-tier2.md
 * (Task 5).
 */

import { storableContract, toBar } from './futures-bar-rules.js';
import {
  fetchFuturesBars,
  updateFuturesBars,
  type FuturesBarRewrite,
  type StoredFuturesBar,
} from './futures-bars.js';
import { FUTURES_ROOTS, type FuturesRoot } from './futures-contracts.js';
import {
  FLOW_VOLUME_TOLERANCE,
  fetchContractFlow,
  type ContractFlow,
  type FlowFetchStop,
  type PageBudget,
} from './futures-flow-repair.js';
import { r2PutObject } from './r2.js';

/**
 * Roots the pass repairs: all six. Measured on the 12-18 and 12-21
 * sessions (the spec's "F1: as measured"), they project to about 99 pages
 * a run, within the 200 that keep a third of the pass's 300 spare.
 */
export const SHORT_BAR_ROOTS: readonly FuturesRoot[] = [
  'ES',
  'NQ',
  'RTY',
  'CL',
  'GC',
  'ZN',
];

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * Most minutes one print fetch covers, as the flow pass's pieces
 * (`FLOW_PIECE_MS` in the cron): UW pages newest first within a fetch, so
 * one long fetch stopped by the budget would fill its newest minutes and
 * leave its oldest, the ones closest to aging out of the window.
 */
const RUN_MAX_MINUTES = 60;

/**
 * Most flagged minutes of one root a run keeps, the oldest first; the rest
 * count as `unreached` and wait for the next run. 500 is one
 * `updateFuturesBars` statement, so the one root whose upload and UPDATE
 * may still run past the deadline adds at most 120 s (`R2_TIMEOUT_MS`)
 * plus 33 s (one statement's `withDbRetry`): 153 s, inside the cron's
 * 192 s past `FLOW_DEADLINE_MS`. Applied at flag time, so no page is spent
 * on a minute that would not be rewritten.
 */
const MAX_FLAGGED_PER_ROOT = 500;

// ── Types ───────────────────────────────────────────────────

/** A scheduled minute's candle, as `pickScheduledFront` returns it. */
export interface PickedMinute {
  contract: string;
  row: { ts: string; volume: number };
}

/** A stored bar its candle shows short, and the candle's contract. */
export interface FlaggedMinute {
  bar: StoredFuturesBar;
  contract: string;
}

/** Flagged minutes of one root and contract, 60 s apart, oldest first. */
export interface ShortRun {
  root: FuturesRoot;
  contract: string;
  minutes: FlaggedMinute[];
}

/** One root's scheduled candles over the run's window. */
export interface ShortBarInput {
  root: FuturesRoot;
  picked: readonly PickedMinute[];
}

/**
 * What stopped a root. `db`: its stored bars could not be read, so it took
 * no part. `uw`: a print fetch failed, so it paged nothing more; the
 * rewrites built before it still go ahead. `backup`: its R2 backup failed
 * or was not started (past the deadline, or after an earlier root's backup
 * failed), so it rewrote nothing. `rewrite`: the UPDATE was rejected.
 */
export type ShortBarFailureKind = 'db' | 'uw' | 'backup' | 'rewrite';

export interface ShortBarRootResult {
  root: FuturesRoot;
  /** Stored bars their candle shows short (contract agreeing). */
  flagged: number;
  /** Stored bars with a candle whose `contract` is NULL or another one. */
  setAside: number;
  /** Flagged bars the UPDATE rewrote. */
  rewritten: number;
  /** Flagged bars the prints do not show short, or cannot rebuild. */
  unchanged: number;
  /**
   * Flagged bars no print fetch covered: past the 500 a root keeps a run
   * (MAX_FLAGGED_PER_ROOT, the newest), the budget, UW's history or a
   * failure.
   */
  unreached: number;
  /** Rewrites the UPDATE's guard skipped: the row changed since it was read. */
  guardSkipped: number;
  /** The R2 key of the rows this root overwrote; null when none was written. */
  backupKey: string | null;
  /**
   * The error a print fetch of this root threw, whatever `failure` ends up
   * holding, so a later failure that replaces the `uw` one doesn't lose it;
   * null when no fetch threw.
   */
  uwError: unknown | null;
  /**
   * The root's failure, if any. A `backup` or `rewrite` failure replaces an
   * earlier `uw` one, since it decides what was written (`uwError` keeps the
   * UW error). After a `backup` or `rewrite` failure the rewrites built
   * count in none of the counts above; after a rejected UPDATE, chunks of
   * 500 applied before it stay applied but are not counted.
   */
  failure: { kind: ShortBarFailureKind; error: unknown } | null;
}

export interface ShortBarRun {
  /** One result per input, in input order. */
  roots: ShortBarRootResult[];
  /** Pages taken from the budget, a failed request's included. */
  pages: number;
  /**
   * `budget` when the budget or deadline stopped or skipped any run, else
   * `exhausted` when UW's history ended inside one, else `complete`.
   */
  stop: FlowFetchStop;
}

/** A rewrite and the stored row it replaces (the backup's line). */
interface PlannedRewrite {
  old: StoredFuturesBar;
  rewrite: FuturesBarRewrite;
}

// ── Pure steps ──────────────────────────────────────────────

/**
 * True when `other` holds at least one contract more than `stored` and more
 * than FLOW_VOLUME_TOLERANCE (2%) more: the flag's and the rewrite's test.
 */
export function isShort(stored: number, other: number): boolean {
  return other - stored >= 1 && other > stored * (1 + FLOW_VOLUME_TOLERANCE);
}

/**
 * The stored bars their scheduled candle shows short. A bar with no candle
 * is skipped. A bar whose `contract` is NULL or not the candle's is counted
 * in `setAside`, short or not, and never flagged (Review Focus 4): a
 * rebuild from the scheduled contract's prints would swap its contract.
 * Both `ts` are `toISOString()` minutes (`fetchFuturesBars`, the cron's
 * candles).
 */
export function flagShortMinutes(
  stored: readonly StoredFuturesBar[],
  picked: readonly PickedMinute[],
): { flagged: FlaggedMinute[]; setAside: number } {
  const candles = new Map(picked.map((p) => [p.row.ts, p]));
  const flagged: FlaggedMinute[] = [];
  let setAside = 0;
  for (const bar of stored) {
    const candle = candles.get(bar.ts);
    if (candle === undefined) continue;
    if (bar.contract !== candle.contract) {
      setAside += 1;
    } else if (isShort(bar.volume, candle.row.volume)) {
      flagged.push({ bar, contract: candle.contract });
    }
  }
  return { flagged, setAside };
}

function firstMs(run: ShortRun): number {
  return Date.parse(run.minutes[0]!.bar.ts);
}

/**
 * Each root's flagged minutes (in any order) as runs of minutes exactly
 * 60 s apart on one contract, at most RUN_MAX_MINUTES each. Runs are sorted
 * oldest first across roots, a tie in FUTURES_ROOTS order (ES and NQ
 * first), as the flow pass pages, so the oldest minutes, the next to age
 * out of the window, are paged first.
 */
export function groupShortRuns(
  flagged: ReadonlyMap<FuturesRoot, readonly FlaggedMinute[]>,
): ShortRun[] {
  const runs: ShortRun[] = [];
  for (const [root, minutes] of flagged) {
    const ordered = [...minutes].sort(
      (a, b) => Date.parse(a.bar.ts) - Date.parse(b.bar.ts),
    );
    let run: ShortRun | null = null;
    let lastMs = 0;
    for (const minute of ordered) {
      const ms = Date.parse(minute.bar.ts);
      if (
        run !== null &&
        run.contract === minute.contract &&
        ms - lastMs === MINUTE_MS &&
        run.minutes.length < RUN_MAX_MINUTES
      ) {
        run.minutes.push(minute);
      } else {
        run = { root, contract: minute.contract, minutes: [minute] };
        runs.push(run);
      }
      lastMs = ms;
    }
  }
  return runs.sort(
    (a, b) =>
      firstMs(a) - firstMs(b) ||
      FUTURES_ROOTS.indexOf(a.root) - FUTURES_ROOTS.indexOf(b.root),
  );
}

// ── The pass ────────────────────────────────────────────────

/**
 * `root`'s stored bars over the window, one UTC day a read: the most
 * `fetchFuturesBars` is meant to read unpaged (about 1,440 rows). A window
 * of three days is three reads.
 */
async function readStoredBars(
  root: FuturesRoot,
  window: { startMs: number; endMs: number },
): Promise<StoredFuturesBar[]> {
  const bars: StoredFuturesBar[] = [];
  let fromMs = window.startMs;
  while (fromMs < window.endMs) {
    const toMs = Math.min(fromMs - (fromMs % DAY_MS) + DAY_MS, window.endMs);
    bars.push(
      ...(await fetchFuturesBars(
        root,
        new Date(fromMs).toISOString(),
        new Date(toMs).toISOString(),
      )),
    );
    fromMs = toMs;
  }
  return bars;
}

/**
 * Sorts one run's minutes against its prints: a covered minute the prints
 * show short becomes a rewrite, carrying the rebuilt prices, volume and
 * flow, the scheduled contract (left out, `updateFuturesBars` would write
 * NULL) and the stored open and close as the guard.
 */
function planRun(
  run: ShortRun,
  flow: ContractFlow,
  result: ShortBarRootResult,
  planned: PlannedRewrite[],
): void {
  for (const { bar, contract } of run.minutes) {
    if (Date.parse(bar.ts) < flow.coveredFromMs) {
      result.unreached += 1;
      continue;
    }
    const prints = flow.minutes.get(bar.ts);
    const rebuilt = prints === undefined ? null : toBar(prints);
    if (rebuilt === null || !isShort(bar.volume, rebuilt.volume)) {
      result.unchanged += 1;
      continue;
    }
    planned.push({
      old: bar,
      rewrite: {
        ...rebuilt,
        contract: storableContract(run.root, contract, bar.ts),
        wasOpen: bar.open,
        wasClose: bar.close,
      },
    });
  }
}

/** `futures-short-bars/{UTC date of the run start}/{run start ms}/{root}.jsonl`. */
function backupKey(runStartMs: number, root: FuturesRoot): string {
  const date = new Date(runStartMs).toISOString().slice(0, 10);
  return `futures-short-bars/${date}/${runStartMs}/${root}.jsonl`;
}

/** The stored rows about to be overwritten, one JSON object a line. */
function backupBody(root: FuturesRoot, planned: readonly PlannedRewrite[]) {
  const lines = planned.map(({ old }) =>
    JSON.stringify({
      symbol: root,
      ts: old.ts,
      open: old.open,
      high: old.high,
      low: old.low,
      close: old.close,
      volume: old.volume,
      buyVolume: old.buyVolume,
      sellVolume: old.sellVolume,
      buyPrints: old.buyPrints,
      sellPrints: old.sellPrints,
      contract: old.contract,
    }),
  );
  return new TextEncoder().encode(lines.map((l) => `${l}\n`).join(''));
}

/**
 * Why no upload may start now, or null when one may: past the deadline (an
 * upload and the UPDATE after it can outlast it, so none starts after it;
 * the bound is on `repairShortBars`), or after an earlier root's upload
 * failed (R2 is likely down, and each try could cost `R2_TIMEOUT_MS` again).
 * Checked before each root's upload, so a deadline that passes during one
 * root's write stops the next.
 */
function backupBlocked(earlierFailed: boolean, deadlineMs: number) {
  if (Date.now() >= deadlineMs) return "past the run's deadline";
  return earlierFailed ? "an earlier root's backup failed" : null;
}

function emptyResult(root: FuturesRoot): ShortBarRootResult {
  return {
    root,
    flagged: 0,
    setAside: 0,
    rewritten: 0,
    unchanged: 0,
    unreached: 0,
    guardSkipped: 0,
    backupKey: null,
    uwError: null,
    failure: null,
  };
}

/**
 * Finds and rebuilds the short bars of `inputs` (one per root) over
 * `window`, paging under `budget` (shared and mutated, as the flow pass's
 * is) and backing each root's old rows up to R2 under `runStartMs` (the
 * cron's `ctx.startTimeMs`). Every failure is per root and returned, never
 * thrown; the caller decides which warn and which fail the run.
 *
 * No upload starts at or after `budget.deadlineMs`, and after one backup
 * fails the remaining roots skip R2. So past the deadline at most one root
 * is still writing, the one whose upload started before it:
 *
 *   - its upload, up to `R2_TIMEOUT_MS` (120 s, `r2.ts`);
 *   - then its UPDATE. `updateFuturesBars` sends one statement per 500
 *     rewrites, in turn, each through `withDbRetry(…, 2, 10_000)`: three
 *     attempts raced against 10 s each, with 1 s and 2 s of backoff between
 *     them, so up to 33 s a statement.
 *
 * A root keeps at most MAX_FLAGGED_PER_ROOT (500) flags a run, so it has
 * at most 500 rewrites, one statement: at most 120 + 33 = 153 s past the
 * deadline (Task 3 measured 5 to 10 flags a root over two sessions).
 */
export async function repairShortBars(
  apiKey: string,
  inputs: readonly ShortBarInput[],
  window: { startMs: number; endMs: number },
  budget: PageBudget,
  runStartMs: number,
): Promise<ShortBarRun> {
  const results = new Map<FuturesRoot, ShortBarRootResult>();
  const flagged = new Map<FuturesRoot, FlaggedMinute[]>();

  // 1. Flag. A root whose bars can't be read takes no further part. The
  // flags come in the stored bars' order, oldest first, so the ones past
  // MAX_FLAGGED_PER_ROOT are the newest; they wait for the next run.
  for (const { root, picked } of inputs) {
    const result = emptyResult(root);
    results.set(root, result);
    try {
      const found = flagShortMinutes(
        await readStoredBars(root, window),
        picked,
      );
      result.flagged = found.flagged.length;
      result.setAside = found.setAside;
      const kept = found.flagged.slice(0, MAX_FLAGGED_PER_ROOT);
      result.unreached += found.flagged.length - kept.length;
      flagged.set(root, kept);
    } catch (err) {
      result.failure = { kind: 'db', error: err };
    }
  }

  // 2 and 3. Page the runs, oldest first, and plan the rewrites. Once the
  // budget or its deadline is spent, `fetchContractFlow` returns at once
  // with stop `budget`, no request made and nothing covered, so each run
  // left counts as unreached.
  const pagesAtStart = budget.pagesLeft;
  let stop: FlowFetchStop = 'complete';
  const planned = new Map<FuturesRoot, PlannedRewrite[]>();
  for (const run of groupShortRuns(flagged)) {
    const result = results.get(run.root)!;
    if (result.failure !== null) {
      result.unreached += run.minutes.length;
      continue;
    }
    let flow: ContractFlow;
    try {
      flow = await fetchContractFlow(
        apiKey,
        run.contract,
        firstMs(run),
        Date.parse(run.minutes.at(-1)!.bar.ts) + MINUTE_MS,
        budget,
      );
    } catch (err) {
      result.failure = { kind: 'uw', error: err };
      result.uwError = err;
      result.unreached += run.minutes.length;
      continue;
    }
    if (flow.stop === 'budget' || stop === 'complete') stop = flow.stop;
    const list = planned.get(run.root) ?? [];
    planRun(run, flow, result, list);
    planned.set(run.root, list);
  }

  // 4. Per root: the backup, then the rewrite.
  let backupFailed = false;
  for (const result of results.values()) {
    const list = planned.get(result.root);
    if (list === undefined || list.length === 0) continue;
    const blocked = backupBlocked(backupFailed, budget.deadlineMs);
    if (blocked !== null) {
      result.failure = {
        kind: 'backup',
        error: new Error(`R2 backup not started: ${blocked}`),
      };
      continue;
    }
    const key = backupKey(runStartMs, result.root);
    try {
      await r2PutObject(key, backupBody(result.root, list), {
        contentType: 'application/x-ndjson',
        metadata: { root: result.root, rows: String(list.length) },
      });
    } catch (err) {
      result.failure = { kind: 'backup', error: err };
      backupFailed = true;
      continue;
    }
    result.backupKey = key;
    try {
      const changed = await updateFuturesBars(
        result.root,
        list.map((p) => p.rewrite),
      );
      result.rewritten = changed.length;
      result.guardSkipped = list.length - changed.length;
    } catch (err) {
      result.failure = { kind: 'rewrite', error: err };
    }
  }

  return {
    roots: [...results.values()],
    pages: pagesAtStart - budget.pagesLeft,
    stop,
  };
}
