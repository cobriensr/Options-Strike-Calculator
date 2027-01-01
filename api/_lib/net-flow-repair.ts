/**
 * The net-flow repair: after the close, which `spy_flow`, `qqq_flow` and
 * `spx_flow` labels did the websocket leave short, and what should they have been?
 *
 * Spec: docs/superpowers/specs/2026-12-16-net-flow-repair-design.md.
 *
 * Background. Each label (every 5 minutes, 07:30 ET to the close) holds the
 * running net call premium (`ncp`), net put premium (`npp`) and net volume
 * from ET midnight up to the label's cutoff. A label's cutoff is the instant
 * its running total stops: 90 seconds after the label time, or 5 minutes after
 * it for a label whose five-minute window closes by 09:26 ET. uw-stream sums
 * the websocket ticks into it. When the websocket drops ticks (a feed gap, a restart), the
 * stored label stays low for the rest of the day. UW's REST `net-prem-ticks`
 * answer carries one total per minute and does not drop ticks, so REST is the
 * check, and the stand-in for the minutes the websocket missed.
 *
 * What this file decides, in the order a check uses it:
 *
 *  1. `summarizeRest`: turn REST's ticks into one total per minute, the way
 *     the history table would store them (a repeated timestamp counts once).
 *  2. `repairWindow`: the span the websocket read must cover.
 *  3. `classifyShortMinutes`: which minutes the websocket under-counted. A
 *     minute is "short" only when all three hold: REST has flow for it, the
 *     websocket's total for it differs, and the websocket was silent for 10 s
 *     or more somewhere in it. The silence test matters: healthy minutes often
 *     differ by a little, most likely because a tick near a minute edge is
 *     stamped in one minute by REST and in the next by the websocket. Such a
 *     pair of minutes is not a gap. A minute next to a short one that also
 *     differs is taken in too, so a tick REST stamped in one minute and the
 *     websocket in the next is replaced once, not twice. A "hole", a silent
 *     minute REST has no flow for, is not taken in, except the minute right
 *     after REST's last one with flow, so that an answer cut off inside a
 *     minute is caught.
 *  4. `zeroFilledMinutes`: which of those short minutes REST has no flow for.
 *     The cron skips the check when there is one, because `repairedValues`
 *     would replace such a minute with zeros (the spec's check 5).
 *  5. `unansweredMinutes` and `holdsCorrection`: the spec's check 6. The first
 *     lists the trading minutes that are holes, so neither feed has an answer
 *     for them. The second says whether the stored labels already differ from
 *     the websocket's own recompute, most likely from an earlier repair, which
 *     an answer with a hole must not rewrite.
 *  6. `repairedValues`: each label's repaired value R. The websocket's ticks,
 *     except that a short minute is replaced by REST's total for it, once the
 *     label's cutoff is at or after the end of that minute. A label never takes in
 *     flow from after its own cutoff.
 *  7. `decideRepair`: compare R with what is stored. Nothing is written unless
 *     the day "trips": a label has an R but no stored row, or some label is off
 *     by at least 1% of the day's largest value in `ncp` or in `npp`. That
 *     floor keeps rounding-size differences from rewriting a day. When the day
 *     trips, every differing label is rewritten, small ones included.
 *  8. `repairAlertText`, `unansweredGapText`, `shortMinuteCounts`: the words for
 *     the alert emails and the counts for the cron's metadata.
 *
 * Money is integer cents everywhere here, so sums and comparisons are exact.
 * `toCents` is the one place money is parsed. This file does no I/O: it reads
 * nothing from the database or the network.
 */
import { getCTTime, getETMarketOpenUtcIso } from '../../src/utils/timezone.js';
import type {
  NetFlowGridLabel,
  NetFlowTradingSpan,
} from './net-flow-labels.js';
import {
  REPAIR_LOOKBACK_DAYS,
  netFlowSessionStartIso,
} from './net-flow-labels.js';

/** A stretch with no websocket tick this long (in seconds) or longer can mark a minute short, or a hole. */
export const SHORT_GAP_S = 10;
/** A label is off by enough to trip the day at this percent of the day's largest value in its column. */
export const REPAIR_FLOOR_PERCENT = 1;
/** The cron waits this long after the close label's cutoff before it repairs today. */
export const REPAIR_START_DELAY_MS = 15 * 60_000;
/** The websocket read sums ticks into buckets this many seconds wide. Every label cutoff lies on a bucket edge. */
export const BUCKET_S = 30;

