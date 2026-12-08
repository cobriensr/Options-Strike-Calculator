// @vitest-environment node

/**
 * The rules the live index-candles cron and the nightly settle share
 * (api/_lib/index-bar-rules.ts): the symbol table, the regular minutes of a
 * session, which Schwab bars count as closed, the flat-run trust rule and the
 * halt minutes. All pure.
 *
 * The clock facts used (US DST in 2026 starts Sunday 03-08 and ends Sunday
 * 11-01): a session is 14:30Z-21:00Z in EST (UTC-5) and 13:30Z-20:00Z in EDT
 * (UTC-4). 2026-11-05 is EST and 2026-07-15 is EDT. 2026-11-27 is the Black
 * Friday half day (closes 13:00 ET = 18:00Z).
 */

import { describe, it, expect } from 'vitest';

import type { SettleCandle } from '../_lib/schwab-minute-bars.js';
import {
  INDEX_ROW_COLUMNS,
  INDEX_SYMBOLS,
  closedSchwabBars,
  haltMinutes,
  ohlcDiffers,
  regularMinutes,
  untrustedMinutes,
  type EtfBar,
  type IndexBarRow,
} from '../_lib/index-bar-rules.js';

const MINUTE = 60_000;
const at = (iso: string): number => Date.parse(iso);

/** A Schwab candle starting at `iso`, with a distinct price per call site. */
const candle = (iso: string, close = 100): SettleCandle => ({
  open: close,
  high: close + 1,
  low: close - 1,
  close,
  datetime: at(iso),
});

const zeroCandle = (iso: string): SettleCandle => ({
  open: 0,
  high: 0,
  low: 0,
  close: 0,
  datetime: at(iso),
});

const starts = (bars: readonly SettleCandle[]): number[] =>
  bars.map((b) => b.datetime);

describe('INDEX_SYMBOLS and INDEX_ROW_COLUMNS', () => {
  it('lists SPX first, with its Schwab symbol and ETF', () => {
    expect(INDEX_SYMBOLS).toEqual([
      { stored: 'SPX', schwab: '$SPX', etf: 'SPY' },
      { stored: 'NDX', schwab: '$NDX', etf: 'QQQ' },
    ]);
  });

  it('names the columns the writers store, in the row type order', () => {
    expect(INDEX_ROW_COLUMNS).toEqual([
      'symbol',
      'date',
      'timestamp',
      'open',
      'high',
      'low',
      'close',
      'volume',
      'market_time',
      'source',
    ]);
    const row: IndexBarRow = {
      symbol: 'SPX',
      date: '2026-11-05',
      timestamp: '2026-11-05T14:30:00.000Z',
      open: 1,
      high: 2,
      low: 0.5,
      close: 1.5,
      volume: 10,
      market_time: 'r',
      source: 'schwab',
    };
    expect(Object.keys(row)).toEqual([...INDEX_ROW_COLUMNS]);
  });
});

describe('regularMinutes', () => {
  it('lists 390 minutes for a full day, from 14:30Z to 20:59Z in EST', () => {
    const minutes = regularMinutes('2026-11-05');
    expect(minutes).toHaveLength(390);
    expect(minutes[0]).toBe(at('2026-11-05T14:30:00Z'));
    expect(minutes.at(-1)).toBe(at('2026-11-05T20:59:00Z'));
  });

  it('steps one minute at a time', () => {
    const minutes = regularMinutes('2026-11-05');
    expect(
      minutes.every((m, i) => i === 0 || m - (minutes[i - 1] ?? 0) === MINUTE),
    ).toBe(true);
  });

  it('lists 210 minutes for a half day, ending at 12:59 ET', () => {
    const minutes = regularMinutes('2026-11-27');
    expect(minutes).toHaveLength(210);
    expect(minutes[0]).toBe(at('2026-11-27T14:30:00Z'));
    expect(minutes.at(-1)).toBe(at('2026-11-27T17:59:00Z'));
  });

  it('starts at 13:30Z in EDT', () => {
    const minutes = regularMinutes('2026-07-15');
    expect(minutes).toHaveLength(390);
    expect(minutes[0]).toBe(at('2026-07-15T13:30:00Z'));
    expect(minutes.at(-1)).toBe(at('2026-07-15T19:59:00Z'));
  });

  it('rejects a malformed day', () => {
    expect(() => regularMinutes('11/05/2026')).toThrow(/malformed ET date/);
  });
});

