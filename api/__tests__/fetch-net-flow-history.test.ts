// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mockRequest,
  mockResponse,
  cronHealthEvent,
  isCronHealthCall,
} from './helpers';
import { isTradingDay, tradingDaysBefore } from '../../src/data/marketHours.js';
import { etWallClockToUtcIso } from '../../src/utils/timezone.js';
import {
  NET_FLOW_SOURCES,
  netFlowLabelGrid,
  netFlowSessionStartIso,
} from '../_lib/net-flow-labels.js';
import type { NetFlowCheckFrom } from '../_lib/net-flow-labels.js';
import { SHADOW_NOTE } from '../_lib/net-flow-repair.js';
import type { StoredLabel, WsDayRead } from '../_lib/net-flow-repair.js';
import { TransientDbError } from '../_lib/transient-db-error.js';
import logger from '../_lib/logger.js';

const {
  mockSql,
  mockUwFetch,
  mockUwPrevious,
  mockCronGuard,
  mockReadWs,
  mockReadStored,
  mockWrite,
  sourceMap,
} = vi.hoisted(() => ({
  mockSql: vi.fn().mockResolvedValue([]),
  mockUwFetch: vi.fn(),
  mockUwPrevious: vi.fn(),
  mockCronGuard: vi.fn(),
  mockReadWs: vi.fn(),
  mockReadStored: vi.fn(),
  mockWrite: vi.fn(),
  // A test that wants a source with a start date sets `override`; null keeps
  // the real map.
  sourceMap: { override: null as Record<string, unknown> | null },
}));

vi.mock('../_lib/net-flow-labels.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../_lib/net-flow-labels.js')>();
  return {
    ...actual,
    get NET_FLOW_SOURCES() {
      return sourceMap.override ?? actual.NET_FLOW_SOURCES;
    },
  };
});

// `isRetryableDbError` is the real one: it is what the cron sorts a rejected
// write by (a save Neon did not answer, or one it rejected outright), so a
// stub would pin the cron to the test's own idea of the rule.
vi.mock('../_lib/db.js', async () => {
  const actual =
    await vi.importActual<typeof import('../_lib/db.js')>('../_lib/db.js');
  return {
    getDb: vi.fn(() => mockSql),
    withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
    isRetryableDbError: actual.isRetryableDbError,
  };
});

vi.mock('../_lib/net-flow-repair-store.js', () => ({
  readWsNetFlow: mockReadWs,
  readStoredLabels: mockReadStored,
  writeNetFlowRepair: mockWrite,
}));

vi.mock('../_lib/sentry.js', () => ({
  Sentry: {
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    setTag: vi.fn(),
  },
  metrics: {
    request: vi.fn(() => vi.fn()),
    uwRateLimit: vi.fn(),
  },
}));

vi.mock('../_lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../_lib/axiom.js', () => ({
  reportCronRun: vi.fn(),
}));

vi.mock('../_lib/api-helpers.js', async () => {
  const actual = await vi.importActual<typeof import('../_lib/api-helpers.js')>(
    '../_lib/api-helpers.js',
  );
  return {
    ...actual,
    cronGuard: mockCronGuard,
    cronJitter: vi.fn(async () => undefined),
    // A router: a path dated the current guard's `today` goes to
    // `mockUwFetch` (the history part's calls), any other date to
    // `mockUwPrevious` (the earlier-day re-checks' calls).
    uwFetch: (apiKey: string, path: string) => {
      const guard = mockCronGuard.mock.results.at(-1)?.value as
        { today: string } | undefined;
      return path.endsWith(`date=${guard?.today}`)
        ? mockUwFetch(apiKey, path)
        : mockUwPrevious(apiKey, path);
    },
    withRetry: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});

import handler from '../cron/fetch-net-flow-history.js';
import { Sentry } from '../_lib/sentry.js';

const GUARD = { apiKey: 'test-key', today: '2026-05-02' };

// The real map, read before any test swaps it.
const REAL_SOURCES = NET_FLOW_SOURCES;

/** Run with spx_flow's start set to `checkFrom` (the real map says `not_yet`). */
function setSpxCheckFrom(checkFrom: NetFlowCheckFrom): void {
  const spx = REAL_SOURCES.spx_flow;
  if (spx == null) throw new Error('test: the map has no spx_flow');
  sourceMap.override = { ...REAL_SOURCES, spx_flow: { ...spx, checkFrom } };
}

const makeTick = (tape_time: string) => ({
  date: '2026-05-02',
  tape_time,
  net_call_premium: '500',
  net_call_volume: 10,
  net_put_premium: '-200',
  net_put_volume: 5,
  call_volume: 30,
  call_volume_ask_side: 18,
  call_volume_bid_side: 12,
  put_volume: 15,
  put_volume_ask_side: 7,
  put_volume_bid_side: 8,
});

// ── The repair's harness ─────────────────────────────────────

// A healthy minute: one REST tick at 10:03 ET with makeTick's values, one
// websocket bucket with the same sums, and every label cut off after that
// minute stored with the same running total. Such a day is evaluated, does not
// trip and sends nothing.
const HEALTHY_MINUTE_ET = 10 * 60 + 3;
const HEALTHY_NCP = 50_000; // makeTick's net_call_premium '500', in cents
const HEALTHY_NPP = -20_000; // makeTick's net_put_premium '-200', in cents
const HEALTHY_CALL_VOL = 10;
const HEALTHY_PUT_VOL = 5;

// A Tuesday. Its three trading days before it, nearest first, are the looks:
// Monday 12-14 (look 1), Friday 12-11 (look 2) and Thursday 12-10 (look 3).
const TODAY = '2026-12-15';
const PREVIOUS = '2026-12-14'; // look 1
const LOOK2 = '2026-12-11';
const LOOK3 = '2026-12-10';
const LOOK_DATES = { 1: PREVIOUS, 2: LOOK2, 3: LOOK3 } as const;
const AFTER_CLOSE = new Date('2026-12-15T22:00:00Z'); // 16:00 CT
const BEFORE_CLOSE = new Date('2026-12-15T21:15:00Z'); // 15:15 CT

type Ticks = readonly Record<string, unknown>[];
type RestAnswer = Ticks | Error;
/** A check's day: today, or one of the three earlier days by its look. */
type Which = 'today' | 1 | 2 | 3;
type Source = 'spy_flow' | 'qqq_flow';
const SOURCES: readonly Source[] = ['spy_flow', 'qqq_flow'];
const LOOKS = [1, 2, 3] as const;
const WHICH: readonly Which[] = ['today', 1, 2, 3];
const TICKER_OF: Record<Source, string> = { spy_flow: 'SPY', qqq_flow: 'QQQ' };

interface RepairReport {
  date: string;
  outcome: string;
  look?: number;
  lastLook?: true;
  shadow?: true;
  restTicks: number;
  restDuplicates: number;
  restMisaligned: number;
  restMalformed: number;
  restFirst: string | null;
  restLast: string | null;
  restOtherDay: string | null;
  shortMinutes?: number;
  shortMinutesWithoutRest?: number;
  /** On a `rest_incomplete` check only: the short minutes REST has no flow for, and the first of them (ISO). */
  restMissingMinutes?: number;
  restFirstMissing?: string;
  /** Once check 6 lists a minute: how many, and the first of them (ISO). */
  unansweredMinutes?: number;
  firstUnanswered?: string;
  heldCorrection?: true;
  preOpenShortMinutes?: number;
  closeMinuteShort?: boolean;
  tripped?: boolean;
  wouldInsert?: number;
  wouldUpdate?: number;
  inserted?: number;
  updated?: number;
  largestNcp?: { label: string; cents: number } | null;
  largestNpp?: { label: string; cents: number } | null;
  changedWithoutShort?: boolean;
  error?: string;
}
interface RunJson {
  status: string;
  message?: string;
  tickers: number;
  repairStartMs: number;
  // `spx_flow` is checked in shadow until its start date (`shadow: true`), on
  // today and look 1 only. `previous` holds the earlier days actually checked,
  // look 1 first.
  netFlowRepair: Record<
    Source | 'spx_flow',
    { today: RepairReport; previous: RepairReport[] }
  >;
}

/** One source's report for `which`: today's, or the earlier day's by its look. */
function reportOf(
  json: RunJson,
  source: Source | 'spx_flow',
  which: Which,
): RepairReport {
  const entry = json.netFlowRepair[source];
  if (which === 'today') return entry.today;
  const report = entry.previous.find((r) => r.look === which);
  if (report == null) {
    throw new Error(`test: ${source} has no report for look ${which}`);
  }
  return report;
}

const restTick = (date: string, tapeTime: string) => ({
  ...makeTick(tapeTime),
  date,
});

// 99999999999999999999.00 is past Number.MAX_SAFE_INTEGER cents, so
// `summarizeRest` throws a RangeError on it. The history part reads it as the
// float 1e20 and stores it as before.
const unreadableTick = (date: string, tapeTime: string) => ({
  ...restTick(date, tapeTime),
  net_call_premium: '99999999999999999999.00',
});

/** 10:03 ET of a trading day, as a UTC ISO string. */
function healthyIso(date: string): string {
  const iso = etWallClockToUtcIso(date, HEALTHY_MINUTE_ET);
  if (iso == null) throw new Error(`test: not a date: ${date}`);
  return iso;
}

/** The `today` the current cronGuard stub answers with. */
function guardToday(): string {
  const guard = mockCronGuard.getMockImplementation()?.() as
    { today: string } | undefined;
  if (guard == null) throw new Error('test: no cronGuard stub is set');
  return guard.today;
}

/**
 * What the earlier days' REST fetches answer, by date then ticker. Today's
 * route is `mockUwFetch` (the history part's calls); every other date goes to
 * `mockUwPrevious`, which reads this table, because one mock cannot answer
 * three earlier dates with three different payloads.
 */
const earlierRest = new Map<string, (ticker: string) => RestAnswer>();

async function earlierRestAnswer(
  _apiKey: string,
  path: string,
): Promise<Ticks> {
  const date = /date=(\d{4}-\d{2}-\d{2})$/.exec(path)?.[1] ?? '';
  const ticker = /\/stock\/([A-Z]+)\//.exec(path)?.[1] ?? '';
  const answer = earlierRest.get(date)?.(ticker);
  if (answer == null)
    throw new Error(`test: no REST answer primed for ${path}`);
  if (answer instanceof Error) throw answer;
  return answer;
}

/** One answer for every ticker of `date`'s REST route. */
function primeRest(date: string, ticks: Ticks): void {
  if (date === guardToday()) mockUwFetch.mockResolvedValue(ticks);
  else earlierRest.set(date, () => ticks);
}

/** An answer for `date`'s route that depends on the ticker in the path. */
function answerByTicker(
  date: string,
  perTicker: Partial<Record<string, RestAnswer>>,
  fallback: Ticks,
): void {
  if (date === guardToday()) {
    mockUwFetch.mockImplementation(async (_apiKey: string, path: string) => {
      const ticker = /\/stock\/([A-Z]+)\//.exec(path)?.[1] ?? '';
      const answer = perTicker[ticker] ?? fallback;
      if (answer instanceof Error) throw answer;
      return answer;
    });
  } else {
    earlierRest.set(date, (ticker) => perTicker[ticker] ?? fallback);
  }
}

// What the two repair reads answer, by the window's start and by date.
const primedWs = new Map<string, WsDayRead>();
const primedStored = new Map<string, StoredLabel[]>();

/** The websocket read for `date`: one bucket on the healthy minute, no gaps. */
function healthyWs(date: string, ncp = HEALTHY_NCP): WsDayRead {
  return {
    buckets: [
      {
        startMs: Date.parse(healthyIso(date)),
        ncp,
        npp: HEALTHY_NPP,
        callVol: HEALTHY_CALL_VOL,
        putVol: HEALTHY_PUT_VOL,
      },
    ],
    gaps: [],
  };
}

/** Every label cut off after the healthy minute ends, stored as the websocket sums it. */
function healthyStored(date: string, ncp = HEALTHY_NCP): StoredLabel[] {
  const minuteEndMs = Date.parse(healthyIso(date)) + 60_000;
  return netFlowLabelGrid(date)
    .filter((g) => Date.parse(g.label) + g.cutoffS * 1000 > minuteEndMs)
    .map((g) => ({
      labelMs: Date.parse(g.label),
      ncp,
      npp: HEALTHY_NPP,
      netVolume: HEALTHY_CALL_VOL + HEALTHY_PUT_VOL,
    }));
}

async function primedWsRead(
  _tickers: readonly string[],
  startIso: string,
): Promise<WsDayRead> {
  const read = primedWs.get(startIso);
  if (read == null) throw new Error(`test: no websocket read for ${startIso}`);
  return read;
}

async function primedStoredRead(date: string): Promise<StoredLabel[]> {
  const labels = primedStored.get(date);
  if (labels == null) throw new Error(`test: no stored labels for ${date}`);
  return labels;
}

/** A trading `date` whose REST, websocket and stored answers all agree. */
function primeHealthyDay(date: string): void {
  primeRest(date, [restTick(date, healthyIso(date))]);
  primedWs.set(netFlowSessionStartIso(date), healthyWs(date));
  primedStored.set(date, healthyStored(date));
}

/**
 * A run on `today` at `now`, with today (when it trades) and the three trading
 * days before it all healthy. Returns those three, nearest first (looks 1 to 3).
 */
function setUpDay(today: string, now: Date): string[] {
  mockCronGuard.mockReturnValue({ apiKey: 'test-key', today });
  vi.setSystemTime(now);
  const looks = tradingDaysBefore(today, 3);
  if (isTradingDay(today)) primeHealthyDay(today);
  else primeRest(today, []);
  for (const date of looks) primeHealthyDay(date);
  return looks;
}

/** The websocket read of `tickers` ('SPY', 'SPX,SPXW') on `date` rejects with `err`. */
function failWsRead(tickers: string, date: string, err: unknown): void {
  const base = mockReadWs.getMockImplementation() ?? primedWsRead;
  mockReadWs.mockImplementation(
    async (list: readonly string[], startIso: string, endIso: string) => {
      if (
        list.join() === tickers &&
        startIso === netFlowSessionStartIso(date)
      ) {
        throw err;
      }
      return base(list, startIso, endIso);
    },
  );
}

/** The stored-label read of `source` on `date` rejects with `err`. */
function failStoredRead(source: string, date: string, err: unknown): void {
  const base = mockReadStored.getMockImplementation() ?? primedStoredRead;
  mockReadStored.mockImplementation(async (d: string, s: string) => {
    if (d === date && s === source) throw err;
    return base(d, s);
  });
}

const blip = () => new TransientDbError(new Error('fetch failed'));

/**
 * `source`'s check on `date` trips: a 32,000,000.00 net call premium in REST
 * and the websocket, and its first stored label 410,000.00 short of it, so the
 * decision is no inserts and one update. Returns that stored label, the row the
 * write must be given. Layers over whatever reads are already set.
 */
function primeTrip(source: Source, date: string): StoredLabel {
  const ticker = TICKER_OF[source];
  const big = { ...restTick(date, healthyIso(date)) };
  big.net_call_premium = '32000000.00';
  answerByTicker(date, { [ticker]: [big] }, [restTick(date, healthyIso(date))]);
  const baseWs = mockReadWs.getMockImplementation() ?? primedWsRead;
  mockReadWs.mockImplementation(
    async (list: readonly string[], startIso: string, endIso: string) =>
      list.join() === ticker && startIso === netFlowSessionStartIso(date)
        ? healthyWs(date, 3_200_000_000)
        : baseWs(list, startIso, endIso),
  );
  const stored = healthyStored(date, 3_200_000_000);
  const first = stored[0];
  if (first == null) throw new Error('test: no stored labels');
  stored[0] = {
    ...first,
    ncp: first.ncp == null ? 0 : first.ncp - 41_000_000,
  };
  const baseStored = mockReadStored.getMockImplementation() ?? primedStoredRead;
  mockReadStored.mockImplementation(async (d: string, s: string) =>
    d === date && s === source ? stored : baseStored(d, s),
  );
  return first;
}

// ── A whole session, minute by minute (checks 5 and 6) ──────

/** A Central wall-clock time of a December `date`, as epoch ms. */
const ct = (date: string, clock: string): number =>
  Date.parse(`${date}T${clock}-06:00`);
const ctIso = (date: string, clock: string): string =>
  new Date(ct(date, clock)).toISOString();

interface Sums {
  ncp: number;
  npp: number;
  callVol: number;
  putVol: number;
}
// A healthy minute (what `makeTick` carries, in cents), half of it, and none.
const FULL: Sums = {
  ncp: HEALTHY_NCP,
  npp: HEALTHY_NPP,
  callVol: HEALTHY_CALL_VOL,
  putVol: HEALTHY_PUT_VOL,
};
const HALF: Sums = { ncp: 25_000, npp: -10_000, callVol: 5, putVol: 2 };
const ZERO: Sums = { ncp: 0, npp: 0, callVol: 0, putVol: 0 };

/** What check 5 logs when it skips a check. */
const SKIP_MESSAGE =
  'fetch-net-flow-history: REST has no flow in a short minute; net-flow repair check skipped';

/** REST's tick for the minute starting at `ms`, carrying `sums`. */
const tickOf = (date: string, ms: number, sums: Sums) => ({
  ...restTick(date, new Date(ms).toISOString()),
  net_call_premium: (sums.ncp / 100).toFixed(2),
  net_put_premium: (sums.npp / 100).toFixed(2),
  net_call_volume: sums.callVol,
  net_put_volume: sums.putVol,
});

/** Every minute start from `firstClock` through `lastClock`. */
function minutesBetween(
  date: string,
  firstClock: string,
  lastClock: string,
): number[] {
  const minutes: number[] = [];
  for (let t = ct(date, firstClock); t <= ct(date, lastClock); t += 60_000) {
    minutes.push(t);
  }
  return minutes;
}

/** Every minute start from the 08:30 CT open through `lastClock`. */
const minutesTo = (date: string, lastClock: string): number[] =>
  minutesBetween(date, '08:30:00', lastClock);

/** The websocket's day: `FULL` every minute from the open through `closeClock`, and these silences. */
function sessionWs(
  date: string,
  closeClock: string,
  gaps: WsDayRead['gaps'] = [],
): WsDayRead {
  return {
    buckets: minutesTo(date, closeClock).map((startMs) => ({
      startMs,
      ...FULL,
    })),
    gaps,
  };
}

/** A 12 s silence inside the minute starting at `clock`. */
const gapIn = (date: string, clock: string) => ({
  startMs: ct(date, clock) + 20_000,
  endMs: ct(date, clock) + 32_000,
});

/**
 * What the rollup would have stored for `buckets`: each label holds every
 * bucket that starts before its cutoff, and a label with none has no row.
 */
function storedFrom(
  date: string,
  buckets: WsDayRead['buckets'],
): StoredLabel[] {
  return netFlowLabelGrid(date).flatMap((g) => {
    const cutoffMs = Date.parse(g.label) + g.cutoffS * 1000;
    const inside = buckets.filter((b) => b.startMs < cutoffMs);
    if (inside.length === 0) return [];
    return [
      {
        labelMs: Date.parse(g.label),
        ncp: inside.reduce((s, b) => s + b.ncp, 0),
        npp: inside.reduce((s, b) => s + b.npp, 0),
        netVolume: inside.reduce((s, b) => s + b.callVol + b.putVol, 0),
      },
    ];
  });
}

/** The websocket read of `tickers` on `date` answers `read`; every other read is as before. */
function setWs(tickers: string, date: string, read: WsDayRead): void {
  const base = mockReadWs.getMockImplementation() ?? primedWsRead;
  mockReadWs.mockImplementation(
    async (list: readonly string[], startIso: string, endIso: string) =>
      list.join() === tickers && startIso === netFlowSessionStartIso(date)
        ? read
        : base(list, startIso, endIso),
  );
}

/** The stored labels of `source` on `date` are `labels`; every other read is as before. */
function setStored(source: string, date: string, labels: StoredLabel[]): void {
  const base = mockReadStored.getMockImplementation() ?? primedStoredRead;
  mockReadStored.mockImplementation(async (d: string, s: string) =>
    d === date && s === source ? labels : base(d, s),
  );
}

/** `ticker`'s REST answer for `date` is `ticks`; every other ticker's stays the healthy minute. */
function setRest(ticker: string, date: string, ticks: Ticks): void {
  answerByTicker(date, { [ticker]: ticks }, [restTick(date, healthyIso(date))]);
}

async function runCron() {
  const res = mockResponse();
  await handler(
    mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    }),
    res,
  );
  return res;
}

/** The `captureMessage` calls that are not the cron wrapper's cron_health events. */
function repairAlerts() {
  return vi
    .mocked(Sentry.captureMessage)
    .mock.calls.filter((call) => !isCronHealthCall(call));
}

/**
 * The context `captureMessage` receives with a per-source alert. An earlier
 * day's carries its look as `repair_look`; today's has no such tag.
 */
function alertContext(
  kind: string,
  source: Source | 'spx_flow',
  which: Which,
  opts: { shadow?: boolean } = {},
) {
  return {
    level: kind === 'net_flow_repair_failed' ? 'error' : 'warning',
    tags: {
      component: 'rollups',
      alert: kind,
      source,
      repair_day: which === 'today' ? 'today' : 'previous',
      ...(which !== 'today' && { repair_look: String(which) }),
      ...(opts.shadow === true && { shadow: 'true' }),
    },
    fingerprint: ['net-flow-repair', kind, source],
  };
}

/**
 * What the alert of a check that is not a last look ends with, and what a last
 * look ends with. Written out here so a change to either sentence cannot pass
 * by changing the cron and this file together. Neither asks anyone to run
 * anything.
 */
const nextRun = (date: string) => `The next run re-checks ${date}.`;
const noLaterRun = (date: string) =>
  `This was the last re-check of ${date}; no later run looks at it.`;

interface LostSpec {
  source: Source | 'spx_flow';
  date: string;
  /** Defaults to `spx_flow`, a shadow check in every test that leaves its start date at `'not_yet'`. */
  shadow?: boolean;
  /** Defaults to `Neon unavailable`. */
  reason?: string;
}

/**
 * The one message per run for last looks the run could not make, as
 * `captureMessage` receives it: the text, then the context. `lost` is in plan
 * order; the `source` tag joins its sources with `,`, the text its items with
 * `, `. Unlike every other alert it is not per source and day, so its
 * fingerprint has no source and it has no look tag. A lost shadow check is
 * marked `(shadow)` in the text and gets its own closing sentence: it reads
 * and writes no `flow_data`, so "stay as their last check left them" does not
 * apply to it.
 */
function uncheckedAlert(lost: readonly LostSpec[]) {
  const isShadow = (l: LostSpec) => l.shadow ?? l.source === 'spx_flow';
  const items = lost
    .map((l) => {
      const name = isShadow(l) ? `${l.source} (shadow)` : l.source;
      return `${name} ${l.date} (${l.reason ?? 'Neon unavailable'})`;
    })
    .join(', ');
  const realDates = [
    ...new Set(lost.filter((l) => !isShadow(l)).map((l) => l.date)),
  ];
  const shadowed = lost.filter(isShadow).map((l) => l.source);
  const stays =
    realDates.length === 0
      ? ''
      : ` Labels of ${realDates.join(', ')} stay as their last check left them; no later run looks at them.`;
  const note =
    shadowed.length === 0
      ? ''
      : ` A shadow check reads and writes no flow_data, so for ${shadowed.join(', ')} only the report is missing.`;
  return [
    `net-flow repair: the last re-check did not run for ${items}.${stays}${note}`,
    {
      level: 'warning',
      tags: {
        component: 'rollups',
        alert: 'net_flow_repair_unchecked',
        source: lost.map((l) => l.source).join(','),
        repair_day: 'previous',
      },
      fingerprint: ['net-flow-repair', 'net_flow_repair_unchecked'],
    },
  ];
}