const MINUTE_MS = 60_000;

/** What an alert of a shadow check says it was (see `valuesAsStored`). */
export const SHADOW_NOTE =
  '(shadow check: compared with the websocket-only rebuild, not flow_data)';

/** `previous` is any of the three earlier trading days (`REPAIR_LOOKBACK_DAYS`); its look says which. */
export type RepairDay = 'today' | 'previous';
export type RepairAlertKind =
  | 'net_flow_repaired'
  | 'net_flow_repair_would_write'
  | 'net_flow_repair_failed'
  | 'net_flow_repair_skipped'
  | 'net_flow_repair_write_uncertain'
  | 'net_flow_repair_unchecked';

/** Premiums in cents, volumes as integers. */
export interface MinuteSums {
  ncp: number;
  npp: number;
  callVol: number;
  putVol: number;
}
/** One 30-second bucket of websocket ticks; `startMs` is the bucket start. */
export interface WsBucket extends MinuteSums {
  startMs: number;
}
/** One stretch with no websocket tick, at least `SHORT_GAP_S` long. */
export interface WsGap {
  startMs: number;
  endMs: number;
}
export interface WsDayRead {
  buckets: WsBucket[];
  gaps: WsGap[];
}
/** A `flow_data` row as stored: cents, with null where the column is null. */
export interface StoredLabel {
  labelMs: number;
  ncp: number | null;
  npp: number | null;
  netVolume: number | null;
}
export interface LabelValue {
  ncp: number;
  npp: number;
  netVolume: number;
}
export interface RepairRow extends LabelValue {
  label: string;
  cutoffS: number;
}
/** One tick of UW's REST `net-prem-ticks` answer; every field is untrusted. */
export interface RestTick {
  date?: unknown;
  tape_time?: unknown;
  net_call_premium?: unknown;
  net_put_premium?: unknown;
  net_call_volume?: unknown;
  net_put_volume?: unknown;
}
export interface RestSummary {
  /** Minute start ms to the sum of the kept ticks in that minute. */
  minutes: Map<number, MinuteSums>;
  /** How many ticks the answer held. */
  ticks: number;
  /** Ticks dropped because an earlier tick had the same instant. */
  duplicates: number;
  /** Kept ticks whose instant is not a minute start; UW stamps every tick at one, so a nonzero count means the payload changed. */
  misaligned: number;
  /** Ticks with a missing, null or unparseable `tape_time`. */
  malformed: number;
  /** The earliest kept `tape_time`, as ISO. */
  first: string | null;
  /** The latest kept `tape_time`, as ISO. */
  last: string | null;
  /** The first `date` that is not the requested day ('(missing)' for a tick with none), else null. */
  otherDay: string | null;
}
export interface RepairDecision {
  tripped: boolean;
  /** Grid labels that have an R and no stored row. */
  missing: number;
  /** Labels to insert; empty unless the day tripped. */
  inserts: RepairRow[];
  /** Labels to update; empty unless the day tripped. */
  updates: RepairRow[];
  /** Over the stored labels that have an R: the one with the largest |R minus stored| in `ncp`, signed. Null when every difference is 0. */
  largestNcp: { label: string; cents: number } | null;
  /** The same for `npp`. */
  largestNpp: { label: string; cents: number } | null;
  /** Some written label's R equals the plain websocket recompute, so no short minute explains the change. */
  changedWithoutShort: boolean;
}

function minuteOf(ms: number): number {
  return Math.floor(ms / MINUTE_MS) * MINUTE_MS;
}

function emptySums(): MinuteSums {
  return { ncp: 0, npp: 0, callVol: 0, putVol: 0 };
}

function addInto(total: MinuteSums, part: MinuteSums): void {
  total.ncp += part.ncp;
  total.npp += part.npp;
  total.callVol += part.callVol;
  total.putVol += part.putVol;
}

const MONEY_RE = /^(-?)(\d+)(?:\.(\d+))?$/;