describe('closedSchwabBars', () => {
  const DAY = '2026-11-05';

  it('drops the bar of the minute the clock is in', () => {
    // 10:03:20 ET. The 15:03Z bar is the forming one.
    const out = closedSchwabBars(
      [
        candle('2026-11-05T15:00:00Z'),
        candle('2026-11-05T15:01:00Z'),
        candle('2026-11-05T15:02:00Z'),
        candle('2026-11-05T15:03:00Z'),
      ],
      DAY,
      at('2026-11-05T15:03:20Z'),
    );
    expect(starts(out.bars)).toEqual([
      at('2026-11-05T15:00:00Z'),
      at('2026-11-05T15:01:00Z'),
      at('2026-11-05T15:02:00Z'),
    ]);
  });

  it('holds back the newest closed bar until a later bar is returned', () => {
    // The answer stops at 15:02Z and the clock is in 15:03Z: Schwab may not
    // have finished that bar, or the run's clock may be ahead of Schwab's.
    const out = closedSchwabBars(
      [
        candle('2026-11-05T15:00:00Z'),
        candle('2026-11-05T15:01:00Z'),
        candle('2026-11-05T15:02:00Z'),
      ],
      DAY,
      at('2026-11-05T15:03:20Z'),
    );
    expect(starts(out.bars)).toEqual([
      at('2026-11-05T15:00:00Z'),
      at('2026-11-05T15:01:00Z'),
    ]);
    expect(out.heldBack).toBe(at('2026-11-05T15:02:00Z'));
  });

  it('releases the newest bar when the answer holds the next minute', () => {
    // The forming 15:03Z bar proves Schwab has moved on from 15:02Z.
    const out = closedSchwabBars(
      [
        candle('2026-11-05T15:01:00Z'),
        candle('2026-11-05T15:02:00Z'),
        candle('2026-11-05T15:03:00Z'),
      ],
      DAY,
      at('2026-11-05T15:03:20Z'),
    );
    expect(starts(out.bars)).toEqual([
      at('2026-11-05T15:01:00Z'),
      at('2026-11-05T15:02:00Z'),
    ]);
    expect(out.heldBack).toBeNull();
  });

  it('releases the newest bar when any later bar is returned, gap or not', () => {
    // 15:02Z to 15:04Z are missing; the 15:05Z bar is the forming one.
    const out = closedSchwabBars(
      [
        candle('2026-11-05T15:00:00Z'),
        candle('2026-11-05T15:01:00Z'),
        candle('2026-11-05T15:05:00Z'),
      ],
      DAY,
      at('2026-11-05T15:05:10Z'),
    );
    expect(starts(out.bars)).toEqual([
      at('2026-11-05T15:00:00Z'),
      at('2026-11-05T15:01:00Z'),
    ]);
    expect(out.heldBack).toBeNull();
  });

  it('releases the last minute once the clock is past the close', () => {
    const bars = [
      candle('2026-11-05T20:57:00Z'),
      candle('2026-11-05T20:58:00Z'),
      candle('2026-11-05T20:59:00Z'),
    ];

    // 15:59:30 ET: the 20:59Z bar is still forming, so 20:58Z is the newest
    // closed bar and is held back (no later bar is in the answer).
    const during = closedSchwabBars(
      bars.slice(0, 2),
      DAY,
      at('2026-11-05T20:59:30Z'),
    );
    expect(starts(during.bars)).toEqual([at('2026-11-05T20:57:00Z')]);
    expect(during.heldBack).toBe(at('2026-11-05T20:58:00Z'));

    // 16:00:05 ET: no later bar will ever come.
    const after = closedSchwabBars(bars, DAY, at('2026-11-05T21:00:05Z'));
    expect(starts(after.bars)).toEqual(starts(bars));
    expect(after.heldBack).toBeNull();
  });

  it('releases at the close instant itself', () => {
    const bars = [
      candle('2026-11-05T20:58:00Z'),
      candle('2026-11-05T20:59:00Z'),
    ];
    const out = closedSchwabBars(bars, DAY, at('2026-11-05T21:00:00Z'));
    expect(starts(out.bars)).toEqual(starts(bars));
    expect(out.heldBack).toBeNull();
  });

  it('ends a half day at 12:59 and releases it after 13:00', () => {
    const day = '2026-11-27';
    const bars = [
      candle('2026-11-27T17:58:00Z'),
      candle('2026-11-27T17:59:00Z'),
    ];

    // 12:59:30 ET: 17:59Z is forming, 17:58Z is held back.
    const during = closedSchwabBars(
      bars.slice(0, 1),
      day,
      at('2026-11-27T17:59:30Z'),
    );
    expect(during.bars).toEqual([]);
    expect(during.heldBack).toBe(at('2026-11-27T17:58:00Z'));

    // 13:00:10 ET, with no bar after 12:59 in the answer: the close is 13:00,
    // not 16:00, so the last bar is released.
    const after = closedSchwabBars(bars, day, at('2026-11-27T18:00:10Z'));
    expect(starts(after.bars)).toEqual(starts(bars));
    expect(after.heldBack).toBeNull();
  });

  it('leaves a half day’s post-close bars out', () => {
    const day = '2026-11-27';
    const out = closedSchwabBars(
      [
        candle('2026-11-27T17:59:00Z'),
        candle('2026-11-27T18:00:00Z'),
        candle('2026-11-27T18:01:00Z'),
      ],
      day,
      at('2026-11-27T18:30:00Z'),
    );
    expect(starts(out.bars)).toEqual([at('2026-11-27T17:59:00Z')]);
    expect(out.heldBack).toBeNull();
  });

  it('drops an all-zero bar', () => {
    const out = closedSchwabBars(
      [
        candle('2026-11-05T15:00:00Z'),
        zeroCandle('2026-11-05T15:01:00Z'),
        candle('2026-11-05T15:02:00Z'),
        candle('2026-11-05T15:03:00Z'),
      ],
      DAY,
      at('2026-11-05T15:03:20Z'),
    );
    expect(starts(out.bars)).toEqual([
      at('2026-11-05T15:00:00Z'),
      at('2026-11-05T15:02:00Z'),
    ]);
    expect(out.heldBack).toBeNull();
  });

  it('keeps a bar that is zero in only some fields', () => {
    const partial: SettleCandle = {
      open: 0,
      high: 5,
      low: 0,
      close: 0,
      datetime: at('2026-11-05T15:00:00Z'),
    };
    const out = closedSchwabBars(
      [partial, candle('2026-11-05T15:01:00Z')],
      DAY,
      at('2026-11-05T15:01:30Z'),
    );
    expect(out.bars).toEqual([partial]);
  });

  it('counts an all-zero bar the answer holds as a later bar', () => {
    // Schwab has moved on to 15:01Z even though that bar is unusable, so the
    // 15:00Z bar is final.
    const out = closedSchwabBars(
      [candle('2026-11-05T15:00:00Z'), zeroCandle('2026-11-05T15:01:00Z')],
      DAY,
      at('2026-11-05T15:02:20Z'),
    );
    expect(starts(out.bars)).toEqual([at('2026-11-05T15:00:00Z')]);
    expect(out.heldBack).toBeNull();
  });

  it('ignores bars before the open and after the close', () => {
    const out = closedSchwabBars(
      [
        candle('2026-11-04T20:59:00Z'), // the day before
        candle('2026-11-05T14:29:00Z'), // 09:29 ET
        candle('2026-11-05T14:30:00Z'),
        candle('2026-11-05T20:59:00Z'),
        candle('2026-11-05T21:00:00Z'), // 16:00 ET
        candle('2026-11-05T22:00:00Z'), // after hours
      ],
      DAY,
      at('2026-11-05T23:00:00Z'),
    );
    expect(starts(out.bars)).toEqual([
      at('2026-11-05T14:30:00Z'),
      at('2026-11-05T20:59:00Z'),
    ]);
    expect(out.heldBack).toBeNull();
  });

  it('sorts bars and keeps the later of a repeated minute', () => {
    const out = closedSchwabBars(
      [
        candle('2026-11-05T15:02:00Z'),
        candle('2026-11-05T15:00:00Z', 100),
        candle('2026-11-05T15:01:00Z'),
        candle('2026-11-05T15:00:00Z', 105),
        candle('2026-11-05T15:03:00Z'),
      ],
      DAY,
      at('2026-11-05T15:03:20Z'),
    );
    expect(starts(out.bars)).toEqual([
      at('2026-11-05T15:00:00Z'),
      at('2026-11-05T15:01:00Z'),
      at('2026-11-05T15:02:00Z'),
    ]);
    // The second 15:00Z bar in the answer replaces the first.
    expect(out.bars[0]?.close).toBe(105);
  });

  it('returns nothing before the open', () => {
    const out = closedSchwabBars(
      [candle('2026-11-05T14:30:00Z')],
      DAY,
      at('2026-11-05T14:00:00Z'),
    );
    expect(out).toEqual({ bars: [], heldBack: null });
  });

  it('returns nothing for an empty answer', () => {
    expect(closedSchwabBars([], DAY, at('2026-11-05T15:03:20Z'))).toEqual({
      bars: [],
      heldBack: null,
    });
  });
});

