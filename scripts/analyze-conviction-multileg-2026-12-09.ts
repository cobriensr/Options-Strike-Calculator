#!/usr/bin/env tsx
/**
 * Conviction badge re-study, 2026-12-09: the legs of one multi-leg order
 * counted as one fire.
 *
 * Read-only: SELECT only, paged by id the way the 2026-05-29 edge study pages.
 * Run with cwd = the main checkout (it holds .env.local):
 *   cd F:/dev/strike-calculator
 *   npx tsx .worktrees/coverage-gaps/scripts/analyze-conviction-multileg-2026-12-09.ts
 *   ... --day 2026-12-08   (smoke: one trading day only)
 * Date: 2026-12-09.
 *
 * Built on scripts/analyze-conviction-edge-2026-05-29.ts. Same fires, same
 * timestamps (Lottery trigger_time_ct, Silent Boom bucket_ct), same
 * (ticker, trading day) groups of raw fires, same trailing-15-min trigger,
 * same outcome buckets and the same realized column. One change: the count
 * rule, evaluated two ways over the identical fires with the production code
 * in src/utils/ticker-rollup-aggregates.ts:
 *   old: anchorLegKind withheld, so every row counts one;
 *   new: anchorLegKind set from the row, so production's printCount applies.
 * The trigger is the first fire whose trailing 15-min window passes
 * isHighConviction(computeRollupAggregates(window)); with the kind withheld
 * that equals the edge study's row-counting trigger, which is kept here only
 * as the control's reference.
 *
 * Controls:
 *   - the old-rule trigger must equal the edge study's trigger in every group;
 *   - the copy of findEarliestConvictionWindow's window loop (needed to get the
 *     window's rows) must agree with production on every badged group;
 *   - "pre-commit": the badge before commit 2dcd411f1, which also changed
 *     spreadMinutes (a window whose stamps all agree was null, so no badge;
 *     now it is 0 and passes). Rebuilt as the old rule plus that check, it is
 *     the gate the edge study used.
 *
 * Writes docs/tmp/conviction-multileg-2026-12-09/ in this worktree.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { neon } from '@neondatabase/serverless';
import { config } from 'dotenv';

import type { AnchorLegKind } from '../src/types/spread-legs.ts';
import {
  computeRollupAggregates,
  findEarliestConvictionWindow,
  HIGH_CONVICTION_MAX_SPREAD_MINUTES,
  HIGH_CONVICTION_MIN_FIRES,
  isHighConviction,
  type RollupAlertSummary,
} from '../src/utils/ticker-rollup-aggregates.ts';
import { getCTTime } from '../src/utils/timezone.ts';

config({ path: '.env.local', quiet: true });
const sql = neon(process.env.DATABASE_URL!);

const WINDOW_MS = HIGH_CONVICTION_MAX_SPREAD_MINUTES * 60_000;
const PAGE = 40_000;
const BOOT_REPS = 2000;
const SINCE = '2026-01-02'; // anchor_leg_kind is backfilled from here
const EDGE_STUDY_LAST_DATE = '2026-05-29';
const GAP_STUDY_WINDOW = ['2026-01-02', '2026-06-11'] as const;

const dayIdx = process.argv.indexOf('--day');
const DAY = dayIdx >= 0 ? process.argv[dayIdx + 1] : undefined;
if (DAY !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(DAY)) {
  throw new Error('--day wants YYYY-MM-DD');
}
const FROM = DAY ?? SINCE;
const TO = DAY ?? '2099-12-31';
const OUT_DIR = fileURLToPath(
  new URL('../docs/tmp/conviction-multileg-2026-12-09/', import.meta.url),
);
const OUT_PREFIX = DAY === undefined ? '' : `smoke-${DAY}-`;

const LEG_KINDS: ReadonlySet<string> = new Set<AnchorLegKind>([
  'single',
  'multi_leg',
  'stock_tied',
]);

// ----------------------------------------------------------------------
// Fires. A Fire never carries `anchorLegKind`, so passing fires straight to
// the production functions is the OLD rule; the NEW rule maps `kind` onto it.
// ----------------------------------------------------------------------
interface Fire extends RollupAlertSummary {
  ms: number;
  ticker: string;
  date: string;
  kind: AnchorLegKind | null;
  peak: number | null;
  realized: number | null;
  minutesToPeak: number | null;
  ctHour: number;
}

interface RawRow {
  id: number | string;
  underlying_symbol: string;
  date: string;
  ts: Date | string;
  option_type: string;
  strike: number;
  mkt_tide_diff: number | null;
  direction_gated: boolean | null;
  peak: number | null;
  realized: number | null;
  minutes_to_peak: number | null;
  anchor_leg_kind: string | null;
}

interface Loaded {
  fires: Fire[];
  kinds: Record<string, number>;
  badStamp: number;
  pages: number;
  seconds: number;
}

function toFire(r: RawRow): Fire | null {
  // Same instant the live feed sends: the timestamptz at full ms precision.
  const ms = r.ts instanceof Date ? r.ts.getTime() : Date.parse(r.ts);
  if (!Number.isFinite(ms)) return null;
  const raw = r.anchor_leg_kind;
  const kind =
    raw != null && LEG_KINDS.has(raw) ? (raw as AnchorLegKind) : null;
  return {
    optionType: r.option_type === 'C' ? 'C' : 'P',
    mktTideDiff: r.mkt_tide_diff,
    directionGated: !!r.direction_gated,
    triggeredAt: new Date(ms).toISOString(),
    strike: Number(r.strike),
    tickerNetFlowAtFire: null,
    ms,
    ticker: r.underlying_symbol,
    date: r.date,
    kind,
    peak: r.peak,
    realized: r.realized,
    minutesToPeak: r.minutes_to_peak,
    ctHour: getCTTime(new Date(ms)).hour,
  };
}

async function loadPaged(
  label: string,
  fetchPage: (lastId: number) => Promise<RawRow[]>,
): Promise<Loaded> {
  const t0 = Date.now();
  const fires: Fire[] = [];
  const kinds: Record<string, number> = {};
  let badStamp = 0;
  let pages = 0;
  for (let lastId = 0; ; ) {
    const tp = Date.now();
    const page = await fetchPage(lastId);
    pages += 1;
    for (const r of page) {
      const k = r.anchor_leg_kind ?? 'NULL';
      kinds[k] = (kinds[k] ?? 0) + 1;
      const f = toFire(r);
      if (f) fires.push(f);
      else badStamp += 1;
    }
    console.log(
      `  ${label} page ${pages}: ${page.length} rows in ${((Date.now() - tp) / 1000).toFixed(1)}s`,
    );
    if (page.length === 0) break;
    lastId = Number(page.at(-1)!.id);
    if (page.length < PAGE) break;
  }
  return { fires, kinds, badStamp, pages, seconds: (Date.now() - t0) / 1000 };
}

const loadLottery = (): Promise<Loaded> =>
  loadPaged(
    'lottery',
    async (lastId) =>
      (await sql`
        SELECT id, underlying_symbol, TO_CHAR(date, 'YYYY-MM-DD') AS date,
               trigger_time_ct AS ts, option_type, strike::float8 AS strike,
               mkt_tide_diff::float8 AS mkt_tide_diff, direction_gated,
               peak_ceiling_pct::float8 AS peak,
               realized_trail30_10_pct::float8 AS realized,
               minutes_to_peak::float8 AS minutes_to_peak, anchor_leg_kind
        FROM lottery_finder_fires
        WHERE peak_ceiling_pct IS NOT NULL
          AND date >= ${FROM}::date AND date <= ${TO}::date
          AND id > ${lastId}
        ORDER BY id ASC LIMIT ${PAGE}
      `) as unknown as RawRow[],
  );

const loadSilentBoom = (): Promise<Loaded> =>
  loadPaged(
    'silent boom',
    async (lastId) =>
      (await sql`
        SELECT id, underlying_symbol, TO_CHAR(date, 'YYYY-MM-DD') AS date,
               bucket_ct AS ts, option_type, strike::float8 AS strike,
               mkt_tide_diff::float8 AS mkt_tide_diff, direction_gated,
               peak_ceiling_pct::float8 AS peak,
               realized_trail30_10_pct::float8 AS realized,
               minutes_to_peak::float8 AS minutes_to_peak, anchor_leg_kind
        FROM silent_boom_alerts
        WHERE peak_ceiling_pct IS NOT NULL
          AND date >= ${FROM}::date AND date <= ${TO}::date
          AND id > ${lastId}
        ORDER BY id ASC LIMIT ${PAGE}
      `) as unknown as RawRow[],
  );

// ----------------------------------------------------------------------
// Triggers and windows.
// ----------------------------------------------------------------------

/**
 * Reference only (the control): convictionTriggerMs from the 2026-05-29 edge
 * study, copied verbatim. It counts rows.
 */
