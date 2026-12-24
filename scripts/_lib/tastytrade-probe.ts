/**
 * The pure helpers of the tastytrade market-data probe
 * (scripts/_probe-tastytrade.ts): parsers, subscription framing, coverage and
 * candle maths, and the redactor every printed line passes through. No I/O, no
 * clock, and no import from `api/` or `src/`, so the tests need no mock.
 *
 * Spec: docs/superpowers/specs/2026-12-23-tastytrade-probe-design.md. Every
 * wire detail below marked "convention" is dxFeed's, not tastytrade's, and the
 * probe exists to find out whether it holds.
 *
 * Nothing here puts a market value in an error or anomaly message: the runner
 * prints those, and owner decision 3 keeps prices out of every printed line.
 */

// ── Shared shapes ─────────────────────────────────────────────────────────────

/** A parsed field: a finite number, a string, or null for any missing value. */
export type FeedValue = number | string | null;

/** Field names per event type, in the order the values arrive. */
export type FieldsByType = Readonly<Record<string, readonly string[]>>;

/** One parsed event: the label it arrived under and its fields by name. */
export interface FeedEvent {
  type: string;
  values: Record<string, FeedValue>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function isNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** The kind of a value, never the value: safe to put in a printed line. */
function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid];
  if (upper === undefined) return null;
  if (sorted.length % 2 === 1) return upper;
  const lower = sorted[mid - 1];
  return lower === undefined ? null : (lower + upper) / 2;
}

// ── FEED_DATA, COMPACT ────────────────────────────────────────────────────────

export type FeedAnomalyKind =
  'ragged-values' | 'event-type-mismatch' | 'malformed-data';

export interface FeedAnomaly {
  kind: FeedAnomalyKind;
  eventType: string;
  detail: string;
}

export interface ParseResult {
  events: FeedEvent[];
  anomalies: FeedAnomaly[];
  /** Event-type labels with no known field list, and how many runs each had. */
  unknownTypes: Record<string, number>;
}

const NON_FINITE_STRINGS = new Set(['NaN', 'Infinity', '-Infinity']);

/** A numeric field "may carry the string NaN when unavailable" (docs). */
function toFeedValue(raw: unknown): FeedValue {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') return NON_FINITE_STRINGS.has(raw) ? null : raw;
  return null;
}

/**
 * Turns one FEED_DATA `data` array into typed events. `data` alternates an
 * event-type label and a flat values array; each event is a run of N values,
 * N being the field count of its type. Never throws on feed data: whatever it
 * cannot read becomes an anomaly or an unknown-type count.
 *
 * An event whose `eventType` value differs from its label is an anomaly and
 * is left out of `events`: its field order is wrong, so no field of it can be
 * trusted. Anomaly messages carry sizes and kinds, never a value.
 */
export function parseCompactFeedData(
  data: unknown,
  fieldsByType: FieldsByType,
): ParseResult {
  const events: FeedEvent[] = [];
  const anomalies: FeedAnomaly[] = [];
  const unknown = new Map<string, number>();

  if (!Array.isArray(data)) {
    anomalies.push({
      kind: 'malformed-data',
      eventType: '',
      detail: `data is ${describeType(data)}, not an array`,
    });
    return { events, anomalies, unknownTypes: {} };
  }

  let index = 0;
  while (index < data.length) {
    const label: unknown = data[index];
    const values: unknown = data[index + 1];
    if (typeof label !== 'string' || !Array.isArray(values)) {
      anomalies.push({
        kind: 'malformed-data',
        eventType: typeof label === 'string' ? label : '',
        detail: `item ${index} is ${describeType(label)} and no values array follows it`,
      });
      index += 1;
      continue;
    }
    index += 2;

    const fields = Object.hasOwn(fieldsByType, label)
      ? fieldsByType[label]
      : undefined;
    if (fields === undefined || fields.length === 0) {
      unknown.set(label, (unknown.get(label) ?? 0) + 1);
      continue;
    }

    const width = fields.length;
    if (values.length % width !== 0) {
      anomalies.push({
        kind: 'ragged-values',
        eventType: label,
        detail: `${values.length} values for ${width} fields per event, ${values.length % width} left over`,
      });
    }
    const hasEventType = fields.includes('eventType');
    for (let start = 0; start + width <= values.length; start += width) {
      const record: Record<string, FeedValue> = Object.fromEntries(
        fields.map((name, offset): [string, FeedValue] => [
          name,
          toFeedValue(values[start + offset]),
        ]),
      );
      if (hasEventType && record.eventType !== label) {
        anomalies.push({
          kind: 'event-type-mismatch',
          eventType: label,
          detail: `eventType field is ${describeType(record.eventType)}, not the label`,
        });
        continue;
      }
      events.push({ type: label, values: record });
    }
  }

  return { events, anomalies, unknownTypes: Object.fromEntries(unknown) };
}

/**
 * Merges one FEED_CONFIG's `eventFields` into the per-channel map and returns
 * the new map; `current` is not changed. A later list for a type replaces the
 * earlier one. A frame without usable `eventFields` changes nothing.
 */
export function mergeFeedConfig(
  current: FieldsByType,
  feedConfigFrame: unknown,
): FieldsByType {
  const entries: Array<[string, readonly string[]]> = Object.entries(current);
  if (isRecord(feedConfigFrame) && isRecord(feedConfigFrame.eventFields)) {
    for (const [type, fields] of Object.entries(feedConfigFrame.eventFields)) {
      if (isStringArray(fields) && fields.length > 0) {
        entries.push([type, [...fields]]);
      }
    }
  }
  return Object.fromEntries(entries);
}

export interface FieldListDifference {
  eventType: string;
  /** The list the probe asked for, or null for a type it did not ask for. */
  requested: string[] | null;
  configured: string[] | null;
}

/**
 * Every type whose configured field list differs from the requested one, by
 * content or order, or that the server configured without being asked. A
 * requested type no FEED_CONFIG has named yet is not a difference.
 */
