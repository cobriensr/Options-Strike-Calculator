// @vitest-environment node

import { describe, expect, it } from 'vitest';
import {
  netFlowLabelGrid,
  netFlowTradingSpans,
} from '../_lib/net-flow-labels.js';
import {
  BUCKET_S,
  REPAIR_FLOOR_PERCENT,
  REPAIR_START_DELAY_MS,
  SHORT_GAP_S,
  centsToText,
  classifyShortMinutes,
  decideRepair,
  holdsCorrection,
  repairAlertText,
  repairWindow,
  repairedValues,
  shortMinuteCounts,
  summarizeRest,
  toCents,
  unansweredGapText,
  unansweredMinutes,
  valuesAsStored,
  zeroFilledMinutes,
} from '../_lib/net-flow-repair.js';
import type {
  LabelValue,
  MinuteSums,
  RepairDecision,
  RestTick,
  StoredLabel,
  WsBucket,
  WsGap,
} from '../_lib/net-flow-repair.js';

const DAY = '2026-12-15';
const GRID = netFlowLabelGrid(DAY);

/** An ET wall-clock time on the test day (EST, UTC-5) as epoch ms. */
const at = (et: string): number => Date.parse(`${DAY}T${et}-05:00`);
/** The same instant as a grid label (UTC ISO). */
const labelAt = (et: string): string => new Date(at(et)).toISOString();
/** Dollars to the integer cents the module works in. */
const usd = (dollars: number): number => Math.round(dollars * 100);

const sums = (ncp: number, npp = 0, callVol = 0, putVol = 0): MinuteSums => ({
  ncp,
  npp,
  callVol,
  putVol,
});
const bucket = (
  et: string,
  ncp: number,
  npp = 0,
  callVol = 0,
  putVol = 0,
): WsBucket => ({ startMs: at(et), ncp, npp, callVol, putVol });
const rest = (
  entries: [string, number | MinuteSums][],
): Map<number, MinuteSums> =>
  new Map<number, MinuteSums>(
    entries.map(([et, v]): [number, MinuteSums] => [
      at(et),
      typeof v === 'number' ? sums(v) : v,
    ]),
  );
const stretch = (from: string, to: string): WsGap => ({
  startMs: at(from),
  endMs: at(to),
});

describe('constants', () => {
  it('pins the values the spec agreed on', () => {
    expect(SHORT_GAP_S).toBe(10);
    expect(REPAIR_FLOOR_PERCENT).toBe(1);
    expect(REPAIR_START_DELAY_MS).toBe(15 * 60_000);
    expect(BUCKET_S).toBe(30);
  });
});

describe('toCents', () => {
  it.each([
    ['123.45', 12345],
    ['-0.01', -1],
    ['500', 50000],
    [1.5, 150],
    ['0.285', 29],
    ['-0.285', -29],
    ['0.284', 28],
    ['0.995', 100],
    [' 7.5 ', 750],
    [0.1 + 0.2, 30],
    [1e-7, 0],
    [null, 0],
    [undefined, 0],
    ['', 0],
    ['n/a', 0],
    ['12abc', 0],
    [Number.NaN, 0],
    [Number.POSITIVE_INFINITY, 0],
    [{}, 0],
  ])('reads %j as %d cents', (input, cents) => {
    expect(toCents(input)).toBe(cents);
  });

  it('never returns negative zero', () => {
    expect(toCents('-0.004')).toBe(0);
  });

  it('throws a RangeError past the safe integer range, and not at it', () => {
    expect(() => toCents('100000000000000')).toThrow(RangeError);
    expect(() => toCents(100000000000000)).toThrow(RangeError);
    // A number this large prints as 1e+21, which must not slip through as 0.
    expect(() => toCents(1e21)).toThrow(RangeError);
    expect(() => toCents(-1e21)).toThrow(RangeError);
    expect(() => toCents(Number.MAX_VALUE)).toThrow(RangeError);
    expect(toCents('90071992547409.91')).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => toCents('90071992547409.92')).toThrow(RangeError);
    expect(() => toCents('-90071992547409.92')).toThrow(RangeError);
  });
});

describe('centsToText', () => {
  it.each([
    [12345, '123.45'],
    [-1, '-0.01'],
    [0, '0.00'],
    [100000, '1000.00'],
    [-12345, '-123.45'],
    [5, '0.05'],
  ])('prints %d cents as %s', (cents, text) => {
    expect(centsToText(cents)).toBe(text);
  });
});

describe('summarizeRest', () => {
  const tick = (
    tape_time: unknown,
    ncp: unknown = '0',
    npp: unknown = '0',
    callVol: unknown = 0,
    putVol: unknown = 0,
    date: unknown = DAY,
  ): RestTick => ({
    date,
    tape_time,
    net_call_premium: ncp,
    net_put_premium: npp,
    net_call_volume: callVol,
    net_put_volume: putVol,
  });
  const T1500 = Date.parse('2026-12-15T15:00:00Z');

  it('keeps the first tick of a repeated tape_time and counts the rest', () => {
    const s = summarizeRest(
      [
        tick('2026-12-15T15:00:00.000000Z', '100.00', '1.00', 10, 1),
        tick('2026-12-15T15:00:00.000000Z', '999.00', '9.00', 99, 9),
        tick('2026-12-15T15:00:00.000000Z', '555.00'),
      ],
      DAY,
    );
    expect(s.ticks).toBe(3);
    expect(s.duplicates).toBe(2);
    expect(s.minutes.size).toBe(1);
    expect(s.minutes.get(T1500)).toEqual(sums(10000, 100, 10, 1));
  });

  it('treats …T15:00:00Z and …T15:00:00.000Z as one tape_time', () => {
    const s = summarizeRest(
      [
        tick('2026-12-15T15:00:00Z', '1.00'),
        tick('2026-12-15T15:00:00.000Z', '2.00'),
      ],
      DAY,
    );
    expect(s.duplicates).toBe(1);
    expect(s.minutes.size).toBe(1);
    expect(s.minutes.get(T1500)?.ncp).toBe(100);
  });

  it('sums two different instants in one minute and counts the second misaligned', () => {
    const s = summarizeRest(
      [
        tick('2026-12-15T15:00:00Z', '1.00', '0.50', 3, 1),
        tick('2026-12-15T15:00:30Z', '2.00', '0.25', 4, 2),
      ],
      DAY,
    );
    expect(s.duplicates).toBe(0);
    expect(s.misaligned).toBe(1);
    expect(s.minutes.size).toBe(1);
    expect(s.minutes.get(T1500)).toEqual(sums(300, 75, 7, 3));
  });

  it('counts a null or unparseable premium as 0', () => {
    const s = summarizeRest([tick('2026-12-15T15:00:00Z', null, 'n/a')], DAY);
    expect(s.minutes.get(T1500)).toEqual(sums(0));
  });

  it('reads a volume as a finite integer, else 0', () => {
    const s = summarizeRest(
      [
        tick('2026-12-15T15:00:00Z', '0', '0', 7, 1.5),
        tick('2026-12-15T15:01:00Z', '0', '0', '12', Number.NaN),
        tick('2026-12-15T15:02:00Z', '0', '0', null, undefined),
      ],
      DAY,
    );
    expect(s.minutes.get(T1500)).toEqual(sums(0, 0, 7, 0));
    expect(s.minutes.get(T1500 + 60_000)).toEqual(sums(0));
    expect(s.minutes.get(T1500 + 120_000)).toEqual(sums(0));
  });

  it('drops a missing, null or unparseable tape_time and counts it malformed', () => {
    const s = summarizeRest(
      [
        { date: DAY, net_call_premium: '5.00' },
        tick(null, '5.00'),
        tick('not a time', '5.00'),
        tick(12345, '5.00'),
        tick('2026-12-15T15:00:00Z', '1.00'),
      ],
      DAY,
    );
    expect(s.ticks).toBe(5);
    expect(s.malformed).toBe(4);
    expect(s.minutes.size).toBe(1);
    expect(s.minutes.get(T1500)?.ncp).toBe(100);
  });

  it('reports the first date that is not the requested day', () => {
    const s = summarizeRest(
      [
        tick('2026-12-15T15:00:00Z'),
        tick('2026-12-14T15:01:00Z', '0', '0', 0, 0, '2026-12-14'),
        tick('2026-12-13T15:02:00Z', '0', '0', 0, 0, '2026-12-13'),
      ],
      DAY,
    );
    expect(s.otherDay).toBe('2026-12-14');
    // A tick with no date at all (a default parameter would fill it, so build it by hand).
    expect(
      summarizeRest([{ tape_time: '2026-12-15T15:00:00Z' }], DAY).otherDay,
    ).toBe('(missing)');
    expect(
      summarizeRest([tick('2026-12-15T15:00:00Z', '0', '0', 0, 0, null)], DAY)
        .otherDay,
    ).toBe('(missing)');
    expect(
      summarizeRest([tick('2026-12-15T15:00:00Z', '0', '0', 0, 0, '')], DAY)
        .otherDay,
    ).toBe('(missing)');
    expect(
      summarizeRest([tick('2026-12-15T15:00:00Z')], DAY).otherDay,
    ).toBeNull();
  });

  it('reads the date of a malformed or a duplicate tick too', () => {
    // Only the malformed tick is dated another day.
    const malformed = summarizeRest(
      [
        tick('2026-12-15T15:00:00Z'),
        tick('not a time', '0', '0', 0, 0, '2026-12-14'),
      ],
      DAY,
    );
    expect(malformed.malformed).toBe(1);
    expect(malformed.otherDay).toBe('2026-12-14');
    // Only the duplicate is dated another day.
    const duplicate = summarizeRest(
      [
        tick('2026-12-15T15:00:00Z'),
        tick('2026-12-15T15:00:00Z', '0', '0', 0, 0, '2026-12-13'),
      ],
      DAY,
    );
    expect(duplicate.duplicates).toBe(1);
    expect(duplicate.otherDay).toBe('2026-12-13');
  });

  it('reports the earliest and latest kept tape_time', () => {
    const s = summarizeRest(
      [
        tick('2026-12-15T15:03:00Z'),
        tick('2026-12-15T15:01:00Z'),
        tick('2026-12-15T15:09:00Z'),
        tick('2026-12-15T15:05:00Z'),
      ],
      DAY,
    );
    expect(s.first).toBe('2026-12-15T15:01:00.000Z');
    expect(s.last).toBe('2026-12-15T15:09:00.000Z');
  });

  it('summarizes an empty answer', () => {
    expect(summarizeRest([], DAY)).toEqual({
      minutes: new Map(),
      ticks: 0,
      duplicates: 0,
      misaligned: 0,
      malformed: 0,
      first: null,
      last: null,
      otherDay: null,
    });
  });

  it('throws a RangeError for a premium past the safe range, not a silent 0', () => {
    expect(() =>
      summarizeRest([tick('2026-12-15T15:00:00Z', '100000000000000')], DAY),
    ).toThrow(RangeError);
  });
});