/**
 * A money amount as integer cents, read from the text itself so no binary
 * float rounding gets in. The one place money is parsed in this file.
 *
 * A number is read through its printed form, a string is trimmed, and either
 * must then look like `-123.45`. Anything else (null, '', 'n/a', '12abc')
 * counts as 0, as a missing premium does in the history cron. More than two
 * decimals round half away from zero, which is how the `DECIMAL(14,2)` columns
 * store them: `'0.285'` is 29 cents and `'-0.285'` is -29.
 *
 * Throws a RangeError when the cents would pass `Number.MAX_SAFE_INTEGER`:
 * a sum that large cannot be compared exactly, and the cron reports it as a
 * failed repair.
 */
export function toCents(value: unknown): number {
  let text = '';
  if (typeof value === 'number') {
    // A number this large prints in exponent form (1e+21), which the pattern
    // below would read as 0 instead of throwing.
    if (
      Number.isFinite(value) &&
      Math.abs(value) * 100 > Number.MAX_SAFE_INTEGER
    ) {
      throw new RangeError(`net-flow-repair: amount out of range: ${value}`);
    }
    text = String(value);
  } else if (typeof value === 'string') text = value.trim();
  const match = MONEY_RE.exec(text);
  if (match == null) return 0;
  const [, sign, whole = '0', fraction = ''] = match;
  const padded = fraction.padEnd(3, '0');
  // The third decimal decides the rounding: 5 or more rounds the amount up, away from zero.
  const roundUp = Number(padded.slice(2, 3)) >= 5 ? 1 : 0;
  const cents = Number(whole) * 100 + Number(padded.slice(0, 2)) + roundUp;
  if (!Number.isSafeInteger(cents)) {
    throw new RangeError(`net-flow-repair: amount out of range: ${text}`);
  }
  return sign === '-' && cents !== 0 ? -cents : cents;
}

/** Integer cents as dollars and cents text: 12345 is '123.45', -1 is '-0.01'. */
export function centsToText(cents: number): string {
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const centsPart = String(abs % 100).padStart(2, '0');
  return `${cents < 0 ? '-' : ''}${dollars}.${centsPart}`;
}

/** A volume is a finite integer or it counts as 0. */
function toVolume(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : 0;
}

/**
 * One total per minute from REST's answer for `day`.
 *
 * A repeated instant keeps its first tick and counts the rest as duplicates,
 * because the history table's `ON CONFLICT DO NOTHING` keeps the first too.
 * Two different instants in one minute are both summed. UW stamps each tick at
 * a minute start, so an off-minute instant is counted in `misaligned`: it
 * still counts, but it is a payload change someone should see.
 */
export function summarizeRest(
  raw: readonly RestTick[],
  day: string,
): RestSummary {
  const minutes = new Map<number, MinuteSums>();
  const seen = new Set<number>();
  let duplicates = 0;
  let misaligned = 0;
  let malformed = 0;
  let otherDay: string | null = null;
  let firstMs = Number.POSITIVE_INFINITY;
  let lastMs = Number.NEGATIVE_INFINITY;
  for (const tick of raw) {
    if (otherDay == null && tick.date !== day) {
      otherDay =
        typeof tick.date === 'string' && tick.date !== ''
          ? tick.date
          : '(missing)';
    }
    const ms =
      typeof tick.tape_time === 'string'
        ? Date.parse(tick.tape_time)
        : Number.NaN;
    if (Number.isNaN(ms)) {
      malformed += 1;
      continue;
    }
    if (seen.has(ms)) {
      duplicates += 1;
      continue;
    }
    seen.add(ms);
    if (ms !== minuteOf(ms)) misaligned += 1;
    firstMs = Math.min(firstMs, ms);
    lastMs = Math.max(lastMs, ms);
    const minute = minuteOf(ms);
    let total = minutes.get(minute);
    if (total == null) {
      total = emptySums();
      minutes.set(minute, total);
    }
    addInto(total, {
      ncp: toCents(tick.net_call_premium),
      npp: toCents(tick.net_put_premium),
      callVol: toVolume(tick.net_call_volume),
      putVol: toVolume(tick.net_put_volume),
    });
  }
  const kept = seen.size > 0;
  return {
    minutes,
    ticks: raw.length,
    duplicates,
    misaligned,
    malformed,
    first: kept ? new Date(firstMs).toISOString() : null,
    last: kept ? new Date(lastMs).toISOString() : null,
    otherDay,
  };
}

