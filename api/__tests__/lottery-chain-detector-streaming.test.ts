// @vitest-environment node
/**
 * `createChainDetector` in `streaming` mode: one chain's prints for a whole
 * session, as a live feed delivers them (spec "Streaming semantics",
 * docs/superpowers/specs/2026-12-29-lottery-streaming-detector-design.md).
 * Every print is made up, on OI 1000 unless a test says otherwise.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  createChainDetector,
  enrichFires,
  type ChainDetectorConfig,
  type LotteryFire,
  type OptionTradeTick,
} from '../_lib/lottery-finder.js';
import { cronScanEnds } from '../_lib/lottery-tick-scan.js';

/** A full day: the reach is 08:18:16 → 15:05:16 CT. */
const FULL_DAY = cronScanEnds('2026-11-04');

/** Epoch ms of a CT wall-clock time on a November day (CST, UTC−6). */
const ct = (time: string, day = '2026-11-04'): number =>
  Date.parse(`${day}T${time}-06:00`);

/** A 20-lot ask print that, five in a window, passes every gate. */
function print(
  atMs: number,
  over: Partial<OptionTradeTick> = {},
): OptionTradeTick {
  return {
    executedAt: new Date(atMs),
    optionChain: 'TEST261104C00100000',
    optionType: 'C',
    strike: 100,
    expiry: new Date('2026-11-04T00:00:00Z'),
    price: 0.5,
    size: 20,
    underlyingPrice: 100,
    side: 'ask',
    impliedVolatility: 0.5,
    delta: 0.2,
    gamma: 0.01,
    openInterest: 1000,
    ...over,
  };
}

/** `count` prints a second apart from `fromMs`. */
const burst = (
  fromMs: number,
  count: number,
  over: Partial<OptionTradeTick> = {},
): OptionTradeTick[] =>
  Array.from({ length: count }, (_, i) => print(fromMs + i * 1000, over));

type StreamingConfig = Extract<ChainDetectorConfig, { mode: 'streaming' }>;

const detectorFor = (over: Partial<StreamingConfig> = {}) =>
  createChainDetector({
    mode: 'streaming',
    dte: 0,
    scanEndsMs: FULL_DAY,
    ...over,
  });

/** Push every print, then finish: the fires the detector emits. */
function run(
  ticks: OptionTradeTick[],
  over: Partial<StreamingConfig> = {},
): LotteryFire[] {
  const detector = detectorFor(over);
  const events = ticks.flatMap((tick) => detector.push(tick));
  events.push(...detector.finish());
  return events.map((event) => event.fire);
}

const triggerTimes = (fires: LotteryFire[]): number[] =>
  fires.map((fire) => fire.triggerTimeCt.getTime());

