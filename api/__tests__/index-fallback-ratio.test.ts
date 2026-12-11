// @vitest-environment node

/**
 * The fallback ratio (api/_lib/index-fallback-ratio.ts): the reference taken
 * from the stored Schwab minutes, the one-quote ratio for the open, the
 * prior-session ratio for an outage at the open, and the `etf_live` bar built
 * from a closed ETF bar and any of them. All pure.
 *
 * The clock fact used: 2026-11-05 is EST (UTC-5), so the session runs
 * 14:30Z-21:00Z and minute `i` of the session starts at `OPEN + i * MINUTE`.
 */

import { describe, it, expect } from 'vitest';

import {
  INDEX_ROW_COLUMNS,
  type BarSource,
  type EtfBar,
  type IndexBarRow,
  type StoredBar,
} from '../_lib/index-bar-rules.js';
import {
  QUOTE_MAX_AGE_MS,
  REFERENCE_MIN,
  REFERENCE_MINUTES,
  fallbackBar,
  priorSessionRatio,
  quoteRatio,
  referenceRatio,
  type PriorSessionPair,
  type QuoteSnapshot,
} from '../_lib/index-fallback-ratio.js';

const MINUTE = 60_000;
const OPEN = Date.parse('2026-11-05T14:30:00.000Z');
const CLOSE = Date.parse('2026-11-05T21:00:00.000Z');
const at = (i: number): number => OPEN + i * MINUTE;

// ── referenceRatio ──────────────────────────────────────────

/** A flat stored bar (only `close` matters to the reference). */
const stored = (
  i: number,
  close: number,
  source: BarSource | null = 'schwab',
): StoredBar => ({
  ts: at(i),
  open: close,
  high: close,
  low: close,
  close,
  volume: 10,
  source,
});

const etf = (
  i: number,
  close: number,
  volume: number | null = 1000,
): EtfBar => ({
  ts: at(i),
  open: close,
  high: close,
  low: close,
  close,
  volume,
});

/** One minute of a scenario: its stored bar, its ETF bar (none when absent) and its trust. */
interface Minute {
  stored: StoredBar;
  etf?: EtfBar;
  untrusted?: boolean;
}

/** A trusted, ETF-backed Schwab minute whose ratio is `storedClose / 100`. */
const good = (i: number, storedClose: number): Minute => ({
  stored: stored(i, storedClose),
  etf: etf(i, 100),
});

/** The three arguments of `referenceRatio`, built from a scenario. */
function inputs(
  minutes: readonly Minute[],
): [Map<number, StoredBar>, Map<number, EtfBar>, Set<number>] {
  const storedMap = new Map<number, StoredBar>();
  const etfMap = new Map<number, EtfBar>();
  const untrusted = new Set<number>();
  for (const m of minutes) {
    storedMap.set(m.stored.ts, m.stored);
    if (m.etf !== undefined) etfMap.set(m.etf.ts, m.etf);
    if (m.untrusted === true) untrusted.add(m.stored.ts);
  }
  return [storedMap, etfMap, untrusted];
}

const reference = (minutes: readonly Minute[]): number | null =>
  referenceRatio(...inputs(minutes));

describe('constants', () => {
  it('uses the rule from the design: 30 minutes, at least 5, a 30 s quote', () => {
    expect(REFERENCE_MINUTES).toBe(30);
    expect(REFERENCE_MIN).toBe(5);
    expect(QUOTE_MAX_AGE_MS).toBe(30_000);
  });
});

