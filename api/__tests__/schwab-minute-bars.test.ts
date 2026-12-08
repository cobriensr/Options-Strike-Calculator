// @vitest-environment node

/**
 * The Schwab `/pricehistory` minute-bar helpers that do not depend on which
 * symbol family they serve (api/_lib/schwab-minute-bars.ts): the session
 * windowing, the request path and the payload check, each with its failure
 * modes. The market-internals rules built on them (clamp, all-zero, bar
 * counts) are tested in market-internals-settle.test.ts.
 *
 * The clock facts used (US DST in 2026 starts Sunday 03-08 and ends Sunday
 * 11-01): a session is 14:30Z-21:00Z in EST (UTC-5) and 13:30Z-20:00Z in EDT
 * (UTC-4). 2026-11-05 and 2026-11-06 are EST, 2026-03-24 and 2026-07-15 are
 * EDT; 2026-03-09 is the Monday after the spring switch (EDT, the Friday
 * before it, 03-06, is EST) and 2026-11-02 the Monday after the autumn switch
 * (EST, the Friday before it, 10-30, is EDT). 2026-11-27 is the Black Friday
 * half day (closes 13:00 ET = 18:00Z), the day after the Thanksgiving holiday
 * (2026-11-26).
 */

import { describe, it, expect } from 'vitest';

import * as settle from '../_lib/market-internals-settle.js';
import {
  FETCH_MARGIN_MS,
  SettleFailure,
  fetchWindow,
  isAllZero,
  parsePriceHistory,
  pricehistoryPath,
  sessionBars,
  sessionSpan,
  type SettleCandle,
} from '../_lib/schwab-minute-bars.js';

/** A candle whose close is `close`, starting at the ISO instant `iso`. */
const bar = (iso: string, close = 100): SettleCandle => ({
  open: close,
  high: close,
  low: close,
  close,
  datetime: Date.parse(iso),
});

const isoOf = (c: SettleCandle): string => new Date(c.datetime).toISOString();

