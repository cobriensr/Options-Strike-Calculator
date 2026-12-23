// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Mocks (module boundary — R3) ──────────────────────────

const { mockSql, mockUwFetch, mockPut } = vi.hoisted(() => ({
  mockSql: vi.fn(),
  mockUwFetch: vi.fn(),
  mockPut: vi.fn(),
}));

vi.mock('../_lib/db.js', () => ({
  getDb: () => mockSql,
  withDbRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/api-helpers.js', () => ({
  uwFetch: mockUwFetch,
  withRetry: <T>(fn: () => Promise<T>): Promise<T> => fn(),
}));

vi.mock('../_lib/r2.js', () => ({ r2PutObject: mockPut }));

import type { StoredFuturesBar } from '../_lib/futures-bars.js';
import type { PageBudget } from '../_lib/futures-flow-repair.js';
import {
  SHORT_BAR_ROOTS,
  flagShortMinutes,
  groupShortRuns,
  isShort,
  repairShortBars,
  type FlaggedMinute,
  type ShortBarInput,
} from '../_lib/futures-short-bars.js';
import type { FuturesRoot } from '../_lib/futures-contracts.js';
import { parseUwTimeMicros } from '../_lib/uw-time.js';

// ── Fixtures ──────────────────────────────────────────────

/** A Monday 06:00 UTC run; its window is the three prior UTC days. */
const RUN_START_MS = Date.parse('2026-12-21T06:00:03.217Z');
const WINDOW = {
  startMs: Date.parse('2026-12-18T00:00:00.000Z'),
  endMs: Date.parse('2026-12-21T00:00:00.000Z'),
};
const DEADLINE_MS = RUN_START_MS + 540_000;
const KEY_ES = `futures-short-bars/2026-12-21/${RUN_START_MS}/ES.jsonl`;
const KEY_NQ = `futures-short-bars/2026-12-21/${RUN_START_MS}/NQ.jsonl`;

function budget(pagesLeft = 300): PageBudget {
  return { pagesLeft, deadlineMs: DEADLINE_MS };
}

/** A minute as a stored bar's `ts` (12-18 unless `day` is given). */
function at(hhmm: string, day = '2026-12-18'): string {
  return `${day}T${hhmm}:00.000Z`;
}

/** A price as UW's REST tape sends it. */
function px(n: number): string {
  return n.toFixed(9);
}

/** The fake `futures_bars` table the mocked driver reads and updates. */
interface TableRow {
  symbol: string;
  ts: string;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: number;
  buy_volume: number | null;
  sell_volume: number | null;
  buy_prints: number | null;
  sell_prints: number | null;
  contract: string | null;
}

let table: TableRow[];

function storeBar(
  symbol: string,
  ts: string,
  volume: number,
  extra: Partial<TableRow> = {},
): TableRow {
  const row: TableRow = {
    symbol,
    ts,
    open: '6800.0000',
    high: '6801.0000',
    low: '6799.0000',
    close: '6800.5000',
    volume,
    buy_volume: 20,
    sell_volume: 15,
    buy_prints: 4,
    sell_prints: 3,
    contract: `${symbol}H7`,
    ...extra,
  };
  table.push(row);
  return row;
}

/** A stored bar as `fetchFuturesBars` returns it. */
function stored(
  ts: string,
  volume: number,
  contract: string | null = 'ESH7',
): StoredFuturesBar {
  return {
    ts,
    open: '6800.0000',
    high: '6801.0000',
    low: '6799.0000',
    close: '6800.5000',
    volume,
    buyVolume: 20,
    sellVolume: 15,
    buyPrints: 4,
    sellPrints: 3,
    contract,
  };
}

/** The scheduled candles a root's input carries, `[ts, volume, contract?]`. */
function input(
  root: FuturesRoot,
  candles: Array<[string, number, string?]>,
): ShortBarInput {
  return {
    root,
    picked: candles.map(([ts, volume, contract = `${root}H7`]) => ({
      contract,
      row: { ts, volume },
    })),
  };
}

const UPDATE_COLUMNS = [
  'ts',
  'open',
  'high',
  'low',
  'close',
  'volume',
  'buyVolume',
  'sellVolume',
  'buyPrints',
  'sellPrints',
  'contract',
  'wasOpen',
  'wasClose',
] as const;

let events: string[];
let reads: Array<[string, string, string]>;
let updateCalls: Array<{ symbol: string; rows: Record<string, unknown>[] }>;
let failRead: ((symbol: string, startIso: string) => Error | null) | null;
let failUpdate: ((symbol: string) => Error | null) | null;

