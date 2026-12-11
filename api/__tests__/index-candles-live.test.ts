// @vitest-environment node

/**
 * The live write decision (api/_lib/index-candles-live.ts): for one symbol's
 * closed Schwab bars, closed ETF bars, today's stored rows, the untrusted
 * minutes and a fallback ratio, what the live cron writes for every closed
 * regular minute (a Schwab row, a fallback row, a demotion or nothing), and
 * the counts the report carries. All pure.
 *
 * The clock facts used: 2026-11-05 is EST (UTC-5), so the session runs
 * 14:30Z-21:00Z and minute `i` of the session starts at `at(i)`. 2026-11-27
 * is the Black Friday half day (closes 13:00 ET = 18:00Z, 210 minutes).
 * `nowIn(i)` puts the clock 4 s into minute `i`, so minutes 0..i-1 are closed.
 */

import { describe, it, expect } from 'vitest';

import type { BarSource, EtfBar, StoredBar } from '../_lib/index-bar-rules.js';
import { fallbackBar } from '../_lib/index-fallback-ratio.js';
import {
  REWRITE_MINUTES,
  STREAK_MINUTES,
  decideLiveWrites,
  needsFallback,
  type LiveDecision,
  type LiveSymbolInput,
} from '../_lib/index-candles-live.js';
import type { SettleCandle } from '../_lib/schwab-minute-bars.js';

const MINUTE = 60_000;
const DAY = '2026-11-05';
const OPEN = Date.parse('2026-11-05T14:30:00.000Z');
const at = (i: number): number => OPEN + i * MINUTE;
const nowIn = (i: number): number => at(i) + 4_000;
const iso = (i: number): string => new Date(at(i)).toISOString();

/** A Schwab bar that moved (it is never flat), with a distinct price per minute. */
const candle = (i: number, close = 6000 + i): SettleCandle => ({
  open: close - 1,
  high: close + 2,
  low: close - 2,
  close,
  datetime: at(i),
});

const etfBar = (i: number, volume: number | null = 100): EtfBar => ({
  ts: at(i),
  open: 599,
  high: 602,
  low: 598,
  close: 600 + i,
  volume,
});

/** The stored row that `candle(i)` and `etfBar(i)` would produce: no change. */
const storedBar = (
  i: number,
  source: BarSource | null = 'schwab',
  over: Partial<StoredBar> = {},
): StoredBar => {
  const c = candle(i);
  return {
    ts: at(i),
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: 100,
    source,
    ...over,
  };
};

const mapOf = <T extends { ts: number }>(items: readonly T[]): Map<number, T> =>
  new Map(items.map((item) => [item.ts, item]));

/** An input with nothing in it: one closed minute (0), no data, no ratio. */
function input(over: Partial<LiveSymbolInput> = {}): LiveSymbolInput {
  return {
    symbol: 'SPX',
    day: DAY,
    nowMs: nowIn(1),
    schwab: [],
    heldBack: null,
    etf: new Map<number, EtfBar>(),
    stored: new Map<number, StoredBar>(),
    untrusted: new Set<number>(),
    ratio: null,
    ...over,
  };
}

/**
 * `closed` minutes, each with a Schwab bar, an ETF bar and a stored `schwab`
 * row that all agree: a run over them decides nothing.
 */
function matched(closed: number): {
  schwab: SettleCandle[];
  etf: Map<number, EtfBar>;
  stored: Map<number, StoredBar>;
} {
  const minutes = Array.from({ length: closed }, (_, i) => i);
  return {
    schwab: minutes.map((i) => candle(i)),
    etf: mapOf(minutes.map((i) => etfBar(i))),
    stored: mapOf(minutes.map((i) => storedBar(i))),
  };
}

const counts = (
  over: Partial<LiveDecision['counts']> = {},
): LiveDecision['counts'] => ({
  schwabBars: 0,
  written: 0,
  replacedFallback: 0,
  fallbackWritten: 0,
  demoted: 0,
  untrustedKept: 0,
  revised: 0,
  empty: 0,
  etfNotClosed: 0,
  ...over,
});

const stamps = (rows: readonly { timestamp: string }[]): string[] =>
  rows.map((r) => r.timestamp);

describe('the constants', () => {
  it('rewrites within 10 minutes and watches a streak of 5', () => {
    expect(REWRITE_MINUTES).toBe(10);
    expect(STREAK_MINUTES).toBe(5);
  });
});