describe('sessionBars', () => {
  it('keeps 09:30-15:59 ET bars of each requested session', () => {
    // Per session: 09:29 ET (before the open), 09:30, 15:59 and 16:00 (the
    // close, exclusive).
    const candles = ['2026-11-05', '2026-11-06'].flatMap((day) => [
      bar(`${day}T14:29:00Z`),
      bar(`${day}T14:30:00Z`),
      bar(`${day}T20:59:00Z`),
      bar(`${day}T21:00:00Z`),
    ]);

    const out = sessionBars(candles, ['2026-11-05', '2026-11-06']);

    expect([...out.bySession.keys()]).toEqual(['2026-11-05', '2026-11-06']);
    for (const day of ['2026-11-05', '2026-11-06']) {
      expect((out.bySession.get(day) ?? []).map(isoOf)).toEqual([
        `${day}T14:30:00.000Z`,
        `${day}T20:59:00.000Z`,
      ]);
    }
    expect(out.outOfSession).toBe(4);
    expect(out.duplicates).toBe(0);
  });

  it('counts a bar after the close, on the same ET day, as out of session', () => {
    // 2026-11-07T01:00Z is 20:00 ET on 11-06: the day matches, the window
    // does not.
    const out = sessionBars(
      [bar('2026-11-06T14:30:00Z'), bar('2026-11-07T01:00:00Z')],
      ['2026-11-06'],
    );

    expect(out.bySession.get('2026-11-06')).toHaveLength(1);
    expect(out.outOfSession).toBe(1);
  });

  it('ends a half day at 12:59 ET', () => {
    const out = sessionBars(
      [
        bar('2026-11-27T14:30:00Z'), // 09:30 ET
        bar('2026-11-27T17:59:00Z'), // 12:59 ET, the last minute
        bar('2026-11-27T18:00:00Z'), // 13:00 ET, the close
        bar('2026-11-27T20:59:00Z'), // 15:59 ET, a full day's last minute
      ],
      ['2026-11-27'],
    );

    expect((out.bySession.get('2026-11-27') ?? []).map(isoOf)).toEqual([
      '2026-11-27T14:30:00.000Z',
      '2026-11-27T17:59:00.000Z',
    ]);
    expect(out.outOfSession).toBe(2);
  });

  it('drops bars of days not requested', () => {
    const out = sessionBars(
      [
        bar('2026-11-05T15:00:00Z'), // in a session, but not asked for
        bar('2026-11-06T15:00:00Z'),
        bar('2026-11-09T15:00:00Z'),
      ],
      ['2026-11-06'],
    );

    expect([...out.bySession.keys()]).toEqual(['2026-11-06']);
    expect(out.bySession.get('2026-11-06')).toHaveLength(1);
    expect(out.outOfSession).toBe(2);
  });

  it('keeps the later of two bars with one timestamp and counts the duplicate', () => {
    const out = sessionBars(
      [
        bar('2026-11-06T15:00:00Z', 1),
        bar('2026-11-06T15:01:00Z', 5),
        bar('2026-11-06T15:00:00Z', 2),
      ],
      ['2026-11-06'],
    );

    const kept = out.bySession.get('2026-11-06') ?? [];
    expect(kept.map((c) => [isoOf(c), c.close])).toEqual([
      ['2026-11-06T15:00:00.000Z', 2],
      ['2026-11-06T15:01:00.000Z', 5],
    ]);
    expect(out.duplicates).toBe(1);
    expect(out.outOfSession).toBe(0);
  });

  it('sorts bars that arrive out of order', () => {
    const out = sessionBars(
      [
        bar('2026-11-06T15:02:00Z'),
        bar('2026-11-06T15:00:00Z'),
        bar('2026-11-06T15:01:00Z'),
      ],
      ['2026-11-06'],
    );

    expect((out.bySession.get('2026-11-06') ?? []).map(isoOf)).toEqual([
      '2026-11-06T15:00:00.000Z',
      '2026-11-06T15:01:00.000Z',
      '2026-11-06T15:02:00.000Z',
    ]);
  });

  it('gives a requested session with no bars an empty list', () => {
    const out = sessionBars(
      [bar('2026-11-06T15:00:00Z')],
      ['2026-11-05', '2026-11-06'],
    );

    expect(out.bySession.get('2026-11-05')).toEqual([]);
    expect(out.bySession.get('2026-11-06')).toHaveLength(1);
  });

  it('keeps an all-zero bar: the caller decides what it means', () => {
    const zero: SettleCandle = {
      open: 0,
      high: 0,
      low: 0,
      close: 0,
      datetime: Date.parse('2026-11-06T15:00:00Z'),
    };

    const out = sessionBars([zero], ['2026-11-06']);

    expect(out.bySession.get('2026-11-06')).toEqual([zero]);
    expect(out.outOfSession).toBe(0);
  });

  it('counts every bar as out of session when no session is requested', () => {
    const out = sessionBars([bar('2026-11-06T15:00:00Z')], []);

    expect(out.bySession.size).toBe(0);
    expect(out.outOfSession).toBe(1);
  });

  // The ET day of a bar and the session window come from two separate offset
  // lookups, so a wrong offset on either side would empty a whole session.
  // `Edges`: the session, then its open and its close as UTC clock times.
  type Edges = readonly [day: string, openZ: string, closeZ: string];
  const SUMMER: Edges = ['2026-07-15', '13:30', '20:00']; // EDT
  const FRI_BEFORE_SPRING: Edges = ['2026-03-06', '14:30', '21:00']; // EST
  const MON_AFTER_SPRING: Edges = ['2026-03-09', '13:30', '20:00']; // EDT
  const FRI_BEFORE_AUTUMN: Edges = ['2026-10-30', '13:30', '20:00']; // EDT
  const MON_AFTER_AUTUMN: Edges = ['2026-11-02', '14:30', '21:00']; // EST

  /** `hhmm` UTC on `day`, shifted by `minutes`, as an ISO instant. */
  const shifted = (day: string, hhmm: string, minutes: number): string =>
    new Date(Date.parse(`${day}T${hhmm}:00Z`) + minutes * 60_000).toISOString();

  /** The minute before the open, the open, the last minute and the close. */
  const edgeBars = ([day, openZ, closeZ]: Edges): SettleCandle[] => [
    bar(shifted(day, openZ, -1)),
    bar(shifted(day, openZ, 0)),
    bar(shifted(day, closeZ, -1)),
    bar(shifted(day, closeZ, 0)),
  ];

  /** The two bars of `edgeBars` that are inside the session. */
  const keptIso = ([day, openZ, closeZ]: Edges): string[] => [
    shifted(day, openZ, 0),
    shifted(day, closeZ, -1),
  ];

  it.each([
    ['a summer (EDT) session', SUMMER],
    ['the Friday before the spring switch (EST)', FRI_BEFORE_SPRING],
    ['the Monday after the spring switch (EDT)', MON_AFTER_SPRING],
    ['the Friday before the autumn switch (EDT)', FRI_BEFORE_AUTUMN],
    ['the Monday after the autumn switch (EST)', MON_AFTER_AUTUMN],
  ] as const)(
    'keeps the open and the last minute of %s, drops the minute either side',
    (_label, edges) => {
      const out = sessionBars(edgeBars(edges), [edges[0]]);

      expect((out.bySession.get(edges[0]) ?? []).map(isoOf)).toEqual(
        keptIso(edges),
      );
      expect(out.outOfSession).toBe(2);
    },
  );

  it.each([
    ['spring', FRI_BEFORE_SPRING, MON_AFTER_SPRING],
    ['autumn', FRI_BEFORE_AUTUMN, MON_AFTER_AUTUMN],
  ] as const)(
    'puts each bar in its own ET day across the %s DST switch',
    (_label, before, after) => {
      const out = sessionBars(
        [...edgeBars(before), ...edgeBars(after)],
        [before[0], after[0]],
      );

      expect((out.bySession.get(before[0]) ?? []).map(isoOf)).toEqual(
        keptIso(before),
      );
      expect((out.bySession.get(after[0]) ?? []).map(isoOf)).toEqual(
        keptIso(after),
      );
      expect(out.outOfSession).toBe(4);
      expect(out.duplicates).toBe(0);
    },
  );
});

