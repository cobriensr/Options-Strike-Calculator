// @vitest-environment node

import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  NET_FLOW_SESSION_START,
  NET_FLOW_SOURCES,
  isBeforeCheckFrom,
  netFlowLabelGrid,
  netFlowSessionStartIso,
  netFlowTradingSpans,
} from '../_lib/net-flow-labels.js';

// The fixture pins this module to `_label_grid` and `NET_FLOW_SOURCES` in
// uw-stream/src/rollups.py: uw-stream/tests/test_net_flow_grid_parity.py reads the same file.
// Both sides carry every source the writer rolls. `ticker` (the REST ticker) and `wsTickers`
// are compared here, `wsTickers` there too; `checkFrom` is the repair's own and is not in
// the fixture.
interface FixtureSource {
  ticker: string;
  wsTickers: string[];
  sessionStart: string;
  days: Record<string, [string, number][]>;
}
const fx = JSON.parse(
  readFileSync(
    new URL('./fixtures/net-flow-label-grid.json', import.meta.url),
    'utf8',
  ),
) as { sources: Record<string, FixtureSource> };

const SPEC_DAYS = [
  '2026-10-30',
  '2026-11-02',
  '2026-11-27',
  '2026-12-15',
  '2026-12-25',
  '2027-03-15',
];

const cases = Object.entries(fx.sources).flatMap(([source, e]) =>
  SPEC_DAYS.map((day) => [source, day, e.days[day]] as const),
);

describe('net-flow label grid fixture parity', () => {
  it('holds every fixture source, with its REST ticker and its websocket tickers, and no other', () => {
    expect(
      Object.fromEntries(
        Object.entries(NET_FLOW_SOURCES).map(([source, e]) => [
          source,
          { ticker: e.restTicker, wsTickers: e.wsTickers },
        ]),
      ),
    ).toEqual(
      Object.fromEntries(
        Object.entries(fx.sources).map(([source, e]) => [
          source,
          { ticker: e.ticker, wsTickers: e.wsTickers },
        ]),
      ),
    );
  });

  it('keeps all three sources in the fixture, so every grid is checked below', () => {
    // The map test above compares whatever the fixture holds, so a source dropped from both
    // would pass it; the grid cases below are built from the fixture too.
    expect(Object.keys(fx.sources).sort()).toEqual([
      'qqq_flow',
      'spx_flow',
      'spy_flow',
    ]);
  });

  it('reads spx_flow from REST SPX, which is both chains, and sums websocket SPX and SPXW', () => {
    expect(NET_FLOW_SOURCES.spx_flow).toMatchObject({
      restTicker: 'SPX',
      wsTickers: ['SPX', 'SPXW'],
    });
  });

  // Commit B2 of Task 11 sets spx_flow's date (the session after its push) and changes this
  // pin with it. Until then every day is before the start, so the repair checks spx_flow in
  // shadow, against the websocket rebuild and not the stored rows (fetch-net-flow-history.test.ts).
  it('has no start date for spx_flow yet, and none for SPY and QQQ', () => {
    expect(
      Object.fromEntries(
        Object.entries(NET_FLOW_SOURCES).map(([source, e]) => [
          source,
          e.checkFrom,
        ]),
      ),
    ).toEqual({
      spy_flow: 'always',
      qqq_flow: 'always',
      spx_flow: 'not_yet',
    });
  });

  // The repair's own: not in the fixture, which pins only the keys and the tickers.
  it('says SPY and QQQ options trade before the open, and SPX ones do not', () => {
    expect(
      Object.fromEntries(
        Object.entries(NET_FLOW_SOURCES).map(([source, e]) => [
          source,
          e.tradesPreOpen,
        ]),
      ),
    ).toEqual({ spy_flow: true, qqq_flow: true, spx_flow: false });
  });

  it('starts every source at the fixture session start', () => {
    for (const e of Object.values(fx.sources)) {
      expect(e.sessionStart).toBe(NET_FLOW_SESSION_START);
    }
  });

  it('covers the six spec days for every source', () => {
    for (const e of Object.values(fx.sources)) {
      expect(Object.keys(e.days).sort()).toEqual(SPEC_DAYS);
    }
  });

  it.each(cases)('%s %s grid matches the fixture', (_source, day, expected) => {
    expect(netFlowLabelGrid(day).map((g) => [g.label, g.cutoffS])).toEqual(
      expected,
    );
  });
});

describe('isBeforeCheckFrom', () => {
  it.each([
    ['always', '2026-12-15', false],
    ['always', '1999-01-01', false],
    ['not_yet', '2026-12-15', true],
    ['not_yet', '2099-12-31', true],
    ['2026-12-23', '2026-12-22', true],
    ['2026-12-23', '2026-12-23', false],
    ['2026-12-23', '2026-12-24', false],
    ['2026-12-23', '2027-01-04', false],
    ['2026-12-23', '2026-11-30', true],
  ] as const)('%s on %s is %s', (checkFrom, date, expected) => {
    expect(isBeforeCheckFrom(checkFrom, date)).toBe(expected);
  });
});