describe('decideLiveWrites: a trusted Schwab bar', () => {
  it('writes a missing minute as schwab', () => {
    const d = decideLiveWrites(
      input({
        schwab: [candle(0)],
        etf: mapOf([etfBar(0, 250)]),
        ratio: 1.5,
      }),
    );
    expect(d.schwabRows).toEqual([
      {
        symbol: 'SPX',
        date: DAY,
        timestamp: iso(0),
        open: candle(0).open,
        high: candle(0).high,
        low: candle(0).low,
        close: candle(0).close,
        volume: 250,
        market_time: 'r',
        source: 'schwab',
      },
    ]);
    expect(d.fallbackRows).toEqual([]);
    expect(d.demoteRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 1, written: 1 }));
    expect(d.revisedOutsideWindow).toEqual([]);
    expect(d.streakAllFallback).toBe(false);
  });

  it('carries the symbol and day of the input into the row', () => {
    const d = decideLiveWrites(
      input({
        symbol: 'NDX',
        day: '2026-11-27',
        nowMs: Date.parse('2026-11-27T14:34:00.000Z'),
        schwab: [
          {
            open: 1,
            high: 3,
            low: 0.5,
            close: 2,
            datetime: Date.parse('2026-11-27T14:30:00.000Z'),
          },
        ],
      }),
    );
    expect(d.schwabRows).toMatchObject([
      {
        symbol: 'NDX',
        date: '2026-11-27',
        timestamp: '2026-11-27T14:30:00.000Z',
      },
    ]);
  });

  it('replaces an etf_live row with schwab', () => {
    const d = decideLiveWrites(
      input({
        schwab: [candle(0)],
        etf: mapOf([etfBar(0, 250)]),
        stored: mapOf([storedBar(0, 'etf_live', { volume: 80 })]),
      }),
    );
    expect(stamps(d.schwabRows)).toEqual([iso(0)]);
    expect(d.schwabRows[0]).toMatchObject({ source: 'schwab', volume: 250 });
    expect(d.counts).toEqual(
      counts({ schwabBars: 1, written: 1, replacedFallback: 1 }),
    );
  });

  it('decides nothing for a stored schwab row that already matches', () => {
    const { schwab, etf, stored } = matched(4);
    const d = decideLiveWrites(input({ nowMs: nowIn(4), schwab, etf, stored }));
    expect(d.schwabRows).toEqual([]);
    expect(d.fallbackRows).toEqual([]);
    expect(d.demoteRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 4 }));
    expect(d.revisedOutsideWindow).toEqual([]);
  });

  it('rewrites a schwab row that changed within 10 minutes and counts it revised', () => {
    const { schwab, etf, stored } = matched(3);
    stored.set(at(2), storedBar(2, 'schwab', { close: 5999 }));
    const d = decideLiveWrites(input({ nowMs: nowIn(3), schwab, etf, stored }));
    expect(stamps(d.schwabRows)).toEqual([iso(2)]);
    expect(d.schwabRows[0]).toMatchObject({
      close: candle(2).close,
      source: 'schwab',
    });
    expect(d.counts).toEqual(counts({ schwabBars: 3, written: 1, revised: 1 }));
    expect(d.revisedOutsideWindow).toEqual([]);
  });

  it.each(['open', 'high', 'low', 'close'] as const)(
    'counts a change in %s alone as revised',
    (field) => {
      const { schwab, etf, stored } = matched(2);
      stored.set(at(1), storedBar(1, 'schwab', { [field]: 1 }));
      const d = decideLiveWrites(
        input({ nowMs: nowIn(2), schwab, etf, stored }),
      );
      expect(stamps(d.schwabRows)).toEqual([iso(1)]);
      expect(d.counts.revised).toBe(1);
    },
  );

  it('refreshes volume alone without counting a revision', () => {
    const { schwab, etf, stored } = matched(2);
    stored.set(at(1), storedBar(1, 'schwab', { volume: 0 }));
    etf.set(at(1), etfBar(1, 321));
    const d = decideLiveWrites(input({ nowMs: nowIn(2), schwab, etf, stored }));
    expect(stamps(d.schwabRows)).toEqual([iso(1)]);
    expect(d.schwabRows[0]?.volume).toBe(321);
    expect(d.counts).toEqual(counts({ schwabBars: 2, written: 1 }));
    expect(d.revisedOutsideWindow).toEqual([]);
  });

  it('lists a change outside the window and does not write it', () => {
    const { schwab, etf, stored } = matched(20);
    stored.set(at(5), storedBar(5, 'schwab', { close: 5999 }));
    const d = decideLiveWrites(
      input({ nowMs: nowIn(20), schwab, etf, stored }),
    );
    expect(d.schwabRows).toEqual([]);
    expect(d.revisedOutsideWindow).toEqual([at(5)]);
    expect(d.counts).toEqual(counts({ schwabBars: 20 }));
  });

  it('lists every outside-window change, oldest first', () => {
    const { schwab, etf, stored } = matched(20);
    stored.set(at(7), storedBar(7, 'schwab', { high: 1 }));
    stored.set(at(2), storedBar(2, 'schwab', { low: 1 }));
    const d = decideLiveWrites(
      input({ nowMs: nowIn(20), schwab, etf, stored }),
    );
    expect(d.revisedOutsideWindow).toEqual([at(2), at(7)]);
  });

  it.each([
    [10, 'a change exactly 10 minutes back is inside the window'],
    [9, 'a change 11 minutes back is outside it'],
  ])('draws the window edge at minute %i: %s', (minute) => {
    const { schwab, etf, stored } = matched(20);
    stored.set(at(minute), storedBar(minute, 'schwab', { close: 5999 }));
    const d = decideLiveWrites(
      input({ nowMs: nowIn(20), schwab, etf, stored }),
    );
    if (minute === 10) {
      expect(stamps(d.schwabRows)).toEqual([iso(10)]);
      expect(d.counts.revised).toBe(1);
      expect(d.revisedOutsideWindow).toEqual([]);
    } else {
      expect(d.schwabRows).toEqual([]);
      expect(d.counts.revised).toBe(0);
      expect(d.revisedOutsideWindow).toEqual([at(9)]);
    }
  });

  it('ignores a volume-only change outside the window', () => {
    const { schwab, etf, stored } = matched(20);
    stored.set(at(3), storedBar(3, 'schwab', { volume: 0 }));
    const d = decideLiveWrites(
      input({ nowMs: nowIn(20), schwab, etf, stored }),
    );
    expect(d.schwabRows).toEqual([]);
    expect(d.revisedOutsideWindow).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 20 }));
  });

  it('leaves a NULL-source row alone', () => {
    const d = decideLiveWrites(
      input({
        nowMs: nowIn(2),
        schwab: [candle(0), candle(1)],
        etf: mapOf([etfBar(0), etfBar(1)]),
        stored: mapOf([
          // Differs from Schwab's bar.
          storedBar(0, null, { close: 1 }),
          // Untrusted, with a fallback possible.
          storedBar(1, null),
        ]),
        untrusted: new Set([at(1)]),
        ratio: 2,
      }),
    );
    expect(d.schwabRows).toEqual([]);
    expect(d.fallbackRows).toEqual([]);
    expect(d.demoteRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 2 }));
    expect(d.revisedOutsideWindow).toEqual([]);
  });

  it('leaves an etf_fit row alone', () => {
    const d = decideLiveWrites(
      input({
        schwab: [candle(0, 7000)],
        etf: mapOf([etfBar(0)]),
        stored: mapOf([storedBar(0, 'etf_fit')]),
        ratio: 2,
      }),
    );
    expect(d.schwabRows).toEqual([]);
    expect(d.fallbackRows).toEqual([]);
    expect(d.demoteRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 1 }));
  });

  it('skips the held-back minute: no fallback, not empty', () => {
    const d = decideLiveWrites(
      input({
        nowMs: nowIn(3),
        schwab: [candle(0), candle(1)],
        heldBack: at(2),
        etf: mapOf([etfBar(0), etfBar(1), etfBar(2)]),
        ratio: 2,
      }),
    );
    expect(stamps(d.schwabRows)).toEqual([iso(0), iso(1)]);
    expect(d.fallbackRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 2, written: 2 }));
  });

  it('leaves a stored row at the held-back minute alone', () => {
    const d = decideLiveWrites(
      input({
        schwab: [],
        heldBack: at(0),
        etf: mapOf([etfBar(0)]),
        stored: mapOf([storedBar(0, 'schwab', { close: 1 })]),
        untrusted: new Set([at(0)]),
        ratio: 2,
      }),
    );
    expect(d.schwabRows).toEqual([]);
    expect(d.demoteRows).toEqual([]);
    expect(d.counts).toEqual(counts());
  });
});

