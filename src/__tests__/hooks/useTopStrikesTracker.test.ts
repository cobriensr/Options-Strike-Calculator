import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useTopStrikesTracker } from '../../hooks/useTopStrikesTracker';

// Inline the only subset of GexStrikeLevel we need so this test file has
// no dependency on the fetch-hook module that brings in checkIsOwner etc.
interface GexStrikeLevel {
  strike: number;
  price: number;
  callGammaOi: number;
  putGammaOi: number;
  netGamma: number;
  callGammaVol: number;
  putGammaVol: number;
  netGammaVol: number;
  volReinforcement: 'reinforcing' | 'opposing' | 'neutral';
  callGammaAsk: number;
  callGammaBid: number;
  putGammaAsk: number;
  putGammaBid: number;
  callCharmOi: number;
  putCharmOi: number;
  netCharm: number;
  callCharmVol: number;
  putCharmVol: number;
  netCharmVol: number;
  callDeltaOi: number;
  putDeltaOi: number;
  netDelta: number;
  callVannaOi: number;
  putVannaOi: number;
  netVanna: number;
  callVannaVol: number;
  putVannaVol: number;
  netVannaVol: number;
}

// ── AudioContext mock ─────────────────────────────────────
//
// Records calls to osc.start so tests can assert whether a chime fired.

const startSpy = vi.fn();
const stopSpy = vi.fn();
const closeSpy = vi.fn().mockResolvedValue(undefined);
const setValueAtTimeSpy = vi.fn();

class MockAudioContext {
  destination = {};
  currentTime = 0;
  createOscillator() {
    return {
      type: '',
      frequency: {
        value: 0,
        setValueAtTime: setValueAtTimeSpy,
      },
      connect: vi.fn(),
      start: startSpy,
      stop: stopSpy,
    };
  }
  createGain() {
    return {
      connect: vi.fn(),
      gain: { value: 0 },
    };
  }
  close = closeSpy;
}

// ── Helpers ───────────────────────────────────────────────

function makeStrike(strike: number, netGamma = 1e9): GexStrikeLevel {
  return {
    strike,
    price: 7125,
    callGammaOi: 0,
    putGammaOi: 0,
    netGamma,
    callGammaVol: 0,
    putGammaVol: 0,
    netGammaVol: 0,
    volReinforcement: 'neutral',
    callGammaAsk: 0,
    callGammaBid: 0,
    putGammaAsk: 0,
    putGammaBid: 0,
    callCharmOi: 0,
    putCharmOi: 0,
    netCharm: 0,
    callCharmVol: 0,
    putCharmVol: 0,
    netCharmVol: 0,
    callDeltaOi: 0,
    putDeltaOi: 0,
    netDelta: 0,
    callVannaOi: 0,
    putVannaOi: 0,
    netVanna: 0,
    callVannaVol: 0,
    putVannaVol: 0,
    netVannaVol: 0,
  };
}

const BASE = [7100, 7110, 7120, 7130, 7140].map((s) => makeStrike(s));

// One empty Top 5 for the gap cases, so each one reads as "the same gap". It
// is not needed to stop a loop: an empty Top 5 returns before the hook sets
// any state, so an inline `[]` (a new array, and a dep change, on every render)
// cannot re-render the hook either. The bail-out that keeps an equal empty
// `justEntered` is reached only by a non-empty Top 5 (see "an unchanged tick
// leaves justEntered alone").
const EMPTY_TOP_FIVE: GexStrikeLevel[] = [];

/**
 * One live, unmuted hook input whose strikes came from a live response; the
 * default time is Wed 2026-04-22, 2:00 PM ET.
 */
const tick = (
  topFive: GexStrikeLevel[],
  timestamp = '2026-04-22T18:00:00Z',
) => ({
  topFive,
  timestamp,
  isLive: true,
  fromScrub: false,
  muted: false,
});

/** Mount the hook on its first input; `rerender` takes the next one. */
const mount = (first: Parameters<typeof useTopStrikesTracker>[0]) =>
  renderHook(
    (props: Parameters<typeof useTopStrikesTracker>[0]) =>
      useTopStrikesTracker(props),
    { initialProps: first },
  );

/** A scrubbed Top 5 on screen: the pin is set, so the panel is not live. */
const scrubbed = (topFive: GexStrikeLevel[], timestamp: string) => ({
  ...tick(topFive, timestamp),
  isLive: false,
  fromScrub: true,
});

/** The pin has cleared: live at once, strikes still the scrubbed response's. */
const pinCleared = (topFive: GexStrikeLevel[], timestamp: string) => ({
  ...tick(topFive, timestamp),
  fromScrub: true,
});

/**
 * The run after a pin is set: the live strikes still showing (`fromScrub` is
 * false, the stored response is the live one), dated with the pin minute.
 */
const pinSet = (topFive: GexStrikeLevel[], timestamp: string) => ({
  ...tick(topFive, timestamp),
  isLive: false,
});