function edgeStudyTriggerMs(sorted: Fire[]): number | null {
  for (let i = 0; i < sorted.length; i++) {
    const endMs = sorted[i]!.ms;
    let calls = 0;
    let puts = 0;
    const strikes = new Set<number>();
    let count = 0;
    for (let j = i; j >= 0; j--) {
      if (endMs - sorted[j]!.ms > WINDOW_MS) break;
      count += 1;
      strikes.add(sorted[j]!.strike);
      if (sorted[j]!.optionType === 'C') calls += 1;
      else puts += 1;
    }
    const singleBias = (calls > 0 && puts === 0) || (puts > 0 && calls === 0);
    if (count >= HIGH_CONVICTION_MIN_FIRES && singleBias && strikes.size >= 2) {
      return endMs;
    }
  }
  return null;
}

/**
 * The trigger with production's own count: the first fire whose trailing
 * 15-min window (that fire and every earlier fire within 15 min of it, the
 * edge study's window) passes isHighConviction(computeRollupAggregates()).
 */
function productionTriggerMs(
  rows: readonly RollupAlertSummary[],
  ms: readonly number[],
): number | null {
  let lo = 0;
  for (let i = 0; i < rows.length; i++) {
    while (ms[i]! - ms[lo]! > WINDOW_MS) lo += 1;
    if (isHighConviction(computeRollupAggregates(rows.slice(lo, i + 1)))) {
      return ms[i]!;
    }
  }
  return null;
}

interface Span {
  lo: number;
  hi: number;
}

/**
 * findEarliestConvictionWindow's window loop, copied so the window's rows are
 * known (production returns only its first stamp and count). `current` is
 * production's answer and is checked against it on every badged group.
 * `preCommit` adds the rule from before commit 2dcd411f1: a window whose
 * stamps all agree had a null spread and failed.
 */
function forwardScan(
  rows: readonly RollupAlertSummary[],
  ms: readonly number[],
): { current: Span | null; preCommit: Span | null } {
  let current: Span | null = null;
  let preCommit: Span | null = null;
  let hi = -1;
  for (let lo = 0; lo < rows.length; lo++) {
    if (hi < lo) hi = lo - 1;
    while (hi + 1 < rows.length && ms[hi + 1]! - ms[lo]! <= WINDOW_MS) hi += 1;
    if (!isHighConviction(computeRollupAggregates(rows.slice(lo, hi + 1)))) {
      continue;
    }
    current ??= { lo, hi };
    if (ms[lo] !== ms[hi]) {
      preCommit = { lo, hi };
      break;
    }
  }
  return { current, preCommit };
}

// ----------------------------------------------------------------------
// Groups.
// ----------------------------------------------------------------------
interface GroupEval {
  ticker: string;
  date: string;
  fires: Fire[]; // time-sorted
  multiLeg: number;
  printsAll: number; // production printCount of the whole day (new rule)
  gateOld: boolean;
  gateNew: boolean;
  gatePre: boolean;
  trigOld: number | null;
  trigNew: number | null;
  trigEdge: number | null;
  oldWinRows: number | null;
  oldWinPrintsNew: number | null;
}

interface Checks {
  windowCopyMismatch: number;
  edgeTriggerMismatch: number;
  newBadgeNotOld: number;
  newTriggerEarlier: number;
}

function buildGroups(fires: Fire[]): Map<string, Fire[]> {
  const byKey = new Map<string, Fire[]>();
  for (const f of fires) {
    const key = `${f.ticker}|${f.date}`;
    const arr = byKey.get(key);
    if (arr) arr.push(f);
    else byKey.set(key, [f]);
  }
  for (const arr of byKey.values()) arr.sort((a, b) => a.ms - b.ms);
  return byKey;
}