describe('pricehistoryPath', () => {
  it('builds a pricehistory path for an index symbol', () => {
    const path = pricehistoryPath('$SPX', 1_000, 2_000);

    expect(path.startsWith('/pricehistory?')).toBe(true);
    const params = new URLSearchParams(path.slice(path.indexOf('?') + 1));
    expect(path).toContain('symbol=%24SPX');
    expect(params.get('symbol')).toBe('$SPX');
    expect(params.get('frequencyType')).toBe('minute');
    expect(params.get('frequency')).toBe('1');
    expect(params.get('startDate')).toBe('1000');
    expect(params.get('endDate')).toBe('2000');
    expect(params.get('needExtendedHoursData')).toBe('false');
  });

  it('asks for 1-minute bars of the symbol without extended hours', () => {
    const path = pricehistoryPath('$TICK', 1_000, 2_000);
    expect(path.startsWith('/pricehistory?')).toBe(true);
    const params = new URLSearchParams(path.slice('/pricehistory?'.length));
    expect(Object.fromEntries(params)).toEqual({
      symbol: '$TICK',
      periodType: 'day',
      frequencyType: 'minute',
      frequency: '1',
      startDate: '1000',
      endDate: '2000',
      needExtendedHoursData: 'false',
      needPreviousClose: 'false',
    });
    expect(path).toContain('symbol=%24TICK');
  });
});