describe('untrustedMinutes', () => {
  const T0 = at('2026-11-05T15:00:00Z');
  const ts = (i: number): number => T0 + i * MINUTE;

  /** A Schwab bar with every price equal. */
  const flat = (i: number, price = 6000): SettleCandle => ({
    open: price,
    high: price,
    low: price,
    close: price,
    datetime: ts(i),
  });
  /** A Schwab bar that moved. */
  const moving = (i: number): SettleCandle => ({
    open: 6000,
    high: 6002,
    low: 5999,
    close: 6001,
    datetime: ts(i),
  });
  /** An ETF bar that moved inside its minute. */
  const etfMoving = (i: number, close = 600): EtfBar => ({
    ts: ts(i),
    open: close,
    high: close + 0.2,
    low: close - 0.2,
    close,
    volume: 1000,
  });
  /** An ETF bar with every price equal. */
  const etfFlat = (i: number, price = 600): EtfBar => ({
    ts: ts(i),
    open: price,
    high: price,
    low: price,
    close: price,
    volume: 0,
  });
  const etfMap = (...bars: EtfBar[]): Map<number, EtfBar> =>
    new Map(bars.map((b) => [b.ts, b]));

  it('distrusts 3 flat bars at one price while the ETF moves', () => {
    const out = untrustedMinutes(
      [moving(0), flat(1), flat(2), flat(3)],
      etfMap(etfMoving(1), etfMoving(2), etfMoving(3)),
    );
    expect([...out].sort((a, b) => a - b)).toEqual([ts(1), ts(2), ts(3)]);
  });

  it('distrusts every bar of a longer run', () => {
    const out = untrustedMinutes(
      [flat(0), flat(1), flat(2), flat(3), flat(4)],
      etfMap(etfMoving(0), etfMoving(1), etfMoving(2), etfMoving(3)),
    );
    expect([...out].sort((a, b) => a - b)).toEqual([
      ts(0),
      ts(1),
      ts(2),
      ts(3),
      ts(4),
    ]);
  });

  it('counts the ETF as moving when its flat bars sit at different prices', () => {
    const out = untrustedMinutes(
      [flat(0), flat(1), flat(2)],
      etfMap(etfFlat(0, 600), etfFlat(1, 600.1), etfFlat(2, 600.1)),
    );
    expect([...out].sort((a, b) => a - b)).toEqual([ts(0), ts(1), ts(2)]);
  });

  it('counts the ETF as moving on one moving bar among missing ones', () => {
    const out = untrustedMinutes(
      [flat(0), flat(1), flat(2)],
      etfMap(etfMoving(1)),
    );
    expect([...out].sort((a, b) => a - b)).toEqual([ts(0), ts(1), ts(2)]);
  });

  it('trusts 2 flat bars', () => {
    const out = untrustedMinutes(
      [moving(0), flat(1), flat(2), moving(3)],
      etfMap(etfMoving(1), etfMoving(2)),
    );
    expect(out.size).toBe(0);
  });

  it('trusts a flat run when the ETF is flat at one price (halt)', () => {
    const out = untrustedMinutes(
      [flat(0), flat(1), flat(2)],
      etfMap(etfFlat(0), etfFlat(1), etfFlat(2)),
    );
    expect(out.size).toBe(0);
  });

  it('trusts a flat run with one flat ETF bar and the rest missing (halt)', () => {
    const out = untrustedMinutes(
      [flat(0), flat(1), flat(2)],
      etfMap(etfFlat(1)),
    );
    expect(out.size).toBe(0);
  });

  it('trusts a flat run when the ETF has no bars (halt)', () => {
    expect(untrustedMinutes([flat(0), flat(1), flat(2)], new Map()).size).toBe(
      0,
    );
  });

  it('looks only at the ETF bars of the run’s own minutes', () => {
    const out = untrustedMinutes(
      [flat(0), flat(1), flat(2), moving(3)],
      etfMap(etfFlat(0), etfFlat(1), etfFlat(2), etfMoving(3), etfMoving(4)),
    );
    expect(out.size).toBe(0);
  });

  it('does not join flat bars across a missing minute', () => {
    // Minute 2 is missing: two runs of 2, neither long enough.
    const out = untrustedMinutes(
      [flat(0), flat(1), flat(3), flat(4)],
      etfMap(etfMoving(0), etfMoving(1), etfMoving(3), etfMoving(4)),
    );
    expect(out.size).toBe(0);
  });

  it('does not join flat bars across a bar that moved', () => {
    const out = untrustedMinutes(
      [flat(0), flat(1), moving(2), flat(3), flat(4)],
      etfMap(etfMoving(0), etfMoving(1), etfMoving(2), etfMoving(3)),
    );
    expect(out.size).toBe(0);
  });

  it('does not count a bar that ranged and closed at the run’s price', () => {
    // Minute 2 opened, ran and came back to 6000: it is not flat, so the run
    // of flat bars at 6000 is 2 long.
    const ranged: SettleCandle = {
      open: 6000,
      high: 6003,
      low: 5998,
      close: 6000,
      datetime: ts(2),
    };
    const out = untrustedMinutes(
      [flat(0), flat(1), ranged],
      etfMap(etfMoving(0), etfMoving(1), etfMoving(2)),
    );
    expect(out.size).toBe(0);
  });

  it('treats flat bars at two prices as two runs', () => {
    // 3 + 3: both runs count, and only the one the ETF moved during is
    // distrusted.
    const out = untrustedMinutes(
      [
        flat(0, 6000),
        flat(1, 6000),
        flat(2, 6000),
        flat(3, 6010),
        flat(4, 6010),
        flat(5, 6010),
      ],
      etfMap(
        etfFlat(0),
        etfFlat(1),
        etfFlat(2),
        etfMoving(3),
        etfMoving(4),
        etfMoving(5),
      ),
    );
    expect([...out].sort((a, b) => a - b)).toEqual([ts(3), ts(4), ts(5)]);
  });

  it('does not add up flat bars at two prices into one run', () => {
    // 2 + 2 consecutive flat bars: four flat minutes in a row, but at two
    // prices.
    const out = untrustedMinutes(
      [flat(0, 6000), flat(1, 6000), flat(2, 6010), flat(3, 6010)],
      etfMap(etfMoving(0), etfMoving(1), etfMoving(2), etfMoving(3)),
    );
    expect(out.size).toBe(0);
  });

  it('finds a run in bars given out of order', () => {
    const out = untrustedMinutes(
      [flat(2), moving(0), flat(1), flat(3)],
      etfMap(etfMoving(1), etfMoving(2), etfMoving(3)),
    );
    expect([...out].sort((a, b) => a - b)).toEqual([ts(1), ts(2), ts(3)]);
  });

  it('finds a run that ends the bars and one that starts them', () => {
    const out = untrustedMinutes(
      [flat(0), flat(1), flat(2), moving(3), flat(4), flat(5), flat(6)],
      etfMap(etfMoving(1), etfMoving(5)),
    );
    expect([...out].sort((a, b) => a - b)).toEqual([
      ts(0),
      ts(1),
      ts(2),
      ts(4),
      ts(5),
      ts(6),
    ]);
  });

  it('returns an empty set for no bars', () => {
    expect(untrustedMinutes([], etfMap(etfMoving(0))).size).toBe(0);
  });
});