describe('referenceRatio', () => {
  it('is the median over the latest 30 trusted schwab minutes', () => {
    // 40 minutes, newest first in the map so insertion order is no help. The
    // oldest 10 (minutes 0-9) sit at ratio 10; minutes 10-38 climb from 11.00
    // by 0.01 and the newest (minute 39) is an outlier at 50. The latest 30
    // are minutes 10-39: sorted, the middle pair is 11.14 and 11.15.
    const minutes: Minute[] = [];
    for (let i = 0; i < 10; i++) minutes.push(good(i, 1000));
    for (let i = 10; i < 39; i++) minutes.push(good(i, 1100 + (i - 10)));
    minutes.push(good(39, 5000));
    const ratio = reference(minutes.reverse());
    expect(ratio).toBeCloseTo(11.145, 10);
  });

  it('counts the latest 30 by minute, not a 30-minute clock window', () => {
    // 6 qualifying minutes an hour apart: a clock window would hold one.
    const minutes = [0, 60, 120, 180, 240, 300].map((i) => good(i, 1100));
    expect(reference(minutes)).toBeCloseTo(11, 10);
  });

  it('takes 30 qualifying minutes even when skipped minutes sit between them', () => {
    // Good minutes 0-24 at ratio 20, skipped minutes 25-44, good minutes 45-49
    // at ratio 11. The latest 30 qualifying minutes are all 30 good ones (25 at
    // 20, 5 at 11): median 20. Taking the latest 30 minutes first and
    // filtering after would leave 5 at 20 and 5 at 11: median 15.5.
    const minutes: Minute[] = [];
    for (let i = 0; i < 25; i++) minutes.push(good(i, 2000));
    for (let i = 25; i < 45; i++) {
      minutes.push({
        stored: stored(i, 9900),
        etf: etf(i, 100),
        untrusted: true,
      });
    }
    for (let i = 45; i < 50; i++) minutes.push(good(i, 1100));
    expect(reference(minutes)).toBeCloseTo(20, 10);
  });

  // The closes below are in time order and not monotone, so the median can't
  // come out right from the order the minutes arrive in.
  it('is the mean of the middle pair for an even count', () => {
    const minutes = [1800, 1000, 2000, 1200, 1600, 1400].map((close, i) =>
      good(i, close),
    );
    expect(reference(minutes)).toBeCloseTo(15, 10);
  });

  it('is the middle value for an odd count', () => {
    const minutes = [1400, 1000, 5000, 1200, 1600].map((close, i) =>
      good(i, close),
    );
    expect(reference(minutes)).toBeCloseTo(14, 10);
  });

  // Six skipped minutes per kind, newer than five good ones at ratio 11. A
  // skipped kind that leaked in would hold 6 of 11 values at ratio 99 and move
  // the median to 99.
  const skipped: [string, (i: number) => Minute][] = [
    [
      'etf_live',
      (i) => ({ stored: stored(i, 9900, 'etf_live'), etf: etf(i, 100) }),
    ],
    [
      'etf_fit',
      (i) => ({ stored: stored(i, 9900, 'etf_fit'), etf: etf(i, 100) }),
    ],
    [
      'pre-migration (no source)',
      (i) => ({ stored: stored(i, 9900, null), etf: etf(i, 100) }),
    ],
    [
      'untrusted',
      (i) => ({ stored: stored(i, 9900), etf: etf(i, 100), untrusted: true }),
    ],
    ['ETF-less', (i) => ({ stored: stored(i, 9900) })],
    ['a zero ETF close', (i) => ({ stored: stored(i, 9900), etf: etf(i, 0) })],
    [
      'a NaN ETF close',
      (i) => ({ stored: stored(i, 9900), etf: etf(i, Number.NaN) }),
    ],
    [
      'a zero stored close',
      (i) => ({ stored: stored(i, 0), etf: etf(i, 100) }),
    ],
  ];

  it.each(skipped)('skips %s minutes', (_label, bad) => {
    const minutes: Minute[] = [];
    for (let i = 0; i < 5; i++) minutes.push(good(i, 1100));
    for (let i = 5; i < 11; i++) minutes.push(bad(i));
    expect(reference(minutes)).toBeCloseTo(11, 10);
  });

  it('skips untrusted minutes by timestamp, whatever the stored bar looks like', () => {
    const minutes: Minute[] = [];
    for (let i = 0; i < 5; i++) minutes.push(good(i, 1100));
    for (let i = 5; i < 11; i++) {
      minutes.push({ ...good(i, 9900), untrusted: true });
    }
    expect(reference(minutes)).toBeCloseTo(11, 10);
  });

  it('is null under 5 qualifying minutes, however many were given', () => {
    const minutes: Minute[] = [];
    for (let i = 0; i < 4; i++) minutes.push(good(i, 1100));
    for (let i = 4; i < 20; i++) {
      minutes.push({ stored: stored(i, 1100, 'etf_live'), etf: etf(i, 100) });
    }
    expect(reference(minutes)).toBeNull();
  });

  it('is a number at exactly 5 qualifying minutes', () => {
    const minutes = [0, 1, 2, 3, 4].map((i) => good(i, 1100));
    expect(reference(minutes)).toBeCloseTo(11, 10);
  });

  it('is null with no minutes at all', () => {
    expect(reference([])).toBeNull();
  });
});