describe('decideLiveWrites: no trusted Schwab bar', () => {
  it('writes a fallback bar when Schwab has no bar for a missing minute', () => {
    const etf = etfBar(0, 40);
    const d = decideLiveWrites(input({ etf: mapOf([etf]), ratio: 10 }));
    expect(d.fallbackRows).toEqual([fallbackBar('SPX', DAY, etf, 10)]);
    expect(d.fallbackRows[0]).toMatchObject({
      timestamp: iso(0),
      close: 6000,
      volume: 40,
      market_time: 'r',
      source: 'etf_live',
    });
    expect(d.schwabRows).toEqual([]);
    expect(d.demoteRows).toEqual([]);
    expect(d.counts).toEqual(counts({ fallbackWritten: 1 }));
  });

  it('writes a fallback bar when the only Schwab bar for a missing minute is untrusted', () => {
    const etf = etfBar(0, 40);
    const d = decideLiveWrites(
      input({
        schwab: [candle(0)],
        etf: mapOf([etf]),
        untrusted: new Set([at(0)]),
        ratio: 10,
      }),
    );
    expect(d.schwabRows).toEqual([]);
    expect(d.fallbackRows).toEqual([fallbackBar('SPX', DAY, etf, 10)]);
    expect(d.counts).toEqual(counts({ schwabBars: 1, fallbackWritten: 1 }));
  });

  it('takes the fallback volume as 0 when the ETF has none and no row exists', () => {
    const d = decideLiveWrites(
      input({ etf: mapOf([etfBar(0, null)]), ratio: 10 }),
    );
    expect(d.fallbackRows[0]?.volume).toBe(0);
  });

  it('leaves the minute empty with no ETF bar', () => {
    const d = decideLiveWrites(input({ ratio: 10 }));
    expect(d.fallbackRows).toEqual([]);
    expect(d.counts).toEqual(counts({ empty: 1 }));
  });

  it('leaves the minute empty with no ratio', () => {
    const d = decideLiveWrites(input({ etf: mapOf([etfBar(0)]), ratio: null }));
    expect(d.fallbackRows).toEqual([]);
    expect(d.counts).toEqual(counts({ empty: 1 }));
  });

  it('counts each empty minute once and still fills the others', () => {
    const d = decideLiveWrites(
      input({
        nowMs: nowIn(3),
        etf: mapOf([etfBar(1)]),
        ratio: 10,
      }),
    );
    expect(stamps(d.fallbackRows)).toEqual([iso(1)]);
    expect(d.counts).toEqual(counts({ fallbackWritten: 1, empty: 2 }));
  });

  it('leaves a stored etf_live row as it is', () => {
    const d = decideLiveWrites(
      input({
        etf: mapOf([etfBar(0)]),
        stored: mapOf([storedBar(0, 'etf_live')]),
        ratio: 10,
      }),
    );
    expect(d.fallbackRows).toEqual([]);
    expect(d.demoteRows).toEqual([]);
    expect(d.counts).toEqual(counts());
  });

  it.each<[string, BarSource]>([
    ['etf_live', 'etf_live'],
    ['etf_fit', 'etf_fit'],
  ])('does not demote an untrusted %s row', (_, source) => {
    const d = decideLiveWrites(
      input({
        schwab: [candle(0)],
        etf: mapOf([etfBar(0)]),
        stored: mapOf([storedBar(0, source)]),
        untrusted: new Set([at(0)]),
        ratio: 2,
      }),
    );
    expect(d.demoteRows).toEqual([]);
    expect(d.schwabRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 1 }));
  });

  it('demotes a stored untrusted schwab row', () => {
    const etf = etfBar(0, 55);
    const d = decideLiveWrites(
      input({
        schwab: [candle(0)],
        etf: mapOf([etf]),
        stored: mapOf([storedBar(0, 'schwab', { volume: 7 })]),
        untrusted: new Set([at(0)]),
        ratio: 2,
      }),
    );
    expect(d.demoteRows).toEqual([fallbackBar('SPX', DAY, etf, 2)]);
    expect(d.demoteRows[0]).toMatchObject({ source: 'etf_live', volume: 55 });
    expect(d.schwabRows).toEqual([]);
    expect(d.fallbackRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 1, demoted: 1 }));
  });

  it.each([[undefined], [false]])(
    'demotes a stored untrusted schwab row when keepUntrusted is %s',
    (keepUntrusted) => {
      const d = decideLiveWrites(
        input({
          schwab: [candle(0)],
          etf: mapOf([etfBar(0, 55)]),
          stored: mapOf([storedBar(0)]),
          untrusted: new Set([at(0)]),
          ratio: 2,
          keepUntrusted,
        }),
      );
      expect(stamps(d.demoteRows)).toEqual([iso(0)]);
      expect(d.counts).toEqual(counts({ schwabBars: 1, demoted: 1 }));
    },
  );

  // The prior-session ratio is yesterday's: good enough for a minute Schwab
  // never delivered, not for replacing a Schwab bar already held.
  it('keeps a stored untrusted schwab row, even with a ratio and an ETF bar, when keepUntrusted is true', () => {
    const d = decideLiveWrites(
      input({
        schwab: [candle(0)],
        etf: mapOf([etfBar(0, 55)]),
        stored: mapOf([storedBar(0)]),
        untrusted: new Set([at(0)]),
        ratio: 2,
        keepUntrusted: true,
      }),
    );
    expect(d.demoteRows).toEqual([]);
    expect(d.fallbackRows).toEqual([]);
    expect(d.schwabRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 1, untrustedKept: 1 }));
  });

  it('still fills a missing minute and keeps the stored untrusted row when keepUntrusted is true', () => {
    // Minute 0: stored untrusted schwab row. Minute 1: no bar, no row, an ETF bar.
    const etf1 = etfBar(1, 77);
    const d = decideLiveWrites(
      input({
        nowMs: nowIn(2),
        schwab: [candle(0)],
        etf: mapOf([etfBar(0), etf1]),
        stored: mapOf([storedBar(0)]),
        untrusted: new Set([at(0)]),
        ratio: 2,
        keepUntrusted: true,
      }),
    );
    expect(d.demoteRows).toEqual([]);
    expect(d.fallbackRows).toEqual([fallbackBar('SPX', DAY, etf1, 2)]);
    expect(d.counts).toEqual(
      counts({ schwabBars: 1, fallbackWritten: 1, untrustedKept: 1 }),
    );
  });

  it.each([
    ['there is no closed ETF bar', input({ ratio: 2 })],
    ['there is no ratio', input({ etf: mapOf([etfBar(0)]), ratio: null })],
  ])('keeps an untrusted row when no fallback can be made: %s', (_, base) => {
    const d = decideLiveWrites({
      ...base,
      schwab: [candle(0)],
      stored: mapOf([storedBar(0)]),
      untrusted: new Set([at(0)]),
    });
    expect(d.demoteRows).toEqual([]);
    expect(d.schwabRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 1, untrustedKept: 1 }));
  });

  it('leaves a stored schwab row alone when Schwab gave no bar for it', () => {
    const d = decideLiveWrites(
      input({
        etf: mapOf([etfBar(0)]),
        stored: mapOf([storedBar(0)]),
        ratio: 2,
      }),
    );
    expect(d.demoteRows).toEqual([]);
    expect(d.counts).toEqual(counts());
  });

  it('treats a failed Schwab call as no bars', () => {
    const base = {
      nowMs: nowIn(3),
      etf: mapOf([etfBar(0), etfBar(2)]),
      stored: mapOf([storedBar(1)]),
      ratio: 2,
    };
    const failed = decideLiveWrites(input({ ...base, schwab: null }));
    expect(failed).toEqual(decideLiveWrites(input({ ...base, schwab: [] })));
    expect(stamps(failed.fallbackRows)).toEqual([iso(0), iso(2)]);
    expect(failed.schwabRows).toEqual([]);
    expect(failed.demoteRows).toEqual([]);
    expect(failed.counts).toEqual(counts({ fallbackWritten: 2 }));
  });
});