describe('createChainDetector streaming', () => {
  it('streaming: pre-spot prints count toward the day gate but not the window or print count', () => {
    const t0 = ct('10:00:00');
    // 80 lots with no usable spot, one of them a spot of 0.
    const preSpot = [0, 1, 2, 3].map((s) =>
      print(t0 + s * 1000, { underlyingPrice: s === 0 ? 0 : null }),
    );
    // Then five 10-lot prints. The third has no spot: once the chain has
    // started, such a print counts in the window like any other.
    const live = [4, 5, 6, 7, 8].map((s) =>
      print(t0 + s * 1000, {
        size: 10,
        underlyingPrice: s === 6 ? null : 100,
      }),
    );

    const fires = run([...preSpot, ...live]);

    // Day: 80 + 50 = 130. The window and its count hold the five prints from
    // the first usable spot: 50 lots, 0.05 of OI. Without the 80, the day is
    // 50, under the 0.10 gate.
    expect(fires).toMatchObject([
      {
        triggerTimeCt: live[4]!.executedAt,
        triggerWindowPrints: 5,
        triggerWindowSize: 50,
        triggerVolToOiWindow: 0.05,
        triggerVolToOiDay: 0.13,
      },
    ]);
  });

  it('streaming: a gate-passing tick at 08:18:15 CT does not fire; one at 08:18:16 does', () => {
    const early = burst(ct('08:18:00'), 4);
    const before = print(ct('08:18:15'));
    const atReach = print(ct('08:18:16'));

    expect(run([...early, before])).toEqual([]);
    // It started no cooldown either. The day holds all six prints; the slice
    // from 08:25:16 − 7 min holds the last one alone.
    expect(run([...early, before, atReach])).toMatchObject([
      {
        triggerTimeCt: atReach.executedAt,
        triggerVolToOiDay: 0.12,
        triggerVolToOiCum: 0.02,
      },
    ]);
  });

  it('streaming: on 2026-11-27 a tick at 12:06 CT does not fire', () => {
    const scanEndsMs = cronScanEnds('2026-11-27');
    const firesAt = (time: string): number =>
      run(
        [
          ...burst(ct('12:04:00', '2026-11-27'), 4),
          print(ct(time, '2026-11-27')),
        ],
        { scanEndsMs },
      ).length;

    // The half day's last scan end is 12:05:16, and the reach includes it.
    expect(firesAt('12:05:16.000')).toBe(1);
    expect(firesAt('12:05:16.001')).toBe(0);
    expect(firesAt('12:06:00.000')).toBe(0);
  });

  it('streaming: with scanEndsMs [] (a holiday) a stream that passes every gate never fires', () => {
    const ticks = [...burst(ct('10:00:00'), 6), ...burst(ct('10:10:00'), 6)];
    expect(run(ticks)).toHaveLength(2);

    expect(cronScanEnds('2026-11-26')).toEqual([]);
    expect(run(ticks, { scanEndsMs: cronScanEnds('2026-11-26') })).toEqual([]);
  });

  it('streaming: a trigger 300_000 ms after the last emitted fire fires; one at 299_999 does not', () => {
    // The first burst fires on its fifth print. The prints from 250 s keep
    // the window full and are inside the cooldown.
    const first = burst(ct('10:00:00'), 5, { size: 30 });
    const filler = [250, 260, 270, 280].map((s) =>
      print(ct('10:00:00') + s * 1000),
    );
    const firstMs = ct('10:00:04');
    const gaps = (gapMs: number): number[] =>
      triggerTimes(run([...first, ...filler, print(firstMs + gapMs)])).map(
        (ms) => ms - firstMs,
      );

    expect(gaps(300_000)).toEqual([0, 300_000]);
    expect(gaps(299_999)).toEqual([0]);
  });

  it('streaming: a chain whose first prints carry no OI fires only after one does, on the running maximum', () => {
    const t0 = ct('10:00:00');
    // Five prints that pass every gate but have no OI: dividing by 0 would
    // carry them over both volume gates.
    const noOi = [null, null, 0, null, null].map((openInterest, i) =>
      print(t0 + i * 1000, { openInterest }),
    );
    expect(run(noOi)).toEqual([]);

    // The OI appears, and a larger one only after the trigger.
    const withOi = print(t0 + 5000, { openInterest: 900 });
    const later = print(t0 + 6000, { openInterest: 5000 });
    expect(run([...noOi, withOi, later])).toMatchObject([
      {
        triggerTimeCt: withOi.executedAt,
        openInterest: 900,
        triggerVolToOiWindow: 120 / 900,
        triggerVolToOiDay: 120 / 900,
      },
    ]);
  });

  it('streaming: the OI is the largest seen so far, pre-spot prints included', () => {
    const t0 = ct('10:00:00');
    const withOis = (ois: (number | null)[]): OptionTradeTick[] =>
      ois.map((openInterest, i) => print(t0 + i * 1000, { openInterest }));

    // Neither the first one (800) nor the latest (600).
    expect(run(withOis([800, 900, null, 500, 600]))).toMatchObject([
      { openInterest: 900 },
    ]);
    // A print before the chain has a spot gives the OI too.
    const preSpot = print(t0 - 1000, {
      underlyingPrice: null,
      openInterest: 900,
    });
    expect(
      run([preSpot, ...withOis([null, null, null, null, null])]),
    ).toMatchObject([{ openInterest: 900, triggerVolToOiDay: 120 / 900 }]);
  });

  it('streaming: a size-0 print and a price-0 print are both dropped', () => {
    const t0 = ct('10:00:00');
    const detector = detectorFor();
    // Kept, the size-0 print would fill the window's count and raise the OI,
    // the negative one would empty the day, and the price-0 print's 500 lots
    // would trigger.
    const dropped = (atMs: number): OptionTradeTick[] => [
      print(atMs, { size: 0, openInterest: 5000 }),
      print(atMs, { size: -100 }),
      print(atMs, { price: 0, size: 500 }),
    ];
    const before = [...burst(t0, 4), ...dropped(t0 + 4000)];
    for (const tick of before) expect(detector.push(tick)).toEqual([]);
    expect(detector.push(print(t0 + 5000))).toEqual([]);
    // None of them is the waiting fire's entry.
    for (const tick of dropped(t0 + 6000)) {
      expect(detector.push(tick)).toEqual([]);
    }
    const entry = print(t0 + 9000, { price: 0.62 });

    expect(detector.push(entry)).toMatchObject([
      {
        kind: 'fire',
        entryProvisional: false,
        fire: {
          triggerTimeCt: new Date(t0 + 5000),
          entryTimeCt: entry.executedAt,
          entryPrice: 0.62,
          openInterest: 1000,
          triggerWindowPrints: 5,
          triggerWindowSize: 100,
          triggerVolToOiCum: 0.1,
          triggerVolToOiDay: 0.1,
        },
      },
    ]);
  });

  it('streaming: canFire false at the trigger emits nothing and starts no cooldown, and the next passing tick fires', () => {
    const ticks = burst(ct('10:00:00'), 7);
    const blockedMs = ct('10:00:04');
    const canFire = vi.fn((triggerMs: number) => triggerMs !== blockedMs);

    const fires = run(ticks, { canFire });

    expect(fires).toMatchObject([
      {
        triggerTimeCt: ticks[5]!.executedAt,
        entryTimeCt: ticks[6]!.executedAt,
      },
    ]);
    // Asked only about a trigger every other rule lets through: the seventh
    // print is inside the cooldown.
    expect(canFire.mock.calls).toEqual([[blockedMs], [ct('10:00:05')]]);
  });

  it('streaming: a fire classified OUT_OF_UNIVERSE still holds the cooldown', () => {
    // Both bursts pass every gate, 3 minutes apart. No mode takes a DTE of 5.
    const ticks = [...burst(ct('10:00:00'), 5), ...burst(ct('10:03:00'), 5)];

    const fires = run(ticks, { dte: 5 });

    expect(triggerTimes(fires)).toEqual([ct('10:00:04')]);
    const [record] = enrichFires(fires, {
      date: '2026-11-04',
      optionChainId: 'TEST261109C00100000',
      underlyingSymbol: 'SPY',
      optionType: 'C',
      strike: 100,
      expiry: '2026-11-09',
      dte: 5,
    });
    expect(record!.mode).toBe('OUT_OF_UNIVERSE');
  });

  it('streaming: triggerVolToOiCum, triggerVolToOiDay and spotAtFirst match a hand-worked case', () => {
    // The trigger is at 10:02:41.300, so vscan is 10:03:16.000 and the slice
    // starts at 09:56:16.000. "window" is the running 5-min sum from the
    // chain's first usable spot.
    //
    //   print         lots  spot   day  slice  window
    //   09:40:00.000   200  none   200      -       -
    //   09:56:15.999    50  none   250      -       -
    //   09:56:16.000     7  none   257      7       -
    //   09:56:40.000    13   101   270     20      13
    //   10:00:00.000     5   102   275     25      18
    //   10:00:30.000     5   102   280     30      23
    //   10:01:00.000     5   102   285     35      28
    //   10:01:30.000     5   102   290     40      33  (5 prints, under 50)
    //   10:02:41.300    40   103   330     80      60  <- trigger
    //
    // At the trigger 09:56:40 has left the window: 5 prints, 60 lots.
    //   window: 60 / 1000 = 0.06
    //   cum:    80 / 1000 = 0.08  (the slice's, under the day's 0.10 gate)
    //   day:   330 / 1000 = 0.33
    //   spotAtFirst: 101, the slice's first usable spot.
    const rows: [string, number, number | null][] = [
      ['09:40:00.000', 200, null],
      ['09:56:15.999', 50, null],
      ['09:56:16.000', 7, null],
      ['09:56:40.000', 13, 101],
      ['10:00:00.000', 5, 102],
      ['10:00:30.000', 5, 102],
      ['10:01:00.000', 5, 102],
      ['10:01:30.000', 5, 102],
      ['10:02:41.300', 40, 103],
    ];
    const ticks = rows.map(([time, size, underlyingPrice]) =>
      print(ct(time), { size, underlyingPrice }),
    );
    ticks.push(print(ct('10:02:44.100'), { price: 0.62 }));

    expect(run(ticks)).toMatchObject([
      {
        triggerTimeCt: new Date(ct('10:02:41.300')),
        entryTimeCt: new Date(ct('10:02:44.100')),
        entryPrice: 0.62,
        openInterest: 1000,
        triggerWindowPrints: 5,
        triggerWindowSize: 60,
        triggerVolToOiWindow: 0.06,
        triggerVolToOiCum: 0.08,
        triggerVolToOiDay: 0.33,
        spotAtFirst: 101,
        spotAtTrigger: 103,
      },
    ]);
  });

  it('streaming: spotAtFirst is the first usable spot in the slice, not the first of the day', () => {
    // The day starts at spot 90, long before the slice. The slice's first
    // print has no spot, and its second says 101.
    const ticks = [
      print(ct('09:30:00'), { underlyingPrice: 90 }),
      print(ct('09:58:00'), { underlyingPrice: null }),
      print(ct('09:58:30'), { underlyingPrice: 101 }),
      ...burst(ct('10:02:00'), 3, { underlyingPrice: 103 }),
    ];

    expect(run(ticks)).toMatchObject([
      { spotAtFirst: 101, spotAtTrigger: 103 },
    ]);
  });

  it('streaming: a trigger on a scan end reads the print exactly 7 minutes before it', () => {
    // 10:03:16 is a scan end, so vscan is the trigger itself and the slice
    // starts at 09:56:16: 100 lots there and 100 at the trigger's burst.
    const ticks = [
      print(ct('09:56:16'), { size: 100 }),
      ...burst(ct('10:03:12'), 5),
    ];

    expect(run(ticks)).toMatchObject([
      { triggerTimeCt: new Date(ct('10:03:16')), triggerVolToOiCum: 0.2 },
    ]);
  });

  it('streaming: alertSeq 1 and minutesSincePrevFire 0 on a second fire 5 min after the first', () => {
    const ticks = [...burst(ct('10:00:00'), 5), ...burst(ct('10:05:00'), 5)];

    const fires = run(ticks);

    expect(triggerTimes(fires)).toEqual([ct('10:00:04'), ct('10:05:04')]);
    expect(fires).toMatchObject([
      { alertSeq: 1, minutesSincePrevFire: 0 },
      { alertSeq: 1, minutesSincePrevFire: 0 },
    ]);
  });

  it('streaming: a DTE past 7 never fires', () => {
    const ticks = burst(ct('10:00:00'), 5);
    expect(run(ticks, { dte: 7 })).toHaveLength(1);
    expect(run(ticks, { dte: 8 })).toEqual([]);
  });
});