/**
 * The span one repair reads: from ET midnight (where every running total
 * starts) to the end of the minute that holds the close label's cutoff. It also
 * returns that cutoff (`closeCutoffMs`), the instant the last label's running
 * total stops. Throws on an empty grid (a day with no session).
 */
export function repairWindow(
  grid: readonly NetFlowGridLabel[],
  date: string,
): { startIso: string; endIso: string; closeCutoffMs: number } {
  const closeLabel = grid.at(-1);
  if (closeLabel == null) {
    throw new Error(`net-flow-repair: no label grid for ${date}`);
  }
  const closeCutoffMs =
    Date.parse(closeLabel.label) + closeLabel.cutoffS * 1000;
  return {
    startIso: netFlowSessionStartIso(date),
    endIso: new Date(minuteOf(closeCutoffMs) + MINUTE_MS).toISOString(),
    closeCutoffMs,
  };
}

/** Whether a REST minute holds flow: an entry with at least one of its four fields not 0. */
function hasFlow(sums: MinuteSums | undefined): boolean {
  return (
    sums != null &&
    (sums.ncp !== 0 ||
      sums.npp !== 0 ||
      sums.callVol !== 0 ||
      sums.putVol !== 0)
  );
}

/**
 * Whether a stretch of `SHORT_GAP_S` or more with no websocket tick overlaps
 * the minute starting at `minute`, before `untilMs` (the minute's end unless
 * given). The length is the whole stretch's, not only the part inside.
 */
function silentIn(
  gaps: readonly WsGap[],
  minute: number,
  untilMs = minute + MINUTE_MS,
): boolean {
  return gaps.some(
    (g) =>
      g.endMs - g.startMs >= SHORT_GAP_S * 1000 &&
      g.startMs < untilMs &&
      g.endMs > minute,
  );
}

/**
 * Whether the minute starting at `minute` is a hole: the websocket was silent in
 * it and REST has no flow for it, so neither feed has an answer for it.
 * `untilMs` is `silentIn`'s.
 */
function isHole(
  rest: ReadonlyMap<number, MinuteSums>,
  gaps: readonly WsGap[],
  minute: number,
  untilMs?: number,
): boolean {
  return silentIn(gaps, minute, untilMs) && !hasFlow(rest.get(minute));
}

/**
 * The minutes the websocket under-counted, as sorted minute starts. Only
 * minutes from `startMs` up to (not including) `closeCutoffMs` are looked at.
 * A minute REST has no flow for counts as all zeros. It can never start a
 * short run, because REST has nothing to put in its place, but it can join one
 * through the neighbors rule below unless it is a hole (the minute right after
 * REST's last one with flow can even then). The cron's check 5 then skips the
 * check (`zeroFilledMinutes`), so the repair never fills such a minute with
 * zeros.
 *
 * Short means all three: REST has flow in it, the websocket's total differs
 * from REST's in any of the four fields, and a silent stretch of
 * `SHORT_GAP_S` or more overlaps the minute. A stretch that crosses a minute
 * edge marks both minutes, and each still has to differ.
 *
 * Then the neighbors rule, repeated until nothing changes: a minute that
 * differs and sits next to a short minute is short too. Without it, a tick
 * REST stamped in one minute and the websocket in the next would be counted
 * twice once the first minute was replaced by REST.
 *
 * The rule leaves a hole out (check 6). The websocket has part of the first and
 * the last minute of an outage, so they differ; where REST lacks one, taking it
 * in would have check 5 skip the whole day's repair. The cost: a tick the two
 * feeds stamped on opposite sides of that edge counts twice or not at all.
 *
 * One hole can still be taken in: the minute right after REST's last minute
 * with flow (the last that starts before the cutoff). An answer cut off inside
 * a minute holds that minute only in part and nothing after it, so leaving the
 * next one out would let the partial value be written. The next one joins when
 * REST's last minute is short and the websocket has flow in the next, and
 * check 5 then fires (see `zeroFilledMinutes`). That covers the close minute
 * when REST stops at the minute before.
 */