/** The mocked driver: `fetchFuturesBars`'s SELECT and `updateFuturesBars`'s UPDATE. */
async function fakeSql(
  strings: TemplateStringsArray,
  ...values: unknown[]
): Promise<unknown[]> {
  const text = strings.join('$');
  if (text.includes('UPDATE futures_bars')) {
    const symbol = values[13] as string;
    const cols = values.slice(0, 13) as unknown[][];
    const rows = cols[0]!.map((_, i) =>
      Object.fromEntries(UPDATE_COLUMNS.map((name, c) => [name, cols[c]![i]])),
    );
    events.push(`update ${symbol}`);
    updateCalls.push({ symbol, rows });
    const err = failUpdate?.(symbol);
    if (err) throw err;
    const changed: Array<{ ts: Date }> = [];
    for (const r of rows) {
      const row = table.find((t) => t.symbol === symbol && t.ts === r.ts);
      if (
        row === undefined ||
        Number(row.open) !== Number(r.wasOpen) ||
        Number(row.close) !== Number(r.wasClose)
      ) {
        continue;
      }
      Object.assign(row, {
        open: r.open,
        close: r.close,
        volume: r.volume,
        contract: r.contract,
      });
      changed.push({ ts: new Date(r.ts as string) });
    }
    return changed;
  }
  if (text.includes('SELECT ts, open::text')) {
    const [symbol, startIso, endIso] = values as [string, string, string];
    events.push(`read ${symbol} ${startIso}`);
    reads.push([symbol, startIso, endIso]);
    const err = failRead?.(symbol, startIso);
    if (err) throw err;
    return table
      .filter((r) => r.symbol === symbol && r.ts >= startIso && r.ts < endIso)
      .sort((a, b) => a.ts.localeCompare(b.ts))
      .map((r) => ({ ...r, ts: new Date(r.ts) }));
  }
  throw new Error(`unexpected SQL: ${text}`);
}

/** The fake REST tape, per contract. */
interface TapePrint {
  trade_id: number;
  executed_at: string;
  is_block: boolean;
  is_spread: boolean;
  size: number;
  side: string | null;
  price: string | null;
}

let tape: Map<string, TapePrint[]>;
let nextTradeId: number;
/** Contracts served with no print before the run, so paging runs off UW's history. */
let bare: Set<string>;
let pagesServed: string[];
/** Answers a page instead of the tape when it returns anything. */
let pageHook: ((contract: string, olderThan: string) => unknown) | null;
let clock: number;

function print(
  contract: string,
  executedAt: string,
  size: number,
  side: 'buy' | 'sell' | 'none' | null,
  price: string | null = px(6800),
): void {
  const list = tape.get(contract) ?? [];
  list.push({
    trade_id: nextTradeId++,
    executed_at: executedAt,
    is_block: false,
    is_spread: false,
    size,
    side,
    price,
  });
  tape.set(contract, list);
}

/** An older print on every contract, so a fetch reaches its range start in one page. */
function sentinel(): TapePrint {
  return {
    trade_id: 0,
    executed_at: '2026-12-17T22:00:30.000000Z',
    is_block: false,
    is_spread: false,
    size: 1,
    side: 'buy',
    price: px(6700),
  };
}

/** UW's /futures/{contract}/trades: newest first, strictly older than the cursor, 500 a page. */
async function fakeUw(_apiKey: string, path: string): Promise<unknown> {
  const url = new URL(`https://uw.test${path}`);
  const contract = decodeURIComponent(url.pathname.split('/')[2]!);
  const olderThan = url.searchParams.get('older_than')!;
  events.push(`page ${contract} ${olderThan}`);
  pagesServed.push(`${contract} ${olderThan}`);
  const hooked = pageHook?.(contract, olderThan);
  if (hooked !== undefined) return hooked;
  const cursor = parseUwTimeMicros(olderThan)!;
  const prints = [
    ...(tape.get(contract) ?? []),
    ...(bare.has(contract) ? [] : [sentinel()]),
  ];
  const us = (p: TapePrint) => parseUwTimeMicros(p.executed_at)!;
  return prints
    .filter((p) => us(p) < cursor)
    .sort((a, b) =>
      us(a) === us(b) ? b.trade_id - a.trade_id : us(a) < us(b) ? 1 : -1,
    )
    .slice(0, 500);
}