describe('createChainDetector streaming: the entry wait', () => {
  /** The fifth print of the burst, at a price of its own. */
  const TRIGGER_MS = ct('10:00:04');
  const TRIGGER_PRICE = 0.55;

  /** A detector with a fire triggered at `TRIGGER_MS` and no print after it. */
  function waitingDetector() {
    const detector = detectorFor();
    const ticks = [
      ...burst(ct('10:00:00'), 4),
      print(TRIGGER_MS, { price: TRIGGER_PRICE }),
    ];
    for (const tick of ticks) expect(detector.push(tick)).toEqual([]);
    return detector;
  }

  /** The same detector, once `expire` has let the fire go. */
  function expiredDetector() {
    const detector = waitingDetector();
    expect(detector.expire(TRIGGER_MS + 10_000)).toHaveLength(1);
    return detector;
  }

  it('streaming: the next print 4 s after the trigger is the entry, not provisional', () => {
    const detector = waitingDetector();
    const next = print(TRIGGER_MS + 4000, { price: 0.62 });

    expect(detector.push(next)).toMatchObject([
      {
        kind: 'fire',
        entryProvisional: false,
        fire: {
          triggerTimeCt: new Date(TRIGGER_MS),
          entryTimeCt: next.executedAt,
          entryPrice: 0.62,
        },
      },
    ]);
    // Nothing is left waiting.
    expect(detector.expire(TRIGGER_MS + 10_000)).toEqual([]);
  });

  it('streaming: expire at trigger + 10 s emits a provisional fire with the trigger print', () => {
    const detector = waitingDetector();

    expect(detector.expire(TRIGGER_MS + 10_000)).toMatchObject([
      {
        kind: 'fire',
        entryProvisional: true,
        fire: {
          triggerTimeCt: new Date(TRIGGER_MS),
          entryTimeCt: new Date(TRIGGER_MS),
          entryPrice: TRIGGER_PRICE,
        },
      },
    ]);
    // It goes out once: a later tick of the clock and finish() add nothing.
    expect(detector.expire(TRIGGER_MS + 11_000)).toEqual([]);
    expect(detector.finish()).toEqual([]);
  });

  it('streaming: expire at trigger + 9.999 s emits nothing', () => {
    const detector = waitingDetector();

    expect(detector.expire(TRIGGER_MS + 9999)).toEqual([]);
    // Still waiting: the next print is its entry.
    expect(detector.push(print(TRIGGER_MS + 12_000))).toMatchObject([
      { kind: 'fire', entryProvisional: false },
    ]);
  });

  it('streaming: a next print 45 s after the trigger emits one entry event, whose fire has the new entry and the same trigger fields', () => {
    const detector = waitingDetector();
    const [given] = detector.expire(TRIGGER_MS + 10_000);
    const next = print(TRIGGER_MS + 45_000, {
      price: 0.8,
      underlyingPrice: 105,
    });

    expect(detector.push(next)).toStrictEqual([
      {
        kind: 'entry',
        fire: { ...given!.fire, entryTimeCt: next.executedAt, entryPrice: 0.8 },
      },
    ]);
    // The fire already given out is left as it was.
    expect(given!.fire.entryPrice).toBe(TRIGGER_PRICE);
    // Only that print: the one after it is nobody's entry.
    expect(detector.push(print(TRIGGER_MS + 46_000))).toEqual([]);
    expect(detector.finish()).toEqual([]);
  });

  it('streaming: a next print exactly 60_000 ms after the trigger emits the entry event', () => {
    const detector = expiredDetector();

    expect(
      detector.push(print(TRIGGER_MS + 60_000, { price: 0.7 })),
    ).toMatchObject([
      {
        kind: 'entry',
        fire: {
          entryTimeCt: new Date(TRIGGER_MS + 60_000),
          entryPrice: 0.7,
        },
      },
    ]);
  });

  it('streaming: a next print 61 s after the trigger emits no entry event', () => {
    for (const lateMs of [60_001, 61_000]) {
      const detector = expiredDetector();

      expect(detector.push(print(TRIGGER_MS + lateMs))).toEqual([]);
      // The provisional entry is final.
      expect(detector.finish()).toEqual([]);
    }
  });

  it('streaming: a tick that passes every gate 3 s after a waiting trigger does not fire', () => {
    const detector = waitingDetector();
    const passing = print(TRIGGER_MS + 3000);

    const events = [...detector.push(passing), ...detector.finish()];

    // Only the waiting fire comes out, with that print as its entry.
    expect(events).toMatchObject([
      {
        kind: 'fire',
        fire: {
          triggerTimeCt: new Date(TRIGGER_MS),
          entryTimeCt: passing.executedAt,
        },
      },
    ]);
  });

  it('streaming: a fire expire emitted still holds the cooldown from its trigger', () => {
    const detector = expiredDetector();
    // Every print from the fifth of the burst on passes the gates.
    const later = [
      ...burst(TRIGGER_MS + 100_000, 5),
      print(TRIGGER_MS + 299_999),
      print(TRIGGER_MS + 300_000),
    ];

    const events = later.flatMap((tick) => detector.push(tick));
    events.push(...detector.finish());

    expect(triggerTimes(events.map((event) => event.fire))).toEqual([
      TRIGGER_MS + 300_000,
    ]);
  });

  it('streaming: a dropped print neither replaces a provisional entry nor ends its wait', () => {
    const detector = expiredDetector();

    expect(detector.push(print(TRIGGER_MS + 20_000, { size: 0 }))).toEqual([]);
    expect(detector.push(print(TRIGGER_MS + 21_000, { price: 0 }))).toEqual([]);

    expect(
      detector.push(print(TRIGGER_MS + 30_000, { price: 0.7 })),
    ).toMatchObject([{ kind: 'entry', fire: { entryPrice: 0.7 } }]);
  });

  it('streaming: finish() emits a waiting fire with the trigger print', () => {
    const detector = waitingDetector();

    expect(detector.finish()).toMatchObject([
      {
        kind: 'fire',
        entryProvisional: false,
        fire: {
          triggerTimeCt: new Date(TRIGGER_MS),
          entryTimeCt: new Date(TRIGGER_MS),
          entryPrice: TRIGGER_PRICE,
        },
      },
    ]);
    expect(detector.expire(TRIGGER_MS + 10_000)).toEqual([]);
  });

  it('streaming: a fire canFire refused comes out of neither expire nor a later print', () => {
    const detector = detectorFor({ canFire: () => false });
    for (const tick of burst(ct('10:00:00'), 5)) {
      expect(detector.push(tick)).toEqual([]);
    }

    expect(detector.expire(TRIGGER_MS + 10_000)).toEqual([]);
    expect(detector.push(print(TRIGGER_MS + 30_000))).toEqual([]);
    expect(detector.finish()).toEqual([]);
  });
});