/** What the panel shows: the NEW strikes, in order, and the ANCHOR. */
const pills = (result: {
  current: { justEntered: ReadonlySet<number>; oldestStrike: number | null };
}) => ({
  new: [...result.current.justEntered],
  anchor: result.current.oldestStrike,
});

// ── Lifecycle ─────────────────────────────────────────────

beforeEach(() => {
  startSpy.mockReset();
  stopSpy.mockReset();
  closeSpy.mockReset().mockResolvedValue(undefined);
  setValueAtTimeSpy.mockReset();
  vi.stubGlobal('AudioContext', MockAudioContext);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── Tests ─────────────────────────────────────────────────

describe('useTopStrikesTracker', () => {
  it('baseline snapshot: no chime, justEntered empty, oldestStrike null', () => {
    const { result } = renderHook(() =>
      useTopStrikesTracker({
        topFive: BASE,
        timestamp: '2026-04-22T18:00:00Z',
        isLive: true,
        fromScrub: false,
        muted: false,
      }),
    );

    expect(startSpy).not.toHaveBeenCalled();
    expect(result.current.justEntered.size).toBe(0);
    expect(result.current.oldestStrike).toBeNull();
  });

  it('same set on next tick: no chime, state still empty/null', () => {
    const { result, rerender } = renderHook(
      (props: Parameters<typeof useTopStrikesTracker>[0]) =>
        useTopStrikesTracker(props),
      {
        initialProps: {
          topFive: BASE,
          timestamp: '2026-04-22T18:00:00Z',
          isLive: true,
          fromScrub: false,
          muted: false,
        },
      },
    );

    rerender({
      topFive: BASE.slice().reverse(), // same set, different order
      timestamp: '2026-04-22T18:01:00Z',
      isLive: true,
      fromScrub: false,
      muted: false,
    });

    expect(startSpy).not.toHaveBeenCalled();
    expect(result.current.justEntered.size).toBe(0);
    expect(result.current.oldestStrike).toBeNull();
  });

  it('one strike swapped: chime fires, justEntered has new strike, oldestStrike picks an original', () => {
    const { result, rerender } = renderHook(
      (props: Parameters<typeof useTopStrikesTracker>[0]) =>
        useTopStrikesTracker(props),
      {
        initialProps: {
          topFive: BASE,
          timestamp: '2026-04-22T18:00:00Z',
          isLive: true,
          fromScrub: false,
          muted: false,
        },
      },
    );

    const swapped = [...BASE.slice(0, 4), makeStrike(7150)];
    rerender({
      topFive: swapped,
      timestamp: '2026-04-22T18:01:00Z',
      isLive: true,
      fromScrub: false,
      muted: false,
    });

    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(result.current.justEntered.has(7150)).toBe(true);
    expect(result.current.justEntered.size).toBe(1);
    // One of the four originals (7100/7110/7120/7130) has the earliest
    // firstSeen and is the anchor.
    expect([7100, 7110, 7120, 7130]).toContain(result.current.oldestStrike);
  });

  it('two strikes swapped in: both appear in justEntered', () => {
    const { result, rerender } = renderHook(
      (props: Parameters<typeof useTopStrikesTracker>[0]) =>
        useTopStrikesTracker(props),
      {
        initialProps: {
          topFive: BASE,
          timestamp: '2026-04-22T18:00:00Z',
          isLive: true,
          fromScrub: false,
          muted: false,
        },
      },
    );

    const doubleSwap = [
      ...BASE.slice(0, 3),
      makeStrike(7150),
      makeStrike(7160),
    ];
    rerender({
      topFive: doubleSwap,
      timestamp: '2026-04-22T18:01:00Z',
      isLive: true,
      fromScrub: false,
      muted: false,
    });

    expect(result.current.justEntered.has(7150)).toBe(true);
    expect(result.current.justEntered.has(7160)).toBe(true);
    expect(result.current.justEntered.size).toBe(2);
    expect(startSpy).toHaveBeenCalledTimes(1);
  });

  it('muted flag suppresses chime on set change', () => {
    const { rerender } = renderHook(
      (props: Parameters<typeof useTopStrikesTracker>[0]) =>
        useTopStrikesTracker(props),
      {
        initialProps: {
          topFive: BASE,
          timestamp: '2026-04-22T18:00:00Z',
          isLive: true,
          fromScrub: false,
          muted: true,
        },
      },
    );

    rerender({
      topFive: [...BASE.slice(0, 4), makeStrike(7150)],
      timestamp: '2026-04-22T18:01:00Z',
      isLive: true,
      fromScrub: false,
      muted: true,
    });

    expect(startSpy).not.toHaveBeenCalled();
  });

  it('non-live (scrub) suppresses chime on set change', () => {
    const { rerender } = renderHook(
      (props: Parameters<typeof useTopStrikesTracker>[0]) =>
        useTopStrikesTracker(props),
      {
        initialProps: {
          topFive: BASE,
          timestamp: '2026-04-22T18:00:00Z',
          isLive: false,
          fromScrub: false,
          muted: false,
        },
      },
    );

    rerender({
      topFive: [...BASE.slice(0, 4), makeStrike(7150)],
      timestamp: '2026-04-22T18:01:00Z',
      isLive: false,
      fromScrub: false,
      muted: false,
    });

    expect(startSpy).not.toHaveBeenCalled();
  });

  it('resetKey change clears tracking — next snapshot becomes new baseline', () => {
    const { result, rerender } = renderHook(
      (props: Parameters<typeof useTopStrikesTracker>[0]) =>
        useTopStrikesTracker(props),
      {
        initialProps: {
          topFive: BASE,
          timestamp: '2026-04-22T18:00:00Z',
          isLive: true,
          fromScrub: false,
          muted: false,
          resetKey: '2026-04-22',
        },
      },
    );

    rerender({
      topFive: [...BASE.slice(0, 4), makeStrike(7150)],
      timestamp: '2026-04-21T18:00:00Z',
      isLive: true,
      fromScrub: false,
      muted: false,
      resetKey: '2026-04-21',
    });

    // resetKey change clears prev-set, so this becomes the new baseline:
    // no chime, no anchor, empty justEntered.
    expect(startSpy).not.toHaveBeenCalled();
    expect(result.current.justEntered.size).toBe(0);
    expect(result.current.oldestStrike).toBeNull();
  });

  it('null timestamp is a no-op — does not crash or update state', () => {
    const { result } = renderHook(() =>
      useTopStrikesTracker({
        topFive: BASE,
        timestamp: null,
        isLive: true,
        fromScrub: false,
        muted: false,
      }),
    );

    expect(result.current.justEntered.size).toBe(0);
    expect(result.current.oldestStrike).toBeNull();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('empty topFive does not crash', () => {
    const { result } = renderHook(() =>
      useTopStrikesTracker({
        topFive: EMPTY_TOP_FIVE,
        timestamp: '2026-04-22T18:00:00Z',
        isLive: true,
        fromScrub: false,
        muted: false,
      }),
    );

    expect(result.current.justEntered.size).toBe(0);
    expect(result.current.oldestStrike).toBeNull();
  });

  it('stale strike leaves, then returns: re-records firstSeen (does not keep old timestamp)', () => {
    const { result, rerender } = renderHook(
      (props: Parameters<typeof useTopStrikesTracker>[0]) =>
        useTopStrikesTracker(props),
      {
        initialProps: {
          topFive: BASE, // 7100..7140 at t0
          timestamp: '2026-04-22T18:00:00Z',
          isLive: true,
          fromScrub: false,
          muted: false,
        },
      },
    );

    // 7100 leaves at t1
    rerender({
      topFive: [...BASE.slice(1), makeStrike(7150)],
      timestamp: '2026-04-22T18:01:00Z',
      isLive: true,
      fromScrub: false,
      muted: false,
    });

    // 7100 returns at t2 — by pruning, its firstSeen resets to t2 so the
    // anchor should be one of the strikes still in the set since t0
    // (7110, 7120, 7130, or 7140).
    rerender({
      topFive: BASE,
      timestamp: '2026-04-22T18:02:00Z',
      isLive: true,
      fromScrub: false,
      muted: false,
    });

    expect(result.current.justEntered.has(7100)).toBe(true);
    expect([7110, 7120, 7130, 7140]).toContain(result.current.oldestStrike);
  });

  // The empty-Set bail-out. A snapshot with a new timestamp and the same
  // strikes adds nothing, and must keep the SAME empty Set: a new one is a new
  // reference, which re-renders the panel for no change. It saves a render; it
  // does not stop a loop, which the early return for a snapshot already read
  // does (see "only a new snapshot changes the pills"). These cases hand the
  // hook a new array of the same strikes by hand (a one-shot `rerender`).
  describe('an unchanged tick leaves justEntered alone', () => {
    it('keeps the same empty Set when a new array of the same strikes arrives', () => {
      const { result, rerender } = renderHook(
        (props: Parameters<typeof useTopStrikesTracker>[0]) =>
          useTopStrikesTracker(props),
        { initialProps: tick(BASE) },
      );
      const first = result.current.justEntered;
      expect(first.size).toBe(0);

      // The same snapshot: the effect returns before it sets any state, so it
      // does not reach the bail-out.
      rerender(tick([...BASE]));
      expect(result.current.justEntered).toBe(first);
      // A new timestamp with the same strikes: this is the run that reaches
      // the bail-out.
      rerender(tick([...BASE].reverse(), '2026-04-22T18:01:00Z'));
      expect(result.current.justEntered).toBe(first);
    });

    it('still sets NEW on a swap, then clears it on the next unchanged tick', () => {
      const swapped = [...BASE.slice(0, 4), makeStrike(7150)];
      const { result, rerender } = renderHook(
        (props: Parameters<typeof useTopStrikesTracker>[0]) =>
          useTopStrikesTracker(props),
        { initialProps: tick(BASE) },
      );

      rerender(tick(swapped, '2026-04-22T18:01:00Z'));
      expect([...result.current.justEntered]).toEqual([7150]);

      // The same set again: the guard must not keep the stale non-empty Set.
      rerender(tick([...swapped], '2026-04-22T18:02:00Z'));
      expect(result.current.justEntered.size).toBe(0);
    });
  });

  // Only a new snapshot changes the pills. `muted` and `isLive` are effect
  // dependencies, so changing either re-runs the effect with the snapshot it
  // has already read.
  describe('only a new snapshot changes the pills', () => {
    const T0 = '2026-04-22T18:00:00Z';
    const T1 = '2026-04-22T18:01:00Z';
    const SWAPPED = [...BASE.slice(0, 4), makeStrike(7150)];

    it.each([
      ['muting', { muted: true }],
      ['leaving the live view', { isLive: false }],
    ])(
      'keeps NEW and the ANCHOR when %s re-runs it on the same snapshot',
      (_label, change) => {
        const { result, rerender } = mount(tick(BASE, T0));
        rerender(tick(SWAPPED, T1));
        expect([...result.current.justEntered]).toEqual([7150]);
        const anchor = result.current.oldestStrike;
        expect(anchor).not.toBeNull();
        expect(startSpy).toHaveBeenCalledTimes(1);

        // The strikes arrive in a new array, as a rebuilt `topFive` does.
        rerender({ ...tick([...SWAPPED], T1), ...change });

        expect([...result.current.justEntered]).toEqual([7150]);
        expect(result.current.oldestStrike).toBe(anchor);
        expect(startSpy).toHaveBeenCalledTimes(1);
      },
    );

    it('treats a swap under the same timestamp as a snapshot: NEW and one chime', () => {
      // A scrub step puts the new minute in place before the strikes of that
      // minute land, and a feed whose newest minute has not moved can still
      // change its strikes.
      const { result, rerender } = mount(tick(BASE, T0));

      rerender(tick(SWAPPED, T0));

      expect([...result.current.justEntered]).toEqual([7150]);
      expect(startSpy).toHaveBeenCalledTimes(1);
    });
  });

  // A gap: the panel has no strikes for a while (a capture that cannot be read,
  // the open before the first capture) and then they come back. An empty Top 5
  // is no set, so the gap must leave what was tracked alone, and a new ET
  // trading date must start a new baseline even when the panel carried the
  // last session's strikes up to the gap.
  describe('a gap in the data (an empty Top 5)', () => {
    const SWAPPED = [...BASE.slice(0, 4), makeStrike(7150)];
    // Wed 2026-04-22, 14:00 / 14:01 / 14:02 / 14:03 ET.
    const T0 = '2026-04-22T18:00:00Z';
    const T1 = '2026-04-22T18:01:00Z';
    const T2 = '2026-04-22T18:02:00Z';
    const T3 = '2026-04-22T18:03:00Z';
    // Tue 2026-04-21 3:59 PM ET, the last minute of yesterday's session; and
    // today's first capture, Wed 2026-04-22 9:30 AM ET.
    const YESTERDAY_CLOSE = '2026-04-21T19:59:00Z';
    const TODAY_OPEN = '2026-04-22T13:30:00Z';

    it('set A, a gap, set A again: no chime, no NEW, the ANCHOR and first-seen times are kept', () => {
      const { result, rerender } = mount(tick(BASE, T0));
      // One strike swapped gives the set some drift, so there is an ANCHOR.
      rerender(tick(SWAPPED, T1));
      const anchor = result.current.oldestStrike;
      expect([7100, 7110, 7120, 7130]).toContain(anchor);
      expect(startSpy).toHaveBeenCalledTimes(1);

      rerender(tick(EMPTY_TOP_FIVE, T2));

      // Set A comes back: nothing entered, and the first-seen times survived,
      // or the ANCHOR would have restarted at this tick.
      rerender(tick(SWAPPED, T3));
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect(result.current.justEntered.size).toBe(0);
      expect(result.current.oldestStrike).toBe(anchor);
    });

    it('leaves the returned state as it was while the gap lasts', () => {
      const { result, rerender } = mount(tick(BASE, T0));
      rerender(tick(SWAPPED, T1));
      const anchor = result.current.oldestStrike;
      const entered = result.current.justEntered;
      expect(anchor).not.toBeNull();
      expect([...entered]).toEqual([7150]);

      // A new empty array each tick: no state is set, so the very same Set
      // comes back.
      rerender(tick([], T2));
      rerender(tick([], T3));
      expect(result.current.justEntered).toBe(entered);
      expect(result.current.oldestStrike).toBe(anchor);
    });

    it('set A, a gap, set A with one strike swapped: one chime, only the new strike is NEW', () => {
      const { result, rerender } = mount(tick(BASE, T0));
      rerender(tick(EMPTY_TOP_FIVE, T1));
      expect(startSpy).not.toHaveBeenCalled();

      rerender(tick(SWAPPED, T2));
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect([...result.current.justEntered]).toEqual([7150]);
    });

    it('yesterday’s set, a gap, today’s different set: a new baseline, so no chime, no NEW, no ANCHOR', () => {
      const { result, rerender } = mount(tick(BASE, YESTERDAY_CLOSE));
      rerender(tick(EMPTY_TOP_FIVE, TODAY_OPEN));

      // Four strikes are carried over from yesterday: none may take the ANCHOR.
      rerender(tick(SWAPPED, T0));
      expect(startSpy).not.toHaveBeenCalled();
      expect(result.current.justEntered.size).toBe(0);
      expect(result.current.oldestStrike).toBeNull();
    });

    it('yesterday’s set, then today’s different set with no gap between: the same new baseline', () => {
      const { result, rerender } = mount(tick(BASE, YESTERDAY_CLOSE));

      rerender(tick(SWAPPED, TODAY_OPEN));
      expect(startSpy).not.toHaveBeenCalled();
      expect(result.current.justEntered.size).toBe(0);
      expect(result.current.oldestStrike).toBeNull();

      // It is a baseline, not a blind spot: today's next change still counts.
      rerender(tick([...SWAPPED.slice(0, 4), makeStrike(7160)], T0));
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect([...result.current.justEntered]).toEqual([7160]);
    });

    it('a first snapshot that is empty, then a set: the set is the baseline', () => {
      const { result, rerender } = mount(tick(EMPTY_TOP_FIVE, T0));

      rerender(tick(BASE, T1));
      expect(startSpy).not.toHaveBeenCalled();
      expect(result.current.justEntered.size).toBe(0);
      expect(result.current.oldestStrike).toBeNull();

      // The baseline took hold: the next change chimes.
      rerender(tick(SWAPPED, T2));
      expect(startSpy).toHaveBeenCalledTimes(1);
      expect([...result.current.justEntered]).toEqual([7150]);
    });
  });

  // The return from a scrub. The chime has its own baseline: the last LIVE Top 5
  // (and its ET date). A live Top 5 rings only for a strike that was not in it,
  // so a change the owner already heard stays silent on the return and one that
  // came during the scrub rings. A scrubbed Top 5 neither rings nor moves the
  // baseline. The tracker has to know which response the strikes came from
  // (`fromScrub`): when the pin clears, the panel is live at once but its
  // strikes are still the scrubbed response's until the live fetch lands. The
  // pills follow the same baseline on the return, with the chime: see "the
  // pills across a scrub" below for what NEW and ANCHOR show.
  describe('the return from a scrub', () => {
    // Wed 2026-04-22 ET. A is live at 14:01; the owner scrubs back to 13:58.
    const LIVE_1 = '2026-04-22T18:01:00Z';
    const SCRUBBED = '2026-04-22T17:58:00Z';
    // A second scrub step, one minute further back.
    const SCRUBBED_2 = '2026-04-22T17:57:00Z';
    // The pin clears at the newest minute, with the scrubbed strikes still up.
    const LIVE_2 = '2026-04-22T18:02:00Z';
    const LIVE_3 = '2026-04-22T18:03:00Z';
    const LIVE_4 = '2026-04-22T18:04:00Z';
    // Tue 2026-04-21 3:59 PM ET, the last minute of yesterday's session.
    const YESTERDAY_CLOSE = '2026-04-21T19:59:00Z';

    // Top 5 sets that each differ from A by one strike.
    const A = BASE;
    const B = [...BASE.slice(0, 4), makeStrike(7150)];
    const C = [...BASE.slice(0, 4), makeStrike(7160)];
    const D = [...BASE.slice(0, 4), makeStrike(7170)];

    it('a repeat is silent: a live Top 5 the owner already heard ring stays silent on the return, and the next change rings', () => {
      const { rerender } = mount(tick(A, LIVE_1));
      rerender(tick(B, LIVE_2));
      expect(startSpy).toHaveBeenCalledTimes(1);

      // The owner scrubs back to A's minute and returns to the same B.
      rerender(scrubbed(A, SCRUBBED));
      rerender(pinCleared(A, LIVE_2));
      rerender(tick(B, LIVE_3));
      expect(startSpy).toHaveBeenCalledTimes(1);

      rerender(tick(C, LIVE_4));
      expect(startSpy).toHaveBeenCalledTimes(2);
    });

    it('news rings: a strike that entered during the scrub rings when the live Top 5 lands, and NEW still marks it', () => {
      const { result, rerender } = mount(tick(A, LIVE_1));
      rerender(scrubbed(B, SCRUBBED));
      rerender(pinCleared(B, LIVE_2));

      // The live response lands with C: 7160 was not in the last live Top 5 (A).
      rerender(tick(C, LIVE_3));
      expect(startSpy).toHaveBeenCalledTimes(1);
      // NEW marks the strike that rang, 7160, which the last live Top 5 (A)
      // lacked: not what differs from the scrubbed B (a scrub leaves no trace
      // on the live pills; the rows P1 to P10 below tell the two apart).
      expect([...result.current.justEntered]).toEqual([7160]);

      rerender(tick(D, LIVE_4));
      expect(startSpy).toHaveBeenCalledTimes(2);
      expect([...result.current.justEntered]).toEqual([7170]);
    });

    it('a live response that repeats the scrubbed strikes under the minute already tracked still rings for the change, once, not again on a mute or an unmute', () => {
      const { rerender } = mount(tick(A, LIVE_1));
      rerender(scrubbed(B, SCRUBBED));
      rerender(pinCleared(B, LIVE_2));

      // The live Top 5 became B too, under the minute the pin-cleared run
      // already tracked. For the pills it is a new live snapshot, compared with
      // the last live A; for the chime it is a strike (7150) that was not in the
      // last live Top 5. Neither is swallowed as a snapshot already read.
      rerender(tick([...B], LIVE_2));
      expect(startSpy).toHaveBeenCalledTimes(1);

      // Muting and unmuting re-run it on the same snapshot: the live Top 5 is
      // the baseline now, whether or not it rang, so nothing rings again.
      rerender({ ...tick([...B], LIVE_2), muted: true });
      expect(startSpy).toHaveBeenCalledTimes(1);
      rerender(tick([...B], LIVE_2));
      expect(startSpy).toHaveBeenCalledTimes(1);

      rerender(tick([...B], LIVE_3));
      expect(startSpy).toHaveBeenCalledTimes(1);
    });

    it('a scrub of several steps leaves the baseline at the last live Top 5', () => {
      const { rerender } = mount(tick(A, LIVE_1));
      rerender(scrubbed(B, SCRUBBED));
      rerender(scrubbed(C, SCRUBBED_2));
      rerender(pinCleared(C, LIVE_2));

      // Back at A, the live Top 5 the owner left: nothing to ring for.
      rerender(tick(A, LIVE_3));
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('an empty live Top 5 after the return leaves the baseline alone: the same Top 5 after it is silent', () => {
      const { rerender } = mount(tick(A, LIVE_1));
      rerender(scrubbed(B, SCRUBBED));
      rerender(pinCleared(B, LIVE_2));

      // A gap: no strikes this poll. It is not a Top 5, so it is no baseline.
      rerender(tick(EMPTY_TOP_FIVE, LIVE_3));
      rerender(tick(A, LIVE_4));
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('an empty live Top 5 after the return does not spend the news: a new strike after it rings', () => {
      const { rerender } = mount(tick(A, LIVE_1));
      rerender(scrubbed(B, SCRUBBED));
      rerender(pinCleared(B, LIVE_2));

      rerender(tick(EMPTY_TOP_FIVE, LIVE_3));
      rerender(tick(C, LIVE_4));
      expect(startSpy).toHaveBeenCalledTimes(1);
    });

    it('a scrubbed Top 5 first tracked while live is silent too, keeps its pills, and does not become the baseline', () => {
      // The scrubbed response can land in the commit that clears the pin, so
      // its strikes are first tracked with `isLive` true. B differs from the
      // live A, so this is a real change from the last tracked Top 5, not a
      // baseline, and it still must not ring.
      const { result, rerender } = mount(tick(A, LIVE_1));

      rerender(pinCleared(B, SCRUBBED));
      expect(startSpy).not.toHaveBeenCalled();
      expect([...result.current.justEntered]).toEqual([7150]);

      // The baseline is still A, so the live A is nothing new.
      rerender(tick(A, LIVE_2));
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('a change that landed while muted is the baseline: unmuting does not ring it', () => {
      const { rerender } = mount(tick(A, LIVE_1));
      rerender(scrubbed(B, SCRUBBED));
      rerender(pinCleared(B, LIVE_2));

      rerender({ ...tick(C, LIVE_3), muted: true });
      rerender(tick([...C], LIVE_3));
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('a live Top 5 that landed while not live is the baseline too: going live on it does not ring', () => {
      // `fromScrub` is false, so it is a live response even though `isLive` is
      // not (the market is shut, say). It cannot ring, but it is what the next
      // live Top 5 is compared with.
      const { rerender } = mount(tick(A, LIVE_1));

      rerender({ ...tick(B, LIVE_2), isLive: false });
      expect(startSpy).not.toHaveBeenCalled();

      rerender(tick([...B], LIVE_2));
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('a baseline from yesterday is no baseline: today’s first live Top 5 after a scrub does not ring', () => {
      // The scrubbed A is today's, so the last tracked snapshot is dated
      // today; the last live Top 5 is yesterday's, and that is the date the
      // live B has to match.
      const { rerender } = mount(tick(A, YESTERDAY_CLOSE));
      rerender(scrubbed(A, SCRUBBED));
      rerender(pinCleared(A, LIVE_2));

      rerender(tick(B, LIVE_3));
      expect(startSpy).not.toHaveBeenCalled();

      // It is a baseline, not a blind spot: today's next change rings.
      rerender(tick(C, LIVE_4));
      expect(startSpy).toHaveBeenCalledTimes(1);
    });

    it('a resetKey change clears the baseline even on the same ET date: the next live Top 5 is a baseline', () => {
      const { rerender } = mount({ ...tick(A, LIVE_1), resetKey: 'one' });

      rerender({ ...tick(B, LIVE_2), resetKey: 'two' });
      expect(startSpy).not.toHaveBeenCalled();
    });
  });

  // A scrub leaves no trace on the live pills. Back on live, NEW and ANCHOR are
  // what they would have been had the panel's polls paused for the scrub (the
  // panel does not poll while a pin is set). Two kinds of run: a live run
  // (`fromScrub` false, a timestamp no older than the last live run's) keeps the
  // live pill state; every other run is a scrub run, which never reads or
  // writes it, shows ANCHOR null, and compares NEW with the last tracked Top 5.
  // The rows P1 to P10 are the spec's table
  // (docs/superpowers/specs/2026-12-11-scrub-return-chime.md); the comments
  // that say "before this change" give the values its "today" notes name, which
  // the code before the live-pill split produced.
  describe('the pills across a scrub', () => {
    // t0 < t0' < t1 < t2 < t3, all on Wed 2026-04-22 ET.
    const T0 = '2026-04-22T17:56:00Z';
    const T0P = '2026-04-22T17:57:00Z';
    const T1 = '2026-04-22T18:01:00Z';
    const T2 = '2026-04-22T18:02:00Z';
    const T3 = '2026-04-22T18:03:00Z';
    // Tue 2026-04-21 3:59 PM ET, the last minute of yesterday's session.
    const YESTERDAY = '2026-04-21T19:59:00Z';

    const top5 = (...strikes: number[]) => strikes.map((s) => makeStrike(s));
    const A = top5(7100, 7110, 7120, 7130, 7140);
    // A with 7150 for 7140.
    const B = top5(7100, 7110, 7120, 7130, 7150);
    // Lacks 7100.
    const S0 = top5(7110, 7120, 7130, 7140, 7160);
    const L = top5(7100, 7110, 7120, 7140, 7150);
    const M = top5(7110, 7120, 7140, 7150, 7160);

    /** P1's sequence, up to the live L. */
    const playP1 = () => {
      const hook = mount(tick(A, T1));
      hook.rerender(pinSet(A, T0));
      hook.rerender(scrubbed(B, T0));
      hook.rerender(pinCleared(B, T2));
      hook.rerender(tick(L, T2));
      return hook;
    };

    it('P1: the return shows NEW for the strike that rang and the ANCHOR held since before the scrub', () => {
      const { result } = playP1();

      // Before this change NEW was {7140} (L minus the scrubbed B) and the
      // ANCHOR 7150.
      expect(pills(result)).toEqual({ new: [7150], anchor: 7100 });
      expect(startSpy).toHaveBeenCalledTimes(1);
    });

    it('P2: a scrubbed Top 5 shows no ANCHOR, and the return to the minute left shows the live pills as they were', () => {
      const hook = mount(tick(A, T1));
      hook.rerender(tick(B, T2));
      hook.rerender(pinSet(B, T0));
      hook.rerender(scrubbed(S0, T0));
      // NEW as before this change; before it, the ANCHOR was 7140, the strike
      // seen longest in the scrubbed minutes.
      expect
        .soft(pills(hook.result))
        .toEqual({ new: [7140, 7160], anchor: null });

      hook.rerender(pinCleared(S0, T2));
      hook.rerender(tick(B, T2));
      // Before this change NEW was {7100, 7150} (B minus the scrubbed S0) and
      // the ANCHOR 7110.
      expect(pills(hook.result)).toEqual({ new: [7150], anchor: 7100 });
      expect(startSpy).toHaveBeenCalledTimes(1);
    });

    it('P3: the first live Top 5 after scrub runs is not swallowed as a snapshot already read, and a mute re-run keeps the same NEW', () => {
      const hook = mount(tick(A, T1));
      hook.rerender(scrubbed(S0, T0));
      hook.rerender(scrubbed(B, T0P));
      hook.rerender(pinCleared(B, T2));
      hook.rerender(tick(B, T2));
      // Before this change the early return for the minute and strikes the
      // pin-cleared run tracked left NEW empty.
      expect.soft(pills(hook.result)).toEqual({ new: [7150], anchor: 7100 });
      const entered = hook.result.current.justEntered;

      hook.rerender({ ...tick([...B], T2), muted: true });
      expect(hook.result.current.justEntered).toBe(entered);
      expect(hook.result.current.oldestStrike).toBe(7100);
      expect(startSpy).toHaveBeenCalledTimes(1);
    });

    it('P4: a scrubbed Top 5 first tracked, then the first live one, is a baseline', () => {
      const { result, rerender } = mount(scrubbed(B, T0));
      rerender(pinCleared(B, T2));
      rerender(tick(A, T2));

      // Before this change NEW was {7140} (A minus the scrubbed B).
      expect(pills(result)).toEqual({ new: [], anchor: null });
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('P5: yesterday’s live Top 5 is no baseline for today’s: no NEW, no ANCHOR, no chime', () => {
      const { result, rerender } = mount(tick(A, YESTERDAY));
      rerender(scrubbed(A, T0));
      rerender(pinCleared(A, T2));
      rerender(tick(B, T3));

      // Before this change NEW was {7150} (B minus today's scrubbed A).
      expect(pills(result)).toEqual({ new: [], anchor: null });
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('P6: a scrubbed Top 5 shows NEW against the last tracked Top 5 and no ANCHOR', () => {
      const { result, rerender } = mount(tick(A, T1));

      rerender(scrubbed(B, T0P));
      // Before this change the ANCHOR was 7150, stamped at the earliest
      // scrubbed minute.
      expect.soft(pills(result)).toEqual({ new: [7150], anchor: null });

      rerender(scrubbed(S0, T0));
      expect(pills(result)).toEqual({ new: [7140, 7160], anchor: null });
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('a scrubbed Top 5 on another ET date than the last tracked one is a baseline: no NEW, as before', () => {
      const { result, rerender } = mount(tick(A, YESTERDAY));

      rerender(scrubbed(B, T0));

      expect(pills(result)).toEqual({ new: [], anchor: null });
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('P7: after the return, the next live change is NEW against the live Top 5 and the ANCHOR is the earliest held', () => {
      const { result, rerender } = playP1();

      rerender(tick(M, T3));

      expect(pills(result)).toEqual({ new: [7160], anchor: 7110 });
      expect(startSpy).toHaveBeenCalledTimes(2);
    });

    it('P8: NEW on the return is the live Top 5 minus the last live one, muted too', () => {
      const { result, rerender } = mount(tick(A, T1));
      rerender(scrubbed(B, T0));
      rerender(pinCleared(B, T2));
      rerender({ ...tick(L, T2), muted: true });

      // L minus A; L minus the scrubbed B would be {7140}.
      expect([...result.current.justEntered]).toEqual([7150]);
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('P9: a live Top 5 that repeats the pin-cleared strikes under the same minute is a new snapshot for the pills', () => {
      const { result, rerender } = mount(tick(A, T1));
      rerender(scrubbed(S0, T0));
      rerender(pinCleared(A, T2));
      rerender(tick(A, T2));

      // Before this change NEW was {7100} (A minus the scrubbed S0), left up by
      // the early return for a snapshot already read.
      expect([...result.current.justEntered]).toEqual([]);
      expect(startSpy).not.toHaveBeenCalled();
    });

    it('P10: a second pin after the return to the same live snapshot shows no NEW and no ANCHOR', () => {
      // P2's sequence, then the pin is set again.
      const { result, rerender } = mount(tick(A, T1));
      rerender(tick(B, T2));
      rerender(pinSet(B, T0));
      rerender(scrubbed(S0, T0));
      rerender(pinCleared(S0, T2));
      rerender(tick(B, T2));

      rerender(pinSet(B, T0));

      // NEW would be {7100, 7150} (B against the scrubbed S0) if the live run on
      // the same snapshot did not replace the last tracked Top 5. Before this
      // change NEW was empty here and the ANCHOR 7110.
      expect(pills(result)).toEqual({ new: [], anchor: null });
      expect(startSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('chime fires again on each subsequent set change', () => {
    const { rerender } = renderHook(
      (props: Parameters<typeof useTopStrikesTracker>[0]) =>
        useTopStrikesTracker(props),
      {
        initialProps: {
          topFive: BASE,
          timestamp: '2026-04-22T18:00:00Z',
          isLive: true,
          fromScrub: false,
          muted: false,
        },
      },
    );

    rerender({
      topFive: [...BASE.slice(0, 4), makeStrike(7150)],
      timestamp: '2026-04-22T18:01:00Z',
      isLive: true,
      fromScrub: false,
      muted: false,
    });
    expect(startSpy).toHaveBeenCalledTimes(1);

    rerender({
      topFive: [...BASE.slice(0, 3), makeStrike(7150), makeStrike(7160)],
      timestamp: '2026-04-22T18:02:00Z',
      isLive: true,
      fromScrub: false,
      muted: false,
    });
    expect(startSpy).toHaveBeenCalledTimes(2);
  });
});