describe('haltMinutes', () => {
  const T0 = at('2026-11-05T15:00:00Z');
  const ts = (i: number): number => T0 + i * MINUTE;
  const schwabBar = (i: number): SettleCandle => ({
    open: 1,
    high: 2,
    low: 0.5,
    close: 1.5,
    datetime: ts(i),
  });
  const etfBar = (i: number): EtfBar => ({
    ts: ts(i),
    open: 1,
    high: 2,
    low: 0.5,
    close: 1.5,
    volume: null,
  });

  it('lists minutes missing from both Schwab and the ETF', () => {
    const minutes = [ts(0), ts(1), ts(2), ts(3), ts(4)];
    const out = haltMinutes(
      minutes,
      new Map([
        [ts(0), schwabBar(0)],
        [ts(3), schwabBar(3)],
      ]),
      new Map([
        [ts(1), etfBar(1)],
        [ts(3), etfBar(3)],
      ]),
    );
    expect(out).toEqual([ts(2), ts(4)]);
  });

  it('lists nothing when every minute has a bar from one side', () => {
    expect(
      haltMinutes(
        [ts(0), ts(1)],
        new Map([[ts(0), schwabBar(0)]]),
        new Map([[ts(1), etfBar(1)]]),
      ),
    ).toEqual([]);
  });

  it('lists every minute when neither side has a bar', () => {
    expect(haltMinutes([ts(0), ts(1)], new Map(), new Map())).toEqual([
      ts(0),
      ts(1),
    ]);
  });
});

describe('ohlcDiffers', () => {
  const base = { open: 6000, high: 6002, low: 5999, close: 6001 };

  it('is false for equal numbers', () => {
    expect(ohlcDiffers(base, { ...base })).toBe(false);
  });

  it('is false for a number and the same value as a numeric string', () => {
    expect(
      ohlcDiffers(base, {
        open: '6000.00',
        high: '6002',
        low: '5999.0',
        close: '6001.000',
      }),
    ).toBe(false);
  });

  it.each(['open', 'high', 'low', 'close'] as const)(
    'is true when only %s differs',
    (field) => {
      expect(ohlcDiffers(base, { ...base, [field]: base[field] + 0.01 })).toBe(
        true,
      );
    },
  );

  it('is true for a string that differs from the number', () => {
    expect(ohlcDiffers(base, { ...base, close: '6001.01' })).toBe(true);
  });

  it('ignores every field outside open, high, low and close', () => {
    const a = { ...base, volume: 10, source: 'schwab' };
    const b = { ...base, volume: 99, source: 'etf_live' };
    expect(ohlcDiffers(a, b)).toBe(false);
  });

  it('counts a value that is not a number as different', () => {
    expect(ohlcDiffers(base, { ...base, open: 'n/a' })).toBe(true);
  });
});