// ── quoteRatio ──────────────────────────────────────────────

describe('quoteRatio', () => {
  const NOW = CLOSE - 60 * MINUTE;
  const quote = (over: Partial<QuoteSnapshot> = {}): QuoteSnapshot => ({
    indexLast: 7250,
    indexTradeTimeMs: NOW - 5_000,
    etfLast: 625,
    ...over,
  });

  it('is index over ETF when the trade is in date and the market is open', () => {
    expect(quoteRatio(quote(), NOW, CLOSE)).toBeCloseTo(11.6, 10);
  });

  it('accepts a trade exactly 30 s old, before or after the run', () => {
    expect(
      quoteRatio(quote({ indexTradeTimeMs: NOW - 30_000 }), NOW, CLOSE),
    ).toBeCloseTo(11.6, 10);
    expect(
      quoteRatio(quote({ indexTradeTimeMs: NOW + 30_000 }), NOW, CLOSE),
    ).toBeCloseTo(11.6, 10);
  });

  it('is null when the trade is 31 s stale', () => {
    expect(
      quoteRatio(quote({ indexTradeTimeMs: NOW - 31_000 }), NOW, CLOSE),
    ).toBeNull();
  });

  it('is null when the trade time is more than 30 s ahead of the run', () => {
    expect(
      quoteRatio(quote({ indexTradeTimeMs: NOW + 31_000 }), NOW, CLOSE),
    ).toBeNull();
  });

  it('is null from the close on, and a number the millisecond before', () => {
    const lastMs = CLOSE - 1;
    expect(
      quoteRatio(quote({ indexTradeTimeMs: lastMs }), lastMs, CLOSE),
    ).toBeCloseTo(11.6, 10);
    expect(
      quoteRatio(quote({ indexTradeTimeMs: CLOSE }), CLOSE, CLOSE),
    ).toBeNull();
    expect(
      quoteRatio(
        quote({ indexTradeTimeMs: CLOSE + 1_000 }),
        CLOSE + 1_000,
        CLOSE,
      ),
    ).toBeNull();
  });

  it.each([
    ['a zero index price', { indexLast: 0 }],
    ['a zero ETF price', { etfLast: 0 }],
    ['a negative index price', { indexLast: -7250 }],
    ['a negative ETF price', { etfLast: -625 }],
    ['a NaN index price', { indexLast: Number.NaN }],
    ['a NaN ETF price', { etfLast: Number.NaN }],
    ['an infinite index price', { indexLast: Number.POSITIVE_INFINITY }],
    ['an infinite ETF price', { etfLast: Number.POSITIVE_INFINITY }],
  ] as [string, Partial<QuoteSnapshot>][])('is null for %s', (_label, over) => {
    expect(quoteRatio(quote(over), NOW, CLOSE)).toBeNull();
  });

  it.each([
    ['a missing index price', { indexLast: undefined }],
    ['a missing ETF price', { etfLast: undefined }],
    ['a missing tradeTime', { indexTradeTimeMs: undefined }],
    ['a NaN tradeTime', { indexTradeTimeMs: Number.NaN }],
  ] as [string, Partial<QuoteSnapshot>][])('is null for %s', (_label, over) => {
    expect(quoteRatio(quote(over), NOW, CLOSE)).toBeNull();
  });

  it('is null for an empty snapshot', () => {
    expect(quoteRatio({}, NOW, CLOSE)).toBeNull();
  });
});

// ── priorSessionRatio ───────────────────────────────────────

