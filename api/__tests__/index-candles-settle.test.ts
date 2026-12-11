// @vitest-environment node

/**
 * The nightly settle's and fill pass's planning
 * (api/_lib/index-candles-settle.ts): for one symbol and one session, given
 * Schwab's bars, the ETF's bars and the stored rows, which rows to write and
 * what the report counts. All pure.
 *
 * The clock facts used: 2026-11-05 is EST (UTC-5), so its session runs
 * 14:30Z-21:00Z, minute `i` starts at `at(i)` and 390 minutes make a full day.
 * 2026-11-27 is the Black Friday half day (closes 13:00 ET = 18:00Z, 210
 * minutes), and `halfAt(i)` is the same for it.
 */

import { describe, it, expect } from 'vitest';

import { cashSessionMinutes } from '../../src/data/marketHours.js';
import { regularMinutes } from '../_lib/index-bar-rules.js';
import type { BarSource, EtfBar, StoredBar } from '../_lib/index-bar-rules.js';
import {
  MAX_HALT_MINUTES,
  planFillPass,
  planSettleSession,
  type SettleSessionInput,
} from '../_lib/index-candles-settle.js';
import type { SettleCandle } from '../_lib/schwab-minute-bars.js';

const MINUTE = 60_000;
const DAY = '2026-11-05';
const HALF_DAY = '2026-11-27';
const OPEN = Date.parse('2026-11-05T14:30:00.000Z');
const HALF_OPEN = Date.parse('2026-11-27T14:30:00.000Z');
const at = (i: number): number => OPEN + i * MINUTE;
const halfAt = (i: number): number => HALF_OPEN + i * MINUTE;
const iso = (i: number): string => new Date(at(i)).toISOString();
const AFTER_CLOSE = at(390) + 5 * MINUTE;

const range = (open: number, count: number): number[] =>
  Array.from({ length: count }, (_, i) => open + i * MINUTE);
const FULL = range(OPEN, 390);
const HALF = range(HALF_OPEN, 210);

/** A Schwab bar that moved (never flat), priced by its minute. */
const candleAt = (ts: number): SettleCandle => {
  const close = 6000 + ((ts / MINUTE) % 100);
  return {
    open: close - 1,
    high: close + 2,
    low: close - 2,
    close,
    datetime: ts,
  };
};

const flatAt = (ts: number, price = 6050): SettleCandle => ({
  open: price,
  high: price,
  low: price,
  close: price,
  datetime: ts,
});

const zeroAt = (ts: number): SettleCandle => flatAt(ts, 0);

/** An ETF bar that moved, so a flat Schwab run beside it is a frozen quote. */
const etfAt = (ts: number, volume: number | null = 100): EtfBar => ({
  ts,
  open: 599,
  high: 602,
  low: 598,
  close: 600,
  volume,
});