describe('decideLiveWrites: volume', () => {
  it('keeps the stored volume when the ETF bar is not closed yet', () => {
    const { schwab, etf, stored } = matched(3);
    // Minute 1 (a stored etf_live row) and minute 2 (a stored schwab row that
    // changed) have no closed ETF bar yet.
    etf.delete(at(1));
    etf.delete(at(2));
    stored.set(at(1), storedBar(1, 'etf_live', { volume: 80 }));
    stored.set(at(2), storedBar(2, 'schwab', { volume: 90, close: 5999 }));
    const d = decideLiveWrites(input({ nowMs: nowIn(3), schwab, etf, stored }));
    expect(d.schwabRows.map((r) => [r.timestamp, r.volume])).toEqual([
      [iso(1), 80],
      [iso(2), 90],
    ]);
    expect(d.counts.etfNotClosed).toBe(2);
  });

  it('writes volume 0 for a new minute whose ETF bar is not closed yet', () => {
    const d = decideLiveWrites(input({ schwab: [candle(0)] }));
    expect(d.schwabRows[0]?.volume).toBe(0);
    expect(d.counts).toEqual(
      counts({ schwabBars: 1, written: 1, etfNotClosed: 1 }),
    );
  });

  it('does not rewrite a schwab row for the missing ETF bar alone', () => {
    const { schwab, etf, stored } = matched(2);
    etf.delete(at(1));
    const d = decideLiveWrites(input({ nowMs: nowIn(2), schwab, etf, stored }));
    expect(d.schwabRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 2 }));
  });

  it('reads a stored volume that arrives as a numeric string', () => {
    // A driver returns BIGINT as a string. Cast it the way a row would carry it.
    const asString = (n: number): number => String(n) as unknown as number;
    const { schwab, etf, stored } = matched(2);
    // Minute 0: the stored '100' equals the ETF bar's 100, so no rewrite.
    stored.set(at(0), storedBar(0, 'schwab', { volume: asString(100) }));
    // Minute 1: an etf_live row with no closed ETF bar keeps its stored volume,
    // as a number.
    etf.delete(at(1));
    stored.set(at(1), storedBar(1, 'etf_live', { volume: asString(80) }));
    const d = decideLiveWrites(input({ nowMs: nowIn(2), schwab, etf, stored }));
    expect(d.schwabRows.map((r) => [r.timestamp, r.volume])).toEqual([
      [iso(1), 80],
    ]);
  });

  it('takes no volume from an ETF bar with NULL volume', () => {
    const d = decideLiveWrites(
      input({
        nowMs: nowIn(3),
        schwab: [candle(0), candle(1)],
        etf: mapOf([etfBar(0, null), etfBar(1, null), etfBar(2, null)]),
        stored: mapOf([
          storedBar(0, 'etf_live', { volume: 9 }),
          storedBar(1, 'schwab', { volume: 123 }),
        ]),
        untrusted: new Set([at(1)]),
        ratio: 2,
      }),
    );
    // Minute 0: Schwab replaces the fallback and keeps its stored volume.
    expect(d.schwabRows.map((r) => [r.timestamp, r.volume])).toEqual([
      [iso(0), 9],
    ]);
    // Minute 1: the demotion keeps the stored schwab row's volume.
    expect(d.demoteRows.map((r) => [r.timestamp, r.volume])).toEqual([
      [iso(1), 123],
    ]);
    // Minute 2: nothing stored, so 0.
    expect(d.fallbackRows.map((r) => [r.timestamp, r.volume])).toEqual([
      [iso(2), 0],
    ]);
    // An ETF bar exists for each minute, so none is "not closed".
    expect(d.counts.etfNotClosed).toBe(0);
  });
});

