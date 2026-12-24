// @vitest-environment node

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mockRequest,
  mockResponse,
  cronHealthEvent,
  isCronHealthCall,
} from './helpers';
import { isTradingDay, priorTradingDay } from '../../src/data/marketHours.js';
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

vi.mock('../_lib/db.js', () => ({
  getDb: vi.fn(() => mockSql),
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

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
    // `mockUwPrevious` (the previous-day re-check's calls).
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

const TODAY = '2026-12-15';
const PREVIOUS = '2026-12-14';
const AFTER_CLOSE = new Date('2026-12-15T22:00:00Z'); // 16:00 CT
const BEFORE_CLOSE = new Date('2026-12-15T21:15:00Z'); // 15:15 CT

type Ticks = readonly Record<string, unknown>[];
type RestAnswer = Ticks | Error;
type Day = 'today' | 'previous';
type Source = 'spy_flow' | 'qqq_flow';
const SOURCES: readonly Source[] = ['spy_flow', 'qqq_flow'];
const DAYS: readonly Day[] = ['today', 'previous'];

interface RepairReport {
  date: string;
  outcome: string;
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
  // `spx_flow` is checked in shadow until its start date (`shadow: true`).
  netFlowRepair: Record<Source | 'spx_flow', Record<Day, RepairReport>>;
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

/** The mock that answers `date`'s REST path: today's route or the previous day's. */
function restRoute(date: string): typeof mockUwFetch {
  return date === guardToday() ? mockUwFetch : mockUwPrevious;
}

/** One answer for every ticker of `date`'s REST route. */
function primeRest(date: string, ticks: Ticks): void {
  restRoute(date).mockResolvedValue(ticks);
}

/** An answer for `date`'s route that depends on the ticker in the path. */
function answerByTicker(
  date: string,
  perTicker: Partial<Record<string, RestAnswer>>,
  fallback: Ticks,
): void {
  restRoute(date).mockImplementation(async (_apiKey: string, path: string) => {
    const ticker = /\/stock\/([A-Z]+)\//.exec(path)?.[1] ?? '';
    const answer = perTicker[ticker] ?? fallback;
    if (answer instanceof Error) throw answer;
    return answer;
  });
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
 * A run on `today` at `now`, with today (when it trades) and its previous
 * trading day both healthy. Returns the previous trading day.
 */
function setUpDay(today: string, now: Date): string {
  mockCronGuard.mockReturnValue({ apiKey: 'test-key', today });
  vi.setSystemTime(now);
  const previous = priorTradingDay(today);
  if (isTradingDay(today)) primeHealthyDay(today);
  else primeRest(today, []);
  primeHealthyDay(previous);
  return previous;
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

function alertContext(
  kind: string,
  source: Source | 'spx_flow',
  day: Day,
  opts: { shadow?: boolean } = {},
) {
  return {
    level: kind === 'net_flow_repair_failed' ? 'error' : 'warning',
    tags: {
      component: 'rollups',
      alert: kind,
      source,
      repair_day: day,
      ...(opts.shadow === true && { shadow: 'true' }),
    },
    fingerprint: ['net-flow-repair', kind, source],
  };
}

/**
 * The owner's next step after a previous-day check that did not run, written
 * out here so a change to the sentence cannot pass by changing the cron and
 * this file together: run the cron again, then rebuild that day's features,
 * because build-features' daily run of the day has passed by then and
 * tomorrow's run looks at tomorrow's previous day, not at `date`.
 */
function rerunNote(date: string): string {
  return `To retry, run fetch-net-flow-history again in Vercel before 23:00 CT today, then run build-features with ?date=${date} (its daily run has already passed).`;
}

/**
 * The one message per run for previous-day checks that Neon cost, as
 * `captureMessage` receives it: the text, then the context. `lost` is in
 * `NET_FLOW_SOURCES` order; the `source` tag joins it with `,`, the text with
 * `, `. Unlike every other alert it is not per source and day, so its
 * fingerprint has no source. A lost shadow check is marked `(shadow)` in the
 * text and gets its own closing sentence: it reads and writes no `flow_data`,
 * so "stays as its own run left it" does not apply to it. `shadow` names the
 * lost sources that were shadow checks; it defaults to `spx_flow`, which is a
 * shadow check in every test that leaves its start date at `'not_yet'`.
 */
function uncheckedAlert(
  lost: readonly (Source | 'spx_flow')[],
  date: string,
  shadow: readonly (Source | 'spx_flow')[] = lost.filter(
    (s) => s === 'spx_flow',
  ),
) {
  const real = lost.filter((s) => !shadow.includes(s));
  const shadowed = lost.filter((s) => shadow.includes(s));
  const names = lost
    .map((s) => (shadow.includes(s) ? `${s} (shadow)` : s))
    .join(', ');
  const forReal = shadowed.length > 0 ? ` for ${real.join(', ')}` : '';
  const stays =
    real.length === 0 ? '' : ` ${date} stays as its own run left it${forReal}.`;
  const note =
    shadowed.length === 0
      ? ''
      : ` A shadow check reads and writes no flow_data, so for ${shadowed.join(', ')} only the report is missing.`;
  return [
    `net-flow repair: the next-day re-check of ${date} did not run for ${names}: Neon unavailable.${stays}${note} ${rerunNote(date)}`,
    {
      level: 'warning',
      tags: {
        component: 'rollups',
        alert: 'net_flow_repair_unchecked',
        source: lost.join(','),
        repair_day: 'previous',
      },
      fingerprint: ['net-flow-repair', 'net_flow_repair_unchecked'],
    },
  ];
}

/** The run message's item for a previous-day check lost to Neon. */
function notReChecked(source: Source | 'spx_flow'): string {
  return `${source} ${PREVIOUS} previous: not re-checked (Neon unavailable)`;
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
    // The guard's date is a Saturday: today is a silent holiday, and the
    // previous trading day (a Friday) is a healthy, silent re-check.
    primeHealthyDay(priorTradingDay(GUARD.today));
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
    it('evaluates both sources on both days and records it in the metadata', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(res._status).toBe(200);
      expect(json.status).toBe('success');
      expect(json).not.toHaveProperty('message');
      // The report holds every source the net-flow map names, not a
      // hard-coded set; spx_flow's reports are the next tests'.
      expect(Object.keys(json.netFlowRepair).sort()).toEqual(
        Object.keys(NET_FLOW_SOURCES).sort(),
      );
      for (const source of SOURCES) {
        for (const day of DAYS) {
          expect(json.netFlowRepair[source][day]).toMatchObject({
            date: day === 'today' ? TODAY : PREVIOUS,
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
          expect(mockReadStored).toHaveBeenCalledWith(
            day === 'today' ? TODAY : PREVIOUS,
            source,
          );
        }
      }
      expect(mockWrite).not.toHaveBeenCalled();
      expect(mockReadStored).toHaveBeenCalledTimes(
        SOURCES.length * DAYS.length,
      );
      expect(json.netFlowRepair.spy_flow.today.restFirst).toBe(
        healthyIso(TODAY),
      );
      expect(json.netFlowRepair.qqq_flow.previous.restLast).toBe(
        healthyIso(PREVIOUS),
      );
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
    });

    it('reads each ticker over the window its day needs', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      await runCron();

      // ET midnight (EST) to the end of the minute holding the 16:00 ET
      // close label's cutoff (16:01:30).
      for (const [tickers, date] of [
        [['SPY'], TODAY],
        [['QQQ'], TODAY],
        [['SPX', 'SPXW'], TODAY],
        [['SPY'], PREVIOUS],
        [['QQQ'], PREVIOUS],
        [['SPX', 'SPXW'], PREVIOUS],
      ] as const) {
        expect(mockReadWs).toHaveBeenCalledWith(
          tickers,
          `${date}T05:00:00.000Z`,
          `${date}T21:02:00.000Z`,
        );
      }
      expect(mockReadWs).toHaveBeenCalledTimes(6);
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

      it('is checked in shadow until its start: both days evaluated against the websocket rebuild, flagged, with no flow_data read or write', async () => {
        setUpDay(TODAY, AFTER_CLOSE);

        const res = await runCron();
        const json = res._json as RunJson;

        for (const day of DAYS) {
          expect(json.netFlowRepair.spx_flow[day]).toMatchObject({
            date: day === 'today' ? TODAY : PREVIOUS,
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
            expect(json.netFlowRepair[source][day]).not.toHaveProperty(
              'shadow',
            );
          }
          // A shadow check never writes, so its report has no write counts.
          expect(json.netFlowRepair.spx_flow[day]).not.toHaveProperty(
            'inserted',
          );
          expect(json.netFlowRepair.spx_flow[day]).not.toHaveProperty(
            'updated',
          );
        }
        expect(json.status).toBe('success');
        expect(json).not.toHaveProperty('message');
        expect(repairAlerts()).toHaveLength(0);
        expect(mockWrite).not.toHaveBeenCalled();
        // Both days fetch and read like SPY and QQQ, on SPX and SPXW together.
        expect(mockUwPrevious).toHaveBeenCalledTimes(3);
        expect(mockUwPrevious).toHaveBeenCalledWith(
          'test-key',
          `/stock/SPX/net-prem-ticks?date=${PREVIOUS}`,
        );
        for (const date of [PREVIOUS, TODAY]) {
          expect(mockReadWs).toHaveBeenCalledWith(
            ['SPX', 'SPXW'],
            `${date}T05:00:00.000Z`,
            `${date}T21:02:00.000Z`,
          );
        }
        // The stored rows of spx_flow are the REST cron's: a shadow check never reads them.
        expect(spxStoredReads()).toHaveLength(0);
        expect(mockReadStored).toHaveBeenCalledTimes(4);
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
            `net-flow repair skipped spx_flow ${TODAY} (today) ${SHADOW_NOTE}: no REST ticks`,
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
        mockReadWs.mockImplementation(
          async (tickers: readonly string[], startIso: string) => {
            if (
              tickers.join() === 'SPX,SPXW' &&
              startIso === netFlowSessionStartIso(TODAY)
            ) {
              throw new Error('ws read rejected');
            }
            return primedWsRead(tickers, startIso);
          },
        );

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spx_flow.today).toMatchObject({
          outcome: 'failed',
          shadow: true,
          error: 'ws read rejected',
        });
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair failed spx_flow ${TODAY} (today) ${SHADOW_NOTE}: ws read rejected`,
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

      it('a shadow day lost to a Neon outage is a lost re-check like SPY and QQQ, named in map order', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        // The third check is spx_flow previous, a shadow check: its websocket read blips.
        mockReadWs.mockImplementation(
          async (tickers: readonly string[], startIso: string) => {
            if (
              tickers.join() === 'SPX,SPXW' &&
              startIso === netFlowSessionStartIso(PREVIOUS)
            ) {
              throw new TransientDbError(new Error('fetch failed'));
            }
            return primedWsRead(tickers, startIso);
          },
        );

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spy_flow.previous.outcome).toBe('evaluated');
        expect(json.netFlowRepair.qqq_flow.previous.outcome).toBe('evaluated');
        expect(json.netFlowRepair.spx_flow.previous).toMatchObject({
          outcome: 'neon_unavailable',
          shadow: true,
        });
        for (const source of ['spy_flow', 'qqq_flow', 'spx_flow'] as const) {
          expect(json.netFlowRepair[source].today.outcome).toBe(
            'neon_unavailable',
          );
        }
        expect(repairAlerts()).toEqual([
          uncheckedAlert(['spx_flow'], PREVIOUS),
        ]);
        expect(json.status).toBe('partial');
        expect(json.message).toBe(
          `net-flow repair: ${notReChecked('spx_flow')}, stopped early: Neon unavailable`,
        );
      });

      it('the unchecked message marks a lost shadow check and says only its report is missing', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        // The third check is spx_flow previous, a shadow check: its websocket read blips.
        mockReadWs.mockImplementation(
          async (tickers: readonly string[], startIso: string) => {
            if (
              tickers.join() === 'SPX,SPXW' &&
              startIso === netFlowSessionStartIso(PREVIOUS)
            ) {
              throw new TransientDbError(new Error('fetch failed'));
            }
            return primedWsRead(tickers, startIso);
          },
        );

        await runCron();

        const [text, context] = repairAlerts()[0] ?? [];
        expect(repairAlerts()).toHaveLength(1);
        // Written out, so a change to the shadow mark cannot pass by changing the helper too.
        expect(text).toBe(
          `net-flow repair: the next-day re-check of ${PREVIOUS} did not run for spx_flow (shadow): Neon unavailable. A shadow check reads and writes no flow_data, so for spx_flow only the report is missing. To retry, run fetch-net-flow-history again in Vercel before 23:00 CT today, then run build-features with ?date=${PREVIOUS} (its daily run has already passed).`,
        );
        expect(text).not.toContain('stays as its own run left it');
        expect(context).toMatchObject({ tags: { source: 'spx_flow' } });
      });

      it('with every re-check lost, the unchecked message keeps its line for the real checks and marks the shadow one', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        // The first check is spy_flow previous, and its first read is the websocket's.
        mockReadWs.mockRejectedValueOnce(
          new TransientDbError(new Error('fetch failed')),
        );

        await runCron();

        const [text, context] = repairAlerts()[0] ?? [];
        expect(repairAlerts()).toHaveLength(1);
        expect(text).toBe(
          `net-flow repair: the next-day re-check of ${PREVIOUS} did not run for spy_flow, qqq_flow, spx_flow (shadow): Neon unavailable. ${PREVIOUS} stays as its own run left it for spy_flow, qqq_flow. A shadow check reads and writes no flow_data, so for spx_flow only the report is missing. To retry, run fetch-net-flow-history again in Vercel before 23:00 CT today, then run build-features with ?date=${PREVIOUS} (its daily run has already passed).`,
        );
        // The tag names the sources only; the mark is in the text.
        expect(context).toMatchObject({
          tags: { source: 'spy_flow,qqq_flow,spx_flow' },
        });
      });

      it('on a Monday, the unchecked message names the previous trading day (Friday) to rebuild', async () => {
        const FRIDAY = '2026-12-11';
        setUpDay('2026-12-14', new Date('2026-12-14T22:00:00Z'));
        mockReadWs.mockRejectedValueOnce(
          new TransientDbError(new Error('fetch failed')),
        );

        await runCron();

        expect(repairAlerts()).toEqual([
          uncheckedAlert(['spy_flow', 'qqq_flow', 'spx_flow'], FRIDAY),
        ]);
        expect(repairAlerts()[0]?.[0]).toContain(
          `then run build-features with ?date=${FRIDAY} (its daily run has already passed).`,
        );
      });

      it('past its start, a lost spx_flow re-check is a real one and carries no shadow mark', async () => {
        setSpxCheckFrom(PREVIOUS);
        setUpDay(TODAY, AFTER_CLOSE);
        mockReadWs.mockRejectedValueOnce(
          new TransientDbError(new Error('fetch failed')),
        );

        await runCron();

        const [text] = repairAlerts()[0] ?? [];
        expect(repairAlerts()).toEqual([
          uncheckedAlert(['spy_flow', 'qqq_flow', 'spx_flow'], PREVIOUS, []),
        ]);
        expect(text).toBe(
          `net-flow repair: the next-day re-check of ${PREVIOUS} did not run for spy_flow, qqq_flow, spx_flow: Neon unavailable. ${PREVIOUS} stays as its own run left it. To retry, run fetch-net-flow-history again in Vercel before 23:00 CT today, then run build-features with ?date=${PREVIOUS} (its daily run has already passed).`,
        );
        expect(text).not.toContain('shadow');
      });

      it('with a start date on today, checks the previous day in shadow and today against the stored rows', async () => {
        setSpxCheckFrom(TODAY);
        setUpDay(TODAY, AFTER_CLOSE);
        // The REST answer is SPX's own, not SPXW's: SPXW's is empty today.
        answerByTicker(TODAY, { SPXW: [] }, [
          restTick(TODAY, healthyIso(TODAY)),
        ]);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spx_flow.previous).toMatchObject({
          date: PREVIOUS,
          outcome: 'evaluated',
          shadow: true,
        });
        expect(json.netFlowRepair.spx_flow.today).toMatchObject({
          date: TODAY,
          outcome: 'evaluated',
          restTicks: 1,
          tripped: false,
        });
        expect(json.netFlowRepair.spx_flow.today).not.toHaveProperty('shadow');
        expect(spxStoredReads()).toEqual([[TODAY, 'spx_flow']]);
        expect(repairAlerts()).toHaveLength(0);
        expect(json.status).toBe('success');
      });

      it('with a start date on the previous day, checks both days against the stored rows', async () => {
        setSpxCheckFrom(PREVIOUS);
        setUpDay(TODAY, AFTER_CLOSE);

        const res = await runCron();
        const json = res._json as RunJson;

        for (const day of DAYS) {
          expect(json.netFlowRepair.spx_flow[day]).toMatchObject({
            date: day === 'today' ? TODAY : PREVIOUS,
            outcome: 'evaluated',
            restTicks: 1,
          });
          expect(json.netFlowRepair.spx_flow[day]).not.toHaveProperty('shadow');
        }
        expect(spxStoredReads()).toEqual([
          [PREVIOUS, 'spx_flow'],
          [TODAY, 'spx_flow'],
        ]);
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
        // Only the real spx_flow check writes: the previous day is a shadow check.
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
      expect(json.netFlowRepair.spy_flow.previous.outcome).toBe('evaluated');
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
          expect.stringContaining(`qqq_flow ${TODAY}`),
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
          expect.stringContaining(`qqq_flow ${TODAY}`),
          alertContext('net_flow_repair_skipped', 'qqq_flow', 'today'),
        ],
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: qqq_flow ${TODAY} today: no REST ticks`,
      );
    });

    it('a holiday stays silent and still records the REST answer', async () => {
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
        expect(json.netFlowRepair[source].previous).toMatchObject({
          date: '2026-12-24',
          outcome: 'evaluated',
        });
      }
    });

    it('a rejected repair read gives partial with net_flow_repair_failed (R4)', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      mockReadWs.mockImplementation(
        async (tickers: readonly string[], startIso: string) => {
          if (
            tickers.join() === 'QQQ' &&
            startIso === netFlowSessionStartIso(TODAY)
          ) {
            throw new Error('ws read rejected');
          }
          return primedWsRead(tickers, startIso);
        },
      );

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.qqq_flow.today).toMatchObject({
        outcome: 'failed',
        error: 'ws read rejected',
      });
      expect(json.netFlowRepair.spy_flow.today.outcome).toBe('evaluated');
      expect(json.netFlowRepair.qqq_flow.previous.outcome).toBe('evaluated');
      expect(repairAlerts()).toEqual([
        [
          expect.stringContaining('ws read rejected'),
          alertContext('net_flow_repair_failed', 'qqq_flow', 'today'),
        ],
      ]);
      expect(repairAlerts()[0]?.[0]).toContain(`qqq_flow ${TODAY}`);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: qqq_flow ${TODAY} today: repair failed`,
      );
    });

    it('a rejected stored-label read is reported the same way', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      mockReadStored.mockImplementation(
        async (date: string, source: string) => {
          if (date === PREVIOUS && source === 'spy_flow') {
            throw new Error('stored read rejected');
          }
          return primedStoredRead(date);
        },
      );

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.spy_flow.previous).toMatchObject({
        outcome: 'failed',
        error: 'stored read rejected',
      });
      expect(repairAlerts()).toEqual([
        [
          expect.stringContaining('stored read rejected'),
          alertContext('net_flow_repair_failed', 'spy_flow', 'previous'),
        ],
      ]);
      expect(json.status).toBe('partial');
    });

    it('reports a rejection that is not an Error by its text', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // The stored reads go spy previous, qqq previous, then spy_flow today's:
      // let the first two answer, and reject the third.
      mockReadStored
        .mockImplementationOnce(() => primedStoredRead(PREVIOUS))
        .mockImplementationOnce(() => primedStoredRead(PREVIOUS))
        .mockRejectedValueOnce('stored read down');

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

    it('checks the previous day first: the reads go SPY, QQQ, SPX previous, then SPY, QQQ, SPX today', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(
        mockReadWs.mock.calls.map(([tickers, startIso]) => [tickers, startIso]),
      ).toEqual([
        [['SPY'], netFlowSessionStartIso(PREVIOUS)],
        [['QQQ'], netFlowSessionStartIso(PREVIOUS)],
        [['SPX', 'SPXW'], netFlowSessionStartIso(PREVIOUS)],
        [['SPY'], netFlowSessionStartIso(TODAY)],
        [['QQQ'], netFlowSessionStartIso(TODAY)],
        [['SPX', 'SPXW'], netFlowSessionStartIso(TODAY)],
      ]);
      // spx_flow's shadow checks read no stored labels.
      expect(mockReadStored.mock.calls).toEqual([
        [PREVIOUS, 'spy_flow'],
        [PREVIOUS, 'qqq_flow'],
        [TODAY, 'spy_flow'],
        [TODAY, 'qqq_flow'],
      ]);
      // The metadata keeps its shape: per source, `today` and `previous`.
      expect(json.netFlowRepair.spy_flow.today.date).toBe(TODAY);
      expect(json.netFlowRepair.qqq_flow.previous.date).toBe(PREVIOUS);
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
    });

    it('a Neon blip on the first check (spy_flow previous) loses every re-check, alerts once and stops the rest', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      const blip = new TransientDbError(new Error('fetch failed'));
      // The first check is spy_flow previous, and its first read is the websocket's.
      mockReadWs.mockRejectedValueOnce(blip);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(res._status).toBe(200);
      // spx_flow's shadow checks are checks like the others: lost with them.
      for (const source of [...SOURCES, 'spx_flow'] as const) {
        for (const day of DAYS) {
          const report = json.netFlowRepair[source][day];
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
        netFlowSessionStartIso(PREVIOUS),
        expect.any(String),
      );
      expect(mockReadStored).not.toHaveBeenCalled();
      // One message for the run, naming every source, not one per source.
      expect(repairAlerts()).toEqual([
        uncheckedAlert(['spy_flow', 'qqq_flow', 'spx_flow'], PREVIOUS),
      ]);
      expect(Sentry.captureException).not.toHaveBeenCalled();
      // One warning names the check and the error.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        { err: blip, source: 'spy_flow', date: PREVIOUS, day: 'previous' },
        expect.stringContaining('Neon'),
      );
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: ${notReChecked('spy_flow')}, ${notReChecked('qqq_flow')}, ${notReChecked('spx_flow')}, stopped early: Neon unavailable`,
      );
      // The history rows were stored all the same.
      expect(mockSql).toHaveBeenCalledTimes(json.tickers);
    });

    it('a Neon blip on the second check (qqq_flow previous) loses only that re-check', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      mockReadWs.mockImplementation(
        async (tickers: readonly string[], startIso: string) => {
          if (
            tickers.join() === 'QQQ' &&
            startIso === netFlowSessionStartIso(PREVIOUS)
          ) {
            throw new TransientDbError(new Error('fetch failed'));
          }
          return primedWsRead(tickers, startIso);
        },
      );

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.spy_flow.previous.outcome).toBe('evaluated');
      for (const report of [
        json.netFlowRepair.qqq_flow.previous,
        json.netFlowRepair.spx_flow.previous,
        json.netFlowRepair.spy_flow.today,
        json.netFlowRepair.qqq_flow.today,
        json.netFlowRepair.spx_flow.today,
      ]) {
        expect(report.outcome).toBe('neon_unavailable');
      }
      // spy previous read both; qqq previous read the websocket and stopped.
      expect(mockReadWs).toHaveBeenCalledTimes(2);
      expect(mockReadStored.mock.calls).toEqual([[PREVIOUS, 'spy_flow']]);
      expect(repairAlerts()).toEqual([
        uncheckedAlert(['qqq_flow', 'spx_flow'], PREVIOUS),
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: ${notReChecked('qqq_flow')}, ${notReChecked('spx_flow')}, stopped early: Neon unavailable`,
      );
    });

    it("a Neon blip on the fourth check (spy_flow today) is silent: today's re-check comes tomorrow", async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      mockReadStored.mockImplementation(
        async (date: string, source: string) => {
          if (source === 'spy_flow' && date === TODAY) {
            throw new TransientDbError(new Error('fetch failed'));
          }
          return primedStoredRead(date);
        },
      );

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of [...SOURCES, 'spx_flow'] as const) {
        expect(json.netFlowRepair[source].previous.outcome).toBe('evaluated');
        expect(json.netFlowRepair[source].today.outcome).toBe(
          'neon_unavailable',
        );
      }
      // The three previous checks and spy today read the websocket; qqq and spx today did not.
      expect(mockReadWs).toHaveBeenCalledTimes(4);
      expect(mockReadStored.mock.calls).toEqual([
        [PREVIOUS, 'spy_flow'],
        [PREVIOUS, 'qqq_flow'],
        [TODAY, 'spy_flow'],
      ]);
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
      expect(json.message).toBe(
        'net-flow repair: stopped early: Neon unavailable',
      );
    });

    it("a Neon blip on the fifth check (qqq_flow today) is silent, stops spx_flow's today check and shows in the run message", async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      const blip = new TransientDbError(new Error('fetch failed'));
      mockReadStored.mockImplementation(
        async (date: string, source: string) => {
          if (source === 'qqq_flow' && date === TODAY) throw blip;
          return primedStoredRead(date);
        },
      );

      const res = await runCron();
      const json = res._json as RunJson;

      // The first four checks are as they were; the fifth is `neon_unavailable`
      // and the sixth, the spx_flow shadow check, is skipped with it.
      for (const source of [...SOURCES, 'spx_flow'] as const) {
        expect(json.netFlowRepair[source].previous.outcome).toBe('evaluated');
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
      expect(mockReadStored).toHaveBeenCalledTimes(4);
      expect(repairAlerts()).toHaveLength(0);
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        { err: blip, source: 'qqq_flow', date: TODAY, day: 'today' },
        expect.stringContaining('Neon'),
      );
      expect(json.status).toBe('success');
      expect(json.message).toBe(
        'net-flow repair: stopped early: Neon unavailable',
      );
    });

    it('a Neon blip on the last check (spx_flow today, a shadow check) is silent and still shows in the run message', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      mockReadWs.mockImplementation(
        async (tickers: readonly string[], startIso: string) => {
          if (
            tickers.join() === 'SPX,SPXW' &&
            startIso === netFlowSessionStartIso(TODAY)
          ) {
            throw new TransientDbError(new Error('fetch failed'));
          }
          return primedWsRead(tickers, startIso);
        },
      );

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of [...SOURCES, 'spx_flow'] as const) {
        expect(json.netFlowRepair[source].previous.outcome).toBe('evaluated');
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

    it('a plain read failure on the first check is reported, then a Neon blip on the second loses that re-check and stops the rest', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // spy_flow previous fails with a plain error; qqq_flow previous then hits a blip.
      mockReadWs
        .mockRejectedValueOnce(new Error('ws read rejected'))
        .mockRejectedValueOnce(new TransientDbError(new Error('fetch failed')));

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.spy_flow.previous).toMatchObject({
        outcome: 'failed',
        error: 'ws read rejected',
      });
      for (const report of [
        json.netFlowRepair.qqq_flow.previous,
        json.netFlowRepair.spx_flow.previous,
        json.netFlowRepair.spy_flow.today,
        json.netFlowRepair.qqq_flow.today,
        json.netFlowRepair.spx_flow.today,
      ]) {
        expect(report.outcome).toBe('neon_unavailable');
      }
      expect(mockReadWs).toHaveBeenCalledTimes(2);
      expect(mockReadStored).not.toHaveBeenCalled();
      // The plain failure alerts for itself; the lost re-checks alert once,
      // for qqq_flow and spx_flow only (spy_flow previous ended `failed`, not lost).
      expect(repairAlerts()).toEqual([
        [
          expect.stringContaining('ws read rejected'),
          alertContext('net_flow_repair_failed', 'spy_flow', 'previous'),
        ],
        uncheckedAlert(['qqq_flow', 'spx_flow'], PREVIOUS),
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: spy_flow ${PREVIOUS} previous: repair failed, ${notReChecked('qqq_flow')}, ${notReChecked('spx_flow')}, stopped early: Neon unavailable`,
      );
    });

    it('a REST answer the repair cannot read gives failed for that source, not a failed run', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // `toCents` throws a RangeError inside `summarizeRest`; the evaluation
      // holds that error until its silent checks have passed, then fails.
      answerByTicker(
        TODAY,
        {
          QQQ: [
            {
              ...restTick(TODAY, healthyIso(TODAY)),
              net_call_premium: '99999999999999999999.00',
            },
          ],
        },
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
      expect(json.netFlowRepair.qqq_flow.previous.outcome).toBe('evaluated');
      expect(repairAlerts()).toEqual([
        [
          expect.stringMatching(/qqq_flow 2026-12-15 .*out of range/),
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
        expect(json.netFlowRepair[source].today).not.toHaveProperty('error');
        expect(json.netFlowRepair[source].previous.outcome).toBe('evaluated');
      }
    });

    it('a REST answer the repair cannot read stays silent before the close cutoff, and the previous day still runs', async () => {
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
      expect(json.netFlowRepair.qqq_flow.today).not.toHaveProperty('error');
      expect(json.netFlowRepair.spy_flow.today.outcome).toBe('before_close');
      for (const source of SOURCES) {
        expect(json.netFlowRepair[source].previous.outcome).toBe('evaluated');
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
      expect(json.message).toBe(
        `${json.tickers - 2} of ${json.tickers} tickers failed; net-flow repair skipped: Neon unavailable`,
      );
      expect(json.netFlowRepair.qqq_flow.today).toMatchObject({
        outcome: 'neon_unavailable',
        restTicks: 0,
      });
      expect(json.netFlowRepair.qqq_flow.today).not.toHaveProperty('error');
      // No `net_flow_repair_failed` for the unreadable answer: the only message
      // is the lost re-check of yesterday.
      expect(repairAlerts()).toEqual([
        uncheckedAlert(['spy_flow', 'qqq_flow', 'spx_flow'], PREVIOUS),
      ]);
      expect(mockReadStored).not.toHaveBeenCalled();
    });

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
      expect(mockReadStored).toHaveBeenCalledTimes(4);
      expect(json.netFlowRepair.qqq_flow.today.outcome).toBe('evaluated');
    });

    it('history inserts that fail with TransientDbError stop the later stores, skip the repair, alert once that yesterday was not re-checked and are rethrown', async () => {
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
      // the previous day's re-check did not run for either source.
      expect(repairAlerts()).toEqual([
        uncheckedAlert(['spy_flow', 'qqq_flow', 'spx_flow'], PREVIOUS),
      ]);
    });

    it('a Neon outage mixed with a plain store failure skips the repair, alerts once for yesterday, captures the plain failure and reports both parts', async () => {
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
        for (const day of DAYS) {
          expect(json.netFlowRepair[source][day].outcome).toBe(
            'neon_unavailable',
          );
        }
      }
      // The REST counts are still recorded.
      expect(json.netFlowRepair.spy_flow.today.restTicks).toBe(1);
      expect(json.netFlowRepair.qqq_flow.previous.restTicks).toBe(1);
      expect(mockReadWs).not.toHaveBeenCalled();
      expect(mockReadStored).not.toHaveBeenCalled();
      // The skipped repair is the previous day's last look: one message.
      expect(repairAlerts()).toEqual([
        uncheckedAlert(['spy_flow', 'qqq_flow', 'spx_flow'], PREVIOUS),
      ]);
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
        for (const day of DAYS) {
          expect(json.netFlowRepair[source][day].outcome).toBe('evaluated');
        }
      }
    });

    it('before the close cutoff plus 15 min, today is skipped, the previous day runs, and history is stored', async () => {
      setUpDay(TODAY, BEFORE_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of SOURCES) {
        expect(json.netFlowRepair[source].today).toMatchObject({
          date: TODAY,
          outcome: 'before_close',
          restTicks: 1,
        });
        expect(json.netFlowRepair[source].previous.outcome).toBe('evaluated');
      }
      const storedDates = mockReadStored.mock.calls.map((call) => call[0]);
      expect(storedDates).not.toContain(TODAY);
      expect(storedDates).toEqual([PREVIOUS, PREVIOUS]);
      expect(mockSql).toHaveBeenCalledTimes(json.tickers);
      expect(json.status).toBe('success');
      expect(repairAlerts()).toHaveLength(0);
    });

    it("the previous day's repair has no time gate", async () => {
      // A clock set before the previous day's own close: the spec's "runs at
      // any hour" (every label of that day is in the past on any real run).
      setUpDay(TODAY, new Date('2026-12-14T15:00:00Z'));

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of SOURCES) {
        expect(json.netFlowRepair[source].today.outcome).toBe('before_close');
        expect(json.netFlowRepair[source].previous.outcome).toBe('evaluated');
      }
    });

    it.each([
      ['18:16:00.000Z', 'before_close'],
      // The close label's cutoff (18:01:30Z) plus 15 min: "now >= start".
      ['18:16:30.000Z', 'evaluated'],
      ['18:17:00.000Z', 'evaluated'],
    ])(
      "an early close starts today's repair at 12:16:30 CT: at %s today is %s",
      async (clock, outcome) => {
        setUpDay('2026-11-27', new Date(`2026-11-27T${clock}`));

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spy_flow.today.outcome).toBe(outcome);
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

    it.each([
      ['a Monday run re-checks the Friday before', '2026-12-14', '2026-12-11'],
      [
        "a holiday run re-checks the day before the holiday's",
        '2026-12-25',
        '2026-12-24',
      ],
      [
        'a Saturday manual run is silent for today and re-checks Friday',
        '2026-12-19',
        '2026-12-18',
      ],
    ])('%s', async (_label, today, previous) => {
      setUpDay(today, new Date(`${today}T22:00:00Z`));

      const res = await runCron();
      const json = res._json as RunJson;

      expect(mockUwPrevious).toHaveBeenCalledWith(
        'test-key',
        `/stock/SPY/net-prem-ticks?date=${previous}`,
      );
      expect(mockUwPrevious).toHaveBeenCalledWith(
        'test-key',
        `/stock/QQQ/net-prem-ticks?date=${previous}`,
      );
      expect(mockUwPrevious).toHaveBeenCalledWith(
        'test-key',
        `/stock/SPX/net-prem-ticks?date=${previous}`,
      );
      expect(mockUwPrevious).toHaveBeenCalledTimes(3);
      expect(json.netFlowRepair.spy_flow.previous).toMatchObject({
        date: previous,
        outcome: 'evaluated',
      });
      if (!isTradingDay(today)) {
        expect(json.netFlowRepair.spy_flow.today.outcome).toBe('holiday');
        expect(repairAlerts()).toHaveLength(0);
      }
    });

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
      // The websocket has no bucket in 15:01 CT, and a silent stretch over it.
      mockReadWs.mockImplementation(
        async (tickers: readonly string[], startIso: string) => {
          const read = await primedWsRead(tickers, startIso);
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
                startMs: Date.parse('2026-12-15T20:59:50.000Z'),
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
      // open) that the websocket missed, with a silent stretch over it.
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
      mockReadWs.mockImplementation(
        async (tickers: readonly string[], startIso: string) => {
          const read = await primedWsRead(tickers, startIso);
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
                startMs: Date.parse('2026-12-15T12:59:40.000Z'),
                endMs: Date.parse('2026-12-15T13:01:20.000Z'),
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
      expect(json.status).toBe('success');
    });

    it('counts the short minutes REST has no row for, and nothing else changes', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      // SPY's flow is in 10:03 ET for REST but in 10:04 ET for the websocket,
      // with a 40 s silence over 10:03. 10:03 is short (REST has flow there);
      // 10:04 differs and sits next to it, so the neighbors rule adds it, and
      // REST has no row for it.
      const restMs = Date.parse(healthyIso(TODAY));
      mockReadWs.mockImplementation(
        async (tickers: readonly string[], startIso: string) => {
          const read = await primedWsRead(tickers, startIso);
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

      // REST's 10:03 flow stands in for both minutes, which is what the
      // stored labels already hold: nothing to write.
      expect(json.netFlowRepair.spy_flow.today).toMatchObject({
        outcome: 'evaluated',
        shortMinutes: 2,
        shortMinutesWithoutRest: 1,
        preOpenShortMinutes: 0,
        closeMinuteShort: false,
        tripped: false,
        wouldInsert: 0,
        wouldUpdate: 0,
        changedWithoutShort: false,
      });
      expect(json.netFlowRepair.qqq_flow.today.shortMinutesWithoutRest).toBe(0);
      expect(repairAlerts()).toHaveLength(0);
      expect(json.status).toBe('success');
    });

    it('a previous day across a DST change reads its own window', async () => {
      setUpDay('2026-11-02', new Date('2026-11-02T22:00:00Z'));

      await runCron();

      expect(mockReadWs).toHaveBeenCalledWith(
        ['SPY'],
        '2026-10-30T04:00:00.000Z',
        '2026-10-30T20:02:00.000Z',
      );
      expect(mockReadWs).toHaveBeenCalledWith(
        ['SPY'],
        '2026-11-02T05:00:00.000Z',
        '2026-11-02T21:02:00.000Z',
      );
    });

    it("the previous day's fetches write no history rows", async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(mockUwPrevious).toHaveBeenCalledTimes(3);
      expect(mockSql).toHaveBeenCalledTimes(json.tickers);
      for (const call of mockSql.mock.calls) {
        expect(call[3]).toEqual([healthyIso(TODAY)]);
      }
    });

    it('a failed previous-day fetch gives partial with net_flow_repair_failed for that day only', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      answerByTicker(PREVIOUS, { SPY: new Error('UW API 502: bad gateway') }, [
        restTick(PREVIOUS, healthyIso(PREVIOUS)),
      ]);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.spy_flow.previous).toMatchObject({
        date: PREVIOUS,
        outcome: 'fetch_failed',
        restTicks: 0,
        restFirst: null,
      });
      expect(json.netFlowRepair.spy_flow.today.outcome).toBe('evaluated');
      expect(json.netFlowRepair.qqq_flow.previous.outcome).toBe('evaluated');
      expect(repairAlerts()).toEqual([
        [
          expect.stringContaining(`spy_flow ${PREVIOUS}`),
          alertContext('net_flow_repair_failed', 'spy_flow', 'previous'),
        ],
      ]);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: spy_flow ${PREVIOUS} previous: REST fetch failed`,
      );
      // The check's alert is the capture; no exception per fetch.
      expect(Sentry.captureException).not.toHaveBeenCalled();
    });

    it('a healthy previous day writes nothing and sends no alert', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      for (const source of SOURCES) {
        expect(json.netFlowRepair[source].previous).toMatchObject({
          outcome: 'evaluated',
          tripped: false,
          wouldInsert: 0,
          wouldUpdate: 0,
        });
      }
      expect(Sentry.captureMessage).not.toHaveBeenCalled();
      expect(Sentry.captureException).not.toHaveBeenCalled();
      expect(mockWrite).not.toHaveBeenCalled();
    });

    /**
     * QQQ's previous day trips: a 26,700,000.00 net call premium, and its first
     * stored label 476,000.00 short of it, so the decision is no inserts and
     * one update. Returns that stored label, the row the write must be given.
     */
    function primeQqqPreviousTrip(): StoredLabel {
      const big = { ...restTick(PREVIOUS, healthyIso(PREVIOUS)) };
      big.net_call_premium = '32000000.00';
      answerByTicker(PREVIOUS, { QQQ: [big] }, [
        restTick(PREVIOUS, healthyIso(PREVIOUS)),
      ]);
      mockReadWs.mockImplementation(
        async (tickers: readonly string[], startIso: string) =>
          tickers.join() === 'QQQ' &&
          startIso === netFlowSessionStartIso(PREVIOUS)
            ? healthyWs(PREVIOUS, 3_200_000_000)
            : primedWsRead(tickers, startIso),
      );
      const stored = healthyStored(PREVIOUS, 3_200_000_000);
      const first = stored[0];
      if (first == null) throw new Error('test: no stored labels');
      stored[0] = {
        ...first,
        ncp: first.ncp == null ? 0 : first.ncp - 41_000_000,
      };
      mockReadStored.mockImplementation(async (date: string, source: string) =>
        date === PREVIOUS && source === 'qqq_flow'
          ? stored
          : primedStoredRead(date),
      );
      return first;
    }

    it('a tripped day writes the inserts and updates and emails net_flow_repaired from the returned rows', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      const first = primeQqqPreviousTrip();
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
          ncp: 2_670_000_000,
          npp: HEALTHY_NPP,
          netVolume: HEALTHY_CALL_VOL + HEALTHY_PUT_VOL,
        },
      ]);
      expect(json.netFlowRepair.qqq_flow.previous).toMatchObject({
        outcome: 'evaluated',
        tripped: true,
        wouldInsert: 0,
        wouldUpdate: 1,
        inserted: 1,
        updated: 2,
        largestNcp: { label: expect.any(String), cents: 47_600_000 },
        shortMinutes: 0,
      });
      expect(json.netFlowRepair.spy_flow.previous).toMatchObject({
        tripped: false,
        inserted: 0,
        updated: 0,
      });
      expect(repairAlerts()).toEqual([
        [
          expect.any(String),
          alertContext('net_flow_repaired', 'qqq_flow', 'previous'),
        ],
      ]);
      const text = repairAlerts()[0]?.[0] ?? '';
      expect(text).toContain(`wrote qqq_flow ${PREVIOUS}`);
      expect(text).toContain('next-day re-check');
      expect(text).toContain('1 inserted, 2 updated');
      expect(text).toContain('+476000.00');
      expect(text).not.toContain('report only');
      expect(text).not.toContain('shadow');
      // A written trip is not a problem: the run stays a success.
      expect(json.status).toBe('success');
      expect(json).not.toHaveProperty('message');
    });

    it('a tripped day whose statement writes nothing sends no alert', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      primeQqqPreviousTrip();
      // The beforeEach default: the statement found every value already equal
      // (another run wrote them first), so it inserted and updated nothing.

      const res = await runCron();
      const json = res._json as RunJson;

      expect(mockWrite).toHaveBeenCalledTimes(1);
      expect(json.netFlowRepair.qqq_flow.previous).toMatchObject({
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

    it('a rejected write gives partial with net_flow_repair_failed, and the later checks still run (R4)', async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      primeQqqPreviousTrip();
      mockWrite.mockRejectedValue(new Error('write rejected'));

      const res = await runCron();
      const json = res._json as RunJson;

      expect(mockWrite).toHaveBeenCalledTimes(1);
      expect(json.netFlowRepair.qqq_flow.previous).toMatchObject({
        date: PREVIOUS,
        outcome: 'failed',
        error: 'write rejected',
      });
      // The failed check has no write counts: nothing it reports was written.
      expect(json.netFlowRepair.qqq_flow.previous).not.toHaveProperty(
        'inserted',
      );
      // The checks after it are unaffected: a rejected write is not a Neon outage.
      expect(json.netFlowRepair.spx_flow.previous.outcome).toBe('evaluated');
      for (const source of [...SOURCES, 'spx_flow'] as const) {
        expect(json.netFlowRepair[source].today.outcome).toBe('evaluated');
      }
      expect(mockReadWs).toHaveBeenCalledTimes(6);
      expect(repairAlerts()).toEqual([
        [
          expect.stringContaining('write rejected'),
          alertContext('net_flow_repair_failed', 'qqq_flow', 'previous'),
        ],
      ]);
      expect(repairAlerts()[0]?.[0]).toContain(`qqq_flow ${PREVIOUS}`);
      expect(json.status).toBe('partial');
      expect(json.message).toBe(
        `net-flow repair: qqq_flow ${PREVIOUS} previous: repair failed`,
      );
    });

    // A failed check of the previous day was that day's last look: the next
    // run moves on to its own previous day. So the alert says how to try again,
    // in the words of `net_flow_repair_unchecked`: run the cron again, then
    // rebuild that day's features by hand, since build-features' daily run has
    // passed by the time the owner reads the alert (`rerunNote`, written out
    // above so a change to the sentence cannot pass by changing the cron and
    // this file together).
    describe('the rerun sentence on a failed previous-day check', () => {
      const RERUN = rerunNote(PREVIOUS);

      it('a rejected previous-day write on a real source ends the alert with it', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        primeQqqPreviousTrip();
        mockWrite.mockRejectedValue(new Error('write rejected'));

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.qqq_flow.previous.outcome).toBe('failed');
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair failed qqq_flow ${PREVIOUS} (previous): write rejected. ${RERUN}`,
            alertContext('net_flow_repair_failed', 'qqq_flow', 'previous'),
          ],
        ]);
        // The run message is the problem's reason, not the alert's text.
        expect(json.message).toBe(
          `net-flow repair: qqq_flow ${PREVIOUS} previous: repair failed`,
        );
      });

      it('a rejected previous-day read on a real source ends the alert with it', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        mockReadStored.mockImplementation(
          async (date: string, source: string) => {
            if (date === PREVIOUS && source === 'spy_flow') {
              throw new Error('stored read rejected');
            }
            return primedStoredRead(date);
          },
        );

        await runCron();

        expect(repairAlerts()).toEqual([
          [
            `net-flow repair failed spy_flow ${PREVIOUS} (previous): stored read rejected. ${RERUN}`,
            alertContext('net_flow_repair_failed', 'spy_flow', 'previous'),
          ],
        ]);
      });

      it('a previous-day REST fetch failure on a real source ends the alert with it', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        answerByTicker(
          PREVIOUS,
          { SPY: new Error('UW API 502: bad gateway') },
          [restTick(PREVIOUS, healthyIso(PREVIOUS))],
        );

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spy_flow.previous.outcome).toBe(
          'fetch_failed',
        );
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair failed spy_flow ${PREVIOUS} (previous): REST fetch failed. ${RERUN}`,
            alertContext('net_flow_repair_failed', 'spy_flow', 'previous'),
          ],
        ]);
      });

      it('a detail that already ends in a full stop gets no second one', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        primeQqqPreviousTrip();
        mockWrite.mockRejectedValue(new Error('write rejected.'));

        await runCron();

        expect(repairAlerts()[0]?.[0]).toBe(
          `net-flow repair failed qqq_flow ${PREVIOUS} (previous): write rejected. ${RERUN}`,
        );
      });

      it('a rejection with an empty message still says what failed', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        primeQqqPreviousTrip();
        mockWrite.mockRejectedValue(new Error(''));

        const res = await runCron();
        const json = res._json as RunJson;

        expect(repairAlerts()[0]?.[0]).toBe(
          `net-flow repair failed qqq_flow ${PREVIOUS} (previous): unknown error. ${RERUN}`,
        );
        // The report's own `error` field is no emptier than the alert.
        expect(json.netFlowRepair.qqq_flow.previous).toMatchObject({
          outcome: 'failed',
          error: 'unknown error',
        });
      });

      it('names the previous trading day, not the previous calendar day, to rebuild', async () => {
        // Monday 2026-12-14: the previous trading day is Friday 2026-12-11.
        const MONDAY = '2026-12-14';
        const FRIDAY = '2026-12-11';
        setUpDay(MONDAY, new Date('2026-12-14T22:00:00Z'));
        answerByTicker(FRIDAY, { SPY: new Error('UW API 502: bad gateway') }, [
          restTick(FRIDAY, healthyIso(FRIDAY)),
        ]);

        await runCron();

        expect(repairAlerts()).toEqual([
          [
            `net-flow repair failed spy_flow ${FRIDAY} (previous): REST fetch failed. ${rerunNote(FRIDAY)}`,
            alertContext('net_flow_repair_failed', 'spy_flow', 'previous'),
          ],
        ]);
        expect(repairAlerts()[0]?.[0]).toContain(`?date=${FRIDAY}`);
      });

      it("a failed check of today's labels has no rerun sentence: tomorrow's run checks it again", async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        mockReadWs.mockImplementation(
          async (tickers: readonly string[], startIso: string) => {
            if (
              tickers.join() === 'QQQ' &&
              startIso === netFlowSessionStartIso(TODAY)
            ) {
              throw new Error('ws read rejected');
            }
            return primedWsRead(tickers, startIso);
          },
        );

        await runCron();

        expect(repairAlerts()).toEqual([
          [
            `net-flow repair failed qqq_flow ${TODAY} (today): ws read rejected`,
            alertContext('net_flow_repair_failed', 'qqq_flow', 'today'),
          ],
        ]);
      });

      it("a rejected write of today's labels has no rerun sentence either", async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        // Today's QQQ trips (a 26,700,000.00 net call premium, its first stored
        // label 476,000.00 short of it) and the write is rejected.
        const big = { ...restTick(TODAY, healthyIso(TODAY)) };
        big.net_call_premium = '26700000.00';
        answerByTicker(TODAY, { QQQ: [big] }, [
          restTick(TODAY, healthyIso(TODAY)),
        ]);
        mockReadWs.mockImplementation(
          async (tickers: readonly string[], startIso: string) =>
            tickers.join() === 'QQQ' &&
            startIso === netFlowSessionStartIso(TODAY)
              ? healthyWs(TODAY, 2_670_000_000)
              : primedWsRead(tickers, startIso),
        );
        const stored = healthyStored(TODAY, 2_670_000_000);
        const first = stored[0];
        if (first == null) throw new Error('test: no stored labels');
        stored[0] = {
          ...first,
          ncp: first.ncp == null ? 0 : first.ncp - 47_600_000,
        };
        mockReadStored.mockImplementation(
          async (date: string, source: string) =>
            date === TODAY && source === 'qqq_flow'
              ? stored
              : primedStoredRead(date),
        );
        mockWrite.mockRejectedValue(new Error('write rejected'));

        const res = await runCron();
        const json = res._json as RunJson;

        expect(mockWrite).toHaveBeenCalledTimes(1);
        expect(json.netFlowRepair.qqq_flow.today.outcome).toBe('failed');
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair failed qqq_flow ${TODAY} (today): write rejected`,
            alertContext('net_flow_repair_failed', 'qqq_flow', 'today'),
          ],
        ]);
      });

      it('a failed shadow check of the previous day has no rerun sentence: a shadow check writes nothing, so a rerun changes nothing', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        mockReadWs.mockImplementation(
          async (tickers: readonly string[], startIso: string) => {
            if (
              tickers.join() === 'SPX,SPXW' &&
              startIso === netFlowSessionStartIso(PREVIOUS)
            ) {
              throw new Error('ws read rejected');
            }
            return primedWsRead(tickers, startIso);
          },
        );

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spx_flow.previous).toMatchObject({
          outcome: 'failed',
          shadow: true,
        });
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair failed spx_flow ${PREVIOUS} (previous) ${SHADOW_NOTE}: ws read rejected`,
            alertContext('net_flow_repair_failed', 'spx_flow', 'previous', {
              shadow: true,
            }),
          ],
        ]);
      });

      it('a previous-day REST fetch failure on a shadow source has no rerun sentence', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        answerByTicker(
          PREVIOUS,
          { SPX: new Error('UW API 502: bad gateway') },
          [restTick(PREVIOUS, healthyIso(PREVIOUS))],
        );

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spx_flow.previous).toMatchObject({
          outcome: 'fetch_failed',
          shadow: true,
        });
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair failed spx_flow ${PREVIOUS} (previous) ${SHADOW_NOTE}: REST fetch failed`,
            alertContext('net_flow_repair_failed', 'spx_flow', 'previous', {
              shadow: true,
            }),
          ],
        ]);
      });

      it('a skipped previous-day check has no rerun sentence', async () => {
        setUpDay(TODAY, AFTER_CLOSE);
        answerByTicker(PREVIOUS, { SPY: [] }, [
          restTick(PREVIOUS, healthyIso(PREVIOUS)),
        ]);

        const res = await runCron();
        const json = res._json as RunJson;

        expect(json.netFlowRepair.spy_flow.previous.outcome).toBe(
          'no_rest_ticks',
        );
        expect(repairAlerts()).toEqual([
          [
            `net-flow repair skipped spy_flow ${PREVIOUS} (previous): no REST ticks`,
            alertContext('net_flow_repair_skipped', 'spy_flow', 'previous'),
          ],
        ]);
      });
    });

    it('a day that does not trip never calls the write', async () => {
      setUpDay(TODAY, AFTER_CLOSE);

      const res = await runCron();
      const json = res._json as RunJson;

      expect(json.netFlowRepair.spy_flow.today.tripped).toBe(false);
      expect(json.netFlowRepair.qqq_flow.previous.tripped).toBe(false);
      expect(mockWrite).not.toHaveBeenCalled();
      expect(repairAlerts()).toHaveLength(0);
    });

    it("the run's status is the worse of the two parts", async () => {
      setUpDay(TODAY, AFTER_CLOSE);
      mockUwPrevious.mockRejectedValue(new Error('UW API 503: down'));

      const partial = (await runCron())._json as RunJson;

      // History success, repair partial.
      expect(partial.status).toBe('partial');
      expect(partial.message).toBe(
        `net-flow repair: spy_flow ${PREVIOUS} previous: REST fetch failed, qqq_flow ${PREVIOUS} previous: REST fetch failed, spx_flow ${PREVIOUS} previous: REST fetch failed`,
      );

      vi.clearAllMocks();
      mockUwFetch.mockRejectedValue(new Error('UW API 503: down'));
      const error = (await runCron())._json as RunJson;

      // Every history fetch failing, repair partial.
      expect(error.status).toBe('error');
      expect(error.message).toBe(
        `${error.tickers} of ${error.tickers} tickers failed; net-flow repair: spy_flow ${PREVIOUS} previous: REST fetch failed, qqq_flow ${PREVIOUS} previous: REST fetch failed, spx_flow ${PREVIOUS} previous: REST fetch failed`,
      );
    });
  });
});