beforeEach(() => {
  vi.resetAllMocks();
  table = [];
  events = [];
  reads = [];
  updateCalls = [];
  failRead = null;
  failUpdate = null;
  tape = new Map();
  nextTradeId = 1;
  bare = new Set();
  pagesServed = [];
  pageHook = null;
  clock = RUN_START_MS + 30_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  mockSql.mockImplementation(fakeSql);
  mockUwFetch.mockImplementation(fakeUw);
  mockPut.mockImplementation(async (key: string) => {
    events.push(`put ${key}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function rootResult(root: FuturesRoot, over: Record<string, unknown> = {}) {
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
    ...over,
  };
}

// ── SHORT_BAR_ROOTS ───────────────────────────────────────

describe('SHORT_BAR_ROOTS', () => {
  it('is every root Task 3 measured, in FUTURES_ROOTS order', () => {
    expect(SHORT_BAR_ROOTS).toEqual(['ES', 'NQ', 'RTY', 'CL', 'GC', 'ZN']);
  });
});

// ── isShort ───────────────────────────────────────────────

describe('isShort', () => {
  it.each([
    [100, 102, false],
    [100, 103, true],
    [10, 11, true],
    [10, 10.5, false],
    [0, 1, true],
    [0, 0.5, false],
    [1000, 1020, false],
    [1000, 1021, true],
    [103, 100, false],
  ])('stored %d, other %d → %s', (storedVolume, other, expected) => {
    expect(isShort(storedVolume, other)).toBe(expected);
  });
});

// ── flagShortMinutes ──────────────────────────────────────

describe('flagShortMinutes', () => {
  const candle = (ts: string, volume: number, contract = 'ESH7') => ({
    contract,
    row: { ts, volume },
  });

  it('flags a bar whose candle volume passes isShort, and only that one', () => {
    const short = stored(at('15:01'), 40);
    const edge = stored(at('15:02'), 100);
    const over = stored(at('15:03'), 100);
    const result = flagShortMinutes(
      [short, edge, over],
      [
        candle(at('15:01'), 212),
        candle(at('15:02'), 102),
        candle(at('15:03'), 103),
      ],
    );
    expect(result).toEqual({
      flagged: [
        { bar: short, contract: 'ESH7' },
        { bar: over, contract: 'ESH7' },
      ],
      setAside: 0,
    });
  });

  it('sets aside a NULL-contract and an other-contract bar, short or not (Review Focus 4)', () => {
    const result = flagShortMinutes(
      [
        stored(at('15:01'), 40, null),
        stored(at('15:02'), 40, 'ESM7'),
        stored(at('15:03'), 80, null),
      ],
      [
        candle(at('15:01'), 212),
        candle(at('15:02'), 212),
        candle(at('15:03'), 80),
      ],
    );
    expect(result).toEqual({ flagged: [], setAside: 3 });
  });

  it('skips a stored bar with no candle, and a candle with no stored bar', () => {
    const result = flagShortMinutes(
      [stored(at('15:01'), 40, null), stored(at('15:02'), 40)],
      [candle(at('15:03'), 500)],
    );
    expect(result).toEqual({ flagged: [], setAside: 0 });
  });
});

// ── groupShortRuns ────────────────────────────────────────

describe('groupShortRuns', () => {
  const flag = (ts: string, contract = 'ESH7'): FlaggedMinute => ({
    bar: stored(ts, 10, contract),
    contract,
  });
  const starts = (runs: ReturnType<typeof groupShortRuns>) =>
    runs.map((r) => `${r.root} ${r.minutes[0]!.bar.ts} ×${r.minutes.length}`);

  it('splits two flagged minutes with an unflagged one between them into two runs', () => {
    const runs = groupShortRuns(
      new Map([['ES', [flag(at('15:01')), flag(at('15:03'))]]]),
    );
    expect(starts(runs)).toEqual([
      `ES ${at('15:01')} ×1`,
      `ES ${at('15:03')} ×1`,
    ]);
    expect(runs.map((r) => r.contract)).toEqual(['ESH7', 'ESH7']);
  });

  it('caps a run at 60 minutes: a 61-minute stretch is two runs', () => {
    const minutes = Array.from({ length: 61 }, (_, i) =>
      flag(new Date(Date.parse(at('15:00')) + i * 60_000).toISOString()),
    );
    const runs = groupShortRuns(new Map([['ES', minutes]]));
    expect(starts(runs)).toEqual([
      `ES ${at('15:00')} ×60`,
      `ES ${at('16:00')} ×1`,
    ]);
  });

  it('splits a run where the contract changes (a roll)', () => {
    const runs = groupShortRuns(
      new Map([['ES', [flag(at('15:01')), flag(at('15:02'), 'ESM7')]]]),
    );
    expect(runs.map((r) => [r.contract, r.minutes.length])).toEqual([
      ['ESH7', 1],
      ['ESM7', 1],
    ]);
  });

  it('orders runs oldest first across roots, ES before NQ on a tie', () => {
    const runs = groupShortRuns(
      new Map<FuturesRoot, FlaggedMinute[]>([
        ['NQ', [flag(at('15:01'), 'NQH7'), flag(at('15:05'), 'NQH7')]],
        ['ES', [flag(at('15:06')), flag(at('15:05'))]],
      ]),
    );
    expect(starts(runs)).toEqual([
      `NQ ${at('15:01')} ×1`,
      `ES ${at('15:05')} ×2`,
      `NQ ${at('15:05')} ×1`,
    ]);
  });
});

// ── repairShortBars ───────────────────────────────────────

describe('repairShortBars', () => {
  it('does nothing with no inputs', async () => {
    const run = await repairShortBars(
      'uw-key',
      [],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run).toEqual({ roots: [], pages: 0, stop: 'complete' });
    expect(mockSql).not.toHaveBeenCalled();
  });

  it('pages nothing for a root with no short minute', async () => {
    storeBar('ES', at('15:01'), 100);
    const run = await repairShortBars(
      'uw-key',
      [input('ES', [[at('15:01'), 100]])],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run).toEqual({
      roots: [rootResult('ES')],
      pages: 0,
      stop: 'complete',
    });
    expect(mockUwFetch).not.toHaveBeenCalled();
  });

  it('counts a candle-only flag (prints equal the stored bar) as unchanged, with no backup and no UPDATE', async () => {
    storeBar('ES', at('15:01'), 100);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 60, 'buy');
    print('ESH7', '2026-12-18T15:01:30.000000Z', 40, 'sell');
    const run = await repairShortBars(
      'uw-key',
      [input('ES', [[at('15:01'), 150]])],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run).toEqual({
      roots: [rootResult('ES', { flagged: 1, unchanged: 1 })],
      pages: 1,
      stop: 'complete',
    });
    expect(mockPut).not.toHaveBeenCalled();
    expect(updateCalls).toEqual([]);
  });

  it('backs a short minute up to R2 before the UPDATE, and rewrites it from its prints', async () => {
    storeBar('ES', at('15:01'), 40, {
      buy_volume: 30,
      sell_volume: 10,
      buy_prints: 3,
      sell_prints: 1,
    });
    print('ESH7', '2026-12-18T15:01:05.000000Z', 100, 'buy', px(6799.75));
    print('ESH7', '2026-12-18T15:01:20.000000Z', 62, 'sell', px(6802.25));
    print('ESH7', '2026-12-18T15:01:40.000000Z', 50, 'none', px(6798.5));

    const b = budget();
    const run = await repairShortBars(
      'uw-key',
      [input('ES', [[at('15:01'), 212]])],
      WINDOW,
      b,
      RUN_START_MS,
    );

    expect(run).toEqual({
      roots: [
        rootResult('ES', { flagged: 1, rewritten: 1, backupKey: KEY_ES }),
      ],
      pages: 1,
      stop: 'complete',
    });
    expect(b.pagesLeft).toBe(299);
    expect(mockUwFetch).toHaveBeenCalledWith('uw-key', expect.any(String));
    expect(events.filter((e) => !e.startsWith('read'))).toEqual([
      'page ESH7 2026-12-18T15:02:00.000000Z',
      `put ${KEY_ES}`,
      'update ES',
    ]);

    // The backup: the stored row as it was, one JSON line.
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockPut).toHaveBeenCalledWith(KEY_ES, expect.any(Uint8Array), {
      contentType: 'application/x-ndjson',
      metadata: { root: 'ES', rows: '1' },
    });
    const body = new TextDecoder().decode(
      mockPut.mock.calls[0]![1] as Uint8Array,
    );
    expect(body).toBe(
      `${JSON.stringify({
        symbol: 'ES',
        ts: at('15:01'),
        open: '6800.0000',
        high: '6801.0000',
        low: '6799.0000',
        close: '6800.5000',
        volume: 40,
        buyVolume: 30,
        sellVolume: 10,
        buyPrints: 3,
        sellPrints: 1,
        contract: 'ESH7',
      })}\n`,
    );

    // The rewrite: the prints' OHLC, volume and flow, the scheduled contract,
    // and the stored open and close as the guard.
    expect(updateCalls).toEqual([
      {
        symbol: 'ES',
        rows: [
          {
            ts: at('15:01'),
            open: px(6799.75),
            high: px(6802.25),
            low: px(6798.5),
            close: px(6798.5),
            volume: 212,
            buyVolume: 100,
            sellVolume: 62,
            buyPrints: 1,
            sellPrints: 1,
            contract: 'ESH7',
            wasOpen: '6800.0000',
            wasClose: '6800.5000',
          },
        ],
      },
    ]);
  });

  it('never pages or rewrites a NULL-contract or other-contract bar (Review Focus 4)', async () => {
    storeBar('ES', at('15:01'), 40, { contract: null });
    storeBar('ES', at('15:02'), 40, { contract: 'ESM7' });
    const run = await repairShortBars(
      'uw-key',
      [
        input('ES', [
          [at('15:01'), 212],
          [at('15:02'), 212],
        ]),
      ],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run).toEqual({
      roots: [rootResult('ES', { setAside: 2 })],
      pages: 0,
      stop: 'complete',
    });
    expect(mockUwFetch).not.toHaveBeenCalled();
    expect(mockPut).not.toHaveBeenCalled();
    expect(updateCalls).toEqual([]);
  });

  it('counts a minute with no prints, or with prices it cannot rebuild, as unchanged', async () => {
    storeBar('ES', at('15:01'), 40);
    storeBar('ES', at('15:02'), 40);
    // A print with no price: the live handler drops it, so no exact bar.
    print('ESH7', '2026-12-18T15:01:10.000000Z', 212, 'buy', null);
    const run = await repairShortBars(
      'uw-key',
      [
        input('ES', [
          [at('15:01'), 212],
          [at('15:02'), 212],
        ]),
      ],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run.roots).toEqual([rootResult('ES', { flagged: 2, unchanged: 2 })]);
    expect(mockPut).not.toHaveBeenCalled();
    expect(updateCalls).toEqual([]);
  });

  it('writes a scheduled contract that is no outright of the root as NULL', async () => {
    // A corrupt decision row: NQ's contract scheduled for ES.
    storeBar('ES', at('15:01'), 40, { contract: 'NQH7' });
    print('NQH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    await repairShortBars(
      'uw-key',
      [input('ES', [[at('15:01'), 212, 'NQH7']])],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(updateCalls[0]!.rows[0]!.contract).toBeNull();
  });

  it('stops at the page budget: stop is budget and the runs left are unreached', async () => {
    storeBar('ES', at('15:01'), 40);
    storeBar('NQ', at('16:01'), 40);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    print('NQH7', '2026-12-18T16:01:10.000000Z', 212, 'buy');
    const b = budget(1);
    const run = await repairShortBars(
      'uw-key',
      [input('ES', [[at('15:01'), 212]]), input('NQ', [[at('16:01'), 212]])],
      WINDOW,
      b,
      RUN_START_MS,
    );
    expect(run).toEqual({
      roots: [
        rootResult('ES', { flagged: 1, rewritten: 1, backupKey: KEY_ES }),
        rootResult('NQ', { flagged: 1, unreached: 1 }),
      ],
      pages: 1,
      stop: 'budget',
    });
    expect(b.pagesLeft).toBe(0);
    expect(pagesServed).toEqual(['ESH7 2026-12-18T15:02:00.000000Z']);
  });

  it('pages nothing once the deadline has passed', async () => {
    storeBar('ES', at('15:01'), 40);
    storeBar('NQ', at('16:01'), 40);
    clock = DEADLINE_MS;
    const run = await repairShortBars(
      'uw-key',
      [input('ES', [[at('15:01'), 212]]), input('NQ', [[at('16:01'), 212]])],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run).toEqual({
      roots: [
        rootResult('ES', { flagged: 1, unreached: 1 }),
        rootResult('NQ', { flagged: 1, unreached: 1 }),
      ],
      pages: 0,
      stop: 'budget',
    });
    expect(mockUwFetch).not.toHaveBeenCalled();
  });

  it('counts the minutes before a budget-stopped fetch covered as unreached', async () => {
    storeBar('ES', at('15:01'), 10);
    storeBar('ES', at('15:02'), 10);
    storeBar('ES', at('15:03'), 10);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 20, 'buy');
    const base = Date.parse('2026-12-18T15:02:00.000Z');
    for (let i = 0; i < 500; i++) {
      print(
        'ESH7',
        `${new Date(base + i * 100).toISOString().slice(0, -1)}000Z`,
        1,
        'buy',
      );
    }
    print('ESH7', '2026-12-18T15:03:10.000000Z', 10, 'buy');
    print('ESH7', '2026-12-18T15:03:20.000000Z', 10, 'sell');
    // One page: the two 15:03 prints and the newest 498 of 15:02.
    const run = await repairShortBars(
      'uw-key',
      [
        input('ES', [
          [at('15:01'), 20],
          [at('15:02'), 500],
          [at('15:03'), 20],
        ]),
      ],
      WINDOW,
      budget(1),
      RUN_START_MS,
    );
    expect(run).toEqual({
      roots: [
        rootResult('ES', {
          flagged: 3,
          rewritten: 1,
          unreached: 2,
          backupKey: KEY_ES,
        }),
      ],
      pages: 1,
      stop: 'budget',
    });
    expect(updateCalls[0]!.rows.map((r) => r.ts)).toEqual([at('15:03')]);
  });

  it('counts the minutes before an exhausted fetch covered as unreached, and a later complete run keeps stop exhausted', async () => {
    storeBar('ES', at('15:01'), 10);
    storeBar('ES', at('15:02'), 10);
    storeBar('NQ', at('15:30'), 10);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 30, 'buy');
    print('ESH7', '2026-12-18T15:02:10.000000Z', 30, 'sell');
    print('NQH7', '2026-12-18T15:30:10.000000Z', 30, 'sell');
    // ESH7 has no print before 15:01: paging runs off UW's history there.
    bare.add('ESH7');
    const run = await repairShortBars(
      'uw-key',
      [
        input('ES', [
          [at('15:01'), 30],
          [at('15:02'), 30],
        ]),
        input('NQ', [[at('15:30'), 30]]),
      ],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run).toEqual({
      roots: [
        rootResult('ES', {
          flagged: 2,
          rewritten: 1,
          unreached: 1,
          backupKey: KEY_ES,
        }),
        rootResult('NQ', { flagged: 1, rewritten: 1, backupKey: KEY_NQ }),
      ],
      pages: 4,
      stop: 'exhausted',
    });
    expect(updateCalls[0]!.rows.map((r) => r.ts)).toEqual([at('15:02')]);
  });

  it('reports budget over exhausted when both happen', async () => {
    storeBar('ES', at('15:01'), 10);
    storeBar('ES', at('15:02'), 10);
    storeBar('NQ', at('15:30'), 10);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 30, 'buy');
    print('ESH7', '2026-12-18T15:02:10.000000Z', 30, 'sell');
    print('NQH7', '2026-12-18T15:30:10.000000Z', 30, 'sell');
    bare.add('ESH7');
    const run = await repairShortBars(
      'uw-key',
      [
        input('ES', [
          [at('15:01'), 30],
          [at('15:02'), 30],
        ]),
        input('NQ', [[at('15:30'), 30]]),
      ],
      WINDOW,
      budget(3),
      RUN_START_MS,
    );
    expect(run.stop).toBe('budget');
    expect(run.roots[1]).toEqual(
      rootResult('NQ', { flagged: 1, unreached: 1 }),
    );
  });

  it.each([
    [
      'an upstream error',
      () => {
        throw new Error('UW 503 Service Unavailable');
      },
      'UW 503 Service Unavailable',
    ],
    [
      'a non-array page',
      () => ({ data: [] }),
      'UW trades for ESH7: non-array trades page',
    ],
  ])(
    "treats %s on the second ES run as a uw failure, and keeps the first run's rewrite",
    async (_label, answer, message) => {
      storeBar('ES', at('15:01'), 40);
      storeBar('ES', at('16:01'), 40);
      storeBar('ES', at('17:01'), 40);
      storeBar('NQ', at('16:30'), 40);
      for (const hhmm of ['15:01', '16:01', '17:01']) {
        print('ESH7', `2026-12-18T${hhmm}:10.000000Z`, 212, 'buy');
      }
      print('NQH7', '2026-12-18T16:30:10.000000Z', 100, 'sell');
      pageHook = (contract, olderThan) =>
        contract === 'ESH7' && olderThan.startsWith('2026-12-18T16:02')
          ? answer()
          : undefined;

      const run = await repairShortBars(
        'uw-key',
        [
          input('ES', [
            [at('15:01'), 212],
            [at('16:01'), 212],
            [at('17:01'), 212],
          ]),
          input('NQ', [[at('16:30'), 100]]),
        ],
        WINDOW,
        budget(),
        RUN_START_MS,
      );

      expect(run.roots[0]).toEqual(
        rootResult('ES', {
          flagged: 3,
          rewritten: 1,
          unreached: 2,
          backupKey: KEY_ES,
          uwError: expect.any(Error),
          failure: { kind: 'uw', error: expect.any(Error) },
        }),
      );
      expect((run.roots[0]!.failure!.error as Error).message).toBe(message);
      expect(run.roots[0]!.uwError).toBe(run.roots[0]!.failure!.error);
      expect(run.roots[1]).toEqual(
        rootResult('NQ', { flagged: 1, rewritten: 1, backupKey: KEY_NQ }),
      );
      // ES pages nothing after its failure; NQ goes on. The failed request
      // took its page from the budget too.
      expect(pagesServed).toEqual([
        'ESH7 2026-12-18T15:02:00.000000Z',
        'ESH7 2026-12-18T16:02:00.000000Z',
        'NQH7 2026-12-18T16:31:00.000000Z',
      ]);
      expect(run.pages).toBe(3);
      expect(run.stop).toBe('complete');
      expect(
        updateCalls.map((c) => [c.symbol, c.rows.map((r) => r.ts)]),
      ).toEqual([
        ['ES', [at('15:01')]],
        ['NQ', [at('16:30')]],
      ]);
    },
  );

  describe('after a uw failure', () => {
    const uwError = new Error('UW 503 Service Unavailable');

    /** ES 15:01 is short and rebuilt; the page for ES 16:01 throws. */
    function arrange(): void {
      storeBar('ES', at('15:01'), 40);
      storeBar('ES', at('16:01'), 40);
      print('ESH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
      print('ESH7', '2026-12-18T16:01:10.000000Z', 212, 'buy');
      pageHook = (contract, olderThan) => {
        if (contract === 'ESH7' && olderThan.startsWith('2026-12-18T16:02')) {
          throw uwError;
        }
        return undefined;
      };
    }

    function repairEs() {
      return repairShortBars(
        'uw-key',
        [
          input('ES', [
            [at('15:01'), 212],
            [at('16:01'), 212],
          ]),
        ],
        WINDOW,
        budget(),
        RUN_START_MS,
      );
    }

    it('a rejected UPDATE is reported as a rewrite failure, and uwError keeps the UW error', async () => {
      arrange();
      const dbError = new Error('connection lost');
      failUpdate = () => dbError;
      const run = await repairEs();
      expect(run.roots).toEqual([
        rootResult('ES', {
          flagged: 2,
          unreached: 1,
          backupKey: KEY_ES,
          uwError,
          failure: { kind: 'rewrite', error: dbError },
        }),
      ]);
      expect(run.roots[0]!.uwError).toBe(uwError);
    });

    it('a rejected put is reported as a backup failure, and uwError keeps the UW error', async () => {
      arrange();
      const putError = new Error('R2 PutObject: SlowDown');
      mockPut.mockRejectedValueOnce(putError);
      const run = await repairEs();
      expect(run.roots).toEqual([
        rootResult('ES', {
          flagged: 2,
          unreached: 1,
          uwError,
          failure: { kind: 'backup', error: putError },
        }),
      ]);
      expect(run.roots[0]!.uwError).toBe(uwError);
      expect(updateCalls).toEqual([]);
    });

    it('an upload the deadline stops is reported as a backup failure, and uwError keeps the UW error', async () => {
      arrange();
      const throwing = pageHook!;
      pageHook = (contract, olderThan) => {
        if (olderThan.startsWith('2026-12-18T16:02')) clock = DEADLINE_MS;
        return throwing(contract, olderThan);
      };
      const run = await repairEs();
      expect(run.roots).toEqual([
        rootResult('ES', {
          flagged: 2,
          unreached: 1,
          uwError,
          failure: { kind: 'backup', error: expect.any(Error) },
        }),
      ]);
      expect((run.roots[0]!.failure!.error as Error).message).toMatch(
        /deadline/,
      );
      expect(mockPut).not.toHaveBeenCalled();
      expect(updateCalls).toEqual([]);
    });
  });

  it('treats a failed R2 write as a backup failure: no UPDATE, and the next root skips R2', async () => {
    storeBar('ES', at('15:01'), 40);
    storeBar('NQ', at('15:01'), 40);
    storeBar('RTY', at('15:01'), 100);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    print('NQH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    print('RTYH7', '2026-12-18T15:01:10.000000Z', 100, 'buy');
    const putError = new Error('R2 PutObject: SlowDown');
    mockPut.mockRejectedValueOnce(putError);

    const run = await repairShortBars(
      'uw-key',
      [
        input('ES', [[at('15:01'), 212]]),
        input('NQ', [[at('15:01'), 212]]),
        input('RTY', [[at('15:01'), 150]]),
      ],
      WINDOW,
      budget(),
      RUN_START_MS,
    );

    expect(run.roots[0]).toEqual(
      rootResult('ES', {
        flagged: 1,
        failure: { kind: 'backup', error: putError },
      }),
    );
    expect(run.roots[1]).toEqual(
      rootResult('NQ', {
        flagged: 1,
        failure: { kind: 'backup', error: expect.any(Error) },
      }),
    );
    expect((run.roots[1]!.failure!.error as Error).message).toMatch(
      /earlier root's backup failed/,
    );
    // RTY had nothing to rewrite, so nothing to back up.
    expect(run.roots[2]).toEqual(
      rootResult('RTY', { flagged: 1, unchanged: 1 }),
    );
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(mockPut.mock.calls[0]![0]).toBe(KEY_ES);
    expect(updateCalls).toEqual([]);
  });

  it('starts no upload past the deadline, and the root rewrites nothing', async () => {
    storeBar('ES', at('15:01'), 40);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    // The page comes back just as the deadline passes.
    pageHook = () => {
      clock = DEADLINE_MS;
      return undefined;
    };
    const run = await repairShortBars(
      'uw-key',
      [input('ES', [[at('15:01'), 212]])],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run.roots[0]).toEqual(
      rootResult('ES', {
        flagged: 1,
        failure: { kind: 'backup', error: expect.any(Error) },
      }),
    );
    expect((run.roots[0]!.failure!.error as Error).message).toMatch(/deadline/);
    expect(mockPut).not.toHaveBeenCalled();
    expect(updateCalls).toEqual([]);
  });

  it("starts no upload once the deadline passes during an earlier root's upload; that root's UPDATE still runs", async () => {
    storeBar('ES', at('15:01'), 40);
    storeBar('NQ', at('15:01'), 40);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    print('NQH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    // ES's upload starts in time and finishes past the deadline.
    mockPut.mockImplementationOnce(async (key: string) => {
      events.push(`put ${key}`);
      clock = DEADLINE_MS;
    });
    const run = await repairShortBars(
      'uw-key',
      [input('ES', [[at('15:01'), 212]]), input('NQ', [[at('15:01'), 212]])],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run.roots).toEqual([
      rootResult('ES', { flagged: 1, rewritten: 1, backupKey: KEY_ES }),
      rootResult('NQ', {
        flagged: 1,
        failure: { kind: 'backup', error: expect.any(Error) },
      }),
    ]);
    expect((run.roots[1]!.failure!.error as Error).message).toMatch(/deadline/);
    expect(mockPut).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => !e.startsWith('read'))).toEqual([
      'page ESH7 2026-12-18T15:02:00.000000Z',
      'page NQH7 2026-12-18T15:02:00.000000Z',
      `put ${KEY_ES}`,
      'update ES',
    ]);
  });

  it.each([
    [
      'the three prior UTC days',
      WINDOW,
      [
        ['2026-12-18T00:00:00.000Z', '2026-12-19T00:00:00.000Z'],
        ['2026-12-19T00:00:00.000Z', '2026-12-20T00:00:00.000Z'],
        ['2026-12-20T00:00:00.000Z', '2026-12-21T00:00:00.000Z'],
      ],
    ],
    [
      'a window that starts and ends inside a day',
      {
        startMs: Date.parse('2026-12-20T12:00:00.000Z'),
        endMs: Date.parse('2026-12-21T05:00:00.000Z'),
      },
      [
        ['2026-12-20T12:00:00.000Z', '2026-12-21T00:00:00.000Z'],
        ['2026-12-21T00:00:00.000Z', '2026-12-21T05:00:00.000Z'],
      ],
    ],
  ])(
    'reads stored bars one UTC day per call over %s',
    async (_label, window, days) => {
      await repairShortBars(
        'uw-key',
        [input('ES', []), input('NQ', [])],
        window,
        budget(),
        RUN_START_MS,
      );
      expect(reads).toEqual([
        ...days.map(([from, to]) => ['ES', from, to]),
        ...days.map(([from, to]) => ['NQ', from, to]),
      ]);
    },
  );

  it('flags across the days it reads, and keys the backup by the UTC date of the run start', async () => {
    storeBar('ES', at('15:01'), 40);
    storeBar('ES', at('15:01', '2026-12-20'), 40);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    print('ESH7', '2026-12-20T15:01:10.000000Z', 212, 'buy');
    // 00:30 UTC is 18:30 CT the day before: the key takes the UTC date.
    const runStartMs = Date.parse('2026-12-21T00:30:00.000Z');
    const run = await repairShortBars(
      'uw-key',
      [
        input('ES', [
          [at('15:01'), 212],
          [at('15:01', '2026-12-20'), 212],
        ]),
      ],
      WINDOW,
      budget(),
      runStartMs,
    );
    const key = 'futures-short-bars/2026-12-21/1797813000000/ES.jsonl';
    expect(run.roots[0]).toEqual(
      rootResult('ES', { flagged: 2, rewritten: 2, backupKey: key }),
    );
    expect(mockPut).toHaveBeenCalledWith(key, expect.any(Uint8Array), {
      contentType: 'application/x-ndjson',
      metadata: { root: 'ES', rows: '2' },
    });
    const lines = new TextDecoder()
      .decode(mockPut.mock.calls[0]![1] as Uint8Array)
      .split('\n');
    expect(lines.map((l) => (l === '' ? null : JSON.parse(l).ts))).toEqual([
      at('15:01'),
      at('15:01', '2026-12-20'),
      null,
    ]);
  });

  it('keeps the 500 oldest flagged minutes of a root a run: the newest of 501 is unreached, never paged or written', async () => {
    const startMs = Date.parse(at('15:00'));
    const minutes = Array.from({ length: 501 }, (_, i) =>
      new Date(startMs + i * 60_000).toISOString(),
    );
    for (const ts of minutes) {
      storeBar('ES', ts, 40);
      print('ESH7', `${ts.slice(0, 19)}.500000Z`, 212, 'buy');
    }
    const newest = minutes.at(-1)!;

    const run = await repairShortBars(
      'uw-key',
      [
        input(
          'ES',
          minutes.map((ts): [string, number] => [ts, 212]),
        ),
      ],
      WINDOW,
      budget(),
      RUN_START_MS,
    );

    expect(run).toEqual({
      roots: [
        rootResult('ES', {
          flagged: 501,
          rewritten: 500,
          unreached: 1,
          backupKey: KEY_ES,
        }),
      ],
      // 500 minutes are eight runs of 60 and one of 20.
      pages: 9,
      stop: 'complete',
    });
    // The last run pages back from the minute after the 500th, not the 501st.
    expect(pagesServed.at(-1)).toBe(`ESH7 ${newest.slice(0, 19)}.000000Z`);
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]!.rows.map((r) => r.ts)).toEqual(
      minutes.slice(0, 500),
    );
    const body = new TextDecoder().decode(
      mockPut.mock.calls[0]![1] as Uint8Array,
    );
    expect(body.trim().split('\n')).toHaveLength(500);
    expect(table.find((r) => r.ts === newest)!.volume).toBe(40);
  });

  it('counts a row changed since it was read as guard-skipped, not rewritten', async () => {
    storeBar('ES', at('15:01'), 40);
    const moved = storeBar('ES', at('15:02'), 40);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    print('ESH7', '2026-12-18T15:02:10.000000Z', 212, 'buy');
    // Another writer changes 15:02 between the read and the UPDATE.
    mockPut.mockImplementationOnce(async () => {
      moved.open = '6810.0000';
    });
    const run = await repairShortBars(
      'uw-key',
      [
        input('ES', [
          [at('15:01'), 212],
          [at('15:02'), 212],
        ]),
      ],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run.roots[0]).toEqual(
      rootResult('ES', {
        flagged: 2,
        rewritten: 1,
        guardSkipped: 1,
        backupKey: KEY_ES,
      }),
    );
    expect(updateCalls[0]!.rows).toHaveLength(2);
  });

  it('treats a rejected UPDATE as a rewrite failure; the backup stays and the next root goes on', async () => {
    storeBar('ES', at('15:01'), 40);
    storeBar('NQ', at('15:01'), 40);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    print('NQH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    const dbError = new Error('connection lost');
    failUpdate = (symbol) => (symbol === 'ES' ? dbError : null);
    const run = await repairShortBars(
      'uw-key',
      [input('ES', [[at('15:01'), 212]]), input('NQ', [[at('15:01'), 212]])],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run.roots).toEqual([
      rootResult('ES', {
        flagged: 1,
        backupKey: KEY_ES,
        failure: { kind: 'rewrite', error: dbError },
      }),
      rootResult('NQ', { flagged: 1, rewritten: 1, backupKey: KEY_NQ }),
    ]);
    expect(mockPut).toHaveBeenCalledTimes(2);
  });

  it('treats a fetchFuturesBars throw as a db failure: the root takes no further part', async () => {
    storeBar('ES', at('15:01'), 40);
    storeBar('NQ', at('15:01'), 40);
    print('ESH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    print('NQH7', '2026-12-18T15:01:10.000000Z', 212, 'buy');
    const dbError = new Error('Neon timeout');
    failRead = (symbol, startIso) =>
      symbol === 'ES' && startIso.startsWith('2026-12-19') ? dbError : null;
    const run = await repairShortBars(
      'uw-key',
      [input('ES', [[at('15:01'), 212]]), input('NQ', [[at('15:01'), 212]])],
      WINDOW,
      budget(),
      RUN_START_MS,
    );
    expect(run.roots).toEqual([
      rootResult('ES', { failure: { kind: 'db', error: dbError } }),
      rootResult('NQ', { flagged: 1, rewritten: 1, backupKey: KEY_NQ }),
    ]);
    expect(pagesServed).toEqual(['NQH7 2026-12-18T15:02:00.000000Z']);
    expect(updateCalls.map((c) => c.symbol)).toEqual(['NQ']);
  });
});
