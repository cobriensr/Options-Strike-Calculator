// @vitest-environment node

import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import {
  NET_FLOW_SESSION_START,
  NET_FLOW_SOURCES,
  netFlowLabelGrid,
  netFlowSessionStartIso,
} from '../_lib/net-flow-labels.js';

// The fixture pins this module to `_label_grid` and `NET_FLOW_SOURCES` in
// uw-stream/src/rollups.py: uw-stream/tests/test_net_flow_grid_parity.py reads the same file.
// `ticker` and `repaired` are read here; `wsTickers` is the Python test's. The writer rolls
// `spx_flow` already while the repair does not carry it yet (`repaired: false`), so the
// source map is compared over the repaired sources only and the grid over all of them.
interface FixtureSource {
  ticker: string;
  wsTickers: string[];
  repaired: boolean;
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
  it('maps every repaired fixture source to its ticker, both ways', () => {
    expect(
      Object.fromEntries(
        Object.entries(fx.sources)
          .filter(([, e]) => e.repaired)
          .map(([source, e]) => [e.ticker, source]),
      ),
    ).toEqual(NET_FLOW_SOURCES);
  });

  it('keeps spx_flow in the fixture, so its grid is checked below', () => {
    // The map test above reads the repaired sources only, so a dropped spx_flow entry would
    // pass it; the grid cases below are built from whatever the fixture holds.
    expect(Object.keys(fx.sources).sort()).toEqual([
      'qqq_flow',
      'spx_flow',
      'spy_flow',
    ]);
    expect(fx.sources.spx_flow?.ticker).toBe('SPX');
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