describe('sessionSpan and fetchWindow', () => {
  it('spans the first open to the last close, and pads the request by the margin', () => {
    const sessions = ['2026-11-05', '2026-11-06'];

    expect(sessionSpan(sessions)).toEqual({
      openIso: '2026-11-05T14:30:00.000Z',
      closeIso: '2026-11-06T21:00:00.000Z',
    });
    expect(fetchWindow(sessions)).toEqual({
      startMs: Date.parse('2026-11-05T14:30:00Z') - FETCH_MARGIN_MS,
      endMs: Date.parse('2026-11-06T21:00:00Z') + FETCH_MARGIN_MS,
    });
  });

  it('follows DST: EDT sessions open at 13:30Z', () => {
    const { startMs } = fetchWindow(['2026-03-24']);
    expect(startMs).toBe(Date.parse('2026-03-24T13:30:00Z') - FETCH_MARGIN_MS);
  });

  it('throws on no sessions, by name', () => {
    expect(() => sessionSpan([])).toThrow(
      new Error('sessionSpan: no sessions'),
    );
  });

  it('throws an error naming the precondition for no sessions, not a NaN window', () => {
    expect(() => fetchWindow([])).toThrow(
      new Error('sessionSpan: no sessions'),
    );
  });
});

describe('parsePriceHistory', () => {
  const good = { open: 1, high: 2, low: 0.5, close: 1.5, datetime: 1_000 };

  it('returns the candles of a well-formed payload', () => {
    const out = parsePriceHistory({
      symbol: '$ADD',
      empty: false,
      candles: [good, { ...good, datetime: 2_000, volume: 0 }],
    });
    expect(out.malformed).toBe(0);
    expect(out.candles.map((c) => c.datetime)).toEqual([1_000, 2_000]);
  });

  it.each([
    ['null', null],
    ['a string', 'oops'],
    ['an object without candles', { symbol: '$ADD' }],
    ['candles that is not an array', { candles: 'x' }],
  ])('throws malformed_payload for %s', (_label, body) => {
    expect(() => parsePriceHistory(body)).toThrow(SettleFailure);
    try {
      parsePriceHistory(body);
    } catch (err) {
      expect((err as SettleFailure).kind).toBe('malformed_payload');
    }
  });

  it.each([
    ['an empty list', { symbol: '$ADD', empty: false, candles: [] }],
    ['empty: true', { symbol: '$ADD', empty: true, candles: [] }],
    ['empty: true over a non-empty list', { empty: true, candles: [good] }],
  ])('throws empty_payload for %s', (_label, body) => {
    try {
      parsePriceHistory(body);
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(SettleFailure);
      expect((err as SettleFailure).kind).toBe('empty_payload');
    }
  });

  it('drops a candle with a non-finite field and counts it', () => {
    const out = parsePriceHistory({
      candles: [
        good,
        { ...good, datetime: 2_000, close: null },
        { ...good, datetime: 3_000, high: 'x' },
        { ...good, datetime: Number.NaN },
        'not-an-object',
      ],
    });
    expect(out.candles).toHaveLength(1);
    expect(out.malformed).toBe(4);
  });

  it('throws malformed_payload when no candle is usable', () => {
    try {
      parsePriceHistory({ candles: [{ open: 'a' }, null] });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect((err as SettleFailure).kind).toBe('malformed_payload');
    }
  });
});

describe('isAllZero', () => {
  const zero: SettleCandle = {
    open: 0,
    high: 0,
    low: 0,
    close: 0,
    datetime: Date.parse('2026-11-05T15:00:00Z'),
  };

  it('is true when open, high, low and close are all 0', () => {
    expect(isAllZero(zero)).toBe(true);
  });

  it.each(['open', 'high', 'low', 'close'] as const)(
    'is false when only %s is not 0',
    (field) => {
      expect(isAllZero({ ...zero, [field]: 1 })).toBe(false);
    },
  );

  it('is false for a negative value, a real $TICK print', () => {
    expect(isAllZero({ ...zero, low: -3 })).toBe(false);
  });
});

// Market internals keeps importing these names from its own module; the cron
// tests an error with `instanceof SettleFailure`, so a copy of the class would
// break that quietly.
describe('the market-internals re-exports', () => {
  it('are the same code, not copies', () => {
    expect(settle.SettleFailure).toBe(SettleFailure);
    expect(settle.FETCH_MARGIN_MS).toBe(FETCH_MARGIN_MS);
    expect(settle.fetchWindow).toBe(fetchWindow);
    expect(settle.pricehistoryPath).toBe(pricehistoryPath);
    expect(settle.parsePriceHistory).toBe(parsePriceHistory);
  });
});