describe('repairWindow', () => {
  it('reads the 2026-12-15 session: ET midnight to the minute holding the close cutoff', () => {
    expect(repairWindow(GRID, DAY)).toEqual({
      startIso: '2026-12-15T05:00:00.000Z',
      endIso: '2026-12-15T21:02:00.000Z',
      closeCutoffMs: Date.parse('2026-12-15T21:01:30Z'),
    });
  });

  it('ends a half day at its early close', () => {
    const w = repairWindow(netFlowLabelGrid('2026-11-27'), '2026-11-27');
    expect(w.endIso).toBe('2026-11-27T18:02:00.000Z');
    expect(w.startIso).toBe('2026-11-27T05:00:00.000Z');
  });

  it('throws on an empty grid, naming the date', () => {
    expect(() => repairWindow([], DAY)).toThrow(DAY);
  });
});

describe('classifyShortMinutes', () => {
  const START = at('00:00:00');
  const CLOSE_CUTOFF = at('16:01:30');
  const classify = (a: {
    rest?: Map<number, MinuteSums>;
    buckets?: WsBucket[];
    gaps?: WsGap[];
  }): number[] =>
    classifyShortMinutes({
      rest: a.rest ?? new Map(),
      buckets: a.buckets ?? [],
      gaps: a.gaps ?? [],
      startMs: START,
      closeCutoffMs: CLOSE_CUTOFF,
    });

  it('a no-tick minute', () => {
    expect(
      classify({
        rest: rest([
          ['10:02:00', usd(100)],
          ['10:03:00', usd(500)],
          ['10:04:00', usd(200)],
        ]),
        buckets: [bucket('10:02:00', usd(100)), bucket('10:04:00', usd(200))],
        gaps: [stretch('10:02:55', '10:04:05')],
      }),
    ).toEqual([at('10:03:00')]);
  });

  it('a 33 s stretch inside a minute', () => {
    expect(
      classify({
        rest: rest([['10:03:00', usd(776)]]),
        buckets: [bucket('10:03:00', usd(300))],
        gaps: [stretch('10:03:12', '10:03:45')],
      }),
    ).toEqual([at('10:03:00')]);
  });

  it.each<[string, string, string[]]>([
    ['9 s is too short', '10:03:21', []],
    ['10 s counts', '10:03:22', ['10:03:00']],
  ])('a stretch of %s', (_name, end, expected) => {
    expect(
      classify({
        rest: rest([['10:03:00', usd(776)]]),
        buckets: [bucket('10:03:00', usd(300))],
        gaps: [stretch('10:03:12', end)],
      }),
    ).toEqual(expected.map(at));
  });

  it('a stretch alone does not make a minute short when REST and the websocket agree', () => {
    expect(
      classify({
        rest: rest([['10:03:00', usd(300)]]),
        buckets: [bucket('10:03:00', usd(100)), bucket('10:03:30', usd(200))],
        gaps: [stretch('10:03:12', '10:03:45')],
      }),
    ).toEqual([]);
  });

  it('a difference in any one of the four fields is enough', () => {
    const base = sums(usd(300), usd(10), 5, 6);
    const ws = [bucket('10:03:00', usd(300), usd(10), 5, 6)];
    const gaps = [stretch('10:03:12', '10:03:45')];
    expect(
      classify({ rest: rest([['10:03:00', base]]), buckets: ws, gaps }),
    ).toEqual([]);
    for (const changed of [
      sums(usd(301), usd(10), 5, 6),
      sums(usd(300), usd(11), 5, 6),
      sums(usd(300), usd(10), 6, 6),
      sums(usd(300), usd(10), 5, 7),
    ]) {
      expect(
        classify({ rest: rest([['10:03:00', changed]]), buckets: ws, gaps }),
      ).toEqual([at('10:03:00')]);
    }
  });

  it('a 9 s + 9 s stretch across a minute edge marks both minutes', () => {
    const gaps = [stretch('10:02:51', '10:03:09')];
    expect(
      classify({
        rest: rest([
          ['10:02:00', usd(150)],
          ['10:03:00', usd(160)],
        ]),
        buckets: [bucket('10:02:00', usd(100)), bucket('10:03:00', usd(100))],
        gaps,
      }),
    ).toEqual([at('10:02:00'), at('10:03:00')]);
    // Condition 2 still has to hold in each minute: 10:02 agrees, so only 10:03 is short.
    expect(
      classify({
        rest: rest([
          ['10:02:00', usd(100)],
          ['10:03:00', usd(160)],
        ]),
        buckets: [bucket('10:02:00', usd(100)), bucket('10:03:00', usd(100))],
        gaps,
      }),
    ).toEqual([at('10:03:00')]);
  });

  it.each([
    ['ends exactly where the minute starts', stretch('10:02:50', '10:03:00')],
    ['starts exactly where the minute ends', stretch('10:04:00', '10:04:10')],
  ])('a stretch that %s does not mark it', (_name, gap) => {
    expect(
      classify({
        rest: rest([['10:03:00', usd(500)]]),
        buckets: [bucket('10:03:00', usd(400))],
        gaps: [gap],
      }),
    ).toEqual([]);
  });

  it('an edge-shift pair with no stretch is not short', () => {
    expect(
      classify({
        rest: rest([
          ['10:03:00', usd(200)],
          ['10:04:00', usd(300)],
        ]),
        buckets: [bucket('10:03:30', usd(250)), bucket('10:04:00', usd(250))],
      }),
    ).toEqual([]);
  });

  it('the neighbors rule takes an edge-shift minute next to a short minute', () => {
    expect(
      classify({
        rest: rest([
          ['10:03:00', usd(500)],
          ['10:04:00', usd(300)],
          ['10:05:00', usd(100)],
        ]),
        buckets: [bucket('10:04:00', usd(350)), bucket('10:05:00', usd(100))],
        gaps: [stretch('10:03:05', '10:03:45')],
      }),
    ).toEqual([at('10:03:00'), at('10:04:00')]);
  });

  it('the neighbors rule repeats until nothing changes, in either direction', () => {
    // 10:05 is the seed; 10:04 and 10:03 only join once the one after them has.
    expect(
      classify({
        rest: rest([
          ['10:03:00', usd(10)],
          ['10:04:00', usd(10)],
          ['10:05:00', usd(500)],
          ['10:06:00', usd(10)],
        ]),
        buckets: [
          bucket('10:03:00', usd(20)),
          bucket('10:04:00', usd(20)),
          bucket('10:06:00', usd(10)),
        ],
        gaps: [stretch('10:05:00', '10:05:40')],
      }),
    ).toEqual([at('10:03:00'), at('10:04:00'), at('10:05:00')]);
  });

  it.each<[string, MinuteSums]>([
    ['ncp', sums(usd(5), 0, 0, 0)],
    ['npp', sums(0, usd(5), 0, 0)],
    ['callVol', sums(0, 0, 1, 0)],
    ['putVol', sums(0, 0, 0, 1)],
  ])('a minute whose only REST flow is %s can seed a short run', (_n, flow) => {
    expect(
      classify({
        rest: rest([['10:03:00', flow]]),
        buckets: [bucket('10:03:00', usd(300))],
        gaps: [stretch('10:03:12', '10:03:45')],
      }),
    ).toEqual([at('10:03:00')]);
  });

  it('a minute REST shows as zero is never a seed', () => {
    expect(
      classify({
        buckets: [bucket('10:03:00', usd(300))],
        gaps: [stretch('10:03:12', '10:03:45')],
      }),
    ).toEqual([]);
    expect(
      classify({
        rest: rest([['10:03:00', sums(0)]]),
        buckets: [bucket('10:03:00', usd(300))],
        gaps: [stretch('10:03:12', '10:03:45')],
      }),
    ).toEqual([]);
  });

  it('the close minute is not short on a healthy day', () => {
    expect(
      classify({
        rest: rest([['16:01:00', usd(1000)]]),
        buckets: [bucket('16:01:00', usd(400)), bucket('16:01:30', usd(600))],
      }),
    ).toEqual([]);
  });

  it('a minute that starts exactly at the close cutoff is not classified', () => {
    // A cutoff on a minute edge, so the minute starting there is the first one left out.
    expect(
      classifyShortMinutes({
        rest: rest([['16:02:00', usd(1000)]]),
        buckets: [],
        gaps: [stretch('16:01:50', '16:03:00')],
        startMs: START,
        closeCutoffMs: at('16:02:00'),
      }),
    ).toEqual([]);
  });

  it('a minute at or after the close cutoff is not classified', () => {
    expect(
      classify({
        rest: rest([['16:02:00', usd(1000)]]),
        gaps: [stretch('16:01:50', '16:03:00')],
      }),
    ).toEqual([]);
  });

  it('a minute before the window start is not classified', () => {
    const before = START - 60_000;
    expect(
      classify({
        rest: new Map([[before, sums(usd(5))]]),
        gaps: [{ startMs: before - 30_000, endMs: START + 5_000 }],
      }),
    ).toEqual([]);
  });

  it('the first ticked minute meets condition 3 through the stretch from ET midnight', () => {
    expect(
      classify({
        rest: rest([['06:31:00', usd(80)]]),
        buckets: [bucket('06:31:30', usd(30))],
        gaps: [stretch('00:00:00', '06:31:40')],
      }),
    ).toEqual([at('06:31:00')]);
  });
});