/** The stored row that `candleAt(ts)` would produce: no change. */
const storedAt = (
  ts: number,
  source: BarSource | null = 'schwab',
  over: Partial<StoredBar> = {},
): StoredBar => {
  const c = candleAt(ts);
  return {
    ts,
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

/** Schwab's bars for `minutes`, minus any in `without`, with `over` swapped in. */
const barsFor = (
  minutes: readonly number[],
  over: readonly SettleCandle[] = [],
  without: readonly number[] = [],
): SettleCandle[] => {
  const swapped = new Map(over.map((c) => [c.datetime, c]));
  return minutes
    .filter((ts) => !without.includes(ts))
    .map((ts) => swapped.get(ts) ?? candleAt(ts));
};

const etfFor = (
  minutes: readonly number[],
  without: readonly number[] = [],
): Map<number, EtfBar> =>
  mapOf(minutes.filter((ts) => !without.includes(ts)).map((ts) => etfAt(ts)));

const storedFor = (minutes: readonly number[]): Map<number, StoredBar> =>
  mapOf(minutes.map((ts) => storedAt(ts)));

/** A full day with every bar, every ETF bar and nothing stored. */
function input(over: Partial<SettleSessionInput> = {}): SettleSessionInput {
  return {
    symbol: 'SPX',
    day: DAY,
    bars: barsFor(FULL),
    etf: etfFor(FULL),
    stored: new Map<number, StoredBar>(),
    ...over,
  };
}

describe('the settle and the calendar', () => {
  it('counts the minutes cashSessionMinutes counts', () => {
    expect(regularMinutes(DAY)).toHaveLength(cashSessionMinutes(DAY));
    expect(regularMinutes(HALF_DAY)).toHaveLength(cashSessionMinutes(HALF_DAY));
    expect(cashSessionMinutes(DAY)).toBe(390);
    expect(cashSessionMinutes(HALF_DAY)).toBe(210);
  });
});

describe('planSettleSession', () => {
  it('settles a complete session as schwab rows with ETF volume', () => {
    const etf = mapOf(FULL.map((ts, i) => etfAt(ts, 1000 + i)));
    const plan = planSettleSession(input({ symbol: 'NDX', etf }));

    expect(plan).toMatchObject({
      status: 'complete',
      haltMinutes: [],
      missing: [],
      untrusted: [],
      zeroBars: 0,
      revisedSchwab: [],
    });
    expect(plan.rows).toHaveLength(390);
    const first = candleAt(at(0));
    expect(plan.rows[0]).toEqual({
      symbol: 'NDX',
      date: DAY,
      timestamp: '2026-11-05T14:30:00.000Z',
      open: first.open,
      high: first.high,
      low: first.low,
      close: first.close,
      volume: 1000,
      market_time: 'r',
      source: 'schwab',
    });
    expect(plan.rows.map((r) => r.timestamp)).toEqual(
      FULL.map((ts) => new Date(ts).toISOString()),
    );
    expect(plan.rows.map((r) => r.volume)).toEqual(
      FULL.map((_, i) => 1000 + i),
    );
    expect(plan.rows.every((r) => r.source === 'schwab')).toBe(true);
    // Nothing is stored yet, so every minute is one this run heals.
    expect(plan.healed).toEqual(FULL);
  });

  it('ends a half day at 210 minutes', () => {
    const half = {
      day: HALF_DAY,
      bars: barsFor(HALF),
      etf: etfFor(HALF),
    };
    const plan = planSettleSession(input(half));
    expect(plan.status).toBe('complete');
    expect(plan.rows).toHaveLength(210);
    expect(plan.rows.at(-1)?.timestamp).toBe('2026-11-27T17:59:00.000Z');

    // The 210th minute is the last one needed: without it the day is short.
    const short = planSettleSession(
      input({ ...half, bars: barsFor(HALF, [], [halfAt(209)]) }),
    );
    expect(short.status).toBe('incomplete');
    expect(short.missing).toEqual([halfAt(209)]);
  });

  it('writes nothing for a session with a missing minute', () => {
    const plan = planSettleSession(
      input({ bars: barsFor(FULL, [], [at(100)]) }),
    );
    expect(plan).toEqual({
      status: 'incomplete',
      rows: [],
      haltMinutes: [],
      missing: [at(100)],
      untrusted: [],
      zeroBars: 0,
      revisedSchwab: [],
      healed: [],
    });
  });

  it('counts a minute missing from Schwab and the ETF as a halt minute', () => {
    // A fallback row is stored for the halt minute: the settle leaves it as it is.
    const stored = mapOf([storedAt(at(100), 'etf_live')]);
    const plan = planSettleSession(
      input({
        bars: barsFor(FULL, [], [at(100)]),
        etf: etfFor(FULL, [at(100)]),
        stored,
      }),
    );
    expect(plan.status).toBe('complete');
    expect(plan.haltMinutes).toEqual([at(100)]);
    expect(plan.missing).toEqual([]);
    expect(plan.rows).toHaveLength(389);
    expect(plan.rows.map((r) => r.timestamp)).not.toContain(iso(100));
    // A halt minute gets no row, so nothing is healed there, not even a
    // stored etf_live row.
    expect(plan.healed).toEqual(FULL.filter((ts) => ts !== at(100)));
  });

  it('writes nothing for a session with more than 30 halt minutes', () => {
    expect(MAX_HALT_MINUTES).toBe(30);
    const halted = (count: number): number[] => FULL.slice(100, 100 + count);

    // 30 halt minutes (two 15-minute halt steps) still count as complete.
    const atCap = planSettleSession(
      input({
        bars: barsFor(FULL, [], halted(30)),
        etf: etfFor(FULL, halted(30)),
      }),
    );
    expect(atCap.status).toBe('complete');
    expect(atCap.haltMinutes).toEqual(halted(30));
    expect(atCap.missing).toEqual([]);
    expect(atCap.rows).toHaveLength(360);

    // 31 is a partial Schwab answer during an ETF gap: the halt minutes count
    // as missing and nothing is written.
    const overCap = planSettleSession(
      input({
        bars: barsFor(FULL, [], halted(31)),
        etf: etfFor(FULL, halted(31)),
      }),
    );
    expect(overCap).toEqual({
      status: 'incomplete',
      rows: [],
      haltMinutes: [],
      missing: halted(31),
      untrusted: [],
      zeroBars: 0,
      revisedSchwab: [],
      healed: [],
    });
  });

  it('writes nothing for a session Schwab returned no bars for', () => {
    // Neither source has a bar: a halt lasts minutes, so this is a data
    // problem, not a day of halt minutes.
    const nothing = planSettleSession(input({ bars: [], etf: new Map() }));
    expect(nothing).toEqual({
      status: 'incomplete',
      rows: [],
      haltMinutes: [],
      missing: FULL,
      untrusted: [],
      zeroBars: 0,
      revisedSchwab: [],
      healed: [],
    });

    // The ETF traded all day and Schwab returned nothing.
    const etfOnly = planSettleSession(input({ bars: [] }));
    expect(etfOnly).toMatchObject({
      status: 'incomplete',
      rows: [],
      haltMinutes: [],
      missing: FULL,
    });

    // The same on a half day: 210 minutes are missing.
    const half = planSettleSession(
      input({ day: HALF_DAY, bars: [], etf: new Map() }),
    );
    expect(half.status).toBe('incomplete');
    expect(half.rows).toEqual([]);
    expect(half.missing).toEqual(HALF);
  });

  it('writes nothing for a session with one Schwab bar and 389 halt minutes', () => {
    // One bar is not "no bars", but 389 halt minutes is far past the cap.
    const plan = planSettleSession(
      input({ bars: barsFor([at(0)]), etf: new Map() }),
    );
    expect(plan.status).toBe('incomplete');
    expect(plan.rows).toEqual([]);
    expect(plan.haltMinutes).toEqual([]);
    expect(plan.missing).toEqual(FULL.slice(1));
  });

  it('treats an all-zero bar as missing', () => {
    const bars = barsFor(FULL, [zeroAt(at(100))]);

    // The ETF has a bar for the minute: Schwab's zero bar is a bad bar.
    const withEtf = planSettleSession(input({ bars }));
    expect(withEtf).toMatchObject({
      status: 'incomplete',
      rows: [],
      missing: [at(100)],
      haltMinutes: [],
      zeroBars: 1,
    });

    // Without an ETF bar it is still not a halt: Schwab did return a bar.
    const noEtf = planSettleSession(
      input({ bars, etf: etfFor(FULL, [at(100)]) }),
    );
    expect(noEtf).toMatchObject({
      status: 'incomplete',
      rows: [],
      missing: [at(100)],
      haltMinutes: [],
      zeroBars: 1,
    });
  });

  it('reports a run of all-zero bars as missing, not as an untrusted run', () => {
    const run = [at(100), at(101), at(102)];
    const plan = planSettleSession(
      input({ bars: barsFor(FULL, run.map(zeroAt)) }),
    );
    // The ETF moves at those minutes, yet the zero bars are not a flat run:
    // they are dropped before the trust check and their minutes are missing.
    expect(plan).toMatchObject({
      status: 'incomplete',
      rows: [],
      untrusted: [],
      missing: run,
      haltMinutes: [],
      zeroBars: 3,
    });
  });

  it('ignores bars outside the regular session', () => {
    // A half day: Schwab's bars after the 13:00 close are flat, and the ETF
    // keeps moving in extended hours. They are not part of the session.
    const after = [halfAt(210), halfAt(211), halfAt(212)];
    const etf = etfFor([...HALF, ...after, halfAt(213)]);
    const plan = planSettleSession(
      input({
        day: HALF_DAY,
        bars: [
          ...barsFor(HALF),
          ...after.map((ts) => flatAt(ts)),
          zeroAt(halfAt(213)),
        ],
        etf,
      }),
    );
    expect(plan.status).toBe('complete');
    expect(plan.untrusted).toEqual([]);
    expect(plan.zeroBars).toBe(0);
    expect(plan.rows).toHaveLength(210);
  });

  it('writes nothing for a session with an untrusted flat run', () => {
    const run = [at(100), at(101), at(102)];
    const plan = planSettleSession(
      input({
        bars: barsFor(
          FULL,
          run.map((ts) => flatAt(ts)),
        ),
      }),
    );
    expect(plan).toMatchObject({
      status: 'incomplete',
      rows: [],
      untrusted: run,
      missing: [],
      zeroBars: 0,
      revisedSchwab: [],
      healed: [],
    });
  });

  it('lists revised schwab minutes and healed minutes', () => {
    const stored = storedFor(FULL);
    // OHLC changed on a schwab row: revised.
    stored.set(at(10), storedAt(at(10), 'schwab', { close: 1 }));
    // Only the volume changed: not a revision.
    stored.set(at(11), storedAt(at(11), 'schwab', { volume: 5 }));
    // A fallback row: healed, not revised, even though its OHLC differs.
    stored.set(at(12), storedAt(at(12), 'etf_live', { close: 1 }));
    // No row at all: healed.
    stored.delete(at(13));
    // A fitted row is replaced silently: neither.
    stored.set(at(14), storedAt(at(14), 'etf_fit', { close: 1 }));

    const plan = planSettleSession(input({ stored }));

    expect(plan.status).toBe('complete');
    expect(plan.rows).toHaveLength(390);
    expect(plan.revisedSchwab).toEqual([at(10)]);
    expect(plan.healed).toEqual([at(12), at(13)]);
  });

  it('never plans a NULL-source minute', () => {
    const stored = storedFor(FULL);
    stored.set(at(20), storedAt(at(20), null, { close: 1 }));

    const plan = planSettleSession(input({ stored }));

    // The session still counts as complete: Schwab has the bar.
    expect(plan.status).toBe('complete');
    expect(plan.rows).toHaveLength(389);
    expect(plan.rows.map((r) => r.timestamp)).not.toContain(iso(20));
    expect(plan.revisedSchwab).toEqual([]);
    expect(plan.healed).toEqual([]);

    // The fill pass leaves it alone too, and does not count it as unfilled.
    const fill = planFillPass({ ...input({ stored }), nowMs: AFTER_CLOSE });
    expect(fill).toEqual({ rows: [], filled: 0, unfilled: 0 });
  });

  it('still skips NULL-source rows by default', () => {
    const stored = storedFor(FULL);
    stored.set(at(20), storedAt(at(20), null, { close: 1 }));
    stored.set(at(21), storedAt(at(21), null, { close: 1 }));

    const absent = planSettleSession(input({ stored }));
    const skip = planSettleSession(input({ stored, nullSource: 'skip' }));

    // The option left out and `'skip'` are one plan, and it is today's: the two
    // NULL-source minutes are not planned and not healed.
    expect(skip).toEqual(absent);
    expect(absent.status).toBe('complete');
    expect(absent.rows).toHaveLength(388);
    expect(absent.rows.map((r) => r.timestamp)).not.toContain(iso(20));
    expect(absent.rows.map((r) => r.timestamp)).not.toContain(iso(21));
    expect(absent.healed).toEqual([]);
    expect(absent.revisedSchwab).toEqual([]);
  });

  it('replaces a NULL-source row when nullSource is replace', () => {
    const stored = storedFor(FULL);
    // A pre-#216 row whose values differ from Schwab's, and one whose ETF
    // volume is missing, so the stored volume is what it keeps.
    stored.set(at(20), storedAt(at(20), null, { close: 1, volume: 5 }));
    stored.set(at(21), storedAt(at(21), null, { close: 1, volume: 777 }));
    const etf = etfFor(FULL);
    etf.set(at(21), etfAt(at(21), null));

    const plan = planSettleSession(
      input({ stored, etf, nullSource: 'replace' }),
    );

    expect(plan.status).toBe('complete');
    expect(plan.rows).toHaveLength(390);
    const row20 = plan.rows.find((r) => r.timestamp === iso(20));
    expect(row20).toEqual({
      symbol: 'SPX',
      date: DAY,
      timestamp: iso(20),
      open: candleAt(at(20)).open,
      high: candleAt(at(20)).high,
      low: candleAt(at(20)).low,
      close: candleAt(at(20)).close,
      volume: 100, // the ETF bar's
      market_time: 'r',
      source: 'schwab',
    });
    expect(plan.rows.find((r) => r.timestamp === iso(21))?.volume).toBe(777);
    // Planned like an etf_live row: healed, never a revised Schwab bar.
    expect(plan.healed).toEqual([at(20), at(21)]);
    expect(plan.revisedSchwab).toEqual([]);
  });

  it('plans the same with replace as with skip when no stored row has a NULL source', () => {
    const stored = storedFor(FULL);
    stored.set(at(10), storedAt(at(10), 'schwab', { close: 1 }));
    stored.set(at(12), storedAt(at(12), 'etf_live', { close: 1 }));
    stored.delete(at(13));
    stored.set(at(14), storedAt(at(14), 'etf_fit', { close: 1 }));

    expect(planSettleSession(input({ stored, nullSource: 'replace' }))).toEqual(
      planSettleSession(input({ stored })),
    );
  });

  it('keeps the stored volume when the ETF volume is NULL', () => {
    const etf = etfFor(FULL);
    etf.set(at(30), etfAt(at(30), null)); // NULL volume, stored 777
    etf.set(at(32), etfAt(at(32), null)); // NULL volume, nothing stored
    etf.set(at(33), etfAt(at(33), 0)); // a real 0 is a volume, stored 900
    etf.delete(at(31)); // no ETF bar at all, stored 555
    const stored = mapOf([
      storedAt(at(30), 'schwab', { volume: 777 }),
      storedAt(at(31), 'schwab', { volume: 555 }),
      storedAt(at(33), 'schwab', { volume: 900 }),
    ]);

    const plan = planSettleSession(input({ etf, stored }));

    const volumeAt = (i: number): number | undefined =>
      plan.rows.find((r) => r.timestamp === iso(i))?.volume;
    expect(plan.status).toBe('complete');
    expect(volumeAt(30)).toBe(777);
    expect(volumeAt(31)).toBe(555);
    expect(volumeAt(32)).toBe(0);
    expect(volumeAt(33)).toBe(0);
    expect(volumeAt(34)).toBe(100);
  });
});

describe('planFillPass', () => {
  it('fills only missing and etf_live minutes', () => {
    const stored = storedFor(FULL);
    stored.set(at(1), storedAt(at(1), 'etf_live', { close: 1 }));
    stored.delete(at(2));
    stored.set(at(3), storedAt(at(3), null, { close: 1 }));
    stored.set(at(4), storedAt(at(4), 'etf_fit', { close: 1 }));

    const plan = planFillPass({ ...input({ stored }), nowMs: AFTER_CLOSE });

    expect(plan.rows.map((r) => r.timestamp)).toEqual([iso(1), iso(2)]);
    expect(plan.rows.every((r) => r.source === 'schwab')).toBe(true);
    expect(plan.rows[0]).toMatchObject({
      symbol: 'SPX',
      date: DAY,
      close: candleAt(at(1)).close,
      volume: 100,
      market_time: 'r',
    });
    expect(plan).toMatchObject({ filled: 2, unfilled: 0 });
  });

  it('never rewrites a schwab row', () => {
    const stored = storedFor(FULL);
    // The stored rows differ from Schwab's bars in OHLC and in volume.
    stored.set(at(5), storedAt(at(5), 'schwab', { close: 1 }));
    stored.set(at(6), storedAt(at(6), 'schwab', { volume: 5 }));

    const plan = planFillPass({ ...input({ stored }), nowMs: AFTER_CLOSE });

    expect(plan).toEqual({ rows: [], filled: 0, unfilled: 0 });
  });

  it('counts minutes it could not fill', () => {
    const stored = storedFor(FULL);
    stored.set(at(1), storedAt(at(1), 'etf_live')); // Schwab has no bar
    stored.delete(at(2)); // Schwab's bar is all zero
    for (const i of [10, 11, 12]) stored.delete(at(i)); // a frozen run
    stored.set(at(20), storedAt(at(20), 'etf_live')); // fillable

    const bars = barsFor(
      FULL,
      [zeroAt(at(2)), flatAt(at(10)), flatAt(at(11)), flatAt(at(12))],
      [at(1)],
    );
    const plan = planFillPass({
      ...input({ stored, bars }),
      nowMs: AFTER_CLOSE,
    });

    expect(plan.rows.map((r) => r.timestamp)).toEqual([iso(20)]);
    expect(plan).toMatchObject({ filled: 1, unfilled: 5 });
  });

  it('leaves the minute the clock is in out, and holds back the newest bar', () => {
    const nowMs = at(100) + 4_000; // 4 s into minute 100: 0..99 are closed

    // Schwab's answer includes the forming minute 100, which proves 99 final.
    const proven = planFillPass({
      ...input({ bars: barsFor(FULL.slice(0, 101)) }),
      nowMs,
    });
    expect(proven.filled).toBe(100);
    expect(proven.unfilled).toBe(0);
    expect(proven.rows.at(-1)?.timestamp).toBe(iso(99));

    // Nothing after 99: it could still change, so it waits for the next run.
    const heldBack = planFillPass({
      ...input({ bars: barsFor(FULL.slice(0, 100)) }),
      nowMs,
    });
    expect(heldBack.filled).toBe(99);
    expect(heldBack.unfilled).toBe(1);
    expect(heldBack.rows.at(-1)?.timestamp).toBe(iso(98));
  });

  it('takes the volume from the ETF, else the stored fallback row, else 0', () => {
    const etf = etfFor(FULL);
    etf.set(at(1), etfAt(at(1), 5)); // ETF 5, stored 9
    etf.set(at(2), etfAt(at(2), null)); // NULL, stored 9
    etf.set(at(3), etfAt(at(3), null)); // NULL, no row
    etf.delete(at(4)); // no ETF bar, no row
    const stored = storedFor(FULL);
    stored.set(at(1), storedAt(at(1), 'etf_live', { volume: 9 }));
    stored.set(at(2), storedAt(at(2), 'etf_live', { volume: 9 }));
    stored.delete(at(3));
    stored.delete(at(4));

    const plan = planFillPass({
      ...input({ etf, stored }),
      nowMs: AFTER_CLOSE,
    });

    expect(plan.rows.map((r) => r.volume)).toEqual([5, 9, 0, 0]);
  });
});