function evaluateGroup(fires: Fire[], checks: Checks): GroupEval {
  const ms = fires.map((f) => f.ms);
  const oldRows: readonly RollupAlertSummary[] = fires;
  const newRows: RollupAlertSummary[] = fires.map((f) => ({
    ...f,
    anchorLegKind: f.kind,
  }));
  const ev: GroupEval = {
    ticker: fires[0]!.ticker,
    date: fires[0]!.date,
    fires,
    multiLeg: fires.filter((f) => f.kind === 'multi_leg').length,
    printsAll: computeRollupAggregates(newRows).printCount,
    gateOld: false,
    gateNew: false,
    gatePre: false,
    trigOld: null,
    trigNew: null,
    trigEdge: null,
    oldWinRows: null,
    oldWinPrintsNew: null,
  };

  const winOld = findEarliestConvictionWindow(oldRows);
  ev.gateOld = winOld != null;
  // The rows differ only in printCount, and printCount <= rows, so the new
  // rule can only badge a subset of the old one's groups. The full run skips
  // the new scan where the old rule found nothing; the smoke run checks it.
  if (winOld || DAY !== undefined) {
    ev.gateNew = findEarliestConvictionWindow(newRows) != null;
  }
  if (ev.gateNew && !ev.gateOld) checks.newBadgeNotOld += 1;
  if (!winOld) return ev;

  const scan = forwardScan(oldRows, ms);
  const cur = scan.current;
  if (
    !cur ||
    ms[cur.lo] !== winOld.firstFireMs ||
    cur.hi - cur.lo + 1 !== winOld.fireCount
  ) {
    checks.windowCopyMismatch += 1;
  }
  ev.gatePre = scan.preCommit != null;
  if (cur) {
    ev.oldWinRows = cur.hi - cur.lo + 1;
    ev.oldWinPrintsNew = computeRollupAggregates(
      newRows.slice(cur.lo, cur.hi + 1),
    ).printCount;
  }

  ev.trigOld = productionTriggerMs(oldRows, ms);
  ev.trigEdge = edgeStudyTriggerMs(fires);
  if (ev.trigOld !== ev.trigEdge) checks.edgeTriggerMismatch += 1;
  if (ev.gateNew) {
    ev.trigNew = productionTriggerMs(newRows, ms);
    if (ev.trigNew != null && ev.trigOld != null && ev.trigNew < ev.trigOld) {
      checks.newTriggerEarlier += 1;
    }
  }
  return ev;
}

// ----------------------------------------------------------------------
// Stats.
// ----------------------------------------------------------------------
type Interval = [number, number];