describe('priorSessionRatio', () => {
  /** One prior-session pair: stored Schwab close and ETF close of minute `i`. */
  const pair = (
    i: number,
    indexClose: number,
    etfClose = 100,
  ): PriorSessionPair => ({ ts: at(i), indexClose, etfClose });

  it('is the median over the latest 30 pairs, however they arrive', () => {
    // 40 pairs, newest first as the query returns them. The oldest 10 sit at
    // ratio 10; pairs 10-38 climb from 11.00 by 0.01 and the newest (39) is an
    // outlier at 50. The latest 30 are pairs 10-39: the middle pair is 11.14
    // and 11.15, so the median is 11.145.
    const pairs: PriorSessionPair[] = [];
    for (let i = 0; i < 10; i++) pairs.push(pair(i, 1000));
    for (let i = 10; i < 39; i++) pairs.push(pair(i, 1100 + (i - 10)));
    pairs.push(pair(39, 5000));
    expect(priorSessionRatio(pairs.reverse())).toBeCloseTo(11.145, 10);
  });

  it('takes the same median as referenceRatio over the same minutes', () => {
    const closes = [1800, 1000, 2000, 1200, 1600, 1400];
    const pairs = closes.map((close, i) => pair(i, close));
    expect(priorSessionRatio(pairs)).toBe(
      reference(closes.map((close, i) => good(i, close))),
    );
    expect(priorSessionRatio(pairs)).toBeCloseTo(15, 10);
  });

  it('needs at least 5 pairs', () => {
    const closes = [1100, 1100, 1100, 1100, 1100];
    expect(
      priorSessionRatio(closes.slice(0, 4).map((c, i) => pair(i, c))),
    ).toBeNull();
    expect(priorSessionRatio(closes.map((c, i) => pair(i, c)))).toBeCloseTo(
      11,
      10,
    );
  });

  it('is null for no pairs', () => {
    expect(priorSessionRatio([])).toBeNull();
  });

  // Four good pairs and a bad one are four usable pairs, under the minimum: a
  // bad value must not stand in for a fifth. With one more good pair there
  // are five, and the ratio is theirs alone.
  it.each([
    ['a NaN index close', pair(10, Number.NaN)],
    ['a zero index close', pair(10, 0)],
    ['a negative index close', pair(10, -5)],
    ['a NaN ETF close', pair(10, 1100, Number.NaN)],
    ['a zero ETF close', pair(10, 1100, 0)],
    ['an infinite index close', pair(10, Number.POSITIVE_INFINITY)],
  ])('drops a pair with %s', (_label, bad) => {
    const four = [0, 1, 2, 3].map((i) => pair(i, 1100));
    expect(priorSessionRatio([...four, bad])).toBeNull();
    expect(priorSessionRatio([...four, bad, pair(11, 1100)])).toBeCloseTo(
      11,
      10,
    );
  });
});

// ── fallbackBar ─────────────────────────────────────────────

describe('fallbackBar', () => {
  // Prices that stay exact in binary, so the products compare with toEqual.
  const bar: EtfBar = {
    ts: at(7),
    open: 100.25,
    high: 101.5,
    low: 99.75,
    close: 100.5,
    volume: 1234,
  };

  it('scales every price by the ratio and keeps the ETF volume', () => {
    expect(fallbackBar('SPX', '2026-11-05', bar, 4)).toEqual({
      symbol: 'SPX',
      date: '2026-11-05',
      timestamp: '2026-11-05T14:37:00.000Z',
      open: 401,
      high: 406,
      low: 399,
      close: 402,
      volume: 1234,
      market_time: 'r',
      source: 'etf_live',
    });
  });

  it('stores 0 when the ETF has no volume', () => {
    expect(
      fallbackBar('NDX', '2026-11-05', { ...bar, volume: null }, 4).volume,
    ).toBe(0);
  });

  it('keeps a real zero volume as 0', () => {
    expect(
      fallbackBar('NDX', '2026-11-05', { ...bar, volume: 0 }, 4).volume,
    ).toBe(0);
  });

  it('takes the symbol and day it is given and the bar start as an ISO timestamp', () => {
    const row = fallbackBar(
      'NDX',
      '2026-07-15',
      { ...bar, ts: Date.parse('2026-07-15T13:30:00.000Z') },
      2,
    );
    expect(row.symbol).toBe('NDX');
    expect(row.date).toBe('2026-07-15');
    expect(row.timestamp).toBe('2026-07-15T13:30:00.000Z');
  });

  it('is a complete row: exactly the columns the writers store', () => {
    const row: IndexBarRow = fallbackBar('SPX', '2026-11-05', bar, 4);
    expect(Object.keys(row).sort()).toEqual([...INDEX_ROW_COLUMNS].sort());
  });
});