describe('decideLiveWrites: which minutes are decided', () => {
  it.each([
    ['at the start of the minute', at(2)],
    ['59.999 s into the minute', at(2) + 59_999],
  ])('never decides the minute the clock is in, %s', (_, nowMs) => {
    const d = decideLiveWrites(
      input({
        nowMs,
        schwab: [candle(0), candle(1), candle(2)],
        etf: mapOf([etfBar(0), etfBar(1), etfBar(2)]),
        ratio: 2,
      }),
    );
    expect(stamps(d.schwabRows)).toEqual([iso(0), iso(1)]);
    expect(d.fallbackRows).toEqual([]);
    expect(d.counts.empty).toBe(0);
  });

  it('decides nothing before the first regular minute has closed', () => {
    const d = decideLiveWrites(
      input({
        nowMs: nowIn(0),
        schwab: [candle(0)],
        etf: mapOf([etfBar(0)]),
        ratio: 2,
      }),
    );
    expect(d.schwabRows).toEqual([]);
    expect(d.counts).toEqual(counts({ schwabBars: 1 }));
    expect(d.streakAllFallback).toBe(false);
  });

  it('decides every regular minute of the session once the clock is past the close', () => {
    const d = decideLiveWrites(
      input({
        nowMs: Date.parse('2026-11-05T21:30:00.000Z'),
        schwab: Array.from({ length: 400 }, (_, i) => candle(i)),
      }),
    );
    expect(d.schwabRows).toHaveLength(390);
    expect(d.schwabRows.at(-1)?.timestamp).toBe(iso(389));
    expect(d.counts.written).toBe(390);
    expect(d.counts.etfNotClosed).toBe(390);
  });

  it('decides 210 minutes on a half day', () => {
    const open = Date.parse('2026-11-27T14:30:00.000Z');
    const bars = Array.from({ length: 240 }, (_, i) => ({
      open: 6000,
      high: 6002,
      low: 5998,
      close: 6001,
      datetime: open + i * MINUTE,
    }));
    const d = decideLiveWrites(
      input({
        day: '2026-11-27',
        nowMs: Date.parse('2026-11-27T20:00:00.000Z'),
        schwab: bars,
      }),
    );
    expect(d.schwabRows).toHaveLength(210);
    expect(d.schwabRows.at(-1)?.timestamp).toBe('2026-11-27T17:59:00.000Z');
  });
});