function wilson(k: number, n: number): Interval | null {
  if (n === 0) return null;
  const z = 1.959963984540054;
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [centre - half, centre + half];
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function mean(xs: number[]): number | null {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantiles(xs: number[]): Interval | null {
  if (xs.length < 50) return null;
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number) =>
    s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
  return [at(0.025), at(0.975)];
}

/** Per trading day: realized sum and count, and fires with realized >= 0. */
interface DayAgg {
  sum: number;
  n: number;
  win: number;
}

function dayAggs(fires: Fire[]): Map<string, DayAgg> {
  const m = new Map<string, DayAgg>();
  for (const f of fires) {
    if (f.realized == null) continue;
    const d = m.get(f.date) ?? { sum: 0, n: 0, win: 0 };
    d.sum += f.realized;
    d.n += 1;
    if (f.realized >= 0) d.win += 1;
    m.set(f.date, d);
  }
  return m;
}

/**
 * Day-clustered bootstrap of (a) mean realized and (b) the realized >= 0
 * share, for one set (a - nothing) or the difference of two sets resampled on
 * the same days. Fires of one day share a tape, so the day is the unit.
 */
function bootDays(
  days: string[],
  a: Map<string, DayAgg>,
  b: Map<string, DayAgg> | null,
  seed: number,
): { mean: Interval | null; win: Interval | null } {
  const rand = mulberry32(seed);
  const means: number[] = [];
  const wins: number[] = [];
  for (let rep = 0; rep < BOOT_REPS; rep++) {
    let sa = 0;
    let na = 0;
    let wa = 0;
    let sb = 0;
    let nb = 0;
    let wb = 0;
    for (let i = 0; i < days.length; i++) {
      const d = days[Math.floor(rand() * days.length)]!;
      const x = a.get(d);
      if (x) {
        sa += x.sum;
        na += x.n;
        wa += x.win;
      }
      const y = b?.get(d);
      if (y) {
        sb += y.sum;
        nb += y.n;
        wb += y.win;
      }
    }
    if (na === 0 || (b && nb === 0)) continue;
    if (b) {
      means.push(sa / na - sb / nb);
      wins.push(wa / na - wb / nb);
    } else {
      means.push(sa / na);
      wins.push(wa / na);
    }
  }
  return { mean: quantiles(means), win: quantiles(wins) };
}

interface Prop {
  k: number;
  n: number;
  pct: number | null;
  wilson: Interval | null;
}

function prop(k: number, n: number): Prop {
  return { k, n, pct: n ? k / n : null, wilson: wilson(k, n) };
}

interface SetStats {
  fires: number;
  groups: number;
  days: number;
  realizedN: number;
  meanRealized: number | null;
  meanRealizedDayCi: Interval | null;
  medianRealized: number | null;
  realizedWin: Prop;
  realizedWinDayCi: Interval | null;
  peak50: Prop;
  peak100: Prop;
  meanPeak: number | null;
  medianPeak: number | null;
  medianMinToPeak: number | null;
}

let seedCounter = 1;

function statsOf(fires: Fire[]): SetStats {
  const realized = fires
    .map((f) => f.realized)
    .filter((v): v is number => v != null);
  const peaks = fires.map((f) => f.peak).filter((v): v is number => v != null);
  const mtp = fires
    .map((f) => f.minutesToPeak)
    .filter((v): v is number => v != null);
  const aggs = dayAggs(fires);
  const boot = bootDays([...aggs.keys()], aggs, null, seedCounter++);
  return {
    fires: fires.length,
    groups: new Set(fires.map((f) => `${f.ticker}|${f.date}`)).size,
    days: new Set(fires.map((f) => f.date)).size,
    realizedN: realized.length,
    meanRealized: mean(realized),
    meanRealizedDayCi: boot.mean,
    medianRealized: median(realized),
    realizedWin: prop(realized.filter((r) => r >= 0).length, realized.length),
    realizedWinDayCi: boot.win,
    peak50: prop(peaks.filter((p) => p >= 50).length, peaks.length),
    peak100: prop(peaks.filter((p) => p >= 100).length, peaks.length),
    meanPeak: mean(peaks),
    medianPeak: median(peaks),
    medianMinToPeak: median(mtp),
  };
}

// ----------------------------------------------------------------------
// Formatting.
// ----------------------------------------------------------------------
const signed = (v: number | null, d = 1) =>
  v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;
const pct = (v: number | null) =>
  v == null ? '—' : `${(v * 100).toFixed(1)}%`;
const ci = (iv: Interval | null, scale = 1, d = 1) =>
  iv == null
    ? '[—]'
    : `[${(iv[0] * scale).toFixed(d)}, ${(iv[1] * scale).toFixed(d)}]`;
const propCell = (p: Prop) =>
  `${pct(p.pct)} ${ci(p.wilson, 100)} (${p.k}/${p.n})`;
const f1 = (v: number | null) => (v == null ? '—' : v.toFixed(1));

const STATS_HEADER =
  '| set | fires | groups | days | mean realized % [day CI] | median realized % | realized ≥ 0 [Wilson] [day CI] | peak touched +50% [Wilson] | peak touched +100% [Wilson] | mean / median peak % | med min→peak |\n' +
  '|---|---|---|---|---|---|---|---|---|---|---|';

function statsRow(label: string, s: SetStats): string {
  return (
    `| ${label} | ${s.fires} | ${s.groups} | ${s.days} | ` +
    `${signed(s.meanRealized)} ${ci(s.meanRealizedDayCi)} (n=${s.realizedN}) | ` +
    `${signed(s.medianRealized)} | ` +
    `${propCell(s.realizedWin)} ${ci(s.realizedWinDayCi, 100)} | ` +
    `${propCell(s.peak50)} | ${propCell(s.peak100)} | ` +
    `${f1(s.meanPeak)} / ${f1(s.medianPeak)} | ${f1(s.medianMinToPeak)} |`
  );
}

const ctClock = (ms: number | null) =>
  ms == null
    ? ''
    : new Date(ms).toLocaleTimeString('en-GB', {
        timeZone: 'America/Chicago',
        hour12: false,
      });

// ----------------------------------------------------------------------
// One system.
// ----------------------------------------------------------------------
interface Sets {
  baseline: Fire[];
  controlOld: Fire[];
  controlNew: Fire[];
  oldWhole: Fire[];
  oldOn: Fire[];
  oldPre: Fire[];
  newWhole: Fire[];
  newOn: Fire[];
  newPre: Fire[];
  droppedWhole: Fire[];
  droppedOn: Fire[];
  droppedPre: Fire[];
  delayed: Fire[];
  edgeControl: Fire[];
  edgeWhole: Fire[];
  edgeOn: Fire[];
  edgePre: Fire[];
}

function emptySets(): Sets {
  return {
    baseline: [],
    controlOld: [],
    controlNew: [],
    oldWhole: [],
    oldOn: [],
    oldPre: [],
    newWhole: [],
    newOn: [],
    newPre: [],
    droppedWhole: [],
    droppedOn: [],
    droppedPre: [],
    delayed: [],
    edgeControl: [],
    edgeWhole: [],
    edgeOn: [],
    edgePre: [],
  };
}

/** Whole / trigger-onward / pre-trigger, the edge study's split (no trigger → all pre). */
function split(
  fires: Fire[],
  trig: number | null,
  whole: Fire[],
  on: Fire[],
  pre: Fire[],
): void {
  for (const f of fires) {
    whole.push(f);
    if (trig != null && f.ms >= trig) on.push(f);
    else pre.push(f);
  }
}

function fillSets(groups: GroupEval[], keep: (g: GroupEval) => boolean): Sets {
  const s = emptySets();
  for (const g of groups) {
    if (!keep(g)) continue;
    s.baseline.push(...g.fires);
    if (g.gateOld) split(g.fires, g.trigOld, s.oldWhole, s.oldOn, s.oldPre);
    else if (g.fires.length >= HIGH_CONVICTION_MIN_FIRES) {
      s.controlOld.push(...g.fires);
    }
    if (g.gateNew) split(g.fires, g.trigNew, s.newWhole, s.newOn, s.newPre);
    else if (g.printsAll >= HIGH_CONVICTION_MIN_FIRES) {
      s.controlNew.push(...g.fires);
    }
    if (g.gateOld && !g.gateNew) {
      split(g.fires, g.trigOld, s.droppedWhole, s.droppedOn, s.droppedPre);
    }
    if (g.gateOld && g.gateNew && g.trigOld != null) {
      for (const f of g.fires) {
        const onOld = f.ms >= g.trigOld;
        const onNew = g.trigNew != null && f.ms >= g.trigNew;
        if (onOld && !onNew) s.delayed.push(f);
      }
    }
    if (g.gatePre) split(g.fires, g.trigEdge, s.edgeWhole, s.edgeOn, s.edgePre);
    else if (g.fires.length >= HIGH_CONVICTION_MIN_FIRES) {
      s.edgeControl.push(...g.fires);
    }
  }
  return s;
}

interface BadgeCounts {
  groups: number;
  groupsWithMultiLeg: number;
  old: number;
  new: number;
  preCommit: number;
  dropped: number;
  droppedShare: Prop;
  droppedSingleOrder: Prop;
  droppedWindowPrints: Record<string, number>;
  kept: number;
  keptUnchanged: number;
  keptMovedLater: number;
  movedLaterMedianMin: number | null;
  movedLaterP75Min: number | null;
  keptTriggerLost: number;
  keptNoTriggerEither: number;
  oldWithoutTrigger: number;
  preCommitNotOld: number;
  oldNotPreCommit: number;
  oldNotPreCommitDroppedByNew: number;
}

function badgeCounts(groups: GroupEval[]): BadgeCounts {
  const old = groups.filter((g) => g.gateOld);
  const dropped = old.filter((g) => !g.gateNew);
  const kept = old.filter((g) => g.gateNew);
  const moved = kept.filter(
    (g) => g.trigOld != null && g.trigNew != null && g.trigNew > g.trigOld,
  );
  const delays = moved.map((g) => (g.trigNew! - g.trigOld!) / 60_000);
  const sortedDelays = [...delays].sort((a, b) => a - b);
  const windowPrints: Record<string, number> = {};
  for (const g of dropped) {
    const k = String(g.oldWinPrintsNew);
    windowPrints[k] = (windowPrints[k] ?? 0) + 1;
  }
  const oldNotPre = old.filter((g) => !g.gatePre);
  return {
    groups: groups.length,
    groupsWithMultiLeg: groups.filter((g) => g.multiLeg > 0).length,
    old: old.length,
    new: groups.filter((g) => g.gateNew).length,
    preCommit: groups.filter((g) => g.gatePre).length,
    dropped: dropped.length,
    droppedShare: prop(dropped.length, old.length),
    droppedSingleOrder: prop(
      dropped.filter((g) => g.oldWinPrintsNew === 1).length,
      dropped.length,
    ),
    droppedWindowPrints: windowPrints,
    kept: kept.length,
    keptUnchanged: kept.filter(
      (g) => g.trigOld != null && g.trigNew === g.trigOld,
    ).length,
    keptMovedLater: moved.length,
    movedLaterMedianMin: median(delays),
    movedLaterP75Min: sortedDelays.length
      ? sortedDelays[Math.floor(0.75 * (sortedDelays.length - 1))]!
      : null,
    keptTriggerLost: kept.filter((g) => g.trigOld != null && g.trigNew == null)
      .length,
    keptNoTriggerEither: kept.filter((g) => g.trigOld == null).length,
    oldWithoutTrigger: old.filter((g) => g.trigOld == null).length,
    preCommitNotOld: groups.filter((g) => g.gatePre && !g.gateOld).length,
    oldNotPreCommit: oldNotPre.length,
    oldNotPreCommitDroppedByNew: oldNotPre.filter((g) => !g.gateNew).length,
  };
}

interface Diff {
  label: string;
  meanDiff: number | null;
  meanCi: Interval | null;
  winDiffPts: number | null;
  winCi: Interval | null;
}

function diff(label: string, days: string[], a: Fire[], b: Fire[]): Diff {
  const sa = dayAggs(a);
  const sb = dayAggs(b);
  const boot = bootDays(days, sa, sb, seedCounter++);
  const tot = (m: Map<string, DayAgg>) => {
    let s = 0;
    let n = 0;
    let w = 0;
    for (const d of m.values()) {
      s += d.sum;
      n += d.n;
      w += d.win;
    }
    return { s, n, w };
  };
  const ta = tot(sa);
  const tb = tot(sb);
  const ok = ta.n > 0 && tb.n > 0;
  return {
    label,
    meanDiff: ok ? ta.s / ta.n - tb.s / tb.n : null,
    meanCi: boot.mean,
    winDiffPts: ok ? (ta.w / ta.n - tb.w / tb.n) * 100 : null,
    winCi: boot.win ? [boot.win[0] * 100, boot.win[1] * 100] : null,
  };
}

/** Bucketed trigger-onward realized, for the uniform-lift check. */
function bucketTable(
  title: string,
  keyOf: (f: Fire) => string,
  cols: [string, Fire[]][],
): string {
  const keys = new Set<string>();
  for (const [, fs] of cols) for (const f of fs) keys.add(keyOf(f));
  const colHeads = cols
    .map(([n]) => n + ': n, mean realized %, realized ≥ 0')
    .join(' | ');
  const lines = [
    `#### ${title}`,
    '',
    `| bucket | ${colHeads} |`,
    `|---|${cols.map(() => '---').join('|')}|`,
  ];
  for (const k of [...keys].sort()) {
    const cells = cols.map(([, fs]) => {
      const sub = fs.filter((f) => keyOf(f) === k && f.realized != null);
      const r = sub.map((f) => f.realized!);
      const w = prop(r.filter((x) => x >= 0).length, r.length);
      return `${r.length}, ${signed(mean(r))}, ${pct(w.pct)} ${ci(w.wilson, 100)}`;
    });
    lines.push(`| ${k} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * The 2026-11-06 comparison: multi_leg minus single, within date × CT hour ×
 * ticker strata (weights 2ab/(a+b)), one gap per day, mean over days with a
 * day bootstrap. Entry is the stored print-price entry (11-06's "at the
 * print" column), no bug-row filter.
 */
function stratifiedGap(
  fires: Fire[],
  metric: (f: Fire) => number | null,
  seed: number,
): {
  days: number;
  meanGap: number | null;
  ci: Interval | null;
  daysLower: number;
  daysHigher: number;
} {
  const byDay = new Map<
    string,
    Map<string, [number, number, number, number]>
  >();
  for (const f of fires) {
    if (f.kind !== 'single' && f.kind !== 'multi_leg') continue;
    const v = metric(f);
    if (v == null) continue;
    const strata = byDay.get(f.date) ?? new Map();
    const key = `${f.ticker}|${f.ctHour}`;
    const s = strata.get(key) ?? [0, 0, 0, 0]; // singleSum, singleN, multiSum, multiN
    if (f.kind === 'single') {
      s[0] += v;
      s[1] += 1;
    } else {
      s[2] += v;
      s[3] += 1;
    }
    strata.set(key, s);
    byDay.set(f.date, strata);
  }
  const gaps: number[] = [];
  for (const strata of byDay.values()) {
    let wSum = 0;
    let gSum = 0;
    for (const [ss, sn, ms, mn] of strata.values()) {
      if (sn === 0 || mn === 0) continue;
      const w = (2 * sn * mn) / (sn + mn);
      wSum += w;
      gSum += w * (ms / mn - ss / sn);
    }
    if (wSum > 0) gaps.push(gSum / wSum);
  }
  const rand = mulberry32(seed);
  const reps: number[] = [];
  for (let rep = 0; rep < BOOT_REPS && gaps.length > 0; rep++) {
    let s = 0;
    for (let i = 0; i < gaps.length; i++) {
      s += gaps[Math.floor(rand() * gaps.length)]!;
    }
    reps.push(s / gaps.length);
  }
  return {
    days: gaps.length,
    meanGap: mean(gaps),
    ci: quantiles(reps),
    daysLower: gaps.filter((g) => g < 0).length,
    daysHigher: gaps.filter((g) => g > 0).length,
  };
}

function multiLegComparison(fires: Fire[]): string {
  const lines = [
    '| kind | fires | mean realized % | realized ≥ 0 [Wilson] | peak touched +20% [Wilson] |',
    '|---|---|---|---|---|',
  ];
  for (const k of ['single', 'multi_leg', 'stock_tied', null] as const) {
    const sub = fires.filter((f) => f.kind === k);
    const r = sub.map((f) => f.realized).filter((v): v is number => v != null);
    const p = sub.map((f) => f.peak).filter((v): v is number => v != null);
    lines.push(
      `| ${k ?? 'NULL'} | ${sub.length} | ${signed(mean(r))} (n=${r.length}) | ` +
        `${propCell(prop(r.filter((x) => x >= 0).length, r.length))} | ` +
        `${propCell(prop(p.filter((x) => x >= 20).length, p.length))} |`,
    );
  }
  lines.push('');
  lines.push(
    '| window | metric | days | multi − single, mean of daily within-stratum gaps [day bootstrap] | days multi lower / higher |',
  );
  lines.push('|---|---|---|---|---|');
  const windows: [string, Fire[]][] = [
    ['all loaded dates', fires],
    [
      `${GAP_STUDY_WINDOW[0]}..${GAP_STUDY_WINDOW[1]} (11-06 window)`,
      fires.filter(
        (f) => f.date >= GAP_STUDY_WINDOW[0] && f.date <= GAP_STUDY_WINDOW[1],
      ),
    ],
  ];
  const metrics: [string, (f: Fire) => number | null, number][] = [
    [
      'realized ≥ 0 (pts)',
      (f) => (f.realized == null ? null : f.realized >= 0 ? 100 : 0),
      1,
    ],
    ['mean realized (pct-pts)', (f) => f.realized, 1],
    [
      'peak touched +20% (pts)',
      (f) => (f.peak == null ? null : f.peak >= 20 ? 100 : 0),
      1,
    ],
  ];
  for (const [wl, wf] of windows) {
    for (const [ml, mf] of metrics) {
      const g = stratifiedGap(wf, mf, seedCounter++);
      lines.push(
        `| ${wl} | ${ml} | ${g.days} | ${signed(g.meanGap)} ${ci(g.ci)} | ${g.daysLower} / ${g.daysHigher} |`,
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

function analyzeSystem(
  name: string,
  slug: string,
  loaded: Loaded,
): { md: string; json: Record<string, unknown>; csv: string; checks: Checks } {
  const t0 = Date.now();
  const checks: Checks = {
    windowCopyMismatch: 0,
    edgeTriggerMismatch: 0,
    newBadgeNotOld: 0,
    newTriggerEarlier: 0,
  };
  const byKey = buildGroups(loaded.fires);
  const groups: GroupEval[] = [];
  for (const fires of byKey.values()) groups.push(evaluateGroup(fires, checks));
  const evalSeconds = (Date.now() - t0) / 1000;
  console.log(
    `  ${name}: ${groups.length} groups evaluated in ${evalSeconds.toFixed(1)}s`,
  );

  const days = [...new Set(loaded.fires.map((f) => f.date))].sort();
  const s = fillSets(groups, () => true);
  const counts = badgeCounts(groups);

  const stats: Record<string, SetStats> = {};
  const rows: [string, string, Fire[]][] = [
    ['baseline', 'ALL fires (baseline)', s.baseline],
    [
      'controlOld',
      'honest control, old rule (no badge, ≥3 rows)',
      s.controlOld,
    ],
    [
      'controlNew',
      'honest control, new rule (no badge, ≥3 prints)',
      s.controlNew,
    ],
    ['oldWhole', 'OLD badge — whole cluster', s.oldWhole],
    ['oldOn', 'OLD badge — TRIGGER-ONWARD', s.oldOn],
    ['oldPre', 'OLD badge — pre-trigger', s.oldPre],
    ['newWhole', 'NEW badge — whole cluster', s.newWhole],
    ['newOn', 'NEW badge — TRIGGER-ONWARD', s.newOn],
    ['newPre', 'NEW badge — pre-trigger', s.newPre],
    ['droppedWhole', 'DROPPED — whole cluster', s.droppedWhole],
    ['droppedOn', 'DROPPED — TRIGGER-ONWARD (old trigger)', s.droppedOn],
    ['droppedPre', 'DROPPED — pre-trigger', s.droppedPre],
    ['delayed', 'kept, fires between old and new trigger', s.delayed],
  ];
  for (const [key, , fs] of rows) stats[key] = statsOf(fs);

  const diffs = [
    diff('NEW trigger-onward − OLD trigger-onward', days, s.newOn, s.oldOn),
    diff(
      'NEW trigger-onward − DROPPED trigger-onward',
      days,
      s.newOn,
      s.droppedOn,
    ),
    diff('OLD trigger-onward − old control', days, s.oldOn, s.controlOld),
    diff('NEW trigger-onward − new control', days, s.newOn, s.controlNew),
    diff('OLD trigger-onward − baseline', days, s.oldOn, s.baseline),
    diff('NEW trigger-onward − baseline', days, s.newOn, s.baseline),
    diff('DROPPED trigger-onward − baseline', days, s.droppedOn, s.baseline),
  ];

  // Control: the edge study's method (pre-commit gate + its own trigger).
  const edgeAll = {
    groups: groups.length,
    conviction: counts.preCommit,
    fires: s.baseline.length,
    convFires: s.edgeWhole.length,
    triggerOnward: s.edgeOn.length,
    preTrigger: s.edgePre.length,
  };
  const s529 = fillSets(groups, (g) => g.date <= EDGE_STUDY_LAST_DATE);
  const groups529 = groups.filter((g) => g.date <= EDGE_STUDY_LAST_DATE);
  const edge529 = {
    groups: groups529.length,
    conviction: groups529.filter((g) => g.gatePre).length,
    fires: s529.baseline.length,
    convFires: s529.edgeWhole.length,
    triggerOnward: s529.edgeOn.length,
    preTrigger: s529.edgePre.length,
  };

  const kindsOfFires: Record<string, number> = {};
  for (const f of loaded.fires) {
    const k = f.kind ?? 'NULL';
    kindsOfFires[k] = (kindsOfFires[k] ?? 0) + 1;
  }

  // How often multi_leg fires of one ticker share an instant, at the live
  // feed's ms precision and truncated to the second (the edge study's parse).
  const legInstants = (unitMs: number) => {
    const perInstant = new Map<string, number>();
    for (const f of loaded.fires) {
      if (f.kind !== 'multi_leg') continue;
      const key = `${f.ticker}|${Math.floor(f.ms / unitMs)}`;
      perInstant.set(key, (perInstant.get(key) ?? 0) + 1);
    }
    let shared = 0;
    for (const c of perInstant.values()) if (c >= 2) shared += c;
    return { instants: perInstant.size, firesSharingAnInstant: shared };
  };
  const legMerge = {
    multiLegFires: kindsOfFires.multi_leg ?? 0,
    ms: legInstants(1),
    second: legInstants(1000),
  };
  const byMonth: Record<
    string,
    { fires: number; multiLeg: number; nullKind: number }
  > = {};
  for (const f of loaded.fires) {
    const m = f.date.slice(0, 7);
    const e = byMonth[m] ?? { fires: 0, multiLeg: 0, nullKind: 0 };
    e.fires += 1;
    if (f.kind === 'multi_leg') e.multiLeg += 1;
    if (f.kind == null) e.nullKind += 1;
    byMonth[m] = e;
  }

  const droppedByTicker = new Map<string, [number, number]>();
  for (const g of groups) {
    if (!g.gateOld) continue;
    const e = droppedByTicker.get(g.ticker) ?? [0, 0];
    e[1] += 1;
    if (!g.gateNew) e[0] += 1;
    droppedByTicker.set(g.ticker, e);
  }
  const topDropped = [...droppedByTicker.entries()]
    .filter(([, [d]]) => d > 0)
    .sort((a, b) => b[1][0] - a[1][0])
    .slice(0, 12);

  // ---- markdown ----
  const L: string[] = [];
  L.push(`## ${name}`, '');
  L.push(
    `Loaded ${loaded.fires.length} labelled fires (${days.length} trading days, ${days[0] ?? '—'}..${days.at(-1) ?? '—'}) in ${loaded.pages} pages, ${loaded.seconds.toFixed(0)}s; ${loaded.badStamp} rows had no parseable stamp. ` +
      `anchor_leg_kind as stored: ${JSON.stringify(loaded.kinds)}.`,
    '',
  );
  L.push('### Badge counts ((ticker, day) groups)', '');
  L.push('| measure | value |', '|---|---|');
  L.push(
    `| groups | ${counts.groups} (${counts.groupsWithMultiLeg} with ≥1 multi_leg fire) |`,
  );
  L.push(`| badged, OLD rule (every row counts) | ${counts.old} |`);
  L.push(`| badged, NEW rule (production printCount) | ${counts.new} |`);
  L.push(
    `| DROPPED (old yes, new no) | ${counts.dropped} = ${propCell(counts.droppedShare)} of old badges |`,
  );
  L.push(
    `| dropped where one multi-leg order was the whole old window (new printCount 1) | ${propCell(counts.droppedSingleOrder)} |`,
  );
  L.push(
    `| dropped, new printCount of the old window | ${JSON.stringify(counts.droppedWindowPrints)} |`,
  );
  L.push(`| kept (both) | ${counts.kept} |`);
  L.push(`| kept, trigger unchanged | ${counts.keptUnchanged} |`);
  L.push(
    `| kept, trigger moved later | ${counts.keptMovedLater} (median ${f1(counts.movedLaterMedianMin)} min, p75 ${f1(counts.movedLaterP75Min)} min) |`,
  );
  L.push(
    `| kept, old trigger but no trailing trigger under new | ${counts.keptTriggerLost} |`,
  );
  L.push(
    `| kept, no trailing trigger under either (edge-study quirk) | ${counts.keptNoTriggerEither} |`,
  );
  L.push(
    `| old badges with no trailing trigger (all fires count as pre-trigger) | ${counts.oldWithoutTrigger} |`,
  );
  L.push(
    `| PRE-COMMIT badge (before 2dcd411f1: same-instant window fails) | ${counts.preCommit} |`,
  );
  L.push(
    `| old-rule badges the pre-commit code never showed | ${counts.oldNotPreCommit} (of which new rule drops ${counts.oldNotPreCommitDroppedByNew}) |`,
  );
  L.push(
    `| dropped that the pre-commit code did show (badges really removed vs today's live) | ${counts.dropped - counts.oldNotPreCommitDroppedByNew} |`,
  );
  L.push('');
  L.push('### Outcomes', '');
  L.push(
    'realized = `realized_trail30_10_pct` (arms at +30%, exits on a 10-point drop from the running max; a fire that never arms rides to the last print — no stop loss). Day CI = 95% day-clustered bootstrap; Wilson = fire-level 95% interval (too narrow: fires of one day are not independent).',
    '',
  );
  L.push(STATS_HEADER);
  for (const [key, label] of rows) L.push(statsRow(label, stats[key]!));
  L.push('');
  L.push(
    '### Differences (day-clustered bootstrap, same days resampled for both sets)',
    '',
  );
  L.push(
    '| comparison | mean realized, pct-pts [95%] | realized ≥ 0, pts [95%] |',
    '|---|---|---|',
  );
  for (const d of diffs) {
    L.push(
      `| ${d.label} | ${signed(d.meanDiff, 2)} ${ci(d.meanCi, 1, 2)} | ${signed(d.winDiffPts)} ${ci(d.winCi)} |`,
    );
  }
  L.push('');
  L.push('### Concentration (uniform-lift check), trigger-onward', '');
  const cols: [string, Fire[]][] = [
    ['baseline', s.baseline],
    ['old', s.oldOn],
    ['new', s.newOn],
    ['dropped', s.droppedOn],
  ];
  L.push(
    bucketTable(
      'By CT hour of the fire',
      (f) => String(f.ctHour).padStart(2, '0'),
      cols,
    ),
  );
  L.push(bucketTable('By month', (f) => f.date.slice(0, 7), cols));
  L.push('#### Dropped badges by ticker (top 12)', '');
  L.push('| ticker | dropped / old badges |', '|---|---|');
  for (const [t, [d, o]] of topDropped) L.push(`| ${t} | ${d} / ${o} |`);
  L.push('');
  L.push(
    '### Multi-leg vs single-leg fires (comparison with the 2026-11-06 study)',
    '',
  );
  L.push(multiLegComparison(loaded.fires));
  L.push('### Controls', '');
  L.push(
    `- Old-rule production trigger vs the edge study's trigger: ${checks.edgeTriggerMismatch} mismatching groups (must be 0).`,
  );
  L.push(
    `- Window-loop copy vs production findEarliestConvictionWindow: ${checks.windowCopyMismatch} mismatches (must be 0).`,
  );
  L.push(
    `- New badge without old badge: ${checks.newBadgeNotOld} (checked on every group only in a --day smoke run); new trigger earlier than old: ${checks.newTriggerEarlier} (both must be 0).`,
  );
  L.push(
    `- Edge-study method (pre-commit gate + its trigger), all loaded dates: ${JSON.stringify(edgeAll)}.`,
  );
  L.push(
    `- Edge-study method, dates ≤ ${EDGE_STUDY_LAST_DATE}: ${JSON.stringify(edge529)}.`,
  );
  L.push(
    `- multi_leg fires sharing their exact instant with another multi_leg fire of the ticker: ${JSON.stringify(legMerge)}.`,
  );
  L.push('');
  L.push(
    'Edge-study method on dates ≤ 2026-05-29 (compare with docs/tmp/conviction-edge-2026-05-29.md):',
    '',
  );
  L.push(STATS_HEADER);
  L.push(statsRow('ALL fires (baseline)', statsOf(s529.baseline)));
  L.push(
    statsRow('non-conviction, ≥3 fires (control)', statsOf(s529.edgeControl)),
  );
  L.push(statsRow('conviction — whole cluster', statsOf(s529.edgeWhole)));
  L.push(statsRow('conviction — TRIGGER-ONWARD', statsOf(s529.edgeOn)));
  L.push(statsRow('conviction — pre-trigger', statsOf(s529.edgePre)));
  L.push('');
  L.push(
    'Edge-study method on all loaded dates (differs from the OLD rows only by the pre-commit same-instant rule):',
    '',
  );
  L.push(STATS_HEADER);
  L.push(
    statsRow('non-conviction, ≥3 fires (control)', statsOf(s.edgeControl)),
  );
  L.push(statsRow('conviction — whole cluster', statsOf(s.edgeWhole)));
  L.push(statsRow('conviction — TRIGGER-ONWARD', statsOf(s.edgeOn)));
  L.push(statsRow('conviction — pre-trigger', statsOf(s.edgePre)));
  L.push('');
  L.push('### Fires by month', '');
  L.push('| month | fires | multi_leg | NULL kind |', '|---|---|---|---|');
  for (const m of Object.keys(byMonth).sort()) {
    const e = byMonth[m]!;
    L.push(`| ${m} | ${e.fires} | ${e.multiLeg} | ${e.nullKind} |`);
  }
  L.push('');

  // ---- csv of badged groups ----
  const csv = [
    'ticker,date,fires,multi_leg_fires,prints_new,gate_old,gate_new,gate_pre_commit,trig_old_ct,trig_new_ct,trig_edge_ct,delay_min,old_window_rows,old_window_prints_new',
  ];
  for (const g of groups) {
    if (!g.gateOld) continue;
    const delay =
      g.trigOld != null && g.trigNew != null
        ? ((g.trigNew - g.trigOld) / 60_000).toFixed(2)
        : '';
    csv.push(
      [
        g.ticker,
        g.date,
        g.fires.length,
        g.multiLeg,
        g.printsAll,
        g.gateOld,
        g.gateNew,
        g.gatePre,
        ctClock(g.trigOld),
        ctClock(g.trigNew),
        ctClock(g.trigEdge),
        delay,
        g.oldWinRows ?? '',
        g.oldWinPrintsNew ?? '',
      ].join(','),
    );
  }

  return {
    checks,
    md: L.join('\n'),
    json: {
      name,
      slug,
      checks,
      loaded: {
        fires: loaded.fires.length,
        kindsStored: loaded.kinds,
        kindsOfFires,
        badStamp: loaded.badStamp,
        pages: loaded.pages,
        seconds: loaded.seconds,
        days: days.length,
        firstDay: days[0] ?? null,
        lastDay: days.at(-1) ?? null,
      },
      evalSeconds,
      counts,
      stats,
      diffs,
      edgeAll,
      edge529,
      legMerge,
      byMonth,
      topDropped,
    },
    csv: csv.join('\n') + '\n',
  };
}

// ----------------------------------------------------------------------
// Run.
// ----------------------------------------------------------------------
async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });
  console.log(`Range ${FROM}..${TO}${DAY ? ' (smoke)' : ''}`);

  console.log('Loading lottery_finder_fires …');
  const lf = await loadLottery();
  console.log(`  ${lf.fires.length} fires, ${lf.seconds.toFixed(0)}s`);
  const lfOut = analyzeSystem('Lottery Finder', 'lottery', lf);
  lf.fires.length = 0; // free before the next load

  console.log('Loading silent_boom_alerts …');
  const sb = await loadSilentBoom();
  console.log(`  ${sb.fires.length} fires, ${sb.seconds.toFixed(0)}s`);
  const sbOut = analyzeSystem('Silent Boom', 'silent-boom', sb);

  const checks = { lottery: lfOut.checks, silentBoom: sbOut.checks };
  const rangeLabel = DAY ? `smoke ${DAY}` : `${FROM}..latest`;
  const header =
    `# Conviction multi-leg re-study — tables (${rangeLabel})\n\n` +
    `Generated by scripts/analyze-conviction-multileg-2026-12-09.ts. Badge = findEarliestConvictionWindow over the ` +
    `(ticker, day) group of raw fires (≥${HIGH_CONVICTION_MIN_FIRES} fires, single bias, ≥2 strikes, ` +
    `≤${HIGH_CONVICTION_MAX_SPREAD_MINUTES}-min window). Controls: ${JSON.stringify(checks)}.\n\n`;
  writeFileSync(
    `${OUT_DIR}${OUT_PREFIX}tables.md`,
    `${header}${lfOut.md}\n\n${sbOut.md}\n`,
  );
  writeFileSync(
    `${OUT_DIR}${OUT_PREFIX}results.json`,
    JSON.stringify(
      {
        range: { from: FROM, to: TO, smoke: DAY ?? null },
        checks,
        lottery: lfOut.json,
        silentBoom: sbOut.json,
      },
      null,
      2,
    ),
  );
  writeFileSync(`${OUT_DIR}${OUT_PREFIX}groups-lottery.csv`, lfOut.csv);
  writeFileSync(`${OUT_DIR}${OUT_PREFIX}groups-silent-boom.csv`, sbOut.csv);
  console.log(`\nControls: ${JSON.stringify(checks)}`);
  console.log(
    `Wrote ${OUT_DIR}${OUT_PREFIX}{tables.md,results.json,groups-*.csv}`,
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