describe('classifyShortMinutes: a hole is not taken in (check 6)', () => {
  // The websocket lost 10:03:10 to 10:07:40 ET, but for a reconnect from
  // 10:05:10 to 10:05:25. It has part of 10:03, 10:05 and 10:07, so all five
  // minutes differ from REST, and all five have a silence over them.
  const OUTAGE = ['10:03:00', '10:04:00', '10:05:00', '10:06:00', '10:07:00'];
  // REST's answer goes on to a healthy 10:30, so no hole of the outage is the
  // minute right after REST's last one.
  const classify = (restMinutes: Map<number, MinuteSums>): number[] =>
    classifyShortMinutes({
      rest: new Map([...restMinutes, [at('10:30:00'), sums(usd(500))]]),
      buckets: [
        bucket('10:03:00', usd(100)),
        bucket('10:05:00', usd(100)),
        bucket('10:07:30', usd(100)),
        bucket('10:30:00', usd(500)),
      ],
      gaps: [stretch('10:03:10', '10:05:10'), stretch('10:05:25', '10:07:40')],
      startMs: at('00:00:00'),
      closeCutoffMs: at('16:01:30'),
    });

  it('takes all five minutes of the outage when REST has them all', () => {
    expect(classify(rest(OUTAGE.map((m) => [m, usd(500)])))).toEqual(
      OUTAGE.map(at),
    );
  });

  it.each([
    ['the first', '10:03:00'],
    ['an inner', '10:05:00'],
    ['the last', '10:07:00'],
  ])(
    'leaves %s minute of the outage out when REST has no flow for it, and keeps the others',
    (_name, hole) => {
      const others = OUTAGE.filter((m) => m !== hole);
      // With no REST row, and with a row of all zeros.
      expect(classify(rest(others.map((m) => [m, usd(500)])))).toEqual(
        others.map(at),
      );
      expect(
        classify(rest(OUTAGE.map((m) => [m, m === hole ? 0 : usd(500)]))),
      ).toEqual(others.map(at));
    },
  );

  it('still takes in REST-less minutes the websocket has whole', () => {
    // Only 10:03 has a silence over it; 10:04 and 10:05 differ with none.
    expect(
      classifyShortMinutes({
        rest: rest([['10:03:00', usd(500)]]),
        buckets: [bucket('10:04:00', usd(100)), bucket('10:05:00', usd(100))],
        gaps: [stretch('10:03:05', '10:03:45')],
        startMs: at('00:00:00'),
        closeCutoffMs: at('16:01:30'),
      }),
    ).toEqual([at('10:03:00'), at('10:04:00'), at('10:05:00')]);
  });

  it('stops at a hole: the minute past it does not join through it', () => {
    // 10:03 is short. 10:04 is a hole. 10:05 differs and has no silence, but
    // its only neighbor on that side is the hole, which is not short. REST's
    // answer goes on to a healthy 10:30.
    const restMinutes = rest([
      ['10:03:00', usd(500)],
      ['10:30:00', usd(500)],
    ]);
    const short = classifyShortMinutes({
      rest: restMinutes,
      buckets: [
        bucket('10:03:00', usd(100)),
        bucket('10:04:00', usd(100)),
        bucket('10:05:00', usd(100)),
        bucket('10:30:00', usd(500)),
      ],
      gaps: [stretch('10:03:10', '10:03:30'), stretch('10:04:10', '10:04:30')],
      startMs: at('00:00:00'),
      closeCutoffMs: at('16:01:30'),
    });
    expect(short).toEqual([at('10:03:00')]);
    expect(zeroFilledMinutes(restMinutes, short)).toEqual([]);
  });

  // REST's answer ends inside 15:50 ET (14:50 CT): it holds $100 of the
  // websocket's $1,000 in that minute. The websocket was silent from 15:50:55
  // to 15:51:10 and is back in 15:51.
  it.each<[string, [string, number][]]>([
    ['REST has no row after that minute', []],
    ['REST has a row of zeros in the next minute', [['15:51:00', 0]]],
    ['REST has flow again only after the close cutoff', [['16:02:00', 100]]],
  ])(
    'takes in the hole right after REST’s last minute with flow: %s',
    (_name, later) => {
      const restMinutes = rest([['15:50:00', usd(100)], ...later]);
      const short = classifyShortMinutes({
        rest: restMinutes,
        buckets: [
          bucket('15:50:00', usd(1000)),
          bucket('15:51:00', usd(300)),
          bucket('15:52:00', usd(300)),
        ],
        gaps: [stretch('15:50:55', '15:51:10')],
        startMs: at('00:00:00'),
        closeCutoffMs: at('16:01:30'),
      });
      expect(short).toEqual([at('15:50:00'), at('15:51:00'), at('15:52:00')]);
      expect(zeroFilledMinutes(restMinutes, short)).toEqual([
        at('15:51:00'),
        at('15:52:00'),
      ]);
    },
  );

  it('leaves that hole out when REST has flow later in the day', () => {
    // The same outage, but REST's answer goes on: it only skipped 15:51.
    const restMinutes = rest([
      ['15:50:00', usd(100)],
      ['15:55:00', usd(300)],
    ]);
    const short = classifyShortMinutes({
      rest: restMinutes,
      buckets: [
        bucket('15:50:00', usd(1000)),
        bucket('15:51:00', usd(300)),
        bucket('15:52:00', usd(300)),
        bucket('15:55:00', usd(300)),
      ],
      gaps: [stretch('15:50:55', '15:51:10')],
      startMs: at('00:00:00'),
      closeCutoffMs: at('16:01:30'),
    });
    expect(short).toEqual([at('15:50:00')]);
    expect(zeroFilledMinutes(restMinutes, short)).toEqual([]);
  });

  it('takes in the close minute when REST stops at the minute before, hole or not', () => {
    // 16:00 is short. 16:01 holds the 16:01:30 cutoff, is silent and has no
    // REST row: it is the minute after REST's last one, so it joins and check 5
    // fires on it.
    const restMinutes = rest([['16:00:00', usd(500)]]);
    const short = classifyShortMinutes({
      rest: restMinutes,
      buckets: [bucket('16:00:00', usd(100)), bucket('16:01:00', usd(100))],
      gaps: [stretch('16:00:10', '16:01:20')],
      startMs: at('00:00:00'),
      closeCutoffMs: at('16:01:30'),
    });
    expect(short).toEqual([at('16:00:00'), at('16:01:00')]);
    expect(zeroFilledMinutes(restMinutes, short)).toEqual([at('16:01:00')]);
  });
});