export function classifyShortMinutes(a: {
  rest: ReadonlyMap<number, MinuteSums>;
  buckets: readonly WsBucket[];
  gaps: readonly WsGap[];
  startMs: number;
  closeCutoffMs: number;
}): number[] {
  const ws = new Map<number, MinuteSums>();
  for (const b of a.buckets) {
    const minute = minuteOf(b.startMs);
    let total = ws.get(minute);
    if (total == null) {
      total = emptySums();
      ws.set(minute, total);
    }
    addInto(total, b);
  }
  // Outside REST's and the websocket's minutes both sides are zero, so no other minute can differ.
  const minutes = [...new Set([...a.rest.keys(), ...ws.keys()])]
    .filter((m) => m >= a.startMs && m < a.closeCutoffMs)
    .sort((x, y) => x - y);

  const differs = (m: number): boolean => {
    const w = ws.get(m) ?? emptySums();
    const r = a.rest.get(m) ?? emptySums();
    return (
      w.ncp !== r.ncp ||
      w.npp !== r.npp ||
      w.callVol !== r.callVol ||
      w.putVol !== r.putVol
    );
  };

  const differing = minutes.filter(differs);
  const short = new Set(
    differing.filter((m) => hasFlow(a.rest.get(m)) && silentIn(a.gaps, m)),
  );
  // What the neighbors rule may take in: every differing minute but a hole, and
  // the minute after REST's last one with flow even then (see above).
  const lastRestMs = minutes.filter((m) => hasFlow(a.rest.get(m))).at(-1);
  const joinable = differing.filter(
    (m) => m - MINUTE_MS === lastRestMs || !isHole(a.rest, a.gaps, m),
  );
  let added: boolean;
  do {
    added = false;
    for (const m of joinable) {
      if (short.has(m)) continue;
      if (short.has(m - MINUTE_MS) || short.has(m + MINUTE_MS)) {
        short.add(m);
        added = true;
      }
    }
  } while (added);
  return [...short].sort((x, y) => x - y);
}

/**
 * Check 5's test: the minutes of `short`, sorted, where REST has no flow. That
 * is a minute `summarizeRest`'s `minutes` (the `rest` argument) holds no entry
 * for, or an entry whose `ncp`, `npp`, `callVol` and `putVol` are all 0.
 *
 * Such a minute can be short only through the neighbors rule: one the websocket
 * has whole (no silence over it), or the minute right after REST's last one with
 * flow, which the rule can take in even when it is a hole. `repairedValues`
 * would replace it with zeros. It applies no time window: a minute before the
 * open counts as any other, since a zeroed early minute lowers every later label
 * of the day.
 *
 * The minute holding the close cutoff, when short, stays in the list.
 * `repairedValues` replaces only minutes that end by the cutoff, so it never
 * writes that one, but a missing close minute is the sign that REST's answer
 * ended inside the minute before it, and the owner's rule names any short minute
 * without REST flow (ruling, 2026-12-25). Don't drop it without asking the
 * owner.
 */
export function zeroFilledMinutes(
  rest: ReadonlyMap<number, MinuteSums>,
  short: readonly number[],
): number[] {
  return short.filter((m) => !hasFlow(rest.get(m))).sort((x, y) => x - y);
}

/**
 * Check 6's list, sorted: the trading minutes (`netFlowTradingSpans`) that are
 * holes. The websocket was silent somewhere in each, so it may have missed
 * flow, and REST's answer has none to put back. A partly silent minute counts:
 * REST's missing minute would undo an earlier repair of it just the same. A
 * silence counts only up to the span's end: the session span ends at the close
 * label's cutoff, and no label reads the rest of that minute.
 */
export function unansweredMinutes(
  rest: ReadonlyMap<number, MinuteSums>,
  gaps: readonly WsGap[],
  spans: readonly NetFlowTradingSpan[],
): number[] {
  const minutes: number[] = [];
  for (const { startMs, endMs } of spans) {
    for (let m = startMs; m < endMs; m += MINUTE_MS) {
      const untilMs = Math.min(m + MINUTE_MS, endMs);
      if (isHole(rest, gaps, m, untilMs)) minutes.push(m);
    }
  }
  return minutes.sort((x, y) => x - y);
}