export function fieldListDifferences(
  requested: FieldsByType,
  configured: FieldsByType,
): FieldListDifference[] {
  const out: FieldListDifference[] = [];
  for (const type of Object.keys(configured).sort()) {
    const got = configured[type];
    if (got === undefined) continue;
    const asked = Object.hasOwn(requested, type) ? requested[type] : undefined;
    const same =
      asked !== undefined &&
      asked.length === got.length &&
      asked.every((name, i) => name === got[i]);
    if (!same) {
      out.push({
        eventType: type,
        requested: asked === undefined ? null : [...asked],
        configured: [...got],
      });
    }
  }
  return out;
}

// ── Symbols and the option chain ──────────────────────────────────────────────

/**
 * The names the probe tries as indexes, bare and with a `$` prefix: the twelve
 * from the question, plus the components ADD and VOLD could be built from.
 */
export const CANDIDATE_INDEX_SYMBOLS = [
  'SPX',
  'NDX',
  'RUT',
  'VIX',
  'VIX1D',
  'VIX9D',
  'VIX3M',
  'VVIX',
  'TICK',
  'ADD',
  'VOLD',
  'TRIN',
  'ADVN',
  'DECN',
  'UVOL',
  'DVOL',
] as const;

/** The market-internals names: the ones whose values the probe checks. */
export const INTERNALS_SYMBOLS = ['TICK', 'ADD', 'VOLD', 'TRIN'] as const;

/** Every form the probe tries for an index name: bare, then `$`-prefixed. */
export function candidateForms(name: string): string[] {
  return [name, `$${name}`];
}

const OCC_SYMBOL = /^([A-Z][A-Z0-9]{0,5}?) *\d{6}[CP]\d{8}$/;

/**
 * The root of an OCC option symbol (`SPXW  261224C06000000` gives `SPXW`): the
 * text before the padding. Null for a malformed symbol.
 */
export function occRoot(occSymbol: string): string | null {
  return OCC_SYMBOL.exec(occSymbol)?.[1] ?? null;
}