describe('decideLiveWrites: the streak', () => {
  /** Minutes 0..4 closed, each stored etf_live: the control that flags. */
  const streakCase = (): {
    base: LiveSymbolInput;
    stored: Map<number, StoredBar>;
  } => {
    const stored = mapOf([0, 1, 2, 3, 4].map((i) => storedBar(i, 'etf_live')));
    return { base: input({ nowMs: nowIn(5), schwab: null, stored }), stored };
  };

  it('flags a streak of 5 etf_live minutes', () => {
    expect(decideLiveWrites(streakCase().base).streakAllFallback).toBe(true);
  });

  it('counts minutes stored, written as fallback and demoted this run', () => {
    const d = decideLiveWrites(
      input({
        nowMs: nowIn(6),
        schwab: null,
        // Minute 0 is older than the last 5 and may be anything.
        stored: mapOf([
          storedBar(0, 'schwab'),
          storedBar(1, 'etf_live'),
          storedBar(2, 'etf_live'),
          storedBar(4, 'schwab'),
          storedBar(5, 'etf_live'),
        ]),
        etf: mapOf([etfBar(3), etfBar(4)]),
        untrusted: new Set([at(4)]),
        ratio: 2,
      }),
    );
    // Minute 3 is written as a fallback, minute 4 is demoted.
    expect(stamps(d.fallbackRows)).toEqual([iso(3)]);
    expect(stamps(d.demoteRows)).toEqual([iso(4)]);
    expect(d.streakAllFallback).toBe(true);
  });

  it('looks only at the last 5 closed minutes', () => {
    const stored = mapOf([
      storedBar(0, 'schwab'),
      storedBar(1, 'schwab'),
      ...[2, 3, 4, 5, 6].map((i) => storedBar(i, 'etf_live')),
    ]);
    const d = decideLiveWrites(
      input({ nowMs: nowIn(7), schwab: null, stored }),
    );
    expect(d.streakAllFallback).toBe(true);
  });

  it.each<
    [string, (base: LiveSymbolInput, stored: Map<number, StoredBar>) => void]
  >([
    ['a stored schwab row', (_, stored) => stored.set(at(2), storedBar(2))],
    ['a NULL-source row', (_, stored) => stored.set(at(2), storedBar(2, null))],
    [
      'an etf_fit row',
      (_, stored) => stored.set(at(2), storedBar(2, 'etf_fit')),
    ],
    [
      'a minute Schwab replaces this run',
      (base) => {
        base.schwab = [candle(2)];
      },
    ],
  ])('does not flag the streak when one of the 5 is %s', (_, breakIt) => {
    const { base, stored } = streakCase();
    breakIt(base, stored);
    expect(decideLiveWrites(base).streakAllFallback).toBe(false);
  });

  it.each([0, 4])(
    'does not flag the streak when the end minute %i of the 5 is not etf_live',
    (minute) => {
      const { base, stored } = streakCase();
      stored.set(at(minute), storedBar(minute));
      expect(decideLiveWrites(base).streakAllFallback).toBe(false);
    },
  );

  it.each([
    ['one', 6],
    ['two', 7],
  ])(
    'flags the streak with %s empty minute(s) after the 5 (UW has not closed the newest ETF bar)',
    (_, closed) => {
      const { base } = streakCase();
      // Minutes 0..4 stay stored etf_live; the minutes after them have no row,
      // no ETF bar and no ratio, so each one is empty.
      const d = decideLiveWrites({ ...base, nowMs: nowIn(closed) });
      expect(d.counts.empty).toBe(closed - 5);
      expect(d.streakAllFallback).toBe(true);
    },
  );

  it('flags the streak across an empty minute in the middle', () => {
    const { base, stored } = streakCase();
    stored.delete(at(2));
    stored.set(at(5), storedBar(5, 'etf_live'));
    const d = decideLiveWrites({ ...base, nowMs: nowIn(6) });
    expect(d.counts.empty).toBe(1);
    expect(d.streakAllFallback).toBe(true);
  });

  it('does not flag the streak when an empty minute leaves fewer than 5 rows', () => {
    const { base, stored } = streakCase();
    stored.delete(at(2));
    const d = decideLiveWrites({ ...base, nowMs: nowIn(6) });
    expect(d.counts.empty).toBe(2);
    expect(d.streakAllFallback).toBe(false);
  });

  it('does not let an empty minute hide a minute that is not etf_live', () => {
    const { base, stored } = streakCase();
    stored.set(at(3), storedBar(3));
    const d = decideLiveWrites({ ...base, nowMs: nowIn(6) });
    expect(d.counts.empty).toBe(1);
    expect(d.streakAllFallback).toBe(false);
  });

  it.each<[string, StoredBar | null]>([
    ['has no row', null],
    ['is stored as schwab', storedBar(5)],
  ])('skips the held-back minute when it %s', (_, row) => {
    const { base, stored } = streakCase();
    if (row !== null) stored.set(at(5), row);
    const d = decideLiveWrites({
      ...base,
      nowMs: nowIn(6),
      schwab: [],
      heldBack: at(5),
    });
    expect(d.counts.empty).toBe(0);
    expect(d.streakAllFallback).toBe(true);
  });

  it('does not count a held-back minute that is stored etf_live toward the 5', () => {
    const { base } = streakCase();
    const d = decideLiveWrites({ ...base, schwab: [], heldBack: at(4) });
    expect(d.streakAllFallback).toBe(false);
  });

  it('does not flag a streak before 5 minutes have closed', () => {
    const stored = mapOf([0, 1, 2, 3].map((i) => storedBar(i, 'etf_live')));
    const base = input({ nowMs: nowIn(4), schwab: null, stored });
    expect(decideLiveWrites(base).streakAllFallback).toBe(false);
    // One more closed minute, and the same rows make a streak.
    base.nowMs = nowIn(5);
    stored.set(at(4), storedBar(4, 'etf_live'));
    expect(decideLiveWrites(base).streakAllFallback).toBe(true);
  });
});