/**
 * Each label's repaired value R, keyed by the label's ISO string. A label with
 * no R is absent from the map.
 *
 * For a label whose cutoff is `cutoffMs`: a short minute that ends by the
 * cutoff is REST's (zeros if REST has no row; the cron skips a day with such a
 * minute, `zeroFilledMinutes`); every other websocket bucket that starts
 * before the cutoff is the websocket's. The one short minute that holds the
 * cutoff keeps the buckets before the cutoff, so a label never takes in flow
 * from after its own cutoff.
 *
 * A label has an R when at least one websocket bucket or one replaced short
 * minute falls in its window. The live rollup also writes no label with no
 * tick; this adds REST's stand-ins to that rule.
 */
export function repairedValues(
  grid: readonly NetFlowGridLabel[],
  buckets: readonly WsBucket[],
  rest: ReadonlyMap<number, MinuteSums>,
  short: readonly number[],
): Map<string, LabelValue> {
  const values = new Map<string, LabelValue>();
  for (const g of grid) {
    const cutoffMs = Date.parse(g.label) + g.cutoffS * 1000;
    const replaced = short.filter((m) => m + MINUTE_MS <= cutoffMs);
    const replacedSet = new Set(replaced);
    const total = emptySums();
    let parts = replaced.length;
    for (const b of buckets) {
      if (b.startMs < cutoffMs && !replacedSet.has(minuteOf(b.startMs))) {
        addInto(total, b);
        parts += 1;
      }
    }
    for (const m of replaced) {
      const r = rest.get(m);
      if (r != null) addInto(total, r);
    }
    if (parts === 0) continue;
    values.set(g.label, {
      ncp: total.ncp,
      npp: total.npp,
      netVolume: total.callVol + total.putVol,
    });
  }
  return values;
}

/**
 * `values` as the rows a rollup that wrote exactly them would have stored, in
 * the shape `decideRepair` takes for what is stored. The shadow check of a
 * source whose stored rows are not the rollup's yet (`spx_flow` while the REST
 * cron still writes it) passes the plain websocket recompute through this, so
 * the decision shows only what REST's replacement of short minutes would change.
 * A label with no value has no row, as the rollup leaves a label with no tick.
 */
export function valuesAsStored(
  values: ReadonlyMap<string, LabelValue>,
): StoredLabel[] {
  return [...values].map(([label, v]) => ({
    labelMs: Date.parse(label),
    ncp: v.ncp,
    npp: v.npp,
    netVolume: v.netVolume,
  }));
}

/** Whether a stored row holds exactly `value` in all three columns; a null column never does. */
function sameValue(
  row: Pick<StoredLabel, 'ncp' | 'npp' | 'netVolume'>,
  value: LabelValue,
): boolean {
  return (
    row.ncp === value.ncp &&
    row.npp === value.npp &&
    row.netVolume === value.netVolume
  );
}

/**
 * Check 6: whether the stored labels already hold a correction. They do when a
 * stored row on the grid differs from `plain`, the websocket-only recompute
 * (`repairedValues` with no short minutes), or has no value there. The rollup
 * writes what that recompute gives, so a difference most likely comes from an
 * earlier repair (a label written a tick early also makes one). A grid label
 * with no stored row is not one: the repair would insert it.
 */
export function holdsCorrection(
  grid: readonly NetFlowGridLabel[],
  plain: ReadonlyMap<string, LabelValue>,
  stored: readonly StoredLabel[],
): boolean {
  const storedByMs = new Map(stored.map((s) => [s.labelMs, s]));
  return grid.some((g) => {
    const s = storedByMs.get(Date.parse(g.label));
    if (s == null) return false;
    const p = plain.get(g.label);
    return p == null || !sameValue(s, p);
  });
}

function exceedsFloor(diff: number, largest: number): boolean {
  return diff !== 0 && Math.abs(diff) * 100 >= largest * REPAIR_FLOOR_PERCENT;
}

function pickLargest(
  current: { label: string; cents: number } | null,
  label: string,
  cents: number,
): { label: string; cents: number } | null {
  if (cents === 0) return current;
  if (current == null || Math.abs(cents) > Math.abs(current.cents)) {
    return { label, cents };
  }
  return current;
}

