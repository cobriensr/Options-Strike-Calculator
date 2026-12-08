// @vitest-environment node

/**
 * The Schwab `/pricehistory` minute-bar helpers that do not depend on which
 * symbol family they serve (api/_lib/schwab-minute-bars.ts): the session
 * windowing, the request path and the payload check. The market-internals
 * rules built on them (clamp, all-zero, bar counts) are tested in
 * market-internals-settle.test.ts, which also covers `fetchWindow` and
 * `parsePriceHistory` through the re-exports.
 *
 * The clock facts used: 2026-11-05 and 2026-11-06 are EST (UTC-5), so a
 * session is 14:30Z-21:00Z; 2026-11-27 is the Black Friday half day (closes
 * 13:00 ET = 18:00Z), the day after the Thanksgiving holiday (2026-11-26).
 */

import { describe, it, expect } from 'vitest';

import * as settle from '../_lib/market-internals-settle.js';
import {
  FETCH_MARGIN_MS,
  SettleFailure,
  fetchWindow,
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

  it('throws on no sessions, by name', () => {
    expect(() => sessionSpan([])).toThrow(
      new Error('sessionSpan: no sessions'),
    );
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