const DECIMAL = /^[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/;

/**
 * A finite number from a number or a decimal string (tastytrade serializes
 * decimals as JSON strings), else null.
 */
export function parseDecimal(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!DECIMAL.test(text)) return null;
  const parsed = Number.parseFloat(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export interface ProbeContract {
  strike: number;
  side: 'call' | 'put';
  occSymbol: string;
  streamerSymbol: string;
}

export interface PickedExpiration {
  expirationDate: string;
  root: 'SPXW' | 'SPX';
  expirationType: string | null;
  settlementType: string | null;
  daysToExpiration: number | null;
  /** Sorted by strike, calls before puts. */
  contracts: ProbeContract[];
  /** Strike rows whose `strike-price` did not parse to a positive number. */
  skippedStrikes: number;
  /** Contracts with an unreadable OCC symbol or no streamer symbol. */
  malformedContracts: number;
}

const ROOT_PREFERENCE = ['SPXW', 'SPX'] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** The SPX and SPXW contracts of one `expirations[]` entry, one result per root. */
function candidatesOf(
  expiration: Record<string, unknown>,
  date: string,
): PickedExpiration[] {
  const byRoot = new Map<'SPXW' | 'SPX', ProbeContract[]>();
  let skippedStrikes = 0;
  let malformedContracts = 0;

  const rows = Array.isArray(expiration.strikes) ? expiration.strikes : [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const strike = parseDecimal(row['strike-price']);
    if (strike === null || strike <= 0) {
      skippedStrikes += 1;
      continue;
    }
    for (const side of ['call', 'put'] as const) {
      const occ = row[side];
      const streamer = row[`${side}-streamer-symbol`];
      if (occ === undefined || occ === null) continue;
      const root = typeof occ === 'string' ? occRoot(occ) : null;
      if (
        typeof occ !== 'string' ||
        root === null ||
        typeof streamer !== 'string' ||
        streamer === ''
      ) {
        malformedContracts += 1;
        continue;
      }
      const wanted = ROOT_PREFERENCE.find((r) => r === root);
      if (wanted === undefined) continue;
      const list = byRoot.get(wanted) ?? [];
      list.push({ strike, side, occSymbol: occ, streamerSymbol: streamer });
      byRoot.set(wanted, list);
    }
  }

  const days = expiration['days-to-expiration'];
  return [...byRoot].map(([root, contracts]) => ({
    expirationDate: date,
    root,
    expirationType: stringOrNull(expiration['expiration-type']),
    settlementType: stringOrNull(expiration['settlement-type']),
    daysToExpiration: isNum(days) ? days : null,
    contracts: contracts.sort(
      (a, b) =>
        a.strike - b.strike ||
        (a.side === b.side ? 0 : a.side === 'call' ? -1 : 1),
    ),
    skippedStrikes,
    malformedContracts,
  }));
}

/**
 * Picks the expiration to stream from tastytrade's nested chain (`data.items`):
 * today's date when `includeToday` is set and today is present, otherwise the
 * nearest later date. Of the contracts on that date it prefers the SPXW root,
 * then SPX. The root comes from each contract's OCC symbol, not from the chain
 * item: SPX's nested chain may carry SPXW expirations. `today` is a calendar
 * date, `YYYY-MM-DD`, in the exchange's zone (the runner passes the ET date).
 * Null when nothing qualifies.
 */
export function pickExpiration(
  chainItems: unknown,
  today: string,
  includeToday: boolean,
): PickedExpiration | null {
  if (!Array.isArray(chainItems)) return null;

  const candidates: PickedExpiration[] = [];
  for (const item of chainItems) {
    if (!isRecord(item) || !Array.isArray(item.expirations)) continue;
    for (const expiration of item.expirations) {
      if (!isRecord(expiration)) continue;
      const date = expiration['expiration-date'];
      if (typeof date !== 'string' || !ISO_DATE.test(date)) continue;
      if (date < today || (date === today && !includeToday)) continue;
      candidates.push(...candidatesOf(expiration, date));
    }
  }
  if (candidates.length === 0) return null;

  const useToday =
    includeToday && candidates.some((c) => c.expirationDate === today);
  const date = useToday
    ? today
    : candidates.map((c) => c.expirationDate).sort()[0];
  for (const root of ROOT_PREFERENCE) {
    const matches = candidates.filter(
      (c) => c.expirationDate === date && c.root === root,
    );
    // The same date and root can sit under two chain items: take the fuller.
    const fullest = matches.sort(
      (a, b) => b.contracts.length - a.contracts.length,
    )[0];
    if (fullest) return fullest;
  }
  return null;
}

// ── DXLink subscription frames and the change budget ──────────────────────────

export interface SubscriptionEntry {
  type: string;
  symbol: string;
  /** Candle only: the start of the history, Unix epoch seconds (docs). */
  fromTime?: number;
}

export interface SubscriptionFrame {
  type: 'FEED_SUBSCRIPTION';
  channel: number;
  reset?: true;
  add: SubscriptionEntry[];
}

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

/**
 * Splits `entries` into FEED_SUBSCRIPTION frames whose serialized JSON is at
 * most `maxBytes`. Only the first frame carries `reset: true`, and only when
 * `withReset` is set: `reset` clears every earlier subscription on the channel,
 * so a second one would erase the first frame's entries. Empty `entries` with
 * `withReset` give one clear frame; without it, no frames. An entry too large
 * for any frame gets a frame of its own and is counted in `oversized`.
 */
export function subscriptionFrames(
  channel: number,
  entries: readonly SubscriptionEntry[],
  maxBytes: number,
  withReset: boolean,
): { frames: SubscriptionFrame[]; oversized: number } {
  const frames: SubscriptionFrame[] = [];
  let oversized = 0;
  let current: SubscriptionEntry[] = [];

  const makeFrame = (add: SubscriptionEntry[]): SubscriptionFrame =>
    withReset && frames.length === 0
      ? { type: 'FEED_SUBSCRIPTION', channel, reset: true, add }
      : { type: 'FEED_SUBSCRIPTION', channel, add };
  // The frame under construction with no entries: its fixed part.
  const baseBytes = (): number => byteLength(JSON.stringify(makeFrame([])));
  const flush = (): void => {
    frames.push(makeFrame(current));
    current = [];
  };

  let size = baseBytes();
  for (const entry of entries) {
    const entryBytes = byteLength(JSON.stringify(entry));
    if (current.length > 0 && size + 1 + entryBytes > maxBytes) {
      flush();
      size = baseBytes();
    }
    if (current.length === 0 && size + entryBytes > maxBytes) {
      oversized += 1;
      current = [entry];
      flush();
      size = baseBytes();
      continue;
    }
    size += (current.length > 0 ? 1 : 0) + entryBytes;
    current.push(entry);
  }
  if (current.length > 0) flush();
  if (entries.length === 0 && withReset) frames.push(makeFrame([]));
  return { frames, oversized };
}

const BUDGET_WINDOW_MS = 60_000;

/**
 * How long to wait before sending `nextCount` more subscription changes so the
 * changes of the last 60 s stay at or under `limit` (tastytrade: 10,000 a
 * minute; the runner passes 9,000). `sentLog` holds `{ atMs, count }` entries.
 * An entry 60 s old or older no longer counts. When one frame alone exceeds
 * `limit` the wait is until the whole log has aged out.
 */
export function changeBudgetWaitMs(
  sentLog: ReadonlyArray<{ atMs: number; count: number }>,
  nowMs: number,
  nextCount: number,
  limit: number,
): number {
  const active = sentLog
    .filter((entry) => nowMs - entry.atMs < BUDGET_WINDOW_MS)
    .sort((a, b) => a.atMs - b.atMs);
  const total = active.reduce((sum, entry) => sum + entry.count, 0);
  let excess = total + nextCount - limit;
  if (excess <= 0) return 0;
  for (const entry of active) {
    excess -= entry.count;
    if (excess <= 0) return Math.max(0, entry.atMs + BUDGET_WINDOW_MS - nowMs);
  }
  const last = active.at(-1);
  return last ? Math.max(0, last.atMs + BUDGET_WINDOW_MS - nowMs) : 0;
}

// ── Chain coverage ────────────────────────────────────────────────────────────

/** What counts as "has delivered" for one contract, per the spec. */
export const COVERAGE_METRICS = [
  'greeks',
  'summary',
  'quote',
  'trade',
] as const;
export type CoverageMetric = (typeof COVERAGE_METRICS)[number];

const QUALIFYING: Record<CoverageMetric, (event: FeedEvent) => boolean> = {
  greeks: (e) =>
    e.type === 'Greeks' && isNum(e.values.volatility) && isNum(e.values.delta),
  summary: (e) => e.type === 'Summary' && isNum(e.values.openInterest),
  quote: (e) =>
    e.type === 'Quote' && isNum(e.values.bidPrice) && isNum(e.values.askPrice),
  trade: (e) => e.type === 'Trade' && isNum(e.values.price),
};

/**
 * The receipt time of the first qualifying event per (metric, symbol). An
 * event that does not meet its metric's test (NaN volatility, a Quote offered
 * to the Greeks metric) is not recorded, and a later qualifying event never
 * overwrites the first.
 */
export class FirstQualifying {
  private readonly firsts: Record<CoverageMetric, Map<string, number>> = {
    greeks: new Map(),
    summary: new Map(),
    quote: new Map(),
    trade: new Map(),
  };

  /** True when this call recorded the first qualifying event. */
  note(
    metric: CoverageMetric,
    symbol: string,
    receivedMs: number,
    event: FeedEvent,
  ): boolean {
    const seen = this.firsts[metric];
    if (seen.has(symbol) || !QUALIFYING[metric](event)) return false;
    seen.set(symbol, receivedMs);
    return true;
  }

  firstMs(metric: CoverageMetric): ReadonlyMap<string, number> {
    return this.firsts[metric];
  }
}

export interface CoverageContract {
  strike: number;
  streamerSymbol: string;
}

export type CoverageResult =
  | { status: 'no-spot' }
  | {
      status: 'ok';
      /** Contracts in range that were subscribed: the share's denominator. */
      contracts: number;
      /** Contracts in range that never got a subscription frame. */
      notSubscribed: number;
      byCheckpoint: Array<{
        checkpointS: number;
        covered: number;
        share: number | null;
      }>;
    };

/**
 * The share of contracts whose first qualifying event arrived within each
 * checkpoint, measured from that contract's own subscribe time, so a contract
 * in a later batch is not penalized for the batch before it. `maxDistance: null`
 * takes every strike; a number keeps strikes within that many points of `spot`,
 * and with no spot there is nothing to measure from, so the result says so.
 */
export function coverageAt(input: {
  firstMs: ReadonlyMap<string, number>;
  subscribedAtMs: ReadonlyMap<string, number>;
  contracts: readonly CoverageContract[];
  checkpointsS: readonly number[];
  spot: number | null;
  maxDistance: number | null;
}): CoverageResult {
  const { firstMs, subscribedAtMs, checkpointsS, spot, maxDistance } = input;
  if (maxDistance !== null && !isNum(spot)) return { status: 'no-spot' };

  const inRange = input.contracts.filter(
    (c) =>
      maxDistance === null ||
      (isNum(spot) && Math.abs(c.strike - spot) <= maxDistance),
  );
  const subscribed = inRange.filter((c) =>
    subscribedAtMs.has(c.streamerSymbol),
  );
  const elapsedMs = subscribed.flatMap((c) => {
    const first = firstMs.get(c.streamerSymbol);
    const sent = subscribedAtMs.get(c.streamerSymbol);
    return first === undefined || sent === undefined
      ? []
      : [Math.max(0, first - sent)];
  });

  return {
    status: 'ok',
    contracts: subscribed.length,
    notSubscribed: inRange.length - subscribed.length,
    byCheckpoint: checkpointsS.map((checkpointS) => {
      const covered = elapsedMs.filter((ms) => ms <= checkpointS * 1000).length;
      return {
        checkpointS,
        covered,
        share: subscribed.length === 0 ? null : covered / subscribed.length,
      };
    }),
  };
}

export interface DxlinkSpotCandidate {
  name: string;
  tradePrice: number | null;
  bid: number | null;
  ask: number | null;
}

export interface SpotSources {
  /** The DXLink SPX names that delivered, in the order they were tried. */
  dxlink?: readonly DxlinkSpotCandidate[];
  rest?: { last: number | null; mark: number | null } | null;
  callDeltas?: ReadonlyArray<{ strike: number; delta: number }> | null;
}

export type SpotSource =
  | 'dxlink-trade'
  | 'dxlink-quote-mid'
  | 'rest-last'
  | 'rest-mark'
  | 'call-delta-nearest-half';

export interface SpotPick {
  spot: number;
  source: SpotSource;
  /** The DXLink name the spot came from, when it came from one. */
  name?: string;
}

const usablePrice = (value: number | null | undefined): value is number =>
  isNum(value) && value > 0;

/**
 * Spot and where it came from, from the first usable source: a DXLink SPX
 * name's trade price or quote mid, then the REST index quote's last or mark,
 * then the strike whose call delta is nearest 0.5. A price is usable when it
 * is finite and above zero. Null when no source is usable.
 */
export function pickSpot(sources: SpotSources): SpotPick | null {
  for (const candidate of sources.dxlink ?? []) {
    if (usablePrice(candidate.tradePrice)) {
      return {
        spot: candidate.tradePrice,
        source: 'dxlink-trade',
        name: candidate.name,
      };
    }
    if (usablePrice(candidate.bid) && usablePrice(candidate.ask)) {
      return {
        spot: (candidate.bid + candidate.ask) / 2,
        source: 'dxlink-quote-mid',
        name: candidate.name,
      };
    }
  }
  const rest = sources.rest;
  if (usablePrice(rest?.last)) return { spot: rest.last, source: 'rest-last' };
  if (usablePrice(rest?.mark)) return { spot: rest.mark, source: 'rest-mark' };

  let best: { strike: number; gap: number } | null = null;
  for (const { strike, delta } of sources.callDeltas ?? []) {
    if (!isNum(strike) || !isNum(delta)) continue;
    const gap = Math.abs(delta - 0.5);
    if (best === null || gap < best.gap) best = { strike, gap };
  }
  return best ? { spot: best.strike, source: 'call-delta-nearest-half' } : null;
}

/**
 * The median, over contracts, of updates a minute: each count is the updates a
 * contract got in a window of `windowS` seconds. Null for no counts or a bad
 * window.
 */
export function medianUpdatesPerMinute(
  counts: readonly number[],
  windowS: number,
): number | null {
  if (!isNum(windowS) || windowS <= 0) return null;
  const rates = counts
    .filter(isNum)
    .map((count) => (count * 60) / windowS)
    .sort((a, b) => a - b);
  return median(rates);
}

type LagSample = { receivedMs: number; eventTimeMs: number };

/** Receipt time minus event time, sorted; drops unknown and non-finite ones. */
function usableLags(samples: ReadonlyArray<LagSample>): number[] {
  return samples
    .filter((s) => s.eventTimeMs !== 0)
    .map((s) => s.receivedMs - s.eventTimeMs)
    .filter(isNum)
    .sort((a, b) => a - b);
}

/**
 * The median of receipt time minus event time, in ms, and how many samples it
 * came from. Drops a sample whose lag is not finite and one whose event time
 * is 0 (unknown, by dxFeed convention), from the count too, so a printed
 * sample count never includes a sample the median dropped. A negative lag
 * (clock skew) stays. The median is null when nothing is left.
 */
export function lagStats(samples: ReadonlyArray<LagSample>): {
  samples: number;
  medianMs: number | null;
} {
  const lags = usableLags(samples);
  return { samples: lags.length, medianMs: median(lags) };
}

/**
 * Tells the first event of each (type, symbol) from the rest. dxFeed sends a
 * snapshot, the last known value, when a subscription starts, and its event
 * time can be hours old on a quiet contract. Lags and update counts skip it;
 * coverage keeps it, since the snapshot is what "has delivered" means.
 */
export class FirstEventTracker {
  private readonly seen = new Set<string>();

  /** True the first time a (type, symbol) pair is passed, false after. */
  isFirst(type: string, symbol: string): boolean {
    const key = `${type}\u0000${symbol}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }
}

export interface ValueStats {
  min: number;
  max: number;
  median: number;
  negativeCount: number;
  zeroCount: number;
  count: number;
}

/**
 * Min, max, median, and how many values are negative and how many are zero, of
 * the finite values. The market internals failed on Schwab by sending wrong
 * values (zeroed placeholders, clamped negatives), so this reports what a
 * single sample cannot. Null for no values.
 */
export function valueStats(
  values: ReadonlyArray<number | null | undefined>,
): ValueStats | null {
  const sorted = values.filter(isNum).sort((a, b) => a - b);
  const mid = median(sorted);
  const min = sorted[0];
  const max = sorted.at(-1);
  if (mid === null || min === undefined || max === undefined) return null;
  return {
    min,
    max,
    median: mid,
    negativeCount: sorted.filter((v) => v < 0).length,
    zeroCount: sorted.filter((v) => v === 0).length,
    count: sorted.length,
  };
}

// ── Candles ───────────────────────────────────────────────────────────────────

/** `eventFlags` bits, by dxFeed convention. */
export const CANDLE_FLAG = {
  TX_PENDING: 0x01,
  REMOVE_EVENT: 0x02,
  SNAPSHOT_BEGIN: 0x04,
  SNAPSHOT_END: 0x08,
  SNAPSHOT_SNIP: 0x10,
} as const;

export interface CandleFlagsSeen {
  txPending: boolean;
  removeEvent: boolean;
  snapshotBegin: boolean;
  snapshotEnd: boolean;
  snapshotSnip: boolean;
}

export interface CandleDepth {
  /**
   * De-duplicated bars. Exact until a cap is hit; after that, the stored ones
   * plus every later arrival whose time was not stored, so a repeat of such a
   * time counts again. Then it is an upper bound, shown as `~N`.
   */
  bars: number;
  earliestMs: number | null;
  latestMs: number | null;
  flags: CandleFlagsSeen;
  /** SNAPSHOT_END seen and no SNIP: the history arrived whole. */
  complete: boolean;
  /** A cap was hit, so `bars` is approximate. The earliest and latest stay exact. */
  capped: boolean;
}

/** The three fields of a Candle event that the depth reads. */
export interface CandleLike {
  readonly eventFlags?: unknown;
  readonly time?: unknown;
  readonly close?: unknown;
}

/**
 * A count of stored bar times shared by several accumulators. A server that
 * reads `fromTime` as milliseconds dumps all its history for every
 * subscription, and one cap per subscription still lets a hundred of them
 * exhaust the heap before a report is written.
 */
export class BarTimeBudget {
  private used = 0;

  constructor(readonly max: number) {}

  /** Takes one slot; false once all `max` are taken. */
  take(): boolean {
    if (this.used >= this.max) return false;
    this.used += 1;
    return true;
  }
}

/**
 * Folds Candle events into a depth. It reads `eventFlags` from every event
 * first, so a snapshot's begin, end and snip are recorded even from a removed
 * event (an empty snapshot is one event with BEGIN, END and REMOVE set). Then
 * it skips REMOVE_EVENT events and events without a numeric `close` or `time`.
 * Bars are de-duplicated by time. The first `maxBars` distinct times are
 * stored, as far as the shared `budget` (when given) has slots; later ones are
 * only counted. A counted time is not remembered, so a repeat of one counts
 * again: once a cap is hit `bars` is an upper bound, and `capped` says so. The
 * earliest and latest stay exact and the flags are still read, so a cap never
 * hides SNAPSHOT_END.
 */
export class CandleAccumulator {
  private readonly times = new Set<number>();
  private overflow = 0;
  private seenFlags = 0;
  private earliest: number | null = null;
  private latest: number | null = null;

  constructor(
    private readonly maxBars: number,
    private readonly budget?: BarTimeBudget,
  ) {}

  add(event: CandleLike): void {
    const flags = isNum(event.eventFlags) ? Math.trunc(event.eventFlags) : 0;
    this.seenFlags |= flags;
    if ((flags & CANDLE_FLAG.REMOVE_EVENT) !== 0) return;
    if (!isNum(event.close) || !isNum(event.time)) return;

    const time = event.time;
    this.earliest =
      this.earliest === null ? time : Math.min(this.earliest, time);
    this.latest = this.latest === null ? time : Math.max(this.latest, time);
    if (this.times.has(time)) return;
    if (this.times.size < this.maxBars && (this.budget?.take() ?? true)) {
      this.times.add(time);
    } else {
      this.overflow += 1;
    }
  }

  depth(): CandleDepth {
    const seen = (bit: number): boolean => (this.seenFlags & bit) !== 0;
    const snapshotEnd = seen(CANDLE_FLAG.SNAPSHOT_END);
    const snapshotSnip = seen(CANDLE_FLAG.SNAPSHOT_SNIP);
    return {
      bars: this.times.size + this.overflow,
      earliestMs: this.earliest,
      latestMs: this.latest,
      flags: {
        txPending: seen(CANDLE_FLAG.TX_PENDING),
        removeEvent: seen(CANDLE_FLAG.REMOVE_EVENT),
        snapshotBegin: seen(CANDLE_FLAG.SNAPSHOT_BEGIN),
        snapshotEnd,
        snapshotSnip,
      },
      complete: snapshotEnd && !snapshotSnip,
      capped: this.overflow > 0,
    };
  }
}

export type FromTimeVerdict = 'seconds' | 'milliseconds-or-ignored' | 'unknown';

const DAY_S = 86_400;

/**
 * Reads the control row (daily bars from `requestedFromS`) to say how the
 * server took `fromTime`. Checked in this order:
 * 1. No bars: unknown.
 * 2. More bars than the window has days, or a first bar over 3 days early:
 *    the value was read as milliseconds or ignored, and the server sent all the
 *    history it has. That evidence only grows as bars arrive, and a dump of all
 *    history ends in SNIP or outlasts the window, so it needs no `complete`.
 * 3. Seconds only for a complete history whose first bar is within a day of
 *    the start. An incomplete one, or a first bar one to three days early with
 *    few bars, is unknown.
 */
export function fromTimeVerdict(
  control: CandleDepth | null,
  requestedFromS: number,
  nowS: number,
): FromTimeVerdict {
  if (control === null || control.bars === 0 || control.earliestMs === null) {
    return 'unknown';
  }
  const windowDays = Math.max(0, Math.ceil((nowS - requestedFromS) / DAY_S));
  const earliestS = control.earliestMs / 1000;
  if (control.bars > windowDays + 2 || earliestS < requestedFromS - 3 * DAY_S) {
    return 'milliseconds-or-ignored';
  }
  if (!control.complete) return 'unknown';
  return earliestS >= requestedFromS - DAY_S ? 'seconds' : 'unknown';
}

/**
 * True when the earliest bar sits within 4 calendar days of the requested
 * start, for every period. A weekend, a holiday or a start outside a session
 * pushes the first real bar days past the start of any series, 1-minute ones
 * included, so a smaller margin would read "the server set the limit" for
 * what the request set. The depth then reads "at least".
 */
export function atRequestedStart(
  depth: CandleDepth,
  requestedFromS: number,
): boolean {
  if (depth.earliestMs === null) return false;
  return Math.abs(depth.earliestMs / 1000 - requestedFromS) <= 4 * DAY_S;
}

/**
 * Days from the requested start to the first bar, to one decimal: positive when
 * the first bar is later. The 4-day tolerance of `atRequestedStart` can hide a
 * server cap that sits near the request, so the report shows the gap, and a
 * weekend (a day or two) reads differently from a cap. Null with no bars.
 */
export function startGapDays(
  depth: CandleDepth,
  requestedFromS: number,
): number | null {
  if (depth.earliestMs === null) return null;
  const days = (depth.earliestMs / 1000 - requestedFromS) / DAY_S;
  // `+ 0` turns the -0 of a first bar a few minutes early into a plain 0.
  return Math.round(days * 10) / 10 + 0;
}

/**
 * The period of a candle symbol in a form both `{=d}` and `{=1d}` share, so an
 * echoed event symbol can be matched to the request that made it: the count 1
 * is dropped and the unit lowercased.
 */
export function normalizeCandleSymbol(symbol: string): string {
  const match = /^(.*)\{=(\d*)([A-Za-z]+)((?:,[^}]*)?)\}$/.exec(symbol);
  if (!match) return symbol;
  const [, base = '', count = '', unit = '', attributes = ''] = match;
  const shown = count === '1' ? '' : count;
  return `${base}{=${shown}${unit.toLowerCase()}${attributes}}`;
}

export interface CandleRequest {
  /** Which row of the spec's candle table asked for it. */
  row: number;
  /** The symbol the row is about (`TRIN`), whichever form was subscribed. */
  logical: string;
  /** The form subscribed, without the period (`$TRIN`, `TRIN.X`). */
  name: string;
  symbol: string;
  period: string;
  /** Start of the history, Unix epoch seconds, a whole number. */
  fromS: number;
  /** The `SPY{=d}` row that `fromTimeVerdict` reads. */
  control: boolean;
}

/** Most Candle subscriptions tastytrade allows at once (docs). */
export const MAX_CANDLE_SUBSCRIPTIONS = 100;

type CandleSubject =
  | { kind: 'equity'; name: string }
  | { kind: 'index'; name: string }
  | { kind: 'every-form'; name: string };

const YEAR_S = 365.25 * DAY_S;
const equitySubject = (name: string): CandleSubject => ({
  kind: 'equity',
  name,
});
const indexSubject = (name: string): CandleSubject => ({ kind: 'index', name });
const everyFormSubject = (name: string): CandleSubject => ({
  kind: 'every-form',
  name,
});

/** The spec's candle table, one entry a row. */
const CANDLE_ROWS: ReadonlyArray<{
  control?: true;
  subjects: readonly CandleSubject[];
  periods: readonly string[];
  backS: number;
}> = [
  {
    control: true,
    subjects: [equitySubject('SPY')],
    periods: ['d'],
    backS: 10 * DAY_S,
  },
  {
    subjects: [indexSubject('SPX'), equitySubject('SPY')],
    periods: ['1m'],
    backS: 400 * DAY_S,
  },
  { subjects: [indexSubject('SPX')], periods: ['5m'], backS: 400 * DAY_S },
  { subjects: [indexSubject('NDX')], periods: ['1m'], backS: 400 * DAY_S },
  { subjects: [equitySubject('AAPL')], periods: ['1m'], backS: 30 * DAY_S },
  {
    subjects: [indexSubject('SPX'), indexSubject('VIX')],
    periods: ['d', '1d'],
    backS: 20 * YEAR_S,
  },
  { subjects: [indexSubject('VIX3M')], periods: ['d'], backS: 20 * YEAR_S },
  {
    subjects: ['VIX', 'VIX1D', 'VIX9D', 'VVIX'].map(indexSubject),
    periods: ['5m'],
    backS: 400 * DAY_S,
  },
  {
    subjects: [
      'TICK',
      'ADD',
      'VOLD',
      'TRIN',
      'ADVN',
      'DECN',
      'UVOL',
      'DVOL',
    ].map(everyFormSubject),
    periods: ['1m'],
    backS: 30 * DAY_S,
  },
];

/**
 * The Pass B subscriptions. An index subject uses the names that delivered in
 * Pass A; when none did, every name tried (bare, `$`-prefixed, and the streamer
 * symbols discovery returned). An every-form subject always uses every name
 * tried. Every row is requested whether or not it delivered in Pass A. Rows
 * past the 100-subscription cap are dropped and counted.
 */
export function buildCandleRequests(input: {
  nowS: number;
  deliveredNames: ReadonlySet<string>;
  /** Names tried per logical symbol; a symbol absent here tried bare and `$`. */
  namesTried: Readonly<Record<string, readonly string[]>>;
}): { requests: CandleRequest[]; droppedForCap: number } {
  const triedFor = (name: string): readonly string[] =>
    Object.hasOwn(input.namesTried, name)
      ? (input.namesTried[name] ?? candidateForms(name))
      : candidateForms(name);

  const namesFor = (subject: CandleSubject): readonly string[] => {
    if (subject.kind === 'equity') return [subject.name];
    const tried = triedFor(subject.name);
    if (subject.kind === 'every-form') return tried;
    const delivered = tried.filter((name) => input.deliveredNames.has(name));
    return delivered.length > 0 ? delivered : tried;
  };

  const requests: CandleRequest[] = [];
  const seen = new Set<string>();
  let droppedForCap = 0;
  CANDLE_ROWS.forEach((row, rowIndex) => {
    const fromS = Math.round(input.nowS - row.backS);
    for (const subject of row.subjects) {
      for (const name of namesFor(subject)) {
        for (const period of row.periods) {
          const symbol = `${name}{=${period}}`;
          if (seen.has(symbol)) continue;
          seen.add(symbol);
          if (requests.length >= MAX_CANDLE_SUBSCRIPTIONS) {
            droppedForCap += 1;
            continue;
          }
          requests.push({
            row: rowIndex,
            logical: subject.name,
            name,
            symbol,
            period,
            fromS,
            control: row.control === true,
          });
        }
      }
    }
  });
  return { requests, droppedForCap };
}

// ── Time and field names ──────────────────────────────────────────────────────

const etFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

/** An instant's New York calendar date (`YYYY-MM-DD`) and wall-clock time. */
export function etDateTime(ms: number): {
  date: string;
  hour: number;
  minute: number;
} {
  const parts = etFormat.formatToParts(new Date(ms));
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '';
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    hour: Number.parseInt(part('hour'), 10),
    minute: Number.parseInt(part('minute'), 10),
  };
}

const MAX_FIELD_DEPTH = 6;

/**
 * What discovery says a name is: an `index`, a `not-index` (a match says
 * `is-index` false, as the equities endpoint does for the stock TRIN, so its
 * prices are a stock's), or a `conflict` where two readings disagree.
 */
export type IndexKind = 'index' | 'not-index' | 'conflict';

/** Combines two readings of one name; unknown (null) yields to anything. */
export function mergeIndexKinds(
  a: IndexKind | null,
  b: IndexKind | null,
): IndexKind | null {
  if (a === null) return b;
  if (b === null) return a;
  return a === b ? a : 'conflict';
}

export interface SymbolMatches {
  /** Objects in the body whose `symbol` is the name. */
  matched: number;
  /**
   * Their distinct `streamer-symbol` and `underlying-streamer-symbol` values:
   * names to subscribe to. Only matches contribute, so a look-alike's names
   * never become the name's.
   */
  streamerSymbols: string[];
  /**
   * What each of those streamer symbols is, by its own listing: the `is-index`
   * of the item that listed it (merged when several items list it), null when
   * that item carried no flag. The form's reading below never reaches them: an
   * item for a different instrument (the `$TRIN` index next to the TRIN stock)
   * lists streamer symbols of its own.
   */
  streamerKinds: Record<string, IndexKind | null>;
  /**
   * What the `is-index` flags say, read from the objects whose `symbol` is
   * exactly the form (the case does not matter, a `$` does): `$TRIN` the index
   * and TRIN the stock are different instruments. Null when none has a flag.
   */
  indexKind: IndexKind | null;
}

/** The discovery fields that name a DXLink symbol (the instruments search lists both). */
const STREAMER_KEYS = [
  'streamer-symbol',
  'underlying-streamer-symbol',
] as const;

const bareSymbol = (symbol: string): string =>
  symbol.toUpperCase().replace(/^\$/, '');

/**
 * What a symbol-discovery response says about one name: how many objects in it
 * have that `symbol` (with or without a `$` prefix, any case), the streamer
 * symbols they list, and whether they flag it an index. Search responses list
 * look-alikes (SPXL for SPX), so only an exact symbol match counts. The
 * `is-index` flag is stricter still: see `SymbolMatches.indexKind`.
 */
export function findSymbolMatches(body: unknown, name: string): SymbolMatches {
  const wanted = bareSymbol(name);
  const wantedForm = name.toUpperCase();
  const streamers = new Map<string, IndexKind | null>();
  let matched = 0;
  let indexKind: IndexKind | null = null;
  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_FIELD_DEPTH) return;
    if (Array.isArray(node)) {
      for (const element of node) walk(element, depth + 1);
      return;
    }
    if (!isRecord(node)) return;
    const symbol = node.symbol;
    if (typeof symbol === 'string' && bareSymbol(symbol) === wanted) {
      matched += 1;
      const flag = node['is-index'];
      let itemKind: IndexKind | null = null;
      if (typeof flag === 'boolean') itemKind = flag ? 'index' : 'not-index';
      for (const key of STREAMER_KEYS) {
        const streamer = node[key];
        if (typeof streamer === 'string' && streamer !== '') {
          streamers.set(
            streamer,
            mergeIndexKinds(streamers.get(streamer) ?? null, itemKind),
          );
        }
      }
      if (symbol.toUpperCase() === wantedForm) {
        indexKind = mergeIndexKinds(indexKind, itemKind);
      }
    }
    for (const child of Object.values(node)) walk(child, depth + 1);
  };
  walk(body, 0);
  return {
    matched,
    streamerSymbols: [...streamers.keys()],
    streamerKinds: Object.fromEntries(streamers),
    indexKind,
  };
}

/** What the discovery endpoints together said about one name form. */
export interface FormDiscovery {
  /** Per body, in the order given: how many objects named the form. */
  matched: number[];
  /** Every distinct streamer symbol the matches listed. */
  streamerSymbols: string[];
  /** What each streamer symbol is, merged across the bodies: see `SymbolMatches`. */
  streamerKinds: Record<string, IndexKind | null>;
  /**
   * The `is-index` readings of all the bodies, merged: an exact match on the
   * equities endpoint that says false, next to another that says true, is a
   * `conflict`, not an index.
   */
  indexKind: IndexKind | null;
}

/** Reads the bodies the discovery endpoints returned for one name form. */
export function summarizeDiscovery(
  form: string,
  bodies: readonly unknown[],
): FormDiscovery {
  const found = bodies.map((body) => findSymbolMatches(body, form));
  const streamerKinds = new Map<string, IndexKind | null>();
  for (const f of found) {
    for (const [symbol, kind] of Object.entries(f.streamerKinds)) {
      streamerKinds.set(
        symbol,
        mergeIndexKinds(streamerKinds.get(symbol) ?? null, kind),
      );
    }
  }
  return {
    matched: found.map((f) => f.matched),
    streamerSymbols: [...streamerKinds.keys()],
    streamerKinds: Object.fromEntries(streamerKinds),
    indexKind: found.reduce<IndexKind | null>(
      (kind, f) => mergeIndexKinds(kind, f.indexKind),
      null,
    ),
  };
}

/** What symbol discovery said about one name form. */
export interface NameFlagRow {
  /** The form searched for: bare or `$`-prefixed. */
  form: string;
  /** What each streamer symbol its matches listed is, by its own listing. */
  streamerKinds: Readonly<Record<string, IndexKind | null>>;
  /** What the form's own exact matches said: null when none had a flag. */
  indexKind: IndexKind | null;
}

/**
 * What discovery says about each name the probe subscribes to. A searched form
 * is read from its own row alone, so the stock TRIN is not made an index by
 * the `$TRIN` index that its search also listed. A streamer symbol that is not
 * a form with a flag takes the merged reading of the items that listed it,
 * each item's own `is-index` and never its row's: the row of the stock TRIN
 * also lists the streamer symbols of the `$TRIN` index item, and the index must
 * not inherit the stock's reading (disagreeing items give a `conflict`, a flag
 * beats unknown). The report marks a name that is not, or may not be, an index,
 * so a stock's prices are not read as the index's.
 */
export function nameIndexFlags(
  rows: readonly NameFlagRow[],
): Map<string, IndexKind | null> {
  const flags = new Map<string, IndexKind | null>();
  for (const row of rows) {
    flags.set(
      row.form,
      mergeIndexKinds(flags.get(row.form) ?? null, row.indexKind),
    );
  }
  const flaggedForms = new Set(
    [...flags].filter(([, kind]) => kind !== null).map(([name]) => name),
  );
  for (const row of rows) {
    for (const [name, kind] of Object.entries(row.streamerKinds)) {
      if (flaggedForms.has(name)) continue;
      flags.set(name, mergeIndexKinds(flags.get(name) ?? null, kind));
    }
  }
  return flags;
}

/**
 * The leaf field paths of a JSON value, split into those with a value in some
 * element and those that are only null or empty. Names only, never a value, so
 * a report can show which fields a response filled. Array elements merge under
 * `name[]`.
 */
export function filledFieldNames(value: unknown): {
  filled: string[];
  empty: string[];
} {
  const all = new Set<string>();
  const filled = new Set<string>();
  const walk = (node: unknown, path: string, depth: number): void => {
    if (Array.isArray(node) && depth < MAX_FIELD_DEPTH) {
      if (node.length === 0 && path !== '') all.add(path);
      for (const element of node) walk(element, `${path}[]`, depth + 1);
    } else if (isRecord(node) && depth < MAX_FIELD_DEPTH) {
      for (const [key, child] of Object.entries(node)) {
        walk(child, path === '' ? key : `${path}.${key}`, depth + 1);
      }
    } else if (path !== '') {
      all.add(path);
      if (node !== null && node !== undefined && node !== '') filled.add(path);
    }
  };
  walk(value, '', 0);
  return {
    filled: [...filled].sort(),
    empty: [...all].filter((path) => !filled.has(path)).sort(),
  };
}

// ── REST stop rules ───────────────────────────────────────────────────────────

const MAX_CONSECUTIVE_TIMEOUTS = 5;

/**
 * When the REST phase should stop making calls. The probe runs once, with no
 * chance to fix it mid-run, so two things end calls that cannot help: a 401 on
 * a call that sent the token (every later one would be refused the same way),
 * and 5 timeouts in a row (the API is not answering).
 */
export class RestStopRules {
  private authRejected = false;
  private timeoutRun = 0;

  /** Why the next call should be skipped, or null to make it. */
  skipReason(auth: boolean): string | null {
    if (this.timeoutRun >= MAX_CONSECUTIVE_TIMEOUTS) {
      return `skipped: ${MAX_CONSECUTIVE_TIMEOUTS} calls in a row timed out`;
    }
    if (auth && this.authRejected) {
      return 'skipped: an earlier authenticated call returned 401';
    }
    return null;
  }

  /** Records one finished call. A timeout is a call that never answered. */
  record(call: {
    auth: boolean;
    status: number | null;
    timedOut: boolean;
  }): void {
    this.timeoutRun = call.timedOut ? this.timeoutRun + 1 : 0;
    if (call.auth && call.status === 401) this.authRejected = true;
  }
}

// ── Redaction ─────────────────────────────────────────────────────────────────

const OCC_NAME = /(?<![A-Za-z0-9])[A-Z][A-Z0-9]{0,5} {0,5}\d{6}[CP]\d{8}/g;
const STREAMER_NAME =
  /(?<![A-Za-z0-9])\.[A-Z][A-Z0-9]{0,5}\d{6}[CP]\d+(?:\.\d+)?/g;

/**
 * Masks option contract names, OCC (`SPXW  261224C06000000`) and streamer
 * (`.SPXW261224C6000`), as `[option]`. A contract the probe picked must not
 * reach a printed line or report.json (owner decision 3), and text from the
 * server, an error message for one, could echo it.
 */
export function maskOptionSymbols(text: string): string {
  return text.replace(STREAMER_NAME, '[option]').replace(OCC_NAME, '[option]');
}

const MASK = '[redacted]';
const MIN_SECRET_LENGTH = 8;
const BEARER = /\bBearer\s+[\w.~+/=-]+/gi;
const JSON_SECRET =
  /("(?:token|access_token|refresh_token|client_secret|userId)"\s*:\s*)(?:"(?:[^"\\]|\\.)*"|[^,}\]\s]+)/g;

/**
 * Masks secrets in text that will be printed or saved: each secret value of 8
 * or more characters (also in its JSON-escaped form), `Bearer …` tokens, and
 * the JSON values of `token`, `access_token`, `refresh_token`, `client_secret`
 * and `userId`. It only replaces, never truncates, so it is safe on a whole
 * saved response, and masking its own output changes nothing.
 */
export function redactSecrets(
  text: string,
  secretValues: ReadonlyArray<string | null | undefined>,
): string {
  const secrets = [
    ...new Set(
      secretValues.filter(
        (value): value is string =>
          typeof value === 'string' && value.length >= MIN_SECRET_LENGTH,
      ),
    ),
  ].sort((a, b) => b.length - a.length);

  let out = text;
  for (const secret of secrets) {
    out = out.split(secret).join(MASK);
    const escaped = JSON.stringify(secret).slice(1, -1);
    if (escaped !== secret) out = out.split(escaped).join(MASK);
  }
  return out
    .replace(BEARER, `Bearer ${MASK}`)
    .replace(JSON_SECRET, `$1"${MASK}"`);
}