/**
 * Compare each label's R with its stored row and decide what to write.
 *
 * The day trips when a grid label has an R and no stored row, or when some
 * stored label's R is off by at least `REPAIR_FLOOR_PERCENT` of the day's
 * largest absolute R in that column, in `ncp` or in `npp` (each column has its
 * own floor; a difference of 0 never trips, so an all-zero day cannot).
 * Comparisons are in whole cents. A stored null `ncp` or `npp` reads as 0 for
 * the floor; a stored null `net_volume` never trips (the floor covers premiums
 * only). Any null still counts as different once the day trips.
 *
 * When the day trips, `inserts` is every missing label with an R and `updates`
 * is every stored label whose R differs from the row in `ncp`, `npp` or
 * `net_volume`. Otherwise both are empty. Stored rows off the grid, and grid
 * labels with no R, are not looked at.
 *
 * `plain` is the websocket-only recompute (`repairedValues` with no short
 * minutes). A written label whose R equals its plain value changed without a
 * short minute behind it, which points at a rollup bug rather than a feed gap.
 */
export function decideRepair(a: {
  grid: readonly NetFlowGridLabel[];
  repaired: ReadonlyMap<string, LabelValue>;
  plain: ReadonlyMap<string, LabelValue>;
  stored: readonly StoredLabel[];
}): RepairDecision {
  const storedByMs = new Map(a.stored.map((s) => [s.labelMs, s]));
  // The day's largest R in each column, over every grid label with an R,
  // stored or not. A label with no stored row trips the day on its own, so
  // counting it here cannot change what gets written; it keeps this the day's
  // largest R, as the spec words it.
  let largestNcpAbs = 0;
  let largestNppAbs = 0;
  for (const g of a.grid) {
    const r = a.repaired.get(g.label);
    if (r == null) continue;
    largestNcpAbs = Math.max(largestNcpAbs, Math.abs(r.ncp));
    largestNppAbs = Math.max(largestNppAbs, Math.abs(r.npp));
  }

  const missingRows: RepairRow[] = [];
  const differingRows: RepairRow[] = [];
  let columnTrips = false;
  let largestNcp: RepairDecision['largestNcp'] = null;
  let largestNpp: RepairDecision['largestNpp'] = null;
  for (const g of a.grid) {
    const r = a.repaired.get(g.label);
    if (r == null) continue;
    const row: RepairRow = {
      label: g.label,
      cutoffS: g.cutoffS,
      ncp: r.ncp,
      npp: r.npp,
      netVolume: r.netVolume,
    };
    const s = storedByMs.get(Date.parse(g.label));
    if (s == null) {
      missingRows.push(row);
      continue;
    }
    const ncpDiff = r.ncp - (s.ncp ?? 0);
    const nppDiff = r.npp - (s.npp ?? 0);
    if (
      exceedsFloor(ncpDiff, largestNcpAbs) ||
      exceedsFloor(nppDiff, largestNppAbs)
    ) {
      columnTrips = true;
    }
    largestNcp = pickLargest(largestNcp, g.label, ncpDiff);
    largestNpp = pickLargest(largestNpp, g.label, nppDiff);
    // Not the differences above: those read a null stored column as 0.
    if (!sameValue(s, r)) differingRows.push(row);
  }

  const tripped = missingRows.length > 0 || columnTrips;
  // A missing label trips the day, so `missingRows` is empty unless it tripped.
  const inserts = missingRows;
  const updates = tripped ? differingRows : [];
  const changedWithoutShort = [...inserts, ...updates].some((row) => {
    const p = a.plain.get(row.label);
    return p != null && sameValue(row, p);
  });
  return {
    tripped,
    missing: missingRows.length,
    inserts,
    updates,
    largestNcp,
    largestNpp,
    changedWithoutShort,
  };
}

/**
 * How many short minutes there are, split for the cron's metadata: before the
 * 08:30 CT open (thin trading, where a 10 s silence is likelier), after it,
 * and whether the close minute (the one holding the close label's cutoff) is
 * among them. The close minute is counted in `total` only.
 */