describe('unansweredMinutes', () => {
  const SPY_SPANS = netFlowTradingSpans(DAY, true);
  const SPX_SPANS = netFlowTradingSpans(DAY, false);
  /** SPY's list for these gaps, with REST answering `restMinutes`. */
  const listed = (
    gaps: WsGap[],
    restMinutes = new Map<number, MinuteSums>(),
  ): number[] => unansweredMinutes(restMinutes, gaps, SPY_SPANS);

  it('gives none without a gap, whatever REST lacks', () => {
    expect(listed([])).toEqual([]);
  });

  it('gives none for a gap REST covers', () => {
    expect(
      listed(
        [stretch('10:00:00', '10:03:00')],
        rest([
          ['10:00:00', usd(1)],
          ['10:01:00', usd(1)],
          ['10:02:00', usd(1)],
        ]),
      ),
    ).toEqual([]);
  });

  it('lists all 30 minutes of a 30-minute gap REST lacks', () => {
    expect(listed([stretch('10:00:00', '10:30:00')])).toEqual(
      Array.from({ length: 30 }, (_, i) => at('10:00:00') + i * 60_000),
    );
  });

  it('lists a minute a 33 s gap sits inside, though the websocket has the rest of it', () => {
    expect(listed([stretch('10:03:12', '10:03:45')])).toEqual([at('10:03:00')]);
  });

  it('gives none for a 9 s gap', () => {
    expect(listed([stretch('10:03:12', '10:03:21')])).toEqual([]);
  });

  it('lists both minutes of a 12 s gap across a minute edge, or only the one REST lacks', () => {
    const gaps = [stretch('10:02:54', '10:03:06')];
    expect(listed(gaps)).toEqual([at('10:02:00'), at('10:03:00')]);
    expect(listed(gaps, rest([['10:02:00', usd(5)]]))).toEqual([
      at('10:03:00'),
    ]);
  });

  it('counts a REST row of all zeros as no flow', () => {
    expect(
      listed([stretch('10:03:12', '10:03:45')], rest([['10:03:00', sums(0)]])),
    ).toEqual([at('10:03:00')]);
  });

  // The wall clock here is ET, an hour ahead of the CT of the spec.
  it.each([
    ['06:29 CT', '07:29:00', false, false],
    ['06:30 CT', '07:30:00', true, false],
    ['08:24 CT', '09:24:00', true, false],
    ['08:25 CT', '09:25:00', false, false],
    ['08:29 CT', '09:29:00', false, false],
    ['08:30 CT', '09:30:00', true, true],
  ])(
    'a hole at %s (%s ET) is listed for SPY: %s, for SPX: %s',
    (_ct, et, spy, spx) => {
      const minute = at(et);
      const gaps = [{ startMs: minute + 20_000, endMs: minute + 32_000 }];
      expect(unansweredMinutes(new Map(), gaps, SPY_SPANS)).toEqual(
        spy ? [minute] : [],
      );
      expect(unansweredMinutes(new Map(), gaps, SPX_SPANS)).toEqual(
        spx ? [minute] : [],
      );
    },
  );

  it.each([
    ['a full day', DAY, '16:01:00', '16:02:00'],
    ['a half day', '2026-11-27', '13:01:00', '13:02:00'],
  ])(
    'on %s, lists the minute holding the close cutoff and not the next one',
    (_name, date, closeMinute, next) => {
      const et = (clock: string): number =>
        Date.parse(`${date}T${clock}-05:00`);
      // A silence over both minutes: only the first is a trading minute.
      const gaps = [
        { startMs: et(closeMinute) + 10_000, endMs: et(next) + 40_000 },
      ];
      expect(
        unansweredMinutes(new Map(), gaps, netFlowTradingSpans(date, true)),
      ).toEqual([et(closeMinute)]);
    },
  );

  it.each([
    ['a full day', DAY, '16:01:30'],
    ['a half day', '2026-11-27', '13:01:30'],
  ])(
    'on %s, counts a silence only up to the close label’s cutoff',
    (_name, date, clock) => {
      const cutoffMs = Date.parse(`${date}T${clock}-05:00`);
      const listedFor = (fromMs: number, seconds: number): number[] =>
        unansweredMinutes(
          new Map(),
          [{ startMs: fromMs, endMs: fromMs + seconds * 1000 }],
          netFlowTradingSpans(date, true),
        );
      // No label reads past the cutoff, so a silence from there on says nothing.
      expect(listedFor(cutoffMs, 15)).toEqual([]);
      expect(listedFor(cutoffMs + 5_000, 15)).toEqual([]);
      // One that starts before it is listed, and its whole length is what has
      // to reach 10 s: only 2 s of this one are before the cutoff.
      expect(listedFor(cutoffMs - 2_000, 12)).toEqual([cutoffMs - 30_000]);
    },
  );

  it('returns them sorted, whatever order the spans come in', () => {
    const gaps = [
      stretch('07:45:00', '07:45:20'),
      stretch('10:00:00', '10:00:20'),
    ];
    expect(
      unansweredMinutes(new Map(), gaps, [...SPY_SPANS].reverse()),
    ).toEqual([at('07:45:00'), at('10:00:00')]);
  });
});

describe('holdsCorrection', () => {
  // One tick at 10:03 ET: every label from 10:05 on holds it, none before.
  const plain = repairedValues(
    GRID,
    [bucket('10:03:00', usd(300), usd(-50), 4, 1)],
    new Map(),
    [],
  );
  const asStored = valuesAsStored(plain);
  const changedAt = (et: string, over: Partial<StoredLabel>): StoredLabel[] =>
    asStored.map((s) => (s.labelMs === at(et) ? { ...s, ...over } : s));

  it('is false for stored rows equal to the plain recompute, as a shadow check has them', () => {
    expect(holdsCorrection(GRID, plain, asStored)).toBe(false);
  });

  it.each<[string, Partial<StoredLabel>]>([
    ['ncp', { ncp: usd(301) }],
    ['npp', { npp: usd(-49) }],
    ['net_volume', { netVolume: 6 }],
    ['a null ncp', { ncp: null }],
  ])('is true for a stored row that differs in %s alone', (_name, over) => {
    expect(holdsCorrection(GRID, plain, changedAt('11:00:00', over))).toBe(
      true,
    );
  });

  it('is true for a stored row the recompute has no value for', () => {
    // 10:00 has no tick, so no plain value: something else put a row there.
    const extra = { labelMs: at('10:00:00'), ncp: 0, npp: 0, netVolume: 0 };
    expect(holdsCorrection(GRID, plain, [...asStored, extra])).toBe(true);
  });

  it('does not count a grid label with no stored row, which the repair would insert', () => {
    const stored = asStored.filter((s) => s.labelMs !== at('11:00:00'));
    expect(holdsCorrection(GRID, plain, stored)).toBe(false);
  });

  it('does not look at a stored row off the grid', () => {
    const offGrid = { labelMs: at('10:02:00'), ncp: 1, npp: 2, netVolume: 3 };
    expect(holdsCorrection(GRID, plain, [...asStored, offGrid])).toBe(false);
  });
});