describe('needsFallback', () => {
  it('is true for a missing minute with no trusted bar', () => {
    expect(
      needsFallback({ ...input({ etf: mapOf([etfBar(0)]) }), schwab: [] }),
    ).toBe(true);
  });

  it('is true for a missing minute whose only Schwab bar is untrusted', () => {
    expect(
      needsFallback({
        ...input({ etf: mapOf([etfBar(0)]) }),
        schwab: [candle(0)],
        untrusted: new Set([at(0)]),
      }),
    ).toBe(true);
  });

  it('is true for a stored untrusted schwab row', () => {
    expect(
      needsFallback({
        ...input({ etf: mapOf([etfBar(0)]) }),
        schwab: [candle(0)],
        stored: mapOf([storedBar(0)]),
        untrusted: new Set([at(0)]),
      }),
    ).toBe(true);
  });

  it('is true when the Schwab call failed', () => {
    expect(
      needsFallback({ ...input({ etf: mapOf([etfBar(0)]) }), schwab: null }),
    ).toBe(true);
  });

  describe('with keepUntrusted', () => {
    const untrustedStored = {
      schwab: [candle(0)],
      stored: mapOf([storedBar(0)]),
      untrusted: new Set([at(0)]),
    };

    it('is false when only a stored untrusted schwab row would be demoted', () => {
      expect(
        needsFallback({
          ...input({ etf: mapOf([etfBar(0)]) }),
          ...untrustedStored,
          keepUntrusted: true,
        }),
      ).toBe(false);
    });

    it('is true when a missing minute needs a fallback beside the untrusted row', () => {
      expect(
        needsFallback({
          ...input({ nowMs: nowIn(2), etf: mapOf([etfBar(0), etfBar(1)]) }),
          ...untrustedStored,
          keepUntrusted: true,
        }),
      ).toBe(true);
    });
  });

  it('is false when every minute has a trusted bar', () => {
    const { schwab, etf } = matched(3);
    expect(needsFallback({ ...input({ nowMs: nowIn(3), etf }), schwab })).toBe(
      false,
    );
  });

  it('is false when every minute is stored', () => {
    const { etf, stored } = matched(3);
    expect(
      needsFallback({ ...input({ nowMs: nowIn(3), etf, stored }), schwab: [] }),
    ).toBe(false);
  });

  it('is false when the only uncovered minute is held back', () => {
    expect(
      needsFallback({
        ...input({ etf: mapOf([etfBar(0)]) }),
        schwab: [],
        heldBack: at(0),
      }),
    ).toBe(false);
  });

  it('is false when the uncovered minute has no ETF bar, which a ratio would not help', () => {
    expect(needsFallback({ ...input(), schwab: [] })).toBe(false);
  });

  it('is false for a NULL-source row, which is never decided', () => {
    expect(
      needsFallback({
        ...input({ etf: mapOf([etfBar(0)]) }),
        schwab: [candle(0)],
        stored: mapOf([storedBar(0, null)]),
        untrusted: new Set([at(0)]),
      }),
    ).toBe(false);
  });
});