describe('netFlowLabelGrid', () => {
  it('builds the full 4 PM ET session in EST, DST-safe', () => {
    const d = netFlowLabelGrid('2026-12-15');
    expect(d).toHaveLength(103);
    expect(d[0]).toEqual({ label: '2026-12-15T12:30:00.000Z', cutoffS: 300 });
    expect(d.filter((g) => g.cutoffS === 300)).toHaveLength(23);
    // 09:20 ET: its window closed before the 09:26 first live run
    expect(d.find((g) => g.label === '2026-12-15T14:20:00.000Z')?.cutoffS).toBe(
      300,
    );
    // 09:25 ET: its window closes at 09:30, after the first live run
    expect(d.find((g) => g.label === '2026-12-15T14:25:00.000Z')?.cutoffS).toBe(
      90,
    );
    expect(d.at(-1)).toEqual({
      label: '2026-12-15T21:00:00.000Z',
      cutoffS: 90,
    });
  });

  it('ends a half day at its 1 PM ET close', () => {
    expect(netFlowLabelGrid('2026-11-27')).toHaveLength(67);
    expect(netFlowLabelGrid('2026-11-27').at(-1)?.label).toBe(
      '2026-11-27T18:00:00.000Z',
    );
  });

  it('shifts the labels by one hour across the DST changes', () => {
    // 2026-10-30 is still EDT (UTC-4); 2027-03-15 is EDT again after the March change.
    expect(netFlowLabelGrid('2026-10-30')[0]?.label).toBe(
      '2026-10-30T11:30:00.000Z',
    );
    expect(netFlowLabelGrid('2027-03-15').at(-1)?.label).toBe(
      '2027-03-15T20:00:00.000Z',
    );
  });

  it('returns an empty grid for a holiday, a weekend and a malformed date', () => {
    expect(netFlowLabelGrid('2026-12-25')).toEqual([]);
    expect(netFlowLabelGrid('2026-12-19')).toEqual([]); // Saturday
    expect(netFlowLabelGrid('2026-13-01')).toEqual([]);
  });
});

describe('netFlowTradingSpans', () => {
  /** A span from two UTC instants. */
  const span = (from: string, to: string) => ({
    startMs: Date.parse(from),
    endMs: Date.parse(to),
  });

  // The pre-open span runs 06:30 to 08:25 CT, the session from 08:30 CT to the
  // close label's cutoff (15:01:30 CT, or 12:01:30 CT on a half day). Central is
  // UTC-6 in winter and UTC-5 under daylight time.
  it.each([
    [
      'a full day in winter',
      '2026-12-15',
      span('2026-12-15T12:30:00Z', '2026-12-15T14:25:00Z'),
      span('2026-12-15T14:30:00Z', '2026-12-15T21:01:30Z'),
    ],
    [
      'a half day',
      '2026-11-27',
      span('2026-11-27T12:30:00Z', '2026-11-27T14:25:00Z'),
      span('2026-11-27T14:30:00Z', '2026-11-27T18:01:30Z'),
    ],
    [
      'the last trading day before the fall DST change',
      '2026-10-30',
      span('2026-10-30T11:30:00Z', '2026-10-30T13:25:00Z'),
      span('2026-10-30T13:30:00Z', '2026-10-30T20:01:30Z'),
    ],
    [
      'the first trading day after the fall DST change',
      '2026-11-02',
      span('2026-11-02T12:30:00Z', '2026-11-02T14:25:00Z'),
      span('2026-11-02T14:30:00Z', '2026-11-02T21:01:30Z'),
    ],
    [
      'the first trading day after the spring DST change',
      '2027-03-15',
      span('2027-03-15T11:30:00Z', '2027-03-15T13:25:00Z'),
      span('2027-03-15T13:30:00Z', '2027-03-15T20:01:30Z'),
    ],
  ])(
    'on %s (%s), adds the pre-open span only for a source that trades then',
    (_name, date, preOpen, session) => {
      expect(netFlowTradingSpans(date, true)).toEqual([preOpen, session]);
      expect(netFlowTradingSpans(date, false)).toEqual([session]);
    },
  );

  it.each([
    ['2026-11-01', 'DST ends'],
    ['2027-03-14', 'DST starts'],
    ['2026-12-25', 'holiday'],
    ['2026-12-19', 'Saturday'],
    ['2026-13-01', 'malformed'],
  ])('throws on %s (%s), naming it', (day) => {
    for (const tradesPreOpen of [true, false]) {
      expect(() => netFlowTradingSpans(day, tradesPreOpen)).toThrow(
        `not a trading day: ${day}`,
      );
    }
  });
});

describe('netFlowSessionStartIso', () => {
  it('is ET midnight as a UTC instant, EDT and EST', () => {
    expect(netFlowSessionStartIso('2026-10-30')).toBe(
      '2026-10-30T04:00:00.000Z',
    );
    expect(netFlowSessionStartIso('2026-11-02')).toBe(
      '2026-11-02T05:00:00.000Z',
    );
  });

  it('throws on a malformed date, naming it', () => {
    expect(() => netFlowSessionStartIso('2026-13-01')).toThrow(
      'not a trading day: 2026-13-01',
    );
  });

  // etWallClockToUtcIso reads the UTC offset at noon, so on a DST-change
  // Sunday its midnight is an hour off. Only a trading day gets an answer.
  it.each([
    ['2026-11-01', 'DST ends'],
    ['2027-03-14', 'DST starts'],
    ['2026-12-25', 'holiday'],
  ])('throws on %s (%s), naming it', (day) => {
    expect(() => netFlowSessionStartIso(day)).toThrow(
      `not a trading day: ${day}`,
    );
  });
});