describe('unansweredGapText', () => {
  it.each([
    [
      'one minute',
      [at('10:12:00')],
      '1 minute with a websocket gap and no REST flow, first 09:12 CT',
    ],
    [
      'thirty minutes',
      Array.from({ length: 30 }, (_, i) => at('10:00:00') + i * 60_000),
      '30 minutes with a websocket gap and no REST flow, first 09:00 CT',
    ],
  ])('says %s and the first of them', (_name, minutes, text) => {
    expect(unansweredGapText(minutes)).toBe(text);
  });

  it('is null for no minute', () => {
    expect(unansweredGapText([])).toBeNull();
  });
});

describe('zeroFilledMinutes', () => {
  const m = (et: string): number => at(et);

  it('no short minutes gives none, whatever REST holds', () => {
    expect(zeroFilledMinutes(new Map(), [])).toEqual([]);
    expect(zeroFilledMinutes(rest([['10:03:00', usd(100)]]), [])).toEqual([]);
  });

  it('short minutes that all have REST flow give none', () => {
    expect(
      zeroFilledMinutes(
        rest([
          ['10:03:00', usd(100)],
          ['10:04:00', usd(200)],
        ]),
        [m('10:03:00'), m('10:04:00')],
      ),
    ).toEqual([]);
  });

  it('a short minute with no REST entry is listed', () => {
    expect(
      zeroFilledMinutes(rest([['10:03:00', usd(100)]]), [
        m('10:03:00'),
        m('10:04:00'),
      ]),
    ).toEqual([m('10:04:00')]);
    expect(zeroFilledMinutes(new Map(), [m('10:04:00')])).toEqual([
      m('10:04:00'),
    ]);
  });

  it('a short minute whose REST entry is all zeros is listed', () => {
    expect(
      zeroFilledMinutes(rest([['10:04:00', sums(0, 0, 0, 0)]]), [
        m('10:04:00'),
      ]),
    ).toEqual([m('10:04:00')]);
  });

  it.each<[string, MinuteSums]>([
    ['ncp', sums(usd(5), 0, 0, 0)],
    ['a negative ncp', sums(-usd(5), 0, 0, 0)],
    ['npp', sums(0, usd(5), 0, 0)],
    ['callVol', sums(0, 0, 1, 0)],
    ['putVol', sums(0, 0, 0, -1)],
  ])(
    'one field of %s alone is flow, so the minute is not listed',
    (_n, entry) => {
      expect(
        zeroFilledMinutes(new Map([[m('10:04:00'), entry]]), [m('10:04:00')]),
      ).toEqual([]);
    },
  );

  it('a mix lists only the minutes without flow, sorted', () => {
    const entries = rest([
      ['10:01:00', usd(100)],
      ['10:03:00', sums(0)],
      ['10:05:00', usd(50)],
    ]);
    // Out of order on purpose: the answer is sorted, not in the input's order.
    expect(
      zeroFilledMinutes(entries, [
        m('10:07:00'),
        m('10:03:00'),
        m('10:01:00'),
        m('10:05:00'),
        m('10:02:00'),
      ]),
    ).toEqual([m('10:02:00'), m('10:03:00'), m('10:07:00')]);
  });

  it('applies no time window: a minute before the open is listed as any other', () => {
    // 08:09 CT is 09:09 ET, before the 09:30 ET open; 06:31 ET is earlier still.
    expect(
      zeroFilledMinutes(new Map(), [m('06:31:00'), m('09:09:00')]),
    ).toEqual([m('06:31:00'), m('09:09:00')]);
  });

  describe("on the probe's case: REST ends inside a minute", () => {
    // Tuesday 2026-12-23. The websocket has flow every minute from 08:30 to
    // 15:01 CT. REST agrees until a half-size 14:50 CT minute and has nothing
    // after it, and the websocket was silent for 12 s inside 14:50.
    const date = '2026-12-23';
    const grid = netFlowLabelGrid(date);
    const window = repairWindow(grid, date);
    /** A Central wall-clock time on the probe's day (CST, UTC-6) as epoch ms. */
    const ct = (clock: string): number => Date.parse(`${date}T${clock}-06:00`);
    const FULL = sums(1_000_000, -500_000, 10, 5);
    const HALF = sums(500_000, -250_000, 5, 2);
    const buckets: WsBucket[] = [];
    const restMinutes = new Map<number, MinuteSums>();
    for (let t = ct('08:30:00'); t <= ct('15:01:00'); t += 60_000) {
      buckets.push({ startMs: t, ...FULL });
      if (t < ct('14:50:00')) restMinutes.set(t, { ...FULL });
    }
    restMinutes.set(ct('14:50:00'), { ...HALF });
    const gaps = [{ startMs: ct('14:50:20'), endMs: ct('14:50:32') }];
    const short = classifyShortMinutes({
      rest: restMinutes,
      buckets,
      gaps,
      startMs: Date.parse(window.startIso),
      closeCutoffMs: window.closeCutoffMs,
    });

    it('the websocket-side classification is 14:50 to 15:01 CT, 12 minutes', () => {
      expect(window.closeCutoffMs).toBe(ct('15:01:30'));
      expect(short).toHaveLength(12);
      expect(short[0]).toBe(ct('14:50:00'));
      expect(short.at(-1)).toBe(ct('15:01:00'));
    });

    it('lists 14:51 to 15:01 CT: 11 minutes, the close minute included', () => {
      const listed = zeroFilledMinutes(restMinutes, short);
      expect(listed).toHaveLength(11);
      expect(listed[0]).toBe(ct('14:51:00'));
      expect(listed.at(-1)).toBe(ct('15:01:00'));
      expect(listed).toEqual(short.slice(1));
    });

    it('10 of the 11 would be zeroed: the close minute is listed but never written', () => {
      // The close label (16:00 ET, cutoff 15:01:30 CT) replaces the short
      // minutes that end by its cutoff, 14:50 to 15:00. 14:50 takes REST's half,
      // 14:51 to 15:00 take zeros, and the 15:01 minute keeps the websocket's flow.
      const closeLabel = grid.at(-1)?.label ?? '';
      const repaired = repairedValues(grid, buckets, restMinutes, short);
      // 08:30 to 14:49 is 380 minutes, then the half minute, then the 15:01 minute.
      expect(repaired.get(closeLabel)?.ncp).toBe(
        380 * 1_000_000 + 500_000 + 1_000_000,
      );
    });
  });
});

describe('repairedValues', () => {
  it('the label whose cutoff falls inside a short minute keeps the websocket ticks before its cutoff', () => {
    const r = repairedValues(
      GRID,
      [
        bucket('09:58:00', usd(100)),
        bucket('10:01:00', usd(100)),
        bucket('10:02:30', usd(50)),
      ],
      rest([
        ['09:58:00', usd(100)],
        ['10:01:00', usd(400)],
        ['10:02:00', usd(50)],
      ]),
      [at('10:01:00')],
    );
    // 10:00 label, cutoff 10:01:30: inside the short minute, so its 10:01:00 bucket still counts.
    expect(r.get(labelAt('10:00:00'))?.ncp).toBe(20000);
    // 10:05 label, cutoff 10:06:30: the short minute is REST's, the rest is the websocket's.
    expect(r.get(labelAt('10:05:00'))?.ncp).toBe(55000);
    // 09:55 label, cutoff 09:56:30: no tick yet.
    expect(r.has(labelAt('09:55:00'))).toBe(false);
  });

  it('the neighbors pair is counted once', () => {
    const r = repairedValues(
      GRID,
      [bucket('10:03:00', usd(30)), bucket('10:04:00', usd(70))],
      rest([
        ['10:03:00', usd(120)],
        ['10:04:00', usd(20)],
      ]),
      [at('10:03:00'), at('10:04:00')],
    );
    expect(r.get(labelAt('10:05:00'))?.ncp).toBe(14000);
  });

  it('REST stands in for labels before the first websocket tick', () => {
    const r = repairedValues(
      GRID,
      [bucket('09:00:00', usd(1))],
      rest([
        ['07:36:00', usd(10)],
        ['07:37:00', usd(5)],
      ]),
      [at('07:36:00'), at('07:37:00')],
    );
    // 07:30 label, cutoff 07:35: nothing yet.
    expect(r.has(labelAt('07:30:00'))).toBe(false);
    // 07:35 label, cutoff 07:40: both short minutes have ended.
    expect(r.get(labelAt('07:35:00'))?.ncp).toBe(1500);
  });

  it('a short minute ending exactly at the cutoff is REST’s; one starting there is not', () => {
    // The 07:35 label has a 300 s cutoff, 07:40:00, a minute edge.
    const r = repairedValues(
      GRID,
      [],
      rest([
        ['07:39:00', usd(2)],
        ['07:40:00', usd(100)],
      ]),
      [at('07:39:00'), at('07:40:00')],
    );
    expect(r.get(labelAt('07:35:00'))?.ncp).toBe(200);
    // The next label (cutoff 07:45) takes both.
    expect(r.get(labelAt('07:40:00'))?.ncp).toBe(10200);
  });

  it('a short minute with no REST row stands in as zeros and still makes an R', () => {
    const r = repairedValues(GRID, [], new Map(), [at('07:36:00')]);
    expect(r.get(labelAt('07:35:00'))).toEqual({
      ncp: 0,
      npp: 0,
      netVolume: 0,
    });
  });

  it('a bucket starting at label + cutoff belongs to the next label', () => {
    const r = repairedValues(
      GRID,
      [bucket('10:01:30', usd(100))],
      new Map(),
      [],
    );
    expect(r.has(labelAt('10:00:00'))).toBe(false);
    expect(r.get(labelAt('10:05:00'))?.ncp).toBe(10000);
  });

  it('adds both premiums and both volumes, and net volume is calls plus puts', () => {
    const r = repairedValues(
      GRID,
      [
        bucket('10:00:00', usd(10), usd(2), 5, 3),
        bucket('10:00:30', usd(1), usd(1), 2, 1),
      ],
      new Map(),
      [],
    );
    expect(r.get(labelAt('10:00:00'))).toEqual({
      ncp: usd(11),
      npp: usd(3),
      netVolume: 11,
    });
  });

  it('with no short minutes R is the plain websocket recompute', () => {
    const r = repairedValues(
      GRID,
      [
        bucket('09:58:00', usd(100), 0, 4, 1),
        bucket('10:01:00', usd(100), 0, 2, 2),
        bucket('10:02:30', usd(50), 0, 1, 0),
      ],
      rest([['10:01:00', usd(400)]]),
      [],
    );
    expect(r.get(labelAt('10:00:00'))).toEqual({
      ncp: 20000,
      npp: 0,
      netVolume: 9,
    });
    expect(r.get(labelAt('10:05:00'))).toEqual({
      ncp: 25000,
      npp: 0,
      netVolume: 10,
    });
    const from10 = GRID.filter((g) => Date.parse(g.label) >= at('10:00:00'));
    expect([...r.keys()]).toEqual(from10.map((g) => g.label));
  });
});