export function shortMinuteCounts(
  short: readonly number[],
  date: string,
  closeCutoffMs: number,
): { total: number; preOpen: number; regular: number; closeMinute: boolean } {
  const openIso = getETMarketOpenUtcIso(date);
  if (openIso == null) {
    throw new Error(`net-flow-repair: no market open for date: ${date}`);
  }
  const openMs = Date.parse(openIso);
  const closeMinuteMs = minuteOf(closeCutoffMs);
  const closeMinute = short.includes(closeMinuteMs);
  const preOpen = short.filter((m) => m < openMs).length;
  return {
    total: short.length,
    preOpen,
    regular: short.length - preOpen - (closeMinute ? 1 : 0),
    closeMinute,
  };
}

/** 'HH:MM' of an instant on the Central clock (the owner's trading clock). */
function centralClock(ms: number): string {
  const { hour, minute } = getCTTime(new Date(ms));
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function largestChangeText(
  column: 'ncp' | 'npp',
  largest: { label: string; cents: number } | null,
): string {
  if (largest == null) return `no ${column} change`;
  const amount = centsToText(largest.cents);
  const signed = largest.cents > 0 ? `+${amount}` : amount;
  return `largest ${column} change ${signed} at ${centralClock(Date.parse(largest.label))} CT`;
}

/**
 * The `<gap>` of check 6's emails: how many trading minutes neither feed has an
 * answer for, and the first of them in Central time. `minutes` is
 * `unansweredMinutes`' list, earliest first. Null when there is none.
 */
export function unansweredGapText(minutes: readonly number[]): string | null {
  const first = minutes[0];
  if (first == null) return null;
  const noun = minutes.length === 1 ? 'minute' : 'minutes';
  return `${minutes.length} ${noun} with a websocket gap and no REST flow, first ${centralClock(first)} CT`;
}

/**
 * The alert text for one source and day. `inserted` and `updated` are what the
 * write reported (or would have), not the decision's counts. Times are
 * Central. Sign convention: a positive change means the stored value was too
 * low and the repair raises it. A `shadow` check (see `valuesAsStored`) says so,
 * because its "stored" side is the websocket-only rebuild, not `flow_data`. An
 * earlier day's text names its look: `(re-check, look 2 of 3)`.
 *
 * `unanswered` is check 6's list. With a minute in it the text says what is
 * `still missing`, so a partial repair never reads as a whole one, and leaves
 * out the rollup-bug phrase, because a feed gap is the cause there.
 */
export function repairAlertText(a: {
  kind: 'net_flow_repaired' | 'net_flow_repair_would_write';
  source: string;
  date: string;
  day: RepairDay;
  /** Which of the earlier days this is, nearest first. Read only when `day` is `previous`. */
  look?: number;
  inserted: number;
  updated: number;
  short: readonly number[];
  decision: RepairDecision;
  shadow?: boolean;
  unanswered?: readonly number[];
}): string {
  const wouldWrite = a.kind === 'net_flow_repair_would_write';
  const verb = wouldWrite ? 'would write' : 'wrote';
  const recheck =
    a.day === 'previous' && a.look != null
      ? ` (re-check, look ${a.look} of ${REPAIR_LOOKBACK_DAYS})`
      : '';
  const suffix = recheck + (a.shadow === true ? ' ' + SHADOW_NOTE : '');
  const first = a.short[0];
  const last = a.short.at(-1);
  const range =
    first == null || last == null
      ? ''
      : ` (${centralClock(first)}–${centralClock(last)} CT)`;
  const parts = [
    `net-flow repair ${verb} ${a.source} ${a.date}${suffix}: ${a.inserted} inserted, ${a.updated} updated`,
    `${a.short.length} short minutes${range}`,
    largestChangeText('ncp', a.decision.largestNcp),
    largestChangeText('npp', a.decision.largestNpp),
  ];
  const gap = unansweredGapText(a.unanswered ?? []);
  if (a.decision.changedWithoutShort && gap == null) {
    parts.push(
      'some changes came without a short minute (a rollup bug, not a feed gap)',
    );
  }
  if (gap != null) parts.push(`still missing: ${gap}`);
  if (wouldWrite) parts.push('report only; nothing written');
  return parts.join('; ');
}