/** The run message's item for a last look that could not run. */
function notReChecked(
  source: Source | 'spx_flow',
  date: string,
  look: 1 | 2 | 3,
  reason = 'Neon unavailable',
): string {
  return `${source} ${date} look ${look}: not re-checked (${reason})`;
}

/**
 * The last looks of a run on 2026-12-15 after the close, in plan order: SPY and
 * QQQ look 3, then SPX look 1 (a shadow check).
 */
const LAST_LOOKS: readonly LostSpec[] = [
  { source: 'spy_flow', date: LOOK3 },
  { source: 'qqq_flow', date: LOOK3 },
  { source: 'spx_flow', date: PREVIOUS },
];

/** The run message's items for those three last looks, each lost for `reason`. */
function lostLastLookItems(reason = 'Neon unavailable'): string[] {
  return [
    notReChecked('spy_flow', LOOK3, 3, reason),
    notReChecked('qqq_flow', LOOK3, 3, reason),
    notReChecked('spx_flow', PREVIOUS, 1, reason),
  ];
}

describe('fetch-net-flow-history', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations, so reset the ones that tests set.
    mockUwFetch.mockReset();
    mockUwPrevious.mockReset();
    mockReadWs.mockReset();
    mockReadStored.mockReset();
    // The statement wrote nothing, unless a test says otherwise.
    mockWrite.mockReset();
    mockWrite.mockResolvedValue({ inserted: [], updated: [] });
    mockSql.mockReset();
    mockSql.mockResolvedValue([]);
    sourceMap.override = null;
    primedWs.clear();
    primedStored.clear();
    mockReadWs.mockImplementation(primedWsRead);
    mockReadStored.mockImplementation(primedStoredRead);
    process.env.CRON_SECRET = 'test-secret';
    // cronGuard is sync — return the guard directly (not a Promise).
    mockCronGuard.mockReturnValue(GUARD);
    // The guard's date is a Saturday: today is a silent holiday, and the three
    // trading days before it (Friday to Wednesday) are healthy, silent
    // re-checks. Their REST answers come from `earlierRest`.
    earlierRest.clear();
    mockUwPrevious.mockImplementation(earlierRestAnswer);
    for (const date of tradingDaysBefore(GUARD.today, 3)) primeHealthyDay(date);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fetches all tickers, filters to session, and inserts via UNNEST', async () => {
    // Each uwFetch call returns one in-session tick + one off-session tick
    // (02:00 UTC = 21:00 CT, dropped by isInSessionCT).
    mockUwFetch.mockResolvedValue([
      makeTick('2026-05-02T15:00:00.000Z'), // 10:00 CT, kept
      makeTick('2026-05-02T02:00:00.000Z'), // off hours, dropped
    ]);
    // UNNEST INSERT returns one row per kept tick.
    mockSql.mockResolvedValue([{ id: 1 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();

    await handler(req, res);

    expect(res._status).toBe(200);
    // withCronInstrumentation spreads metadata at the top level of the
    // response, not under a nested `metadata` key.
    expect(res._json).toMatchObject({
      status: 'success',
      tickers: expect.any(Number),
    });
    expect(mockUwFetch).toHaveBeenCalled();
    const firstCall = mockUwFetch.mock.calls[0]!;
    expect(firstCall[1]).toMatch(
      /^\/stock\/[A-Z]+\/net-prem-ticks\?date=2026-05-02$/,
    );
    const insertCalls = mockSql.mock.calls.length;
    expect(insertCalls).toBeGreaterThan(0);
  });

  it('reports empty fetches without throwing when UW returns no rows', async () => {
    mockUwFetch.mockResolvedValue([]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();

    await handler(req, res);

    expect(res._status).toBe(200);
    const json = res._json as Record<string, number>;
    expect(json.totalStored).toBe(0);
    expect(json.totalFetched).toBe(0);
    expect(json.emptyTickers).toBeGreaterThan(0);
  });

  it('continues across tickers when a single fetch fails', async () => {
    mockUwFetch
      .mockRejectedValueOnce(new Error('UW API 502: bad gateway'))
      .mockResolvedValue([makeTick('2026-05-02T15:00:00.000Z')]);
    mockSql.mockResolvedValue([{ id: 1 }]);

    const req = mockRequest({
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    });
    const res = mockResponse();

    await handler(req, res);

    expect(res._status).toBe(200);
    // The run carries on across the remaining tickers (a zero-stored row for
    // the failed one, never a throw), but one failed ticker of many is a
    // partial run, not a success (this assertion used to pin 'success').
    const json = res._json as {
      status: string;
      message: string;
      tickers: number;
      totalStored: number;
    };
    expect(json.status).toBe('partial');
    expect(json.message).toBe(`1 of ${json.tickers} tickers failed`);
    expect(json.totalStored).toBe(json.tickers - 1);
    // The swallowed UW failure is now visible in Sentry.
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: expect.objectContaining({ cron: 'fetch-net-flow-history' }),
      }),
    );
  });

  it('reports status error when every ticker fails, with one Sentry capture per ticker', async () => {
    mockUwFetch.mockRejectedValue(new Error('UW API 503: down'));

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    const json = res._json as {
      status: string;
      message: string;
      tickers: number;
      totalFetched: number;
      totalStored: number;
      emptyTickers: number;
    };
    expect(res._status).toBe(200);
    expect(json.status).toBe('error');
    expect(json.message).toBe(
      `${json.tickers} of ${json.tickers} tickers failed`,
    );
    expect(json).toMatchObject({
      totalFetched: 0,
      totalStored: 0,
      emptyTickers: json.tickers,
    });
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledTimes(
      json.tickers,
    );
    expect(mockSql).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'Cron fetch-net-flow-history returned status error',
      cronHealthEvent('fetch-net-flow-history', 'cron-status-error'),
    );
  });

  it('reports success, with no failed-ticker message, when every ticker answers', async () => {
    mockUwFetch.mockResolvedValue([makeTick('2026-05-02T15:00:00.000Z')]);
    mockSql.mockResolvedValue([{ id: 1 }]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._json).toMatchObject({ status: 'success' });
    expect(res._json).not.toHaveProperty('message');
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  // ── A tick whose tape_time cannot be read ──────────────────

  /** The INSERT stub answers one row per unnested timestamp. */
  function answerOneRowPerTimestamp() {
    mockSql.mockImplementation(
      async (_strings: unknown, _ticker: unknown, _src: unknown, ts: unknown) =>
        (ts as string[]).map((_, id) => ({ id })),
    );
  }

  it('drops one tick with an unparseable tape_time and keeps the rest of the run', async () => {
    mockUwFetch.mockResolvedValue([
      makeTick('2026-05-02T15:00:00.000Z'),
      { ...makeTick('x'), tape_time: 'garbage' },
    ]);
    answerOneRowPerTimestamp();

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    const json = res._json as {
      status: string;
      tickers: number;
      totalFetched: number;
      totalStored: number;
    };
    // Without the drop, the bad tick made the formatter throw RangeError and
    // the whole run answered 500, losing every ticker's rows for the day.
    expect(res._status).toBe(200);
    expect(json.status).toBe('success');
    expect(json.totalFetched).toBe(2 * json.tickers);
    expect(json.totalStored).toBe(json.tickers);
    expect(mockSql).toHaveBeenCalledTimes(json.tickers);
    for (const call of mockSql.mock.calls) {
      expect(call[3]).toEqual(['2026-05-02T15:00:00.000Z']);
    }
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('drops a missing or null tape_time the same way', async () => {
    // `new Date(null)` is the epoch, a valid Date, so a null has to be
    // counted as unreadable on its own, not left to the NaN check.
    mockUwFetch.mockResolvedValue([
      makeTick('2026-05-02T15:00:00.000Z'),
      { ...makeTick('x'), tape_time: undefined },
      { ...makeTick('z'), tape_time: null },
    ]);
    answerOneRowPerTimestamp();

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({ status: 'success' });
    for (const call of mockSql.mock.calls) {
      expect(call[3]).toEqual(['2026-05-02T15:00:00.000Z']);
    }
  });

  it('reports partial and raises one grouped Sentry warning when every fetched tick has an unparseable tape_time', async () => {
    mockUwFetch.mockResolvedValue([
      { ...makeTick('x'), tape_time: 'garbage' },
      { ...makeTick('y'), tape_time: undefined },
      { ...makeTick('z'), tape_time: null },
    ]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    const json = res._json as { tickers: number };
    // A UW format change that unreads every tick on every run: partial, not a
    // clean zero-row success, with one fixed-fingerprint warning. A payload
    // that sends `tape_time: null` on every tick is the same change.
    expect(res._status).toBe(200);
    expect(res._json).toMatchObject({
      status: 'partial',
      message: 'every UW tick had an unparseable tape_time',
      totalFetched: 3 * json.tickers,
      totalStored: 0,
    });
    expect(mockSql).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
    expect(Sentry.captureMessage).toHaveBeenCalledWith(
      'fetch-net-flow-history: every UW tick had an unparseable tape_time',
      {
        level: 'warning',
        fingerprint: ['fetch-net-flow-history-all-ticks-malformed'],
        extra: { fetched: 3 * json.tickers, malformed: 3 * json.tickers },
      },
    );
  });

  it('keeps the failed-ticker message and status, and still raises the warning, when one ticker fails and every other tick is unparseable', async () => {
    mockUwFetch
      .mockRejectedValueOnce(new Error('UW API 502: bad gateway'))
      .mockResolvedValue([{ ...makeTick('x'), tape_time: 'garbage' }]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    const json = res._json as { tickers: number };
    expect(res._json).toMatchObject({
      status: 'partial',
      message: `1 of ${json.tickers} tickers failed`,
      totalFetched: json.tickers - 1,
    });
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1);
  });

  it('does not call a run with no ticks at all malformed', async () => {
    mockUwFetch.mockResolvedValue([]);

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._json).toMatchObject({ status: 'success', totalFetched: 0 });
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  });

  // ── Optional UW fields ─────────────────────────────────────

  it('stores 0 for the volume and premium fields UW leaves out or sends unparseable', async () => {
    // The first tick carries only tape_time (UW's volume fields are optional);
    // the second has unparseable premiums and every volume field.
    mockUwFetch.mockResolvedValue([
      { tape_time: '2026-05-02T15:00:00.000Z' } as never,
      {
        ...makeTick('2026-05-02T15:01:00.000Z'),
        net_call_premium: 'n/a',
        net_put_premium: '',
      },
    ]);
    answerOneRowPerTimestamp();

    const res = mockResponse();
    await handler(
      mockRequest({
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      }),
      res,
    );

    expect(res._json).toMatchObject({ status: 'success' });
    const call = mockSql.mock.calls[0]!;
    // [strings, ticker, source, ts, ncp, ncv, npp, npv, cv, cva, cvb, pv, pva, pvb]
    expect(call[2]).toBe('rest');
    expect(call[3]).toEqual([
      '2026-05-02T15:00:00.000Z',
      '2026-05-02T15:01:00.000Z',
    ]);
    expect(call.slice(4)).toEqual([
      [0, 0], // net_call_prem
      [0, 10], // net_call_vol
      [0, 0], // net_put_prem
      [0, 5], // net_put_vol
      [0, 30], // call_volume
      [0, 18], // call_volume_ask_side
      [0, 12], // call_volume_bid_side
      [0, 15], // put_volume
      [0, 7], // put_volume_ask_side
      [0, 8], // put_volume_bid_side
    ]);
  });

  // ── The CT session window, with the formatter stubbed ──────

  it.each([
    [
      'no hour part',
      [{ type: 'minute', value: '30' }] as Intl.DateTimeFormatPart[],
    ],
    [
      'no minute part (10:xx would otherwise read as in session)',
      [{ type: 'hour', value: '10' }] as Intl.DateTimeFormatPart[],
    ],
    ['no parts at all', [] as Intl.DateTimeFormatPart[]],
    [
      'an hour of 24 (a midnight a formatter may print as 24:30)',
      [
        { type: 'hour', value: '24' },
        { type: 'literal', value: ':' },
        { type: 'minute', value: '30' },
      ] as Intl.DateTimeFormatPart[],
    ],
  ])('drops a tick whose formatted CT time has %s', async (_label, parts) => {
    // Stub only the formatter `isInSessionCT` builds: Central time with no
    // weekday and no zone name. The repair's grid and its alert text use
    // others (the ET offset formatters, and `ctFormatter`, which asks for a
    // weekday), and a stub over all of them would break those.
    const original = Intl.DateTimeFormat.prototype.formatToParts;
    const formatSpy = vi
      .spyOn(Intl.DateTimeFormat.prototype, 'formatToParts')
      .mockImplementation(function (
        this: Intl.DateTimeFormat,
        date?: Date | number,
      ) {
        const options = this.resolvedOptions();
        return options.timeZone === 'America/Chicago' &&
          options.timeZoneName === undefined &&
          options.weekday === undefined
          ? parts
          : original.call(this, date);
      });
    try {
      mockUwFetch.mockResolvedValue([makeTick('2026-05-02T15:00:00.000Z')]);
      answerOneRowPerTimestamp();

      const res = mockResponse();
      await handler(
        mockRequest({
          method: 'GET',
          headers: { authorization: 'Bearer test-secret' },
        }),
        res,
      );

      expect(formatSpy).toHaveBeenCalled();
      expect(res._status).toBe(200);
      // Every tick was read as out of session: nothing reaches the INSERT.
      // Out-of-session is not malformed, so no warning either.
      expect(res._json).toMatchObject({
        status: 'success',
        totalStored: 0,
      });
      expect(
        (res._json as { totalFetched: number }).totalFetched,
      ).toBeGreaterThan(0);
      expect(mockSql).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    } finally {
      formatSpy.mockRestore();
    }
  });

  // ── The net-flow repair ────────────────────────────────────

  describe('net-flow repair', () => {
    it('evaluates every source on today and on each earlier day it checks, and records it in the metadata', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(res._status).toBe(200);
      expect(json.status).toBe('success');
      expect(json).not.toHaveProperty('message');
      // The report holds every source the net-flow map names, not a
      // hard-coded set; spx_flow's reports are the shadow tests'.
      expect(Object.keys(json.netFlowRepair).sort()).toEqual(
        Object.keys(NET_FLOW_SOURCES).sort(),
      );
      for (const source of SOURCES) {
        // The earlier days, look 1 first, each with its look.
        expect(json.netFlowRepair[source].previous.map((r) => r.look)).toEqual([
          1, 2, 3,
        ]);
        for (const which of WHICH) {
          const date = which === 'today' ? TODAY : LOOK_DATES[which];
          expect(reportOf(json, source, which)).toMatchObject({
            date,
            outcome: 'evaluated',
            restTicks: 1,
            restDuplicates: 0,
            restMisaligned: 0,
            restMalformed: 0,
            restOtherDay: null,
            shortMinutes: 0,
            shortMinutesWithoutRest: 0,
            preOpenShortMinutes: 0,
            closeMinuteShort: false,
            tripped: false,
            wouldInsert: 0,
            wouldUpdate: 0,
            // A real check records what its write did; here it had none to do.
            inserted: 0,
            updated: 0,
            largestNcp: null,
            largestNpp: null,
            changedWithoutShort: false,
          });
          expect(mockReadStored).toHaveBeenCalledWith(date, source);
        }
        // Today has no look; an earlier day has no `lastLook` unless it is one.
        expect(json.netFlowRepair[source].today).not.toHaveProperty('look');
      }
      expect(mockWrite).not.toHaveBeenCalled();
      expect(mockReadStored).toHaveBeenCalledTimes(
        SOURCES.length * WHICH.length,
      );
      expect(json.netFlowRepair.spy_flow.today.restFirst).toBe(
        healthyIso(TODAY),
      );
      expect(reportOf(json, 'qqq_flow', 3).restLast).toBe(healthyIso(LOOK3));
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('marks a last look only on a real look 3 and a shadow look 1, on a run after the close', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      const flagged: string[] = [];
      for (const source of [...SOURCES, 'spx_flow'] as const) {
        const { today, previous } = json.netFlowRepair[source];
        for (const report of [today, ...previous]) {
          if (report.lastLook === true)
            flagged.push(`${source} ${report.date}`);
        }
      }
      expect(flagged).toEqual([
        `spy_flow ${LOOK3}`,
        `qqq_flow ${LOOK3}`,
        `spx_flow ${PREVIOUS}`,
      ]);
    });

    it('reads each ticker over the window its day needs', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      await runCron();

      // ET midnight (EST) to the end of the minute holding the 16:00 ET
      // close label's cutoff (16:01:30). SPX is a shadow source: today and
      // look 1 only.
      for (const [tickers, date] of [
        [['SPY'], TODAY],
        [['QQQ'], TODAY],
        [['SPX', 'SPXW'], TODAY],
        [['SPY'], PREVIOUS],
        [['QQQ'], PREVIOUS],
        [['SPX', 'SPXW'], PREVIOUS],
        [['SPY'], LOOK2],
        [['QQQ'], LOOK2],
        [['SPY'], LOOK3],
        [['QQQ'], LOOK3],
      ] as const) {
        expect(mockReadWs).toHaveBeenCalledWith(
          tickers,
          `${date}T05:00:00.000Z`,
          `${date}T21:02:00.000Z`,
        );
      }
      expect(mockReadWs).toHaveBeenCalledTimes(10);
    });

    it('checks the last looks first, then the other earlier days oldest first, then today, and fetches each earlier day once per source', async () => {
      // Monday 2026-12-28, after the close. Friday 12-25 is a holiday, so the
      // three trading days before it are 12-24, 12-23 and 12-22.
      const MONDAY = '2026-12-28';
      const L1 = '2026-12-24';
      const L2 = '2026-12-23';
      const L3 = '2026-12-22';
      setUpDay(MONDAY, new Date('2026-12-28T22:00:00Z'));

      const res = await runCron();
      const json = res._json as RunJson;

      // SPY and QQQ fetch all three earlier days, SPX (a shadow source) look 1.
      const fetched = mockUwPrevious.mock.calls.map(([, path]) => path).sort();
      expect(fetched).toEqual(
        [
          ...[L1, L2, L3].map((d) => `/stock/SPY/net-prem-ticks?date=${d}`),
          ...[L1, L2, L3].map((d) => `/stock/QQQ/net-prem-ticks?date=${d}`),
          `/stock/SPX/net-prem-ticks?date=${L1}`,
        ].sort(),
      );
      // The reads go SPY, QQQ look 3; SPX look 1; SPY, QQQ look 2; SPY, QQQ look
      // 1; then today's three.
      expect(
        mockReadWs.mock.calls.map(([tickers, startIso]) => [tickers, startIso]),
      ).toEqual([
        [['SPY'], netFlowSessionStartIso(L3)],
        [['QQQ'], netFlowSessionStartIso(L3)],
        [['SPX', 'SPXW'], netFlowSessionStartIso(L1)],
        [['SPY'], netFlowSessionStartIso(L2)],
        [['QQQ'], netFlowSessionStartIso(L2)],
        [['SPY'], netFlowSessionStartIso(L1)],
        [['QQQ'], netFlowSessionStartIso(L1)],
        [['SPY'], netFlowSessionStartIso(MONDAY)],
        [['QQQ'], netFlowSessionStartIso(MONDAY)],
        [['SPX', 'SPXW'], netFlowSessionStartIso(MONDAY)],
      ]);
      // spx_flow's shadow checks read no stored labels.
      expect(mockReadStored.mock.calls).toEqual([
        [L3, 'spy_flow'],
        [L3, 'qqq_flow'],
        [L2, 'spy_flow'],
        [L2, 'qqq_flow'],
        [L1, 'spy_flow'],
        [L1, 'qqq_flow'],
        [MONDAY, 'spy_flow'],
        [MONDAY, 'qqq_flow'],
      ]);
      // The metadata: per source, `today` and the earlier days, look 1 first.
      expect(json.netFlowRepair.spy_flow.today.date).toBe(MONDAY);
      expect(json.netFlowRepair.spy_flow.previous.map((r) => r.date)).toEqual([
        L1,
        L2,
        L3,
      ]);
      expect(json.netFlowRepair.spx_flow.previous.map((r) => r.date)).toEqual([
        L1,
      ]);
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
    });

    it.each([
      [
        'a Monday run looks back over the weekend',
        '2026-12-14',
        ['2026-12-11', '2026-12-10', '2026-12-09'],
      ],
      [
        "a holiday's run looks back from the day before the holiday",
        '2026-12-25',
        ['2026-12-24', '2026-12-23', '2026-12-22'],
      ],
      [
        'a Saturday manual run is silent for today and looks back from Friday',
        '2026-12-19',
        ['2026-12-18', '2026-12-17', '2026-12-16'],
      ],
      [
        'the run after Thanksgiving skips the holiday',
        '2026-11-27',
        ['2026-11-25', '2026-11-24', '2026-11-23'],
      ],
    ])('%s', async (_label, today, looks) => {
      setUpDay(today, new Date(`${today}T22:00:00Z`));

      const res = await runCron();
      const json = res._json as RunJson;

      for (const date of looks) {
        for (const ticker of ['SPY', 'QQQ']) {
          expect(mockUwPrevious).toHaveBeenCalledWith(
            'test-key',
            `/stock/${ticker}/net-prem-ticks?date=${date}`,
          );
        }
      }
      // SPX is a shadow source, so it fetches look 1 only.
      expect(mockUwPrevious).toHaveBeenCalledWith(
        'test-key',
        `/stock/SPX/net-prem-ticks?date=${looks[0]}`,
      );
      expect(mockUwPrevious).toHaveBeenCalledTimes(7);
      expect(json.netFlowRepair.spy_flow.previous.map((r) => r.date)).toEqual(
        looks,
      );
      for (const report of json.netFlowRepair.spy_flow.previous) {
        expect(report.outcome).toBe('evaluated');
      }
      if (!isTradingDay(today)) {
        expect(json.netFlowRepair.spy_flow.today.outcome).toBe('holiday');
        expect(repairAlerts()).toHaveLength(0);
      }
    });

    describe('spx_flow, the sum of websocket SPX and SPXW', () => {
      /** The flow_data writes among the history part's tagged-template calls: none, ever. */
      const flowDataWrites = () =>
        mockSql.mock.calls.filter(([strings]) =>
          (strings as readonly string[]).join('').includes('flow_data'),
        );
      /** The stored-label reads that were for spx_flow. */
      const spxStoredReads = () =>
        mockReadStored.mock.calls.filter(([, source]) => source === 'spx_flow');

      it('fetches REST SPX with the history part and stores it as rest rows', async () => {
        setUpDay(TODAY, AFTER_CLOSE);

        const res = await runCron();
        const json = res._json as RunJson;

        // Today's check takes its REST answer from the history part's fetch, so
        // every source's REST ticker is in it. The Lottery sets hold SPXW, not SPX.
        for (const { restTicker } of Object.values(NET_FLOW_SOURCES)) {
          expect(mockUwFetch).toHaveBeenCalledWith(
            'test-key',
            `/stock/${restTicker}/net-prem-ticks?date=${TODAY}`,
          );
        }
        const spxFetches = mockUwFetch.mock.calls.filter(
          ([, path]) => path === `/stock/SPX/net-prem-ticks?date=${TODAY}`,
        );
        expect(spxFetches).toHaveLength(1);
        const spxStores = mockSql.mock.calls.filter(
          (call) => call[1] === 'SPX',
        );
        expect(spxStores).toHaveLength(1);
        expect(spxStores[0]?.[2]).toBe('rest');
        expect(spxStores[0]?.[3]).toEqual([healthyIso(TODAY)]);
        expect(mockSql.mock.calls.some((call) => call[1] === 'SPXW')).toBe(
          true,
        );
        expect(mockSql).toHaveBeenCalledTimes(json.tickers);
      });

      it('is checked in shadow until its start: today and look 1 only, evaluated against the websocket rebuild, flagged, with no flow_data read or write', async () => {
        setUpDay(TODAY, AFTER_CLOSE);

        const res = await runCron();
        const json = res._json as RunJson;

        // A shadow check writes nothing, so a later look would only repeat its
        // report: look 1 is the only earlier day in its metadata.
        expect(json.netFlowRepair.spx_flow.previous.map((r) => r.look)).toEqual(
          [1],
        );
        for (const which of ['today', 1] as const) {
          expect(reportOf(json, 'spx_flow', which)).toMatchObject({
            date: which === 'today' ? TODAY : PREVIOUS,
            outcome: 'evaluated',
            shadow: true,
            restTicks: 1,
            shortMinutes: 0,
            tripped: false,
            wouldInsert: 0,
            wouldUpdate: 0,
            largestNcp: null,
            largestNpp: null,
            // Stored is the plain rebuild, so no change can equal it.
            changedWithoutShort: false,
          });
          for (const source of SOURCES) {
            expect(reportOf(json, source, which)).not.toHaveProperty('shadow');
          }
          // A shadow check never writes, so its report has no write counts.
          expect(reportOf(json, 'spx_flow', which)).not.toHaveProperty(
            'inserted',
          );
          expect(reportOf(json, 'spx_flow', which)).not.toHaveProperty(
            'updated',
          );
        }
        expect(json.status).toBe('success');
        expect(json).not.toHaveProperty('message');
        expect(repairAlerts()).toHaveLength(0);
        expect(mockWrite).not.toHaveBeenCalled();
        // SPX fetches look 1 only, among six fetches for SPY and QQQ.
        expect(mockUwPrevious).toHaveBeenCalledTimes(7);
        expect(mockUwPrevious).toHaveBeenCalledWith(
          'test-key',
          `/stock/SPX/net-prem-ticks?date=${PREVIOUS}`,
        );
        for (const date of [LOOK2, LOOK3]) {
          expect(mockUwPrevious).not.toHaveBeenCalledWith(
            'test-key',
            `/stock/SPX/net-prem-ticks?date=${date}`,
          );
        }
        // Both days read the websocket on SPX and SPXW together.
        for (const date of [PREVIOUS, TODAY]) {
          expect(mockReadWs).toHaveBeenCalledWith(
            ['SPX', 'SPXW'],
            `${date}T05:00:00.000Z`,
            `${date}T21:02:00.000Z`,
          );
        }
        // The stored rows of spx_flow are the REST cron's: a shadow check never reads them.
        expect(spxStoredReads()).toHaveLength(0);
        expect(mockReadStored).toHaveBeenCalledTimes(8);
        expect(flowDataWrites()).toHaveLength(0);
      });

      it('a shadow day with a short minute reports what REST would change in the rebuild, alerts would-write with the shadow tag and text, and never calls the write', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        // As SPY's short minute before the open: REST has 500.00 at 07:00 CT
        // (13:00Z) that the websocket missed, with a silent stretch over it.
        answerByTicker(
          TODAY,
          {
            SPX: [
              restTick(TODAY, '2026-12-15T13:00:00.000Z'),
              restTick(TODAY, healthyIso(TODAY)),
            ],
          },
          [restTick(TODAY, healthyIso(TODAY))],
        );
        mockReadWs.mockImplementation(
          async (tickers: readonly string[], startIso: string) => {
            const read = await primedWsRead(tickers, startIso);
            if (
              tickers.join() !== 'SPX,SPXW' ||
              startIso !== netFlowSessionStartIso(TODAY)
            ) {
              return read;
            }
            return {
              ...read,
              gaps: [
                {
                  startMs: Date.parse('2026-12-15T12:59:40.000Z'),
                  endMs: Date.parse('2026-12-15T13:01:20.000Z'),
                },
              ],
            };
          },
        );

        const res = await runCron();
        const json = res._json as RunJson;

        // The 25 labels from 08:00 to 10:00 ET have no rebuilt row (inserts); the
        // 72 from 10:05 ET to the close are each 50,000 cents (500.00) low (updates).
        expect(json.netFlowRepair.spx_flow.today).toMatchObject({
          outcome: 'evaluated',
          shadow: true,
          shortMinutes: 1,
          preOpenShortMinutes: 1,
          tripped: true,
          wouldInsert: 25,
          wouldUpdate: 72,
          largestNcp: { cents: 50_000 },
          changedWithoutShort: false,
        });
        expect(repairAlerts()).toEqual([
          [
            expect.stringContaining(`spx_flow ${TODAY} (shadow check:`),
            alertContext('net_flow_repair_would_write', 'spx_flow', 'today', {
              shadow: true,
            }),
          ],
        ]);
        expect(repairAlerts()[0]?.[0]).toContain('25 inserted, 72 updated');
        expect(repairAlerts()[0]?.[0]).toContain(
          'report only; nothing written',
        );
        // A shadow trip is report only, so no problem; the stored rows were
        // never read or written, and the repair's write is never called.
        expect(json.netFlowRepair.spx_flow.today).not.toHaveProperty(
          'inserted',
        );
        expect(json.netFlowRepair.spx_flow.today).not.toHaveProperty('updated');
        expect(mockWrite).not.toHaveBeenCalled();
        expect(json.status).toBe('success');
        expect(spxStoredReads()).toHaveLength(0);
        expect(flowDataWrites()).toHaveLength(0);
      });

      it('a shadow look 1 that trips alerts would-write with the look in its text and the look tag', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        // SPX's look-1 REST answer has a minute the websocket missed.
        answerByTicker(
          PREVIOUS,
          {
            SPX: [
              restTick(PREVIOUS, '2026-12-14T13:00:00.000Z'),
              restTick(PREVIOUS, healthyIso(PREVIOUS)),
            ],
          },
          [restTick(PREVIOUS, healthyIso(PREVIOUS))],
        );
        const base = mockReadWs.getMockImplementation() ?? primedWsRead;
        mockReadWs.mockImplementation(
          async (tickers: readonly string[], startIso: string, end: string) => {
            const read = await base(tickers, startIso, end);
            if (
              tickers.join() !== 'SPX,SPXW' ||
              startIso !== netFlowSessionStartIso(PREVIOUS)
            ) {
              return read;
            }
            return {
              ...read,
              gaps: [
                {
                  startMs: Date.parse('2026-12-14T12:59:40.000Z'),
                  endMs: Date.parse('2026-12-14T13:01:20.000Z'),
                },
              ],
            };
          },
        );

        await runCron();

        expect(repairAlerts()).toEqual([
          [
            expect.stringContaining(
              `would write spx_flow ${PREVIOUS} (re-check, look 1 of 3) (shadow check:`,
            ),
            alertContext('net_flow_repair_would_write', 'spx_flow', 1, {
              shadow: true,
            }),
          ],
        ]);
        expect(mockWrite).not.toHaveBeenCalled();
      });

      it("a shadow day's REST problem alerts and counts as for SPY, saying shadow", async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        answerByTicker(TODAY, { SPX: [] }, [
          restTick(TODAY, healthyIso(TODAY)),
        ]);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spx_flow.today).toMatchObject({
          outcome: 'no_rest_ticks',
          shadow: true,
        });
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair skipped spx_flow ${TODAY} (today) ${SHADOW_NOTE}: no REST ticks. ${nextRun(TODAY)}`,
            alertContext('net_flow_repair_skipped', 'spx_flow', 'today', {
              shadow: true,
            }),
          ],
        ]);
        expect(json.status).toBe('partial');
        expect(json.message).toBe(
          `net-flow repair: spx_flow ${TODAY} today: no REST ticks`,
        );
      });

      it('a rejected websocket read on a shadow day is failed with the shadow note, like any other (R4)', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        failWsRead('SPX,SPXW', TODAY, new Error('ws read rejected'));

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spx_flow.today).toMatchObject({
          outcome: 'failed',
          shadow: true,
          error: 'ws read rejected',
        });
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair failed spx_flow ${TODAY} (today) ${SHADOW_NOTE}: ws read rejected. ${nextRun(TODAY)}`,
            alertContext('net_flow_repair_failed', 'spx_flow', 'today', {
              shadow: true,
            }),
          ],
        ]);
        expect(json.status).toBe('partial');
      });

      it.each([
        ['before the close cutoff', TODAY, BEFORE_CLOSE, 'before_close'],
        [
          'on a holiday',
          '2026-12-25',
          new Date('2026-12-25T22:00:00Z'),
          'holiday',
        ],
      ])(
        'a shadow day %s ends as SPY does, flagged shadow',
        async (_label, today, now, outcome) => {
          setUpDay(today, now);

          const res = await runCron();
          const json = res._json as RunJson;

          expect(json.netFlowRepair.spy_flow.today.outcome).toBe(outcome);
          expect(json.netFlowRepair.spx_flow.today).toMatchObject({
            outcome,
            shadow: true,
          });
        },
      );

      it('a shadow look 1 lost to a Neon outage is a lost last look, and it emails on its own', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        // The third check is spx_flow look 1, a shadow check and its last look:
        // its websocket read blips.
        failWsRead('SPX,SPXW', PREVIOUS, blip());

        const res = await runCron();
        const json = res._json as RunJson;

        // SPY and QQQ look 3, the first two checks, ran.
        expect(reportOf(json, 'spy_flow', 3).outcome).toBe('evaluated');
        expect(reportOf(json, 'qqq_flow', 3).outcome).toBe('evaluated');
        expect(reportOf(json, 'spx_flow', 1)).toMatchObject({
          outcome: 'neon_unavailable',
          shadow: true,
          lastLook: true,
        });
        // Every check after the blip is `neon_unavailable`, silent: only the
        // shadow look 1 was a last look.
        for (const source of ['spy_flow', 'qqq_flow'] as const) {
          for (const which of ['today', 1, 2] as const) {
            expect(reportOf(json, source, which).outcome).toBe(
              'neon_unavailable',
            );
          }
        }
        expect(reportOf(json, 'spx_flow', 'today').outcome).toBe(
          'neon_unavailable',
        );
        expect(repairAlerts()).toEqual([
          uncheckedAlert([{ source: 'spx_flow', date: PREVIOUS }]),
        ]);
        expect(json.status).toBe('partial');
        expect(json.message).toBe(
          `net-flow repair: ${notReChecked('spx_flow', PREVIOUS, 1)}, stopped early: Neon unavailable`,
        );
      });

      it('the unchecked message marks a lost shadow check and says only its report is missing', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        failWsRead('SPX,SPXW', PREVIOUS, blip());

        await runCron();

        const [text, context] = repairAlerts()[0] ?? [];
        expect(repairAlerts()).toHaveLength(1);
        // Written out, so a change to the shadow mark cannot pass by changing the helper too.
        expect(text).toBe(
          `net-flow repair: the last re-check did not run for spx_flow (shadow) ${PREVIOUS} (Neon unavailable). A shadow check reads and writes no flow_data, so for spx_flow only the report is missing.`,
        );
        expect(text).not.toContain('stay as their last check');
        expect(context).toMatchObject({ tags: { source: 'spx_flow' } });
      });

      it('with every last look lost, the unchecked message keeps its line for the real checks and marks the shadow one', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        // The first check is spy_flow look 3, and its first read is the websocket's.
        mockReadWs.mockRejectedValueOnce(blip());

        await runCron();

        const [text, context] = repairAlerts()[0] ?? [];
        expect(repairAlerts()).toHaveLength(1);
        expect(text).toBe(
          `net-flow repair: the last re-check did not run for spy_flow ${LOOK3} (Neon unavailable), qqq_flow ${LOOK3} (Neon unavailable), spx_flow (shadow) ${PREVIOUS} (Neon unavailable). Labels of ${LOOK3} stay as their last check left them; no later run looks at them. A shadow check reads and writes no flow_data, so for spx_flow only the report is missing.`,
        );
        // The tag names the sources only; the mark is in the text.
        expect(context).toMatchObject({
          tags: { source: 'spy_flow,qqq_flow,spx_flow' },
        });
      });

      it('on a Monday, the unchecked message names the trading days before the weekend', async () => {
        // Monday 2026-12-14: look 3 is Wednesday 12-09 and look 1 Friday 12-11.
        setUpDay('2026-12-14', new Date('2026-12-14T22:00:00Z'));
        mockReadWs.mockRejectedValueOnce(blip());

        await runCron();

        expect(repairAlerts()).toEqual([
          uncheckedAlert([
            { source: 'spy_flow', date: '2026-12-09' },
            { source: 'qqq_flow', date: '2026-12-09' },
            { source: 'spx_flow', date: '2026-12-11' },
          ]),
        ]);
      });

      it('past its start on look 3, a lost spx_flow check is a real last look and carries no shadow mark', async () => {
        setSpxCheckFrom(LOOK3);
        setUpDay(TODAY, AFTER_CLOSE);
        mockReadWs.mockRejectedValueOnce(blip());

        const res = await runCron();
        const json = res._json as RunJson;

        // SPX is real on all three earlier days now: look 3 is its last look, and
        // it is checked on looks 1 to 3.
        expect(json.netFlowRepair.spx_flow.previous.map((r) => r.look)).toEqual(
          [1, 2, 3],
        );
        const [text] = repairAlerts()[0] ?? [];
        expect(repairAlerts()).toEqual([
          uncheckedAlert([
            { source: 'spy_flow', date: LOOK3 },
            { source: 'qqq_flow', date: LOOK3 },
            { source: 'spx_flow', date: LOOK3, shadow: false },
          ]),
        ]);
        expect(text).toBe(
          `net-flow repair: the last re-check did not run for spy_flow ${LOOK3} (Neon unavailable), qqq_flow ${LOOK3} (Neon unavailable), spx_flow ${LOOK3} (Neon unavailable). Labels of ${LOOK3} stay as their last check left them; no later run looks at them.`,
        );
        expect(text).not.toContain('shadow');
      });

      it('with a start date on look 1, checks look 1 for real and looks 2 and 3 not at all', async () => {
        // Real on look 1, look 2 is before the start: SPX is checked from its
        // start on, and a shadow day older than look 1 is not checked at all.
        setSpxCheckFrom(PREVIOUS);
        setUpDay(TODAY, AFTER_CLOSE);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spx_flow.previous.map((r) => r.look)).toEqual(
          [1],
        );
        for (const which of ['today', 1] as const) {
          expect(reportOf(json, 'spx_flow', which)).toMatchObject({
            date: which === 'today' ? TODAY : PREVIOUS,
            outcome: 'evaluated',
            restTicks: 1,
          });
          expect(reportOf(json, 'spx_flow', which)).not.toHaveProperty(
            'shadow',
          );
        }
        // No fetch, no read for the two older days.
        for (const date of [LOOK2, LOOK3]) {
          expect(mockUwPrevious).not.toHaveBeenCalledWith(
            'test-key',
            `/stock/SPX/net-prem-ticks?date=${date}`,
          );
        }
        expect(spxStoredReads()).toEqual([
          [PREVIOUS, 'spx_flow'],
          [TODAY, 'spx_flow'],
        ]);
        // Real on look 1 is not a last look: look 3 is, and SPX has none.
        expect(reportOf(json, 'spx_flow', 1)).not.toHaveProperty('lastLook');
      });

      it('with a start date on look 2, checks looks 1 and 2 for real and look 3 not at all', async () => {
        setSpxCheckFrom(LOOK2);
        setUpDay(TODAY, AFTER_CLOSE);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spx_flow.previous.map((r) => r.look)).toEqual(
          [1, 2],
        );
        expect(spxStoredReads()).toEqual([
          [LOOK2, 'spx_flow'],
          [PREVIOUS, 'spx_flow'],
          [TODAY, 'spx_flow'],
        ]);
        expect(mockUwPrevious).not.toHaveBeenCalledWith(
          'test-key',
          `/stock/SPX/net-prem-ticks?date=${LOOK3}`,
        );
        expect(json.status).toBe('success');
      });

      it('with a start date on today, checks look 1 in shadow and today against the stored rows', async () => {
        setSpxCheckFrom(TODAY);
        setUpDay(TODAY, AFTER_CLOSE);
        // The REST answer is SPX's own, not SPXW's: SPXW's is empty today.
        answerByTicker(TODAY, { SPXW: [] }, [
          restTick(TODAY, healthyIso(TODAY)),
        ]);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spx_flow', 1)).toMatchObject({
          date: PREVIOUS,
          outcome: 'evaluated',
          shadow: true,
        });
        expect(reportOf(json, 'spx_flow', 'today')).toMatchObject({
          date: TODAY,
          outcome: 'evaluated',
          restTicks: 1,
          tripped: false,
        });
        expect(reportOf(json, 'spx_flow', 'today')).not.toHaveProperty(
          'shadow',
        );
        expect(spxStoredReads()).toEqual([[TODAY, 'spx_flow']]);
        expect(repairAlerts()).toHaveLength(0);
        expect(json.status).toBe('success');
      });

      it('past its start, a day that trips is written and alerted like SPY and QQQ: net_flow_repaired, no shadow mark', async () => {
        setSpxCheckFrom(TODAY);
        setUpDay(TODAY, AFTER_CLOSE);
        // One stored spx_flow label is 1,000.00 short of the websocket sums.
        const stored = healthyStored(TODAY);
        const first = stored[0];
        if (first == null) throw new Error('test: no stored labels');
        stored[0] = {
          ...first,
          ncp: first.ncp == null ? 0 : first.ncp - 100_000,
        };
        mockReadStored.mockImplementation(
          async (date: string, source: string) =>
            date === TODAY && source === 'spx_flow'
              ? stored
              : primedStoredRead(date),
        );
        const label = new Date(first.labelMs).toISOString();
        mockWrite.mockResolvedValue({ inserted: [], updated: [label] });

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spx_flow.today).toMatchObject({
          outcome: 'evaluated',
          tripped: true,
          wouldUpdate: 1,
          inserted: 0,
          updated: 1,
        });
        expect(json.netFlowRepair.spx_flow.today).not.toHaveProperty('shadow');
        expect(json.netFlowRepair.spy_flow.today.tripped).toBe(false);
        // Only the real spx_flow check writes: look 1 is a shadow check.
        expect(mockWrite).toHaveBeenCalledTimes(1);
        expect(mockWrite).toHaveBeenCalledWith(TODAY, 'spx_flow', [
          expect.objectContaining({ label, ncp: HEALTHY_NCP }),
        ]);
        expect(repairAlerts()).toEqual([
          [
            expect.stringContaining(`spx_flow ${TODAY}`),
            alertContext('net_flow_repaired', 'spx_flow', 'today'),
          ],
        ]);
        expect(repairAlerts()[0]?.[0]).toContain('0 inserted, 1 updated');
        expect(repairAlerts()[0]?.[0]).not.toContain('shadow');
        // A written trip is no problem.
        expect(json.status).toBe('success');
        expect(flowDataWrites()).toHaveLength(0);
      });
    });

    it('a failed SPY fetch skips spy_flow today and still evaluates qqq_flow', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      answerByTicker(TODAY, { SPY: new Error('UW API 502: bad gateway') }, [
        restTick(TODAY, healthyIso(TODAY)),
      ]);

      const res = await runCron();
      const json = res._json as RunJson;

      // The history part reports the failed ticker; the repair adds nothing.
      expect(json.status).toBe('partial');
      expect(json.message).toBe(`1 of ${json.tickers} tickers failed`);
      expect(json.netFlowRepair.spy_flow.today).toMatchObject({
        date: TODAY,
        outcome: 'fetch_failed',
        restTicks: 0,
        restFirst: null,
        restLast: null,
      });
      expect(json.netFlowRepair.qqq_flow.today.outcome).toBe('evaluated');
      expect(reportOf(json, 'spy_flow', 1).outcome).toBe('evaluated');
      expect(repairAlerts()).toHaveLength(0);
      expect(mockReadStored).not.toHaveBeenCalledWith(TODAY, 'spy_flow');
    });

    it('a REST tick dated another day gives net_flow_repair_skipped', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      answerByTicker(TODAY, { QQQ: [restTick(PREVIOUS, healthyIso(TODAY))] }, [
        restTick(TODAY, healthyIso(TODAY)),
      ]);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.qqq_flow.today).toMatchObject({
        outcome: 'other_day',
        restTicks: 1,
        restOtherDay: PREVIOUS,
      });
      expect(json.netFlowRepair.spy_flow.today.outcome).toBe('evaluated');
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair skipped qqq_flow ${TODAY} (today): REST tick dated ${PREVIOUS}. ${nextRun(TODAY)}`,
          alertContext('net_flow_repair_skipped', 'qqq_flow', 'today'),
        ],
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: qqq_flow ${TODAY} today: REST tick dated ${PREVIOUS}`,
      );
      expect(mockReadStored).not.toHaveBeenCalledWith(TODAY, 'qqq_flow');
    });

    it('a trading day with no REST ticks gives net_flow_repair_skipped', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      answerByTicker(TODAY, { QQQ: [] }, [restTick(TODAY, healthyIso(TODAY))]);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.qqq_flow.today).toMatchObject({
        outcome: 'no_rest_ticks',
        restTicks: 0,
        restFirst: null,
      });
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair skipped qqq_flow ${TODAY} (today): no REST ticks. ${nextRun(TODAY)}`,
          alertContext('net_flow_repair_skipped', 'qqq_flow', 'today'),
        ],
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: qqq_flow ${TODAY} today: no REST ticks`,
      );
    });

    it('a holiday stays silent, still records the REST answer, and has no last look', async () => {
      setUpDay('2026-12-25', new Date('2026-12-25T22:00:00Z'));
      primeRest('2026-12-25', [
        restTick('2026-12-24', '2026-12-24T15:00:00.000Z'),
        restTick('2026-12-24', '2026-12-24T15:01:00.000Z'),
      ]);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.status).toBe('success');
      expect(json).not.toHaveProperty('message');
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      for (const source of SOURCES) {
        expect(json.netFlowRepair[source].today).toMatchObject({
          date: '2026-12-25',
          outcome: 'holiday',
          restTicks: 2,
          restFirst: '2026-12-24T15:00:00.000Z',
          restLast: '2026-12-24T15:01:00.000Z',
          restOtherDay: '2026-12-24',
        });
        expect(json.netFlowRepair[source].previous.map((r) => r.date)).toEqual([
          '2026-12-24',
          '2026-12-23',
          '2026-12-22',
        ]);
        for (const report of json.netFlowRepair[source].previous) {
          expect(report.outcome).toBe('evaluated');
          // The next trading day's run checks the same three days.
          expect(report).not.toHaveProperty('lastLook');
        }
      }
    });

    it('a rejected repair read gives partial with net_flow_repair_failed (R4)', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      failWsRead('QQQ', TODAY, new Error('ws read rejected'));

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.qqq_flow.today).toMatchObject({
        outcome: 'failed',
        error: 'ws read rejected',
      });
      expect(json.netFlowRepair.spy_flow.today.outcome).toBe('evaluated');
      expect(reportOf(json, 'qqq_flow', 1).outcome).toBe('evaluated');
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair failed qqq_flow ${TODAY} (today): ws read rejected. ${nextRun(TODAY)}`,
          alertContext('net_flow_repair_failed', 'qqq_flow', 'today'),
        ],
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: qqq_flow ${TODAY} today: repair failed`,
      );
    });

    it('a rejected stored-label read on an earlier day is reported the same way, with its look', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      failStoredRead('spy_flow', PREVIOUS, new Error('stored read rejected'));

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spy_flow', 1)).toMatchObject({
        outcome: 'failed',
        error: 'stored read rejected',
      });
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair failed spy_flow ${PREVIOUS} (look 1): stored read rejected. ${nextRun(PREVIOUS)}`,
          alertContext('net_flow_repair_failed', 'spy_flow', 1),
        ],
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: spy_flow ${PREVIOUS} look 1: repair failed`,
      );
    });

    it('reports a rejection that is not an Error by its text', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      failStoredRead('spy_flow', TODAY, 'stored read down');

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.spy_flow.today).toMatchObject({
        outcome: 'failed',
        error: 'stored read down',
      });
      expect(repairAlerts()).toEqual([
        [
          expect.stringContaining('stored read down'),
          alertContext('net_flow_repair_failed', 'spy_flow', 'today'),
        ],
      ]);
    });

    // ── A Neon outage stops the checks ──────────────────────────

    it('a Neon blip on the first check (spy_flow look 3) loses every last look, alerts once and stops the rest', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      const blipError = blip();
      // The first check is spy_flow look 3, and its first read is the websocket's.
      mockReadWs.mockRejectedValueOnce(blipError);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(res._status).toBe(200);
      // spx_flow's shadow checks are checks like the others: lost with them.
      for (const source of [...SOURCES, 'spx_flow'] as const) {
        const { today, previous } = json.netFlowRepair[source];
        for (const report of [today, ...previous]) {
          expect(report.outcome).toBe('neon_unavailable');
          expect(report).not.toHaveProperty('error');
          // The REST counts are recorded as on any other outcome.
          expect(report.restTicks).toBe(1);
        }
      }
      // Nothing is read after the first check's rejected read.
      expect(mockReadWs).toHaveBeenCalledTimes(1);
      expect(mockReadWs).toHaveBeenCalledWith(
        ['SPY'],
        netFlowSessionStartIso(LOOK3),
        expect.any(String),
      );
      expect(mockReadStored).not.toHaveBeenCalled();
      // One message for the run, naming every last look, not one per source.
      expect(repairAlerts()).toEqual([uncheckedAlert(LAST_LOOKS)]);
      // It asks for nothing by hand: no rerun before a time, no `?date=` run.
      expect(repairAlerts()[0]?.[0]).not.toContain('23:00');
      expect(repairAlerts()[0]?.[0]).not.toContain('?date=');
      expect(Sentry.captureException).not.toHaveBeenCalled();
      // One warning names the check and the error.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        { err: blipError, source: 'spy_flow', date: LOOK3, day: 'previous' },
        expect.stringContaining('Neon'),
      );
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: ${lostLastLookItems().join(', ')}, stopped early: Neon unavailable`,
      );
      // The history rows were stored all the same.
      expect(mockSql).toHaveBeenCalledTimes(json.tickers);
    });

    it('a Neon blip on the second check (qqq_flow look 3) loses only the last looks after it', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      failWsRead('QQQ', LOOK3, blip());

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spy_flow', 3).outcome).toBe('evaluated');
      for (const report of [
        reportOf(json, 'qqq_flow', 3),
        reportOf(json, 'spx_flow', 1),
        reportOf(json, 'spy_flow', 2),
        reportOf(json, 'spy_flow', 'today'),
        reportOf(json, 'qqq_flow', 'today'),
        reportOf(json, 'spx_flow', 'today'),
      ]) {
        expect(report.outcome).toBe('neon_unavailable');
      }
      // spy look 3 read both; qqq look 3 read the websocket and stopped.
      expect(mockReadWs).toHaveBeenCalledTimes(2);
      expect(mockReadStored.mock.calls).toEqual([[LOOK3, 'spy_flow']]);
      expect(repairAlerts()).toEqual([
        uncheckedAlert([
          { source: 'qqq_flow', date: LOOK3 },
          { source: 'spx_flow', date: PREVIOUS },
        ]),
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: ${notReChecked('qqq_flow', LOOK3, 3)}, ${notReChecked('spx_flow', PREVIOUS, 1)}, stopped early: Neon unavailable`,
      );
    });

    it('a Neon blip on an earlier day that is not a last look is silent: a later run re-checks it, and the later checks stop with it', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // Look 1 of SPY is the sixth check. Before it, the three last looks and
      // look 2 of SPY and QQQ ran.
      failWsRead('SPY', PREVIOUS, blip());

      const res = await runCron();
      const json = res._json as RunJson;

      for (const which of [3, 2] as const) {
        for (const source of SOURCES) {
          expect(reportOf(json, source, which).outcome).toBe('evaluated');
        }
      }
      expect(reportOf(json, 'spx_flow', 1).outcome).toBe('evaluated');
      for (const report of [
        reportOf(json, 'spy_flow', 1),
        reportOf(json, 'qqq_flow', 1),
        reportOf(json, 'spy_flow', 'today'),
        reportOf(json, 'qqq_flow', 'today'),
        reportOf(json, 'spx_flow', 'today'),
      ]) {
        expect(report.outcome).toBe('neon_unavailable');
      }
      // Not a last look: no problem, no alert.
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
      expect(json.message).toBe(
        'net-flow repair: stopped early: Neon unavailable',
      );
    });

    it('a look-2 REST failure and a Neon blip on SPY look 1 send no alert: both have a later look, and the run stays a success', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      answerByTicker(LOOK2, { SPY: new Error('UW API 502: bad gateway') }, [
        restTick(LOOK2, healthyIso(LOOK2)),
      ]);
      failWsRead('SPY', PREVIOUS, blip());

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spy_flow', 2)).toMatchObject({
        date: LOOK2,
        outcome: 'fetch_failed',
        restTicks: 0,
      });
      expect(reportOf(json, 'spy_flow', 2)).not.toHaveProperty('lastLook');
      expect(reportOf(json, 'qqq_flow', 2).outcome).toBe('evaluated');
      for (const report of [
        reportOf(json, 'spy_flow', 1),
        reportOf(json, 'qqq_flow', 1),
        reportOf(json, 'spy_flow', 'today'),
        reportOf(json, 'qqq_flow', 'today'),
        reportOf(json, 'spx_flow', 'today'),
      ]) {
        expect(report.outcome).toBe('neon_unavailable');
      }
      expect(repairAlerts()).toHaveLength(0);
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(json.status).toBe('success');
      expect(json.message).toBe(
        'net-flow repair: stopped early: Neon unavailable',
      );
      // The failed fetch is logged, not captured.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ ticker: 'SPY', date: LOOK2 }),
        expect.stringContaining('earlier-day UW fetch failed'),
      );
    });

    it("a Neon blip on the eighth check (spy_flow today) is silent: tomorrow's run re-checks today", async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      failStoredRead('spy_flow', TODAY, blip());

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of [...SOURCES, 'spx_flow'] as const) {
        for (const report of json.netFlowRepair[source].previous) {
          expect(report.outcome).toBe('evaluated');
        }
        expect(json.netFlowRepair[source].today.outcome).toBe(
          'neon_unavailable',
        );
      }
      // The seven earlier checks and spy today read the websocket; qqq and spx today did not.
      expect(mockReadWs).toHaveBeenCalledTimes(8);
      expect(mockReadStored).toHaveBeenCalledTimes(7);
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
      expect(json.message).toBe(
        'net-flow repair: stopped early: Neon unavailable',
      );
    });

    it("a Neon blip on the ninth check (qqq_flow today) is silent, stops spx_flow's today check and shows in the run message", async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      const blipError = blip();
      failStoredRead('qqq_flow', TODAY, blipError);

      const res = await runCron();
      const json = res._json as RunJson;

      // The first eight checks are as they were; the ninth is `neon_unavailable`
      // and the tenth, the spx_flow shadow check, is skipped with it.
      for (const source of [...SOURCES, 'spx_flow'] as const) {
        for (const report of json.netFlowRepair[source].previous) {
          expect(report.outcome).toBe('evaluated');
        }
      }
      expect(json.netFlowRepair.spy_flow.today.outcome).toBe('evaluated');
      expect(json.netFlowRepair.qqq_flow.today).toMatchObject({
        date: TODAY,
        outcome: 'neon_unavailable',
        restTicks: 1,
      });
      expect(json.netFlowRepair.spx_flow.today).toMatchObject({
        outcome: 'neon_unavailable',
        shadow: true,
      });
      expect(mockReadStored).toHaveBeenCalledTimes(8);
      expect(repairAlerts()).toHaveLength(0);
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        { err: blipError, source: 'qqq_flow', date: TODAY, day: 'today' },
        expect.stringContaining('Neon'),
      );
      expect(json.status).toBe('success');
      expect(json.message).toBe(
        'net-flow repair: stopped early: Neon unavailable',
      );
    });

    it('a Neon blip on the last check (spx_flow today, a shadow check) is silent and still shows in the run message', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      failWsRead('SPX,SPXW', TODAY, blip());

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of [...SOURCES, 'spx_flow'] as const) {
        for (const report of json.netFlowRepair[source].previous) {
          expect(report.outcome).toBe('evaluated');
        }
      }
      expect(json.netFlowRepair.spx_flow.today).toMatchObject({
        outcome: 'neon_unavailable',
        shadow: true,
      });
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
      expect(json.message).toBe(
        'net-flow repair: stopped early: Neon unavailable',
      );
    });

    it('a plain read failure on the first check is reported, then a Neon blip on the second loses the last looks after it and stops the rest', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // spy_flow look 3 fails with a plain error; qqq_flow look 3 then hits a blip.
      mockReadWs
        .mockRejectedValueOnce(new Error('ws read rejected'))
        .mockRejectedValueOnce(blip());

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
        outcome: 'failed',
        error: 'ws read rejected',
        lastLook: true,
      });
      for (const report of [
        reportOf(json, 'qqq_flow', 3),
        reportOf(json, 'spx_flow', 1),
        reportOf(json, 'spy_flow', 'today'),
        reportOf(json, 'qqq_flow', 'today'),
        reportOf(json, 'spx_flow', 'today'),
      ]) {
        expect(report.outcome).toBe('neon_unavailable');
      }
      expect(mockReadWs).toHaveBeenCalledTimes(2);
      expect(mockReadStored).not.toHaveBeenCalled();
      // The plain failure alerts for itself, and as its last look says so; the
      // lost last looks alert once, for qqq_flow and spx_flow only (spy_flow
      // look 3 ended `failed`, not lost).
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair failed spy_flow ${LOOK3} (look 3): ws read rejected. ${noLaterRun(LOOK3)}`,
          alertContext('net_flow_repair_failed', 'spy_flow', 3),
        ],
        uncheckedAlert([
          { source: 'qqq_flow', date: LOOK3 },
          { source: 'spx_flow', date: PREVIOUS },
        ]),
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: spy_flow ${LOOK3} look 3: repair failed, ${notReChecked('qqq_flow', LOOK3, 3)}, ${notReChecked('spx_flow', PREVIOUS, 1)}, stopped early: Neon unavailable`,
      );
    });

    // ── A REST answer the repair cannot read ────────────────────

    it('a REST answer the repair cannot read gives failed for that source, not a failed run', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // `toCents` throws a RangeError inside `summarizeRest`; the evaluation
      // holds that error until its silent checks have passed, then fails.
      answerByTicker(
        TODAY,
        { QQQ: [unreadableTick(TODAY, healthyIso(TODAY))] },
        [restTick(TODAY, healthyIso(TODAY))],
      );

      const res = await runCron();
      const json = res._json as RunJson;

      expect(res._status).toBe(200);
      // `summarizeRest` threw, so there is no summary to count: REST counts
      // are zeros and nulls, as for a failed fetch.
      expect(json.netFlowRepair.qqq_flow.today).toMatchObject({
        date: TODAY,
        outcome: 'failed',
        restTicks: 0,
        restDuplicates: 0,
        restMisaligned: 0,
        restMalformed: 0,
        restFirst: null,
        restLast: null,
      });
      expect(json.netFlowRepair.qqq_flow.today.error).toMatch(/out of range/);
      expect(json.netFlowRepair.spy_flow.today.outcome).toBe('evaluated');
      expect(reportOf(json, 'qqq_flow', 1).outcome).toBe('evaluated');
      expect(repairAlerts()).toEqual([
        [
          expect.stringMatching(
            /qqq_flow 2026-12-15 \(today\): .*out of range.* The next run re-checks 2026-12-15\.$/,
          ),
          alertContext('net_flow_repair_failed', 'qqq_flow', 'today'),
        ],
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: qqq_flow ${TODAY} today: repair failed`,
      );
      expect(mockReadStored).not.toHaveBeenCalledWith(TODAY, 'qqq_flow');
      // The history rows were stored all the same.
      expect(mockSql).toHaveBeenCalledTimes(json.tickers);
    });

    // The same unreadable answer on an earlier day: the check fails on every
    // look (a retry would read the same answer), and its alert says whether a
    // later look comes.
    it.each([
      [3, LOOK3, true, noLaterRun(LOOK3)],
      [2, LOOK2, false, nextRun(LOOK2)],
      [1, PREVIOUS, false, nextRun(PREVIOUS)],
    ] as const)(
      'a REST answer the repair cannot read on look %i is failed, partial, and ends with the sentence for a last look or not',
      async (look, date, isLastLook, ending) => {
        setUpDay(TODAY, AFTER_CLOSE);
        answerByTicker(
          date,
          { QQQ: [unreadableTick(date, healthyIso(date))] },
          [restTick(date, healthyIso(date))],
        );

        const res = await runCron();
        const json = res._json as RunJson;

        // `summarizeRest` threw: REST counts are zeros and nulls, and no read
        // of labels was made for the check.
        expect(reportOf(json, 'qqq_flow', look)).toMatchObject({
          date,
          outcome: 'failed',
          restTicks: 0,
          restFirst: null,
          restLast: null,
        });
        expect(reportOf(json, 'qqq_flow', look).error).toMatch(/out of range/);
        expect(reportOf(json, 'qqq_flow', look).lastLook).toBe(
          isLastLook ? true : undefined,
        );
        expect(mockReadStored).not.toHaveBeenCalledWith(date, 'qqq_flow');
        // Every other check ran and was evaluated: this is not a Neon stop.
        expect(reportOf(json, 'spy_flow', look).outcome).toBe('evaluated');
        expect(json.netFlowRepair.qqq_flow.today.outcome).toBe('evaluated');
        expect(json.netFlowRepair.spx_flow.today.outcome).toBe('evaluated');
        const alerts = repairAlerts();
        expect(alerts).toHaveLength(1);
        expect(alerts[0]?.[0]).toContain(
          `net-flow repair failed qqq_flow ${date} (look ${look}): `,
        );
        expect(alerts[0]?.[0]).toMatch(/out of range/);
        expect(alerts[0]?.[0]?.endsWith(` ${ending}`)).toBe(true);
        expect(alerts[0]?.[1]).toEqual(
          alertContext('net_flow_repair_failed', 'qqq_flow', look),
        );
        // A failed check has its own alert: it is not also an unchecked look.
        expect(json.status).toBe('partial');
        expect(json.message).toBe(
          `net-flow repair: qqq_flow ${date} look ${look}: repair failed`,
        );
      },
    );

    it('a REST answer the repair cannot read stays silent on a holiday', async () => {
      setUpDay('2026-12-25', new Date('2026-12-25T22:00:00Z'));
      primeRest('2026-12-25', [
        unreadableTick('2026-12-24', '2026-12-24T15:00:00.000Z'),
      ]);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.status).toBe('success');
      expect(json).not.toHaveProperty('message');
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      for (const source of SOURCES) {
        // No summary was read, so the REST counts are zeros and nulls.
        expect(json.netFlowRepair[source].today).toMatchObject({
          date: '2026-12-25',
          outcome: 'holiday',
          restTicks: 0,
          restOtherDay: null,
        });
        expect(json.netFlowRepair[source].today.error).toBeUndefined();
        for (const report of json.netFlowRepair[source].previous) {
          expect(report.outcome).toBe('evaluated');
        }
      }
    });

    it('a REST answer the repair cannot read stays silent before the close cutoff, and the earlier days still run', async () => {
      setUpDay(TODAY, BEFORE_CLOSE);
      answerByTicker(
        TODAY,
        { QQQ: [unreadableTick(TODAY, healthyIso(TODAY))] },
        [restTick(TODAY, healthyIso(TODAY))],
      );

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.qqq_flow.today).toMatchObject({
        date: TODAY,
        outcome: 'before_close',
        restTicks: 0,
      });
      expect(json.netFlowRepair.qqq_flow.today.error).toBeUndefined();
      expect(json.netFlowRepair.spy_flow.today.outcome).toBe('before_close');
      for (const source of SOURCES) {
        for (const look of LOOKS) {
          expect(reportOf(json, source, look).outcome).toBe('evaluated');
        }
      }
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
      expect(json).not.toHaveProperty('message');
    });

    it('a REST answer the repair cannot read does not hide a Neon outage', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      mockSql
        .mockRejectedValueOnce(new TransientDbError(new Error('fetch failed')))
        .mockRejectedValueOnce(new Error('insert rejected'));
      answerByTicker(
        TODAY,
        { NDXP: [], QQQ: [unreadableTick(TODAY, healthyIso(TODAY))] },
        [restTick(TODAY, healthyIso(TODAY))],
      );

      const res = await runCron();
      const json = res._json as RunJson;

      expect(res._status).toBe(200);
      // The history part's own Neon failure skips the repair: the three last
      // looks are lost, and the message is the history part's wording.
      expect(json.message).toBe(
        `${json.tickers - 2} of ${json.tickers} tickers failed; net-flow repair skipped: Neon unavailable`,
      );
      expect(json.netFlowRepair.qqq_flow.today).toMatchObject({
        outcome: 'neon_unavailable',
        restTicks: 0,
      });
      expect(json.netFlowRepair.qqq_flow.today.error).toBeUndefined();
      // No `net_flow_repair_failed` for the unreadable answer: the only message
      // is the lost last looks.
      expect(repairAlerts()).toEqual([uncheckedAlert(LAST_LOOKS)]);
      expect(mockReadStored).not.toHaveBeenCalled();
    });

    // ── The history part and the repair are independent ─────────

    it("one ticker's rejected history insert gives partial, the repair still runs, and the run captures once", async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      const rejected = new Error('insert rejected');
      mockSql.mockRejectedValueOnce(rejected);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(res._status).toBe(200);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(`1 of ${json.tickers} tickers failed`);
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(rejected, {
        tags: { cron: 'fetch-net-flow-history' },
        extra: { storeFailedTickers: [expect.any(String)] },
      });
      // Two sources on today and three earlier days.
      expect(mockReadStored).toHaveBeenCalledTimes(8);
      expect(json.netFlowRepair.qqq_flow.today.outcome).toBe('evaluated');
    });

    it('history inserts that fail with TransientDbError stop the later stores, skip the repair, alert once that the last looks were not re-checked and are rethrown', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      mockSql.mockRejectedValue(
        new TransientDbError(new Error('fetch failed')),
      );

      const res = await runCron();

      expect(res._status).toBe(500);
      // The 3 in-flight stores wait out their retries; no later ticker tries.
      expect(mockSql.mock.calls.length).toBeGreaterThan(0);
      expect(mockSql.mock.calls.length).toBeLessThanOrEqual(3);
      expect(mockReadWs).not.toHaveBeenCalled();
      expect(mockReadStored).not.toHaveBeenCalled();
      // The wrapper's db-timeout path: a warning event, no exception capture.
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(Sentry.captureMessage).toHaveBeenCalledWith(
        expect.any(String),
        cronHealthEvent('fetch-net-flow-history', 'cron-db-timeout'),
      );
      // The repair runs before the rethrow, so its one message still goes out:
      // the three last looks did not run.
      expect(repairAlerts()).toEqual([uncheckedAlert(LAST_LOOKS)]);
    });

    it('a Neon outage mixed with a plain store failure skips the repair, alerts once for the last looks, captures the plain failure and reports both parts', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      const plain = new Error('insert rejected');
      mockSql
        .mockRejectedValueOnce(new TransientDbError(new Error('fetch failed')))
        .mockRejectedValueOnce(plain);
      // NDXP is processed after the first three tickers, with the stores
      // switched off; with no ticks it has nothing to store and nothing lost.
      answerByTicker(TODAY, { NDXP: [] }, [restTick(TODAY, healthyIso(TODAY))]);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(res._status).toBe(200);
      // Ticker 1 (transient), ticker 2 (plain), and every later ticker with
      // ticks (skipped); ticker 3 stored, NDXP had nothing to store.
      expect(json.message).toBe(
        `${json.tickers - 2} of ${json.tickers} tickers failed; net-flow repair skipped: Neon unavailable`,
      );
      expect(json.status).toBe('partial');
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      expect(Sentry.captureException).toHaveBeenCalledWith(plain, {
        tags: { cron: 'fetch-net-flow-history' },
        extra: {
          storeFailedTickers: expect.arrayContaining([expect.any(String)]),
        },
      });
      for (const source of [...SOURCES, 'spx_flow'] as const) {
        const { today, previous } = json.netFlowRepair[source];
        for (const report of [today, ...previous]) {
          expect(report.outcome).toBe('neon_unavailable');
        }
      }
      // The REST counts are still recorded.
      expect(json.netFlowRepair.spy_flow.today.restTicks).toBe(1);
      expect(reportOf(json, 'qqq_flow', 1).restTicks).toBe(1);
      expect(mockReadWs).not.toHaveBeenCalled();
      expect(mockReadStored).not.toHaveBeenCalled();
      expect(repairAlerts()).toEqual([uncheckedAlert(LAST_LOOKS)]);
    });

    it('a non-transient store failure lets the other stores and the repair run', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      mockSql.mockResolvedValue([{ id: 1 }]);
      const rejected = new Error('insert rejected');
      mockSql.mockRejectedValueOnce(rejected);

      const res = await runCron();
      const json = res._json as RunJson & { totalStored: number };

      expect(mockSql).toHaveBeenCalledTimes(json.tickers);
      expect(json.totalStored).toBe(json.tickers - 1);
      expect(json.status).toBe('partial');
      expect(Sentry.captureException).toHaveBeenCalledTimes(1);
      for (const source of SOURCES) {
        for (const which of WHICH) {
          expect(reportOf(json, source, which).outcome).toBe('evaluated');
        }
      }
    });

    // ── Gating: today's close cutoff, and nothing for an earlier day ──

    it('before the close cutoff plus 15 min, today is skipped, the earlier days run with no last look, and history is stored', async () => {
      setUpDay(TODAY, BEFORE_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of SOURCES) {
        expect(json.netFlowRepair[source].today).toMatchObject({
          date: TODAY,
          outcome: 'before_close',
          restTicks: 1,
        });
        for (const look of LOOKS) {
          expect(reportOf(json, source, look).outcome).toBe('evaluated');
        }
      }
      const storedDates = mockReadStored.mock.calls.map((call) => call[0]);
      expect(storedDates).not.toContain(TODAY);
      expect(storedDates).toEqual([
        LOOK3,
        LOOK3,
        LOOK2,
        LOOK2,
        PREVIOUS,
        PREVIOUS,
      ]);
      expect(mockSql).toHaveBeenCalledTimes(json.tickers);
      // The scheduled run after the close checks the same three days again, so
      // none of this run's checks is a last look.
      for (const source of [...SOURCES, 'spx_flow'] as const) {
        for (const report of json.netFlowRepair[source].previous) {
          expect(report.lastLook).toBeUndefined();
        }
      }
      expect(json.status).toBe('success');
      expect(repairAlerts()).toHaveLength(0);
    });

    it("an earlier day's repair has no time gate", async () => {
      // A clock set before the previous day's own close: the spec's "runs at
      // any hour" (every label of that day is in the past on any real run).
      setUpDay(TODAY, new Date('2026-12-14T15:00:00Z'));

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of SOURCES) {
        expect(json.netFlowRepair[source].today.outcome).toBe('before_close');
        for (const look of LOOKS) {
          expect(reportOf(json, source, look).outcome).toBe('evaluated');
        }
      }
    });

    it.each([
      ['18:16:00.000Z', 'before_close'],
      // The close label's cutoff (18:01:30Z) plus 15 min: "now >= start".
      ['18:16:30.000Z', 'evaluated'],
      ['18:17:00.000Z', 'evaluated'],
    ])(
      "an early close starts today's repair, and the last looks, at 12:16:30 CT: at %s today is %s",
      async (clock, outcome) => {
        setUpDay('2026-11-27', new Date(`2026-11-27T${clock}`));

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spy_flow.today.outcome).toBe(outcome);
        // The same instant decides whether a check is a last look.
        expect(reportOf(json, 'spy_flow', 3).lastLook).toBe(
          outcome === 'evaluated' ? true : undefined,
        );
        const todaysWindow = [
          ['SPY'],
          '2026-11-27T05:00:00.000Z',
          '2026-11-27T18:02:00.000Z',
        ];
        if (outcome === 'evaluated') {
          expect(mockReadWs).toHaveBeenCalledWith(...todaysWindow);
        } else {
          expect(mockReadWs).not.toHaveBeenCalledWith(...todaysWindow);
        }
      },
    );

    it("today's repair gets the raw REST answer, before the in-session filter", async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // 07:00 CT and 15:01 CT lie outside the 08:30-14:59 CT history window.
      answerByTicker(
        TODAY,
        {
          SPY: [
            restTick(TODAY, '2026-12-15T13:00:00.000Z'),
            restTick(TODAY, healthyIso(TODAY)),
            restTick(TODAY, '2026-12-15T21:01:00.000Z'),
          ],
        },
        [restTick(TODAY, healthyIso(TODAY))],
      );
      // The websocket has no bucket in 15:01 CT, and a silent stretch over it:
      // that minute and no other, as REST has no row for 14:59 or 15:00.
      const baseWs = mockReadWs.getMockImplementation() ?? primedWsRead;
      mockReadWs.mockImplementation(
        async (
          tickers: readonly string[],
          startIso: string,
          endIso: string,
        ) => {
          const read = await baseWs(tickers, startIso, endIso);
          if (
            tickers.join() !== 'SPY' ||
            startIso !== netFlowSessionStartIso(TODAY)
          ) {
            return read;
          }
          return {
            ...read,
            gaps: [
              {
                startMs: Date.parse('2026-12-15T21:01:00.000Z'),
                endMs: Date.parse('2026-12-15T21:02:00.000Z'),
              },
            ],
          };
        },
      );

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.spy_flow.today).toMatchObject({
        outcome: 'evaluated',
        restTicks: 3,
        restFirst: '2026-12-15T13:00:00.000Z',
        restLast: '2026-12-15T21:01:00.000Z',
        shortMinutes: 1,
        shortMinutesWithoutRest: 0,
        closeMinuteShort: true,
        preOpenShortMinutes: 0,
        tripped: false,
      });
      // The history part still stored only the in-session tick of each ticker.
      for (const call of mockSql.mock.calls) {
        expect(call[3]).toEqual([healthyIso(TODAY)]);
      }
    });

    it('counts a short minute before the open apart, writes the repair and reports what the statement did', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // The statement answers with the rows it was given: the decision's
      // inserts first (25), then its updates (72).
      mockWrite.mockImplementation(
        async (_date: string, _source: string, rows: { label: string }[]) => ({
          inserted: rows.slice(0, 25).map((r) => r.label),
          updated: rows.slice(25).map((r) => r.label),
        }),
      );
      // SPY's REST answer has a tick at 07:00 CT (13:00Z, before the 08:30 CT
      // open) that the websocket missed, with a silent stretch over that minute
      // alone, as REST has no row for 06:59 or 07:01.
      answerByTicker(
        TODAY,
        {
          SPY: [
            restTick(TODAY, '2026-12-15T13:00:00.000Z'),
            restTick(TODAY, healthyIso(TODAY)),
          ],
        },
        [restTick(TODAY, healthyIso(TODAY))],
      );
      const baseWs = mockReadWs.getMockImplementation() ?? primedWsRead;
      mockReadWs.mockImplementation(
        async (
          tickers: readonly string[],
          startIso: string,
          endIso: string,
        ) => {
          const read = await baseWs(tickers, startIso, endIso);
          if (
            tickers.join() !== 'SPY' ||
            startIso !== netFlowSessionStartIso(TODAY)
          ) {
            return read;
          }
          return {
            ...read,
            gaps: [
              {
                startMs: Date.parse('2026-12-15T13:00:00.000Z'),
                endMs: Date.parse('2026-12-15T13:01:00.000Z'),
              },
            ],
          };
        },
      );

      const res = await runCron();
      const json = res._json as RunJson;

      // The 07:00 CT minute's flow reaches every label from 08:00 ET on: the
      // 25 labels from 08:00 to 10:00 ET have no stored row (inserts), and
      // the 72 stored labels from 10:05 ET to the 16:00 ET close are each 50,000
      // cents (500.00) low in ncp (updates).
      expect(json.netFlowRepair.spy_flow.today).toMatchObject({
        outcome: 'evaluated',
        shortMinutes: 1,
        shortMinutesWithoutRest: 0,
        preOpenShortMinutes: 1,
        closeMinuteShort: false,
        tripped: true,
        // What the decision asked for, and what the statement did.
        wouldInsert: 25,
        wouldUpdate: 72,
        inserted: 25,
        updated: 72,
        largestNcp: { cents: 50_000 },
        // The short minute explains every change: none came without one.
        changedWithoutShort: false,
      });
      expect(json.netFlowRepair.qqq_flow.today.tripped).toBe(false);
      // One write, for the one tripped check: the inserts, then the updates,
      // each as the decision's row (label, cutoff, cents, volume).
      expect(mockWrite).toHaveBeenCalledTimes(1);
      const [date, source, rows] = mockWrite.mock.calls[0] as [
        string,
        string,
        { label: string; cutoffS: number; ncp: number }[],
      ];
      expect([date, source, rows.length]).toEqual([TODAY, 'spy_flow', 97]);
      // The first insert is the 08:00 ET label (13:00Z), a whole-window label
      // with a 300 s cutoff, holding REST's 07:00 CT minute (makeTick's values
      // in cents); the first update is the 10:05 ET label.
      expect(rows[0]).toEqual({
        label: '2026-12-15T13:00:00.000Z',
        cutoffS: 300,
        ncp: HEALTHY_NCP,
        npp: HEALTHY_NPP,
        netVolume: HEALTHY_CALL_VOL + HEALTHY_PUT_VOL,
      });
      expect(rows[25]?.label).toBe('2026-12-15T15:05:00.000Z');
      expect(repairAlerts()).toEqual([
        [
          expect.stringContaining(`spy_flow ${TODAY}`),
          alertContext('net_flow_repaired', 'spy_flow', 'today'),
        ],
      ]);
      expect(repairAlerts()[0]?.[0]).toContain('25 inserted, 72 updated');
      expect(repairAlerts()[0]?.[0]).toContain('wrote spy_flow');
      expect(repairAlerts()[0]?.[0]).not.toContain('report only');
      expect(repairAlerts()[0]?.[0]).not.toContain('re-check, look');
      expect(json.status).toBe('success');
    });

    it('a short minute REST has no row for ends the check rest_incomplete, with nothing read or written', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // SPY's flow is in 10:03 ET for REST but in 10:04 ET for the websocket,
      // with a 40 s silence over 10:03. 10:03 is short (REST has flow there);
      // 10:04 differs and sits next to it, so the neighbors rule adds it, and
      // REST has no row for it: check 5 skips the check.
      const restMs = Date.parse(healthyIso(TODAY));
      const baseWs = mockReadWs.getMockImplementation() ?? primedWsRead;
      mockReadWs.mockImplementation(
        async (
          tickers: readonly string[],
          startIso: string,
          endIso: string,
        ) => {
          const read = await baseWs(tickers, startIso, endIso);
          if (
            tickers.join() !== 'SPY' ||
            startIso !== netFlowSessionStartIso(TODAY)
          ) {
            return read;
          }
          return {
            buckets: [
              {
                startMs: restMs + 60_000,
                ncp: HEALTHY_NCP,
                npp: HEALTHY_NPP,
                callVol: HEALTHY_CALL_VOL,
                putVol: HEALTHY_PUT_VOL,
              },
            ],
            gaps: [{ startMs: restMs - 10_000, endMs: restMs + 30_000 }],
          };
        },
      );

      const res = await runCron();
      const json = res._json as RunJson;

      // Both minutes are short and REST has no row for 10:04 (ISO 15:04Z), so
      // the repair would have filled it with zeros. It stops before the stored
      // read and writes nothing.
      expect(json.netFlowRepair.spy_flow.today).toMatchObject({
        outcome: 'rest_incomplete',
        shortMinutes: 2,
        restMissingMinutes: 1,
        restFirstMissing: '2026-12-15T15:04:00.000Z',
      });
      expect(json.netFlowRepair.spy_flow.today).not.toHaveProperty('tripped');
      expect(mockReadStored).not.toHaveBeenCalledWith(TODAY, 'spy_flow');
      expect(mockWrite).not.toHaveBeenCalled();
      // QQQ's check, which runs after it, is unaffected.
      expect(json.netFlowRepair.qqq_flow.today.outcome).toBe('evaluated');
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
    });

    describe('check 5: a short minute REST has no flow for', () => {
      // Monday 2026-12-28, after the close. Friday 12-25 is a holiday, so the
      // looks are 12-24 (a half day: the close label's cutoff is 12:01:30 CT),
      // 12-23 and 12-22. December is on CST, so Central is UTC-6.
      const MONDAY = '2026-12-28';
      const HALF_DAY = '2026-12-24';
      const TUESDAY = '2026-12-22';
      const RUN = new Date('2026-12-28T22:00:00Z'); // 16:00 CT
      // What the email item says in its parentheses on the probe's case on a
      // full day: 12 short minutes, 11 of them without REST flow, the first at
      // 14:51 CT.
      const PROBE_COUNTS =
        'REST incomplete: 12 short minutes, 11 without REST flow, first 14:51 CT';

      /** Where REST's answer ends and the session's last minute, on a full day and on the half day. */
      const FULL_DAY = { endClock: '14:50:00', closeClock: '15:01:00' };
      const SHORT_DAY = { endClock: '11:50:00', closeClock: '12:01:00' };

      /**
       * The probe's case for `ticker` on `date`: REST agrees with the websocket
       * until a half-size minute at `endClock` and has nothing after it, and
       * the websocket was silent for 12 s inside that minute. `others` answers
       * for the other tickers of `date`, which are healthy otherwise.
       */
      function primeEndsEarly(
        ticker: 'SPY' | 'SPX',
        date: string,
        shape: { endClock: string; closeClock: string },
        others: Partial<Record<string, RestAnswer>> = {},
      ): void {
        const end = ct(date, shape.endClock);
        answerByTicker(
          date,
          {
            ...others,
            [ticker]: minutesTo(date, shape.endClock).map((t) =>
              tickOf(date, t, t === end ? HALF : FULL),
            ),
          },
          [restTick(date, healthyIso(date))],
        );
        setWs(
          ticker === 'SPX' ? 'SPX,SPXW' : ticker,
          date,
          sessionWs(date, shape.closeClock, [gapIn(date, shape.endClock)]),
        );
      }

      /** The one warning check 5 logs, and nothing else warned. */
      function expectSkipWarning(fields: {
        source: string;
        date: string;
        day: 'today' | 'previous';
        shortMinutes: number;
        restMissingMinutes: number;
        restFirstMissing: string;
      }): void {
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(fields, SKIP_MESSAGE);
      }

      it("SPY today on the probe's case ends rest_incomplete, with no stored read, no write and no alert", async () => {
        setUpDay(MONDAY, RUN);
        primeEndsEarly('SPY', MONDAY, FULL_DAY);

        const res = await runCron();
        const json = res._json as RunJson;

        // REST holds 08:30 to 14:50 CT (381 minutes) and nothing after. The
        // 14:50 minute is short, and so are the 11 after it, through the
        // neighbors rule: 14:51 to 15:01 CT, none of which REST has flow for.
        // The report carries that and nothing a decision would have set.
        expect(json.netFlowRepair.spy_flow.today).toEqual({
          date: MONDAY,
          outcome: 'rest_incomplete',
          restTicks: 381,
          restDuplicates: 0,
          restMisaligned: 0,
          restMalformed: 0,
          restFirst: ctIso(MONDAY, '08:30:00'),
          restLast: ctIso(MONDAY, '14:50:00'),
          restOtherDay: null,
          shortMinutes: 12,
          restMissingMinutes: 11,
          restFirstMissing: '2026-12-28T20:51:00.000Z',
        });
        expect(mockReadStored).not.toHaveBeenCalledWith(MONDAY, 'spy_flow');
        expect(mockWrite).not.toHaveBeenCalled();
        expect(repairAlerts()).toHaveLength(0);
        expect(Sentry.captureException).not.toHaveBeenCalled();
        expectSkipWarning({
          source: 'spy_flow',
          date: MONDAY,
          day: 'today',
          shortMinutes: 12,
          restMissingMinutes: 11,
          restFirstMissing: '2026-12-28T20:51:00.000Z',
        });
        // It never stops the run: the checks after it still evaluate.
        expect(json.netFlowRepair.qqq_flow.today.outcome).toBe('evaluated');
        expect(json.netFlowRepair.spx_flow.today.outcome).toBe('evaluated');
        expect(json.status).toBe('success');
        expect(json).not.toHaveProperty('message');
      });

      it('a REST answer cut off inside a minute, with a silence running into the next one, ends rest_incomplete and writes nothing on a day with no correction', async () => {
        setUpDay(MONDAY, RUN);
        // The websocket has a spike at 14:50 CT and is silent from 14:50:55 to
        // 14:51:10. REST agrees up to 14:49, holds a tenth of the spike at
        // 14:50 and nothing after it. Written, that tenth would move the labels
        // far enough to trip the day.
        const cut = ct(MONDAY, '14:50:00');
        const times = (n: number): Sums => ({
          ncp: n * FULL.ncp,
          npp: n * FULL.npp,
          callVol: n * FULL.callVol,
          putVol: n * FULL.putVol,
        });
        setRest(
          'SPY',
          MONDAY,
          minutesTo(MONDAY, '14:50:00').map((t) =>
            tickOf(MONDAY, t, t === cut ? times(10) : FULL),
          ),
        );
        const ws = sessionWs(MONDAY, '15:01:00', [
          { startMs: cut + 55_000, endMs: cut + 70_000 },
        ]);
        const buckets = ws.buckets.map((b) =>
          b.startMs === cut ? { startMs: cut, ...times(100) } : b,
        );
        setWs('SPY', MONDAY, { ...ws, buckets });
        // The labels add up the websocket's own minutes: no correction.
        setStored('spy_flow', MONDAY, storedFrom(MONDAY, buckets));

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spy_flow.today).toMatchObject({
          date: MONDAY,
          outcome: 'rest_incomplete',
          shortMinutes: 12,
          restMissingMinutes: 11,
          restFirstMissing: ctIso(MONDAY, '14:51:00'),
        });
        // Check 5 ended it, so check 6 never listed anything.
        expect(json.netFlowRepair.spy_flow.today).not.toHaveProperty(
          'unansweredMinutes',
        );
        expect(mockReadStored).not.toHaveBeenCalledWith(MONDAY, 'spy_flow');
        expect(mockWrite).not.toHaveBeenCalled();
        expect(repairAlerts()).toHaveLength(0);
        expectSkipWarning({
          source: 'spy_flow',
          date: MONDAY,
          day: 'today',
          shortMinutes: 12,
          restMissingMinutes: 11,
          restFirstMissing: ctIso(MONDAY, '14:51:00'),
        });
        expect(json.status).toBe('success');
      });

      it('SPY look 1 on the half day (close cutoff 12:01:30 CT) ends rest_incomplete, silent and no problem', async () => {
        setUpDay(MONDAY, RUN);
        primeEndsEarly('SPY', HALF_DAY, SHORT_DAY);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 1)).toMatchObject({
          date: HALF_DAY,
          outcome: 'rest_incomplete',
          look: 1,
          shortMinutes: 12,
          restMissingMinutes: 11,
          restFirstMissing: '2026-12-24T17:51:00.000Z',
        });
        // Look 1 is not a last look for a real source: a later look covers it.
        expect(reportOf(json, 'spy_flow', 1).lastLook).toBeUndefined();
        expect(mockReadStored).not.toHaveBeenCalledWith(HALF_DAY, 'spy_flow');
        expect(mockWrite).not.toHaveBeenCalled();
        expect(repairAlerts()).toHaveLength(0);
        expectSkipWarning({
          source: 'spy_flow',
          date: HALF_DAY,
          day: 'previous',
          shortMinutes: 12,
          restMissingMinutes: 11,
          restFirstMissing: '2026-12-24T17:51:00.000Z',
        });
        expect(reportOf(json, 'qqq_flow', 1).outcome).toBe('evaluated');
        expect(json.status).toBe('success');
        expect(json).not.toHaveProperty('message');
      });

      it("SPY look 3 on the probe's case is a lost last look: partial, one unchecked message, and the later checks still run", async () => {
        setUpDay(MONDAY, RUN);
        primeEndsEarly('SPY', TUESDAY, FULL_DAY);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
          date: TUESDAY,
          outcome: 'rest_incomplete',
          lastLook: true,
          shortMinutes: 12,
          restMissingMinutes: 11,
        });
        // The email item carries check 5's counts: 12 short minutes, 11 of them
        // without REST flow, the first at 14:51 CT (20:51Z on CST).
        expect(repairAlerts()).toEqual([
          uncheckedAlert([
            {
              source: 'spy_flow',
              date: TUESDAY,
              reason: PROBE_COUNTS,
            },
          ]),
        ]);
        expect(repairAlerts()[0]?.[0]).toContain(
          'spy_flow 2026-12-22 (REST incomplete: 12 short minutes, 11 without REST flow, first 14:51 CT)',
        );
        expect(json.status).toBe('partial');
        // The run message's problem item keeps the bare reason, and there is no
        // `stopped early`: check 5 never stops the run.
        expect(json.message).toBe(
          `net-flow repair: ${notReChecked('spy_flow', TUESDAY, 3, 'REST incomplete')}`,
        );
        expect(json.message).toBe(
          'net-flow repair: spy_flow 2026-12-22 look 3: not re-checked (REST incomplete)',
        );
        expect(json.message).not.toContain('stopped early');
        // QQQ look 3 (a complete answer) and SPX look 1 run after it and evaluate.
        expect(reportOf(json, 'qqq_flow', 3).outcome).toBe('evaluated');
        expect(reportOf(json, 'spx_flow', 1).outcome).toBe('evaluated');
        expect(json.netFlowRepair.spy_flow.today.outcome).toBe('evaluated');
        expect(mockReadWs).toHaveBeenCalledTimes(10);
        expect(mockReadStored).not.toHaveBeenCalledWith(TUESDAY, 'spy_flow');
        expect(mockWrite).not.toHaveBeenCalled();
      });

      it('a shadow check follows the same rule: spx_flow look 1 on the half day is named as a shadow check, with the shadow note', async () => {
        setUpDay(MONDAY, RUN);
        primeEndsEarly('SPX', HALF_DAY, SHORT_DAY);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spx_flow', 1)).toMatchObject({
          date: HALF_DAY,
          outcome: 'rest_incomplete',
          shadow: true,
          lastLook: true,
          shortMinutes: 12,
          restMissingMinutes: 11,
          restFirstMissing: '2026-12-24T17:51:00.000Z',
        });
        // The counts are the report's own (12, 11, 17:51Z), here at 11:51 CT.
        const alerts = repairAlerts();
        expect(alerts).toEqual([
          uncheckedAlert([
            {
              source: 'spx_flow',
              date: HALF_DAY,
              reason:
                'REST incomplete: 12 short minutes, 11 without REST flow, first 11:51 CT',
            },
          ]),
        ]);
        expect(alerts[0]?.[0]).toContain(
          'spx_flow (shadow) 2026-12-24 (REST incomplete: 12 short minutes, 11 without REST flow, first 11:51 CT)',
        );
        expect(alerts[0]?.[0]).toContain(
          'A shadow check reads and writes no flow_data, so for spx_flow only the report is missing.',
        );
        expect(json.status).toBe('partial');
        expect(json.message).toBe(
          `net-flow repair: ${notReChecked('spx_flow', HALF_DAY, 1, 'REST incomplete')}`,
        );
        expect(json.netFlowRepair.spx_flow.today.outcome).toBe('evaluated');
        expect(mockWrite).not.toHaveBeenCalled();
      });

      it('a missing minute before the open ends the check too, whatever the hour', async () => {
        setUpDay(MONDAY, RUN);
        // REST has a half-size tick at 08:09 CT and none at 08:10, where the
        // websocket has flow; the websocket was silent for 12 s inside 08:09.
        // 08:09 is short, 08:10 differs and joins it, and REST has nothing for it.
        setRest('SPY', MONDAY, [tickOf(MONDAY, ct(MONDAY, '08:09:00'), HALF)]);
        setWs('SPY', MONDAY, {
          buckets: [
            { startMs: ct(MONDAY, '08:09:00'), ...FULL },
            { startMs: ct(MONDAY, '08:10:00'), ...FULL },
          ],
          gaps: [gapIn(MONDAY, '08:09:00')],
        });

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spy_flow.today).toMatchObject({
          outcome: 'rest_incomplete',
          shortMinutes: 2,
          restMissingMinutes: 1,
          restFirstMissing: '2026-12-28T14:10:00.000Z',
        });
        expect(mockReadStored).not.toHaveBeenCalledWith(MONDAY, 'spy_flow');
        expect(mockWrite).not.toHaveBeenCalled();
        expect(repairAlerts()).toHaveLength(0);
        expect(json.status).toBe('success');
      });

      it.each([
        // The pre-open shape on look 3: the first minute without REST flow is
        // 08:10 CT, which pins a two-digit hour.
        ['08:09:00', '08:10'],
        // The first minute of the Central day: two digits for the hour, and 00,
        // not 24 or 0.
        ['00:04:00', '00:05'],
      ])(
        'a look-3 missing minute after the %s tick is named in the email as first %s CT',
        async (lastTick, first) => {
          setUpDay(MONDAY, RUN);
          // REST has a half-size tick at `lastTick` and none a minute later,
          // where the websocket has flow; the websocket was silent for 12 s
          // inside the first minute. The first is short, the second differs and
          // joins it, and REST has nothing for it.
          const next = new Date(ct(TUESDAY, lastTick) + 60_000);
          setRest('SPY', TUESDAY, [
            tickOf(TUESDAY, ct(TUESDAY, lastTick), HALF),
          ]);
          setWs('SPY', TUESDAY, {
            buckets: [
              { startMs: ct(TUESDAY, lastTick), ...FULL },
              { startMs: next.getTime(), ...FULL },
            ],
            gaps: [gapIn(TUESDAY, lastTick)],
          });

          const res = await runCron();
          const json = res._json as RunJson;

          expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
            outcome: 'rest_incomplete',
            lastLook: true,
            shortMinutes: 2,
            restMissingMinutes: 1,
            restFirstMissing: next.toISOString(),
          });
          expect(repairAlerts()).toEqual([
            uncheckedAlert([
              {
                source: 'spy_flow',
                date: TUESDAY,
                reason: `REST incomplete: 2 short minutes, 1 without REST flow, first ${first} CT`,
              },
            ]),
          ]);
          expect(repairAlerts()[0]?.[0]).toContain(
            `spy_flow 2026-12-22 (REST incomplete: 2 short minutes, 1 without REST flow, first ${first} CT)`,
          );
        },
      );

      it('only the REST incomplete item gains counts when it shares the message with another lost look: SPY look 3 incomplete, QQQ look 3 fetch failed', async () => {
        setUpDay(MONDAY, RUN);
        primeEndsEarly('SPY', TUESDAY, FULL_DAY, {
          QQQ: new Error('UW API 502: bad gateway'),
        });

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 3).outcome).toBe('rest_incomplete');
        expect(reportOf(json, 'qqq_flow', 3).outcome).toBe('fetch_failed');
        // One message, in plan order. The counts follow the first item only;
        // the REST fetch failed item reads as it did.
        expect(repairAlerts()).toEqual([
          uncheckedAlert([
            { source: 'spy_flow', date: TUESDAY, reason: PROBE_COUNTS },
            { source: 'qqq_flow', date: TUESDAY, reason: 'REST fetch failed' },
          ]),
        ]);
        expect(repairAlerts()[0]?.[0]).toContain(
          'the last re-check did not run for spy_flow 2026-12-22 (REST incomplete: 12 short minutes, 11 without REST flow, first 14:51 CT), qqq_flow 2026-12-22 (REST fetch failed).',
        );
        // The run message's problem items are unchanged: no counts in them.
        expect(json.status).toBe('partial');
        expect(json.message).toBe(
          `net-flow repair: ${notReChecked('spy_flow', TUESDAY, 3, 'REST incomplete')}, ${notReChecked('qqq_flow', TUESDAY, 3, 'REST fetch failed')}`,
        );
        expect(mockWrite).not.toHaveBeenCalled();
      });

      it('REST rows of all zeros from 14:51 CT end the check, beside a half-size 14:50 minute and its gap', async () => {
        setUpDay(MONDAY, RUN);
        const end = ct(MONDAY, '14:50:00');
        setRest('SPY', MONDAY, [
          ...minutesTo(MONDAY, '14:50:00').map((t) =>
            tickOf(MONDAY, t, t === end ? HALF : FULL),
          ),
          ...minutesTo(MONDAY, '15:01:00')
            .filter((t) => t > end)
            .map((t) => tickOf(MONDAY, t, ZERO)),
        ]);
        setWs(
          'SPY',
          MONDAY,
          sessionWs(MONDAY, '15:01:00', [gapIn(MONDAY, '14:50:00')]),
        );

        const res = await runCron();
        const json = res._json as RunJson;

        // The zero rows are REST's answer for 14:51 to 15:01, so 392 ticks, and
        // each counts as a minute REST has no flow for.
        expect(json.netFlowRepair.spy_flow.today).toMatchObject({
          outcome: 'rest_incomplete',
          restTicks: 392,
          shortMinutes: 12,
          restMissingMinutes: 11,
          restFirstMissing: '2026-12-28T20:51:00.000Z',
        });
        expect(mockReadStored).not.toHaveBeenCalledWith(MONDAY, 'spy_flow');
        expect(mockWrite).not.toHaveBeenCalled();
        expect(json.status).toBe('success');
      });

      it('the same zero rows beside a 14:50 minute that equals the websocket make no minute short, so the check evaluates', async () => {
        setUpDay(MONDAY, RUN);
        const end = ct(MONDAY, '14:50:00');
        setRest('SPY', MONDAY, [
          ...minutesTo(MONDAY, '14:50:00').map((t) => tickOf(MONDAY, t, FULL)),
          ...minutesTo(MONDAY, '15:01:00')
            .filter((t) => t > end)
            .map((t) => tickOf(MONDAY, t, ZERO)),
        ]);
        const read = sessionWs(MONDAY, '15:01:00', [gapIn(MONDAY, '14:50:00')]);
        setWs('SPY', MONDAY, read);
        setStored('spy_flow', MONDAY, storedFrom(MONDAY, read.buckets));

        const res = await runCron();
        const json = res._json as RunJson;

        // REST's zeros differ from the websocket's flow, but no minute starts a
        // short run (a short minute needs REST flow), so there is nothing to fill.
        expect(json.netFlowRepair.spy_flow.today).toMatchObject({
          outcome: 'evaluated',
          shortMinutes: 0,
          shortMinutesWithoutRest: 0,
          tripped: false,
        });
        expect(logger.warn).not.toHaveBeenCalled();
        expect(mockWrite).not.toHaveBeenCalled();
        expect(json.status).toBe('success');
      });

      it('a complete REST answer with the same websocket gap is evaluated: a gap alone does not fire the check', async () => {
        setUpDay(MONDAY, RUN);
        setRest(
          'SPY',
          MONDAY,
          minutesTo(MONDAY, '15:01:00').map((t) => tickOf(MONDAY, t, FULL)),
        );
        const read = sessionWs(MONDAY, '15:01:00', [gapIn(MONDAY, '14:50:00')]);
        setWs('SPY', MONDAY, read);
        setStored('spy_flow', MONDAY, storedFrom(MONDAY, read.buckets));

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spy_flow.today).toMatchObject({
          outcome: 'evaluated',
          shortMinutes: 0,
          tripped: false,
        });
        expect(mockReadStored).toHaveBeenCalledWith(MONDAY, 'spy_flow');
        expect(logger.warn).not.toHaveBeenCalled();
        expect(json.status).toBe('success');
      });

      it('a REST hole away from every gap does not stop a repair of the websocket outage elsewhere in the day', async () => {
        setUpDay(MONDAY, RUN);
        // The websocket lost most of 09:00 CT (a 12 s silence, half a minute's
        // flow), where REST has a minute far larger. REST has no row for 13:00
        // CT, where the websocket has flow and no silence is near.
        const BIG: Sums = {
          ncp: 50_000_000,
          npp: -20_000_000,
          callVol: 10_000,
          putVol: 5_000,
        };
        const WS_1300: Sums = {
          ncp: 77_700,
          npp: -33_300,
          callVol: 7,
          putVol: 3,
        };
        const at0900 = ct(MONDAY, '09:00:00');
        const at1300 = ct(MONDAY, '13:00:00');
        setRest(
          'SPY',
          MONDAY,
          minutesTo(MONDAY, '15:01:00')
            .filter((t) => t !== at1300)
            .map((t) => tickOf(MONDAY, t, t === at0900 ? BIG : FULL)),
        );
        const wsMinute = new Map<number, Sums>([
          [at0900, HALF],
          [at1300, WS_1300],
        ]);
        const read: WsDayRead = {
          buckets: minutesTo(MONDAY, '15:01:00').map((startMs) => ({
            startMs,
            ...(wsMinute.get(startMs) ?? FULL),
          })),
          gaps: [gapIn(MONDAY, '09:00:00')],
        };
        setWs('SPY', MONDAY, read);
        // What is stored is the websocket's own sums, 09:00 short included.
        setStored('spy_flow', MONDAY, storedFrom(MONDAY, read.buckets));

        const res = await runCron();
        const json = res._json as RunJson;

        // 09:00 is the one short minute; 13:00 differs but no silence is near it.
        expect(json.netFlowRepair.spy_flow.today).toMatchObject({
          outcome: 'evaluated',
          shortMinutes: 1,
          shortMinutesWithoutRest: 0,
          tripped: true,
        });
        expect(logger.warn).not.toHaveBeenCalled();
        // The labels from 10:00 ET (09:00 CT) to the 16:00 ET close are updated.
        expect(mockWrite).toHaveBeenCalledTimes(1);
        const [date, source, rows] = mockWrite.mock.calls[0] as [
          string,
          string,
          {
            label: string;
            cutoffS: number;
            ncp: number;
            npp: number;
            netVolume: number;
          }[],
        ];
        expect([date, source]).toEqual([MONDAY, 'spy_flow']);
        expect(rows).toHaveLength(73);
        // 10:00 ET's label (cutoff 09:01:30 CT): 08:30 to 08:59 and 09:01 from
        // the websocket, 09:00 from REST.
        expect(rows[0]).toEqual({
          label: '2026-12-28T15:00:00.000Z',
          cutoffS: 90,
          ncp: 31 * FULL.ncp + BIG.ncp,
          npp: 31 * FULL.npp + BIG.npp,
          netVolume:
            31 * (FULL.callVol + FULL.putVol) + BIG.callVol + BIG.putVol,
        });
        // The close label (cutoff 15:01:30 CT): the 390 websocket minutes of
        // 08:30 to 15:01 except 09:00 and 13:00, REST's 09:00, and the
        // websocket's own 13:00, which the hole did not take.
        expect(rows.at(-1)).toEqual({
          label: '2026-12-28T21:00:00.000Z',
          cutoffS: 90,
          ncp: 390 * FULL.ncp + BIG.ncp + WS_1300.ncp,
          npp: 390 * FULL.npp + BIG.npp + WS_1300.npp,
          netVolume:
            390 * (FULL.callVol + FULL.putVol) +
            BIG.callVol +
            BIG.putVol +
            WS_1300.callVol +
            WS_1300.putVol,
        });
      });

      it("on a holiday's run a look-3 rest_incomplete is silent: no last look, no alert, no problem", async () => {
        // Friday 2026-12-25 is closed; its looks are 12-24, 12-23 and 12-22.
        setUpDay('2026-12-25', new Date('2026-12-25T22:00:00Z'));
        primeEndsEarly('SPY', TUESDAY, FULL_DAY);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spy_flow.today.outcome).toBe('holiday');
        expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
          date: TUESDAY,
          outcome: 'rest_incomplete',
        });
        expect(reportOf(json, 'spy_flow', 3).lastLook).toBeUndefined();
        expect(repairAlerts()).toHaveLength(0);
        expect(mockWrite).not.toHaveBeenCalled();
        expect(json.status).toBe('success');
        expect(json).not.toHaveProperty('message');
      });
    });

    describe('check 6: a trading minute neither feed has an answer for', () => {
      // A Tuesday (`TODAY`) and the three trading days before it, all full days
      // on CST.
      const HOLE_MESSAGE =
        'fetch-net-flow-history: websocket gap with no REST flow in a trading minute';
      const HELD =
        "; the labels already differ from the websocket's totals, most likely from an earlier repair, so nothing was changed";

      /** SPY's minutes of a full day: 06:30 to 08:25 CT, then 08:30 to 15:01 CT. */
      const spyMinutes = (date: string): number[] => [
        ...minutesBetween(date, '06:30:00', '08:25:00'),
        ...minutesTo(date, '15:01:00'),
      ];
      /** `count` minutes from `clock`. */
      const stretch = (date: string, clock: string, count: number): number[] =>
        Array.from({ length: count }, (_, i) => ct(date, clock) + i * 60_000);
      const without = (
        minutes: number[],
        ...dropped: readonly number[][]
      ): number[] => {
        const gone = new Set(dropped.flat());
        return minutes.filter((m) => !gone.has(m));
      };
      const full = (minutes: number[]): WsDayRead['buckets'] =>
        minutes.map((startMs) => ({ startMs, ...FULL }));
      /** One silent stretch over each non-empty run of minutes. */
      const silences = (
        runs: readonly number[][],
      ): { startMs: number; endMs: number }[] =>
        runs.flatMap((run) => {
          const startMs = run[0];
          const last = run.at(-1);
          return startMs == null || last == null
            ? []
            : [{ startMs, endMs: last + 60_000 }];
        });

      /**
       * One source's day on `date`. `day` is every minute with flow. The
       * websocket missed each run of `outages` and was silent over it, REST's
       * answer lacks `restLacks`, and `flow_data`'s labels add up `stored`.
       */
      function primeOutage(a: {
        ticker?: 'SPY' | 'SPX';
        date: string;
        day: number[];
        outages: readonly number[][];
        restLacks: readonly number[];
        stored: number[];
      }): void {
        const ticker = a.ticker ?? 'SPY';
        setRest(
          ticker,
          a.date,
          without(a.day, [...a.restLacks]).map((t) => tickOf(a.date, t, FULL)),
        );
        setWs(ticker === 'SPX' ? 'SPX,SPXW' : ticker, a.date, {
          buckets: full(without(a.day, ...a.outages)),
          gaps: silences(a.outages),
        });
        setStored(
          ticker === 'SPX' ? 'spx_flow' : 'spy_flow',
          a.date,
          storedFrom(a.date, full(a.stored)),
        );
      }

      /** The stored-label reads of `source` on `date`. */
      const storedReads = (date: string, source: string) =>
        mockReadStored.mock.calls.filter(
          ([d, s]) => d === date && s === source,
        );

      interface WrittenRow {
        label: string;
        cutoffS: number;
        ncp: number;
        npp: number;
        netVolume: number;
      }

      /** Each write call's rows come back as updated, or as inserted when `stored` has no such label. */
      function answerWrites(stored: readonly StoredLabel[]): void {
        const have = new Set(stored.map((s) => s.labelMs));
        mockWrite.mockImplementation(
          async (_date: string, _source: string, rows: WrittenRow[]) => ({
            inserted: rows
              .filter((r) => !have.has(Date.parse(r.label)))
              .map((r) => r.label),
            updated: rows
              .filter((r) => have.has(Date.parse(r.label)))
              .map((r) => r.label),
          }),
        );
      }

      /** The rows of the one write so far. */
      function writtenRows(): WrittenRow[] {
        expect(mockWrite).toHaveBeenCalledTimes(1);
        return (mockWrite.mock.calls[0] as [string, string, WrittenRow[]])[2];
      }

      /** `stored` after `rows` were upserted into it. */
      function afterWrite(
        stored: readonly StoredLabel[],
        rows: readonly WrittenRow[],
      ): StoredLabel[] {
        const byLabel = new Map(stored.map((s) => [s.labelMs, s]));
        for (const row of rows) {
          byLabel.set(Date.parse(row.label), {
            labelMs: Date.parse(row.label),
            ncp: row.ncp,
            npp: row.npp,
            netVolume: row.netVolume,
          });
        }
        return [...byLabel.values()].sort((x, y) => x.labelMs - y.labelMs);
      }

      /** A later day's run, after its close: everything healthy until primed. */
      function nextRunOn(today: string): void {
        vi.clearAllMocks();
        mockWrite.mockResolvedValue({ inserted: [], updated: [] });
        setUpDay(today, new Date(`${today}T22:00:00Z`));
      }

      it.each([
        ['in the session', '09:00:00'],
        ['before the open', '07:10:00'],
      ])(
        'the bug, end to end, for an outage %s: the day was repaired and look 1 lacks the outage, so nothing is written',
        async (_when, clock) => {
          setUpDay(TODAY, AFTER_CLOSE);
          const day = spyMinutes(PREVIOUS);
          const lost = stretch(PREVIOUS, clock, 30);
          // The labels hold the whole day: an earlier run repaired the outage.
          primeOutage({
            date: PREVIOUS,
            day,
            outages: [lost],
            restLacks: lost,
            stored: day,
          });

          const res = await runCron();
          const json = res._json as RunJson;

          expect(reportOf(json, 'spy_flow', 1)).toEqual({
            date: PREVIOUS,
            outcome: 'rest_incomplete',
            look: 1,
            restTicks: 478,
            restDuplicates: 0,
            restMisaligned: 0,
            restMalformed: 0,
            restFirst: ctIso(PREVIOUS, '06:30:00'),
            restLast: ctIso(PREVIOUS, '15:01:00'),
            restOtherDay: null,
            shortMinutes: 0,
            unansweredMinutes: 30,
            firstUnanswered: ctIso(PREVIOUS, clock),
            heldCorrection: true,
          });
          expect(mockWrite).not.toHaveBeenCalled();
          expect(repairAlerts()).toHaveLength(0);
          expect(json.status).toBe('success');
          expect(json).not.toHaveProperty('message');
          expect(storedReads(PREVIOUS, 'spy_flow')).toHaveLength(1);
          expect(logger.warn).toHaveBeenCalledTimes(1);
          expect(logger.warn).toHaveBeenCalledWith(
            {
              source: 'spy_flow',
              date: PREVIOUS,
              day: 'previous',
              shortMinutes: 0,
              unansweredMinutes: 30,
              firstUnanswered: ctIso(PREVIOUS, clock),
              heldCorrection: true,
            },
            HOLE_MESSAGE,
          );
        },
      );

      it('a repaired day whose next answer covers a second outage but lacks the first changes nothing', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        const day = spyMinutes(PREVIOUS);
        const first = stretch(PREVIOUS, '09:00:00', 30);
        const second = stretch(PREVIOUS, '11:00:00', 20);
        // The first outage was repaired, the second not yet.
        primeOutage({
          date: PREVIOUS,
          day,
          outages: [first, second],
          restLacks: first,
          stored: without(day, second),
        });

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 1)).toMatchObject({
          outcome: 'rest_incomplete',
          shortMinutes: 20,
          unansweredMinutes: 30,
          firstUnanswered: ctIso(PREVIOUS, '09:00:00'),
          heldCorrection: true,
        });
        expect(mockWrite).not.toHaveBeenCalled();
        expect(repairAlerts()).toHaveLength(0);
        expect(json.status).toBe('success');
      });

      it.each([
        ['inside the outage', '09:12:00', '09:12'],
        ['at its start', '09:00:00', '09:00'],
        ['at its end', '09:29:00', '09:29'],
      ])(
        'a partial repair, with REST lacking one minute %s: the others are written and the email names the missing one',
        async (_where, holeClock, hhmm) => {
          setUpDay(TODAY, AFTER_CLOSE);
          const day = spyMinutes(TODAY);
          const lost = stretch(TODAY, '09:00:00', 30);
          const hole = ct(TODAY, holeClock);
          // Not repaired yet: the labels hold what the websocket saw.
          primeOutage({
            date: TODAY,
            day,
            outages: [lost],
            restLacks: [hole],
            stored: without(day, lost),
          });
          answerWrites(storedFrom(TODAY, full(without(day, lost))));

          const res = await runCron();
          const json = res._json as RunJson;

          const report = json.netFlowRepair.spy_flow.today;
          expect(report).toMatchObject({
            outcome: 'evaluated',
            shortMinutes: 29,
            shortMinutesWithoutRest: 0,
            unansweredMinutes: 1,
            firstUnanswered: new Date(hole).toISOString(),
            tripped: true,
            inserted: 0,
          });
          expect(report).not.toHaveProperty('heldCorrection');
          const rows = writtenRows();
          expect(report.updated).toBe(rows.length);
          // The close label: every minute of the day but the missing one.
          expect(rows.at(-1)?.ncp).toBe((day.length - 1) * FULL.ncp);
          expect(repairAlerts()).toEqual([
            [
              expect.stringMatching(
                new RegExp(
                  `; still missing: 1 minute with a websocket gap and no REST flow, first ${hhmm} CT$`,
                ),
              ),
              alertContext('net_flow_repaired', 'spy_flow', 'today'),
            ],
          ]);
          expect(repairAlerts()[0]?.[0]).not.toContain('rollup bug');
          expect(storedReads(TODAY, 'spy_flow')).toHaveLength(1);
          expect(logger.warn).toHaveBeenCalledTimes(1);
          expect(logger.warn).toHaveBeenCalledWith(
            {
              source: 'spy_flow',
              date: TODAY,
              day: 'today',
              shortMinutes: 29,
              unansweredMinutes: 1,
              firstUnanswered: new Date(hole).toISOString(),
            },
            HOLE_MESSAGE,
          );
          expect(json.status).toBe('success');
        },
      );

      it('after a partial repair, a look with the same hole writes nothing and emails on look 3, and a complete answer fills the minute in', async () => {
        const day = spyMinutes(TODAY);
        const lost = stretch(TODAY, '09:00:00', 30);
        const hole = ct(TODAY, '09:12:00');
        const outage = {
          date: TODAY,
          day,
          outages: [lost],
          restLacks: [hole],
        };

        // The day's own run repairs all but 09:12.
        setUpDay(TODAY, AFTER_CLOSE);
        const before = storedFrom(TODAY, full(without(day, lost)));
        primeOutage({ ...outage, stored: without(day, lost) });
        answerWrites(before);
        await runCron();
        const repaired = afterWrite(before, writtenRows());
        const partial = without(day, [hole]);
        expect(repaired.at(-1)?.ncp).toBe(partial.length * FULL.ncp);

        // The next day, look 1: the same hole. Nothing changes, no email.
        nextRunOn('2026-12-16');
        primeOutage({ ...outage, stored: partial });
        let json = (await runCron())._json as RunJson;
        expect(reportOf(json, 'spy_flow', 1)).toMatchObject({
          date: TODAY,
          outcome: 'rest_incomplete',
          heldCorrection: true,
        });
        expect(mockWrite).not.toHaveBeenCalled();
        expect(repairAlerts()).toHaveLength(0);
        expect(json.status).toBe('success');

        // Look 3: the same hole is the last chance.
        nextRunOn('2026-12-18');
        primeOutage({ ...outage, stored: partial });
        json = (await runCron())._json as RunJson;
        expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
          date: TODAY,
          outcome: 'rest_incomplete',
          lastLook: true,
        });
        expect(mockWrite).not.toHaveBeenCalled();
        expect(repairAlerts()).toEqual([
          uncheckedAlert([
            {
              source: 'spy_flow',
              date: TODAY,
              reason: `REST incomplete: 1 minute with a websocket gap and no REST flow, first 09:12 CT${HELD}`,
            },
          ]),
        ]);
        expect(json.status).toBe('partial');

        // A look whose answer is complete writes the minute, large enough here
        // to trip the day on its own.
        const BIG: Sums = {
          ncp: 50_000_000,
          npp: -20_000_000,
          callVol: 10_000,
          putVol: 5_000,
        };
        nextRunOn('2026-12-16');
        primeOutage({ ...outage, restLacks: [], stored: partial });
        setRest(
          'SPY',
          TODAY,
          day.map((t) => tickOf(TODAY, t, t === hole ? BIG : FULL)),
        );
        answerWrites(repaired);
        json = (await runCron())._json as RunJson;
        const report = reportOf(json, 'spy_flow', 1);
        expect(report).toMatchObject({ outcome: 'evaluated', tripped: true });
        expect(report).not.toHaveProperty('unansweredMinutes');
        expect(writtenRows().at(-1)?.ncp).toBe(
          partial.length * FULL.ncp + BIG.ncp,
        );
        expect(repairAlerts()[0]?.[0]).not.toContain('still missing');
      });

      it('an outage nobody answers is silent on today and looks 1 and 2, and emails on look 3 without stopping the run', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        for (const date of [TODAY, PREVIOUS, LOOK2, LOOK3]) {
          const day = spyMinutes(date);
          const lost = stretch(date, '09:00:00', 30);
          primeOutage({
            date,
            day,
            outages: [lost],
            restLacks: lost,
            stored: without(day, lost),
          });
        }

        const res = await runCron();
        const json = res._json as RunJson;

        for (const which of WHICH) {
          const report = reportOf(json, 'spy_flow', which);
          expect(report).toMatchObject({
            outcome: 'rest_incomplete',
            shortMinutes: 0,
            unansweredMinutes: 30,
          });
          expect(report).not.toHaveProperty('heldCorrection');
        }
        expect(mockWrite).not.toHaveBeenCalled();
        expect(repairAlerts()).toEqual([
          uncheckedAlert([
            {
              source: 'spy_flow',
              date: LOOK3,
              reason:
                'REST incomplete: 30 minutes with a websocket gap and no REST flow, first 09:00 CT',
            },
          ]),
        ]);
        expect(json.status).toBe('partial');
        expect(json.message).toBe(
          `net-flow repair: ${notReChecked('spy_flow', LOOK3, 3, 'REST incomplete')}`,
        );
        // Every later check still ran.
        expect(mockReadWs).toHaveBeenCalledTimes(10);
        expect(reportOf(json, 'qqq_flow', 3).outcome).toBe('evaluated');
      });

      it('a websocket dead from 14:30 CT and REST ending at 14:29: the seven missing labels are inserted, and a next answer lacking one minute still updates them', async () => {
        const day = spyMinutes(TODAY);
        const dead = minutesBetween(TODAY, '14:30:00', '15:01:00');
        const alive = without(day, dead);
        // The rollup wrote no label from 14:30 CT on.
        const before = storedFrom(TODAY, full(alive)).filter(
          (r) => r.labelMs < ct(TODAY, '14:30:00'),
        );
        const labels = [0, 5, 10, 15, 20, 25, 30].map((m) =>
          new Date(ct(TODAY, '14:30:00') + m * 60_000).toISOString(),
        );
        const feeds = (restLacks: number[], stored: StoredLabel[]) => {
          setRest(
            'SPY',
            TODAY,
            without(day, restLacks).map((t) => tickOf(TODAY, t, FULL)),
          );
          setWs('SPY', TODAY, {
            buckets: full(alive),
            gaps: [
              {
                startMs: ct(TODAY, '14:30:00'),
                endMs: ct(TODAY, '15:02:00'),
              },
            ],
          });
          setStored('spy_flow', TODAY, stored);
        };

        setUpDay(TODAY, AFTER_CLOSE);
        feeds(dead, before);
        answerWrites(before);
        let json = (await runCron())._json as RunJson;

        expect(json.netFlowRepair.spy_flow.today).toMatchObject({
          outcome: 'evaluated',
          shortMinutes: 0,
          unansweredMinutes: 32,
          firstUnanswered: ctIso(TODAY, '14:30:00'),
          tripped: true,
          inserted: 7,
          updated: 0,
        });
        const inserted = writtenRows();
        // Each holds the last known total.
        expect(inserted.map((r) => [r.label, r.ncp])).toEqual(
          labels.map((label) => [label, alive.length * FULL.ncp]),
        );
        expect(repairAlerts()[0]?.[0]).toContain(
          '; still missing: 32 minutes with a websocket gap and no REST flow, first 14:30 CT',
        );
        // Those rows equal the websocket's recompute, and the text names the
        // gap rather than a rollup bug.
        expect(repairAlerts()[0]?.[0]).not.toContain('rollup bug');

        // The next day's answer covers all but 14:40.
        const after = afterWrite(before, inserted);
        nextRunOn('2026-12-16');
        feeds([ct(TODAY, '14:40:00')], after);
        answerWrites(after);
        json = (await runCron())._json as RunJson;

        const report = reportOf(json, 'spy_flow', 1);
        expect(report).toMatchObject({
          outcome: 'evaluated',
          shortMinutes: 31,
          unansweredMinutes: 1,
          firstUnanswered: ctIso(TODAY, '14:40:00'),
          inserted: 0,
          updated: 7,
        });
        expect(report).not.toHaveProperty('heldCorrection');
        const updated = writtenRows();
        expect(updated.map((r) => r.label)).toEqual(labels);
        // The close label holds the day but 14:40, which REST lacks, and 15:01,
        // which ends after its 15:01:30 CT cutoff.
        expect(updated.at(-1)?.ncp).toBe((day.length - 2) * FULL.ncp);
      });

      it('a label written too early on a day never repaired, beside a hole: nothing is written, and the next complete answer repairs the day', async () => {
        const day = spyMinutes(PREVIOUS);
        const lost = stretch(PREVIOUS, '09:00:00', 30);
        const early = ctIso(PREVIOUS, '10:00:00');
        // The websocket's own totals, but for one label a minute short.
        const stored = storedFrom(PREVIOUS, full(without(day, lost))).map(
          (r) =>
            r.labelMs === Date.parse(early)
              ? { ...r, ncp: (r.ncp ?? 0) - FULL.ncp }
              : r,
        );
        const outage = {
          date: PREVIOUS,
          day,
          outages: [lost],
          stored: without(day, lost),
        };

        setUpDay(TODAY, AFTER_CLOSE);
        primeOutage({ ...outage, restLacks: [ct(PREVIOUS, '09:12:00')] });
        setStored('spy_flow', PREVIOUS, stored);
        let json = (await runCron())._json as RunJson;

        // The other 29 minutes would trip the day, but nothing is written.
        expect(reportOf(json, 'spy_flow', 1)).toMatchObject({
          outcome: 'rest_incomplete',
          shortMinutes: 29,
          unansweredMinutes: 1,
          heldCorrection: true,
        });
        expect(mockWrite).not.toHaveBeenCalled();

        nextRunOn('2026-12-16');
        primeOutage({ ...outage, restLacks: [] });
        setStored('spy_flow', PREVIOUS, stored);
        answerWrites(stored);
        json = (await runCron())._json as RunJson;

        const report = reportOf(json, 'spy_flow', 2);
        expect(report).toMatchObject({ outcome: 'evaluated', tripped: true });
        expect(report).not.toHaveProperty('unansweredMinutes');
        const rows = writtenRows();
        expect(rows.map((r) => r.label)).toContain(early);
        expect(rows.at(-1)?.ncp).toBe(day.length * FULL.ncp);
      });

      // The wording of each `REST incomplete` item check 6 ends a last look with.
      // `hole` is what REST lacks and the websocket missed; `short` is minutes the
      // websocket had 1 cent less of than REST, in a silence of their own.
      it.each<[string, [string, number], [string, number], boolean, string]>([
        [
          'one minute',
          ['09:12:00', 1],
          ['09:13:00', 0],
          false,
          '1 minute with a websocket gap and no REST flow, first 09:12 CT',
        ],
        [
          'several minutes',
          ['09:00:00', 30],
          ['09:30:00', 0],
          false,
          '30 minutes with a websocket gap and no REST flow, first 09:00 CT',
        ],
        [
          'with other short minutes',
          ['09:00:00', 1],
          ['09:01:00', 29],
          false,
          '1 minute with a websocket gap and no REST flow, first 09:00 CT; 29 other short minutes, all under the floor',
        ],
        [
          'with one other short minute',
          ['09:12:00', 1],
          ['09:13:00', 1],
          false,
          '1 minute with a websocket gap and no REST flow, first 09:12 CT; 1 other short minute, under the floor',
        ],
        [
          'on a held correction',
          ['09:12:00', 1],
          ['09:13:00', 0],
          true,
          `1 minute with a websocket gap and no REST flow, first 09:12 CT${HELD}`,
        ],
        [
          'on a held correction beside short minutes',
          ['09:00:00', 30],
          ['11:00:00', 20],
          true,
          `30 minutes with a websocket gap and no REST flow, first 09:00 CT${HELD}`,
        ],
      ])('the email item %s', async (_name, hole, short, held, wording) => {
        setUpDay(TODAY, AFTER_CLOSE);
        const day = spyMinutes(LOOK3);
        const missed = stretch(LOOK3, ...hole);
        const partly = stretch(LOOK3, ...short);
        const buckets = full(without(day, missed)).map((b) =>
          partly.includes(b.startMs) ? { ...b, ncp: b.ncp - 1 } : b,
        );
        setRest(
          'SPY',
          LOOK3,
          without(day, missed).map((t) => tickOf(LOOK3, t, FULL)),
        );
        setWs('SPY', LOOK3, {
          buckets,
          gaps: silences([missed, partly]),
        });
        setStored(
          'spy_flow',
          LOOK3,
          storedFrom(LOOK3, held ? full(day) : buckets),
        );

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
          outcome: 'rest_incomplete',
          shortMinutes: partly.length,
          unansweredMinutes: missed.length,
        });
        expect(repairAlerts()).toEqual([
          uncheckedAlert([
            {
              source: 'spy_flow',
              date: LOOK3,
              reason: `REST incomplete: ${wording}`,
            },
          ]),
        ]);
        expect(mockWrite).not.toHaveBeenCalled();
        expect(json.status).toBe('partial');
      });

      it('check 5 comes first: with a hole on the same day its outcome, report and wording are unchanged, and nothing stored is read', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        const hole = ct(LOOK3, '09:12:00');
        const end = ct(LOOK3, '14:50:00');
        // The probe's case (REST ends at a half-size 14:50 CT minute with a 12 s
        // gap), and a 09:12 CT minute neither feed has.
        setRest(
          'SPY',
          LOOK3,
          without(minutesTo(LOOK3, '14:50:00'), [hole]).map((t) =>
            tickOf(LOOK3, t, t === end ? HALF : FULL),
          ),
        );
        setWs('SPY', LOOK3, {
          buckets: full(without(minutesTo(LOOK3, '15:01:00'), [hole])),
          gaps: [...silences([[hole]]), gapIn(LOOK3, '14:50:00')],
        });

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 3)).toEqual({
          date: LOOK3,
          outcome: 'rest_incomplete',
          look: 3,
          lastLook: true,
          restTicks: 380,
          restDuplicates: 0,
          restMisaligned: 0,
          restMalformed: 0,
          restFirst: ctIso(LOOK3, '08:30:00'),
          restLast: ctIso(LOOK3, '14:50:00'),
          restOtherDay: null,
          shortMinutes: 12,
          restMissingMinutes: 11,
          restFirstMissing: ctIso(LOOK3, '14:51:00'),
        });
        expect(storedReads(LOOK3, 'spy_flow')).toHaveLength(0);
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          {
            source: 'spy_flow',
            date: LOOK3,
            day: 'previous',
            shortMinutes: 12,
            restMissingMinutes: 11,
            restFirstMissing: ctIso(LOOK3, '14:51:00'),
          },
          SKIP_MESSAGE,
        );
        expect(repairAlerts()).toEqual([
          uncheckedAlert([
            {
              source: 'spy_flow',
              date: LOOK3,
              reason:
                'REST incomplete: 12 short minutes, 11 without REST flow, first 14:51 CT',
            },
          ]),
        ]);
      });

      it('a shadow check that trips beside a hole says would write, with the missing minute before "report only"', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        const day = minutesTo(PREVIOUS, '15:01:00');
        const lost = stretch(PREVIOUS, '09:00:00', 30);
        primeOutage({
          ticker: 'SPX',
          date: PREVIOUS,
          day,
          outages: [lost],
          restLacks: [ct(PREVIOUS, '09:12:00')],
          stored: without(day, lost),
        });

        const res = await runCron();
        const json = res._json as RunJson;

        const report = reportOf(json, 'spx_flow', 1);
        expect(report).toMatchObject({
          outcome: 'evaluated',
          shadow: true,
          lastLook: true,
          shortMinutes: 29,
          unansweredMinutes: 1,
          tripped: true,
        });
        expect(report).not.toHaveProperty('heldCorrection');
        expect(report).not.toHaveProperty('inserted');
        expect(repairAlerts()).toEqual([
          [
            expect.stringMatching(
              /; still missing: 1 minute with a websocket gap and no REST flow, first 09:12 CT; report only; nothing written$/,
            ),
            alertContext('net_flow_repair_would_write', 'spx_flow', 1, {
              shadow: true,
            }),
          ],
        ]);
        expect(storedReads(PREVIOUS, 'spx_flow')).toHaveLength(0);
        expect(mockWrite).not.toHaveBeenCalled();
        expect(json.status).toBe('success');
      });

      it("a shadow check with a hole that doesn't trip ends rest_incomplete, and its last look emails with the shadow note", async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        const day = minutesTo(PREVIOUS, '15:01:00');
        const lost = stretch(PREVIOUS, '09:00:00', 30);
        primeOutage({
          ticker: 'SPX',
          date: PREVIOUS,
          day,
          outages: [lost],
          restLacks: lost,
          stored: without(day, lost),
        });

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spx_flow', 1)).toMatchObject({
          outcome: 'rest_incomplete',
          shadow: true,
          lastLook: true,
          unansweredMinutes: 30,
        });
        expect(repairAlerts()).toEqual([
          uncheckedAlert([
            {
              source: 'spx_flow',
              date: PREVIOUS,
              reason:
                'REST incomplete: 30 minutes with a websocket gap and no REST flow, first 09:00 CT',
            },
          ]),
        ]);
        expect(storedReads(PREVIOUS, 'spx_flow')).toHaveLength(0);
        expect(json.status).toBe('partial');
      });

      it('SPX has no trading minute before 08:30 CT: a silence there lists nothing', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        const day = minutesTo(PREVIOUS, '15:01:00');
        setRest(
          'SPX',
          PREVIOUS,
          day.map((t) => tickOf(PREVIOUS, t, FULL)),
        );
        setWs('SPX,SPXW', PREVIOUS, {
          buckets: full(day),
          gaps: [
            {
              startMs: Date.parse(netFlowSessionStartIso(PREVIOUS)),
              endMs: ct(PREVIOUS, '08:30:00'),
            },
          ],
        });

        const res = await runCron();
        const json = res._json as RunJson;

        const report = reportOf(json, 'spx_flow', 1);
        expect(report).toMatchObject({ outcome: 'evaluated', tripped: false });
        expect(report).not.toHaveProperty('unansweredMinutes');
        expect(logger.warn).not.toHaveBeenCalled();
      });

      it.each([
        [
          'a TransientDbError ends neon_unavailable and stops the later checks',
          blip(),
          'neon_unavailable',
        ],
        [
          'anything else is failed and the later checks run',
          new Error('stored read rejected'),
          'failed',
        ],
      ])(
        'the stored read rejected on a day with a hole: %s',
        async (_name, err, outcome) => {
          setUpDay(TODAY, AFTER_CLOSE);
          const day = spyMinutes(LOOK3);
          const lost = stretch(LOOK3, '09:00:00', 30);
          primeOutage({
            date: LOOK3,
            day,
            outages: [lost],
            restLacks: lost,
            stored: day,
          });
          failStoredRead('spy_flow', LOOK3, err);

          const res = await runCron();
          const json = res._json as RunJson;

          const report = reportOf(json, 'spy_flow', 3);
          // What check 6 listed is on the report whatever the outcome.
          expect(report).toMatchObject({
            outcome,
            shortMinutes: 0,
            unansweredMinutes: 30,
            firstUnanswered: ctIso(LOOK3, '09:00:00'),
          });
          expect(report).not.toHaveProperty('heldCorrection');
          expect(mockWrite).not.toHaveBeenCalled();
          expect(json.status).toBe('partial');
          // And the warning for a listed minute is logged, once.
          expect(
            vi
              .mocked(logger.warn)
              .mock.calls.filter(([, message]) => message === HOLE_MESSAGE),
          ).toEqual([
            [
              {
                source: 'spy_flow',
                date: LOOK3,
                day: 'previous',
                shortMinutes: 0,
                unansweredMinutes: 30,
                firstUnanswered: ctIso(LOOK3, '09:00:00'),
              },
              HOLE_MESSAGE,
            ],
          ]);
          if (outcome === 'neon_unavailable') {
            expect(mockReadWs).toHaveBeenCalledTimes(1);
            expect(reportOf(json, 'qqq_flow', 3).outcome).toBe(
              'neon_unavailable',
            );
            expect(repairAlerts()).toEqual([uncheckedAlert(LAST_LOOKS)]);
            expect(json.message).toContain('stopped early: Neon unavailable');
          } else {
            expect(reportOf(json, 'qqq_flow', 3).outcome).toBe('evaluated');
            expect(repairAlerts()).toEqual([
              [
                `net-flow repair failed spy_flow ${LOOK3} (look 3): stored read rejected. ${noLaterRun(LOOK3)}`,
                alertContext('net_flow_repair_failed', 'spy_flow', 3),
              ],
            ]);
            expect(json.message).toBe(
              `net-flow repair: spy_flow ${LOOK3} look 3: repair failed`,
            );
          }
        },
      );

      it('a normal SPY day, silent before 06:30 CT and from 08:26 to 08:29 CT, is evaluated with none of the new fields', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        const day = spyMinutes(TODAY);
        setRest(
          'SPY',
          TODAY,
          day.map((t) => tickOf(TODAY, t, FULL)),
        );
        // Each silence ends just inside the next minute that trades, which both
        // feeds have.
        setWs('SPY', TODAY, {
          buckets: full(day),
          gaps: [
            {
              startMs: Date.parse(netFlowSessionStartIso(TODAY)),
              endMs: ct(TODAY, '06:30:00') + 500,
            },
            {
              startMs: ct(TODAY, '08:26:00'),
              endMs: ct(TODAY, '08:30:00') + 500,
            },
          ],
        });
        setStored('spy_flow', TODAY, storedFrom(TODAY, full(day)));

        const res = await runCron();
        const json = res._json as RunJson;

        const report = json.netFlowRepair.spy_flow.today;
        expect(report).toMatchObject({
          outcome: 'evaluated',
          shortMinutes: 0,
          tripped: false,
        });
        expect(report).not.toHaveProperty('unansweredMinutes');
        expect(report).not.toHaveProperty('firstUnanswered');
        expect(report).not.toHaveProperty('heldCorrection');
        expect(storedReads(TODAY, 'spy_flow')).toHaveLength(1);
        expect(logger.warn).not.toHaveBeenCalled();
        expect(mockWrite).not.toHaveBeenCalled();
        expect(json.status).toBe('success');
      });
    });

    it('earlier days across a DST change read their own windows', async () => {
      // 2026-11-02 is the Monday after the clocks went back: look 1 (Friday
      // 10-30) and look 3 (Wednesday 10-28) are still on daylight time.
      setUpDay('2026-11-02', new Date('2026-11-02T22:00:00Z'));

      await runCron();

      expect(mockReadWs).toHaveBeenCalledWith(
        ['SPY'],
        '2026-10-30T04:00:00.000Z',
        '2026-10-30T20:02:00.000Z',
      );
      expect(mockReadWs).toHaveBeenCalledWith(
        ['SPY'],
        '2026-10-28T04:00:00.000Z',
        '2026-10-28T20:02:00.000Z',
      );
      expect(mockReadWs).toHaveBeenCalledWith(
        ['SPY'],
        '2026-11-02T05:00:00.000Z',
        '2026-11-02T21:02:00.000Z',
      );
    });

    it("the earlier days' fetches write no history rows", async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      // SPY and QQQ fetch three earlier days each, SPX (a shadow source) one.
      expect(mockUwPrevious).toHaveBeenCalledTimes(7);
      expect(mockSql).toHaveBeenCalledTimes(json.tickers);
      for (const call of mockSql.mock.calls) {
        expect(call[3]).toEqual([healthyIso(TODAY)]);
      }
    });

    // ── An earlier day's REST fetch fails ───────────────────────

    it('a failed look-1 or look-2 fetch is silent: a later look covers it, so there is no alert, no problem and no capture', async () => {
      for (const date of [PREVIOUS, LOOK2]) {
        vi.clearAllMocks();
        setUpDay(TODAY, AFTER_CLOSE);
        answerByTicker(date, { SPY: new Error('UW API 502: bad gateway') }, [
          restTick(date, healthyIso(date)),
        ]);

        const res = await runCron();
        const json = res._json as RunJson;

        const look = date === PREVIOUS ? 1 : 2;
        expect(reportOf(json, 'spy_flow', look)).toMatchObject({
          date,
          outcome: 'fetch_failed',
          restTicks: 0,
          restFirst: null,
        });
        expect(reportOf(json, 'spy_flow', look).lastLook).toBeUndefined();
        expect(json.netFlowRepair.spy_flow.today.outcome).toBe('evaluated');
        expect(reportOf(json, 'qqq_flow', look).outcome).toBe('evaluated');
        expect(repairAlerts()).toHaveLength(0);
        expect(Sentry.captureException).not.toHaveBeenCalled();
        expect(json.status).toBe('success');
        expect(json).not.toHaveProperty('message');
        // The failure is logged with the ticker and the day.
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ ticker: 'SPY', date }),
          expect.stringContaining('earlier-day UW fetch failed'),
        );
      }
    });

    it('a failed look-3 fetch is a lost last look: partial, one unchecked message naming REST fetch failed, nothing else', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      answerByTicker(LOOK3, { SPY: new Error('UW API 502: bad gateway') }, [
        restTick(LOOK3, healthyIso(LOOK3)),
      ]);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
        date: LOOK3,
        outcome: 'fetch_failed',
        restTicks: 0,
        lastLook: true,
      });
      expect(reportOf(json, 'qqq_flow', 3).outcome).toBe('evaluated');
      expect(repairAlerts()).toEqual([
        uncheckedAlert([
          { source: 'spy_flow', date: LOOK3, reason: 'REST fetch failed' },
        ]),
      ]);
      expect(repairAlerts()[0]?.[0]).not.toContain('23:00');
      expect(repairAlerts()[0]?.[0]).not.toContain('?date=');
      expect(json.status).toBe('partial');
      // No stop: the fetch failing is not an outage of Neon.
      expect(json.message).toBe(
        `net-flow repair: ${notReChecked('spy_flow', LOOK3, 3, 'REST fetch failed')}`,
      );
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('a healthy earlier day writes nothing and sends no alert', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of SOURCES) {
        for (const look of LOOKS) {
          expect(reportOf(json, source, look)).toMatchObject({
            outcome: 'evaluated',
            tripped: false,
            wouldInsert: 0,
            wouldUpdate: 0,
          });
        }
      }
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(mockWrite).not.toHaveBeenCalled();
    });

    // ── A tripped day is written; a failed write is sorted by whether Neon answered ──

    it('a tripped earlier day writes the inserts and updates and emails net_flow_repaired from the returned rows, naming its look', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      const first = primeTrip('qqq_flow', PREVIOUS);
      // The statement answers 1 inserted and 2 updated, though the decision
      // was 0 and 1: the alert and the counts are the statement's.
      mockWrite.mockResolvedValue({
        inserted: ['2026-12-14T15:00:00.000Z'],
        updated: ['2026-12-14T15:05:00.000Z', '2026-12-14T15:10:00.000Z'],
      });

      const res = await runCron();
      const json = res._json as RunJson;

      expect(mockWrite).toHaveBeenCalledTimes(1);
      expect(mockWrite).toHaveBeenCalledWith(PREVIOUS, 'qqq_flow', [
        {
          label: new Date(first.labelMs).toISOString(),
          cutoffS: expect.any(Number),
          ncp: 3_200_000_000,
          npp: HEALTHY_NPP,
          netVolume: HEALTHY_CALL_VOL + HEALTHY_PUT_VOL,
        },
      ]);
      expect(reportOf(json, 'qqq_flow', 1)).toMatchObject({
        outcome: 'evaluated',
        tripped: true,
        wouldInsert: 0,
        wouldUpdate: 1,
        inserted: 1,
        updated: 2,
        largestNcp: { label: expect.any(String), cents: 41_000_000 },
        shortMinutes: 0,
      });
      expect(reportOf(json, 'spy_flow', 1)).toMatchObject({
        tripped: false,
        inserted: 0,
        updated: 0,
      });
      expect(repairAlerts()).toEqual([
        [expect.any(String), alertContext('net_flow_repaired', 'qqq_flow', 1)],
      ]);
      const text = repairAlerts()[0]?.[0] ?? '';
      expect(text).toContain(
        `wrote qqq_flow ${PREVIOUS} (re-check, look 1 of 3)`,
      );
      expect(text).toContain('1 inserted, 2 updated');
      expect(text).toContain('+410000.00');
      expect(text).not.toContain('report only');
      expect(text).not.toContain('shadow');
      // A written trip is not a problem: the run stays a success.
      expect(json.status).toBe('success');
      expect(json).not.toHaveProperty('message');
    });

    it("an earlier day's tags carry its look, and today's alert has no look tag", async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      primeTrip('spy_flow', LOOK3);
      primeTrip('qqq_flow', TODAY);
      mockWrite.mockResolvedValue({ inserted: [], updated: ['x'] });

      await runCron();

      const contexts = repairAlerts().map(([, context]) => context) as {
        tags: Record<string, string>;
      }[];
      expect(contexts).toHaveLength(2);
      expect(contexts.map((c) => c.tags.repair_day)).toEqual([
        'previous',
        'today',
      ]);
      expect(contexts[0]?.tags.repair_look).toBe('3');
      expect(contexts[1]?.tags).not.toHaveProperty('repair_look');
    });

    it('a tripped day whose statement writes nothing sends no alert', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      primeTrip('qqq_flow', LOOK2);
      // The beforeEach default: the statement found every value already equal
      // (another run wrote them first), so it inserted and updated nothing.

      const res = await runCron();
      const json = res._json as RunJson;

      expect(mockWrite).toHaveBeenCalledTimes(1);
      expect(reportOf(json, 'qqq_flow', 2)).toMatchObject({
        outcome: 'evaluated',
        tripped: true,
        wouldUpdate: 1,
        inserted: 0,
        updated: 0,
      });
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
      expect(json).not.toHaveProperty('message');
    });

    it('a day that does not trip never calls the write', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.spy_flow.today.tripped).toBe(false);
      expect(reportOf(json, 'qqq_flow', 1).tripped).toBe(false);
      expect(mockWrite).not.toHaveBeenCalled();
      expect(repairAlerts()).toHaveLength(0);
    });

    it('a write rejected outright on look 2 is failed, says the next run re-checks it, and the later checks still run (R4)', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      primeTrip('spy_flow', LOOK2);
      mockWrite.mockRejectedValue(new Error('write rejected'));

      const res = await runCron();
      const json = res._json as RunJson;

      expect(mockWrite).toHaveBeenCalledTimes(1);
      expect(reportOf(json, 'spy_flow', 2)).toMatchObject({
        date: LOOK2,
        outcome: 'failed',
        error: 'write rejected',
      });
      // The failed check has no write counts: nothing it reports was written.
      expect(reportOf(json, 'spy_flow', 2).inserted).toBeUndefined();
      expect(reportOf(json, 'spy_flow', 2).lastLook).toBeUndefined();
      // A rejected write is not a Neon outage: every later check runs.
      expect(reportOf(json, 'qqq_flow', 2).outcome).toBe('evaluated');
      for (const source of [...SOURCES, 'spx_flow'] as const) {
        expect(json.netFlowRepair[source].today.outcome).toBe('evaluated');
      }
      expect(mockReadWs).toHaveBeenCalledTimes(10);
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair failed spy_flow ${LOOK2} (look 2): write rejected. ${nextRun(LOOK2)}`,
          alertContext('net_flow_repair_failed', 'spy_flow', 2),
        ],
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: spy_flow ${LOOK2} look 2: repair failed`,
      );
    });

    it('a write rejected outright on look 3 is the last chance: its alert says no later run looks at the day', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      primeTrip('spy_flow', LOOK3);
      mockWrite.mockRejectedValue(new Error('write rejected'));

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
        outcome: 'failed',
        error: 'write rejected',
        lastLook: true,
      });
      // It has its own alert; the unchecked message is for checks that did not run.
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair failed spy_flow ${LOOK3} (look 3): write rejected. ${noLaterRun(LOOK3)}`,
          alertContext('net_flow_repair_failed', 'spy_flow', 3),
        ],
      ]);
      expect(mockReadWs).toHaveBeenCalledTimes(10);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: spy_flow ${LOOK3} look 3: repair failed`,
      );
    });

    it("a rejected write of today's labels says the next run re-checks today", async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      primeTrip('qqq_flow', TODAY);
      mockWrite.mockRejectedValue(new Error('write rejected'));

      const res = await runCron();
      const json = res._json as RunJson;

      expect(mockWrite).toHaveBeenCalledTimes(1);
      expect(json.netFlowRepair.qqq_flow.today.outcome).toBe('failed');
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair failed qqq_flow ${TODAY} (today): write rejected. ${nextRun(TODAY)}`,
          alertContext('net_flow_repair_failed', 'qqq_flow', 'today'),
        ],
      ]);
    });

    describe('a write Neon did not answer', () => {
      const ABORT = new Error(
        'Error connecting to database: TimeoutError: The operation was aborted due to timeout',
      );

      it('on look 2 is write_uncertain: one warning, the later checks stop without a read, and the run stays a success', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        primeTrip('spy_flow', LOOK2);
        mockWrite.mockRejectedValue(ABORT);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 2)).toMatchObject({
          date: LOOK2,
          outcome: 'write_uncertain',
          error: ABORT.message,
          tripped: true,
          wouldUpdate: 1,
        });
        // Nothing is claimed about what the statement did.
        expect(reportOf(json, 'spy_flow', 2).inserted).toBeUndefined();
        expect(reportOf(json, 'spy_flow', 2).updated).toBeUndefined();
        // The three last looks ran before it; every check after it is skipped.
        for (const report of [
          reportOf(json, 'qqq_flow', 2),
          reportOf(json, 'spy_flow', 1),
          reportOf(json, 'qqq_flow', 1),
          reportOf(json, 'spy_flow', 'today'),
          reportOf(json, 'qqq_flow', 'today'),
          reportOf(json, 'spx_flow', 'today'),
        ]) {
          expect(report.outcome).toBe('neon_unavailable');
        }
        expect(mockReadWs).toHaveBeenCalledTimes(4);
        expect(mockReadStored).toHaveBeenCalledTimes(3);
        expect(mockWrite).toHaveBeenCalledTimes(1);
        // One warning: it may have landed, and the next look will say nothing
        // if it did. Not an error, and not the failed alert.
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair: spy_flow ${LOOK2} (look 2): the save did not answer (${ABORT.message}); it may have landed. ${nextRun(LOOK2)}`,
            alertContext('net_flow_repair_write_uncertain', 'spy_flow', 2),
          ],
        ]);
        expect(Sentry.captureException).not.toHaveBeenCalled();
        expect(json.status).toBe('success');
        expect(json.message).toBe(
          'net-flow repair: stopped early: Neon unavailable',
        );
      });

      it('on look 3 is the last chance: its warning says so, it is a problem, and the last looks it stopped are lost', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        primeTrip('spy_flow', LOOK3);
        mockWrite.mockRejectedValue(ABORT);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
          outcome: 'write_uncertain',
          lastLook: true,
        });
        for (const report of [
          reportOf(json, 'qqq_flow', 3),
          reportOf(json, 'spx_flow', 1),
          json.netFlowRepair.spy_flow.today,
        ]) {
          expect(report.outcome).toBe('neon_unavailable');
        }
        expect(mockReadWs).toHaveBeenCalledTimes(1);
        // Its own warning, then the one message for the last looks the stop
        // cost; spy_flow look 3 ran, so it is not among them.
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair: spy_flow ${LOOK3} (look 3): the save did not answer (${ABORT.message}); it may have landed. ${noLaterRun(LOOK3)}`,
            alertContext('net_flow_repair_write_uncertain', 'spy_flow', 3),
          ],
          uncheckedAlert([
            { source: 'qqq_flow', date: LOOK3 },
            { source: 'spx_flow', date: PREVIOUS },
          ]),
        ]);
        expect(json.status).toBe('partial');
        expect(json.message).toBe(
          `net-flow repair: spy_flow ${LOOK3} look 3: save did not answer, ${notReChecked('qqq_flow', LOOK3, 3)}, ${notReChecked('spx_flow', PREVIOUS, 1)}, stopped early: Neon unavailable`,
        );
      });

      it('on today is a warning that the next run re-checks today, and the run stays a success', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        primeTrip('qqq_flow', TODAY);
        mockWrite.mockRejectedValue(ABORT);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.qqq_flow.today.outcome).toBe(
          'write_uncertain',
        );
        expect(json.netFlowRepair.spx_flow.today.outcome).toBe(
          'neon_unavailable',
        );
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair: qqq_flow ${TODAY} (today): the save did not answer (${ABORT.message}); it may have landed. ${nextRun(TODAY)}`,
            alertContext(
              'net_flow_repair_write_uncertain',
              'qqq_flow',
              'today',
            ),
          ],
        ]);
        expect(json.status).toBe('success');
        expect(json.message).toBe(
          'net-flow repair: stopped early: Neon unavailable',
        );
      });

      it('is the same when the rejection is a TransientDbError', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        primeTrip('spy_flow', LOOK2);
        const transient = blip();
        mockWrite.mockRejectedValue(transient);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 2)).toMatchObject({
          outcome: 'write_uncertain',
          error: transient.message,
        });
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair: spy_flow ${LOOK2} (look 2): the save did not answer (${transient.message}); it may have landed. ${nextRun(LOOK2)}`,
            alertContext('net_flow_repair_write_uncertain', 'spy_flow', 2),
          ],
        ]);
        expect(json.message).toBe(
          'net-flow repair: stopped early: Neon unavailable',
        );
      });
    });

    // ── The alert's last sentence, per day and per kind of check ──

    it('a detail that already ends in a full stop gets no second one', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      primeTrip('spy_flow', LOOK2);
      mockWrite.mockRejectedValue(new Error('write rejected.'));

      await runCron();

      expect(repairAlerts()[0]?.[0]).toBe(
        `net-flow repair failed spy_flow ${LOOK2} (look 2): write rejected. ${nextRun(LOOK2)}`,
      );
    });

    it('a rejection with an empty message still says what failed', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      primeTrip('spy_flow', LOOK2);
      mockWrite.mockRejectedValue(new Error(''));

      const res = await runCron();
      const json = res._json as RunJson;

      expect(repairAlerts()[0]?.[0]).toBe(
        `net-flow repair failed spy_flow ${LOOK2} (look 2): unknown error. ${nextRun(LOOK2)}`,
      );
      // The report's own `error` field is no emptier than the alert.
      expect(reportOf(json, 'spy_flow', 2)).toMatchObject({
        outcome: 'failed',
        error: 'unknown error',
      });
    });

    it('names the day it is about by its date, so a Monday run says the Friday', async () => {
      // Monday 2026-12-14: look 1 is Friday 2026-12-11.
      const MONDAY = '2026-12-14';
      const FRIDAY = '2026-12-11';
      setUpDay(MONDAY, new Date('2026-12-14T22:00:00Z'));
      failStoredRead('spy_flow', FRIDAY, new Error('stored read rejected'));

      await runCron();

      expect(repairAlerts()).toEqual([
        [
          `net-flow repair failed spy_flow ${FRIDAY} (look 1): stored read rejected. ${nextRun(FRIDAY)}`,
          alertContext('net_flow_repair_failed', 'spy_flow', 1),
        ],
      ]);
    });

    it('a failed shadow check of look 1 is its last look and says so; a failed shadow check of today says the next run re-checks it', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      failWsRead('SPX,SPXW', PREVIOUS, new Error('ws read rejected'));
      failWsRead('SPX,SPXW', TODAY, new Error('ws read rejected'));

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spx_flow', 1)).toMatchObject({
        outcome: 'failed',
        shadow: true,
        lastLook: true,
      });
      expect(json.netFlowRepair.spx_flow.today).toMatchObject({
        outcome: 'failed',
        shadow: true,
      });
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair failed spx_flow ${PREVIOUS} (look 1) ${SHADOW_NOTE}: ws read rejected. ${noLaterRun(PREVIOUS)}`,
          alertContext('net_flow_repair_failed', 'spx_flow', 1, {
            shadow: true,
          }),
        ],
        [
          `net-flow repair failed spx_flow ${TODAY} (today) ${SHADOW_NOTE}: ws read rejected. ${nextRun(TODAY)}`,
          alertContext('net_flow_repair_failed', 'spx_flow', 'today', {
            shadow: true,
          }),
        ],
      ]);
    });

    it('a skipped look 3 is the last chance: no REST ticks says no later run looks at the day', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      answerByTicker(LOOK3, { SPY: [] }, [restTick(LOOK3, healthyIso(LOOK3))]);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
        outcome: 'no_rest_ticks',
        lastLook: true,
      });
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair skipped spy_flow ${LOOK3} (look 3): no REST ticks. ${noLaterRun(LOOK3)}`,
          alertContext('net_flow_repair_skipped', 'spy_flow', 3),
        ],
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: spy_flow ${LOOK3} look 3: no REST ticks`,
      );
    });

    it('a skipped look 1 says the next run re-checks it', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      answerByTicker(PREVIOUS, { SPY: [] }, [
        restTick(PREVIOUS, healthyIso(PREVIOUS)),
      ]);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spy_flow', 1).outcome).toBe('no_rest_ticks');
      expect(repairAlerts()).toEqual([
        [
          `net-flow repair skipped spy_flow ${PREVIOUS} (look 1): no REST ticks. ${nextRun(PREVIOUS)}`,
          alertContext('net_flow_repair_skipped', 'spy_flow', 1),
        ],
      ]);
    });

    // ── Which run is the last to see a day ──────────────────────

    it('a holiday run keeps the order of the checks and has no last look, so a lost look 3 is silent', async () => {
      setUpDay('2026-12-25', new Date('2026-12-25T22:00:00Z'));
      answerByTicker(
        '2026-12-22',
        { SPY: new Error('UW API 502: bad gateway') },
        [restTick('2026-12-22', healthyIso('2026-12-22'))],
      );

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spy_flow', 3)).toMatchObject({
        date: '2026-12-22',
        outcome: 'fetch_failed',
      });
      expect(reportOf(json, 'spy_flow', 3).lastLook).toBeUndefined();
      // Today is a holiday: no read; the earlier days read in the usual order.
      expect(mockReadWs.mock.calls.map(([, startIso]) => startIso)).toEqual([
        netFlowSessionStartIso('2026-12-22'),
        netFlowSessionStartIso('2026-12-24'),
        netFlowSessionStartIso('2026-12-23'),
        netFlowSessionStartIso('2026-12-23'),
        netFlowSessionStartIso('2026-12-24'),
        netFlowSessionStartIso('2026-12-24'),
      ]);
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
      expect(json).not.toHaveProperty('message');
    });

    it.each([
      // Monday 2026-12-28 closes at 16:00 ET = 21:00Z; the cutoff is 21:01:30Z
      // and a last look starts 15 min after it.
      ['21:16:29.999Z', false],
      ['21:16:30.000Z', true],
    ])(
      'a manual run at %s is a last look run only from the close cutoff plus 15 min: a lost look 3 is lost: %s',
      async (clock, isLost) => {
        setUpDay('2026-12-28', new Date(`2026-12-28T${clock}`));
        answerByTicker(
          '2026-12-22',
          { SPY: new Error('UW API 502: bad gateway') },
          [restTick('2026-12-22', healthyIso('2026-12-22'))],
        );

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 3).outcome).toBe('fetch_failed');
        expect(reportOf(json, 'spy_flow', 3).lastLook).toBe(
          isLost ? true : undefined,
        );
        if (isLost) {
          expect(repairAlerts()).toEqual([
            uncheckedAlert([
              {
                source: 'spy_flow',
                date: '2026-12-22',
                reason: 'REST fetch failed',
              },
            ]),
          ]);
          expect(json.status).toBe('partial');
        } else {
          expect(repairAlerts()).toHaveLength(0);
          expect(json.status).toBe('success');
        }
      },
    );

    // ── The time budget ─────────────────────────────────────────

    const BUDGET_MS = 150_000;

    /** The websocket read of `tickers` on `date` moves the clock on by `ms` before it answers. */
    function advanceClockDuringRead(
      tickers: string,
      date: string,
      ms: number,
    ): void {
      const base = mockReadWs.getMockImplementation() ?? primedWsRead;
      mockReadWs.mockImplementation(
        async (list: readonly string[], startIso: string, endIso: string) => {
          if (
            list.join() === tickers &&
            startIso === netFlowSessionStartIso(date)
          ) {
            vi.setSystemTime(Date.now() + ms);
          }
          return base(list, startIso, endIso);
        },
      );
    }

    it('records, in repairStartMs, how long after the handler began the repair did', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();

      // A frozen clock: nothing in the history part moved it.
      expect((res._json as RunJson).repairStartMs).toBe(0);
    });

    it('stops starting checks once the run has used the budget: every later check is out_of_time, silent when none is a last look', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // SPX look 1 is the third check, and the last of the last looks.
      advanceClockDuringRead('SPX,SPXW', PREVIOUS, BUDGET_MS);
      // A look-1 fetch that failed is `out_of_time` all the same: the budget is
      // tested first.
      answerByTicker(PREVIOUS, { SPY: new Error('UW API 502: bad gateway') }, [
        restTick(PREVIOUS, healthyIso(PREVIOUS)),
      ]);

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of SOURCES) {
        expect(reportOf(json, source, 3).outcome).toBe('evaluated');
      }
      expect(reportOf(json, 'spx_flow', 1).outcome).toBe('evaluated');
      for (const report of [
        reportOf(json, 'spy_flow', 2),
        reportOf(json, 'qqq_flow', 2),
        reportOf(json, 'spy_flow', 1),
        reportOf(json, 'qqq_flow', 1),
        reportOf(json, 'spy_flow', 'today'),
        reportOf(json, 'qqq_flow', 'today'),
        reportOf(json, 'spx_flow', 'today'),
      ]) {
        expect(report.outcome).toBe('out_of_time');
      }
      // The REST counts are recorded as on any other outcome.
      expect(reportOf(json, 'qqq_flow', 2).restTicks).toBe(1);
      expect(mockReadWs).toHaveBeenCalledTimes(3);
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
      expect(json.message).toBe('net-flow repair: stopped early: out of time');
    });

    it.each([
      [BUDGET_MS - 1, 'evaluated'],
      [BUDGET_MS, 'out_of_time'],
    ])(
      'the budget is spent at exactly 150 s: after %i ms the next check is %s',
      async (ms, outcome) => {
        setUpDay(TODAY, AFTER_CLOSE);
        advanceClockDuringRead('SPX,SPXW', PREVIOUS, ms);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(reportOf(json, 'spy_flow', 2).outcome).toBe(outcome);
        expect(json.netFlowRepair.spx_flow.today.outcome).toBe(outcome);
      },
    );

    it('a history part that used the whole budget loses every check: the three last looks are named once, with the reason out of time', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      const ticks = [restTick(TODAY, healthyIso(TODAY))];
      let advanced = false;
      mockUwFetch.mockImplementation(async () => {
        if (!advanced) {
          advanced = true;
          vi.setSystemTime(Date.now() + BUDGET_MS);
        }
        return ticks;
      });

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.repairStartMs).toBe(BUDGET_MS);
      for (const source of [...SOURCES, 'spx_flow'] as const) {
        const { today, previous } = json.netFlowRepair[source];
        for (const report of [today, ...previous]) {
          expect(report.outcome).toBe('out_of_time');
        }
      }
      expect(mockReadWs).not.toHaveBeenCalled();
      expect(mockReadStored).not.toHaveBeenCalled();
      // The earlier-day fetches were made before the first check.
      expect(mockUwPrevious).toHaveBeenCalledTimes(7);
      expect(repairAlerts()).toEqual([
        uncheckedAlert(
          LAST_LOOKS.map((l) => ({ ...l, reason: 'out of time' })),
        ),
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: ${lostLastLookItems('out of time').join(', ')}, stopped early: out of time`,
      );
    });

    it('the budget is tested before the Neon stop: a check after both is out_of_time, and the run names the first cause', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // SPY look 3, the first check: the read moves the clock past the budget
      // and then hits a Neon blip.
      const base = mockReadWs.getMockImplementation() ?? primedWsRead;
      mockReadWs.mockImplementation(
        async (list: readonly string[], startIso: string, endIso: string) => {
          if (
            list.join() === 'SPY' &&
            startIso === netFlowSessionStartIso(LOOK3)
          ) {
            vi.setSystemTime(Date.now() + BUDGET_MS);
            throw blip();
          }
          return base(list, startIso, endIso);
        },
      );

      const res = await runCron();
      const json = res._json as RunJson;

      expect(reportOf(json, 'spy_flow', 3).outcome).toBe('neon_unavailable');
      for (const report of [
        reportOf(json, 'qqq_flow', 3),
        reportOf(json, 'spx_flow', 1),
        json.netFlowRepair.spy_flow.today,
      ]) {
        expect(report.outcome).toBe('out_of_time');
      }
      expect(repairAlerts()).toEqual([
        uncheckedAlert([
          { source: 'spy_flow', date: LOOK3, reason: 'Neon unavailable' },
          { source: 'qqq_flow', date: LOOK3, reason: 'out of time' },
          { source: 'spx_flow', date: PREVIOUS, reason: 'out of time' },
        ]),
      ]);
      expect(json.message).toBe(
        `net-flow repair: ${notReChecked('spy_flow', LOOK3, 3)}, ${notReChecked('qqq_flow', LOOK3, 3, 'out of time')}, ${notReChecked('spx_flow', PREVIOUS, 1, 'out of time')}, stopped early: Neon unavailable`,
      );
    });

    // ── The run's status ────────────────────────────────────────

    it("the run's status is the worse of the two parts", async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      mockUwPrevious.mockRejectedValue(new Error('UW API 503: down'));

      const partial = (await runCron())._json as RunJson;

      // History success, repair partial: only the last looks are problems,
      // the rest are retried by later runs.
      expect(partial.status).toBe('partial');
      expect(partial.message).toBe(
        `net-flow repair: ${lostLastLookItems('REST fetch failed').join(', ')}`,
      );
      expect(repairAlerts()).toEqual([
        uncheckedAlert(
          LAST_LOOKS.map((l) => ({ ...l, reason: 'REST fetch failed' })),
        ),
      ]);

      vi.clearAllMocks();
      mockUwFetch.mockRejectedValue(new Error('UW API 503: down'));
      const error = (await runCron())._json as RunJson;

      // Every history fetch failing, repair partial.
      expect(error.status).toBe('error');
      expect(error.message).toBe(
        `${error.tickers} of ${error.tickers} tickers failed; net-flow repair: ${lostLastLookItems('REST fetch failed').join(', ')}`,
      );
    });
  });
});