describe('valuesAsStored', () => {
  it('turns each label value into the row a rollup that wrote exactly it would have stored', () => {
    const plain = repairedValues(
      GRID,
      [bucket('10:03:00', usd(30), usd(-5), 4, 1)],
      rest([['10:03:00', usd(30)]]),
      [],
    );

    const stored = valuesAsStored(plain);

    // Every label from 10:05 ET on has the one tick; the ones before it have no tick, so no row.
    expect(stored).toHaveLength(plain.size);
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.find((s) => s.labelMs === at('10:00:00'))).toBeUndefined();
    expect(stored.find((s) => s.labelMs === at('10:05:00'))).toEqual({
      labelMs: at('10:05:00'),
      ncp: usd(30),
      npp: usd(-5),
      netVolume: 5,
    });
  });

  it('is empty for no values', () => {
    expect(valuesAsStored(new Map())).toEqual([]);
  });

  it('a decision against it is the REST replacement alone: nothing without a short minute, updates and a trip with one', () => {
    const ws = [bucket('10:01:00', usd(100)), bucket('10:03:00', usd(100))];
    const restMinutes = rest([
      ['10:01:00', usd(100)],
      ['10:03:00', usd(400)],
    ]);
    const plain = repairedValues(GRID, ws, restMinutes, []);

    const healthy = decideRepair({
      grid: GRID,
      repaired: repairedValues(GRID, ws, restMinutes, []),
      plain,
      stored: valuesAsStored(plain),
    });
    const withShort = decideRepair({
      grid: GRID,
      repaired: repairedValues(GRID, ws, restMinutes, [at('10:03:00')]),
      plain,
      stored: valuesAsStored(plain),
    });

    expect(healthy).toMatchObject({
      tripped: false,
      missing: 0,
      largestNcp: null,
      changedWithoutShort: false,
    });
    expect(healthy.updates).toEqual([]);
    // The 10:05 label onward takes REST's 400.00 for 10:03 in place of the websocket's 100.00.
    expect(withShort.tripped).toBe(true);
    expect(withShort.updates.length).toBeGreaterThan(0);
    expect(withShort.largestNcp).toEqual({
      label: labelAt('10:05:00'),
      cents: usd(300),
    });
    // The stored side is the plain rebuild, so a change never equals it.
    expect(withShort.changedWithoutShort).toBe(false);
  });
});

describe('decideRepair', () => {
  const val = (ncp: number, npp = 0, netVolume = 0): LabelValue => ({
    ncp,
    npp,
    netVolume,
  });
  const stored = (
    et: string,
    ncp: number | null,
    npp: number | null = 0,
    netVolume: number | null = 0,
  ): StoredLabel => ({ labelMs: at(et), ncp, npp, netVolume });
  const values = (entries: [string, LabelValue][]): Map<string, LabelValue> =>
    new Map(entries.map(([et, v]) => [labelAt(et), v]));
  const decide = (a: {
    repaired: [string, LabelValue][];
    stored: StoredLabel[];
    plain?: [string, LabelValue][];
  }): RepairDecision =>
    decideRepair({
      grid: GRID,
      repaired: values(a.repaired),
      plain: values(a.plain ?? a.repaired),
      stored: a.stored,
    });

  it('a missing label with an R trips the day and is inserted', () => {
    const d = decide({
      repaired: [
        ['07:30:00', val(usd(5), usd(1), 7)],
        ['10:05:00', val(100)],
      ],
      stored: [stored('10:05:00', 100)],
    });
    expect(d.tripped).toBe(true);
    expect(d.missing).toBe(1);
    expect(d.inserts).toEqual([
      {
        label: labelAt('07:30:00'),
        cutoffS: 300,
        ncp: usd(5),
        npp: usd(1),
        netVolume: 7,
      },
    ]);
    expect(d.updates).toEqual([]);
  });

  describe('the per-column floor of 1% of the largest R', () => {
    const base: [string, LabelValue][] = [
      ['10:00:00', val(usd(100_000))],
      ['10:05:00', val(usd(50_000))],
    ];
    const withSecond = (storedNcp: number): StoredLabel[] => [
      stored('10:00:00', usd(100_000)),
      stored('10:05:00', storedNcp),
    ];

    it('a day under the floor writes nothing', () => {
      const d = decide({
        repaired: base,
        stored: withSecond(usd(50_000) - 99_999),
      });
      expect(d.tripped).toBe(false);
      expect(d.missing).toBe(0);
      expect(d.inserts).toEqual([]);
      expect(d.updates).toEqual([]);
      expect(d.largestNcp).toEqual({
        label: labelAt('10:05:00'),
        cents: 99_999,
      });
    });

    it('a difference of exactly the floor trips', () => {
      const d = decide({
        repaired: base,
        stored: withSecond(usd(50_000) - 100_000),
      });
      expect(d.tripped).toBe(true);
      expect(d.updates.map((u) => u.label)).toEqual([labelAt('10:05:00')]);
      expect(d.largestNcp?.cents).toBe(100_000);
    });

    it('a stored value above R gives a negative change', () => {
      const d = decide({
        repaired: base,
        stored: withSecond(usd(50_000) + 100_000),
      });
      expect(d.tripped).toBe(true);
      expect(d.largestNcp?.cents).toBe(-100_000);
    });
  });

  it('each column has its own floor (QQQ 2026-12-07)', () => {
    const repaired: [string, LabelValue][] = [
      ['10:00:00', val(usd(32_000_000), 0)],
      ['10:05:00', val(100, usd(60_000_000))],
    ];
    // ncp off by 410,000.00: past 1% of 32M, though under 1% of 60M.
    const ncpOff = decide({
      repaired,
      stored: [
        stored('10:00:00', usd(32_000_000) - usd(410_000), 0),
        stored('10:05:00', 100, usd(60_000_000)),
      ],
    });
    expect(ncpOff.tripped).toBe(true);
    expect(ncpOff.largestNcp).toEqual({
      label: labelAt('10:00:00'),
      cents: usd(410_000),
    });
    expect(ncpOff.largestNpp).toBeNull();
    // The same 410,000.00 in npp stays under npp's own floor of 600,000.00.
    const nppOff = decide({
      repaired,
      stored: [
        stored('10:00:00', usd(32_000_000), 0),
        stored('10:05:00', 100, usd(60_000_000) - usd(410_000)),
      ],
    });
    expect(nppOff.tripped).toBe(false);
    expect(nppOff.largestNpp).toEqual({
      label: labelAt('10:05:00'),
      cents: usd(410_000),
    });
    // And the other way round: a small npp day is not held to a large ncp day's floor.
    const nppSmall = decide({
      repaired: [
        ['10:00:00', val(usd(60_000_000), 0)],
        ['10:05:00', val(100, usd(32_000_000))],
      ],
      stored: [
        stored('10:00:00', usd(60_000_000), 0),
        stored('10:05:00', 100, usd(32_000_000) - usd(410_000)),
      ],
    });
    expect(nppSmall.tripped).toBe(true);
  });

  it('a missing label holding the day’s largest R sets the floor, and trips the day itself', () => {
    const d = decide({
      repaired: [
        ['10:00:00', val(usd(100_000))],
        ['10:05:00', val(usd(50_000))],
      ],
      stored: [stored('10:05:00', usd(50_000) - 99_999)],
    });
    // 10:05 is off by 999.99, under 1% of 100,000.00 (the missing label's R)...
    expect(d.missing).toBe(1);
    expect(d.largestNcp).toEqual({ label: labelAt('10:05:00'), cents: 99_999 });
    // ...so the day trips on the missing label alone, and 10:05 is written with it.
    expect(d.tripped).toBe(true);
    expect(d.inserts.map((i) => i.label)).toEqual([labelAt('10:00:00')]);
    expect(d.updates.map((u) => u.label)).toEqual([labelAt('10:05:00')]);
  });

  it('a tripped day updates every differing label, below the floor and volume-only included', () => {
    const d = decide({
      repaired: [
        ['10:00:00', val(usd(100_000), 0, 5)],
        ['10:05:00', val(500, 0, 5)],
        ['10:10:00', val(700, 0, 12)],
        ['10:15:00', val(900, 0, 5)],
      ],
      stored: [
        stored('10:00:00', usd(100_000) - usd(2_000), 0, 5),
        stored('10:05:00', 499, 0, 5),
        stored('10:10:00', 700, 0, 11),
        stored('10:15:00', 900, 0, 5),
      ],
    });
    expect(d.tripped).toBe(true);
    expect(d.inserts).toEqual([]);
    expect(d.updates).toEqual([
      {
        label: labelAt('10:00:00'),
        cutoffS: 90,
        ncp: usd(100_000),
        npp: 0,
        netVolume: 5,
      },
      {
        label: labelAt('10:05:00'),
        cutoffS: 90,
        ncp: 500,
        npp: 0,
        netVolume: 5,
      },
      {
        label: labelAt('10:10:00'),
        cutoffS: 90,
        ncp: 700,
        npp: 0,
        netVolume: 12,
      },
    ]);
  });

  it('compares in cents: 0.10 + 0.20 + 0.30 equals a stored 0.60', () => {
    const s = summarizeRest(
      [
        { tape_time: '2026-12-15T15:00:00Z', net_call_premium: 0.1 },
        { tape_time: '2026-12-15T15:01:00Z', net_call_premium: 0.2 },
        { tape_time: '2026-12-15T15:02:00Z', net_call_premium: 0.3 },
      ],
      DAY,
    );
    const short = [at('10:00:00'), at('10:01:00'), at('10:02:00')];
    const grid = GRID.filter((g) =>
      [labelAt('10:05:00'), labelAt('10:10:00')].includes(g.label),
    );
    const repaired = repairedValues(grid, [], s.minutes, short);
    const d = decideRepair({
      grid,
      repaired,
      plain: repairedValues(grid, [], s.minutes, []),
      stored: [
        { labelMs: at('10:05:00'), ncp: toCents('0.60'), npp: 0, netVolume: 0 },
      ],
    });
    // 10:10 has no stored row, which trips the day; 10:05 matches to the cent and is left alone.
    expect(d.tripped).toBe(true);
    expect(d.inserts.map((i) => i.label)).toEqual([labelAt('10:10:00')]);
    expect(d.updates).toEqual([]);
  });

  it('an all-zero day with equal stored rows does not trip', () => {
    const d = decide({
      repaired: [
        ['10:00:00', val(0)],
        ['10:05:00', val(0)],
      ],
      stored: [stored('10:00:00', 0), stored('10:05:00', 0)],
    });
    expect(d.tripped).toBe(false);
    expect(d.largestNcp).toBeNull();
    expect(d.largestNpp).toBeNull();
    expect(d.updates).toEqual([]);
  });

  it('flags a change that no short minute explains', () => {
    const repaired: [string, LabelValue][] = [
      ['10:00:00', val(usd(100_000))],
      ['10:05:00', val(usd(50_000))],
    ];
    const stale = [
      stored('10:00:00', usd(100_000)),
      stored('10:05:00', usd(40_000)),
    ];
    // R equals the plain recompute and still differs from S: a rollup problem.
    expect(decide({ repaired, stored: stale }).changedWithoutShort).toBe(true);
    // A short minute moved R away from the plain recompute: the feed gap explains it.
    expect(
      decide({
        repaired,
        plain: [
          ['10:00:00', val(usd(100_000))],
          ['10:05:00', val(usd(45_000))],
        ],
        stored: stale,
      }).changedWithoutShort,
    ).toBe(false);
    // A label with no plain value cannot equal it.
    expect(
      decide({ repaired, plain: [], stored: stale }).changedWithoutShort,
    ).toBe(false);
    // Nothing was written, so nothing came without a short minute.
    expect(
      decide({
        repaired,
        stored: [
          stored('10:00:00', usd(100_000)),
          stored('10:05:00', usd(50_000) - 99_999),
        ],
      }).changedWithoutShort,
    ).toBe(false);
  });

  it('ignores a stored label off the grid and leaves a stored label with no R alone', () => {
    const d = decide({
      repaired: [['10:00:00', val(100)]],
      stored: [
        stored('10:00:00', 100),
        stored('10:05:00', 999_999_999, 888, 777),
        stored('10:02:00', 123_456_789, 5, 5),
      ],
    });
    expect(d.tripped).toBe(false);
    expect(d.missing).toBe(0);
    expect(d.inserts).toEqual([]);
    expect(d.updates).toEqual([]);
    expect(d.largestNcp).toBeNull();
  });

  it('a null stored ncp reads as 0 for the floor and as different for the update', () => {
    const d = decide({
      repaired: [['10:00:00', val(1000)]],
      stored: [stored('10:00:00', null)],
    });
    expect(d.tripped).toBe(true);
    expect(d.largestNcp).toEqual({ label: labelAt('10:00:00'), cents: 1000 });
    expect(d.updates.map((u) => u.label)).toEqual([labelAt('10:00:00')]);
    // An R of 0 against a null stored value is no floor change, but still an update once the day trips.
    const quiet = decide({
      repaired: [['10:00:00', val(0)]],
      stored: [stored('10:00:00', null)],
    });
    expect(quiet.tripped).toBe(false);
    const tripped = decide({
      repaired: [
        ['07:30:00', val(0)],
        ['10:00:00', val(0)],
      ],
      stored: [stored('10:00:00', null)],
    });
    expect(tripped.tripped).toBe(true);
    expect(tripped.updates.map((u) => u.label)).toEqual([labelAt('10:00:00')]);
  });

  it('a null stored npp reads the same way', () => {
    const d = decide({
      repaired: [['10:00:00', val(0, 1000)]],
      stored: [stored('10:00:00', 0, null)],
    });
    expect(d.tripped).toBe(true);
    expect(d.largestNpp).toEqual({ label: labelAt('10:00:00'), cents: 1000 });
    // An R of 0 against a null stored npp is a difference to write once the day trips.
    const tripped = decide({
      repaired: [
        ['07:30:00', val(0)],
        ['10:00:00', val(0)],
      ],
      stored: [stored('10:00:00', 0, null)],
    });
    expect(tripped.tripped).toBe(true);
    expect(tripped.updates.map((u) => u.label)).toEqual([labelAt('10:00:00')]);
  });

  it('a null stored net_volume never trips but is updated on a tripped day', () => {
    const repaired: [string, LabelValue][] = [['10:00:00', val(100, 0, 5)]];
    const quiet = decide({
      repaired,
      stored: [stored('10:00:00', 100, 0, null)],
    });
    expect(quiet.tripped).toBe(false);
    expect(quiet.updates).toEqual([]);
    const tripped = decide({
      repaired: [['07:30:00', val(0)], ...repaired],
      stored: [stored('10:00:00', 100, 0, null)],
    });
    expect(tripped.tripped).toBe(true);
    expect(tripped.updates.map((u) => u.label)).toEqual([labelAt('10:00:00')]);
  });

  it('reports the largest change signed R minus S, and the earlier label on a tie', () => {
    const d = decide({
      repaired: [
        ['10:00:00', val(1000)],
        ['10:05:00', val(1000)],
        ['10:10:00', val(1000)],
      ],
      stored: [
        stored('10:00:00', 900),
        stored('10:05:00', 1300),
        stored('10:10:00', 700),
      ],
    });
    expect(d.largestNcp).toEqual({ label: labelAt('10:05:00'), cents: -300 });
    const tie = decide({
      repaired: [
        ['10:00:00', val(1000)],
        ['10:05:00', val(1000)],
      ],
      stored: [stored('10:00:00', 800), stored('10:05:00', 800)],
    });
    expect(tie.largestNcp).toEqual({ label: labelAt('10:00:00'), cents: 200 });
  });
});

describe('shortMinuteCounts', () => {
  const closeCutoffMs = repairWindow(GRID, DAY).closeCutoffMs;

  it('splits pre-open, regular and the close minute', () => {
    expect(
      shortMinuteCounts(
        [at('07:00:00'), at('10:00:00'), at('16:01:00')],
        DAY,
        closeCutoffMs,
      ),
    ).toEqual({ total: 3, preOpen: 1, regular: 1, closeMinute: true });
  });

  it('counts the open minute as regular and reports no close minute when it is not short', () => {
    expect(
      shortMinuteCounts([at('09:29:00'), at('09:30:00')], DAY, closeCutoffMs),
    ).toEqual({ total: 2, preOpen: 1, regular: 1, closeMinute: false });
    expect(shortMinuteCounts([], DAY, closeCutoffMs)).toEqual({
      total: 0,
      preOpen: 0,
      regular: 0,
      closeMinute: false,
    });
  });

  it('throws, naming the date, when the date has no market open', () => {
    expect(() => shortMinuteCounts([], '2026-13-01', closeCutoffMs)).toThrow(
      '2026-13-01',
    );
  });
});

describe('repairAlertText', () => {
  const decision = (over: Partial<RepairDecision> = {}): RepairDecision => ({
    tripped: true,
    missing: 1,
    inserts: [],
    updates: [],
    largestNcp: { label: labelAt('10:35:00'), cents: usd(410_000) },
    largestNpp: { label: labelAt('11:05:00'), cents: -1250 },
    changedWithoutShort: false,
    ...over,
  });
  const base = {
    kind: 'net_flow_repair_would_write' as const,
    source: 'spy_flow',
    date: DAY,
    day: 'previous' as const,
    look: 2 as const,
    inserted: 1,
    updated: 2,
    short: [at('10:16:00'), at('10:17:00'), at('10:18:00')],
  };

  it('spells out an earlier-day would-write alert in Central time', () => {
    expect(
      repairAlertText({
        ...base,
        decision: decision({ changedWithoutShort: true }),
      }),
    ).toBe(
      'net-flow repair would write spy_flow 2026-12-15 (re-check, look 2 of 3): ' +
        '1 inserted, 2 updated; 3 short minutes (09:16–09:18 CT); ' +
        'largest ncp change +410000.00 at 09:35 CT; ' +
        'largest npp change -12.50 at 10:05 CT; ' +
        'some changes came without a short minute (a rollup bug, not a feed gap); ' +
        'report only; nothing written',
    );
  });

  it('says what the brief names for a would-write alert', () => {
    const text = repairAlertText({ ...base, decision: decision() });
    expect(text).toContain('2026-12-15');
    expect(text).toContain('re-check, look 2 of 3');
    expect(text).toContain('1 inserted, 2 updated');
    expect(text).toContain('09:16');
    expect(text).toContain('09:18');
    expect(text).toContain('09:35 CT');
    expect(text).toContain('10:05 CT');
    expect(text).toContain('report only; nothing written');
    expect(text).not.toContain('without a short minute');
  });

  it('a same-day repair that wrote has no re-check, no report-only note and says wrote', () => {
    const text = repairAlertText({
      ...base,
      kind: 'net_flow_repaired',
      day: 'today',
      decision: decision(),
    });
    expect(text.startsWith('net-flow repair wrote spy_flow 2026-12-15: ')).toBe(
      true,
    );
    expect(text).not.toContain('re-check');
    expect(text).not.toContain('report only');
  });

  it.each([1, 2, 3] as const)(
    'names look %i of 3 on an earlier day, and nothing about a look on today',
    (look) => {
      const earlier = repairAlertText({
        ...base,
        kind: 'net_flow_repaired',
        look,
        decision: decision(),
      });
      expect(
        earlier.startsWith(
          `net-flow repair wrote spy_flow 2026-12-15 (re-check, look ${look} of 3): `,
        ),
      ).toBe(true);
      expect(earlier).not.toContain('next-day');

      // `look` is for earlier days: today's text ignores one that is passed.
      const today = repairAlertText({
        ...base,
        kind: 'net_flow_repaired',
        day: 'today',
        look,
        decision: decision(),
      });
      expect(today).not.toContain('re-check');
    },
  );

  it('prints no look for an earlier day that was given none', () => {
    const text = repairAlertText({
      ...base,
      look: undefined,
      decision: decision(),
    });
    expect(text).toContain('would write spy_flow 2026-12-15: ');
    expect(text).not.toContain('re-check');
  });

  it('says there was no change in a column whose differences are all zero', () => {
    const text = repairAlertText({
      ...base,
      decision: decision({ largestNcp: null, largestNpp: null }),
    });
    expect(text).toContain('no ncp change');
    expect(text).toContain('no npp change');
    expect(text).not.toContain('largest');
  });

  it('says a shadow check was compared with the websocket-only rebuild, not flow_data', () => {
    const text = repairAlertText({
      ...base,
      shadow: true,
      decision: decision(),
    });
    expect(text).toContain(
      'would write spy_flow 2026-12-15 (re-check, look 2 of 3) (shadow check: compared with the websocket-only rebuild, not flow_data): ',
    );
    expect(text).toContain('report only; nothing written');
    expect(
      repairAlertText({ ...base, shadow: false, decision: decision() }),
    ).not.toContain('shadow');
    expect(repairAlertText({ ...base, decision: decision() })).not.toContain(
      'shadow',
    );
  });

  // 09:12 CT is 10:12 ET; 09:00 CT is 10:00 ET.
  const ONE_MISSING = [at('10:12:00')];
  const THIRTY_MISSING = Array.from(
    { length: 30 },
    (_, i) => at('10:00:00') + i * 60_000,
  );
  const ONE_TEXT =
    '1 minute with a websocket gap and no REST flow, first 09:12 CT';
  const THIRTY_TEXT =
    '30 minutes with a websocket gap and no REST flow, first 09:00 CT';

  it.each([
    ['net_flow_repaired', ONE_MISSING, ONE_TEXT, ''],
    ['net_flow_repaired', THIRTY_MISSING, THIRTY_TEXT, ''],
    [
      'net_flow_repair_would_write',
      ONE_MISSING,
      ONE_TEXT,
      '; report only; nothing written',
    ],
    [
      'net_flow_repair_would_write',
      THIRTY_MISSING,
      THIRTY_TEXT,
      '; report only; nothing written',
    ],
  ] as const)(
    'ends a %s text with what is still missing (%#)',
    (kind, unanswered, gap, ending) => {
      const text = repairAlertText({
        ...base,
        kind,
        unanswered,
        // A change without a short minute is a feed gap here, not a rollup bug.
        decision: decision({ changedWithoutShort: true }),
      });
      expect(
        text.endsWith(
          `; largest npp change -12.50 at 10:05 CT; still missing: ${gap}${ending}`,
        ),
      ).toBe(true);
      expect(text).not.toContain('rollup bug');
    },
  );

  it('leaves the text as it is when no minute is missing', () => {
    for (const changedWithoutShort of [false, true]) {
      const args = { ...base, decision: decision({ changedWithoutShort }) };
      const today = repairAlertText(args);
      expect(repairAlertText({ ...args, unanswered: [] })).toBe(today);
      expect(today).not.toContain('still missing');
    }
  });

  it('names no minute range when no minute was short, and pads a morning hour', () => {
    expect(
      repairAlertText({ ...base, short: [], decision: decision() }),
    ).toContain('0 short minutes;');
    expect(
      repairAlertText({
        ...base,
        short: [at('08:05:00')],
        decision: decision(),
      }),
    ).toContain('1 short minutes (07:05–07:05 CT)');
  });
});
